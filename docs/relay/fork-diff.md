# 团队分支与上游的差异（fork diff）

本文档梳理当前团队分支相对上游 QuantumNous new-api 的主要改动，重点是 **relay 链路**（路由 → 中间件 → `controller.Relay` → `relay/` → 结算），其余后端模块只做简述。前端（`web/`）、`.my-rules/`、`.comate/`、`CHANGELOG.md` 与测试不在本文范围内。relay 通用流程见 [overview.md](./overview.md)，渠道分发见 [distribute.md](./distribute.md)。

## 0. 概览

| 项 | 值 |
|---|---|
| 上游基线 | `34003e9c2`（2026-10-25，`test: stabilize channel affinity cache keys (#8009)`，对应 upstream v1.0.0-rc.47） |
| 团队提交 | `34003e9c2..HEAD` 共 186 个非 merge 提交（aizhendong 160、120L021101 15、cape-zck 6、azd1996 5） |
| 全量 diff | 532 个文件，+74673 / −1468 |
| 排除 `web/` 后 | 303 个文件，+41870 / −751 |
| 再排除测试、`.my-rules/`、`.comate/` | 190 个文件，+24894 / −667 |

部分提交早于基线日期（2026-07 ~ 10 月的 csl_hourly、logshipper、Claude metadata 等），是 `7a42c7b04 chore(release): v0.0.9 re-baseline onto upstream v1.0.0-rc.47` 时从旧分支移植过来的，提交信息里常带 `(port xxxxxxx)`。

复现方法：

```bash
git log --no-merges --format='%h %ad %an %s' --date=short 34003e9c2..HEAD
git diff --stat 34003e9c2 HEAD -- . ':!web' ':!.my-rules' ':!.comate' ':!*_test.go'
git diff 34003e9c2 HEAD -- controller/relay.go middleware/distributor.go relay/
```

## 1. relay 链路改动

### 1.1 插入点总览

下图沿用 overview.md 的主流程，`[F…]` 标出团队新增或修改的位置，编号对应 1.2 ~ 1.9 节。

```
HTTP Server
  └─ [F1] router.WrapRelayBasePath (RELAY_BASE_PATH 前缀白名单)
  └─ [F1] PrometheusMiddleware (ENABLE_METRICS)
Router /v1, /v1beta, /pg
  ├─ SystemPerformanceCheck            [F1] 过载拒绝写错误日志 + 指标
  ├─ TokenAuth                         [F2] 写入 token 绑定的 customer_id
  ├─ ModelRequestRateLimit
  ├─ RelayShutdown                     [F1] 新增：在途请求登记，优雅停机
  └─ Distribute
       ├─ [F2] prepareClaudeMetadataUserIDForRouting
       │       ├─ prepareExtractedSessionIdentity（客户自定义会话身份）
       │       ├─ PrepareOriginalRequestChannelAffinity（冻结亲和性输入）
       │       └─ 预合成 Claude metadata.user_id（只存 context，不改 body）
       ├─ SelectChannelForRequest
       │       ├─ [F3] 会话路由过滤（behind-cdnaigw_ 分组，标准/“-非标”渠道池）
       │       └─ [F3] 软 pin（retry-override 同渠道重试）
       └─ SetupContextForSelectedChannel
               └─ [F4] ResolveChannelParamOverride（合并参数覆盖模板）
controller.Relay
  ├─ PrepareRequestBilling
  └─ 重试循环
       ├─ [F4] keyRename.restore / apply（request_key_rename，DTO 解析前改 key）
       ├─ getChannel → CacheGetRandomSatisfiedChannel  [F3] pin 优先 / 会话路由
       ├─ XxxHelper（relay/）
       │    ├─ [F5] 会话 ID 记录、prompt_cache_key 注入、Claude metadata 注入
       │    ├─ ConvertXxxRequest → RemoveDisabledFields
       │    ├─ ApplyParamOverride + [F4] PendingRetryRewrite
       │    ├─ [F5] Claude 缓存断点优化 / 1h TTL / clear_at / 缓存骨架
       │    ├─ DoRequest → DoApiRequest
       │    │    └─ [F6] 代理池选路、tp/force_http、连接耗时、上游 request id、
       │    │           停机可取消 context、DryRunCapture
       │    └─ DoResponse
       │         └─ [F7] 200-body retry guard、预提交缓冲、response_filter、
       │                客户端断开不再中止上游、Bedrock 时延、Claude usage 校验
       ├─ 失败：[F1] 停机中断短路 → [F8] maybeApplyRetryRuleFallback
       │        → DecideRelayRetry → ProcessChannelError [F8] 错误签名/指标
       └─ 成功：PostTextConsumeQuota [F9] 统计口径、Prometheus、代理 TTFT
```

### 1.2 [F1] 入口、停机与过载

**优雅停机（在途请求跟踪）** — `08ade7240`、`15061f56a`

