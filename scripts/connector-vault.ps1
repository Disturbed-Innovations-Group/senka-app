<#
.SYNOPSIS
  Store or remove ONE Senka connector token in the existing DPAPI vault,
  without a human at the keyboard.

.DESCRIPTION
  The daemon receives an OAuth refresh token and must keep it where every other
  secret on this machine lives (vault.dpapi.json), but the interactive tool
  (secrets.ps1 set) reads the value only from the keyboard. This script is the
  non-interactive writer for exactly one kind of value: a Senka connector token.

  It adds no crypto and no file logic of its own -- it dot-sources the shared
  primitives (~/.claude/scripts/secrets-core.ps1) the same way
  rotate-supabase-key.ps1 does, so the vault keeps ONE writer format.

  The VALUE travels only through stdin, one line. It is never an argument, an
  environment variable, a file, or a line of output -- on purpose, so a process
  list, the daemon log or a transcript can show the name and never the value.

  .EXAMPLE
    powershell -NoProfile -File scripts/connector-vault.ps1 -Action store -Name GOOGLE_SENKA_REFRESH_TOKEN
    <value pasted on stdin>

  .EXAMPLE
    powershell -NoProfile -File scripts/connector-vault.ps1 -Action remove -Name GOOGLE_SENKA_REFRESH_TOKEN
#>
param(
    [Parameter(Mandatory)][ValidateSet('store', 'remove')][string]$Action,
    [Parameter(Mandatory)][string]$Name,
    [string]$VaultPath
)

$ErrorActionPreference = 'Stop'

# An error message must never carry the value, so a failure here says only the
# type of the error and the key name -- nothing that could have held the value.
function Fail {
    param([string]$What)
    [Console]::Error.WriteLine("connector-vault: $Name $Action failed: $What")
    exit 1
}

if (-not $VaultPath) {
    $VaultPath = Join-Path $env:USERPROFILE '.claude\secrets\vault.dpapi.json'
}

$core = Join-Path $env:USERPROFILE '.claude\scripts\secrets-core.ps1'
if (-not (Test-Path -LiteralPath $core)) {
    Fail "the vault primitives are missing at $core (restore ~/.claude/scripts/)"
}
. $core

if ($Action -eq 'remove') {
    $vault = Read-VaultFile -Path $VaultPath
    if ($vault.ContainsKey($Name)) {
        $vault.Remove($Name)
        Write-VaultFile -Vault $vault -Path $VaultPath
        Write-Output "removed $Name"
    } else {
        Write-Output "absent $Name"
    }
    exit 0
}

# --- store ---------------------------------------------------------------
$plain = [Console]::In.ReadLine()
if ($null -eq $plain) { $plain = '' }
$plain = $plain.Trim()

if ([string]::IsNullOrWhiteSpace($plain)) {
    Fail "empty value on stdin; nothing stored"
}

try {
    # A vault whose file has real content but reads back EMPTY must never be
    # overwritten: the first Connect would replace every secret already in it
    # with this one key. Only a file that is genuinely an EMPTY JSON OBJECT
    # ({} or the pretty-printed { }) may be written into -- that is the shape
    # Write-VaultFile leaves after the last key is removed.
    $raw = ''
    if (Test-Path -LiteralPath $VaultPath) {
        $raw = Get-Content -LiteralPath $VaultPath -Raw -Encoding utf8
    }
    $raw = $raw.Trim()
    $legitEmpty = [string]::IsNullOrWhiteSpace($raw)
    if (-not $legitEmpty) {
        try {
            $parsed = $raw | ConvertFrom-Json
            $legitEmpty = ($null -ne $parsed) -and ($parsed -is [pscustomobject]) -and (@($parsed.PSObject.Properties).Count -eq 0)
        } catch {
            $legitEmpty = $false
        }
    }
    $vault = Read-VaultFile -Path $VaultPath
    if (-not $legitEmpty -and $vault.Count -eq 0) {
        Fail "the vault file has content but reads as empty; refusing to overwrite it"
    }
    $sealed = Protect-VaultValue -Plain $plain
    $vault[$Name] = [pscustomobject]@{
        sealed  = $sealed
        note    = 'Senka connector'
        updated = (Get-Date -Format 'yyyy-MM-dd')
    }
    Write-VaultFile -Vault $vault -Path $VaultPath

    # A write that silently lost the value (or landed beside a concurrent
    # write) must not be reported as stored: read the file back and confirm
    # the key is there and the total did not shrink.
    $after = Read-VaultFile -Path $VaultPath
    if (-not $after.ContainsKey($Name) -or $null -eq $after[$Name].sealed -or '' -eq [string]$after[$Name].sealed) {
        Fail "verification after write did not find the key"
    }
    if ($after.Count -lt $vault.Count) {
        Fail "verification after write found fewer keys than before (a concurrent write)"
    }
} catch {
    Fail $_.Exception.GetType().Name
}

Write-Output "stored $Name len $($plain.Length)"
exit 0
