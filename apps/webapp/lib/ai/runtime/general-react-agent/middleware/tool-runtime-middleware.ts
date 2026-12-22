import type { PublicSourceRecord } from '@ai-mind/stream-core/protocol'
import type { ToolCall } from '@langchain/core/messages'
import { ToolMessage } from '@langchain/core/messages'
import { Command } from '@langchain/langgraph'
import { createMiddleware } from 'langchain'

import { createId } from '@/lib/ai/create-id'
import { type GeneralReActRunContext, generalReActRunContextSchema } from '@/lib/ai/runtime/general-react-agent/agent-context'
import {
    type GeneralReActAgentState,
    generalReActAgentStateSchema,
    type GeneralReActAgentStateUpdate,
} from '@/lib/ai/runtime/general-react-agent/agent-state'
import { createGeneralReActToolFingerprint } from '@/lib/ai/runtime/general-react-agent/middleware/run-policy-middleware'
import { GENERAL_REACT_RUNTIME_DEFAULTS } from '@/lib/ai/runtime/general-react-agent/runtime-config'
import { executeToolCall, normalizeAndValidateToolCall, type ToolExecutionFailureCategory } from '@/lib/ai/runtime/tool-runtime'
import { type ChatToolDefinition, toolSupportsRuntimeScope } from '@/lib/ai/tools'
import { hasExplicitImageGenerationIntent } from '@/lib/ai/tools/generate-image-tool'
import { assertOutboundDataAllowed, OutboundSecretDeniedError } from '@/lib/ai/tools/web/outbound-secret-guard'
import { assertNoForbiddenWebUrlInText, canonicalizePublicWebUrl, WebAccessPolicyError } from '@/lib/ai/tools/web/web-access-policy'
import { resolveOutboundKnownSecrets } from '@/lib/ai/tools/web/web-provider-config'

export type GeneralReActObservationStatus =
    | 'budget_blocked'
    | 'cancelled'
    | 'denied'
    | 'duplicate'
    | 'execution_error'
    | 'provider_error'
    | 'success'
    | 'timeout'
    | 'validation_error'

export type GeneralReActToolCommandUpdate = GeneralReActAgentStateUpdate & {
    messages?: ToolMessage[]
}

type ReadUrlIssueReason =
    | Exclude<GeneralReActObservationStatus, 'success'>
    | ToolExecutionFailureCategory
    | WebAccessPolicyError['code']
    | OutboundSecretDeniedError['code']
    | 'tool_call_limit'
    | 'observation_limit'

function logReadUrlIssue(context: GeneralReActRunContext, reason: ReadUrlIssueReason) {
    // eslint-disable-next-line no-console
    console.info('[general-react] read-url issue', { reason, runId: context.executionContext.streamRecovery?.runId, toolName: 'read-url' })
}

