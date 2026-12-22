'use client'

import { CircleAlert, Files, MessageSquarePlus, MessageSquareText, PanelLeftClose, PanelLeftOpen } from 'lucide-react'
import { type ReactNode, useState } from 'react'

import { ScrollArea } from '@/components/ui/scroll-area'
import {
    Sidebar,
    SidebarContent,
    SidebarFooter,
    SidebarGroup,
    SidebarGroupContent,
    SidebarGroupLabel,
    SidebarHeader,
    SidebarMenu,
    SidebarMenuButton,
    SidebarMenuItem,
    SidebarProvider,
    SidebarSeparator,
    SidebarTrigger,
} from '@/components/ui/sidebar'
import { cn } from '@/lib/utils'

import { ConversationRowActions } from './conversation-row-actions'
import { ConversationTitleMarquee } from './conversation-title-marquee'
import { DailyUsagePopover } from './daily-usage-popover'
import { ProjectLinkMenu, VisitorAvatar } from './project-link-menu'
import type { ConversationListItem as ConversationListItemValue } from './types'

interface ConversationSidebarProps {
    activeView?: 'chat' | 'artifacts'
    collapsed?: boolean
    conversations: ConversationListItemValue[]
    createDisabled?: boolean
    deleteDisabled?: boolean
    disabled?: boolean
    notice?: ReactNode
    onCreateConversation: () => void
    onDeleteConversation?: (conversationId: string) => Promise<boolean> | boolean
    onOpenArtifacts?: () => void
    onProjectLinkCopied?: () => void
    onProjectLinkCopyFailed?: () => void
    onSelectConversation: (conversationId: string) => void
    onToggleCollapsed?: () => void
    turnSettlementRevision?: number
}

