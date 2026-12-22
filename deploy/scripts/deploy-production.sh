#!/usr/bin/env bash
# AI Mind 生产部署脚本
# 当前生产路线：GitHub Actions -> 腾讯云 TCR -> 腾讯云服务器 Docker Compose。
# 部署或验收失败时返回非零状态，保留现场。
# 不覆盖服务器生产 env、不修改 Nginx、不管理证书续期。

set -euo pipefail

DEPLOY_ROOT="${AI_MIND_DEPLOY_ROOT:-/srv/ai-mind}"
COMPOSE_FILE="${DEPLOY_ROOT}/compose.production.yml"
POSTGRES_ENV_FILE="${DEPLOY_ROOT}/env/postgres.production.env"
WEBAPP_ENV_FILE="${DEPLOY_ROOT}/env/webapp.production.env"
PAS_ENV_FILE="${DEPLOY_ROOT}/env/project-assistant-service.production.env"
RELEASE_ENV_FILE="${DEPLOY_ROOT}/.release.env"
export AI_MIND_DEPLOY_ROOT="$DEPLOY_ROOT"
REDIS_DIGEST="${AI_MIND_REDIS_DIGEST:-}"
RUSTFS_DIGEST="${AI_MIND_RUSTFS_DIGEST:-}"
TAG="${AI_MIND_IMAGE_TAG:-}"
# 让 Compose 使用本次生成的镜像清单。
unset AI_MIND_IMAGE_TAG AI_MIND_REDIS_IMAGE AI_MIND_RUSTFS_IMAGE AI_MIND_POSTGRES_IMAGE_TAG
TCR_NAMESPACE="${TCR_NAMESPACE:-}"
DESKTOP_CANDIDATE_VERSION="${AI_MIND_DESKTOP_CANDIDATE_VERSION:-}"

RED='\033[0;31m'
GREEN='\033[0;32m'
NC='\033[0m'

log() {
    echo -e "${GREEN}[deploy]${NC} $*"
}

fail() {
    echo -e "${RED}[deploy]${NC} $*" >&2
    exit 1
}

compose() {
    docker compose --env-file "$RELEASE_ENV_FILE" -f "$COMPOSE_FILE" "$@"
}

run_verify() {
    PROD_DOMAIN="${PROD_DOMAIN:-ai.hwyblog.cloud}" \
    AI_MIND_DESKTOP_CANDIDATE_VERSION="$DESKTOP_CANDIDATE_VERSION" \
    AI_MIND_DEPLOY_ROOT="$DEPLOY_ROOT" \
    bash "${DEPLOY_ROOT}/scripts/verify-production.sh"
}

read_required_token() {
    local env_file="$1"
    local token

    token="$(grep -E '^PROJECT_ASSISTANT_SERVICE_MCP_TOKEN=' "$env_file" | tail -1 | cut -d= -f2- || true)"
    token="${token%\"}"
    token="${token#\"}"

    if [ -z "$token" ]; then
        return 1
    fi

    printf '%s' "$token"
}

write_release_env() {
    cat > "$RELEASE_ENV_FILE" <<EOF
AI_MIND_POSTGRES_IMAGE=ccr.ccs.tencentyun.com/${TCR_NAMESPACE}/ai-mind-postgres-pgvector
AI_MIND_POSTGRES_IMAGE_TAG=${TAG}
AI_MIND_REDIS_IMAGE=ccr.ccs.tencentyun.com/${TCR_NAMESPACE}/ai-mind-redis@${REDIS_DIGEST}
AI_MIND_REDIS_VERSION=7.2.16-bookworm
AI_MIND_WEBAPP_IMAGE=ccr.ccs.tencentyun.com/${TCR_NAMESPACE}/ai-mind-webapp
AI_MIND_PROJECT_ASSISTANT_SERVICE_IMAGE=ccr.ccs.tencentyun.com/${TCR_NAMESPACE}/ai-mind-project-assistant-service
AI_MIND_IMAGE_TAG=${TAG}
EOF
    if [ -n "$RUSTFS_DIGEST" ]; then
        printf 'AI_MIND_RUSTFS_IMAGE=ccr.ccs.tencentyun.com/%s/ai-mind-rustfs@%s\n' "$TCR_NAMESPACE" "$RUSTFS_DIGEST" >> "$RELEASE_ENV_FILE"
    fi
    chmod 644 "$RELEASE_ENV_FILE"
}

[ -f "$COMPOSE_FILE" ] || fail "找不到 compose.production.yml：$COMPOSE_FILE"
[ -f "$POSTGRES_ENV_FILE" ] || fail "找不到生产 env：$POSTGRES_ENV_FILE"
[ -f "$WEBAPP_ENV_FILE" ] || fail "找不到生产 env：$WEBAPP_ENV_FILE"
[ -f "$PAS_ENV_FILE" ] || fail "找不到生产 env：$PAS_ENV_FILE"
[ -f "${DEPLOY_ROOT}/scripts/verify-production.sh" ] || fail "找不到 verify-production.sh"
[ -n "$TCR_NAMESPACE" ] || fail "缺少 TCR_NAMESPACE。"
[ -n "$TAG" ] || fail "缺少 AI_MIND_IMAGE_TAG，例如 sha-ef58cb8。"

[[ "$REDIS_DIGEST" =~ ^sha256:[a-f0-9]{64}$ ]] || fail "缺少 Release (TCR) 输出的 AI_MIND_REDIS_DIGEST。"
if [ -n "$RUSTFS_DIGEST" ] && [[ ! "$RUSTFS_DIGEST" =~ ^sha256:[a-f0-9]{64}$ ]]; then
    fail "AI_MIND_RUSTFS_DIGEST 格式不正确。"
fi
if ! printf '%s' "$TAG" | grep -Eq '^sha-[a-f0-9]{7,40}$'; then
    fail "AI_MIND_IMAGE_TAG 必须是 sha-<git-sha> 格式。"
fi

if ! printf '%s' "$DESKTOP_CANDIDATE_VERSION" | grep -Eq '^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?(\+[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$'; then
    fail "AI_MIND_DESKTOP_CANDIDATE_VERSION must be strict semver"
fi

WEBAPP_TOKEN="$(read_required_token "$WEBAPP_ENV_FILE")" || fail "webapp.production.env 缺少 PROJECT_ASSISTANT_SERVICE_MCP_TOKEN。"
PAS_TOKEN="$(read_required_token "$PAS_ENV_FILE")" || fail "project-assistant-service.production.env 缺少 PROJECT_ASSISTANT_SERVICE_MCP_TOKEN。"

if [ "$WEBAPP_TOKEN" != "$PAS_TOKEN" ]; then
    fail "webapp 与 PAS 的 PROJECT_ASSISTANT_SERVICE_MCP_TOKEN 不一致。"
fi

write_release_env
bash "$DEPLOY_ROOT/scripts/redis-production.sh" prepare
compose config --quiet
compose pull
bash "$DEPLOY_ROOT/scripts/redis-production.sh" start
bash "$DEPLOY_ROOT/scripts/rustfs-production.sh" start
if grep -Eq '^AI_MIND_ARTIFACT_S3_ENDPOINT=.+$' "$WEBAPP_ENV_FILE"; then
    export COMPOSE_PROFILES=artifacts
fi
compose up -d --wait --wait-timeout 120 postgres
compose run --rm --no-deps --entrypoint pnpm webapp --dir /app db:setup:deploy
compose up -d --remove-orphans --wait --wait-timeout 180
run_verify || fail "生产验收失败。"
bash "$DEPLOY_ROOT/scripts/rustfs-production.sh" schedule
log "部署成功：${TAG}"
