param(
  [Parameter(Mandatory = $true)][string]$Repository,
  [Parameter(Mandatory = $true)][string]$Tag
)

$source = "rustfs/rustfs:1.1.0@sha256:2b7ab5b97481d4670de29826b09999ec809ad94e1825cec39642023477742620"
& "$PSScriptRoot/publish-pinned-image.ps1" -Repository $Repository -Tag $Tag -Source $source -ImageLabel "RustFS 1.1.0"
