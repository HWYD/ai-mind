import type { ChatStreamChunk } from '@ai-mind/stream-core/protocol'
import { describe, expect, it } from 'vitest'

import { buildGeneralAgentTraceView } from '@/components/chat/message-list/parts/general-agent/general-agent-trace-view'
import {
    createStreamMessageState,
    reduceStreamChunk,
    reduceStreamTextDeltas,
    type StreamMessageState,
} from '@/components/instamind/chat-stream/stream-message-reducer'

function reduceChunks(chunks: ChatStreamChunk[]) {
    return chunks.reduce((state, chunk) => reduceStreamChunk(state, chunk).state, createStreamMessageState())
}

function reduceDurableChunk(state: StreamMessageState, chunk: ChatStreamChunk, sequence: number) {
    return Reflect.apply(reduceStreamChunk, null, [state, chunk, undefined, { sequence }])
}

function getAssistantMessage(state: StreamMessageState) {
    return state.messages.find(message => message.role === 'assistant')
}

describe('stream-message-reducer', () => {
    const imageResultChunk: ChatStreamChunk = {
        type: 'image-result-ready',
        partId: 'image-result-chat-run',
        runId: 'chat-run',
        contentPath: '/api/chat/runs/chat-run/image',
        expiresAt: '2026-12-13T10:10:00.000Z',
        suggestedFileName: 'ai-mind-image-chat-run.png',
        temporary: true,
    }

    it('holds a generated image outside the message until parent completion and deduplicates replay', () => {
        const pending = reduceChunks([{ type: 'start', messageId: 'assistant-image-tool' }, imageResultChunk, imageResultChunk])
        expect(getAssistantMessage(pending)?.parts.some(part => part.type === 'image-result')).toBe(false)
        expect(pending.pendingImageResults).toHaveLength(1)

        const completed = reduceStreamChunk(pending, { type: 'finish' }, 'completed').state
        expect(getAssistantMessage(completed)?.parts.filter(part => part.type === 'image-result')).toHaveLength(1)
        expect(completed.pendingImageResults).toEqual([])
    })

    it.each(['cancelled', 'failed'] as const)('discards the pending image on %s without exposing a preview', status => {
        const pending = reduceChunks([{ type: 'start', messageId: 'assistant-image-tool' }, imageResultChunk])
        const terminal = reduceStreamChunk(pending, { type: 'finish' }, status).state
        expect(terminal.messages.flatMap(message => message.parts).some(part => part.type === 'image-result')).toBe(false)
        expect(terminal.pendingImageResults).toEqual([])
    })

    it('clears pending image references on a runtime error', () => {
        const pending = reduceChunks([{ type: 'start', messageId: 'assistant-image-tool' }, imageResultChunk])
        const failed = reduceStreamChunk(pending, {
            type: 'error',
            scope: 'runtime',
            errorCode: 'MODEL_PROVIDER_UNAVAILABLE',
            message: '请求失败。',
            retryable: false,
        })
        expect(failed.fatalError).toBe('请求失败。')
        expect(failed.state.pendingImageResults).toEqual([])
    })

    it('delivers both archived files only on successful parent completion and deduplicates replay', () => {
        const file: ChatStreamChunk = {
            type: 'generated-file-ready',
            partId: 'archived-image',
            runId: 'chat-run',
            artifactId: '1f896df0-c579-4d0f-84cf-672e28fcfe65',
            fileName: '图片.png',
            kind: 'image',
            mimeType: 'image/png',
            byteLength: 120,
            archivedAt: '2026-12-13T10:00:00.000Z',
            expiresAt: '2026-12-20T10:00:00.000Z',
        }
        const markdown: ChatStreamChunk = {
            ...file,
            partId: 'archived-markdown',
            artifactId: '9e04ad8f-928a-439d-a85f-07e53ab9cd64',
            fileName: '说明.md',
            kind: 'markdown',
            mimeType: 'text/markdown',
        }
        const state = reduceChunks([{ type: 'start', messageId: 'assistant-files' }, file, markdown, file])
        expect(getAssistantMessage(state)?.parts).toEqual([])

        const completed = reduceStreamChunk(state, { type: 'finish' }, 'completed').state
        expect(
            getAssistantMessage(completed)
                ?.parts.filter(part => part.type === 'generated-file')
                .map(part => part.artifactId)
        ).toEqual([markdown.artifactId, file.artifactId])

        const cancelled = reduceStreamChunk(state, { type: 'finish' }, 'cancelled').state
        expect(cancelled.messages.flatMap(message => message.parts).some(part => part.type === 'generated-file')).toBe(false)
    })

    it('keeps an Agent text part identity stable while resolving pending text to a final answer', () => {
        const state = reduceChunks([
            { type: 'start', messageId: 'assistant-agent-text' },
            { type: 'agent-text-start', partId: 'agent-text-1', runId: 'run-1', modelTurnId: 'turn-1' },
            { type: 'agent-text-delta', partId: 'agent-text-1', delta: '最终' },
            { type: 'agent-text-delta', partId: 'agent-text-1', delta: '回答' },
            { type: 'agent-text-end', partId: 'agent-text-1', outcome: 'final_answer', status: 'completed' },
        ])

        expect(getAssistantMessage(state)?.parts).toContainEqual({
            id: 'agent-text-1',
            type: 'agent-text',
            runId: 'run-1',
            modelTurnId: 'turn-1',
            phase: 'final_answer',
            status: 'completed',
            text: '最终回答',
            format: 'markdown',
        })
    })

    it('resolves interrupted Agent text to commentary and preserves normal or constrained run completion provenance', () => {
        const constrained = reduceChunks([
            { type: 'start', messageId: 'assistant-constrained-run' },
            { type: 'agent-run-start', partId: 'agent-run-1', runId: 'run-1' },
            { type: 'agent-text-start', partId: 'agent-text-1', runId: 'run-1', modelTurnId: 'turn-1' },
            { type: 'agent-text-delta', partId: 'agent-text-1', delta: '部分结果' },
            { type: 'agent-text-end', partId: 'agent-text-1', outcome: 'commentary', status: 'interrupted' },
            { type: 'agent-run-end', partId: 'agent-run-1', runId: 'run-1', status: 'completed', finalizationMode: 'constrained' },
        ])
        const normal = reduceChunks([
            { type: 'start', messageId: 'assistant-normal-run' },
            { type: 'agent-run-start', partId: 'agent-run-2', runId: 'run-2' },
            { type: 'agent-text-start', partId: 'agent-text-2', runId: 'run-2', modelTurnId: 'turn-2' },
            { type: 'agent-text-end', partId: 'agent-text-2', outcome: 'final_answer', status: 'completed' },
            { type: 'agent-run-end', partId: 'agent-run-2', runId: 'run-2', status: 'completed', finalizationMode: 'normal' },
        ])

        expect(getAssistantMessage(constrained)?.parts).toEqual(
            expect.arrayContaining([
                expect.objectContaining({ id: 'agent-text-1', phase: 'commentary', status: 'interrupted' }),
                expect.objectContaining({ type: 'agent-run', runId: 'run-1', status: 'completed', finalizationMode: 'constrained' }),
            ])
        )
        expect(getAssistantMessage(normal)?.parts).toContainEqual(
            expect.objectContaining({ type: 'agent-run', runId: 'run-2', status: 'completed', finalizationMode: 'normal' })
        )
    })

    it('does not duplicate an Agent text part when durable replay repeats its start event', () => {
        const state = reduceChunks([
            { type: 'start', messageId: 'assistant-replay' },
            { type: 'agent-text-start', partId: 'agent-text-1', runId: 'run-1', modelTurnId: 'turn-1' },
            { type: 'agent-text-start', partId: 'agent-text-1', runId: 'run-1', modelTurnId: 'turn-1' },
        ])

        expect(getAssistantMessage(state)?.parts.filter(part => part.type === 'agent-text')).toHaveLength(1)
    })

    it('does not append a matching duplicate Tool start and lets its end update the original part', () => {
        const state = reduceChunks([
            { type: 'start', messageId: 'assistant-tool-replay' },
            { type: 'tool-start', partId: 'tool-1', toolName: 'web-search', input: '公开网页' },
            { type: 'tool-start', partId: 'tool-1', toolName: 'web-search', input: '公开网页' },
            {
                type: 'tool-end',
                partId: 'tool-1',
                toolName: 'web-search',
                input: '公开网页',
                output: '已搜索到 1 个来源',
                sources: [
                    {
                        originTool: 'web-search',
                        sourceId: 'source-1',
                        status: 'discovered',
                        title: 'Source',
                        url: 'https://example.com/source',
                    },
                ],
            },
        ])

        expect(getAssistantMessage(state)?.parts.filter(part => part.type === 'tool')).toEqual([
            expect.objectContaining({ id: 'tool-1', status: 'completed', toolName: 'web-search' }),
        ])
    })

    it('renders a pre-execution rejected ToolCall as one failed Tool part instead of a completed Tool', () => {
        const state = reduceChunks([
            { type: 'start', messageId: 'assistant-rejected-tool' },
            { type: 'tool-start', partId: 'tool-rejected', toolName: 'read-url', input: '' },
            {
                type: 'error',
                errorCode: 'TOOL_EXECUTION_FAILED',
                message: '工具请求未执行。',
                partId: 'tool-rejected',
                retryable: false,
                scope: 'tool',
                stage: 'tool-execution',
                toolName: 'read-url',
            },
        ])

        expect(getAssistantMessage(state)?.parts).toContainEqual(
            expect.objectContaining({
                error: '工具请求未执行。',
                id: 'tool-rejected',
                input: '',
                status: 'failed',
                toolName: 'read-url',
                type: 'tool',
            })
        )
    })

    it('fails closed when a repeated Tool start conflicts with its original identity', () => {
        const started = reduceChunks([
            { type: 'start', messageId: 'assistant-tool-conflict' },
            { type: 'tool-start', partId: 'tool-1', toolName: 'web-search', input: '公开网页' },
        ])

        const result = reduceStreamChunk(started, {
            type: 'tool-start',
            partId: 'tool-1',
            toolName: 'calculator',
            input: '{"expression":"1 + 1"}',
        })

        expect(result.fatalError).toMatch(/conflicting tool start/i)
    })

    it('fails closed when a repeated Tool start keeps its name but changes public input', () => {
        const started = reduceChunks([
            { type: 'start', messageId: 'assistant-tool-input-conflict' },
            { type: 'tool-start', partId: 'tool-1', toolName: 'web-search', input: '公开网页' },
        ])

        const result = reduceStreamChunk(started, {
            type: 'tool-start',
            partId: 'tool-1',
            toolName: 'web-search',
            input: '另一条公开网页查询',
        })

        expect(result.fatalError).toMatch(/conflicting tool start/i)
    })

    it('fails closed for unknown Agent text parts, duplicate model turn identities, missing completion provenance, and late tools', () => {
        const unknownDelta = reduceStreamChunk(
            reduceStreamChunk(createStreamMessageState(), { type: 'start', messageId: 'assistant-violations' }).state,
            { type: 'agent-text-delta', partId: 'unknown-agent-text', delta: '不应写入' }
        )
        const duplicateTurn = reduceStreamChunk(
            reduceStreamChunk(
                reduceStreamChunk(createStreamMessageState(), { type: 'start', messageId: 'assistant-duplicate-turn' }).state,
                { type: 'agent-text-start', partId: 'agent-text-1', runId: 'run-1', modelTurnId: 'turn-1' }
            ).state,
            { type: 'agent-text-start', partId: 'agent-text-2', runId: 'run-1', modelTurnId: 'turn-1' }
        )
        const missingProvenance = reduceStreamChunk(
            reduceStreamChunk(
                reduceStreamChunk(createStreamMessageState(), { type: 'start', messageId: 'assistant-missing-provenance' }).state,
                { type: 'agent-text-start', partId: 'agent-text-1', runId: 'run-1', modelTurnId: 'turn-1' }
            ).state,
            { type: 'agent-run-end', partId: 'agent-run-1', runId: 'run-1', status: 'completed' }
        )
        const lateTool = reduceStreamChunk(
            reduceChunks([
                { type: 'start', messageId: 'assistant-late-tool' },
                { type: 'agent-text-start', partId: 'agent-text-1', runId: 'run-1', modelTurnId: 'turn-1' },
                { type: 'agent-text-end', partId: 'agent-text-1', outcome: 'final_answer', status: 'completed' },
            ]),
            { type: 'tool-start', partId: 'late-tool', toolName: 'search', input: '{}' }
        )

        expect(unknownDelta.fatalError).toMatch(/agent text/i)
        expect(duplicateTurn.fatalError).toMatch(/model turn/i)
        expect(missingProvenance.fatalError).toMatch(/provenance/i)
        expect(lateTool.fatalError).toMatch(/final answer/i)
    })

    it('does not append a replayed Agent text delta with an already applied durable sequence', () => {
        const started = reduceDurableChunk(createStreamMessageState(), { type: 'start', messageId: 'assistant-replay-delta' }, 1).state
        const partStarted = reduceDurableChunk(
            started,
            { type: 'agent-text-start', partId: 'agent-text-1', runId: 'run-1', modelTurnId: 'turn-1' },
            2
        ).state
        const firstDelta = reduceDurableChunk(partStarted, { type: 'agent-text-delta', partId: 'agent-text-1', delta: '一次' }, 3).state
        const replayedDelta = reduceDurableChunk(firstDelta, { type: 'agent-text-delta', partId: 'agent-text-1', delta: '一次' }, 3).state

        expect(getAssistantMessage(replayedDelta)?.parts.find(part => part.type === 'agent-text')).toMatchObject({ text: '一次' })
    })

    it('ignores a replayed Agent text end but fails closed for a later terminal delta', () => {
        const state = reduceChunks([
            { type: 'start', messageId: 'assistant-terminal-agent-text' },
            { type: 'agent-text-start', partId: 'agent-text-1', runId: 'run-1', modelTurnId: 'turn-1' },
            { type: 'agent-text-end', partId: 'agent-text-1', outcome: 'commentary', status: 'completed' },
        ])
        const replayedEnd = reduceDurableChunk(
            state,
            { type: 'agent-text-end', partId: 'agent-text-1', outcome: 'commentary', status: 'completed' },
            3
        )
        const terminalDelta = reduceDurableChunk(
            replayedEnd.state,
            { type: 'agent-text-delta', partId: 'agent-text-1', delta: '不应追加' },
            4
        )

        expect(replayedEnd.fatalError).toBeUndefined()
        expect(terminalDelta.fatalError).toMatch(/no active part/i)
    })

    it('fails closed when finish arrives while an Agent text part is still pending and streaming', () => {
        const state = reduceChunks([
            { type: 'start', messageId: 'assistant-open-agent-text' },
            { type: 'agent-text-start', partId: 'agent-text-1', runId: 'run-1', modelTurnId: 'turn-1' },
            { type: 'agent-text-delta', partId: 'agent-text-1', delta: '尚未收口' },
        ])

        expect(reduceStreamChunk(state, { type: 'finish' }).fatalError).toMatch(/unresolved agent text/i)
    })

    it('preserves cancelled terminal state instead of mapping finish to completed', () => {
        const state = reduceStreamChunk(
            reduceStreamChunk(reduceStreamChunk(createStreamMessageState(), { messageId: 'assistant-cancelled', type: 'start' }).state, {
                input: '{}',
                partId: 'tool-1',
                toolName: 'calculator',
                type: 'tool-start',
            }).state,
            { type: 'finish' },
            'cancelled'
        ).state

        expect(state.messages[0]?.status).toBe('cancelled')
    })

    it('replaces unsafe Resource URIs before they enter the rendered message state', () => {
        const state = reduceChunks([
            { type: 'start', messageId: 'assistant-resource-uri' },
            {
                location: 'remote',
                partId: 'resource-private',
                resourceName: 'Private resource',
                serverId: 'mcp-server',
                source: 'mcp',
                type: 'resource-start',
                uri: 'https://user:password@example.com/private',
            },
            {
                contentPreview: 'private resource body',
                isTruncated: false,
                location: 'remote',
                partId: 'resource-private',
                previewChars: 21,
                resourceName: 'Private resource',
                serverId: 'mcp-server',
                source: 'mcp',
                type: 'resource-end',
                uri: 'http://127.0.0.1/metadata',
            },
        ])

        const resourcePart = getAssistantMessage(state)?.parts.find(part => part.type === 'resource')

        expect(resourcePart).toMatchObject({
            status: 'completed',
            uri: 'resource://unknown',
        })
        expect(JSON.stringify(resourcePart)).not.toContain('password')
        expect(JSON.stringify(resourcePart)).not.toContain('127.0.0.1')
    })

    it('generic trace keeps assistant ordinal, updates retries in place, and deduplicates safe sources', () => {
        const state = reduceChunks([
            { type: 'start', messageId: 'assistant-1' },
            {
                type: 'tool-start',
                action: 'search',
                input: '{"query":"react"}',
                partId: 'tool-search',
                source: 'internal',
                title: '搜索网页',
                toolName: 'web-search',
            },
            {
                type: 'tool-end',
                action: 'search',
                input: '{"query":"react"}',
                output: 'ok',
                partId: 'tool-search',
                sources: [
                    {
                        originTool: 'web-search',
                        sourceId: 'source-1',
                        status: 'discovered',
                        title: 'React',
                        url: 'https://example.com/react',
                    },
                    {
                        originTool: 'web-search',
                        sourceId: 'source-1-retry',
                        status: 'discovered',
                        title: 'React duplicate',
                        url: 'https://example.com/react#section',
                    },
                ],
                toolName: 'web-search',
            },
            {
                type: 'tool-start',
                action: 'read',
                input: '{"url":"https://example.com/react"}',
                partId: 'tool-read',
                source: 'internal',
                title: '读取页面',
                toolName: 'read-url',
            },
            {
                type: 'tool-end',
                action: 'read',
                input: '{"url":"https://example.com/react"}',
                output: 'ok',
                partId: 'tool-read',
                sources: [
                    {
                        originTool: 'read-url',
                        sourceId: 'source-1-read',
                        status: 'read',
                        title: 'React',
                        url: 'https://example.com/react',
                    },
                    {
                        originTool: 'read-url',
                        sourceId: 'unsafe',
                        status: 'read',
                        title: 'unsafe',
                        url: 'javascript:alert(1)',
                    },
                ],
                toolName: 'read-url',
            },
            { type: 'finish' },
        ])

        const assistant = getAssistantMessage(state)
        const trace = buildGeneralAgentTraceView(assistant?.parts ?? [], 'completed')

        expect(trace.rows.map(row => row.id)).toEqual(['tool-search', 'tool-read'])
        expect(trace.rows.map(row => row.ordinal)).toEqual([1, 2])
        expect(trace.searchCount).toBe(1)
        expect(trace.readCount).toBe(1)
        const readTool = trace.rows.find(row => row.id === 'tool-read')

        expect(readTool?.kind).toBe('tool')
        expect(readTool && readTool.kind === 'tool' ? readTool.readSources : undefined).toEqual([
            {
                hostname: 'example.com',
                title: 'React',
                url: 'https://example.com/react',
            },
        ])
    })
    it('hydrated text messages can coexist with later workflow progress parts without public shape changes', () => {
        const hydratedMessages = [
            {
                id: 'hydrated-user',
                role: 'user' as const,
                parts: [{ type: 'text' as const, text: '刷新前问题', format: 'markdown' as const }],
                createdAt: '2026-07-02T10:00:00.000Z',
                status: 'completed' as const,
            },
            {
                id: 'hydrated-assistant',
                role: 'assistant' as const,
                parts: [{ type: 'text' as const, text: '刷新前回答', format: 'markdown' as const }],
                createdAt: '2026-07-02T10:00:01.000Z',
                status: 'completed' as const,
            },
        ]
        const state = [
            { type: 'start' as const, messageId: 'assistant-workflow-after-hydrate' },
            {
                type: 'workflow-progress-start' as const,
                partId: 'workflow-progress-part',
                workflowId: 'delivery-chain-run-1',
                workflowKind: 'delivery-chain',
                title: '正在生成交付计划...',
            },
            { type: 'finish' as const },
        ].reduce((current, chunk) => reduceStreamChunk(current, chunk).state, createStreamMessageState(hydratedMessages))

        expect(state.messages[0]).toMatchObject({
            id: 'hydrated-user',
            parts: [{ type: 'text' }],
        })
        expect(state.messages[2]?.parts[0]).toMatchObject({
            type: 'workflow-progress',
            workflowKind: 'delivery-chain',
        })
    })

    it('hydrated tool / Tasklist / Delivery final turns 仍保持普通 text message shape', () => {
        const state = createStreamMessageState([
            {
                id: 'hydrated-tool-user',
                role: 'user' as const,
                parts: [{ type: 'text' as const, text: '帮我执行工具', format: 'markdown' as const }],
                createdAt: '2026-07-02T10:00:00.000Z',
                status: 'completed' as const,
            },
            {
                id: 'hydrated-tool-assistant',
                role: 'assistant' as const,
                parts: [{ type: 'text' as const, text: 'tool final answer', format: 'markdown' as const }],
                createdAt: '2026-07-02T10:00:01.000Z',
                status: 'completed' as const,
            },
            {
                id: 'hydrated-tasklist-assistant',
                role: 'assistant' as const,
                parts: [{ type: 'text' as const, text: '已生成任务清单摘要。', format: 'markdown' as const }],
                createdAt: '2026-07-02T10:00:02.000Z',
                status: 'completed' as const,
            },
            {
                id: 'hydrated-delivery-assistant',
                role: 'assistant' as const,
                parts: [{ type: 'text' as const, text: '# Delivery Chain Report', format: 'markdown' as const }],
                createdAt: '2026-07-02T10:00:03.000Z',
                status: 'completed' as const,
            },
        ])

        expect(state.messages).toHaveLength(4)
        expect(state.messages.every(message => message.parts.every(part => part.type === 'text'))).toBe(true)
    })

    it('按 chunk 顺序聚合 text 和 tool part', () => {
        let state = reduceChunks([
            { type: 'start', messageId: 'assistant-1' },
            { type: 'text-start', partId: 'text-1' },
        ])

        state = reduceStreamTextDeltas(state, [
            {
                delta: '先输出正文。',
                messageId: 'assistant-1',
                partId: 'text-1',
                partType: 'text',
            },
        ]).state

        state = reduceStreamChunk(state, {
            type: 'tool-start',
            input: 'value=1, from=kg, to=m',
            partId: 'tool-1',
            toolName: 'unit-convert',
        }).state

        const assistantMessage = getAssistantMessage(state)

        expect(assistantMessage?.parts.map(part => part.type)).toEqual(['text', 'tool'])
        expect(assistantMessage?.parts[0]).toMatchObject({
            text: '先输出正文。',
            type: 'text',
        })
        expect(assistantMessage?.parts[1]).toMatchObject({
            status: 'called',
            toolName: 'unit-convert',
            type: 'tool',
        })
    })

    it('error(scope=tool) 只更新对应 tool part 为 failed', () => {
        const state = reduceChunks([
            { type: 'start', messageId: 'assistant-1' },
            {
                type: 'tool-start',
                input: 'value=1, from=kg, to=m',
                partId: 'tool-1',
                toolName: 'unit-convert',
            },
            {
                type: 'error',
                errorCode: 'TOOL_EXECUTION_FAILED',
                input: 'value=1, from=kg, to=m',
                message: '单位类型不兼容。',
                partId: 'tool-1',
                retryable: false,
                scope: 'tool',
                toolName: 'unit-convert',
            },
        ])

        const toolPart = getAssistantMessage(state)?.parts.find(part => part.type === 'tool')

        expect(toolPart).toMatchObject({
            error: '单位类型不兼容。',
            status: 'failed',
            type: 'tool',
        })
    })

    it('runtime/request error 返回 fatalError 且保留 active stream', () => {
        const state = reduceChunks([{ type: 'start', messageId: 'assistant-runtime-error' }])
        const result = reduceStreamChunk(state, {
            type: 'error',
            errorCode: 'MODEL_STREAM_FAILED',
            message: 'Model streaming failed.',
            retryable: true,
            scope: 'runtime',
            stage: 'runtime',
        })

        expect(result.fatalError).toBe('Model streaming failed.')
        expect(result.state.activeStream.messageId).toBe('assistant-runtime-error')
    })

    it('workflow progress chunks 会按 stepId 聚合并在结束后默认折叠', () => {
        const state = reduceChunks([
            { type: 'start', messageId: 'assistant-workflow-progress' },
            {
                type: 'workflow-progress-start',
                partId: 'workflow-progress-part',
                workflowId: 'delivery-chain-run-1',
                workflowKind: 'delivery-chain',
                title: '正在生成交付计划...',
            },
            {
                type: 'workflow-progress-step',
                partId: 'workflow-progress-part',
                workflowId: 'delivery-chain-run-1',
                stepId: 'load',
                title: '读取上下文',
                status: 'running',
                summary: '开始读取上下文',
                details: ['读取规则：plan-rubric.md、task-rubric.md、review-rubric.md'],
            },
            {
                type: 'workflow-progress-step',
                partId: 'workflow-progress-part',
                workflowId: 'delivery-chain-run-1',
                stepId: 'load',
                title: '读取上下文',
                status: 'completed',
                summary: '已读取 demo 上下文 6 项',
                durationMs: 1200,
            },
            {
                type: 'workflow-progress-step',
                partId: 'workflow-progress-part',
                workflowId: 'delivery-chain-run-1',
                stepId: 'plan',
                title: '方案规划',
                status: 'running',
                summary: '开始方案规划',
                details: ['调用模型：生成方案 (plan)'],
            },
            {
                type: 'workflow-progress-end',
                partId: 'workflow-progress-part',
                workflowId: 'delivery-chain-run-1',
                status: 'completed',
                durationMs: 6250,
            },
        ])

        const workflowPart = getAssistantMessage(state)?.parts.find(part => part.type === 'workflow-progress')

        expect(workflowPart).toMatchObject({
            type: 'workflow-progress',
            workflowId: 'delivery-chain-run-1',
            workflowKind: 'delivery-chain',
            status: 'completed',
            visibility: 'collapsed',
            durationMs: 6250,
            steps: [
                {
                    id: 'load',
                    status: 'completed',
                    summary: '已读取 demo 上下文 6 项',
                    details: ['读取规则：plan-rubric.md、task-rubric.md、review-rubric.md'],
                },
                {
                    id: 'plan',
                    status: 'running',
                    details: ['调用模型：生成方案 (plan)'],
                },
            ],
        })
    })

    it('finish 会清理空 assistant 占位并重置 active stream', () => {
        const state = reduceChunks([{ type: 'start', messageId: 'assistant-empty' }, { type: 'finish' }])

        expect(state.messages).toHaveLength(0)
        expect(state.activeStream).toMatchObject({
            messageId: null,
            reasoningPartId: null,
            textPartId: null,
        })
    })

    it('按 runId 聚合 ImageBrief 和同源临时图片结果，且 finish 后可安全重放', () => {
        const imageBriefChunk: ChatStreamChunk = {
            partId: 'image-brief-run-1',
            runId: 'run-1',
            summary: {
                assumptions: ['使用自然光'],
                avoid: ['水印'],
                intent: '展示安静的湖畔',
                mustInclude: ['湖泊'],
                subjects: ['湖泊'],
            },
            type: 'image-brief',
        }
        const imageResultChunk: ChatStreamChunk = {
            contentPath: '/api/chat/runs/run-1/image',
            expiresAt: '2026-07-05T10:10:00.000Z',
            mimeType: 'image/jpeg',
            partId: 'image-result-run-1',
            runId: 'run-1',
            suggestedFileName: 'ai-mind-image-run-1.jpg',
            temporary: true,
            type: 'image-result-ready',
        }
        const state = reduceChunks([
            { type: 'start', messageId: 'assistant-image' },
            imageBriefChunk,
            imageBriefChunk,
            imageResultChunk,
            imageResultChunk,
            { type: 'finish' },
        ])
        const assistantMessage = getAssistantMessage(state)

        expect(assistantMessage).toMatchObject({
            id: 'assistant-image',
            status: 'completed',
        })
        expect(assistantMessage?.parts).toEqual([
            expect.objectContaining({
                runId: 'run-1',
                type: 'image-brief',
            }),
            expect.objectContaining({
                contentPath: '/api/chat/runs/run-1/image',
                runId: 'run-1',
                type: 'image-result',
            }),
        ])
        expect(assistantMessage?.parts).not.toContainEqual(expect.objectContaining({ providerUrl: expect.anything() }))
    })

    it('agent-interrupt 会写入当前 assistant message 并让 finish 保持 paused', () => {
        const state = reduceChunks([
            { type: 'start', messageId: 'assistant-hitl' },
            {
                agentName: 'version-plan-to-tasklist-agent',
                assistantMessageId: 'assistant-hitl',
                interruptId: 'interrupt-strategy',
                interruptKind: 'strategy_review',
                payload: {
                    allowedDecisions: ['approve', 'edit', 'reject', 'respond'],
                    data: {
                        planUri: 'demo://version-plans/v0.3.0.md',
                        reviewRound: 1,
                        strategy: {
                            granularity: 'medium',
                            grouping: 'by_phase',
                            priorityFocus: ['core_runtime'],
                            stepCountRange: '5-8',
                        },
                    },
                    kind: 'strategy_review',
                    nodeName: 'reviewTasklistStrategy',
                    runId: 'run-hitl',
                    threadId: 'tasklist-agent:c1:run-hitl',
                },
                runId: 'run-hitl',
                threadId: 'tasklist-agent:c1:run-hitl',
                type: 'agent-interrupt',
            },
            { type: 'finish' },
        ])

        const assistantMessage = getAssistantMessage(state)
        const interruptPart = assistantMessage?.parts.find(part => part.type === 'agent-interrupt')

        expect(assistantMessage?.status).toBe('paused')
        expect(interruptPart).toMatchObject({
            interruptId: 'interrupt-strategy',
            interruptKind: 'strategy_review',
            status: 'pending',
            type: 'agent-interrupt',
        })
        expect(state.activeStream.messageId).toBeNull()
    })

    it('duplicate agent-interrupt chunk 不重复创建审核卡', () => {
        const interruptChunk: ChatStreamChunk = {
            agentName: 'version-plan-to-tasklist-agent',
            assistantMessageId: 'assistant-hitl',
            interruptId: 'interrupt-strategy',
            interruptKind: 'strategy_review',
            payload: {
                allowedDecisions: ['approve', 'edit', 'reject', 'respond'],
                data: {
                    planUri: 'demo://version-plans/v0.3.0.md',
                    reviewRound: 1,
                    strategy: {
                        granularity: 'medium',
                        grouping: 'by_phase',
                        priorityFocus: ['core_runtime'],
                        stepCountRange: '5-8',
                    },
                },
                kind: 'strategy_review',
                nodeName: 'reviewTasklistStrategy',
                runId: 'run-hitl',
                threadId: 'tasklist-agent:c1:run-hitl',
            },
            runId: 'run-hitl',
            threadId: 'tasklist-agent:c1:run-hitl',
            type: 'agent-interrupt',
        }
        const state = reduceChunks([{ type: 'start', messageId: 'assistant-hitl' }, interruptChunk, interruptChunk])
        const assistantMessage = getAssistantMessage(state)

        expect(assistantMessage?.parts.filter(part => part.type === 'agent-interrupt')).toHaveLength(1)
        expect(assistantMessage?.status).toBe('paused')
    })

    it('agent-resume 会把 active stream 指回原 assistant message，后续 artifact 继续追加到同一消息', () => {
        const state = reduceChunks([
            { type: 'start', messageId: 'assistant-resume' },
            {
                agentName: 'version-plan-to-tasklist-agent',
                assistantMessageId: 'assistant-resume',
                interruptId: 'interrupt-strategy',
                interruptKind: 'strategy_review',
                payload: {
                    allowedDecisions: ['approve', 'edit', 'reject', 'respond'],
                    data: {
                        planUri: 'demo://version-plans/v0.3.0.md',
                        reviewRound: 1,
                        strategy: {
                            granularity: 'medium',
                            grouping: 'by_phase',
                            priorityFocus: ['core_runtime'],
                            stepCountRange: '5-8',
                        },
                    },
                    kind: 'strategy_review',
                    nodeName: 'reviewTasklistStrategy',
                    runId: 'run-resume',
                    threadId: 'tasklist-agent:c1:run-resume',
                },
                runId: 'run-resume',
                threadId: 'tasklist-agent:c1:run-resume',
                type: 'agent-interrupt',
            },
            { type: 'finish' },
            {
                agentName: 'version-plan-to-tasklist-agent',
                assistantMessageId: 'assistant-resume',
                interruptId: 'interrupt-strategy',
                runId: 'run-resume',
                threadId: 'tasklist-agent:c1:run-resume',
                type: 'agent-resume',
            },
            {
                type: 'artifact-start',
                artifactId: 'artifact-resumed',
                artifactKind: 'tasklist',
                artifactType: 'text',
                format: 'markdown',
                title: 'Tasklist',
            },
            {
                type: 'artifact-delta',
                artifactId: 'artifact-resumed',
                delta: '# Resumed Tasklist\n',
            },
            { type: 'finish' },
        ])

        const assistantMessage = getAssistantMessage(state)
        const interruptPart = assistantMessage?.parts.find(part => part.type === 'agent-interrupt')

        expect(assistantMessage?.id).toBe('assistant-resume')
        expect(assistantMessage?.status).toBe('completed')
        expect(interruptPart).toMatchObject({
            interruptId: 'interrupt-strategy',
            status: 'decided',
        })
        expect(assistantMessage?.artifacts?.[0]).toMatchObject({
            artifactId: 'artifact-resumed',
            content: '# Resumed Tasklist\n',
        })
    })

    it('artifact chunks 聚合到 message.artifacts', () => {
        const state = reduceChunks([
            { type: 'start', messageId: 'assistant-artifact' },
            {
                type: 'artifact-start',
                artifactId: 'artifact-1',
                artifactKind: 'tasklist',
                artifactType: 'text',
                format: 'markdown',
                title: 'Tasklist',
            },
            {
                type: 'artifact-delta',
                artifactId: 'artifact-1',
                delta: '# Step 1\n',
            },
            {
                type: 'artifact-end',
                artifactId: 'artifact-1',
                metadata: {
                    charCount: 9,
                },
                status: 'completed',
            },
        ])

        expect(getAssistantMessage(state)?.artifacts?.[0]).toMatchObject({
            artifactId: 'artifact-1',
            content: '# Step 1\n',
            metadata: {
                charCount: 9,
            },
            status: 'completed',
            title: 'Tasklist',
        })
    })

    it('graph node start/end 按 runId 聚合到 agent-graph part', () => {
        const state = reduceChunks([
            { type: 'start', messageId: 'assistant-graph-node' },
            {
                agentName: 'version-plan-to-tasklist-agent',
                nodeId: 'readVersionPlan',
                partId: 'graph-node-read',
                runId: 'run-graph',
                stepIndex: 1,
                threadId: 'tasklist-agent:c1:run-graph',
                title: '读取版本方案',
                type: 'agent-graph-node-start',
            },
            {
                agentName: 'version-plan-to-tasklist-agent',
                durationMs: 12,
                nodeId: 'readVersionPlan',
                partId: 'graph-node-read',
                runId: 'run-graph',
                severity: 'info',
                status: 'completed',
                summary: '已读取 version plan。',
                threadId: 'tasklist-agent:c1:run-graph',
                type: 'agent-graph-node-end',
            },
        ])

        const agentPart = getAssistantMessage(state)?.parts.find(part => part.type === 'agent-graph')

        expect(agentPart).toMatchObject({
            agentName: 'version-plan-to-tasklist-agent',
            graph: {
                nodes: [
                    {
                        durationMs: 12,
                        nodeId: 'readVersionPlan',
                        patchSummaries: [],
                        status: 'completed',
                        summary: '已读取 version plan。',
                        title: '读取版本方案',
                    },
                ],
                runtime: 'LangGraph',
            },
            runId: 'run-graph',
            status: 'completed',
            type: 'agent-graph',
        })
    })

    it('graph node end 保留 warning severity，供 trace 面板渲染警告样式', () => {
        const state = reduceChunks([
            { type: 'start', messageId: 'assistant-graph-warning' },
            {
                agentName: 'version-plan-to-tasklist-agent',
                nodeId: 'validateTasklistV1',
                partId: 'graph-node-warning',
                runId: 'run-graph-warning',
                stepIndex: 1,
                threadId: 'tasklist-agent:c1:run-graph-warning',
                title: '校验 v1 草稿',
                type: 'agent-graph-node-start',
            },
            {
                agentName: 'version-plan-to-tasklist-agent',
                durationMs: 18,
                nodeId: 'validateTasklistV1',
                partId: 'graph-node-warning',
                runId: 'run-graph-warning',
                severity: 'warning',
                status: 'completed',
                summary: 'v1 结构校验：warning，评分 90。',
                threadId: 'tasklist-agent:c1:run-graph-warning',
                type: 'agent-graph-node-end',
            },
        ])

        const agentPart = getAssistantMessage(state)?.parts.find(part => part.type === 'agent-graph')

        expect(agentPart).toMatchObject({
            graph: {
                nodes: [
                    {
                        nodeId: 'validateTasklistV1',
                        severity: 'warning',
                        status: 'completed',
                    },
                ],
            },
        })
    })

    it('graph route 追加到同一次 Agent run', () => {
        const state = reduceChunks([
            { type: 'start', messageId: 'assistant-graph-route' },
            {
                agentName: 'version-plan-to-tasklist-agent',
                nodeId: 'planningDecision',
                partId: 'graph-node-decision',
                runId: 'run-graph',
                stepIndex: 1,
                threadId: 'tasklist-agent:c1:run-graph',
                title: '规划决策',
                type: 'agent-graph-node-start',
            },
            {
                agentName: 'version-plan-to-tasklist-agent',
                fromNodeId: 'planningDecision',
                partId: 'graph-route',
                reason: '输入已满足任务清单生成条件。',
                routeLabel: 'proceed_to_tasklist_strategy',
                runId: 'run-graph',
                threadId: 'tasklist-agent:c1:run-graph',
                toNodeId: 'decideTasklistStrategy',
                type: 'agent-graph-route',
            },
        ])

        const agentPart = getAssistantMessage(state)?.parts.find(part => part.type === 'agent-graph')

        expect(agentPart).toMatchObject({
            graph: {
                routes: [
                    {
                        fromNodeId: 'planningDecision',
                        reason: '输入已满足任务清单生成条件。',
                        routeLabel: 'proceed_to_tasklist_strategy',
                        toNodeId: 'decideTasklistStrategy',
                    },
                ],
            },
        })
    })

    it('graph state patch summary 挂到对应 node，且不会生成普通 text part', () => {
        const state = reduceChunks([
            { type: 'start', messageId: 'assistant-graph-patch' },
            {
                agentName: 'version-plan-to-tasklist-agent',
                nodeId: 'decideWarningDisposition',
                partId: 'graph-node-warning',
                runId: 'run-graph',
                stepIndex: 1,
                threadId: 'tasklist-agent:c1:run-graph',
                title: '决定 warning 处理',
                type: 'agent-graph-node-start',
            },
            {
                agentName: 'version-plan-to-tasklist-agent',
                nodeId: 'decideWarningDisposition',
                partId: 'graph-patch',
                patchSummary: 'warning 处理：fixNow 1，manualReview 2。',
                runId: 'run-graph',
                threadId: 'tasklist-agent:c1:run-graph',
                type: 'agent-graph-state-patch',
            },
        ])

        const assistantMessage = getAssistantMessage(state)
        const agentPart = assistantMessage?.parts.find(part => part.type === 'agent-graph')

        expect(assistantMessage?.parts.some(part => part.type === 'text')).toBe(false)
        expect(agentPart).toMatchObject({
            graph: {
                nodes: [
                    {
                        nodeId: 'decideWarningDisposition',
                        patchSummaries: ['warning 处理：fixNow 1，manualReview 2。'],
                    },
                ],
            },
        })
    })

    it('graph debug summary 合并到同一次 Agent run，且不会生成普通 text part', () => {
        const state = reduceChunks([
            { type: 'start', messageId: 'assistant-graph-debug' },
            {
                agentName: 'version-plan-to-tasklist-agent',
                partId: 'graph-debug-summary',
                runId: 'run-graph',
                summary: {
                    checkpointMode: 'memory',
                    currentNode: 'emitFinalArtifact',
                    decision: {
                        type: 'proceed_to_tasklist_strategy',
                    },
                    draftRevisions: 1,
                    lastRoute: {
                        fromNodeId: 'decideWarningDisposition',
                        label: 'no_auto_revision',
                        toNodeId: 'evaluateRevisionEffect',
                    },
                    manualReviewItemCount: 1,
                    maxDraftRevisions: 1,
                    maxOptionalContextReads: 1,
                    maxSteps: 12,
                    optionalContextReads: 0,
                    readiness: {
                        status: 'ready',
                    },
                    runId: 'run-graph',
                    runtimeMode: 'graph',
                    stepCount: 8,
                    threadId: 'tasklist-agent:c1:run-graph',
                    validationV1: {
                        score: 96,
                        status: 'pass',
                    },
                    visitedNodes: ['readVersionPlan', 'emitFinalArtifact'],
                },
                threadId: 'tasklist-agent:c1:run-graph',
                type: 'agent-graph-debug-summary',
            },
        ])

        const assistantMessage = getAssistantMessage(state)
        const agentPart = assistantMessage?.parts.find(part => part.type === 'agent-graph')

        expect(assistantMessage?.parts.some(part => part.type === 'text')).toBe(false)
        expect(agentPart).toMatchObject({
            graph: {
                debugSummary: {
                    checkpointMode: 'memory',
                    currentNode: 'emitFinalArtifact',
                    runId: 'run-graph',
                    threadId: 'tasklist-agent:c1:run-graph',
                    visitedNodes: ['readVersionPlan', 'emitFinalArtifact'],
                },
                nodes: [],
                routes: [],
                runtime: 'LangGraph',
            },
        })
    })
})
