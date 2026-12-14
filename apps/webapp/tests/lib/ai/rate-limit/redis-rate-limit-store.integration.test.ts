import { createHash, randomUUID } from 'node:crypto'

import { createClient, type RedisClientType } from 'redis'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { getRateLimitConfig } from '@/lib/ai/rate-limit/rate-limit-config'
import { admitRateLimitScript, rollbackRateLimitScript } from '@/lib/ai/rate-limit/redis-rate-limit-scripts'
import { beijingRateLimitWindow, RedisRateLimitStore } from '@/lib/ai/rate-limit/redis-rate-limit-store'
import { createRedisRuntimeClient } from '@/lib/redis/redis-client'

const redisUrl = process.env.REDIS_URL
const createdKeys = new Set<string>()
let client: RedisClientType

beforeAll(async () => {
    if (!redisUrl) return
    client = createClient({ url: redisUrl, disableOfflineQueue: true, socket: { reconnectStrategy: false, connectTimeout: 250 } })
    client.on('error', () => undefined)
    await client.connect()
})

afterAll(async () => {
    if (client?.isOpen) {
        if (createdKeys.size) await client.unlink([...createdKeys])
        client.destroy()
    }
})

function fixture() {
    const id = randomUUID()
    const input = { admissionId: id, ip: `test-ip-${id}`, routeType: 'image', sessionId: `test-session-${id}` }
    const prefix = `rate-limit:v1:${beijingRateLimitWindow().day}:image`
    const digest = (value: string) => createHash('sha256').update(value).digest('hex')
    const ipKey = `${prefix}:ip:${digest(input.ip)}`
    const sessionKey = `${prefix}:session:${digest(input.sessionId)}`
    createdKeys.add(ipKey)
    createdKeys.add(sessionKey)
    const store = new RedisRateLimitStore(getRateLimitConfig({}), {
        async withClient(operation) {
            return operation(client)
        },
    })
    return { input, ipKey, sessionKey, store, prefix, digest }
}

