# Production Deployment

## Summary

本文档是 AI Mind 当前生产部署的事实源。凡是修改 GitHub Actions、TCR 镜像、Docker Compose、生产 env、部署脚本、pgvector、数据库 setup 或 secrets 同步，都必须同步检查本文档。

当前生产路线：

```text
GitHub Actions
  -> Tencent Cloud TCR
  -> Tencent Cloud server
  -> Docker Compose
  -> host Nginx
  -> webapp
```

v0.6.3 的生产目标包含四个服务，尚未完成线上验收。

- `webapp`
- `project-assistant-service`
- `postgres`
- `redis`（普通聊天短期补流与每日次数限流）

v0.4.6 起，生产 `postgres` 必须使用 PostgreSQL 16 + `pgvector` 能力镜像。不能回退到普通 `postgres:16-bookworm`，否则 UserMemory semantic retrieval 的 `PostgresStore` vector setup 会失败。

## Source Of Truth

生产部署相关事实优先看这些文件：

- `.github/workflows/docker-release.yml`
- `.github/workflows/ci.yml`
- `deploy/compose.production.yml`
- `deploy/scripts/deploy-production.sh`
- `deploy/scripts/verify-production.sh`
- `deploy/postgres-pgvector.Dockerfile`
- `deploy/env/*.production.env.example`
- `scripts/ops/sync-production-env.ps1`
- `scripts/ops/deploy-production.ps1`
- `scripts/ops/release-production-local.ps1`

生产 secrets 由维护者存放在本机的仓库外目录。位置可由本机部署配置、`AI_MIND_PRODUCTION_SECRETS_DIR` 或 PowerShell 脚本的目录参数提供。

服务器真实 env 默认放在：

```text
/srv/ai-mind/env
```

GitHub Actions 不持有模型 API Key、MCP Token、数据库密码或 SSL 私钥。

## v0.6.2 Webapp Runtime Budget

每个 webapp Node.js 进程最多接纳 8 个 active General ReAct Run；第 9 个请求 fail-fast，不在进程内排队。单 Run 最多 9 个含 Tool 轮次、21 次逻辑 Tool Call、10 次 loop 模型调用和 1 次异常 constrained finalizer，hard deadline 为 270 秒（235 秒 loop + 30 秒 finalizer + 5 秒 terminal reserve）；Tool concurrency、retry 和 per-profile timeout 保持既有行为。数据库连接预算按 `instanceCount x 10` 计算，`@ai-mind/database` 的 PrismaPg pool 固定为 `max=10`、`connectionTimeoutMillis=5000`、`idleTimeoutMillis=30000`，请求结束不得 disconnect process singleton。

生产 webapp 如启用 Web Search/Extract，使用 server-only `AI_MIND_WEB_PROVIDER=tavily|zhipu` 静态选择，未设置时默认 Tavily。Tavily 使用 `TAVILY_API_KEY`；选择智谱时必须使用 `AI_MIND_ZHIPU_API_KEY` 且 `AI_MIND_ZHIPU_SEARCH_ENGINE=search_std`。所选 provider 的 key 缺失、selector/engine 非法时 Web Tool fail-closed，不得自动切到另一 provider。两类 key 与 provider config 均不得写入 `NEXT_PUBLIC_*`、浏览器、stream payload、Trace、Memory、snapshot 或日志；external smoke 分 provider 显式执行，普通测试使用 fake provider。

v0.6.2 的高德地图 MCP 使用固定托管 HTTPS endpoint 和 server-only `AI_MIND_AMAP_MCP_KEY`。Key 缺失时九项地图 Tool 都不绑定给模型；不得用任意可配置 URL 或动态 `tools/list` 扩展权限。用户和模型的业务参数都在 Provider 前经历 schema、GCJ-02/范围和 remote-readonly outbound-secret 检查；Key、带 Key URL 与原始 MCP payload/error 不得写入 public StreamEvent、Trace、日志、Memory 或 snapshot。完整地址、坐标、路线详情与 POI 原始字段由地图 Tool 在写入 public StreamEvent/Trace 前排除，其他存储继续遵循现有通用 Tool 策略。`amap-maps` 在每个 webapp 进程内以三条一批、整批 settled 后冷却 800ms 的队列控制短时调用节奏；这不替代多个实例共用 Key 时的账号级 QPS/配额治理。800ms 是比已通过的 500ms 外部 smoke 更保守的配置。轮换 Key 后重启 webapp。现有每 Run Tool 预算不能代表高德账号级总量控制，账号权限、配额、QPS、计费和服务条款由上线负责人在公开部署前核实。

