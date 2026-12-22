import { randomUUID } from 'node:crypto'

import { getPrismaClient } from '@ai-mind/database'
import { NextRequest } from 'next/server'
import { expect, it, vi } from 'vitest'

import { GET as readArtifact } from '@/app/api/chat/artifacts/[artifactId]/content/route'
import { DELETE as deleteArtifact } from '@/app/api/chat/artifacts/[artifactId]/route'
import { GET as listArtifacts } from '@/app/api/chat/artifacts/route'
import { createAgentRunOwnerSessionHash } from '@/lib/ai/agent-runs'
import { isGeneratedArtifactStorageConfigured } from '@/lib/ai/generated-artifacts'
import { deleteArtifactObject } from '@/lib/ai/generated-artifacts/storage'
import { seedreamImageProviderConfig } from '@/lib/ai/image-provider'
import { createCompletedAssistantMessageCandidate } from '@/lib/ai/messages/completed-assistant-message-accumulator'
import { CompletedAssistantMessageStore } from '@/lib/ai/messages/completed-assistant-message-store'
import { ImageGenerationAdmission } from '@/lib/ai/runtime/image-generation-agent/image-generation-admission'
import { ImageGenerationRunRepository } from '@/lib/ai/runtime/image-generation-agent/image-generation-run-repository'
import { ImageToolExecution } from '@/lib/ai/runtime/image-generation-agent/image-tool-execution'

it.runIf(process.env.AI_MIND_ARTIFACT_INTEGRATION === '1')(
    'archives a generated image to real object storage and exposes it through the owned artifact API',
    async () => {
        if (!process.env.DATABASE_URL?.trim() || !isGeneratedArtifactStorageConfigured()) {
            throw new Error('Configure DATABASE_URL and the artifact S3 environment for this integration test.')
        }

        const db = getPrismaClient()
        const sessionId = randomUUID()
        const runId = randomUUID()
        const conversationId = randomUUID()
        const assistantMessageId = randomUUID()
        const providerUrl = 'https://' + seedreamImageProviderConfig.resultHosts[0] + '/artifact-test/' + runId + '.png'
        const png = Uint8Array.from(
            Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j2ioAAAAASUVORK5CYII=', 'base64')
        )
        const originalFetch = globalThis.fetch
        vi.stubEnv('AI_MIND_AGENT_RUN_SESSION_SECRET', randomUUID() + randomUUID())
        const ownerSessionHash = createAgentRunOwnerSessionHash(sessionId)
        const fetchSpy = vi
            .spyOn(globalThis, 'fetch')
            .mockImplementation((request, options) =>
                request === providerUrl
                    ? Promise.resolve(new Response(png, { headers: { 'Content-Type': 'image/png' } }))
                    : originalFetch(request, options)
            )
        const request = (path = '', owner = sessionId, method = 'GET') =>
            new NextRequest('http://localhost/api/chat/artifacts' + path, {
                headers: { Cookie: 'ai-mind-session-id=' + owner },
                method,
            })

        try {
            const run = await db.streamRun.create({
                data: { id: runId, ownerSessionHash, kind: 'chat', status: 'running', retentionUntil: new Date(Date.now() + 600_000) },
            })
            const repository = new ImageGenerationRunRepository()
            const admission = new ImageGenerationAdmission(repository, {
                checkAndIncrement: async () => ({ allowed: true, status: 'disabled' }),
                rollback: async () => false,
            })
            const execution = new ImageToolExecution(repository, admission, {
                generate: async () => ({
                    providerUrl,
                    mimeType: 'image/png',
                    expiresAt: new Date(Date.now() + 60_000),
                    width: 1,
                    height: 1,
                }),
            })
            const { imageResult, observation } = await execution.generate(
                { aspectRatio: 'square', prompt: '测试图片', fileName: '海边/橘猫晒太阳.jpg' },
                {
                    assistantMessageId,
                    context: {
                        clientIp: '127.0.0.1',
                        sessionId,
                        validatedConversationId: conversationId,
                        streamRecovery: { eventBackend: 'postgres', ownerSessionHash, runId, runStartedAt: run.createdAt },
                    },
                    signal: AbortSignal.timeout(20_000),
                }
            )
            expect(observation.archiveStatus).toBe('staged')
            if (imageResult.type !== 'generated-file-ready') throw new Error('Expected an archived image file reference.')
            const fileName = '海边-橘猫晒太阳.png'
            expect(imageResult.fileName).toBe(fileName)
            expect(fetchSpy).toHaveBeenCalledWith(providerUrl, expect.anything())
            expect(await (await listArtifacts(request())).json()).toEqual({ artifacts: [] })

            const { type: _chunkType, partId, ...metadata } = imageResult
            const candidate = createCompletedAssistantMessageCandidate({
                assistantMessageId,
                conversationId,
                createdAt: new Date().toISOString(),
                ownerSessionHash,
                role: 'assistant',
                sourceRunKind: 'chat',
                streamRunId: runId,
                terminalSequence: 1,
                parts: [{ ...metadata, type: 'generated-file', id: partId }],
            })
            await new CompletedAssistantMessageStore(db).finalize(candidate)

            const listing = await listArtifacts(request())
            expect(listing.status).toBe(200)
            expect(listing.headers.get('Cache-Control')).toBe('private, no-store')
            expect(await listing.json()).toEqual({
                artifacts: [
                    expect.objectContaining({
                        id: imageResult.artifactId,
                        kind: 'image',
                        fileName,
                        mimeType: 'image/png',
                        byteLength: png.length,
                    }),
                ],
            })

            const params = { params: Promise.resolve({ artifactId: imageResult.artifactId }) }
            const path = '/' + imageResult.artifactId + '/content'
            expect((await readArtifact(request(path, randomUUID()), params)).status).toBe(404)
            const content = await readArtifact(request(path + '?download=1'), params)
            expect(content.status).toBe(200)
            expect(content.headers.get('Content-Type')).toBe('image/png')
            expect(content.headers.get('Content-Disposition')).toBe("attachment; filename*=UTF-8''" + encodeURIComponent(fileName))
            expect(new Uint8Array(await content.arrayBuffer())).toEqual(png)

            expect((await deleteArtifact(request('/' + imageResult.artifactId, sessionId, 'DELETE'), params)).status).toBe(204)
            expect((await readArtifact(request(path), params)).status).toBe(404)
            expect(await (await listArtifacts(request())).json()).toEqual({ artifacts: [] })
        } finally {
            fetchSpy.mockRestore()
            vi.unstubAllEnvs()
            try {
                const artifacts = await db.generatedArtifact.findMany({
                    where: { ownerSessionHash, sourceRunId: runId },
                    select: { id: true, objectKey: true },
                })
                for (const artifact of artifacts) {
                    await deleteArtifactObject(artifact.objectKey)
                    await db.generatedArtifact.deleteMany({ where: { ownerSessionHash, sourceRunId: runId, id: artifact.id } })
                }
            } finally {
                await db.completedAssistantMessage.deleteMany({ where: { ownerSessionHash, streamRunId: runId } })
                await db.streamRun.deleteMany({ where: { ownerSessionHash, id: runId } })
            }
        }
    },
    30_000
)
