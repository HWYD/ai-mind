import type { NextRequest } from 'next/server'

import { readGeneratedArtifact } from '@/lib/ai/generated-artifacts'

import { artifactError, artifactIdSchema, type ArtifactRouteContext, artifactSession } from '../../http'

export const runtime = 'nodejs'

export async function GET(request: NextRequest, context: ArtifactRouteContext) {
    const { artifactId } = await context.params
    if (!artifactIdSchema.safeParse(artifactId).success) return artifactError(400)
    try {
        const { owner, headers } = artifactSession(request)
        const result = await readGeneratedArtifact(owner, artifactId, request.signal)
        if (!result) return artifactError(404)
        if (result === 'expired') return artifactError(410)
        const { artifact, body } = result
        const disposition = request.nextUrl.searchParams.get('download') === '1' ? 'attachment' : 'inline'
        const fileName = encodeURIComponent(artifact.fileName).replace(/[()]/gu, char => '%' + char.charCodeAt(0).toString(16))
        return new Response(body, {
            headers: {
                ...headers,
                'Content-Disposition': disposition + "; filename*=UTF-8''" + fileName,
                'Content-Length': String(artifact.byteLength),
                'Content-Type': artifact.kind === 'markdown' ? 'text/markdown; charset=utf-8' : artifact.mimeType,
                'X-Content-Type-Options': 'nosniff',
                'Content-Security-Policy': "default-src 'none'; sandbox",
            },
        })
    } catch {
        return artifactError(503)
    }
}
