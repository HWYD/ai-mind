import { getPrismaClient } from '@ai-mind/database'

import { cleanupGeneratedArtifacts } from '../lib/ai/generated-artifacts/cleanup'
import { isGeneratedArtifactStorageConfigured } from '../lib/ai/generated-artifacts/storage'

async function main() {
    if (!isGeneratedArtifactStorageConfigured()) throw new Error('Missing artifact storage configuration.')
    const prisma = getPrismaClient()
    try {
        const counts = await cleanupGeneratedArtifacts()
        process.stdout.write(JSON.stringify(counts) + '\n')
        if (counts.failed) process.exitCode = 1
    } finally {
        await prisma.$disconnect()
    }
}

main().catch(() => {
    process.stderr.write('Generated artifact cleanup failed. Check database and object storage availability.\n')
    process.exitCode = 1
})
