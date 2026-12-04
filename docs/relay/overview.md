# Relay 请求核心流程

本文档梳理 new-api 中 relay（AI 请求转发）模块的通用处理链路，帮助理解一个请求从进入网关到返回客户端所经过的各个阶段。不涉及具体 provider 适配细节，仅以 OpenAI、Claude 两个渠道为例说明关键扩展点的实现方式。

## 端到端流程概览

```
Router → 中间件链（鉴权/限流/渠道分发） → Controller.Relay
  → 预扣费 → GetAdaptor（按渠道类型取适配器）
  → ConvertXXXRequest（DTO → 上游协议） → DoRequest（发送上游）
  → DoResponse（解析响应，流式/非流式） → 结算计费差额 → 返回客户端
```

失败时：按请求策略判断是否重试并更换渠道（`DecideRelayRetry`）→ 全部尝试结束后统一退款预扣额度（`RefundFailedRequestBilling`）→ 统一错误格式返回。

## 1. 路由与入口

- 路由注册：`router/relay-router.go` 的 `SetRelayRouter`，`/v1/chat/completions`、`/v1/messages`（Claude）、`/v1/embeddings` 等路径都注册在 `/v1` 分组下。
- 每个路由最终都调用同一个 controller 入口：

```go
controller.Relay(c, types.RelayFormat)
```

`RelayFormat`（`relaykit/types/relay_format.go`）标识请求的**入口协议 / 端点类别**。它既包含协议家族（`RelayFormatOpenAI`、`RelayFormatClaude`、`RelayFormatGemini`、`RelayFormatOpenAIResponses`、`RelayFormatOpenAIRealtime`），也包含按端点划分的类别（`RelayFormatEmbedding`、`RelayFormatRerank`、`RelayFormatOpenAIImage`、`RelayFormatOpenAIAudio`、`RelayFormatOpenAIAlphaSearch` 等），以及异步任务与 MJ 代理（`RelayFormatTask`、`RelayFormatMjProxy`）。在 OpenAI 兼容家族内部，更细的业务类型（chat/completions、embeddings、images、audio…）再由 `RelayMode` 区分（见第 3 节）。

## 2. 中间件链

relay 请求依次经过（顺序在 `relay-router.go` 中固定）：

1. `CORS` — 跨域
2. `DecompressRequestMiddleware` — 请求体解压
3. `BodyStorageCleanup`
4. `StatsMiddleware`
5. `RouteTag("relay")`
6. `SystemPerformanceCheck` — 系统负载保护
7. `TokenAuth`（`middleware/auth.go`） — API Key 鉴权
8. `ModelRequestRateLimit`（`middleware/model-rate-limit.go`） — 按模型限流
9. `Distribute`（`middleware/distributor.go`） — **渠道选择与分发**

`Distribute` 必须放在鉴权、限流之后，因为它依赖 `TokenAuth` 写入 context 的 token 分组/模型限制信息。

### 渠道选择

`Distribute` 解析请求体拿到 `model`，通过 `service.CacheGetRandomSatisfiedChannel` 按分组+模型选出可用渠道（支持渠道亲和性缓存、指定渠道 ID），选中后调用 `SetupContextForSelectedChannel` 把渠道 key、baseURL、类型写入 gin context。

## 3. Controller 分发

`controller.Relay`（`controller/relay.go`）进入后先用 `helper.GetAndValidateRequest` 解析并校验请求体、`relaycommon.GenRelayInfo` 构造贯穿全流程的 `RelayInfo`，再做预扣费（第 4 节），随后进入**重试循环**。每次尝试都按 `RelayFormat` 一级分流（switch 位于循环体内，换渠道后会重新执行）：

```go
switch relayFormat {
case types.RelayFormatOpenAIRealtime:
    newAPIError = relay.WssHelper(c, relayInfo)
case types.RelayFormatClaude:
    newAPIError = relay.ClaudeHelper(c, relayInfo)
case types.RelayFormatGemini:
    newAPIError = geminiRelayHandler(c, relayInfo)
default:
    newAPIError = relayHandler(c, relayInfo)
}
```

