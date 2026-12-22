import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'

import { getPrismaClient } from '@ai-mind/database'

import { publishGeneratedArtifacts } from '@/lib/ai/generated-artifacts'

import {
    type CompletedAssistantMessageCandidate,
    createCompletedAssistantMessageCandidate,
    createCompletedAssistantMessageCanonicalPayloadBytes,
} from './completed-assistant-message-accumulator'

export class CompletedAssistantMessageStoreError extends Error {
    constructor(
        readonly code: 'CONFLICT' | 'STREAM_RUN_NOT_FOUND',
        message: string
    ) {
        super(message)
        this.name = 'CompletedAssistantMessageStoreError'
    }
}

export class CompletedAssistantMessageStore {
    constructor(private readonly prisma = getPrismaClient()) {}

    async deleteForConversation({ ownerSessionHash, conversationId }: { ownerSessionHash: string; conversationId: string }) {
        await this.prisma.$transaction(async transaction => {
            const messages = await transaction.completedAssistantMessage.findMany({
                where: { ownerSessionHash, conversationId, streamRun: { ownerSessionHash, kind: 'chat', status: 'completed' } },
                select: { streamRunId: true },
            })
            if (!messages.length) return

            // 先解除受限外键，再删除同一批 Run，阻止旧游标继续访问 Redis 热尾。
            const runIds = messages.map(message => message.streamRunId)
            await transaction.completedAssistantMessage.deleteMany({
                where: { ownerSessionHash, conversationId, streamRunId: { in: runIds } },
            })
            await transaction.streamRun.deleteMany({
                where: { ownerSessionHash, kind: 'chat', status: 'completed', id: { in: runIds } },
            })
        })
    }

    async finalize(candidate: CompletedAssistantMessageCandidate, options: { replayState?: 'available' | 'degraded' } = {}) {
        // Candidate 在累积完成后仍可能被调用方持有；持久化前按实际写入字段重新校验并规范化。
        const persistedCandidate = createCompletedAssistantMessageCandidate({
            assistantMessageId: candidate.assistantMessageId,
            conversationId: candidate.conversationId,
            createdAt: candidate.createdAt,
            ownerSessionHash: candidate.ownerSessionHash,
            parts: candidate.parts,
            role: candidate.role,
            sourceRunKind: candidate.sourceRunKind,
            streamRunId: candidate.streamRunId,
            terminalSequence: candidate.terminalSequence,
        })
        const canonicalPayloadBytes = createCompletedAssistantMessageCanonicalPayloadBytes(persistedCandidate)
        const payloadByteLength = Buffer.byteLength(canonicalPayloadBytes)
        const payloadSha256 = createHash('sha256').update(canonicalPayloadBytes).digest('hex')

        try {
            return await this.prisma.$transaction(async transaction => {
                // 串行化同一 Run 的完成写入，避免并发请求在 Message 与终态之间竞态。
                await transaction.$queryRaw`SELECT "id" FROM "stream_runs" WHERE "id" = ${persistedCandidate.streamRunId}::uuid FOR UPDATE`
                const run = await transaction.streamRun.findUnique({ where: { id: persistedCandidate.streamRunId } })

                if (!run) {
                    throw new CompletedAssistantMessageStoreError('STREAM_RUN_NOT_FOUND', 'Stream run was not found.')
                }

                if (run.kind !== 'chat' || run.ownerSessionHash !== persistedCandidate.ownerSessionHash) {
                    throw new CompletedAssistantMessageStoreError('CONFLICT', 'Completed message does not match its chat run.')
                }

                const existing = await transaction.completedAssistantMessage.findUnique({ where: { streamRunId: run.id } })

                if (existing) {
                    if (
                        existing.id !== persistedCandidate.assistantMessageId ||
                        existing.streamRunId !== persistedCandidate.streamRunId ||
                        existing.conversationId !== persistedCandidate.conversationId ||
                        existing.ownerSessionHash !== persistedCandidate.ownerSessionHash ||
                        existing.role !== persistedCandidate.role ||
                        existing.sourceRunKind !== persistedCandidate.sourceRunKind ||
                        existing.createdAt.getTime() !== new Date(persistedCandidate.createdAt).getTime() ||
                        !isDeepStrictEqual(existing.parts, persistedCandidate.parts) ||
                        existing.payloadByteLength !== payloadByteLength ||
                        existing.payloadSha256 !== payloadSha256 ||
                        run.status !== 'completed' ||
                        run.lastSequence !== persistedCandidate.terminalSequence ||
                        run.terminalSequence !== persistedCandidate.terminalSequence ||
                        run.completedAt === null
                    ) {
                        throw new CompletedAssistantMessageStoreError(
                            'CONFLICT',
                            'Completed message or terminal metadata conflicts with the existing run.'
                        )
                    }

                    if (options.replayState === 'degraded' && run.replayState !== 'degraded') {
                        await transaction.streamRun.update({ where: { id: run.id }, data: { replayState: 'degraded' } })
                    }

                    return existing
                }

                if (
                    run.status !== 'running' ||
                    run.terminalSequence !== null ||
                    run.completedAt !== null ||
                    run.lastSequence >= persistedCandidate.terminalSequence ||
                    run.cancelRequestedAt !== null ||
                    run.failureCode !== null
                ) {
                    throw new CompletedAssistantMessageStoreError('CONFLICT', 'Stream run cannot be completed with this message.')
                }

                const artifactIds = persistedCandidate.parts.flatMap(part => (part.type === 'generated-file' ? [part.artifactId] : []))
                if (artifactIds.length > 0) {
                    await publishGeneratedArtifacts(transaction, {
                        artifactIds,
                        ownerSessionHash: persistedCandidate.ownerSessionHash,
                        sourceRunId: run.id,
                    })
                }

                const message = await transaction.completedAssistantMessage.create({
                    data: {
                        id: persistedCandidate.assistantMessageId,
                        conversationId: persistedCandidate.conversationId,
                        createdAt: new Date(persistedCandidate.createdAt),
                        ownerSessionHash: persistedCandidate.ownerSessionHash,
                        parts: persistedCandidate.parts,
                        payloadByteLength,
                        payloadSha256,
                        role: persistedCandidate.role,
                        sourceRunKind: persistedCandidate.sourceRunKind,
                        streamRunId: candidate.streamRunId,
                    },
                })
                await transaction.streamRun.update({
                    where: { id: run.id },
                    data: {
                        completedAt: new Date(),
                        lastSequence: persistedCandidate.terminalSequence,
                        replayState: run.replayState === 'degraded' || options.replayState === 'degraded' ? 'degraded' : 'available',
                        status: 'completed',
                        terminalSequence: persistedCandidate.terminalSequence,
                    },
                })

                return message
            })
        } catch (error) {
            if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'P2002') {
                throw new CompletedAssistantMessageStoreError('CONFLICT', 'Completed message identity is already used by another run.')
            }
            throw error
        }
    }
}
