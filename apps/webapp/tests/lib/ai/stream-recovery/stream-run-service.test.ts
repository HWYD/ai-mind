import { beforeEach, describe, expect, it } from 'vitest'

import type { StreamRunRecord } from '@/lib/ai/stream-recovery/stream-event-store'
import { createRequestFingerprint, type StreamRequestRecord, StreamRunService } from '@/lib/ai/stream-recovery/stream-run-service'

const ownerSessionHash = 'a'.repeat(64)
const now = new Date('2026-07-21T10:00:00.000Z')
const retentionUntil = new Date('2026-07-21T10:10:00.000Z')

class FakeStreamRunPrisma {
    requests = new Map<string, StreamRequestRecord>()
    runs = new Map<string, StreamRunRecord>()
    private nextRequestId = 1
    private nextRunId = 1

    streamRequest = {
        create: async ({
            data,
        }: {
            data: {
                ownerSessionHash: string
                idempotencyKey: string
                requestFingerprint: string
                runId: string
                expiresAt: Date
            }
        }) => {
            const request = {
                createdAt: now,
                id: `request_${this.nextRequestId++}`,
                ...data,
            }
            this.requests.set(this.requestKey(data.ownerSessionHash, data.idempotencyKey), request)

            return request
        },
        deleteMany: async ({ where }: { where: { id: string } }) => {
            const before = this.requests.size

            for (const [key, request] of this.requests) {
                if (request.id === where.id) {
                    this.requests.delete(key)
                }
            }

            return {
                count: before - this.requests.size,
            }
        },
        findUnique: async ({
            include,
            where,
        }: {
            include?: { run: boolean }
            where: {
                ownerSessionHash_idempotencyKey: {
                    ownerSessionHash: string
                    idempotencyKey: string
                }
            }
        }) => {
            const request = this.requests.get(
                this.requestKey(
                    where.ownerSessionHash_idempotencyKey.ownerSessionHash,
                    where.ownerSessionHash_idempotencyKey.idempotencyKey
                )
            )

            if (!request) {
                return null
            }

            return include?.run
                ? {
                      ...request,
                      run: this.runs.get(request.runId),
                  }
                : request
        },
    }

    streamRun = {
        create: async ({
            data,
        }: {
            data: {
                id?: string
                kind: 'chat' | 'tasklist_agent' | 'delivery_chain' | 'image_generation'
                eventBackend: 'postgres' | 'redis'
                ownerSessionHash: string
                agentRunId?: string
                status: 'running'
                replayState: 'available'
                retentionUntil: Date
                maxRetainedEvents: number
                maxEventPayloadBytes: number
            }
        }) => {
            const id = data.id ?? `run_${this.nextRunId++}`
            const run: StreamRunRecord = {
                agentRunId: data.agentRunId ?? null,
                cancelRequestedAt: null,
                completedAt: null,
                createdAt: now,
                eventBackend: data.eventBackend,
                executionOwnerId: null,
                failureCode: null,
                id,
                kind: data.kind,
                lastSequence: 0,
                maxEventPayloadBytes: data.maxEventPayloadBytes,
                maxRetainedEvents: data.maxRetainedEvents,
                ownerSessionHash: data.ownerSessionHash,
                publicFailureMessage: null,
                replayState: data.replayState,
                retentionUntil: data.retentionUntil,
                status: data.status,
                terminalSequence: null,
                updatedAt: now,
            }
            this.runs.set(id, run)

            return run
        },
        findUnique: async ({ where }: { where: { id: string } }) => this.runs.get(where.id) ?? null,
        update: async ({ data, where }: { data: { replayState: 'degraded' }; where: { id: string } }) => {
            const run = this.runs.get(where.id)

            if (!run) {
                throw new Error(`Missing fake stream run ${where.id}`)
            }

            const updated = { ...run, ...data, updatedAt: now }
            this.runs.set(where.id, updated)
            return updated
        },
    }

    completedAssistantMessage = {
        findUnique: async ({ where }: { where: { streamRunId: string; ownerSessionHash: string } }) =>
            where.streamRunId === 'run_1' && where.ownerSessionHash === ownerSessionHash
                ? {
                      createdAt: now,
                      id: 'answer',
                      parts: [{ type: 'text', text: 'The saved answer.', format: 'markdown' }],
                      role: 'assistant',
                      sourceRunKind: 'chat',
                  }
                : null,
    }

    async $transaction<T>(callback: (transaction: this) => Promise<T>): Promise<T> {
        return callback(this)
    }

    requestKey(owner: string, key: string): string {
        return `${owner}:${key}`
    }
}