export async function executeGeneralReActToolCall(input: {
    context: GeneralReActRunContext
    state: GeneralReActAgentState
    toolCall: ToolCall
}): Promise<Command<unknown, GeneralReActToolCommandUpdate>> {
    const callId = input.toolCall.id
    const definition = input.context.toolDefinitionMap.get(input.toolCall.name)
    const admission = callId ? input.state._currentActionBatch?.admissions[callId] : undefined
    if (!callId || !admission?.admitted) {
        return await rejectedObservationCommand({
            callId: callId ?? 'missing-tool-call-id',
            content: '本次工具调用已达到运行预算上限。',
            definition,
            context: input.context,
            diagnosticReason: admission?.blockedReason ?? undefined,
            status: 'budget_blocked',
            toolName: input.toolCall.name,
        })
    }

    if (
        !definition ||
        !toolSupportsRuntimeScope(definition, 'general-react-agent') ||
        definition.executionPolicy.kind !== 'standard-tool'
    ) {
        return await rejectedObservationCommand({
            callId,
            content: '该工具不在当前运行允许的范围内。',
            definition,
            context: input.context,
            ordinal: admission.ordinal,
            status: 'denied',
            toolName: input.toolCall.name,
        })
    }

    const validation = normalizeAndValidateToolCall(input.toolCall, input.context.toolDefinitionMap as Map<string, typeof definition>)
    if (validation.success === false) {
        return await rejectedObservationCommand({
            callId,
            content: validation.toolError.message,
            definition,
            context: input.context,
            ordinal: admission.ordinal,
            status: 'validation_error',
            toolName: input.toolCall.name,
        })
    }

    if (validation.toolCall.name === 'generate_image') {
        const alreadyAttempted = input.context.imageGenerationRequest.attempted
        input.context.imageGenerationRequest.attempted = true
        if (alreadyAttempted || !hasExplicitImageGenerationIntent(input.context.executionContext.imageGeneration?.currentUserText ?? '')) {
            return await rejectedObservationCommand({
                callId,
                content: alreadyAttempted ? '本轮已申请过生图，不能再次申请。' : '当前用户未明确授权生图，请先澄清需求。',
                definition,
                context: input.context,
                ordinal: admission.ordinal,
                status: alreadyAttempted ? 'duplicate' : 'denied',
                toolName: input.toolCall.name,
            })
        }
    }
    if (validation.toolCall.name === 'create_markdown') {
        if (input.context.markdownGenerationRequest.attempted) {
            return await rejectedObservationCommand({
                callId,
                content: '本轮已申请过 Markdown 文件，不能再次申请。',
                definition,
                context: input.context,
                ordinal: admission.ordinal,
                status: 'duplicate',
                toolName: validation.toolCall.name,
            })
        }
        input.context.markdownGenerationRequest.attempted = true
    }

    let validatedToolCall = validation.toolCall
    try {
        validatedToolCall = enforceToolInputPoliciesBeforeFingerprint(validatedToolCall, definition)
    } catch (error) {
        if (error instanceof OutboundSecretDeniedError || error instanceof WebAccessPolicyError) {
            return await rejectedObservationCommand({
                callId,
                content: error instanceof OutboundSecretDeniedError ? '请求包含禁止外发的凭据。' : '请求不符合安全访问规则。',
                definition,
                context: input.context,
                diagnosticReason: error.code,
                ordinal: admission.ordinal,
                status: 'denied',
                toolName: input.toolCall.name,
            })
        }
        throw error
    }

    const fingerprint = createGeneralReActToolFingerprint(validatedToolCall.name, validatedToolCall.args)
    if (input.state._callFingerprints.includes(fingerprint) || !input.context.toolFingerprintAdmission.tryAcquire(fingerprint)) {
        return await rejectedObservationCommand({
            callId,
            content: '该工具调用与本轮已执行调用重复。',
            definition,
            context: input.context,
            ordinal: admission.ordinal,
            status: 'duplicate',
            toolName: input.toolCall.name,
        })
    }

    let terminalChunk: Parameters<GeneralReActRunContext['publishChunk']>[0] | undefined
    const result = await executeToolCall(
        validatedToolCall,
        { ...input.context.executionContext, signal: input.context.runSignal },
        async chunk => {
            if (chunk.type === 'error' || chunk.type === 'resource-end' || chunk.type === 'tool-end') {
                terminalChunk = chunk
                return
            }

            await input.context.publishChunk(chunk)
        },
        {
            actionDeadlineAtMs: input.state._loopDeadlineAtMs,
            hardDeadlineAtMs: input.state._preFinalizationDeadlineAtMs,
            retryPermitPool: input.context.retryPermitPool,
            runtimeScope: 'general-react-agent',
            toolDefinitionMap: input.context.toolDefinitionMap as Map<string, typeof definition>,
            validatedInput: true,
        }
    )

    const status = toObservationStatus(result.success, result.failureCategory)
    if (status !== 'success' && validatedToolCall.name === 'read-url') {
        logReadUrlIssue(input.context, result.failureCategory ?? status)
    }
    const modelContent = result.output.slice(0, admission.observationCharAllowance)
    const truncated = modelContent.length < result.output.length
    const sources = result.success ? createSourceRecords(validatedToolCall.name, result.rawResult) : []
    if (terminalChunk) {
        const publicChunk = terminalChunk.type === 'tool-end' && sources.length > 0 ? { ...terminalChunk, sources } : terminalChunk
        await input.context.publishChunk(publicChunk)
    }

    const retryCount = Math.max(0, (result.attemptCount ?? 1) - 1)
    const toolMessage = new ToolMessage({
        content: modelContent,
        metadata: {
            ...result.toolMessage.metadata,
            executed: (result.attemptCount ?? 0) > 0,
            observationStatus: status,
            ordinal: admission.ordinal,
            retryCount,
            toolName: validatedToolCall.name,
            truncated,
        },
        status: result.success ? 'success' : 'error',
        tool_call_id: callId,
    })

    return new Command({
        update: {
            _callFingerprints: [fingerprint],
            _executedToolCallCount: boundedCounterDelta(
                input.state._executedToolCallCount,
                GENERAL_REACT_RUNTIME_DEFAULTS.maxLogicalToolCalls,
                result.attemptCount && result.attemptCount > 0 ? 1 : 0
            ),
            _observationChars: boundedCounterDelta(
                input.state._observationChars,
                GENERAL_REACT_RUNTIME_DEFAULTS.maxObservationChars,
                modelContent.length
            ),
            _sources: sources.map(source => ({ ...source, snippet: source.snippet ?? null })),
            _toolRetryCount: boundedCounterDelta(input.state._toolRetryCount, GENERAL_REACT_RUNTIME_DEFAULTS.maxToolRetries, retryCount),
            messages: [toolMessage],
        },
    })
}

