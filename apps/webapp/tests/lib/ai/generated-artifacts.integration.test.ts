import { randomBytes, randomUUID } from 'node:crypto'

import { getPrismaClient } from '@ai-mind/database'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
    deleteGeneratedArtifact,
    discardGeneratedArtifacts,
    listGeneratedArtifacts,
    publishGeneratedArtifacts,
    readGeneratedArtifact,
    stageGeneratedArtifact,
} from '@/lib/ai/generated-artifacts'
import { createCompletedAssistantMessageCandidate } from '@/lib/ai/messages/completed-assistant-message-accumulator'
import { CompletedAssistantMessageStore } from '@/lib/ai/messages/completed-assistant-message-store'
import { StreamEventStore } from '@/lib/ai/stream-recovery/stream-event-store'

const storage = vi.hoisted(() => ({
    isGeneratedArtifactStorageConfigured: vi.fn(() => true),
    uploadArtifactObject: vi.fn(),
    readArtifactObject: vi.fn(),
}))
vi.mock('@/lib/ai/generated-artifacts/storage', () => storage)

const db = process.env.DATABASE_URL ? getPrismaClient() : undefined
const MiB = 1024 * 1024
let ownerSessionHash: string

async function source(kind: 'chat' | 'image_generation' = 'chat') {
    const run = await db!.streamRun.create({
        data: { ownerSessionHash, kind, status: 'running', retentionUntil: new Date(Date.now() + 600000) },
    })
    return { ownerSessionHash, sourceRunId: run.id }
}

const markdown = {
    kind: 'markdown' as const,
    mimeType: 'text/markdown' as const,
    fileName: '../中文.md',
    bytes: new TextEncoder().encode('# 计划'),
}

