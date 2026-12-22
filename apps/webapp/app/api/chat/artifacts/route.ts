import type { NextRequest } from 'next/server'

import { listGeneratedArtifacts } from '@/lib/ai/generated-artifacts'
import { generatedArtifactListSchema } from '@/lib/ai/generated-artifacts/contracts'

import { artifactError, artifactSession } from './http'

export const runtime = 'nodejs'

export async function GET(request: NextRequest) {
    try {
        const { owner, headers } = artifactSession(request)
        const artifacts = await listGeneratedArtifacts(owner)
        return Response.json(generatedArtifactListSchema.parse({ artifacts }), { headers })
    } catch {
        return artifactError(503)
    }
}
