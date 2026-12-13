import { createClient, type RedisClientOptions, type RedisClientType } from 'redis'

export const REDIS_RUNTIME_CONNECT_TIMEOUT_MS = 250
export const REDIS_RUNTIME_COMMAND_TIMEOUT_MS = 100

type RedisRuntimeDisabledState = {
    state: 'disabled'
    reason: 'invalid_url' | 'missing_url'
}

type RedisRuntimeIdleState = {
    state: 'idle'
}

type RedisRuntimeReadyState = {
    state: 'ready'
}

type RedisRuntimeClientState =
    | RedisRuntimeDisabledState
    | RedisRuntimeIdleState
    | RedisRuntimeReadyState
    | { state: 'unavailable'; reason: RedisRuntimeUnavailableReason }

export type RedisRuntimeUnavailableReason = 'client_end' | 'client_error' | 'command_error' | 'command_timeout' | 'connect_error'

export type RedisRuntimeInfo = {
    evictedKeys: number
    generation: string
    maxMemoryBytes: number
    usedMemoryBytes: number
}

export type RedisRuntimeProbeResult =
    | { status: 'ready'; evictedKeys: number; generation: string; maxMemoryBytes: number; usedMemoryBytes: number }
    | { status: 'unavailable'; reason: RedisRuntimeUnavailableReason | 'disabled' | 'invalid_info' }

type RedisRuntimeTransport = Pick<
    RedisClientType,
    'connect' | 'destroy' | 'info' | 'isOpen' | 'multi' | 'on' | 'ping' | 'unlink' | 'xRange' | 'xRevRange'
>

type RedisRuntimeClientFactory = (options: RedisClientOptions) => RedisRuntimeTransport

export type CreateRedisRuntimeClientOptions = {
    createClient?: RedisRuntimeClientFactory
    env?: Record<string, string | undefined>
    wait?: (milliseconds: number) => Promise<void>
}

export class RedisRuntimeClientError extends Error {
    readonly code: 'REDIS_DISABLED' | 'REDIS_UNAVAILABLE'

    constructor(code: RedisRuntimeClientError['code']) {
        super(code === 'REDIS_DISABLED' ? 'Redis runtime is disabled.' : 'Redis runtime is unavailable.')
        this.name = 'RedisRuntimeClientError'
        this.code = code
    }
}

class RedisRuntimeTimeoutError extends Error {}

export class RedisRuntimeClient {
    private client: RedisRuntimeTransport | undefined
    private connectPromise: Promise<void> | undefined
    private readonly createTransport: RedisRuntimeClientFactory
    private status: RedisRuntimeClientState
    private readonly unavailableListeners = new Set<() => void>()
    private lastSampleAtMs = Number.NEGATIVE_INFINITY
    private readonly url: string | undefined
    private readonly wait: (milliseconds: number) => Promise<void>

