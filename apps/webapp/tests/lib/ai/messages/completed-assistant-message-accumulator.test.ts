import { describe, expect, it } from 'vitest'

import {
    CompletedAssistantMessageAccumulator,
    createCompletedAssistantMessageCandidate,
} from '@/lib/ai/messages/completed-assistant-message-accumulator'
import type { StreamEventEnvelopeDto } from '@/lib/ai/stream-recovery/contracts'

const baseInput = {
    assistantMessageId: 'msg_1',
    conversationId: 'conv_1',
    ownerSessionHash: 'a'.repeat(64),
    streamRunId: 'run_1',
    createdAt: '2026-09-30T12:00:00.000Z',
    parts: [{ id: 'answer', type: 'text', text: '你好，世界', format: 'markdown' }],
    role: 'assistant',
    sourceRunKind: 'chat',
} as const
const { parts: _parts, ...accumulatorInput } = baseInput

function envelope(sequence: number, payload: StreamEventEnvelopeDto['payload']): StreamEventEnvelopeDto {
    return {
        eventId: `evt_${sequence}`,
        eventKind: payload.type === 'run-status' ? 'lifecycle' : 'chunk',
        payload,
        protocolVersion: 1,
        runId: 'run_1',
        sequence,
    }
}

describe('completed-assistant-message-accumulator', () => {
    const image = {
        type: 'image-result-ready' as const,
        partId: 'image-result-run_1',
        runId: 'run_1',
        contentPath: '/api/chat/runs/run_1/image',
        expiresAt: '2026-12-13T10:10:00.000Z',
        suggestedFileName: 'ai-mind-image-run_1.png',
        temporary: true as const,
    }

    it('persists and deduplicates only the parent run public image reference with final text', () => {
        const accumulator = new CompletedAssistantMessageAccumulator(accumulatorInput)
        accumulator.appendEnvelope(envelope(1, image))
        accumulator.appendEnvelope(envelope(2, image))
        accumulator.appendEnvelope(envelope(3, { type: 'text-start', partId: 'answer' }))
        accumulator.appendEnvelope(envelope(4, { type: 'text-delta', partId: 'answer', delta: '图片已生成。' }))
        accumulator.appendEnvelope(envelope(5, { type: 'text-end', partId: 'answer' }))
        const { partId, type: _type, ...metadata } = image

        expect(accumulator.createCandidate().parts).toEqual([
            { id: 'answer', type: 'text', text: '图片已生成。', format: 'markdown' },
            { ...metadata, id: partId, type: 'image-result' },
        ])
    })

    it('rejects image-only completion, mismatched parent identity and unsafe image metadata', () => {
        const accumulator = new CompletedAssistantMessageAccumulator(accumulatorInput)
        accumulator.appendEnvelope(envelope(1, image))
        expect(() => accumulator.createCandidate()).toThrow()
        const { partId, type: _type, ...metadata } = image
        const resultPart = { ...metadata, id: partId, type: 'image-result' }

        for (const patch of [
            { providerUrl: 'https://example.com/private' },
            { contentPath: '/api/chat/runs/other/image' },
            { suggestedFileName: '../private.png' },
            { expiresAt: 'invalid' },
            { runId: 'other', contentPath: '/api/chat/runs/other/image' },
        ]) {
            expect(() =>
                createCompletedAssistantMessageCandidate({
                    ...baseInput,
                    terminalSequence: 2,
                    parts: [...baseInput.parts, { ...resultPart, ...patch }],
                })
            ).toThrow()
        }
        expect(() =>
            createCompletedAssistantMessageCandidate({
                ...baseInput,
                terminalSequence: 2,
                parts: [...baseInput.parts, resultPart, resultPart],
            })
        ).toThrow()
    })

    it('recovers one saved image and one Markdown file without duplicating replayed references', () => {
        const accumulator = new CompletedAssistantMessageAccumulator(accumulatorInput)
        const baseFile = {
            type: 'generated-file-ready' as const,
            runId: 'run_1',
            archivedAt: '2026-12-13T10:10:00.000Z',
            expiresAt: '2026-12-20T10:10:00.000Z',
            byteLength: 42,
        }
        const savedImage = {
            ...baseFile,
            partId: 'saved-image',
            artifactId: '4017daa4-f344-4128-922a-6f94c2296ae9',
            kind: 'image' as const,
            mimeType: 'image/png' as const,
            fileName: '图像.png',
        }
        const markdown = {
            ...baseFile,
            partId: 'saved-markdown',
            artifactId: '18489717-e3f0-49db-8479-1ffda4e9a75a',
            kind: 'markdown' as const,
            mimeType: 'text/markdown' as const,
            fileName: '文档.md',
        }
        for (const [index, chunk] of [savedImage, markdown, { ...markdown, partId: 'duplicate' }].entries()) {
            accumulator.appendEnvelope(envelope(index + 1, chunk))
        }
        expect(accumulator.createCandidate().parts).toEqual([
            expect.objectContaining({ type: 'generated-file', artifactId: savedImage.artifactId, kind: 'image' }),
            expect.objectContaining({ type: 'generated-file', artifactId: markdown.artifactId, kind: 'markdown' }),
        ])
    })

    it('accumulates interleaved projected text events in first-part order and ignores non-text public events', () => {
        const accumulator = new CompletedAssistantMessageAccumulator(accumulatorInput)
        const payloads: StreamEventEnvelopeDto['payload'][] = [
            { type: 'start', messageId: 'msg_1' },
            { type: 'text-start', partId: 'answer' },
            { type: 'text-delta', partId: 'answer', delta: '你好' },
            { type: 'reasoning-delta', partId: 'thought', delta: 'private reasoning' },
            { type: 'tool-start', partId: 'tool', toolName: 'search', input: 'internal query' },
            { type: 'agent-text-delta', partId: 'agent', delta: 'internal agent text' },
            { type: 'artifact-delta', artifactId: 'artifact', delta: 'internal artifact' },
            { type: 'error', scope: 'tool', errorCode: 'TOOL_EXECUTION_FAILED', retryable: false, message: 'internal error' },
            { type: 'run-status', status: 'running', message: 'internal lifecycle' },
            {
                type: 'agent-graph-state-patch',
                partId: 'graph',
                runId: 'run_1',
                threadId: 'thread_1',
                agentName: 'agent',
                nodeId: 'node_1',
                patchSummary: 'internal graph',
            },
            { type: 'text-start', partId: 'followup' },
            { type: 'text-delta', partId: 'followup', delta: '世界' },
            { type: 'text-delta', partId: 'answer', delta: '，' },
            { type: 'text-end', partId: 'followup' },
            { type: 'text-end', partId: 'answer' },
            { type: 'text-start', partId: 'blank' },
            { type: 'text-end', partId: 'blank' },
        ]

        payloads.forEach((payload, index) => accumulator.appendEnvelope(envelope(index + 1, payload)))
        const candidate = accumulator.createCandidate({ terminalSequence: 18 })

        expect(candidate.terminalSequence).toBe(18)
        expect(candidate.parts).toEqual([
            { id: 'answer', type: 'text', text: '你好，', format: 'markdown' },
            { id: 'followup', type: 'text', text: '世界', format: 'markdown' },
        ])
        expect(new TextDecoder().decode(candidate.canonicalPayloadBytes)).toBe(
            '{"id":"msg_1","role":"assistant","parts":[{"id":"answer","type":"text","text":"你好，","format":"markdown"},{"id":"followup","type":"text","text":"世界","format":"markdown"}],"createdAt":"2026-09-30T12:00:00.000Z"}'
        )
    })

    it('requires the configured run and continuous sequence before accepting projected events', () => {
        const accumulator = new CompletedAssistantMessageAccumulator(accumulatorInput)
        accumulator.appendEnvelope(envelope(1, { type: 'start', messageId: 'msg_1' }))

        expect(() => accumulator.appendEnvelope({ ...envelope(2, { type: 'text-start', partId: 'answer' }), runId: 'other' })).toThrow()
        expect(() => accumulator.appendEnvelope(envelope(3, { type: 'text-start', partId: 'answer' }))).toThrow()
        accumulator.appendEnvelope(envelope(2, { type: 'text-start', partId: 'answer' }))
        expect(() => accumulator.appendEnvelope(envelope(2, { type: 'text-delta', partId: 'answer', delta: 'duplicate' }))).toThrow()
        expect(() => accumulator.appendEnvelope(envelope(3, { type: 'start', messageId: 'other' }))).toThrow()
        accumulator.appendEnvelope(envelope(3, { type: 'text-delta', partId: 'answer', delta: 'answer' }))
        accumulator.appendEnvelope(envelope(4, { type: 'text-end', partId: 'answer' }))

        expect(accumulator.createCandidate().terminalSequence).toBe(5)
    })

    it('refuses an unfinished text part, empty result, or a non-next explicit terminal sequence', () => {
        const unfinished = new CompletedAssistantMessageAccumulator(accumulatorInput)
        unfinished.appendEnvelope(envelope(1, { type: 'text-start', partId: 'answer' }))
        unfinished.appendEnvelope(envelope(2, { type: 'text-delta', partId: 'answer', delta: 'answer' }))
        expect(() => unfinished.createCandidate()).toThrow()

        const empty = new CompletedAssistantMessageAccumulator(accumulatorInput)
        empty.appendEnvelope(envelope(1, { type: 'reasoning-delta', partId: 'thought', delta: 'private' }))
        expect(() => empty.createCandidate()).toThrow()

        unfinished.appendEnvelope(envelope(3, { type: 'text-end', partId: 'answer' }))
        expect(() => unfinished.createCandidate({ terminalSequence: 5 })).toThrow()
        expect(unfinished.createCandidate({ terminalSequence: 4 }).parts).toEqual([
            { id: 'answer', type: 'text', text: 'answer', format: 'markdown' },
        ])
    })

    it('accepts completed public assistant text and emits stable UTF-8 public message bytes', () => {
        const candidate = createCompletedAssistantMessageCandidate({
            terminalSequence: 7,
            ...baseInput,
        })
        const reordered = createCompletedAssistantMessageCandidate({
            parts: [{ format: 'markdown', text: '你好，世界', type: 'text', id: 'answer' }],
            createdAt: baseInput.createdAt,
            sourceRunKind: 'chat',
            role: 'assistant',
            ownerSessionHash: baseInput.ownerSessionHash,
            conversationId: baseInput.conversationId,
            streamRunId: baseInput.streamRunId,
            assistantMessageId: baseInput.assistantMessageId,
            terminalSequence: 7,
        })
        const expected =
            '{"id":"msg_1","role":"assistant","parts":[{"id":"answer","type":"text","text":"你好，世界","format":"markdown"}],"createdAt":"2026-09-30T12:00:00.000Z"}'

        expect(candidate).toMatchObject({
            assistantMessageId: 'msg_1',
            conversationId: 'conv_1',
            ownerSessionHash: baseInput.ownerSessionHash,
            streamRunId: 'run_1',
            role: 'assistant',
            sourceRunKind: 'chat',
            createdAt: baseInput.createdAt,
            terminalSequence: 7,
            parts: [{ id: 'answer', type: 'text', text: '你好，世界', format: 'markdown' }],
        })
        expect(new TextDecoder().decode(candidate.canonicalPayloadBytes)).toBe(expected)
        expect(Array.from(candidate.canonicalPayloadBytes)).toEqual(Array.from(new TextEncoder().encode(expected)))
        expect(Array.from(reordered.canonicalPayloadBytes)).toEqual(Array.from(candidate.canonicalPayloadBytes))
    })

    it('allocates the next completed terminal sequence when given the previous sequence', () => {
        const candidate = createCompletedAssistantMessageCandidate({ ...baseInput, lastSequence: 6 })
        expect(candidate.terminalSequence).toBe(7)
    })

    it.each([
        { name: 'no parts', patch: { parts: [] } },
        { name: 'blank text', patch: { parts: [{ type: 'text', text: '   ', format: 'markdown' }] } },
        { name: 'pending part', patch: { parts: [{ type: 'text', text: 'answer', format: 'markdown', status: 'pending' }] } },
        { name: 'streaming part', patch: { parts: [{ type: 'text', text: 'answer', format: 'markdown', status: 'streaming' }] } },
        { name: 'interrupted part', patch: { parts: [{ type: 'text', text: 'answer', format: 'markdown', status: 'interrupted' }] } },
        { name: 'incomplete message status', patch: { status: 'streaming' } },
        { name: 'reasoning', patch: { parts: [{ type: 'reasoning', text: 'private thought', format: 'markdown' }] } },
        { name: 'tool input', patch: { parts: [{ type: 'tool', toolName: 'search', input: '{"apiKey":"secret"}', status: 'completed' }] } },
        { name: 'raw chunk', patch: { parts: [{ type: 'text', text: 'answer', format: 'markdown', rawChunk: { delta: 'internal' } }] } },
        { name: 'graph state', patch: { parts: [{ type: 'text', text: 'answer', format: 'markdown', graphState: { messages: [] } }] } },
        { name: 'nested secret', patch: { parts: [{ type: 'text', text: 'answer', format: 'markdown', metadata: { secret: 'hidden' } }] } },
        { name: 'nested apiKey', patch: { parts: [{ type: 'text', text: 'answer', format: 'markdown', metadata: { apiKey: 'hidden' } }] } },
        { name: 'Redis metadata', patch: { redisStreamId: '7-0' } },
        { name: 'secret-like text', patch: { parts: [{ type: 'text', text: 'apiKey=hidden', format: 'markdown' }] } },
    ])('rejects $name', ({ patch }) => {
        expect(() => createCompletedAssistantMessageCandidate({ ...baseInput, terminalSequence: 7, ...patch })).toThrow()
    })

    it.each([
        { terminalSequence: 0 },
        { terminalSequence: -1 },
        { terminalSequence: 1.5 },
        { lastSequence: -1 },
        { lastSequence: Number.MAX_SAFE_INTEGER },
        { lastSequence: 6, terminalSequence: 7 },
        {},
    ])('rejects ambiguous or invalid terminal sequence input %j', patch => {
        expect(() => createCompletedAssistantMessageCandidate({ ...baseInput, ...patch })).toThrow()
    })
})
