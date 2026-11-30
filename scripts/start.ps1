<#
.SYNOPSIS
  Start the Senka daemon with provider keys passed by reference.

.DESCRIPTION
  Wraps the launch so the owner never types a key and never has to remember which
  key name belongs to which vendor. DeepSeek is called on its own platform
  (api.deepseek.com), with DEEPSEEK_API_KEY.

  Keys are injected into the child process by scripts/secrets.ps1 in the stvorio
  repo. Nothing here reads a value, and a missing key means that provider is not
  offered rather than failing on first use.

.PARAMETER Port
  Port to listen on. Loopback only.

.PARAMETER Keys
  Key NAMES to inject. Defaults to every provider this machine has.

.EXAMPLE
  ./scripts/start.ps1
  ./scripts/start.ps1 -Port 8000 -Keys DEEPSEEK_API_KEY
#>
[CmdletBinding()]
param(
    [int]$Port = 7777,
    # Only Kimi (subscription) and DeepSeek keys; Claude and GPT use their CLIs.
    [string[]]$Keys = @('KIMI_CODING_API_KEY', 'DEEPSEEK_API_KEY')
)

$ErrorActionPreference = 'Stop'

$here = Split-Path -Parent $PSScriptRoot
$secrets = Join-Path $env:USERPROFILE 'Documents\GitHub\stvorio-development\scripts\secrets.ps1'

if (-not (Test-Path -LiteralPath $secrets)) {
    Write-Host "secrets.ps1 not found at $secrets" -Foreground Red
    Write-Host 'Set the path, or export the key names yourself before starting.' -Foreground Yellow
    exit 1
}

$env:SENKA_PORT = "$Port"
Write-Host "Senka starting on http://127.0.0.1:$Port" -Foreground Cyan
Write-Host "keys by reference: $($Keys -join ', ')" -Foreground DarkGray

# A key that is not in the vault makes secrets.ps1 fail the whole launch, which
# would be worse than starting with fewer providers. Each is resolved on its own
# and the ones that resolve are the ones injected.
$available = @()
foreach ($k in $Keys) {
    # try/catch: secrets.ps1 THROWS on a missing key, and a terminating error is
    # not caught by $ErrorActionPreference. Without this the first absent key
    # kills the launcher instead of skipping one provider.
    $ok = $false
    try {
        & $secrets run -Keys $k -- powershell -NoProfile -Command "exit 0" 2>$null | Out-Null
        $ok = ($LASTEXITCODE -eq 0)
    } catch { $ok = $false }
    if ($ok) { $available += $k } else { Write-Host "  (no $k in the vault -- that provider will be offered only if the variable is already set)" -Foreground DarkGray }
}

if ($available.Count -eq 0) {
    Write-Host 'No provider key resolved. The daemon will start but offer nothing.' -Foreground Yellow
    & node --experimental-strip-types (Join-Path $here 'src\daemon.ts')
    exit $LASTEXITCODE
}

& $secrets run -Keys $available -- node --experimental-strip-types (Join-Path $here 'src\daemon.ts')
exit $LASTEXITCODE
