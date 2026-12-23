# new-api 会话粘滞（渠道亲和）问题分析与客户沟通记录

- 日期：2026-12-14
- 适用场景：客户使用（接近原版的）new-api 聚合我方与其他第三方模型 API；我方偶发错误后，发到我方的请求量持续下降。
- 关键词：channel affinity、会话保持、TTL、SwitchOnSuccess、invalid signature、prompt cache。

---

## 1. 问题现象

客户在其 new-api 中接入了"我方"与多家第三方模型 API，并开启会话粘滞（渠道亲和）：

- 我方偶发错误时，new-api 会重试切换到第三方并兜底成功；
- 之后该会话因粘滞而持续打到第三方；
- 上周我方错误率逐步收敛，但**发到我方的请求量不升反降**；
- 夜间低峰期我方几乎没有量，但会话仍然粘在第三方。

---

## 2. 结论摘要（TL;DR）

1. 上游 new-api 的"会话粘滞"即**渠道亲和（Channel Affinity）**，默认开启；默认 TTL 3600 秒，且是**滑动续期**：每次请求（选路时与成功后）都会重写 TTL。
2. 默认「切换成功后更新会话绑定」（SwitchOnSuccess）为**开启**：我方报错 → 兜底到第三方成功 → 绑定被改写为第三方渠道；此后请求命中亲和、跳过正常选路，**只要第三方一直成功，会话永远不会回到我方**。
3. 这是"棘轮效应"：每次我方偶发错误都会把当时活跃的会话永久迁走；即使错误收敛，存量会话也回不来，因此我方份额持续下降。
4. 夜间粘滞不需要 12h TTL 也能发生：TTL 滑动续期，粘住第三方的会话只要每小时有任意请求（成功或失败）就续命；且"夜间没量"指的是发到我方的量，客户总流量仍在第三方上续期。
5. 客户口头确认设置了很长的粘滞有效期（约 12h），这与"夜间空闲也粘滞"高度吻合，待用配置截图/Redis TTL 复核。
6. 客户不愿意缩短 TTL 的真实原因是 **invalid signature**：Claude 的 thinking 块签名跨厂商不通用，会话跨厂商重路由会 400。因此谈判重点应从"缩短 TTL"转为"关闭绑定迁移 + 我方做 thinking 签名兼容"。

---

## 3. 上游 new-api 渠道亲和机制（事实核查）

以下基于上游 QuantumNous/new-api 的 main 分支源码、官方文档（docs.newapi.ai「请求策略配置」）与 GitHub PR/Issue，核查日期 2026-12-14。

### 3.1 默认配置

`setting/operation_setting/channel_affinity_setting.go`：

| 配置 | 默认值 |
|---|---|
| 启用会话保持 `enabled` | `true` |
| 切换成功后更新会话绑定 `switch_on_success` | `true` |
| 渠道不可用时保留会话绑定 `keep_on_channel_disabled` | `false` |
| 最多缓存会话数 `max_entries` | `100000` |
| 默认会话有效期 `default_ttl_seconds` | `3600` 秒 |

内置规则（同文件）：

| 规则 | 模型正则 | 路径 | Key 来源 | 会话保持 |
|---|---|---|---|---|
| `codex cli trace` | `^gpt-.*$` | `/v1/responses` | gjson `prompt_cache_key` | 必须使用原渠道（不重试） |
| `claude cli trace` | `^claude-.*$` | `/v1/messages` | gjson `metadata.user_id` | 必须使用原渠道（不重试） |

两条内置规则 TTL=0（继承全局默认），`IncludeUsingGroup=true`、`IncludeRuleName=true`。

> 客户能出现"失败兜底到第三方"，说明其规则模式不是默认的"必须使用原渠道"，而是改成了「优先原渠道，失败允许切换」（或旧版本行为）。需要确认。

### 3.2 TTL 语义：滑动续期

`service/channel_affinity.go`：

- `MarkChannelAffinityUsed` 在**亲和命中选路时**即调用 `cache.SetWithTTL(cacheKey, channelID, ttl)`，这一步发生在请求发给上游之前——即使当次请求失败也会续期；
- 请求成功后 `RecordChannelAffinity`（distributor 中 `status < 400` 时）再次写绑定；
- `HybridCache.Get`（Redis GET / 内存 Get）不续期，但每次写入都会重置 TTL。

因此 TTL 实际是**"该会话最后一次请求后最多再粘多久"**（idle timeout），不是"首次绑定后 1 小时绝对过期"。活跃会话（间隔 < TTL）会一直粘住。

### 3.3 绑定更新与迁移

`RecordChannelAffinity` 逻辑：

```go
if setting.SwitchOnSuccess && c != nil {
    if successChannelID := c.GetInt("channel_id"); successChannelID > 0 {
        channelID = successChannelID   // 绑定实际成功的渠道
    }
}
```

- `SwitchOnSuccess=true`（默认）：我方报错 → 第三方兜底成功 → **绑定改写为第三方**；后续请求命中亲和直接使用第三方，跳过正常选路；我方恢复后不会自动回迁。
- `SwitchOnSuccess=false`：绑定保留首次分配的渠道；兜底只影响当次请求，我方恢复后下一轮请求立即回流。
- 渠道被禁用/不适用时：`KeepOnChannelDisabled=false`（默认）会清除绑定并重新选路。

### 3.4 TTL=0 的含义

