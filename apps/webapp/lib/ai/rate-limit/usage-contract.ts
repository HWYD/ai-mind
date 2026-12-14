import { z } from 'zod'

const quotaSchema = z.strictObject({
    limit: z.number().positive().refine(Number.isInteger),
    remaining: z.number().nonnegative().refine(Number.isInteger),
})

export const dailyUsageSchema = z.discriminatedUnion('enabled', [
    z.strictObject({ enabled: z.literal(false) }),
    z.strictObject({
        enabled: z.literal(true),
        chat: quotaSchema,
        image: quotaSchema,
    }),
])

export type DailyUsage = z.infer<typeof dailyUsageSchema>
