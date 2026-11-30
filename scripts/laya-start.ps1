<#
.SYNOPSIS
  Start laya-serve (the local Laya decision model) on 127.0.0.1 and prove it.

.DESCRIPTION
  Laya is installed once, in its own venv, under ~/.claude/laya (see docs/laya.md).
  This script only starts it.

  Three things the previous version got wrong, each measured 2026-09-24:

  - laya-serve binds 0.0.0.0 unless LAYA_HOST says otherwise, which put an
    unauthenticated model server on the LAN. The host is set here explicitly and
    the bind is READ BACK from the socket table afterwards; a start that ends up
    listening anywhere but loopback is stopped and reported as a failure.
  - Started from Git Bash, `$!` is an MSYS pid, not a Windows one, so status and
    stop could never see the process. The pid here comes from Start-Process.
  - `laya-serve.exe` is a pip launcher that spawns python.exe as a CHILD, and
    the venv's own python.exe is a redirector that does the same, so the pid
    Start-Process returns is never the process holding the port. The listener
    is found in the socket table as that pid or its child, and THAT pid is
    what the pid file records.

  Idempotent: if a Laya server already answers on the port, it says so and exits 0.

.EXAMPLE
  powershell -NoProfile -File scripts/laya-start.ps1
#>
[CmdletBinding()]
param(
  [ValidateSet('cpu', 'cuda', 'auto')]
  [string]$Device = 'auto',
  [int]$Port = 8000,
  [int]$TimeoutSec = 180
)

$ErrorActionPreference = 'Stop'

$root = Join-Path $env:USERPROFILE '.claude\laya'
$py = Join-Path $root '.venv\Scripts\python.exe'
$log = Join-Path $root 'laya-serve.log'
$err = Join-Path $root 'laya-serve.err.log'
$pidFile = Join-Path $root 'laya-serve.pid'

# The Laya scheduled task (install-laya-task.ps1) runs this every two minutes in
# a HIDDEN window, so anything only printed is seen by no one. A healthy server
# must cost nothing and write nothing; every other way this script ends leaves a
# line here. Measured 2026-09-25: the server started 2026-09-24 11:24 was dead
# by 19:49 with no reboot and nothing in its logs, so the cause was not
# knowable. This file is how the next death is seen.
$keepaliveLog = Join-Path $root 'laya-keepalive.log'
function Write-Note([string]$text, [string]$color = 'Gray') {
  Write-Host $text -ForegroundColor $color
  try {
    "[$(Get-Date -Format o)] $text" | Add-Content -LiteralPath $keepaliveLog -Encoding utf8
  } catch {
    Write-Host "  (could not write $keepaliveLog`: $($_.Exception.Message))" -ForegroundColor Yellow
  }
}

# Anything not handled below (the socket table or the process table refusing to
# answer, WMI throwing) would otherwise end the hidden run with exit 1 and no
# line anywhere.
trap {
  Write-Note "UNHANDLED at line $($_.InvocationInfo.ScriptLineNumber): $($_.Exception.Message)" 'Red'
  exit 1
}

# One run at a time. The task cannot overlap itself (IgnoreNew), but a run by
# hand, or the installer's first start, can overlap a scheduled one -- and two
# runs can each see "nothing listening" and each start a server, or one can
# kill the server the other has just started.
$mutex = New-Object System.Threading.Mutex($false, 'Local\senka-laya-start')
if (-not $mutex.WaitOne(0)) {
  Write-Host 'another laya-start is already running; leaving it to that one'
  exit 0
}

if (-not (Test-Path -LiteralPath $py)) {
  Write-Note "LAYA NOT INSTALLED: $py is missing. Install steps: docs/laya.md" 'Red'
  exit 1
}

# "Nothing listens" and "could not ask" are different answers. Only the first
# is swallowed; anything else (module missing, access denied) stops the script
# rather than reading as a free port.
function Get-Listener([int]$p) {
  try {
    @(Get-NetTCPConnection -State Listen -LocalPort $p -ErrorAction Stop)
  } catch {
    if ($_.FullyQualifiedErrorId -like 'CmdletizationQuery_NotFound*') { @() } else { throw }
  }
}

