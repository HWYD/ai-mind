export interface RateLimitInput {
    admissionId: string
    ip: string
    routeType: string
    sessionId: string
}

export interface RateLimitReceipt {
    admissionKey: string
    expiresAtMs: number
    ipKey: string
    sessionKey: string
    token: string
}

export type RateLimitResult =
    | { allowed: true; status: 'admitted'; receipt: RateLimitReceipt }
    | { allowed: true; status: 'disabled' }
    | { allowed: false; status: 'duplicate' | 'unavailable' }
    | { allowed: false; status: 'denied'; currentValue: number; limitKey: 'ip' | 'session'; limitValue: number }

export interface RateLimitStore {
    checkAndIncrement(input: RateLimitInput): Promise<RateLimitResult>
    rollback(receipt: RateLimitReceipt): Promise<boolean>
}
