# 请求改写：配置驱动的请求修改

本文梳理同步 relay（Claude `/v1/messages`、OpenAI 兼容 `/v1/chat/completions`、Gemini `generateContent`）中**由配置驱动**、会修改发往上游的请求（body / header / URL）的全部机制，以及它们在一次请求、一次重试中的执行顺序。OpenAI / Claude / Gemini 之间的**协议转换**（`ConvertXXXRequest`）不在本文范围内，只作为流水线中的一个节点出现。

> 相关流程见 [`overview.md`](overview.md)（整体链路）与 [`distribute.md`](distribute.md)（渠道选择）。
> 标注「团队新增」的内容是相对上游基线 `34003e9c2`（QuantumNous/new-api）的改动，通过 `git diff 34003e9c2 HEAD` 确认；未标注的为上游已有能力。

## 机制一览

| 机制 | 配置位置 | 作用对象 | 来源 |
|---|---|---|---|
| 模型映射 | 渠道字段 `model_mapping` | body 的 `model`、`UpstreamModelName` | 上游 |
| 请求键名改写 | 渠道 `settings.request_key_rename` / 模板 | 原始请求 body 的 key | 团队新增 |
| 系统提示词 | 渠道 `settings.system_prompt` / `system_prompt_override` | system / systemInstruction | 上游 |
| 字段过滤 | 渠道 `other_settings.allow_* / disable_store` | body 顶层字段 | 上游 |
| 参数覆盖 | 渠道字段 `param_override` + 参数模板 + 亲和模板 | body，以及运行时 header | 上游框架，团队扩展 |
| 重试覆盖 | 渠道 `settings.retry_override` + 重试模板 | 重试时的 body、重试动作、返回错误 | 团队新增 |
| Header 覆盖 / 透传 | 渠道字段 `header_override` | 上游请求 header | 上游 |
| Claude `metadata.user_id` 合成 | 全局 `metadata_injection_disable_setting`（关闭名单）+ 客户会话身份 | body `metadata.user_id` | 团队新增 |
| Claude 缓存断点优化 | 全局 group+model 规则 / 客户级配置 | body `cache_control`、`anthropic-beta` | 团队新增 |
| OpenAI `prompt_cache_key` 注入 | 全局 `prompt_cache_key_injection_setting` | body `prompt_cache_key` | 团队新增 |
| 透传模式 | 全局 `PassThroughRequestEnabled` / 渠道 `pass_through_body_enabled` | 跳过大部分 body 改写 | 上游 |
| 代理类型改写 | 渠道 `proxy_aliases` → 全局代理表的类型 | URL scheme、代理 header | 团队新增 |
| 状态码映射（响应侧） | 渠道字段 `status_code_mapping` | 返回给客户端的状态码 | 上游 |

## 总流水线

```
Distribute 中间件（首次选渠道）
  ├─ [团队] prepareClaudeMetadataUserIDForRouting：预算 metadata.user_id 候选值（只存 context，不改 body）
  └─ SetupContextForSelectedChannel
       ├─ ResolveChannelParamOverride = 亲和模板 ops + 参数模板 ops + 渠道自身 ops   → context
       ├─ header_override / model_mapping / status_code_mapping                        → context
controller.Relay
  GetAndValidateRequest → GenRelayInfo → PrepareRequestBilling
  for 每次尝试:
    keyRename.restore                 恢复客户端原始 body / DTO
    getChannel                        重试时重新选渠道并 SetupContextForSelectedChannel（遵守 soft pin）
    keyRename.apply  [团队]           按新渠道的 request_key_rename 改写原始 body 并重新解析 DTO
    XxxHelper（ClaudeHelper / TextHelper / GeminiHelper）
      InitChannelMeta                 从 context 读出 ParamOverride / HeadersOverride
      [OpenAI][团队] prompt_cache_key 注入（DTO）
      ModelMappedHelper               model_mapping → UpstreamModelName，写回 DTO.model
      ApplyReasoningModelSuffix       模型名思考后缀 → reasoning 参数
      [Claude/Gemini] 系统提示词写入 DTO
      ── 透传模式？ 是 → 直接转发原始 body（下方 body 改写全部跳过）
      ConvertXXXRequest               协议转换（不在本文范围）
      [OpenAI] 系统提示词写入转换后的 DTO
      common.Marshal
      RemoveDisabledFields            （Gemini 不调用）
      [Claude][团队] metadata.user_id 合成
      ApplyParamOverrideWithRelayInfo
        ├─ 参数覆盖 operations（含 set_header 等写运行时 header）
        └─ [团队] PendingRetryRewrite（重试覆盖 phase3，一次性）
      [Claude][团队] 缓存优化：fallback 断点 → 修复易变断点 → 稳定前缀断点
                     → 保留上轮断点 → clear_at 处理 → 强制 1h TTL（+anthropic-beta）
      DoApiRequest
        GetRequestURL → Adaptor.SetupRequestHeader → ApplyHeaderOverride（header 覆盖优先级最高）
        doRequest → [团队] 代理类型改写（tp / force_http）→ 发送
      非 200 / DoResponse 出错 → ResetStatusCode（status_code_mapping）
    失败:
      [团队] maybeApplyRetryRuleFallback（重试覆盖）
        retry_same_channel  → PendingRetryRewrite + soft pin 同渠道 + 不消耗重试次数
        fallback_next_channel → PendingRetryRewrite，按正常循环换下一渠道
        return_error        → 记日志后改写响应状态码/文案/header，终止
      DecideRelayRetry → 是否继续常规重试
```

