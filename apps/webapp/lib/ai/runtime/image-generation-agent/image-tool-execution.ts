import { type ImageGenerationProvider, ImageProviderError, SeedreamImageProvider } from '@/lib/ai/image-provider'

import { throwIfAborted } from '../stream-errors'
import type { ChatExecutionContext } from '../types'
import { ImageGenerationAdmission } from './image-generation-admission'
import { stageGeneratedImage } from './image-generation-archive'
import { ImageGenerationRunRepository } from './image-generation-run-repository'
import { createImageResultReadyChunk } from './stream/image-generation-output'

export class ImageToolExecution {
    constructor(
        private readonly repository = new ImageGenerationRunRepository(),
        private readonly admission = new ImageGenerationAdmission(repository),
        private readonly provider: ImageGenerationProvider = new SeedreamImageProvider()
    ) {}

    async generate(
        input: Parameters<NonNullable<ChatExecutionContext['imageGeneration']>['generate']>[0],
        options: {
            assistantMessageId: string
            context: ChatExecutionContext
            signal: AbortSignal
        }
    ): ReturnType<NonNullable<ChatExecutionContext['imageGeneration']>['generate']> {
        const { context, signal } = options
        const { aspectRatio, prompt, fileName } = input
        const recovery = context.streamRecovery
        if (!recovery || !context.clientIp || !context.sessionId || !context.validatedConversationId) {
            throw new Error('当前生图执行上下文不可用。')
        }
        await this.admission.admit({
            activeLeaseExpiresAt: new Date(Math.min(Date.now() + 120_000, context.preFinalizationDeadlineAtMs ?? Infinity)),
            assistantMessageId: options.assistantMessageId,
            conversationId: context.validatedConversationId,
            ip: context.clientIp,
            ownerSessionHash: recovery.ownerSessionHash,
            sessionId: context.sessionId,
            signal,
            streamRunId: recovery.runId,
        })

        const onAbort = () => {
            void this.repository.markCancelled(recovery.runId).catch(() => undefined)
        }
        signal.addEventListener('abort', onAbort, { once: true })
        try {
            throwIfAborted(signal)
            if (!(await this.repository.markGenerationStarted(recovery.runId))) {
                throw new Error('生图任务已结束，未启动图片生成。')
            }
            throwIfAborted(signal)
            // 新 Tool 只调用 Provider 一次，重试策略仅属于旧专用入口。
            const result = await this.provider.generate({ aspectRatio, prompt }, { signal })
            throwIfAborted(signal)
            const published = await this.repository.publishResult({
                providerRequestId: result.providerRequestId,
                providerResultExpiresAt: result.expiresAt,
                providerResultHeight: result.height,
                providerResultMimeType: result.mimeType,
                providerResultUrl: result.providerUrl,
                providerResultWidth: result.width,
                runId: recovery.runId,
            })
            throwIfAborted(signal)
            if (!published?.providerResultExpiresAt) throw new Error('生图结果未能发布。')
            const generatedFile = await stageGeneratedImage({
                ownerSessionHash: recovery.ownerSessionHash,
                runId: recovery.runId,
                providerUrl: result.providerUrl,
                expiresAt: published.providerResultExpiresAt,
                fileName,
                signal,
            })
            throwIfAborted(signal)
            return {
                imageResult:
                    (generatedFile === 'quota' ? null : generatedFile) ??
                    createImageResultReadyChunk({
                        expiresAt: published.providerResultExpiresAt,
                        height: result.height,
                        mimeType: result.mimeType,
                        runId: recovery.runId,
                        suggestedFileName: `ai-mind-image-${recovery.runId}.png`,
                        width: result.width,
                    }),
                observation: {
                    archiveStatus: generatedFile === 'quota' ? 'quota' : generatedFile ? 'staged' : 'fallback',
                    status: 'generated',
                    runId: recovery.runId,
                    mimeType: result.mimeType,
                    width: result.width,
                    height: result.height,
                },
            }
        } catch (error) {
            if (signal.aborted) {
                await this.repository.markCancelled(recovery.runId)
                throw signal.reason ?? new DOMException('生图已取消。', 'AbortError')
            }
            const code = error instanceof ImageProviderError ? error.code : 'IMAGE_GENERATION_AMBIGUOUS'
            const message = imageToolFailureMessage(code)
            await this.repository.markFailed({ failureCode: code, publicFailureMessage: message, runId: recovery.runId })
            throw new ImageProviderError(code, message)
        } finally {
            signal.removeEventListener('abort', onAbort)
        }
    }
}

function imageToolFailureMessage(code: string): string {
    switch (code) {
        case 'IMAGE_PROVIDER_AUTH_FAILED':
            return '生图服务暂不可用。'
        case 'IMAGE_PROVIDER_BUSY':
            return '生图服务繁忙，请稍后新建任务。'
        case 'IMAGE_PROVIDER_CONTENT_REJECTED':
            return '生图请求被服务拒绝。'
        case 'IMAGE_PROVIDER_INVALID_RESULT':
            return '生图服务返回的结果无效。'
        default:
            return '本次生图未能确认成功，请稍后新建任务。'
    }
}
