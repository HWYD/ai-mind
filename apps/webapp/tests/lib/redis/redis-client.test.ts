import type { RedisClientOptions } from 'redis'
import { describe, expect, it, vi } from 'vitest'

import { getRateLimitConfig } from '@/lib/ai/rate-limit/rate-limit-config'
import { RedisRateLimitStore } from '@/lib/ai/rate-limit/redis-rate-limit-store'
import { createRedisRuntimeClient, REDIS_RUNTIME_COMMAND_TIMEOUT_MS, REDIS_RUNTIME_CONNECT_TIMEOUT_MS } from '@/lib/redis/redis-client'

type RuntimeClientListener = (error?: Error) => void

type FakeRedisClient = {
    connect: ReturnType<typeof vi.fn>
    destroy: ReturnType<typeof vi.fn>
    info: ReturnType<typeof vi.fn>
    isOpen: boolean
    on: ReturnType<typeof vi.fn>
    ping: ReturnType<typeof vi.fn>
    emit(event: 'end' | 'error', error?: Error): void
}

function createFakeRedisClient(input: { info?: string; ping?: string } = {}): FakeRedisClient {
    const listeners = new Map<string, RuntimeClientListener>()

    return {
        connect: vi.fn(async function (this: FakeRedisClient) {
            this.isOpen = true
        }),
        destroy: vi.fn(function (this: FakeRedisClient) {
            this.isOpen = false
        }),
        info: vi.fn(
            async () =>
                input.info ?? '# Server\nrun_id:run-local\n# Memory\nused_memory:1024\nmaxmemory:134217728\n# Stats\nevicted_keys:0\n'
        ),
        isOpen: false,
        on: vi.fn((event: 'end' | 'error', listener: RuntimeClientListener) => {
            listeners.set(event, listener)
        }),
        ping: vi.fn(async () => input.ping ?? 'PONG'),
        emit(event: 'end' | 'error', error?: Error) {
            listeners.get(event)?.(error)
        },
    }
}

