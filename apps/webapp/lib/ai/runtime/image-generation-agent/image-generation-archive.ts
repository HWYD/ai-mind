import { isGeneratedArtifactStorageConfigured, stageGeneratedArtifact } from '@/lib/ai/generated-artifacts'
import { createGeneratedFileReadyChunk } from '@/lib/ai/runtime/generated-file-output'
import { throwIfAborted } from '@/lib/ai/runtime/stream-errors'

import { readValidatedProviderImage, TemporaryImageContentError } from './temporary-image-content-service'

export async function stageGeneratedImage(input: {
    ownerSessionHash: string
    runId: string
    providerUrl: string
    expiresAt: Date
    fileName?: string
    signal?: AbortSignal
}) {
    if (!isGeneratedArtifactStorageConfigured() || input.expiresAt.getTime() <= Date.now()) return null
    const timeoutSignal = AbortSignal.timeout(10_000)
    const signal = input.signal ? AbortSignal.any([input.signal, timeoutSignal]) : timeoutSignal

    try {
        const image = await readValidatedProviderImage(input.providerUrl, input.runId, { signal })
        const title = input.fileName?.trim().replace(/[\\/]+/gu, '-')
        const artifact = await stageGeneratedArtifact({
            ownerSessionHash: input.ownerSessionHash,
            sourceRunId: input.runId,
            kind: 'image',
            fileName: title && /[\p{L}\p{N}]/u.test(title) ? title : `生成图片-${input.runId.slice(0, 8)}`,
            mimeType: image.mimeType,
            bytes: image.body,
            signal,
        })
        throwIfAborted(input.signal)
        if (artifact === 'quota') return artifact
        return artifact ? createGeneratedFileReadyChunk(artifact, input.runId) : null
    } catch (error) {
        throwIfAborted(input.signal)
        if (timeoutSignal.aborted || error instanceof TemporaryImageContentError) return null
        throw error
    }
}
