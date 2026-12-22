# Optional standalone launcher (pure ASCII so any Windows codepage reads it safely).
# Note: official plugin mode manages lifecycle automatically via hooks.
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
Set-Location $root

& (Join-Path $PSScriptRoot 'stop-bridge.ps1')
Start-Sleep -Seconds 1

$logDir = Join-Path $root 'logs'
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
$out = Join-Path $logDir 'bridge.out.log'
$err = Join-Path $logDir 'bridge.err.log'

$node = (Get-Command node).Source
Start-Process -FilePath 'cmd.exe' `
  -ArgumentList '/c', "`"`"$node`" node_modules\tsx\dist\cli.mjs src/index.ts > `"$out`" 2> `"$err`"`"" `
  -WorkingDirectory $root -WindowStyle Hidden
Write-Host 'kimi-bridge started (hidden). Logs:' $logDir
