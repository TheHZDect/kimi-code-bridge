# Stop only node processes belonging to THIS bridge directory (folder name independent).
$ErrorActionPreference = 'SilentlyContinue'
$root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path

$targets = Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object {
  $cmd = $_.CommandLine
  $cmd -and ($cmd -like "*$root*") -and ($cmd -like '*src/index.ts*' -or $cmd -like '*src\index.ts*')
}

$parentIds = @()
foreach ($i in $targets) {
  if ($i.ParentProcessId) { $parentIds += $i.ParentProcessId }
  Stop-Process -Id $i.ProcessId -Force -ErrorAction SilentlyContinue
}

foreach ($ppid in ($parentIds | Select-Object -Unique)) {
  $p = Get-CimInstance Win32_Process -Filter "ProcessId=$ppid"
  if ($p -and $p.Name -eq 'cmd.exe') { Stop-Process -Id $ppid -Force -ErrorAction SilentlyContinue }
}

Start-Sleep -Milliseconds 600