下面按流水线顺序逐个说明。

## 1. 渠道级覆盖项的装配（Distribute / getChannel）

`middleware.SetupContextForSelectedChannel`（`middleware/distributor.go`）在每次选中渠道后把覆盖配置写入 gin context：

- `ContextKeyChannelParamOverride` ← `service.ResolveChannelParamOverride(c, channel)`（团队新增的统一入口，见第 5.4 节）
- `ContextKeyChannelHeaderOverride` ← `channel.GetHeaderOverride()`
- `ContextKeyChannelModelMapping` ← `channel.GetModelMapping()`
- `ContextKeyChannelStatusCodeMapping` ← `channel.GetStatusCodeMapping()`

各 Helper 开头的 `info.InitChannelMeta(c)`（`relay/common/relay_info.go`）再把它们读入 `info.ChannelMeta.ParamOverride` / `HeadersOverride`，并把 `UpstreamModelName` 初始化为 `original_model`。重试换渠道时 `controller.getChannel` 会再次调用 `SetupContextForSelectedChannel`，所以**所有渠道级覆盖都按“当前尝试的渠道”生效**。

## 2. 请求键名改写 request_key_rename（团队新增）

在 DTO 解析之前改写原始 JSON body 的 **key 名**，解决 DTO 不认识的键（例如 Gemini snake_case 的 `file_data`）在解析时被静默丢弃、后续参数覆盖也无法找回的问题。

- 配置：渠道 `settings` 中的
  - `request_key_rename`：规则数组 `[]RequestKeyRenameRule{path, keys}`
  - `request_key_rename_template_refs`：引用全局模板 `override_template_setting.request_key_rename_templates`
  - `request_key_rename_models`：仅对这些模型（按客户端请求的模型名精确匹配）生效，空 = 全部
- 规则解析：`service.ResolveRequestKeyRenameRules`（`service/override_template.go`），顺序为「模板规则（按引用顺序）+ 渠道自身规则」，同一位置同一 key 后者覆盖前者。
- 执行：`controller/request_key_rename.go` 的 `requestKeyRenameState.apply`，在重试循环内 `getChannel` 之后调用；内部用 `relaycommon.RenameRequestKeys`（`relay/common/request_key_rename.go`）单次拷贝改写，值逐字节保留。目标 key 已存在时跳过（客户端显式值优先）。改写后用 `helper.GetAndValidateRequest` 重新解析 DTO 替换 `info.Request`。
- 每次尝试开始时 `restore` 恢复原始 body 和 DTO，规则不会跨渠道泄漏。仅对 `application/json` 且非 Realtime 的请求生效。
- 审计：`info.RequestKeyRenameAudit` 写入日志 `other.request_key_rename`（`service/log_info_generate.go`）。
- path 语法：`.` 分隔，`""`/`$` 为根，`*` 匹配一段，`**` 匹配零或多段。

```json
[{"path": "contents.*.parts.*", "keys": {"file_data": "fileData"}}]
```

由于改写的是 body storage 本身，**透传模式下转发的也是改写后的 body**。另外，改写可能改变 `stream` 字段，`controller.Relay` 对 Claude 流式 keep-alive 的启动做了相应延后与保护。

## 3. 模型映射与上游模型名