- 规则 TTL=0 → 使用全局「默认会话有效期」；
- 全局 TTL=0 或负数 → 写入时兜底为 **3600 秒**；
- 官方文档：「默认会话有效期（秒）……填 0 时按 3600 处理」；规则 TTL「0 表示使用默认」；
- 规则中写负数会被后端拒绝（`negative affinity TTL`）；
- 想真正不粘滞：关闭「启用会话保持」总开关，或将模式设为「不保持」。**没有"永久"选项**（活跃会话本身就近乎永久）。

### 3.5 key 级亲和现状（更正）

- PR #5006 "feat: add key-level channel affinity"：2026-05-21 提交，**2026-06-23 关闭（未合并）**；
- Issue #5992 "API Key 级别会话亲和"：2026-07-07 提交，仍为 Open enhancement；
- 当前 main 的 `model/channel.go` `GetNextEnabledKey()` 仅有 `Random` / `Polling` 两种多密钥模式；
- 最新版本 v1.0.0-rc.52（2026-11-28）及更新日志中均无 key 级亲和。

结论：**上游任何已发布版本都没有 key 级亲和**。多密钥渠道内 key 轮换会破坏上游 prompt cache（缓存按 key 隔离），社区 workaround 是"一渠道一 key"。

### 3.6 上游缓存 TTL（截至 2026-12）

| 上游 | 缓存有效期 |
|---|---|
| Claude（默认） | 5 分钟，使用即刷新 |
| Claude（显式 1h） | 1 小时（写入 2×） |
| OpenAI GPT-5.6+ Responses API | 默认 `30m`；可选 `12h`（写入 2.5×），需显式传 `prompt_cache_options.ttl` |
| 旧 OpenAI 模型 | 5–10 分钟（扩展保留最长 1h/24h） |
| Gemini 显式缓存 | 默认 1 小时，可配置 |
| Gemini 隐式缓存 | 无保证 TTL（按负载，最长 24h 内删除） |
| DeepSeek | 数小时到数天（尽力而为） |

### 3.7 上游 400 与重试、亲和记录更新的关系

- 默认「最多重试次数」= **0**，且默认自动重试状态码为 `100-199,300-399,401-407,409-499,500-503,505-523,525-599`（明确排除 400、408、429、504、524）→ **默认情况下上游 400 不重试其他渠道**，直接把错误返回给客户端。
- 若管理员设置了重试次数 > 0 且把 400 加入自动重试状态码，才会切换其他渠道；但 invalid signature 的请求体在任何严格校验签名的渠道都会同样失败，重试只是浪费预算（这也是 6.5 第 6 条不建议把 400 加入重试码的原因）。
- `IsChannelError` 仅对 `channel:` 前缀错误码生效（如 no_available_key、invalid_key、aws_client_error）；上游业务 400 不属于此类。
- 亲和记录更新时机：
  - 首次选路命中亲和时，`MarkChannelAffinityUsed` 会**立即续期原绑定**（即使本次请求最终失败）；
  - 请求成功（响应 < 400）后 `RecordChannelAffinity` 才写入：`SwitchOnSuccess=true`（默认）绑定**实际成功的渠道**（即兜底渠道）；`false` 则保持首次选路渠道；
  - 所有尝试都失败时不走成功写入路径，绑定保持原渠道（已被续期）。
- strict 会话模式（内置 Claude 规则默认）下 `SkipRetryOnFailure` 直接停止重试。

---

## 4. 现象解释

### 4.1 棘轮效应（错误收敛但量越来越少）

```
我方偶发错误 → 会话绑定迁到第三方（SwitchOnSuccess 默认开）
→ 后续请求全部命中亲和打到第三方 → 每个请求刷新 TTL
→ 会话只要活跃就永远回不来
```

- 存量粘滞会话占比随每次错误事件累积上升；
- 我方恢复后，只有新会话/新绑定会走到我方；
- 即使错误率趋近 0，我方份额仍持续下降。

### 4.2 夜间粘滞

- TTL 是按"该会话的请求"滑动续期，**不是按"到我方的请求"**；
- 粘在第三方的会话，其请求正在第三方上成功，同时给绑定续期；
- 夜间"没量"是发到我方的量；客户总流量（在第三方上）仍可能在给绑定续命；
- 若客户确实设置了 12h TTL，则晚间活跃的会话即使整夜空闲也能撑到上午，早晨流量仍粘在第三方；
- 只有某会话**连续超过 TTL 没有任何请求**才会解绑。

### 4.3 关于 12h 假设

- OpenAI 2026-10-20 起在 Responses API（GPT-5.6+）提供 `prompt_cache_options.ttl="12h"`（写入 2.5×），客户可能因此把 new-api 会话有效期设为 43200 秒；
- 该假设与客户口头确认一致（"设置了很长的粘滞有效期，估计就是 12h"）；
- 但需注意：若 GPT 渠道是多密钥模式（Random/Polling），key 轮换会让 12h 缓存命中不了，12h 粘滞只有锁死成本没有缓存收益。

---

## 5. invalid signature 问题

### 5.1 根因

- Claude 的 `thinking` 块带 `signature`，由生成它的**厂商/端点**签发，并绑定生成时的前缀（system、tools、messages 之前的部分）；
- 不同厂商的 Claude 兼容实现生成的 signature 互不认（或为空）；
- 同一会话跨厂商重放历史 thinking 块 → 新厂商校验失败 → 400 `Invalid signature in thinking block`；
- Anthropic 官方 API 之间切换模型/账号通常**静默丢弃**不可用的 thinking 块（不报错）；报错通常来自第三方兼容实现或网关改写了历史。

