<#
.SYNOPSIS
  Make the daemon reachable from your phone, over Tailscale only.

.DESCRIPTION
  This daemon runs shell commands. Bound to loopback that is fine; reachable from
  the internet it is remote code execution with a chat box, and it has no
  authentication of its own. So the only exposure this script will set up is a
  private network:

    Tailscale  a private mesh between your own devices. Nothing is opened to the
               internet, no port is forwarded, and the phone reaches the PC as if
               they shared a room.

  It deliberately refuses to bind to 0.0.0.0 unless Tailscale is actually
  present. Measured 2026-09-18: Tailscale was not installed on this machine, so
  the first run of this script can only tell you to install it.

  LAN-only mode (-Lan) binds to the local network instead. Use it if the phone is
  on the same Wi-Fi and you do not want another program; understand that anyone
  else on that Wi-Fi can then reach the daemon.

.PARAMETER Lan
  Bind to the local network rather than requiring Tailscale.

.PARAMETER Off
  Go back to loopback only.

.EXAMPLE
  ./scripts/enable-remote.ps1          # Tailscale
  ./scripts/enable-remote.ps1 -Lan     # same Wi-Fi, no extra software
  ./scripts/enable-remote.ps1 -Off     # back to this machine only
#>
[CmdletBinding()]
param(
    [switch]$Lan,
    [switch]$Off,
    [int]$Port = 7777
)

$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot

function Show-Url([string]$host_, [string]$how) {
    Write-Host ''
    Write-Host "  http://${host_}:$Port" -Foreground Cyan
    Write-Host "  ($how)" -Foreground DarkGray
}

<#
.SYNOPSIS
  Confirm a token exists in the vault, without ever reading its value.

.DESCRIPTION
  The daemon itself refuses a non-loopback bind with no token, but it refuses at
  START -- inside a scheduled task, where the failure is a line in a log nobody
  is watching. From the owner's side that looks like "the remote link does not
  work", which is the least useful way to learn this.

  So this checks first, and says what to do. `secrets.ps1 run` only proves the
  key resolves; the value is never printed, never returned, never passed here.
#>
function Test-TokenPresent {
    $secrets = Join-Path $env:USERPROFILE 'Documents\GitHub\stvorio-development\scripts\secrets.ps1'
    if (-not (Test-Path -LiteralPath $secrets)) { return $false }
    try {
        & $secrets run -Keys FABLE_TOKEN -- powershell -NoProfile -Command "exit 0" 2>$null | Out-Null
        return ($LASTEXITCODE -eq 0)
    } catch {
        return $false
    }
}

function Assert-Token {
    if (Test-TokenPresent) { return }

    Write-Host ''
    Write-Host 'There is no FABLE_TOKEN in the vault.' -Foreground Yellow
    Write-Host ''
    Write-Host 'This daemon runs shell commands. Reachable from another machine with no' -Foreground White
    Write-Host 'token, it is a remote shell with a chat box -- so it will refuse to start.' -Foreground White
    Write-Host ''
    Write-Host 'Make one and store it (you paste the value; nothing here reads it):' -Foreground White
    Write-Host '  $t = [Convert]::ToBase64String((1..32 | ForEach-Object { Get-Random -Max 256 }))' -Foreground Cyan
    Write-Host '  ./scripts/secrets.ps1 set FABLE_TOKEN' -Foreground Cyan
    Write-Host ''
    Write-Host 'Then run this script again. On the phone, open the link once with' -Foreground DarkGray
    Write-Host '?token=<the value> and the browser remembers it.' -Foreground DarkGray
    exit 1
}

if ($Off) {
    & (Join-Path $PSScriptRoot 'install-service.ps1') -Port $Port -Bind '127.0.0.1'
    Write-Host 'Back to loopback only. Nothing outside this machine can reach it.' -Foreground Green
    exit 0
}