- 配置：渠道字段 `model_mapping`，JSON 对象 `{"客户端模型": "上游模型"}`。
- 执行：`helper.ModelMappedHelper`（`relay/helper/model_mapped.go`），在各 Helper 中协议转换之前调用。
  - 支持链式映射（`a→b→c` 取链尾），检测到环返回 `model_mapping_contains_cycle`。
  - 精确名未命中时按 `hostreasoning.BaseModelName` 去掉思考后缀再查一次。
  - 命中后设 `info.IsModelMapped=true`、`info.UpstreamModelName=链尾`，并 `request.SetModelName(UpstreamModelName)` 写回 DTO。
- 随后 `helper.ApplyReasoningModelSuffix`（`relay/helper/reasoning_suffix.go`）解析模型名里的思考后缀并转换成推理参数；透传模式下跳过。
- 参数覆盖的条件上下文里 `model`/`upstream_model` 为映射后的名字，`original_model` 为客户端原始名（`BuildParamOverrideContext`）。

```json
{"claude-sonnet-4-5": "claude-sonnet-4-5-20250929"}
```

## 4. 系统提示词

- 配置：渠道 `settings.system_prompt`（文本）与 `settings.system_prompt_override`（bool）。
- 规则（三种协议一致）：请求没有 system 时直接写入渠道提示词；已有 system 且 `system_prompt_override=true` 时把渠道提示词**拼接到前面**（`渠道提示词 + "\n" + 原内容`），并设置 `ContextKeySystemPromptOverride`；否则不动。
- 位置：
  - Claude：`ClaudeHelper` 中，在协议转换**之前**改 `request.System`（`relay/claude_handler.go`）。
  - Gemini：`GeminiHelper` 中改 `SystemInstructions`，并清理空的 systemInstruction（`relay/gemini_handler.go`）。
  - OpenAI：`applySystemPromptIfNeeded`（`relay/chat_completions_via_responses.go`），在 `ConvertOpenAIRequest` **之后**对转换结果（若仍是 `GeneralOpenAIRequest`）执行；走 Chat→Responses 分支时在分支前执行。带 `tools` 的 system 消息（Kimi K3 动态工具声明）不会被视为系统提示词。
- 透传模式下 DTO 改动不会被发送，所以系统提示词无效。

## 5. 参数覆盖 param_override

### 5.1 执行入口与时机

`relaycommon.ApplyParamOverrideWithRelayInfo`（`relay/common/override.go`）。各 Helper 在 `Marshal` + `RemoveDisabledFields` **之后**、发送之前调用，条件是 `len(info.ParamOverride) > 0 || len(info.PendingRetryRewrite) > 0`（后半个条件为团队新增）。调用点：`relay/claude_handler.go`、`relay/compatible_handler.go`、`relay/gemini_handler.go`、`relay/responses_request.go`、`relay/chat_completions_via_responses.go` 等。透传模式不调用。

函数内部：

1. `BuildParamOverrideContext` 构建条件上下文（见 5.3）。
2. `ApplyParamOverride`：先执行旧格式键（非 `operations` 的顶层键，全部当作 `set`），再执行 `operations`。
3. `syncReasoningEffortAfterParamOverride`：覆盖后重新提取推理强度写回 `info`。
4. `syncRuntimeHeaderOverrideFromContext`：把 header 类操作的结果写到 `info.RuntimeHeadersOverride` 并置 `UseRuntimeHeadersOverride=true`，之后 `GetEffectiveHeaderOverride` 优先使用它（见第 7 节）。
5. 审计行写入 `info.ParamOverrideAudit`（团队新增折叠，见 5.5）。
6. （团队新增）`applyPendingRetryRewrite`：应用重试覆盖暂存的 phase3 操作后清空。

### 5.2 数据格式

```json
{
  "operations": [
    {
      "mode": "set", "path": "anthropic_version", "value": "bedrock-2023-05-31",
      "keep_origin": true,
      "conditions": [{"path": "model", "mode": "prefix", "value": "claude-"}],
      "logic": "AND"
    },
    {"mode": "prune_objects", "path": "messages", "value": {"where": {"type": "thinking"}}}
  ]
}
```

（示例改编自 `.my-rules/my-param-rules-bedrock.json`、`.my-rules/my-param-rules-claude.json`；规则里的 `description` 字段会被 `tryParseOperations` 忽略，只作为说明。）

`ParamOperation` 字段：`path`、`mode`（必填）、`value`、`keep_origin`、`skip_missing`、`from`、`to`、`conditions`、`logic`（默认 `OR`）。路径为 gjson/sjson 语法，支持负数下标（`messages.-1`）和 `*` 通配（`resolveOperationPaths`）。

