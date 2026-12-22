param(
  [switch]$SyncEnv,
  [string]$RedisImage = "",
  [string]$RustfsImage = "",
  [string]$ServerHost = $env:AI_MIND_DEPLOY_HOST,
  [string]$User = $env:AI_MIND_DEPLOY_USER,
  [int]$Port = 22,
  [string]$Key = $env:AI_MIND_DEPLOY_SSH_KEY,
  [string]$SecretDir = $env:AI_MIND_PRODUCTION_SECRETS_DIR,
  [string]$RemoteRoot = "/srv/ai-mind"
)

$ErrorActionPreference = "Stop"

$localSettings = & "$PSScriptRoot/read-local-deploy-settings.ps1"
if (!$PSBoundParameters.ContainsKey("ServerHost") -and [string]::IsNullOrWhiteSpace($ServerHost)) {
  $ServerHost = $localSettings["ServerHost"]
}
if (!$PSBoundParameters.ContainsKey("User") -and [string]::IsNullOrWhiteSpace($User)) {
  $User = $localSettings["User"]
}
if (!$PSBoundParameters.ContainsKey("Key") -and [string]::IsNullOrWhiteSpace($Key)) {
  $Key = $localSettings["Key"]
}
if (!$PSBoundParameters.ContainsKey("SecretDir") -and [string]::IsNullOrWhiteSpace($SecretDir)) {
  $SecretDir = $localSettings["SecretsDir"]
}

if ([string]::IsNullOrWhiteSpace($ServerHost) -or [string]::IsNullOrWhiteSpace($User) -or [string]::IsNullOrWhiteSpace($Key)) {
  throw "Set ServerHost, User and Key in .env.deploy.local.psd1, configure AI_MIND_DEPLOY_HOST, AI_MIND_DEPLOY_USER and AI_MIND_DEPLOY_SSH_KEY, or pass -ServerHost, -User and -Key."
}

if (!(Test-Path -LiteralPath $Key -PathType Leaf)) {
  throw "The configured SSH key file does not exist."
}

if ($SyncEnv -and [string]::IsNullOrWhiteSpace($SecretDir)) {
  throw "Set SecretsDir in .env.deploy.local.psd1, configure AI_MIND_PRODUCTION_SECRETS_DIR, or pass -SecretDir when using -SyncEnv."
}

function Install-RemoteFile {
  param(
    [Parameter(Mandatory = $true)][string]$LocalPath,
    [Parameter(Mandatory = $true)][string]$RemotePath,
    [Parameter(Mandatory = $true)][string]$Mode
  )

  if (!(Test-Path -LiteralPath $LocalPath -PathType Leaf)) {
    throw "Missing deploy asset: $LocalPath"
  }

  $tmpName = [System.IO.Path]::GetFileName($RemotePath)
  $tmpPath = "/tmp/ai-mind-deploy-$tmpName"

  Write-Host "Uploading deploy asset $LocalPath -> $RemotePath"

  scp -P $Port -i $Key $LocalPath "${User}@${ServerHost}:${tmpPath}"

  if ($LASTEXITCODE -ne 0) {
    throw "Failed to upload deploy asset: $LocalPath"
  }

  $remoteCommand = "set -e; install -m $Mode '$tmpPath' '$RemotePath'; sed -i 's/\r`$//' '$RemotePath'; rm -f '$tmpPath'; ls -l '$RemotePath'"

  ssh -p $Port -i $Key "${User}@${ServerHost}" $remoteCommand

  if ($LASTEXITCODE -ne 0) {
    throw "Failed to install deploy asset: $RemotePath"
  }
}

