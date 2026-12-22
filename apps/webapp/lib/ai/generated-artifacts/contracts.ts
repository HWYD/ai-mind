import { z } from 'zod'

export const generatedArtifactListLimit = 100
export const markdownByteLimit = 1024 * 1024

const publicFields = {
    id: z.uuid(),
    fileName: z
        .string()
        .min(1)
        .max(150)
        .regex(/^[\p{L}\p{N}\p{M} _().-]+$/u),
    byteLength: z.number().int().positive(),
}

export const generatedArtifactMetadataSchema = z.discriminatedUnion('kind', [
    z.strictObject({
        ...publicFields,
        kind: z.literal('image'),
        mimeType: z.enum(['image/jpeg', 'image/png', 'image/webp']),
        byteLength: publicFields.byteLength.max(20 * 1024 * 1024),
    }),
    z.strictObject({
        ...publicFields,
        kind: z.literal('markdown'),
        mimeType: z.literal('text/markdown'),
        byteLength: publicFields.byteLength.max(markdownByteLimit),
    }),
])

const timestamps = { archivedAt: z.iso.datetime(), expiresAt: z.iso.datetime() }
export const generatedArtifactReferenceSchema = z.discriminatedUnion('kind', [
    generatedArtifactMetadataSchema.options[0].extend(timestamps),
    generatedArtifactMetadataSchema.options[1].extend(timestamps),
])

export type GeneratedArtifactReference = z.infer<typeof generatedArtifactReferenceSchema>
export const generatedArtifactListSchema = z.strictObject({
    artifacts: z.array(generatedArtifactReferenceSchema).max(generatedArtifactListLimit),
})
