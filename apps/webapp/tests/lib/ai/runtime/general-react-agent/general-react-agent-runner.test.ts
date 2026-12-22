import type { CallbackManagerForLLMRun } from '@langchain/core/callbacks/manager'
import { BaseChatModel } from '@langchain/core/language_models/chat_models'
import type { BaseMessage } from '@langchain/core/messages'
import { AIMessage, AIMessageChunk, HumanMessage, SystemMessage } from '@langchain/core/messages'
import type { ChatResult } from '@langchain/core/outputs'
import { ChatGenerationChunk } from '@langchain/core/outputs'
import { tool } from '@langchain/core/tools'
import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'

import * as generatedArtifacts from '@/lib/ai/generated-artifacts'
import { callAmapMcpTool } from '@/lib/ai/mcp/adapters/amap-mcp-tool-adapter'
import { createGeneralReActRunContext, type GeneralReActRunContext } from '@/lib/ai/runtime/general-react-agent/agent-context'
import { generalReActObserver } from '@/lib/ai/runtime/general-react-agent/general-react-agent-observer'
import {
    GeneralReActAgentRunError,
    GeneralReActAgentRunner,
    type GeneralReActRunnerInput,
} from '@/lib/ai/runtime/general-react-agent/general-react-agent-runner'
import { RetryPermitPool } from '@/lib/ai/runtime/general-react-agent/retry-permit-pool'
import { createImageResultReadyChunk } from '@/lib/ai/runtime/image-generation-agent/stream/image-generation-output'
import { amapGeocodeToolDefinition, amapReverseGeocodeToolDefinition } from '@/lib/ai/tools/amap/amap-geocode-tools'
import { amapPoiDetailToolDefinition, amapPoiSearchToolDefinition } from '@/lib/ai/tools/amap/amap-poi-tools'
import {
    amapRouteBicyclingToolDefinition,
    amapRouteDrivingToolDefinition,
    amapRouteTransitToolDefinition,
    amapRouteWalkingToolDefinition,
} from '@/lib/ai/tools/amap/amap-route-tools'
import { createMarkdownToolDefinition } from '@/lib/ai/tools/create-markdown-tool'
import { generateImageToolDefinition } from '@/lib/ai/tools/generate-image-tool'
import type { ChatToolDefinition } from '@/lib/ai/tools/registry'

vi.mock('@/lib/ai/mcp/adapters/amap-mcp-tool-adapter', () => ({
    callAmapMcpTool: vi.fn(),
}))

class ScriptedModel extends BaseChatModel {
    private invocationIndex = 0

    constructor(
        private readonly responses: Array<() => AIMessage | Promise<AIMessage>>,
        private readonly callbackDeltas: string[][] = []
    ) {
        super({})
    }

    _llmType() {
        return 'general-react-runner-scripted'
    }

    bindTools() {
        return this
    }

    async _generate(_messages: BaseMessage[], _options: unknown, runManager?: CallbackManagerForLLMRun): Promise<ChatResult> {
        const responseIndex = Math.min(this.invocationIndex, this.responses.length - 1)
        this.invocationIndex += 1
        for (const delta of this.callbackDeltas[responseIndex] ?? []) {
            await runManager?.handleLLMNewToken(delta, undefined, undefined, undefined, undefined, {
                chunk: new AIMessageChunk({ content: delta }),
            })
        }

        const message = await this.responses[responseIndex]()
        return { generations: [{ message, text: message.text }] }
    }
}

class PartialThenProviderErrorFinalizer extends BaseChatModel {
    constructor() {
        super({})
    }

    _llmType() {
        return 'general-react-runner-partial-finalizer'
    }

    bindTools(): never {
        throw new Error('Constrained finalizer must not bind tools')
    }

    async *_streamResponseChunks() {
        const delta = '已经公开的受限回答前缀。'
        yield new ChatGenerationChunk({ message: new AIMessageChunk({ content: delta }), text: delta })
        throw new Error('provider connection lost')
    }

    async _generate(): Promise<ChatResult> {
        throw new Error('The stream must be consumed directly')
    }
}

class DeferredFinalizer extends BaseChatModel {
    private releaseStream!: () => void
    private signalStarted!: () => void
    readonly started: Promise<void>
    private readonly streamReleased = new Promise<void>(resolve => {
        this.releaseStream = resolve
    })

    constructor() {
        super({})
        this.started = new Promise<void>(resolve => {
            this.signalStarted = resolve
        })
    }

    _llmType() {
        return 'general-react-runner-deferred-finalizer'
    }

    bindTools(): never {
        throw new Error('Constrained finalizer must not bind tools')
    }

    release() {
        this.releaseStream()
    }

    async *_streamResponseChunks() {
        this.signalStarted()
        await this.streamReleased
        const delta = '跨越旧硬截止后的完整受限回答。'
        yield new ChatGenerationChunk({ message: new AIMessageChunk({ content: delta }), text: delta })
    }

