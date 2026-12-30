<#
.SYNOPSIS
  Install Senka as a Windows scheduled task so it survives logout and reboot.

.DESCRIPTION
  Measured 2026-09-18: the daemon was only ever started from inside a chat
  session, so every time that session ended the server went with it. The owner's
  report -- "I can't open the server any more, something must have knocked it
  down" -- was exactly that: nothing crashed, the process simply had no life of
  its own.

  A daemon that does not come back after a reboot is a script, not a daemon.

  The task runs at logon and restarts on failure. It is registered for the
  current user only (no elevation, no SYSTEM account) because it needs that
  user's secrets vault and profile.

.PARAMETER Port
  Port to listen on. Loopback only unless -Bind is given.

.PARAMETER Keys
  Key NAMES injected by secrets.ps1. Values never appear here or in the task.

.PARAMETER Bind
  Address to bind. Default 127.0.0.1. Use 0.0.0.0 ONLY behind Tailscale or a
  tunnel that authenticates -- this daemon runs shell commands, so an
  unauthenticated public bind is remote code execution with a chat box.

.PARAMETER Uninstall
  Remove the task.

.EXAMPLE
  ./scripts/install-service.ps1
  ./scripts/install-service.ps1 -Bind 0.0.0.0   # only behind Tailscale
  ./scripts/install-service.ps1 -Uninstall
#>
[CmdletBinding()]
param(
    [int]$Port = 7777,
    # Only the keys the owner allows to be spent (2026-09-24): Kimi's (its
    # subscription) and DeepSeek's. Claude and GPT run on their subscriptions
    # through their CLIs; no Anthropic or OpenAI key goes to the daemon.
    #
    # This list REPLACES run-daemon.ps1's own -Keys default -- the task passes
    # it explicitly -- so a key missing here is missing from the daemon, however
    # complete the runner's default is. Measured 2026-09-27: the task carried
    # only Kimi, DeepSeek and the token, `transcriptionKeyName()` answered null
    # and dictation stayed off until the owner edited the task by hand. Every
    # re-run of this script (enable-remote.ps1 calls it without -Keys) would
    # have undone that edit.
    [string[]]$Keys = @(
        'KIMI_CODING_API_KEY',
        'DEEPSEEK_API_KEY',
        # Pays for DICTATION only (voice.ts) and is never spent by a worker --
        # Gemini answers turns through its CLI subscription.
        'GOOGLE_AI_API_KEY',
        # Read-aloud (tts.ts); falls back to Gemini TTS when absent.
        'ELEVENLABS_API_KEY',
        # The shared token for non-loopback access. Same path as every key:
        # resolved from the vault at launch, never written into the task's
        # command line, which any process on this machine can read.
        'FABLE_TOKEN'
    ),
    [string]$Bind = '127.0.0.1',
    [switch]$Uninstall
)

$ErrorActionPreference = 'Stop'
$TaskName = 'Senka'

# The project was called Fable OS until 2026-09-19. A machine set up before then
# still has a task under the old name, and leaving it would mean two tasks both
# trying to hold port 7777 -- the second one losing silently, which is exactly
# the failure this script was taught to catch last week.
$LegacyTaskName = 'FableOS'

if ($Uninstall) {
    foreach ($name in @($TaskName, $LegacyTaskName)) {
        try {
            Unregister-ScheduledTask -TaskName $name -Confirm:$false -ErrorAction Stop
            Write-Host "Removed the $name task." -Foreground Green
        } catch {
            Write-Host "No $name task was registered." -Foreground Yellow
        }
    }
    & (Join-Path $PSScriptRoot 'install-laya-task.ps1') -Uninstall
    exit $LASTEXITCODE
}

# Retired before the new one is registered, for the same reason.
if ($null -ne (Get-ScheduledTask -TaskName $LegacyTaskName -ErrorAction SilentlyContinue)) {
    try {
        Stop-ScheduledTask -TaskName $LegacyTaskName -ErrorAction SilentlyContinue
        Unregister-ScheduledTask -TaskName $LegacyTaskName -Confirm:$false -ErrorAction Stop
        Write-Host "Removed the old $LegacyTaskName task (renamed to $TaskName)." -Foreground DarkGray
    } catch {
        Write-Host "Could not remove the old $LegacyTaskName task: $_" -Foreground Yellow
        Write-Host 'Two tasks on one port means one of them loses silently.' -Foreground Yellow
    }
}

$repoRoot = Split-Path -Parent $PSScriptRoot
$runner = Join-Path $repoRoot 'scripts\run-daemon.ps1'

if (-not (Test-Path -LiteralPath $runner)) {
    Write-Host "Missing $runner" -Foreground Red
    exit 1
}