### 5.2 与 TTL 的关系

- 缩短 TTL 只是提高了"空闲后重新选路"的概率；重新选路落到不同厂商才会报错；
- 客户把 TTL 设长（12h）的真实目的是让整个会话生命周期留在同一厂商，避免该错误；
- 这与 prompt cache TTL（5 分钟）无关——空闲 5-10 分钟后缓存已失效，但 thinking 块仍在历史里。

### 5.3 修复方向

**第一步：判定报错类型与方向**（决定用哪种修法）：

- 报错文案带 `"The block is bound to a different conversation"` → **前缀不匹配**（历史被改写/重排，或网关改写了请求）：可用 Bedrock 的 `drop_block` 修复；
- 仅 `Invalid signature in thinking block`（无第二句）→ 签名本身无法验证（外来厂商签名、签名被截断/篡改）：`drop_block` 不一定有效，需**剥离 thinking 块**；
- 同时确认是哪一侧拒绝（request_id / 渠道 ID）。

**第二步：Bedrock 静默丢弃（前缀不匹配场景）**

注意：Bedrock **不通过 HTTP 头**传 `anthropic-beta`，而是通过请求体字段：

- Bedrock InvokeModel（Anthropic Messages 格式）请求体注入：

```json
{
  "anthropic_beta": ["thinking-binding-controls-2026-08-01"],
  "thinking": {
    "type": "adaptive",
    "block_binding": { "prefix_mismatch_behavior": "drop_block" }
  }
}
```

- Bedrock Converse API：`additionalModelRequestFields: {"thinking": {"block_binding": {"prefix_mismatch_behavior": "drop_block"}}}`，并显式带上 `thinking-binding-controls-2026-08-01` beta 标志（不带 beta 时字段被拒绝：`Extra inputs are not permitted`）；
- 直连 Anthropic API（非 Bedrock）才使用 HTTP 头：`anthropic-beta: thinking-binding-controls-2026-08-01`。

**限制**：`block_binding` 仅在 `thinking.type = "adaptive"` 时可用（Sonnet 5.5 / Haiku 5.5 明确限制；Opus 5.5 本身只支持 adaptive）。客户端传 `thinking: {"type":"enabled"}` 时不能注入，否则报错。因此网关侧必须**条件注入**。

**模型支持范围（关键）**：

- adaptive thinking：4.6 及以后支持；4.5 及更早只支持 `enabled`（`adaptive` 返回 400）；
- 必须用 adaptive（`enabled` 返回 400）：4.7、4.8、5、5.5 系列；5.x 不传 `thinking` 默认开启 adaptive；4.6 两种都接受（`enabled` 已弃用），不传默认关闭；
- **prefix check / `block_binding` 仅适用于具备 preserved thinking 的模型**：Fable 5.x、Mythos 5.x、Opus 5.5、Sonnet 5.5、Haiku 5.5。**4.6/4.7/4.8/5 不做 prefix check**；
- 因此：若 invalid signature 报错发生在 4.6 流量上，报错不会带 "bound to a different conversation"，`drop_block` 不适用，必须剥离 thinking 块；`drop_block` 仅对 5.5 流量有效；
- 客户最低模型为 4.6（Opus 4.6 / Sonnet 4.6）→ **主修复应为剥离外来 thinking 块**，`drop_block` 只作为 5.5 流量的条件增强。

**第三步：剥离 thinking 块（通用兜底）**

识别历史中非本方生成的 `thinking` / `redacted_thinking` 块并在转发前剥离（Anthropic 不要求历史必须带 thinking）。对外来厂商签名/截断签名是可靠修法，还能节省输入 token。

**第四步：客户端缓解**：新版 Claude Code 遇到该错误会自动去掉历史 thinking 块后重试。版本要求：**v2.1.282+** 具备自动剥离重试（v2.1.281 及更早会把被拒的块留在历史里，之后每轮都失败；v2.1.280+ 才匹配 invalid signature 文案）；**v2.1.334** 进一步修复"网关改写 API 错误后未知 400/422"的重试（可用 `CLAUDE_CODE_DISABLE_REPLAYED_THINKING_PROBE=1` 关闭）；2.0.x 不会自动恢复。建议终端用户升级到最新版。

其他客户端现状：
- **opencode**：不靠"剥离重试"，而是在 thinking 为 adaptive/enabled 时直接注入 `thinking.block_binding: {prefix_mismatch_behavior: "drop_block"}` 预防 400（Bedrock Converse 路由曾有缺口 #51481）；
- **OpenClaw**：文档称 provider 确认的 thinking rejection 会无 thinking 重试一次，compaction 会丢弃 stale thinking；但历史版本有"存储时丢 signature"（#91501）和"transcript 不剥离无效签名"（#88674）的 bug；
- **GitHub Copilot CLI**：曾出现单个坏 thinking 块永久卡死会话、无自动恢复（#3407）；
- **VS Code Copilot**：较早版本无自动恢复，需本地代理注入 drop_block（#346260）；
- 大量 OpenAI 兼容客户端（Cherry Studio、Chatbox、LobeChat、OpenWebUI、Cline/Roo 多数配置）**不回放原生 thinking 块**，不会触发该错误，但也无跨轮推理。

结论：**不能依赖第三方客户端自动恢复**，网关侧兜底（剥离/drop_block）是必要的。