支持的 `mode`（`applyOperations`）：

| 类别 | mode |
|---|---|
| 值写入 | `set`（`keep_origin`：已存在则跳过；`skip_missing`【团队新增】：不存在则跳过、不创建）、`delete`、`move`、`copy` |
| 拼接 | `prepend`、`append`（数组/字符串/对象合并） |
| 字符串 | `trim_prefix`、`trim_suffix`、`ensure_prefix`、`ensure_suffix`、`trim_space`、`to_lower`、`to_upper`、`replace`、`regex_replace`（`from`→`to`） |
| 结构 | `prune_objects`（按 `where` / `conditions` 递归删除对象）、`generate_random_id`【团队新增】（为数组元素重新生成随机 `id`，保留 `xxx_` 前缀，默认跳过 `type=item_reference`，可用 `value.skip_types` 覆盖） |
| Header | `set_header`、`delete_header`、`copy_header`、`move_header`、`pass_headers`、`sync_fields`（`json:` / `header:` 之间同步） |
| 拦截 | `return_error` |

`set_header` 的 `value` 可以是字符串，也可以是 token 映射：对当前 header 值（先取已有 header 覆盖，再取客户端请求头）按逗号拆分逐个替换，`null` 表示删除该 token，`$append` 追加，`$keep_only_declared` 只保留声明过的 token，`*` 匹配其余 token。例如过滤 `anthropic-beta`：

```json
{"mode": "set_header", "path": "anthropic-beta",
 "value": {"extended-cache-ttl-2025-04-11": null, "$append": ["context-management-2025-06-27"]}}
```

`skip_missing` 用于通配路径，避免在原本没有该字段的元素上创建字段：

```json
{"mode": "set", "path": "contents.*.parts.*.thoughtSignature", "value": "skip", "skip_missing": true}
```

### 5.3 条件

`ConditionOperation{path, mode, value, invert, pass_missing_key}`，`mode` 支持 `full`、`prefix`、`suffix`、`contains`、`regex`、`gt`、`gte`、`lt`、`lte`。`checkSingleCondition` 先在请求 body 中取 `path`，取不到再到条件上下文 JSON 中取。上下文字段（`BuildParamOverrideContext`）：

`user_id`、`user_group`、`token_group`、`using_group`、`model`、`upstream_model`、`original_model`、`request_path`、`request_headers`、`header_override`、`retry_index`、`is_retry`、`retry.{index,is_retry}`、`last_error.{status_code,message,code,type,skip_retry}`、`last_error_status_code` 等、`is_channel_test`。

因此参数覆盖可以写出“仅在第 N 次重试 / 上一次错误为某状态码时”才生效的规则。

### 5.4 return_error：配置化拦截

`return_error` 直接终止请求，不发上游。`value` 可为字符串（消息）或对象：`message`/`msg`、`status_code`/`status`（默认 400）、`code`、`type`、`skip_retry`（默认 `true`），以及【团队新增】`response_headers`（写入错误响应头，禁止覆盖 `Content-Type`、`Content-Length` 等受管 header）。错误经 `relay/param_override_error.go` 的 `newAPIErrorFromParamOverride` → `NewAPIErrorFromParamOverride` 转成 `NewAPIError`，header 在 `controller.writeRelayError` 中写出（仅在响应尚未写出时生效）。

```json
{"mode": "return_error", "path": "tools",
 "value": {"message": "web_search tool is not supported on this Bedrock channel",
           "status_code": 421, "code": "tool_not_allowed", "skip_retry": true,
           "response_headers": {"x-bce-aigw-failover": "last_tier"}},
 "conditions": [{"path": "tools.#.type", "mode": "contains", "value": "web_search"}]}
```

### 5.5 失败策略与审计（团队修改）

- **逐操作 fail-open**（团队修改）：上游实现中任一操作出错会使整个请求失败；现在 `applyOperations` 在每个操作前对 body、条件上下文 JSON、header 覆盖做快照，条件求值失败、路径解析失败或操作本身出错时只记 `SysError`、回滚该操作并继续下一个。只有 `return_error` 的有意拦截会向上传播。
- **审计**：`shouldEnableParamOverrideAudit` 在 debug 模式或操作涉及敏感路径（`model`、`reasoning*`、`service_tier`、`messages`、`system` 等，见 `paramOverrideSensitivePathPrefixes`）时记录每个生效操作，写入日志 `other.po`。团队新增 `foldParamOverrideAuditLines`（`relay/common/override_audit_fold.go`），把只差数组下标的审计行无损折叠为区间，例如 `regex_replace messages.[0-55].role from ^developer$ to user`。

