import { z } from 'zod'

import { completedAssistantPartsSchema, type StreamEventEnvelopeDto, streamEventEnvelopeSchema } from '@/lib/ai/stream-recovery/contracts'

const completedAssistantMessageIdentitySchema = z
    .object({
        assistantMessageId: z.string().trim().min(1),
        conversationId: z.string().trim().min(1),
        ownerSessionHash: z.string().regex(/^[a-f0-9]{64}$/),
        streamRunId: z.string().trim().min(1),
        createdAt: z.string().datetime({ offset: true }),
        role: z.literal('assistant'),
        sourceRunKind: z.literal('chat'),
    })
    .strict()

const completedAssistantMessageInputSchema = completedAssistantMessageIdentitySchema
    .extend({
        parts: completedAssistantPartsSchema,
        lastSequence: z
            .number()
            .int()
            .nonnegative()
            .max(Number.MAX_SAFE_INTEGER - 1)
            .optional(),
        terminalSequence: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
    })
    .strict()
    .refine(value => (value.lastSequence === undefined) !== (value.terminalSequence === undefined), {
        message: 'Provide exactly one completed terminal sequence or previous sequence.',
    })
    .refine(
        value =>
            value.parts.every(part => (part.type !== 'image-result' && part.type !== 'generated-file') || part.runId === value.streamRunId),
        {
            message: 'Completed file must belong to its parent run.',
            path: ['parts'],
        }
    )

type AccumulatedTextPart = { text: string; ended: boolean }
type CompletedTool = Extract<z.infer<typeof completedAssistantPartsSchema>[number], { type: 'tool' }>
type CompletedImage = Extract<z.infer<typeof completedAssistantPartsSchema>[number], { type: 'image-result' }>
type CompletedGeneratedFile = Extract<z.infer<typeof completedAssistantPartsSchema>[number], { type: 'generated-file' }>

export class CompletedAssistantMessageAccumulator {
    private readonly identity: z.infer<typeof completedAssistantMessageIdentitySchema>
    private readonly textParts = new Map<string, AccumulatedTextPart>()
    private readonly agentTextParts = new Map<string, string>()
    private readonly completedTools = new Map<string, CompletedTool>()
    private readonly images = new Map<string, CompletedImage>()
    private readonly generatedFiles = new Map<string, CompletedGeneratedFile>()
    private lastSequence = 0
    private finalized = false

    constructor(input: unknown) {
        this.identity = completedAssistantMessageIdentitySchema.parse(input)
    }