OpenAI 兼容格式（`default` 分支）内部再按 `RelayMode`（`relay/constant/relay_mode.go`，如 `RelayModeChatCompletions`、`RelayModeEmbeddings`、`RelayModeImagesGenerations`）二级分发到 `relay.TextHelper`（chat/completions）、`relay.EmbeddingHelper`、`relay.ImageHelper`、`relay.RerankHelper` 等。

## 4. 预扣费（请求前）

在真正调用上游之前，`controller.Relay` 调用 `relay.PrepareRequestBilling`（`relay/request_billing.go`）完成请求前计费准备，其内部：

1.（可选）敏感词检查（`service.CheckSensitiveText`），命中即终止
2. 估算 token 数（`service.EstimateRequestToken`）
3. 计算价格（`relay/helper/price.go` 的 `ModelPriceHelper`）；若命中免费模型则跳过预扣
4. 预扣额度（`service.PreConsumeBilling`，`service/billing.go`），生成 `BillingSession` 挂到 `relayInfo.Billing`

预扣发生在渠道选定、上游调用之前，目的是防止并发请求在结算前无限消耗额度。失败时由 `defer relay.RefundFailedRequestBilling` 统一兜底：它调用 `relayInfo.Billing.Refund(c)` 退还预扣额度，并按需计违规费用（`service.ChargeViolationFeeIfNeeded`）。已结算的 `BillingSession` 不会重复退款。

## 5. Adaptor：渠道适配的核心抽象

每个渠道（provider）通过实现 `Adaptor` 接口（`relay/channel/adapter.go`）接入系统：

```go
type Adaptor interface {
    Init(info *relaycommon.RelayInfo)
    GetRequestURL(info *relaycommon.RelayInfo) (string, error)
    SetupRequestHeader(c *gin.Context, req *http.Header, info *relaycommon.RelayInfo) error
    // 各协议 / 端点的请求转换：客户端 DTO → 上游协议
    ConvertOpenAIRequest(c *gin.Context, info *relaycommon.RelayInfo, request *dto.GeneralOpenAIRequest) (any, error)
    ConvertClaudeRequest(c *gin.Context, info *relaycommon.RelayInfo, request *dto.ClaudeRequest) (any, error)
    ConvertGeminiRequest(c *gin.Context, info *relaycommon.RelayInfo, request *dto.GeminiChatRequest) (any, error)
    ConvertEmbeddingRequest(...) (any, error)
    ConvertRerankRequest(...) (any, error)
    ConvertAudioRequest(...) (io.Reader, error)
    ConvertImageRequest(...) (any, error)
    ConvertOpenAIResponsesRequest(...) (any, error)
    DoRequest(c *gin.Context, info *relaycommon.RelayInfo, requestBody io.Reader) (any, error)
    DoResponse(c *gin.Context, resp *http.Response, info *relaycommon.RelayInfo) (usage any, err *types.NewAPIError)
    GetModelList() []string
    GetChannelName() string
}
```

> 异步任务类渠道（视频 / 图像生成等）实现的是同文件里的另一套 `TaskAdaptor` 接口，带独立的 `EstimateBilling`/`AdjustBilling*` 计费方法和 `FetchTask`/`ParseTaskResult` 轮询方法，走 `controller.RelayTask` 的提交流程（见第 11 节）。

`GetAdaptor(apiType int)`（`relay/relay_adaptor.go`）按渠道的 `ApiType` 常量 switch 返回具体实例（如 `&openai.Adaptor{}`、`&claude.Adaptor{}`），调用方在业务 Helper（如 `TextHelper` 底层的 `compatible_handler.go`）中执行：

```go
adaptor := GetAdaptor(info.ApiType)
adaptor.Init(info)
```

## 6. 请求转换：DTO → 上游协议

`ConvertXXXRequest` 是每个 provider 扩展的核心方法，负责把客户端协议的 DTO 转成该 provider 原生协议结构。

