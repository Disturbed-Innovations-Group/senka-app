<#
.SYNOPSIS
  Fetch a TLS certificate from Tailscale so the microphone works on a phone.

.DESCRIPTION
  A browser grants a page the microphone only in a SECURE CONTEXT: https, or
  localhost. Reaching this daemon from a phone over Tailscale the address is
  neither, so getUserMedia is refused before any permission prompt appears --
  the button does nothing, silently, with no error to act on.

  Tailscale issues a real certificate for your machine's tailnet name, free and
  automatically, from the same authority a public site uses. Nothing is exposed
  to the internet: the name resolves only inside your tailnet.

  WHAT THIS SCRIPT CANNOT DO. Issuing requires HTTPS to be enabled for the
  TAILNET, which is a setting in the admin console rather than on this machine.
  Measured 2026-09-20: `tailscale cert` answered

      500 Internal Server Error: your Tailscale account does not support
      getting TLS certs

  which is exactly that setting being off. This script detects it and prints
  the one link that fixes it, rather than failing with the vendor's message.

.EXAMPLE
  ./scripts/enable-https.ps1
  ./scripts/enable-https.ps1 -Restart
#>
[CmdletBinding()]
param(
    # Restart the daemon afterwards, so the certificate is actually picked up.
    # A certificate on disk that no running process has read changes nothing,
    # and that is an easy thing to believe you have done.
    [switch]$Restart,
    # The Senka folder that gets the certificate and whose copy of this script the daily task runs.
    [string]$Root = (Split-Path -Parent $PSScriptRoot)
)

$ErrorActionPreference = 'Stop'

$tlsDir = Join-Path $Root 'state\tls'
New-Item -ItemType Directory -Force -Path $tlsDir | Out-Null

# The daily task has no screen, so every run leaves one line here.
function Write-RenewLog([string]$line) {
    "[$(Get-Date -Format o)] $line" | Add-Content -LiteralPath (Join-Path $Root 'state\https-renew.log') -Encoding utf8
}

function Find-Tailscale {
    $cmd = Get-Command tailscale -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
    foreach ($p in @(
        'C:\Program Files\Tailscale\tailscale.exe',
        'C:\Program Files (x86)\Tailscale\tailscale.exe'
    )) {
        if (Test-Path -LiteralPath $p) { return $p }
    }
    return $null
}

$ts = Find-Tailscale
if (-not $ts) {
    Write-Host 'Tailscale is not installed on this machine.' -Foreground Yellow
    Write-Host 'Install it from https://tailscale.com/download, sign in, then run this again.'
    Write-RenewLog 'FAILED: Tailscale is not installed'
    exit 1
}

# The machine's own tailnet name. Read from Tailscale rather than assembled by
# hand: the certificate is only valid for the exact name, and a name built from
# a hostname plus a guessed suffix is how a certificate ends up unusable.
$previousEap = $ErrorActionPreference
$ErrorActionPreference = 'Continue'
try {
    $status = & $ts status --json 2>$null | ConvertFrom-Json
} finally {
    $ErrorActionPreference = $previousEap
}
$domain = $status.Self.DNSName
if (-not $domain) {
    Write-Host 'Tailscale is installed but this machine has no tailnet name yet.' -Foreground Yellow
    Write-Host 'Run: tailscale up'
    Write-RenewLog 'FAILED: Tailscale gave no tailnet name (signed out, or not running)'
    exit 1
}
$domain = $domain.TrimEnd('.')
Write-Host "This machine is $domain on your tailnet."

$certFile = Join-Path $tlsDir "$domain.crt"
$keyFile = Join-Path $tlsDir "$domain.key"

Write-Host 'Asking Tailscale for a certificate...'

# EAP dropped to Continue around the native call.
#
# With $ErrorActionPreference = 'Stop', a native command writing to stderr is
# turned into a TERMINATING error, so the script dies on Tailscale's message
# instead of reaching the handling below -- and the person sees a
# NativeCommandError stack rather than the one link that fixes their problem.
# Measured here, on exactly the case this script exists to explain.
$previousEap = $ErrorActionPreference
$ErrorActionPreference = 'Continue'
try {
    # 720h: a certificate with 30 days or more left comes back unchanged, an older one is renewed.
    $out = & $ts cert --min-validity 720h --cert-file $certFile --key-file $keyFile $domain 2>&1 | Out-String
    $ok = ($LASTEXITCODE -eq 0)
} finally {
    $ErrorActionPreference = $previousEap
}

