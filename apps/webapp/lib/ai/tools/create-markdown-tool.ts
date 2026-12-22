import type { GeneratedFileReadyChunk } from '@ai-mind/stream-core/protocol'
import { tool } from '@langchain/core/tools'
import { z } from 'zod'

import { stageGeneratedArtifact } from '@/lib/ai/generated-artifacts'
import { createGeneratedFileReadyChunk } from '@/lib/ai/runtime/generated-file-output'
import type { ChatExecutionContext } from '@/lib/ai/runtime/types'

import type { ChatToolDefinition } from './registry'

const createMarkdownToolSchema = z
    .object({
        fileName: z.string().trim().min(1).max(150).describe('Markdown 文件名，可包含 .md 扩展名。'),
        markdown: z
            .string()
            .trim()
            .min(1)
            .max(48 * 1024)
            .describe('完整 Markdown 正文，使用 UTF-8。'),
    })
    .strict()

type CreateMarkdownToolInput = z.infer<typeof createMarkdownToolSchema>
export const markdownFallbackSchema = z
    .object({
        type: z.literal('markdown-fallback'),
        reason: z.enum(['quota', 'storage']),
        markdown: createMarkdownToolSchema.shape.markdown,
    })
    .strict()
type MarkdownToolArtifact = GeneratedFileReadyChunk | z.infer<typeof markdownFallbackSchema>

const markdownObservationSchema = z.object({ status: z.enum(['staged', 'fallback', 'quota']) }).strict()

const createMarkdownTool = tool(
    async ({ fileName, markdown }, config) => {
        const recovery = config?.configurable?.markdownRun as ChatExecutionContext['streamRecovery']
        const signal = config?.signal
        if (!recovery || !signal) throw new Error('当前 Markdown 文件生成上下文不可用。')
        signal.throwIfAborted()

        const artifact = await stageGeneratedArtifact({
            ownerSessionHash: recovery.ownerSessionHash,
            sourceRunId: recovery.runId,
            kind: 'markdown',
            fileName: /\.md$/i.test(fileName) ? fileName : `${fileName}.md`,
            mimeType: 'text/markdown',
            bytes: new TextEncoder().encode(markdown),
            signal: AbortSignal.any([signal, AbortSignal.timeout(9_000)]),
        })
        signal.throwIfAborted()

        const delivery: MarkdownToolArtifact =
            artifact && artifact !== 'quota'
                ? createGeneratedFileReadyChunk(artifact, recovery.runId)
                : { type: 'markdown-fallback', markdown, reason: artifact === 'quota' ? 'quota' : 'storage' }
        return [JSON.stringify({ status: artifact === 'quota' ? 'quota' : artifact ? 'staged' : 'fallback' }), delivery]
    },
    {
        name: 'create_markdown',
        description:
            '当前用户明确要求交付 Markdown 或 .md 文件时调用，例如把上面的旅游攻略整理生成 md 文档。提交文件名和完整正文，一轮最多一个文件。仅要求 Markdown 排版时直接在聊天中回答；文件交付意图有歧义时先问清楚。',
        responseFormat: 'content_and_artifact',
        schema: createMarkdownToolSchema,
    }
)

export const createMarkdownToolDefinition: ChatToolDefinition<CreateMarkdownToolInput> = {
    executionPolicy: { attemptTimeoutMs: 15_000, kind: 'standard-tool', profile: 'artifact-generation', retrySafe: false },
    formatInput: () => '生成 Markdown 文件',
    formatOutput: result => JSON.stringify(markdownObservationSchema.parse(result)),
    formatPublicOutput: result => {
        const { status } = markdownObservationSchema.parse(result)
        if (status === 'quota') return '资料空间配额已满，已提供 Markdown 正文'
        return status === 'staged' ? 'Markdown 正在交付' : '归档失败，已提供 Markdown 正文'
    },
    getDisplayConfig: () => ({ action: 'generate', title: '生成 Markdown 文件' }),
    name: 'create_markdown',
    runtimeScopes: ['general-react-agent'],
    schema: createMarkdownToolSchema,
    source: 'internal',
    tool: createMarkdownTool,
}
