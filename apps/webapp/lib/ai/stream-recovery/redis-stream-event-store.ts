import { ErrorReply, MultiErrorReply } from 'redis'

import { type StreamEventEnvelopeDto, streamEventEnvelopeSchema } from '@/lib/ai/stream-recovery/contracts'
import {
    type AppendRuntimeEventInput,
    type AppendRuntimeEventResult,
    maxRuntimeEventBytesPerRun,
    type ReplayRuntimeEventsInput,
    type ReplayRuntimeEventsResult,
    type RuntimeEventStore,
    toRuntimeEventStreamId,
} from '@/lib/ai/stream-recovery/runtime-event-store'
import { getSharedRedisRuntimeClient } from '@/lib/redis/redis-client'

const maxRetainedEvents = 20_000
const maxReplayCycleMs = 2_000

type RedisStreamTransaction = {
    exec(): Promise<unknown>
    pExpireAt(key: string, timestamp: Date): RedisStreamTransaction
    xAdd(
        key: string,
        id: string,
        message: Record<string, string>,
        options: { TRIM: { strategy: 'MAXLEN'; strategyModifier: '~'; threshold: number } }
    ): RedisStreamTransaction
}

type RedisStreamCommandClient = {
    multi(): RedisStreamTransaction
    unlink(key: string): Promise<number>
    xRange(key: string, start: string, end: string, options: { COUNT: number }): Promise<RedisStreamEntry[]>
    xRevRange(key: string, start: string, end: string, options: { COUNT: number }): Promise<RedisStreamEntry[]>
}

type RedisStreamEntry = {
    id: string
    message: Record<string, string>
}

type RedisRuntimeStoreClient = {
    withClient<T>(operation: (client: RedisStreamCommandClient) => Promise<T>): Promise<T>
}

export class RedisStreamEventStore implements RuntimeEventStore {
    private readonly admittedBytesByRun = new Map<string, number>()

    constructor(private readonly redis: RedisRuntimeStoreClient = getSharedRedisRuntimeClient()) {}

    async appendEvent(input: AppendRuntimeEventInput): Promise<AppendRuntimeEventResult> {
        const event = input.event
        const canonicalEnvelope = JSON.stringify(event)
        const payloadBytes = new TextEncoder().encode(canonicalEnvelope).length
        const admittedBytes = this.admittedBytesByRun.get(event.runId) ?? 0

        if (admittedBytes + payloadBytes > maxRuntimeEventBytesPerRun) {
            return { status: 'degraded', event }
        }

        const key = runtimeEventStreamKey(event.runId)

        try {
            await this.redis.withClient(async client => {
                const replies = await client
                    .multi()
                    .xAdd(
                        key,
                        toRuntimeEventStreamId(event.sequence),
                        {
                            envelope: canonicalEnvelope,
                            payloadBytes: String(payloadBytes),
                            sequence: String(event.sequence),
                        },
                        {
                            TRIM: {
                                strategy: 'MAXLEN',
                                strategyModifier: '~',
                                threshold: maxRetainedEvents,
                            },
                        }
                    )
                    .pExpireAt(key, input.expiresAt)
                    .exec()
                    .catch(error => {
                        // EXEC 部分成功时仍有逐条结果。响应丢失时不能推断写入成功。
                        if (error instanceof MultiErrorReply) return error.replies
                        throw error
                    })

                const [xaddResult, expiryResult] = parseAppendReplies(replies)

                if (xaddResult !== toRuntimeEventStreamId(event.sequence)) {
                    throw new Error('Redis XADD did not return the explicit stream entry ID.')
                }

                if (expiryResult !== 1) {
                    // eslint-disable-next-line no-console
                    console.error('Redis stream expiry failed after append. Disabling replay.')
                    await client.unlink(key)
                    throw new Error('Redis PEXPIREAT did not confirm the stream expiry.')
                }
            })
        } catch {
            return { status: 'degraded', event }
        }

        this.admittedBytesByRun.set(event.runId, admittedBytes + payloadBytes)
        if (event.terminal) {
            this.admittedBytesByRun.delete(event.runId)
        }

        return { status: 'stored', event }
    }

