# 图像生成 Agent 架构

## 目标与边界

v0.4.12 引入 `/image` 专用单张文生图路径，v0.6.4 将同一图片 Provider 接入 General ReAct 的 `generate_image` Tool。普通聊天中用户明确要求生图时，General ReAct 自主组织 Prompt 并调用 Tool。两个入口共用任务受理、Session 活跃约束和生图配额，使用固定的 `doubao-seedream-5.0-flash` 服务端 Provider，并复用当前浏览器 profile 的本地缓存、预览和下载。

当前能力范围为单张文生图。

## 主链路

普通聊天通过既有 ReAct Loop 执行。

```text
用户明确要求生成一张图片
  -> POST /api/chat -> StreamRun(kind=chat)
  -> General ReAct -> generate_image(prompt, aspectRatio)
  -> ImageGenerationRun active lease -> Redis image quota
  -> fixed Seedream provider (one HTTP attempt)
  -> persist temporary result + pending image-result-ready
  -> safe Tool observation -> ReAct continuation and final answer
  -> PostgreSQL completed answer + parent completed state
  -> completed terminal -> preview/download
```

原 `/image` 入口继续执行独立规划链。

```text
/image description
  -> POST /api/chat
  -> StreamRun(kind=image_generation) + ImageGenerationRun active lease
  -> shared Redis image quota
  -> chat-service facade
  -> ImageGenerationRunCoordinator
  -> Image Generation LangGraph StateGraph
       ImageBrief -> PromptDraft -> PromptInspect
                                 -> optional one PromptRevision -> PromptInspect
                                 -> blocking result -> PromptBlockConfirmation
  -> fixed Seedream provider (one logical generation, at most three HTTP attempts)
  -> publish temporary server-side result
  -> public stream: ImageBrief + workflow progress + image-result-ready
  -> parent completed terminal
  -> GET /api/chat/runs/{runId}/image
  -> validated bytes -> browser Blob preview/download
  -> bounded IndexedDB cache for refresh recovery
```

## Graph boundary

`ImageGenerationGraphState` 只包含原始描述、ImageBrief、公开摘要、Prompt 检查与 block 复核结果、受限计数和终态。`StateGraph` 负责命名节点和 conditional edges，Coordinator 负责 Repository、Provider、AbortSignal 与 stream writer 等副作用。

该规划图服务于 `/image`。普通聊天由 General ReAct 组织 Prompt，直接调用 `generate_image`，参数采用 strict schema，仅接受 trim 后 1–2000 Unicode code points 的 `prompt` 和既有三个比例值。Tool 只绑定 General ReAct 固定工具面，服务端以当前真实用户消息做轻量授权校验并复用出站 secret guard。

单个普通聊天 Run 在生图参数校验通过后即占用一次申请资格，后续授权、配额或执行失败也不能再次申请。Tool 使用 `artifact-generation` Profile，单次等待上限 120 秒，并受既有 Action 和 Run 剩余预算约束。Tool 外层与 Provider 自动重试均为零，结果通过配对 ToolMessage 返回原 Loop，允许后续工具执行与最终回答。

## 每日配额与防刷

配额由共享 Redis 计数，按 `Asia/Shanghai` 自然日计算，北京时间 00:00 切换窗口，历史 Key 按 TTL 清理。`/image` 和普通聊天生图合计使用同一 `image` 配额，同一浏览器 Session 默认每天最多 3 个已受理任务，同一 IP 默认每天最多 10 个，IP 上限可在 10–20 范围内配置。普通聊天另按既有规则计入聊天配额。

所有现有限流入口沿用原环境变量及默认值。

| 入口及计数作用域          | IP / 日 | Session / 日 |
| ------------------------- | ------: | -----------: |
| chat / 默认入口，`shared` |     200 |          100 |
| tasklist，`shared`        |      50 |           20 |
| 两个生图入口，`image`     |      10 |            3 |

`shared` 共用计数器，按实际入口的阈值检查。生图先通过 PostgreSQL 创建唯一记录并取得 Session 活跃 lease，再使用 Lua 原子检查并扣减 IP 和 Session 两个维度。无效参数、幂等重放和活动任务冲突不计生图次数。共享受理成功后的生成失败、取消或父 Run 失败仍计数。

侧边栏的「每日用量」通过 `GET /api/chat/usage` 查询当前会话。剩余次数取 IP 与 Session 剩余值的较小值，最低为 0，显示上限采用 Session 配置。聊天指标读取普通聊天与 Tasklist 的共享计数，采用普通聊天的阈值。查询只读当前北京时间自然日的计数，响应禁止缓存。浮层在打开及打开期间的聊天或生图请求结束后重新查询。

限流默认启用，显式关闭继续沿用既有配置语义。启用时采用 Fail-closed，明确超限返回 HTTP 429，Redis 不可用、超时、OOM 或扣减结果未知时，新请求返回 HTTP 503，聊天内生图返回安全 Tool 错误。已受理执行、幂等读取、重连和下载继续沿用原路径。Redis 恢复后，下一次新配额申请可进行有界重连。

