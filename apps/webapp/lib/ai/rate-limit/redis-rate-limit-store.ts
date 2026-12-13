import { createHash, randomUUID } from 'node:crypto'

import { getSharedRedisRuntimeClient } from '@/lib/redis/redis-client'

import type { RateLimitConfig } from './rate-limit-config'
import type { RateLimitInput, RateLimitReceipt, RateLimitResult, RateLimitStore } from './rate-limit-store'
import { admitRateLimitScript, rollbackRateLimitScript } from './redis-rate-limit-scripts'

type RedisRateLimitClient = {
    withClient<T>(
        operation: (client: { eval(script: string, options: { keys: string[]; arguments: string[] }): Promise<unknown> }) => Promise<T>,
        options?: { reconnectIfUnavailable?: boolean }
    ): Promise<T>
}

export class RedisRateLimitStore implements RateLimitStore {
    constructor(
        private readonly config: RateLimitConfig,
        private readonly redis: RedisRateLimitClient = getSharedRedisRuntimeClient()
    ) {}

    async checkAndIncrement(input: RateLimitInput): Promise<RateLimitResult> {
        if (!this.config.enabled) return { allowed: true, status: 'disabled' }

        const limits =
            input.routeType === 'image'
                ? { ip: this.config.imageDailyLimitPerIp, session: this.config.imageDailyLimitPerSession }
                : input.routeType === 'tasklist'
                  ? { ip: this.config.tasklistDailyLimitPerIp, session: this.config.tasklistDailyLimitPerSession }
                  : { ip: this.config.chatDailyLimitPerIp, session: this.config.chatDailyLimitPerSession }
        const scope = input.routeType === 'image' ? 'image' : 'shared'
        const token = randomUUID()

        // 仅脚本明确报告尚未写入的旧窗口才能重算，未知结果绝不重发。
        for (let attempt = 0; attempt < 2; attempt += 1) {
            const window = beijingRateLimitWindow()
            const prefix = `rate-limit:v1:${window.day}:${scope}`
            const receipt: RateLimitReceipt = {
                admissionKey: `${prefix}:admission:${createHash('sha256').update(input.admissionId).digest('hex')}`,
                expiresAtMs: window.expiresAtMs,
                ipKey: `${prefix}:ip:${createHash('sha256').update(input.ip).digest('hex')}`,
                sessionKey: `${prefix}:session:${createHash('sha256').update(input.sessionId).digest('hex')}`,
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
