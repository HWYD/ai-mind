import { getPrismaClient } from '@ai-mind/database'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { ImageGenerationAdmission } from '@/lib/ai/runtime/image-generation-agent/image-generation-admission'
import {
    ImageGenerationRunRepository,
    ImageGenerationRunRepositoryError,
} from '@/lib/ai/runtime/image-generation-agent/image-generation-run-repository'

const hasDatabase = Boolean(process.env.DATABASE_URL?.trim())
const describeWithDatabase = hasDatabase ? describe : describe.skip
const ownerSessionHash = 'b'.repeat(64)
const otherOwnerSessionHash = 'c'.repeat(64)
const prisma = hasDatabase ? getPrismaClient() : undefined
const createdStreamRunIds: string[] = []

async function createStreamRun(sessionOwnerHash = ownerSessionHash) {
    const streamRun = await prisma!.streamRun.create({
        data: {
            kind: 'image_generation',
            maxEventPayloadBytes: 262_144,
            maxRetainedEvents: 20_000,
            ownerSessionHash: sessionOwnerHash,
            retentionUntil: new Date(Date.now() + 10 * 60 * 1000),
            status: 'running',
        },
    })
    createdStreamRunIds.push(streamRun.id)

    return streamRun
}

async function createActiveImageRun(repository: ImageGenerationRunRepository, owner = ownerSessionHash) {
    const streamRun = await createStreamRun(owner)

    return repository.createActiveRun({
        activeLeaseExpiresAt: new Date(Date.now() + 5 * 60 * 1000),
        assistantMessageId: `assistant-${streamRun.id}`,
        conversationId: `conversation-${streamRun.id}`,
        ownerSessionHash: owner,
        streamRunId: streamRun.id,
    })
}

