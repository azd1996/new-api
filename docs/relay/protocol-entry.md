# 入口协议分流：Claude / Gemini 独立分支与 OpenAI Responses

本文回答两个问题（范围：同步的 Claude / OpenAI / Gemini 请求；realtime 与异步任务只顺带提及）：

1. `controller.Relay` 为什么把 `types.RelayFormatClaude`、`types.RelayFormatGemini` 放进独立分支（`relay.ClaudeHelper` / `geminiRelayHandler`），而不是走按 `RelayMode` 分发的 `relayHandler`？
2. OpenAI Responses 协议（`POST /v1/responses`、`POST /v1/responses/compact`、`GET /v1/responses` WebSocket）为什么单独处理、各自怎么走？

> 通用链路见 [`overview.md`](overview.md)，渠道选择见 [`distribute.md`](distribute.md)。本文只展开"入口协议"这一维度。

## 1. 核心概念：入口协议 ≠ 上游协议

- `RelayFormat`（`relaykit/types/relay_format.go`）描述**客户端说的协议**，在路由处固定：`/v1/messages` → `RelayFormatClaude`，`/v1beta/models/*path` → `RelayFormatGemini`，`/v1/chat/completions` → `RelayFormatOpenAI`。
- `ApiType`（来自所选渠道）描述**上游说的协议**，决定 `GetAdaptor` 返回哪个 Adaptor。
- 两者是正交的：任意入口协议可以打到任意上游。所以每个 Adaptor 要为每种入口协议提供一个转换方法，每个响应处理器要按 `info.RelayFormat` 把上游响应转回客户端协议。

```
客户端协议(RelayFormat)        上游协议(ApiType → Adaptor)
  OpenAI chat  ─┐            ┌─ openai.Adaptor   (OpenAI chat / Responses)
  Claude       ─┼─ Convert* ─┼─ claude.Adaptor   (Anthropic Messages)
  Gemini       ─┤            ├─ gemini.Adaptor   (generateContent)
  Responses    ─┘            └─ ...
        ▲                                │
        └──── DoResponse 按 info.RelayFormat 转回 ◄──┘
```

协议互转的实现集中在 `relaykit/relayconvert`（`service.ConvertRequest` / `service.ConvertResponse` 是宿主侧的薄封装，额外记录转换诊断）。转换器以 **OpenAI chat 为枢纽**：Claude↔Gemini 没有直连转换器，`claude_messages_to_gemini_generate_content`、`gemini_generate_content_to_claude_messages` 都是 `StepConverters` 组合（经 OpenAI chat 两跳），质量标为 `Discouraged`（`relaykit/relayconvert/text_converter_registry.go`）。

## 2. 为什么 Claude / Gemini 不走 relayHandler

`controller/relay.go` 的重试循环内：

```go
switch relayFormat {
case types.RelayFormatOpenAIRealtime: newAPIError = relay.WssHelper(c, relayInfo)
case types.RelayFormatClaude:         newAPIError = relay.ClaudeHelper(c, relayInfo)
case types.RelayFormatGemini:         newAPIError = geminiRelayHandler(c, relayInfo)
default:                              newAPIError = relayHandler(c, relayInfo)
}
```

`relayHandler` 按 `info.RelayMode`（由 URL 路径经 `relayconstant.Path2RelayMode` 得出）分发给 `TextHelper` / `EmbeddingHelper` / `ImageHelper` / `ResponsesHelper` 等。这些 Helper 都假设请求体是 **OpenAI 家族的 DTO**。Claude / Gemini 必须单独分支，原因逐层如下。

### 2.1 请求 DTO 不同

`helper.GetAndValidateRequest`（`relay/helper/valid_request.go`）按 `RelayFormat` 解析成不同的 DTO：

| RelayFormat | 解析函数 | DTO | 校验要点 |
|---|---|---|---|
| `RelayFormatOpenAI` | `GetAndValidateTextRequest` | `*dto.GeneralOpenAIRequest` | `model` 必填；按 `RelayMode` 校验 `messages` / `prompt` / `input` |
| `RelayFormatClaude` | `GetAndValidateClaudeRequest` | `*dto.ClaudeRequest` | `messages`、`model` 必填；`max_tokens` / `max_tokens_to_sample` 上限 |
| `RelayFormatGemini` | `GetAndValidateGeminiRequest`（路径含 `:embedContent` / `:batchEmbedContents` 时改用 Embedding 版本） | `*dto.GeminiChatRequest` 等 | `contents` 必填；**body 里没有 model** |