describe('Redis runtime client lifecycle', () => {
    it('admits a new quota request after an initial outage without replaying the failed request', async () => {
        const failed = createFakeRedisClient()
        failed.connect.mockRejectedValue(new Error('Connection refused'))
        const restored = { ...createFakeRedisClient(), eval: vi.fn(async () => ['admitted']) }
        const createClient = vi.fn().mockReturnValueOnce(failed).mockReturnValueOnce(restored)
        const runtime = createRedisRuntimeClient({
            createClient: createClient as never,
            env: { REDIS_URL: 'redis://127.0.0.1:6380' },
        })
        const store = new RedisRateLimitStore(getRateLimitConfig({}), runtime)
        const input = { admissionId: 'request-one', ip: 'test-ip', routeType: 'image', sessionId: 'test-session' }

        expect(await store.checkAndIncrement(input)).toEqual({ allowed: false, status: 'unavailable' })
        expect(createClient).toHaveBeenCalledTimes(1)
        expect(restored.eval).not.toHaveBeenCalled()
        expect(await store.checkAndIncrement({ ...input, admissionId: 'request-two' })).toMatchObject({ status: 'admitted' })
        expect(createClient).toHaveBeenCalledTimes(2)
        expect(restored.eval).toHaveBeenCalledTimes(1)
        expect(runtime.getStatus()).toEqual({ state: 'ready' })
        runtime.close()
    })

    it('does not retry an unknown quota debit and recovers only for a subsequent new request', async () => {
        const failed = {
            ...createFakeRedisClient(),
            eval: vi.fn(async () => {
                throw new Error('Response lost')
            }),
        }
        const restored = { ...createFakeRedisClient(), eval: vi.fn(async () => ['admitted']) }
        const createClient = vi.fn().mockReturnValueOnce(failed).mockReturnValueOnce(restored)
        const runtime = createRedisRuntimeClient({
            createClient: createClient as never,
            env: { REDIS_URL: 'redis://127.0.0.1:6380' },
        })
        const store = new RedisRateLimitStore(getRateLimitConfig({}), runtime)
        const input = { admissionId: 'request-one', ip: 'test-ip', routeType: 'image', sessionId: 'test-session' }

        expect(await store.checkAndIncrement(input)).toEqual({ allowed: false, status: 'unavailable' })
        expect(failed.eval).toHaveBeenCalledTimes(1)
        expect(createClient).toHaveBeenCalledTimes(1)
        expect(restored.eval).not.toHaveBeenCalled()
        expect(await store.checkAndIncrement({ ...input, admissionId: 'request-two' })).toMatchObject({ status: 'admitted' })
        expect(failed.eval).toHaveBeenCalledTimes(1)
        expect(restored.eval).toHaveBeenCalledTimes(1)
        runtime.close()
    })

    it('keeps missing or malformed Redis configuration observable without exposing credentials', () => {
        const missing = createRedisRuntimeClient({ env: {} })
        const malformed = createRedisRuntimeClient({ env: { REDIS_URL: 'http://app:secret@redis.invalid' } })

        expect(missing.getStatus()).toEqual({ state: 'disabled', reason: 'missing_url' })
        expect(malformed.getStatus()).toEqual({ state: 'disabled', reason: 'invalid_url' })
        expect(JSON.stringify(malformed.getStatus())).not.toContain('secret')
    })

    it('connects once with bounded no-retry Redis options and transitions safely after client faults', async () => {
        const fake = createFakeRedisClient()
        const createClient = vi.fn(() => fake)
        const runtime = createRedisRuntimeClient({
            createClient: createClient as never,
            env: { REDIS_URL: 'redis://app:local-only-password@127.0.0.1:6380/0' },
        })

        await expect(runtime.withClient(async client => client.ping())).resolves.toBe('PONG')

        expect(createClient).toHaveBeenCalledTimes(1)
        expect(createClient).toHaveBeenCalledWith(
            expect.objectContaining({
                disableOfflineQueue: true,
                socket: expect.objectContaining({
                    connectTimeout: REDIS_RUNTIME_CONNECT_TIMEOUT_MS,
                    reconnectStrategy: false,
                }),
                url: 'redis://app:local-only-password@127.0.0.1:6380/0',
            }) satisfies RedisClientOptions
        )

        fake.emit('error', new Error('ERR invalid password local-only-password'))

        expect(runtime.getStatus()).toEqual({ state: 'unavailable', reason: 'client_error' })
        expect(JSON.stringify(runtime.getStatus())).not.toContain('local-only-password')
        await expect(runtime.withClient(async client => client.ping())).rejects.toMatchObject({ code: 'REDIS_UNAVAILABLE' })
        expect(REDIS_RUNTIME_COMMAND_TIMEOUT_MS).toBe(100)

        fake.emit('end')
        expect(runtime.getStatus()).toEqual({ state: 'unavailable', reason: 'client_error' })
    })

    it('shares a pending initial connection across concurrent commands', async () => {
        const fake = createFakeRedisClient()
        let finishConnect: (() => void) | undefined
        const connection = new Promise<void>(resolve => {
            finishConnect = resolve
        })

        fake.connect.mockImplementation(async () => {
            // node-redis 在握手完成前就会设置 isOpen。
            fake.isOpen = true
            await connection
        })

        const runtime = createRedisRuntimeClient({
            createClient: (() => fake) as never,
            env: { REDIS_URL: 'redis://app:local-only-password@127.0.0.1:6380/0' },
        })

        const first = runtime.withClient(async client => client.ping())
        const second = runtime.withClient(async client => client.ping())

        await Promise.resolve()
        await Promise.resolve()
        expect(fake.connect).toHaveBeenCalledTimes(1)
        expect(fake.ping).not.toHaveBeenCalled()

        finishConnect?.()

        await expect(Promise.all([first, second])).resolves.toEqual(['PONG', 'PONG'])
        expect(runtime.getStatus()).toEqual({ state: 'ready' })
    })

    it.each(['request', 'probe'])('bounds the entire %s handshake even if the socket is already open', async path => {
        vi.useFakeTimers()
        try {
            const fake = createFakeRedisClient()
            fake.connect.mockImplementation(() => {
                fake.isOpen = true
                return new Promise<never>(() => undefined)
            })
            const runtime = createRedisRuntimeClient({
                createClient: (() => fake) as never,
                env: { REDIS_URL: 'redis://127.0.0.1:6380' },
            })
            const operation = path === 'request' ? runtime.withClient(client => client.ping()) : runtime.probeReadiness()
            const result = Promise.allSettled([operation])

            await vi.advanceTimersByTimeAsync(249)
            expect(fake.isOpen).toBe(true)
            await vi.advanceTimersByTimeAsync(1)
            expect(fake.isOpen).toBe(false)
            expect(fake.ping).not.toHaveBeenCalled()
            if (path === 'request') {
                expect(await result).toMatchObject([{ status: 'rejected', reason: { code: 'REDIS_UNAVAILABLE' } }])
                expect(runtime.getStatus()).toEqual({ state: 'unavailable', reason: 'connect_error' })
            } else {
                expect(await result).toMatchObject([{ status: 'fulfilled', value: { status: 'unavailable', reason: 'connect_error' } }])
            }
        } finally {
            vi.useRealTimers()
        }
    })

    it('reports a failed probe when Redis has already closed the connection', async () => {
        const fake = createFakeRedisClient()
        fake.connect.mockRejectedValue(new Error('Connection refused'))
        fake.destroy.mockImplementation(() => {
            throw new Error('Client already closed')
        })
        const runtime = createRedisRuntimeClient({
            createClient: (() => fake) as never,
            env: { REDIS_URL: 'redis://127.0.0.1:6380' },
        })

        await expect(runtime.probeReadiness()).resolves.toMatchObject({ status: 'unavailable', reason: 'connect_error' })
        expect(fake.destroy).not.toHaveBeenCalled()
    })

    it('uses one fresh client session for three bounded half-open PING and INFO observations', async () => {
        const fake = createFakeRedisClient()
        const createClient = vi.fn(() => fake)
        const wait = vi.fn(async () => undefined)
        const runtime = createRedisRuntimeClient({
            createClient: createClient as never,
            env: { REDIS_URL: 'redis://app:local-only-password@127.0.0.1:6380/0' },
            wait,
        })

        await expect(runtime.probeReadiness()).resolves.toEqual({
            evictedKeys: 0,
            generation: 'run-local',
            maxMemoryBytes: 134_217_728,
            status: 'ready',
            usedMemoryBytes: 1024,
        })

        expect(createClient).toHaveBeenCalledTimes(1)
        expect(fake.connect).toHaveBeenCalledTimes(1)
        expect(fake.ping).toHaveBeenCalledTimes(3)
        expect(fake.info).toHaveBeenCalledTimes(3)
        expect(wait).toHaveBeenCalledTimes(2)
        expect(wait).toHaveBeenLastCalledWith(1000)
        expect(fake.destroy).toHaveBeenCalledTimes(1)
    })

    it('limits closed-state INFO sampling to one observation per second', async () => {
        const fake = createFakeRedisClient()
        const runtime = createRedisRuntimeClient({
            createClient: (() => fake) as never,
            env: { REDIS_URL: 'redis://app:local-only-password@127.0.0.1:6380/0' },
        })

        await runtime.withClient(async client => client.ping())

        await expect(runtime.sampleInfo(1_000)).resolves.toMatchObject({
            generation: 'run-local',
            usedMemoryBytes: 1024,
        })
        await expect(runtime.sampleInfo(1_500)).resolves.toBeUndefined()
        await expect(runtime.sampleInfo(2_000)).resolves.toMatchObject({ generation: 'run-local' })

        expect(fake.info).toHaveBeenCalledTimes(2)
    })

    it('classifies a bounded command timeout without retrying the client', async () => {
        vi.useFakeTimers()

        try {
            const fake = createFakeRedisClient()
            const runtime = createRedisRuntimeClient({
                createClient: (() => fake) as never,
                env: { REDIS_URL: 'redis://app:local-only-password@127.0.0.1:6380/0' },
            })

            const operation = runtime.withClient(async () => new Promise<never>(() => undefined))
            const rejection = expect(operation).rejects.toMatchObject({ code: 'REDIS_UNAVAILABLE' })
            await vi.advanceTimersByTimeAsync(REDIS_RUNTIME_COMMAND_TIMEOUT_MS)

            await rejection
            expect(runtime.getStatus()).toEqual({ state: 'unavailable', reason: 'command_timeout' })
            expect(fake.destroy).toHaveBeenCalledTimes(1)
        } finally {
            vi.useRealTimers()
        }
    })
})