**OpenAI**（`relay/channel/openai/adaptor.go` `ConvertOpenAIRequest`）：因为 OpenAI 本身即目标格式，这里主要做兼容性微调——按渠道类型清理不支持的字段（如非 OpenAI/Azure 渠道清空 `StreamOptions`）、特殊模型名后缀处理、reasoning effort 映射等，属于"透传 + 差异修正"。

**Claude**（`relay/channel/claude/adaptor.go` `ConvertOpenAIRequest` → `RequestOpenAI2ClaudeMessage`，定义于 `relay/channel/claude/relay-claude.go`）：需要做真正的结构映射——OpenAI 的 `messages`/`tools`/`tool_choice` 转换为 Claude 的 `system` + `messages` + `tools`，包括角色映射、多模态 content block 转换、tool_use/tool_result 语义转换。

若客户端直接使用 Claude 协议（`/v1/messages`），则走反方向：对 Claude Adaptor，`ConvertClaudeRequest` 是恒等直传；对 OpenAI Adaptor，则需要实现 Claude → OpenAI 的反向转换。

转换后的请求体统一经过字段过滤（`RemoveDisabledFields`）、渠道参数覆盖（`ApplyParamOverrideWithRelayInfo`）、`common.Marshal` 序列化，包装为最终的 `io.Reader`。

## 7. 发送上游请求

多数 provider 的 `DoRequest` 只是薄封装，调用公共函数：

```go
func (a *Adaptor) DoRequest(c *gin.Context, info *relaycommon.RelayInfo, requestBody io.Reader) (any, error) {
    return channel.DoApiRequest(a, c, info, requestBody)
}
```

`DoApiRequest`（`relay/channel/api_request.go`）流程：`GetRequestURL` 拼接 URL → 构造 `http.Request` → `SetupRequestHeader` 设置渠道特定 header（含用户自定义 header 覆盖）→ 发出请求。

HTTP client 是全局单例（`service.InitHttpClient`，`service/http_client.go`），Transport 配置了 `MaxIdleConns`/`MaxIdleConnsPerHost`/`IdleConnTimeout`；若渠道配置了代理则走独立的 proxy client 并缓存复用。超时通过 `RelayTimeout` 配置。

**重试逻辑不在 `DoRequest` 内**，而在 controller 层的外层循环（`controller/relay.go` 的 `Relay`）：循环上限为 `common.RetryTimes`，每次失败调用 `service.DecideRelayRetry`（`service/relay_error.go`）得到一个 `PolicyDecision`，仅当 `decision.Action == "retry"` 时才继续，并通过 `getChannel` → `service.CacheGetRandomSatisfiedChannel` 重新选择一个新渠道。整个过程由请求策略系统跟踪（`service.RequestPolicy`、`RecordPolicyFailure`、`MarkRequestPolicySuccess`、`RecordRequestPolicyTermination`），据此决定是否自动禁用渠道并写入日志详情。这是关键的架构分层：单次 HTTP 调用与跨渠道重试是分离的两层。

## 8. 响应处理：流式与非流式

`DoResponse` 按 `info.IsStream` 分流，例如 Claude：

```go
func (a *Adaptor) DoResponse(c *gin.Context, resp *http.Response, info *relaycommon.RelayInfo) (usage any, err *types.NewAPIError) {
    if info.IsStream {
        return ClaudeStreamHandler(c, resp, info)
    }
    return ClaudeHandler(c, resp, info)
}
```

SSE 流式处理的公共内核在 `relay/helper/`：

- `StreamScannerHandler`（`stream_scanner.go`）是所有 provider 复用的 SSE 扫描主循环，内部用 `bufio.Scanner` 按行读取 `data: ...` 事件，支持流超时、心跳 ping。
- 各 provider 只需实现自己的 `dataHandler` 回调解析单条 SSE 事件，并把 usage 汇总到统一的 `dto.Usage`。
- 输出侧提供统一的 `StringData`/`ObjectData`/`ClaudeChunkData`/`Done` 等函数，负责按 SSE 格式写回客户端，保证不同 provider 的流式协议差异被这一层隔离。