    async _generate(): Promise<ChatResult> {
        throw new Error('The stream must be consumed directly')
    }
}

class CancellationAwareFinalizer extends BaseChatModel {
    private signalStarted!: () => void
    readonly started: Promise<void>

    constructor() {
        super({})
        this.started = new Promise<void>(resolve => {
            this.signalStarted = resolve
        })
    }

    _llmType() {
        return 'general-react-runner-cancellation-aware-finalizer'
    }

    bindTools(): never {
        throw new Error('Constrained finalizer must not bind tools')
    }

    async *_streamResponseChunks(_messages: BaseMessage[], options: { signal?: AbortSignal }) {
        this.signalStarted()
        await new Promise<void>((_resolve, reject) => {
            if (options.signal?.aborted) {
                reject(options.signal.reason)
                return
            }
            options.signal?.addEventListener('abort', () => reject(options.signal?.reason), { once: true })
        })
        yield new ChatGenerationChunk({ message: new AIMessageChunk({ content: '' }), text: '' })
    }

    async _generate(): Promise<ChatResult> {
        throw new Error('The stream must be consumed directly')
    }
}

function createToolDefinition(input: { execute: (args: { value: string }) => Promise<string> | string; name: string }): ChatToolDefinition {
    const schema = z.object({ value: z.string() }).strict()
    return {
        executionPolicy: { kind: 'standard-tool', profile: 'local-deterministic', retrySafe: true },
        name: input.name,
        schema,
        tool: tool(async ({ value }) => input.execute({ value }), {
            description: input.name,
            name: input.name,
            schema,
        }),
        runtimeScopes: ['general-react-agent'],
    }
}

function createHarness(input: {
    executionContext?: GeneralReActRunContext['executionContext']
    finalizerModel?: BaseChatModel
    loopModel: BaseChatModel
    runSignal?: AbortSignal
    toolDefinitionMap?: Map<string, ChatToolDefinition>
}) {
    const chunks: unknown[] = []
    const createPhaseModel = vi.fn(({ phase }: { phase: string; timeoutMs: number | null }) => {
        if (phase === 'loop') return input.loopModel
        if (phase === 'finalizer') return input.finalizerModel ?? new ScriptedModel([() => new AIMessage('受限收口回答。')])
        throw new Error(`Unexpected model phase: ${phase}`)
    })
    const context = createGeneralReActRunContext({
        clock: { now: () => Date.now() },
        createPhaseModel: createPhaseModel as never,
        executionContext: input.executionContext ?? ({ resolvedModelSelection: {} } as never),
        isTransportClosed: () => false,
        normalizeModelError: () => ({ code: 'MODEL_ERROR', logMeta: {}, message: '模型调用失败。', retryable: false }),
        publishChunk: async chunk => {
            chunks.push(chunk)
        },
        retryPermitPool: new RetryPermitPool(),
        runSignal: input.runSignal ?? new AbortController().signal,
        toolDefinitionMap: input.toolDefinitionMap ?? new Map(),
    })

    return { chunks, context, createPhaseModel }
}

function runHarness(
    harness: ReturnType<typeof createHarness>,
    input: Omit<GeneralReActRunnerInput, 'finalizerMessages'> & Partial<Pick<GeneralReActRunnerInput, 'finalizerMessages'>>
) {
    return new GeneralReActAgentRunner().run({ finalizerMessages: [new SystemMessage('FINALIZER_POLICY')], ...input })
}

function chunksOfType<T extends string>(chunks: unknown[], type: T) {
    return chunks.filter((chunk): chunk is { type: T } & Record<string, unknown> => {
        return Boolean(chunk && typeof chunk === 'object' && (chunk as { type?: unknown }).type === type)
    })
}