# Senka asks for `typed-decisions`, which only scripts/laya_serve_senka.py serves
# as the fine-tuned checkpoint; stock laya-serve answers that name with its own
# (near-chance) model. The wrapper says who it is at /senka; a server without
# that endpoint is the wrong server: treated as unhealthy and replaced, never
# left in place as "already running".
function Get-HealthProblem {
  try {
    $h = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/health" -TimeoutSec 10
    if ($h.status -ne 'ok') { return "health says '$($h.status)'" }
  } catch {
    return "/health failed: $($_.Exception.Message)"
  }
  try {
    $who = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/senka" -TimeoutSec 10
    if ([string]::IsNullOrEmpty($who.checkpoint)) { return "/senka names no checkpoint" }
  } catch {
    return "no /senka endpoint ($($_.Exception.Message)) -- not the Senka checkpoint (stock laya-serve?)"
  }
  # One real decision. /health and /senka only prove the process answers HTTP.
  # Measured 2026-10-03: a server green on both answered every inference with
  # 500 "inference failed" (its GPU memory had dropped to nothing), Senka routed
  # on keywords alone, and this keepalive kept calling it healthy. ~0.2-0.5 s
  # round trip from here.
  try {
    $probe = '{"model":"typed-decisions","state":{"request":"keepalive"},"questions":{"q":{"type":"noul","instructions":"Is this a request?"}}}'
    $a = Invoke-RestMethod -Method POST -Uri "http://127.0.0.1:$Port/v1/systemone" -ContentType 'application/json' -Body $probe -TimeoutSec 20
    # `-eq $null`, not `-not`: a real answer of 0 is an answer.
    if ($null -eq $a.answers.q.noul) { return "a probe decision came back without an answer" }
    return $null
  } catch {
    $code = $null
    if ($null -ne $_.Exception.Response) { $code = [int]$_.Exception.Response.StatusCode }
    # PowerShell 5.1 keeps the server's own words (`{"detail": ...}`) here, not in the message.
    $body = $_.ErrorDetails.Message
    $said = if ($body) { " -- $body" } else { '' }
    # 400/422 only: the server judged THIS probe malformed (a renamed checkpoint,
    # a stricter laya). Restarting cannot fix that and would loop every 2
    # minutes, so it is said loudly and the server is left running. Every other
    # status (404, 409, 429, 5xx, ...) can be the dead-GPU or unloaded-model
    # state itself, so it counts as unhealthy.
    if ($code -eq 400 -or $code -eq 422) {
      Write-Note "probe REFUSED by the server ($code)$said -- this script's probe is wrong, not the server; NOT restarting" 'Red'
      return $null
    }
    return "a probe decision failed: $($_.Exception.Message)$said"
  }
}

