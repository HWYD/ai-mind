import { NextRequest } from 'next/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { GET as read } from '@/app/api/chat/artifacts/[artifactId]/content/route'
import { DELETE } from '@/app/api/chat/artifacts/[artifactId]/route'
import { GET as list } from '@/app/api/chat/artifacts/route'
import { createAgentRunOwnerSessionHash } from '@/lib/ai/agent-runs'

const store = vi.hoisted(() => ({
    listGeneratedArtifacts: vi.fn(),
    readGeneratedArtifact: vi.fn(),
    deleteGeneratedArtifact: vi.fn(),
}))
vi.mock('@/lib/ai/generated-artifacts', () => store)

const artifactId = crypto.randomUUID()
const context = { params: Promise.resolve({ artifactId }) }
const artifact = {
    id: artifactId,
    kind: 'markdown',
    fileName: '报告.md',
    mimeType: 'text/markdown',
    byteLength: 4,
    archivedAt: '2026-12-20T00:00:00.000Z',
    expiresAt: '2026-12-27T00:00:00.000Z',
}
function request(query = '') {
    return new NextRequest('http://localhost/api/chat/artifacts' + query, { headers: { Cookie: 'ai-mind-session-id=session-A' } })
}

describe('generated artifact routes', () => {
    beforeEach(() => {
        vi.stubEnv('AI_MIND_AGENT_RUN_SESSION_SECRET', 'test-owner-secret-valid-for-all-test-routes')
        vi.resetAllMocks()
    })
    afterEach(() => {
        vi.unstubAllEnvs()
    })

    it('lists only public metadata and renews the current cookie', async () => {
        store.listGeneratedArtifacts.mockResolvedValue([artifact])
        const response = await list(request('?ownerSessionHash=other'))
        expect(store.listGeneratedArtifacts).toHaveBeenCalledWith(createAgentRunOwnerSessionHash('session-A'))
        expect(await response.json()).toEqual({ artifacts: [artifact] })
        expect(response.headers.get('Cache-Control')).toBe('private, no-store')
        expect(response.headers.get('Set-Cookie')).toContain('ai-mind-session-id=session-A')
    })

    it('does not leak provider or database errors', async () => {
        store.listGeneratedArtifacts.mockRejectedValue(new Error('credential details'))
        const response = await list(request())
        expect(response.status).toBe(503)
        expect(await response.text()).not.toContain('credential')
    })

    it('checks identity and uses safe headers for a UTF-8 download', async () => {
        store.readGeneratedArtifact.mockResolvedValue({ artifact, body: new Response('test').body })
        const response = await read(request('/' + artifactId + '/content?download=1'), context)
        expect(store.readGeneratedArtifact).toHaveBeenCalledWith(
            createAgentRunOwnerSessionHash('session-A'),
            artifactId,
            expect.any(AbortSignal)
        )
        expect(response.headers.get('Content-Type')).toBe('text/markdown; charset=utf-8')
        expect(response.headers.get('Content-Disposition')).toContain("attachment; filename*=UTF-8''%E6%8A%A5%E5%91%8A.md")
        expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff')
        expect(await response.text()).toBe('test')
    })

    it('rejects malformed identifiers before doing I/O', async () => {
        const response = await read(request(), { params: Promise.resolve({ artifactId: 'not-an-id' }) })
        expect(response.status).toBe(400)
        expect(store.readGeneratedArtifact).not.toHaveBeenCalled()
    })

    it('denies unknown and expired results without returning their contents', async () => {
        store.readGeneratedArtifact.mockResolvedValueOnce(null).mockResolvedValueOnce('expired')
        expect((await read(request(), context)).status).toBe(404)
        expect((await read(request(), context)).status).toBe(410)
    })

    it('deletes by owner and returns an empty 204', async () => {
        store.deleteGeneratedArtifact.mockResolvedValue(true)
        const response = await DELETE(request(), context)
        expect(store.deleteGeneratedArtifact).toHaveBeenCalledWith(createAgentRunOwnerSessionHash('session-A'), artifactId)
        expect(response.status).toBe(204)
        expect(await response.text()).toBe('')
    })
})
