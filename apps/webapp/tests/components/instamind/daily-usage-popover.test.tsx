/** @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { DailyUsagePopover } from '@/components/instamind/conversation-session/daily-usage-popover'

function usageResponse(chatRemaining: number, imageRemaining: number) {
    return Response.json({ enabled: true, chat: { limit: 110, remaining: chatRemaining }, image: { limit: 4, remaining: imageRemaining } })
}

beforeEach(() => {
    vi.stubGlobal(
        'ResizeObserver',
        class {
            observe() {}
            unobserve() {}
            disconnect() {}
        }
    )
})

afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
})

describe('DailyUsagePopover', () => {
    it('queries on open and settlement while open, and queries again on reopen', async () => {
        const fetchUsage = vi
            .fn()
            .mockResolvedValueOnce(usageResponse(90, 3))
            .mockResolvedValueOnce(usageResponse(89, 2))
            .mockResolvedValueOnce(usageResponse(0, 0))
        vi.stubGlobal('fetch', fetchUsage)
        const { rerender } = render(<DailyUsagePopover turnSettlementRevision={0} />)
        const trigger = screen.getByRole('button', { name: '每日用量' })
        expect(fetchUsage).not.toHaveBeenCalled()

        fireEvent.click(trigger)
        expect(await screen.findByRole('dialog', { name: '每日用量' })).toBeTruthy()
        expect(await screen.findByText('剩余 90 / 110 次')).toBeTruthy()
        expect(screen.getByText('剩余 3 / 4 次')).toBeTruthy()
        expect(fetchUsage).toHaveBeenCalledWith('/api/chat/usage', { cache: 'no-store', signal: expect.any(AbortSignal) })

        rerender(<DailyUsagePopover turnSettlementRevision={1} />)
        expect(await screen.findByText('剩余 89 / 110 次')).toBeTruthy()
        expect(screen.getByText('剩余 2 / 4 次')).toBeTruthy()

        fireEvent.click(trigger)
        rerender(<DailyUsagePopover turnSettlementRevision={2} />)
        expect(fetchUsage).toHaveBeenCalledTimes(2)

        fireEvent.click(trigger)
        expect(await screen.findByText('剩余 0 / 110 次')).toBeTruthy()
        expect(screen.getByText('剩余 0 / 4 次')).toBeTruthy()
        expect(fetchUsage).toHaveBeenCalledTimes(3)
    })

    it('ignores superseded responses and distinguishes an outage from disabled limits', async () => {
        let resolveOldRequest!: (response: Response) => void
        const fetchUsage = vi
            .fn()
            .mockImplementationOnce(
                () =>
                    new Promise<Response>(resolve => {
                        resolveOldRequest = resolve
                    })
            )
            .mockResolvedValueOnce(new Response(null, { status: 503 }))
            .mockResolvedValueOnce(Response.json({ enabled: false }))
        vi.stubGlobal('fetch', fetchUsage)
        const { rerender } = render(<DailyUsagePopover turnSettlementRevision={0} />)
        const trigger = screen.getByRole('button', { name: '每日用量' })

        fireEvent.click(trigger)
        expect(screen.getByText('正在获取用量…')).toBeTruthy()
        rerender(<DailyUsagePopover turnSettlementRevision={1} />)
        expect(await screen.findByText('暂时无法获取用量')).toBeTruthy()
        expect(fetchUsage.mock.calls[0][1].signal.aborted).toBe(true)

        await act(async () => resolveOldRequest(usageResponse(90, 3)))
        expect(screen.queryByText(/剩余/)).toBeNull()

        fireEvent.click(trigger)
        fireEvent.click(trigger)
        expect(await screen.findAllByText('不限')).toHaveLength(2)
        expect(screen.queryByText('每日北京时间 00:00 重置')).toBeNull()
    })
})
