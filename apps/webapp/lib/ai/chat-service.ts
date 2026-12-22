import { StreamLifecycle, writeStaticTextPart } from '@ai-mind/stream-core'
import type { ChatStreamChunk, StreamEventEnvelope } from '@ai-mind/stream-core/protocol'
import { type ChunkWriter, createNdjsonChunkWriter } from '@ai-mind/stream-core/web'

import type { AgentRunService } from '@/lib/ai/agent-runs'
import { isAbortError, isInvalidSkillError } from '@/lib/ai/error-utils'
import { discardGeneratedArtifacts } from '@/lib/ai/generated-artifacts'
import { CompletedAssistantMessageAccumulator } from '@/lib/ai/messages/completed-assistant-message-accumulator'
import { CompletedAssistantMessageStore } from '@/lib/ai/messages/completed-assistant-message-store'
import { createChatModel, getModelProviderConfig } from '@/lib/ai/model-provider'
import { ChatOrchestrator } from '@/lib/ai/runtime/chat-orchestrator'
import { generalReActObserver } from '@/lib/ai/runtime/general-react-agent/general-react-agent-observer'
import { GENERAL_REACT_RUNTIME_DEFAULTS } from '@/lib/ai/runtime/general-react-agent/runtime-config'
import { createImagePlanningModel } from '@/lib/ai/runtime/image-generation-agent/graph/fixed-image-planning-model'
import { ImageGenerationRunCoordinator } from '@/lib/ai/runtime/image-generation-agent/image-generation-run-coordinator'
import { logChatCancellation, normalizeKnownRuntimeError } from '@/lib/ai/runtime/stream-errors'
import type { ChatExecutionContext, ResolvedChatExecutionContext, StreamResult, WriteChunk } from '@/lib/ai/runtime/types'
import type { PreparedVersionPlanTasklistAgentResume } from '@/lib/ai/runtime/version-plan-tasklist-agent'
import { resumeVersionPlanTasklistAgentRun } from '@/lib/ai/runtime/version-plan-tasklist-agent'
import type { TasklistAgentRuntimeConfig } from '@/lib/ai/runtime/version-plan-tasklist-agent/config/agent-runtime-config'
import { VERSION_PLAN_TASKLIST_AGENT_NAME } from '@/lib/ai/runtime/version-plan-tasklist-agent/contract/types'
import type { TasklistAgentModelSet } from '@/lib/ai/runtime/version-plan-tasklist-agent/model/tasklist-agent-model-set'
import type { StreamEventEnvelopeDto, StreamTerminalStateDto } from '@/lib/ai/stream-recovery/contracts'
import { DurableStreamProjectionBuffer } from '@/lib/ai/stream-recovery/durable-stream-projection-buffer'
import { RedisStreamEventStore } from '@/lib/ai/stream-recovery/redis-stream-event-store'
import {
    getSharedRuntimeEventCircuit,
    type RuntimeEventCircuit,
    type RuntimeEventStore,
} from '@/lib/ai/stream-recovery/runtime-event-store'
import { StreamEventProjector } from '@/lib/ai/stream-recovery/stream-event-projector'
import { StreamEventStoreError } from '@/lib/ai/stream-recovery/stream-event-store'
import {
    getSharedStreamExecutionCoordinator,
    StreamExecutionCoordinator,
    StreamExecutionCoordinatorError,
} from '@/lib/ai/stream-recovery/stream-execution-coordinator'
import { StreamRunService } from '@/lib/ai/stream-recovery/stream-run-service'
import type { ChatRequest } from '@/lib/ai/types/chat'

export type { ChatExecutionContext, ResolvedChatExecutionContext } from '@/lib/ai/runtime/types'

const STREAM_HEARTBEAT_INTERVAL_MS = 15_000
const GENERAL_REACT_PRE_FINALIZATION_DEADLINE_MS = GENERAL_REACT_RUNTIME_DEFAULTS.preFinalizationDeadlineMs

interface StreamExecutorOptions {
    deferCleanup: (cleanup: () => void | Promise<void>) => void
    isClosed: () => boolean
    writeChunk: WriteChunk
    writeTerminalChunk?: (
        chunk: ChatStreamChunk,
        terminalState: StreamTerminalStateDto,
        options?: { explicitCancellation?: true }
    ) => Promise<boolean | void>
}

