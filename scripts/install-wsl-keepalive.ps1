<#
.SYNOPSIS
  Keeps a WSL distro -- and the Senka verify worker inside it -- running on a
  Windows PC (the owner's second PC). Run it on that PC, elevated; ssh works:
    scp scripts/install-wsl-keepalive.ps1 <pc>:install-wsl-keepalive.ps1
    ssh <pc> powershell -NoProfile -ExecutionPolicy Bypass -File install-wsl-keepalive.ps1
.DESCRIPTION
  The worker is a systemd service inside WSL (Restart=always), and WSL runs
  only while something holds the distro. This task holds it with
  `sleep infinity`, started at boot. When the distro stops (wsl --terminate,
  wsl --shutdown, a WSL update), the hold ends with exit 1, and Task Scheduler
  restarts only a task that FAILED TO START, not one whose action exited -- so
  on 2026-11-28 the worker went silent until a hand start on 2026-11-30.

  The second trigger fires every few minutes: when the task is not running it
  starts it (and so WSL and the worker); while it runs, the trigger is ignored
  (MultipleInstances IgnoreNew). It never stops or restarts WSL, so a check
  running there is never cut, and it can start at most one hold per interval.
  No password is stored (S4U, as the task already was).
#>
param(
    [string]$Distro = 'Ubuntu-24.04',
    [string]$TaskName = 'SenkaVerifyWorker',
    [ValidateRange(1, 60)][int]$EveryMinutes = 5
)
$ErrorActionPreference = 'Stop'

$wsl = Join-Path $env:ProgramFiles 'WSL\wsl.exe'
if (-not (Test-Path $wsl)) { $wsl = Join-Path $env:SystemRoot 'System32\wsl.exe' }
$action = New-ScheduledTaskAction -Execute $wsl -Argument "-d $Distro -u root -- /bin/sleep infinity"
$boot = New-ScheduledTaskTrigger -AtStartup
# No -RepetitionDuration: the repetition goes on indefinitely.
$watch = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes $EveryMinutes)
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
    -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew
$principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType S4U -RunLevel Highest

Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $boot, $watch -Settings $settings -Principal $principal -Force | Out-Null
if ((Get-ScheduledTask -TaskName $TaskName).State -ne 'Running') { Start-ScheduledTask -TaskName $TaskName }

$t = Get-ScheduledTask -TaskName $TaskName
Write-Host "$TaskName : $($t.State); holds $Distro; checked every $EveryMinutes min ($($t.Triggers.Count) triggers)." -Foreground Green