### 5.6 参数模板与亲和模板的合并顺序

`service.ResolveChannelParamOverride`（`service/override_template.go`，团队新增）是装配渠道参数覆盖的唯一入口：

1. 渠道自身 `param_override`（`channel.GetParamOverride()`）。
2. 【团队新增】参数模板：渠道 `settings.param_override_template_refs` 引用全局 `override_template_setting.param_templates`（`setting/operation_setting/override_template_setting.go`）中的命名模板。`MergeParamOverrideTemplates` 从后往前合并，最终 operations 顺序为 `[模板0, 模板1, ..., 渠道自身]`。模板 `content` 可以是 `{"operations":[...]}` 或直接是 operations 数组。引用不存在或解析失败的模板静默跳过。模板在请求时解析，编辑模板立即对所有引用渠道生效。
3. 渠道亲和模板（上游已有）：命中渠道亲和规则（`setting/operation_setting/channel_affinity_setting.go` 的 `ChannelAffinityRule.param_override_template`，内置规则用于透传 Codex / Claude CLI 的特定 header）时，`ApplyChannelAffinityOverrideTemplate` 再合并一次。

合并函数 `mergeChannelOverride`（`service/channel_affinity.go`）：`operations` 采用“模板 ops 在前、已有 ops 在后”拼接；其他顶层键已有则保留。所以最终执行顺序是 **亲和模板 → 参数模板（按引用顺序）→ 渠道自身**，后执行的可以覆盖前面的结果。

## 6. 字段过滤 RemoveDisabledFields

- 配置：渠道 `other_settings`（`relaykit/dto/channel_settings.go` 的 `ChannelOtherSettings`）。
- 执行：`relaycommon.RemoveDisabledFields`（`relay/common/relay_info.go`），在 `Marshal` 之后、参数覆盖之前；全局或渠道透传开启时直接返回。Claude 与 OpenAI 路径调用，**Gemini 路径不调用**。只解析顶层成员，嵌套内容保留原始字节。

| 字段 | 默认 | 开关 |
|---|---|---|
| `service_tier` | 删除 | `allow_service_tier=true` 保留 |
| `inference_geo` | 删除 | `allow_inference_geo` |
| `speed` | 删除 | `allow_speed` |
| `safety_identifier` | 删除 | `allow_safety_identifier` |
| `stream_options.include_obfuscation` | 删除 | `allow_include_obfuscation` |
| `store` | 保留 | `disable_store=true` 删除 |

因为参数覆盖在其后执行，需要强制发送被过滤的字段时可以用参数覆盖 `set` 回去。

相关的其他配置项（不改 body 结构，但影响请求）：

- `other_settings.claude_beta_query`：Claude 渠道 URL 强制追加 `?beta=true`（`relay/channel/claude/adaptor.go` `shouldAppendClaudeBetaQuery`）。
- 环境变量 `FORCE_STREAM_OPTION`（`constant.ForceStreamOption`，默认 `true`，见 `common/init.go`）：OpenAI 流式请求在渠道支持时强制 `stream_options.include_usage=true`；不支持 `StreamOptions` 的渠道或非流式请求会被清空（`TextHelper`）。

## 7. Header 覆盖与透传

- 配置：渠道字段 `header_override`（JSON 对象）。
- 执行：`channel.DoApiRequest`（`relay/channel/api_request.go`）在 `Adaptor.SetupRequestHeader` **之后**调用 `ApplyHeaderOverride`，因此覆盖优先级最高，可以覆盖默认的 `Authorization`；key 为 `Host` 时同时设置 `req.Host`。
- `processHeaderOverride` 规则：
  - 透传规则（只看 key，value 忽略）：`"*"` 透传全部客户端 header；`"re:<正则>"` / `"regex:<正则>"` 按名称匹配透传。逐跳 header、`cookie`、`host`、`content-length`、`authorization`、`x-api-key`、`x-goog-api-key` 等永不通过这种方式透传（`passthroughSkipHeaderNamesLower`）。
  - 普通覆盖在透传之后应用，显式值优先。value 支持占位符 `{api_key}`（渠道 key）和 `{client_header:<name>}`（必须是整个值，客户端没有该头时跳过）。
  - 渠道测试 / 后台轮询没有客户端请求，透传与 `client_header` 占位符跳过。
