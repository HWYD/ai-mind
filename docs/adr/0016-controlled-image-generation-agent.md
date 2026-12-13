# ADR-0016：受控图像生成 Agent

状态 Accepted，2026-12-13 修订生图 Tool、共享 Redis 配额与固定模型
最初决策日期为 2026-08-01。

## 背景

AI Mind 在 v0.4.12 引入受控的 `/image` 规划链。v0.6.4 允许 General ReAct 根据当前用户明确要求调用生图 Tool，同时复用现有 Provider、Repository、配额和临时内容边界。图像生成具有付费副作用、临时 URL 和二进制内容，需要限制执行次数、验证用户授权，并在父 Run 成功后交付。

## 决策

- 普通聊天在当前用户明确要求生成一张图片时，由 General ReAct 自主组织 Prompt 并选择 `generate_image`。该决策覆盖旧的 `/image` 唯一入口限制。Tool 仅绑定 General ReAct 固定工具面，strict 参数只有 `prompt` 与 `aspectRatio`，服务端从当前真实用户消息校验授权并执行出站 secret guard。
- 原 `/image` 入口保持兼容，继续使用独立 LangGraph `StateGraph` 运行 ImageBrief、提示词草拟、检查和最多一次修正。图只保存可序列化领域状态，不保存 Provider client、Prompt 输出、密钥、writer 或 Prisma client。普通聊天 Tool 直接使用 General ReAct 整理的 Prompt 调用共享 Provider。
- 图像模型固定为 `doubao-seedream-5.0-flash`，固定 Agent Plan endpoint 仅由服务端配置模块持有，继续复用现有 `AI_MIND_DOUBAO_API_KEY`。该决策替代原 `doubao-seedream-5.0-lite` 选择，后者在该接口返回 `UnsupportedModel`。Flash 请求省略其不支持的 `sequential_image_generation` 参数，结果继续校验为恰好一张图片。
- 普通聊天单个 Run 最多一次通过参数校验的生图申请，参数校验失败可修正。校验通过后，授权、配额或执行失败仍占用资格。`artifact-generation` Profile 单次等待上限 120 秒，并受既有 Action/Run 剩余预算约束。Tool 外层及 Provider 自动重试均为零，安全 observation 通过配对 ToolMessage 返回原 Loop。
- `/image` 单次 run 只允许一次逻辑图像生成、最多五个逻辑规划节点调用和最多一次提示词修正。每个规划节点只产生一次逻辑结构化结果，并仅对 timeout、rate-limit、connection 错误最多执行三次底层模型请求，结构化输出校验失败直接安全失败。
- `/image` 首次 Prompt `block` 会额外执行一次字面冲突复核，只有能定位原始描述中的明确互斥要求才终止。该入口保留图片 Provider 对确定 HTTP `429` 与 `5xx` 最多三次请求的原策略，未知投递状态不重试。Provider 缺少可确认的幂等契约，`5xx` 重试可能额外计费。
- 两个入口共享 `ImageGenerationRun`、Session 活跃 lease、`streamRunId` 唯一约束和 `markGenerationStarted` 条件更新。先由 PostgreSQL 占权，再从 Redis 原子检查并扣减 IP/Session 生图额度，受理成功后的失败或取消继续计数。
- 每日次数限流使用现有非持久化 Redis，按 `Asia/Shanghai` 自然日于北京时间 00:00 重置。保留原环境变量与默认额度，生图 Session/IP 为 3/10，IP 可配置 10–20。普通聊天及 tasklist 继续共享原 `shared` 计数器，按入口阈值检查。
- 限流启用时采用 Fail-closed，明确超限返回 HTTP 429，Redis 不可用、超时、OOM 或扣减结果未知时拒绝新请求并返回 HTTP 503，聊天内生图使用安全 Tool 错误。Redis 恢复后允许下一次新申请有界重连。已受理运行、幂等读取、重连和下载沿用原行为。
- 只对本次持有的新扣减 receipt、在确定未受理时执行一次原窗口回滚。未知扣减不自动重试或退款，异常情况下可能保守误扣。Redis 自身重启会丢失当日计数。
- 不启用 checkpoint、resume、HITL 或多 Agent 协作。该图的职责是受控规划，不是可恢复的通用工作流。
- Provider 返回的临时 URL 只保存在受所有权保护的服务端记录中。浏览器仅接收同源内容路径、过期时间、尺寸和 MIME 等安全元数据，并通过同源代理读取预览/下载字节。
- 普通聊天在 Tool attempt 成功确认后发送 `image-result-ready`，并通过现有 PostgreSQL 事务提交含严格图片 Part 的完整回答与父成功终态。前端在真实 completed terminal 或恢复的 completed final-state 后展示和读取图片，失败或取消丢弃待交付引用。内容接口同时校验图片与父 Run 归属、图片 ready、父 Run completed 及有效期。
- 普通聊天复用 Redis 事件回放，已完成且回放不可用时通过 PostgreSQL 完整回答恢复图片引用。`/image` 保留原 PostgreSQL 专用回放。回放与内容读取复用真实结果，不启动 Provider 或新增扣减。
- 浏览器可在当前 trusted Origin profile 的 IndexedDB 缓存已验证的图片 Blob（最多 30 张或 100 MiB，LRU 淘汰），用于刷新后的预览与下载；Provider URL、Base64 和 Object URL 不持久化。
- `/image` 进度使用既有 `workflow-progress-*` 和 image chunks，普通聊天使用既有 Tool Trace 和 `image-result-ready`。阶段与总耗时允许进入公开流，内部 Prompt、检查细节、Provider URL、图片字节、密钥和原始错误受到公开数据边界保护。

## 后果

该决策带来以下效果。

- 普通聊天与 `/image` 共用生图限额、活动任务约束和临时内容安全边界。
- LangGraph 显式表达 pass/revise/block 分支，避免手写顺序 runner 随分支增长而失控。
- 前端可展示 ImageBrief、进度、临时预览和下载，而不获得敏感 Provider 信息。

当前存在以下限制。

- 首版仅支持单张文生图；编辑、局部重绘、扩图、去背景、参考图和多图均明确拒绝。
- 不提供 Prompt 编辑、人工确认、对未知投递状态的自动重试、成本估算、服务端对象存储、跨设备历史结果恢复或长期媒体库。
- Stream 的可恢复性不等于 Provider 调用可恢复；进程崩溃后不会续跑或重复图像生成。
- Redis 与 PostgreSQL 分别提交，跨库故障可能保守误扣。Redis 非持久化使其重启后的配额无法延续此前计数。

## 备选方案

- 普通聊天使用受控 Tool 直接调用 Provider，v0.6.4 采用。General ReAct 组织 Prompt，现有 Tool Runtime 负责授权、预算和配对结果，Repository 与共享受理负责并发及配额边界。
- 普通聊天复用完整 `/image` 规划图，保留为专用入口方案。普通聊天已具备需求理解与 Prompt 组织能力，额外规划会增加模型调用和验证成本。
- 前端直接读取 Provider URL 会泄露临时签名 URL，并使所有权、MIME、大小和重定向校验失去服务端统一入口。
- 给生图增加开放式重试或 HITL，会增加付费副作用与恢复语义。当前采用单次申请、零重试 Tool，沿用现有 Runtime 和 UI。

## 相关文档

- [Image Generation Agent Architecture](../architecture/image-generation-agent.md)
- [Stream Recovery Architecture](../architecture/stream-recovery.md)
- [v0.4.12 version document](../versions/v0.4.12-image-generation-agent.md)
- [v0.5.1 version document](../versions/v0.5.1-chat-experience-reliability.md)