describeWithDatabase('ImageGenerationRun repository integration', () => {
    afterEach(async () => {
        const streamRunIds = createdStreamRunIds.splice(0)

        if (streamRunIds.length > 0) {
            await prisma!.streamRun.deleteMany({
                where: {
                    id: {
                        in: streamRunIds,
                    },
                },
            })
        }
    })

    it('uses the same original StreamRun identity for an idempotent image replay and creates one business run', async () => {
        const repository = new ImageGenerationRunRepository()
        const streamRun = await createStreamRun()
        const created = await repository.createActiveRun({
            activeLeaseExpiresAt: new Date(Date.now() + 5 * 60 * 1000),
            assistantMessageId: 'assistant-image-idempotent',
            conversationId: 'conversation-image-idempotent',
            ownerSessionHash,
            streamRunId: streamRun.id,
        })
        const replay = await repository.getOwnedRun({
            ownerSessionHash,
            runId: streamRun.id,
        })

        expect(replay.id).toBe(created.id)
        expect(replay.streamRunId).toBe(streamRun.id)
        await expect(
            repository.createActiveRun({
                activeLeaseExpiresAt: new Date(Date.now() + 5 * 60 * 1000),
                assistantMessageId: 'assistant-image-duplicate',
                conversationId: 'conversation-image-duplicate',
                ownerSessionHash,
                streamRunId: streamRun.id,
            })
        ).rejects.toBeInstanceOf(ImageGenerationRunRepositoryError)
    })

    it('allows only one active run for a session, atomically marks generation once, and releases the lease at completion', async () => {
        const repository = new ImageGenerationRunRepository()
        const created = await createActiveImageRun(repository)
        const secondStreamRun = await createStreamRun()

        await expect(
            repository.createActiveRun({
                activeLeaseExpiresAt: new Date(Date.now() + 5 * 60 * 1000),
                assistantMessageId: `assistant-${secondStreamRun.id}`,
                conversationId: `conversation-${secondStreamRun.id}`,
                ownerSessionHash,
                streamRunId: secondStreamRun.id,
            })
        ).rejects.toMatchObject({ code: 'IMAGE_GENERATION_ALREADY_ACTIVE' })

        const generationAttempts = await Promise.all([
            repository.markGenerationStarted(created.streamRunId),
            repository.markGenerationStarted(created.streamRunId),
        ])

        expect(generationAttempts.filter(Boolean)).toHaveLength(1)
        const completedAt = new Date('2026-07-29T08:00:00.000Z')
        const completed = await repository.publishResult(
            {
                providerResultUrl: 'https://ark-acg-cn-beijing.tos-cn-beijing.volces.com/result.jpg',
                runId: created.streamRunId,
            },
            completedAt
        )

        expect(completed).toMatchObject({
            activeLeaseExpiresAt: null,
            activeOwnerSessionHash: null,
            imageGenerationCount: 1,
            providerResultStatus: 'ready',
            status: 'completed',
        })
        expect(completed?.providerResultExpiresAt).toEqual(new Date(completedAt.getTime() + 10 * 60 * 1000))
    })

    it('checks ownership and logical expiry before returning the server-private temporary URL, then atomically scrubs expired URLs', async () => {
        const repository = new ImageGenerationRunRepository()
        const created = await createActiveImageRun(repository)
        await repository.markGenerationStarted(created.streamRunId)
        const now = new Date('2026-07-29T08:00:00.000Z')
        await repository.publishResult(
            {
                providerResultExpiresAt: new Date(now.getTime() + 30_000),
                providerResultUrl: 'https://ark-acg-cn-beijing.tos-cn-beijing.volces.com/result.jpg',
                runId: created.streamRunId,
            },
            now
        )

        await expect(repository.getOwnedRun({ ownerSessionHash: otherOwnerSessionHash, runId: created.streamRunId })).rejects.toMatchObject(
            {
                code: 'IMAGE_GENERATION_RUN_FORBIDDEN',
            }
        )
        await expect(repository.getOwnedTemporaryResult({ now, ownerSessionHash, runId: created.streamRunId })).resolves.toMatchObject({
            providerUrl: 'https://ark-acg-cn-beijing.tos-cn-beijing.volces.com/result.jpg',
        })
        await expect(
            repository.getOwnedTemporaryResult({ now: new Date(now.getTime() + 30_000), ownerSessionHash, runId: created.streamRunId })
        ).resolves.toBeUndefined()

        expect(await repository.cleanupExpiredResults({ now: new Date(now.getTime() + 30_000) })).toBe(0)
        expect(await prisma!.imageGenerationRun.findUniqueOrThrow({ where: { streamRunId: created.streamRunId } })).toMatchObject({
            providerResultStatus: 'expired',
            providerResultUrl: null,
        })
    })

    it('shares active ownership across chat Tool and legacy image parents', async () => {
        const repository = new ImageGenerationRunRepository()
        const first = await createStreamRun()
        const second = await createStreamRun()
        await prisma!.streamRun.update({ where: { id: first.id }, data: { kind: 'chat' } })
        const results = await Promise.allSettled(
            [first, second].map(parent =>
                repository.createActiveRun({
                    activeLeaseExpiresAt: new Date(Date.now() + 60_000),
                    assistantMessageId: `assistant-${parent.id}`,
                    conversationId: `conversation-${parent.id}`,
                    ownerSessionHash,
                    streamRunId: parent.id,
                })
            )
        )
        expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1)
        expect(results.filter(result => result.status === 'rejected')).toHaveLength(1)
    })

    it('rolls back admission when the persisted parent is cancelled before the final check', async () => {
        const repository = new ImageGenerationRunRepository()
        const { id: runId } = await createStreamRun()
        const receipt = { admissionKey: 'admission', expiresAtMs: Date.now() + 60_000, ipKey: 'ip', sessionKey: 'session', token: 'token' }
        const quotas = {
            checkAndIncrement: async () => {
                await prisma!.streamRun.update({ where: { id: runId }, data: { cancelRequestedAt: new Date() } })
                return { allowed: true, status: 'admitted', receipt } as const
            },
            rollback: vi.fn(async () => true),
        }
        const admission = new ImageGenerationAdmission(repository, quotas)

        await expect(
            admission.admit({
                activeLeaseExpiresAt: new Date(Date.now() + 60_000),
                assistantMessageId: 'assistant',
                conversationId: 'conversation',
                ip: '127.0.0.1',
                ownerSessionHash,
                sessionId: 'session',
                streamRunId: runId,
            })
        ).rejects.toMatchObject({ code: 'IMAGE_GENERATION_NOT_ADMITTED' })
        expect(quotas.rollback).toHaveBeenCalledExactlyOnceWith(receipt)
        expect(await repository.getOwnedRun({ ownerSessionHash, runId })).toMatchObject({ status: 'failed', activeOwnerSessionHash: null })
    })

    it.each(['cancel', 'expired'] as const)('blocks Provider claim and publication after %s', async condition => {
        const repository = new ImageGenerationRunRepository()
        const created = await createActiveImageRun(repository)
        if (condition === 'cancel') {
            await prisma!.streamRun.update({ where: { id: created.streamRunId }, data: { cancelRequestedAt: new Date() } })
        } else {
            await prisma!.imageGenerationRun.update({
                where: { id: created.id },
                data: { activeLeaseExpiresAt: new Date(Date.now() - 1000) },
            })
        }
        expect(await repository.markGenerationStarted(created.streamRunId)).toBeUndefined()
        await prisma!.imageGenerationRun.update({ where: { id: created.id }, data: { imageGenerationCount: 1 } })
        expect(
            await repository.publishResult({
                runId: created.streamRunId,
                providerResultUrl: 'https://ark-acg-cn-beijing.tos-cn-beijing.volces.com/result.jpg',
            })
        ).toBeUndefined()
    })

    it('discards generated results when the parent fails and preserves completed deliveries', async () => {
        const repository = new ImageGenerationRunRepository()
        const created = await createActiveImageRun(repository)
        await repository.markGenerationStarted(created.streamRunId)
        await repository.publishResult({
            runId: created.streamRunId,
            providerResultUrl: 'https://ark-acg-cn-beijing.tos-cn-beijing.volces.com/result.jpg',
        })
        await prisma!.streamRun.update({ where: { id: created.streamRunId }, data: { status: 'completed' } })
        await repository.markFailed({ runId: created.streamRunId, failureCode: 'cleanup', publicFailureMessage: 'cleanup' })
        expect((await repository.getOwnedRun({ ownerSessionHash, runId: created.streamRunId })).providerResultStatus).toBe('ready')
        await prisma!.streamRun.update({ where: { id: created.streamRunId }, data: { status: 'failed' } })
        await repository.markFailed({ runId: created.streamRunId, failureCode: 'parent-failed', publicFailureMessage: 'parent failed' })
        expect(await repository.getOwnedRun({ ownerSessionHash, runId: created.streamRunId })).toMatchObject({
            providerResultStatus: 'discarded',
            providerResultUrl: null,
        })
    })
})
