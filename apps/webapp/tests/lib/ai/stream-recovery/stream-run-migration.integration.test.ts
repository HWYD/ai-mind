import { createHash } from 'node:crypto'

import { getPrismaClient } from '@ai-mind/database'
import { afterEach, describe, expect, it } from 'vitest'

const hasDatabase = Boolean(process.env.DATABASE_URL?.trim())
const describeWithDatabase = hasDatabase ? describe : describe.skip
const prisma = hasDatabase ? getPrismaClient() : undefined
const createdRunIds: string[] = []
const createdEventIds: string[] = []
const createdMessageIds: string[] = []

function createOwnerSessionHash() {
    return crypto.randomUUID().replaceAll('-', '').padEnd(64, 'a').slice(0, 64)
}

describeWithDatabase('StreamRun migration PostgreSQL integration', () => {
    afterEach(async () => {
        for (const id of createdMessageIds.splice(0)) {
            await prisma!.completedAssistantMessage.deleteMany({ where: { id } })
        }
        for (const id of createdEventIds.splice(0)) {
            await prisma!.streamEvent.deleteMany({ where: { id } })
        }
        for (const id of createdRunIds.splice(0)) {
            await prisma!.streamRun.deleteMany({ where: { id } })
        }
    })

    it('gives a legacy-shaped run PostgreSQL defaults and keeps its StreamEvent readable', async () => {
        const runId = crypto.randomUUID()
        const ownerSessionHash = createOwnerSessionHash()
        const retentionUntil = new Date(Date.now() + 10 * 60 * 1000)

        // 仅写迁移前已有的列，验证数据库自身为旧式记录补齐新列默认值。
        await prisma!.$executeRaw`
            INSERT INTO "stream_runs" ("id", "kind", "owner_session_hash", "status", "retention_until", "updated_at")
            VALUES (${runId}::uuid, 'chat', ${ownerSessionHash}, 'running', ${retentionUntil}, CURRENT_TIMESTAMP)
        `
        createdRunIds.push(runId)

        const payload = { type: 'text_delta', text: 'legacy event' }
        const event = await prisma!.streamEvent.create({
            data: {
                eventKind: 'chunk',
                expiresAt: retentionUntil,
                payload,
                payloadByteLength: Buffer.byteLength(JSON.stringify(payload), 'utf8'),
                protocolVersion: 1,
                runId,
                sequence: 1,
            },
        })
        createdEventIds.push(event.id)

        const saved = await prisma!.streamRun.findUnique({
            where: { id: runId },
            include: { events: true },
        })

        expect(saved).toMatchObject({
            eventBackend: 'postgres',
            replayState: 'available',
            kind: 'chat',
            events: [{ id: event.id, sequence: 1, payload }],
        })
    })

    it.each(['tasklist_agent', 'delivery_chain', 'image_generation'] as const)(
        'defaults a %s run to PostgreSQL and rejects a Redis backend',
        async kind => {
            const ownerSessionHash = createOwnerSessionHash()
            const retentionUntil = new Date(Date.now() + 10 * 60 * 1000)
            const run = await prisma!.streamRun.create({
                data: { kind, ownerSessionHash, retentionUntil, status: 'running' },
            })
            createdRunIds.push(run.id)

            expect(run).toMatchObject({ eventBackend: 'postgres', replayState: 'available' })
            await expect(
                prisma!.streamRun.create({
                    data: { kind, eventBackend: 'redis', ownerSessionHash, retentionUntil, status: 'running' },
                })
            ).rejects.toThrow()
        }
    )

    it('keeps one completed Message attached to its Run and restricts orphaning or Run deletion', async () => {
        const ownerSessionHash = createOwnerSessionHash()
        const run = await prisma!.streamRun.create({
            data: {
                kind: 'chat',
                ownerSessionHash,
                retentionUntil: new Date(Date.now() + 10 * 60 * 1000),
                status: 'completed',
            },
        })
        createdRunIds.push(run.id)

        const parts = [{ type: 'text', text: 'completed answer' }]
        const payload = JSON.stringify(parts)
        const messageData = {
            conversationId: `conversation-${crypto.randomUUID()}`,
            ownerSessionHash,
            parts,
            payloadByteLength: Buffer.byteLength(payload, 'utf8'),
            payloadSha256: createHash('sha256').update(payload).digest('hex'),
            streamRunId: run.id,
        }
        const message = await prisma!.completedAssistantMessage.create({
            data: { id: `assistant-${crypto.randomUUID()}`, ...messageData },
        })
        createdMessageIds.push(message.id)

        expect(
            await prisma!.streamRun.findUnique({
                where: { id: run.id },
                include: { completedAssistantMessage: true },
            })
        ).toMatchObject({
            completedAssistantMessage: {
                id: message.id,
                role: 'assistant',
                sourceRunKind: 'chat',
                streamRunId: run.id,
                parts,
            },
        })
        await expect(
            prisma!.completedAssistantMessage.create({
                data: { id: `assistant-${crypto.randomUUID()}`, ...messageData },
            })
        ).rejects.toMatchObject({ code: 'P2002' })
        await expect(
            prisma!.completedAssistantMessage.create({
                data: {
                    id: `assistant-${crypto.randomUUID()}`,
                    ...messageData,
                    streamRunId: crypto.randomUUID(),
                },
            })
        ).rejects.toMatchObject({ code: 'P2003' })
        await expect(prisma!.streamRun.delete({ where: { id: run.id } })).rejects.toMatchObject({ code: 'P2003' })
        await expect(prisma!.completedAssistantMessage.findUnique({ where: { id: message.id } })).resolves.toMatchObject({
            streamRunId: run.id,
        })
    })
})
