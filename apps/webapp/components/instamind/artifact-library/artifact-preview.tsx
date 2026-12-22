'use client'

import { Download } from 'lucide-react'
import { useEffect, useState } from 'react'
import { Streamdown } from 'streamdown'

import { Button } from '@/components/ui/button'
import { message } from '@/components/ui/message'
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet'
import { Skeleton } from '@/components/ui/skeleton'
import type { GeneratedArtifactReference } from '@/lib/ai/generated-artifacts/contracts'

import { artifactContentPath, downloadArtifact, isArtifactUnavailable } from './artifact-access'

type PreviewContent = { type: 'loading' | 'unavailable' | 'error' } | { type: 'image' | 'markdown'; value: string }
type PreviewArtifact = Pick<GeneratedArtifactReference, 'id' | 'kind' | 'fileName' | 'expiresAt'>

export function ArtifactPreview({
    artifact,
    onClose,
    onUnavailable,
}: {
    artifact: PreviewArtifact
    onClose: () => void
    onUnavailable: () => void
}) {
    const { id, kind, fileName, expiresAt } = artifact
    const [content, setContent] = useState<PreviewContent>({ type: 'loading' })
    const [downloading, setDownloading] = useState(false)

    useEffect(() => {
        const controller = new AbortController()
        const deadline = Date.parse(expiresAt)
        let objectUrl: string | undefined
        const expiryTimer = window.setTimeout(
            () => {
                controller.abort()
                if (objectUrl) URL.revokeObjectURL(objectUrl)
                setContent({ type: 'unavailable' })
            },
            Math.max(0, deadline - Date.now())
        )

        void (async () => {
            try {
                if (Date.now() >= deadline) return
                const response = await fetch(artifactContentPath(id), { cache: 'no-store', signal: controller.signal })
                if (controller.signal.aborted) return
                if (!response.ok) {
                    setContent({ type: isArtifactUnavailable(response.status) ? 'unavailable' : 'error' })
                    return
                }

                if (kind === 'image') {
                    const blob = await response.blob()
                    if (controller.signal.aborted) return
                    objectUrl = URL.createObjectURL(blob)
                    setContent({ type: 'image', value: objectUrl })
                } else {
                    const markdown = await response.text()
                    if (controller.signal.aborted) return
                    setContent({ type: 'markdown', value: markdown })
                }
            } catch {
                if (!controller.signal.aborted) setContent({ type: 'error' })
            }
        })()

        return () => {
            controller.abort()
            window.clearTimeout(expiryTimer)
            if (objectUrl) URL.revokeObjectURL(objectUrl)
        }
    }, [expiresAt, id, kind])

    function closePreview() {
        if (content.type === 'unavailable') onUnavailable()
        onClose()
    }

    async function handleDownload() {
        setDownloading(true)
        const result = await downloadArtifact(artifact)
        setDownloading(false)
        if (result === 'unavailable') setContent({ type: 'unavailable' })
        if (result === 'failed') message.add({ title: '下载失败，请重试' })
    }

    return (
        <Sheet open onOpenChange={open => !open && closePreview()}>
            <SheetContent
                side="right"
                closeLabel="关闭预览"
                className="flex min-h-0 w-full max-w-xl flex-col gap-5 p-5 sm:w-[calc(100vw-2.75rem)]"
            >
                <SheetHeader>
                    <SheetTitle className="wrap-break-word">{fileName}</SheetTitle>
                    <SheetDescription className="sr-only">文件预览</SheetDescription>
                </SheetHeader>
                <div className="min-h-0 flex-1 overflow-auto">
                    {content.type === 'loading' ? <Skeleton className="h-32 w-full" aria-label="文件加载中" /> : null}
                    {content.type === 'unavailable' ? (
                        <p role="status" className="text-sm text-muted-foreground">
                            文件已过期或删除。
                        </p>
                    ) : null}
                    {content.type === 'error' ? (
                        <p role="alert" className="text-sm text-destructive">
                            暂时无法打开文件，请稍后重试。
                        </p>
                    ) : null}
                    {content.type === 'image' ? (
                        <img src={content.value} alt={fileName} className="mx-auto max-h-full max-w-full rounded-lg object-contain" />
                    ) : null}
                    {content.type === 'markdown' ? (
                        <Streamdown mode="static" skipHtml disallowedElements={['img', 'a']} unwrapDisallowed>
                            {content.value}
                        </Streamdown>
                    ) : null}
                </div>
                {content.type === 'image' || content.type === 'markdown' ? (
                    <Button
                        type="button"
                        variant="outline"
                        className="self-start"
                        onClick={() => void handleDownload()}
                        disabled={downloading}
                    >
                        <Download data-icon="inline-start" />
                        下载
                    </Button>
                ) : null}
            </SheetContent>
        </Sheet>
    )
}