## Repository And Server Path Mapping

仓库里的部署资产位于：

```text
deploy/
```

服务器上的部署根目录是：

```text
/srv/ai-mind
```

同步部署资产时，应把仓库 `deploy/` 目录下的内容同步到服务器 `/srv/ai-mind`。因此路径映射是：

```text
repo deploy/compose.production.yml          -> server /srv/ai-mind/compose.production.yml
repo deploy/redis/redis.conf               -> server /srv/ai-mind/redis/redis.conf
repo deploy/scripts/redis-production.sh    -> server /srv/ai-mind/scripts/redis-production.sh
repo deploy/scripts/deploy-production.sh    -> server /srv/ai-mind/scripts/deploy-production.sh
repo deploy/scripts/verify-production.sh    -> server /srv/ai-mind/scripts/verify-production.sh
repo deploy/env/*.production.env.example    -> server /srv/ai-mind/env/*.production.env.example
```

服务器执行部署命令时使用服务器路径，不是仓库路径。

## v0.6.3 Redis 与首次升级

- 开发用 `compose.dev.yml`，完整镜像验收用 `compose.local.yml`，生产只用 `compose.production.yml`。三者共用 `redis/redis.conf`。只同步上面列出的生产资产，不上传开发 ACL，不用目录镜像删除服务器文件。
- 在仓库外的 `webapp.production.env` 设置唯一一行 `REDIS_URL=redis://ai-mind-webapp:<64位小写十六进制随机密码>@redis:6379/0`，实际值不加引号。生产脚本在服务器创建独立的 `env/redis-health.secret` 和只含密码散列的 `redis/users.production.acl`。健康账号仅能 PING，应用账号限于指定命令以及 `runtime-event:v1:*`、`rate-limit:v1:*`。不要上传生成文件、打印完整 Compose 配置或在命令参数中传入密码。
- Redis 只连接与 Webapp 共用的 `internal` 网络，不映射端口。容器限额 256 MiB，Redis 限额 128 MiB、noeviction、关闭 RDB/AOF，`/data` 为 tmpfs。重建后补流数据丢失，完整回答由 PostgreSQL 保存。运行时 Webapp 不依赖 Redis 健康，发布须通过 Redis 健康、内存、内网及应用权限检查。
- 两条发布路径都通过 `scripts/ops/publish-redis.ps1` 按锁定的 Redis 7.2.16-bookworm 索引摘要检查本地 linux/amd64 镜像。命中时直接复用，缺失或无法确认平台时先拉取，再推送至 TCR。发布端需支持 `docker push --platform`，服务器 Compose 需支持 `up --wait`。使用 TCR 返回的摘要，保留上游镜像许可。应用 tag 不决定 Redis 镜像。
- 首次升级前先完成 PostgreSQL 备份和恢复验证。用隔离环境演练两条路径、Redis 断开时的实时回答和恢复后的新会话补流。

## v0.6.4 Redis 每日次数限流

普通聊天和 Tasklist 继续共用 `shared` 计数，图片入口和 `generate_image` 共用 `image` 计数，配额值及现有环境变量沿用。窗口在北京时间 00:00 切换，三类 Key 使用相同绝对过期时间。Redis 重启会清空配额。

限流使用现有连接的 250ms 建连和 100ms 命令预算。开启限流时，新扣减必须得到明确成功结果，Redis 不可用、超时或 OOM 返回 503，聊天中的生图申请返回安全不可用结果。已有受理和读取继续执行，普通聊天补流仍可降级为实时投递。显式配置 `AI_MIND_RATE_LIMIT_ENABLED=off` 时跳过扣减。

两条正式发布链路继续调用 `redis-production.sh prepare/start/verify`。应用 ACL 新增 `rate-limit:v1:*` 以及 `EVAL`、`TYPE`、`GET`、`MSET`、`TIME`，复用 `PEXPIREAT`，保留既有 Stream 权限。`verify` 使用短期探针执行脚本写入、双计数读取和过期设置，并验证外部 Key（含 Lua 访问）及管理命令被拒绝。ACL 变化触发现有 Redis 重建流程，升级时计数及短期补流数据会丢失。

## v0.6.5 RustFS 资料空间

