#!/usr/bin/env bash
# 两条发布路径共用。只在目标服务器生成和读取认证材料。
set -euo pipefail
cd "${AI_MIND_DEPLOY_ROOT:-/srv/ai-mind}"
compose() {
    docker compose --env-file .release.env -f compose.production.yml "$@"
}

redis_image="$(sed -n 's/^AI_MIND_REDIS_IMAGE=//p' .release.env)"
if ! [[ "$redis_image" =~ ^ccr\.ccs\.tencentyun\.com/[a-zA-Z0-9_-]+/ai-mind-redis@sha256:[a-f0-9]{64}$ ]] ||
    ! grep -qxF 'AI_MIND_REDIS_VERSION=7.2.16-bookworm' .release.env; then
    echo 'Redis requires a pinned 7.2.16-bookworm TCR digest.' >&2
    exit 1
fi

case "${1:-}" in
prepare)
    umask 077
    test -s redis/redis.conf
    url="$(sed -n 's/^REDIS_URL=//p' env/webapp.production.env)"
    if ! [[ "$url" =~ ^redis://ai-mind-webapp:([a-f0-9]{64})@redis:6379/0$ ]]; then
        echo 'Invalid REDIS_URL. Check webapp.production.env.example.' >&2
        exit 1
    fi
    app_hash="$(printf '%s' "${BASH_REMATCH[1]}" | sha256sum | cut -d' ' -f1)"
    if [ ! -s env/redis-health.secret ]; then
        openssl rand -hex 32 > env/redis-health.secret
    fi
    chmod 600 env/redis-health.secret
    health_hash="$(tr -d '\n' < env/redis-health.secret | sha256sum | cut -d' ' -f1)"

    # 主机目录只允许部署用户进入。容器内 redis 用户只读挂载的散列文件。
    chmod 700 redis
    acl="$(mktemp redis/.acl.XXXXXX)"
    trap 'rm -f "$acl"' EXIT
    cat > "$acl" <<EOF
user default off
user ai-mind-webapp on -@all #${app_hash} ~runtime-event:v1:* ~rate-limit:v1:* +hello +ping +info +xadd +xrange +xrevrange +pexpireat +unlink +multi +exec +discard +eval +type +get +mset +time
user ai-mind-health on -@all #${health_hash} +ping
EOF
    chmod 644 "$acl"
    if ! cmp -s "$acl" redis/users.production.acl; then
        mv "$acl" redis/users.production.acl
        touch redis/.reload
    fi
    ;;
start)
    # 配置或凭据变化时才强制重建，保留常规应用发布期间的短期回放。
    args=()
    if [ -e redis/.reload ] || ! cmp -s redis/redis.conf redis/.active.conf; then
        args+=(--force-recreate)
    fi
    compose up -d --wait --wait-timeout 90 "${args[@]}" redis
    cp redis/redis.conf redis/.active.conf
    rm -f redis/.reload
    ;;
verify)
    id="$(compose ps -q redis)"
    test -n "$id"
    test "$(docker inspect --format '{{.Config.Image}}' "$id")" = "$redis_image"
    test "$(docker inspect --format '{{.State.Health.Status}} {{.State.OOMKilled}} {{.HostConfig.Memory}} {{.HostConfig.RestartPolicy.Name}} {{len .HostConfig.PortBindings}} {{len .NetworkSettings.Networks}}' "$id")" = 'healthy false 268435456 unless-stopped 0 1'
    network="$(docker inspect --format '{{range .NetworkSettings.Networks}}{{.NetworkID}}{{end}}' "$id")"
    test "$(docker network inspect --format '{{.Internal}} {{len .Containers}}' "$network")" = 'true 2'
    test -z "$(docker inspect --format '{{range .Mounts}}{{if .RW}}{{.Destination}}{{end}}{{end}}' "$id")"
    docker inspect --format '{{json .HostConfig.Tmpfs}}' "$id" | grep -q '"/data"'
    # 从真实 Webapp 网络与凭据验证授权路径，探针 key 自带短过期时间。
    timeout 12 docker compose --env-file .release.env -f compose.production.yml exec -T -w /app/apps/webapp webapp node --input-type=module <<'JS'
import { createClient } from 'redis'
import { randomUUID } from 'node:crypto'
const client = createClient({ url: process.env.REDIS_URL, socket: { reconnectStrategy: false } })
client.on('error', () => {})
try {
    await client.connect()
    const key = 'runtime-event:v1:probe:' + randomUUID()
    const info = await client.info()
    if (!/^redis_version:7\.2\.16\r?$/m.test(info) || !/^maxmemory:134217728\r?$/m.test(info) ||
        !/^maxmemory_policy:noeviction\r?$/m.test(info) || !/^evicted_keys:0\r?$/m.test(info) ||
        !/^aof_enabled:0\r?$/m.test(info) || !/^maxclients:64\r?$/m.test(info)) throw Error()
    const [id, expires] = await client.multi().xAdd(key, '1-0', { probe: '1' }).pExpireAt(key, Date.now() + 30000).exec()
    if (id !== '1-0' || !expires || (await client.xRange(key, '-', '+')).length !== 1) throw Error()
    await client.unlink(key)
    const quotaPrefix = 'rate-limit:v1:probe:' + randomUUID()
    const quotaKeys = [quotaPrefix + ':ip', quotaPrefix + ':session', quotaPrefix + ':admission']
    const quotaScript = `
        for _, key in ipairs(KEYS) do
            local kind = redis.call('TYPE', key).ok
            if kind ~= 'none' then return 0 end
        end
        local time = redis.call('TIME')
        if tonumber(time[1]) * 1000 >= tonumber(ARGV[1]) then return 0 end
        if redis.call('GET', KEYS[1]) then return 0 end
        redis.call('MSET', KEYS[1], '1', KEYS[2], '1', KEYS[3], 'charged:' .. ARGV[2])
        for _, key in ipairs(KEYS) do redis.call('PEXPIREAT', key, ARGV[1]) end
        return 1
    `
    try {
        const admitted = await client.eval(quotaScript, { keys: quotaKeys, arguments: [String(Date.now() + 30000), randomUUID()] })
        if (admitted !== 1 || await client.get(quotaKeys[0]) !== '1' || await client.get(quotaKeys[1]) !== '1') throw Error()
    } finally {
        await client.unlink(quotaKeys)
    }
    for (const args of [
        ['XRANGE', 'outside:probe', '-', '+'],
        ['GET', 'outside:probe'],
        ['EVAL', "return redis.call('GET', KEYS[1])", '1', 'outside:probe'],
        ['CONFIG', 'GET', 'port'],
    ]) {
        try { await client.sendCommand(args); throw Error() }
        catch (error) { if (!error.message.startsWith('NOPERM')) throw error }
    }
} catch {
    console.error('Redis application authentication, configuration or ACL check failed.')
    process.exitCode = 1
} finally {
    if (client.isOpen) client.destroy()
}
JS
    ;;
*) echo 'Expected prepare, start or verify.' >&2; exit 2 ;;
esac
