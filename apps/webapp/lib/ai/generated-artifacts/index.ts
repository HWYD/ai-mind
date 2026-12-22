import { randomUUID } from 'node:crypto'

import { getPrismaClient, type Prisma } from '@ai-mind/database'

import {
    generatedArtifactListLimit,
    generatedArtifactMetadataSchema,
    type GeneratedArtifactReference,
    generatedArtifactReferenceSchema,
} from './contracts'
import { isGeneratedArtifactStorageConfigured, readArtifactObject, uploadArtifactObject } from './storage'

export { isGeneratedArtifactStorageConfigured }
export type { GeneratedArtifactReference }

const reservationMs = 10 * 60 * 1000
const lifetimeMs = 168 * 60 * 60 * 1000
const quotaBytes = 512 * 1024 * 1024
const extensions = { 'text/markdown': 'md', 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' } as const

interface Source {
    ownerSessionHash: string
    sourceRunId: string
}

interface StageInput extends Source {
    kind: GeneratedArtifactReference['kind']
    fileName: string
    mimeType: GeneratedArtifactReference['mimeType']
    bytes: Uint8Array
    signal?: AbortSignal
}

function safeFileName(name: string, mime: GeneratedArtifactReference['mimeType']) {
    const base = name
        .normalize('NFC')
        .split(/[\\/]/u)
        .at(-1)
        ?.replace(/\.(?:md|png|jpe?g|webp)$/iu, '')
    const title = base
        ?.replace(/[^\p{L}\p{N}\p{M} _().-]+/gu, '_')
        .replace(/^[. ]+|[. ]+$/gu, '')
        .slice(0, 140)
    return (title || 'ai-mind') + '.' + extensions[mime]
}

const fields = { id: true, kind: true, fileName: true, mimeType: true, byteLength: true, archivedAt: true, expiresAt: true } as const

function reference(row: Prisma.GeneratedArtifactGetPayload<{ select: typeof fields }>): GeneratedArtifactReference {
    return generatedArtifactReferenceSchema.parse({
        ...row,
        archivedAt: row.archivedAt?.toISOString(),
        expiresAt: row.expiresAt?.toISOString(),
    })
}

async function reserve(input: StageInput) {
    const { ownerSessionHash, sourceRunId, kind, mimeType, bytes } = input
    const id = randomUUID()
    const byteLength = bytes.byteLength
    const fileName = safeFileName(input.fileName, mimeType)
    const metadata = generatedArtifactMetadataSchema.parse({ id, kind, fileName, mimeType, byteLength })

    return getPrismaClient().$transaction(
        async transaction => {
            // 同一会话的不同 Run 也会并发申请额度，空目录时同样需要串行化。
            await transaction.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${'artifacts:' + ownerSessionHash}, 0))`
            input.signal?.throwIfAborted()
            const current = new Date()
            const existing = await transaction.generatedArtifact.findUnique({
                where: { sourceRunId_kind: { sourceRunId, kind } },
                select: { ...fields, status: true, ownerSessionHash: true, reservedUntil: true },
            })
            if (existing) {
                const { status, ownerSessionHash: owner, reservedUntil, ...data } = existing
                if (
                    owner !== ownerSessionHash ||
                    status === 'deleting' ||
                    !data.archivedAt ||
                    data.expiresAt <= current ||
                    (status === 'pending' && reservedUntil <= current)
                )
                    return null
                return { existing: reference(data) }
            }
            const parent = await transaction.streamRun.findFirst({
                where: {
                    id: sourceRunId,
                    ownerSessionHash,
                    status: 'running',
                    cancelRequestedAt: null,
                    kind: { in: kind === 'markdown' ? ['chat'] : ['chat', 'image_generation'] },
                },
                select: { id: true },
            })
            if (!parent) return null
            const usage = await transaction.generatedArtifact.aggregate({
                where: {
                    ownerSessionHash,
                    OR: [
                        { status: 'ready', expiresAt: { gt: current } },
                        { status: 'pending', reservedUntil: { gt: current } },
                    ],
                },
                _count: true,
                _sum: { byteLength: true },
            })
            if (usage._count >= generatedArtifactListLimit || (usage._sum.byteLength ?? 0) + byteLength > quotaBytes)
                return 'quota' as const

            return transaction.generatedArtifact.create({
                data: {
                    ...metadata,
                    ownerSessionHash,
                    sourceRunId,
                    objectKey: 'generated/' + id,
                    reservedUntil: new Date(current.getTime() + reservationMs),
                },
                select: { id: true, objectKey: true },
            })
        },
        { isolationLevel: 'ReadCommitted' }
    )
}

export async function stageGeneratedArtifact(input: StageInput): Promise<GeneratedArtifactReference | 'quota' | null> {
    if (!isGeneratedArtifactStorageConfigured() || input.signal?.aborted) return null
    let reservationId: string | undefined
    try {
        const reserved = await reserve(input)
        if (!reserved) return null
        if (reserved === 'quota') return reserved
        if ('existing' in reserved) return reserved.existing
        reservationId = reserved.id
        input.signal?.throwIfAborted()
        await uploadArtifactObject(reserved.objectKey, input.bytes, input.mimeType, input.signal)
        input.signal?.throwIfAborted()

        const archivedAt = new Date()
        const prepared = await getPrismaClient().generatedArtifact.update({
            where: { id: reserved.id, status: 'pending', archivedAt: null, reservedUntil: { gt: archivedAt } },
            data: { archivedAt, expiresAt: new Date(archivedAt.getTime() + lifetimeMs) },
            select: fields,
        })
        return reference(prepared)
    } catch {
        if (reservationId) {
            // 即使 PUT 应答丢失，也保留对象键供后续清理。数据库故障由预留超时兜底。
            await getPrismaClient()
                .generatedArtifact.updateMany({
                    where: { id: reservationId, status: 'pending' },
                    data: { status: 'deleting' },
                })
                .catch(() => undefined)
        }
        return null
    }
}

export async function publishGeneratedArtifacts(
    transaction: Pick<Prisma.TransactionClient, 'generatedArtifact'>,
    { ownerSessionHash, sourceRunId, artifactIds }: Source & { artifactIds: readonly string[] }
): Promise<void> {
    if (!artifactIds.length) return
    const now = new Date()
    const published = await transaction.generatedArtifact.updateMany({
        where: {
            ownerSessionHash,
            sourceRunId,
            id: { in: [...artifactIds] },
            status: 'pending',
            archivedAt: { not: null },
            reservedUntil: { gt: now },
            expiresAt: { gt: now },
        },
        data: { status: 'ready' },
    })
    if (published.count !== artifactIds.length) throw new Error('Artifact publication conflict.')
}

export async function discardGeneratedArtifacts({ ownerSessionHash, sourceRunId }: Source) {
    await getPrismaClient().generatedArtifact.updateMany({
        where: { ownerSessionHash, sourceRunId, status: 'pending' },
        data: { status: 'deleting' },
    })
}

export async function listGeneratedArtifacts(ownerSessionHash: string) {
    const rows = await getPrismaClient().generatedArtifact.findMany({
        where: { ownerSessionHash, status: 'ready', expiresAt: { gt: new Date() } },
        orderBy: [{ archivedAt: 'desc' }, { id: 'desc' }],
        take: generatedArtifactListLimit,
        select: fields,
    })
    return rows.map(reference)
}

export async function readGeneratedArtifact(ownerSessionHash: string, id: string, signal: AbortSignal) {
    const row = await getPrismaClient().generatedArtifact.findFirst({
        where: { ownerSessionHash, id, status: 'ready' },
        select: { ...fields, objectKey: true },
    })
    if (!row) return null
    if (row.expiresAt.getTime() <= Date.now()) return 'expired' as const
    const { objectKey, ...metadata } = row
    const artifact = reference(metadata)
    const body = await readArtifactObject(objectKey, artifact.byteLength, artifact.mimeType, signal)
    if (row.expiresAt.getTime() <= Date.now()) {
        await body.cancel()
        return 'expired' as const
    }
    return { artifact, body }
}

export async function deleteGeneratedArtifact(ownerSessionHash: string, id: string) {
    const result = await getPrismaClient().generatedArtifact.updateMany({
        where: { ownerSessionHash, id, status: 'ready', expiresAt: { gt: new Date() } },
        data: { status: 'deleting' },
    })
    return result.count === 1
}
