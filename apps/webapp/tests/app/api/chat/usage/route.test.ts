import { createHash } from 'node:crypto'

import { NextRequest } from 'next/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { GET } from '@/app/api/chat/usage/route'

const { get, withClient } = vi.hoisted(() => {
    const get = vi.fn<(key: string) => Promise<string | null>>()
    return { get, withClient: vi.fn(async (operation: (client: { get: typeof get }) => Promise<unknown>) => operation({ get })) }
})

vi.mock('@/lib/redis/redis-client', () => ({ getSharedRedisRuntimeClient: () => ({ withClient }) }))

const ip = '192.0.2.42'
const sessionId = 'session-fixture'

function request(cookie?: string) {
    const headers = new Headers({ 'x-forwarded-for': `${ip}, 10.0.0.2` })
    if (cookie) headers.set('cookie', cookie)
    return new NextRequest('http://localhost/api/chat/usage', { headers })
}

describe('GET /api/chat/usage', () => {
    beforeEach(() => {
        withClient.mockClear()
        get.mockReset().mockResolvedValue(null)
        vi.stubEnv('AI_MIND_RATE_LIMIT_ENABLED', 'on')
        vi.stubEnv('AI_MIND_CHAT_DAILY_LIMIT_PER_IP', '24')
        vi.stubEnv('AI_MIND_CHAT_DAILY_LIMIT_PER_SESSION', '21')
        vi.stubEnv('AI_MIND_IMAGE_DAILY_LIMIT_PER_IP', '15')
        vi.stubEnv('AI_MIND_IMAGE_DAILY_LIMIT_PER_SESSION', '5')
    })

    afterEach(() => vi.unstubAllEnvs())

    it('reads the current IP and Session using the configured limits and sends a private response', async () => {
        const ipHash = createHash('sha256').update(ip).digest('hex')
        const sessionHash = createHash('sha256').update(sessionId).digest('hex')
        const counters = new Map([
            [`shared:ip:${ipHash}`, '20'],
            [`shared:session:${sessionHash}`, '4'],
            [`image:ip:${ipHash}`, '2'],
            [`image:session:${sessionHash}`, '6'],
        ])
        get.mockImplementation(async key => counters.get(key.split(':').slice(3).join(':')) ?? null)

        const response = await GET(request(`ai-mind-session-id=${sessionId}`))

        expect(response.status).toBe(200)
        expect(response.headers.get('cache-control')).toBe('no-store')
        expect(response.headers.has('set-cookie')).toBe(false)
        expect(await response.json()).toEqual({
            enabled: true,
            chat: { limit: 21, remaining: 4 },
            image: { limit: 5, remaining: 0 },
        })
        expect(get).toHaveBeenCalledTimes(4)
    })

    it('treats missing counters as zero and a missing cookie as an unused Session', async () => {
        get.mockResolvedValueOnce('5').mockResolvedValueOnce(null)
        const response = await GET(request())

        expect(response.headers.has('set-cookie')).toBe(false)
        expect(await response.json()).toEqual({
            enabled: true,
            chat: { limit: 21, remaining: 19 },
            image: { limit: 5, remaining: 5 },
        })
        expect(get).toHaveBeenCalledTimes(2)
    })

    it('returns unlimited without sending a Redis command when explicitly disabled', async () => {
        vi.stubEnv('AI_MIND_RATE_LIMIT_ENABLED', 'off')
        const response = await GET(request())

        expect(response.status).toBe(200)
        expect(response.headers.get('cache-control')).toBe('no-store')
        expect(await response.json()).toEqual({ enabled: false })
        expect(withClient).not.toHaveBeenCalled()
    })

    it.each(['connection failure', 'invalid counter'])('returns a generic uncached error for %s', async failure => {
        if (failure === 'connection failure') get.mockRejectedValue(new Error('Redis connection secret'))
        else get.mockResolvedValue('stray value')

        const response = await GET(request(`ai-mind-session-id=${sessionId}`))

        expect(response.status).toBe(503)
        expect(response.headers.get('cache-control')).toBe('no-store')
        expect(await response.json()).toEqual({ code: 'CHAT_USAGE_UNAVAILABLE', error: '暂时无法获取用量' })
    })
})