- 做什么：进程收到退出信号后先停止接新 relay 请求，等待在途请求完成；超时后强制取消上游调用，并把被中断的请求在日志里标记为 `process_shutdown`。
- 为什么：滚动发布时 SSE 长连接会被直接截断，日志里看不出是“网关重启”还是“上游故障”，还可能误封渠道。
- 插入点：
  - 新中间件 `middleware.RelayShutdown`（`middleware/relay_shutdown.go`），挂在 `/v1` HTTP 组、`/v1beta`、`/pg` 的 `Distribute` 之前。它调用 `common.RelayRequests.Begin` 登记请求；进入 draining 状态后，新请求直接返回 503 `server_shutdown`。
  - `common/relay_shutdown.go`：`RelayRequestRegistry`（`Begin/Drain/ForceCancel/Wait`）、`RelayUpstreamContext`（基于 `context.WithoutCancel`，**只响应停机、不响应客户端断开**）、`ProcessShutdownFromContext`、`TrackRelayCloser`。
  - 上游请求改用 `http.NewRequestWithContext(common.RelayUpstreamContext(...))`（`relay/channel/api_request.go`）。AWS（`relay/channel/aws/relay-aws.go`）和 Vertex 取 token（`relay/channel/vertex/service_account.go`）也接入了停机取消。
  - `controller.Relay` 的重试循环里，如果 `ProcessShutdownFromContext` 不为空，就生成 `ErrorCodeProcessShutdown`（跳过重试）并 `break`；`service.ProcessChannelError` 对这类错误**不自动禁用渠道**。任务提交路径（`executeTaskSubmissionWith`）做了同样处理。
  - `main.go`：依次执行 `RelayRequests.Drain()` → `srv.Shutdown` → `RelayRequests.Wait`；超时后 `ForceCancel` + `srv.Close`，再按 `SHUTDOWN_CLEANUP_TIMEOUT_SECONDS`（默认 60）等待日志和结算的收尾工作。
  - `middleware/stats.go` 的活跃连接计数改由 `common.BeginRelayRequest/CompleteRelayRequest` 维护（`common/http_runtime_stats.go`）。

**过载拒绝留痕** — `04aff3e4f`

- `middleware.SystemPerformanceCheck`（`middleware/performance.go`）返回 503 之前写一条错误日志（`other.admin_info.system_overload` 记录 CPU/内存/磁盘用量和阈值），同时上报 `prommetrics.RecordError`。
- 新增 `performance_setting.MonitorOverloadSamples`（默认 3），表示连续多少次采样超阈值才拒绝，设为 0 表示关闭过载保护。

**RELAY_BASE_PATH 二次挂载** — `2c1ed25b5`、`51d977bc9`、`05f8f33a7`

- `router/relay_base_path.go` 的 `WrapRelayBasePath`：设置 `RELAY_BASE_PATH` 后，服务会在该前缀下再挂载一次，但只放行 `/v1/`、`/v1beta/`、`/mj/`、`/suno/`、`/kling/`、`/jimeng` 和 `/api/log/hourly`、`/api/log/self/hourly`，其他路径返回 JSON 404。这样外部网关可以加前缀转发过来，又不会暴露管理接口。

**Prometheus** — `0be7160ac`、`87dc28ab6` 等

- 设置 `ENABLE_METRICS=true` 时，在 `METRICS_PORT`（默认 9090）单独开 `/metrics`，并挂上 `middleware.PrometheusMiddleware`。指标定义在 `pkg/prom_metrics/metrics.go`。relay 失败样本在 `controller.Relay` 的 defer 中记录，成功样本在结算点记录（见 F9）。

### 1.3 [F2] 客户身份与会话身份（Distribute 前段）

**客户识别 `common.CustomerFromContext`**（`common/trace_tag.go`）— `ea0050ce6`、`8fa4f36a4`、`bb47578f9`

按以下优先级确定客户：

1. 请求头 `x-bce-aigw-trace-tag`：下游网关用 SIV（HMAC-SHA256 + AES-256-CTR）加密的 `downstream_request_id|customer_api_key_id`，密钥来自 `AIGW_TRACE_TAG_KEY`（64 位 hex）；
2. API token 绑定的 `customer_id`：`TokenAuth` 中 `SetupContextForToken` 写入 `ContextKeyTokenCustomerID`（`middleware/auth.go`）；
3. 用户级绑定 `ContextKeyUserCustomerID`。

客户 ID 会被下游多处使用：日志的 `customer_id/customer_name/downstream_request_id` 列、客户统计折扣（F9）、会话身份提取、会话路由开关、Claude 缓存优化策略，以及 Prometheus 错误标签。

**Claude metadata.user_id 预合成 + 自定义会话身份** — `6e874cc39`、`d81a2a43d`、`e02557e5c`、`1585fb5f4`、`e0a4f0b32`、`7a6aa6842`、`61ef1b007`

- 为什么：上游（Anthropic/Bedrock 中转）依赖 `metadata.user_id` 中的 session_id 做会话粘性和缓存命中。非 Claude Code 客户端不会带这个字段，所以需要网关按“同一会话保持稳定”的规则合成一个。
- 插入点：`middleware.Distribute` 在选渠道前调用 `prepareClaudeMetadataUserIDForRouting`（`middleware/distributor.go`），只对 `/v1/messages` + JSON 请求生效：
  1. `prepareExtractedSessionIdentity`：读取客户配置的 `SessionIdentityConfig`（`model.GetCustomerSessionIdentity`），用 `common.ResolveSessionIdentity` 提取会话 ID。提取源支持 `metadata_user_id` / `request_header` / `gjson` / `regex`，可选 `xxhash64`、`sha1_16` 变换，`on_empty` 取值 `legacy|stable|none`（`common/session_identity.go`）。只有来源为 `header` 或 `custom:*` 的稳定身份才会写入 `ContextKeyExtractedSessionID`，供渠道亲和性使用。
  2. `service.PrepareOriginalRequestChannelAffinity`：**冻结**原始请求的亲和性 key 来源值（`service/channel_affinity.go` 的 `originalChannelAffinity`）。这样后续合成 metadata、key rename、重试改写都不会改变亲和性匹配结果；`ExtractedSessionID` 优先于规则自带的 key source。
  3. `common.PrepareClaudeMetadataUserIDWithResolution`（`common/claude_metadata_user_id.go`）生成 Claude Code 格式的 `{"device_id","account_uuid","session_id"}`，**只放进 context**（`ContextKeyClaudeMetadataUserID` / `...Source`），不改原始 body。
