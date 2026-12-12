import { createClient, type RedisClientType } from 'redis'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { streamEventEnvelopeSchema } from '@/lib/ai/stream-recovery/contracts'
import { RedisStreamEventStore, runtimeEventStreamKey } from '@/lib/ai/stream-recovery/redis-stream-event-store'
import { createRedisRuntimeClient } from '@/lib/redis/redis-client'

const redisUrl = process.env.REDIS_URL
const createdKeys = new Set<string>()
let inspector: RedisClientType | undefined

beforeAll(async () => {
    if (!redisUrl) return

    inspector = createClient({
        disableOfflineQueue: true,
        socket: {
            connectTimeout: 250,
            reconnectStrategy: false,
        },
        url: redisUrl,
    })
    await inspector.connect()
})

afterAll(async () => {
    if (inspector?.isOpen && createdKeys.size > 0) {
        await inspector.unlink([...createdKeys])
    }
    if (inspector?.isOpen) {
        inspector.destroy()
    }
})

describe.runIf(redisUrl)('RedisStreamEventStore', () => {
    it('stores a validated envelope with an explicit sequence ID and fixed absolute expiry', async () => {
        const runId = crypto.randomUUID()
        const key = runtimeEventStreamKey(runId)
        const expiresAt = new Date(Date.now() + 15 * 60 * 1000)
        const store = new RedisStreamEventStore(createRedisRuntimeClient({ env: { REDIS_URL: redisUrl } }))
        const event = streamEventEnvelopeSchema.parse({
            eventId: crypto.randomUUID(),
            eventKind: 'chunk',
            payload: {
                delta: 'Redis hot tail',
                partId: 'answer',
                type: 'text-delta',
            },
            protocolVersion: 1,
            runId,
            sequence: 1,
        })

        createdKeys.add(key)

        await expect(store.appendEvent({ event, expiresAt })).resolves.toEqual({ status: 'stored', event })

        await expect(inspector!.xRange(key, '-', '+')).resolves.toEqual([
            expect.objectContaining({
                id: '1-0',
                message: expect.objectContaining({
                    envelope: JSON.stringify(event),
                    payloadBytes: String(new TextEncoder().encode(JSON.stringify(event)).length),
                    sequence: '1',
                }),
            }),
        ])

        const expireTime = await inspector!.pExpireTime(key)
        expect(expireTime).toBeGreaterThanOrEqual(expiresAt.getTime() - 1_000)
        expect(expireTime).toBeLessThanOrEqual(expiresAt.getTime())
    })

    it('retains an active Run to its fixed deadline and shortens only its terminal tail', async () => {
        const runId = crypto.randomUUID()
        const key = runtimeEventStreamKey(runId)
        const store = new RedisStreamEventStore(createRedisRuntimeClient({ env: { REDIS_URL: redisUrl } }))
        const activeExpiresAt = new Date(Date.now() + 15 * 60 * 1000)
        const terminalExpiresAt = new Date(Date.now() + 10 * 60 * 1000)
        const first = streamEventEnvelopeSchema.parse({
            eventId: crypto.randomUUID(),
            eventKind: 'chunk',
            payload: { delta: 'first', partId: 'answer', type: 'text-delta' },
            protocolVersion: 1,
            runId,
            sequence: 1,
        })
        const second = streamEventEnvelopeSchema.parse({
            eventId: crypto.randomUUID(),
            eventKind: 'chunk',
            payload: { delta: 'second', partId: 'answer', type: 'text-delta' },
            protocolVersion: 1,
            runId,
            sequence: 2,
        })
        const terminal = streamEventEnvelopeSchema.parse({
            eventId: crypto.randomUUID(),
            eventKind: 'terminal',
            payload: { type: 'finish' },
            protocolVersion: 1,
            runId,
            runStatus: 'completed',
            sequence: 3,
            terminal: true,
            terminalState: 'completed',
        })

        createdKeys.add(key)
        await expect(store.appendEvent({ event: first, expiresAt: activeExpiresAt })).resolves.toMatchObject({ status: 'stored' })
        await expect(store.appendEvent({ event: second, expiresAt: activeExpiresAt })).resolves.toMatchObject({ status: 'stored' })

        const activeExpiry = await inspector!.pExpireTime(key)
        expect(activeExpiry).toBeGreaterThanOrEqual(activeExpiresAt.getTime() - 1_000)
        expect(activeExpiry).toBeLessThanOrEqual(activeExpiresAt.getTime())

        await expect(store.appendEvent({ event: terminal, expiresAt: terminalExpiresAt })).resolves.toMatchObject({ status: 'stored' })

        await expect(inspector!.xRange(key, '-', '+')).resolves.toEqual([
            expect.objectContaining({ id: '1-0' }),
            expect.objectContaining({ id: '2-0' }),
            expect.objectContaining({ id: '3-0' }),
        ])
        const terminalExpiry = await inspector!.pExpireTime(key)
        expect(terminalExpiry).toBeGreaterThanOrEqual(terminalExpiresAt.getTime() - 1_000)
        expect(terminalExpiry).toBeLessThanOrEqual(terminalExpiresAt.getTime())
    })

    it('reads a validated contiguous Redis page after the public integer cursor', async () => {
        const runId = crypto.randomUUID()
        const key = runtimeEventStreamKey(runId)
        const store = new RedisStreamEventStore(createRedisRuntimeClient({ env: { REDIS_URL: redisUrl } }))
        const expiresAt = new Date(Date.now() + 15 * 60 * 1000)
        const events = [1, 2, 3].map(sequence =>
            streamEventEnvelopeSchema.parse({
                eventId: crypto.randomUUID(),
                eventKind: 'chunk',
                payload: { delta: String(sequence), partId: 'answer', type: 'text-delta' },
                protocolVersion: 1,
                runId,
                sequence,
            })
        )

        createdKeys.add(key)
        for (const event of events) {
            await expect(store.appendEvent({ event, expiresAt })).resolves.toMatchObject({ status: 'stored' })
        }

        await expect(store.replayEvents({ after: 1, runId })).resolves.toMatchObject({
            status: 'available',
            events: [events[1], events[2]],
            payloadBytes: expect.any(Number),
        })
    })
})
