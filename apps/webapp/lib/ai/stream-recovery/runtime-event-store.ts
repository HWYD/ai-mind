import { z } from 'zod'

import type { StreamEventEnvelopeDto } from '@/lib/ai/stream-recovery/contracts'
import {
    getSharedRedisRuntimeClient,
    type RedisRuntimeClient,
    type RedisRuntimeInfo,
    type RedisRuntimeProbeResult,
} from '@/lib/redis/redis-client'

export const runtimeEventSequenceSchema = z.number().int().nonnegative()
export const maxRuntimeEventBytesPerRun = 2 * 1024 * 1024

export type RuntimeEventSequence = z.infer<typeof runtimeEventSequenceSchema>

export function toRuntimeEventStreamId(sequence: number): string {
    if (!Number.isSafeInteger(sequence) || sequence <= 0) {
        throw new RangeError('Runtime event sequence must be a positive safe integer.')
    }

    return `${sequence}-0`
}

export type AppendRuntimeEventInput = {
    event: StreamEventEnvelopeDto
    /** 固定的 Run 过期时间；终态事件由写入方提供终态保留截止时间。 */
    expiresAt: Date
}

export type AppendRuntimeEventResult =
    | { status: 'stored'; event: StreamEventEnvelopeDto }
    | { status: 'degraded'; event: StreamEventEnvelopeDto }

export type ReplayRuntimeEventsInput = {
    runId: string
    after: RuntimeEventSequence
}

export type ReplayRuntimeEventsResult =
    | { status: 'available'; events: StreamEventEnvelopeDto[]; payloadBytes: number; terminal?: StreamEventEnvelopeDto }
    | { status: 'cursor_ahead'; lastSequence: RuntimeEventSequence }
    | { status: 'expired'; reason: 'missing' | 'trimmed'; earliestRetainedSequence?: RuntimeEventSequence }
    | { status: 'unavailable' }

/** 普通 chat 的 Redis 热尾契约；特殊 Run 继续直接使用 StreamEventStore。 */
export interface RuntimeEventStore {
    appendEvent(input: AppendRuntimeEventInput): Promise<AppendRuntimeEventResult>
    replayEvents(input: ReplayRuntimeEventsInput): Promise<ReplayRuntimeEventsResult>
}

type RuntimeEventCircuitClient = Pick<RedisRuntimeClient, 'getStatus' | 'probeReadiness' | 'sampleInfo' | 'subscribe'>

export type RuntimeEventCircuitState = 'closed' | 'open'
export type RuntimeEventRunState = 'available' | 'degraded'

type ActiveRuntimeEventRun = {
    nextSequence: number
    onDegraded?: () => void | Promise<void>
    state: RuntimeEventRunState
}

const highWaterRatio = 0.8
const recoveryWaterRatio = 0.7
const probeBackoffMs = [5_000, 10_000, 20_000, 30_000] as const

/** 仅跟踪普通 chat 的 Redis 热尾可用性；已降级 Run 不会因线路恢复重新可回放。 */
export class RuntimeEventCircuit {
    private readonly activeRuns = new Map<string, ActiveRuntimeEventRun>()
    private readonly unsubscribe: () => void
    private sampler: ReturnType<typeof setInterval> | undefined
    private probeTimer: ReturnType<typeof setTimeout> | undefined
    private probeAttempt = 0
    private state: RuntimeEventCircuitState = 'closed'
    private generation: string | undefined

    constructor(private readonly redis: RuntimeEventCircuitClient = getSharedRedisRuntimeClient()) {
        this.unsubscribe = this.redis.subscribe(() => {
            this.open()
        })
    }

    registerRun(runId: string, onDegraded?: () => void | Promise<void>): RuntimeEventRunState {
        const status = this.redis.getStatus()
        const runState = this.state === 'closed' && status.state !== 'disabled' && status.state !== 'unavailable' ? 'available' : 'degraded'

        const run: ActiveRuntimeEventRun = { nextSequence: 0, ...(onDegraded ? { onDegraded } : {}), state: runState }
        this.activeRuns.set(runId, run)
        if (runState === 'degraded') {
            this.notifyRunDegraded(run)
        }
        this.ensureSampler()
        return runState
    }

