import type { WriteChunk } from '@ai-mind/stream-core'

import { type ImageGenerationInput, type ImageGenerationProvider, ImageProviderError, SeedreamImageProvider } from '@/lib/ai/image-provider'
import { throwIfAborted } from '@/lib/ai/runtime/stream-errors'

import { createImagePlanningModel } from './graph/fixed-image-planning-model'
import { IMAGE_GENERATION_GRAPH_NODE_IDS } from './graph/graph-node-ids'
import type { ImagePlanningModel } from './graph/nodes/planning-model'
import { runImageGenerationGraph } from './graph/run-image-generation-graph'
import { stageGeneratedImage } from './image-generation-archive'
import { ImageGenerationRunRepository } from './image-generation-run-repository'
import {
    createImageResultReadyChunk,
    createImageWorkflowProgressRuntime,
    type ImageWorkflowProgressRuntime,
    writeImageBrief,
    writeImageWorkflowEnd,
    writeImageWorkflowStart,
    writeImageWorkflowStep,
} from './stream/image-generation-output'

export interface RunImageGenerationInput {
    runId: string
    rawDescription: string
    signal?: AbortSignal
    writeChunk: WriteChunk
}

type ImageGenerationRunCoordinatorDependencies = {
    imageProvider?: ImageGenerationProvider
    planningModel?: ImagePlanningModel
    repository?: ImageGenerationRunRepository
}

export class ImageGenerationRunCoordinator {
    private readonly imageProvider: ImageGenerationProvider
    private readonly planningModel: ImagePlanningModel
    private readonly repository: ImageGenerationRunRepository

    constructor(dependencies: ImageGenerationRunCoordinatorDependencies = {}) {
        this.imageProvider = dependencies.imageProvider ?? new SeedreamImageProvider()
        this.planningModel = dependencies.planningModel ?? createImagePlanningModel()
        this.repository = dependencies.repository ?? new ImageGenerationRunRepository()
    }