- 真正写入出站 body 的位置在 `relay.ClaudeHelper`（见 F5）。客户端已经自带 `user_id` 时不覆盖。
- 开关：`metadata_injection_disable_setting`（按分组+模型的规则，**命中即关闭**注入，默认开启）；客户级配置项 `Customer.SessionIdentity`。管理端提供 `/api/customer/session_identity/test` 用于试算。
- 详细说明见 `docs/session-identity-extraction.md`。

### 1.4 [F3] 渠道选择：会话路由与软 pin

**behind-cdnaigw 会话路由（标准 / 非标渠道池）** — `752ced913`、`2d546e1e2`、`4efc0a8bd`、`c17697f59`

- 做什么：对名称以 `behind-cdnaigw_` 开头的分组，根据“原始请求有没有匹配到亲和性 key”把请求分成标准请求和非标请求。有会话 key 的走标准渠道；无会话 key 的走名称以 `-非标` 结尾的渠道。如果该分组+模型下没有启用的非标渠道，就退回标准池。
- 插入点：
  - `service/session_routing.go`：`sessionRoutingFilters` 会追加一个 `dto.FilterSessionRouting` 过滤器（`dto/channel_constraints.go` 新增 `NonstandardSession` 字段），`model/channel_constraint.go` 按 `strings.HasSuffix(ch.Name, "-非标")` 判定；`getSessionRoutedChannel` 替换了 `CacheGetRandomSatisfiedChannel` 中两处 `model.GetRandomSatisfiedChannel` 调用；重试时，非标请求可以进入标准池的最高优先级。
  - `service.SelectChannelForRequest`（`service/channel_select.go`）：亲和性命中的渠道如果因为会话分类变化而不再满足条件（`sessionRoutingBindingChanged`），就清除旧绑定并记录 `rebind` 事件；strict 模式下这种情况**不**报 `strict_session_binding_unavailable`。
  - Responses WebSocket 锁定渠道后，每个事件都会通过 `service.SessionRoutingAllowsChannel` 复核，不满足时返回 403，要求客户端重连（`relay/responses_websocket.go`）。
  - `model.HasEnabledNonstandardChannel`（`model/channel_satisfy.go`）。
- 开关：`session_routing_setting.group_enabled`（按分组关闭，未配置视为允许）；客户级 `Customer.SessionRoutingModelPrefixes`（`model.CustomerSessionRoutingEnabledForModel`），客户在该模型上关闭时强制走标准池。
- 配套：`controller.CopyBehindCdnAigwChannel`（`POST /api/channel/copy_behind_cdnaigw/:id`）一次性复制渠道，并创建零倍率分组和无限额度 key；渠道保存时会校验同组只能有一个上游厂商（`validateChannelGroupNaming`）。设计记录见 `docs/behind-cdnaigw-session-routing-plan.md`。

**软 pin** — `a1677191c`

- `service/channel_pin.go`：`SetPinnedChannel/ClearPinnedChannel/resolvePinnedChannel`。`CacheGetRandomSatisfiedChannel` 开头会优先返回 pin 住的渠道，渠道不可用时退回正常选择。它与 token 的 `specific_channel_id` 硬 pin 不同：软 pin 不会禁用重试。目前只有 retry-override 的 `retry_same_channel` 使用（F8）。`controller.Relay` 在每次 `getChannel` 之后都会调用 `ClearPinnedChannel`，所以 pin 只生效一次。

**亲和性与缓存优化的覆盖自检** — `operation_setting.CheckClaudeCacheAffinityCoverage`：如果全局配置了 Claude 缓存优化规则，但没有任何亲和性规则能匹配 Claude 模型，就在启动时或配置变更时打印告警。

### 1.5 [F4] 请求改写：覆盖模板、key rename、重试改写

这一组机制的细节见 [request-override.md](./request-override.md)，这里只列它们在链路中的位置：