interface ChatServiceDependencies {
    completedMessageStore?: Pick<CompletedAssistantMessageStore, 'finalize'>
    imageGenerationRunCoordinator?: Pick<ImageGenerationRunCoordinator, 'run'>
    runtimeEventCircuit?: Pick<RuntimeEventCircuit, 'allocateSequence' | 'degradeRun' | 'getRunState' | 'registerRun' | 'removeRun'>
    runtimeEventStore?: Pick<RuntimeEventStore, 'appendEvent'>
    streamEventProjector?: Pick<StreamEventProjector, 'projectChunk'> &
        Partial<Pick<StreamEventProjector, 'projectChunks' | 'projectRuntimeEvent'>>
    streamExecutionCoordinator?: Pick<StreamExecutionCoordinator, 'startExecution'> &
        Partial<Pick<StreamExecutionCoordinator, 'getCancelRequestedAt'>>
    streamRunService?: Pick<StreamRunService, 'markReplayDegraded'> & Partial<Pick<StreamRunService, 'finishRedisRun'>>
}

interface ResumableStreamWriterOptions {
    context: ChatExecutionContext & { resolvedModelSelection?: ResolvedChatExecutionContext['resolvedModelSelection'] }
    deferCleanup: (cleanup: () => void | Promise<void>) => void
    getCompletedMessageStore: () => Pick<CompletedAssistantMessageStore, 'finalize'>
    getProjector: () => Pick<StreamEventProjector, 'projectChunk'> &
        Partial<Pick<StreamEventProjector, 'projectChunks' | 'projectRuntimeEvent'>>
    getRuntimeEventCircuit: () => Pick<RuntimeEventCircuit, 'allocateSequence' | 'degradeRun' | 'getRunState' | 'registerRun' | 'removeRun'>
    getRuntimeEventStore: () => Pick<RuntimeEventStore, 'appendEvent'>
    getStreamRunService: () => Pick<StreamRunService, 'markReplayDegraded'>
    finishRedisRun: StreamRunService['finishRedisRun']
    writer: ChunkWriter
}

interface ResumeAgentRunStreamInput {
    agentRunService?: AgentRunService
    decision: unknown
    interruptId: string
    models: TasklistAgentModelSet
    preparedResume?: PreparedVersionPlanTasklistAgentResume
    runId: string
    runtimeConfig: TasklistAgentRuntimeConfig
    userGoal: string
}

interface RejectAgentRunStreamInput {
    assistantMessageId: string
    interruptId: string
    runId: string
    summary: string
    threadId: string
}

interface ImageGenerationStreamInput {
    assistantMessageId: string
    rawDescription: string
    runId: string
}

function normalizeResumeStreamError(
    error: unknown,
    context: ChatExecutionContext & { resolvedModelSelection?: ResolvedChatExecutionContext['resolvedModelSelection'] }
): { code: import('@ai-mind/stream-core/protocol').StreamErrorCode; message: string; retryable: boolean } {
    if (findStreamEventStoreError(error)) {
        return {
            code: 'RUNTIME_INVARIANT_FAILED',
            message: '流事件无法安全持久化，当前流已失败，请重新发起请求。',
            retryable: false,
        }
    }

    const knownRuntimeError = normalizeKnownRuntimeError(error)

    if (knownRuntimeError) {
        return knownRuntimeError
    }

    if (!context.resolvedModelSelection) {
        return {
            code: 'MODEL_STREAM_FAILED',
            message: '模型配置不可用。',
            retryable: false,
        }
    }

    const modelHandle = createChatModel({
        config: getModelProviderConfig(),
        enableReasoning: false,
        resolvedModelSelection: context.resolvedModelSelection,
        streaming: false,
        temperature: 0,
    })

    const normalizedError = modelHandle.normalizeError(error)
    return {
        code: normalizedError.code as import('@ai-mind/stream-core/protocol').StreamErrorCode,
        message: normalizedError.message,
        retryable: normalizedError.retryable,
    }
}

function createProjectionFailureChunk(
    error: unknown,
    context: ChatExecutionContext & { resolvedModelSelection?: ResolvedChatExecutionContext['resolvedModelSelection'] }
): ChatStreamChunk {
    const normalizedProjectionError = normalizeResumeStreamError(error, context)

    return {
        errorCode: normalizedProjectionError.code,
        message: normalizedProjectionError.message,
        retryable: false,
        scope: 'runtime',
        stage: 'runtime',
        type: 'error',
    }
}