function boundedCounterDelta(current: number, maximum: number, delta: number) {
    return Math.max(0, Math.min(delta, maximum - current))
}

export function createGeneralReActToolRuntimeMiddleware() {
    return createMiddleware({
        name: 'GeneralReActToolRuntimeMiddleware',
        contextSchema: generalReActRunContextSchema,
        stateSchema: generalReActAgentStateSchema,
        wrapToolCall: request =>
            executeGeneralReActToolCall({
                context: request.runtime.context,
                state: request.state,
                toolCall: request.toolCall,
            }),
    })
}

function enforceToolInputPoliciesBeforeFingerprint(toolCall: ToolCall, definition: ChatToolDefinition): ToolCall {
    const knownSecrets = resolveOutboundKnownSecrets()
    if (
        definition.executionPolicy.kind === 'standard-tool' &&
        (definition.executionPolicy.profile === 'remote-readonly' || definition.executionPolicy.profile === 'artifact-generation')
    ) {
        assertOutboundDataAllowed(JSON.stringify(toolCall.args ?? {}), { knownSecrets })
    }

    if (toolCall.name === 'web-search') {
        const query = getStringArgument(toolCall.args, 'query')
        if (query) {
            assertOutboundDataAllowed(query, { knownSecrets })
            assertNoForbiddenWebUrlInText(query, { knownSecrets })
        }
        return toolCall
    }

    if (toolCall.name === 'read-url') {
        const url = getStringArgument(toolCall.args, 'url')
        if (!url) {
            return toolCall
        }
        return {
            ...toolCall,
            args: { ...(toolCall.args as Record<string, unknown>), url: canonicalizePublicWebUrl(url, { knownSecrets }) },
        }
    }

    return toolCall
}

function observationCommand(input: {
    callId: string
    content: string
    fingerprint?: string
    ordinal?: number
    status: Exclude<GeneralReActObservationStatus, 'success'>
    toolName: string
}): Command<unknown, GeneralReActToolCommandUpdate> {
    return new Command({
        update: {
            ...(input.fingerprint ? { _callFingerprints: [input.fingerprint] } : {}),
            messages: [
                new ToolMessage({
                    content: input.content,
                    metadata: {
                        executed: false,
                        observationStatus: input.status,
                        ...(input.ordinal ? { ordinal: input.ordinal } : {}),
                        retryCount: 0,
                        toolName: input.toolName,
                    },
                    status: 'error',
                    tool_call_id: input.callId,
                }),
            ],
        },
    })
}

