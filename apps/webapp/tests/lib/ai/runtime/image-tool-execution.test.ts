import { describe, expect, it, vi } from 'vitest'

import { ImageProviderError } from '@/lib/ai/image-provider'
import { ImageToolExecution } from '@/lib/ai/runtime/image-generation-agent/image-tool-execution'

function setup() {
    const repository = {
        markGenerationStarted: vi.fn(async () => ({})),
        publishResult: vi.fn(async () => ({ providerResultExpiresAt: new Date(Date.now() + 600_000) })),
        markCancelled: vi.fn(async () => undefined),
        markFailed: vi.fn(async () => undefined),
    }
    const admission = { admit: vi.fn(async () => undefined) }
    const provider = { generate: vi.fn(async () => ({ providerUrl: 'https://private-provider/result.jpg' })) }
    const controller = new AbortController()
    const options = {
        assistantMessageId: 'assistant',
        context: {
            clientIp: '127.0.0.1',
            sessionId: 'session',
            validatedConversationId: 'conversation',
            streamRecovery: { ownerSessionHash: 'a'.repeat(64), runId: 'parent' },
        },
        signal: controller.signal,
    }
    return {
        repository,
        admission,
        provider,
        controller,
        options,
        service: new ImageToolExecution(repository as never, admission as never, provider),
    }
}
const input = { aspectRatio: 'square' as const, prompt: 'a cat' }

describe('image Tool execution', () => {
    it('calls Provider once and returns only real safe image metadata for delivery', async () => {
        const { service, provider, options, repository } = setup()
        const result = await service.generate({ ...input, fileName: '海边的橘猫' }, options)
        expect(provider.generate).toHaveBeenCalledOnce()
        expect(provider.generate).toHaveBeenCalledWith(input, { signal: options.signal })
        expect(repository.markGenerationStarted).toHaveBeenCalledWith('parent')
        expect(result).toMatchObject({
            observation: { status: 'generated', runId: 'parent' },
            imageResult: { type: 'image-result-ready', runId: 'parent' },
        })
        expect(JSON.stringify(result)).not.toContain('private-provider')
    })

    it.each([429, 503])('never retries a Provider HTTP %s', async status => {
        const { service, provider, options, repository } = setup()
        provider.generate.mockRejectedValue(new ImageProviderError('IMAGE_PROVIDER_BUSY', 'raw secret error', { status }))
        await expect(service.generate(input, options)).rejects.toMatchObject({ code: 'IMAGE_PROVIDER_BUSY' })
        expect(provider.generate).toHaveBeenCalledOnce()
        expect(repository.markFailed).toHaveBeenCalledOnce()
        expect(repository.publishResult).not.toHaveBeenCalled()
    })

    it('does not start Provider after a failed conditional claim', async () => {
        const { service, provider, options, repository } = setup()
        repository.markGenerationStarted.mockResolvedValue(undefined as never)
        await expect(service.generate(input, options)).rejects.toBeInstanceOf(Error)
        expect(provider.generate).not.toHaveBeenCalled()
    })

    it('discards a late Provider result after cancellation', async () => {
        const { service, provider, controller, options, repository } = setup()
        provider.generate.mockImplementation(async () => {
            controller.abort()
            return { providerUrl: 'https://private-provider/late.jpg' }
        })
        await expect(service.generate(input, options)).rejects.toMatchObject({ name: 'AbortError' })
        expect(repository.markCancelled).toHaveBeenCalled()
        expect(repository.publishResult).not.toHaveBeenCalled()
    })
})
