import { describe, expect, it, vi } from 'vitest'

import { RuntimeEventCircuit } from '@/lib/ai/stream-recovery/runtime-event-store'

type StatusListener = () => void

function createFakeRedisRuntimeClient() {
    const listeners = new Set<StatusListener>()

    return {
        emitUnavailable() {
            listeners.forEach(listener => listener())
        },
        getStatus: vi.fn(() => ({ state: 'idle' })),
        probeReadiness: vi.fn(async () => ({
            evictedKeys: 0,
            generation: 'run-1',
            maxMemoryBytes: 100,
            status: 'ready' as const,
            usedMemoryBytes: 70,
        })),
        sampleInfo: vi.fn(async () => ({
            evictedKeys: 0,
            generation: 'run-1',
            maxMemoryBytes: 100,
            usedMemoryBytes: 80,
        })),
        subscribe: vi.fn((listener: StatusListener) => {
            listeners.add(listener)
            return () => listeners.delete(listener)
        }),
    }
}

describe('RuntimeEventCircuit', () => {
    it('opens at 80% memory and degrades every active Run without restoring them after a successful probe', async () => {
        vi.useFakeTimers()

        try {
            const redis = createFakeRedisRuntimeClient()
            const circuit = new RuntimeEventCircuit(redis as never)

            expect(circuit.registerRun('run-1')).toBe('available')
            expect(circuit.registerRun('run-2')).toBe('available')

            await vi.advanceTimersByTimeAsync(1_000)

            expect(circuit.getState()).toBe('open')
            expect(circuit.getRunState('run-1')).toBe('degraded')
            expect(circuit.getRunState('run-2')).toBe('degraded')

            await vi.advanceTimersByTimeAsync(5_000)

            expect(redis.probeReadiness).toHaveBeenCalledTimes(1)
            expect(circuit.getState()).toBe('closed')
            expect(circuit.getRunState('run-1')).toBe('degraded')
            expect(circuit.registerRun('run-3')).toBe('available')

            circuit.close()
        } finally {
            vi.useRealTimers()
        }
    })

    it('keeps probing with backoff after a rejected probe and only recovers new Runs', async () => {
        vi.useFakeTimers()
        const redis = createFakeRedisRuntimeClient()
        redis.probeReadiness.mockRejectedValueOnce(new Error('Redis still offline'))
        const circuit = new RuntimeEventCircuit(redis as never)
        try {
            circuit.registerRun('old')
            redis.emitUnavailable()
            await vi.advanceTimersByTimeAsync(5_000)
            expect(redis.probeReadiness).toHaveBeenCalledTimes(1)
            await vi.advanceTimersByTimeAsync(9_999)
            expect(circuit.getState()).toBe('open')
            await vi.advanceTimersByTimeAsync(1)
            expect(circuit.getState()).toBe('closed')
            expect(circuit.registerRun('new')).toBe('available')
            expect(circuit.getRunState('old')).toBe('degraded')
        } finally {
            circuit.close()
            vi.useRealTimers()
        }
    })

    it('opens immediately when the shared Redis client reports an unavailable transition', () => {
        const redis = createFakeRedisRuntimeClient()
        const circuit = new RuntimeEventCircuit(redis as never)

        circuit.registerRun('run-1')
        redis.emitUnavailable()

        expect(circuit.getState()).toBe('open')
        expect(circuit.getRunState('run-1')).toBe('degraded')

        circuit.close()
    })
})
