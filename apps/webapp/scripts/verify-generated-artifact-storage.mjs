import { randomUUID } from 'node:crypto'

import { DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3'

const endpoint = process.env.AI_MIND_ARTIFACT_S3_ENDPOINT?.trim()
const bucket = process.env.AI_MIND_ARTIFACT_S3_BUCKET?.trim()
const accessKeyId = process.env.AI_MIND_ARTIFACT_S3_ACCESS_KEY_ID?.trim()
const secretAccessKey = process.env.AI_MIND_ARTIFACT_S3_SECRET_ACCESS_KEY?.trim()

if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) {
    console.error('Artifact storage probe requires endpoint, bucket and restricted credentials.')
    process.exit(1)
}

const client = new S3Client({
    endpoint,
    region: process.env.AI_MIND_ARTIFACT_S3_REGION?.trim() || 'us-east-1',
    forcePathStyle: true,
    credentials: { accessKeyId, secretAccessKey },
    maxAttempts: 1,
})
const object = { Bucket: bucket, Key: `generated/.probe-${randomUUID()}` }
const body = 'AI Mind artifact storage probe'
let verified = false

try {
    await client.send(new PutObjectCommand({ ...object, Body: body, ContentType: 'text/plain' }), {
        abortSignal: AbortSignal.timeout(5000),
    })
    const metadata = await client.send(new HeadObjectCommand(object), { abortSignal: AbortSignal.timeout(5000) })
    const result = await client.send(new GetObjectCommand(object), { abortSignal: AbortSignal.timeout(5000) })
    verified = metadata.ContentLength === Buffer.byteLength(body) && (await result.Body?.transformToString()) === body
} catch {
    console.error('Artifact storage write/read probe failed.')
} finally {
    try {
        await client.send(new DeleteObjectCommand(object), { abortSignal: AbortSignal.timeout(5000) })
    } catch {
        console.error('Artifact storage probe cleanup failed.')
        verified = false
    }
    client.destroy()
}

if (!verified) process.exitCode = 1
else console.log('Artifact storage write/read/delete probe passed.')