    constructor(options: CreateRedisRuntimeClientOptions = {}) {
        const configuredUrl = options.env?.REDIS_URL ?? process.env.REDIS_URL
        const parsedUrl = resolveRedisRuntimeUrl(configuredUrl)

        this.status = parsedUrl.status
        this.url = parsedUrl.url
        this.createTransport = options.createClient ?? (createClient as unknown as RedisRuntimeClientFactory)
        this.wait = options.wait ?? (milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds)))
    }

    getStatus(): RedisRuntimeClientState {
        return { ...this.status }
    }

    subscribe(listener: () => void): () => void {
        this.unavailableListeners.add(listener)
        return () => this.unavailableListeners.delete(listener)
    }

    async withClient<T>(
        operation: (client: RedisClientType) => Promise<T>,
        options: { reconnectIfUnavailable?: boolean } = {}
    ): Promise<T> {
        // 新配额申请可重新建连，原命令失败或结果未知时仍不重发。
        if (options.reconnectIfUnavailable && this.status.state === 'unavailable') {
            this.status = { state: 'idle' }
        }
        const client = await this.connect()

        try {
            return await runWithinRedisDeadline(() => operation(client as unknown as RedisClientType))
        } catch (error) {
            if (this.client === client) {
                this.markUnavailable(error instanceof RedisRuntimeTimeoutError ? 'command_timeout' : 'command_error')
            }
            throw new RedisRuntimeClientError('REDIS_UNAVAILABLE')
        }
    }

    async sampleInfo(nowMs = Date.now()): Promise<RedisRuntimeInfo | undefined> {
        if (nowMs - this.lastSampleAtMs < 1000) {
            return undefined
        }

        this.lastSampleAtMs = nowMs
        const info = await this.withClient(client => client.info())

        try {
            return parseRedisRuntimeInfo(info)
        } catch {
            this.markUnavailable('command_error')
            throw new RedisRuntimeClientError('REDIS_UNAVAILABLE')
        }
    }

    async probeReadiness(): Promise<RedisRuntimeProbeResult> {
        if (!this.url) {
            return { status: 'unavailable', reason: 'disabled' }
        }

        const probe = this.createTransport(createRedisRuntimeClientOptions(this.url))
        let connected = false
        let failure: RedisRuntimeUnavailableReason | undefined
        let generation: string | undefined
        let lastInfo: RedisRuntimeInfo | undefined

        probe.on('error', () => {
            failure = 'client_error'
        })
        probe.on('end', () => {
            failure = 'client_end'
        })

        try {
            await runWithinRedisDeadline(() => probe.connect(), REDIS_RUNTIME_CONNECT_TIMEOUT_MS)
            connected = true

            for (let index = 0; index < 3; index += 1) {
                await runWithinRedisDeadline(() => probe.ping())
                const info = parseRedisRuntimeInfo(await runWithinRedisDeadline(() => probe.info()))

                if (
                    failure ||
                    (generation !== undefined && generation !== info.generation) ||
                    info.evictedKeys !== 0 ||
                    info.maxMemoryBytes <= 0 ||
                    info.usedMemoryBytes / info.maxMemoryBytes > 0.7
                ) {
                    return { status: 'unavailable', reason: failure ?? 'invalid_info' }
                }

                generation = info.generation
                lastInfo = info

                if (index < 2) {
                    await this.wait(1000)
                }
            }

            // 允许共享客户端为下一条 Run 建立连接，探测连接仍在 finally 中关闭。
            if (this.status.state === 'unavailable') {
                this.status = { state: 'idle' }
            }
            return {
                evictedKeys: lastInfo!.evictedKeys,
                generation: generation!,
                maxMemoryBytes: lastInfo!.maxMemoryBytes,
                status: 'ready',
                usedMemoryBytes: lastInfo!.usedMemoryBytes,
            }
        } catch {
            return { status: 'unavailable', reason: failure ?? (connected ? 'command_timeout' : 'connect_error') }
        } finally {
            if (probe.isOpen) probe.destroy()
        }
    }

    close(): void {
        this.connectPromise = undefined
        const client = this.client
        this.client = undefined
        if (client?.isOpen) client.destroy()
    }

    private async connect(): Promise<RedisRuntimeTransport> {
        if (this.status.state === 'disabled') {
            throw new RedisRuntimeClientError('REDIS_DISABLED')
        }
        if (this.status.state === 'unavailable') {
            throw new RedisRuntimeClientError('REDIS_UNAVAILABLE')
        }

        if (!this.client) {
            const transport = this.createTransport(createRedisRuntimeClientOptions(this.url!))
            this.client = transport
            transport.on('error', () => {
                if (this.client === transport) this.markUnavailable('client_error')
            })
            transport.on('end', () => {
                if (this.client === transport) this.markUnavailable('client_end')
            })
        }

        const client = this.client

        // isOpen 在握手开始时就为 true，并发请求必须等待同一个握手完成。
        if (!this.connectPromise && !client.isOpen) {
            const connectPromise = runWithinRedisDeadline(() => client.connect(), REDIS_RUNTIME_CONNECT_TIMEOUT_MS)
                .then(() => undefined)
                .catch(() => {
                    if (this.client === client) {
                        this.markUnavailable('connect_error')
                    }
                    throw new RedisRuntimeClientError('REDIS_UNAVAILABLE')
                })
                .finally(() => {
                    if (this.connectPromise === connectPromise) {
                        this.connectPromise = undefined
                    }
                })

            this.connectPromise = connectPromise
        }
        if (this.connectPromise) {
            await this.connectPromise
        }

        if (this.client !== client || !client.isOpen) {
            throw new RedisRuntimeClientError('REDIS_UNAVAILABLE')
        }

        this.status = { state: 'ready' }
        return client
    }

    private markUnavailable(reason: RedisRuntimeUnavailableReason): void {
        const client = this.client
        this.connectPromise = undefined
        this.client = undefined
        this.status = { state: 'unavailable', reason }
        if (client?.isOpen) client.destroy()
        this.unavailableListeners.forEach(listener => listener())
    }
}