- 两条发布路径将固定摘要的 RustFS 1.1.0 镜像发布到 TCR。GitHub Actions 输出 `AI_MIND_RUSTFS_DIGEST`，本地 PowerShell 发布写入 `.release.env` 的 `AI_MIND_RUSTFS_IMAGE`。配置 Webapp 的 `AI_MIND_ARTIFACT_S3_ENDPOINT=http://rustfs:9000` 时启用资料存储。RustFS 只接入 `artifacts` 内网，9000 和 9001 均无需宿主机端口。
- RustFS 管理凭据写在服务器 `env/rustfs.production.env`，部署脚本使用 Docker 持久卷存储对象。Webapp 环境中设置独立应用凭据、`AI_MIND_ARTIFACT_S3_BUCKET=ai-mind-generated-artifacts` 和同一 Region。应用策略参照 `deploy/rustfs/generated-artifacts.policy.json`，范围为该桶及 `generated/`。凭据样例见 `deploy/env/`。
- 首次启用前，在生产 Compose 的私有网络启动 `rustfs` 并配置该私有桶、应用用户及其策略。用容器自带的 `rc` 配置桶生命周期，将 `generated/` 的当前对象设置为 7 天到期，桶采用默认不启用版本控制的设置。升级时使用 `rc bucket lifecycle rule list` 核对现有规则。首次引入需先完成存储配置，再打开 Webapp 的 endpoint 配置。RustFS CLI 指令见 [官方文档](https://docs.rustfs.com/en/operations/rc)。
- 两条发布路径在启用时执行健康检查、测试应用凭据的读写删除，并为部署帐号安装每小时的幂等清理调度。生产宿主机需运行 cron，部署帐号能使用 `crontab`、`flock` 与 Docker。调度复用 Webapp 容器及其配置。停用时移除应用 endpoint 后重新部署，清理命令会跳过停用的配置。
- 应用在固定 168 小时截止时关闭访问，后台回收可能稍后发生。演练在隔离环境恢复数据库和对象备份，保持资料元数据的原截止时间。上线前确认清理计划有执行记录，且跨会话和过期读取均被拒绝。

## Current Topology

公网入口：

```text
Browser
  -> HTTPS
  -> host Nginx
  -> 127.0.0.1:3000
  -> webapp container
```

容器内访问：

```text
webapp
  -> http://project-assistant-service:8788/mcp
  -> project-assistant-service

webapp
  -> postgres:5432
  -> PostgreSQL 16 + pgvector

webapp
  -> redis:6379 (internal replay network)
```

`project-assistant-service` 不映射宿主机端口，只在 Docker 内网暴露 `8788/tcp`。`postgres` 不映射宿主机 `5432`，只在 Docker 内网暴露 `5432/tcp`。`webapp` 只绑定 `127.0.0.1:3000->3000`。

## Recommended Release Flow

当前推荐主流程是：

1. 提交代码。
2. 通过 `v*.*.*` tag 或 workflow dispatch 触发 `Release (TCR)`。
3. GitHub Actions 发布三个自建镜像及 Redis 镜像，记录摘要。
4. 同步上面列出的生产部署资产和共享 Redis 配置。
5. 同步生产 env 到服务器 `/srv/ai-mind/env`。
6. 在服务器执行 `/srv/ai-mind/scripts/deploy-production.sh`。
7. 运行 `verify-production.sh` 生产验收。
8. 做 UserMemory semantic retrieval 人工 smoke。

GitHub Actions 需要推送同一个 commit sha 对应的四个镜像：

```text
ai-mind-postgres-pgvector:sha-xxxxxxx
ai-mind-redis:sha-xxxxxxx  # 部署时使用对应 TCR digest
ai-mind-webapp:sha-xxxxxxx
ai-mind-project-assistant-service:sha-xxxxxxx
```

`production` tag 可以保留用于人工查看、旧 metadata 兼容和本地手动部署路径。GitHub Actions 正式 release 推荐使用 `sha-xxxxxxx` 作为不可变发布 tag；本地 PowerShell 手动部署路径可以继续使用 `production` tag。Redis 始终按 TCR digest 部署。

## GitHub Actions Build Contract

`.github/workflows/docker-release.yml` 负责构建并推送生产镜像，不负责 SSH 部署。

Release workflow 必须满足：

- 登录 `ccr.ccs.tencentyun.com`。
- 使用 `TCR_USERNAME`、`TCR_PASSWORD`、`TCR_NAMESPACE`。
- 为 `webapp` 推送 `ai-mind-webapp:sha-xxxxxxx`。
- 为 `project-assistant-service` 推送 `ai-mind-project-assistant-service:sha-xxxxxxx`。
- 为 Postgres 推送 `ai-mind-postgres-pgvector:sha-xxxxxxx`。
- 将锁定的 Redis 镜像推送到 `ai-mind-redis:sha-xxxxxxx`，从发布摘要取 `AI_MIND_REDIS_DIGEST`。
- 可以同时推送 `production` tag，但不能只推送 `production` tag。

`.github/workflows/ci.yml` 必须在 Docker build checks 中构建 `deploy/postgres-pgvector.Dockerfile`，避免 release 才首次发现 pgvector 镜像构建问题。

普通 `lint`、`typecheck`、`test:stable`、`build` 检查通过根目录 Turborepo task graph 执行；`test:integration` 在 stable validation 成功后单独进入有状态通道。Prisma generate、migration 和 runtime checkpoint setup 继续在 graph 之前显式、有序执行，不得从 task cache 恢复数据库状态。

## Server Deploy Command

服务器上执行：

```bash
cd /srv/ai-mind

export TCR_NAMESPACE='<your-tcr-namespace>'
export AI_MIND_IMAGE_TAG=sha-xxxxxxx
export AI_MIND_REDIS_DIGEST='sha256:<本次发布摘要中的64位十六进制值>'
export AI_MIND_DESKTOP_CANDIDATE_VERSION='<桌面候选版本号>'
export PROD_DOMAIN=ai.hwyblog.cloud

bash scripts/deploy-production.sh
```

`deploy-production.sh` 当前职责：

- 校验生产 compose、env 和 verify 脚本存在。
- 校验 `TCR_NAMESPACE` 和 `AI_MIND_IMAGE_TAG`。
- 生成新的 `.release.env`。
- 执行 `docker compose config --quiet`。
- 拉取四个镜像，先确认 Redis 正常。
- 启动 pgvector Postgres。
- 执行 `pnpm --dir /app db:setup:deploy`。
- 启动 `webapp` 和 `project-assistant-service`。
- 等待四个容器 healthy。
- 执行 `verify-production.sh`。
- 部署或验收失败时以非零状态退出，保留现场供排查。

`db:setup:deploy` 包含：

```text
Prisma migrate deploy
Tasklist checkpoint setup
chat memory setup
UserMemory PostgresStore setup
```

因此 v0.4.6 生产部署不需要手工单独执行 `db:user-memory:setup`。

## Release Metadata

GitHub Actions 正式 release 路径中，服务器 `.release.env` 由 `deploy-production.sh` 生成，不建议手工维护。

本地 PowerShell 手动部署路径中，`scripts/ops/release-production-local.ps1` 会在本地生产 secrets 目录生成 `.release.env`，并通过 `scripts/ops/sync-production-env.ps1` 上传到服务器。该路径继续使用 `production` tag，但 `.release.env` 必须包含 PostgreSQL、Redis、Webapp 和 Project Assistant Service 四个镜像。

当前 `.release.env` 形态：

```env
AI_MIND_POSTGRES_IMAGE=ccr.ccs.tencentyun.com/<namespace>/ai-mind-postgres-pgvector
AI_MIND_POSTGRES_IMAGE_TAG=sha-xxxxxxx
AI_MIND_REDIS_IMAGE=ccr.ccs.tencentyun.com/<namespace>/ai-mind-redis@sha256:<TCR-digest>
AI_MIND_REDIS_VERSION=7.2.16-bookworm
AI_MIND_WEBAPP_IMAGE=ccr.ccs.tencentyun.com/<namespace>/ai-mind-webapp
AI_MIND_PROJECT_ASSISTANT_SERVICE_IMAGE=ccr.ccs.tencentyun.com/<namespace>/ai-mind-project-assistant-service
AI_MIND_IMAGE_TAG=sha-xxxxxxx
```

两条路径均以当前镜像清单部署。失败后已启动的服务和已执行的数据库迁移不会自动撤销。

## Production Env Contract

`webapp.production.env` 必须包含：

```env
DATABASE_URL=postgresql://ai_mind:<password>@postgres:5432/ai_mind
REDIS_URL=redis://ai-mind-webapp:<64-lowercase-hex-chars>@redis:6379/0
AI_MIND_AGENT_RUN_SESSION_SECRET=<server-secret>
AI_MIND_GRAPH_CHECKPOINT=postgres
AI_MIND_CHAT_MEMORY_CHECKPOINT=postgres

AI_MIND_DOUBAO_API_KEY=<server-secret>
AI_MIND_DOUBAO_BASE_URL=https://ark.cn-beijing.volces.com/api/plan/v3
AI_MIND_USER_MEMORY_EMBEDDING_DIMENSIONS=1024

PROJECT_ASSISTANT_SERVICE_MCP_BASE_URL=http://project-assistant-service:8788/mcp
PROJECT_ASSISTANT_SERVICE_MCP_TOKEN=<same-token-as-pas>
```

`project-assistant-service.production.env` 必须包含与 webapp 相同的 `PROJECT_ASSISTANT_SERVICE_MCP_TOKEN`。

`postgres.production.env` 不因为 pgvector 改动而修改数据库名、用户名或密码。pgvector 是镜像能力，不是 env 配置。

## Secrets Sync

本机生产 secrets 目录用于：

- 保存本地生产 env 文件。
- 保存 TCR 登录配置。
- 供 `scripts/ops/sync-production-env.ps1` 上传到服务器。

限制：

- 不进入 git。
- 不写入真实 secret 到 docs、README、specs、logs 或 assistant 输出。
- 默认只允许检查文件名、更新时间、是否存在。
- 需要读取真实值时，必须由用户明确要求。

## Two Deployment Flows

后续如果没有用户明确批准，生产部署只允许在下面两条正式链路内修改和演进，不能脱离现有事实单独新开第三条部署路线，也不能通过破坏性改造把其中一条链路静默废掉。

### Recommended Flow

推荐主流程：

```text
GitHub Actions Release (TCR)
  -> TCR sha images
  -> server /srv/ai-mind/scripts/deploy-production.sh
```

这是 v0.4.6 后的正式发布路径，已覆盖三个自建镜像、sha tag、pgvector Postgres、UserMemory Store setup 和 `verify-production.sh`。

### Local PowerShell Ops Flow

仓库仍保留：

```text
scripts/ops/release-production-local.ps1
scripts/ops/deploy-production.ps1
scripts/ops/sync-production-env.ps1
```

首次配置时，在仓库根目录创建 `.env.deploy.local.psd1`，填写部署连接信息和目录路径。Git 与 Docker 构建上下文会忽略这个文件。发布脚本会自动读取其中的数据。真实 env 文件与 SSH 私钥存放在仓库外。

```powershell
@{
    ServerHost = '<ssh-host>'
    User       = '<ssh-user>'
    Key        = '<absolute-path-to-ssh-key>'
    SecretsDir = '<absolute-path-to-secrets-directory>'
}
```

从仓库根目录运行原来的发布命令即可。

```powershell
./scripts/ops/release-production-local.ps1 -Deploy -SyncEnv
```

配置优先级从高到低为显式参数、环境变量、本机配置文件。环境变量依次对应 `AI_MIND_DEPLOY_HOST`、`AI_MIND_DEPLOY_USER`、`AI_MIND_DEPLOY_SSH_KEY` 和 `AI_MIND_PRODUCTION_SECRETS_DIR`。直接部署或同步时可传 `-ServerHost`、`-User`、`-Key` 和 `-SecretDir`。一键发布可传 `-SecretsDir`，同步时会使用同一个目录。只构建并推送镜像时仅需要本机 secrets 目录及 TCR 配置。

当前状态：

- `scripts/ops/release-production-local.ps1 -Deploy -SyncEnv` 是允许的本地手动部署路径。
- 本地手动部署路径继续使用 `production` tag，保持 v0.4.5 之前的使用习惯。
- `scripts/ops/release-production-local.ps1` 必须构建并推送 `ai-mind-postgres-pgvector:production`、`ai-mind-webapp:production` 和 `ai-mind-project-assistant-service:production` 三个镜像，另推送 Redis 并记录目标摘要。
- `scripts/ops/release-production-local.ps1` 会写入本地生产 secrets 目录下的 `.release.env`，内容必须包含四个镜像的 release metadata。
- `scripts/ops/deploy-production.ps1` 在远程部署前必须同步最新 `deploy/` 资产到 `/srv/ai-mind`，避免服务器继续使用旧 compose 或旧 verify 脚本。
- `scripts/ops/sync-production-env.ps1` 继续作为生产 env 同步工具。

本地手动部署路径适合单人维护、快速生产更新和保留旧操作习惯。它不提供 `sha-xxxxxxx` 不可变发布的追溯能力；需要严格 release 可追溯时，使用 GitHub Actions 正式 release 路径。

## Deployment Evolution Boundary

后续部署相关修改必须遵守：

- 只能修改和增强现有两条正式链路：
    - GitHub Actions Release (TCR) 路径
    - Local PowerShell Ops 路径
- 不能在未获明确批准时新增第三条正式部署链路。
- 不能因为某次版本功能改动，绕开现有 `deploy/`、`scripts/ops/`、GitHub Actions、TCR、server deploy 这些既有事实源，另外拼出一套临时发布方案。
- 不能在没有明确说明的情况下，对其中任一正式链路做破坏性改造，导致旧的正式操作方式失效。
- 如果必须引入新步骤，应优先作为这两条链路中的最小增量变更，而不是重做整条流程。

## Verification

部署后至少检查：

```bash
docker compose --env-file .release.env -f compose.production.yml ps
```

必须看到：

```text
postgres healthy
redis healthy
webapp healthy
project-assistant-service healthy
```

确认 pgvector extension：

```bash
docker compose --env-file .release.env -f compose.production.yml exec postgres \
  psql -U ai_mind -d ai_mind -c "SELECT extname FROM pg_extension WHERE extname = 'vector';"
```

UserMemory semantic retrieval smoke：

```text
Conversation A: 请记住我喜欢吃桃子，不喜欢吃香菜
Conversation B: 我喜欢吃什么
```

预期：

- B 能回答“喜欢吃桃子”。
- B 不应推荐香菜。
- webapp 日志不应持续出现 `put-failed` 或 `retrieve-failed`。

## v0.5.0 Desktop Server-First Gate

Electron desktop public beta is not a third production deployment flow. The webapp
changes required by the desktop host are deployed only through one of the two existing
server flows above. Before a public Beta release is created, the
same candidate commit must pass the following production verification against the fixed
origin:

```text
AI_MIND_DESKTOP_CANDIDATE_VERSION=<strict-semver> \
  /srv/ai-mind/scripts/verify-production.sh
```

The script checks the desktop compatibility response, `Cache-Control: no-store`, the
absence of `Set-Cookie`, and the CSP/security headers for `/` and `/instant-mind`,
including nonce-restricted scripts and the scoped `style-src-attr` layout exception. It
also verifies that PostgreSQL `5432` and project-assistant-service `8788` have no host
port mapping; only output matching a real `host:port` binding counts as a mapping, so a
Compose diagnostic such as `invalid IP:0` is never misread as one. The candidate version is a
release-verification input only. It is not a desktop runtime Origin override and must not
be stored in a distributed artifact.

Only after that server-first gate passes may the same commit produce a Windows x64 and
macOS arm64 unsigned public Beta installer/DMG, platform-specific `desktop-release.json`
files, and SHA-256 files for a GitHub Pre-release. CI may run non-distributable
`make:windows` package checks earlier, but must not generate, upload, or label public
release assets.

If a server rollback removes the compatibility API or document security headers, suspend
distribution of every affected GitHub Pre-release before the rollback. Installed clients
remain fail-closed in local recovery; do not add an HTTP fallback, alternate Origin, or
remote upgrade URL.

## Change Rules

修改以下任意内容时，必须同步检查本文档：

- `.github/workflows/*`
- `deploy/compose.production.yml`
- `deploy/scripts/*`
- `deploy/env/*.example`
- `deploy/*Dockerfile`
- `scripts/ops/*`
- `package.json` 中的 `db:*` setup 脚本
- 生产 env 新增、删除或语义变化
- 数据库、checkpoint、UserMemory Store 或 pgvector 能力变化

部署改动必须成组检查：

- 改镜像 tag 策略时，检查 `docker-release.yml`、`deploy-production.sh` 和 `.release.env` contract。
- 改生产 Compose 时，检查 `verify-production.sh`。
- 改 env requirement 时，检查 `deploy/env/*.example`、本地 secrets sync 脚本和本文档。
- 改数据库 setup 时，检查 `db:setup:deploy`、CI Postgres service、生产 Postgres 镜像和 release note。
