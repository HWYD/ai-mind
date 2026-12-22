param(
  [Parameter(Mandatory = $true)][string]$Repository,
  [Parameter(Mandatory = $true)][string]$Tag,
  [Parameter(Mandatory = $true)][string]$Source,
  [Parameter(Mandatory = $true)][string]$ImageLabel
)

$target = "${Repository}:$Tag"

# Windows PowerShell 5.1 treats stderr from a cache miss as an error even with redirection.
$ErrorActionPreference = "Continue"
$platform = docker image inspect --platform linux/amd64 --format '{{.Os}}/{{.Architecture}}' $Source 2>$null
$ErrorActionPreference = "Stop"
if ($LASTEXITCODE -eq 0 -and $platform -eq 'linux/amd64') {
  Write-Host "Using cached $ImageLabel linux/amd64."
} else {
  docker pull --platform linux/amd64 $Source | Out-Host
  if ($LASTEXITCODE -ne 0) { throw "$ImageLabel pull failed." }
}
$imageId = docker image inspect --format '{{.Id}}' $Source
if ($LASTEXITCODE -ne 0 -or !$imageId) { throw "$ImageLabel image not found." }
docker tag $imageId $target
if ($LASTEXITCODE -ne 0) { throw "$ImageLabel tag failed." }
$result = docker push --platform linux/amd64 $target
if ($LASTEXITCODE -ne 0 -or ($result -join "`n") -cnotmatch 'digest: (sha256:[a-f0-9]{64})\b') {
  throw "Missing $ImageLabel digest from TCR push."
}
$digest = $Matches[1]
Write-Host "$ImageLabel linux/amd64 published at $digest"
return "$Repository@$digest"
