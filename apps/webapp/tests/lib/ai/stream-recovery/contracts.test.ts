import { describe, expect, expectTypeOf, it } from 'vitest'

import type { CompletedRunFinalState } from '@/lib/ai/stream-recovery/contracts'
import {
    RESUMABLE_STREAM_ACCEPT,
    safeStreamDiagnosticsSchema,
    streamApiErrorResponseSchema,
    streamCursorSchema,
    streamEventEnvelopeSchema,
    streamReplayDescriptorSchema,
    streamRetryPolicy,
} from '@/lib/ai/stream-recovery/contracts'
import type { MindMessagePart } from '@/lib/ai/types/message'

describe('stream recovery contracts', () => {
    it('types completed final-state parts as public MindMessage parts', () => {
        expectTypeOf<CompletedRunFinalState['message']['parts']>().toExtend<MindMessagePart[]>()
    })

    it('accepts a valid resumable envelope with unchanged chunk payload', () => {
        const parsed = streamEventEnvelopeSchema.safeParse({
            protocolVersion: 1,
            eventId: 'evt_1',
            runId: 'run_1',
            sequence: 1,
            eventKind: 'chunk',
            runStatus: 'running',
            payload: {
                type: 'text-delta',
                partId: 'answer',
                delta: 'hello',
            },
        })

        expect(parsed.success).toBe(true)
    })

    it('requires terminal metadata for terminal event kind', () => {
        expect(
            streamEventEnvelopeSchema.safeParse({
                protocolVersion: 1,
                eventId: 'evt_1',
                runId: 'run_1',
                sequence: 1,
                eventKind: 'terminal',
                payload: {
                    type: 'finish',
                },
            }).success
        ).toBe(false)

        expect(
            streamEventEnvelopeSchema.safeParse({
                protocolVersion: 1,
                eventId: 'evt_1',
                runId: 'run_1',
                sequence: 1,
                eventKind: 'terminal',
                terminal: true,
                terminalState: 'completed',
                payload: {
                    type: 'finish',
                },
            }).success
        ).toBe(true)
    })

    it('accepts paused as non-terminal lifecycle state', () => {
        expect(
            streamEventEnvelopeSchema.safeParse({
                protocolVersion: 1,
                eventId: 'evt_paused',
                runId: 'run_1',
                sequence: 2,
                eventKind: 'lifecycle',
                runStatus: 'paused',
                payload: {
                    type: 'run-status',
                    status: 'paused',
                },
            }).success
        ).toBe(true)
    })

    it('validates cursor, replay descriptor and retry defaults', () => {
        expect(
            streamCursorSchema.safeParse({
                runId: 'run_1',
                after: 42,
                lastEventId: 'evt_42',
                protocolVersion: 1,
            }).success
        ).toBe(true)

        expect(
            streamReplayDescriptorSchema.safeParse({
                kind: 'stream-replay',
                replayed: true,
                runId: 'run_1',
                status: 'running',
                lastSequence: 42,
                streamUrl: '/api/chat/runs/run_1/stream',
            }).success
        ).toBe(true)

        expect(RESUMABLE_STREAM_ACCEPT).toBe('application/x-ndjson; profile="ai-mind-resumable-v1"')
        expect(streamRetryPolicy).toMatchObject({
            initialDelayMs: 500,
            multiplier: 2,
            maxDelayMs: 8_000,
            jitterRatio: 0.2,
            maxAttempts: 8,
            totalBudgetMs: 120_000,
        })
    })

    it('keeps diagnostics strict and safe', () => {
        expect(
            safeStreamDiagnosticsSchema.safeParse({
                diagnosticId: 'diag_1',
                runId: 'run_1',
                requestId: 'req_1',
                eventId: 'evt_1',
                sequence: 1,
                status: 'running',
                errorCode: 'CURSOR_EXPIRED',
                retryable: false,
            }).success
        ).toBe(true)

        expect(
            safeStreamDiagnosticsSchema.safeParse({
                diagnosticId: 'diag_1',
                retryable: false,
                rawProviderError: 'secret provider stack',
            }).success
        ).toBe(false)
    })

    it('accepts safe public recovery errors', () => {
        expect(
            streamApiErrorResponseSchema.safeParse({
                code: 'CURSOR_EXPIRED',
                error: 'Recovery cursor is outside the retained window.',
                message: 'Recovery cursor is outside the retained window.',
                diagnostics: {
                    diagnosticId: 'diag_1',
                    runId: 'run_1',
                    status: 'running',
                    errorCode: 'CURSOR_EXPIRED',
                    retryable: false,
                },
                canRetrieveFinalState: true,
                canRestart: true,
                earliestRetainedSequence: 8,
                recoveryUnavailable: true,
                runId: 'run_1',
                runStatus: 'running',
            }).success
        ).toBe(true)
    })

    it('accepts a completed PostgreSQL final state on cursor expiry without changing legacy 410 responses', () => {
        const expiredResponse = {
            code: 'CURSOR_EXPIRED',
            error: 'Recovery cursor is outside the retained window.',
            diagnostics: {
                diagnosticId: 'diag_expired',
                errorCode: 'CURSOR_EXPIRED',
                retryable: false,
                runId: 'run_1',
                status: 'completed',
            },
            runId: 'run_1',
            runStatus: 'completed',
        }
        const finalState = {
            status: 'completed',
            source: 'postgres',
            message: {
                id: 'msg_1',
                role: 'assistant',
                parts: [{ type: 'text', text: 'Final answer', format: 'markdown' }],
                createdAt: '2026-10-01T00:00:00.000Z',
            },
        }

        expect(streamApiErrorResponseSchema.safeParse(expiredResponse).success).toBe(true)
        expect(streamApiErrorResponseSchema.safeParse({ ...expiredResponse, finalState }).success).toBe(true)

        for (const invalidFinalState of [
            { ...finalState, status: 'running' },
            { ...finalState, source: 'redis' },
            { ...finalState, redisKey: 'runtime-event:v1:run_1' },
            { ...finalState, message: { ...finalState.message, role: 'user' } },
            { ...finalState, message: { ...finalState.message, ownerSessionHash: 'secret' } },
            { ...finalState, message: { ...finalState.message, redisStreamId: '1-0' } },
        ]) {
            expect(streamApiErrorResponseSchema.safeParse({ ...expiredResponse, finalState: invalidFinalState }).success).toBe(false)
        }

        expect(streamApiErrorResponseSchema.safeParse({ ...expiredResponse, code: 'CURSOR_AHEAD', finalState }).success).toBe(false)
        expect(streamApiErrorResponseSchema.safeParse({ ...expiredResponse, runStatus: 'running', finalState }).success).toBe(false)
    })

    it('accepts safe active degraded 503 diagnostics and preserves cursor-ahead 409', () => {
        const degradedResponse = {
            code: 'STREAM_SERVICE_UNAVAILABLE',
            error: 'Stream recovery is temporarily unavailable.',
            diagnostics: {
                diagnosticId: 'diag_degraded',
                errorCode: 'RECOVERY_UNAVAILABLE',
                retryable: true,
                runId: 'run_1',
                status: 'running',
            },
            recoveryUnavailable: true,
            runId: 'run_1',
            runStatus: 'running',
        }

        expect(streamApiErrorResponseSchema.safeParse(degradedResponse).success).toBe(true)
        expect(
            streamApiErrorResponseSchema.safeParse({
                ...degradedResponse,
                diagnostics: { ...degradedResponse.diagnostics, redisUrl: 'redis://user:secret@host' },
            }).success
        ).toBe(false)
        expect(streamApiErrorResponseSchema.safeParse({ ...degradedResponse, redisKey: 'runtime-event:v1:run_1' }).success).toBe(false)
        expect(
            streamApiErrorResponseSchema.safeParse({
                code: 'CURSOR_AHEAD',
                error: 'Recovery cursor is ahead of server progress.',
                diagnostics: { diagnosticId: 'diag_ahead', errorCode: 'CURSOR_AHEAD', retryable: false },
            }).success
        ).toBe(true)
    })

    it('keeps recovery errors in JSON and streamed events in the existing NDJSON envelope', () => {
        expect(RESUMABLE_STREAM_ACCEPT).toBe('application/x-ndjson; profile="ai-mind-resumable-v1"')
        expect(
            streamEventEnvelopeSchema.safeParse({
                protocolVersion: 1,
                eventId: 'evt_1',
                runId: 'run_1',
                sequence: 1,
                eventKind: 'recovery-unavailable',
                payload: { type: 'error', errorCode: 'RECOVERY_UNAVAILABLE', message: 'Unavailable', retryable: true, scope: 'stream' },
            }).success
        ).toBe(false)
    })
})