describe.skipIf(!db)('GeneratedArtifact PostgreSQL storage', () => {
    beforeEach(() => {
        ownerSessionHash = randomBytes(32).toString('hex')
        storage.uploadArtifactObject.mockReset()
        storage.readArtifactObject.mockReset()
    })
    afterEach(async () => {
        await db!.generatedArtifact.deleteMany({ where: { ownerSessionHash } })
        await db!.completedAssistantMessage.deleteMany({ where: { ownerSessionHash } })
        await db!.streamRun.deleteMany({ where: { ownerSessionHash } })
    })

    it('publishes a Markdown-only reply in the regular completion transaction and keeps its first reference on replay', async () => {
        const run = await source()
        const prepared = await stageGeneratedArtifact({ ...run, ...markdown })
        if (!prepared || prepared === 'quota') throw new Error('Expected prepared file.')
        const { id, ...metadata } = prepared
        const candidate = createCompletedAssistantMessageCandidate({
            assistantMessageId: randomUUID(),
            conversationId: randomUUID(),
            createdAt: new Date().toISOString(),
            ownerSessionHash,
            role: 'assistant',
            sourceRunKind: 'chat',
            streamRunId: run.sourceRunId,
            terminalSequence: 1,
            parts: [{ ...metadata, type: 'generated-file', id: 'file-part', artifactId: id, runId: run.sourceRunId }],
        })
        const messages = new CompletedAssistantMessageStore(db!)
        expect(await listGeneratedArtifacts(ownerSessionHash)).toEqual([])
        const first = await messages.finalize(candidate)
        expect(await messages.finalize(candidate)).toEqual(first)
        expect(await listGeneratedArtifacts(ownerSessionHash)).toEqual([prepared])
    })

    it('publishes the /image file with the PostgreSQL terminal event', async () => {
        const run = await source('image_generation')
        const prepared = await stageGeneratedArtifact({
            ...run,
            kind: 'image',
            mimeType: 'image/png',
            fileName: 'image.png',
            bytes: new Uint8Array([1, 2, 3]),
        })
        if (!prepared || prepared === 'quota') throw new Error('Expected prepared file.')
        expect(await listGeneratedArtifacts(ownerSessionHash)).toEqual([])
        const event = await new StreamEventStore().appendEvent(
            { runId: run.sourceRunId, ownerSessionHash, eventKind: 'terminal', terminalState: 'completed', payload: { type: 'finish' } },
            { generatedArtifactIds: [prepared.id] }
        )
        expect(event.terminalState).toBe('completed')
        expect(await listGeneratedArtifacts(ownerSessionHash)).toEqual([prepared])
    })

    it('publishes only the owned confirmed files with their terminal transaction and preserves the first expiry', async () => {
        const run = await source()
        const first = await stageGeneratedArtifact({ ...run, ...markdown })
        if (!first || first === 'quota') throw new Error('Expected prepared file.')
        expect(first?.fileName).toBe('中文.md')
        expect(Date.parse(first!.expiresAt) - Date.parse(first!.archivedAt)).toBe(168 * 3600000)
        expect(await listGeneratedArtifacts(ownerSessionHash)).toEqual([])
        expect(await stageGeneratedArtifact({ ...run, ...markdown })).toEqual(first)
        expect(storage.uploadArtifactObject).toHaveBeenCalledTimes(1)
        const publication = { ...run, artifactIds: [first!.id] }
        await expect(db!.$transaction(tx => publishGeneratedArtifacts(tx, { ...publication, ownerSessionHash: 'other' }))).rejects.toThrow()
        await expect(
            db!.$transaction(async tx => {
                await publishGeneratedArtifacts(tx, publication)
                throw new Error('terminal failed')
            })
        ).rejects.toThrow('terminal failed')
        expect(await listGeneratedArtifacts(ownerSessionHash)).toEqual([])
        await db!.$transaction(tx => publishGeneratedArtifacts(tx, publication))
        await discardGeneratedArtifacts(run)
        await db!.streamRun.delete({ where: { id: run.sourceRunId } })
        expect(await listGeneratedArtifacts(ownerSessionHash)).toEqual([first])
        expect(await listGeneratedArtifacts('other')).toEqual([])
        expect(await readGeneratedArtifact('other', first!.id, new AbortController().signal)).toBeNull()
        expect(await deleteGeneratedArtifact('other', first!.id)).toBe(false)
        expect(storage.readArtifactObject).not.toHaveBeenCalled()
        expect(await deleteGeneratedArtifact(ownerSessionHash, first!.id)).toBe(true)
        expect(await listGeneratedArtifacts(ownerSessionHash)).toEqual([])
        expect(await readGeneratedArtifact(ownerSessionHash, first!.id, new AbortController().signal)).toBeNull()
    })

    it('releases failed uploads and expired reservations and forbids late publication', async () => {
        const failed = await source()
        storage.uploadArtifactObject.mockRejectedValueOnce(new Error('unavailable'))
        expect(await stageGeneratedArtifact({ ...failed, ...markdown })).toBeNull()
        expect(await db!.generatedArtifact.count({ where: { ownerSessionHash, status: 'deleting' } })).toBe(1)
        const run = await source()
        const item = await stageGeneratedArtifact({ ...run, ...markdown })
        if (!item || item === 'quota') throw new Error('Expected prepared file.')
        await db!.generatedArtifact.update({ where: { id: item!.id }, data: { reservedUntil: new Date(0) } })
        await expect(db!.$transaction(tx => publishGeneratedArtifacts(tx, { ...run, artifactIds: [item!.id] }))).rejects.toThrow()
        await discardGeneratedArtifacts(run)
        expect(await db!.generatedArtifact.count({ where: { ownerSessionHash, status: 'deleting' } })).toBe(2)
    })

    it('blocks an expired owner read even when storage cleanup has not run', async () => {
        const run = await source()
        const file = await stageGeneratedArtifact({ ...run, ...markdown })
        if (!file || file === 'quota') throw new Error('Expected prepared file.')
        const expiresAt = new Date()
        await db!.generatedArtifact.update({
            where: { id: file!.id },
            data: {
                status: 'ready',
                archivedAt: new Date(expiresAt.getTime() - 168 * 3600000),
                expiresAt,
            },
        })
        expect(await readGeneratedArtifact(ownerSessionHash, file!.id, new AbortController().signal)).toBe('expired')
        expect(storage.readArtifactObject).not.toHaveBeenCalled()
        expect(await listGeneratedArtifacts(ownerSessionHash)).toEqual([])
    })

    it.each(['count', 'bytes'])('serializes concurrent reservations at the %s limit', async dimension => {
        const count = dimension === 'count' ? 99 : 32
        const byteLength = dimension === 'count' ? 1 : 16 * MiB
        const reservedUntil = new Date(Date.now() + 600000)
        await db!.generatedArtifact.createMany({
            data: Array.from({ length: count }, (_, index) => ({
                ownerSessionHash,
                sourceRunId: randomUUID(),
                kind: 'image' as const,
                mimeType: 'image/jpeg',
                objectKey: 'generated/' + randomUUID(),
                fileName: 'file.jpg',
                reservedUntil,
                byteLength: dimension === 'bytes' && index === 0 ? byteLength - markdown.bytes.byteLength : byteLength,
            })),
        })
        const runs = await Promise.all([source(), source()])
        const files = await Promise.all(runs.map(run => stageGeneratedArtifact({ ...run, ...markdown })))
        expect(files.filter(file => file === 'quota')).toHaveLength(1)
        expect(files.filter(file => file && file !== 'quota')).toHaveLength(1)
        expect(storage.uploadArtifactObject).toHaveBeenCalledTimes(1)
        const winner = files[0] === 'quota' ? 1 : 0
        await discardGeneratedArtifacts(runs[winner])
        expect(await stageGeneratedArtifact({ ...runs[1 - winner], ...markdown })).toMatchObject({ kind: 'markdown' })
    })
})