各 Helper 第一步都是对 `info.Request` 做类型断言：`TextHelper` 断言 `*dto.GeneralOpenAIRequest`（`relay/compatible_handler.go`），`ClaudeHelper` 断言 `*dto.ClaudeRequest`，`GeminiHelper` 断言 `*dto.GeminiChatRequest`。如果 Claude 请求落进 `relayHandler`，`/v1/messages` 会落到 `default` → `TextHelper`，断言失败直接 400。

`RelayInfo` 构造也按协议区分（`relay/common/relay_info.go`）：`GenRelayInfoClaude` 设置 `ShouldIncludeUsage=false`、初始化 `ClaudeConvertInfo`（流式转换状态）、读取 `?beta=true` 到 `IsClaudeBetaQuery`；`GenRelayInfoGemini` 设置 `ShouldIncludeUsage=false`。

### 2.2 调用的 Adaptor 转换方法不同

三个 Helper 的骨架相同（深拷贝 → `ModelMappedHelper` → `ApplyReasoningModelSuffix` → `GetAdaptor` → 注入渠道 system prompt → 转换 → `DoRequest` → `DoResponse` → `PostTextConsumeQuota`），差别在于调用哪个 `Convert*`：

| 入口 Helper | 调用 | openai.Adaptor | claude.Adaptor | gemini.Adaptor |
|---|---|---|---|---|
| `TextHelper` | `ConvertOpenAIRequest` | 透传 + 差异修正 | `ConvertRequest(→Claude)` | `ConvertRequest(→Gemini)` |
| `ClaudeHelper` | `ConvertClaudeRequest` | `ConvertRequest(→OpenAI)` 后再调 `ConvertOpenAIRequest` | 恒等，只补默认 `max_tokens`、处理 thinking | `ConvertRequest(→Gemini)`（经 chat 两跳） |
| `GeminiHelper` | `ConvertGeminiRequest` | `ConvertRequest(→OpenAI)` 后再调 `ConvertOpenAIRequest` | `ConvertRequest(→Claude)`（经 chat 两跳） | 恒等，只做 thinking 配置、首条 role 补 `user` |

（openai.Adaptor 的 `ConvertClaudeRequest` / `ConvertGeminiRequest` 在流式且 `SupportStreamOptions` 时还会补 `stream_options.include_usage=true`，见 `relay/channel/openai/adaptor.go`。）

**system prompt 注入**也必须分协议写：OpenAI 是插入 `role=system` 消息（`applySystemPromptIfNeeded`，`relay/chat_completions_via_responses.go`），Claude 是改 `request.System`（字符串或 block 数组两种形态），Gemini 是改 `SystemInstructions.Parts` 并清理空的 system instruction。这类逻辑只能在拿到具体 DTO 的 Helper 里做。

### 2.3 透传（pass-through）

全局 `PassThroughRequestEnabled` 或渠道 `PassThroughBodyEnabled` 打开时，三个 Helper 都跳过 `Convert*`，直接用 `common.NewReplayableBodyReader(BodyStorage)` 把原始 body 发上游。透传不做协议转换，所以只适合入口协议与上游协议一致的场景。透传时 `ClaudeHelper` / `TextHelper` 也不会走下文的 "Chat → Responses" 改道（条件里显式排除了透传）。

非透传时，转换结果的后处理也略有不同：`ClaudeHelper` 和 `TextHelper` 会调用 `RemoveDisabledFields`；`GeminiHelper` 只做 `ApplyParamOverrideWithRelayInfo`，不调用 `RemoveDisabledFields`。

### 2.4 响应如何转回客户端协议

响应方向不靠不同 Helper，而是每个 Adaptor 的响应处理器在内部检查 `info.RelayFormat`：

