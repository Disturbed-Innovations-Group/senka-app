<#
.SYNOPSIS
  Is laya-serve running, on which address, and does it answer?

.DESCRIPTION
  Read from the socket table, not from the pid file: the pid file is a note this
  repo's scripts leave, while the socket table is what the machine is actually
  doing. A pid file and a listener that disagree are reported, because that is
  exactly how the 2026-09-23 server ran for a day that no script could see.

  Exit codes: 0 running on loopback and healthy, 1 not running,
  2 running but exposed beyond loopback or unhealthy.
#>
[CmdletBinding()]
param([int]$Port = 8000)

$ErrorActionPreference = 'Stop'

$root = Join-Path $env:USERPROFILE '.claude\laya'
$pidFile = Join-Path $root 'laya-serve.pid'
$noted = if (Test-Path -LiteralPath $pidFile) { (Get-Content -LiteralPath $pidFile -Raw).Trim() } else { '' }

# "Nothing listens" is swallowed; "could not ask" is not -- it must not read as STOPPED.
try {
  $l = @(Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction Stop)
} catch {
  if ($_.FullyQualifiedErrorId -like 'CmdletizationQuery_NotFound*') { $l = @() } else { throw }
}
if ($l.Count -eq 0) {
  Write-Host "laya-serve: STOPPED (nothing listens on $Port)"
  if ($noted -ne '') { Write-Host "  stale pid file ($noted) -- scripts/laya-stop.ps1 clears it" }
  exit 1
}

$owner = Get-CimInstance Win32_Process -Filter "ProcessId=$($l[0].OwningProcess)"
if ($null -eq $owner) {
  Write-Host "laya-serve: UNKNOWN -- PID $($l[0].OwningProcess) held the port and exited while being looked up. Run this again."
  exit 2
}
if ($owner.CommandLine -notmatch '\\\.claude\\laya\\') {
  Write-Host "laya-serve: STOPPED -- port $Port belongs to $($owner.Name) (PID $($owner.ProcessId)), not Laya"
  exit 1
}

$addrs = ($l | ForEach-Object { $_.LocalAddress } | Sort-Object -Unique) -join ', '
Write-Host "laya-serve: RUNNING (PID $($owner.ProcessId)) on $addrs`:$Port"
if ($noted -ne "$($owner.ProcessId)") {
  Write-Host "  pid file says '$noted' -- does not match the listener"
}

$code = 0
if ($addrs -ne '127.0.0.1') {
  Write-Host "  EXPOSED beyond loopback. Run scripts/laya-stop.ps1 then scripts/laya-start.ps1" -ForegroundColor Yellow
  $code = 2
}
try {
  $h = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/health" -TimeoutSec 5
  Write-Host "  health: $($h.status), loaded: $($h.loaded -join ', ')"
  if ($h.status -ne 'ok') { $code = 2 }
} catch {
  Write-Host "  health: FAILED -- $($_.Exception.Message)" -ForegroundColor Yellow
  $code = 2
}
exit $code
