import { createHash } from 'node:crypto'

import { type NextRequest } from 'next/server'
import { ZodError } from 'zod'

import { createAgentRunOwnerSessionHash } from '@/lib/ai/agent-runs'
import { chatRequestSchema, parseImageCommand } from '@/lib/ai/chat-schema'
import { createChatService } from '@/lib/ai/chat-service'
import { isAbortError, isInvalidSkillError } from '@/lib/ai/error-utils'
import { ModelSelectionError, resolveModelSelection } from '@/lib/ai/model-provider/catalog/resolve-model-selection'
import { resolveRouteType } from '@/lib/ai/model-provider/resolve-route-type'
import { InputLengthExceededError, validateInputLength } from '@/lib/ai/model-provider/validate-input-length'
import { getRateLimitConfig, type RateLimitReceipt, RedisRateLimitStore, resolveClientIp, resolveSessionId } from '@/lib/ai/rate-limit'
import { conversationRegistryService } from '@/lib/ai/runtime/chat-memory'
import { ImageGenerationAdmission, ImageGenerationAdmissionError } from '@/lib/ai/runtime/image-generation-agent/image-generation-admission'
import {
    ImageGenerationRunRepository,
    ImageGenerationRunRepositoryError,
} from '@/lib/ai/runtime/image-generation-agent/image-generation-run-repository'
import { normalizeKnownRuntimeError } from '@/lib/ai/runtime/stream-errors'
import { validateExplicitSkillForRequest } from '@/lib/ai/skills/router'
import { createSafeStreamDiagnostics, RESUMABLE_STREAM_ACCEPT } from '@/lib/ai/stream-recovery/contracts'
import { StreamEventProjector } from '@/lib/ai/stream-recovery/stream-event-projector'
import { StreamRunService, StreamRunServiceError } from '@/lib/ai/stream-recovery/stream-run-service'
import type { ChatRequest, ChatRequestInput } from '@/lib/ai/types/chat'

export const runtime = 'nodejs'

const chatService = createChatService()
let streamRunService: StreamRunService | undefined
let streamEventProjector: StreamEventProjector | undefined

const rateLimitConfig = getRateLimitConfig()
const rateLimitStore = new RedisRateLimitStore(rateLimitConfig)
const streamProtocolHeader = 'ai-mind-resumable-v1'
const imageGenerationLeaseMs = 5 * 60 * 1000

function getStreamRunService() {
    streamRunService ??= new StreamRunService()

    return streamRunService
}

function getStreamEventProjector() {
    streamEventProjector ??= new StreamEventProjector()

    return streamEventProjector
}

function getMessagesForInputLengthValidation(payload: Pick<ChatRequestInput, 'messages'>) {
    // Server-authoritative runtime 只消费当前 user turn；历史上下文由后端 ThreadState 或受控 Agent/Workflow 自己提供。
    // 前端历史 payload 只用于 UI 兼容，不应该反过来阻断有效的当前请求。
    for (let index = payload.messages.length - 1; index >= 0; index -= 1) {
        const message = payload.messages[index]

        if (message.role === 'user') {
            return [message]
        }
    }

    return payload.messages
}

function isDraftCreateRequest(payload: ChatRequestInput): payload is Extract<ChatRequestInput, { createConversation: true }> {
    return 'createConversation' in payload && payload.createConversation === true
}

function buildRateLimitedErrorMessage(routeType: ReturnType<typeof resolveRouteType>, limitKey: 'ip' | 'session', limitValue: number) {
    if (routeType === 'image') {
        return limitKey === 'session' ? `今日生图次数已用完（${limitValue} 次）。` : `当前网络今日生图请求已达到上限（${limitValue} 次）。`
    }

    const routeLabel = routeType === 'tasklist' ? '任务清单' : routeType === 'delivery-chain' ? '交付链路' : '聊天'
    const limitScopeLabel = limitKey === 'session' ? '当前会话' : '当前 IP'

    return `${routeLabel}请求已达到${limitScopeLabel}的当日上限（${limitValue} 次）。`
}