**第五步：分组隔离**：同一模型的可兜底渠道限制为同一厂商，从根本上避免跨厂商切换。

### 5.4 跨 Bedrock 账号切换的影响（账号本身不是报错原因）

- thinking 签名可在 Claude API / Bedrock / Vertex 之间移植，**仅切换 AWS 账号/API key 不会触发 invalid signature**；
- 例外（Sonnet 5.5 / Haiku 5.5）：thinking 块绑定创建账号；未关联账号收到会**静默丢弃该块**（请求成功但丢失推理），不会 400。Claude API 与 Bedrock 账号不会自动关联，需通过 account team 关联；
- prefix check 是否强制还与账号创建时间有关：据社区报告，2026-08-31 之后创建的账号默认强制，老账号默认不强制（可选开启）；
- 4.6 无 prefix check、无账号绑定 → 跨账号安全；
- 若客户观察到"换账号就报 invalid signature"，真正原因几乎一定是**换渠道的同时请求被改写**：不同渠道的参数覆盖/模型名映射/header 覆盖、InvokeModel vs Converse 序列化差异、thinking 配置变化、网关改写历史、或历史混入非 Claude 厂商的 thinking 块；
- 换账号的确定代价：prompt cache 全部作废（账号 B 重新写一次缓存）+ Sonnet 5.5 / Haiku 5.5 的推理历史被静默丢弃。

**干净的多 Bedrock 账号场景结论**：若客户所有渠道都是 AWS Bedrock 类型、模型映射一致、无参数覆盖/请求改写，new-api 的 AWS 路径（InvokeModel，`ClaudeMediaMessage` 保留 `thinking`/`signature` 字段，`Thinking.BlockBinding` 透传）在账号间切换**不会**触发 invalid signature。若仍报错，说明存在隐性差异：渠道类型不一致（如混入 Claude 原生/OpenAI 类型）、模型映射版本不同、pass-through 设置不同、其他网关/客户端改写历史、或历史中混有非 Claude 厂商的 thinking 块。

### 5.5 签名兼容的不对称性（重要）

- **我方网关**：收到含外来 thinking 签名的历史时，可在上游 400 后剥离 thinking 块重试 → **会话回流到我方不会因 invalid signature 失败**（丢失该段推理但请求成功）。
- **客户其他渠道**：不一定支持剥离/外来签名 → 会话从我方迁到不兼容渠道时可能 400。
- 因此风险是**单向**的：→ 我方安全；我方 → 不兼容第三方有风险。
- 推论：
  1. 关闭「切换成功后更新会话绑定」更加必要——避免会话从首选渠道（常为我方）迁到不兼容渠道；
  2. 释放存量绑定时，优先用**灰度迁移**（只保留我方渠道几分钟），避免会话被随机重选到不兼容渠道；
  3. 让客户把渠道分类：官方/Bedrock（签名可移植）vs 不兼容第三方；fallback 优先级/分组中把可移植渠道排在前面；
  4. 验证方法：同一会话分别在「第三方→我方」和「我方→第三方」方向强制切一次，记录是否 400，得到兼容矩阵。

### 5.6 我方"剥离签名重试"对推理历史的影响

- **实现确认**：能真正生效的方案必然是**删除整个 `thinking`/`redacted_thinking` 块**（只删 `signature` 字段、保留 thinking 文本会继续 400——签名被改动/为空是不可恢复的）。
- **不会污染客户端历史**：我们只修改发往上游的请求；客户端保存的对话原文不变，下一轮仍会带原历史。
- **不会让其他 thinking 块失效**：官方文档明确 "A dropped block doesn't count as a change to the conversation, so both models' blocks stay valid." 丢弃不改变前缀，其余块的签名仍有效。
- **实际代价**：
  1. 被丢弃那段的推理不再作为模型输入（对话正文、工具调用/结果完整保留）；
  2. 官方说明丢弃 thinking 后模型会在后续轮次**重新推理**（输出 token 增加，复杂任务质量可能受影响）；
  3. 若客户端每轮都重发外来 thinking 块，我们每轮都会先 400、再剥离重试一次（多一次失败调用）；剥离后的前缀若稳定，缓存仍可命中。
- **判定是否"影响推理历史"**：
  - 只在 invalid signature 异常时触发 → 正常救火，官方与 Claude Code（v2.1.282+）采用同样的恢复方式；
  - 同一会话**每轮都触发** → 存在根因（我方转换持续改变前缀，或响应处理丢失 `signature`），此时剥离确实在持续丢弃推理历史，必须修根因，不能靠兜底。
- **改进建议**：
  1. 5.5 adaptive 优先用上游 `drop_block`（只丢无效块，`input_transformations` 可观测），比自行剥离精准；
  2. 4.6 按官方建议只删**报错指名的块及其后的** thinking 块，保留更早的块（若当前是"全删"，可优化）；
  3. 响应回传时**原样保留 `signature`**，不在转换/合并时丢字段，避免自己制造下一个 invalid signature；
  4. 记录每次剥离重试的 session 与丢弃块数，监控同一会话的触发频率。