- **OpenAI 上游**：`OpenaiHandler`（`relay/channel/openai/relay-openai.go`）对 `RelayFormatClaude` / `RelayFormatGemini` 调 `service.ConvertResponse` 转成对应结构；流式在 `relay/channel/openai/helper.go` 中按格式分流，Claude 用 `handleClaudeFormat`（`ConvertStreamResponse` → Claude SSE 事件），Gemini 用 `handleGeminiFormat`（有状态的 `relayconvert.NewResponseStreamState(OpenAI→Gemini)`）。
- **Claude 上游**：`ClaudeStreamHandler` / `ClaudeHandler`（`relay/channel/claude/relay-claude.go`）在 `RelayFormatClaude` 时基本原样转发（补 `message_delta` 的 usage 字段等），OpenAI 时用 `claudeToChatStreamState` 转 chat chunk，Gemini 时用 `claudeToGeminiStreamState`。
- **Gemini 上游**：`relay/channel/gemini/relay-gemini.go` 同样按 `RelayFormatOpenAI` / `RelayFormatClaude` / `RelayFormatGemini` 分支。`gemini.Adaptor.DoResponse` 在 `RelayMode == RelayModeGemini`（原生 Gemini 入口）时走 `GeminiTextGenerationHandler` / `GeminiTextGenerationStreamHandler`，否则走 chat 兼容的 `GeminiChatHandler` 系列。

```
Claude 客户端 → OpenAI 上游 的完整往返
/v1/messages
  → GetAndValidateClaudeRequest            (*dto.ClaudeRequest)
  → GenRelayInfoClaude                     (RelayFormat=Claude)
  → controller.Relay switch → ClaudeHelper
  → openai.Adaptor.ConvertClaudeRequest    (relayconvert: Claude → OpenAI chat)
      → ConvertOpenAIRequest               (OpenAI 侧修正)
  → DoRequest → /v1/chat/completions
  → openai.Adaptor.DoResponse
      → OaiStreamHandler / OpenaiHandler   (检查 info.RelayFormat == Claude)
      → service.ConvertResponse / ConvertStreamResponse → Claude 格式回写
  → PostTextConsumeQuota
```

### 2.5 错误输出格式

错误统一在 `controller.Relay` 的 defer 中由 `writeRelayError` 输出，按 `relayFormat` 区分：

- `RelayFormatClaude`：`{"type":"error","error": apiError.ToClaudeError()}`；若已开始 SSE，`writeRelayStreamError` 用 `helper.ClaudeData` 发一个 Claude 的 `error` 事件。
- 其他格式（**包括 Gemini**）：`{"error": apiError.ToOpenAIError()}`；SSE 已开始时发一个 `data: {"error":...}` 后跟 `[DONE]`。也就是说 Gemini 入口没有 Gemini 原生的错误结构，返回的是 OpenAI 风格的错误体。

另外，Claude 流式请求在开启 `PingIntervalEnabled` 时，`controller.Relay` 会在调用上游之前启动 `helper.StartStreamKeepAlive` 发送心跳；如果命中会改变 stream 模式的 request key rename 规则，则推迟到 rename 生效后再启动。这是只对 Claude 格式生效的分支，也是 SSE 已开始后错误必须走 `writeRelayStreamError` 的原因之一。

### 2.6 Gemini 特有的路径处理

```
/v1beta/models/{model}:{action}   (relayGeminiRouter，也有 /v1/models/*path、/v1/engines/:model/embeddings)
  → Distribute: extractModelNameFromGeminiPath 从路径取 model（body 无 model 字段）
  → GetAndValidateRequest(RelayFormatGemini)
      ├─ :embedContent / :batchEmbedContents → Gemini embedding DTO
      └─ 其他 → GetAndValidateGeminiRequest
  → geminiRelayHandler
      ├─ 路径含 "embed" → relay.GeminiEmbeddingHandler
      └─ 否则           → relay.GeminiHelper
```

- **模型来自路径**：`GeminiChatRequest.SetModelName` 是空实现。上游 URL 由 `gemini.Adaptor.GetRequestURL` 用 `info.UpstreamModelName` 重新拼接成 `{base}/{version}/models/{model}:{action}`。
- **流式判断**：`GeminiChatRequest.IsStream` 根据 `?alt=sse` 或路径含 `streamGenerateContent` 判断。上游 action 为 `streamGenerateContent?alt=sse`；原生 Gemini 入口（`RelayModeGemini`）流式时设 `info.DisablePing = true`。
- **Embedding**：`GeminiEmbeddingHandler` 自己重新解析 body，不调用任何 `Convert*`，只用 `SetModelName("models/"+UpstreamModelName)` 改写模型后原样发出；响应由 `NativeGeminiEmbeddingHandler` 处理。因此这条路径实际上只适用于 Gemini 原生上游。
- **countTokens**：`relayGeminiRouter` 前置中间件对 `:countTokens` 直接返回 `RelayNotFound`（在鉴权和选渠道之前），避免被误当成 `generateContent` 转发。Claude 的 `/v1/messages/count_tokens` 路由目前也被注释掉了（`controller.CountClaudeTokens` 仍然保留）。

