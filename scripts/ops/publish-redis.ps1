param(
  [Parameter(Mandatory = $true)][string]$Repository,
  [Parameter(Mandatory = $true)][string]$Tag
)

$source = "redis:7.2.16-bookworm@sha256:0637954999d01b7c9ce9167db2da50656e2590d3b884f1c600c5f63bb6e6773c"
& "$PSScriptRoot/publish-pinned-image.ps1" -Repository $Repository -Tag $Tag -Source $source -ImageLabel "Redis 7.2.16-bookworm"