**Anthropic 官方 API ↔ AWS Claude API / Bedrock / Vertex 切换**（官方 preserved-thinking 文档）：账号/云平台切换与换模型同理——"keep sending the full history"；签名可跨平台移植，**平台切换本身不会导致签名校验失败**。不可用的块（如 Sonnet 5.5/Haiku 5.5 跨未关联账号）被静默丢弃、不报 400。仍会 400 的只有两类：①前缀变了（system/tools/messages/thinking 配置被改写——通常是网关在两条路径上转换方式不同）；②签名本身被截断/篡改/非 Claude 签发。实际风险点：InvokeModel vs Converse 的序列化差异、thinking 配置不一致、模型映射版本不同；另外切换平台必然导致 prompt cache 重建。

---

## 6. 建议方案

### 6.1 客户侧配置调整（最小改动）

保留客户现有长 TTL（12h 或其会话活跃窗口），只改一个开关：

- **关闭「切换成功后更新会话绑定」**（系统设置 → 请求策略 → 会话与重试）；
- 效果：兜底只影响当次请求，会话仍归属原渠道；我方恢复后下一轮立即回流；
- 代价（如实告知）：首选渠道持续故障时，每个请求先失败一次再兜底，延迟略增。

### 6.2 存量会话迁移（拿回流量）

1. **自然过期**：等待会话空闲超过 TTL 后重新选路（温和但慢）；
2. **低峰灰度迁移**：临时禁用第三方渠道几分钟（`KeepOnChannelDisabled=false` 时指向它的绑定会被清除并重新选路），确保此时只有我方渠道可用，会话重新绑定到我方，然后恢复第三方。比"清空全部缓存"更可控；
3. **清空缓存**：页面「清空全部缓存」立即解除所有绑定（无 Redis 的多实例部署只作用于当前节点）。

> 灰度迁移/清缓存会带来一次跨厂商重入，可能触发 invalid signature；建议先完成我方 thinking 兼容修复，或选择低峰窗口，或让新版客户端自动重试。

### 6.3 我方兼容修复

- 排查我方日志中 `Invalid signature in thinking block` 的方向、类型与频次；
- 若为前缀不匹配：在 Claude handler 中按 5.3 注入 Bedrock 的 `anthropic_beta` + `thinking.block_binding`（仅 adaptive thinking 时）；
- 若为外来签名/截断签名：实现 thinking 块剥离；
- 修复后客户即可安全缩短 TTL、清缓存，我方流量能安全回流；
- 若客户 new-api 直连 Bedrock，可尝试用渠道参数覆盖注入上述 body 字段，否则由我方网关统一处理。

### 6.4 客户收益（说服要点）

1. **路由权回到客户配置**：渠道优先级/权重重新生效，不被一次偶发错误改写；
2. **故障半径从"会话级"缩到"当次请求"**：兜底只兜当次失败，我方恢复后下一轮自动回流，无需人工清缓存；现状是整个会话的后续流量都被迁走，直到 TTL 空闲或人工干预；
3. **上下文与质量一致**：跨厂商切换会让 Sonnet 5.5/Haiku 5.5 的 thinking 块被静默丢弃（丢失推理）、不同供应商模型版本/风格不一致；固定首选渠道保证长会话体验连续；
4. **缓存与成本回到预期**：跳渠道 = 新渠道重新写一次 prompt cache（Claude 1.25×、OpenAI 12h 2.5×），原渠道缓存浪费；锁定备用渠道还会按其价格计费剩余会话；
5. **签名兼容由我方兜底**：回流我方永不因 invalid signature 失败（我方剥离重试）；
6. **负载与配额均衡**：各渠道负载符合权重配置，避免第三方被打爆 429、我方闲置；
7. **可用性不受影响**：兜底能力保留；
8. **维护窗口更安全**：暂停首选渠道只影响当次请求，恢复后会话自动回来，不需要事后人工纠正流量偏斜；
9. **供应商灵活性/议价能力**：随时可按权重调整供应商结构，不被一次错误锁定；
10. **运维与排障更清晰**：✦ 比例、渠道分布与配置一致，故障归因简单。

**默认值适用前提**（技术论证）：SwitchOnSuccess 默认开启适用于"兜底渠道与首选等价"的同质场景；当渠道间签名兼容性、缓存、价格、模型版本不等价（客户正是这种异构场景）时，关闭才是正确配置。渠道亲和的本意是保持缓存命中，"切换成功后更新绑定"恰恰在故障时破坏了这个目标。

**"配置即商业意图"的客户收益**（当成本不占优、或客户不愿做成本分析时，以此为主线）：
1. **商务条款兑现**：承诺量、返点阶梯、预付套餐等合作条款，只有实际流量按配置比例走才能真正兑现；被技术默认悄悄搬走流量，等于付出了承诺却拿不到对应利益；
2. **预算与账单可预测**：各渠道账单与配置一致，月末对账简单；供应商用量数据真实，续约谈判有筹码；
3. **多供应商冗余是"活"的**：按比例路由让每条通道持续有真实流量、健康信号和缓存；主渠道故障时兜底真正可用，避免对单一第三方形成事实上的单点依赖；
4. **变更管理即时生效**：调整权重/优先级/停用渠道后，新会话立即响应配置，不会被历史绑定架空（"配置改了但流量没变"的运维困惑消失）；
5. **审计与归因清晰**：数据流向符合配置，合规/安全审计容易；成本或质量异常时能快速定位到渠道与变更，而不是追"这个会话为什么在第三方"；
6. **保留供应商竞争与选择权**：实际用量分布反映真实策略，客户保留随时调整供应商结构的能力。

> 注意精确表述：渠道亲和下**存量会话**在 TTL 内仍会粘滞（这是缓存/签名特性）；"忠实执行配置"指的是①错误不再永久改写路由、②新会话与重新选路按权重/优先级执行。不要向客户承诺"改权重后存量会话立即迁移"。