export function ConversationSidebar({
    activeView = 'chat',
    collapsed = false,
    conversations,
    disabled = false,
    createDisabled = disabled,
    deleteDisabled = disabled,
    notice,
    onCreateConversation,
    onDeleteConversation = () => false,
    onOpenArtifacts,
    onProjectLinkCopied,
    onProjectLinkCopyFailed,
    onSelectConversation,
    onToggleCollapsed,
    turnSettlementRevision,
}: ConversationSidebarProps) {
    const [focusedConversationId, setFocusedConversationId] = useState<string | null>(null)
    const [hoveredConversationId, setHoveredConversationId] = useState<string | null>(null)
    const recentConversations = conversations.filter(conversation => conversation.hasMessages)

    return (
        <SidebarProvider
            collapsed={collapsed}
            defaultCollapsed={collapsed}
            sidebarWidth="16.75rem"
            sidebarWidthIcon="3.75rem"
            onCollapsedChange={
                onToggleCollapsed
                    ? nextCollapsed => {
                          if (nextCollapsed !== collapsed) {
                              onToggleCollapsed()
                          }
                      }
                    : undefined
            }
        >
            <Sidebar className="hidden lg:flex">
                <SidebarHeader
                    className={cn(
                        'h-14 border-b border-sidebar-border transition-[padding] duration-200 ease-linear',
                        collapsed ? 'justify-center px-2' : 'justify-between px-4'
                    )}
                >
                    {collapsed ? null : (
                        <a
                            href="/"
                            className="flex min-w-0 items-center gap-3 rounded-xl px-1 py-1 text-sidebar-foreground transition-colors hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
                        >
                            <img src="/brand/ai-mind-icon.webp" alt="" aria-hidden="true" className="size-6 shrink-0 rounded-lg" />
                            <span className="truncate text-lg font-semibold tracking-tight">AI Mind</span>
                        </a>
                    )}
                    {onToggleCollapsed ? (
                        <SidebarTrigger
                            aria-label={collapsed ? '展开会话侧边栏' : '折叠会话侧边栏'}
                            className="text-sidebar-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
                        >
                            {collapsed ? <PanelLeftOpen className="size-4" /> : <PanelLeftClose className="size-4" />}
                        </SidebarTrigger>
                    ) : null}
                </SidebarHeader>

                <SidebarContent className="py-3">
                    <SidebarGroup className="px-2">
                        <SidebarMenu>
                            <SidebarMenuItem>
                                <SidebarMenuButton
                                    type="button"
                                    size="lg"
                                    aria-label="新聊天"
                                    disabled={createDisabled}
                                    onClick={onCreateConversation}
                                    className={cn('text-sidebar-foreground cursor-pointer', collapsed ? 'justify-center' : 'justify-start')}
                                >
                                    <MessageSquarePlus className="size-4" />
                                    <span className={cn(collapsed && 'sr-only')}>新聊天</span>
                                </SidebarMenuButton>
                            </SidebarMenuItem>
                            {onOpenArtifacts ? (
                                <SidebarMenuItem>
                                    <SidebarMenuButton
                                        type="button"
                                        size="lg"
                                        aria-label="资料空间"
                                        aria-current={activeView === 'artifacts' ? 'page' : undefined}
                                        isActive={activeView === 'artifacts'}
                                        onClick={onOpenArtifacts}
                                        className={cn(
                                            'text-sidebar-foreground cursor-pointer',
                                            collapsed ? 'justify-center' : 'justify-start'
                                        )}
                                    >
                                        <Files className="size-4" />
                                        <span className={cn(collapsed && 'sr-only')}>资料空间</span>
                                    </SidebarMenuButton>
                                </SidebarMenuItem>
                            ) : null}
                        </SidebarMenu>

                        <SidebarMenu className="mt-2 hidden group-data-[state=collapsed]/sidebar:flex">
                            <SidebarMenuItem>
                                <SidebarMenuButton
                                    type="button"
                                    size="lg"
                                    aria-label={notice ? '查看会话提示' : '展开最近会话'}
                                    onClick={onToggleCollapsed}
                                    className="justify-center text-sidebar-foreground"
                                >
                                    {notice ? (
                                        <CircleAlert className="size-4 text-destructive" />
                                    ) : (
                                        <MessageSquareText className="size-4" />
                                    )}
                                </SidebarMenuButton>
                            </SidebarMenuItem>
                        </SidebarMenu>

                        <div className="contents group-data-[state=collapsed]/sidebar:hidden">
                            <SidebarSeparator className="my-3" />
                            <SidebarGroup className="min-h-0 flex-1 px-0">
                                <SidebarGroupLabel className="px-3 pb-2">最近</SidebarGroupLabel>
                                <SidebarGroupContent className="flex min-h-0 min-w-0 max-w-full flex-1 flex-col overflow-hidden px-0">
                                    {notice ? <div className="px-2 pb-2">{notice}</div> : null}
                                    <ScrollArea className="h-full min-w-0 max-w-full overflow-hidden [&_[data-slot=scroll-area-viewport]>div]:!block [&_[data-slot=scroll-area-viewport]>div]:max-w-full [&_[data-slot=scroll-area-viewport]>div]:min-w-0 [&_[data-slot=scroll-area-viewport]>div]:w-full">
                                        <SidebarMenu className="box-border w-full min-w-0 max-w-full gap-1 overflow-hidden pr-3 pl-1">
                                            {recentConversations.map(conversation => (
                                                <SidebarMenuItem
                                                    key={conversation.id}
                                                    className="group relative min-w-0 max-w-full"
                                                    onBlurCapture={event => {
                                                        if (!event.currentTarget.contains(event.relatedTarget)) {
                                                            setFocusedConversationId(currentId =>
                                                                currentId === conversation.id ? null : currentId
                                                            )
                                                        }
                                                    }}
                                                    onFocusCapture={() => setFocusedConversationId(conversation.id)}
                                                    onPointerEnter={() => setHoveredConversationId(conversation.id)}
                                                    onPointerLeave={() =>
                                                        setHoveredConversationId(currentId =>
                                                            currentId === conversation.id ? null : currentId
                                                        )
                                                    }
                                                >
                                                    <SidebarMenuButton
                                                        type="button"
                                                        aria-current={conversation.selected ? 'page' : undefined}
                                                        aria-label={conversation.title}
                                                        isActive={conversation.selected}
                                                        disabled={disabled}
                                                        onClick={() => onSelectConversation(conversation.id)}
                                                        className={cn(
                                                            'h-11 min-w-0 max-w-full cursor-pointer justify-start rounded-2xl pr-4 pl-2 text-[15px] font-normal transition-[padding] data-[active=true]:font-normal disabled:opacity-100',
                                                            !disabled &&
                                                                'group-hover:bg-sidebar-accent group-hover:pr-11 group-hover:text-sidebar-accent-foreground group-focus-within:bg-sidebar-accent group-focus-within:pr-11 group-focus-within:text-sidebar-accent-foreground group-has-[[data-state=open]]:bg-sidebar-accent group-has-[[data-state=open]]:pr-11 group-has-[[data-state=open]]:text-sidebar-accent-foreground',
                                                            conversation.selected && 'bg-sidebar-accent text-sidebar-accent-foreground'
                                                        )}
                                                    >
                                                        <ConversationTitleMarquee
                                                            active={
                                                                focusedConversationId === conversation.id ||
                                                                hoveredConversationId === conversation.id
                                                            }
                                                            title={conversation.title}
                                                        />
                                                    </SidebarMenuButton>
                                                    {!disabled ? (
                                                        <>
                                                            <span
                                                                aria-hidden="true"
                                                                className={cn(
                                                                    'pointer-events-none absolute inset-y-1 right-1 z-[1] w-12 rounded-r-2xl bg-gradient-to-r from-transparent opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 group-has-[[data-state=open]]:opacity-100',
                                                                    conversation.selected ? 'to-sidebar-accent' : 'to-sidebar'
                                                                )}
                                                            />
                                                            <ConversationRowActions
                                                                conversationId={conversation.id}
                                                                disabled={deleteDisabled}
                                                                onDelete={onDeleteConversation}
                                                                title={conversation.title}
                                                            />
                                                        </>
                                                    ) : null}
                                                </SidebarMenuItem>
                                            ))}
                                        </SidebarMenu>
                                    </ScrollArea>
                                </SidebarGroupContent>
                            </SidebarGroup>
                        </div>
                    </SidebarGroup>
                </SidebarContent>

                <SidebarFooter className="shrink-0 border-t border-sidebar-border p-2">
                    <SidebarMenu className={collapsed ? 'items-center' : 'flex-row items-center'}>
                        <SidebarMenuItem className={collapsed ? undefined : 'min-w-0 flex-1'}>
                            <ProjectLinkMenu onProjectLinkCopied={onProjectLinkCopied} onProjectLinkCopyFailed={onProjectLinkCopyFailed}>
                                <SidebarMenuButton
                                    type="button"
                                    size="lg"
                                    aria-label="打开访客菜单"
                                    className={cn('cursor-pointer rounded-xl', collapsed && 'size-8 justify-center p-0')}
                                >
                                    <VisitorAvatar />
                                    <span className={cn(collapsed && 'sr-only')}>访客用户</span>
                                </SidebarMenuButton>
                            </ProjectLinkMenu>
                        </SidebarMenuItem>
                        <SidebarMenuItem>
                            <DailyUsagePopover turnSettlementRevision={turnSettlementRevision} />
                        </SidebarMenuItem>
                    </SidebarMenu>
                </SidebarFooter>
            </Sidebar>
        </SidebarProvider>
    )
}