describe('stream-run-service', () => {
    let fake: FakeStreamRunPrisma
    let service: StreamRunService

    beforeEach(() => {
        fake = new FakeStreamRunPrisma()
        service = new StreamRunService(fake as never)
    })

    it('replays an existing request without creating a run when no original request exists', async () => {
        await expect(
            service.replayExistingRequest({ idempotencyKey: 'missing', kind: 'chat', ownerSessionHash, request: {}, now })
        ).resolves.toBeNull()
        expect(fake.runs.size).toBe(0)
        const input = { idempotencyKey: 'existing', kind: 'chat' as const, ownerSessionHash, request: {}, now }
        await service.createOrReuseRun(input)
        await expect(service.replayExistingRequest(input)).resolves.toMatchObject({ type: 'replay' })
        expect(fake.runs.size).toBe(1)
    })

    it('creates one StreamRequest and StreamRun for a new idempotency key', async () => {
        const result = await service.createOrReuseRun({
            idempotencyKey: ' request-key-1 ',
            kind: 'chat',
            now,
            ownerSessionHash,
            request: {
                message: 'hello',
                modelId: 'ollama/qwen3',
            },
        })

        expect(result).toMatchObject({
            run: {
                kind: 'chat',
                lastSequence: 0,
                ownerSessionHash,
                status: 'running',
            },
            streamUrl: '/api/chat/runs/run_1/stream',
            type: 'created',
        })
        expect(fake.requests.get(fake.requestKey(ownerSessionHash, 'request-key-1'))).toMatchObject({
            runId: 'run_1',
        })
    })

    it('selects the immutable Redis backend only for ordinary chat Runs', async () => {
        const chat = await service.createOrReuseRun({
            idempotencyKey: 'chat-redis-backend',
            kind: 'chat',
            now,
            ownerSessionHash,
            request: { message: 'chat' },
        })
        const tasklist = await service.createOrReuseRun({
            idempotencyKey: 'tasklist-postgres-backend',
            kind: 'tasklist_agent',
            now,
            ownerSessionHash,
            request: { message: 'tasklist' },
        })

        expect(chat).toMatchObject({
            run: { eventBackend: 'redis', replayState: 'available' },
            type: 'created',
        })
        expect(tasklist).toMatchObject({
            run: { eventBackend: 'postgres', replayState: 'available' },
            type: 'created',
        })
    })

    it('persists replay degradation one-way without altering the selected event backend', async () => {
        await service.createOrReuseRun({
            idempotencyKey: 'degraded-run',
            kind: 'chat',
            now,
            ownerSessionHash,
            request: { message: 'chat' },
        })

        await expect(service.markReplayDegraded({ ownerSessionHash, runId: 'run_1' })).resolves.toMatchObject({
            eventBackend: 'redis',
            replayState: 'degraded',
        })
        await expect(service.markReplayDegraded({ ownerSessionHash, runId: 'run_1' })).resolves.toMatchObject({
            eventBackend: 'redis',
            replayState: 'degraded',
        })
    })

    it('returns a replay descriptor for the same key and same canonical fingerprint', async () => {
        await service.createOrReuseRun({
            idempotencyKey: 'same-key',
            kind: 'chat',
            now,
            ownerSessionHash,
            request: {
                a: 1,
                b: 2,
            },
        })
        fake.runs.set('run_1', {
            ...fake.runs.get('run_1')!,
            lastSequence: 42,
            status: 'paused',
        })

        const result = await service.createOrReuseRun({
            idempotencyKey: 'same-key',
            kind: 'chat',
            now,
            ownerSessionHash,
            request: {
                b: 2,
                a: 1,
            },
        })

        expect(result).toMatchObject({
            descriptor: {
                kind: 'stream-replay',
                lastSequence: 42,
                replayed: true,
                runId: 'run_1',
                status: 'paused',
                streamUrl: '/api/chat/runs/run_1/stream',
            },
            type: 'replay',
        })
        expect(fake.runs).toHaveLength(1)
    })

    it('rejects duplicate idempotency keys with different fingerprints', async () => {
        await service.createOrReuseRun({
            idempotencyKey: 'conflict-key',
            kind: 'chat',
            now,
            ownerSessionHash,
            request: {
                message: 'first',
            },
        })

        await expect(
            service.createOrReuseRun({
                idempotencyKey: 'conflict-key',
                kind: 'chat',
                now,
                ownerSessionHash,
                request: {
                    message: 'second',
                },
            })
        ).rejects.toMatchObject({
            code: 'IDEMPOTENCY_CONFLICT',
        })
    })

    it('allows a terminal expired idempotency scope to start a new bounded scope', async () => {
        await service.createOrReuseRun({
            idempotencyKey: 'expired-key',
            kind: 'chat',
            now,
            ownerSessionHash,
            request: {
                message: 'first',
            },
        })
        fake.requests.set(fake.requestKey(ownerSessionHash, 'expired-key'), {
            ...fake.requests.get(fake.requestKey(ownerSessionHash, 'expired-key'))!,
            expiresAt: new Date('2026-07-21T09:58:00.000Z'),
        })
        fake.runs.set('run_1', {
            ...fake.runs.get('run_1')!,
            retentionUntil: new Date('2026-07-21T09:59:00.000Z'),
            status: 'completed',
            terminalSequence: 3,
        })

        await expect(
            service.createOrReuseRun({
                idempotencyKey: 'expired-key',
                kind: 'chat',
                now,
                ownerSessionHash,
                request: {
                    message: 'second',
                },
            })
        ).resolves.toMatchObject({
            run: {
                id: 'run_2',
            },
            type: 'created',
        })
    })

    it('validates ownership, future cursors and expired cursors', async () => {
        await service.createOrReuseRun({
            idempotencyKey: 'cursor-key',
            kind: 'delivery_chain',
            now,
            ownerSessionHash,
            request: {
                message: 'hello',
            },
        })
        fake.runs.set('run_1', {
            ...fake.runs.get('run_1')!,
            lastSequence: 2,
        })

        await expect(service.validateCursor({ after: 2, now, ownerSessionHash, runId: 'run_1' })).resolves.toMatchObject({
            id: 'run_1',
        })
        await expect(service.validateCursor({ after: 0, now, ownerSessionHash: 'b'.repeat(64), runId: 'run_1' })).rejects.toMatchObject({
            code: 'STREAM_RUN_FORBIDDEN',
        })
        await expect(service.validateCursor({ after: 3, now, ownerSessionHash, runId: 'run_1' })).rejects.toMatchObject({
            code: 'CURSOR_AHEAD',
        })
        await expect(
            service.validateCursor({
                after: 1,
                now: new Date('2026-07-21T10:11:00.000Z'),
                ownerSessionHash,
                runId: 'run_1',
            })
        ).rejects.toMatchObject({
            code: 'CURSOR_EXPIRED',
        })
    })

    it('returns safe final-state fields without exposing owner or request fingerprint', async () => {
        await service.createOrReuseRun({
            idempotencyKey: 'final-key',
            kind: 'delivery_chain',
            now,
            ownerSessionHash,
            request: {
                message: 'hello',
            },
        })
        fake.runs.set('run_1', {
            ...fake.runs.get('run_1')!,
            failureCode: 'MODEL_RUNTIME_FAILED',
            lastSequence: 5,
            publicFailureMessage: 'Model failed.',
            status: 'failed',
            terminalSequence: 5,
        })

        const finalState = await service.getSafeFinalState({ now, ownerSessionHash, runId: 'run_1' })

        expect(finalState).toEqual({
            canRestart: true,
            canRetrieveFinalState: true,
            failureCode: 'MODEL_RUNTIME_FAILED',
            lastSequence: 5,
            publicFailureMessage: 'Model failed.',
            runId: 'run_1',
            status: 'failed',
            terminalSequence: 5,
        })
        expect(finalState).not.toHaveProperty('ownerSessionHash')
        expect(finalState).not.toHaveProperty('requestFingerprint')
    })

    it('keeps the saved Redis chat available to its owner after the recovery window', async () => {
        await service.createOrReuseRun({
            idempotencyKey: 'redis-chat-final',
            kind: 'chat',
            now,
            ownerSessionHash,
            request: { message: 'hello' },
        })
        const expiredAt = new Date(retentionUntil.getTime() + 1)
        await expect(service.validateCursor({ after: 3, now: expiredAt, ownerSessionHash, runId: 'run_1' })).resolves.toMatchObject({
            eventBackend: 'redis',
            lastSequence: 0,
        })
        fake.runs.set('run_1', {
            ...fake.runs.get('run_1')!,
            lastSequence: 3,
            status: 'completed',
            terminalSequence: 3,
        })

        await expect(service.getSafeFinalState({ now: expiredAt, ownerSessionHash, runId: 'run_1' })).resolves.toMatchObject({
            canRetrieveFinalState: true,
            finalState: {
                status: 'completed',
                source: 'postgres',
                message: {
                    id: 'answer',
                    role: 'assistant',
                    parts: [{ type: 'text', text: 'The saved answer.', format: 'markdown' }],
                    createdAt: now.toISOString(),
                },
            },
        })
        await expect(service.getSafeFinalState({ now: expiredAt, ownerSessionHash: 'b'.repeat(64), runId: 'run_1' })).rejects.toMatchObject(
            { code: 'STREAM_RUN_FORBIDDEN' }
        )
    })

    it('creates stable request fingerprints for semantically identical objects', () => {
        expect(createRequestFingerprint({ kind: 'chat', request: { a: 1, b: [2, 3] } })).toBe(
            createRequestFingerprint({ request: { b: [2, 3], a: 1 }, kind: 'chat' })
        )
    })
})
