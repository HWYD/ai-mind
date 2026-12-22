import type { AgentArtifactFormat, AgentArtifactKind, AgentGraphDebugSummary, PublicImageBriefSummary } from '@ai-mind/stream-core/protocol'
import type { GeneratedFileReadyChunk, PublicSourceRecord } from '@ai-mind/stream-core/protocol'

import type { TasklistAgentInterruptPayload } from '@/lib/ai/runtime/version-plan-tasklist-agent/contract/hitl-review-schema'

import type { ChatComposerDisplaySegment, ChatComposerPayload } from './chat'

export type MindRole = 'system' | 'user' | 'assistant'
export type MindMessageStatus = 'cancelled' | 'completed' | 'failed' | 'paused' | 'resuming' | 'streaming'
export type CapabilitySource = 'internal' | 'mcp'
export type CapabilityLocation = 'local' | 'remote'

export interface BasePart {
    id?: string
    type: string
}

export interface TextPart extends BasePart {
    type: 'text'
    text: string
    format: 'markdown'
    displaySegments?: ChatComposerDisplaySegment[]
}

export interface ReasoningPart extends BasePart {
    type: 'reasoning'
    text: string
    format: 'markdown'
    visibility?: 'collapsed' | 'expanded' | 'hidden'
}

export interface ToolPart extends BasePart {
    type: 'tool'
    toolName: string
    title?: string
    action?: string
    source?: CapabilitySource
    location?: CapabilityLocation
    serverId?: string
    status: 'called' | 'completed' | 'failed'
    input: string
    output?: string
    error?: string
    sources?: PublicSourceRecord[]
}

export interface ResourcePart extends BasePart {
    type: 'resource'
    resourceName: string
    uri: string
    source?: CapabilitySource
    location?: CapabilityLocation
    serverId: string
    status: 'loading' | 'completed' | 'failed'
    contentPreview?: string
    isTruncated?: boolean
    previewChars?: number
    error?: string
}

export interface SkillPart extends BasePart {
    type: 'skill'
    skillId: string
    name: string
    description?: string
}

export interface ThreadMemoryStatusPart extends BasePart {
    type: 'thread-memory-status'
    status: 'failed' | 'started' | 'succeeded'
    message: string
    pinnedDecisionCount?: number
    summaryLength?: number
}

export interface PromptPart extends BasePart {
    type: 'prompt'
    promptName: string
    source?: CapabilitySource
    location?: CapabilityLocation
    serverId?: string
    status: 'called' | 'completed' | 'failed'
    input?: string
    messageCount?: number
    error?: string
}

export type WorkflowProgressStepStatus = 'cancelled' | 'completed' | 'failed' | 'running'
export type WorkflowProgressRunStatus = 'cancelled' | 'completed' | 'failed' | 'running'

export interface WorkflowProgressStep {
    id: string
    title: string
    status: WorkflowProgressStepStatus
    summary?: string
    details: string[]
    startedAt?: number
    endedAt?: number
    durationMs?: number
    failureMessage?: string
}

export interface WorkflowProgressPart extends BasePart {
    type: 'workflow-progress'
    workflowId: string
    workflowKind: string
    title: string
    status: WorkflowProgressRunStatus
    summary?: string
    steps: WorkflowProgressStep[]
    startedAt?: number
    endedAt?: number
    durationMs?: number
    failureMessage?: string
    visibility: 'collapsed' | 'expanded'
}

export interface ImageBriefPart extends BasePart {
    type: 'image-brief'
    runId: string
    summary: PublicImageBriefSummary
}

export interface ImageResultPart extends BasePart {
    type: 'image-result'
    runId: string
    contentPath: string
    expiresAt: string
    height?: number
    mimeType?: 'image/jpeg' | 'image/png' | 'image/webp'
    suggestedFileName: string
    temporary: true
    width?: number
}

export interface GeneratedFilePart extends BasePart, Omit<GeneratedFileReadyChunk, 'type' | 'partId'> {
    id: string
    type: 'generated-file'
}

export type AgentStepStatus = 'completed' | 'failed' | 'paused' | 'running' | 'skipped'
export type AgentStepSeverity = 'error' | 'info' | 'warning'

export interface AgentGraphNodeEntry {
    durationMs?: number
    error?: string
    nodeId: string
    partId: string
    patchSummaries: string[]
    severity?: AgentStepSeverity
    status: AgentStepStatus
    stepIndex: number
    summary?: string
    tags?: string[]
    title: string
}

export interface AgentGraphRouteEntry {
    fromNodeId: string
    reason?: string
    routeLabel: string
    toNodeId: string
}

export interface AgentGraphTrace {
    debugSummary?: AgentGraphDebugSummary
    nodes: AgentGraphNodeEntry[]
    routes: AgentGraphRouteEntry[]
    runtime: 'LangGraph'
}

export interface AgentGraphPart extends BasePart {
    type: 'agent-graph'
    agentName: string
    graph: AgentGraphTrace
    runId: string
    status: AgentStepStatus
}

export type AgentRunPartStatus = 'cancelled' | 'completed' | 'failed' | 'running'

export interface AgentRunPart extends BasePart {
    type: 'agent-run'
    runId: string
    status: AgentRunPartStatus
    finalizationMode?: 'constrained' | 'normal'
    /** 本地/服务端历史恢复后的展示态；不写入 snapshot。 */
    restored?: boolean
}

export interface AgentTextPart extends BasePart {
    id: string
    type: 'agent-text'
    runId: string
    modelTurnId: string
    phase: 'pending' | 'commentary' | 'final_answer'
    status: 'streaming' | 'completed' | 'interrupted'
    text: string
    format: 'markdown'
}

export type AgentInterruptPartStatus = 'decided' | 'failed' | 'pending' | 'rejected' | 'submitting'

export interface AgentInterruptPart extends BasePart {
    type: 'agent-interrupt'
    interruptId: string
    interruptKind: 'strategy_review' | 'tasklist_revision_review'
    payload: TasklistAgentInterruptPayload
    runId: string
    status: AgentInterruptPartStatus
    threadId: string
}

export interface AgentTextArtifactViewModel {
    artifactId: string
    artifactKind: AgentArtifactKind
    artifactType: 'text'
    content: string
    error?: string
    format: AgentArtifactFormat
    metadata?: {
        charCount?: number
        generatedFrom?: string
        revision?: number
        sectionCount?: number
        targetVersion?: string
        validated?: boolean
    }
    status: 'cancelled' | 'completed' | 'failed' | 'streaming'
    title: string
}

export type MindMessagePart =
    | TextPart
    | ReasoningPart
    | ToolPart
    | ResourcePart
    | SkillPart
    | ThreadMemoryStatusPart
    | PromptPart
    | WorkflowProgressPart
    | ImageBriefPart
    | ImageResultPart
    | GeneratedFilePart
    | AgentRunPart
    | AgentTextPart
    | AgentGraphPart
    | AgentInterruptPart

export interface MindMessage {
    id: string
    role: MindRole
    parts: MindMessagePart[]
    artifacts?: AgentTextArtifactViewModel[]
    createdAt: string
    composer?: ChatComposerPayload
    status?: MindMessageStatus
}