- 数据源：`GetEffectiveHeaderOverride`——参数覆盖执行过 header 类操作后用 `info.RuntimeHeadersOverride`，否则用渠道 `header_override`。参数覆盖的 header 操作是在渠道 `header_override` 的基础上修改的（上下文 `header_override` 初始值即渠道配置）。

```json
{"*": "", "Authorization": "Bearer {api_key}", "X-Trace": "{client_header:X-Request-Id}"}
```

注意：Claude 路径里网关自己追加的 `anthropic-beta`（clear_at、1h TTL，见第 8.2 节）写在 `c.Request.Header` 上，由 Claude adaptor 的 `SetupRequestHeader` 带出；如果参数覆盖对 `anthropic-beta` 做了 `set_header`，`ApplyHeaderOverride` 会用参数覆盖执行时计算出的值覆盖它。

## 8. Claude 专属的配置化改写（团队新增）

均位于 `ClaudeHelper` 非透传分支（`relay/claude_handler.go`），作用于 `RemoveDisabledFields` 之后的 JSON。

### 8.1 metadata.user_id 合成

- 默认对所有 (group, model) 开启；全局选项 `metadata_injection_disable_setting`（`GroupModelRuleSetting`，`setting/operation_setting/group_model_rule.go`）列出的组合关闭。group 取 `using_group`，`auto` 分组解析为实际分组（`claudeRequestGroup`）；model 取转换后 body 的 `model`。
- 客户端已带非空 `metadata.user_id` 时不动。否则优先用 Distribute 阶段 `prepareClaudeMetadataUserIDForRouting`（`middleware/distributor.go`）预算好的值（`ContextKeyClaudeMetadataUserID`），没有则调用 `fillClaudeMetadataUserID` 合成 Claude Code 格式的 `{"device_id","account_uuid","session_id"}`。会话身份可受客户级 `SessionIdentity` 配置影响（`model.GetCustomerSessionIdentity`）。
- 在参数覆盖**之前**执行，因此参数覆盖可以再改写它。

### 8.2 缓存断点优化

策略来源（`resolveClaudeCacheOptimization`）：客户配置了 `CustomerClaudeCacheOptimization`（`model/customer.go`，每条规则 `{enabled, model_prefixes}`）时完全使用客户配置；否则逐项读取全局 group+model 规则：

| 规则 | 全局选项 | 函数 |
|---|---|---|
| 兜底断点 | `fallback_cache_breakpoint_setting` | `addClaudeFallbackCacheBreakpoint`：prompt 完全没有 `cache_control` 时补一个 |
| 修复易变断点 | `cache_breakpoint_fix_setting` | `fixClaudeCacheBreakpoints`：断点落在每轮都变的尾部提醒上时，加到 / 移到其前面最后一个稳定块；易变特征来自 `claude_volatile_tail_pattern_setting`，默认 `<total_tokens>` |
| 稳定前缀断点 | `stable_base_breakpoint_setting` | `addClaudeStableBaseBreakpoint`：在空闲断点槽位里为 tools / 首个 system 块加断点 |
| 保留上轮断点 | `retain_previous_breakpoint_setting` | `retainClaudeCacheBreakpoints`：前缀未变时恢复上一轮成功写缓存的断点（状态存于 `claude_cache_breakpoint_state.go` 的混合缓存，按客户 + 会话分键） |
| 强制 1h TTL | `extended_cache_ttl_setting` | `forceClaudeCacheControlTTL`：所有已有断点 `ttl=1h`，并给 `anthropic-beta` 追加 `extended-cache-ttl-2025-04-11` |

全局规则格式（`GroupModelRule`，model 支持精确、`前缀*`、`*`）：

```json
{"rules": [{"group": "default", "models": ["claude-opus-*", "claude-sonnet-4-5"]}]}
```

执行顺序：参数覆盖 → 用最终 `model` 解析策略 → 兜底断点 → 修复易变断点 → 稳定前缀断点 → 保留上轮断点 → `prepareClaudeTurnScopedMessages`（无条件：有 `clear_at` 的消息去掉 `cache_control` 并追加对应 beta header）→ 强制 1h TTL。前四步是 best-effort，出错只记日志、跳过该步。

透传模式下这些规则都不执行；若配置了策略，cache skeleton 会被标记为 `pass_through`。`relay/cache_skeleton.go` 只记录请求的缓存骨架用于诊断，**不改写请求**。

## 9. OpenAI prompt_cache_key 注入（团队新增）

