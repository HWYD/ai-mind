import { createHash } from 'node:crypto'

import { getPrismaClient } from '@ai-mind/database'
import { afterEach, describe, expect, it } from 'vitest'

import { createCompletedAssistantMessageCandidate } from '@/lib/ai/messages/completed-assistant-message-accumulator'
import { CompletedAssistantMessageStore, CompletedAssistantMessageStoreError } from '@/lib/ai/messages/completed-assistant-message-store'
import { StreamRunService } from '@/lib/ai/stream-recovery/stream-run-service'

const hasDatabase = Boolean(process.env.DATABASE_URL?.trim())
const describeWithDatabase = hasDatabase ? describe : describe.skip
const prisma = hasDatabase ? getPrismaClient() : undefined
const store = hasDatabase ? new CompletedAssistantMessageStore() : undefined
const createdRunIds: string[] = []
const createdMessageIds: string[] = []

function candidateFor(runId: string, ownerSessionHash: string, overrides: Record<string, unknown> = {}) {
    return createCompletedAssistantMessageCandidate({
        assistantMessageId: `assistant-${crypto.randomUUID()}`,
        conversationId: `conversation-${crypto.randomUUID()}`,
        createdAt: '2026-10-01T00:00:00.000Z',
        ownerSessionHash,
        parts: [{ id: 'text-1', type: 'text', text: '你好 🌍', format: 'markdown' }],
        role: 'assistant',
        sourceRunKind: 'chat',
        streamRunId: runId,
        terminalSequence: 4,
        ...overrides,
    })
}

async function createRun(overrides: Record<string, unknown> = {}) {
    const ownerSessionHash = createHash('sha256').update(crypto.randomUUID()).digest('hex')
    const run = await prisma!.streamRun.create({
        data: {
            eventBackend: 'redis',
            kind: 'chat',
            ownerSessionHash,
            retentionUntil: new Date(Date.now() + 10 * 60_000),
            status: 'running',
            ...overrides,
        },
    })
    createdRunIds.push(run.id)
    return run
}

async function expectConflict(promise: Promise<unknown>) {
    await expect(promise).rejects.toMatchObject({
        name: 'CompletedAssistantMessageStoreError',
        code: 'CONFLICT',
    } satisfies Partial<CompletedAssistantMessageStoreError>)
}

