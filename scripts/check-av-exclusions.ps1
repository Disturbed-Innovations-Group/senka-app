<#
.SYNOPSIS
  Keep Windows Defender's real-time scan off the folders checks write to --
  and off nothing else.

.DESCRIPTION
  The check budget (scripts/check-budget.ps1) caps what the CHECKS use. The
  antivirus that scans every file they write is outside that cap: measured
  2026-11-20, beside three running checks it took about four processor
  threads. The owner's decision the same day: exclude the folders of the
  checks and the work copies of the code -- exactly those.

  What is excluded (each must exist, and each is printed before anything
  changes):
    * the tests' temp folder   <parent of %TEMP%>\senka-test-tmp
    * this repository          its main checkout and <main checkout>-wt
    * every -Repo given        the same two folders for that repository

  Never a drive, the user's profile, Windows or Program Files, or a folder
  less than three levels deep: such a path is refused and NOTHING is changed.

  Needs an elevated PowerShell: Defender's settings are the administrator's.
  -Elevate asks Windows for that (the UAC prompt on the owner's screen) and
  reads the result back. -Remove takes the same folders off the list.
  The list as Defender holds it afterwards is printed (and written to
  -ResultFile). ASCII only (PowerShell 5.1 reads ANSI).

.EXAMPLE
  ./scripts/check-av-exclusions.ps1 -Repo C:\Users\me\Documents\GitHub\stvorio-development -Elevate
#>
[CmdletBinding()]
param(
    [string[]]$Repo = @(),
    [switch]$Remove,
    [switch]$Elevate,
    [string]$ResultFile = ''
)
$ErrorActionPreference = 'Stop'

function Get-LongPath([string]$Path) {
    # %TEMP% is an 8.3 name here (C:\Users\USERNA~1\...); Defender is given the real one.
    try { return (Get-Item -LiteralPath $Path -Force).FullName.TrimEnd('\') } catch { return $null }
}

function Get-RepoFolders([string]$Dir) {
    # Local: under 'Stop', git's own stderr ("not a git repository") would end the script before the sentence below.
    $ErrorActionPreference = 'Continue'
    $common = (& git -C $Dir rev-parse --path-format=absolute --git-common-dir 2>$null | Out-String).Trim()
    if (-not $common) { Write-Host "REFUSED: $Dir is not a git repository. Nothing was changed."; exit 2 }
    $common = ($common -replace '/', '\').TrimEnd('\')
    # An ordinary checkout only: the "main checkout" of a bare repository would be its parent -- any folder at all.
    if ((Split-Path -Leaf $common) -ne '.git') { Write-Host "REFUSED: $Dir is not an ordinary checkout (its git folder is $common). Nothing was changed."; exit 2 }
    $main = Split-Path -Parent $common
    return @($main, "$main-wt")
}

$wanted = @(Join-Path (Split-Path -Parent ([IO.Path]::GetTempPath().TrimEnd('\'))) 'senka-test-tmp')
$wanted += Get-RepoFolders $PSScriptRoot
foreach ($r in $Repo) { $wanted += Get-RepoFolders $r }

$profileDir = (Get-LongPath $env:USERPROFILE)
# Never these, nor a folder that contains one of them.
$never = @(
    $profileDir, (Get-LongPath $env:SystemRoot), (Get-LongPath $env:ProgramFiles), (Get-LongPath ${env:ProgramFiles(x86)}), (Get-LongPath $env:ProgramData),
    (Get-LongPath ([Environment]::GetFolderPath('MyDocuments'))), (Get-LongPath ([Environment]::GetFolderPath('DesktopDirectory'))),
    (Get-LongPath (Join-Path $env:USERPROFILE 'Downloads')), (Get-LongPath $env:APPDATA), (Get-LongPath $env:LOCALAPPDATA)
) | Where-Object { $_ }
$paths = @()
foreach ($w in $wanted) {
    $p = Get-LongPath $w
    if (-not $p) { Write-Host "  (not there, left out: $w)"; continue }
    $levels = @($p.Split('\') | Where-Object { $_ -ne '' }).Count - 1
    $broad = $levels -lt 3
    foreach ($n in $never) { if ($p -ieq $n -or $n.StartsWith($p + '\', [StringComparison]::OrdinalIgnoreCase)) { $broad = $true } }
    if ($broad) { Write-Host "REFUSED: $p is too broad to exclude from the antivirus (a drive, a profile, Documents, Desktop, Downloads, AppData, a system folder, or less than three levels deep). Nothing was changed."; exit 2 }
    if ($paths -notcontains $p) { $paths += $p }
}
if ($paths.Count -eq 0) { Write-Host 'Nothing to exclude: none of the folders exists.'; exit 0 }

Write-Host "$(if ($Remove) { 'Taking off' } else { 'Putting on' }) Defender's exclusion list -- these $($paths.Count) folder(s) and nothing else:"
foreach ($p in $paths) { Write-Host "  $p" }

$admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $admin) {
    if (-not $Elevate) {
        Write-Host 'NOT DONE: this PowerShell is not elevated, and Defender''s settings are the administrator''s. Run it again with -Elevate (Windows asks for consent), or from an administrator PowerShell.'
        exit 5
    }
    $out = Join-Path ([IO.Path]::GetTempPath()) ("senka-av-" + [guid]::NewGuid().ToString('N').Substring(0, 8) + '.txt')
    $argv = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$PSCommandPath`"", '-ResultFile', "`"$out`"")
    foreach ($r in $Repo) { $argv += @('-Repo', "`"$r`"") }
    if ($Remove) { $argv += '-Remove' }
    try {
        $p = Start-Process -FilePath 'powershell.exe' -ArgumentList $argv -Verb RunAs -WindowStyle Hidden -PassThru -Wait
    } catch {
        Write-Host "NOT DONE: Windows did not grant administrator rights ($($_.Exception.Message)). Nothing was changed."
        exit 5
    }
    if (-not (Test-Path -LiteralPath $out)) {
        # Its exit code alone proves nothing about Defender's list.
        Write-Host "NOT DONE: the elevated run left no result (exit $($p.ExitCode)) -- what is on Defender's list now is not known."
        exit 1
    }
    $lines = @(Get-Content -LiteralPath $out)
    Remove-Item -LiteralPath $out -Force -ErrorAction SilentlyContinue
    foreach ($l in $lines) { Write-Host $l }
    if ($ResultFile) { [IO.File]::WriteAllLines($ResultFile, [string[]]$lines) }
    exit $p.ExitCode
}

$said = @()
try {
    if ($Remove) { Remove-MpPreference -ExclusionPath $paths } else { Add-MpPreference -ExclusionPath $paths }
    # Read back from Defender itself: what is on its list now.
    $now = @((Get-MpPreference).ExclusionPath | Where-Object { $_ })
    $missing = @($paths | Where-Object { ($now -contains $_) -eq [bool]$Remove })
    $said += "Defender's exclusion list now ($($now.Count) folder(s)):"
    $said += @($now | Sort-Object | ForEach-Object { "  $_" })
    if ($missing.Count -gt 0) { $said += "NOT DONE for: $($missing -join '; ')"; $code = 1 }
    else { $said += $(if ($Remove) { 'DONE: the folders above no longer include the ones named.' } else { 'DONE: every folder named is on the list.' }); $code = 0 }
} catch {
    $said += "NOT DONE: $($_.Exception.Message)"
    $code = 1
}
foreach ($l in $said) { Write-Host $l }
if ($ResultFile) { [IO.File]::WriteAllLines($ResultFile, [string[]]$said) }
exit $code
