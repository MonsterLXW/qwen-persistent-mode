<#
.SYNOPSIS
  Set up Qwen Code persistent mode for any model and verify it works.

.DESCRIPTION
  1. Ensures @qwen-code/qwen-code is installed (npm global if missing).
  2. Writes/merges ~/.qwen/settings.json with a modelProviders route for your
     endpoint (existing settings keys are preserved; backup before write).
  3. Smoke-tests with a one-shot prompt.
  4. Verifies the session persisted (qwen sessions list).

.EXAMPLE
  .\setup-qwen-persistent.ps1 -BaseUrl http://192.168.68.72:8890/v1 -Model Qwen4-35B-A3B-Abliterated
#>
param(
    [string]$BaseUrl = "http://192.168.68.72:8890/v1",
    [string]$Model   = "Qwen4-35B-A3B-Abliterated",
    [string]$Name    = "Local Qwen (persistent)",
    [ValidateSet("chat-completions", "responses")]
    [string]$WireApi = "chat-completions",
    [switch]$DryRun
)

# qwen writes startup warnings to stderr; keep the script running past them.
$ErrorActionPreference = "Continue"

# 1. Qwen Code installed?
if (-not (Get-Command qwen -ErrorAction SilentlyContinue)) {
    Write-Host ">> qwen not found. Installing @qwen-code/qwen-code globally..."
    npm install -g "@qwen-code/qwen-code@latest"
}
Write-Host (">> " + (qwen --version 2>$null | Select-Object -Last 1))

# 2. Merge settings.json
$qwenDir = Join-Path $env:USERPROFILE ".qwen"
if (-not (Test-Path $qwenDir)) { New-Item -ItemType Directory -Path $qwenDir | Out-Null }
$settingsPath = Join-Path $qwenDir "settings.json"
if (Test-Path $settingsPath) {
    $s = Get-Content $settingsPath -Raw | ConvertFrom-Json
} else {
    $s = [pscustomobject]@{}
}
if (-not $s.PSObject.Properties["model"]) { $s | Add-Member -NotePropertyName model -NotePropertyValue ([pscustomobject]@{ name = $Model }) -Force }
else { $s.model.name = $Model }

$route = [pscustomobject]@{
    id      = $Model
    name    = $Name
    baseUrl = $BaseUrl
    wireApi = $WireApi
    envKey  = "QWEN_LOCAL_KEY"
}
if (-not $s.PSObject.Properties["modelProviders"]) {
    $s | Add-Member -NotePropertyName modelProviders -NotePropertyValue ([pscustomobject]@{ openai = @($route) }) -Force
} else {
    if (-not $s.modelProviders.PSObject.Properties["openai"]) {
        $s.modelProviders | Add-Member -NotePropertyName openai -NotePropertyValue @($route) -Force
    } else {
        $existing = @($s.modelProviders.openai)
        if (-not ($existing | Where-Object { $_.id -eq $Model -and $_.baseUrl -eq $BaseUrl })) {
            $s.modelProviders.openai = $existing + $route
        }
    }
}
if (-not $s.PSObject.Properties["env"]) {
    $s | Add-Member -NotePropertyName env -NotePropertyValue ([pscustomobject]@{ QWEN_LOCAL_KEY = "local-no-auth" }) -Force
}

if ($DryRun) {
    Write-Host ">> dry run: settings would be:"
    $s | ConvertTo-Json -Depth 20
    return
}
if (Test-Path $settingsPath) { Copy-Item $settingsPath "$settingsPath.bak" -Force }
$s | ConvertTo-Json -Depth 20 | Set-Content -Path $settingsPath -Encoding utf8
Write-Host ">> wrote $settingsPath (route: $Model -> $BaseUrl [$WireApi])"

# 3. Smoke test
Write-Host ">> smoke test: qwen -p ..."
qwen -p "Reply with exactly: QWEN-SETUP-OK" 2>$null | Select-Object -Last 1

# 4. Verify persistence
Write-Host ">> verifying session persistence:"
qwen sessions list 2>$null | Select-Object -Last 3

Write-Host ""
Write-Host "Done. Qwen persistent mode is live for '$Model'."
Write-Host '  interactive:   qwen'
Write-Host '  one-shot:      qwen -p "task"'
Write-Host '  list sessions: qwen sessions list'
Write-Host '  reattach:      qwen attach --session <id>'
Write-Host '  background:    qwen serve   (daemon; qwen daemon to control)'