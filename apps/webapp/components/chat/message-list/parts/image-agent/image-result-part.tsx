'use client'

import { Download, ImageOff } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'

import { readLocalImageResultCache, writeLocalImageResultCache } from '@/components/instamind/local-chat-persistence/store'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { AspectRatio } from '@/components/ui/aspect-ratio'
import { Button } from '@/components/ui/button'
import type { ImageBriefPart, ImageResultPart as ImageResultPartModel } from '@/lib/ai/types/message'

import { ImageGenerationPreviewPlaceholder } from './image-generation-preview-placeholder'

type ResultState =
    | { status: 'idle' | 'loading' }
    | { objectUrl: string; source: 'cache' | 'temporary'; status: 'ready' }
    | { message: string; status: 'error' }
    | { status: 'expired' }

export function ImageGenerationLoadingResultCard({
    aspectRatio,
    height,
    width,
}: {
    aspectRatio?: ImageBriefPart['summary']['aspectRatio']
    height?: number
    width?: number
}) {
    return <ImageGenerationPreviewPlaceholder aspectRatio={aspectRatio} className="mb-3 max-w-lg" height={height} width={width} />
}

export function ImageResultPart({
    brief,
    conversationId,
    enabled,
    part,
}: {
    brief?: ImageBriefPart
    conversationId?: string
    enabled: boolean
    part: ImageResultPartModel
}) {
    const [state, setState] = useState<ResultState>({ status: 'idle' })
    const alt = useMemo(() => createSafeImageAlt(brief), [brief])

    useEffect(() => {
        const controller = new AbortController()
        let objectUrl: string | undefined
        let active = true

        void (async () => {
            await Promise.resolve()
            if (!active || !enabled) {
                return
            }

            setState({ status: 'loading' })

            const cachedResult = await readLocalImageResultCache(part.runId, conversationId)

            if (!active) {
                return
            }

            if (cachedResult.status === 'valid') {
                objectUrl = URL.createObjectURL(cachedResult.data.blob)
                setState({ objectUrl, source: 'cache', status: 'ready' })
                return
            }

            if (Date.parse(part.expiresAt) <= Date.now()) {
                setState({ status: 'expired' })
                return
            }

            try {
                const response = await fetch(part.contentPath, { signal: controller.signal })
                if (!response.ok) {
                    const payload = (await response.json().catch(() => null)) as { code?: string } | null
                    throw new ImageContentFetchError(payload?.code)
                }

                const blob = await response.blob()
                if (!active) {
                    return
                }

                objectUrl = URL.createObjectURL(blob)
                setState({ objectUrl, source: 'temporary', status: 'ready' })

                const mimeType = resolveImageMimeType(part, blob)

                if (!mimeType) {
                    return
                }

                void writeLocalImageResultCache({
                    blob,
                    conversationId,
                    mimeType,
                    runId: part.runId,
                }).then(result => {
                    if (active && result.status === 'written') {
                        setState(current =>
                            current.status === 'ready' && current.objectUrl === objectUrl ? { ...current, source: 'cache' } : current
                        )
                    }
                })
            } catch (error) {
                if (!active || (error instanceof DOMException && error.name === 'AbortError')) {
                    return
                }

                setState(
                    error instanceof ImageContentFetchError && error.code === 'IMAGE_RESULT_EXPIRED'
                        ? { status: 'expired' }
                        : { message: imageContentErrorMessage(error), status: 'error' }
                )
            }
        })()

        return () => {
            active = false
            controller.abort()
            if (objectUrl) {
                URL.revokeObjectURL(objectUrl)
            }
        }
    }, [conversationId, enabled, part, part.contentPath, part.expiresAt, part.mimeType, part.runId])

    if (state.status === 'idle' || state.status === 'loading') {
        return <ImageGenerationLoadingResultCard aspectRatio={brief?.summary.aspectRatio} height={part.height} width={part.width} />
    }

    return (
        <div className="mb-3">
            {state.status === 'ready' ? (
                // 普通聊天生图没有真实宽高，按图片固有比例展示并限制最大宽高，避免固定比例框结合 object-cover 裁切。
                <div className="group/image relative w-fit max-w-lg">
                    <img
                        src={state.objectUrl}
                        alt={alt}
                        className="block h-auto max-h-[min(60vh,32rem)] w-auto max-w-full rounded-xl object-contain"
                    />
                    {/* 触屏没有 hover，直接用 max-md 兜底常显，避免下载入口不可达。 */}
                    <Button
                        asChild
                        size="icon-sm"
                        variant="secondary"
                        className="absolute right-2 bottom-2 rounded-full opacity-0 shadow-sm transition-opacity group-hover/image:opacity-100 focus-within:opacity-100 max-md:opacity-100"
                    >
                        <a href={state.objectUrl} download={part.suggestedFileName} aria-label="下载生成图片">
                            <Download />
                        </a>
                    </Button>
                </div>
            ) : null}
            {state.status === 'expired' ? <ExpiredImagePlaceholder aspectRatio={brief?.summary.aspectRatio} part={part} /> : null}
            {state.status === 'error' ? (
                <ImageErrorPlaceholder aspectRatio={brief?.summary.aspectRatio} message={state.message} part={part} />
            ) : null}
        </div>
    )
}

