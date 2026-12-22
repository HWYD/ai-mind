// @vitest-environment jsdom

import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ImageBriefPart } from '@/components/chat/message-list/parts/image-agent/image-brief-part'
import { ImageResultPart } from '@/components/chat/message-list/parts/image-agent/image-result-part'
import { artifactRemovedEvent } from '@/components/instamind/artifact-library/artifact-access'
import type {
    GeneratedFilePart,
    ImageBriefPart as ImageBriefPartModel,
    ImageResultPart as ImageResultPartModel,
} from '@/lib/ai/types/message'

const localImageCacheMocks = vi.hoisted(() => ({
    readLocalImageResultCache: vi.fn(),
    writeLocalImageResultCache: vi.fn(),
}))
const createObjectUrlMock = vi.fn(() => 'blob:preview')
const revokeObjectUrlMock = vi.fn()
const decodeImageMock = vi.fn<() => Promise<void>>()

vi.mock('@/components/instamind/local-chat-persistence/store', () => localImageCacheMocks)

function createBrief(): ImageBriefPartModel {
    return {
        id: 'brief-1',
        runId: 'run-1',
        type: 'image-brief',
        summary: {
            assumptions: [],
            avoid: [],
            intent: '插画',
            mustInclude: ['围巾'],
            scene: '窗边',
            subjects: ['橘猫'],
        },
    }
}

function createResult(): ImageResultPartModel {
    return {
        contentPath: '/api/chat/runs/run-1/image',
        expiresAt: '2099-01-01T00:00:00.000Z',
        id: 'result-1',
        runId: 'run-1',
        suggestedFileName: 'cat.jpg',
        temporary: true,
        type: 'image-result',
    }
}

afterEach(() => {
    cleanup()
    vi.useRealTimers()
    vi.clearAllMocks()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
})

beforeEach(() => {
    localImageCacheMocks.readLocalImageResultCache.mockResolvedValue({ status: 'missing' })
    localImageCacheMocks.writeLocalImageResultCache.mockResolvedValue({ status: 'written' })
    decodeImageMock.mockReset().mockResolvedValue(undefined)
    vi.stubGlobal(
        'Image',
        class {
            naturalWidth = 1600
            naturalHeight = 900
            decode = decodeImageMock
        }
    )
})

