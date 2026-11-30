<#
.SYNOPSIS
  The Linux box on this PC: Ubuntu in WSL, running the check worker.

.DESCRIPTION
  WHY (owner, 2026-11-24): the same tests take ~940 s on Linux and ~12,400 s
  on Windows (durations-senka.json). The box takes the Linux part of a check
  when the second PC and the server are not free.

  Run ONCE, from an elevated PowerShell (installing WSL's Ubuntu asks for it):
    1. installs Ubuntu in WSL when it is not there (`wsl --install`);
    2. inside it, as root: git, curl, procps, the user `runner`, Node 24 in
       /data/tools/node24 (where scripts/check.mjs looks for it), the worker
       (cloud/verify/worker.mjs) as the systemd service senka-verify on port
       8090 -- the same worker the server runs;
    3. nothing else: the box's memory is set in Settings > Computers
       (written to %USERPROFILE%\.wslconfig), and it is turned on for checks
       there too.

  At rest it costs nothing: the worker exits after IDLE_SEC without work and
  WSL stops the box when nothing runs in it. A check that finds it stopped
  starts the service (scripts/check-worker.mjs) and waits for it. ASCII only
  (PowerShell 5.1 reads ANSI).

.EXAMPLE
  ./scripts/install-linux-box.ps1
  ./scripts/install-linux-box.ps1 -Distro Ubuntu-24.04
  ./scripts/install-linux-box.ps1 -CheckMemory
#>
[CmdletBinding()]
param(
    [string]$Distro = 'Ubuntu',
    [int]$Port = 8090,
    [string]$NodeVersion = '24.11.1',
    [switch]$CheckMemory
)
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
if ($CheckMemory) {
    Push-Location -LiteralPath $repo
    try {
        & node --experimental-strip-types --input-type=module -e "import { linuxBoxView } from './src/computers.ts'; import { totalmem } from 'node:os'; const { totalGb, reserveGb, offeredGb, memoryGb } = await linuxBoxView({}); console.log(JSON.stringify({ totalBytes: totalmem(), totalGb, reserveGb, offeredGb, memoryGb }));"
        if ($LASTEXITCODE -ne 0) { throw "the memory check failed (exit $LASTEXITCODE)" }
    } finally {
        Pop-Location
    }
    return
}
$worker = Join-Path $repo 'cloud\verify\worker.mjs'
if (-not (Test-Path -LiteralPath $worker)) { throw "the worker is not at $worker" }

function Get-Distros {
    # wsl -l answers in UTF-16.
    $raw = (& wsl.exe -l -q 2>$null | Out-String) -replace "`0", ''
    return @($raw -split "`r?`n" | ForEach-Object { $_.Trim() } | Where-Object { $_ })
}

if (-not ((Get-Distros) -contains $Distro)) {
    Write-Host "Installing $Distro in WSL (this asks for administrator rights the first time)..." -Foreground Cyan
    & wsl.exe --install -d $Distro --no-launch
    if ($LASTEXITCODE -ne 0) { throw "wsl --install -d $Distro failed (exit $LASTEXITCODE)" }
    # Registered with root as its user: nothing asks for a password here.
    $launcher = Get-Command ("{0}.exe" -f ($Distro -replace '[-.]', '').ToLower()) -ErrorAction SilentlyContinue
    if ($launcher) { & $launcher.Source install --root }
    if (-not ((Get-Distros) -contains $Distro)) {
        Write-Host "$Distro is installed but not registered yet. Restart Windows if it asked, open '$Distro' once from the Start menu, then run this again." -Foreground Yellow
        exit 2
    }
}

$src = (& wsl.exe -d $Distro -u root -- wslpath -a ($worker -replace '\\', '/')).Trim()
$setup = @"
set -e
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq --no-install-recommends git ca-certificates bash procps curl xz-utils util-linux >/dev/null
id runner >/dev/null 2>&1 || useradd -m runner
mkdir -p /data/tools /opt/senka-verify
if [ ! -x /data/tools/node24/bin/node ]; then
  curl -fsSL https://nodejs.org/dist/v$NodeVersion/node-v$NodeVersion-linux-x64.tar.xz -o /tmp/node.tar.xz
  mkdir -p /data/tools/node24 && tar -xJf /tmp/node.tar.xz -C /data/tools/node24 --strip-components=1 && rm -f /tmp/node.tar.xz
fi
git config --system --add safe.directory '*' || true
cp '$src' /opt/senka-verify/worker.mjs
grep -q '^systemd=true' /etc/wsl.conf 2>/dev/null || printf '[boot]\nsystemd=true\n' >> /etc/wsl.conf
cat > /etc/systemd/system/senka-verify.service <<'UNIT'
[Unit]
Description=Senka check worker (Linux box on this PC)
[Service]
Environment=PORT=$Port VERIFY_DATA=/data VERIFY_RUN_AS=runner IDLE_SEC=600 FLY_MACHINE_ID=linux-box PATH=/data/tools/node24/bin:/usr/local/bin:/usr/bin:/bin
ExecStart=/data/tools/node24/bin/node /opt/senka-verify/worker.mjs
Restart=on-failure
[Install]
WantedBy=multi-user.target
UNIT
echo ok
"@
Write-Host "Setting up the worker inside $Distro..." -Foreground Cyan
$setup -replace "`r", '' | & wsl.exe -d $Distro -u root -- bash -s
if ($LASTEXITCODE -ne 0) { throw "the setup inside $Distro failed (exit $LASTEXITCODE)" }
# systemd starts only after the box restarts with wsl.conf read.
& wsl.exe --terminate $Distro | Out-Null
& wsl.exe -d $Distro -u root -- systemctl enable --now senka-verify | Out-Null
Start-Sleep -Seconds 3
try {
    $h = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/haves?repo=senka" -TimeoutSec 10
    Write-Host "The Linux box answers as '$($h.machine)' on port $Port." -Foreground Green
    Write-Host 'Next: Settings > Computers -- set its memory, then turn it on for checks.'
} catch {
    Write-Host "The worker does not answer on port $Port yet ($($_.Exception.Message)). Check: wsl -d $Distro -u root -- systemctl status senka-verify" -Foreground Yellow
    exit 1
}
