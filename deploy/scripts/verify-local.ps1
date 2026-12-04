# AI Mind local proxy smoke script
# Usage: .\deploy\scripts\verify-local.ps1

$NginxPort = 8080
$BaseUrl = "http://127.0.0.1:$NginxPort"
$ComposeFile = Join-Path $PSScriptRoot '..\compose.local.yml'
$ComposeArgs = @('compose', '-f', $ComposeFile, '--profile', 'proxy')
$ok = 0; $fail = 0

function check($label, $cond) { if ($cond) { $script:ok++; Write-Host "  ok  $label" } else { $script:fail++; Write-Host "  FAIL $label" } }

Write-Host "AI Mind local proxy smoke"
$nginxContainerId = docker @ComposeArgs ps --status running --quiet nginx-local
if ($LASTEXITCODE -ne 0 -or !$nginxContainerId) {
    Write-Error 'Start the nginx-local service with the proxy profile before running this check.'
    exit 1
}

# health
try { $r = Invoke-RestMethod "$BaseUrl/api/health" -TimeoutSec 5; check 'GET /api/health' ($r.service -eq 'webapp') } catch { check 'GET /api/health' $false }

# models
try {
    $r = Invoke-RestMethod "$BaseUrl/api/ai/models" -TimeoutSec 5
    check 'GET /api/ai/models' ($r.models.Count -gt 0)
} catch {
    $modelError = $_.ErrorDetails.Message | ConvertFrom-Json -ErrorAction SilentlyContinue
    if ($modelError.code -eq 'MODEL_PROVIDER_NOT_CONFIGURED') {
        Write-Host '  skip GET /api/ai/models (configure a model provider)'
    } else {
        check 'GET /api/ai/models' $false
    }
}

# X-Accel-Buffering
try { $h = Invoke-WebRequest "$BaseUrl/api/health" -TimeoutSec 5 -UseBasicParsing; check 'X-Accel-Buffering: no' ($h.Headers['X-Accel-Buffering'] -eq 'no') } catch { check 'X-Accel-Buffering' $false }

# /mcp 404
try { Invoke-WebRequest "$BaseUrl/mcp" -TimeoutSec 5 -UseBasicParsing; check 'GET /mcp -> 404' $false } catch { check 'GET /mcp -> 404' ($_.Exception.Response.StatusCode.value__ -eq 404) }

# PAS stop -> webapp healthy
docker @ComposeArgs stop project-assistant-service 2>&1 | Out-Null
if ($LASTEXITCODE -eq 0) {
    try {
        $r = Invoke-RestMethod "$BaseUrl/api/health" -TimeoutSec 5
        check 'webapp healthy without PAS' ($r.status -eq 'ok')
    } catch {
        check 'webapp healthy without PAS' $false
    } finally {
        docker @ComposeArgs start --wait --wait-timeout 60 project-assistant-service 2>&1 | Out-Null
        check 'PAS healthy after restart' ($LASTEXITCODE -eq 0)
    }
} else {
    check 'stop PAS for isolation check' $false
}

# nginx log audit
try { $logs = docker @ComposeArgs logs nginx-local 2>&1; $clean = ($LASTEXITCODE -eq 0) -and !($logs -match 'sk-[a-zA-Z0-9]{20,}') -and !($logs -match 'project-assistant-service-local-step3-token'); check 'nginx logs: no secret leak' $clean } catch { check 'nginx logs: no secret leak' $false }

Write-Host "$ok passed, $fail failed"
if ($fail -gt 0) { exit 1 } else { exit 0 }
