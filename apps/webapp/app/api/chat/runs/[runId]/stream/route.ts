import type { StreamEventEnvelope } from '@ai-mind/stream-core/protocol'
import { createNdjsonChunkWriter } from '@ai-mind/stream-core/web'
import type { NextRequest } from 'next/server'

import { createAgentRunOwnerSessionHash } from '@/lib/ai/agent-runs'
import { resolveSessionId } from '@/lib/ai/rate-limit'
import { createSafeStreamDiagnostics, RESUMABLE_STREAM_ACCEPT, type StreamEventEnvelopeDto } from '@/lib/ai/stream-recovery/contracts'
import { RedisStreamEventStore } from '@/lib/ai/stream-recovery/redis-stream-event-store'
import {
    getSharedRuntimeEventCircuit,
    maxRuntimeEventBytesPerRun,
    type ReplayRuntimeEventsResult,
} from '@/lib/ai/stream-recovery/runtime-event-store'
import type { StreamRunRecord } from '@/lib/ai/stream-recovery/stream-event-store'
import { StreamEventStore, StreamEventStoreError } from '@/lib/ai/stream-recovery/stream-event-store'
import { getSharedStreamExecutionCoordinator } from '@/lib/ai/stream-recovery/stream-execution-coordinator'
import { StreamRunService, StreamRunServiceError } from '@/lib/ai/stream-recovery/stream-run-service'

export const runtime = 'nodejs'

const streamProtocolHeader = 'ai-mind-resumable-v1'
const streamRecoveryHeartbeatIntervalMs = 15_000
const streamRecoveryPollIntervalMs = 500
const terminalRunStatuses = new Set(['completed', 'failed', 'cancelled', 'rejected', 'version_mismatch'])
let streamRunService: StreamRunService | undefined
let streamEventStore: StreamEventStore | undefined
let redisStreamEventStore: RedisStreamEventStore | undefined

function getStreamRunService() {
    streamRunService ??= new StreamRunService()

    return streamRunService
}

function getStreamEventStore() {
    streamEventStore ??= new StreamEventStore()

    return streamEventStore
}

function createStreamHeaders(setCookie?: string) {
    const headers: Record<string, string> = {
        'Cache-Control': 'no-cache, no-transform',
        'Content-Type': RESUMABLE_STREAM_ACCEPT,
        'X-Accel-Buffering': 'no',
        'X-Stream-Protocol': streamProtocolHeader,
    }

    if (setCookie) {
        headers['Set-Cookie'] = setCookie
    }

    return headers
}

function parseCursor(request: NextRequest): { after: number } | Response {
    const url = new URL(request.url)
    const queryAfter = url.searchParams.get('after')?.trim()
    const headerAfter = request.headers.get('Last-Event-ID')?.trim()

    if (queryAfter && headerAfter && queryAfter !== headerAfter) {
        return Response.json(
            {
                code: 'INVALID_CURSOR',
                diagnostics: createSafeStreamDiagnostics({
                    errorCode: 'INVALID_CURSOR',
                    retryable: false,
                }),
                error: 'Last-Event-ID and after cursor must match when both are provided.',
            },
            { status: 400 }
        )
    }

    const rawAfter = headerAfter || queryAfter || '0'
    const after = Number(rawAfter)

    if (!Number.isSafeInteger(after) || after < 0) {
        return Response.json(
            {
                code: 'INVALID_CURSOR',
                diagnostics: createSafeStreamDiagnostics({
                    errorCode: 'INVALID_CURSOR',
                    retryable: false,
                }),
                error: 'Stream cursor must be a non-negative integer sequence.',
            },
            { status: 400 }
        )
    }

    return { after }
}