- 配置：全局 `prompt_cache_key_injection_setting`（`GroupModelRuleSetting`），按 group + 客户端原始模型名匹配（`shouldInjectPromptCacheKey`，`relay/openai_prompt_cache_key.go`）。
- 行为：请求没有 `prompt_cache_key` 时注入 `gw-` + hash(模型, API key, 会话锚点)。Chat Completions 的锚点是前两条消息（`TextHelper` 开头，模型映射之前改 DTO）；Responses 优先用 `client_metadata.session_id`，否则用 `instructions` + 第一个 input（`ResponsesHelper`，复制请求后修改）。

## 10. 重试覆盖 retry_override（团队新增）

按上游错误触发、在重试前改写请求，或改变重试动作。

### 10.1 配置

渠道 `settings.retry_override`（`[]dto.RetryRule`）+ `settings.retry_override_template_refs`（引用全局 `override_template_setting.retry_templates`）。生效规则列表为 `service.EffectiveRetryOverrideRules`：模板规则（按引用顺序）在前，渠道自身规则在后。

```json
{
  "description": "兜底时 thinking 签名校验失败：去掉 thinking 块后同渠道重试",
  "phase1_request_condition": {"conditions": [
      {"path": "model", "mode": "prefix", "value": "claude-"},
      {"path": "relay_format", "mode": "full", "value": "claude"}], "logic": "AND"},
  "phase2_response_conditions": {"conditions": [
      {"path": "status_code", "mode": "full", "value": 400},
      {"path": "error_message", "mode": "contains", "value": "Invalid 'signature' in 'thinking' block"}], "logic": "AND"},
  "phase3_request_rewrite": [
      {"mode": "prune_objects", "path": "messages", "value": {"where": {"type": "thinking"}}}],
  "phase4_retry_action": "retry_same_channel"
}
```

（改编自 `.my-rules/my-retry-rules-claude.json`。）`phase4_retry_action` 可写字符串，也可写对象 `{"action":"return_error","status_code":422,"status_msg":"...","response_headers":{...}}`（`dto.RetryAction`）。

### 10.2 四个阶段（`relay/retryrule/retryrule.go`）

- phase1：与请求上下文匹配（`BuildParamOverrideContext` + `relay_format`）——注意是上下文 JSON，不是请求 body。
- phase2：与响应上下文匹配，`ResponseContext` 提供 `status_code`、`error_message`、`relay_format`、`model`；状态码 200 的伪错误还提供 `response_body`。
- phase3：参数覆盖 operations，暂存到 `info.PendingRetryRewrite`。
- phase4：动作。
- 条件语义直接复用参数覆盖的 `relaycommon.EvaluateConditions`。规则按顺序短路，**第一条** phase1+phase2 都通过的规则决定结果（`CollectRewrites`）。

### 10.3 执行时机（`controller/retry_fallback.go` `maybeApplyRetryRuleFallback`）

在 `controller.Relay` 的循环中，每次尝试失败后、`DecideRelayRetry` 之前执行：

- `retry_same_channel`（默认）：暂存 rewrite，`service.SetPinnedChannel` 软固定同一渠道，`retryParam.ResetRetryNextTry()` 不消耗重试次数；每个请求只允许一次（`info.RetryFallbackDone`）。
- `fallback_next_channel`：暂存 rewrite，不固定渠道，由正常循环换下一渠道；可多跳，受 `RetryTimes` 和可用渠道限制。
- `return_error`：不重试；先按原始上游错误写错误日志，再把响应状态码改为配置值（缺省或越界时用 429），可改文案、加响应 header。
- 前两种动作返回 `retryTriggered=true`，即使常规重试判定为不可重试（例如 400）也会继续循环。

下一次尝试中，暂存的 rewrite 由 `ApplyParamOverrideWithRelayInfo` 在渠道参数覆盖**之后**应用一次并清空（`applyPendingRetryRewrite`，无条件上下文）。也就是说 rewrite 作用于**为新渠道重新转换后的 body**，而不是上一次发出的 body。

每次命中会写一条管理员可见的重试覆盖审计日志（`model.RecordRetryOverrideLog`），detail 同时附加到错误日志。

### 10.4 200 响应体检测

部分上游会用 HTTP 200 返回限流等错误。OpenAI adaptor（`relay/channel/openai/retry_body_guard.go`，用于 chat 与 responses 处理器）在渠道配置了重试覆盖时：非流式检查响应体，流式则先缓存最多 `settings.retry_override_stream_precommit_chunks` 个前导 chunk，期间用 `SuccessContext` 与规则匹配；命中且动作仍可执行时合成一个错误，交给上述重试覆盖流程处理，此时还没有内容写给客户端。当前只有 OpenAI adaptor 接入。

