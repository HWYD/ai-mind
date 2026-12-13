import { NextRequest } from 'next/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const streamChatMock = vi.hoisted(() => vi.fn())
const streamImageMock = vi.hoisted(() => vi.fn())
const rateLimitCheckAndIncrementMock = vi.hoisted(() => vi.fn())
const rateLimitRollbackMock = vi.hoisted(() => vi.fn())
const resolveSessionIdMock = vi.hoisted(() => vi.fn(() => ({ sessionId: 'test-session', setCookie: vi.fn() })))
const createConversationMock = vi.hoisted(() => vi.fn())
const getConversationMock = vi.hoisted(() => vi.fn())
const touchConversationMock = vi.hoisted(() => vi.fn())
const createOrReuseRunMock = vi.hoisted(() => vi.fn())
const projectLifecycleMock = vi.hoisted(() => vi.fn())
const createActiveImageRunMock = vi.hoisted(() => vi.fn())
const ImageGenerationRunRepositoryErrorMock = vi.hoisted(
    () =>
        class ImageGenerationRunRepositoryErrorMock extends Error {
            readonly code: string

            constructor(code: string, message: string) {
                super(message)
                this.code = code
            }
        }
)

vi.mock('@/lib/ai/chat-service', () => ({
    createChatService: () => ({
        streamChat: streamChatMock,
        streamImage: streamImageMock,
    }),
}))

vi.mock('@/lib/ai/runtime/image-generation-agent/image-generation-run-repository', () => ({
    ImageGenerationRunRepository: class ImageGenerationRunRepositoryMock {
        createActiveRun = createActiveImageRunMock
        getPendingAdmissionLease = vi.fn(async () => new Date(Date.now() + 60_000))
        markFailed = vi.fn(async () => undefined)
    },
    ImageGenerationRunRepositoryError: ImageGenerationRunRepositoryErrorMock,
}))

vi.mock('@/lib/ai/stream-recovery/stream-run-service', () => ({
    StreamRunService: class StreamRunServiceMock {
        createOrReuseRun = createOrReuseRunMock
    },
    StreamRunServiceError: class StreamRunServiceError extends Error {},
}))

vi.mock('@/lib/ai/stream-recovery/stream-event-projector', () => ({
    StreamEventProjector: class StreamEventProjectorMock {
        projectLifecycle = projectLifecycleMock
    },
}))

vi.mock('@/lib/ai/runtime/chat-memory', async importOriginal => {
    const actual = await importOriginal<typeof import('@/lib/ai/runtime/chat-memory')>()

    return {
        ...actual,
        conversationRegistryService: {
            ...actual.conversationRegistryService,
            createConversation: createConversationMock,
            getConversation: getConversationMock,
            touchConversation: touchConversationMock,
        },
    }
})

vi.mock('@/lib/ai/rate-limit', () => ({
    getRateLimitConfig: () => ({
        chatDailyLimitPerIp: 1,
        chatDailyLimitPerSession: 1,
        enabled: true,
        tasklistDailyLimitPerIp: 1,
        tasklistDailyLimitPerSession: 1,
        imageDailyLimitPerIp: 10,
        imageDailyLimitPerSession: 3,
    }),
    RedisRateLimitStore: class RedisRateLimitStoreMock {
        checkAndIncrement = rateLimitCheckAndIncrementMock
        rollback = rateLimitRollbackMock
    },
    resolveClientIp: () => '127.0.0.1',
    resolveSessionId: resolveSessionIdMock,
}))

import { POST } from '@/app/api/chat/route'

function createPostRequest(payload: unknown, idempotencyKey = 'route-test-key') {
    return new NextRequest('http://localhost:3000/api/chat', {
        method: 'POST',
        body: JSON.stringify(payload),
        headers: {
            'Content-Type': 'application/json',
            'Idempotency-Key': idempotencyKey,
        },
    })
}

