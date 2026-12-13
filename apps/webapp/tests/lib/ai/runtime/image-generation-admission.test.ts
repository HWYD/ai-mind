import { describe, expect, it, vi } from 'vitest'

import { ImageGenerationAdmission } from '@/lib/ai/runtime/image-generation-agent/image-generation-admission'

const receipt = { admissionKey: 'admission', expiresAtMs: Date.now() + 60_000, ipKey: 'ip', sessionKey: 'session', token: 'token' }

function setup() {
    const calls: string[] = []
    const repository = {
        createActiveRun: vi.fn(async () => {
            calls.push('pg')
        }),
        getPendingAdmissionLease: vi.fn(async (): Promise<Date | null> => new Date(Date.now() + 60_000)),
        markFailed: vi.fn(async () => undefined),
    }
    const quotas = {
        checkAndIncrement: vi.fn(async () => {
            calls.push('redis')
            return { allowed: true, status: 'admitted', receipt }
        }),
        rollback: vi.fn(async () => true),
    }
    const input = {
        activeLeaseExpiresAt: new Date(Date.now() + 60_000),
        assistantMessageId: 'assistant',
        conversationId: 'conversation',
        ip: '127.0.0.1',
        ownerSessionHash: 'a'.repeat(64),
        sessionId: 'session',
        streamRunId: 'parent',
    }
    return { calls, repository, quotas, input, admission: new ImageGenerationAdmission(repository as never, quotas as never) }
}

describe('shared image admission', () => {
    it('takes the PG unique lease before charging the shared image scope', async () => {
        const { admission, calls, input, quotas } = setup()
        await admission.admit(input)
        expect(calls).toEqual(['pg', 'redis'])
        expect(quotas.checkAndIncrement).toHaveBeenCalledWith({
            admissionId: 'parent',
            ip: '127.0.0.1',
            routeType: 'image',
            sessionId: 'session',
        })
        expect(quotas.rollback).not.toHaveBeenCalled()
    })

    it('never charges an active-session or duplicate-run conflict', async () => {
        const { admission, repository, quotas, input } = setup()
        repository.createActiveRun.mockRejectedValue(new Error('unique conflict'))
        await expect(admission.admit(input)).rejects.toThrow('unique conflict')
        expect(quotas.checkAndIncrement).not.toHaveBeenCalled()
        expect(repository.markFailed).not.toHaveBeenCalled()
    })

    it.each(['duplicate', 'unavailable'])('rejects %s quota results without refunding an unknown/original debit', async status => {
        const { admission, repository, quotas, input } = setup()
        quotas.checkAndIncrement.mockResolvedValue({ allowed: false, status } as never)
        await expect(admission.admit(input)).rejects.toMatchObject({ code: 'IMAGE_QUOTA_UNAVAILABLE', status: 503 })
        expect(repository.markFailed).toHaveBeenCalledOnce()
        expect(quotas.rollback).not.toHaveBeenCalled()
    })

    it('returns a safe quota error and releases the unaccepted lease', async () => {
        const { admission, repository, quotas, input } = setup()
        quotas.checkAndIncrement.mockResolvedValue({
            allowed: false,
            status: 'denied',
            limitKey: 'session',
            limitValue: 3,
            currentValue: 3,
        } as never)
        await expect(admission.admit(input)).rejects.toMatchObject({ code: 'IMAGE_QUOTA_EXCEEDED', status: 429 })
        expect(repository.markFailed).toHaveBeenCalledOnce()
        expect(quotas.rollback).not.toHaveBeenCalled()
    })

    it('refunds only its receipt when cancellation prevents admission', async () => {
        const { admission, repository, quotas, input } = setup()
        const controller = new AbortController()
        quotas.checkAndIncrement.mockImplementation(async () => {
            controller.abort()
            return { allowed: true, status: 'admitted', receipt }
        })
        await expect(admission.admit({ ...input, signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' })
        expect(quotas.rollback).toHaveBeenCalledWith(receipt)
        expect(repository.markFailed).toHaveBeenCalledOnce()
    })

    it('keeps its debit when the database cannot confirm admission state', async () => {
        const { admission, repository, quotas, input } = setup()
        repository.getPendingAdmissionLease.mockRejectedValue(new Error('database unavailable'))
        await expect(admission.admit(input)).rejects.toThrow('database unavailable')
        expect(quotas.rollback).not.toHaveBeenCalled()
        expect(repository.markFailed).toHaveBeenCalledOnce()
    })

    it('refunds when cancelled during the final admission read', async () => {
        const { admission, repository, quotas, input } = setup()
        const controller = new AbortController()
        repository.getPendingAdmissionLease.mockImplementationOnce(async () => {
            controller.abort()
            return input.activeLeaseExpiresAt
        })

        await expect(admission.admit({ ...input, signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' })
        expect(quotas.rollback).toHaveBeenCalledExactlyOnceWith(receipt)
        expect(repository.markFailed).toHaveBeenCalledOnce()
    })

    it('does not refund when limits are explicitly disabled', async () => {
        const { admission, quotas, input } = setup()
        quotas.checkAndIncrement.mockResolvedValue({ allowed: true, status: 'disabled' } as never)
        await admission.admit(input)
        expect(quotas.rollback).not.toHaveBeenCalled()
    })
})