let sharedRedisRuntimeClient: RedisRuntimeClient | undefined

export function createRedisRuntimeClient(options: CreateRedisRuntimeClientOptions = {}): RedisRuntimeClient {
    return new RedisRuntimeClient(options)
}

export function getSharedRedisRuntimeClient(): RedisRuntimeClient {
    sharedRedisRuntimeClient ??= createRedisRuntimeClient()
    return sharedRedisRuntimeClient
}

export function parseRedisRuntimeInfo(value: string): RedisRuntimeInfo {
    const values = new Map<string, string>()

    for (const line of value.split(/\r?\n/u)) {
        const separator = line.indexOf(':')
        if (separator <= 0) {
            continue
        }

        values.set(line.slice(0, separator), line.slice(separator + 1))
    }

    const generation = values.get('run_id')?.trim()
    const usedMemoryBytes = parseNonNegativeInteger(values.get('used_memory'))
    const maxMemoryBytes = parseNonNegativeInteger(values.get('maxmemory'))
    const evictedKeys = parseNonNegativeInteger(values.get('evicted_keys'))

    if (!generation || usedMemoryBytes === undefined || maxMemoryBytes === undefined || evictedKeys === undefined) {
        throw new Error('Redis INFO response is incomplete.')
    }

    return { evictedKeys, generation, maxMemoryBytes, usedMemoryBytes }
}

function createRedisRuntimeClientOptions(url: string): RedisClientOptions {
    return {
        disableOfflineQueue: true,
        socket: {
            connectTimeout: REDIS_RUNTIME_CONNECT_TIMEOUT_MS,
            reconnectStrategy: false,
        },
        url,
    }
}

function parseNonNegativeInteger(value: string | undefined): number | undefined {
    if (!value || !/^\d+$/u.test(value)) {
        return undefined
    }

    const parsed = Number(value)
    return Number.isSafeInteger(parsed) ? parsed : undefined
}

function resolveRedisRuntimeUrl(
    value: string | undefined
): { status: RedisRuntimeDisabledState; url: undefined } | { status: RedisRuntimeIdleState; url: string } {
    const url = value?.trim()
    if (!url) {
        return { status: { state: 'disabled', reason: 'missing_url' }, url: undefined }
    }

    try {
        const parsed = new URL(url)
        if ((parsed.protocol !== 'redis:' && parsed.protocol !== 'rediss:') || !parsed.hostname || parsed.hash) {
            return { status: { state: 'disabled', reason: 'invalid_url' }, url: undefined }
        }

        return { status: { state: 'idle' }, url }
    } catch {
        return { status: { state: 'disabled', reason: 'invalid_url' }, url: undefined }
    }
}

async function runWithinRedisDeadline<T>(operation: () => Promise<T>, timeoutMs = REDIS_RUNTIME_COMMAND_TIMEOUT_MS): Promise<T> {
    let timeout: ReturnType<typeof setTimeout> | undefined

    try {
        return await Promise.race([
            operation(),
            new Promise<T>((_resolve, reject) => {
                timeout = setTimeout(() => reject(new RedisRuntimeTimeoutError()), timeoutMs)
            }),
        ])
    } finally {
        if (timeout) {
            clearTimeout(timeout)
        }
    }
}