    async run(input: RunImageGenerationInput): Promise<void> {
        const { runId, signal, writeChunk } = input
        const workflowProgress = createImageWorkflowProgressRuntime(runId)

        try {
            writeImageWorkflowStart(writeChunk, workflowProgress)
            writeImageWorkflowStep(writeChunk, workflowProgress, {
                stepId: 'received',
                title: '已接收生图请求',
                status: 'completed',
            })

            const graphState = await runImageGenerationGraph({
                model: this.planningModel,
                onNodeStart: event => {
                    if (event.nodeId === IMAGE_GENERATION_GRAPH_NODE_IDS.createImageBrief) {
                        writeImageWorkflowStep(writeChunk, workflowProgress, {
                            stepId: 'brief',
                            title: '正在整理画面需求',
                            status: 'running',
                        })
                    }

                    if (event.nodeId === IMAGE_GENERATION_GRAPH_NODE_IDS.draftPrompt) {
                        writeImageWorkflowStep(writeChunk, workflowProgress, {
                            stepId: 'brief',
                            title: '正在整理画面需求',
                            status: 'completed',
                        })
                        writeImageWorkflowStep(writeChunk, workflowProgress, {
                            stepId: 'prompt',
                            title: '正在优化生图描述',
                            status: 'running',
                        })
                    }
                },
                rawDescription: input.rawDescription,
                runId,
                signal,
            })

            throwIfAborted(signal)

            if (graphState.output?.status === 'failed') {
                await this.fail(
                    input,
                    workflowProgress,
                    'IMAGE_PROMPT_PLANNING_FAILED',
                    graphState.brief.publicSummary ? 'prompt' : 'brief'
                )
                return
            }

            if (!graphState.brief.publicSummary || !graphState.prompt.value) {
                await this.fail(
                    input,
                    workflowProgress,
                    'IMAGE_PROMPT_PLANNING_FAILED',
                    graphState.brief.publicSummary ? 'prompt' : 'brief'
                )
                return
            }

            await this.repository.recordPublicBrief({ runId, summary: graphState.brief.publicSummary })
            writeImageBrief(writeChunk, { runId, summary: graphState.brief.publicSummary })

            if (graphState.execution.promptRevisionCount === 1) {
                await this.repository.markPromptRevisionStarted(runId)
            }

            if (graphState.output?.status === 'blocked') {
                await this.fail(input, workflowProgress, 'IMAGE_PROMPT_BLOCKED', 'prompt')
                return
            }

            writeImageWorkflowStep(writeChunk, workflowProgress, {
                stepId: 'prompt',
                title: '正在优化生图描述',
                status: 'completed',
            })
            writeImageWorkflowStep(writeChunk, workflowProgress, {
                stepId: 'generation',
                title: '正在生成图片',
                status: 'running',
            })

            throwIfAborted(signal)
            const markedGenerating = await this.repository.markGenerationStarted(runId)

            if (!markedGenerating) {
                throwIfAborted(signal)
                await this.fail(input, workflowProgress, 'IMAGE_GENERATION_AMBIGUOUS', 'generation')
                return
            }

            const providerResult = await this.generateImageWithRetry(
                {
                    aspectRatio: graphState.brief.internal?.aspectRatio ?? 'square',
                    prompt: graphState.prompt.value,
                },
                signal ?? new AbortController().signal
            )

            throwIfAborted(signal)
            const published = await this.repository.publishResult({
                providerRequestId: providerResult.providerRequestId,
                providerResultExpiresAt: providerResult.expiresAt,
                providerResultHeight: providerResult.height,
                providerResultMimeType: providerResult.mimeType,
                providerResultUrl: providerResult.providerUrl,
                providerResultWidth: providerResult.width,
                runId,
            })

            throwIfAborted(signal)
            if (!published?.providerResultExpiresAt) {
                await this.fail(input, workflowProgress, 'IMAGE_GENERATION_AMBIGUOUS', 'result')
                return
            }

            writeImageWorkflowStep(writeChunk, workflowProgress, {
                stepId: 'generation',
                title: '正在生成图片',
                status: 'completed',
            })
            writeImageWorkflowStep(writeChunk, workflowProgress, {
                stepId: 'result',
                title: '正在准备预览',
                status: 'running',
            })
            const { subjects, scene } = graphState.brief.publicSummary
            const fileName = [subjects[0], scene]
                .filter((value): value is string => Boolean(value))
                .map(value => Array.from(value).slice(0, 24).join(''))
                .join('-')
            const generatedFile = await stageGeneratedImage({
                ownerSessionHash: published.ownerSessionHash,
                runId,
                providerUrl: providerResult.providerUrl,
                expiresAt: published.providerResultExpiresAt,
                fileName,
                signal,
            })
            throwIfAborted(signal)
            writeChunk(
                (generatedFile === 'quota' ? null : generatedFile) ??
                    createImageResultReadyChunk({
                        expiresAt: published.providerResultExpiresAt,
                        height: published.providerResultHeight ?? undefined,
                        mimeType: normalizeMimeType(published.providerResultMimeType),
                        runId,
                        suggestedFileName: `ai-mind-image-${runId}.png`,
                        width: published.providerResultWidth ?? undefined,
                    })
            )
            writeImageWorkflowStep(writeChunk, workflowProgress, {
                stepId: 'result',
                title:
                    generatedFile === 'quota'
                        ? '资料空间配额已满，已提供临时图片'
                        : generatedFile
                          ? '图片已准备归档'
                          : '归档失败，已提供临时图片',
                status: 'completed',
            })
            writeImageWorkflowEnd(writeChunk, workflowProgress, { status: 'completed' })
            writeChunk({ type: 'finish' })
        } catch (error) {
            if (isAbortError(error, signal)) {
                await this.repository.markCancelled(runId)
                writeImageWorkflowEnd(writeChunk, workflowProgress, { status: 'cancelled' })
                throw error
            }

            const code = error instanceof ImageProviderError ? error.code : 'IMAGE_GENERATION_AMBIGUOUS'
            await this.fail(input, workflowProgress, code, 'generation')
        }
    }

