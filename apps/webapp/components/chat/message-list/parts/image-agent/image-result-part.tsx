'use client'

import { Download, ImageOff } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'

import { artifactContentPath, artifactRemovedEvent, isArtifactUnavailable } from '@/components/instamind/artifact-library/artifact-access'
import { readLocalImageResultCache, writeLocalImageResultCache } from '@/components/instamind/local-chat-persistence/store'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { AspectRatio } from '@/components/ui/aspect-ratio'
import { Button } from '@/components/ui/button'
import type { GeneratedFilePart, ImageBriefPart, ImageResultPart as ImageResultPartModel } from '@/lib/ai/types/message'

import { ImageGenerationPreviewPlaceholder } from './image-generation-preview-placeholder'

type ResultState =
    | { status: 'idle' | 'loading' }
    | { height: number; objectUrl: string; status: 'ready'; width: number }
    | { message: string; status: 'error' }
    | { status: 'expired' | 'removed' }

export function ImageGenerationLoadingResultCard({
    aspectRatio,
    height,
    width,
}: {
    aspectRatio?: ImageBriefPart['summary']['aspectRatio']
    height?: number
    width?: number
}) {
    if (width && height) {
        return (
            <div className="w-full" style={{ maxWidth: imagePreviewMaxWidth(width, height) }}>
                <ImageGenerationPreviewPlaceholder height={height} width={width} />
            </div>
        )
    }
    return <ImageGenerationPreviewPlaceholder aspectRatio={aspectRatio} className="max-w-lg" />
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
    part: ImageResultPartModel | GeneratedFilePart
}) {
    const [state, setState] = useState<ResultState>({ status: 'idle' })
    const alt = useMemo(() => createSafeImageAlt(brief), [brief])
    const { expiresAt, mimeType, runId } = part
    const artifactId = part.type === 'generated-file' ? part.artifactId : undefined
    const contentPath = part.type === 'generated-file' ? artifactContentPath(part.artifactId) : part.contentPath
    const fileName = part.type === 'generated-file' ? part.fileName : part.suggestedFileName
    const width = part.type === 'image-result' ? part.width : undefined
    const height = part.type === 'image-result' ? part.height : undefined

    useEffect(() => {
        if (!enabled) return

        const controller = new AbortController()
        const deadline = Date.parse(expiresAt)
        let objectUrl: string | undefined
        let active = true

        function releasePreview() {
            active = false
            controller.abort()
            if (objectUrl) {
                URL.revokeObjectURL(objectUrl)
                objectUrl = undefined
            }
        }

        function removePreview(status: 'expired' | 'removed') {
            if (!active) return
            releasePreview()
            setState({ status })
        }

        function handleArtifactRemoved(event: Event) {
            if (event instanceof CustomEvent && event.detail === artifactId) removePreview('removed')
        }

        const expiryTimer = artifactId ? window.setTimeout(() => removePreview('expired'), Math.max(0, deadline - Date.now())) : undefined
        if (artifactId) window.addEventListener(artifactRemovedEvent, handleArtifactRemoved)

        async function preparePreview(blob: Blob) {
            const url = URL.createObjectURL(blob)
            objectUrl = url
            const image = new Image()
            image.src = url
            await image.decode()
            if (!active) return false
            if (artifactId && Date.now() >= deadline) {
                removePreview('expired')
                return false
            }

            setState({ height: image.naturalHeight, objectUrl: url, status: 'ready', width: image.naturalWidth })
            return true
        }

        void (async () => {
            await Promise.resolve()
            if (!active) {
                return
            }

            setState({ status: 'loading' })

            const cachedResult = artifactId ? undefined : await readLocalImageResultCache(runId, conversationId)

            if (!active) {
                return
            }

            try {
                if (cachedResult?.status === 'valid') {
                    await preparePreview(cachedResult.data.blob)
                    return
                }

                if (deadline <= Date.now()) {
                    removePreview('expired')
                    return
                }

                const response = await fetch(contentPath, { signal: controller.signal, ...(artifactId ? { cache: 'no-store' } : {}) })
                if (!response.ok) {
                    if (artifactId && isArtifactUnavailable(response.status)) {
                        removePreview(response.status === 410 ? 'expired' : 'removed')
                        return
                    }
                    const payload = (await response.json().catch(() => null)) as { code?: string } | null
                    throw new ImageContentFetchError(payload?.code)
                }

                const blob = await response.blob()
                if (!active || !(await preparePreview(blob)) || artifactId) return

                const imageMimeType = resolveImageMimeType(mimeType ?? blob.type)

                if (!imageMimeType) {
                    return
                }

                void writeLocalImageResultCache({
                    blob,
                    conversationId,
                    mimeType: imageMimeType,
                    runId,
                })
            } catch (error) {
                if (!active || (error instanceof DOMException && error.name === 'AbortError')) {
                    return
                }

                setState(
                    error instanceof ImageContentFetchError && error.code === 'IMAGE_RESULT_EXPIRED'
                        ? { status: 'expired' }
                        : { message: artifactId ? '图片暂时无法读取，请稍后重试。' : imageContentErrorMessage(error), status: 'error' }
                )
            }
        })()

        return () => {
            releasePreview()
            window.clearTimeout(expiryTimer)
            if (artifactId) window.removeEventListener(artifactRemovedEvent, handleArtifactRemoved)
        }
    }, [artifactId, contentPath, conversationId, enabled, expiresAt, mimeType, runId])

    if (state.status === 'idle' || state.status === 'loading') {
        return width && height ? (
            <ImageGenerationLoadingResultCard height={height} width={width} />
        ) : (
            <ImageGenerationPreviewPlaceholder className="w-full max-w-[320px]" />
        )
    }

    return (
        <div className="mb-3">
            {state.status === 'ready' ? (
                <div className="group/image relative w-full" style={{ maxWidth: imagePreviewMaxWidth(state.width, state.height) }}>
                    <img
                        src={state.objectUrl}
                        alt={alt}
                        width={state.width}
                        height={state.height}
                        className="block h-auto w-full rounded-xl"
                    />
                    {/* 触屏没有 hover，直接用 max-md 兜底常显，避免下载入口不可达。 */}
                    <Button
                        asChild
                        size="icon-sm"
                        variant="secondary"
                        className="absolute right-2 bottom-2 rounded-full opacity-0 shadow-sm transition-opacity group-hover/image:opacity-100 focus-within:opacity-100 max-md:opacity-100"
                    >
                        <a
                            href={state.objectUrl}
                            download={fileName}
                            aria-label="下载生成图片"
                            onClick={event => {
                                if (artifactId && Date.now() >= Date.parse(expiresAt)) event.preventDefault()
                            }}
                        >
                            <Download />
                        </a>
                    </Button>
                </div>
            ) : null}
            {part.type === 'image-result' && state.status === 'expired' ? (
                <ExpiredImagePlaceholder aspectRatio={brief?.summary.aspectRatio} part={part} />
            ) : null}
            {part.type === 'generated-file' && (state.status === 'expired' || state.status === 'removed') ? (
                <p
                    role="status"
                    className="max-w-lg rounded-xl border border-border px-3 py-2 text-sm wrap-break-word text-muted-foreground"
                >
                    {fileName} · {state.status === 'expired' ? '文件已过期' : '文件已删除或不可用'}
                </p>
            ) : null}
            {state.status === 'error' ? (
                <ImageErrorPlaceholder aspectRatio={brief?.summary.aspectRatio} height={height} message={state.message} width={width} />
            ) : null}
        </div>
    )
}

