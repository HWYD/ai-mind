import { describe, expect, it } from 'vitest'

import { aiMindLlmProviders } from '@/lib/ai/model-provider'
import { modelCatalog } from '@/lib/ai/model-provider/catalog/model-catalog'
import { resolvePublicModelList } from '@/lib/ai/model-provider/catalog/resolve-public-model-list'

describe('model catalog', () => {
    // 注意：family 与 provider 故意解耦。像 deepseek 这类家族允许在 catalog 中改走 qwen / doubao / deepseek，
    // 因此这里锁定稳定的产品语义字段，不把 family -> provider 映射写死成单一供应商。
    it('锁定云模型目录的稳定 id / family / providerModel 契约', () => {
        const cloudModels = modelCatalog
            .filter(item => item.provider !== 'ollama')
            .map(item => ({ family: item.family, id: item.id, providerModel: item.providerModel }))

        expect(cloudModels).toEqual([
            { family: 'deepseek', id: 'deepseek/deepseek-v4-flash', providerModel: 'deepseek-v4-flash' },
            { family: 'deepseek', id: 'deepseek/deepseek-v4-pro', providerModel: 'deepseek-v4-pro' },
            { family: 'deepseek', id: 'deepseek/deepseek-v4.1-flash', providerModel: 'deepseek-v4.1-flash' },
            { family: 'doubao', id: 'doubao/Doubao-Seed-2.0-Code', providerModel: 'Doubao-Seed-2.0-Code' },
            { family: 'doubao', id: 'doubao/doubao-seed-2.0-pro', providerModel: 'doubao-seed-2.0-pro' },
            { family: 'doubao', id: 'doubao/doubao-seed-2.0-mini', providerModel: 'doubao-seed-2.0-mini' },
            { family: 'kimi', id: 'doubao/Kimi-K2.6', providerModel: 'Kimi-K2.6' },
        ])
    })

    it('所有模型 provider 都必须属于项目支持的 provider 集合', () => {
        expect(modelCatalog.every(item => aiMindLlmProviders.includes(item.provider))).toBe(true)
    })

    it('Delivery Chain 的固定 Contract 模型声明严格 JSON 输出能力', () => {
        expect(modelCatalog).toContainEqual(
            expect.objectContaining({
                capabilities: expect.objectContaining({ jsonOutput: true }),
                id: 'deepseek/deepseek-v4-pro',
            })
        )
    })

    it('仅为已核验的 deepseek-v4-pro 声明显式推理开关', () => {
        expect(modelCatalog).toContainEqual(
            expect.objectContaining({
                capabilities: expect.objectContaining({ reasoning: true }),
                id: 'deepseek/deepseek-v4-pro',
            })
        )
        expect(modelCatalog.find(item => item.id === 'deepseek/deepseek-v4-flash')?.capabilities.reasoning).toBeUndefined()
    })

    it('为每个模型保留仅服务端可见的物理上下文窗口', () => {
        expect(modelCatalog.every(item => Number.isSafeInteger(item.contextWindowTokens) && item.contextWindowTokens > 0)).toBe(true)
        expect(modelCatalog).toContainEqual(expect.objectContaining({ contextWindowTokens: 1_000_000, id: 'deepseek/deepseek-v4-pro' }))
        expect(modelCatalog).toContainEqual(expect.objectContaining({ contextWindowTokens: 40_000, id: 'ollama/qwen3-8b' }))
    })

    it('不向公开模型列表暴露物理上下文窗口', () => {
        const publicModel = resolvePublicModelList({ AI_MIND_DOUBAO_API_KEY: 'doubao-key' }).models.find(
            model => model.id === 'deepseek/deepseek-v4-flash'
        )

        expect(publicModel).toBeDefined()
        expect(publicModel).not.toHaveProperty('contextWindowTokens')
    })
})
