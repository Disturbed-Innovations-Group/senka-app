<#
.SYNOPSIS
  Run one command inside this computer's check budget (scripts/check-budget.ps1).

.DESCRIPTION
  For checks that are not a proof: `npm run test:files -- <files>` goes through
  scripts/check.mjs, which starts itself again through this script when it is
  not already inside a holder. The command waits for its threads, runs under
  a hard CPU cap of exactly that share with SENKA_CHECK_THREADS telling it how
  many tests to run at a time, and hands the threads back when it ends.

  The command travels as base64 of a JSON array (program, then arguments):
  PowerShell's own argument parsing reads `--list` as a parameter of THIS
  script, and `--` as an ambiguous one (measured 2026-11-20).

  Exit code: the command's own. 75 = no room in the budget within the wait --
  nothing ran, so it says nothing about the code.

  ASCII only: Windows PowerShell 5.1 reads .ps1 as ANSI.
#>
param(
    [int]$Threads = 0,
    [string]$What = '',
    [Parameter(Mandatory = $true)][string]$CommandB64
)
$ErrorActionPreference = 'Continue'
$Command = @()
try {
    # Into a variable first: PS 5.1's ConvertFrom-Json hands a top-level array
    # down the pipeline as ONE object.
    $parsed = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($CommandB64)) | ConvertFrom-Json
    $Command = @($parsed | ForEach-Object { [string]$_ })
} catch { Write-Host "check-run: the command is unreadable ($($_.Exception.Message))"; exit 2 }
if ($Command.Count -eq 0) { Write-Host 'check-run: no command given'; exit 2 }

$lib = Join-Path $PSScriptRoot 'check-budget.ps1'
if (-not (Test-Path -LiteralPath $lib)) { Write-Host "check-run: $lib is missing -- cannot run inside the check budget"; exit 2 }
. $lib
$ticket = Enter-CheckBudget -Threads $Threads -What $What
if ($null -eq $ticket -and $script:CheckBudgetOutcome -in @('timeout', 'error')) {
    Write-Host "check-run: no room in this computer's check budget -- $script:CheckBudgetWhy. Nothing ran; try again when the checks ahead end."
    exit 75
}
$code = 1
try {
    $rest = @($Command | Select-Object -Skip 1)
    # Cleared first: a command that sets no exit code must not hand back an older one.
    $global:LASTEXITCODE = $null
    & $Command[0] @rest
    $ran = $?
    $code = if ($null -ne $LASTEXITCODE) { $LASTEXITCODE } elseif ($ran) { 0 } else { 1 }
} finally {
    $null = Exit-CheckBudget $ticket @{ scope = 'hand' }
}
exit $code
