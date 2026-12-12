import { describe, expect, it } from 'vitest'

import { streamEventEnvelopeSchema } from '@/lib/ai/stream-recovery/contracts'

describe('runtime event store contract', () => {
    it('maps positive application sequences to ordered internal stream IDs', async () => {
        const module = await import('@/lib/ai/stream-recovery/runtime-event-store')
        const mapping = Reflect.get(module, 'toRuntimeEventStreamId')

        expect(mapping).toBeTypeOf('function')

        const toStreamId = mapping as (sequence: number) => string
        const sequences = [1, 2, 3]
        const streamIds = sequences.map(toStreamId)

        expect(streamIds).toEqual(['1-0', '2-0', '3-0'])
        expect(() => toStreamId(0)).toThrow()
        expect(() => toStreamId(-1)).toThrow()
        expect(() => toStreamId(1.5)).toThrow()
        expect(() => toStreamId(Number.NaN)).toThrow()
        expect(() => toStreamId(Number.POSITIVE_INFINITY)).toThrow()
        expect.soft(() => toStreamId(Number.MAX_SAFE_INTEGER + 1)).toThrow()
        expect.soft(() => toStreamId(1e21)).toThrow()
    })

    it('validates public envelopes without exposing Redis metadata', () => {
        const envelope = streamEventEnvelopeSchema.parse({
            protocolVersion: 1,
            eventId: 'evt_1',
            runId: 'run_1',
            sequence: 1,
            eventKind: 'chunk',
            runStatus: 'running',
            payload: {
                type: 'text-delta',
                partId: 'answer',
                delta: 'hello',
            },
        })

        expect(envelope.sequence).toBe(1)
        for (const internalField of ['redisId', 'streamId', 'redisKey', 'redisUrl', 'redisCredentials']) {
            expect(Object.keys(envelope)).not.toContain(internalField)
        }
        expect(streamEventEnvelopeSchema.safeParse({ ...envelope, streamId: '1-0' }).success).toBe(false)
    })
})