describeWithDatabase('CompletedAssistantMessageStore PostgreSQL integration', () => {
    it('restores the public image reference with text after the completed parent transaction', async () => {
        const run = await createRun()
        const parts = [
            { id: 'text-1', type: 'text', text: '图片已生成。', format: 'markdown' },
            {
                id: `image-result-${run.id}`,
                type: 'image-result',
                runId: run.id,
                contentPath: `/api/chat/runs/${run.id}/image`,
                expiresAt: new Date(Date.now() + 600_000).toISOString(),
                suggestedFileName: `ai-mind-image-${run.id}.png`,
                temporary: true,
            },
        ]
        const candidate = candidateFor(run.id, run.ownerSessionHash, { parts })
        const persisted = await store!.finalize(candidate)
        createdMessageIds.push(persisted.id)
        const service = new StreamRunService()
        const finalState = await service.getSafeFinalState({ runId: run.id, ownerSessionHash: run.ownerSessionHash })

        expect(finalState.status).toBe('completed')
        expect(finalState.finalState?.message.parts).toEqual(parts)
        await expect(service.getSafeFinalState({ ownerSessionHash: 'f'.repeat(64), runId: run.id })).rejects.toMatchObject({
            code: 'STREAM_RUN_FORBIDDEN',
        })
    })

    afterEach(async () => {
        for (const id of createdMessageIds.splice(0)) {
            await prisma!.completedAssistantMessage.deleteMany({ where: { id } })
        }
        for (const id of createdRunIds.splice(0)) {
            await prisma!.streamRun.deleteMany({ where: { id } })
        }
    })

    it('commits one public Message and terminal metadata, and exact retry returns the same record', async () => {
        const run = await createRun()
        const candidate = candidateFor(run.id, run.ownerSessionHash)
        const first = await store!.finalize(candidate)
        createdMessageIds.push(first.id)
        const second = await store!.finalize(candidate)

        expect(second.id).toBe(first.id)
        expect(await prisma!.completedAssistantMessage.count({ where: { streamRunId: run.id } })).toBe(1)
        expect(first).toMatchObject({
            conversationId: candidate.conversationId,
            ownerSessionHash: candidate.ownerSessionHash,
            parts: candidate.parts,
            payloadByteLength: Buffer.from(candidate.canonicalPayloadBytes).length,
            payloadSha256: createHash('sha256').update(candidate.canonicalPayloadBytes).digest('hex'),
            role: 'assistant',
            sourceRunKind: 'chat',
            streamRunId: run.id,
        })
        expect(first.createdAt.toISOString()).toBe(candidate.createdAt)
        expect(first.payloadByteLength).toBeGreaterThan(
            JSON.stringify({
                id: candidate.assistantMessageId,
                role: candidate.role,
                parts: candidate.parts,
                createdAt: candidate.createdAt,
            }).length
        )
        expect(await prisma!.streamRun.findUnique({ where: { id: run.id } })).toMatchObject({
            completedAt: expect.any(Date),
            lastSequence: 4,
            replayState: 'available',
            status: 'completed',
            terminalSequence: 4,
        })
    })

    it('recomputes integrity fields from the validated payload instead of cached candidate bytes', async () => {
        const run = await createRun()
        const candidate = candidateFor(run.id, run.ownerSessionHash)
        candidate.parts = [{ id: 'text-1', type: 'text', text: '更新后的公开答案', format: 'markdown' }]
        candidate.canonicalPayloadBytes = new TextEncoder().encode('stale candidate bytes')

        const saved = await store!.finalize(candidate)
        createdMessageIds.push(saved.id)
        const persistedPayload = JSON.stringify({
            id: candidate.assistantMessageId,
            role: candidate.role,
            parts: candidate.parts,
            createdAt: candidate.createdAt,
        })

        expect(saved.parts).toEqual(candidate.parts)
        expect(saved.payloadByteLength).toBe(Buffer.byteLength(persistedPayload))
        expect(saved.payloadSha256).toBe(createHash('sha256').update(persistedPayload).digest('hex'))
    })

    it('serializes concurrent exact retries to one completed Message', async () => {
        const run = await createRun()
        const candidate = candidateFor(run.id, run.ownerSessionHash)
        const [first, second] = await Promise.all([store!.finalize(candidate), store!.finalize(candidate)])
        createdMessageIds.push(first.id)

        expect(second.id).toBe(first.id)
        expect(await prisma!.completedAssistantMessage.count({ where: { streamRunId: run.id } })).toBe(1)
        expect(await prisma!.streamRun.findUnique({ where: { id: run.id } })).toMatchObject({
            status: 'completed',
            terminalSequence: candidate.terminalSequence,
        })
    })

    it('rejects owner mismatch before inserting Message or changing Run', async () => {
        const run = await createRun()
        await expectConflict(store!.finalize(candidateFor(run.id, 'a'.repeat(64))))
        expect(await prisma!.completedAssistantMessage.count({ where: { streamRunId: run.id } })).toBe(0)
        expect(await prisma!.streamRun.findUnique({ where: { id: run.id } })).toMatchObject({ status: 'running', terminalSequence: null })
    })

    it.each([
        ['message ID', { assistantMessageId: 'different-assistant-id' }],
        ['conversation', { conversationId: 'different-conversation-id' }],
        ['public payload', { parts: [{ id: 'text-1', type: 'text', text: '不同答案', format: 'markdown' }] }],
        ['terminal sequence', { terminalSequence: 5 }],
        ['creation timestamp', { createdAt: '2026-10-01T00:00:01.000Z' }],
    ])('rejects changed %s on retry without overwriting either record', async (_field, overrides) => {
        const run = await createRun()
        const candidate = candidateFor(run.id, run.ownerSessionHash)
        const saved = await store!.finalize(candidate)
        createdMessageIds.push(saved.id)

        await expectConflict(
            store!.finalize(
                candidateFor(run.id, run.ownerSessionHash, {
                    assistantMessageId: candidate.assistantMessageId,
                    conversationId: candidate.conversationId,
                    ...overrides,
                })
            )
        )
        expect(await prisma!.completedAssistantMessage.findUnique({ where: { id: saved.id } })).toMatchObject({
            conversationId: candidate.conversationId,
            parts: candidate.parts,
            payloadSha256: saved.payloadSha256,
        })
        expect(await prisma!.streamRun.findUnique({ where: { id: run.id } })).toMatchObject({
            lastSequence: candidate.terminalSequence,
            terminalSequence: candidate.terminalSequence,
        })
    })

    it('rolls back the inserted Message when terminal Run update fails', async () => {
        const run = await createRun()
        const candidate = candidateFor(run.id, run.ownerSessionHash)
        const triggerSuffix = crypto.randomUUID().replaceAll('-', '')
        const functionName = `t029_fail_${triggerSuffix}`
        const triggerName = `t029_trigger_${triggerSuffix}`

        await prisma!.$executeRawUnsafe(`
            CREATE FUNCTION ${functionName}() RETURNS trigger AS $$
            BEGIN
                RAISE EXCEPTION 'forced terminal Run update failure';
            END;
            $$ LANGUAGE plpgsql;
        `)
        await prisma!.$executeRawUnsafe(`
            CREATE TRIGGER ${triggerName}
            BEFORE UPDATE ON "stream_runs"
            FOR EACH ROW EXECUTE FUNCTION ${functionName}();
        `)

        try {
            await expect(store!.finalize(candidate)).rejects.toThrow('forced terminal Run update failure')
        } finally {
            await prisma!.$executeRawUnsafe(`DROP TRIGGER IF EXISTS ${triggerName} ON "stream_runs"`)
            await prisma!.$executeRawUnsafe(`DROP FUNCTION IF EXISTS ${functionName}()`)
        }

        expect(await prisma!.streamRun.findUnique({ where: { id: run.id } })).toMatchObject({
            completedAt: null,
            lastSequence: 0,
            status: 'running',
            terminalSequence: null,
        })
        expect(await prisma!.completedAssistantMessage.count({ where: { streamRunId: run.id } })).toBe(0)
    })

    it('rejects a reused Message ID belonging to another Run', async () => {
        const firstRun = await createRun()
        const secondRun = await createRun()
        const firstCandidate = candidateFor(firstRun.id, firstRun.ownerSessionHash)
        const first = await store!.finalize(firstCandidate)
        createdMessageIds.push(first.id)

        await expectConflict(
            store!.finalize(
                candidateFor(secondRun.id, secondRun.ownerSessionHash, {
                    assistantMessageId: firstCandidate.assistantMessageId,
                })
            )
        )
        expect(await prisma!.streamRun.findUnique({ where: { id: secondRun.id } })).toMatchObject({ status: 'running' })
    })

    it('rejects non-chat and terminal runs without creating a Message', async () => {
        const specialRun = await createRun({ eventBackend: 'postgres', kind: 'tasklist_agent' })
        const cancelledRun = await createRun({ status: 'cancelled', terminalSequence: 3, lastSequence: 3 })

        await expectConflict(store!.finalize(candidateFor(specialRun.id, specialRun.ownerSessionHash)))
        await expectConflict(store!.finalize(candidateFor(cancelledRun.id, cancelledRun.ownerSessionHash)))
        expect(await prisma!.completedAssistantMessage.count({ where: { streamRunId: { in: [specialRun.id, cancelledRun.id] } } })).toBe(0)
    })

    it('deletes only completed answers and replay identities for the selected owner and conversation', async () => {
        const first = await createRun()
        const ownerSessionHash = first.ownerSessionHash
        const conversationId = crypto.randomUUID()
        const second = await createRun({ ownerSessionHash })
        const otherConversation = await createRun({ ownerSessionHash })
        const otherOwner = await createRun()
        const specialRun = await createRun({ ownerSessionHash, eventBackend: 'postgres', kind: 'tasklist_agent' })
        for (const run of [first, second, otherConversation, otherOwner]) {
            const message = await store!.finalize(
                candidateFor(run.id, run.ownerSessionHash, run === otherConversation ? {} : { conversationId })
            )
            createdMessageIds.push(message.id)
        }
        await prisma!.streamRequest.create({
            data: {
                ownerSessionHash,
                idempotencyKey: crypto.randomUUID(),
                requestFingerprint: crypto.randomUUID(),
                runId: first.id,
                expiresAt: first.retentionUntil,
            },
        })

        await store!.deleteForConversation({ ownerSessionHash, conversationId })
        await store!.deleteForConversation({ ownerSessionHash, conversationId })

        const service = new StreamRunService()
        for (const run of [first, second]) {
            await expect(service.getSafeFinalState({ ownerSessionHash, runId: run.id })).rejects.toMatchObject({
                code: 'STREAM_RUN_NOT_FOUND',
            })
            expect(await prisma!.completedAssistantMessage.findUnique({ where: { streamRunId: run.id } })).toBeNull()
        }
        expect(await prisma!.streamRequest.findUnique({ where: { runId: first.id } })).toBeNull()
        for (const run of [otherConversation, otherOwner]) {
            await expect(service.getSafeFinalState({ ownerSessionHash: run.ownerSessionHash, runId: run.id })).resolves.toMatchObject({
                canRetrieveFinalState: true,
            })
        }
        expect(await prisma!.streamRun.findUnique({ where: { id: specialRun.id } })).toMatchObject({ kind: 'tasklist_agent' })
    })

    it('degrades replay state one-way and restricts Run deletion beyond short retention', async () => {
        const run = await createRun({ retentionUntil: new Date(Date.now() - 60_000) })
        const candidate = candidateFor(run.id, run.ownerSessionHash)
        const saved = await store!.finalize(candidate)
        createdMessageIds.push(saved.id)
        await store!.finalize(candidate, { replayState: 'degraded' })
        await store!.finalize(candidate, { replayState: 'available' })

        expect(await prisma!.streamRun.findUnique({ where: { id: run.id } })).toMatchObject({ replayState: 'degraded' })
        expect(await prisma!.completedAssistantMessage.findUnique({ where: { id: saved.id } })).toMatchObject({
            streamRunId: run.id,
        })
        expect('expiresAt' in saved).toBe(false)
        await expect(prisma!.streamRun.delete({ where: { id: run.id } })).rejects.toMatchObject({ code: 'P2003' })
    })
})
