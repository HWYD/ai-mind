'use client'

import { ArrowLeft, Download, FileText, Image, MoreHorizontal, Trash2 } from 'lucide-react'
import { useEffect, useState } from 'react'

import { Alert, AlertTitle } from '@/components/ui/alert'
import {
    AlertDialog,
    AlertDialogAction,
    AlertDialogCancel,
    AlertDialogContent,
    AlertDialogDescription,
    AlertDialogFooter,
    AlertDialogHeader,
    AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { message } from '@/components/ui/message'
import { Skeleton } from '@/components/ui/skeleton'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { generatedArtifactListSchema, type GeneratedArtifactReference } from '@/lib/ai/generated-artifacts/contracts'
import { cn } from '@/lib/utils'

import { artifactRemovedEvent, downloadArtifact } from './artifact-access'
import { ArtifactPreview } from './artifact-preview'

const tabs = [
    { id: 'all', label: '全部' },
    { id: 'markdown', label: '文档' },
    { id: 'image', label: '图像' },
] as const

const dateFormat = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })

export function ArtifactLibrary({ onClose }: { onClose: () => void }) {
    const [artifacts, setArtifacts] = useState<GeneratedArtifactReference[]>([])
    const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading')
    const [tab, setTab] = useState('all')
    const [reload, setReload] = useState(0)
    const [now, setNow] = useState(Date.now)
    const [preview, setPreview] = useState<GeneratedArtifactReference | null>(null)
    const [selectedForDelete, setSelectedForDelete] = useState<GeneratedArtifactReference | null>(null)
    const [deleting, setDeleting] = useState(false)

    useEffect(() => {
        const controller = new AbortController()
        void (async () => {
            try {
                const response = await fetch('/api/chat/artifacts', { cache: 'no-store', signal: controller.signal })
                if (!response.ok) throw new Error('Artifact list request failed')
                const payload: unknown = await response.json()
                if (controller.signal.aborted) return
                setArtifacts(generatedArtifactListSchema.parse(payload).artifacts)
                setNow(Date.now())
                setStatus('ready')
            } catch {
                if (!controller.signal.aborted) setStatus('error')
            }
        })()
        return () => controller.abort()
    }, [reload])

    const activeArtifacts = artifacts.filter(artifact => Date.parse(artifact.expiresAt) > now)
    const earliestExpiry = Math.min(...activeArtifacts.map(artifact => Date.parse(artifact.expiresAt)))

    useEffect(() => {
        if (!Number.isFinite(earliestExpiry)) return
        const timer = window.setTimeout(() => setNow(Date.now()), Math.max(0, earliestExpiry - Date.now()))
        return () => window.clearTimeout(timer)
    }, [earliestExpiry, now])

    function removeArtifact(id: string) {
        setArtifacts(current => current.filter(artifact => artifact.id !== id))
    }

    async function handleDownload(artifact: GeneratedArtifactReference) {
        const result = await downloadArtifact(artifact)
        if (result === 'unavailable') {
            removeArtifact(artifact.id)
            message.add({ title: '文件已过期或删除' })
        }
        if (result === 'failed') message.add({ title: '下载失败，请重试' })
    }

    async function handleDelete() {
        if (!selectedForDelete || deleting) return
        setDeleting(true)
        try {
            const response = await fetch(`/api/chat/artifacts/${encodeURIComponent(selectedForDelete.id)}`, { method: 'DELETE' })
            if (!response.ok && response.status !== 404 && response.status !== 410) throw new Error('Artifact deletion failed')
            removeArtifact(selectedForDelete.id)
            window.dispatchEvent(new CustomEvent(artifactRemovedEvent, { detail: selectedForDelete.id }))
            setSelectedForDelete(null)
        } catch {
            message.add({ title: '删除失败，请重试' })
        } finally {
            setDeleting(false)
        }
    }

    const shownArtifacts = activeArtifacts.filter(artifact => tab === 'all' || artifact.kind === tab)

    return (
        <section
            className="mx-auto flex w-full max-w-5xl flex-col gap-6 px-4 py-6 sm:px-8 lg:py-10"
            aria-labelledby="artifact-library-title"
        >
            <header className="flex items-center justify-between gap-4">
                <h1 id="artifact-library-title" className="text-2xl font-semibold">
                    资料空间
                </h1>
                <Button type="button" variant="ghost" size="sm" onClick={onClose}>
                    <ArrowLeft data-icon="inline-start" />
                    返回聊天
                </Button>
            </header>
            <Tabs value={tab} onValueChange={setTab}>
                <TabsList aria-label="资料类型">
                    {tabs.map(({ id, label }) => (
                        <TabsTrigger key={id} value={id}>
                            {label}
                        </TabsTrigger>
                    ))}
                </TabsList>
                {tabs.map(({ id }) => (
                    <TabsContent key={id} value={id}>
                        {id === tab ? (
                            <>
                                {status === 'loading' ? <Skeleton className="mt-3 h-16 w-full" aria-label="正在加载资料" /> : null}
                                {status === 'error' ? (
                                    <div className="mt-3 flex flex-col items-start gap-2">
                                        <Alert variant="destructive">
                                            <AlertTitle>资料加载失败</AlertTitle>
                                        </Alert>
                                        <Button
                                            type="button"
                                            variant="outline"
                                            onClick={() => {
                                                setStatus('loading')
                                                setReload(count => count + 1)
                                            }}
                                        >
                                            重试
                                        </Button>
                                    </div>
                                ) : null}
                                {status === 'ready' && shownArtifacts.length === 0 ? (
                                    <p className="py-10 text-center text-sm text-muted-foreground">暂无资料</p>
                                ) : null}
                                {status === 'ready' && shownArtifacts.length > 0 ? (
                                    <ul className="divide-y divide-border" aria-label="资料列表">
                                        {shownArtifacts.map(artifact => {
                                            const Icon = artifact.kind === 'image' ? Image : FileText
                                            return (
                                                <li key={artifact.id} className="flex min-w-0 items-center gap-3 py-1">
                                                    <Button
                                                        type="button"
                                                        variant="ghost"
                                                        className="h-auto min-w-0 flex-1 justify-start gap-4 px-2 py-3 text-left"
                                                        aria-label={`预览 ${artifact.fileName}`}
                                                        onClick={() => setPreview(artifact)}
                                                    >
                                                        <span
                                                            className={cn(
                                                                'flex size-10 shrink-0 items-center justify-center rounded-lg',
                                                                artifact.kind === 'image'
                                                                    ? 'bg-[var(--composer-focus-soft)] text-[var(--composer-focus)]'
                                                                    : 'bg-muted text-muted-foreground'
                                                            )}
                                                        >
                                                            <Icon className="size-5" aria-hidden="true" />
                                                        </span>
                                                        <span className="flex min-w-0 flex-col gap-1">
                                                            <span className="truncate">{artifact.fileName}</span>
                                                            <span className="text-xs font-normal text-muted-foreground">
                                                                {artifact.kind === 'image' ? '图像' : 'Markdown'} ·{' '}
                                                                {dateFormat.format(new Date(artifact.archivedAt))}
                                                            </span>
                                                        </span>
                                                    </Button>
                                                    <DropdownMenu>
                                                        <DropdownMenuTrigger asChild>
                                                            <Button
                                                                type="button"
                                                                variant="ghost"
                                                                size="icon-sm"
                                                                aria-label={`${artifact.fileName} 的操作`}
                                                            >
                                                                <MoreHorizontal />
                                                            </Button>
                                                        </DropdownMenuTrigger>
                                                        <DropdownMenuContent align="end">
                                                            <DropdownMenuGroup>
                                                                <DropdownMenuItem onSelect={() => void handleDownload(artifact)}>
                                                                    <Download />
                                                                    下载
                                                                </DropdownMenuItem>
                                                                <DropdownMenuItem
                                                                    variant="destructive"
                                                                    onSelect={() => setSelectedForDelete(artifact)}
                                                                >
                                                                    <Trash2 />
                                                                    删除
                                                                </DropdownMenuItem>
                                                            </DropdownMenuGroup>
                                                        </DropdownMenuContent>
                                                    </DropdownMenu>
                                                </li>
                                            )
                                        })}
                                    </ul>
                                ) : null}
                            </>
                        ) : null}
                    </TabsContent>
                ))}
            </Tabs>
            {preview ? (
                <ArtifactPreview
                    key={preview.id}
                    artifact={preview}
                    onClose={() => setPreview(null)}
                    onUnavailable={() => removeArtifact(preview.id)}
                />
            ) : null}
            <AlertDialog open={Boolean(selectedForDelete)} onOpenChange={open => !open && !deleting && setSelectedForDelete(null)}>
                <AlertDialogContent>
                    <AlertDialogHeader>
                        <AlertDialogTitle>删除资料？</AlertDialogTitle>
                        <AlertDialogDescription className="wrap-break-word">
                            「{selectedForDelete?.fileName}」删除后无法访问。
                        </AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter>
                        <AlertDialogCancel disabled={deleting}>取消</AlertDialogCancel>
                        <AlertDialogAction
                            disabled={deleting}
                            onClick={event => {
                                event.preventDefault()
                                void handleDelete()
                            }}
                        >
                            删除
                        </AlertDialogAction>
                    </AlertDialogFooter>
                </AlertDialogContent>
            </AlertDialog>
        </section>
    )
}