    async replayEvents(input: ReplayRuntimeEventsInput): Promise<ReplayRuntimeEventsResult> {
        if (!Number.isSafeInteger(input.after) || input.after < 0) {
            return { status: 'unavailable' }
        }

        const key = runtimeEventStreamKey(input.runId)
        const deadline = performance.now() + maxReplayCycleMs

        try {
            const [tailEntry] = await this.redis.withClient(client => client.xRevRange(key, '+', '-', { COUNT: 1 }))
            if (!tailEntry) {
                return { status: 'expired', reason: 'missing' }
            }

            const tail = parseRedisStreamEntry(tailEntry, input.runId)
            if (!tail || performance.now() >= deadline || tail.sequence > maxRetainedEvents) {
                return { status: 'unavailable' }
            }
            if (input.after > tail.sequence) {
                return { status: 'cursor_ahead', lastSequence: tail.sequence }
            }

            // 以本次读取到的尾部作为上界，新的事件留给下一轮，避免追赶活跃写入时持续扩大预算。
            const events: StreamEventEnvelopeDto[] = []
            let payloadBytes = 0
            let cursor = input.after
            while (cursor < tail.sequence) {
                const entries = await this.redis.withClient(client => client.xRange(key, `(${cursor}-0`, tailEntry.id, { COUNT: 32 }))
                if (performance.now() >= deadline) {
                    return { status: 'unavailable' }
                }
                if (entries.length === 0) {
                    return { status: 'expired', reason: 'missing' }
                }

                for (const entry of entries) {
                    payloadBytes += Buffer.byteLength(entry.message.envelope ?? '')
                    if (payloadBytes > maxRuntimeEventBytesPerRun || performance.now() >= deadline) {
                        return { status: 'unavailable' }
                    }
                    const event = parseRedisStreamEntry(entry, input.runId)
                    if (
                        !event ||
                        event.sequence > tail.sequence ||
                        (event.terminal && event.sequence !== tail.sequence) ||
                        (event.sequence === tail.sequence && entry.message.envelope !== tailEntry.message.envelope)
                    ) {
                        return { status: 'unavailable' }
                    }
                    if (event.sequence !== cursor + 1) {
                        if (events.length > 0) {
                            return { status: 'unavailable' }
                        }
                        // PG 不保存 Redis 中间序号。查实际表头以区分已裁剪游标与中间缺口。
                        const [head] = await this.redis.withClient(client => client.xRange(key, '-', tailEntry.id, { COUNT: 1 }))
                        if (head?.id === entry.id && performance.now() < deadline) {
                            return { status: 'expired', reason: 'trimmed', earliestRetainedSequence: event.sequence }
                        }
                        return { status: 'unavailable' }
                    }
                    events.push(event)
                    cursor = event.sequence
                }
            }
            return { status: 'available', events, payloadBytes, ...(tail.terminal ? { terminal: tail } : {}) }
        } catch {
            return { status: 'unavailable' }
        }
    }
}

export function runtimeEventStreamKey(runId: string): string {
    if (!runId.trim()) {
        throw new RangeError('Runtime event stream key requires a Run ID.')
    }

    return `runtime-event:v1:{${runId}}`
}

function parseAppendReplies(replies: unknown): [string, number | ErrorReply] {
    if (!Array.isArray(replies) || replies.length !== 2) {
        throw new Error('Redis transaction returned an unknown result.')
    }

    const [xaddResult, expiryResult] = replies
    if (typeof xaddResult !== 'string' || (typeof expiryResult !== 'number' && !(expiryResult instanceof ErrorReply))) {
        throw new Error('Redis transaction returned an invalid command reply.')
    }

    return [xaddResult, expiryResult]
}

function parseRedisStreamEntry(entry: RedisStreamEntry, runId: string): StreamEventEnvelopeDto | undefined {
    if (!entry.message.envelope || Buffer.byteLength(entry.message.envelope) > maxRuntimeEventBytesPerRun) {
        return undefined
    }

    try {
        const event = streamEventEnvelopeSchema.parse(JSON.parse(entry.message.envelope))
        return event.runId === runId && entry.id === toRuntimeEventStreamId(event.sequence) ? event : undefined
    } catch {
        return undefined
    }
}