async function rejectedObservationCommand(
    input: Parameters<typeof observationCommand>[0] & {
        context: GeneralReActRunContext
        definition?: ReturnType<GeneralReActRunContext['toolDefinitionMap']['get']>
        diagnosticReason?: ReadUrlIssueReason
    }
): Promise<Command<unknown, GeneralReActToolCommandUpdate>> {
    const isPublicTool =
        Boolean(input.definition) &&
        toolSupportsRuntimeScope(input.definition!, 'general-react-agent') &&
        input.definition!.executionPolicy.kind === 'standard-tool'
    const isReadUrl = isPublicTool && input.toolName === 'read-url'
    if (input.toolName === 'read-url') {
        logReadUrlIssue(input.context, input.diagnosticReason ?? input.status)
    }
    let displayConfig: { action?: string; title?: string } | undefined
    if (isPublicTool) {
        try {
            // 拒绝路径不能使用未校验参数，避免展示配置泄露被拒绝的请求内容。
            displayConfig = input.definition?.getDisplayConfig?.({})
        } catch {
            // 展示配置失败只省略标题，不能影响安全拒绝。
        }
    }
    const partId = createId()

    await input.context.publishChunk({
        type: 'tool-start',
        partId,
        toolName: isPublicTool ? input.toolName : 'tool-request',
        ...(isPublicTool
            ? {
                  ...(displayConfig?.action ? { action: displayConfig.action } : {}),
                  ...(displayConfig?.title ? { title: displayConfig.title } : {}),
              }
            : { title: '工具请求' }),
        input: '',
    })
    if (isReadUrl && input.status === 'duplicate') {
        await input.context.publishChunk({
            action: 'read-skipped-duplicate',
            input: '',
            output: '已跳过重复读取',
            partId,
            toolName: 'read-url',
            type: 'tool-end',
        })
    } else {
        await input.context.publishChunk({
            type: 'error',
            scope: 'tool',
            errorCode: 'TOOL_EXECUTION_FAILED',
            retryable: false,
            message: '工具请求未执行。',
            stage: 'tool-execution',
            partId,
            toolName: isPublicTool ? input.toolName : 'tool-request',
        })
    }

    return observationCommand(input)
}

function toObservationStatus(
    success: boolean,
    failureCategory: 'connection' | 'invalid-request' | 'permission' | 'rate-limit' | 'server' | 'timeout' | 'unknown' | undefined
): GeneralReActObservationStatus {
    if (success) return 'success'
    if (failureCategory === 'timeout') return 'timeout'
    if (failureCategory === 'permission' || failureCategory === 'invalid-request') return 'denied'
    if (failureCategory === 'connection' || failureCategory === 'rate-limit' || failureCategory === 'server') return 'provider_error'
    return 'execution_error'
}

function createSourceRecords(toolName: string, rawResult: unknown): PublicSourceRecord[] {
    if (!rawResult || typeof rawResult !== 'object') {
        return []
    }

    const toPublicSource = (input: {
        originTool: PublicSourceRecord['originTool']
        snippet?: unknown
        title?: unknown
        url?: unknown
    }): PublicSourceRecord | null => {
        if (typeof input.url !== 'string') {
            return null
        }

        let url: string
        try {
            url = canonicalizePublicWebUrl(input.url, { knownSecrets: resolveOutboundKnownSecrets() })
        } catch {
            return null
        }

        const parsedUrl = new URL(url)
        const title = typeof input.title === 'string' ? input.title.trim().slice(0, 300) : ''
        const snippet = typeof input.snippet === 'string' ? input.snippet.trim().slice(0, 500) : ''

        return {
            originTool: input.originTool,
            ...(snippet ? { snippet } : {}),
            sourceId: `source-${hashPublicSourceUrl(url)}`,
            status: input.originTool === 'read-url' ? 'read' : 'discovered',
            title: title || parsedUrl.hostname,
            url,
        }
    }

    const result = rawResult as Record<string, unknown>
    if (toolName === 'web-search' && Array.isArray(result.results)) {
        return result.results.slice(0, 5).flatMap(item => {
            if (!item || typeof item !== 'object') return []
            const record = item as Record<string, unknown>
            const source = toPublicSource({
                originTool: 'web-search',
                snippet: record.snippet ?? record.content,
                title: record.title,
                url: record.url,
            })

            return source ? [source] : []
        })
    }
    if (toolName === 'read-url' && typeof result.requestedUrl === 'string') {
        const source = toPublicSource({
            originTool: 'read-url',
            title: result.title,
            url: result.requestedUrl,
        })

        return source ? [source] : []
    }
    return []
}

function hashPublicSourceUrl(value: string): string {
    let hash = 0x811c9dc5

    for (let index = 0; index < value.length; index += 1) {
        hash ^= value.charCodeAt(index)
        hash = Math.imul(hash, 0x01000193)
    }

    return (hash >>> 0).toString(36)
}

function getStringArgument(args: unknown, name: string): string | undefined {
    if (!args || typeof args !== 'object') return undefined
    const value = (args as Record<string, unknown>)[name]
    return typeof value === 'string' ? value : undefined
}