### 2.7 本 fork 在 ClaudeHelper 中的增量

`git diff 34003e9c2 HEAD -- relay/claude_handler.go` 新增约 370 行，全部位于**非透传**的 JSON 后处理阶段（`ConvertClaudeRequest` 之后、`DoRequest` 之前），以及前后的观测逻辑：

- **metadata.user_id 合成**：客户端没带 `metadata.user_id` 时，合成 Claude Code 形态的 user_id（`fillClaudeMetadataUserID` → `common.PrepareClaudeMetadataUserIDWithResolution`）；`metadata_injection_disable_setting` 可按 (group, model) 关闭。
- **Prompt cache 断点优化**：五条规则可按 (group, model) 或客户维度配置（`resolveClaudeCacheOptimization`）：`FallbackCacheBreakpoint`、`FixVolatileBreakpoint`、`StableBaseBreakpoint`、`RetainPreviousBreakpoint`（跨请求记忆断点状态）、`ForceExtendedTTL`（把所有 `cache_control.ttl` 改为 `1h`，并合并 `extended-cache-ttl-2025-04-11` beta header）。单步失败只记日志并跳过。
- **clear_at 回合消息**：`prepareClaudeTurnScopedMessages` 处理 clear_at 消息，并合并对应的 `anthropic-beta`。
- **Cache skeleton 观测**：记录最终出站 body 的缓存骨架（含 baseline 与优化后的覆盖率），在 attempt 结束时由 `finishCacheSkeleton` 落库；透传模式下如果配置了优化策略，会标记为 pass-through。
- **session id 记录**：`recordRequestSessionID`，来源标注为 client / content-fallback / 合成来源。
- **param override 条件扩展**：`len(info.PendingRetryRewrite) > 0` 也会触发 `ApplyParamOverrideWithRelayInfo`（配合 retry-override 规则）。
- **全链路预览**：`info.DryRunCapture != nil` 时捕获出站请求后直接返回，不解析上游响应。

## 3. OpenAI Responses 为什么单独处理

### 3.1 与 chat completions 的差异

Responses 是另一套协议：请求是 `input` / `instructions` / `previous_response_id` / `max_output_tokens`（`dto.OpenAIResponsesRequest`），流式响应是 `response.*` 命名事件，usage 字段也不同。因此它有：

- 独立的 `RelayFormatOpenAIResponses`（以及 compact 专用的 `RelayFormatOpenAIResponsesCompaction`），用于 DTO 解析和响应转换的目标格式；
- 独立的 `RelayMode`：`RelayModeResponses` / `RelayModeResponsesCompact`；
- 独立的 Adaptor 方法 `ConvertOpenAIResponsesRequest` 和响应处理器（`OaiResponsesHandler` / `OaiResponsesStreamHandler` 等）。

与 Claude / Gemini 不同，它**不需要在 `controller.Relay` 里单开分支**：它属于 OpenAI 家族，错误格式就是 OpenAI 的 `{"error":...}`，所以走 `default` → `relayHandler`，再由 `RelayMode` 分到 `relay.ResponsesHelper`。

### 3.2 HTTP 路径：POST /v1/responses 与 /v1/responses/compact

Responses 不一定走 WebSocket：`POST /v1/responses` 是普通 HTTP 请求（`stream: true` 时按 SSE 流式返回），和 chat/completions 用法一致；WebSocket 只是额外的 `GET /v1/responses` 入口（见 3.5）。

#### 3.2.1 背景：JS 任务插件机制（上游功能）

