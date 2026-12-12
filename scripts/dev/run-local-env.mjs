import { spawnSync } from 'node:child_process'
import process from 'node:process'

const [, , command, ...args] = process.argv
const localRedisPassword = 'ai-mind-redis-local-password'

if (!command) {
    process.stderr.write('Usage: node scripts/dev/run-local-env.mjs <command> [...args]\n')
    process.exit(1)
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
    DATABASE_URL: process.env.DATABASE_URL || 'postgresql://ai_mind:ai_mind@127.0.0.1:5433/ai_mind',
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