# Fast path, taken on nearly every one of the ~720 polls a day: /health answers
# and every listener on the port is loopback. Get-NetTCPConnection is NOT used
# here -- it is a CIM round trip measured at 11 s on this machine; the .NET
# listener table answers in milliseconds. The socket table (with its owning
# process) is consulted below only when something is already wrong.
function Get-NetListeners {
  @([System.Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners() |
    Where-Object { $_.Port -eq $Port })
}
$firstProblem = Get-HealthProblem
if ($null -eq $firstProblem) {
  $listeners = Get-NetListeners
  $exposed = @($listeners | Where-Object { @('127.0.0.1', '::1') -notcontains $_.Address.ToString() })
  if ($listeners.Count -gt 0 -and $exposed.Count -eq 0) {
    Write-Host "laya-serve already running on 127.0.0.1:$Port"
    exit 0
  }
}

# WHETHER the port is taken comes from the .NET table; Get-NetTCPConnection is
# asked only for WHO holds it. Measured twice 2026-09-25: a listener that had
# just bound was already in the .NET table while Get-NetTCPConnection still
# returned nothing, so this script read "nothing listening" and started a server
# that died on "address already in use". When the two disagree, wait for the
# owner; if it never shows, do not start over a taken port -- the next run
# looks again.
$existing = @(Get-Listener $Port)
if ($existing.Count -eq 0 -and (Get-NetListeners).Count -gt 0) {
  $ownerBy = (Get-Date).AddSeconds(15)
  while ((Get-Date) -lt $ownerBy -and $existing.Count -eq 0) {
    Start-Sleep -Seconds 1
    $existing = @(Get-Listener $Port)
  }
  if ($existing.Count -eq 0) {
    Write-Note "port $Port is taken, but the socket table names no owner after 15 s -- not starting over it" 'Yellow'
    exit 1
  }
}
if ($existing.Count -gt 0) {
  $owner = Get-CimInstance Win32_Process -Filter "ProcessId=$($existing[0].OwningProcess)"
  if ($null -eq $owner) {
    Write-Note "Port $Port is held by PID $($existing[0].OwningProcess), which exited while being looked up. The next run will look again." 'Yellow'
    exit 1
  }
  if ($owner.CommandLine -notmatch '\\\.claude\\laya\\') {
    Write-Note "PORT $Port IS TAKEN by another program: $($owner.Name) (PID $($owner.ProcessId)) -- Laya cannot start" 'Red'
    exit 1
  }
  $addrs = ($existing | ForEach-Object { $_.LocalAddress } | Sort-Object -Unique) -join ', '
  if ($addrs -ne '127.0.0.1') {
    # Not restarted here: a server bound beyond loopback was started by hand
    # with other settings, and silently replacing it would hide that.
    Write-Note "laya-serve (PID $($owner.ProcessId)) is on $addrs`:$Port, NOT loopback-only -- not touched. Run scripts/laya-stop.ps1 then this script again." 'Yellow'
    exit 2
  }

  # Two checks a few seconds apart: one slow answer from a server in the middle
  # of a request must not cost it its life.
  $why = Get-HealthProblem
  if ($null -ne $why) {
    Start-Sleep -Seconds 5
    $again = Get-HealthProblem
    if ($null -eq $again) {
      # Healthy again, so left running -- but written down: an intermittent
      # failure that always clears within seconds must not leave a clean log.
      Write-Note "transient: $why -- healthy 5 s later, left running" 'Yellow'
      $why = $null
    } else {
      $why = "$why; 5 s later: $again"
    }
  } elseif ($null -ne $firstProblem) {
    Write-Note "transient: $firstProblem -- healthy on the next check, left running" 'Yellow'
  }
  if ($null -eq $why) {
    Write-Host "laya-serve already running (PID $($owner.ProcessId)) on $addrs`:$Port"
    $noted = if (Test-Path -LiteralPath $pidFile) { (Get-Content -LiteralPath $pidFile -Raw).Trim() } else { '' }
    if ($noted -ne "$($owner.ProcessId)") {
      try { Set-Content -LiteralPath $pidFile -Value $owner.ProcessId -Encoding ascii } catch { Write-Host "  (pid file not updated: $($_.Exception.Message))" }
    }
    exit 0
  }

  # Listening but not answering: the one state a keepalive exists for, because
  # nothing else ever notices it -- the process has not exited, so no restart
  # policy fires. Stop it, confirm the port is free, then start below.
  Write-Note "found PID $($owner.ProcessId) listening on 127.0.0.1:$Port but $why -- restarting" 'Yellow'
  $stopErr = ''
  try { Stop-Process -Id $owner.ProcessId -Force -ErrorAction Stop } catch { $stopErr = " ($($_.Exception.Message))" }
  $freeBy = (Get-Date).AddSeconds(15)
  while ((Get-Date) -lt $freeBy -and @(Get-Listener $Port).Count -gt 0) { Start-Sleep -Milliseconds 500 }
  if (@(Get-Listener $Port).Count -gt 0) {
    Write-Note "COULD NOT STOP PID $($owner.ProcessId)$stopErr`: port $Port is still held. Stop it by hand." 'Red'
    exit 1
  }
  Remove-Item -LiteralPath $pidFile -Force -ErrorAction SilentlyContinue
} else {
  Write-Note "found nothing listening on $Port -- starting"
}

# The start below truncates both server logs (`>` and `2>`), and they are the
# only place the previous server said why it died. Keep them first.
foreach ($f in @($err, $log)) {
  if (Test-Path -LiteralPath $f) {
    Copy-Item -LiteralPath $f -Destination "$f.prev" -Force -ErrorAction SilentlyContinue
  }
}
if (Test-Path -LiteralPath $err) {
  Write-Note "last lines the previous server wrote to stderr (full copy: $err.prev):"
  Get-Content -LiteralPath $err -Tail 20 -ErrorAction SilentlyContinue |
    Where-Object { $_ -notmatch '^\s*$|Fetching \d+ files' } |
    ForEach-Object { Write-Note "  | $_" }
}

# Started through WMI, not Start-Process: a child of THIS shell inherits its
# stdout/stderr handles, and whoever ran this script -- a terminal, the Senka
# daemon, an agent's tool call -- then waits forever for a pipe the server keeps
# open. Measured 2026-09-24: the calling shell hung past five minutes, and the
# earlier session's `laya-mcp-server --help` hung three turns the same way.
# Win32_Process.Create starts it with no inherited handles; cmd.exe does the
# redirection and carries the environment.
$setDevice = if ($Device -ne 'auto') { "set LAYA_DEVICE=$Device&& " } else { '' }
# The wrapper, not `-m laya.serve`: see Get-HealthProblem and laya_serve_senka.py.
$serveScript = Join-Path $PSScriptRoot 'laya_serve_senka.py'
$cmdLine = "cmd.exe /d /s /c `"set LAYA_HOST=127.0.0.1&& set LAYA_PORT=$Port&& $setDevice`"$py`" `"$serveScript`" > `"$log`" 2> `"$err`"`""
# ShowWindow = 0 (SW_HIDE): without it the new cmd.exe gets a console of its
# own, and with Windows Terminal as the default terminal that console is a
# Windows Terminal window that stays open for as long as Laya runs -- closing
# it kills Laya. Measured 2026-10-15 with a stand-in command: without startup
# information one Windows Terminal window appeared, with ShowWindow 0 none.
$startup = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0 }
$made = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
  CommandLine               = $cmdLine
  CurrentDirectory          = $root
  ProcessStartupInformation = $startup
}
if ($made.ReturnValue -ne 0) {
  Write-Note "could not start laya-serve: Win32_Process.Create returned $($made.ReturnValue)" 'Red'
  exit 1
}
$p = Get-Process -Id $made.ProcessId -ErrorAction SilentlyContinue