- **参数覆盖模板库**（`ffaec9e75`、`43ea17efd`、`2c492419f`）：`override_template_setting` 中维护命名模板。渠道通过 `param_override_template_refs` 引用模板，`service.ResolveChannelParamOverride` 在 `SetupContextForSelectedChannel` 时把模板、渠道自身覆盖和亲和性模板合并。保存时有校验（`4350b8dce`）。
- **param override 引擎增强**（`relay/common/override.go`）：单个操作失败时跳过该操作而不让整个请求失败（fail-open，`return_error` 例外，`64787cec8`）；`set` 支持 `skip_missing`（`c5a88d265`）；新增 `generate_random_id` 模式，用于打散 `rs_` id 配对（`d50073141`、`c0c4910db`）；`EvaluateConditions` 对外导出，供 retryrule 复用；审计行按数组下标折叠（`relay/common/override_audit_fold.go`，`c64669191`）。
- **request_key_rename**（`13a34a406`）：在 **DTO 解析之前**重命名请求 body 中的 key（例如 Gemini 的 `file_data` → `fileData`），避免 DTO 不认识的 key 被丢掉。实现见 `controller/request_key_rename.go` 的 `requestKeyRenameState`：每次重试先 `restore` 回客户端原始 body，选定渠道后再 `apply`，然后重新执行 `helper.GetAndValidateRequest` 和 `RelayInfo.SetRequest`。因为 rename 可能改变 stream 模式，Claude 的 SSE keepalive 会等 rename 完成后再启动；如果 SSE 已经开始输出，就禁止把请求改成非流式。规则实现在 `relay/common/request_key_rename.go`，渠道配置字段为 `request_key_rename` / `request_key_rename_template_refs` / `request_key_rename_models`。改写结果写入日志 `other.request_key_rename`。
- **PendingRetryRewrite**：retry-override 命中后暂存的改写操作。各 helper 中原有的 `if len(info.ParamOverride) > 0` 条件统一改为 `|| len(info.PendingRetryRewrite) > 0`（compatible、claude、gemini、responses、chat-via-responses、alpha_search）。`ApplyParamOverrideWithRelayInfo` 末尾调用 `applyPendingRetryRewrite`，执行一次后清空。

### 1.6 [F5] 协议 Helper 内：会话 ID、缓存优化、骨架

**会话 ID 记录** — `4610a52ff` ~ `371a13619`、`e32bde848`

- `relay/session_id.go` 的 `recordRequestSessionID`：Claude 取最终出站 `metadata.user_id` 中的 session_id；Chat 取 `prompt_cache_key`；Responses 依次取 `prompt_cache_key`、`client_metadata.session_id`。取不到时写入哨兵值 `notfound`。结果写入日志的 `session_id`（已建索引的真实列）和 `other.session_id_source`。

**OpenAI prompt_cache_key 注入** — `c64e3ddb8`

- `relay/openai_prompt_cache_key.go`：请求没有 `prompt_cache_key` 且命中 `prompt_cache_key_injection_setting`（分组+模型）时，用 `模型 + API key + 会话锚点` 派生出 `gw-` 前缀的 key。Chat 的锚点是前两条消息；Responses 的锚点优先取 `client_metadata.session_id`，否则用 instructions + 首个 input。注入点分别在 `relay/compatible_handler.go` 和 `relay/responses_handler.go`，均在 Convert 之前。

**Claude 出站 body 加工**（`relay/claude_handler.go` 的非透传分支，执行顺序如下）— `8f381906f`、`d81a2a43d`、`dcc29ffe3`、`c64e3ddb8`、`b2e5e5c94`、`c73d54540`、`7759a3ded`

1. `ConvertClaudeRequest` → `RemoveDisabledFields`；
2. **metadata.user_id 注入**：如果客户端没带，优先使用 Distribute 预合成的值，否则调用 `fillClaudeMetadataUserID` 现场合成（受 `metadata_injection_disable_setting` 控制）；
3. `ApplyParamOverrideWithRelayInfo`（包含 PendingRetryRewrite）；
4. 按最终模型解析缓存策略 `resolveClaudeCacheOptimization`：客户有 `ClaudeCacheOptimization` 配置时完全按客户配置，否则按 5 个全局开关分别判断；
5. 断点优化（`relay/claude_cache_breakpoint.go`，每一步都是 best-effort，出错只记日志、跳过该步）：
   - `fallback_cache_breakpoint_setting` → `addClaudeFallbackCacheBreakpoint`：完全没有断点的 prompt 补一个；
   - `cache_breakpoint_fix_setting` → `fixClaudeCacheBreakpoints`：把落在易变尾部提醒上的断点挪到前一个稳定块，易变特征由 `claude_volatile_tail_pattern_setting` 配置；
   - `stable_base_breakpoint_setting` → `addClaudeStableBaseBreakpoint`：在 tools/system 上打一个稳定的基础断点；
   - `retain_previous_breakpoint_setting` → `retainClaudeCacheBreakpoints`：沿用同一会话上一轮的断点位置，状态保存在 `relay/claude_cache_breakpoint_state.go`（`cachex.HybridCache`，key 带客户 ID）；
6. `prepareClaudeTurnScopedMessages`：处理 `clear_at` 消息，补上 beta 头并去掉不允许出现的 cache_control（`relaykit/dto/claude.go` 新增 `ClearAt` 字段）；
7. `extended_cache_ttl_setting` → `forceClaudeCacheControlTTL`：把所有断点的 TTL 改为 `1h`，并追加 `extended-cache-ttl-2025-04-11` beta；
8. 记录 session ID 和缓存骨架。

透传模式（全局 `PassThroughRequestEnabled` 或渠道 `PassThroughBodyEnabled`）下以上步骤都不执行，只在骨架上标记 `pass_through`。

**缓存骨架（cache skeleton）** — `9e9ffe97f`、`e831b6ce5`、`8d459765c`、`77033a40b`、`791dbf7fa`