这一设计使新增渠道时只需关注"单条事件怎么解析"，而不需要重新实现扫描、超时、心跳等基础设施。

## 9. 结算计费（请求后）

拿到上游真实 usage 后，按实际 token 结算与预扣的差额：

- 文本类请求：`service.PostTextConsumeQuota`（`service/text_quota.go`）
- 音频类请求：`service.PostAudioConsumeQuota`
- 异步任务类（如 Suno/视频生成）：`service.SettleBilling`（`service/billing.go`），对比预扣额度与 `actualQuota` 算差额补扣或退还

即：**预扣发生在选渠道前**（防止并发无限消耗），**结算发生在拿到真实 usage 后**（保证计费准确），失败路径统一靠 `Billing.Refund` 兜底退款。

## 10. 错误处理

1. 上游非 200 响应先经 `service.RelayErrorHandler`（`service/error.go`）归一化：读取 body，尝试解析为通用错误结构，包装成内部统一的 `*types.NewAPIError`。
2. 渠道可配置 `status_code_mapping`，通过 `service.ResetStatusCode` 按渠道自定义规则重写返回给客户端的状态码。
3. 最终在 `controller.Relay` 的 defer 中按 `RelayFormat` 选择输出格式：Claude 格式输出 `{"type":"error","error": ...}`，OpenAI 及默认格式输出 `{"error": ...}`，Realtime 走 WebSocket 错误帧。
4. 渠道级错误处理（区别于客户端响应）：`processChannelError` 判断是否需要自动禁用渠道（错误率过高）并记录错误日志。

## 11. 异步任务与插件渠道（并行流程）

上述是同步 relay（chat/embedding/image 等即时返回）的链路。视频 / 图像生成等**异步任务**走另一条入口 `controller.RelayTask` → `executeTaskSubmission`（`controller/relay.go`）：

- 同样是「选渠道 → 重试 → 计费」结构，但计费是**两段式屏障**：提交成功后先 `relayInfo.Billing.Reserve` 预留上调差额，任务落库（`task.InsertWithContext`）后才 `service.SettleBilling` 结算；落库前任何失败都可整额退款。
- 任务渠道通过实现 `TaskAdaptor`（`relay/channel/adapter.go`）接入；新一代内置任务改由 **JS 任务插件**（`plugins/tasks/`，经 `pkg/jsplugin/` 沙箱执行）提供，宿主负责轮询（`FetchTask`/`ParseTaskResult`）与结算。
- Midjourney 代理走 `controller.RelayMidjourney`（`/mj` 路由组），协议差异较大，单独成流。

## 关键分层小结

| 关注点 | 所在层 | 单次请求内 or 跨请求 |
|---|---|---|
| 入口解析与校验 | helper.GetAndValidateRequest + GenRelayInfo | 单次 |
| 入口协议 / 端点分发（RelayFormat） | controller.Relay | 单次 |
| 业务类型分发（chat/embedding/image） | RelayMode + Helper | 单次 |
| 渠道选择 | Distribute 中间件 | 单次，重试时会再选一次 |
| 协议转换 | Adaptor.ConvertXXXRequest | 单次 |
| HTTP 发送 | Adaptor.DoRequest → DoApiRequest | 单次 |
| 跨渠道重试 | controller.Relay 外层循环（DecideRelayRetry + RequestPolicy） | 跨请求（换渠道） |
| 流式扫描内核 | relay/helper.StreamScannerHandler | 单次，provider 只提供回调 |
| 计费（同步） | 预扣（选渠道前）+ 结算（拿到 usage 后） | 两阶段 |
| 计费（异步任务） | Reserve（提交后）+ SettleBilling（落库后） | 两阶段屏障 |
| 错误格式化 | RelayErrorHandler + NewAPIError | 单次 |
