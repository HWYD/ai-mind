import { getPrismaClient, type Prisma } from '@ai-mind/database'

import { deleteArtifactObject } from './storage'

export async function cleanupGeneratedArtifacts() {
    const db = getPrismaClient().generatedArtifact
    const now = new Date()
    const eligible: Prisma.GeneratedArtifactWhereInput = {
        OR: [{ status: 'pending', reservedUntil: { lte: now } }, { status: 'ready', expiresAt: { lte: now } }, { status: 'deleting' }],
    }
    const rows = await db.findMany({
        where: eligible,
        select: { id: true, objectKey: true, updatedAt: true },
        orderBy: [{ updatedAt: 'asc' }, { id: 'asc' }],
        take: 100,
    })
    const counts = { scanned: rows.length, removed: 0, failed: 0 }
    // 先核对版本并下架，失败的记录移到后面，避免坏对象阻塞后续批次。
    for (let offset = 0; offset < rows.length; offset += 4) {
        await Promise.all(
            rows.slice(offset, offset + 4).map(async row => {
                try {
                    const claimed = await db.updateMany({ where: { ...eligible, ...row }, data: { status: 'deleting' } })
                    if (!claimed.count) return
                    await deleteArtifactObject(row.objectKey)
                    const deleted = await db.deleteMany({ where: { id: row.id, objectKey: row.objectKey, status: 'deleting' } })
                    counts.removed += deleted.count
                } catch {
                    counts.failed++
                }
            })
        )
    }
    return counts
}