# ------------------------------------------------------------------ Tailscale
if (-not $Lan) {
    # PATH is not enough. The installer adds Tailscale to the machine PATH, but a
    # shell that was already running does not see it -- and neither does any
    # process it started. Measured 2026-09-19: Tailscale was installed, signed in
    # and reachable at 100.64.0.10, and this script still reported it missing,
    # which reads as "the install failed" rather than "reopen your terminal".
    $tsExe = $null
    $onPath = Get-Command tailscale -ErrorAction SilentlyContinue
    if ($null -ne $onPath) {
        $tsExe = $onPath.Source
    } else {
        foreach ($candidate in @(
            (Join-Path $env:ProgramFiles 'Tailscale\tailscale.exe'),
            (Join-Path ${env:ProgramFiles(x86)} 'Tailscale\tailscale.exe')
        )) {
            if ($candidate -and (Test-Path -LiteralPath $candidate)) { $tsExe = $candidate; break }
        }
    }

    if ($null -eq $tsExe) {
        Write-Host 'Tailscale is not installed.' -Foreground Yellow
        Write-Host ''
        Write-Host 'Install it on BOTH devices, then run this script again:' -Foreground White
        Write-Host '  PC    : winget install Tailscale.Tailscale' -Foreground Cyan
        Write-Host '  Phone : the Tailscale app, signed in with the same account' -Foreground Cyan
        Write-Host ''
        Write-Host 'Sign in on the PC once, and the two devices see each other.' -Foreground DarkGray
        Write-Host 'No port is opened to the internet; nothing is forwarded on your router.' -Foreground DarkGray
        Write-Host ''
        Write-Host 'If you would rather not install anything and the phone is on the same' -Foreground DarkGray
        Write-Host 'Wi-Fi, run:  ./scripts/enable-remote.ps1 -Lan' -Foreground DarkGray
        exit 1
    }

    # `tailscale ip -4` prints the address only when the machine is signed in and
    # connected, so it doubles as the readiness check.
    $tsIp = (& $tsExe ip -4 2>$null | Select-Object -First 1)
    if ([string]::IsNullOrWhiteSpace($tsIp)) {
        Write-Host 'Tailscale is installed but not connected.' -Foreground Yellow
        Write-Host 'Run:  tailscale up' -Foreground Cyan
        exit 1
    }

    Assert-Token
    & (Join-Path $PSScriptRoot 'install-service.ps1') -Port $Port -Bind '0.0.0.0'
    if ($LASTEXITCODE -ne 0) {
        Write-Host ''
        Write-Host 'The daemon did not come up. Not printing an address for something that is not there.' -Foreground Red
        exit 1
    }

    # The firewall rule was missing from this branch: only the LAN one created
    # it, so a Tailscale setup bound correctly and was still refused by Windows
    # before the daemon ever saw the connection. Measured 2026-09-19 -- curl to
    # the 100.x address returned nothing at all, not even a 401.
    #
    # Scoped to the Tailscale interface's profile. Tailscale registers its
    # adapter as Private, so a coffee shop's Public network is untouched.
    $ruleName = "Senka ($Port)"
    if ($null -eq (Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue)) {
        try {
            New-NetFirewallRule -DisplayName $ruleName -Direction Inbound -Action Allow `
                -Protocol TCP -LocalPort $Port -Profile Private | Out-Null
            Write-Host "  opened the firewall for port $Port on private networks" -Foreground DarkGray
        } catch {
            Write-Host ''
            Write-Host "Could not add the firewall rule: $_" -Foreground Yellow
            Write-Host 'Run this script from an ADMIN PowerShell, or the phone will not connect.' -Foreground Yellow
        }
    }

    Write-Host ''
    Write-Host 'Reachable from your devices on Tailscale:' -Foreground Green
    Show-Url $tsIp.Trim() 'Tailscale address -- works anywhere, on any network'
    $name = (& $tsExe status --self --json 2>$null | ConvertFrom-Json -ErrorAction SilentlyContinue)
    if ($null -ne $name -and $name.Self.DNSName) {
        Show-Url ($name.Self.DNSName.TrimEnd('.')) 'Tailscale name -- easier to type'
    }
    Write-Host ''
    Write-Host 'Two things stand between this and the open internet:' -Foreground Green
    Write-Host '  - Tailscale admits nothing but your own signed-in devices.' -Foreground DarkGray
    Write-Host '  - Every request from another machine must carry the token.' -Foreground DarkGray
    Write-Host ''
    Write-Host 'On the phone, open the link once with ?token=<value> appended. The' -Foreground DarkGray
    Write-Host 'browser keeps it and strips it from the address bar.' -Foreground DarkGray
    exit 0
}

# ------------------------------------------------------------------------ LAN
$ip = (Get-NetIPAddress -AddressFamily IPv4 |
    Where-Object {
        $_.IPAddress -notlike '127.*' -and
        $_.IPAddress -notlike '169.254.*' -and
        $_.InterfaceAlias -notlike '*WSL*' -and
        $_.InterfaceAlias -notlike '*Default Switch*'
    } |
    Select-Object -First 1 -ExpandProperty IPAddress)

if ([string]::IsNullOrWhiteSpace($ip)) {
    Write-Host 'No usable local address found.' -Foreground Red
    exit 1
}

Assert-Token
& (Join-Path $PSScriptRoot 'install-service.ps1') -Port $Port -Bind '0.0.0.0'

# The firewall rule is scoped to the private profile: a public network (a cafe,
# a hotel) must not suddenly expose a shell.
$ruleName = "Senka ($Port)"
if ($null -eq (Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue)) {
    try {
        New-NetFirewallRule -DisplayName $ruleName -Direction Inbound -Action Allow `
            -Protocol TCP -LocalPort $Port -Profile Private | Out-Null
        Write-Host "Firewall rule added for private networks only." -Foreground DarkGray
    } catch {
        Write-Host "Could not add the firewall rule (needs an elevated shell):" -Foreground Yellow
        Write-Host "  New-NetFirewallRule -DisplayName '$ruleName' -Direction Inbound -Action Allow -Protocol TCP -LocalPort $Port -Profile Private" -Foreground Cyan
    }
}

Write-Host ''
Write-Host 'Reachable on this Wi-Fi:' -Foreground Green
Show-Url $ip 'same network only'
Write-Host ''
Write-Host 'ANYONE on this Wi-Fi can reach it, and the daemon runs shell commands' -Foreground Yellow
Write-Host 'with no password. Fine at home; never on a network you do not own.' -Foreground Yellow
Write-Host 'Turn it off with:  ./scripts/enable-remote.ps1 -Off' -Foreground DarkGray