- `relay/cache_skeleton.go`：每次尝试结束时（无论成败），由 `finishCacheSkeleton` 记录出站 body 的前缀结构哈希、断点位置、累计前缀哈希、基线覆盖与优化后覆盖，以及 usage，写入 ClickHouse 表 `cache_skeletons`，用于会话缓存命中和损失诊断（`model/cache_skeleton*.go`）。覆盖范围：Claude、Chat Completions、Responses、chat-via-responses。
- 开关：仅当日志库为 ClickHouse 且 `CACHE_SKELETON_ENABLED`（默认 true）时启用。`CACHE_SKELETON_TTL_DAYS`（默认 14）、`CACHE_SKELETON_STORAGE_POLICY`。

**全链路预览（dry-run）** — `7759a3ded`、`2bf8aceb6`

- `RelayInfo.DryRunCapture` 不为空时，`DoApiRequest` 只构造请求、**不发送**：由 `captureUpstreamRequest` 记录 method/URL/脱敏后的 header/body，并返回一个空的 200 响应；`ClaudeHelper` 在 DoRequest 之后直接返回。入口是 `relay.PreviewClaudeRelay`（`relay/claude_relay_preview.go`），对应管理端的客户缓存优化测试 `/api/customer/cache_optimization/test`。预览时可通过 `ContextKeyClaudeCacheOptimizationPreviewOverride` 使用尚未保存的配置。

### 1.7 [F6] DoRequest：代理池与上游请求

改动集中在 `relay/channel/api_request.go`（`DoApiRequest` / `DoFormRequest` / `doRequest`）：

- **代理池**（`cafc9c1a6`、`de1902817`、`3f873fed9`、`ef04654e4`、`6228fa9d3`）：全局代理表在 `system_setting.ProxySetting`（`proxy_setting`，条目字段包括 alias、类型 `normal|tp|force_http`、锁定、描述）。渠道通过 `proxy_aliases` 引用代理，由 `service.ResolveChannelProxyMode`（`service/proxy_health.go`、`service/proxy_ttft.go`）选择：
  - `proxy_routing_mode=priority`：严格按优先级故障转移；
  - `ttft`：根据 TTFT 和连接耗时按概率分流，阈值见 `ProxyTtftRoutingConfig`；
  - `equal`：在可用代理之间均分；
  - 为空时沿用旧字段 `proxy_ttft_routing_enabled`。
  
  所有 alias 都不可用时退回渠道的 `proxy` 字段。
- **被动健康检查**：通过 `httptrace` 采集连接建立耗时；拿不到连接计为失败，连续 3 次失败进入 60 秒冷却（`service.RecordProxyConnectResult`）。停机强制取消导致的失败不计入。
- **代理类型改写**：`tp` 类型会把 https 降为 http，并带上 `scheme`、`host`、`X-Tp-Authorization` 头（`applySchemeHeaderProxyRewrite`）；`force_http` 只做降级。AWS Bedrock 渠道禁止使用 tp 代理（`0cc1aca76`）。
- 实际使用的代理写入 `RelayInfo.UsedProxyURL/UsedProxyAlias` 和 gin context，日志中记为 `admin_info.proxy`（`f7b26b3d5`）。
- **上游 request id**（`f7faeac9c`、`c73d54540`）：渠道可以用 `upstream_request_id_header` 指定从哪个响应头读取上游 request id（默认 `X-Oneapi-Request-Id`），读到的值通过 `X-Upstream-Request-Id` 回传给客户端（`service/http.go` 中有对应的防覆盖处理）。
- 停机可取消的 context 和 DryRunCapture 见 F1、F5。

### 1.8 [F7] DoResponse：响应处理

- **200-body retry guard**（`b1834741c`、`a127752a6`）：有些上游在 200 响应的 body 里返回限流等错误，导致常规重试无法触发。
  - 非流式：OpenAI chat、Responses、chat-via-responses 在写回客户端之前调用 `retryBodyGuardError`（`relay/channel/openai/retry_body_guard.go`），最多检查 16KB，用 retry-override 规则的 phase2（`response_body`）匹配；命中则返回一个可重试的错误。
  - 流式：`precommitGuard` 先缓冲开头的若干 chunk，直到出现首个真实内容 chunk，或达到 `retry_override_stream_precommit_chunks` 上限（默认 3）才提交给客户端。缓冲期间命中规则时，客户端还没收到任何数据，可以干净地回退到其他渠道，被放弃的这次尝试也不计费。渠道没有配置 retry_override 时，guard 一开始就处于已提交状态，不做任何缓冲。
