# Stream Recovery Architecture

## Summary

v0.6.3 起，新建普通聊天使用 Redis Streams 暂存公开事件，PostgreSQL 保存完成的回答和运行元数据。旧 Run、Tasklist、Delivery 和 Image 继续从 PostgreSQL 回放。恢复请求按 Run 创建时记录的 `eventBackend` 分流。

v0.4.10 为 AI Mind 的三类当前 NDJSON 流增加 resumable recovery：

- ordinary chat；
- Tasklist Agent；
- Delivery Chain。

核心设计是：初始执行仍由 `POST + NDJSON` 发起；断线恢复走 `GET /api/chat/runs/{runId}/stream`；服务端只持久化 public stream envelope；客户端用 cursor 去重、补齐和继续展示。

## Protocol Shape

初始请求：

```text
POST /api/chat
Accept: application/x-ndjson; profile="ai-mind-resumable-v1"
Idempotency-Key: <stable client request id>
```

成功创建新运行时，响应仍是 NDJSON stream，并带：

- `X-Run-Id`
- `X-Stream-Protocol: ai-mind-resumable-v1`
- `Content-Type: application/x-ndjson; profile="ai-mind-resumable-v1"`

`POST /api/chat` 的成功响应固定为上述 envelope stream。`Idempotency-Key` 对所有初始请求都是必填项；`Accept` profile 用于客户端声明，不用于回退到 raw chunk 模式。v0.4.10 仍处于预发布产品分享阶段，因此部署完整 webapp 镜像后，未刷新的旧页面和裸 chunk 客户端不受兼容性保证。

duplicate POST 不返回 NDJSON，而是返回 JSON descriptor：

```json
{
    "kind": "stream-replay",
    "replayed": true,
    "runId": "run_...",
    "status": "running",
    "lastSequence": 42,
    "streamUrl": "/api/chat/runs/run_.../stream"
}
```

客户端必须识别该 descriptor，并改用 `streamUrl` + `Last-Event-ID` 恢复已有 run，不能把 JSON descriptor 当作普通 NDJSON chunk 消费。

恢复请求：

```text
GET /api/chat/runs/{runId}/stream
Last-Event-ID: <last applied sequence>
```

也支持 `?after=<sequence>`，但如果 header 和 query 同时存在，二者必须一致。

## Envelope and Cursor

resumable stream 使用 `StreamEventEnvelope`：

- `protocolVersion`
- `eventId`
- `runId`
- `sequence`
- `eventKind`
- `payload`
- optional `runStatus`
- optional terminal metadata

cursor 使用已经成功应用到 UI 的最后一个 `sequence`。客户端规则：

- blank line 是 heartbeat，不推进 cursor；
- duplicate sequence 跳过；
- gap 视为恢复失败，进入 recovery GET；
- terminal envelope 停止后续 retry。

## Persistence Model

PostgreSQL 中有四类记录：

- `StreamRequest`：owner session + idempotency key + request fingerprint -> run；
- `StreamRun`：run kind、owner、status、lastSequence、terminalSequence、retention、executionOwnerId、cancelRequestedAt；
- `StreamEvent` 保存旧 Run 与专用流的逐事件记录。
- `CompletedAssistantMessage` 保存普通聊天已完成的公开回答。回答和 Run 完成状态在同一事务提交，随后才发送成功终态。保存失败时页面保留已收到的文字并提示失败。

普通聊天事件先通过公开协议校验，再以 `sequence-0` 写入 Redis。每次追加都在同一事务内设置绝对过期时间，活动期按 Run 创建时刻加 900 秒计算，成功写入终态后保留 600 秒。每个 Run 最多接纳 2 MiB，按约 20,000 条裁剪。握手预算 250 ms，命令预算 100 ms。故障后当前连接继续接收内容，该 Run 停止补流写入。熔断器按 5、10、20、30 秒退避探测，连续三次健康采样后允许新 Run 使用 Redis。