    appendEnvelope(input: StreamEventEnvelopeDto): void {
        if (this.finalized) {
            throw new Error('Completed assistant message is already finalized.')
        }

        const envelope = streamEventEnvelopeSchema.parse(input)

        if (envelope.runId !== this.identity.streamRunId || envelope.sequence !== this.lastSequence + 1) {
            throw new Error('Projected event has a different run or non-contiguous sequence.')
        }

        if (envelope.terminal === true || envelope.eventKind === 'terminal') {
            throw new Error('Completed terminal must be allocated after assistant message accumulation.')
        }

        const payload = envelope.payload

        if (payload.type === 'start' && payload.messageId !== this.identity.assistantMessageId) {
            throw new Error('Projected assistant message identity does not match.')
        }

        if (payload.type === 'image-result-ready') {
            if (payload.runId !== this.identity.streamRunId) {
                throw new Error('Image result belongs to a different run.')
            }
            const { partId, type: _type, ...metadata } = payload
            this.images.set(payload.runId, { ...metadata, id: partId, type: 'image-result' })
        } else if (payload.type === 'generated-file-ready') {
            const { partId, type: _type, ...metadata } = payload
            this.generatedFiles.set(payload.artifactId, { ...metadata, id: partId, type: 'generated-file' })
        } else if (payload.type === 'tool-end') {
            this.completedTools.set(payload.partId, {
                ...(payload.action ? { action: payload.action } : {}),
                id: payload.partId,
                input: '',
                ...(payload.sources ? { sources: payload.sources } : {}),
                status: 'completed',
                ...(payload.title ? { title: payload.title } : {}),
                toolName: payload.toolName,
                type: 'tool',
            })
        } else if (payload.type === 'agent-text-start') {
            this.agentTextParts.set(payload.partId, '')
        } else if (payload.type === 'agent-text-delta') {
            const text = this.agentTextParts.get(payload.partId)
            if (text !== undefined) {
                this.agentTextParts.set(payload.partId, text + payload.delta)
            }
        } else if (payload.type === 'agent-text-end') {
            const text = this.agentTextParts.get(payload.partId)
            this.agentTextParts.delete(payload.partId)
            if (text && payload.outcome === 'final_answer' && payload.status === 'completed') {
                this.textParts.set(payload.partId, { text, ended: true })
            }
        } else if (payload.type === 'text-start' || payload.type === 'text-delta' || payload.type === 'text-end') {
            if (envelope.eventKind !== 'chunk') {
                throw new Error('Projected text event must be a chunk.')
            }

            const part = this.textParts.get(payload.partId)

            if (payload.type === 'text-start') {
                if (part) {
                    throw new Error('Projected text part started more than once.')
                }

                this.textParts.set(payload.partId, { text: '', ended: false })
            } else if (!part || part.ended) {
                throw new Error('Projected text event has no open part.')
            } else if (payload.type === 'text-delta') {
                part.text += payload.delta
            } else {
                part.ended = true
            }
        }

        this.lastSequence = envelope.sequence
    }

    createCandidate(input: { terminalSequence?: number } = {}): CompletedAssistantMessageCandidate {
        if (this.finalized || Array.from(this.textParts.values()).some(part => !part.ended)) {
            throw new Error('Completed assistant message contains an unfinished text part or was already finalized.')
        }

        const expectedTerminalSequence = this.lastSequence + 1

        if (input.terminalSequence !== undefined && input.terminalSequence !== expectedTerminalSequence) {
            throw new Error('Completed terminal sequence must immediately follow the last projected event.')
        }

        const parts = Array.from(this.textParts, ([id, part]) => ({
            id,
            type: 'text' as const,
            text: part.text,
            format: 'markdown' as const,
        })).filter(part => part.text.trim().length > 0)
        const candidate = createCompletedAssistantMessageCandidate({
            ...this.identity,
            parts: [...this.completedTools.values(), ...parts, ...this.images.values(), ...this.generatedFiles.values()],
            ...(input.terminalSequence === undefined ? { lastSequence: this.lastSequence } : { terminalSequence: input.terminalSequence }),
        })

        this.finalized = true
        return candidate
    }
}

export type CompletedAssistantMessageCandidate = Omit<z.infer<typeof completedAssistantMessageInputSchema>, 'lastSequence'> & {
    terminalSequence: number
    canonicalPayloadBytes: Uint8Array
}

export function createCompletedAssistantMessageCanonicalPayloadBytes(
    input: Pick<CompletedAssistantMessageCandidate, 'assistantMessageId' | 'role' | 'parts' | 'createdAt'>
): Uint8Array {
    // 固定字段顺序，字节只包含客户端可恢复的公开 Message payload。
    return new TextEncoder().encode(
        JSON.stringify({
            id: input.assistantMessageId,
            role: input.role,
            parts: input.parts,
            createdAt: input.createdAt,
        })
    )
}

export function createCompletedAssistantMessageCandidate(input: unknown): CompletedAssistantMessageCandidate {
    const parsed = completedAssistantMessageInputSchema.parse(input)
    const terminalSequence = parsed.terminalSequence ?? parsed.lastSequence! + 1
    const { lastSequence: _lastSequence, terminalSequence: _terminalSequence, ...candidate } = parsed

    const canonicalPayloadBytes = createCompletedAssistantMessageCanonicalPayloadBytes(parsed)

    return { ...candidate, terminalSequence, canonicalPayloadBytes }
}
