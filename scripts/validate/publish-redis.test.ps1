$ErrorActionPreference = 'Stop'
$repo = 'example.invalid/test/ai-mind-redis'
$digest = 'sha256:' + ('a' * 64)

# Keep all Docker operations offline, including tag and push.
function docker {
  $global:LASTEXITCODE = 0
  $calls.Add($args[0])
  switch ($args[0]) {
    'image' {
      if ($args[-1] -cnotmatch '^redis:.+@sha256:[a-f0-9]{64}$') { throw 'Expected pinned Redis source.' }
      if ($args -contains '--platform') {
        if ($args -notcontains 'linux/amd64') { throw 'Unexpected platform.' }
        if ($scenario -eq 'hit') { return 'linux/amd64' }
        if ($scenario -eq 'wrong-platform') { return 'linux/arm64' }
        $global:LASTEXITCODE = 1
        return
      }
      return 'local-id'
    }
    'pull' {
      if ($args -notcontains 'linux/amd64' -or $args[-1] -cnotmatch '@sha256:[a-f0-9]{64}$') { throw 'Expected pinned amd64 pull.' }
      if ($scenario -eq 'failed-pull') { $global:LASTEXITCODE = 1 }
    }
    'tag' {}
    'push' { return "test: digest: $digest size: 123" }
    default { throw 'Unexpected Docker command.' }
  }
}

foreach ($scenario in 'hit', 'miss', 'wrong-platform', 'failed-pull') {
  $calls = [System.Collections.Generic.List[string]]::new()
  try {
    $result = & "$PSScriptRoot/../ops/publish-redis.ps1" -Repository $repo -Tag 'test'
    if ($scenario -eq 'failed-pull' -or $result -isnot [string] -or $result -ne "$repo@$digest") { throw "Unexpected result for $scenario." }
  } catch {
    if ($scenario -ne 'failed-pull' -or $_.Exception.Message -ne 'Redis pull failed.') { throw }
  }
  $expected = switch ($scenario) {
    'hit' { 'tag,push' }
    'failed-pull' { 'pull' }
    default { 'pull,tag,push' }
  }
  if (($calls -ne 'image') -join ',' -ne $expected) { throw "Unexpected commands for $scenario - $calls" }
  Write-Host "PASS $scenario"
}
$global:LASTEXITCODE = 0