function createSafeImageAlt(brief?: ImageBriefPart): string {
    if (!brief) {
        return 'AI Mind 生成的图片'
    }

    const subjects = brief.summary.subjects.join('、')
    const scene = brief.summary.scene ? `，场景：${brief.summary.scene}` : ''
    return `AI Mind 生成的图片：${subjects}${scene}`
}

function previewRatio(part: ImageResultPartModel, aspectRatio?: ImageBriefPart['summary']['aspectRatio']): number {
    return part.width && part.height
        ? part.width / part.height
        : aspectRatio === 'landscape'
          ? 4 / 3
          : aspectRatio === 'portrait'
            ? 3 / 4
            : 1
}

function resolveImageMimeType(part: ImageResultPartModel, blob: Blob): 'image/jpeg' | 'image/png' | 'image/webp' | null {
    const mimeType = part.mimeType ?? blob.type

    return mimeType === 'image/jpeg' || mimeType === 'image/png' || mimeType === 'image/webp' ? mimeType : null
}

function ExpiredImagePlaceholder({
    aspectRatio,
    part,
}: {
    aspectRatio?: ImageBriefPart['summary']['aspectRatio']
    part: ImageResultPartModel
}) {
    return (
        <AspectRatio
            ratio={previewRatio(part, aspectRatio)}
            className="max-w-lg overflow-hidden rounded-lg border border-dashed border-border bg-muted/50"
        >
            <div className="flex size-full flex-col items-center justify-center gap-2 px-6 text-center" role="alert">
                <ImageOff className="size-8 text-muted-foreground" aria-hidden="true" />
                <p className="font-medium text-foreground">图片已失效</p>
                <p className="text-sm text-muted-foreground">本地缓存已被清理，且临时图片已过期。请重新发起 /image。</p>
            </div>
        </AspectRatio>
    )
}

function ImageErrorPlaceholder({
    aspectRatio,
    message,
    part,
}: {
    aspectRatio?: ImageBriefPart['summary']['aspectRatio']
    message: string
    part: ImageResultPartModel
}) {
    return (
        <AspectRatio
            ratio={previewRatio(part, aspectRatio)}
            className="max-w-lg overflow-hidden rounded-lg border border-dashed border-destructive/40 bg-destructive/5"
        >
            <div className="flex size-full items-center p-4">
                <ImageErrorAlert message={message} />
            </div>
        </AspectRatio>
    )
}

function ImageErrorAlert({ message }: { message: string }) {
    return (
        <Alert variant="destructive">
            <AlertTitle>图片预览不可用</AlertTitle>
            <AlertDescription>{message}</AlertDescription>
        </Alert>
    )
}

class ImageContentFetchError extends Error {
    constructor(readonly code?: string) {
        super('Image content fetch failed.')
        this.name = 'ImageContentFetchError'
    }
}

function imageContentErrorMessage(error: unknown): string {
    if (error instanceof ImageContentFetchError && error.code === 'IMAGE_RESULT_EXPIRED') {
        return '临时图片已过期，请重新发起 /image。'
    }

    return '图片结果暂时无法读取，请重新发起 /image。'
}