function createResumableWriteChunk(options: ResumableStreamWriterOptions): {
    drain: () => Promise<void>
    getProjectionError: () => unknown
    writeChunk: WriteChunk
    writeTerminalChunk: (
        chunk: ChatStreamChunk,
        terminalState: StreamTerminalStateDto,
        options?: { explicitCancellation?: true }
    ) => Promise<boolean | void>
} {
    let projectionError: unknown
    let terminalWrite: Promise<boolean | void> | undefined
    let publishChain = Promise.resolve()
    const recovery = options.context.streamRecovery!
    const usesRedisRuntimeEvents = recovery.eventBackend === 'redis'
    const runtimeEventCircuit = usesRedisRuntimeEvents ? options.getRuntimeEventCircuit() : undefined
    const activeReplayExpiresAt = new Date((recovery.runStartedAt?.getTime() ?? Date.now()) + 15 * 60 * 1000)
    let accumulator: CompletedAssistantMessageAccumulator | undefined
    let completionSaved = false
    let persistDegradation: Promise<unknown> | undefined
    const generatedArtifactIds = new Set<string>()

    if (runtimeEventCircuit) {
        runtimeEventCircuit.registerRun(recovery.runId, () => {
            persistDegradation = options
                .getStreamRunService()
                .markReplayDegraded({ ownerSessionHash: recovery.ownerSessionHash, runId: recovery.runId })
                .catch(() => undefined)
        })
        options.deferCleanup(() => runtimeEventCircuit.removeRun(recovery.runId))
    }

    const projectRedisEvent = async (chunk: ChatStreamChunk, terminalState?: StreamTerminalStateDto): Promise<StreamEventEnvelopeDto> => {
        const circuit = runtimeEventCircuit!
        const projector = options.getProjector()
        if (!projector.projectRuntimeEvent) {
            throw new StreamEventStoreError('STREAM_EVENT_INVALID', 'Redis runtime projection is unavailable.')
        }
        const sequence = circuit.allocateSequence(recovery.runId)
        const project = (payload: ChatStreamChunk, state?: StreamTerminalStateDto) =>
            projector.projectRuntimeEvent!({ chunk: payload, runId: recovery.runId, sequence, ...(state ? { terminalState: state } : {}) })

        let event = project(chunk, terminalState)
        if (circuit.getRunState(recovery.runId) === 'available' && Date.now() >= activeReplayExpiresAt.getTime()) {
            circuit.degradeRun(recovery.runId)
        }

        if (!event.terminal) {
            if (event.payload.type === 'start') {
                accumulator = new CompletedAssistantMessageAccumulator({
                    assistantMessageId: event.payload.messageId,
                    conversationId: options.context.validatedConversationId,
                    createdAt: new Date().toISOString(),
                    ownerSessionHash: recovery.ownerSessionHash,
                    role: 'assistant',
                    sourceRunKind: 'chat',
                    streamRunId: recovery.runId,
                })
            }
            accumulator?.appendEnvelope(event)
        } else if (event.terminalState === 'completed') {
            try {
                if (!accumulator) {
                    throw new Error('Completed chat has no assistant message.')
                }
                await options.getCompletedMessageStore().finalize(accumulator.createCandidate({ terminalSequence: sequence }), {
                    replayState: circuit.getRunState(recovery.runId),
                })
                completionSaved = true
            } catch {
                event = project(
                    {
                        errorCode: 'RUNTIME_INVARIANT_FAILED',
                        message: '回答未能保存，离开页面后可能无法找回。',
                        retryable: false,
                        scope: 'runtime',
                        stage: 'runtime',
                        type: 'error',
                    },
                    'failed'
                )
            }
        }

        if (circuit.getRunState(recovery.runId) === 'available') {
            try {
                const result = await options.getRuntimeEventStore().appendEvent({
                    event,
                    expiresAt: event.terminal ? new Date(Date.now() + 10 * 60 * 1000) : activeReplayExpiresAt,
                })
                if (result.status === 'degraded') {
                    circuit.degradeRun(recovery.runId)
                }
            } catch {
                circuit.degradeRun(recovery.runId)
            }
        }

        if (event.terminal) {
            await persistDegradation
            if (event.terminalState && event.terminalState !== 'completed') {
                await options
                    .finishRedisRun({
                        runId: recovery.runId,
                        ownerSessionHash: recovery.ownerSessionHash,
                        terminalSequence: sequence,
                        status: event.terminalState,
                        replayDegraded: circuit.getRunState(recovery.runId) === 'degraded',
                        ...(event.payload.type === 'error'
                            ? { failureCode: event.payload.errorCode, publicFailureMessage: event.payload.message }
                            : {}),
                    })
                    .catch(() => circuit.degradeRun(recovery.runId))
            }
        }

        return event
    }

    const buffer = new DurableStreamProjectionBuffer({
        appendEvents: async (inputs, projectionOptions) => {
            const projector = options.getProjector()
            if (runtimeEventCircuit) {
                const events: StreamEventEnvelopeDto[] = []
                for (const input of inputs) {
                    events.push(await projectRedisEvent(input.payload as ChatStreamChunk, input.terminalState))
                }

                return events
            }

            const appendOptions =
                inputs.at(-1)?.terminalState === 'completed' && generatedArtifactIds.size > 0
                    ? { ...projectionOptions, generatedArtifactIds: [...generatedArtifactIds] }
                    : projectionOptions
            if (projector.projectChunks) {
                return projector.projectChunks(
                    inputs.map(input => ({
                        chunk: input.payload as ChatStreamChunk,
                        ownerSessionHash: input.ownerSessionHash,
                        runId: input.runId,
                        ...(input.runStatus ? { runStatus: input.runStatus } : {}),
                        ...(input.terminalState ? { terminalState: input.terminalState } : {}),
                    })),
                    appendOptions
                )
            }

            const events: StreamEventEnvelopeDto[] = []
            for (const input of inputs) {
                const eventInput = {
                    chunk: input.payload as ChatStreamChunk,
                    ownerSessionHash: input.ownerSessionHash,
                    runId: input.runId,
                    ...(input.runStatus ? { runStatus: input.runStatus } : {}),
                    ...(input.terminalState ? { terminalState: input.terminalState } : {}),
                }
                events.push(
                    input.terminalState && appendOptions?.generatedArtifactIds?.length
                        ? await projector.projectChunk(eventInput, appendOptions)
                        : await projector.projectChunk(eventInput)
                )
            }
            return events
        },
        publishCommitted: async envelope => {
            if (!options.writer.isClosed()) {
                options.writer.writeEnvelope(envelope as unknown as StreamEventEnvelope)
            }
        },
        observer: generalReActObserver,
        signal: options.context.signal,
    })

    const projectChunk = (chunk: ChatStreamChunk, terminalState?: StreamTerminalStateDto): Promise<void> => {
        const recovery = options.context.streamRecovery!
        if (chunk.type === 'generated-file-ready') {
            if (generatedArtifactIds.size === 0) {
                options.deferCleanup(() =>
                    discardGeneratedArtifacts({
                        ownerSessionHash: recovery.ownerSessionHash,
                        sourceRunId: recovery.runId,
                    })
                )
            }
            generatedArtifactIds.add(chunk.artifactId)
        }
        const publish = publishChain.then(() =>
            buffer.publish({
                eventKind: terminalState ? 'terminal' : 'chunk',
                ownerSessionHash: recovery.ownerSessionHash,
                payload: chunk as StreamEventEnvelopeDto['payload'],
                runId: recovery.runId,
                ...(terminalState ? { terminalState } : {}),
            })
        )
        const monitoredPublish = publish.catch(error => {
            projectionError ??= error
            throw error
        })

        publishChain = monitoredPublish.catch(() => undefined)
        return monitoredPublish
    }

    return {
        drain: async () => {
            await publishChain
            try {
                await buffer.drain()
            } catch (error) {
                projectionError ??= error
            }
            if (terminalWrite) {
                await terminalWrite.catch(error => {
                    projectionError ??= error
                })
            }
        },
        getProjectionError: () => projectionError,
        // ReAct 等待投递以承接背压，旧的同步调用仍由 drain 统一处理投影失败。
        writeChunk: chunk => projectChunk(chunk).catch(() => undefined),
        writeTerminalChunk: (chunk, terminalState, terminalOptions) => {
            if (!terminalWrite) {
                terminalWrite = (async () => {
                    if (runtimeEventCircuit) {
                        if (!terminalOptions?.explicitCancellation && !projectionError) {
                            try {
                                await projectChunk(chunk, terminalState)
                                return terminalState === 'completed' ? completionSaved : undefined
                            } catch (error) {
                                projectionError ??= error
                            }
                        }

                        runtimeEventCircuit.degradeRun(recovery.runId)
                        const envelope = terminalOptions?.explicitCancellation
                            ? await projectRedisEvent(chunk, terminalState)
                            : await projectRedisEvent(createProjectionFailureChunk(projectionError, options.context), 'failed')
                        if (!options.writer.isClosed()) {
                            options.writer.writeEnvelope(envelope as unknown as StreamEventEnvelope)
                        }
                        return false
                    }

                    if (terminalOptions?.explicitCancellation && terminalState === 'cancelled' && !runtimeEventCircuit) {
                        const recovery = options.context.streamRecovery!
                        const envelope = await options.getProjector().projectChunk({
                            chunk,
                            ownerSessionHash: recovery.ownerSessionHash,
                            runId: recovery.runId,
                            terminalState,
                        })

                        if (!options.writer.isClosed()) {
                            options.writer.writeEnvelope(envelope as unknown as StreamEventEnvelope)
                        }
                        return
                    }

                    let terminalProjectionError = projectionError
                    if (!terminalProjectionError) {
                        try {
                            await projectChunk(chunk, terminalState)
                            return
                        } catch (error) {
                            // 排队投影失败后，唯一终态改为直接投影的 failed error chunk。
                            terminalProjectionError = error
                        }
                    }

                    const envelope = await options.getProjector().projectChunk({
                        chunk: createProjectionFailureChunk(terminalProjectionError, options.context),
                        ownerSessionHash: recovery.ownerSessionHash,
                        runId: recovery.runId,
                        terminalState: 'failed',
                    })

                    if (!options.writer.isClosed()) {
                        options.writer.writeEnvelope(envelope as unknown as StreamEventEnvelope)
                    }
                })()
            }

            return terminalWrite
        },
    }
}

