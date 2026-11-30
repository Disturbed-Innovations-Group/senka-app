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
    [switch]$Restart
)

$ErrorActionPreference = 'Stop'

$repoRoot = Split-Path -Parent $PSScriptRoot
$tlsDir = Join-Path $repoRoot 'state\tls'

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
    exit 1
}
$domain = $domain.TrimEnd('.')
Write-Host "This machine is $domain on your tailnet."

New-Item -ItemType Directory -Force -Path $tlsDir | Out-Null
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
    $out = & $ts cert --cert-file $certFile --key-file $keyFile $domain 2>&1 | Out-String
    $ok = ($LASTEXITCODE -eq 0)
} finally {
    $ErrorActionPreference = $previousEap
}

if (-not $ok) {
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
        exit 1
    }
    if ((Get-Item -LiteralPath $f).Length -eq 0) {
        Write-Host "Tailscale reported success but $f is empty." -Foreground Red
        exit 1
    }
}

$head = Get-Content -LiteralPath $certFile -TotalCount 1
if ($head -notmatch 'BEGIN CERTIFICATE') {
    Write-Host "$certFile does not look like a certificate (first line: $head)" -Foreground Red
    exit 1
}

Write-Host ''
Write-Host "Certificate written for $domain." -Foreground Green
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
    Write-Host 'Restart the daemon to pick it up:  ./scripts/enable-https.ps1 -Restart'
}
