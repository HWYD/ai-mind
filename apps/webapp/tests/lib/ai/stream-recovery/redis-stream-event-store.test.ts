import { ErrorReply, MultiErrorReply } from 'redis'
import { describe, expect, it, vi } from 'vitest'

import { streamEventEnvelopeSchema } from '@/lib/ai/stream-recovery/contracts'
import { RedisStreamEventStore, runtimeEventStreamKey } from '@/lib/ai/stream-recovery/redis-stream-event-store'

type FakeTransaction = {
    exec: ReturnType<typeof vi.fn>
    pExpireAt: ReturnType<typeof vi.fn>
    xAdd: ReturnType<typeof vi.fn>
}

function createFakeStoreClient(replies: unknown) {
    const transaction: FakeTransaction = {
        exec: vi.fn(async () => replies),
        pExpireAt: vi.fn(),
        xAdd: vi.fn(),
    }
    transaction.xAdd.mockReturnValue(transaction)
    transaction.pExpireAt.mockReturnValue(transaction)

    const client = {
        multi: vi.fn(() => transaction),
        unlink: vi.fn(async () => 1),
    }

    return {
        client,
        transaction,
        withClient: vi.fn(async operation => operation(client)),
    }
}

function createEvent(sequence: number, delta = 'hello') {
    return streamEventEnvelopeSchema.parse({
        eventId: `event-${sequence}`,
        eventKind: 'chunk',
        payload: {
            delta,
            partId: 'answer',
            type: 'text-delta',
        },
        protocolVersion: 1,
        runId: 'run-1',
        sequence,
    })
}

describe('RedisStreamEventStore', () => {
    it('replays from cursor zero and reads the remainder in bounded Redis pages', async () => {
        const entries = Array.from({ length: 35 }, (_, index) => {
            const sequence = index + 1
            const envelope = {
                eventId: `event-${sequence}`,
                eventKind: 'chunk',
                payload: { delta: 'text', partId: 'answer', type: 'text-delta' },
                protocolVersion: 1,
                runId: 'run_1',
                sequence,
            }
            return { id: `${sequence}-0`, message: { envelope: JSON.stringify(envelope) } }
        })
        const xRange = vi.fn().mockResolvedValueOnce(entries.slice(0, 32)).mockResolvedValueOnce(entries.slice(32))
        const xRevRange = vi.fn().mockResolvedValue(entries.slice(-1))
        const store = new RedisStreamEventStore({
            withClient: async operation => operation({ xRange, xRevRange } as never),
        })

        const replay = await store.replayEvents({ after: 0, runId: 'run_1' })

        expect(replay.status).toBe('available')
        if (replay.status !== 'available') {
            throw new Error('Expected available replay')
        }
        expect(replay.events.map(event => event.sequence)).toEqual(entries.map((_, index) => index + 1))
        expect(replay.payloadBytes).toBe(entries.reduce((total, entry) => total + Buffer.byteLength(entry.message.envelope), 0))
        expect(xRevRange).toHaveBeenCalledOnce()
        expect(xRange.mock.calls).toEqual([
            ['runtime-event:v1:{run_1}', '(0-0', '35-0', { COUNT: 32 }],
            ['runtime-event:v1:{run_1}', '(32-0', '35-0', { COUNT: 32 }],
        ])
    })
    it('commits explicit XADD, approximate trim, and absolute expiry in one transaction', async () => {
        const fake = createFakeStoreClient(['1-0', 1])
        const event = createEvent(1)
        const expiresAt = new Date('2026-10-02T00:15:00.000Z')
        const store = new RedisStreamEventStore(fake as never)

        await expect(store.appendEvent({ event, expiresAt })).resolves.toEqual({ status: 'stored', event })

        expect(fake.client.multi).toHaveBeenCalledTimes(1)
        expect(fake.transaction.xAdd).toHaveBeenCalledWith(
            runtimeEventStreamKey(event.runId),
            '1-0',
            {
                envelope: JSON.stringify(event),
                payloadBytes: String(new TextEncoder().encode(JSON.stringify(event)).length),
                sequence: '1',
            },
            {
                TRIM: {
                    strategy: 'MAXLEN',
                    strategyModifier: '~',
                    threshold: 20_000,
                },
            }
        )
        expect(fake.transaction.pExpireAt).toHaveBeenCalledWith(runtimeEventStreamKey(event.runId), expiresAt)
        expect(fake.transaction.exec).toHaveBeenCalledTimes(1)
    })

    it('degrades and performs one bounded cleanup when XADD succeeded but expiry explicitly failed', async () => {
        const fake = createFakeStoreClient(['1-0', 0])
        const event = createEvent(1)
        const store = new RedisStreamEventStore(fake as never)

        await expect(store.appendEvent({ event, expiresAt: new Date('2026-10-02T00:15:00.000Z') })).resolves.toEqual({
            status: 'degraded',
            event,
        })

        expect(fake.client.unlink).toHaveBeenCalledTimes(1)
        expect(fake.client.unlink).toHaveBeenCalledWith(runtimeEventStreamKey(event.runId))
        expect(fake.transaction.exec).toHaveBeenCalledTimes(1)
    })

    it.each([
        // node-redis 的类型只声明了错误，实际 replies 同时包含已成功的结果。
        ['confirmed expiry error', new MultiErrorReply(['1-0', new ErrorReply('ERR expiry')] as ErrorReply[], [1]), 1],
        ['failed append', new MultiErrorReply([new ErrorReply('ERR append'), 0] as ErrorReply[], [0]), 0],
        ['unknown transaction result', new Error('lost response'), 0],
    ] as const)('handles %s without retrying or deleting an unconfirmed append', async (_, error, cleanupCount) => {
        const fake = createFakeStoreClient(undefined)
        fake.transaction.exec.mockRejectedValueOnce(error)
        const event = createEvent(1)
        const store = new RedisStreamEventStore(fake as never)

        expect(await store.appendEvent({ event, expiresAt: new Date() })).toEqual({ status: 'degraded', event })
        expect(fake.client.unlink).toHaveBeenCalledTimes(cleanupCount)
        expect(fake.transaction.exec).toHaveBeenCalledOnce()
    })

    it('degrades before issuing a later write once the cumulative admitted bytes would exceed 2MiB', async () => {
        const fake = createFakeStoreClient(['1-0', 1])
        const store = new RedisStreamEventStore(fake as never)
        const largeDelta = 'a'.repeat(1_100_000)
        const first = createEvent(1, largeDelta)
        const second = createEvent(2, largeDelta)

        await expect(store.appendEvent({ event: first, expiresAt: new Date('2026-10-02T00:15:00.000Z') })).resolves.toEqual({
            status: 'stored',
            event: first,
        })
        await expect(store.appendEvent({ event: second, expiresAt: new Date('2026-10-02T00:15:00.000Z') })).resolves.toEqual({
            status: 'degraded',
            event: second,
        })

        expect(fake.transaction.exec).toHaveBeenCalledTimes(1)
    })
})