**若没有商务条款、成本也不占优（人情关系主导）时的主线**：
- 不再提"配置即商业决策"，改为"**消除非故意偏差**"：流量下滑不是客户的决策，是 new-api 默认值在偶发错误后改写了路由；我们只要求修掉这个偏差，路由决定权完全在客户。
- 三个不依赖成本/条款的卖点：
  1. **我方是签名兼容汇点**（真实技术刚需）：会话锚定我方不会 invalid signature，其他渠道不具备该能力；
  2. **零成本、零风险试点**：一个开关、先限一个模型/分组、48 小时、我方出监控报告、随时回滚；
  3. **伙伴式服务**：路由健康报告（实际 vs 配置）、优先支持、联合排障。
- 给客户内部推动者的话术："我们不是给某家供应商保量，只是把平台默认值造成的非故意偏差修掉；路由仍由我们自己的配置决定。"
- 若客户仍不愿改配置的备选：①我方把自身错误率压到接近零，减少棘轮触发；②争取在部分模型上设为 priority（新会话先试我方）；③借维护窗口请客户清一次缓存（帮忙式、低频）；④持续用质量/稳定性数据支撑关系。

### 6.5 纯净 stock new-api 减少 invalid signature 的配置清单

1. **版本**：升级到最新（rc.52+）。新版 AWS 请求体保留 `thinking`/`signature` 字段，`dto.Thinking` 支持 `block_binding` 透传；旧版本可能直接丢字段。
2. **渠道同构**：同一模型的所有兜底渠道使用同一渠道类型与 API 形态（全部 AWS Bedrock / 全部 Claude 原生），模型映射使用同一上游模型 ID 与版本。
3. **无需开启透传请求体**：当前版本 new-api 的 Claude→AWS 转换已保留 `thinking`/`signature` 字段（`ClaudeMediaMessage.Thinking/Signature`、`Thinking.BlockBinding`/`Extra`），不开透传也不会丢签名。透传会禁用参数覆盖、模型映射等能力，不作为建议。
   - **Anthropic 渠道（原生）默认改动清单**（stock new-api）：重序列化（`ClaudeMessage.Content` 为 `any`，块和字段全保留）；模型名按映射改写；`max_tokens` 显式 0 删除、缺省注入默认 **8192**（Messages API 必填，模型设置可调）；`speed`/`service_tier` 默认过滤（需渠道设置 allow）；`anthropic-version` 缺省补 `2023-06-01`、`anthropic-beta` 合并转发。**不改 system/tools/messages/thinking 内容**，`thinking.block_binding` 由客户端自带时原样透传（网关不主动添加）。
4. **渠道配置保持一致**：不要在不同渠道配置不同的参数覆盖、header 覆盖、模型重定向、thinking 配置。
5. **会话保持**：TTL 保持长（12h 或会话最大活跃窗口）；关闭「切换成功后更新会话绑定」；「渠道不可用时保留会话绑定」保持关闭。
6. **重试**：不要把 400 / `invalid_request_error` 加入自动重试码——同样的历史重放必然同样失败，只会浪费重试。
7. **客户端**：升级 Claude Code 到 **v2.1.282+**（自动剥离历史 thinking 重试；v2.1.334 完善网关改写 400/422 后的重试；2.0.x 不会自动恢复）；会话内不切换模型/厂商；保持历史 append-only（避免 rewind/compaction 改写）。
8. **兜底手段**：对仍频繁报错的模型使用 `model@thinking:off` 修饰符（或客户端关闭 thinking）——没有 thinking 块就不会有 invalid signature；代价是失去推理。也可选「必须使用原渠道」模式（彻底不切换渠道），但失败时不再兜底。
9. **注意**：stock new-api 没有"剥离 thinking 块"的开关（#5530 的「思维链转内容」只影响 OpenAI 兼容响应，不影响 API 转发路径）；参数覆盖也难以可靠注入嵌套的 `thinking.block_binding`。需要剥离只能加自建代理或由我方网关实现。

---

## 7. TTL 建议值

决策原则：**TTL ≈ min(上游缓存还能命中的空闲窗口, 可接受的故障后流量锁定上限)**。

| 上游 | 建议 TTL |
|---|---|
| Claude（默认 5min 缓存） | 300–600s |
| Claude（显式 1h 缓存） | 3600–3900s |
| OpenAI GPT-5.6+ 默认 30min 缓存 | 1800–2100s |
| OpenAI GPT-5.6+ 显式 12h 缓存 | 43200s（仅该规则） |
| 旧 OpenAI 模型 | 600–1800s |
| Gemini 显式缓存（默认 1h） | 3600s |
| Gemini 隐式缓存（无保证） | 3600s 起步 |
| DeepSeek | 3600s 足够 |
| 通用/混合流量 | 600–1800s（600 偏重故障恢复，1800 平衡） |

- new-api 默认 3600s 属于保守值：缓存收益最大化，但故障后锁定时间长；
- 若用 GPT 12h 缓存，**按规则拆**：GPT 规则 43200，其他规则 600；不要全局 12h；
- 全局设 0 会被当作 3600 处理，不等于关闭。

---

## 8. 验证方法

### 客户侧

