import { getRateLimitConfig, type RateLimitStore, RedisRateLimitStore } from '@/lib/ai/rate-limit'

import { isAbortError } from '../../error-utils'
import { throwIfAborted } from '../stream-errors'
import { type CreateImageGenerationRunInput, ImageGenerationRunRepository } from './image-generation-run-repository'

export class ImageGenerationAdmissionError extends Error {
    constructor(
        readonly code: 'IMAGE_QUOTA_UNAVAILABLE' | 'IMAGE_QUOTA_EXCEEDED' | 'IMAGE_GENERATION_NOT_ADMITTED',
        message: string,
        readonly status: number,
        readonly limitKey?: 'ip' | 'session',
        readonly limitValue?: number
    ) {
        super(message)
        this.name = 'ImageGenerationAdmissionError'
    }
}

export class ImageGenerationAdmission {
    constructor(
        private readonly repository = new ImageGenerationRunRepository(),
        private readonly quotas: RateLimitStore = new RedisRateLimitStore(getRateLimitConfig())
    ) {}

    async admit(input: CreateImageGenerationRunInput & { ip: string; sessionId: string; signal?: AbortSignal }): Promise<void> {
        throwIfAborted(input.signal)
        // PG 唯一占权先于配额，重复任务和跨入口活跃冲突不能扣减。
        await this.repository.createActiveRun(input)
        let receipt
        try {
            throwIfAborted(input.signal)
            const quota = await this.quotas.checkAndIncrement({
                admissionId: input.streamRunId,
                ip: input.ip,
                routeType: 'image',
                sessionId: input.sessionId,
            })
            if (!quota.allowed) {
                if (quota.status === 'denied') {
                    throw new ImageGenerationAdmissionError(
                        'IMAGE_QUOTA_EXCEEDED',
                        quota.limitKey === 'session'
                            ? `今日生图次数已用完（${quota.limitValue} 次）。`
                            : `当前网络今日生图请求已达到上限（${quota.limitValue} 次）。`,
                        429,
                        quota.limitKey,
                        quota.limitValue
                    )
                }
                throw new ImageGenerationAdmissionError('IMAGE_QUOTA_UNAVAILABLE', '生图配额服务暂不可用，请稍后重试。', 503)
            }
            receipt = quota.status === 'admitted' ? quota.receipt : undefined
            throwIfAborted(input.signal)
            const lease = await this.repository.getPendingAdmissionLease({
                ownerSessionHash: input.ownerSessionHash,
                runId: input.streamRunId,
            })
            throwIfAborted(input.signal)
            if (!lease || lease.getTime() <= Date.now()) {
                throw new ImageGenerationAdmissionError('IMAGE_GENERATION_NOT_ADMITTED', '生图任务未受理，请重新发起。', 503)
            }
        } catch (error) {
            // 只对明确拒绝或取消退款，数据库异常等未知状态保守保留扣减。
            if (receipt && (error instanceof ImageGenerationAdmissionError || isAbortError(error))) await this.quotas.rollback(receipt)
            await this.repository.markFailed({
                failureCode: error instanceof ImageGenerationAdmissionError ? error.code : 'IMAGE_GENERATION_NOT_ADMITTED',
                publicFailureMessage: '生图任务未受理，请稍后重试。',
                runId: input.streamRunId,
            })
            throw error
        }
    }
}
