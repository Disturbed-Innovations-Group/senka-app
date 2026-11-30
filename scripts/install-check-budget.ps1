<#
.SYNOPSIS
  Put EVERY proof on this computer into the one check budget.

.DESCRIPTION
  Senka's own proof (scripts/proof.ps1) loads scripts/check-budget.ps1 from its
  tree. Every other proof here -- the hook proof the merge queue runs, Stvorio's
  proof, heavy.ps1 -- dot-sources %USERPROFILE%\.claude\bin\test-slot.ps1: two
  "slots" that know nothing of the budget, so a Stvorio suite runs beside a
  full budget of Senka checks.

  This replaces that file with a POINTER to the budget library in a Senka
  checkout -- by default the live one (<main checkout>-wt\live, which follows
  `main`). Nothing is copied, so there are never two versions: the library on
  this computer is the one the owner shipped. The old names (Enter-TestSlot,
  Exit-TestSlot, Enter-WindowsSuiteSlot, Exit-WindowsSuiteSlot) are in the
  library, so those callers change nothing: they wait in the same line and
  count against the same share of the processors.

  The old file is kept as test-slot.legacy.ps1. The pointer uses it whenever
  the library is not there or does not load -- so installing BEFORE the library
  is shipped changes nothing, and the budget starts with the ship.
  -Uninstall puts the old file back. ASCII only (PowerShell 5.1 reads ANSI).

.EXAMPLE
  ./scripts/install-check-budget.ps1
  ./scripts/install-check-budget.ps1 -Source C:\path\to\a\senka\checkout
  ./scripts/install-check-budget.ps1 -Uninstall
#>
[CmdletBinding()]
param(
    [string]$BinDir = (Join-Path $env:USERPROFILE '.claude\bin'),
    # The Senka checkout whose scripts\check-budget.ps1 every proof loads.
    [string]$Source = '',
    [switch]$Uninstall
)
$ErrorActionPreference = 'Stop'
$marker = '# check-budget pointer'
$slot = Join-Path $BinDir 'test-slot.ps1'
$legacy = Join-Path $BinDir 'test-slot.legacy.ps1'

function Test-Pointer([string]$Path) {
    return (Test-Path -LiteralPath $Path) -and ([IO.File]::ReadAllText($Path) -like "$marker*")
}

if ($Uninstall) {
    if (-not (Test-Pointer $slot)) { Write-Host "install-check-budget: $slot is not the pointer -- nothing to undo."; exit 0 }
    if (-not (Test-Path -LiteralPath $legacy)) { Write-Host "install-check-budget: $legacy is missing -- cannot put the old library back; nothing changed."; exit 1 }
    Copy-Item -LiteralPath $legacy -Destination $slot -Force
    Write-Host "install-check-budget: the old two-slot library is back in $slot."
    exit 0
}

if (-not $Source) {
    # The live checkout: beside the main one, where `main` is what runs.
    $common = (& git -C $PSScriptRoot rev-parse --path-format=absolute --git-common-dir 2>$null | Out-String).Trim()
    if ($common) { $Source = Join-Path ((Split-Path -Parent ($common -replace '/', '\')) + '-wt') 'live' }
}
if (-not $Source) { Write-Host 'install-check-budget: no -Source given and the live checkout could not be found -- nothing changed.'; exit 1 }
$lib = Join-Path $Source 'scripts\check-budget.ps1'
if ($lib -match "['`r`n]") { Write-Host "install-check-budget: $lib cannot be written into the pointer -- nothing changed."; exit 1 }
if (-not (Test-Path -LiteralPath $BinDir)) { New-Item -ItemType Directory -Force -Path $BinDir | Out-Null }

if ((Test-Path -LiteralPath $slot) -and -not (Test-Pointer $slot)) {
    # Kept once: a second run must not overwrite the real old file with the pointer.
    if (-not (Test-Path -LiteralPath $legacy)) { Copy-Item -LiteralPath $slot -Destination $legacy }
}
$pointer = @(
    "$marker (installed by the Senka repository: scripts/install-check-budget.ps1).",
    '# Every proof on this computer that dot-sources this file waits in ONE line',
    '# and counts against ONE share of the processors: the check budget, loaded',
    '# from the Senka checkout below. The old two-slot library is kept beside this',
    '# file as test-slot.legacy.ps1 and is used when the budget library is not',
    '# there or does not load (before it is shipped; a checkout mid-update).',
    '# ASCII only.',
    "`$__checkBudgetLib = '$lib'",
    '$__checkBudgetOk = $false',
    'if (Test-Path -LiteralPath $__checkBudgetLib) {',
    '    try { . $__checkBudgetLib; $__checkBudgetOk = @(Get-Command Enter-TestSlot, Exit-TestSlot, Enter-WindowsSuiteSlot, Exit-WindowsSuiteSlot -ErrorAction SilentlyContinue).Count -eq 4 }',
    '    catch { Write-Host "test-slot: $__checkBudgetLib did not load ($($_.Exception.Message)) -- using the old two-slot library" }',
    '}',
    'if (-not $__checkBudgetOk) {',
    '    $__checkBudgetOld = Join-Path $PSScriptRoot ''test-slot.legacy.ps1''',
    '    if (Test-Path -LiteralPath $__checkBudgetOld) { . $__checkBudgetOld }',
    '    else {',
    '        # Neither library: said, and the caller runs without a place in line (as when this file was absent).',
    '        Write-Host ''test-slot: no budget library and no old one -- running without a place in line''',
    '        function Enter-TestSlot { return $null }',
    '        function Exit-TestSlot($Slot) { }',
    '        function Enter-WindowsSuiteSlot { return $null }',
    '        function Exit-WindowsSuiteSlot($Slot) { }',
    '    }',
    '}'
) -join "`r`n"
$tmp = "$slot.$PID.tmp"
[IO.File]::WriteAllText($tmp, $pointer + "`r`n", [Text.Encoding]::ASCII)
Move-Item -LiteralPath $tmp -Destination $slot -Force

# Read back by loading it the way a proof does, in a fresh process.
$probe = "`$ErrorActionPreference = 'Stop'; . '$slot'; `$missing = @('Enter-TestSlot', 'Exit-TestSlot') | Where-Object { -not (Get-Command `$_ -ErrorAction SilentlyContinue) }; if (`$missing) { 'MISSING ' + (`$missing -join ', '); exit 1 }; if (Get-Command Enter-CheckBudget -ErrorAction SilentlyContinue) { `$b = Get-CheckBudget; 'BUDGET ' + `$b.Threads + ' of ' + `$b.Logical + ' threads (' + `$b.Percent + '%)' } else { 'LEGACY' }"
$said = (& powershell -NoProfile -ExecutionPolicy Bypass -Command $probe 2>&1 | Out-String).Trim()
if ($LASTEXITCODE -ne 0) {
    Write-Host "install-check-budget: the pointer does not load ($said) -- putting the old file back."
    if (Test-Path -LiteralPath $legacy) { Copy-Item -LiteralPath $legacy -Destination $slot -Force }
    exit 1
}
if ($said -match 'BUDGET (.+)$') { Write-Host "install-check-budget: every proof on this computer now uses the check budget -- $($Matches[1])" }
else { Write-Host "install-check-budget: the pointer is in place, and proofs still use the old two slots: $lib is not there yet. The budget starts the moment that checkout has it (after the ship)." }
Write-Host "  library  $lib"
Write-Host "  pointer  $slot  (old file kept as $legacy)"
exit 0