    getRunState(runId: string): RuntimeEventRunState | undefined {
        return this.activeRuns.get(runId)?.state
    }

    getState(): RuntimeEventCircuitState {
        return this.state
    }

    allocateSequence(runId: string): number {
        const run = this.activeRuns.get(runId)
        if (!run) {
            throw new Error('Runtime event sequence was requested for an inactive Run.')
        }

        run.nextSequence += 1
        return run.nextSequence
    }

    degradeRun(runId: string): boolean {
        const run = this.activeRuns.get(runId)
        if (!run || run.state === 'degraded') {
            return false
        }

        run.state = 'degraded'
        this.notifyRunDegraded(run)
        return true
    }

    removeRun(runId: string): void {
        this.activeRuns.delete(runId)
        if (this.activeRuns.size === 0 && this.state === 'closed') {
            this.clearSampler()
        }
    }

    close(): void {
        this.clearSampler()
        if (this.probeTimer) {
            clearTimeout(this.probeTimer)
            this.probeTimer = undefined
        }
        this.unsubscribe()
    }

    private ensureSampler(): void {
        if (this.sampler || this.state !== 'closed' || this.activeRuns.size === 0) {
            return
        }

        this.sampler = setInterval(() => {
            void this.sample()
        }, 1_000)
    }

    private clearSampler(): void {
        if (this.sampler) {
            clearInterval(this.sampler)
            this.sampler = undefined
        }
    }

    private async sample(): Promise<void> {
        try {
            const info = await this.redis.sampleInfo()
            if (info) {
                if (!isBelowHighWater(info) || (this.generation !== undefined && this.generation !== info.generation)) {
                    this.open()
                    return
                }
                this.generation = info.generation
            }
        } catch {
            this.open()
        }
    }

    private open(): void {
        this.activeRuns.forEach(run => {
            if (run.state === 'available') {
                run.state = 'degraded'
                this.notifyRunDegraded(run)
            }
        })

        if (this.state === 'open') {
            return
        }

        this.state = 'open'
        this.clearSampler()
        this.scheduleProbe()
    }

    private scheduleProbe(): void {
        const delay = probeBackoffMs[Math.min(this.probeAttempt, probeBackoffMs.length - 1)]!
        this.probeAttempt += 1
        this.probeTimer = setTimeout(() => {
            this.probeTimer = undefined
            void this.probe()
        }, delay)
    }

    private async probe(): Promise<void> {
        const result = await this.redis.probeReadiness().catch(() => undefined)

        if (result && isReadyForRecovery(result)) {
            this.generation = result.generation
            this.state = 'closed'
            this.probeAttempt = 0
            this.ensureSampler()
            return
        }

        this.scheduleProbe()
    }

    private notifyRunDegraded(run: ActiveRuntimeEventRun): void {
        void Promise.resolve(run.onDegraded?.()).catch(() => undefined)
    }
}

let sharedRuntimeEventCircuit: RuntimeEventCircuit | undefined

export function getSharedRuntimeEventCircuit(): RuntimeEventCircuit {
    sharedRuntimeEventCircuit ??= new RuntimeEventCircuit()
    return sharedRuntimeEventCircuit
}

function isBelowHighWater(info: RedisRuntimeInfo): boolean {
    return info.evictedKeys === 0 && info.maxMemoryBytes > 0 && info.usedMemoryBytes / info.maxMemoryBytes < highWaterRatio
}

function isReadyForRecovery(result: RedisRuntimeProbeResult): result is Extract<RedisRuntimeProbeResult, { status: 'ready' }> {
    return (
        result.status === 'ready' &&
        result.evictedKeys === 0 &&
        result.maxMemoryBytes > 0 &&
        result.usedMemoryBytes / result.maxMemoryBytes <= recoveryWaterRatio
    )
}
