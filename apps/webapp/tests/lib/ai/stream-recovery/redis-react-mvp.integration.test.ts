import { getPrismaClient } from '@ai-mind/database'
import type { CallbackManagerForLLMRun } from '@langchain/core/callbacks/manager'
import { BaseChatModel } from '@langchain/core/language_models/chat_models'
import { AIMessage, AIMessageChunk, type BaseMessage } from '@langchain/core/messages'
import type { ChatResult } from '@langchain/core/outputs'
import { NextRequest } from 'next/server'
import { createClient } from 'redis'
import { afterAll, expect, it, vi } from 'vitest'

import { GET } from '@/app/api/chat/runs/[runId]/stream/route'
import { createAgentRunOwnerSessionHash } from '@/lib/ai/agent-runs/ownership'
import { createChatService } from '@/lib/ai/chat-service'
import type { ResolvedModelSelection } from '@/lib/ai/model-provider'
import { streamEventEnvelopeSchema } from '@/lib/ai/stream-recovery/contracts'
import { runtimeEventStreamKey } from '@/lib/ai/stream-recovery/redis-stream-event-store'
import { StreamRunService } from '@/lib/ai/stream-recovery/stream-run-service'
import { calculatorToolDefinition } from '@/lib/ai/tools/calculator-tool'
import { getSharedRedisRuntimeClient } from '@/lib/redis/redis-client'

const provider = vi.hoisted(() => ({ model: undefined as BaseChatModel | undefined }))

vi.mock('@/lib/ai/model-provider', async importOriginal => ({
    ...(await importOriginal<typeof import('@/lib/ai/model-provider')>()),
    createChatModel: () => ({
        model: provider.model,
        normalizeError: (error: unknown) => ({ code: 'MODEL_STREAM_FAILED', message: String(error), retryable: false }),
    }),
    getModelProviderConfig: () => ({ chatMaxOutputTokens: 1024, ollamaContextTokens: 16_000, operationalContextCapTokens: 16_000 }),
}))

vi.mock('@/lib/ai/capabilities', async importOriginal => ({
    ...(await importOriginal<typeof import('@/lib/ai/capabilities')>()),
    resolveGeneralToolBinding: async () => ({
        activeToolCapabilityIds: { calculator: 'calculator' },
        activeToolDefinitionMap: new Map([['calculator', calculatorToolDefinition]]),
        activeToolNames: ['calculator'],
        activeTools: [calculatorToolDefinition],
    }),
}))

class CalculatorModel extends BaseChatModel {
    readonly continueAnswer = Promise.withResolvers<void>()
    sawToolResult = false

    _llmType() {
        return 'redis-mvp-scripted-model'
    }

    bindTools() {
        return this
    }

    async _generate(messages: BaseMessage[], _options: unknown, callbacks?: CallbackManagerForLLMRun): Promise<ChatResult> {
        this.sawToolResult = messages.some(message => message._getType() === 'tool' && message.text.includes('2'))
        if (!this.sawToolResult) {
            const message = new AIMessage({
                content: '',
                tool_calls: [{ args: { expression: '1+1' }, id: 'calculate-once', name: 'calculator', type: 'tool_call' }],
            })
            return { generations: [{ message, text: '' }] }
        }

        for (const delta of ['计算结果', '是 2。']) {
            if (delta !== '计算结果') {
                await this.continueAnswer.promise
            }
            await callbacks?.handleLLMNewToken(delta, undefined, undefined, undefined, undefined, {
                chunk: new AIMessageChunk({ content: delta }),
            })
        }
        const message = new AIMessage('计算结果是 2。')
        return { generations: [{ message, text: message.text }] }
    }
}

// 只在显式指定隔离的 Redis 和 PostgreSQL 时运行。
const redisUrl = process.env.AI_MIND_MVP_TEST_REDIS_URL
const databasesConfigured = Boolean(process.env.DATABASE_URL && redisUrl)
const runIds: string[] = []
const sessionId = 'redis-mvp-test'
const modelSelection = {
    catalogItem: { contextWindowTokens: 40_000 },
    modelId: 'ollama/qwen3-8b',
    provider: 'ollama',
    providerModel: 'qwen3:8b',
    routeType: 'chat',
} as ResolvedModelSelection

afterAll(async () => {
    if (runIds.length === 0) return
    const prisma = getPrismaClient()
    await prisma.completedAssistantMessage.deleteMany({ where: { streamRunId: { in: runIds } } })
    await prisma.streamRun.deleteMany({ where: { id: { in: runIds } } })
})

function reconnect(runId: string, after: number) {
    return GET(
        new NextRequest(`http://localhost/api/chat/runs/${runId}/stream?after=${after}`, {
            headers: { cookie: `ai-mind-session-id=${sessionId}` },
        }),
        { params: Promise.resolve({ runId }) }
    )
}

async function readEvent(reader: ReadableStreamDefaultReader<Uint8Array>) {
    const { done, value } = await reader.read()
    if (done) return undefined
    return streamEventEnvelopeSchema.parse(JSON.parse(new TextDecoder().decode(value)))
}

