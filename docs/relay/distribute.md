# Distribute 中间件：渠道选择与分发

`middleware.Distribute()`（`middleware/distributor.go`）是 `/v1` 等 relay 请求在进入 `controller.Relay` **之前**的关键一步：解析出本次要用的 **model**，按 **分组 + 模型** 选出一个可用上游 **channel**，并把该渠道的全部连接信息写入 gin context，供后续转发使用。

> 相关流程见 [`overview.md`](overview.md) 第 2、3 节。本文是对其中「渠道选择」环节的展开。

## 定位与运行时机

- 它是 gin 中间件，只挂在需要真正转发的路由组上（`httpRouter`、`wsRouter`、Gemini 组）。
- **必须在 `TokenAuth`、`ModelRequestRateLimit` 之后**：因为要用鉴权阶段写入 context 的 token 分组、模型白名单等信息。
- 不需要预选渠道的路由**不挂**它，例如 `/v1/models`（列模型）、`/v1/responses`（WebSocket，渠道在首个事件后才选）。
- 它只负责**单次**选渠道；跨渠道**重试**由 `controller.Relay` 的循环重新选，见文末。

## 依赖的输入（context / 请求）

- `ContextKeyUsingGroup`：本次使用的分组（来自 token 分组或用户分组）。
- `ContextKeyTokenModelLimitEnabled` / `ContextKeyTokenModelLimit`：token 的可用模型限制。
- `expected_task_plugin_key`：任务插件端点固定的插件 key（普通请求为空）。
- `resolved_task_model`：任务类请求预解析出的模型名（存在时优先）。
- 请求体 / 路径 / query / 表单：用于解析 model 名。

## 处理流程

1. **defer 兜底**：函数结束时若响应状态码 `>= 400`，调用 `service.RecordRequestPolicyTermination` 记录一次请求策略终止（用于日志与渠道健康统计）。
2. **构造过滤条件**：`service.GetChannelConstraints(c)`，加入 `FilterRequestPath`（按请求路径过滤渠道）；若有 `expected_task_plugin_key`，再加插件身份过滤（`AppendTaskPluginIdentityFilter`）。
3. **解析请求**：`getModelRequest(c)` 返回 `(modelRequest, shouldSelectChannel, err)`。解析失败 → `400`。同时会按路径设置 `relay_mode`。
4. **判断是否被固定（pinned）**：`constraints.ResolvedPin()`。任务插件的宿主协议端点（如 images/video）可能已把渠道/provider 固定，此时 `pinned=true`；普通请求 `pinned=false`。
5. **Token 模型白名单校验**（仅 `!pinned` 时）：
   - 开了限制但限制表为空 → `403`（无任何模型可用）。
   - `TokenModelLimitAllows` 判断该 model 是否被允许（支持精确名、通配归一名、路由归一名三种匹配）；不允许 → `403`。
   - 若 `shouldSelectChannel` 且 model 为空 → `400`。
   - `/pg/chat/completions`（playground）特殊处理：校验并允许切换 `group`。
6. **选渠道**（`pinned || shouldSelectChannel` 时）：`service.SelectChannelForRequest(model, RetryParam{...})` 按分组+模型查 ability 路由表挑一个满足条件的启用渠道（含渠道亲和缓存）。失败按 `ChannelSelectError` 返回：
   - `NoAvailableChannel` → 503，文案由 `noAvailableChannelMessage` 生成（若模型被任务插件占用，会在服务端日志记录候选插件 key，但响应不暴露插件名）。
   - 其他 → 按 `selectErr.StatusCode` / `MessageID` 返回。
7. **写入渠道上下文**：`SetContextKey(ContextKeyRequestStartTime, now)`，再调用 `SetupContextForSelectedChannel(c, channel, model)`（见下节）。
8. **放行并记录亲和**：`c.Next()` 执行后续 handler；若渠道非空且响应 `< 400`，`service.RecordChannelAffinity` 记录本次渠道，便于同会话后续请求优先复用。