1. **配置确认**：
   - 系统设置 → 请求策略 → 会话与重试，展开「会话缓存设置」看「默认会话有效期（秒）」；
   - 各会话规则 TTL 列表（0 = 跟随全局）；
   - 确认修改后已点击「保存更改」（文档特别提醒：规则弹窗保存只是草稿）。
2. **✦ 标记**：使用日志中渠道 ID 旁出现 ✦ = 命中会话绑定；调整后 ✦ 比例应下降。
3. **Redis（如启用）**：
   ```
   SCAN 0 MATCH new-api:channel_affinity:v1:* COUNT 100
   TTL <key>
   ```
   - TTL 落在 0~3600（或 0~43200）区间 → 配置生效；
   - 隔几分钟 TTL 回到接近满值 → 证明滑动续期；
   - 夜间/早晨各查一次，观察是否被请求刷新。
4. **缓存条目**：页面底栏「缓存条目」已用/容量；清空后应重新增长。
5. **新版本号**：`/api/status` 或控制台关于页；用于判断功能与默认值差异。

### 我方侧

- 监控发到我方的请求量/错误率/✦ 相关比例；
- 日志中搜索 `Invalid signature in thinking block`，定位方向与渠道；
- 观察窗口：调整后 24h 看回升，48h 看稳定。

---

## 9. 客户沟通材料

### 9.1 第一封：请客户确认配置（可直接复制）

> 你好，我们复盘了上周的故障和流量变化，发现一个现象：我们的错误率已经降到很低，但发往我们的请求量还在持续减少。我们怀疑这和 new-api 默认开启的"会话保持（渠道亲和）"有关——它的默认行为是：偶发错误时切换到备用渠道后，会话会被重新绑定到备用渠道，且只要会话有请求就一直续期，即使原渠道恢复也不会自动切回。
>
> 这不是你们配置的问题，是 new-api 的默认机制。想请你帮忙确认几项设置：
> 1. 你们 new-api 的版本号（控制台底部或"系统设置-关于"）；
> 2. 系统设置 → 请求策略 → 会话与重试，整页截图（特别是「会话默认设置」和下方的会话规则列表）；
> 3. 页面里展开「会话缓存设置」，截图「默认会话有效期（秒）」的数值；
> 4. 是否使用了 Redis；
> 5. （如果方便）GPT 渠道是否配了多把 key，多密钥模式是随机还是轮询。
>
> 发截图就行，分析我们来做。确认后我给你一个很小的调整建议，可以先试 24 小时，随时改回来。

### 9.2 第二封：引导调整（可直接复制）

> 谢谢！我们分析下来，建议先做一个最小改动试试，24 小时就能看到效果，随时可回滚：
>
> **第一步（必做）**：系统设置 → 请求策略 → 会话与重试 → 展开「会话缓存设置」，把「默认会话有效期（秒）」改为 **600**，保存后点一下「清空全部缓存」。
>
> 这样做的理由：上游 prompt cache 的有效期一般是 5–30 分钟（GPT 12h 需要显式开启），600 秒的会话保持已经足够覆盖缓存复用；超过这个时间的会话即使换渠道，缓存也早已失效，不会增加成本。而一旦我们有偶发错误，会话最多 10 分钟就会回到正常选路，我们的流量能自然恢复。
>
> **第二步（可选，如果第一步效果不明显）**：把「切换成功后更新会话绑定」关闭。这样故障切换后绑定仍保留在原渠道，我们恢复后下一轮请求就会回来。副作用是我们故障期间每个请求会先失败一次再切换，稍增延迟，所以可以等第一步观察后再决定。
>
> **如果你们 GPT 用了 12h 缓存**：不用全局改 600。可以在会话规则里单独给 GPT 模型的规则保留 43200，其他规则（比如 Claude）改成 600，两边都不损失。
>
> 改完后我们一起观察 24–48 小时：我这边看请求量回升情况，你那边看日志里渠道 ID 旁带 ✦ 的比例是否下降。如果没达到预期，把数值改回去就行，没有任何风险。

### 9.3 应对 invalid signature 顾虑（可直接复制）

> 你说的 invalid signature 我们理解，这是 Claude thinking 签名跨厂商不通用导致的，和缓存 TTL 本身无关。我们不会建议你现在缩短 TTL。可以先做一个不影响这个保护的调整：把「切换成功后更新会话绑定」关掉，TTL 保持 12 小时不变。这样我们的偶发错误不会再把会话永久迁走，我们恢复后会话会自动回流，而你现有的签名保护完全不受影响。
>
> 另外，我们想确认一下报错的方向：能否提供一条报 invalid signature 的请求 ID 和当时命中的渠道？如果是我们这边拒绝的，我们可以在网关侧做兼容（丢弃外来 thinking 块），之后你就可以安全地缩短会话有效期了。

### 9.4 异议应对

| 顾虑 | 回应 |
|---|---|
| "改短 TTL 会不会影响缓存命中率？" | 上游缓存 5–30 分钟；会话间隔超过 TTL 时缓存早已失效。用了 1h/12h 扩展缓存才需要对应更长的 TTL。 |
| "为什么要关闭绑定更新？" | 不关闭的话，一次故障就把会话永久迁走（只要会话活跃）；关闭后会话仍绑定原渠道，恢复后立即回流。代价是故障期间每次请求多一次失败尝试。 |
| "能不能只清缓存？" | 可以，立刻回升，但不改机制的话下次偶发错误还会长期粘住，治标不治本。 |
| "粘在别的渠道缓存命中率很高" | 命中率高是"粘住"的必然结果，不是该渠道更优的证据——任何渠道被粘住都会高命中。应比较**有效成本**（cache read/write 折扣后）与单价/配额/质量，而不是命中率。关闭绑定更新不会降低会话在首选渠道的命中率，只避免迁移导致的缓存重建；若某渠道确实更优，应通过权重/优先级配置体现，而不是让一次偶发错误替你决定路由。 |
| "版本旧，找不到这些设置" | 提供版本号/截图；若无「请求策略」，粘滞可能来自定制 fork 或其他机制，需另查。 |