function mapRecoveryError(
    error: StreamEventStoreError | StreamRunServiceError,
    finalState?: Awaited<ReturnType<StreamRunService['getSafeFinalState']>>
) {
    if (error.code === 'STREAM_RUN_FORBIDDEN') {
        return Response.json(
            {
                code: 'STREAM_RUN_FORBIDDEN',
                diagnostics: createSafeStreamDiagnostics({
                    errorCode: 'STREAM_RUN_FORBIDDEN',
                    retryable: false,
                }),
                error: 'Stream run was not found for the current browser session.',
            },
            { status: 403 }
        )
    }

    if (error.code === 'STREAM_RUN_NOT_FOUND') {
        return Response.json(
            {
                code: 'STREAM_RUN_NOT_FOUND',
                diagnostics: createSafeStreamDiagnostics({
                    errorCode: 'STREAM_RUN_NOT_FOUND',
                    retryable: false,
                }),
                error: 'Stream run was not found.',
            },
            { status: 404 }
        )
    }

    if (error.code === 'CURSOR_AHEAD') {
        return Response.json(
            {
                canRestart: false,
                canRetrieveFinalState: finalState?.canRetrieveFinalState ?? false,
                code: 'CURSOR_AHEAD',
                diagnostics: createSafeStreamDiagnostics({
                    errorCode: 'CURSOR_AHEAD',
                    retryable: false,
                    runId: finalState?.runId,
                    status: finalState?.status,
                }),
                error: error.message,
                runId: finalState?.runId,
                runStatus: finalState?.status,
            },
            { status: 409 }
        )
    }

    if (error.code === 'CURSOR_EXPIRED') {
        return Response.json(
            {
                canRestart: finalState?.canRestart ?? true,
                canRetrieveFinalState: finalState?.canRetrieveFinalState ?? false,
                code: 'CURSOR_EXPIRED',
                diagnostics: createSafeStreamDiagnostics({
                    errorCode: 'CURSOR_EXPIRED',
                    sequence: error instanceof StreamEventStoreError ? error.earliestRetainedSequence : undefined,
                    retryable: false,
                    runId: finalState?.runId,
                    status: finalState?.status,
                }),
                error: error.message,
                earliestRetainedSequence: error instanceof StreamEventStoreError ? error.earliestRetainedSequence : undefined,
                finalState: finalState?.finalState,
                lastSequence: finalState?.lastSequence,
                publicFailureMessage: finalState?.publicFailureMessage,
                recoveryUnavailable: true,
                runId: finalState?.runId,
                runStatus: finalState?.status,
                terminalSequence: finalState?.terminalSequence,
            },
            { status: 410 }
        )
    }

    return Response.json(
        {
            code: error.code,
            diagnostics: createSafeStreamDiagnostics({
                retryable: false,
            }),
            error: error.message,
        },
        { status: 400 }
    )
}

function isTerminalRun(run: Pick<StreamRunRecord, 'status' | 'terminalSequence'>) {
    return run.terminalSequence != null || terminalRunStatuses.has(run.status)
}

type ReplayBatch = {
    events: StreamEventEnvelopeDto[]
    done: boolean
}

function createLiveReplayStream(input: {
    after: number
    initialReplay: ReplayBatch
    readMore: (after: number) => Promise<ReplayBatch>
    onPollFailure?: () => Promise<void>
}): ReadableStream<Uint8Array> {
    let closeRef: (() => void) | undefined

    return new ReadableStream<Uint8Array>({
        async start(controller) {
            const writer = createNdjsonChunkWriter(controller)
            let closed = false
            let polling = false
            let lastSequence = input.after
            let heartbeatTimer: ReturnType<typeof setInterval> | null = null
            let pollTimer: ReturnType<typeof setInterval> | null = null

            const close = () => {
                if (closed) {
                    return
                }

                closed = true
                if (heartbeatTimer) {
                    clearInterval(heartbeatTimer)
                    heartbeatTimer = null
                }
                if (pollTimer) {
                    clearInterval(pollTimer)
                    pollTimer = null
                }
                writer.close()
            }
            const fail = (error: unknown) => {
                if (closed) {
                    return
                }

                closed = true
                if (heartbeatTimer) {
                    clearInterval(heartbeatTimer)
                    heartbeatTimer = null
                }
                if (pollTimer) {
                    clearInterval(pollTimer)
                    pollTimer = null
                }
                controller.error(error)
            }

            closeRef = close

            const writeEvents = (events: StreamEventEnvelopeDto[]) => {
                for (const event of events) {
                    if (closed) {
                        return
                    }

                    writer.writeEnvelope(event as unknown as StreamEventEnvelope)
                    lastSequence = event.sequence

                    if (event.terminal === true) {
                        close()
                        return
                    }
                }
            }

            const poll = async () => {
                if (closed || polling) {
                    return
                }

                polling = true
                try {
                    const replay = await input.readMore(lastSequence)

                    writeEvents(replay.events)
                    if (replay.done) {
                        close()
                    }
                } catch (error) {
                    if (input.onPollFailure) {
                        close()
                        void input.onPollFailure()
                    } else {
                        fail(error)
                    }
                } finally {
                    polling = false
                }
            }

            writeEvents(input.initialReplay.events)
            if (closed || input.initialReplay.done) {
                close()
                return
            }

            heartbeatTimer = setInterval(() => {
                if (closed) {
                    close()
                    return
                }

                try {
                    writer.writeHeartbeat()
                } catch {
                    close()
                }
            }, streamRecoveryHeartbeatIntervalMs)
            pollTimer = setInterval(() => {
                void poll()
            }, streamRecoveryPollIntervalMs)
        },
        cancel() {
            closeRef?.()
        },
    })
}

