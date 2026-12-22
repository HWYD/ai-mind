import { createHash } from 'node:crypto'

import { DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, NoSuchKey, PutObjectCommand, S3Client } from '@aws-sdk/client-s3'

function configuration() {
    const endpoint = process.env.AI_MIND_ARTIFACT_S3_ENDPOINT?.trim()
    const bucket = process.env.AI_MIND_ARTIFACT_S3_BUCKET?.trim()
    const accessKeyId = process.env.AI_MIND_ARTIFACT_S3_ACCESS_KEY_ID?.trim()
    const secretAccessKey = process.env.AI_MIND_ARTIFACT_S3_SECRET_ACCESS_KEY?.trim()
    if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) return null

    const region = process.env.AI_MIND_ARTIFACT_S3_REGION?.trim() || 'us-east-1'
    return { bucket, endpoint, region, credentials: { accessKeyId, secretAccessKey } }
}

export function isGeneratedArtifactStorageConfigured() {
    return Boolean(configuration())
}

let client: S3Client | undefined

function storage(key: string) {
    const config = configuration()
    if (!config || !/^generated\/[a-f0-9-]{36}$/u.test(key)) throw new Error('Invalid artifact storage configuration or key.')
    const { bucket, ...options } = config
    client ??= new S3Client({
        ...options,
        forcePathStyle: true,
        maxAttempts: 2,
        requestHandler: { connectionTimeout: 2_000, socketTimeout: 10_000 },
    })
    return { client, object: { Bucket: bucket, Key: key } }
}

export async function uploadArtifactObject(key: string, bytes: Uint8Array, mimeType: string, signal?: AbortSignal) {
    const { client, object } = storage(key)
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    const deadline = AbortSignal.timeout(15_000)
    const abortSignal = signal ? AbortSignal.any([signal, deadline]) : deadline
    try {
        await client.send(
            new PutObjectCommand({
                ...object,
                Body: bytes,
                ContentLength: bytes.byteLength,
                ContentType: mimeType,
                Metadata: { sha256 },
            }),
            { abortSignal }
        )
    } catch {
        signal?.throwIfAborted()
        // 写入响应丢失时，只认领本次上传的不可变对象。
        const probe = AbortSignal.timeout(3_000)
        const head = await client.send(new HeadObjectCommand(object), { abortSignal: signal ? AbortSignal.any([signal, probe]) : probe })
        if (head.ContentLength !== bytes.byteLength || head.ContentType !== mimeType || head.Metadata?.sha256 !== sha256) {
            throw new Error('Artifact write confirmation failed.')
        }
    }
}

export async function readArtifactObject(key: string, byteLength: number, mimeType: string, signal: AbortSignal) {
    const { client, object } = storage(key)
    const result = await client.send(new GetObjectCommand(object), {
        abortSignal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
    })
    const body = result.Body?.transformToWebStream()
    if (!body || result.ContentLength !== byteLength || result.ContentType !== mimeType) {
        await body?.cancel()
        throw new Error('Invalid artifact object metadata.')
    }
    return body
}

export async function deleteArtifactObject(key: string) {
    const { client, object } = storage(key)
    try {
        await client.send(new DeleteObjectCommand(object), { abortSignal: AbortSignal.timeout(10_000) })
    } catch (error) {
        if (!(error instanceof NoSuchKey)) throw error
    }
}
