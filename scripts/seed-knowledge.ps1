<#
.SYNOPSIS
  Give a person the notes Senka works with: an Obsidian vault, a TODO list and
  a starting set of rules -- their OWN, empty, in the shape Senka expects.

.DESCRIPTION
  Senka logs work into ~/Documents/Obsidian/Vault (the `journal` tool), keeps
  deferred problems in ~/.claude/TODO.md (the `todo` tool) and loads
  ~/.claude/CLAUDE.md into every turn. When a path is missing, the matching
  tool is simply not offered -- measured 2026-10-10: a colleague's Senka ran
  without a journal, a TODO list or any rules, and nothing said so beyond a
  warning line.

  This copies the kit (kit/vault, kit/claude) into place, FILE BY FILE, and
  only where the file does not exist yet. An existing vault, list or rules file
  is never overwritten and never merged into: on the owner's machine a rerun
  creates nothing. Each file is reported as created, kept or failed.

  The vault path is the one the daemon hard-codes (homedir/Documents/Obsidian/
  Vault), deliberately NOT the shell's "My Documents": with OneDrive folder
  redirection those differ, and a vault in the redirected folder would be one
  Senka never finds.

  Copy-Item copies bytes, so the kit's UTF-8 (no BOM, LF) arrives unchanged.

.PARAMETER HomeDir
  The person's home folder. Default: $env:USERPROFILE

.PARAMETER KitDir
  Where the kit is. Default: the kit folder next to this script's folder.

.OUTPUTS
  One line per file: "created <path>", "kept <path>" or "failed <path>: <why>".
  Exit 0 when nothing failed, 1 otherwise.
#>
[CmdletBinding()]
param(
    [string]$HomeDir = $env:USERPROFILE,
    [string]$KitDir = ''
)

$ErrorActionPreference = 'Stop'
# Not as the parameter's default: Windows PowerShell 5.1 has $PSScriptRoot
# empty while defaults are evaluated, and the script dies before line one.
if ($KitDir -eq '') { $KitDir = Join-Path (Split-Path -Parent $PSScriptRoot) 'kit' }

$targets = @(
    @{ From = (Join-Path $KitDir 'vault'); To = (Join-Path $HomeDir 'Documents\Obsidian\Vault') },
    @{ From = (Join-Path $KitDir 'claude'); To = (Join-Path $HomeDir '.claude') }
)
# Folders the vault layout names, created even though the kit carries no file
# in them: an empty Daily/ is where the first entry goes.
$vaultDirs = @('Daily', 'Inbox', 'Projects', 'Archive')

$failed = 0
# Whole body in one try: anything that stops it (no home folder, an unreadable
# kit) must reach the installer as a "failed" LINE -- an exit code alone puts
# "ended with 1" in the summary and the reason scrolls away on stderr.
try {
    if ([string]::IsNullOrWhiteSpace($HomeDir)) { throw 'no home folder (USERPROFILE is empty)' }
    foreach ($t in $targets) {
        if (-not (Test-Path -LiteralPath $t.From -PathType Container)) {
            Write-Output "failed $($t.From): kit folder missing"
            $failed++
            continue
        }
        # Get-Item, not Resolve-Path: Resolve-Path keeps an 8.3 short name
        # (USERNA~1) while Get-ChildItem's FullName is the long one, and the
        # Substring below then cuts at the wrong place -- measured: kit\sub\f.md
        # became "t\sub\f.md", copied to a garbled path and reported "created".
        $root = (Get-Item -LiteralPath $t.From).FullName.TrimEnd('\')
        foreach ($f in Get-ChildItem -LiteralPath $root -Recurse -File) {
            if (-not $f.FullName.StartsWith("$root\", [StringComparison]::OrdinalIgnoreCase)) {
                Write-Output "failed $($f.FullName): outside the kit folder $root"
                $failed++
                continue
            }
            $rel = $f.FullName.Substring($root.Length + 1)
            $dest = Join-Path $t.To $rel
            try {
                if (Test-Path -LiteralPath $dest -PathType Container) { throw 'exists but is a folder' }
                if (Test-Path -LiteralPath $dest -PathType Leaf) {
                    Write-Output "kept $dest"
                    continue
                }
                New-Item -ItemType Directory -Force -Path (Split-Path -Parent $dest) | Out-Null
                # overwrite=false: a file that appears between the check and the
                # copy is the person's, and stays.
                try {
                    [IO.File]::Copy($f.FullName, $dest, $false)
                } catch [IO.IOException] {
                    if (Test-Path -LiteralPath $dest -PathType Leaf) { Write-Output "kept $dest"; continue }
                    throw
                }
                Write-Output "created $dest"
            } catch {
                Write-Output "failed ${dest}: $($_.Exception.Message)"
                $failed++
            }
        }
    }

    $vault = $targets[0].To
    foreach ($d in $vaultDirs) {
        $p = Join-Path $vault $d
        try {
            if (-not (Test-Path -LiteralPath $p -PathType Container)) {
                New-Item -ItemType Directory -Path $p | Out-Null
                Write-Output "created $p"
            }
        } catch {
            Write-Output "failed ${p}: $($_.Exception.Message)"
            $failed++
        }
    }
} catch {
    Write-Output "failed seed-knowledge: $($_.Exception.Message)"
    exit 1
}

if ($failed -gt 0) { exit 1 }
exit 0