async function createNdjsonStreamResult(
    context: ChatExecutionContext & { resolvedModelSelection?: ResolvedChatExecutionContext['resolvedModelSelection'] },
    execute: (
        options: StreamExecutorOptions,
        executionContext: ChatExecutionContext & { resolvedModelSelection?: ResolvedChatExecutionContext['resolvedModelSelection'] }
    ) => Promise<void>,
    dependencies: ChatServiceDependencies = {}
): Promise<StreamResult> {
    let closed = false
    let heartbeatTimer: ReturnType<typeof setInterval> | null = null
    let writerRef: ChunkWriter | null = null
    let projector:
        | (Pick<StreamEventProjector, 'projectChunk'> & Partial<Pick<StreamEventProjector, 'projectChunks' | 'projectRuntimeEvent'>>)
        | undefined
    let coordinator:
        | (Pick<StreamExecutionCoordinator, 'startExecution'> & Partial<Pick<StreamExecutionCoordinator, 'getCancelRequestedAt'>>)
        | undefined
    let runtimeEventCircuit:
        | Pick<RuntimeEventCircuit, 'allocateSequence' | 'degradeRun' | 'getRunState' | 'registerRun' | 'removeRun'>
        | undefined
    let runtimeEventStore: Pick<RuntimeEventStore, 'appendEvent'> | undefined
    let completedMessageStore: Pick<CompletedAssistantMessageStore, 'finalize'> | undefined
    let streamRunService: Pick<StreamRunService, 'markReplayDegraded'> | undefined
    const getProjector = () => {
        projector ??= dependencies.streamEventProjector ?? new StreamEventProjector()

        return projector
    }

    const getCoordinator = () => {
        coordinator ??= dependencies.streamExecutionCoordinator ?? getSharedStreamExecutionCoordinator()

        return coordinator
    }
    const getRuntimeEventCircuit = () => {
        runtimeEventCircuit ??= dependencies.runtimeEventCircuit ?? getSharedRuntimeEventCircuit()

        return runtimeEventCircuit
    }
    const getRuntimeEventStore = () => {
        runtimeEventStore ??= dependencies.runtimeEventStore ?? new RedisStreamEventStore()

        return runtimeEventStore
    }
    const getStreamRunService = () => {
        streamRunService ??= dependencies.streamRunService ?? new StreamRunService()

        return streamRunService
    }
    const finishRedisRun: StreamRunService['finishRedisRun'] = input =>
        dependencies.streamRunService?.finishRedisRun?.(input) ?? new StreamRunService().finishRedisRun(input)

    const responseStream = new ReadableStream<Uint8Array>({
        start(controller) {
            const writer = createNdjsonChunkWriter(controller)
            writerRef = writer
            let projectionDrain: (() => Promise<void>) | undefined

            const isResponseClosed = () => closed || writer.isClosed()
            const isExecutionClosed = (
                executionContext: ChatExecutionContext & {
                    resolvedModelSelection?: ResolvedChatExecutionContext['resolvedModelSelection']
                } = context
            ) => Boolean(executionContext.signal?.aborted)

            const closeStream = () => {
                if (closed) {
                    return
                }

                closed = true
                if (heartbeatTimer) {
                    clearInterval(heartbeatTimer)
                    heartbeatTimer = null
                }
                writer.close()
            }

            heartbeatTimer = setInterval(() => {
                if (isResponseClosed()) {
                    closeStream()
                    return
                }

                try {
                    writer.writeHeartbeat()
                } catch {
                    closeStream()
                }
            }, STREAM_HEARTBEAT_INTERVAL_MS)

            const runWithContext = async (
                executionContext: ChatExecutionContext & {
                    resolvedModelSelection?: ResolvedChatExecutionContext['resolvedModelSelection']
                }
            ) => {
                const deferredCleanups: Array<() => void | Promise<void>> = []
                const runController = new AbortController()
                const onExecutionAbort = () => runController.abort(executionContext.signal?.reason)

                if (executionContext.signal?.aborted) {
                    onExecutionAbort()
                } else {
                    executionContext.signal?.addEventListener('abort', onExecutionAbort, { once: true })
                }

                const runExecutionContext = {
                    ...executionContext,
                    signal: runController.signal,
                }
                const writerOptions = createResumableWriteChunk({
                    context: runExecutionContext,
                    deferCleanup: cleanup => deferredCleanups.push(cleanup),
                    getCompletedMessageStore: () =>
                        (completedMessageStore ??= dependencies.completedMessageStore ?? new CompletedAssistantMessageStore()),
                    getProjector,
                    getRuntimeEventCircuit,
                    getRuntimeEventStore,
                    getStreamRunService,
                    finishRedisRun,
                    writer,
                })
                projectionDrain = writerOptions.drain

                try {
                    await execute(
                        {
                            deferCleanup: cleanup => deferredCleanups.push(cleanup),
                            isClosed: () => isExecutionClosed(runExecutionContext),
                            writeChunk: writerOptions.writeChunk,
                            writeTerminalChunk: writerOptions.writeTerminalChunk,
                        },
                        runExecutionContext
                    )
                } catch (streamError) {
                    const abortLikeError =
                        isAbortError(streamError) || runExecutionContext.signal?.aborted || isExecutionClosed(runExecutionContext)
                    const cancellationRequested =
                        abortLikeError &&
                        runExecutionContext.streamRecovery &&
                        typeof getCoordinator().getCancelRequestedAt === 'function' &&
                        Boolean(
                            await getCoordinator()
                                .getCancelRequestedAt(runExecutionContext.streamRecovery.runId)
                                .catch(() => null)
                        )

                    if (cancellationRequested) {
                        await writerOptions.writeTerminalChunk({ type: 'finish' }, 'cancelled', { explicitCancellation: true })
                        return
                    }

                    if (abortLikeError) {
                        if (runExecutionContext.signal?.aborted || isAbortError(streamError)) {
                            logChatCancellation('model stream aborted')
                        }
                        return
                    }

                    if (isInvalidSkillError(streamError)) {
                        const errorChunk: ChatStreamChunk = {
                            scope: 'request',
                            errorCode: 'INVALID_SKILL',
                            retryable: false,
                            message: streamError.message,
                            type: 'error',
                        }
                        await writerOptions.writeTerminalChunk(errorChunk, 'failed')
                        return
                    }

                    const normalizedRuntimeError = normalizeResumeStreamError(streamError, executionContext)

                    const runtimeErrorChunk: ChatStreamChunk = {
                        scope: 'runtime',
                        errorCode: normalizedRuntimeError.code,
                        retryable: normalizedRuntimeError.retryable,
                        message: normalizedRuntimeError.message,
                        stage: 'runtime',
                        type: 'error',
                    }
                    await writerOptions.writeTerminalChunk(runtimeErrorChunk, 'failed')
                } finally {
                    try {
                        await projectionDrain?.()

                        const projectionError = writerOptions.getProjectionError()

                        if (projectionError && !runExecutionContext.signal?.aborted) {
                            const projectionStoreError = findStreamEventStoreError(projectionError)
                            if (projectionStoreError) {
                                // 不记录 payload，避免把模型输出或运行时数据写入服务端日志。
                                // eslint-disable-next-line no-console
                                console.error('Resumable stream event projection failed:', { code: projectionStoreError.code })
                            }
                            await writerOptions.writeTerminalChunk(
                                createProjectionFailureChunk(projectionError, executionContext),
                                'failed'
                            )
                            await projectionDrain?.()
                        }
                    } catch (finalizationError) {
                        if (runExecutionContext.streamRecovery?.eventBackend === 'redis') {
                            // Redis Run 已由自己的终态写入器处理，避免将事件补写到 PG。
                            // eslint-disable-next-line no-console
                            console.error('Redis chat terminal projection failed.')
                        } else {
                            const envelope = await getProjector()
                                .projectChunk({
                                    chunk: {
                                        errorCode: 'RUNTIME_INVARIANT_FAILED',
                                        message: 'Chat stream failed unexpectedly.',
                                        retryable: false,
                                        scope: 'runtime',
                                        stage: 'runtime',
                                        type: 'error',
                                    },
                                    ownerSessionHash: runExecutionContext.streamRecovery!.ownerSessionHash,
                                    runId: runExecutionContext.streamRecovery!.runId,
                                    terminalState: 'failed',
                                })
                                .catch(() => {
                                    throw finalizationError
                                })

                            if (!writer.isClosed()) {
                                writer.writeEnvelope(envelope as unknown as StreamEventEnvelope)
                            }
                        }
                    } finally {
                        for (const cleanup of deferredCleanups.reverse()) {
                            try {
                                await cleanup()
                            } catch (cleanupError) {
                                // 清理是 run-owned 资源的兜底，单项失败不得阻止其余 timer、permit、listener 或 writer 收口。
                                // eslint-disable-next-line no-console
                                console.error('Deferred stream cleanup failed:', cleanupError)
                            }
                        }

                        closeStream()
                        executionContext.signal?.removeEventListener('abort', onExecutionAbort)
                    }
                }
            }

            const run = async () => {
                await getCoordinator().startExecution({
                    execute: async execution => {
                        await runWithContext({
                            ...context,
                            signal: execution.signal,
                        })
                    },
                    ownerSessionHash: context.streamRecovery!.ownerSessionHash,
                    requestSignal: context.streamRecovery.requestSignal,
                    runId: context.streamRecovery!.runId,
                })
            }

            void run().catch(async error => {
                if (isAbortError(error) || context.signal?.aborted) {
                    closeStream()
                    return
                }

                if (error instanceof StreamExecutionCoordinatorError) {
                    // 第二个 executor 或已经结束的 run 不应覆盖现有终态。
                    closeStream()
                    return
                }

                // eslint-disable-next-line no-console
                console.error('Chat stream failed:', error)
                const terminalErrorChunk: ChatStreamChunk = {
                    scope: 'runtime',
                    errorCode: 'RUNTIME_INVARIANT_FAILED',
                    retryable: false,
                    message: 'Chat stream failed unexpectedly.',
                    stage: 'runtime',
                    type: 'error',
                }

                try {
                    if (context.streamRecovery?.eventBackend === 'redis') {
                        const { ownerSessionHash, runId } = context.streamRecovery
                        await finishRedisRun({
                            failureCode: 'RUNTIME_INVARIANT_FAILED',
                            ownerSessionHash,
                            publicFailureMessage: 'Chat stream failed unexpectedly.',
                            replayDegraded: true,
                            runId,
                            status: 'failed',
                            terminalSequence: 1,
                        }).catch(() => undefined)
                        if (!isResponseClosed()) {
                            const event = new StreamEventProjector().projectRuntimeEvent({
                                chunk: terminalErrorChunk,
                                runId,
                                sequence: 1,
                                terminalState: 'failed',
                            })
                            writer.writeEnvelope(event as unknown as StreamEventEnvelope)
                        }
                        closeStream()
                        return
                    }
                    const envelope = await getProjector().projectChunk({
                        chunk: terminalErrorChunk,
                        ownerSessionHash: context.streamRecovery!.ownerSessionHash,
                        runId: context.streamRecovery!.runId,
                        terminalState: 'failed',
                    })

                    if (!isResponseClosed()) {
                        writer.writeEnvelope(envelope as unknown as StreamEventEnvelope)
                    }
                } catch (projectionError) {
                    // eslint-disable-next-line no-console
                    console.error('Resumable stream outer failure projection failed:', projectionError)
                }
                closeStream()
            })
        },
        cancel() {
            logChatCancellation('response stream consumer cancelled')
            closed = true
            if (heartbeatTimer) {
                clearInterval(heartbeatTimer)
                heartbeatTimer = null
            }
            writerRef?.close()
        },
    })

    const headers: Record<string, string> = {
        'Content-Type': 'application/x-ndjson; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        'X-Accel-Buffering': 'no',
    }

    if (context.setCookie) {
        headers['Set-Cookie'] = context.setCookie
    }

    return {
        body: responseStream,
        headers,
    }
}

