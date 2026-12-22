#!/usr/bin/env bash
set -euo pipefail

DEPLOY_ROOT="${AI_MIND_DEPLOY_ROOT:-/srv/ai-mind}"
RELEASE_ENV_FILE="$DEPLOY_ROOT/.release.env"
WEBAPP_ENV_FILE="$DEPLOY_ROOT/env/webapp.production.env"
RUSTFS_ENV_FILE="$DEPLOY_ROOT/env/rustfs.production.env"

compose() {
    docker compose --env-file "$RELEASE_ENV_FILE" -f "$DEPLOY_ROOT/compose.production.yml" "$@"
}

if ! grep -Eq '^AI_MIND_ARTIFACT_S3_ENDPOINT=.+$' "$WEBAPP_ENV_FILE"; then
    echo "RustFS artifact storage is disabled."
    exit 0
fi

if ! grep -Eq '^AI_MIND_RUSTFS_IMAGE=ccr\.ccs\.tencentyun\.com/[A-Za-z0-9_-]+/ai-mind-rustfs@sha256:[0-9a-f]{64}$' "$RELEASE_ENV_FILE"; then
    echo "RustFS requires its pinned TCR image in .release.env." >&2
    exit 1
fi

for key in RUSTFS_ACCESS_KEY RUSTFS_SECRET_KEY; do
    if ! grep -Eq "^${key}=.+$" "$RUSTFS_ENV_FILE" || grep -Eq "^${key}=replace-with" "$RUSTFS_ENV_FILE"; then
        echo "Configure the RustFS administrator credentials in rustfs.production.env." >&2
        exit 1
    fi
done

install_cleanup_schedule() {
    local existing cron_line
    command -v flock >/dev/null
    command -v crontab >/dev/null
    [[ "$DEPLOY_ROOT" != *"'"* && "$DEPLOY_ROOT" != *"%"* && "$DEPLOY_ROOT" != *$'\n'* ]]
    cron_line="15 * * * * flock -n '$DEPLOY_ROOT/.artifact-cleanup.lock' env AI_MIND_DEPLOY_ROOT='$DEPLOY_ROOT' bash '$DEPLOY_ROOT/scripts/rustfs-production.sh' cleanup # ai-mind-artifact-cleanup"
    if ! existing="$(LC_ALL=C crontab -l 2>&1)"; then
        if [[ "$existing" != "no crontab for "* ]]; then
            echo "Unable to read the deployment user's crontab." >&2
            return 1
        fi
        existing=""
    fi
    if printf '%s\n' "$existing" | grep -Fqx "$cron_line"; then
        return
    fi
    if printf '%s\n' "$existing" | grep -Fq '# ai-mind-artifact-cleanup'; then
        echo "An artifact cleanup entry exists with a different deploy path. Check the existing crontab." >&2
        return 1
    fi
    printf '%s\n%s\n' "$existing" "$cron_line" | crontab -
}

case "${1:-}" in
    start)
        compose up -d --wait --wait-timeout 120 rustfs
        ;;
    verify)
        compose --profile artifacts exec -T rustfs curl -fsS -o /dev/null http://127.0.0.1:9000/health/ready
        rustfs_id="$(compose --profile artifacts ps -q rustfs)"
        if [ -z "$rustfs_id" ]; then
            echo 'RustFS container is not running.' >&2
            exit 1
        fi
        # Compose 可能对未发布的端口输出 invalid IP:0，以容器实际绑定为准。
        published_ports="$(docker inspect --format '{{len .HostConfig.PortBindings}}' "$rustfs_id")"
        if [ "$published_ports" != '0' ]; then
            echo 'RustFS must not publish ports on the host.' >&2
            exit 1
        fi
        compose exec -T webapp node scripts/verify-generated-artifact-storage.mjs
        ;;
    schedule)
        install_cleanup_schedule
        ;;
    cleanup)
        compose exec -T webapp node --import tsx scripts/cleanup-generated-artifacts.ts
        ;;
    *)
        echo "Usage: rustfs-production.sh start|verify|schedule|cleanup" >&2
        exit 2
        ;;
esac
