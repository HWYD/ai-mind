import type { NextRequest } from 'next/server'

import { getRateLimitConfig, readSessionId, RedisRateLimitStore, resolveClientIp } from '@/lib/ai/rate-limit'
import { dailyUsageSchema } from '@/lib/ai/rate-limit/usage-contract'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const headers = { 'Cache-Control': 'no-store' }

export async function GET(request: NextRequest) {
    try {
        const store = new RedisRateLimitStore(getRateLimitConfig())
        const usage = await store.readDailyUsage(resolveClientIp(request), readSessionId(request.cookies))
        return Response.json(dailyUsageSchema.parse(usage), { headers })
    } catch {
        return Response.json({ code: 'CHAT_USAGE_UNAVAILABLE', error: '暂时无法获取用量' }, { status: 503, headers })
    }
}