function findStreamEventStoreError(error: unknown): StreamEventStoreError | undefined {
    if (error instanceof StreamEventStoreError) {
        return error
    }

    if (error && typeof error === 'object' && 'cause' in error) {
        const cause = (error as { cause?: unknown }).cause
        return cause instanceof StreamEventStoreError ? cause : undefined
    }

    return undefined
}

async function createChatStreamResult(
    request: ChatRequest,
    context: ResolvedChatExecutionContext,
    dependencies: ChatServiceDependencies
): Promise<StreamResult> {
    const commandName = request.composer?.command?.name
    const executionContext =
        context.resolvedModelSelection.routeType === 'chat' && commandName !== 'tasklist' && commandName !== 'delivery-chain'
            ? {
                  ...context,
                  validatedConversationId: context.validatedConversationId ?? request.conversationId,
                  preFinalizationDeadlineAtMs: Date.now() + GENERAL_REACT_PRE_FINALIZATION_DEADLINE_MS,
              }
            : context

    return createNdjsonStreamResult(
        executionContext,
        async ({ deferCleanup, isClosed, writeChunk, writeTerminalChunk }, executionContext) => {
            const orchestrator = new ChatOrchestrator({
                context: executionContext as ResolvedChatExecutionContext,
                deferCleanup,
                isClosed,
                request,
                writeChunk,
                writeTerminalChunk,
            })

            await orchestrator.run()
        },
        dependencies
    )
}