## 模型名如何解析（getModelRequest）

按路径/方法分别处理，主要规则：

- `resolved_task_model` 存在 → 直接用。
- `/mj/...`（Midjourney）：按 `Path2RelayModeMidjourney` 定 `relay_mode`；task fetch / notify / image-seed 等 **不选渠道**（`shouldSelectChannel=false`），否则解析 `MidjourneyRequest` 得到模型。
- `/v1/videos/.../remix`、`/v1/videos`、`/v1/video/generations`：POST 视为提交任务并解析 model；GET 视为按 id 查询，**不选渠道**，模型从已存任务回填（`getTaskOriginModelName`，见 #4834）。
- `/v1beta/models/...` 或 `/v1/models/...`（Gemini）：从路径 `.../models/{model}:{action}` 提取模型名（`extractModelNameFromGeminiPath`）。
- 其余（非 `audio/transcriptions` 且非 multipart）：从请求体读取（`getModelFromRequest`）。
- 补充默认值：`/v1/realtime` 取 query 的 `model`；`/v1/moderations` 默认 `text-moderation-stable`；`embeddings` 取路径参数；`/v1/images/generations` 默认 `dall-e`；`/v1/audio/speech` 默认 `tts-1`，`translations`/`transcriptions` 默认 `whisper-1` 并设对应 `relay_mode`。
- `getModelFromRequest`：JSON 走 `gjson`（并校验 `model` 只出现一次），表单/multipart 走 `UnmarshalBodyReusable`；两者都基于可重复读取的 `BodyStorage`，读完 model 后请求体仍能被下游再次读取。

## SetupContextForSelectedChannel 写入了什么

把选中渠道的信息落到 context，供下游 adaptor 组装上游请求：

- 基本：`original_model`（供重试）、channel 的 id / name / type / 创建时间 / setting / otherSetting。
- 凭证与路由：`ContextKeyChannelKey`（`GetNextEnabledKey` 取下一个可用 key；多 key 时记 `IsMultiKey` + `MultiKeyIndex`）、`ContextKeyChannelBaseUrl`。
- 覆盖项：`ParamOverride`（会先并入渠道亲和的覆盖模板）、`HeaderOverride`、`ModelMapping`、`StatusCodeMapping`、`Organization`、`AutoBan`，以及 `SystemPromptOverride=false`。
- 任务插件：`ChannelTypeTaskPlugin` 写 `task_plugin_key`；`ChannelTypeNewAPI`（网关渠道）在有 pinned 插件时写 `task_plugin_key`；命中端点候选时可能改写 pinned 的 plugin/protocol/operation。
- 分渠道类型的额外字段：Azure/讯飞/Gemini/Cloudflare/MokaAI 写 `api_version`，VertexAI 写 `region`，阿里写 `plugin`，Coze 写 `bot_id`（都来自 `channel.Other`）。
- 校验失败（渠道为 nil、与 pinned 插件身份不符、无可用 key 等）返回 `*types.NewAPIError`（带 `SkipRetry`）。

## 与重试的关系

`Distribute` 只做**第一次**选渠道与上下文准备。请求失败后的**跨渠道重试**在 `controller.Relay` 的循环里：每次重试调用 `getChannel` → `service.CacheGetRandomSatisfiedChannel` 换渠道，并再次 `SetupContextForSelectedChannel` 覆盖上下文。也就是说单次 HTTP 调用与跨渠道重试是分离的两层（见 `overview.md` 第 7 节）。

## 相关代码

- `middleware/distributor.go` — `Distribute` / `getModelRequest` / `SetupContextForSelectedChannel`
- `service/channel_select.go` — `SelectChannelForRequest` / `CacheGetRandomSatisfiedChannel`
- `router/relay-router.go` — 各路由组挂载 `Distribute` 的位置
- `controller/relay.go` — 重试循环中的二次选渠道