- **response_filter**（`bd24a7bdf`）：渠道配置 `response_filter` 后，删除上游成功响应中的指定字段，例如 Azure 的 `content_filter_results`。规则含 `.` 或 `#` 时按路径精确删除，否则递归删除同名 key。实现见 `relay/common/response_filter.go`，在 OpenAI adaptor 的流式（`helper.go`、`relay_responses.go`）和非流式路径中生效。
- **客户端断开后保持上游流**（`42e05e013`、`a2a981bdd`）：`helper.StreamScannerHandler`（`relay/helper/stream_scanner.go`）的扫描 context 改为基于 `RelayUpstreamContext`。上游原本在客户端断开时立即关闭上游流；现在默认**继续读完上游**，拿到最终 usage 后照实计费。只有命中 `client_disconnect_setting.rules`（token 名 + 模型，都必须填写）的请求才会立即中止。停机取消单独处理，结束原因记为 scanner error。
- **Bedrock 时延对比**（`fd1a1bc22`、`5b8d016cf`、`89c70e7ec`）：从流尾事件的 `amazon-bedrock-invocationMetrics` 中读取 `firstByteLatency/invocationLatency`，写入 `RelayInfo.UpstreamFirstByteLatencyMs/UpstreamInvocationLatencyMs`。AWS 渠道以及通过 Anthropic 兼容端点透传 Bedrock 事件的 Claude 渠道都会读取（`observeBedrockInvocationMetrics`）。结果用于日志 `admin_info.upstream_latency` 和指标 `RecordRelayUpstreamDelta`。
- **Claude 流式 usage 校验**（`aab7d11b1`）：`relay/common/stream_usage_check.go` 的 `StreamUsageCheck` 比较 `message_start` 和 `message_delta` 两次上报的输入侧 usage（input、cache_creation、cache_read）。两者不一致时，在日志 `admin_info.usage_check` 中标记，并上报 `RecordUsageCheck` 指标。**只用于诊断，不影响计费。**
- **Claude 容错**：`dto.ClaudeMediaMessage.UnmarshalJSON` 兼容上游把 `message` 字段写成字符串的情况，同时用 `warnClaudeStringMessage` 记录告警（`e2f114fcc`）。
- **图片 token 预估兜底**（`2cbf0415b`、`e1b12c70a`）：图片无法解码时不再直接失败，而是按最高档预估，由上游判断图片是否有效（`service/token_counter.go`、`tokenkit/image.go`）。

### 1.9 [F8] 重试循环：retry-override

- 做什么：渠道级的“错误触发改写重试”。每条规则分四个阶段：phase1 请求条件、phase2 响应条件（`status_code` / `error_message` / `response_body` 等）、phase3 请求改写（param override 操作）、phase4 动作。规则按顺序匹配，**第一条命中的规则决定结果**（`relay/retryrule/retryrule.go`，条件判断复用 `relaycommon.EvaluateConditions`）。
- phase4 动作：
  - `retry_same_channel`（默认）：软 pin 当前渠道，`ResetRetryNextTry` 后再试一次，**不消耗 RetryTimes**；每个请求只能用一次（`RetryFallbackDone`）。
  - `fallback_next_channel`：暂存改写后进入下一个渠道，可以多跳，次数受 RetryTimes 限制。
  - `return_error`：停止重试，返回配置的状态码、消息和响应头（`NewAPIError.ResponseHeaders`，由 `writeRelayError` 写出，`ff8d3a451`）。
- 插入点：`controller.Relay` 失败分支中，在 `DecideRelayRetry` **之前**调用 `maybeApplyRetryRuleFallback`（`controller/retry_fallback.go`）。命中重试或回退时直接 `continue`，绕过常规的“不可重试”判断（包括 200-body 场景）。`return_error` 会等错误日志按上游原始状态写完之后，再改写返回给客户端的错误。
- 配置：渠道 `retry_override`、`retry_override_template_refs`（规则顺序为模板规则在前、渠道规则在后，见 `service.EffectiveRetryOverrideRules`）、`retry_override_stream_precommit_chunks`。
- 审计：命中时写一条仅管理员可见的日志，类型为 `LogTypeRetryOverride = 8`（`model.RecordRetryOverrideLog`）；错误日志写入 `retry_triggered` 列和 `admin_info.retry_override`（`9272210e7`、`3ca95eab8`）。`6f004de83` 修复了同渠道重试之后 return_error/fallback 规则失效的问题。

**错误分类**（`service.ProcessChannelError`，`service/relay_error.go`）— `86f1a78dc`、`413cc1001`、`1ef00e4a1`

- 每条错误日志都会经过 `service.ClassifyError` 计算 `error_signature/error_signature_hash/error_detailed_type/error_attribution/error_note`，`error_signature_hash` 双写到真实列。启用指标时上报 `RecordError`，customer 标签优先使用客户 ID。归一化规则支持在管理端编辑，并持久化到 option（`service/error_signature.go`，启动时由 `ApplyPersistedErrorSignatureRules` 加载）。

### 1.10 [F9] 结算与统计口径

> 涉及 `service/text_quota.go`，修改前请先阅读 `.agents/rules/billing.md`。

- **报表口径（不影响扣费）**（`0f9fa3796`、`f82a1edb3`、`076e1bc00`）：`PostTextConsumeQuota` 把计费公式重构为 `scaledBase`（分组倍率为 1、未乘 other-ratios 的基数）加上 `finalizeTextQuotaForGroupRatio`。用真实分组倍率算出的结果与原扣费逐字节一致；另外用 1、渠道 `stat_group_ratio`、客户折扣分别算出 `raw_quota`、`stat_quota`、`customer_stat_quota`，只写入日志 `admin_info`、ClickHouse 列和 `quota_data`，**不参与扣费**。分层计费路径用 `tieredCaliberQuota` 同步计算。渠道的 `stat_group_ratio` 现在为必填，且同一渠道内需保持一致（`076e1bc00`）。
- **客户折扣**：`model.ResolveCustomerModelDiscount` 按模型前缀做最长匹配，匹配不到时使用 `default_discount`。
- **价格兜底**：
  - 全局开关 `AllowUnsetModelRatio`（option）：开启后，未配置价格的模型按兜底倍率放行，相当于全站版的 `AcceptUnsetRatioModel`（`21b71ee6c`）；
  - `relay/helper/price.go`：`prefix/model-a` 这类带路径前缀的模型找不到价格时，回退到去掉前缀后的 `model-a` 的价格（优先级最低，`c6b04a541`）。
