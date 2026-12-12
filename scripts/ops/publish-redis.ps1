param(
  [Parameter(Mandatory = $true)][string]$Repository,
  [Parameter(Mandatory = $true)][string]$Tag
)

$source = "redis:7.2.16-bookworm@sha256:0637954999d01b7c9ce9167db2da50656e2590d3b884f1c600c5f63bb6e6773c"
$target = "${Repository}:$Tag"

# Windows PowerShell 5.1 treats stderr from a cache miss as an error even with redirection.
$ErrorActionPreference = "Continue"
$platform = docker image inspect --platform linux/amd64 --format '{{.Os}}/{{.Architecture}}' $source 2>$null
$ErrorActionPreference = "Stop"
if ($LASTEXITCODE -eq 0 -and $platform -eq 'linux/amd64') {
  Write-Host "Using cached Redis 7.2.16-bookworm linux/amd64."
} else {
  docker pull --platform linux/amd64 $source | Out-Host
  if ($LASTEXITCODE -ne 0) { throw "Redis pull failed." }
}
$imageId = docker image inspect --format '{{.Id}}' $source
if ($LASTEXITCODE -ne 0 -or !$imageId) { throw "Redis image not found." }
docker tag $imageId $target
if ($LASTEXITCODE -ne 0) { throw "Redis tag failed." }
$result = docker push --platform linux/amd64 $target
if ($LASTEXITCODE -ne 0 -or ($result -join "`n") -cnotmatch 'digest: (sha256:[a-f0-9]{64})\b') {
  throw "Missing Redis digest from TCR push."
}
$digest = $Matches[1]
Write-Host "Redis 7.2.16-bookworm linux/amd64 published at $digest"
return "$Repository@$digest"