只允许本次明确新扣减的持有者在确定未受理时按原 receipt 回滚一次。扣减结果未知时保守拒绝新执行并保留可能的扣减，避免盲目重试或退款。Redis 与 PostgreSQL 分别提交，异常情况下可能保守误扣。Redis 继续使用既有非持久化设置，其自身重启会丢失当日计数。

`/image` 规划链固定上限如下。

- `planningModelCalls <= 5`
- `promptRevisionCount <= 1`
- `generationCount <= 1`

每个图节点只产生一次逻辑结构化规划结果，该节点的底层规划模型只会对 timeout、rate limit 与连接故障进行最多三次请求。单次 run 仍最多执行五个逻辑规划节点。首次 blocking 检查会额外进行一次严格复核，只有复核能从原始描述中指出两段明确互斥的字面要求时才终止，否则继续生成。

## Provider 与临时内容边界

固定模型和 endpoint 位于服务端 image provider config，密钥复用 `AI_MIND_DOUBAO_API_KEY`。Flash 通过 Agent Plan endpoint 调用，省略该模型不支持的 `sequential_image_generation` 参数，结果仍必须恰好包含一张图片。

两个入口复用 `streamRunId` 唯一约束和 `markGenerationStarted` 条件更新保护一次逻辑生成。普通聊天 Tool 只调用 Provider 一次。原 `/image` 对确定的 HTTP `429` 与 `5xx` 保留同一 run 内最多三次请求，退避优先遵从 1–10 秒的 `Retry-After`，否则使用 1–2 秒、2–4 秒的带抖动退避，取消会中止等待。其他 4xx、内容拒绝、无效结果和投递状态不明确的网络异常不自动重试。当前图片 Provider 没有可确认的幂等契约，`/image` 的 `5xx` 自动重试可能产生重复结果或额外计费，这是该专用入口保留的可用性权衡。

Provider URL 仅保留在 `ImageGenerationRun` 中。内容路由验证图片记录与父 `StreamRun` 的 Session 归属、图片 ready、父 Run completed 和逻辑有效期，再使用固定 host allowlist、HTTPS、无重定向、15 秒超时、20 MiB 上限、MIME 与 magic bytes 校验读取字节。返回使用 `private, no-store` 与 `nosniff`。

浏览器只会把已经由同源内容路由验证读取的 Blob 写入当前 Origin 的 IndexedDB；Provider URL、Base64 和 Object URL 永不持久化。缓存以 `runId` 关联会话公开元数据，最多保留 30 张或 100 MiB，按最后访问时间 LRU 淘汰。刷新时优先读取本地 Blob；未命中时才读取未过期的临时结果。两者都不可用则保留结果卡片并显示“图片已失效”占位。临时结果的服务端过期时间仍取可靠 Provider expiry 与 ready 后十分钟中的较早值。

## Stream 与可观测性

`/image` 使用既有 `workflow-progress-start/step/end`，记录画面需求、提示词、生成、预览等安全阶段耗时，并在 terminal workflow event 写入服务端总耗时。Provider 重试保持既有“正在生成图片”步骤，客户端按明确终态结束进度。普通聊天复用 Tool Trace 表达生图调用状态，Tool observation 仅包含生成状态、父 runId 及允许的 MIME/尺寸。

Provider 结果持久化且 Tool attempt 成功确认后，普通聊天发送待交付的 `image-result-ready`。Accumulator 采集严格图片 Part，与最终公开文本一起通过既有 PostgreSQL 完成事务保存，并提交父 Run 成功终态。前端只在真实 completed terminal 或恢复的 completed final-state 后正式展示图片并读取内容。失败或取消会丢弃本轮待交付引用。

公开流只包含 ImageBrief 摘要、同源 content path、临时标记、过期时间、允许的 MIME/尺寸、进度、耗时和安全错误码。它不包含 internal Prompt、检查细节、GraphState、Provider URL、图片字节、API Key 或原始 Provider 错误。

## 取消与恢复

图像 run 复用 StreamRun 的幂等和显式 cancel intent。取消会 abort 活动 Provider 请求、释放 active lease，并丢弃晚到结果。Stream event replay 只恢复安全的公开事件；它不会恢复或重复 Provider 调用。稳定本地会话快照只恢复公开 ImageBrief/ImageResult 元数据，具体图片只从独立本地缓存读取，绝不把 Blob 写入快照。

普通聊天图片事件进入既有 Redis 回放，已完成且回放不可用时通过 PostgreSQL 完整回答恢复图片引用与文本，按稳定 Part/run identity 去重。`/image` 继续使用原 PostgreSQL 专用回放。重连、回放和读取均复用结果，不重新生图或扣减配额。会话删除沿用完成消息与父 Run 的删除路径，关联图片记录随父 Run 级联删除。