- **结算点指标**：`RecordRelay`（成功）、`RecordDrift`（请求模型与返回模型不一致，标签含客户 API key，`f34ecf106`、`c054e2d5e`）、`RecordUsageCheck`、`RecordRelayUpstreamDelta`、`RecordStatAmounts`；`RecordProxyTTFT` 把 TTFT 回灌给代理 TTFT 路由。`service/quota.go`（音频等路径）也补上了 `RecordRelay` 和 `RecordProxyTTFT`。
- **日志附加字段**（`service/log_info_generate.go`）：`node_name`、`relay_attempt`、`upstream_latency`、`proxy`、`lat`（毫秒级总耗时）、`session_id(_source)`、`usage_check`、`request_key_rename`。

### 1.11 其他 relay 相关小改动

- **按范围开启 debug**（`353e200a6`、`e19e01b53`、`c4baeb3ec`）：`logger.DebugActive(ctx)` 在全局 `DebugEnabled` 之外，还可以按 `debug_scope_setting`（routing group + 模型，支持前缀匹配）只对部分请求输出 debug。DEBUG 日志单独写入 `debug-*.log`（`d44f3d8b1`）。`DebugEnabled` 可以通过 option 在运行时切换（`fea612d3b`）。
- **AI 助手分组**：playground 可以使用 `ai_assistant_setting` 中配置的分组（`Distribute` 中的 `AIAssistantGroupEnabled`）；`controller.LLMChat` 通过临时内存 token 走完整的 relay 链路（`05aa29bb3`）。
- `relaykit/dto/channel_settings.go` 汇总了上述渠道级新字段：`proxy_aliases`、`proxy_routing_mode`、`proxy_ttft_routing_enabled`、`upstream_request_id_header`、`retry_override*`、`param_override_template_refs`、`stat_group_ratio`、`response_filter`、`request_key_rename*`。

## 2. 非 relay 后端改动（简述）

**日志与分析**
- 日志新增真实列：`session_id`、`downstream_request_id`、`customer_id`、`customer_name`、`node_name`、`error_signature_hash`、`retry_triggered`、`status_code`，以及报表口径列。ClickHouse 端加了 bloom_filter 跳数索引（`model/main.go`、`model/log.go`）。
- 管理端日志筛选新增：多值、包含/排除、状态码、错误关键词、trace/customer/retry 规则描述、节点名等；统计扫描合并、默认分页调小（`controller/log.go`、`15e7738ef`）。
- 日志分析弹窗：按 prompt 大小统计延迟、缓存命中率、成功率，模型漂移统计，覆盖影响错误率（`model/log_analysis.go`、`4297397cd`、`8ab1ad0fb`）。
- 会话视图：基于 ClickHouse `log_sessions` 表（支持 backfill），提供会话级 token、来源统计和缓存损失诊断（`model/log_session.go`、`model/cache_skeleton_analysis.go`、`model/cache_skeleton_loss.go`）。

**错误统计与告警**
- 错误统计页：错误签名聚合、签名别名（`error_signature_aliases` 表）、有序归因规则；可以由 AI 根据明细错误生成归一化规则，提示词可在界面编辑（`controller/error_stats.go`、`service/error_signature_suggest.go`、`df8a2f5ab`、`a06e782ef`）。
- 客户错误告警任务（`service/error_alert_task.go`，`error_alert_setting`）和用户余额低于阈值告警（`service/balance_alert_task.go`，`balance_alert_setting`，`balance_alert_states` 表）。告警通过如流发送（`pkg/ruliu/client.go`）。

**客户管理**
- `customers` 表：折扣、会话身份、会话路由模型前缀、Claude 缓存优化配置；内存缓存定时同步（`model/customer*.go`、`controller/customer.go`）。API token 和用户都可以绑定客户（`8fa4f36a4`、`bb47578f9`）。提供会话身份试算和缓存优化全链路预览接口（含 Diff 视图）。
- `quota_data` 增加 `customer_id` 维度，新增 `/api/data/customers` 客户统计；同时补齐渠道和客户口径金额（`model/usedata.go`）。

**额度策略**
- 按用户设置月度余额刷新策略（`user_quota_policies` 表，`service/quota_refresh_task.go`，`5140f54dc`）。

**AI 助手**
- 固定分组的 AI 助手客户端和配置（`controller/ai_assistant.go`、`ai_assistant_setting`）。多节点部署时，配置接口直接读数据库（`fb4f56eaa`）。

**自动调度（x_schedule）**
- VM/Prometheus 数据源、PromQL 规则模板、规则管理和结果预览，共 3 张 `x_` 前缀表（`controller/x_schedule.go`、`service/x_schedule.go`）。**目前只是阶段一，尚未接入真实路由**，见 `docs/auto-scheduling.md`。

**CSL hourly**
- `/api/log/hourly`、`/api/log/self/hourly`、`/api/log/monthly`：小时级和月度消费汇总，使用 `CSL_HOURLY_QUERY_KEY` 的 HMAC 签名鉴权（`middleware/csl_hourly_auth.go`）。数据源可以选 LOG_DB 中的 `csl_hourly` 表，也可以选 OmniDataSearch（`CSL_HOURLY_READER_*`，`model/csl_hourly_omni.go`）。