async function createRedisReplayResponse(input: { after: number; run: StreamRunRecord; ownerSessionHash: string; setCookie?: string }) {
    const { after, run, ownerSessionHash, setCookie } = input
    const runId = run.id
    const circuit = getSharedRuntimeEventCircuit()
    const coordinator = getSharedStreamExecutionCoordinator()
    const markDegraded = async () => {
        if (circuit.degradeRun(runId)) {
            // 持有 Run 的写侧会持久化降级，恢复侧只处理本进程不再持有的 Run。
            return
        }
        await getStreamRunService()
            .markReplayDegraded({ ownerSessionHash, runId })
            .catch(() => undefined)
    }
    const isDegraded = () => run.replayState === 'degraded' || circuit.getRunState(runId) === 'degraded'
    const readReplay = async (cursor: number): Promise<ReplayRuntimeEventsResult> => {
        if (isDegraded()) {
            return { status: 'unavailable' }
        }

        redisStreamEventStore ??= new RedisStreamEventStore()
        const replay = await redisStreamEventStore.replayEvents({ after: cursor, runId })
        if (isDegraded()) {
            return { status: 'unavailable' }
        }
        if (replay.status === 'available') {
            let terminalRun = run
            if (replay.terminal?.terminalState === 'completed' && !isTerminalRun(run)) {
                terminalRun = await getStreamRunService().validateCursor({ after: cursor, ownerSessionHash, runId })
                if (terminalRun.status !== 'completed' || terminalRun.replayState === 'degraded' || isDegraded()) {
                    return { status: 'unavailable' }
                }
            }
            if (
                replay.terminal
                    ? isTerminalRun(terminalRun) &&
                      (replay.terminal.sequence !== terminalRun.terminalSequence || replay.terminal.terminalState !== terminalRun.status)
                    : !coordinator.isExecutionActive(runId)
            ) {
                return { status: 'unavailable' }
            }
        }
        if (replay.status === 'expired' && replay.reason === 'missing' && !isTerminalRun(run)) {
            // 重连可能早于模型的第一个事件，此时游标为 0 且 Run 仍在执行。
            return cursor === 0 && coordinator.isExecutionActive(runId)
                ? { status: 'available', events: [], payloadBytes: 0 }
                : { status: 'unavailable' }
        }
        return replay
    }

    const initialReplay = await readReplay(after)
    if (initialReplay.status === 'cursor_ahead') {
        return mapRecoveryError(new StreamRunServiceError('CURSOR_AHEAD', 'Stream cursor is ahead of the retained events.'), {
            canRestart: false,
            canRetrieveFinalState: false,
            lastSequence: initialReplay.lastSequence,
            runId,
            status: run.status,
            terminalSequence: run.terminalSequence,
        })
    }

    if (initialReplay.status !== 'available') {
        if (initialReplay.status === 'unavailable' && !isDegraded()) {
            await markDegraded()
        }
        const finalState = await getStreamRunService().getSafeFinalState({ ownerSessionHash, runId })
        if (finalState.finalState || (initialReplay.status === 'expired' && (initialReplay.reason === 'trimmed' || isTerminalRun(run)))) {
            return mapRecoveryError(
                new StreamEventStoreError('CURSOR_EXPIRED', 'The requested stream events are no longer available.', {
                    earliestRetainedSequence: initialReplay.status === 'expired' ? initialReplay.earliestRetainedSequence : undefined,
                }),
                finalState
            )
        }

        return Response.json(
            {
                code: 'STREAM_SERVICE_UNAVAILABLE',
                diagnostics: createSafeStreamDiagnostics({
                    errorCode: 'RECOVERY_UNAVAILABLE',
                    retryable: false,
                    runId,
                    status: finalState.status,
                }),
                error: 'The interrupted answer cannot be resumed right now.',
                recoveryUnavailable: true,
                runId,
                runStatus: finalState.status,
            },
            { status: 503 }
        )
    }

    let replayBytes = initialReplay.payloadBytes
    const body = createLiveReplayStream({
        after,
        initialReplay: { events: initialReplay.events, done: Boolean(initialReplay.terminal) },
        readMore: async cursor => {
            const replay = await readReplay(cursor)
            if (replay.status !== 'available' || (replayBytes += replay.payloadBytes) > maxRuntimeEventBytesPerRun) {
                throw new Error('Redis replay became unavailable.')
            }
            return { events: replay.events, done: Boolean(replay.terminal) }
        },
        onPollFailure: markDegraded,
    })
    return new Response(body, { headers: createStreamHeaders(setCookie) })
}

