import { createHash, randomUUID } from 'node:crypto'

import { getSharedRedisRuntimeClient } from '@/lib/redis/redis-client'

import type { RateLimitConfig } from './rate-limit-config'
import type { RateLimitInput, RateLimitReceipt, RateLimitResult, RateLimitStore } from './rate-limit-store'
import { admitRateLimitScript, rollbackRateLimitScript } from './redis-rate-limit-scripts'
import type { DailyUsage } from './usage-contract'

type RedisQuotaCommands = {
    eval(script: string, options: { keys: string[]; arguments: string[] }): Promise<unknown>
    get(key: string): Promise<unknown>
}

type RedisRateLimitClient = {
    withClient<T>(operation: (client: RedisQuotaCommands) => Promise<T>, options?: { reconnectIfUnavailable?: boolean }): Promise<T>
}

function routeQuota(config: RateLimitConfig, routeType: string) {
    if (routeType === 'image') return { scope: 'image', ip: config.imageDailyLimitPerIp, session: config.imageDailyLimitPerSession }
    if (routeType === 'tasklist') {
        return { scope: 'shared', ip: config.tasklistDailyLimitPerIp, session: config.tasklistDailyLimitPerSession }
    }
    return { scope: 'shared', ip: config.chatDailyLimitPerIp, session: config.chatDailyLimitPerSession }
}

function quotaKey(day: string, scope: string, kind: 'ip' | 'session' | 'admission', identity: string): string {
    return `rate-limit:v1:${day}:${scope}:${kind}:${createHash('sha256').update(identity).digest('hex')}`
}

function parseQuotaCount(reply: PromiseSettledResult<unknown>): number {
    if (reply.status === 'rejected') throw new Error('Unable to read a Redis quota count.')
    const raw = reply.value
    if (raw === null) return 0
    if (typeof raw !== 'string' || !/^\d+$/u.test(raw)) throw new Error('Invalid Redis quota count.')
    const count = Number(raw)
    if (!Number.isSafeInteger(count)) throw new Error('Invalid Redis quota count.')
    return count
}

export class RedisRateLimitStore implements RateLimitStore {
    constructor(
        private readonly config: RateLimitConfig,
        private readonly redis: RedisRateLimitClient = getSharedRedisRuntimeClient()
    ) {}

    async checkAndIncrement(input: RateLimitInput): Promise<RateLimitResult> {
        if (!this.config.enabled) return { allowed: true, status: 'disabled' }

        const limits = routeQuota(this.config, input.routeType)
        const token = randomUUID()

        // 仅脚本明确报告尚未写入的旧窗口才能重算，未知结果绝不重发。
        for (let attempt = 0; attempt < 2; attempt += 1) {
            const window = beijingRateLimitWindow()
            const receipt: RateLimitReceipt = {
                admissionKey: quotaKey(window.day, limits.scope, 'admission', input.admissionId),
                expiresAtMs: window.expiresAtMs,
                ipKey: quotaKey(window.day, limits.scope, 'ip', input.ip),
                sessionKey: quotaKey(window.day, limits.scope, 'session', input.sessionId),
                token,
            }

            try {
                const reply = await this.redis.withClient(
                    client =>
                        client.eval(admitRateLimitScript, {
                            keys: [receipt.ipKey, receipt.sessionKey, receipt.admissionKey],
                            arguments: [String(receipt.expiresAtMs), String(limits.ip), String(limits.session), token],
                        }),
                    { reconnectIfUnavailable: true }
                )
                if (!Array.isArray(reply)) return { allowed: false, status: 'unavailable' }
                if (reply[0] === 'admitted') return { allowed: true, status: 'admitted', receipt }
                if (reply[0] === 'duplicate') return { allowed: false, status: 'duplicate' }
                if (reply[0] === 'expired') continue
                if (reply[0] === 'denied' && (reply[1] === 'ip' || reply[1] === 'session')) {
                    const currentValue = Number(reply[2])
                    const limitValue = Number(reply[3])
                    if (Number.isSafeInteger(currentValue) && Number.isSafeInteger(limitValue)) {
                        return { allowed: false, status: 'denied', currentValue, limitKey: reply[1], limitValue }
                    }
                }
                return { allowed: false, status: 'unavailable' }
            } catch {
                return { allowed: false, status: 'unavailable' }
            }
        }

        return { allowed: false, status: 'unavailable' }
    }

    async readDailyUsage(ip: string, sessionId?: string): Promise<DailyUsage> {
        if (!this.config.enabled) return { enabled: false }

        const chat = routeQuota(this.config, 'chat')
        const image = routeQuota(this.config, 'image')
        for (let attempt = 0; attempt < 2; attempt += 1) {
            const { day, expiresAtMs } = beijingRateLimitWindow()
            const [chatIp, chatSession, imageIp, imageSession] = await this.redis.withClient(
                client =>
                    // 计数类型异常只影响本次读取，不让共享连接因单条 GET 错误断开。
                    Promise.allSettled([
                        client.get(quotaKey(day, chat.scope, 'ip', ip)),
                        sessionId ? client.get(quotaKey(day, chat.scope, 'session', sessionId)) : null,
                        client.get(quotaKey(day, image.scope, 'ip', ip)),
                        sessionId ? client.get(quotaKey(day, image.scope, 'session', sessionId)) : null,
                    ]),
                { reconnectIfUnavailable: true }
            )

            // GET 期间若跨过北京零点，改用新窗口重读。
            if (Date.now() >= expiresAtMs) continue

            return {
                enabled: true,
                chat: {
                    limit: chat.session,
                    remaining: Math.max(0, Math.min(chat.ip - parseQuotaCount(chatIp), chat.session - parseQuotaCount(chatSession))),
                },
                image: {
                    limit: image.session,
                    remaining: Math.max(0, Math.min(image.ip - parseQuotaCount(imageIp), image.session - parseQuotaCount(imageSession))),
                },
            }
        }

        throw new Error('Redis quota day changed during the read.')
    }

    async rollback(receipt: RateLimitReceipt): Promise<boolean> {
        if (!this.config.enabled) return false
        try {
            return (
                (await this.redis.withClient(client =>
                    client.eval(rollbackRateLimitScript, {
                        keys: [receipt.ipKey, receipt.sessionKey, receipt.admissionKey],
                        arguments: [String(receipt.expiresAtMs), receipt.token],
                    })
                )) === 1
            )
        } catch {
            return false
        }
    }
}

export function beijingRateLimitWindow(now = new Date()): { day: string; expiresAtMs: number } {
    const day = new Intl.DateTimeFormat('en-CA', {
        day: '2-digit',
        month: '2-digit',
        timeZone: 'Asia/Shanghai',
        year: 'numeric',
    }).format(now)
    return { day, expiresAtMs: Date.parse(`${day}T00:00:00+08:00`) + 24 * 60 * 60 * 1000 }
}
