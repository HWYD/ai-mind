# 0021. Redis Runtime Event Hot Tail

- Status: Accepted for the v0.6.3 local MVP. Production topology and rollout remain pending.
- Date: 2026-09-30
- Deciders: AI Mind maintainers
- Technical area: streaming runtime, data ownership, production topology

## Context

The current stream recovery implementation writes each public runtime event to PostgreSQL before forwarding NDJSON. This supplies ordered replay but puts high-frequency ordinary model output on the durable database hot path. Ordinary chat needs a brief reconnect tail, while a completed assistant answer is business data with much longer retention. These are separate storage requirements.

Tasklist, Delivery and Image streams have control-state, interruption, or special execution semantics and currently use PostgreSQL event history. General ReAct is deliberately run-local under ADR 0019; this decision must not be read as authorization for graph checkpoint/recovery.

## Decision

For v0.6.3, ordinary `StreamRunKind.chat` runtime events will be stored in a Redis Stream hot tail after public projection/validation and before normal NDJSON forwarding. Application sequence `N` maps internally to Stream ID `N-0`; append and absolute expiry are issued together, and an unknown result degrades without retry. Redis retains a terminal tail for 600 seconds, uses an absolute 900-second active-key safety expiry, approximately trims at 20,000 entries, and admits at most 2MiB cumulative canonical envelope bytes per Run. Recovery uses bounded `XREVRANGE`/paged `XRANGE` while preserving the current NDJSON route, cursor, 500ms active follow, and heartbeat semantics.

PostgreSQL remains authoritative for run ownership/status and adds one completed, public-safe assistant business Message per successful ordinary run. That record is committed before exposing a completed terminal state. Its unique restricted `streamRunId` is the sole relation, and the linked minimal Run remains available for ownership/idempotency after short replay retention expires. Redis failure is fail-open for the already connected client and explicitly degrades replay; Redis is not a durable event archive.

Special stream kinds retain PostgreSQL `StreamEvent` behavior. v0.6.3 adds no PostgresSaver/checkpointer, execution resume, rate limiter, Redis-backed memory, Redis Pub/Sub, consumer groups, Sentinel, or cluster.

Host development uses a loopback-only disposable Redis 7.2.16 instance. The production target requires mirroring the reviewed image to TCR and verifying one internal service with 128 MiB `maxmemory`, `noeviction`, a 256 MiB container limit, no AOF/RDB, `/data` tmpfs, separate application and health ACL users and no published port. Both release paths verify the pinned TCR digest and application ACL. Production rollout remains unverified. Failed deployments stop for investigation.

## Consequences

### Positive

- Normal ordinary streaming avoids PostgreSQL per-event writes while retaining a bounded reconnect window.
- Long-lived completed user-visible answers have a dedicated durable business record.
- Redis faults do not unnecessarily stall a live answer.
- The release stays narrow and does not alter graph state ownership.

### Trade-offs

- A client disconnect during a Redis failure window cannot replay the missing events; it may retrieve only the durable final Message after completion.
- Redis adds a production service, credential, monitoring, capacity, and deployment obligation.
- A single-host Redis does not recover model execution after process loss.

## Compatibility and migration

Existing `StreamEvent` data is retained. New ordinary chat runs select Redis explicitly. Old runs and special streams continue PostgreSQL replay. Apply the additive migration before starting the new Webapp. Deleting a conversation removes its completed answers and associated ordinary Runs after ownership checks. Access through the old cursor ends immediately, while Redis entries expire on their original schedule.

## References

- [v0.6.3 design](../versions/v0.6.3-redis-runtime-events.md)
- [Stream recovery architecture](../architecture/stream-recovery.md)
- [ADR 0019](./0019-general-react-agent-runtime.md)