describe('image message parts', () => {
    it('does not read a cached Blob or fetch content before delivery is enabled', async () => {
        const fetchMock = vi.fn<typeof fetch>()
        vi.stubGlobal('fetch', fetchMock)
        render(<ImageResultPart enabled={false} part={createResult()} />)

        await Promise.resolve()

        expect(localImageCacheMocks.readLocalImageResultCache).not.toHaveBeenCalled()
        expect(fetchMock).not.toHaveBeenCalled()
        expect(screen.queryByRole('link', { name: /下载/ })).toBeNull()
    })

    it('renders only the public image generation summary', () => {
        render(<ImageBriefPart part={createBrief()} />)

        expect(screen.getByText('图像生成摘要')).toBeTruthy()
        expect(screen.queryByText('只读')).toBeNull()
        expect(screen.getByText('橘猫')).toBeTruthy()
        expect(screen.queryByText(/optimizedPrompt|providerUrl/i)).toBeNull()
    })

    it('fetches the same-origin content once, reuses the Blob URL for preview/download, and revokes it on unmount', async () => {
        const fetchMock = vi
            .fn<typeof fetch>()
            .mockResolvedValue(new Response('image', { status: 200, headers: { 'content-type': 'image/jpeg' } }))
        vi.stubGlobal('fetch', fetchMock)
        vi.stubGlobal('URL', {
            ...URL,
            createObjectURL: createObjectUrlMock,
            revokeObjectURL: revokeObjectUrlMock,
        })

        const { unmount } = render(<ImageResultPart brief={createBrief()} conversationId="conv-1" enabled part={createResult()} />)

        await waitFor(() => expect(screen.getByRole('img', { name: 'AI Mind 生成的图片：橘猫，场景：窗边' })).toBeTruthy())
        expect(fetchMock).toHaveBeenCalledTimes(1)
        expect(fetchMock).toHaveBeenCalledWith('/api/chat/runs/run-1/image', { signal: expect.any(AbortSignal) })
        expect(screen.getByRole('link', { name: '下载生成图片' }).getAttribute('href')).toBe('blob:preview')
        expect(localImageCacheMocks.writeLocalImageResultCache).toHaveBeenCalledWith(
            expect.objectContaining({ conversationId: 'conv-1', mimeType: 'image/jpeg', runId: 'run-1' })
        )

        unmount()
        expect(revokeObjectUrlMock).toHaveBeenCalledWith('blob:preview')
    })

    it.each(['expiry', 'deletion'] as const)('previews the archived image until %s without persisting a local copy', async removal => {
        vi.useFakeTimers()
        const part: GeneratedFilePart = {
            id: 'image-archive-1',
            artifactId: 'artifact-1',
            runId: 'run-1',
            type: 'generated-file',
            kind: 'image',
            mimeType: 'image/png',
            fileName: 'cat.png',
            byteLength: 100,
            archivedAt: new Date().toISOString(),
            expiresAt: new Date(Date.now() + 60000).toISOString(),
        }
        const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response('image'))
        vi.stubGlobal('fetch', fetchMock)
        vi.stubGlobal('URL', { ...URL, createObjectURL: createObjectUrlMock, revokeObjectURL: revokeObjectUrlMock })

        await act(async () => render(<ImageResultPart enabled part={part} />))

        expect(screen.getByRole('img').getAttribute('src')).toBe('blob:preview')
        expect(screen.getByRole('link', { name: '下载生成图片' }).getAttribute('download')).toBe('cat.png')
        expect(fetchMock).toHaveBeenCalledWith('/api/chat/artifacts/artifact-1/content', {
            cache: 'no-store',
            signal: expect.any(AbortSignal),
        })
        expect(localImageCacheMocks.readLocalImageResultCache).not.toHaveBeenCalled()
        expect(localImageCacheMocks.writeLocalImageResultCache).not.toHaveBeenCalled()

        await act(async () => {
            if (removal === 'expiry') await vi.advanceTimersByTimeAsync(60000)
            else window.dispatchEvent(new CustomEvent(artifactRemovedEvent, { detail: part.artifactId }))
        })

        expect(screen.queryByRole('img')).toBeNull()
        expect(screen.queryByRole('link', { name: '下载生成图片' })).toBeNull()
        expect(screen.getByRole('status').textContent).toContain(removal === 'expiry' ? '文件已过期' : '文件已删除')
        expect(revokeObjectUrlMock).toHaveBeenCalledWith('blob:preview')
    })

    it('keeps a compact shimmer placeholder until an image with unknown dimensions is decoded', async () => {
        let resolveResponse: (response: Response) => void = () => undefined
        let finishDecoding: () => void = () => undefined
        decodeImageMock.mockReturnValue(new Promise<void>(resolve => (finishDecoding = resolve)))
        const fetchMock = vi.fn<typeof fetch>(() => new Promise<Response>(resolve => (resolveResponse = resolve)))
        vi.stubGlobal('fetch', fetchMock)
        vi.stubGlobal('URL', {
            ...URL,
            createObjectURL: createObjectUrlMock,
            revokeObjectURL: revokeObjectUrlMock,
        })

        const { container } = render(<ImageResultPart brief={createBrief()} enabled part={createResult()} />)

        await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
        const placeholder = screen.getByRole('status')
        expect(placeholder.classList.contains('max-w-[320px]')).toBe(true)
        expect(placeholder.querySelector('[data-slot="image-generation-preview-art"]')).toBeTruthy()
        expect(screen.queryByText('正在加载图片…')).toBeNull()
        expect(screen.queryByRole('link', { name: '下载生成图片' })).toBeNull()
        expect(screen.queryByText('图片读取成功后会保存在当前浏览器。')).toBeNull()
        expect(screen.queryByText(/正在准备临时图片预览|图像生成完成后将准备临时预览/)).toBeNull()

        resolveResponse(new Response('image', { status: 200, headers: { 'content-type': 'image/jpeg' } }))
        await waitFor(() => expect(decodeImageMock).toHaveBeenCalledTimes(1))
        expect(screen.getByRole('status')).toBe(placeholder)
        expect(screen.queryByRole('img')).toBeNull()
        finishDecoding()

        const image = await screen.findByRole('img')
        expect(image.getAttribute('width')).toBe('1600')
        expect(image.getAttribute('height')).toBe('900')
        expect(container.querySelector('[data-slot="image-generation-preview-placeholder"]')).toBeNull()
        // 就绪图片按固有比例展示，不再受固定比例框裁切
        expect(container.querySelector('[data-slot="aspect-ratio"]')).toBeNull()
        expect(screen.getByRole('link', { name: '下载生成图片' })).toBeTruthy()
    })

    it('uses the same width limit for a known-size placeholder and the decoded image', async () => {
        const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response('image'))
        vi.stubGlobal('fetch', fetchMock)
        vi.stubGlobal('URL', { ...URL, createObjectURL: createObjectUrlMock, revokeObjectURL: revokeObjectUrlMock })
        const part = { ...createResult(), width: 1600, height: 900 }
        const { container, rerender } = render(<ImageResultPart enabled={false} part={part} />)
        const widthLimit = container.querySelector<HTMLElement>('[data-slot="image-generation-preview-placeholder"]')?.parentElement?.style
            .maxWidth
        expect(widthLimit).toBeTruthy()

        rerender(<ImageResultPart enabled part={part} />)
        const image = await screen.findByRole('img')
        expect(image.parentElement?.style.maxWidth).toBe(widthLimit)
    })

    it('uses a cached Blob without refetching an expired result', async () => {
        const cachedBlob = new Blob(['cached'], { type: 'image/jpeg' })
        localImageCacheMocks.readLocalImageResultCache.mockResolvedValue({
            data: {
                blob: cachedBlob,
                byteLength: cachedBlob.size,
                conversationId: 'conv-1',
                createdAt: '2026-07-05T10:00:00.000Z',
                lastAccessedAt: '2026-07-05T10:00:00.000Z',
                mimeType: 'image/jpeg',
                runId: 'run-1',
            },
            status: 'valid',
        })
        vi.stubGlobal('fetch', vi.fn())
        vi.stubGlobal('URL', {
            ...URL,
            createObjectURL: createObjectUrlMock,
            revokeObjectURL: revokeObjectUrlMock,
        })

        render(<ImageResultPart brief={createBrief()} enabled part={{ ...createResult(), expiresAt: '2000-01-01T00:00:00.000Z' }} />)

        await waitFor(() => expect(screen.getByRole('img')).toBeTruthy())
        expect(fetch).not.toHaveBeenCalled()
    })

    it('shows an expired placeholder without fetching when neither cache nor temporary result is available', async () => {
        vi.stubGlobal('fetch', vi.fn())

        const { container } = render(
            <ImageResultPart brief={createBrief()} enabled part={{ ...createResult(), expiresAt: '2000-01-01T00:00:00.000Z' }} />
        )

        await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('图片已失效'))
        expect(screen.getByText(/重新发起 \/image/)).toBeTruthy()
        expect(fetch).not.toHaveBeenCalled()
        expect(container.querySelector('[data-slot="aspect-ratio"]')).toBeTruthy()
        expect(screen.queryByRole('link', { name: '下载生成图片' })).toBeNull()
    })

    it('keeps a proportional preview frame when the image request fails', async () => {
        vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockRejectedValue(new Error('network unavailable')))

        const { container } = render(<ImageResultPart brief={createBrief()} enabled part={createResult()} />)

        await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('图片预览不可用'))
        expect(container.querySelector('[data-slot="aspect-ratio"]')).toBeTruthy()
        expect(screen.queryByRole('link', { name: '下载生成图片' })).toBeNull()
    })
})
