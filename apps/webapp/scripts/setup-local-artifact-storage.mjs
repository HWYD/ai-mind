import { readFile } from 'node:fs/promises'
import { parseEnv } from 'node:util'

import {
    CreateBucketCommand,
    GetBucketLifecycleConfigurationCommand,
    HeadBucketCommand,
    PutBucketLifecycleConfigurationCommand,
    S3Client,
} from '@aws-sdk/client-s3'

// 只初始化项目内的回环开发桶，忽略 shell 和应用本地文件里的外部存储凭据。
const {
    AI_MIND_ARTIFACT_S3_ENDPOINT: endpoint,
    AI_MIND_ARTIFACT_S3_REGION: region,
    AI_MIND_ARTIFACT_S3_BUCKET: Bucket,
    AI_MIND_ARTIFACT_S3_ACCESS_KEY_ID: accessKeyId,
    AI_MIND_ARTIFACT_S3_SECRET_ACCESS_KEY: secretAccessKey,
} = parseEnv(await readFile(new URL('../.env.development', import.meta.url), 'utf8'))
if (endpoint !== 'http://127.0.0.1:9000' || !Bucket || !region || !accessKeyId || !secretAccessKey) {
    throw new Error('本地 RustFS 初始化仅接受项目默认的回环存储配置。')
}

const s3 = new S3Client({ endpoint, region, forcePathStyle: true, credentials: { accessKeyId, secretAccessKey } })
const rule = { ID: 'ai-mind-generated-7-days', Filter: { Prefix: 'generated/' }, Status: 'Enabled', Expiration: { Days: 7 } }

try {
    try {
        await s3.send(new HeadBucketCommand({ Bucket }), { abortSignal: AbortSignal.timeout(10_000) })
    } catch (error) {
        if (error.$metadata?.httpStatusCode !== 404) throw error
        try {
            await s3.send(new CreateBucketCommand({ Bucket }), { abortSignal: AbortSignal.timeout(10_000) })
        } catch (createError) {
            if (createError.name !== 'BucketAlreadyOwnedByYou') throw createError
        }
    }

    let rules = []
    try {
        const result = await s3.send(new GetBucketLifecycleConfigurationCommand({ Bucket }), { abortSignal: AbortSignal.timeout(10_000) })
        rules = result.Rules ?? []
    } catch (error) {
        if (error.name !== 'NoSuchLifecycleConfiguration') throw error
    }
    if (
        !rules.some(
            item =>
                item.Status === rule.Status &&
                (item.Filter?.Prefix ?? item.Prefix) === rule.Filter.Prefix &&
                item.Expiration?.Days === rule.Expiration.Days
        )
    ) {
        await s3.send(
            new PutBucketLifecycleConfigurationCommand({
                Bucket,
                LifecycleConfiguration: { Rules: [...rules.filter(item => item.ID !== rule.ID), rule] },
            }),
            { abortSignal: AbortSignal.timeout(10_000) }
        )
    }
    console.log('[dev:rustfs] 本地资料桶已就绪，生成文件按 7 天生命周期管理。')
} catch (error) {
    console.error('[dev:rustfs] 本地资料桶初始化失败。', error.name)
    process.exitCode = 1
} finally {
    s3.destroy()
}