function createResumableDiagnostics(input: Parameters<typeof createSafeStreamDiagnostics>[0]) {
    return { diagnostics: createSafeStreamDiagnostics(input) }
}

function resolveStreamRunKind(
    routeType: ReturnType<typeof resolveRouteType>
): 'image_generation' | 'delivery_chain' | 'tasklist_agent' | 'chat' {
    if (routeType === 'image') {
        return 'image_generation'
    }

    if (routeType === 'delivery-chain') {
        return 'delivery_chain'
    }

    if (routeType === 'tasklist') {
        return 'tasklist_agent'
    }

    return 'chat'
}

function createResumableDraftConversationId(ownerSessionHash: string, idempotencyKey: string): string {
    const digest = createHash('sha256').update(`${ownerSessionHash}:${idempotencyKey}`).digest('hex')

    return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-4${digest.slice(13, 16)}-8${digest.slice(17, 20)}-${digest.slice(20, 32)}`
}

export async function POST(request: NextRequest) {
    try {
        const json = await request.json()
        const payload = chatRequestSchema.parse(json) as ChatRequestInput
        const inputMessages = getMessagesForInputLengthValidation(payload)
        const userText =
            inputMessages[0]?.parts
                .map(part => ('text' in part ? part.text : ''))
                .join('\n')
                .trim() ?? ''
        const imageCommand = parseImageCommand({ composer: payload.composer, text: userText })

        if (imageCommand.kind === 'rejected') {
            const unsupported = imageCommand.reason === 'unsupported'
            return Response.json(
                {
                    code: unsupported ? 'IMAGE_CAPABILITY_UNSUPPORTED' : 'IMAGE_REQUEST_INVALID',
                    diagnostics: createSafeStreamDiagnostics({
                        errorCode: unsupported ? 'IMAGE_CAPABILITY_UNSUPPORTED' : 'IMAGE_REQUEST_INVALID',
                        retryable: false,
                    }),
                    error: unsupported
                        ? '此版本仅支持单张文生图；请移除编辑、参考图或多图要求后重新提交。'
                        : '请在 /image 后提供 1 到 2000 个字符的图像描述。',
                },
                { status: 400 }
            )
        }

        validateExplicitSkillForRequest(payload)

        const routeType = imageCommand.kind === 'accepted' ? 'image' : resolveRouteType(payload)
        const resolvedModelSelection = resolveModelSelection({
            modelId: payload.options?.modelId,
            requireToolCalling: routeType === 'chat',
            routeType,
        })

        if (imageCommand.kind !== 'accepted') {
            validateInputLength(inputMessages)
        }

        const clientIp = resolveClientIp(request)
        const { sessionId, setCookie } = resolveSessionId(request.cookies)
        const idempotencyKey = request.headers.get('Idempotency-Key')?.trim()

        if (!idempotencyKey) {
            return Response.json(
                {
                    code: 'INVALID_CHAT_REQUEST',
                    diagnostics: createSafeStreamDiagnostics({
                        errorCode: 'INVALID_CHAT_REQUEST',
                        retryable: false,
                    }),
                    error: 'Idempotency-Key is required for chat stream requests.',
                },
                { status: 400 }
            )
        }

        const ownerSessionHash = createAgentRunOwnerSessionHash(sessionId)
        const draftConversationId = createResumableDraftConversationId(ownerSessionHash, idempotencyKey)

        if (!isDraftCreateRequest(payload)) {
            const ownedConversation = await conversationRegistryService.getConversation(sessionId, payload.conversationId)

            if (!ownedConversation) {
                return Response.json(
                    {
                        code: 'CONVERSATION_NOT_FOUND',
                        error: 'Conversation was not found in the current browser session registry.',
                    },
                    { status: 404 }
                )
            }
        }

        let validatedConversationId: string

        if (isDraftCreateRequest(payload) && draftConversationId) {
            validatedConversationId = draftConversationId
        } else if (isDraftCreateRequest(payload)) {
            const registry = await conversationRegistryService.createConversation(sessionId, {
                hasMessages: true,
                now: new Date().toISOString(),
                userText,
            })
            validatedConversationId = registry.selectedConversationId ?? registry.conversations[0]?.id ?? ''
        } else {
            validatedConversationId = payload.conversationId
        }

        if (!validatedConversationId.trim()) {
            throw new Error('Persisted conversation promotion did not return a valid conversationId.')
        }

        const normalizedPayload: ChatRequest = {
            composer: payload.composer,
            conversationId: validatedConversationId,
            messages: payload.messages,
            options: payload.options,
        }

        const streamService = getStreamRunService()
        let hasReusableRequest =
            typeof streamService.hasReusableRequest === 'function' &&
            (await streamService.hasReusableRequest({
                idempotencyKey,
                ownerSessionHash,
            }))

        let quotaReceipt: RateLimitReceipt | undefined
        if (!hasReusableRequest && routeType !== 'image') {
            const rateLimitResult = await rateLimitStore.checkAndIncrement({
                admissionId: JSON.stringify([ownerSessionHash, idempotencyKey]),
                ip: clientIp,
                routeType,
                sessionId,
            })

            if (!rateLimitResult.allowed) {
                if (rateLimitResult.status === 'denied') {
                    return Response.json(
                        {
                            error: buildRateLimitedErrorMessage(routeType, rateLimitResult.limitKey, rateLimitResult.limitValue),
                            code: 'MODEL_PROVIDER_RATE_LIMITED',
                            limitKey: rateLimitResult.limitKey,
                        },
                        { status: 429 }
                    )
                }
                // 并发重复请求只可读取已经存在的 Run，不接管原扣减者的执行权。
                hasReusableRequest =
                    rateLimitResult.status === 'duplicate' && (await streamService.hasReusableRequest({ idempotencyKey, ownerSessionHash }))
                if (!hasReusableRequest) {
                    return Response.json({ code: 'RATE_LIMIT_UNAVAILABLE', error: '请求配额暂时无法确认，请稍后重试。' }, { status: 503 })
                }
            } else if (rateLimitResult.status === 'admitted') {
                quotaReceipt = rateLimitResult.receipt
            }
        }

        const runInput = {
            idempotencyKey,
            kind: resolveStreamRunKind(routeType),
            ownerSessionHash,
            request: normalizedPayload,
        }
        // duplicate 配额只能读取既有请求，不能因过期/删除竞争创建新 Run。
        const streamRunResult = await (
            hasReusableRequest ? streamService.replayExistingRequest(runInput) : streamService.createOrReuseRun(runInput)
        ).catch(async error => {
            // 仅明确拒绝、没有受理任务的路径退还。连接失败等未知提交结果保留扣减。
            if (quotaReceipt && error instanceof StreamRunServiceError) await rateLimitStore.rollback(quotaReceipt)
            throw error
        })
        if (!streamRunResult) {
            return Response.json({ code: 'RATE_LIMIT_UNAVAILABLE', error: '原请求暂不可恢复，请稍后重试。' }, { status: 503 })
        }

        if (streamRunResult.type === 'replay') {
            if (quotaReceipt) await rateLimitStore.rollback(quotaReceipt)
            return Response.json(streamRunResult.descriptor, {
                headers: {
                    'X-AI-Mind-Conversation-Id': validatedConversationId,
                    'X-Run-Id': streamRunResult.descriptor.runId,
                    'X-Stream-Protocol': streamProtocolHeader,
                },
            })
        }

        if (imageCommand.kind === 'accepted') {
            try {
                await new ImageGenerationAdmission(new ImageGenerationRunRepository(), rateLimitStore).admit({
                    activeLeaseExpiresAt: new Date(Date.now() + imageGenerationLeaseMs),
                    assistantMessageId: `image-assistant-${streamRunResult.run.id}`,
                    conversationId: validatedConversationId,
                    ownerSessionHash,
                    ip: clientIp,
                    sessionId,
                    signal: request.signal,
                    streamRunId: streamRunResult.run.id,
                })
            } catch (error) {
                if (
                    error instanceof ImageGenerationAdmissionError ||
                    (error instanceof ImageGenerationRunRepositoryError && error.code === 'IMAGE_GENERATION_ALREADY_ACTIVE')
                ) {
                    const message =
                        error instanceof ImageGenerationAdmissionError
                            ? error.message
                            : '当前会话已有图像生成任务，请先停止原任务或等待其结束。'
                    await getStreamEventProjector().projectLifecycle({
                        code: error.code,
                        message,
                        ownerSessionHash,
                        runId: streamRunResult.run.id,
                        status: 'failed',
                    })

                    return Response.json(
                        {
                            code: error.code,
                            diagnostics: createSafeStreamDiagnostics({
                                errorCode:
                                    error instanceof ImageGenerationAdmissionError
                                        ? 'STREAM_SERVICE_UNAVAILABLE'
                                        : 'IMAGE_GENERATION_ALREADY_ACTIVE',
                                retryable: false,
                                runId: streamRunResult.run.id,
                            }),
                            error: message,
                            ...(error instanceof ImageGenerationAdmissionError && error.limitKey ? { limitKey: error.limitKey } : {}),
                        },
                        { status: error instanceof ImageGenerationAdmissionError ? error.status : 409 }
                    )
                }

                // 受理前尚无 coordinator 接管，取消和意外异常也必须结束父 Run。
                await getStreamEventProjector().projectLifecycle({
                    code: isAbortError(error) ? 'REQUEST_ABORTED' : 'IMAGE_GENERATION_NOT_ADMITTED',
                    message: isAbortError(error) ? '生图任务已取消。' : '生图任务未受理，请稍后重试。',
                    ownerSessionHash,
                    runId: streamRunResult.run.id,
                    status: isAbortError(error) ? 'cancelled' : 'failed',
                })
                throw error
            }
        }

        if (isDraftCreateRequest(payload) && streamRunResult.type === 'created') {
            try {
                await conversationRegistryService.createConversation(sessionId, {
                    conversationId: validatedConversationId,
                    hasMessages: true,
                    now: new Date().toISOString(),
                    userText,
                })
            } catch (error) {
                try {
                    const failure = {
                        ownerSessionHash,
                        runId: streamRunResult.run.id,
                        status: 'failed' as const,
                    }
                    const code = 'DRAFT_CONVERSATION_REGISTRATION_FAILED'
                    const message = '会话初始化失败，当前运行已停止。'
                    if (streamRunResult.run.eventBackend === 'redis') {
                        await getStreamRunService().finishRedisRun({
                            ...failure,
                            failureCode: code,
                            publicFailureMessage: message,
                            replayDegraded: true,
                            terminalSequence: 1,
                        })
                    } else {
                        await getStreamEventProjector().projectLifecycle({ ...failure, code, message })
                    }
                } catch {
                    // eslint-disable-next-line no-console
                    console.error('Unable to terminalize StreamRun after draft conversation registration failure.', {
                        runId: streamRunResult.run.id,
                    })
                }

                throw error
            }
        }

        if (!isDraftCreateRequest(payload) && streamRunResult.type === 'created') {
            await conversationRegistryService.touchConversation(sessionId, validatedConversationId, {
                markSelected: true,
                userText,
            })
        }

        const executionContext = {
            clientIp,
            resolvedModelSelection,
            sessionId,
            signal: undefined,
            setCookie,
            streamRecovery: {
                eventBackend: streamRunResult.run.eventBackend,
                ownerSessionHash,
                requestSignal: request.signal,
                runId: streamRunResult.run.id,
                runStartedAt: streamRunResult.run.createdAt,
            },
            validatedConversationId,
        }

        const response =
            imageCommand.kind === 'accepted'
                ? await chatService.streamImage(
                      {
                          assistantMessageId: `image-assistant-${streamRunResult.run.id}`,
                          rawDescription: imageCommand.description,
                          runId: streamRunResult.run.id,
                      },
                      executionContext
                  )
                : await chatService.streamChat(normalizedPayload, executionContext)

        const headers = new Headers(response.headers)
        headers.set('X-AI-Mind-Conversation-Id', validatedConversationId)

        headers.set('X-Run-Id', streamRunResult.run.id)
        headers.set('X-Stream-Protocol', streamProtocolHeader)
        headers.set('Content-Type', RESUMABLE_STREAM_ACCEPT)

        return new Response(response.body, {
            headers,
            status: response.status,
            statusText: response.statusText,
        })
    } catch (error) {
        if (isAbortError(error)) {
            return Response.json(
                {
                    error: 'Request cancelled',
                    code: 'REQUEST_ABORTED',
                    ...createResumableDiagnostics({
                        retryable: false,
                    }),
                },
                { status: 499 }
            )
        }

        if (error instanceof ZodError) {
            return Response.json(
                {
                    error: 'Invalid chat request',
                    code: 'INVALID_CHAT_REQUEST',
                    ...createResumableDiagnostics({
                        errorCode: 'INVALID_CHAT_REQUEST',
                        retryable: false,
                    }),
                    issues: error.issues,
                },
                { status: 400 }
            )
        }

        if (isInvalidSkillError(error)) {
            return Response.json(
                {
                    error: error.message,
                    code: 'INVALID_SKILL',
                    ...createResumableDiagnostics({
                        errorCode: 'INVALID_CHAT_REQUEST',
                        retryable: false,
                    }),
                },
                { status: 400 }
            )
        }

        if (error instanceof ModelSelectionError) {
            return Response.json(
                {
                    error: error.message,
                    code: error.code,
                    ...createResumableDiagnostics({
                        errorCode: 'INVALID_CHAT_REQUEST',
                        retryable: false,
                    }),
                    modelId: error.modelId,
                },
                { status: 400 }
            )
        }

        if (error instanceof InputLengthExceededError) {
            return Response.json(
                {
                    error: error.message,
                    code: error.code,
                    ...createResumableDiagnostics({
                        errorCode: 'INVALID_CHAT_REQUEST',
                        retryable: false,
                    }),
                    maxChars: error.maxChars,
                    actualChars: error.actualChars,
                },
                { status: 400 }
            )
        }

        if (error instanceof StreamRunServiceError) {
            if (error.code === 'IDEMPOTENCY_CONFLICT') {
                return Response.json(
                    {
                        code: 'IDEMPOTENCY_CONFLICT',
                        diagnostics: createSafeStreamDiagnostics({
                            errorCode: 'IDEMPOTENCY_CONFLICT',
                            retryable: false,
                        }),
                        error: error.message,
                    },
                    { status: 409 }
                )
            }

            return Response.json(
                {
                    code: error.code,
                    diagnostics: createSafeStreamDiagnostics({
                        errorCode: error.code,
                        retryable: false,
                    }),
                    error: error.message,
                },
                { status: 400 }
            )
        }

        const knownRuntimeError = normalizeKnownRuntimeError(error)

        if (knownRuntimeError) {
            // 只返回已归一化的配置/数据层提示，不把 Prisma、provider 或连接字符串细节暴露给客户端。
            // eslint-disable-next-line no-console
            console.error('Chat API known runtime error:', {
                code: knownRuntimeError.code,
                retryable: knownRuntimeError.retryable,
            })

            return Response.json(
                {
                    code: 'STREAM_SERVICE_UNAVAILABLE',
                    diagnostics: createSafeStreamDiagnostics({
                        errorCode: 'STREAM_SERVICE_UNAVAILABLE',
                        retryable: knownRuntimeError.retryable,
                    }),
                    error: knownRuntimeError.message,
                },
                { status: knownRuntimeError.retryable ? 503 : 500 }
            )
        }

        // eslint-disable-next-line no-console
        console.error('Chat API error:', error)

        return Response.json(
            {
                error: 'Internal server error',
                code: 'RUNTIME_INVARIANT_FAILED',
                ...createResumableDiagnostics({
                    errorCode: 'STREAM_SERVICE_UNAVAILABLE',
                    retryable: false,
                }),
            },
            { status: 500 }
        )
    }
}