async function createImageGenerationStreamResult(
    input: ImageGenerationStreamInput,
    context: ChatExecutionContext,
    dependencies: ChatServiceDependencies
): Promise<StreamResult> {
    return createNdjsonStreamResult(
        context,
        async ({ isClosed, writeChunk }, executionContext) => {
            const lifecycle = new StreamLifecycle({
                context: executionContext,
                isClosed,
                writeChunk,
            })

            lifecycle.emitStartOnce(input.assistantMessageId)
            const coordinator =
                dependencies.imageGenerationRunCoordinator ??
                new ImageGenerationRunCoordinator({
                    planningModel: createImagePlanningModel(),
                })
            await coordinator.run({
                rawDescription: input.rawDescription,
                runId: input.runId,
                signal: executionContext.signal,
                writeChunk,
            })
        },
        dependencies
    )
}

async function createResumeAgentRunStreamResult(
    input: ResumeAgentRunStreamInput,
    context: ResolvedChatExecutionContext,
    dependencies: ChatServiceDependencies
): Promise<StreamResult> {
    return createNdjsonStreamResult(
        context,
        async ({ isClosed, writeChunk }, executionContext) => {
            const lifecycle = new StreamLifecycle({
                context: executionContext,
                isClosed,
                writeChunk,
            })

            if (!executionContext.sessionId) {
                throw new Error('Tasklist Agent resume requires an owned chat session.')
            }

            const agentRunResult = await resumeVersionPlanTasklistAgentRun({
                agentRunService: input.agentRunService,
                context: executionContext as ResolvedChatExecutionContext,
                decision: input.decision,
                interruptId: input.interruptId,
                models: input.models,
                preparedResume: input.preparedResume,
                runId: input.runId,
                runtimeConfig: input.runtimeConfig,
                sessionId: executionContext.sessionId,
                userGoal: input.userGoal,
                writeChunk,
            })

            if (agentRunResult.graphResult.status !== 'interrupted') {
                lifecycle.emitFinishIfOpen()
            }
        },
        dependencies
    )
}