function imagePreviewMaxWidth(width: number, height: number): string {
    const ratio = width / height
    // 同时受容器宽度、原图宽度和预览高度上限约束，避免裁切或放大。
    return `min(100%, ${width}px, 32rem, ${60 * ratio}vh, ${32 * ratio}rem)`
}

function createSafeImageAlt(brief?: ImageBriefPart): string {
    if (!brief) {
        return 'AI Mind 生成的图片'
    }

    const subjects = brief.summary.subjects.join('、')
    const scene = brief.summary.scene ? `，场景：${brief.summary.scene}` : ''
    return `AI Mind 生成的图片：${subjects}${scene}`
}

function previewRatio(part: { height?: number; width?: number }, aspectRatio?: ImageBriefPart['summary']['aspectRatio']): number {
    return part.width && part.height
        ? part.width / part.height
        : aspectRatio === 'landscape'
          ? 4 / 3
          : aspectRatio === 'portrait'
            ? 3 / 4
            : 1
}

function resolveImageMimeType(mimeType: string): 'image/jpeg' | 'image/png' | 'image/webp' | null {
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
    height,
    message,
    width,
}: {
    aspectRatio?: ImageBriefPart['summary']['aspectRatio']
    height?: number
    message: string
    width?: number
}) {
    return (
        <AspectRatio
            ratio={previewRatio({ height, width }, aspectRatio)}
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
