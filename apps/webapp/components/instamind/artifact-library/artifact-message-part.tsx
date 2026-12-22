'use client'

import { Download, FileText, Image } from 'lucide-react'
import { useEffect, useState } from 'react'

import { Button } from '@/components/ui/button'
import { message } from '@/components/ui/message'
import type { GeneratedFilePart } from '@/lib/ai/types/message'

import { artifactRemovedEvent, downloadArtifact } from './artifact-access'
import { ArtifactPreview } from './artifact-preview'

export function ArtifactMessagePart({ part }: { part: GeneratedFilePart }) {
    const [previewOpen, setPreviewOpen] = useState(false)
    const [downloading, setDownloading] = useState(false)
    const [unavailable, setUnavailable] = useState(false)
    const deadline = Date.parse(part.expiresAt)
    const [expired, setExpired] = useState(() => Date.now() >= deadline)

    useEffect(() => {
        if (expired) return
        const timer = window.setTimeout(() => setExpired(true), Math.max(0, deadline - Date.now()))
        return () => window.clearTimeout(timer)
    }, [deadline, expired])

    useEffect(() => {
        const handleRemoved = (event: Event) => {
            if (event instanceof CustomEvent && event.detail === part.artifactId) setUnavailable(true)
        }
        window.addEventListener(artifactRemovedEvent, handleRemoved)
        return () => window.removeEventListener(artifactRemovedEvent, handleRemoved)
    }, [part.artifactId])

    const artifact = { id: part.artifactId, fileName: part.fileName, kind: part.kind, expiresAt: part.expiresAt }
    const Icon = part.kind === 'image' ? Image : FileText

    async function handleDownload() {
        setDownloading(true)
        const result = await downloadArtifact(artifact)
        setDownloading(false)
        if (result === 'unavailable') setUnavailable(true)
        if (result === 'failed') message.add({ title: '下载失败，请重试' })
    }

    return (
        <div className="mb-3 flex w-full max-w-md items-center gap-2 rounded-xl border border-border p-2">
            {expired || unavailable ? (
                <div className="flex min-w-0 flex-1 items-center gap-2 px-2 py-1 text-muted-foreground" role="status">
                    <Icon className="size-4 shrink-0" />
                    <span className="flex min-w-0 flex-col">
                        <span className="truncate text-sm">{part.fileName}</span>
                        <span className="text-xs">{expired ? '文件已过期' : '文件已过期或删除'}</span>
                    </span>
                </div>
            ) : (
                <>
                    <Button
                        type="button"
                        variant="ghost"
                        className="h-auto min-w-0 flex-1 justify-start px-2 py-1 text-left"
                        aria-label={`预览 ${part.fileName}`}
                        onClick={() => setPreviewOpen(true)}
                    >
                        <Icon data-icon="inline-start" className="text-muted-foreground" />
                        <span className="flex min-w-0 flex-col">
                            <span className="truncate">{part.fileName}</span>
                            <span className="text-xs font-normal text-muted-foreground">{part.kind === 'image' ? '图像' : 'Markdown'}</span>
                        </span>
                    </Button>
                    <Button
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        aria-label={`下载 ${part.fileName}`}
                        disabled={downloading}
                        onClick={() => void handleDownload()}
                    >
                        <Download />
                    </Button>
                </>
            )}
            {previewOpen && !expired && !unavailable ? (
                <ArtifactPreview artifact={artifact} onClose={() => setPreviewOpen(false)} onUnavailable={() => setUnavailable(true)} />
            ) : null}
        </div>
    )
}
