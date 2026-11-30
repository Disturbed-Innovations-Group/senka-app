<#
.SYNOPSIS
  Register the "Laya" scheduled task: start laya-serve at logon, and every two
  minutes start it again if it is not answering.

.DESCRIPTION
  Measured 2026-09-25: laya-serve started 2026-09-24 11:24 was dead by 19:49
  with no reboot in between, and nothing started it again. Every turn after that
  said "Laya: unavailable" and all eight records in state/laya-shadow.jsonl were
  ECONNREFUSED -- the shadow measurement collected nothing at all.

  A task of its own, not part of the Senka daemon task: Laya is a measurement
  the daemon consults, not something it depends on, so a Laya that will not
  start must never delay or break the daemon, and a daemon restart must never
  take Laya with it.

  Polled rather than restart-on-failure: laya-start.ps1 starts the server
  through WMI so it is nobody's child, and it may also hang while still holding
  the port. Neither case is ever a "failed task" to Task Scheduler. The poll runs
  laya-start.ps1, which exits at once when the server answers /health and
  restarts it when it does not (see laya-start.ps1 and its laya-keepalive.log).

  Separate from install-service.ps1 so it can be installed on its own: that
  script restarts the daemon, which ends every open session.

.EXAMPLE
  ./scripts/install-laya-task.ps1
  ./scripts/install-laya-task.ps1 -Uninstall
#>
[CmdletBinding()]
param(
    [int]$EveryMinutes = 2,
    [switch]$Uninstall
)

$ErrorActionPreference = 'Stop'
$TaskName = 'Laya'

if ($Uninstall) {
    if ($null -eq (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue)) {
        Write-Host "No $TaskName task was registered." -Foreground Yellow
        exit 0
    }
    # A task that could not be removed keeps polling -- that is a failure, not
    # "was not registered".
    try {
        Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction Stop
    } catch {
        Write-Host "COULD NOT REMOVE the $TaskName task: $_" -Foreground Red
        exit 1
    }
    Write-Host "Removed the $TaskName task." -Foreground Green
    exit 0
}

$repoRoot = Split-Path -Parent $PSScriptRoot
$starter = Join-Path $repoRoot 'scripts\laya-start.ps1'
if (-not (Test-Path -LiteralPath $starter)) {
    Write-Host "Missing $starter" -Foreground Red
    exit 1
}

# Through run-hidden.vbs: a poll every two minutes as a bare powershell.exe is
# a window every two minutes (Windows Terminal ignores -WindowStyle Hidden).
# The task registered on this machine has used this form since 2026-09-28; the
# installer still wrote the bare one, so a reinstall would have brought the
# windows back.
$hidden = Join-Path $PSScriptRoot 'run-hidden.vbs'
if (-not (Test-Path -LiteralPath $hidden)) {
    Write-Host "Missing $hidden" -Foreground Red
    exit 1
}
$action = New-ScheduledTaskAction `
    -Execute 'wscript.exe' `
    -Argument "//B //Nologo `"$hidden`" powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$starter`"" `
    -WorkingDirectory $repoRoot

# PowerShell 5.1 has no -RepetitionInterval on an -AtLogOn trigger. Borrow the
# repetition pattern from a -Once trigger and put it on the logon trigger, so
# the polling starts with the logon rather than at a fixed clock time.
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$pattern = New-ScheduledTaskTrigger -Once -At (Get-Date) `
    -RepetitionInterval (New-TimeSpan -Minutes $EveryMinutes) `
    -RepetitionDuration (New-TimeSpan -Days 3650)
$trigger.Repetition = $pattern.Repetition

# The logon trigger's repetition only begins at the NEXT logon. Measured
# 2026-09-25: registered with the logon trigger alone, NextRunTime was empty --
# nothing would have polled until the owner logged out and back in. The -Once
# trigger starts the polling now, and its 10-year repetition keeps it going
# across reboots; the logon trigger adds an immediate start at every logon.
$triggers = @($trigger, $pattern)

$settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -StartWhenAvailable `
    -MultipleInstances IgnoreNew `
    -ExecutionTimeLimit (New-TimeSpan -Minutes 5)

Register-ScheduledTask `
    -TaskName $TaskName `
    -Action $action `
    -Trigger $triggers `
    -Settings $settings `
    -Description 'Keeps laya-serve (Senka''s local decision model) running on 127.0.0.1:8000' `
    -Force | Out-Null

# Read back what was registered: the repetition is the whole point of this
# task, and a trigger that silently dropped it would start Laya once and never
# again -- the exact failure this task exists to end.
$gotAll = @((Get-ScheduledTask -TaskName $TaskName).Triggers)
foreach ($got in $gotAll) {
    if ($got.Repetition.Interval -ne "PT$($EveryMinutes)M") {
        Write-Host "REGISTERED, BUT a $($got.CimClass.CimClassName) repeats every '$($got.Repetition.Interval)', not PT$($EveryMinutes)M." -Foreground Red
        exit 1
    }
}
# And that a next run is actually scheduled -- an interval on a trigger that
# has not begun is not polling.
$next = (Get-ScheduledTaskInfo -TaskName $TaskName).NextRunTime
if ($null -eq $next) {
    Write-Host 'REGISTERED, BUT Task Scheduler has no next run for it.' -Foreground Red
    exit 1
}

Write-Host "Registered the $TaskName task." -Foreground Green
Write-Host "  runs     : $starter" -Foreground DarkGray
Write-Host "  when     : at logon, and every $EveryMinutes min (verified; next run $next)" -Foreground DarkGray
Write-Host "  restarts : logged to ~\.claude\laya\laya-keepalive.log" -Foreground DarkGray

Start-ScheduledTask -TaskName $TaskName

# A start takes up to three minutes, which is too long to wait here -- but the
# failures that end at once (Laya not installed, port 8000 taken by something
# else) are exactly the ones worth saying now rather than finding later.
# 267009 = SCHED_S_TASK_RUNNING; 267011 = has not run yet.
$deadline = (Get-Date).AddSeconds(10)
do {
    Start-Sleep -Seconds 1
    $state = (Get-ScheduledTask -TaskName $TaskName).State
    $result = (Get-ScheduledTaskInfo -TaskName $TaskName).LastTaskResult
} while ((Get-Date) -lt $deadline -and "$state" -eq 'Running')

if ("$state" -ne 'Running' -and $result -ne 0 -and $result -ne 267011) {
    Write-Host "The first run ENDED with result $result. See ~\.claude\laya\laya-keepalive.log" -Foreground Red
    exit 1
}
if ("$state" -eq 'Running') {
    Write-Host 'Started; the server is still loading. The outcome goes to ~\.claude\laya\laya-keepalive.log' -Foreground Cyan
} else {
    Write-Host 'Started; Laya is answering.' -Foreground Green
}
# Explicit: install-service.ps1 reads $LASTEXITCODE after calling this, and a
# script that just ends leaves whatever the last native command set -- or $null.
exit 0