async function createRejectAgentRunStreamResult(
    input: RejectAgentRunStreamInput,
    context: ChatExecutionContext,
    dependencies: ChatServiceDependencies
): Promise<StreamResult> {
    return createNdjsonStreamResult(
        context,
        async ({ isClosed, writeChunk, writeTerminalChunk }, executionContext) => {
            const lifecycle = new StreamLifecycle({
                context: executionContext,
                isClosed,
                writeChunk,
            })

            writeChunk({
                agentName: VERSION_PLAN_TASKLIST_AGENT_NAME,
                assistantMessageId: input.assistantMessageId,
                interruptId: input.interruptId,
                runId: input.runId,
                threadId: input.threadId,
                type: 'agent-resume',
            })
            writeStaticTextPart(writeChunk, input.summary)
            if (writeTerminalChunk) {
                await writeTerminalChunk({ type: 'finish' }, 'rejected')
            } else {
                lifecycle.emitFinishIfOpen()
            }
        },
        dependencies
    )
}

export function createChatService(dependencies: ChatServiceDependencies = {}) {
    return {
        async streamImage(input: ImageGenerationStreamInput, context: ChatExecutionContext) {
            const streamResult = await createImageGenerationStreamResult(input, context, dependencies)

            return new Response(streamResult.body, {
                headers: streamResult.headers,
            })
        },
        async rejectAgentRun(input: RejectAgentRunStreamInput, context: ChatExecutionContext) {
            const streamResult = await createRejectAgentRunStreamResult(input, context, dependencies)

            return new Response(streamResult.body, {
                headers: streamResult.headers,
            })
        },
        async resumeAgentRun(input: ResumeAgentRunStreamInput, context: ResolvedChatExecutionContext) {
            const streamResult = await createResumeAgentRunStreamResult(input, context, dependencies)

            return new Response(streamResult.body, {
                headers: streamResult.headers,
            })
        },
        async streamChat(request: ChatRequest, context: ResolvedChatExecutionContext) {
            const streamResult = await createChatStreamResult(request, context, dependencies)

            return new Response(streamResult.body, {
                headers: streamResult.headers,
            })
        },
    }
}
