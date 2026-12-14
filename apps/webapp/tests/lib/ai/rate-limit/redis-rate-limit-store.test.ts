import { describe, expect, it, vi } from 'vitest'

import { getRateLimitConfig } from '@/lib/ai/rate-limit/rate-limit-config'
import { beijingRateLimitWindow, RedisRateLimitStore } from '@/lib/ai/rate-limit/redis-rate-limit-store'

const input = { admissionId: 'owner/request-1', ip: '192.0.2.42', routeType: 'chat', sessionId: 'session-secret' }

function createStore(replies: unknown[] = []) {
    const evalCommand = vi.fn(async (_script: string, _options: { arguments: string[]; keys: string[] }) => {
        const reply = replies.shift()
        if (reply instanceof Error) throw reply
        return reply
    })
    const get = vi.fn<(key: string) => Promise<string | null>>().mockResolvedValue(null)
    const redis = {
        async withClient<T>(operation: (client: { eval: typeof evalCommand; get: typeof get }) => Promise<T>): Promise<T> {
            return operation({ eval: evalCommand, get })
        },
    }
    const store = new RedisRateLimitStore(getRateLimitConfig({}), redis)
    return { evalCommand, get, store }
}

describe('RedisRateLimitStore', () => {
    it('switches at Beijing midnight and expires both dates at their next midnight', () => {
        expect(beijingRateLimitWindow(new Date('2026-12-13T15:59:59Z'))).toEqual({
            day: '2026-12-13',
            expiresAtMs: Date.parse('2026-12-13T16:00:00Z'),
        })
        expect(beijingRateLimitWindow(new Date('2026-12-13T16:00:00Z'))).toEqual({
            day: '2026-12-14',
            expiresAtMs: Date.parse('2026-12-14T16:00:00Z'),
        })
    })

    it('hashes all identities and returns only the new deduction receipt', async () => {
        const { evalCommand, store } = createStore([['admitted'], ['duplicate']])
        const result = await store.checkAndIncrement(input)
        expect(result).toMatchObject({ allowed: true, status: 'admitted' })
        const serialized = JSON.stringify(evalCommand.mock.calls)
        expect(serialized).not.toContain(input.ip)
        expect(serialized).not.toContain(input.sessionId)
        expect(serialized).not.toContain(input.admissionId)
        expect(serialized).toContain('rate-limit:v1:')
        expect(await store.checkAndIncrement(input)).toEqual({ allowed: false, status: 'duplicate' })
    })

    it('keeps shared counters but applies tasklist thresholds and separates images', async () => {
        const { evalCommand, store } = createStore([['admitted'], ['admitted'], ['admitted']])
        await store.checkAndIncrement(input)
        await store.checkAndIncrement({ ...input, routeType: 'tasklist' })
        await store.checkAndIncrement({ ...input, routeType: 'image' })
        const options = evalCommand.mock.calls.map(call => call[1])
        expect(options[0].keys).toEqual(options[1].keys)
        expect(options[0].arguments.slice(1, 3)).toEqual(['200', '100'])
        expect(options[1].arguments.slice(1, 3)).toEqual(['50', '20'])
        expect(options[2].arguments.slice(1, 3)).toEqual(['10', '3'])
        expect(options[2].keys[0]).toContain(':image:ip:')
    })

    it('fails closed without retrying any unknown error or response', async () => {
        for (const reply of [new Error('Redis command timeout'), ['invalid'], null]) {
            const { evalCommand, store } = createStore([reply])
            expect(await store.checkAndIncrement(input)).toEqual({ allowed: false, status: 'unavailable' })
            expect(evalCommand).toHaveBeenCalledTimes(1)
        }
    })

    it('recomputes only an explicitly expired unwritten window and preserves denial details', async () => {
        const { evalCommand, store } = createStore([['expired'], ['denied', 'session', '100', '100']])
        expect(await store.checkAndIncrement(input)).toEqual({
            allowed: false,
            status: 'denied',
            currentValue: 100,
            limitKey: 'session',
            limitValue: 100,
        })
        expect(evalCommand).toHaveBeenCalledTimes(2)
    })

    it('uses the original receipt for rollback and never retries an ambiguous rollback', async () => {
        const { evalCommand, store } = createStore([['admitted'], 1, new Error('unknown')])
        const result = await store.checkAndIncrement(input)
        if (result.status !== 'admitted') throw new Error('Admission failed')
        expect(await store.rollback(result.receipt)).toBe(true)
        expect(await store.rollback(result.receipt)).toBe(false)
        const rollbackOptions = evalCommand.mock.calls[1][1]
        expect(rollbackOptions).toEqual({
            keys: [result.receipt.ipKey, result.receipt.sessionKey, result.receipt.admissionKey],
            arguments: [String(result.receipt.expiresAtMs), result.receipt.token],
        })
        expect(evalCommand).toHaveBeenCalledTimes(3)
    })

    it('explicitly disabled configuration performs no Redis operations', async () => {
        const withClient = vi.fn()
        const store = new RedisRateLimitStore(getRateLimitConfig({ AI_MIND_RATE_LIMIT_ENABLED: 'off' }), { withClient })
        expect(await store.checkAndIncrement(input)).toEqual({ allowed: true, status: 'disabled' })
        expect(await store.readDailyUsage(input.ip, input.sessionId)).toEqual({ enabled: false })
        expect(await store.rollback({ admissionKey: 'x', expiresAtMs: 0, ipKey: 'x', sessionKey: 'x', token: 'x' })).toBe(false)
        expect(withClient).not.toHaveBeenCalled()
    })

    it('reads the new day when a Redis read spans Beijing midnight', async () => {
        const { evalCommand, get, store } = createStore()
        vi.setSystemTime(new Date('2026-12-13T15:59:59Z'))
        get.mockImplementation(async key => {
            vi.setSystemTime(new Date('2026-12-13T16:00:00Z'))
            return key.startsWith('rate-limit:v1:2026-12-13:') ? '1' : null
        })

        try {
            expect(await store.readDailyUsage(input.ip, input.sessionId)).toEqual({
                enabled: true,
                chat: { limit: 100, remaining: 100 },
                image: { limit: 3, remaining: 3 },
            })
            expect(get).toHaveBeenCalledTimes(8)
            expect(get.mock.calls.slice(0, 4).every(([key]) => key.startsWith('rate-limit:v1:2026-12-13:'))).toBe(true)
            expect(get.mock.calls.slice(4).every(([key]) => key.startsWith('rate-limit:v1:2026-12-14:'))).toBe(true)
            expect(evalCommand).not.toHaveBeenCalled()
        } finally {
            vi.useRealTimers()
        }
    })
})
