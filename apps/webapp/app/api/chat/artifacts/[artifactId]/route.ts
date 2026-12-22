import type { NextRequest } from 'next/server'

import { deleteGeneratedArtifact } from '@/lib/ai/generated-artifacts'

import { artifactError, artifactIdSchema, type ArtifactRouteContext, artifactSession } from '../http'

export const runtime = 'nodejs'

export async function DELETE(request: NextRequest, context: ArtifactRouteContext) {
    const { artifactId } = await context.params
    if (!artifactIdSchema.safeParse(artifactId).success) return artifactError(400)
    try {
        const { owner, headers } = artifactSession(request)
        if (!(await deleteGeneratedArtifact(owner, artifactId))) return artifactError(404)
        return new Response(null, { status: 204, headers })
    } catch {
        return artifactError(503)
    }
}
