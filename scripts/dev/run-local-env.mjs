import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import process from 'node:process'
import { parseEnv } from 'node:util'

const [, , command, ...args] = process.argv
const localRedisPassword = 'ai-mind-redis-local-password'
const localDatabaseUrl = 'postgresql://ai_mind:ai_mind@127.0.0.1:5433/ai_mind'

if (!command) {
    process.stderr.write('Usage: node scripts/dev/run-local-env.mjs <command> [...args]\n')
    process.exit(1)
}

// 自动迁移仅用于 Compose 自带的开发数据库，外部数据库由调用者管理。
if (!process.env.DATABASE_URL || process.env.DATABASE_URL === localDatabaseUrl) {
    const setup = spawnSync(process.execPath, ['scripts/dev/setup-local-postgres.mjs'], {
        stdio: 'inherit',
        env: { ...process.env, DATABASE_URL: localDatabaseUrl },
    })
    if (setup.status !== 0) process.exit(setup.status ?? 1)
}

let artifactEndpoint = process.env.AI_MIND_ARTIFACT_S3_ENDPOINT
for (const file of ['.env.development.local', '.env.local', '.env.development']) {
    if (artifactEndpoint !== undefined) break
    const path = new URL('../../apps/webapp/' + file, import.meta.url)
    if (existsSync(path)) artifactEndpoint = parseEnv(readFileSync(path, 'utf8')).AI_MIND_ARTIFACT_S3_ENDPOINT
}
if (artifactEndpoint === 'http://127.0.0.1:9000') {
    const rustfs = spawnSync('pnpm', ['dev:rustfs'], { stdio: 'inherit', shell: process.platform === 'win32' })
    if (rustfs.status !== 0) process.exit(rustfs.status ?? 1)
}

// 外部 Redis 由调用者管理。本地 Redis 暂时不可用时仍允许开发服务器启动。
if (!process.env.REDIS_URL) {
    const redis = spawnSync('docker', ['compose', '-f', 'deploy/compose.dev.yml', 'up', '-d', '--wait', '--wait-timeout', '30', 'redis'], {
        stdio: 'inherit',
    })
    if (redis.status !== 0) {
        process.stderr.write('[dev] 本地 Redis 未就绪，普通聊天可能无法补流。请检查 pnpm dev:redis:logs。\n')
    }
}

const localEnvironment = {
    ...process.env,
    AI_MIND_SESSION_COOKIE_SECURE: process.env.AI_MIND_SESSION_COOKIE_SECURE || 'off',
    DATABASE_URL: process.env.DATABASE_URL || localDatabaseUrl,
    REDIS_URL: process.env.REDIS_URL || `redis://app:${encodeURIComponent(localRedisPassword)}@127.0.0.1:6380/0`,
    PROJECT_ASSISTANT_SERVICE_MCP_BASE_URL: process.env.PROJECT_ASSISTANT_SERVICE_MCP_BASE_URL || 'http://127.0.0.1:8788/mcp',
    PROJECT_ASSISTANT_SERVICE_MCP_TOKEN: process.env.PROJECT_ASSISTANT_SERVICE_MCP_TOKEN || 'project-assistant-service-dev-token',
}

const result = spawnSync(command, args, {
    env: localEnvironment,
    shell: process.platform === 'win32',
    stdio: 'inherit',
})

process.exit(result.status ?? 1)