## 11. 透传模式

- 配置：全局 `model_setting.GetGlobalSettings().PassThroughRequestEnabled` 或渠道 `settings.pass_through_body_enabled`。
- 开启后 Helper 直接转发 `BodyStorage` 中的原始 body。以下机制**不生效**：系统提示词、思考后缀、协议转换、`RemoveDisabledFields`、参数覆盖（包括 `PendingRetryRewrite`）、Claude metadata 合成与缓存优化。
- 仍然生效：请求键名改写（改写的是 body storage）、Header 覆盖 / 透传、URL 构造（可能使用映射后的 `UpstreamModelName`）、代理改写、状态码映射，以及重试覆盖的 phase4 动作。

## 12. 代理类型改写（团队新增）

`doRequest`（`relay/channel/api_request.go`）通过 `service.ResolveChannelProxyMode` 从渠道 `proxy_aliases` / `proxy` 中选出代理。命名代理的类型来自全局代理表（`system_setting`）：

- `tp`：`applySchemeHeaderProxyRewrite` 加 `scheme`、`host` header（有认证时加 `X-Tp-Authorization`），并把 https URL 降为 http，由代理重新发起 TLS。
- `force_http`：`forceHTTPProxyScheme` 只把 https 降为 http。

## 13. 响应侧（简述）

- 状态码映射：渠道字段 `status_code_mapping`（如 `{"429": "503"}`），在 Helper 中上游非 200 或 `DoResponse` 出错时由 `service.ResetStatusCode`（`service/error.go`）重写返回码；200 不映射。
- 【团队新增】响应字段过滤：渠道 `settings.response_filter`，仅 OpenAI adaptor 处理器在返回客户端前删除指定字段（`relay/common/response_filter.go`）。
- 参数覆盖 `return_error` 与重试覆盖 `return_error` 的 `response_headers` 都在 `writeRelayError` 中写出，SSE 已经开始写出后不再生效。

## 相关代码

- `controller/relay.go` — 重试循环、`getChannel`、`writeRelayError`
- `controller/request_key_rename.go` — `requestKeyRenameState.apply/restore`
- `controller/retry_fallback.go` — `maybeApplyRetryRuleFallback`
- `middleware/distributor.go` — `SetupContextForSelectedChannel`、`prepareClaudeMetadataUserIDForRouting`
- `service/override_template.go` — `ResolveChannelParamOverride`、`MergeParamOverrideTemplates`、`EffectiveRetryOverrideRules`、`ResolveRequestKeyRenameRules`
- `service/channel_affinity.go` — `ApplyChannelAffinityOverrideTemplate`、`mergeChannelOverride`
- `relay/common/override.go` — `ApplyParamOverrideWithRelayInfo`、`applyOperations`、`BuildParamOverrideContext`、`EvaluateConditions`
- `relay/common/override_audit_fold.go` — `foldParamOverrideAuditLines`
- `relay/common/request_key_rename.go` — `RenameRequestKeys`
- `relay/common/relay_info.go` — `InitChannelMeta`、`RemoveDisabledFields`
- `relay/retryrule/retryrule.go` — `CollectRewrites`、`ResponseContext`、`SuccessContext`
- `relay/channel/openai/retry_body_guard.go` — 200 响应体 / 流式 pre-commit 检测
- `relay/channel/api_request.go` — `DoApiRequest`、`processHeaderOverride`、`doRequest`
- `relay/helper/model_mapped.go`、`relay/helper/reasoning_suffix.go` — 模型映射、思考后缀
- `relay/claude_handler.go`、`relay/claude_cache_breakpoint.go`、`relay/claude_cache_breakpoint_state.go` — Claude 改写与缓存优化
- `relay/compatible_handler.go`、`relay/chat_completions_via_responses.go`、`relay/openai_prompt_cache_key.go` — OpenAI 路径
- `relay/gemini_handler.go` — Gemini 路径
- `relaykit/dto/channel_settings.go` — `ChannelSettings`、`ChannelOtherSettings`、`RetryRule`、`RequestKeyRenameRule`
- `setting/operation_setting/override_template_setting.go`、`setting/operation_setting/group_model_rule.go` — 全局模板与 group+model 规则
- `service/error.go` — `ResetStatusCode`