# The task launches a small runner rather than node directly: the runner resolves
# secrets, and keeping that logic in a file means changing it does not require
# re-registering the task.
#
# Started through run-hidden.vbs, not powershell.exe directly. With Windows
# Terminal as the default terminal, `-WindowStyle Hidden` hides nothing: the
# task's console is handed to Windows Terminal, whose window stays on screen
# for as long as Senka runs (measured 2026-10-15: one such window per logon,
# open for days, and closing it kills Senka). wscript.exe owns no console and
# starts powershell already hidden, so no window is ever made. It waits for
# powershell, so the task still reads Running and sees the real exit code.
$hidden = Join-Path $PSScriptRoot 'run-hidden.vbs'
if (-not (Test-Path -LiteralPath $hidden)) {
    Write-Host "Missing $hidden" -Foreground Red
    exit 1
}
$action = New-ScheduledTaskAction `
    -Execute 'wscript.exe' `
    -Argument "//B //Nologo `"$hidden`" powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$runner`" -Port $Port -Bind $Bind -Keys $($Keys -join ',')" `
    -WorkingDirectory $repoRoot

$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME

$settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -StartWhenAvailable `
    -RestartCount 999 `
    -RestartInterval (New-TimeSpan -Minutes 1) `
    -ExecutionTimeLimit ([TimeSpan]::Zero)

Register-ScheduledTask `
    -TaskName $TaskName `
    -Action $action `
    -Trigger $trigger `
    -Settings $settings `
    -Description 'Senka orchestration daemon' `
    -Force | Out-Null

Write-Host "Registered the $TaskName task." -Foreground Green
Write-Host "  starts   : at logon, and restarts within a minute if it dies" -Foreground DarkGray
Write-Host "  listens  : http://$($Bind):$Port" -Foreground DarkGray
Write-Host "  keys     : $($Keys -join ', ') (by reference)" -Foreground DarkGray

# Laya has a task of its own (see install-laya-task.ps1). Registered here so a
# fresh machine gets both. A Laya that cannot be registered must not stop the
# daemon from being installed -- but it must not read as success either, so it
# is said now and turned into a non-zero exit at the very end.
$layaFailure = $null
try {
    & (Join-Path $PSScriptRoot 'install-laya-task.ps1')
    if ($LASTEXITCODE -ne 0) { $layaFailure = "install-laya-task.ps1 exited $LASTEXITCODE" }
} catch {
    $layaFailure = "$_"
}
if ($null -ne $layaFailure) {
    Write-Host "COULD NOT REGISTER THE LAYA TASK: $layaFailure" -Foreground Red
}

if ($Bind -ne '127.0.0.1') {
    Write-Host ''
    Write-Host 'WARNING: binding beyond loopback.' -Foreground Yellow
    Write-Host 'This daemon runs shell commands. Expose it only over Tailscale or a' -Foreground Yellow
    Write-Host 'tunnel that authenticates -- never straight at the internet.' -Foreground Yellow
}

Write-Host ''
Write-Host 'Starting it now...' -Foreground Cyan

# The old daemon must go FIRST, or the new one cannot bind and dies silently.
#
# Measured 2026-09-19: enable-remote.ps1 registered the task with -Bind 0.0.0.0
# and printed "listens: http://0.0.0.0:7777", while a process started two hours
# earlier still held the port on 127.0.0.1. The new one exited unheard, the
# script reported success, and the phone simply could not connect -- with
# nothing anywhere saying why.
#
# The owner is resolved through the PORT rather than by killing node processes
# by name or start time: this machine runs several, and the only one that
# matters is whichever holds 7777.
$holder = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
foreach ($c in $holder) {
    try {
        Stop-Process -Id $c.OwningProcess -Force -ErrorAction Stop
        Write-Host "  stopped the previous daemon (pid $($c.OwningProcess))" -Foreground DarkGray
    } catch {
        Write-Host "  could not stop pid $($c.OwningProcess): $_" -Foreground Yellow
    }
}

Start-ScheduledTask -TaskName $TaskName

# Read back what it ACTUALLY bound to. The task's arguments are an intention;
# a listening socket is a fact, and the two were measured disagreeing.
$deadline = (Get-Date).AddSeconds(20)
$bound = $null
while ((Get-Date) -lt $deadline) {
    $bound = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue |
        Select-Object -ExpandProperty LocalAddress -First 1
    if ($bound) { break }
    Start-Sleep -Milliseconds 500
}

if (-not $bound) {
    Write-Host ''
    Write-Host "NOT LISTENING on port $Port after 20s." -Foreground Red
    Write-Host "Look at: $(Join-Path (Split-Path -Parent $PSScriptRoot) 'state\daemon.log')" -Foreground Cyan
    exit 1
}

$wanted = if ($Bind -eq '0.0.0.0') { '0.0.0.0' } else { $Bind }
if ($bound -ne $wanted) {
    Write-Host ''
    Write-Host "BOUND TO $bound, NOT $wanted." -Foreground Red
    Write-Host 'Something else is holding the port, or the daemon refused the bind.' -Foreground Yellow
    Write-Host "Look at: $(Join-Path (Split-Path -Parent $PSScriptRoot) 'state\daemon.log')" -Foreground Cyan
    exit 1
}

Write-Host "  listening on $bound`:$Port (verified)" -Foreground Green
Write-Host "Open http://127.0.0.1:$Port" -Foreground Cyan

if ($null -ne $layaFailure) {
    Write-Host ''
    Write-Host "The daemon is installed, but the Laya task is NOT: $layaFailure" -Foreground Red
    # 3, not 1: exit 1 above means the DAEMON did not come up.
    exit 3
}
# Give the caller a definite result even when a previous command set LASTEXITCODE.
exit 0