it.runIf(databasesConfigured).each(['disconnect', 'redis-lost', 'new-run'] as const)(
    'runs General ReAct with a real calculator and real persistence (%s)',
    async scenario => {
        if (redisUrl !== process.env.REDIS_URL) {
            throw new Error('Use the same dedicated Redis URL for AI_MIND_MVP_TEST_REDIS_URL and REDIS_URL.')
        }
        const prisma = getPrismaClient()
        const redis = createClient({ url: redisUrl, name: 'redis-react-mvp-inspector' })
        await redis.connect()
        const { getSharedRuntimeEventCircuit } = await import('@/lib/ai/stream-recovery/runtime-event-store')
        await vi.waitFor(() => expect(getSharedRuntimeEventCircuit().getState()).toBe('closed'), { timeout: 20_000 })
        let appClientId: number | undefined
        if (scenario === 'redis-lost') {
            // 在故障用例开始前建立连接并记录 ID，精准断开测试 Run 的应用连接。
            getSharedRedisRuntimeClient().close()
            appClientId = await getSharedRedisRuntimeClient().withClient(client => client.clientId())
        }
        const model = new CalculatorModel({})
        provider.model = model
        const ownerSessionHash = createAgentRunOwnerSessionHash(sessionId)
        const conversationId = crypto.randomUUID()
        const request = {
            conversationId,
            messages: [
                { role: 'user' as const, parts: [{ type: 'text' as const, text: '用计算工具算 1+1', format: 'markdown' as const }] },
            ],
        }
        const run = await new StreamRunService().createOrReuseRun({
            kind: 'chat',
            ownerSessionHash,
            idempotencyKey: crypto.randomUUID(),
            request,
        })
        if (run.type !== 'created') throw new Error('Expected a new chat run.')
        const runId = run.run.id
        runIds.push(runId)
        const key = runtimeEventStreamKey(runId)
        let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
        try {
            const response = await createChatService().streamChat(request, {
                resolvedModelSelection: modelSelection,
                streamRecovery: { eventBackend: 'redis', ownerSessionHash, runId, runStartedAt: run.run.createdAt },
                validatedConversationId: conversationId,
            })
            reader = response.body!.getReader()
            let firstAnswer
            let sawTool = false
            while (true) {
                const event = await readEvent(reader)
                if (!event) throw new Error('Stream ended before producing an answer.')
                if (event.payload.type === 'tool-end') sawTool = true
                if (event.payload.type === 'agent-text-delta' && event.payload.delta === '计算结果') {
                    firstAnswer = event
                    break
                }
            }
            expect(sawTool && model.sawToolResult).toBe(true)
            expect(
                await redis.xRange(key, `${firstAnswer.sequence}-0`, `${firstAnswer.sequence}-0`),
                JSON.stringify(getSharedRedisRuntimeClient().getStatus())
            ).toHaveLength(1)

            let answerReader = reader
            if (scenario === 'redis-lost') {
                expect(await redis.sendCommand(['CLIENT', 'KILL', 'ID', String(appClientId)])).toBe(1)
            } else {
                await reader.cancel()
                const resumed = await reconnect(runId, firstAnswer.sequence)
                expect(resumed.status).toBe(200)
                answerReader = resumed.body!.getReader()
            }
            model.continueAnswer.resolve()

            const received = []
            while (true) {
                const event = await readEvent(answerReader)
                if (!event) break
                received.push(event)
            }
            expect(received[0]?.sequence).toBe(firstAnswer.sequence + 1)
            expect(received.some(event => event.payload.type === 'agent-text-delta' && event.payload.delta === '是 2。')).toBe(true)
            expect(received.at(-1)?.terminalState).toBe('completed')
            expect(await prisma.streamEvent.count({ where: { runId } })).toBe(0)
            expect(await prisma.completedAssistantMessage.count({ where: { streamRunId: runId } })).toBe(1)

            if (scenario === 'redis-lost') {
                expect(await prisma.streamRun.findUnique({ where: { id: runId } })).toMatchObject({ replayState: 'degraded' })
                expect(await redis.xRange(key, `(${firstAnswer.sequence}-0`, '+')).toEqual([])
                await redis.unlink(key)
                const saved = await reconnect(runId, firstAnswer.sequence)
                expect(saved.status).toBe(410)
                expect(await saved.json()).toMatchObject({
                    finalState: {
                        message: {
                            parts: expect.arrayContaining([
                                { type: 'text', id: expect.any(String), text: '计算结果是 2。', format: 'markdown' },
                            ]),
                        },
                    },
                })
                // 等待实际熔断恢复，后续 new-run 再通过正常重连断言补流。
                await vi.waitFor(() => expect(getSharedRuntimeEventCircuit().getState()).toBe('closed'), { timeout: 20_000 })
            }
        } finally {
            model.continueAnswer.resolve()
            if (reader) {
                while (!(await reader.read()).done) {
                    // 等待后台收尾，避免清理与事务并发。
                }
            }
            await redis.unlink(key)
            redis.destroy()
        }
    },
    30_000
)