恢复前先验证 owner。Redis 回放以实际末条事件确定上限，每页 32 条。游标超前返回 409，已降级的活动 Run 返回 503。已完成且回放不可用时返回 410 和 `finalState.message`，页面以完整答案替换部分文字。此时短期事件过期不影响读取。删除会话时，服务按 owner 和 conversation 清理已提交的普通回答及关联 Run，旧 Run ID 随即失效。其他页面仍在执行的聊天不会被取消。

默认 retention boundary：

- `maxRetainedEvents`: 20,000 / run；
- `maxEventPayloadBytes`: 256 KiB / event；
- retained log gap 返回 `CURSOR_EXPIRED`；
- cursor ahead 返回 `CURSOR_AHEAD`。

## Ownership

Stream recovery 使用 browser session 派生的 owner session hash。GET recovery、cancel 和 final-state retrieval 都必须通过 owner 校验。

跨 session 访问不能暴露 event 内容。公开响应只返回 safe error code、safe message、是否可 restart / retrieve final state 等信息。

## Execution Lifetime

resumable mode 下，request disconnect 不再直接取消后端执行。执行由 `StreamExecutionCoordinator` 管理 run-scoped controller：

- `request.signal` 只代表初始 HTTP 连接；
- `executionOwnerId` 防止同一 run 启动第二个 active executor；
- `cancelRequestedAt` 是 durable cancel intent；
- active executor polling cancel intent 并触发 run-scoped abort。

v0.4.10 不承诺 process crash takeover。Node.js process 崩溃后，正在内存中执行的 runtime 不会自动恢复；客户端只能根据已持久化 events 获取 final-state/restart guidance。

## AgentRun and Checkpoint Boundary

Tasklist Agent 的 `AgentRun` / `AgentInterrupt` / LangGraph checkpoint 仍是 Agent business state 的事实源。

Stream recovery 不保存 raw GraphState，不保存 checkpoint，不改变 Agent business transition。Tasklist resumable stream 只保证 public event sequence、paused/resume/reject/version mismatch 的 stream projection 和同一个 `runId` 的恢复订阅。

## Client State

前端区分以下恢复状态：

- `idle`
- `connected`
- `disconnected`
- `reconnecting`
- `paused`
- `terminal`
- `recovery_unavailable`

cancel 优先于下一轮 retry。用户显式停止时，客户端 abort 当前 reader，并向 `/api/chat/runs/{runId}/cancel` 发送 cancel intent。

## Initial POST Response-Loss Recovery

Before a client receives `X-Run-Id` or a replay descriptor, it cannot use the recovery GET endpoint. In the same page lifetime only, the client keeps the original request payload and `Idempotency-Key` and retries the initial `POST /api/chat` for transport failures, a missing stream body, and HTTP `408`, `502`, `503`, or `504`.

This initial-request policy is separate from GET recovery: it uses at most three retries within 20 seconds with the existing exponential backoff and jitter. A duplicate POST is expected to return `stream-replay`, after which the client enters the normal cursor-based GET recovery path. Validation, authorization, conflict responses, cancellation, unmount, and any request that has obtained a `runId` do not retry the POST. When the budget is exhausted, the UI reports that the initial submission is unconfirmed rather than claiming the server did not accept it.

## Image Generation Runs

v0.4.12 将 `image_generation` 加入 StreamRun kind。它沿用同一 owner session、幂等提交、公开事件投影、显式取消和 cursor recovery 语义，但外部 Provider 调用仍是至多一次的不可恢复副作用：重放只恢复安全 stream events，不会续跑或重复生成。

图片结果的 Provider URL 不写入 StreamEvent。运行记录只在服务端保存临时 URL 与过期元数据，浏览器通过拥有者校验后的 `GET /api/chat/runs/{runId}/image` 读取验证后的同源字节。取消和失败均为 terminal 状态，晚到 Provider 结果不会覆盖它们。

## Related Documents

## Initial POST and EOF Closure

