import type { GeneratedFileReadyChunk } from '@ai-mind/stream-core/protocol'

import { createId } from '@/lib/ai/create-id'
import type { GeneratedArtifactReference } from '@/lib/ai/generated-artifacts'

export function createGeneratedFileReadyChunk(artifact: GeneratedArtifactReference, runId: string): GeneratedFileReadyChunk {
    return {
        type: 'generated-file-ready',
        partId: createId(),
        runId,
        artifactId: artifact.id,
        kind: artifact.kind,
        fileName: artifact.fileName,
        mimeType: artifact.mimeType,
        byteLength: artifact.byteLength,
        archivedAt: artifact.archivedAt,
        expiresAt: artifact.expiresAt,
    }
}