# cmd.exe -> venv python.exe (a redirector) -> the real python.exe that listens.
function Get-Tree([int]$top) {
  $all = @(Get-CimInstance Win32_Process -ErrorAction Stop)
  $ids = New-Object 'System.Collections.Generic.HashSet[int]'
  [void]$ids.Add($top)
  for ($i = 0; $i -lt 4; $i++) {
    foreach ($proc in $all) { if ($ids.Contains([int]$proc.ParentProcessId)) { [void]$ids.Add([int]$proc.ProcessId) } }
  }
  , @($ids)
}
# Every call site wraps results in @(): a single CIM object has no .Count in
# PowerShell 5.1, so `$l.Count -gt 0` reads $null and a listener that is plainly
# there looks absent (measured: the wait ran to its 180 s timeout, and "already
# running" was never detected).
function Get-Ours {
  $mine = Get-Tree $made.ProcessId
  Get-Listener $Port | Where-Object { $mine -contains [int]$_.OwningProcess }
}

# Checkpoints load before the socket opens; that can take a minute on first run.
$deadline = (Get-Date).AddSeconds($TimeoutSec)
$l = @()
while ((Get-Date) -lt $deadline) {
  if ($null -eq $p -or $p.HasExited) {
    Write-Note "laya-serve EXITED during startup. Last lines of $err`:" 'Red'
    Get-Content -LiteralPath $err -Tail 15 -ErrorAction SilentlyContinue |
      Where-Object { $_ -notmatch '^\s*$|Fetching \d+ files' } |
      ForEach-Object { Write-Note "  | $_" 'Red' }
    exit 1
  }
  $l = @(Get-Ours)
  if ($l.Count -gt 0) { break }
  Start-Sleep -Milliseconds 500
}

# Kill what this script started, then LOOK: a kill that silently failed would
# otherwise be reported as "stopped it" with the server still up.
function Stop-Ours {
  Get-Tree $made.ProcessId | ForEach-Object { Stop-Process -Id $_ -Force -ErrorAction SilentlyContinue }
  Remove-Item -LiteralPath $pidFile -Force -ErrorAction SilentlyContinue
  Start-Sleep -Milliseconds 500
  $left = @(Get-Ours)
  if ($left.Count -gt 0) {
    Write-Note "COULD NOT STOP IT: PID $($left[0].OwningProcess) still listens on $($left[0].LocalAddress):$Port. Stop it by hand." 'Red'
    return $false
  }
  return $true
}

if ($l.Count -eq 0) {
  $stopped = Stop-Ours
  Write-Note "laya-serve did not open port $Port within $TimeoutSec s$(if (-not $stopped) { ' AND COULD NOT BE STOPPED' }). See $err" 'Red'
  exit 1
}
$listener = $l[0].OwningProcess
Set-Content -LiteralPath $pidFile -Value $listener -Encoding ascii

$bad = @($l | Where-Object { $_.LocalAddress -ne '127.0.0.1' })
if ($bad.Count -gt 0) {
  $stopped = Stop-Ours
  Write-Note "REFUSED: laya-serve bound $($bad[0].LocalAddress), not 127.0.0.1.$(if ($stopped) { ' Stopped it.' })" 'Red'
  exit 1
}

try {
  $h = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/health" -TimeoutSec 10
} catch {
  Write-Note "laya-serve is listening but /health failed: $($_.Exception.Message)" 'Red'
  exit 1
}
if ($h.status -ne 'ok') {
  Write-Note "laya-serve is listening but health says '$($h.status)'" 'Red'
  exit 1
}
# The same identity test as the keepalive's: a fresh start that is the wrong
# server is a failure now, not a green line that the next run contradicts.
$who = Get-HealthProblem
if ($null -ne $who) {
  Write-Note "laya-serve started but is not healthy: $who" 'Red'
  exit 1
}
Write-Note "laya-serve RUNNING (PID $listener) on 127.0.0.1:$Port -- health $($h.status), loaded: $($h.loaded -join ', ')" 'Green'
exit 0