---

## 10. 事实来源

- new-api 官方文档「请求策略配置」：https://docs.newapi.ai/zh/docs/guide/feature-guide/system-settings/settings-request-policies
- 上游源码：`service/channel_affinity.go`、`service/channel_select.go`、`middleware/distributor.go`、`pkg/cachex/hybrid_cache.go`、`setting/operation_setting/channel_affinity_setting.go`（main 分支，2026-12-14）
- PR #5006（key-level affinity，2026-06-23 关闭未合并）：https://github.com/QuantumNous/new-api/pull/5006
- Issue #5992（key 级亲和，仍 Open）：https://github.com/QuantumNous/new-api/issues/5992
- Issue #3414（stale affinity 阻断 fallback）：https://github.com/QuantumNous/new-api/issues/3414
- OpenAI prompt caching（30m/12h）：https://developers.openai.com/api/docs/guides/prompt-caching
- Anthropic prompt caching（5min/1h）：https://platform.claude.com/docs/en/build-with-claude/prompt-caching
- Anthropic API errors（invalid signature 处理）：https://platform.claude.com/docs/en/api/errors
- Anthropic thinking troubleshooting（drop_block / 前缀不匹配）：https://platform.claude.com/docs/en/build-with-claude/thinking-troubleshooting
- VS Code + Bedrock 实测 body 注入 workaround：https://github.com/microsoft/vscode/issues/346260
- opencode Bedrock Converse `additionalModelRequestFields` workaround：https://github.com/anomalyco/opencode/issues/51481
- Claude thinking 跨厂商签名问题：https://wokey.ai/blog/claude-invalid-signature-in-thinking-block
- 客户实际配置：客户口头确认粘滞有效期很长（约 12h）；待截图/Redis TTL 复核。

---

## 11. 最终推进方案（按比例回流的分阶段执行）

**核心逻辑**：客户的渠道优先级/权重本来就会按比例分配新会话；流量持续流向第三方是因为「一次错误 → 绑定永久迁移」。因此只需要：①止住迁移（关闭 SwitchOnSuccess）；②一次性释放存量绑定（我方先修好 thinking 兼容，再清缓存/灰度迁移）；③按目标比例设置权重。不需要客户牺牲 invalid signature 防护（TTL 可以先不动）。

### 阶段 0：诊断确认（客户 5 分钟）
- 截图：默认会话有效期、各规则 TTL、SwitchOnSuccess 当前值、是否 Redis；
- 抓一条 invalid signature 完整报错（确认是前缀不匹配还是外来签名）+ 当时的渠道/模型；
- 记录当前 ✦ 比例与我方流量占比作为基线。

### 阶段 1：止血（客户侧一个开关）
- 关闭「切换成功后更新会话绑定」；TTL 保持 12h 不变；
- 效果：我方偶发错误不再把会话永久迁到第三方；新会话仍按权重/优先级分配；
- 代价：我方故障期间每个请求先失败一次再兜底（错误率收敛后影响很小）。

### 阶段 2：确认我方签名兼容（可能已具备）
- 我方网关已支持剥离 thinking 签名重试 → 会话回流我方不会 400；
- 验证：在日志中确认剥离重试确实生效（4.6 剥离外来块；5.5 若需 drop_block 则确认透传）；
- 客户侧其他渠道不一定支持 → 这正是要防止会话迁离首选渠道的另一个理由。

### 阶段 3：释放存量 + 校准比例（推荐灰度迁移）
- 因为签名兼容是**单向**的（→ 我方安全，我方 → 不兼容第三方有风险），不要在所有渠道都启用时直接「清空全部缓存」——会话可能被随机重选到不兼容渠道；
- 推荐：低峰期**临时禁用第三方渠道**（只保留我方渠道），点「清空全部缓存」或等绑定过期后重新选路 → 会话全部安全地重新绑定到我方；几分钟后再恢复第三方渠道；
- 恢复后，**新会话**按客户权重/优先级分配；存量会话因 SwitchOnSuccess 已关闭会留在我方，随会话更替逐步回归目标比例；
- 若客户所有兜底渠道都是官方/Bedrock（签名可移植），可直接清空缓存，风险较低；
- 可选：对非长会话模型把 TTL 调短（600–1800s），让空闲会话周期性回到正常选路。

### 阶段 4：观察与回滚
- 观察 24–48h：我方流量占比应回升并稳定在权重附近；✦ 比例下降；invalid signature 为 0；客户缓存命中率/成本不变差；
- 回滚：改回 SwitchOnSuccess 原值即可；TTL 只影响之后新写入的绑定。

### 客户收益（沟通口径）
1. 渠道权重/优先级重新生效，路由回到客户配置的预期；
2. 会话不再被一次错误锁死在非首选渠道，价格/质量回到预期；
3. 兜底能力完整保留；
4. 会话厂商稳定 → invalid signature 与缓存重建减少；
5. 故障恢复后自动回流，不需要人工干预。
