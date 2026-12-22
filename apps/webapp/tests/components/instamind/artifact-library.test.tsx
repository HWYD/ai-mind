/** @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { ArtifactLibrary } from '@/components/instamind/artifact-library/artifact-library'
import { ArtifactMessagePart } from '@/components/instamind/artifact-library/artifact-message-part'
import { projectRecoverableMessages } from '@/components/instamind/local-chat-persistence/stable-snapshot'
import type { GeneratedFilePart } from '@/lib/ai/types/message'

const image = {
    id: 'accaf77d-cdba-43e3-b9d7-bec0851be25e',
    kind: 'image',
    fileName: '风景.png',
    mimeType: 'image/png',
    byteLength: 1024,
    archivedAt: '2026-12-21T08:00:00.000Z',
    expiresAt: '2026-12-28T08:00:00.000Z',
} as const

const markdown = {
    ...image,
    id: '7d8c5166-6a06-4099-9f61-5eb6bbcb0a46',
    kind: 'markdown',
    fileName: '说明.md',
    mimeType: 'text/markdown',
} as const

afterEach(() => {
    cleanup()
    vi.useRealTimers()
    vi.unstubAllGlobals()
})

describe('资料空间', () => {
    it('只读取一次列表并在三种分类间筛选，打开文档时才请求内容', async () => {
        const visibleExpiry = new Date(Date.now() + 60_000).toISOString()
        const fetch = vi
            .fn()
            .mockResolvedValueOnce(
                Response.json({
                    artifacts: [
                        { ...image, expiresAt: visibleExpiry },
                        { ...markdown, expiresAt: visibleExpiry },
                    ],
                })
            )
            .mockResolvedValueOnce(new Response('# 内容预览'))
        vi.stubGlobal('fetch', fetch)

        render(<ArtifactLibrary onClose={() => undefined} />)
        const list = await screen.findByRole('list', { name: '资料列表' })
        expect(within(list).getByText(image.fileName)).toBeTruthy()
        expect(within(list).getByText(markdown.fileName)).toBeTruthy()
        expect(screen.queryByRole('searchbox')).toBeNull()

        fireEvent.mouseDown(screen.getByRole('tab', { name: '文档' }), { button: 0 })
        expect(screen.queryByText(image.fileName)).toBeNull()
        expect(screen.getByText(markdown.fileName)).toBeTruthy()
        expect(fetch).toHaveBeenCalledTimes(1)

        fireEvent.click(screen.getByRole('button', { name: `预览 ${markdown.fileName}` }))
        expect(await screen.findByText('内容预览')).toBeTruthy()
        expect(fetch).toHaveBeenLastCalledWith(`/api/chat/artifacts/${markdown.id}/content`, expect.objectContaining({ cache: 'no-store' }))
    })

    it('历史中的文件引用保留文件名并在截止时撤销预览和下载入口', () => {
        vi.useFakeTimers()
        vi.setSystemTime(new Date(Date.parse(markdown.expiresAt) - 100))
        const { id, ...reference } = markdown
        const part: GeneratedFilePart = { ...reference, type: 'generated-file', id: 'file-1', artifactId: id, runId: 'run-1' }
        const [restored] = projectRecoverableMessages([
            { id: 'msg-1', status: 'completed', role: 'assistant', createdAt: part.archivedAt, parts: [part] },
        ])
        expect(restored?.parts).toEqual([part])

        render(<ArtifactMessagePart part={part} />)
        expect(screen.getByRole('button', { name: `预览 ${part.fileName}` })).toBeTruthy()
        act(() => vi.advanceTimersByTime(100))
        expect(screen.getByRole('status').textContent).toContain('文件已过期')
        expect(screen.getByText(part.fileName)).toBeTruthy()
        expect(screen.queryByRole('button', { name: `下载 ${part.fileName}` })).toBeNull()
    })
})
