<#
.SYNOPSIS
  Start Senka on THIS machine, for a colleague's own install.

.DESCRIPTION
  The owner's machine uses run-daemon.ps1, which pulls keys from the Stvorio
  vault by reference. A colleague has no such vault: their keys are typed into
  Senka's own Settings -> Accounts (stored encrypted, see src/keys.ts), and
  their subscription tools (claude, codex, gemini) are signed in on their own
  account. So this launcher passes no key at all.

  Loopback only. The daemon runs shell commands; opening it to the network is
  a separate, deliberate step (docs/TELEFON.md), never a default.

  Restarts when Senka asks (exit code 75, e.g. after an update), stops on any
  other exit.

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts\run-local.ps1
#>
[CmdletBinding()]
param([int]$Port = 7777)

$ErrorActionPreference = 'Continue'
$repoRoot = Split-Path -Parent $PSScriptRoot
$entry = Join-Path $repoRoot 'src\daemon.ts'

$env:SENKA_PORT = "$Port"
$env:SENKA_BIND = '127.0.0.1'
# The subscription CLIs are how Claude, GPT and Gemini are reached.
$env:SENKA_REAL_CLI = '1'
# This launcher brings Senka back when it asks, so the panel may offer a restart.
$env:SENKA_SUPERVISED = 'runner'

# Started hidden by the scheduled task, so nothing is on screen: every run's
# output and exit code go to a log, or a crash at sign-in is invisible.
$stateDir = Join-Path $repoRoot 'state'
New-Item -ItemType Directory -Force -Path $stateDir | Out-Null
$log = Join-Path $stateDir 'run-local.log'

$RESTART_REQUESTED = 75
while ($true) {
    Add-Content -LiteralPath $log -Encoding utf8 -Value "$(Get-Date -Format s) starting Senka on 127.0.0.1:$Port"
    # Start-Process with file redirects, not `*>>`: in Windows PowerShell 5.1
    # that operator writes UTF-16 and wraps every stderr line in an error
    # record. Output of the latest run is in run-local.out.log / .err.log.
    # NOT -Wait: in 5.1 it waits for every descendant too, so a daemon that
    # died while an MCP server it spawned lived on would never be noticed.
    # WaitForExit() waits for node alone. Reading .Handle first is what makes
    # ExitCode available afterwards for a process started without -Wait.
    $p = Start-Process -FilePath 'node' -ArgumentList @('--experimental-strip-types', "`"$entry`"") `
        -WorkingDirectory $repoRoot -NoNewWindow -PassThru `
        -RedirectStandardOutput (Join-Path $stateDir 'run-local.out.log') `
        -RedirectStandardError (Join-Path $stateDir 'run-local.err.log')
    $null = $p.Handle
    $p.WaitForExit()
    $code = $p.ExitCode
    Add-Content -LiteralPath $log -Encoding utf8 -Value "$(Get-Date -Format s) Senka exited with code $code"
    if ($code -ne $RESTART_REQUESTED) { exit $code }
    Start-Sleep -Seconds 2
}
