'use client'

import { Gauge } from 'lucide-react'
import { useEffect, useId, useState } from 'react'

import { Button } from '@/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Separator } from '@/components/ui/separator'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { type DailyUsage, dailyUsageSchema } from '@/lib/ai/rate-limit/usage-contract'

export function DailyUsagePopover({ turnSettlementRevision = 0 }: { turnSettlementRevision?: number }) {
    const [open, setOpen] = useState(false)
    const [usage, setUsage] = useState<DailyUsage | 'unavailable' | null>(null)
    const titleId = useId()

    useEffect(() => {
        if (!open) return

        const controller = new AbortController()
        async function fetchUsage() {
            try {
                const response = await fetch('/api/chat/usage', { cache: 'no-store', signal: controller.signal })
                if (!response.ok) throw new Error('Daily usage request failed.')
                const result = dailyUsageSchema.parse(await response.json())
                if (!controller.signal.aborted) setUsage(result)
            } catch {
                if (!controller.signal.aborted) setUsage('unavailable')
            }
        }

        void fetchUsage()
        return () => controller.abort()
    }, [open, turnSettlementRevision])

    return (
        <Popover
            open={open}
            onOpenChange={nextOpen => {
                setUsage(null)
                setOpen(nextOpen)
            }}
        >
            <TooltipProvider delayDuration={350}>
                <Tooltip>
                    <TooltipTrigger asChild>
                        <PopoverTrigger asChild>
                            <Button type="button" variant="ghost" size="icon-sm" className="cursor-pointer" aria-label="每日用量">
                                <Gauge aria-hidden="true" />
                            </Button>
                        </PopoverTrigger>
                    </TooltipTrigger>
                    <TooltipContent side="top" sideOffset={4} hidden={open}>
                        每日用量
                    </TooltipContent>
                </Tooltip>
            </TooltipProvider>
            <PopoverContent
                side="right"
                align="end"
                sideOffset={8}
                collisionPadding={8}
                aria-labelledby={titleId}
                className="flex w-[280px] max-w-(--radix-popover-content-available-width) flex-col gap-3 rounded-xl p-3 text-sm"
            >
                <h2 id={titleId} className="font-medium">
                    每日用量
                </h2>
                <Separator />
                <div role="status" className="min-h-12">
                    {usage === null ? (
                        <p className="text-muted-foreground">正在获取用量…</p>
                    ) : usage === 'unavailable' ? (
                        <p className="text-muted-foreground">暂时无法获取用量</p>
                    ) : (
                        <dl className="grid grid-cols-[1fr_auto] gap-x-3 gap-y-2">
                            <dt>聊天次数</dt>
                            <dd className="text-right tabular-nums">
                                {usage.enabled ? `剩余 ${usage.chat.remaining} / ${usage.chat.limit} 次` : '不限'}
                            </dd>
                            <dt>图片生成</dt>
                            <dd className="text-right tabular-nums">
                                {usage.enabled ? `剩余 ${usage.image.remaining} / ${usage.image.limit} 次` : '不限'}
                            </dd>
                        </dl>
                    )}
                </div>
                {usage && usage !== 'unavailable' && !usage.enabled ? null : (
                    <>
                        <Separator />
                        <p className="text-xs text-muted-foreground">每日北京时间 00:00 重置</p>
                    </>
                )}
            </PopoverContent>
        </Popover>
    )
}
