<#
.SYNOPSIS
  Stop laya-serve.

.DESCRIPTION
  Finds the server by who holds the port, and stops it only when that process
  is running out of the Laya venv (~/.claude/laya). The pid file alone is not
  trusted: it has been measured holding an MSYS pid that matched nothing.
#>
[CmdletBinding()]
param([int]$Port = 8000)

$ErrorActionPreference = 'Stop'

$root = Join-Path $env:USERPROFILE '.claude\laya'
$pidFile = Join-Path $root 'laya-serve.pid'

function Get-Listener {
  # "Nothing listens" is swallowed; "could not ask" is not -- otherwise a
  # failed lookup reads as "not running" and the pid file is deleted.
  try {
    @(Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction Stop)
  } catch {
    if ($_.FullyQualifiedErrorId -like 'CmdletizationQuery_NotFound*') { @() } else { throw }
  }
}

$l = @(Get-Listener)
if ($l.Count -eq 0) {
  Remove-Item -LiteralPath $pidFile -Force -ErrorAction SilentlyContinue
  Write-Host 'laya-serve: not running.'
  exit 0
}

$procId = $l[0].OwningProcess
$owner = Get-CimInstance Win32_Process -Filter "ProcessId=$procId"
if ($null -eq $owner) {
  Write-Host "PID $procId held port $Port and exited while being looked up. Run this again." -ForegroundColor Yellow
  exit 1
}
if ($owner.CommandLine -notmatch '\\\.claude\\laya\\') {
  Write-Host "Port $Port belongs to $($owner.Name) (PID $procId), not Laya -- left alone." -ForegroundColor Yellow
  exit 1
}

Stop-Process -Id $procId -Force
# The listener is never started directly: above it sit the venv's python.exe
# redirector (or the pip launcher laya-serve.exe) and, from laya-start.ps1, the
# cmd.exe that holds the log redirection. Those would otherwise linger. Walked
# upwards only while each ancestor is visibly Laya's.
$up = $owner
for ($i = 0; $i -lt 3; $i++) {
  $up = Get-CimInstance Win32_Process -Filter "ProcessId=$($up.ParentProcessId)" -ErrorAction SilentlyContinue
  if (-not $up -or $up.CommandLine -notmatch '\\\.claude\\laya\\') { break }
  Stop-Process -Id $up.ProcessId -Force -ErrorAction SilentlyContinue
}
Remove-Item -LiteralPath $pidFile -Force -ErrorAction SilentlyContinue

Start-Sleep -Milliseconds 500
if (@(Get-Listener).Count -gt 0) {
  Write-Host "Stopped PID $procId but port $Port is still held." -ForegroundColor Red
  exit 1
}
Write-Host "Stopped laya-serve (PID $procId)."