- **来源**：上游 new-api 自带，`eb48396d5`（2026-08-29，PR #7076 `replace built-in task adaptors with a sandboxed JS plugin system`）引入，本 fork 在基线 `34003e9c2` 之后未改动 `pkg/jsplugin`、`plugins/`、`router/task-plugin-protocol-router.go`。
- **用途**：只服务**异步生成任务**（视频 / 图片 / 音乐：sora、kling、vidu、hailuo、doubao、jimeng、sunoapi 等，见 `plugins/tasks/`）。这些厂商各有「提交 → 轮询 → 取结果」的私有协议且变化快，上游把原来的 Go `TaskAdaptor` 改成 JS 插件，在 moejs 沙箱里执行；宿主负责鉴权、选渠道、计费、轮询与结果存储，插件只负责协议编解码钩子（`decodeRequest`、`render*` 等）。
- **两种接入面**（`docs/plugin-api/v1.md`）：
  - `meta.routes`：注册插件自己的厂商原生路径（如 `/kling/v1/...`）。
  - `meta.protocols`：声明接管**宿主标准协议**，让客户端用 OpenAI 标准端点调用这些生成模型。宿主协议定义在 `pkg/jsplugin/routing.go` 的 `hostProtocols` 表：

    | 宿主协议 | 操作 | 路径 |
    |---|---|---|
    | `openai_responses` | create / retrieve | `POST /v1/responses`、`GET /v1/responses/:response_id` |
    | `openai_video` | create / retrieve / content | `/v1/videos` … |
    | `openai_image` | generate / edit | `/v1/images/generations`、`/v1/images/edits` |

  - `openai_responses` 支持 `stream` / `sync` / `background` 三种模式；当前 9 个内置插件都声明了它，例如用 `POST /v1/responses` + `background: true` 调 kling 视频模型。
- **与同步文本链路的关系**：同一个 URL 既要服务插件模型，也要服务 gpt / claude 等普通模型，所以这些端点由宿主统一注册、按模型分流。对 OpenAI / Claude / Gemini 同步请求来说，这一层只是 `Relay` 之前多一次「是否被插件接管」的判断，可视为透明。

#### 3.2.2 路由注册：为什么在 relay-router.go 里搜不到

`POST /v1/responses` 不是手写注册，而是遍历 `hostProtocols` 表生成：

```go
// router/main.go
SetRelayRouter(router)
SetTaskPluginProtocolRouter(router)   // ← 在 relay 路由之后注册宿主协议端点

// router/task-plugin-protocol-router.go
for _, protocol := range pluginruntime.HostProtocols() {        // 读 pkg/jsplugin/routing.go 的 hostProtocols
    for _, operation := range protocol.Operations {
        for _, method := range operation.Methods {
            handlers, _ := taskPluginProtocolHandlers(protocol.Name, operation.Name)
            router.Handle(method, operation.Path, handlers...)   // POST /v1/responses 在此注册
        }
    }
}
```

`taskPluginProtocolHandlers` 对 `"openai_responses.create"` 返回的 handler 链：

```
RouteTag("relay") → SystemPerformanceCheck → TokenAuth → ModelRequestRateLimit
→ RouteTaskPluginEndpoint → PrepareTaskPluginEndpoint → Distribute
→ controller.RelayTaskPluginEndpoint(c, fallback = Relay(c, RelayFormatOpenAIResponses))
```

同理，`/v1/images/generations`、`/v1/images/edits` 也在这里注册（`relay-router.go` 中有注释说明）。**排查技巧：router 里找不到的端点，查 `pkg/jsplugin/routing.go` 的 `hostProtocols`。**

#### 3.2.3 插件分流：请求怎么判定走插件还是走 relay

```
RouteTaskPluginEndpoint (middleware/task_plugin.go)
  ├─ getModelFromRequest 取 model；取不到或插件 registry 未就绪 → PinTaskPluginEndpoint 兜底判定
  ├─ lookupTaskPluginEndpoint(method, path, model)
  │     按插件声明的模型（含规范名 / 别名映射）查该端点上的候选插件
  │     没有候选 ──────────────────────────────→ 不 pin，c.Next()        【gpt/claude 等普通模型走这里】
  └─ 有候选：按「插件渠道过滤 + 请求路径过滤」先选一次渠道
        ├─ 选中的渠道是该插件的渠道 → pin（写 ContextKeyPinnedEndpoint）→ 走插件
        └─ 选中的是普通渠道 → 标记 TaskPluginRelayOnly，不 pin → 走普通 relay
PrepareTaskPluginEndpoint：未 pin 直接放行；已 pin 则校验协议、构造插件请求上下文
Distribute：正常选渠道（pinned 时尊重插件 pin 的渠道 / 插件身份过滤）
controller.RelayTaskPluginEndpoint (controller/relay.go)
  ├─ context 中无 PinnedEndpoint → fallback(c) = controller.Relay(c, RelayFormatOpenAIResponses)
  └─ 有 PinnedEndpoint → 插件协议桥（异步任务流程，本文不展开）
```

要点：**是否走插件看两件事——该模型在这个端点上有没有插件声明，以及实际选中的渠道是不是插件渠道**。即使模型被某插件声明，若选到的是普通渠道（例如同名模型也配在 OpenAI 渠道上），仍回落到普通 relay。