function Sync-DeployAssets {
  $repoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path

  Write-Host "Syncing deploy assets..."

  ssh -p $Port -i $Key "${User}@${ServerHost}" "mkdir -p '$RemoteRoot/scripts' '$RemoteRoot/env' '$RemoteRoot/redis'"

  if ($LASTEXITCODE -ne 0) {
    throw "Failed to ensure remote deploy directories."
  }

  Install-RemoteFile -LocalPath (Join-Path $repoRoot "deploy\scripts\redis-production.sh") -RemotePath "$RemoteRoot/scripts/redis-production.sh" -Mode "755"
  Install-RemoteFile -LocalPath (Join-Path $repoRoot "deploy\scripts\rustfs-production.sh") -RemotePath "$RemoteRoot/scripts/rustfs-production.sh" -Mode "755"
  Install-RemoteFile -LocalPath (Join-Path $repoRoot "deploy\redis\redis.conf") -RemotePath "$RemoteRoot/redis/redis.conf" -Mode "644"

  Install-RemoteFile `
    -LocalPath (Join-Path $repoRoot "deploy\compose.production.yml") `
    -RemotePath "$RemoteRoot/compose.production.yml" `
    -Mode "644"

  Install-RemoteFile `
    -LocalPath (Join-Path $repoRoot "deploy\scripts\deploy-production.sh") `
    -RemotePath "$RemoteRoot/scripts/deploy-production.sh" `
    -Mode "755"

  Install-RemoteFile `
    -LocalPath (Join-Path $repoRoot "deploy\scripts\verify-production.sh") `
    -RemotePath "$RemoteRoot/scripts/verify-production.sh" `
    -Mode "755"
}

if ($RedisImage -and $RedisImage -cnotmatch '^ccr\.ccs\.tencentyun\.com/[a-zA-Z0-9_-]+/ai-mind-redis@sha256:[0-9a-f]{64}$') {
  throw "Invalid TCR Redis digest reference."
}
if ($RustfsImage -and $RustfsImage -cnotmatch '^ccr\.ccs\.tencentyun\.com/[a-zA-Z0-9_-]+/ai-mind-rustfs@sha256:[0-9a-f]{64}$') {
  throw "Invalid TCR RustFS digest reference."
}
Sync-DeployAssets
if ($SyncEnv) {
  Write-Host "SyncEnv enabled. Syncing production env files..."
  & "$PSScriptRoot\sync-production-env.ps1" -ServerHost $ServerHost -User $User -Port $Port -Key $Key -SecretDir $SecretDir -RemoteRoot $RemoteRoot
}

Write-Host "Starting remote production deployment..."

$remoteCommand = @'
set -euo pipefail

cd '__REMOTE_ROOT__'
export AI_MIND_DEPLOY_ROOT="$PWD"
unset AI_MIND_REDIS_IMAGE AI_MIND_RUSTFS_IMAGE AI_MIND_IMAGE_TAG AI_MIND_POSTGRES_IMAGE_TAG

if [ -n '__REDIS_IMAGE__' ]; then
  test -f .release.env
  sed -i '/^AI_MIND_REDIS_IMAGE=/d; /^AI_MIND_REDIS_VERSION=/d' .release.env
  printf '\nAI_MIND_REDIS_IMAGE=%s\nAI_MIND_REDIS_VERSION=7.2.16-bookworm\n' '__REDIS_IMAGE__' >> .release.env
fi
if [ -n '__RUSTFS_IMAGE__' ]; then
  test -f .release.env
  sed -i '/^AI_MIND_RUSTFS_IMAGE=/d' .release.env
  printf '\nAI_MIND_RUSTFS_IMAGE=%s\n' '__RUSTFS_IMAGE__' >> .release.env
fi
bash scripts/redis-production.sh prepare

compose() {
  docker compose --env-file .release.env -f compose.production.yml "$@"
}

print_compose_status() {
  echo 'Container status:'
  compose ps
}

print_recent_logs() {
  local service="$1"
  echo "Recent logs for ${service}:"
  compose logs --tail=120 "$service" || true
}

print_database_target() {
  echo 'Database target used by webapp:'
  compose run --rm --no-deps --entrypoint node webapp -e "const value=process.env.DATABASE_URL||'';if(!value){console.log('DATABASE_URL is not set');process.exit(0)}try{const url=new URL(value);console.log(url.username+'@'+url.hostname+':'+(url.port||'5432')+url.pathname)}catch{console.log('DATABASE_URL is set but could not be parsed')}" < /dev/null || true
}

echo 'Pulling production images...'
compose config --quiet
compose pull
bash scripts/redis-production.sh start </dev/null
bash scripts/rustfs-production.sh start </dev/null

echo 'Starting local PostgreSQL...'
if ! compose up -d --wait --wait-timeout 120 postgres; then
  echo 'postgres did not become healthy in 120 seconds.'
  print_recent_logs postgres
  exit 1
fi

echo 'Running database setup...'
print_database_target
# The remote script is sent through ssh "bash -s"; detach compose run from stdin
# so the one-shot container cannot consume the remaining deployment script.
docker rm -f ai-mind-db-setup >/dev/null 2>&1 || true
if ! compose run --name ai-mind-db-setup --no-deps --entrypoint pnpm webapp --dir /app db:setup:deploy < /dev/null; then
  echo 'database setup failed.'
  echo 'Recent logs for database setup container:'
  docker logs ai-mind-db-setup || true
  docker rm -f ai-mind-db-setup >/dev/null 2>&1 || true
  print_recent_logs postgres
  echo 'Hint: if an existing PostgreSQL volume was initialized with another POSTGRES_USER, changing env files will not create the new database role.'
  exit 1
fi
docker rm -f ai-mind-db-setup >/dev/null 2>&1 || true
echo 'Database setup completed.'

echo 'Recreating application containers...'
if ! compose up -d --wait --wait-timeout 180 --force-recreate project-assistant-service webapp; then
  echo 'application container recreate failed.'
  print_compose_status
  print_recent_logs webapp
  print_recent_logs project-assistant-service
  exit 1
fi

print_compose_status

echo 'Waiting for local webapp to become ready...'

if ! timeout 120 bash -c 'until curl -fsSI --max-time 5 http://127.0.0.1:3000 >/tmp/ai-mind-webapp.headers; do echo "waiting webapp..."; sleep 3; done'; then
  echo 'webapp did not become ready in 120 seconds.'
  print_compose_status
  print_recent_logs webapp
  print_recent_logs project-assistant-service
  exit 1
fi

cat /tmp/ai-mind-webapp.headers

echo 'Checking HTTPS domain...'
curl -I --max-time 20 https://ai.hwyblog.cloud

echo 'Checking public MCP boundary, expected 404...'
curl -I --max-time 20 https://ai.hwyblog.cloud/mcp || true

bash scripts/redis-production.sh verify
bash scripts/rustfs-production.sh verify
bash scripts/rustfs-production.sh schedule

echo 'Production deployment completed.'
'@

$remoteCommand = $remoteCommand.Replace("__REMOTE_ROOT__", $RemoteRoot)
$remoteCommand = $remoteCommand.Replace("__REDIS_IMAGE__", $RedisImage)
$remoteCommand = $remoteCommand.Replace("__RUSTFS_IMAGE__", $RustfsImage)
$remoteCommand = $remoteCommand -replace "`r`n", "`n"

$remoteCommand | ssh -p $Port -i $Key "${User}@${ServerHost}" "bash -s"

if ($LASTEXITCODE -ne 0) {
  throw "Remote production deployment failed."
}