**日志双写（logshipper）**
- `pkg/logshipper`：把日志行双写到本地滚动文件，由 LoongCollector 采集进 ClickHouse 集群（`LOG_SHIPPER_*`）。

**指标与系统信息**
- `pkg/prom_metrics`：HTTP、relay、TTFT、错误、统计金额、漂移、usage 校验、代理延迟、上游时延差等指标。实例面板新增进程级 CPU/内存（`common/process_monitor.go`）。

**代理池管理**
- 代理条目的增删改查、健康状态，以及“哪些渠道引用了该代理”（`controller/proxy.go`、`/api/.../proxy_health`、`/proxy_channels`）。渠道统计弹窗展示 TTFT 分流情况（`GetChannelStats`）。

**渠道与模型管理**
- 渠道新增 `resource_type_id`（关联 `resource_types` 表），单渠道读取时返回脱敏 key（`key_masked`），支持复制渠道，提供 `/models_dev_suggestion`（从 models.dev 填充价格表达式，`controller/models_dev_pricing.go`）。

**部署与基础设施**
- `REDIS_KEY_PREFIX`：多租户共用 Redis 时给 key 加前缀（`common/redis.go`）。
- `SESSION_COOKIE_PREFIX`：同主机不同端口部署多个实例时隔离 cookie。
- 管理员创建用户时可选择同时生成默认 key。
- MySQL 5.6 兼容：JSON 列和索引长度（`ROW_FORMAT=DYNAMIC`，`78ecd34fa`）。
- `setting/config` 更新 slice/struct 类型配置时改为整体替换，不再合并（`c1246bda7`）。
- Dockerfile 注入构建版本号。

## 3. 新增数据表 / 列

主库（AutoMigrate，`model/main.go`）：

| 表 | 模型 | 用途 |
|---|---|---|
| `customers` | `Customer` | 客户、折扣、会话身份、会话路由、缓存优化配置 |
| `resource_types` | `ResourceType` | 渠道资源类型 |
| `x_schedule_datasource` / `x_schedule_rule_template` / `x_schedule_rule` | `XSchedule*` | 自动调度（阶段一） |
| `error_signature_aliases` | `ErrorSignatureAlias` | 错误签名别名 |
| `user_quota_policies` | `UserQuotaPolicy` | 月度余额刷新策略 |
| `balance_alert_states` | `BalanceAlertState` | 余额告警状态 |

主库新增列：`channels.resource_type_id`、`tokens.customer_id`、`users.customer_id`、`quota_data` 的 `customer_id/node_name/channel_stat_quota/customer_stat_quota`；`logs` 的新列见第 2 节。

日志库（仅 ClickHouse）：`cache_skeletons`、`log_sessions`（以及 `log_sessions_backfill`）；`csl_hourly`（LOG_DB 读路径）。

## 4. 配置项

**环境变量**

| 变量 | 作用 |
|---|---|
| `RELAY_BASE_PATH` | 在该前缀下二次挂载，仅放行 relay 和 hourly 接口 |
| `ENABLE_METRICS` / `METRICS_PORT` / `ERROR_METRIC_HIGH_CARD_LABELS` | Prometheus 导出（默认端口 9090）/ 错误指标是否带高基数标签 |
| `SHUTDOWN_CLEANUP_TIMEOUT_SECONDS` | 强制取消后等待收尾的时间（默认 60） |
| `AIGW_TRACE_TAG_KEY` | trace-tag 解码主密钥（64 位 hex） |
| `CACHE_SKELETON_ENABLED` / `_TTL_DAYS` / `_STORAGE_POLICY` | 缓存骨架记录 |
| `REDIS_KEY_PREFIX`、`SESSION_COOKIE_PREFIX` | 多实例隔离 |
| `LOG_SHIPPER_*` | 日志双写 |
| `CSL_HOURLY_QUERY_KEY`、`CSL_HOURLY_READER_*` | CSL hourly 鉴权 / 数据源 |

**option / `config.GlobalConfig` 注册项**（relay 相关）

| key | 作用 |
|---|---|
| `AllowUnsetModelRatio`、`DebugEnabled` | 未定价模型放行 / 运行时 debug |
| `debug_scope_setting` | 按分组+模型开启 debug |
| `client_disconnect_setting` | 客户端断开时中止上游的 (token 名, 模型) 白名单 |
| `session_routing_setting` | behind-cdnaigw 会话路由的分组开关 |
| `override_template_setting` | 参数覆盖 / retry / key rename 模板库 |
| `proxy_setting` | 全局代理表与 TTFT 路由阈值 |
| `metadata_injection_disable_setting` | 关闭 Claude metadata 注入（分组+模型） |
| `extended_cache_ttl_setting`、`cache_breakpoint_fix_setting`、`stable_base_breakpoint_setting`、`fallback_cache_breakpoint_setting`、`retain_previous_breakpoint_setting`、`claude_volatile_tail_pattern_setting` | Claude 缓存优化全局规则 |
| `prompt_cache_key_injection_setting` | OpenAI prompt_cache_key 注入 |
| `performance_setting.monitor_overload_samples` | 过载判定所需的连续采样次数 |

非 relay：`ai_assistant_setting`、`error_alert_setting`、`balance_alert_setting`。

**渠道级 `settings` 字段**：见 1.11 列表。