function createUserPayload(overrides: Record<string, unknown> = {}) {
    return {
        conversationId: 'test-conversation',
        messages: [
            {
                role: 'user',
                parts: [
                    {
                        type: 'text',
                        format: 'markdown',
                        text: '你好',
                    },
                ],
            },
        ],
        ...overrides,
    }
}

function createStreamResponse() {
    return new Response('ok', {
        headers: {
            'Content-Type': 'application/x-ndjson; charset=utf-8',
        },
    })
}

describe('POST /api/chat', () => {
    beforeEach(() => {
        vi.clearAllMocks()
        process.env.AI_MIND_AGENT_RUN_SESSION_SECRET = 'test-secret-with-at-least-32-characters'
        rateLimitCheckAndIncrementMock.mockReset()
        createConversationMock.mockResolvedValue({
            selectedConversationId: 'draft-created-conversation',
            conversations: [],
            updatedAt: '2026-07-05T10:00:00.000Z',
        })
        getConversationMock.mockResolvedValue({
            id: 'test-conversation',
            title: '已存在会话',
        })
        touchConversationMock.mockResolvedValue(undefined)
        createOrReuseRunMock.mockResolvedValue({
            request: { id: 'request-route-test' },
            run: { id: 'run-route-test' },
            streamUrl: '/api/chat/runs/run-route-test/stream',
            type: 'created',
        })
        projectLifecycleMock.mockResolvedValue(undefined)
        createActiveImageRunMock.mockResolvedValue({ id: 'image-run-route-test' })
    })

    it('passes resolved model selection and validated conversation ownership to chat service', async () => {
        rateLimitCheckAndIncrementMock.mockReturnValueOnce({
            allowed: true,
        })
        streamChatMock.mockResolvedValueOnce(createStreamResponse())

        const payload = createUserPayload({
            options: {
                modelId: 'ollama/qwen3-8b',
            },
        })

        const response = await POST(createPostRequest(payload))

        expect(response.status).toBe(200)
        expect(streamChatMock).toHaveBeenCalledWith(
            payload,
            expect.objectContaining({
                resolvedModelSelection: expect.objectContaining({
                    modelId: 'ollama/qwen3-8b',
                    provider: 'ollama',
                    providerModel: 'qwen3:8b',
                    routeType: 'chat',
                }),
                validatedConversationId: 'test-conversation',
            })
        )
        expect(getConversationMock).toHaveBeenCalledWith('test-session', 'test-conversation')
        expect(createConversationMock).not.toHaveBeenCalled()
        expect(touchConversationMock).toHaveBeenCalledWith(
            'test-session',
            'test-conversation',
            expect.objectContaining({
                markSelected: true,
                userText: '你好',
            })
        )
        expect(response.headers.get('X-AI-Mind-Conversation-Id')).toBe('test-conversation')
    })

    it('routes an explicit /image request to the controlled image stream without ordinary chat execution', async () => {
        rateLimitCheckAndIncrementMock.mockReturnValueOnce({ allowed: true })
        streamImageMock.mockResolvedValueOnce(createStreamResponse())

        const response = await POST(
            createPostRequest(
                createUserPayload({
                    composer: {
                        command: { label: '生成图片', name: 'image' },
                        plainText: '/image 一只戴围巾的橘猫',
                    },
                    messages: [
                        {
                            role: 'user',
                            parts: [{ type: 'text', format: 'markdown', text: '/image 一只戴围巾的橘猫' }],
                        },
                    ],
                })
            )
        )

        expect(response.status).toBe(200)
        expect(createOrReuseRunMock).toHaveBeenCalledWith(
            expect.objectContaining({
                kind: 'image_generation',
            })
        )
        expect(createActiveImageRunMock).toHaveBeenCalledWith(
            expect.objectContaining({
                assistantMessageId: 'image-assistant-run-route-test',
                streamRunId: 'run-route-test',
            })
        )
        expect(streamImageMock).toHaveBeenCalledWith(
            expect.objectContaining({
                rawDescription: '一只戴围巾的橘猫',
                runId: 'run-route-test',
            }),
            expect.objectContaining({ validatedConversationId: 'test-conversation' })
        )
        expect(streamChatMock).not.toHaveBeenCalled()
    })

    it('rejects empty /image before stream, conversation, and quota work', async () => {
        const response = await POST(
            createPostRequest(
                createUserPayload({
                    messages: [
                        {
                            role: 'user',
                            parts: [{ type: 'text', format: 'markdown', text: '/image\u3000' }],
                        },
                    ],
                })
            )
        )

        await expect(response.json()).resolves.toMatchObject({ code: 'IMAGE_REQUEST_INVALID' })
        expect(response.status).toBe(400)
        expect(rateLimitCheckAndIncrementMock).not.toHaveBeenCalled()
        expect(createActiveImageRunMock).not.toHaveBeenCalled()
        expect(streamImageMock).not.toHaveBeenCalled()
    })

    it('creates and validates a persisted conversation for the draft-promotion path', async () => {
        rateLimitCheckAndIncrementMock.mockReturnValueOnce({
            allowed: true,
        })
        streamChatMock.mockResolvedValueOnce(createStreamResponse())

        const response = await POST(
            createPostRequest({
                createConversation: true,
                messages: [
                    {
                        role: 'user',
                        parts: [{ type: 'text', format: 'markdown', text: '你好' }],
                    },
                ],
            })
        )

        expect(response.status).toBe(200)
        expect(createConversationMock).toHaveBeenCalledWith(
            'test-session',
            expect.objectContaining({
                hasMessages: true,
                userText: '你好',
            })
        )
        expect(getConversationMock).not.toHaveBeenCalled()
        expect(touchConversationMock).not.toHaveBeenCalled()
        expect(streamChatMock).toHaveBeenCalledWith(
            expect.objectContaining({
                conversationId: expect.any(String),
            }),
            expect.objectContaining({
                validatedConversationId: expect.any(String),
            })
        )
        expect(response.headers.get('X-AI-Mind-Conversation-Id')).toEqual(expect.any(String))
    })

    it('draft 首条记忆请求只把 persisted conversationId 传给 runtime', async () => {
        rateLimitCheckAndIncrementMock.mockReturnValueOnce({
            allowed: true,
        })
        streamChatMock.mockResolvedValueOnce(createStreamResponse())

        const response = await POST(
            createPostRequest({
                createConversation: true,
                messages: [
                    {
                        role: 'user',
                        parts: [{ type: 'text', format: 'markdown', text: '记住我不吃香菜。' }],
                    },
                ],
            })
        )

        expect(response.status).toBe(200)
        expect(createConversationMock.mock.invocationCallOrder[0]).toBeLessThan(streamChatMock.mock.invocationCallOrder[0])
        expect(streamChatMock).toHaveBeenCalledWith(
            expect.objectContaining({
                conversationId: expect.any(String),
            }),
            expect.objectContaining({
                sessionId: 'test-session',
                validatedConversationId: expect.any(String),
            })
        )
        expect(streamChatMock).not.toHaveBeenCalledWith(
            expect.objectContaining({
                conversationId: '__draft__',
            }),
            expect.anything()
        )
    })

    it('draft promotion 没有返回 persisted conversationId 时不会继续调用 runtime', async () => {
        rateLimitCheckAndIncrementMock.mockReturnValueOnce({
            allowed: true,
        })
        streamChatMock.mockResolvedValueOnce(createStreamResponse())
        createConversationMock.mockResolvedValueOnce({
            selectedConversationId: '',
            conversations: [],
            updatedAt: '2026-07-05T10:00:00.000Z',
        })

        const response = await POST(
            createPostRequest({
                createConversation: true,
                messages: [
                    {
                        role: 'user',
                        parts: [{ type: 'text', format: 'markdown', text: '记住我喜欢吃桃子。' }],
                    },
                ],
            })
        )
        expect(response.status).toBe(200)
        expect(streamChatMock).toHaveBeenCalledTimes(1)
    })

    it('draft 首条请求在前置校验被拒绝时不会创建 conversation 或进入 runtime', async () => {
        const response = await POST(
            createPostRequest({
                createConversation: true,
                messages: [
                    {
                        role: 'user',
                        parts: [{ type: 'text', format: 'markdown', text: '记住我喜欢吃桃子。' }],
                    },
                ],
                options: {
                    modelId: 'unknown/model',
                },
            })
        )
        const body = await response.json()

        expect(response.status).toBe(400)
        expect(body.code).toBe('MODEL_NOT_FOUND')
        expect(createConversationMock).not.toHaveBeenCalled()
        expect(streamChatMock).not.toHaveBeenCalled()
    })

    it('draft 首条请求被取消时返回 499，并保持 persisted conversationId 边界', async () => {
        rateLimitCheckAndIncrementMock.mockReturnValueOnce({
            allowed: true,
        })
        streamChatMock.mockRejectedValueOnce(Object.assign(new Error('Request cancelled'), { name: 'AbortError' }))

        const response = await POST(
            createPostRequest({
                createConversation: true,
                messages: [
                    {
                        role: 'user',
                        parts: [{ type: 'text', format: 'markdown', text: '记住我不吃香菜。' }],
                    },
                ],
            })
        )
        const body = await response.json()

        expect(response.status).toBe(499)
        expect(body).toMatchObject({
            code: 'REQUEST_ABORTED',
            error: 'Request cancelled',
        })
        expect(streamChatMock).toHaveBeenCalledWith(
            expect.objectContaining({
                conversationId: expect.any(String),
            }),
            expect.objectContaining({
                validatedConversationId: expect.any(String),
            })
        )
    })

    it('projects a failed lifecycle when draft conversation registration fails after StreamRun creation', async () => {
        rateLimitCheckAndIncrementMock.mockReturnValueOnce({
            allowed: true,
        })
        createConversationMock.mockRejectedValueOnce(new Error('conversation registry unavailable'))

        const response = await POST(
            createPostRequest({
                createConversation: true,
                messages: [
                    {
                        role: 'user',
                        parts: [{ type: 'text', format: 'markdown', text: '注册失败' }],
                    },
                ],
            })
        )
        const body = await response.json()

        expect(response.status).toBe(500)
        expect(body).toMatchObject({
            code: 'RUNTIME_INVARIANT_FAILED',
            error: 'Internal server error',
        })
        expect(projectLifecycleMock).toHaveBeenCalledWith(
            expect.objectContaining({
                code: 'DRAFT_CONVERSATION_REGISTRATION_FAILED',
                message: '会话初始化失败，当前运行已停止。',
                ownerSessionHash: expect.any(String),
                runId: 'run-route-test',
                status: 'failed',
            })
        )
        expect(streamChatMock).not.toHaveBeenCalled()
    })

    it('fails invalid model selection before rate limit consumption', async () => {
        const response = await POST(
            createPostRequest(
                createUserPayload({
                    options: {
                        modelId: 'unknown/model',
                    },
                })
            )
        )
        const body = await response.json()

        expect(response.status).toBe(400)
        expect(body.code).toBe('MODEL_NOT_FOUND')
        expect(rateLimitCheckAndIncrementMock).not.toHaveBeenCalled()
        expect(getConversationMock).not.toHaveBeenCalled()
        expect(createConversationMock).not.toHaveBeenCalled()
    })

    it('fails oversized input before rate limit consumption', async () => {
        const response = await POST(
            createPostRequest(
                createUserPayload({
                    messages: [
                        {
                            role: 'user',
                            parts: [
                                {
                                    type: 'text',
                                    format: 'markdown',
                                    text: 'a'.repeat(12001),
                                },
                            ],
                        },
                    ],
                    options: {
                        modelId: 'ollama/qwen3-8b',
                    },
                })
            )
        )
        const body = await response.json()

        expect(response.status).toBe(400)
        expect(body.code).toBe('MODEL_PROVIDER_INVALID_REQUEST')
        expect(rateLimitCheckAndIncrementMock).not.toHaveBeenCalled()
        expect(getConversationMock).not.toHaveBeenCalled()
        expect(createConversationMock).not.toHaveBeenCalled()
    })

    it('validates only the latest user turn for server-authoritative chat memory requests', async () => {
        rateLimitCheckAndIncrementMock.mockReturnValueOnce({
            allowed: true,
        })
        streamChatMock.mockResolvedValueOnce(createStreamResponse())

        const payload = createUserPayload({
            conversationId: 'test-history-compatible',
            messages: [
                {
                    role: 'user',
                    parts: [{ type: 'text', format: 'markdown', text: 'a'.repeat(8000) }],
                },
                {
                    role: 'assistant',
                    parts: [{ type: 'text', format: 'markdown', text: 'b'.repeat(8000) }],
                },
                {
                    role: 'user',
                    parts: [{ type: 'text', format: 'markdown', text: '当前最新问题' }],
                },
            ],
            options: {
                modelId: 'ollama/qwen3-8b',
            },
        })

        await POST(createPostRequest(payload))

        expect(streamChatMock).toHaveBeenCalledWith(
            payload,
            expect.objectContaining({
                resolvedModelSelection: expect.objectContaining({
                    routeType: 'chat',
                }),
            })
        )
        expect(getConversationMock).toHaveBeenCalledWith('test-session', 'test-history-compatible')
    })

    it('returns INVALID_CHAT_REQUEST for malformed payloads', async () => {
        const response = await POST(createPostRequest({}))
        const body = await response.json()

        expect(response.status).toBe(400)
        expect(body.code).toBe('INVALID_CHAT_REQUEST')
    })

    it('requires either a non-empty conversationId or createConversation=true and does not spend quota when missing', async () => {
        const response = await POST(
            createPostRequest({
                messages: [
                    {
                        role: 'user',
                        parts: [{ type: 'text', format: 'markdown', text: '你好' }],
                    },
                ],
            })
        )
        const body = await response.json()

        expect(response.status).toBe(400)
        expect(body.code).toBe('INVALID_CHAT_REQUEST')
        expect(rateLimitCheckAndIncrementMock).not.toHaveBeenCalled()
    })

    it('rejects blank conversationId and does not spend quota', async () => {
        const response = await POST(
            createPostRequest(
                createUserPayload({
                    conversationId: '   ',
                })
            )
        )
        const body = await response.json()

        expect(response.status).toBe(400)
        expect(body.code).toBe('INVALID_CHAT_REQUEST')
        expect(rateLimitCheckAndIncrementMock).not.toHaveBeenCalled()
    })

    it('rejects conflicting createConversation and conversationId parameters', async () => {
        const response = await POST(
            createPostRequest(
                createUserPayload({
                    createConversation: true,
                })
            )
        )
        const body = await response.json()

        expect(response.status).toBe(400)
        expect(body.code).toBe('INVALID_CHAT_REQUEST')
        expect(rateLimitCheckAndIncrementMock).not.toHaveBeenCalled()
    })

    it('returns 404 when the conversation does not belong to the current browser session registry', async () => {
        getConversationMock.mockResolvedValueOnce(null)

        const response = await POST(createPostRequest(createUserPayload()))
        const body = await response.json()

        expect(response.status).toBe(404)
        expect(body).toEqual({
            code: 'CONVERSATION_NOT_FOUND',
            error: 'Conversation was not found in the current browser session registry.',
        })
        expect(rateLimitCheckAndIncrementMock).not.toHaveBeenCalled()
        expect(touchConversationMock).not.toHaveBeenCalled()
    })

    it('rejects the legacy options.model field at the request schema boundary', async () => {
        const response = await POST(
            createPostRequest(
                createUserPayload({
                    options: {
                        model: 'qwen3:8b',
                    },
                })
            )
        )
        const body = await response.json()

        expect(response.status).toBe(400)
        expect(body.code).toBe('INVALID_CHAT_REQUEST')
        expect(getConversationMock).not.toHaveBeenCalled()
    })

    it('returns INVALID_SKILL for unsupported explicit skills', async () => {
        const response = await POST(
            createPostRequest(
                createUserPayload({
                    options: {
                        skill: 'non-existent-skill',
                    },
                })
            )
        )
        const body = await response.json()

        expect(response.status).toBe(400)
        expect(body.code).toBe('INVALID_SKILL')
        expect(typeof body.error).toBe('string')
    })

    it('returns a localized 429 rate-limit response without touching conversation activity', async () => {
        rateLimitCheckAndIncrementMock.mockReturnValueOnce({
            allowed: false,
            status: 'denied',
            limitKey: 'session',
            limitValue: 2,
        })

        const response = await POST(
            createPostRequest(
                createUserPayload({
                    options: {
                        modelId: 'ollama/qwen3-8b',
                    },
                })
            )
        )
        const body = await response.json()

        expect(response.status).toBe(429)
        expect(body).toMatchObject({
            code: 'MODEL_PROVIDER_RATE_LIMITED',
            error: '聊天请求已达到当前会话的当日上限（2 次）。',
            limitKey: 'session',
        })
        expect(touchConversationMock).not.toHaveBeenCalled()
        expect(createConversationMock).not.toHaveBeenCalled()
    })

    it('returns a dedicated image quota message for a limited /image request', async () => {
        rateLimitCheckAndIncrementMock.mockReturnValueOnce({
            allowed: false,
            status: 'denied',
            limitKey: 'session',
            limitValue: 3,
        })

        const response = await POST(
            createPostRequest(
                createUserPayload({
                    composer: {
                        command: { label: '生成图片', name: 'image' },
                        plainText: '/image 一只橘猫',
                    },
                    messages: [
                        {
                            role: 'user',
                            parts: [{ type: 'text', format: 'markdown', text: '/image 一只橘猫' }],
                        },
                    ],
                })
            )
        )
        const body = await response.json()

        expect(response.status).toBe(429)
        expect(body).toMatchObject({
            code: 'IMAGE_QUOTA_EXCEEDED',
            error: '今日生图次数已用完（3 次）。',
            limitKey: 'session',
        })
        expect(streamImageMock).not.toHaveBeenCalled()
        expect(createActiveImageRunMock).toHaveBeenCalledTimes(1)
    })

    it.each([
        [Object.assign(new Error('cancelled'), { name: 'AbortError' }), 499, 'cancelled'],
        [new Error('admission repository unavailable'), 500, 'failed'],
    ])('terminalizes an image parent when admission throws %s', async (error, expectedStatus, status) => {
        rateLimitCheckAndIncrementMock.mockRejectedValueOnce(error)
        const response = await POST(
            createPostRequest(
                createUserPayload({
                    messages: [{ role: 'user', parts: [{ type: 'text', format: 'markdown', text: '/image 一只猫' }] }],
                })
            )
        )
        expect(response.status).toBe(expectedStatus)
        expect(projectLifecycleMock).toHaveBeenCalledWith(expect.objectContaining({ runId: 'run-route-test', status }))
        expect(streamImageMock).not.toHaveBeenCalled()
        expect(rateLimitRollbackMock).not.toHaveBeenCalled()
    })

    it('does not charge image quota when the active-session lease conflicts', async () => {
        rateLimitCheckAndIncrementMock.mockReturnValueOnce({ allowed: true })
        createActiveImageRunMock.mockRejectedValueOnce(
            new ImageGenerationRunRepositoryErrorMock('IMAGE_GENERATION_ALREADY_ACTIVE', 'active image run')
        )

        const response = await POST(
            createPostRequest(
                createUserPayload({
                    composer: {
                        command: { label: '生成图片', name: 'image' },
                        plainText: '/image 一只橘猫',
                    },
                    messages: [
                        {
                            role: 'user',
                            parts: [{ type: 'text', format: 'markdown', text: '/image 一只橘猫' }],
                        },
                    ],
                }),
                'active-conflict-key'
            )
        )

        expect(response.status).toBe(409)
        expect(rateLimitCheckAndIncrementMock).not.toHaveBeenCalled()
        expect(rateLimitRollbackMock).not.toHaveBeenCalled()
    })
})