export async function GET(request: NextRequest, context: { params: { runId: string } | Promise<{ runId: string }> }) {
    let ownerSessionHash: string | undefined
    let runIdForFinalState: string | undefined

    try {
        const params = await context.params
        const runId = params.runId
        runIdForFinalState = runId
        const cursor = parseCursor(request)

        if (cursor instanceof Response) {
            return cursor
        }

        const { sessionId, setCookie } = resolveSessionId(request.cookies)
        const owner = createAgentRunOwnerSessionHash(sessionId)
        ownerSessionHash = owner
        const run = await getStreamRunService().validateCursor({
            after: cursor.after,
            ownerSessionHash,
            protocolVersion: 1,
            runId,
        })
        if (run.eventBackend === 'redis') {
            return await createRedisReplayResponse({ after: cursor.after, run, ownerSessionHash, setCookie })
        }
        const initialReplay = await getStreamEventStore().replayEvents({
            after: cursor.after,
            ownerSessionHash,
            runId,
        })
        const body = createLiveReplayStream({
            after: cursor.after,
            initialReplay: { events: initialReplay.events, done: isTerminalRun(initialReplay.run) },
            readMore: async after => {
                const replay = await getStreamEventStore().replayEvents({ after, ownerSessionHash: owner, runId })
                return { events: replay.events, done: replay.events.length === 0 && isTerminalRun(replay.run) }
            },
        })

        return new Response(body, {
            headers: createStreamHeaders(setCookie),
        })
    } catch (error) {
        if (error instanceof StreamRunServiceError || error instanceof StreamEventStoreError) {
            const finalState =
                ownerSessionHash && runIdForFinalState && (error.code === 'CURSOR_EXPIRED' || error.code === 'CURSOR_AHEAD')
                    ? await getStreamRunService()
                          .getSafeFinalState({
                              ownerSessionHash,
                              runId: runIdForFinalState,
                          })
                          .catch(() => undefined)
                    : undefined

            return mapRecoveryError(error, finalState)
        }

        // eslint-disable-next-line no-console
        console.error('Stream recovery GET failed:', error)

        return Response.json(
            {
                code: 'STREAM_SERVICE_UNAVAILABLE',
                diagnostics: createSafeStreamDiagnostics({
                    errorCode: 'STREAM_SERVICE_UNAVAILABLE',
                    retryable: true,
                    runId: runIdForFinalState,
                }),
                error: 'Stream recovery service is temporarily unavailable.',
            },
            { status: 503 }
        )
    }
}