describe.runIf(redisUrl)('RedisRateLimitStore real Redis contract', () => {
    it('permits quota scripts while rejecting direct and scripted key escapes and administration', async () => {
        for (const args of [
            ['GET', 'outside:quota-probe'],
            ['EVAL', "return redis.call('GET', KEYS[1])", '1', 'outside:quota-probe'],
            ['CONFIG', 'GET', 'port'],
        ]) {
            await expect(client.sendCommand(args)).rejects.toThrow('NOPERM')
        }
    })

    it('admits at most three concurrent image requests and deducts both dimensions together', async () => {
        const { input, store, ipKey, sessionKey, prefix, digest } = fixture()
        const results = await Promise.all(
            Array.from({ length: 12 }, async (_, index) => {
                const admissionId = `${input.admissionId}-${index}`
                createdKeys.add(`${prefix}:admission:${digest(admissionId)}`)
                return store.checkAndIncrement({ ...input, admissionId })
            })
        )
        expect(results.filter(result => result.status === 'admitted')).toHaveLength(3)
        expect(results.filter(result => result.status === 'denied')).toHaveLength(9)
        expect(await client.get(ipKey)).toBe('3')
        expect(await client.get(sessionKey)).toBe('3')
        expect(await client.pExpireTime(ipKey)).toBe(beijingRateLimitWindow().expiresAtMs)
    })

    it('reports shared chat, tasklist and image deductions without changing counts or expiration', async () => {
        const { input, store, ipKey, sessionKey, prefix, digest } = fixture()
        const sharedPrefix = prefix.replace(/:image$/u, ':shared')
        const otherSessionId = `${input.sessionId}-other`

        for (const [routeType, sessionId] of [
            ['chat', input.sessionId],
            ['tasklist', input.sessionId],
            ['image', input.sessionId],
            ['image', otherSessionId],
        ]) {
            const currentPrefix = routeType === 'image' ? prefix : sharedPrefix
            const admissionId = randomUUID()
            createdKeys.add(`${currentPrefix}:admission:${digest(admissionId)}`)
            createdKeys.add(`${currentPrefix}:ip:${digest(input.ip)}`)
            createdKeys.add(`${currentPrefix}:session:${digest(sessionId)}`)
            expect(await store.checkAndIncrement({ ...input, admissionId, routeType, sessionId })).toMatchObject({ status: 'admitted' })
        }

        const keys = [ipKey, sessionKey, `${sharedPrefix}:ip:${digest(input.ip)}`, `${sharedPrefix}:session:${digest(input.sessionId)}`]
        const expiresAt = await Promise.all(keys.map(key => client.pExpireTime(key)))
        expect(await store.readDailyUsage(input.ip, input.sessionId)).toEqual({
            enabled: true,
            chat: { limit: 100, remaining: 98 },
            image: { limit: 3, remaining: 2 },
        })
        expect(await Promise.all(keys.map(key => client.get(key)))).toEqual(['2', '1', '2', '2'])
        expect(await Promise.all(keys.map(key => client.pExpireTime(key)))).toEqual(expiresAt)
    })

    it('deduplicates concurrent IDs and allows only the original token to roll back once', async () => {
        const { input, store, ipKey, sessionKey, prefix, digest } = fixture()
        const admissionKey = `${prefix}:admission:${digest(input.admissionId)}`
        createdKeys.add(admissionKey)
        const results = await Promise.all(Array.from({ length: 8 }, () => store.checkAndIncrement(input)))
        const admission = results.find(result => result.status === 'admitted')
        if (admission?.status !== 'admitted') throw new Error('No accepted admission')
        expect(results.filter(result => result.status === 'duplicate')).toHaveLength(7)
        expect(await store.rollback({ ...admission.receipt, token: randomUUID() })).toBe(false)
        expect(await client.get(ipKey)).toBe('1')
        expect(await store.rollback(admission.receipt)).toBe(true)
        expect(await store.rollback(admission.receipt)).toBe(false)
        expect(await store.checkAndIncrement(input)).toEqual({ allowed: false, status: 'duplicate' })
        expect(await client.get(ipKey)).toBe('0')
        expect(await client.get(sessionKey)).toBe('0')
        expect(await client.get(admissionKey)).toBe(`rolled_back:${admission.receipt.token}`)
        expect(await client.pExpireTime(admissionKey)).toBe(admission.receipt.expiresAtMs)
    })

    it('rejects either exceeded dimension without partially charging the other', async () => {
        for (const dimension of ['ip', 'session'] as const) {
            const { input, store, ipKey, sessionKey, prefix, digest } = fixture()
            createdKeys.add(`${prefix}:admission:${digest(input.admissionId)}`)
            const limit = dimension === 'ip' ? 10 : 3
            await client.mSet({
                [ipKey]: dimension === 'ip' ? String(limit) : '0',
                [sessionKey]: dimension === 'session' ? String(limit) : '0',
            })
            expect(await store.checkAndIncrement(input)).toMatchObject({ allowed: false, status: 'denied', limitKey: dimension })
            expect(await client.get(dimension === 'ip' ? sessionKey : ipKey)).toBe('0')
        }
    })

    it('fails closed on invalid values and key types without writing the other keys', async () => {
        const { input, store, ipKey, sessionKey, prefix, digest } = fixture()
        const admissionKey = `${prefix}:admission:${digest(input.admissionId)}`
        createdKeys.add(admissionKey)
        await client.mSet({ [ipKey]: 'invalid' })
        expect(await store.checkAndIncrement(input)).toEqual({ allowed: false, status: 'unavailable' })
        expect(await client.get(sessionKey)).toBeNull()
        expect(await client.get(admissionKey)).toBeNull()
        await client.unlink(ipKey)
        await client.xAdd(ipKey, '*', { test: 'wrong-type' })
        expect(await store.checkAndIncrement(input)).toEqual({ allowed: false, status: 'unavailable' })
        expect(await client.get(sessionKey)).toBeNull()
        expect(await client.get(admissionKey)).toBeNull()
    })

    it('rejects a corrupt counter without closing the shared runtime connection', async () => {
        const { input, ipKey, sessionKey } = fixture()
        await client.xAdd(ipKey, '*', { test: 'wrong-type' })
        const runtime = createRedisRuntimeClient({ env: { REDIS_URL: redisUrl } })
        const store = new RedisRateLimitStore(getRateLimitConfig({}), runtime)
        try {
            await expect(store.readDailyUsage(input.ip, input.sessionId)).rejects.toThrow('Unable to read a Redis quota count.')
            expect(runtime.getStatus()).toEqual({ state: 'ready' })
            expect(await client.get(sessionKey)).toBeNull()
        } finally {
            runtime.close()
        }
    })

    it('rejects elapsed windows without writing and prevents old receipts changing new deductions', async () => {
        const { input, store, ipKey, sessionKey, prefix, digest } = fixture()
        const admissionKey = `${prefix}:admission:${digest(input.admissionId)}`
        createdKeys.add(admissionKey)
        const keys = [ipKey, sessionKey, admissionKey]
        expect(await client.eval(admitRateLimitScript, { keys, arguments: [String(Date.now() - 1000), '10', '3', randomUUID()] })).toEqual([
            'expired',
        ])
        expect(await client.get(ipKey)).toBeNull()
        const admitted = await store.checkAndIncrement(input)
        if (admitted.status !== 'admitted') throw new Error('Admission failed')
        expect(await client.eval(rollbackRateLimitScript, { keys, arguments: [String(Date.now() - 1000), admitted.receipt.token] })).toBe(0)
        await client.unlink(admissionKey)
        const newAdmission = await store.checkAndIncrement(input)
        expect(newAdmission.status).toBe('admitted')
        expect(await store.rollback(admitted.receipt)).toBe(false)
        expect(await client.get(ipKey)).toBe('2')
    })
})