describe('general-react-agent runner', () => {
    it('keeps observation budget for later tools after two parallel Web batches below the limit', async () => {
        const search = vi.fn(async () => '搜'.repeat(3_500))
        const read = vi.fn(async () => '读'.repeat(12_000))
        const query = (id: string, name: 'web-search' | 'read-url') => ({ id, name, args: { value: id } })
        const loopModel = new ScriptedModel([
            () => new AIMessage({ content: '', tool_calls: [query('search-1', 'web-search'), query('search-2', 'web-search')] }),
            () => new AIMessage({ content: '', tool_calls: [query('read-1', 'read-url'), query('search-3', 'web-search')] }),
            () => new AIMessage({ content: '', tool_calls: [query('search-4', 'web-search'), query('read-2', 'read-url')] }),
            () => new AIMessage('资料已经核对。'),
        ])
        const harness = createHarness({
            loopModel,
            toolDefinitionMap: new Map([
                ['web-search', createToolDefinition({ execute: search, name: 'web-search' })],
                ['read-url', createToolDefinition({ execute: read, name: 'read-url' })],
            ]),
        })

        const before = generalReActObserver.snapshot()
        const result = await runHarness(harness, {
            context: harness.context,
            messages: [new HumanMessage('比较 Tool Calling 和 MCP。')],
            runId: 'web-budget-run',
            threadId: 'web-budget-thread',
        })

        expect(result.stopReason).toBe('natural_completion')
        expect(search).toHaveBeenCalledTimes(4)
        expect(read).toHaveBeenCalledTimes(2)
        expect(result.toolCallCount).toBe(6)
        expect(result.modelCallCount).toBe(4)
        const after = generalReActObserver.snapshot()
        expect(after.observationChars - before.observationChars).toBe(38_000)
        expect(after.logicalToolCalls - before.logicalToolCalls).toBe(6)
        expect(after.toolBearingRounds - before.toolBearingRounds).toBe(3)
    })

    it('搜索后生图仍可继续调用其他工具并自然收口', async () => {
        const search = vi.fn(async () => '咖啡海报参考资料')
        const calculate = vi.fn(async () => '4')
        const generate = vi.fn(async () => ({
            imageResult: createImageResultReadyChunk({
                runId: 'image-parent-run',
                expiresAt: new Date(Date.now() + 30_000),
                suggestedFileName: 'image.png',
            }),
            observation: { status: 'generated' as const, runId: 'image-parent-run' },
        }))
        const loopModel = new ScriptedModel([
            () => new AIMessage({ content: '', tool_calls: [{ id: 'search', name: 'web-search', args: { value: '咖啡海报' } }] }),
            () =>
                new AIMessage({
                    content: '',
                    tool_calls: [{ id: 'image', name: 'generate_image', args: { prompt: '一张咖啡海报', aspectRatio: 'portrait' } }],
                }),
            () => new AIMessage({ content: '', tool_calls: [{ id: 'calculate', name: 'calculator', args: { value: '2+2' } }] }),
            () => new AIMessage('咖啡海报已生成，计算结果为4。'),
        ])
        const harness = createHarness({
            loopModel,
            executionContext: {
                resolvedModelSelection: {} as never,
                imageGeneration: { currentUserText: '先搜索咖啡海报资料，再生成一张咖啡海报，最后计算2+2', generate },
            },
            toolDefinitionMap: new Map([
                ['web-search', createToolDefinition({ execute: search, name: 'web-search' })],
                ['generate_image', generateImageToolDefinition],
                ['calculator', createToolDefinition({ execute: calculate, name: 'calculator' })],
            ]),
        })
        const result = await runHarness(harness, {
            context: harness.context,
            messages: [new HumanMessage('先搜索咖啡海报资料，再生成一张咖啡海报，最后计算2+2')],
            runId: 'image-parent-run',
            threadId: 'image-thread',
        })
        expect(generate).toHaveBeenCalledTimes(1)
        expect(search).toHaveBeenCalledTimes(1)
        expect(calculate).toHaveBeenCalledTimes(1)
        expect(chunksOfType(harness.chunks, 'image-result-ready')).toHaveLength(1)
        expect(chunksOfType(harness.chunks, 'tool-end').map(chunk => chunk.toolName)).toEqual([
            'web-search',
            'generate_image',
            'calculator',
        ])
        expect(result.finalizationMode).toBe('normal')
    })

    it('通过 Agent 的工具调用交付口语请求的 Markdown 文件，同轮只归档一次', async () => {
        const runId = 'markdown-parent-run'
        const ownerSessionHash = 'a'.repeat(64)
        const markdown = '# 北京三日游\n\n第一天游览故宫。'
        const fileName = '北京三日游.md'
        const artifactId = '1f896df0-c579-4d0f-84cf-672e28fcfe65'
        const stage = vi.spyOn(generatedArtifacts, 'stageGeneratedArtifact').mockResolvedValue({
            id: artifactId,
            fileName,
            kind: 'markdown',
            mimeType: 'text/markdown',
            byteLength: new TextEncoder().encode(markdown).byteLength,
            archivedAt: '2026-12-21T10:00:00.000Z',
            expiresAt: '2026-12-28T10:00:00.000Z',
        })
        try {
            const harness = createHarness({
                loopModel: new ScriptedModel([
                    () =>
                        new AIMessage({
                            content: '',
                            tool_calls: [{ name: 'create_markdown', id: 'first', args: { fileName, markdown } }],
                        }),
                    () =>
                        new AIMessage({
                            content: '',
                            tool_calls: [{ name: 'create_markdown', id: 'second', args: { fileName: '另一份.md', markdown } }],
                        }),
                    () => new AIMessage('已生成旅游攻略文件。'),
                ]),
                executionContext: { resolvedModelSelection: {} as never, streamRecovery: { runId, ownerSessionHash } },
                toolDefinitionMap: new Map([['create_markdown', createMarkdownToolDefinition]]),
            })
            const result = await runHarness(harness, {
                context: harness.context,
                messages: [new AIMessage(markdown), new HumanMessage('把上面的旅游攻略整理生成md文档')],
                runId,
                threadId: 'markdown-thread',
            })

            expect(stage).toHaveBeenCalledExactlyOnceWith(
                expect.objectContaining({
                    ownerSessionHash,
                    sourceRunId: runId,
                    fileName,
                    kind: 'markdown',
                    bytes: new TextEncoder().encode(markdown),
                })
            )
            expect(chunksOfType(harness.chunks, 'generated-file-ready')).toEqual([
                expect.objectContaining({ artifactId, kind: 'markdown', fileName, runId }),
            ])
            expect(result.stopReason).toBe('natural_completion')
        } finally {
            stage.mockRestore()
        }
    })

    it('Markdown 排版的纯正文只经过一次 loop，直接输出 normal final Agent text', async () => {
        const response = '## 部署步骤\n\n1. 启动服务。'
        const harness = createHarness({
            loopModel: new ScriptedModel([() => new AIMessage(response)]),
            toolDefinitionMap: new Map([['create_markdown', createMarkdownToolDefinition]]),
        })

        const result = await runHarness(harness, {
            context: harness.context,
            messages: [new HumanMessage('用 Markdown 列出部署步骤，直接在聊天里回复')],
            runId: 'run-direct-loop-final',
            threadId: 'thread-direct-loop-final',
        })

        expect(result).toMatchObject({
            assistantText: response,
            finalizationMode: 'normal',
            memoryWriteEligible: true,
            modelCallCount: 1,
            source: 'chat',
            stopReason: 'natural_completion',
        })
        expect(chunksOfType(harness.chunks, 'generated-file-ready')).toHaveLength(0)
        expect(harness.createPhaseModel.mock.calls.map(call => call[0].phase)).toEqual(['loop'])
        expect(harness.chunks).toEqual(
            expect.arrayContaining([
                expect.objectContaining({ type: 'agent-text-start', runId: 'run-direct-loop-final' }),
                expect.objectContaining({ type: 'agent-text-delta', delta: response }),
                expect.objectContaining({ type: 'agent-text-end', outcome: 'final_answer', status: 'completed' }),
                expect.objectContaining({ type: 'agent-run-end', finalizationMode: 'normal', status: 'completed' }),
            ])
        )
    })

    it('loop callback 的正文增量按原顺序公开，不退化为结束时单块文本', async () => {
        const harness = createHarness({
            loopModel: new ScriptedModel([() => new AIMessage('第一段第二段')], [['第一段', '第二段']]),
        })

        await runHarness(harness, {
            context: harness.context,
            messages: [new HumanMessage('流式回答')],
            runId: 'run-loop-deltas',
            threadId: 'thread-loop-deltas',
        })

        expect(chunksOfType(harness.chunks, 'agent-text-delta').map(chunk => chunk.delta)).toEqual(['第一段', '第二段'])
    })

    it('先有说明文字再调用 Tool 时，说明作为 commentary 在 tool-start 之前闭合，随后正文成为 final', async () => {
        const calculator = createToolDefinition({ execute: ({ value }) => `计算结果 ${value}`, name: 'calculator' })
        const harness = createHarness({
            loopModel: new ScriptedModel(
                [
                    () =>
                        new AIMessage({
                            content: '我先计算一下。',
                            tool_calls: [{ args: { value: '1+1' }, id: 'calculator-1', name: 'calculator', type: 'tool_call' }],
                        }),
                    () => new AIMessage('结果是 2。'),
                ],
                [['我先', '计算一下。'], ['结果是 2。']]
            ),
            toolDefinitionMap: new Map([[calculator.name, calculator]]),
        })

        const result = await runHarness(harness, {
            context: harness.context,
            messages: [new HumanMessage('计算 1+1')],
            runId: 'run-text-tool-final',
            threadId: 'thread-text-tool-final',
        })

        expect(result).toMatchObject({ assistantText: '结果是 2。', finalizationMode: 'normal', source: 'tool' })
        const events = harness.chunks.map(chunk => (chunk as { type: string }).type)
        const commentaryEnd = harness.chunks.findIndex(
            chunk => (chunk as { type?: string }).type === 'agent-text-end' && (chunk as { outcome?: string }).outcome === 'commentary'
        )
        expect(commentaryEnd).toBeGreaterThanOrEqual(0)
        expect(commentaryEnd).toBeLessThan(events.indexOf('tool-start'))
        expect(chunksOfType(harness.chunks, 'agent-text-end')).toEqual(
            expect.arrayContaining([
                expect.objectContaining({ outcome: 'commentary', status: 'completed' }),
                expect.objectContaining({ outcome: 'final_answer', status: 'completed' }),
            ])
        )
    })

    it('先 Tool、工具间说明、再 Tool、最后正文时，为每个模型 turn 保留独立 Trace 行', async () => {
        const firstTool = createToolDefinition({ execute: () => '第一个结果', name: 'first-tool' })
        const secondTool = createToolDefinition({ execute: () => '第二个结果', name: 'second-tool' })
        const harness = createHarness({
            loopModel: new ScriptedModel(
                [
                    () =>
                        new AIMessage({
                            content: '',
                            tool_calls: [{ args: { value: 'a' }, id: 'first-1', name: 'first-tool', type: 'tool_call' }],
                        }),
                    () =>
                        new AIMessage({
                            content: '第一个结果已拿到，再查第二项。',
                            tool_calls: [{ args: { value: 'b' }, id: 'second-1', name: 'second-tool', type: 'tool_call' }],
                        }),
                    () => new AIMessage('两项结果已经汇总。'),
                ],
                [[], ['第一个结果已拿到，', '再查第二项。'], ['两项结果已经汇总。']]
            ),
            toolDefinitionMap: new Map<string, ChatToolDefinition>([
                [firstTool.name, firstTool],
                [secondTool.name, secondTool],
            ]),
        })

        const result = await runHarness(harness, {
            context: harness.context,
            messages: [new HumanMessage('完成两项查询')],
            runId: 'run-tool-text-tool-final',
            threadId: 'thread-tool-text-tool-final',
        })

        expect(result).toMatchObject({ assistantText: '两项结果已经汇总。', finalizationMode: 'normal', toolCallCount: 2 })
        expect(chunksOfType(harness.chunks, 'tool-start')).toHaveLength(2)
        expect(chunksOfType(harness.chunks, 'agent-text-start')).toHaveLength(2)
        expect(chunksOfType(harness.chunks, 'agent-text-end')).toEqual(
            expect.arrayContaining([
                expect.objectContaining({ outcome: 'commentary', status: 'completed' }),
                expect.objectContaining({ outcome: 'final_answer', status: 'completed' }),
            ])
        )
    })

    it('POI 搜索后可继续查询详情，且 Trace 不公开原始字段', async () => {
        const mapCall = vi.mocked(callAmapMcpTool)
        mapCall.mockImplementation(async name => {
            if (name === 'amap-poi-search') {
                return {
                    cities: ['北京'],
                    coordinates: [],
                    facts: [{ address: '原始完整地址', id: 'poi-current-run', name: '国家博物馆' }],
                    kind: 'poi-search',
                    poiIds: ['poi-current-run'],
                }
            }

            return {
                cities: ['北京'],
                coordinates: [],
                facts: [{ address: '原始完整地址', id: 'poi-current-run', name: '国家博物馆' }],
                kind: 'poi-detail',
                poiIds: ['poi-current-run'],
            }
        })
        const harness = createHarness({
            loopModel: new ScriptedModel([
                () =>
                    new AIMessage({
                        content: '',
                        tool_calls: [
                            {
                                args: { city: '北京', keywords: '博物馆' },
                                id: 'amap-search-1',
                                name: 'amap-poi-search',
                                type: 'tool_call',
                            },
                        ],
                    }),
                () =>
                    new AIMessage({
                        content: '',
                        tool_calls: [{ args: { id: 'poi-current-run' }, id: 'amap-detail-1', name: 'amap-poi-detail', type: 'tool_call' }],
                    }),
                () => new AIMessage('已根据本轮地点查询结果整理。'),
            ]),
            toolDefinitionMap: new Map<string, ChatToolDefinition>([
                [amapPoiSearchToolDefinition.name, amapPoiSearchToolDefinition],
                [amapPoiDetailToolDefinition.name, amapPoiDetailToolDefinition],
            ]),
        })

        const result = await runHarness(harness, {
            context: harness.context,
            messages: [new HumanMessage('在北京找博物馆并查看详情')],
            runId: 'run-amap-poi-chain',
            threadId: 'thread-amap-poi-chain',
        })

        expect(result).toMatchObject({ assistantText: '已根据本轮地点查询结果整理。', source: 'tool', toolCallCount: 2 })
        expect(mapCall).toHaveBeenCalledTimes(2)
        const publicTranscript = JSON.stringify([
            ...chunksOfType(harness.chunks, 'tool-start'),
            ...chunksOfType(harness.chunks, 'tool-end'),
        ])
        expect(publicTranscript).toContain('地图查询请求')
        expect(publicTranscript).not.toContain('高德')
        expect(publicTranscript).toContain('地点查询已完成')
        expect(publicTranscript).not.toContain('原始完整地址')
        expect(publicTranscript).not.toContain('poi-current-run')
    })

    it('模型可在 schema 失败 observation 后修正地图参数，且只执行修正后的调用', async () => {
        const mapCall = vi.mocked(callAmapMcpTool)
        mapCall.mockClear()
        mapCall.mockResolvedValue({
            cities: ['北京'],
            coordinates: ['116.397128,39.916527'],
            facts: [{ address: '原始完整地址' }],
            kind: 'reverse-geocode',
            poiIds: [],
        })
        const harness = createHarness({
            loopModel: new ScriptedModel([
                () =>
                    new AIMessage({
                        content: '',
                        tool_calls: [
                            {
                                args: { location: '北京天安门' },
                                id: 'amap-regeo-invalid',
                                name: 'amap-reverse-geocode',
                                type: 'tool_call',
                            },
                        ],
                    }),
                () =>
                    new AIMessage({
                        content: '',
                        tool_calls: [
                            {
                                args: { location: '116.397128,39.916527' },
                                id: 'amap-regeo-corrected',
                                name: 'amap-reverse-geocode',
                                type: 'tool_call',
                            },
                        ],
                    }),
                () => new AIMessage('已根据地图返回结果完成查询。'),
            ]),
            toolDefinitionMap: new Map<string, ChatToolDefinition>([
                [amapReverseGeocodeToolDefinition.name, amapReverseGeocodeToolDefinition],
            ]),
        })

        const result = await runHarness(harness, {
            context: harness.context,
            messages: [new HumanMessage('天安门附近是什么地址？')],
            runId: 'run-amap-parameter-repair',
            threadId: 'thread-amap-parameter-repair',
        })

        expect(result).toMatchObject({
            assistantText: '已根据地图返回结果完成查询。',
            executedToolCallCount: 1,
            source: 'tool',
            toolCallCount: 2,
        })
        expect(mapCall).toHaveBeenCalledTimes(1)
        expect(mapCall).toHaveBeenCalledWith('amap-reverse-geocode', { location: '116.397128,39.916527' }, expect.anything())
        expect(chunksOfType(harness.chunks, 'error')).toEqual(
            expect.arrayContaining([expect.objectContaining({ message: '工具请求未执行。', scope: 'tool' })])
        )
    })

    it('地址编码结果可在同一 Run 供逆地理编码与四类路线使用，公开 Trace 仍保持固定摘要', async () => {
        const mapCall = vi.mocked(callAmapMcpTool)
        mapCall.mockClear()
        mapCall.mockImplementation(async name => {
            if (name === 'amap-geocode') {
                return {
                    cities: ['北京'],
                    coordinates: ['116.397128,39.916527'],
                    facts: [{ address: '原始完整地址', location: '116.397128,39.916527' }],
                    kind: 'geocode',
                    poiIds: [],
                }
            }
            if (name === 'amap-reverse-geocode') {
                return {
                    cities: ['北京'],
                    coordinates: ['116.397128,39.916527'],
                    facts: [{ address: '原始完整地址' }],
                    kind: 'reverse-geocode',
                    poiIds: [],
                }
            }
            return {
                cities: [],
                coordinates: ['116.397128,39.916527', '116.407128,39.926527'],
                facts: [],
                kind: 'route',
                poiIds: [],
                route: { distance: '1200', duration: '900', summary: '原始路线详情' },
            }
        })
        const routeDefinitions = [
            amapRouteWalkingToolDefinition,
            amapRouteDrivingToolDefinition,
            amapRouteBicyclingToolDefinition,
            amapRouteTransitToolDefinition,
        ]
        const harness = createHarness({
            loopModel: new ScriptedModel([
                () =>
                    new AIMessage({
                        content: '',
                        tool_calls: [
                            { args: { address: '北京市东城区景山前街4号' }, id: 'amap-geo-1', name: 'amap-geocode', type: 'tool_call' },
                        ],
                    }),
                () =>
                    new AIMessage({
                        content: '',
                        tool_calls: [
                            {
                                args: { location: '116.397128,39.916527' },
                                id: 'amap-regeo-1',
                                name: 'amap-reverse-geocode',
                                type: 'tool_call',
                            },
                            ...routeDefinitions.map((definition, index) => ({
                                args: {
                                    destination: '116.407128,39.926527',
                                    ...(definition.name === 'amap-route-transit' ? { city: '北京', cityd: '北京' } : {}),
                                    origin: '116.397128,39.916527',
                                },
                                id: `amap-route-${index + 1}`,
                                name: definition.name,
                                type: 'tool_call' as const,
                            })),
                        ],
                    }),
                () => new AIMessage('已给出本轮可验证的路线摘要。'),
            ]),
            toolDefinitionMap: new Map<string, ChatToolDefinition>([
                [amapGeocodeToolDefinition.name, amapGeocodeToolDefinition],
                [amapReverseGeocodeToolDefinition.name, amapReverseGeocodeToolDefinition],
                ...routeDefinitions.map(definition => [definition.name, definition] as const),
            ]),
        })

        const result = await runHarness(harness, {
            context: harness.context,
            messages: [new HumanMessage('从北京市东城区景山前街4号出发，比较到 116.407128,39.926527 的路线')],
            runId: 'run-amap-geocode-route-chain',
            threadId: 'thread-amap-geocode-route-chain',
        })

        expect(result).toMatchObject({ assistantText: '已给出本轮可验证的路线摘要。', toolCallCount: 6 })
        expect(mapCall.mock.calls.map(([name]) => name)).toEqual([
            'amap-geocode',
            'amap-reverse-geocode',
            'amap-route-walking',
            'amap-route-driving',
            'amap-route-bicycling',
            'amap-route-transit',
        ])
        const publicTranscript = JSON.stringify([
            ...chunksOfType(harness.chunks, 'tool-start'),
            ...chunksOfType(harness.chunks, 'tool-end'),
        ])
        expect(publicTranscript).toContain('地图查询请求')
        expect(publicTranscript).not.toContain('高德')
        expect(publicTranscript).toContain('路线规划已完成。')
        expect(publicTranscript).not.toContain('北京市东城区景山前街4号')
        expect(publicTranscript).not.toContain('116.397128,39.916527')
        expect(publicTranscript).not.toContain('原始路线详情')
    })

    it('空的自然 no-Tool 结果进入一次无 Tool constrained finalizer，且不写入 Memory', async () => {
        const harness = createHarness({
            finalizerModel: new ScriptedModel([() => new AIMessage('当前没有足够信息完成回答。')]),
            loopModel: new ScriptedModel([() => new AIMessage('')]),
        })

        const result = await runHarness(harness, {
            context: harness.context,
            messages: [new HumanMessage('请回答')],
            runId: 'run-empty-loop-finalizer',
            threadId: 'thread-empty-loop-finalizer',
        })

        expect(result).toMatchObject({
            assistantText: '当前没有足够信息完成回答。',
            finalizationMode: 'constrained',
            memoryWriteEligible: false,
            modelCallCount: 2,
        })
        expect(harness.createPhaseModel.mock.calls.map(call => call[0].phase)).toEqual(['loop', 'finalizer'])
        const finalizerOptions = harness.createPhaseModel.mock.calls.find(call => call[0].phase === 'finalizer')?.[0]
        expect(finalizerOptions?.timeoutMs).toBeNull()
        expect(harness.chunks).toEqual(
            expect.arrayContaining([
                expect.objectContaining({ type: 'agent-text-end', outcome: 'final_answer', status: 'completed' }),
                expect.objectContaining({ type: 'agent-run-end', finalizationMode: 'constrained', status: 'completed' }),
            ])
        )
    })

    it('constrained finalizer 不受应用内 hard deadline 限制，并显式关闭 Provider 默认超时', async () => {
        vi.useFakeTimers()
        vi.setSystemTime(0)
        const finalizer = new DeferredFinalizer()
        const harness = createHarness({
            finalizerModel: finalizer,
            loopModel: new ScriptedModel([() => new AIMessage('')]),
        })

        try {
            const resultPromise = runHarness(harness, {
                context: harness.context,
                messages: [new HumanMessage('请回答')],
                runId: 'run-unbounded-finalizer',
                threadId: 'thread-unbounded-finalizer',
            })

            await finalizer.started
            await vi.advanceTimersByTimeAsync(300_000)
            finalizer.release()

            await expect(resultPromise).resolves.toMatchObject({
                assistantText: '跨越旧硬截止后的完整受限回答。',
                finalizationMode: 'constrained',
            })
            const finalizerOptions = harness.createPhaseModel.mock.calls.find(call => call[0].phase === 'finalizer')?.[0]
            expect(finalizerOptions?.timeoutMs).toBeNull()
        } finally {
            vi.useRealTimers()
        }
    })

    it('从 235 秒 handoff 进入的 finalizer 跨越 pre-finalization 边界后仍可收口', async () => {
        vi.useFakeTimers()
        vi.setSystemTime(235_000)
        const finalizer = new DeferredFinalizer()
        const harness = createHarness({
            executionContext: { preFinalizationDeadlineAtMs: 240_000, resolvedModelSelection: {} } as never,
            finalizerModel: finalizer,
            loopModel: new ScriptedModel([() => new AIMessage('不应进入 loop')]),
        })

        try {
            const resultPromise = runHarness(harness, {
                context: harness.context,
                messages: [new HumanMessage('请回答')],
                runId: 'run-prefinalization-handoff-finalizer',
                threadId: 'thread-prefinalization-handoff-finalizer',
            })

            await finalizer.started
            await vi.advanceTimersByTimeAsync(35_001)
            finalizer.release()

            await expect(resultPromise).resolves.toMatchObject({
                assistantText: '跨越旧硬截止后的完整受限回答。',
                finalizationMode: 'constrained',
            })
            expect(harness.createPhaseModel.mock.calls.map(call => call[0].phase)).toEqual(['finalizer'])
            expect(harness.createPhaseModel.mock.calls[0]?.[0].timeoutMs).toBeNull()
        } finally {
            vi.useRealTimers()
        }
    })

    it('constrained finalizer 保留显式取消，并停止未完成的流', async () => {
        const cancellation = new AbortController()
        const finalizer = new CancellationAwareFinalizer()
        const harness = createHarness({
            finalizerModel: finalizer,
            loopModel: new ScriptedModel([() => new AIMessage('')]),
            runSignal: cancellation.signal,
        })
        const resultPromise = runHarness(harness, {
            context: harness.context,
            messages: [new HumanMessage('请回答')],
            runId: 'run-finalizer-cancelled',
            threadId: 'thread-finalizer-cancelled',
        })

        await finalizer.started
        cancellation.abort(new DOMException('Request cancelled.', 'AbortError'))

        await expect(resultPromise).rejects.toMatchObject({ code: 'REQUEST_CANCELLED' })
        expect(chunksOfType(harness.chunks, 'agent-run-end')).toContainEqual(expect.objectContaining({ status: 'cancelled' }))
    })

    it('明确 length 正文不能成为 normal final，而是进入一次 constrained finalizer', async () => {
        const harness = createHarness({
            finalizerModel: new ScriptedModel([() => new AIMessage('基于已完成的信息给出受限回答。')]),
            loopModel: new ScriptedModel([
                () => new AIMessage({ content: '被截断的候选正文', response_metadata: { finish_reason: 'length' } }),
            ]),
        })

        const result = await runHarness(harness, {
            context: harness.context,
            messages: [new HumanMessage('请回答')],
            runId: 'run-length-finalizer',
            threadId: 'thread-length-finalizer',
        })

        expect(result).toMatchObject({
            assistantText: '基于已完成的信息给出受限回答。',
            finalizationMode: 'constrained',
            memoryWriteEligible: false,
            stopReason: 'model_error',
        })
        expect(harness.createPhaseModel.mock.calls.map(call => call[0].phase)).toEqual(['loop', 'finalizer'])
        expect(chunksOfType(harness.chunks, 'agent-text-end')).toContainEqual(
            expect.objectContaining({ outcome: 'commentary', status: 'interrupted' })
        )
    })

    it('明确 content_filter 不调用 finalizer，也不产生 completed final', async () => {
        const harness = createHarness({
            loopModel: new ScriptedModel([
                () => new AIMessage({ additional_kwargs: { finish_reason: 'content_filter' }, content: '不应完成' }),
            ]),
        })

        await expect(
            runHarness(harness, {
                context: harness.context,
                messages: [new HumanMessage('请回答')],
                runId: 'run-filter-blocked',
                threadId: 'thread-filter-blocked',
            })
        ).rejects.toMatchObject({ code: 'AGENT_CONTRACT_VIOLATION' })

        expect(harness.createPhaseModel.mock.calls.map(call => call[0].phase)).toEqual(['loop'])
        expect(chunksOfType(harness.chunks, 'agent-text-end')).toContainEqual(
            expect.objectContaining({ outcome: 'commentary', status: 'interrupted' })
        )
        expect(chunksOfType(harness.chunks, 'agent-run-end')).not.toContainEqual(expect.objectContaining({ status: 'completed' }))
    })

    it('受限 finalizer 在公开部分正文后异常时，以 interrupted commentary 收口而不是伪造 final', async () => {
        const harness = createHarness({
            finalizerModel: new PartialThenProviderErrorFinalizer(),
            loopModel: new ScriptedModel([() => new AIMessage('')]),
        })

        await expect(
            runHarness(harness, {
                context: harness.context,
                messages: [new HumanMessage('请回答')],
                runId: 'run-partial-finalizer-failure',
                threadId: 'thread-partial-finalizer-failure',
            })
        ).rejects.toBeInstanceOf(GeneralReActAgentRunError)

        expect(chunksOfType(harness.chunks, 'agent-text-delta')).toEqual(
            expect.arrayContaining([expect.objectContaining({ delta: '已经公开的受限回答前缀。' })])
        )
        expect(chunksOfType(harness.chunks, 'agent-text-end')).toContainEqual(
            expect.objectContaining({ outcome: 'commentary', status: 'interrupted' })
        )
        expect(chunksOfType(harness.chunks, 'agent-run-end')).toContainEqual(expect.objectContaining({ status: 'failed' }))
    })
})