    private async fail(
        input: RunImageGenerationInput,
        workflowProgress: ImageWorkflowProgressRuntime,
        code:
            | 'IMAGE_GENERATION_AMBIGUOUS'
            | 'IMAGE_PROMPT_BLOCKED'
            | 'IMAGE_PROMPT_PLANNING_FAILED'
            | 'IMAGE_PROVIDER_AUTH_FAILED'
            | 'IMAGE_PROVIDER_BUSY'
            | 'IMAGE_PROVIDER_CONTENT_REJECTED'
            | 'IMAGE_PROVIDER_INVALID_RESULT'
            | 'IMAGE_PROVIDER_UNAVAILABLE',
        stepId: 'brief' | 'generation' | 'prompt' | 'result'
    ): Promise<void> {
        const message = imageFailureMessage(code)
        await this.repository.markFailed({ failureCode: code, publicFailureMessage: message, runId: input.runId })
        writeImageWorkflowStep(input.writeChunk, workflowProgress, {
            stepId,
            title: imageWorkflowTitle(stepId),
            status: 'failed',
        })
        writeImageWorkflowEnd(input.writeChunk, workflowProgress, { status: 'failed' })
        input.writeChunk({
            type: 'error',
            scope: 'runtime',
            errorCode: code,
            retryable: code === 'IMAGE_PROVIDER_BUSY' || code === 'IMAGE_PROVIDER_UNAVAILABLE',
            message,
            stage: 'runtime',
        })
    }

    private async generateImageWithRetry(input: ImageGenerationInput, signal: AbortSignal) {
        let lastError: unknown

        for (let attempt = 1; attempt <= 3; attempt += 1) {
            throwIfAborted(signal)

            try {
                return await this.imageProvider.generate(input, { signal })
            } catch (error) {
                lastError = error

                if (!shouldRetryImageProvider(error) || attempt === 3) {
                    throw error
                }

                await waitForImageProviderRetry(retryDelayMs(error, attempt), signal)
            }
        }

        throw lastError
    }
}

function shouldRetryImageProvider(error: unknown): error is ImageProviderError {
    return (
        error instanceof ImageProviderError &&
        (error.status === 429 || (error.status !== undefined && error.status >= 500 && error.status <= 599))
    )
}

function retryDelayMs(error: ImageProviderError, attempt: number): number {
    if (error.retryAfterMs !== undefined && error.retryAfterMs >= 1_000 && error.retryAfterMs <= 10_000) {
        return error.retryAfterMs
    }

    const baseDelay = attempt === 1 ? 1_000 : 2_000
    return baseDelay + Math.floor(Math.random() * baseDelay)
}

function waitForImageProviderRetry(delayMs: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted) {
        return Promise.reject(new DOMException('The operation was aborted.', 'AbortError'))
    }

    return new Promise((resolve, reject) => {
        const timeout = setTimeout(() => {
            signal.removeEventListener('abort', onAbort)
            resolve()
        }, delayMs)

        const onAbort = () => {
            clearTimeout(timeout)
            reject(new DOMException('The operation was aborted.', 'AbortError'))
        }

        signal.addEventListener('abort', onAbort, { once: true })
    })
}

function isAbortError(error: unknown, signal?: AbortSignal): boolean {
    return Boolean(signal?.aborted) || (error instanceof Error && error.name === 'AbortError')
}

function normalizeMimeType(value: string | null): 'image/jpeg' | 'image/png' | 'image/webp' | undefined {
    return value === 'image/jpeg' || value === 'image/png' || value === 'image/webp' ? value : undefined
}

function imageWorkflowTitle(stepId: 'brief' | 'generation' | 'prompt' | 'result'): string {
    return {
        brief: '正在整理画面需求',
        generation: '正在生成图片',
        prompt: '正在优化生图描述',
        result: '正在准备预览',
    }[stepId]
}

function imageFailureMessage(code: Parameters<ImageGenerationRunCoordinator['fail']>[2]): string {
    return {
        IMAGE_GENERATION_AMBIGUOUS: '无法确认本次生图是否已被服务接受，请稍后手动发起新的任务。',
        IMAGE_PROMPT_BLOCKED: '描述中的关键要求无法同时满足，请补充或澄清 /image 描述。',
        IMAGE_PROMPT_PLANNING_FAILED: '描述暂时无法安全整理，请简化并重新提交 /image 描述。',
        IMAGE_PROVIDER_AUTH_FAILED: '生图服务暂时不可用，请稍后新建任务。',
        IMAGE_PROVIDER_BUSY: '生图服务繁忙，请稍后新建任务。',
        IMAGE_PROVIDER_CONTENT_REJECTED: '生图服务拒绝该描述，请修改描述后新建任务。',
        IMAGE_PROVIDER_INVALID_RESULT: '生图结果无法安全读取，请重新发起 /image。',
        IMAGE_PROVIDER_UNAVAILABLE: '生图服务暂时不可用，请稍后新建任务。',
    }[code]
}
