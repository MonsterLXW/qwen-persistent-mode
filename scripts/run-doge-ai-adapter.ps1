# run-doge-ai-adapter.ps1 — launch the OpenAI->DOGE AI shim for qwen-code.
#
# Usage:
#   ./run-doge-ai-adapter.ps1                 # foreground (Ctrl+C to stop)
#   ./run-doge-ai-adapter.ps1 -Daemon         # windowless background
#   ./run-doge-ai-adapter.ps1 -Port 8902 -Base https://doge-ai.2122pspblore.workers.dev
param(
    [int]$Port = 8902,
    [string]$Base = "https://doge-ai.2122pspblore.workers.dev",
    [string]$Model = "thinking",
    [switch]$Daemon
)

$env:ADAPTER_PORT = "$Port"
$env:DOGE_AI_BASE = $Base
$env:ADAPTER_DEFAULT_MODEL = $Model   # thinking = Cloudflare Thinking (GPT-OSS); alt: fast

if ($Daemon) {
    Start-Process -FilePath "node" -ArgumentList "`"$PSScriptRoot\doge-ai-adapter.js`"" -WindowStyle Hidden
    Write-Host "doge-ai adapter started (windowless) on http://127.0.0.1:$Port/v1 -> $Base"
} else {
    node "$PSScriptRoot\doge-ai-adapter.js"
}