#### 3.2.4 回落到普通 relay 后的流程

```
POST /v1/responses/compact （relay-router.go httpRouter，不经过插件层）
  → controller.Relay(c, RelayFormatOpenAIResponsesCompaction)

controller.Relay → relayHandler
  → RelayModeResponses / RelayModeResponsesCompact → relay.ResponsesHelper
      → (compact) 把 CompactionRequest 映射为只含文档字段的 OpenAIResponsesRequest
      → prompt_cache_key 注入（按配置） + recordRequestSessionID
      → PrepareResponsesRequest
          → compact 且 !common.SupportsResponsesCompact → 400
          → ModelMappedHelper / ApplyReasoningModelSuffix / GetAdaptor
          → 透传：原始 body；否则 adaptor.ConvertOpenAIResponsesRequest
            → RemoveDisabledFields → ApplyParamOverrideWithRelayInfo
      → DoRequest → DoResponse
      → compact：重新 ModelPriceHelper 后 PostTextConsumeQuota
        普通：ConsumeResponsesQuota（gpt-4o-audio* 走 PostAudioConsumeQuota，其余 PostTextConsumeQuota）
```

与 chat 相比，回落后的差别只在：入口多了插件分流一层；转换调用 `ConvertOpenAIResponsesRequest`（Claude / Gemini 渠道转成各自协议再把响应转回 Responses，普通 OpenAI 渠道不会自动降级为 chat，见 3.3）。

### 3.3 上游不原生支持 Responses 时怎么办

`PrepareResponsesRequest` 统一调用 `adaptor.ConvertOpenAIResponsesRequest`，由各 Adaptor 决定如何处理：

| Adaptor | ConvertOpenAIResponsesRequest | 响应处理 |
|---|---|---|
| openai | 基本透传，只处理 reasoning effort 后缀 | `OaiResponsesHandler` / `OaiResponsesStreamHandler`（原生） |
| claude | `ConvertRequest(→Claude)`，即 `openai_responses_to_claude_messages` | 流式 `ClaudeResponsesStreamHandler`；非流式 `ClaudeHandler` 内按 `RelayFormatOpenAIResponses` 调 `ConvertResponse` |
| gemini | `ConvertRequest(→Gemini)` | `RelayModeResponses` 时走 `GeminiResponsesHandler` / `GeminiResponsesStreamHandler` |
| advancedcustom | 按路由配置的 converter：`none` / `openai_responses_to_openai_chat_completions` / `openai_responses_to_gemini_generate_content` | Responses→chat 时由 `OaiChatToResponsesHandler` / `OaiChatToResponsesStreamHandler` 把 chat 响应转回 Responses |
| 其他多数渠道 | 返回 not implemented（34 个实现中约 19 个） | — |

注意：普通 openai 类型渠道**不会**自动把 Responses 降级成 chat completions。"Responses → Chat" 只有 advancedcustom 渠道配置了对应 converter 时才会发生（`relay/channel/advancedcustom/adaptor.go`）。

### 3.4 反方向：Chat / Claude 客户端改道 Responses 上游

`TextHelper` 和 `ClaudeHelper` 都有同一个分支：非透传，且 `service.ShouldChatCompletionsUseResponsesGlobal(channelId, channelType, originModel)` 命中全局 `ChatCompletionsToResponsesPolicy`（按渠道 ID / 类型 + 模型通配配置）时，调用 `textRequestViaResponses`（`relay/chat_completions_via_responses.go`）：

```
Chat / Claude 请求
  → (chat 时先 RemoveDisabledFields + ParamOverride)
  → service.ConvertRequest(→RelayFormatOpenAIResponses)
  → relayResponsesRequest: 临时把 RelayMode 改为 Responses、RequestURLPath 改为 /v1/responses
      → adaptor.ConvertOpenAIResponsesRequest → DoRequest
      → 上游流式 && 客户端流式 → OaiResponsesToChatStreamHandler
        上游流式 && 客户端非流式 → OaiResponsesToChatBufferedStreamHandler
        否则 → OaiResponsesToChatHandler
        （这些处理器按 info.RelayFormat 转回，所以 Claude 客户端拿到的是 Claude 格式）
  → PostTextConsumeQuota
```

### 3.5 GET /v1/responses：Responses over WebSocket

