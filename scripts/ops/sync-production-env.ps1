param(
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

if ([string]::IsNullOrWhiteSpace($SecretDir)) {
  throw "Set SecretsDir in .env.deploy.local.psd1, configure AI_MIND_PRODUCTION_SECRETS_DIR, or pass -SecretDir."
}

$files = @(
  @{
    Local = ".release.env"
    Remote = ".release.env"
    Mode = "640"
  },
  @{
    Local = "webapp.production.env"
    Remote = "env/webapp.production.env"
    Mode = "600"
  },
  @{
    Local = "project-assistant-service.production.env"
    Remote = "env/project-assistant-service.production.env"
    Mode = "600"
  },
  @{
    Local = "postgres.production.env"
    Remote = "env/postgres.production.env"
    Mode = "600"
  }
)

if (Test-Path -LiteralPath (Join-Path $SecretDir "rustfs.production.env") -PathType Leaf) {
  $files += @{ Local = "rustfs.production.env"; Remote = "env/rustfs.production.env"; Mode = "600" }
}

Write-Host "Checking local production env files..."

foreach ($file in $files) {
  $localPath = Join-Path $SecretDir $file.Local

  if (!(Test-Path -LiteralPath $localPath -PathType Leaf)) {
    throw "Missing local file: $localPath"
  }

  Write-Host "OK: $localPath"
}

Write-Host "Ensuring remote env directory exists..."

ssh -p $Port -i $Key "${User}@${ServerHost}" "mkdir -p '$RemoteRoot/env'"

if ($LASTEXITCODE -ne 0) {
  throw "Failed to ensure remote env directory."
}

foreach ($file in $files) {
  $localPath = Join-Path $SecretDir $file.Local
  $tmpPath = "/tmp/ai-mind-$($file.Local)"
  $remotePath = "$RemoteRoot/$($file.Remote)"
  $mode = $file.Mode

  Write-Host "Uploading $($file.Local) -> $remotePath"

  scp -P $Port -i $Key $localPath "${User}@${ServerHost}:${tmpPath}"

  if ($LASTEXITCODE -ne 0) {
    throw "Failed to upload $($file.Local)."
  }

  # 注意：这里故意用单行命令，避免 PowerShell CRLF 被远程 bash 识别成路径里的 \r
  $remoteCommand = "set -e; install -m $mode '$tmpPath' '$remotePath'; sed -i 's/\r`$//' '$remotePath'; rm -f '$tmpPath'; ls -l '$remotePath'"

  ssh -p $Port -i $Key "${User}@${ServerHost}" $remoteCommand

  if ($LASTEXITCODE -ne 0) {
    throw "Failed to install remote file: $remotePath"
  }
}

Write-Host "Production env sync completed."