初始 POST 的 20 秒预算现在同时约束退避等待和在途 request：每个 attempt 仅使用剩余预算，预算到期时只 abort 该 attempt；用户取消和页面卸载仍沿用原 controller 的取消语义。拿到 response 后会清除预算 timer，但保留取消信号与 response body 的连接。

已知 run 的 reader 只有在收到 terminal 或 `paused` lifecycle 后才能把 EOF 当作正常完成。否则 EOF 会按当前 cursor 转为 GET recovery。`stream-replay` descriptor 的首次 direct GET 也遵循这一规则，临时失败会进入已有 GET retry，而不会重发 POST。

对于 draft conversation，若 StreamRun 已创建但会话注册失败，route 会投影固定、安全的 `failed` lifecycle。这样 replay/final-state 查询不会无限等待不存在的 executor，且原始内部异常不会进入 public stream DTO。

- [ADR-0015](../adr/0015-resumable-agent-stream-recovery.md)
- [v0.4.10 version doc](../versions/v0.4.10-resumable-agent-streams.md)
- [v0.4.10 spec](../../specs/v0.4.10-resumable-agent-streams/)

## Convergence Clarifications

- PostgreSQL-backed events use rolling retention (`appendTime + 10 minutes`). Redis-backed events use the fixed windows described above.
- `StreamRun.agentRunId` is nullable for generic streams, but Tasklist associations use a foreign key and unique index. The association is written explicitly after `AgentRun` creation and is never inferred from an arbitrary event.
- Cancel is a durable intent. The route does not project a terminal status before the executor stops; the existing optimistic client aborts local reading/retry immediately without a visible cancelling state.
- Same-page reconnect is supported. Refresh/close does not reattach an active subscription; persisted final conversation results remain readable through normal hydration.

# v0.6.0 Durable Projection And Backpressure

v0.6.3 起，`StreamEventStore` 的批量 PostgreSQL 写入用于专用流。普通聊天通过 `projectRuntimeEvent()` 校验公开事件，在 Redis 写入成功或明确降级后按序投递。

`DurableStreamProjectionBuffer` 对每个 Run 做 40ms/256-char microbatch，首个 text delta、结构事件和 terminal 强制 flush。pending queue 的高水位为 64 items/256KiB，低水位为 32 items/128KiB。高水位时 producer 等待，取消、截止或 projection failure 会唤醒 waiter 并清理 timer/listener。NDJSON 连接断开只关闭当前 writer，执行仍随 Run 继续。

终态一致性在写入和恢复时均 fail-closed：terminal event 必须占据 `StreamRun.lastSequence`，即 `terminalSequence === lastSequence`；`status`、`runStatus`、`terminalState` 与 payload 类型（completed/finish、failed/error、rejected/finish、cancelled/finish 或 error、version_mismatch/run-status）必须一致。任何不一致都回滚写入或拒绝恢复，禁止把损坏状态投影为完成。

General ReAct 的可回放生命周期事件是 `agent-run-start/end`，前端投影为 `agent-run`；Tasklist 等专用 LangGraph 事件继续使用 `agent-graph-*` 并投影为 `agent-graph`。两者共享 StreamRun/StreamEvent envelope、cursor 和 terminal 语义，但不共享 UI 类型或 Graph metadata。

v0.6.1 replaces the fixed General ReAct Action + Answer projection. `agent-text-*` events are public-safe durable events: the first Agent text delta flushes immediately; subsequent deltas retain the existing 40ms/256-char batching; an `agent-text-end(commentary)` is committed before the following Tool start. Replay keeps the stable `partId`, `modelTurnId`, end outcome and completed `agent-run-end.finalizationMode`.

Only completed public-safe commentary and one completed final Agent text can enter a completed local snapshot. Pending/interrupted Agent text, cancelled/failed runs, raw provider metadata, reasoning and raw Tool payloads remain excluded. Historical snapshots without Agent text remain compatible; a v0.6.1 Agent text Run missing completion provenance fails closed instead of guessing the header or Memory eligibility.