if (-not $ok) {
    Write-RenewLog "FAILED: $($out.Trim())"
    # The one failure worth handling by name, because its message names a
    # product setting rather than an action.
    if ($out -match 'does not support getting TLS certs') {
        Write-Host ''
        Write-Host 'HTTPS is not enabled for your tailnet yet.' -Foreground Yellow
        Write-Host 'That is a switch in the admin console, not on this machine:'
        Write-Host ''
        Write-Host '  https://login.tailscale.com/admin/dns' -Foreground Cyan
        Write-Host '  -> "HTTPS Certificates" -> Enable'
        Write-Host ''
        Write-Host 'Then run this script again. Nothing else needs changing.'
        exit 1
    }

    Write-Host 'Tailscale refused to issue a certificate:' -Foreground Yellow
    Write-Host $out.Trim()
    exit 1
}

# Read back rather than trusting the exit code: a zero exit with an empty file
# is the shape of failure that looks like success, and this repository has met
# it before.
foreach ($f in @($certFile, $keyFile)) {
    if (-not (Test-Path -LiteralPath $f)) {
        Write-Host "Tailscale reported success but $f does not exist." -Foreground Red
        Write-RenewLog "FAILED: $f does not exist"
        exit 1
    }
    if ((Get-Item -LiteralPath $f).Length -eq 0) {
        Write-Host "Tailscale reported success but $f is empty." -Foreground Red
        Write-RenewLog "FAILED: $f is empty"
        exit 1
    }
}

$head = Get-Content -LiteralPath $certFile -TotalCount 1
if ($head -notmatch 'BEGIN CERTIFICATE') {
    Write-Host "$certFile does not look like a certificate (first line: $head)" -Foreground Red
    Write-RenewLog "FAILED: $certFile is not a certificate"
    exit 1
}

# The date is the point of the daily run, so it is read back from the file.
$until = (New-Object Security.Cryptography.X509Certificates.X509Certificate2 $certFile).NotAfter
if ($until -lt (Get-Date).AddDays(29)) {
    Write-Host "Not renewed: the certificate is valid only until $($until.ToString('yyyy-MM-dd'))." -Foreground Red
    Write-RenewLog "FAILED: not renewed, valid only until $($until.ToString('yyyy-MM-dd'))"
    exit 1
}
Write-RenewLog "ok: valid until $($until.ToString('yyyy-MM-dd'))"

# The renewal itself: this script once a day. Without it the certificate ran out
# after 90 days and the desktop window stopped opening (2026-12-19). It runs as
# the signed-in person, like the Senka task: without sign-in Windows asks for an
# administrator, and Senka does not run then either. A missed day is caught up.
$renewTask = 'SenkaHttps'
$taskArgs = "//B //Nologo `"$Root\scripts\run-hidden.vbs`" powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$Root\scripts\enable-https.ps1`""
$known = Get-ScheduledTask -TaskName $renewTask -ErrorAction SilentlyContinue
if ($null -eq $known -or $known.Actions[0].Arguments -ne $taskArgs) {
    try {
        Register-ScheduledTask -TaskName $renewTask -Force `
            -Description 'Renews the HTTPS certificate of Senka before it expires' `
            -Action (New-ScheduledTaskAction -Execute 'wscript.exe' -Argument $taskArgs -WorkingDirectory $Root) `
            -Trigger (New-ScheduledTaskTrigger -Daily -At '12:00') `
            -Settings (New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Minutes 10)) `
            -ErrorAction Stop | Out-Null
    } catch {
        Write-Host "The certificate is there, but its daily renewal could not be set up: $_" -Foreground Red
        Write-RenewLog "FAILED: the daily task $renewTask was not registered: $_"
        exit 1
    }
    Write-Host "Renewed by itself from now on: the $renewTask task, daily at 12:00." -Foreground Green
}

Write-Host ''
Write-Host "Certificate for $domain, valid until $($until.ToString('yyyy-MM-dd'))." -Foreground Green
Write-Host "  $certFile"
Write-Host "  $keyFile"
Write-Host ''
Write-Host 'The daemon serves https when this file is present, and the settings'
Write-Host 'panel builds the phone link under the certificate name rather than'
Write-Host 'the IP address, which is the only name the certificate is valid for.'

if ($Restart) {
    Write-Host ''
    Write-Host 'Restarting the daemon so it picks the certificate up...'
    Stop-ScheduledTask -TaskName 'Senka' -ErrorAction SilentlyContinue
    Start-Sleep -Seconds 3
    Start-ScheduledTask -TaskName 'Senka'
    Start-Sleep -Seconds 12

    # Proven by asking the daemon, not by the task reporting that it started.
    try {
        $r = Invoke-RestMethod "https://$($domain):7777/api/status" -TimeoutSec 20
        Write-Host "https is live: $($r.reach.microphone)" -Foreground Green
    } catch {
        Write-Host "The daemon did not answer over https yet: $($_.Exception.Message)" -Foreground Yellow
        Write-Host 'Check state\daemon.log.'
    }
} else {
    Write-Host ''
    Write-Host 'A daemon already on https loads it by itself within an hour. One on http needs'
    Write-Host 'a restart:  ./scripts/enable-https.ps1 -Restart'
}
