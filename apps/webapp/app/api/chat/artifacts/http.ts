import type { NextRequest } from 'next/server'
import { z } from 'zod'

import { createAgentRunOwnerSessionHash } from '@/lib/ai/agent-runs'
import { resolveSessionId } from '@/lib/ai/rate-limit'

export const artifactIdSchema = z.uuid()
export type ArtifactRouteContext = { params: Promise<{ artifactId: string }> }

export function artifactSession(request: NextRequest) {
    const { sessionId, setCookie } = resolveSessionId(request.cookies)
    return { owner: createAgentRunOwnerSessionHash(sessionId), headers: { 'Cache-Control': 'private, no-store', 'Set-Cookie': setCookie } }
}

const errors = {
    400: { code: 'ARTIFACT_INVALID', error: '资料标识无效。' },
    404: { code: 'ARTIFACT_NOT_FOUND', error: '资料不存在或已删除。' },
    410: { code: 'ARTIFACT_EXPIRED', error: '资料已过期。' },
    503: { code: 'ARTIFACT_UNAVAILABLE', error: '资料服务暂时不可用，请稍后再试。' },
}
export function artifactError(status: keyof typeof errors) {
    return Response.json(errors[status], { status, headers: { 'Cache-Control': 'private, no-store' } })
}