`relayV1Router.GET("/responses", controller.ResponsesWebSocket)` 注册在 `TokenAuth` 之后、`ModelRequestRateLimit` / `Distribute` **之前**（`router/relay-router.go`）。它是 OpenAI Responses 的 WebSocket 模式：一条长连接上依次发多个 `response.create` 事件，每个事件对应一次完整的 Responses 生成，上游同样是 WebSocket。

**为什么不预先挂 Distribute**：握手时没有请求体，也就拿不到 model，无法选渠道；而且一条连接上会有多次请求，每次都要独立做限流、模型权限校验、计费。所以选渠道推迟到第一个 `response.create`。

```
GET /v1/responses (TokenAuth)
  → controller.ResponsesWebSocket
      newResponsesWSRequestRunner: 克隆握手 header，固定 client IP
      upgrader.Upgrade（Subprotocols 含 "responses"）
  → relay.ResponsesWebSocketHelper 读循环
      ├─ response.create → tryReserveCurrent（同一连接同一时间只允许一个进行中的请求，否则 409）
      │    → runRequest（独立 worker，requestID = {连接ID}-ws-{n}）
      │        → runner：在内部 gin.Engine 上以 POST /v1/responses 跑
      │            BodyStorageCleanup → TokenAuth → ModelRequestRateLimit → runCall
      ├─ response.cancel → 投递给当前请求的 controls 通道
      └─ 其他事件 → 错误事件

runCall（每个 response.create）
  → model 必填；连接已锁定 model 时必须一致
  → checkResponsesWSModelAccess（token 模型白名单，pinned 时也检查）
  ├─ 首次：重试循环
  │    selectResponsesWSChannel（加 FilterResponsesWebSocket 过滤 → SelectChannelForRequest
  │                              → SetupContextForSelectedChannel）
  │    → GenRelayInfoResponses（IsStream=true）→ PrepareRequestBilling（仅首次 attempt）
  │    → buildResponsesWSCreatePayload（复用 PrepareResponsesRequest）
  │    → DoWssRequest 拨号上游；失败 → DecideRelayRetry / RecordPolicyFailure / ProcessChannelError → 换渠道
  │    → 成功：锁定 model / channel / group / key / route，保存渠道 context，启动上游读协程
  └─ 后续：restoreConnectionContext 校验锁定渠道仍可用
           （启用、key 未变、baseURL / header override / proxy / 路由 / 分组 / 会话路由未变，否则要求重连）
       → PrepareRequestBilling → 发送 payload
  → 事件循环：转发上游事件，ResponsesUsageAccumulator 累计 usage
      首个 response.* 事件 → 视为已接受，RecordChannelAffinity
      终止事件（completed / done / incomplete / failed / cancelled）、超时、断连
        → ConsumeResponsesQuota 结算
  → defer：RefundFailedRequestBilling 兜底退款
```

要点：

- **渠道过滤**：`FilterResponsesWebSocket`（`model/channel_constraint.go`）要求渠道设置 `ResponsesWebSocketEnabled`，且类型为 OpenAI / Codex / Sub2API / NewAPI，或 advancedcustom 的原生（无 converter）`/v1/responses` 路由。WS 模式只转发原生 Responses 事件，**不做协议转换**。
- **重试只发生在拨号阶段**：上游 WS 已建立、payload 已发出之后，上游返回的 `error` 事件在未被接受前会作为不可重试错误返回给客户端，不会换渠道。
- **计费按事件**：每个 `response.create` 各自 `PrepareRequestBilling` 预扣，各自 `ConsumeResponsesQuota` 结算，失败各自退款。注释明确说明只有 request worker 修改计费状态，cancel 不会单独触发退款。
- **鉴权失败**（401/403）会以 `ClosePolicyViolation` 关闭整条连接。

**与 realtime `WssHelper` 的区别**：

| | `/v1/realtime`（`relay.WssHelper`） | `GET /v1/responses`（`ResponsesWebSocketHelper`） |
|---|---|---|
| 渠道选择 | 握手前由 `Distribute` 选定（model 取自 query） | 首个 `response.create` 时选定，并锁定在连接上 |
| 进入 `controller.Relay` | 是，`RelayFormatOpenAIRealtime`，在 `Relay` 内 upgrade | 否，独立 controller |
| 中间件 | 握手时执行一次 | 每个事件都重新执行 TokenAuth + ModelRequestRateLimit |
| 计费 | 整条连接只走一次 `controller.Relay`（一次 `PrepareRequestBilling`），usage 由 `OpenaiRealtimeHandler` 在会话内处理 | 每个 `response.create` 独立预扣 / 结算 |
| 事件语义 | 双向透传 realtime 事件 | 解析 Responses 事件，识别终止事件和 stream_id |

## 4. 小结

| 入口 | 路由 | 控制器分支 | DTO | Adaptor 方法 | 错误格式 |
|---|---|---|---|---|---|
| OpenAI chat | `/v1/chat/completions` | `relayHandler` → `TextHelper` | `GeneralOpenAIRequest` | `ConvertOpenAIRequest` | OpenAI |
| Claude | `/v1/messages` | `ClaudeHelper` | `ClaudeRequest` | `ConvertClaudeRequest` | Claude（`type:error`） |
| Gemini | `/v1beta/models/*path` 等 | `geminiRelayHandler` | `GeminiChatRequest` | `ConvertGeminiRequest`（embedding 不转换） | OpenAI |
| Responses | `POST /v1/responses`（插件协议路由） | `relayHandler` → `ResponsesHelper` | `OpenAIResponsesRequest` | `ConvertOpenAIResponsesRequest` | OpenAI |
| Responses compact | `POST /v1/responses/compact` | 同上 | `OpenAIResponsesCompactionRequest` | 同上 | OpenAI |
| Responses WS | `GET /v1/responses` | `ResponsesWebSocket`（不进 `Relay`） | 每个事件一个 `OpenAIResponsesRequest` | 同上（仅原生上游） | WS 错误事件 |

一句话：`RelayMode` 只在 OpenAI 家族内部区分端点；Claude / Gemini 的 DTO、system prompt 结构、转换入口和错误体都不同，所以在 `RelayFormat` 层单独分支。Responses 虽然也是 OpenAI 家族，但有独立的 DTO、转换方法、响应处理器和 WebSocket 模式。

## 相关代码

- `controller/relay.go` — `Relay` / `relayHandler` / `geminiRelayHandler` / `writeRelayError` / `writeRelayStreamError` / `RelayTaskPluginEndpoint`
- `controller/responses_websocket.go` — `ResponsesWebSocket` / `newResponsesWSRequestRunner`
- `router/relay-router.go`、`router/task-plugin-protocol-router.go`、`router/main.go` — 路由注册（宿主协议端点由 `SetTaskPluginProtocolRouter` 循环注册）
- `pkg/jsplugin/routing.go` — `hostProtocols` 表 / `HostProtocols`（`/v1/responses`、`/v1/videos`、`/v1/images/*` 的路径定义）
- `middleware/task_plugin.go` — `RouteTaskPluginEndpoint` / `lookupTaskPluginEndpoint` / `PinTaskPluginEndpoint` / `PrepareTaskPluginEndpoint`（插件分流）
- `plugins/tasks/`、`docs/plugin-api/v1.md` — 内置 JS 任务插件与插件 API 规范
- `relay/helper/valid_request.go` — `GetAndValidateRequest` 及各协议的校验函数
- `relay/common/relay_info.go` — `GenRelayInfoClaude` / `GenRelayInfoGemini` / `GenRelayInfoResponses` / `GenRelayInfoResponsesCompaction`
- `relay/claude_handler.go` — `ClaudeHelper`（含本 fork 的缓存 / metadata 增量）
- `relay/gemini_handler.go` — `GeminiHelper` / `GeminiEmbeddingHandler`
- `relay/compatible_handler.go` — `TextHelper`
- `relay/responses_handler.go`、`relay/responses_request.go` — `ResponsesHelper` / `PrepareResponsesRequest` / `ConsumeResponsesQuota`
- `relay/chat_completions_via_responses.go` — `textRequestViaResponses` / `relayResponsesRequest`
- `relay/responses_websocket.go` — `ResponsesWebSocketHelper` / `runCall` / `restoreConnectionContext` / `selectResponsesWSChannel`
- `relay/websocket.go` — `WssHelper`（realtime）
- `relay/channel/{openai,claude,gemini,advancedcustom}/` — 各 Adaptor 的 `Convert*` 与按 `RelayFormat` 分支的响应处理器
- `relaykit/relayconvert/` — `ConvertRequest` / `ConvertResponse` 与转换器注册（`text_converter_registry.go`）
- `service/openai_chat_responses_mode.go`、`setting/model_setting/global.go` — `ChatCompletionsToResponsesPolicy`
- `model/channel_constraint.go` — `FilterResponsesWebSocket`
