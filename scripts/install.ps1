<#
.SYNOPSIS
  Install all of Senka on a colleague's Windows machine in one go: the tools it
  needs, the code, the Senka window with its shortcuts, the VS Code panel, and
  a start at every sign-in.

.DESCRIPTION
  Usually reached through Senka-Setup.cmd (double-click), which only makes
  sure Git and the clone exist and then runs this.

  Each person runs their OWN Senka, with their own keys and subscriptions.
  Nothing here copies a key from anywhere: keys are typed into Senka's
  Settings -> Accounts, Claude and GPT are the person's own `claude` and
  `codex` sign-ins, and the team sign-in happens in Settings -> Team.

  Two kinds of step:
    - REQUIRED: Node 24+, Git, the clone, its dependencies. Any failure stops
      here, with what to do about it.
    - EXTRAS: the subscription CLIs, the Senka window and its shortcuts, the
      VS Code panel, the start at sign-in. A failure is reported in the summary
      at the end and the rest still installs -- a missing VS Code is no reason
      to leave someone without Senka.

  Every step is named in the summary, including the ones that were skipped,
  and why. A step that disappears silently reads later as "it was installed".

  Safe to run again: an existing clone is updated with a fast-forward pull,
  never reset, so local changes are left alone (and the pull refuses loudly if
  they are in the way). The sign-in task is only ever replaced when it is the
  one this script made; a `Senka` task that starts Senka some other way (the
  owner's run-daemon.ps1) is left exactly as it is.

.PARAMETER Dir
  Where Senka lives. Default: $env:USERPROFILE\senka

.PARAMETER NoAutoStart
  Do not start Senka at sign-in. The Senka window still starts it when opened.

.PARAMETER AutoStart
  Kept so the older command line still works; starting at sign-in is now the
  default.

.PARAMETER SkipCli
  Do not install the `claude` and `codex` CLIs when they are missing.

.PARAMETER SkipApp
  Do not install the Senka window (about 270 MB of Electron, once).

.PARAMETER SkipExtension
  Do not build and install the VS Code panel.

.PARAMETER SkipObsidian
  Do not install the Obsidian app. The vault, TODO list and rules are still
  created (only where missing); Obsidian is just the viewer.

.PARAMETER NoLaunch
  Do not open Senka at the end.

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File install.ps1
  powershell -NoProfile -ExecutionPolicy Bypass -File install.ps1 -SkipApp -NoAutoStart
#>
[CmdletBinding()]
param(
    [string]$Dir = (Join-Path $env:USERPROFILE 'senka'),
    [switch]$NoAutoStart,
    [switch]$AutoStart,
    [switch]$SkipCli,
    [switch]$SkipApp,
    [switch]$SkipExtension,
    [switch]$SkipObsidian,
    [switch]$NoLaunch,
    # The port this copy's Senka listens on. The daemon passes its own when it
    # runs this for an update, so the restart step talks to IT and not to
    # whatever else holds 7777 (on the owner's machine: the live daemon).
    [int]$Port = 7777
)

# Continue, not Stop: git and npm write progress to stderr, and in Windows
# PowerShell 5.1 under Stop the first such line -- "Cloning into ..." -- turns
# into a terminating error whenever the output is captured, on a run that was
# succeeding. Every native call below is judged by $LASTEXITCODE instead, and
# the cmdlets that must not fail quietly carry -ErrorAction Stop.
$ErrorActionPreference = 'Continue'
# Public, so a new install needs no GitHub account; an older clone keeps its own origin.
$repo = 'https://github.com/Disturbed-Innovations-Group/senka-app.git'
# $port below IS $Port (PowerShell names ignore case); the param is the default.
$taskName = 'Senka'

# One line per step, printed together at the end.
$summary = New-Object System.Collections.Generic.List[object]
function Note([string]$step, [string]$state, [string]$detail) {
    $summary.Add([pscustomobject]@{ Step = $step; State = $state; Detail = $detail })
}

function Fail([string]$what, [string]$how) {
    Write-Host "  X $what" -ForegroundColor Red
    Write-Host "    $how" -ForegroundColor Yellow
    Write-Host ''
    exit 1
}
function Ok([string]$what) { Write-Host "  OK $what" -ForegroundColor Green }
function Warn([string]$what) { Write-Host "  !  $what" -ForegroundColor Yellow }
function Step([string]$what) { Write-Host ''; Write-Host $what -ForegroundColor Cyan }

# A program winget just installed is on the PATH stored in the registry, not
# on the PATH this process was started with. Re-read it, or the next line
# reports "not installed" about something installed a second ago.
function Update-PathFromRegistry {
    $machine = [Environment]::GetEnvironmentVariable('Path', 'Machine')
    $user = [Environment]::GetEnvironmentVariable('Path', 'User')
    $env:Path = (@($machine, $user) | Where-Object { $_ }) -join ';'
}

function Install-WithWinget([string]$id, [string]$label) {
    if ($null -eq (Get-Command winget -ErrorAction SilentlyContinue)) {
        Fail "$label is not installed, and winget is not available to install it" "Install $label by hand, open a NEW terminal, and run this again."
    }
    Write-Host "  .. installing $label (Windows may ask for permission)"
    & winget install --id $id -e --silent --accept-source-agreements --accept-package-agreements
    # winget's exit code is not reliable across versions (an "already
    # installed" can come back non-zero). What counts is whether the program
    # is there afterwards, which the caller checks.
    Update-PathFromRegistry
}

# Electron's own postinstall downloads its zip and then, under Node 24.16,
# extracts ONE file (LICENSES.chromium.html) and exits 0. Measured 2026-10-05
# on a fresh install: npm reports success, electron.exe is not there, and
# nothing anywhere says so. The download itself is fine and sits in Electron's
# cache, so this finishes the job the postinstall abandoned: unzip that file
# into dist\ and write path.txt, which is all a successful postinstall leaves.
function Repair-ElectronBinary([string]$appDir) {
    $pkgDir = Join-Path $appDir 'node_modules\electron'
    $version = (Get-Content -LiteralPath (Join-Path $pkgDir 'package.json') -Raw -ErrorAction Stop | ConvertFrom-Json).version
    if (-not $version) { throw "no version in $pkgDir\package.json" }
    $zipName = "electron-v$version-win32-x64.zip"
    $cache = Join-Path $env:LOCALAPPDATA 'electron\Cache'
    $zip = Get-ChildItem -LiteralPath $cache -Recurse -Filter $zipName -ErrorAction SilentlyContinue |
        Sort-Object Length -Descending | Select-Object -First 1
    if ($null -eq $zip) { throw "Electron $version was not downloaded ($zipName is not in $cache)" }

    $dist = Join-Path $pkgDir 'dist'
    # Emptied first: .NET Framework's ExtractToDirectory refuses to overwrite,
    # and the half-run postinstall left a file behind.
    if (Test-Path -LiteralPath $dist) { Remove-Item -LiteralPath $dist -Recurse -Force -ErrorAction Stop }
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    [System.IO.Compression.ZipFile]::ExtractToDirectory($zip.FullName, $dist)
    [System.IO.File]::WriteAllText((Join-Path $pkgDir 'path.txt'), 'electron.exe')
}

function Test-Port([int]$p) {
    $client = New-Object System.Net.Sockets.TcpClient
    try {
        $async = $client.BeginConnect('127.0.0.1', $p, $null, $null)
        return ($async.AsyncWaitHandle.WaitOne(800) -and $client.Connected)
    } catch {
        return $false
    } finally {
        $client.Close()
    }
}

Write-Host ''
Write-Host 'Senka install' -ForegroundColor Cyan
Write-Host "  into $Dir"

Update-PathFromRegistry

# --- 1. tools (required) ------------------------------------------------------

Step '1. Tools'

if ($null -eq (Get-Command git -ErrorAction SilentlyContinue)) {
    Install-WithWinget 'Git.Git' 'Git'
    if ($null -eq (Get-Command git -ErrorAction SilentlyContinue)) { Fail 'Git did not install' 'winget install Git.Git  (then open a NEW terminal and run this again)' }
}
Ok ((& git --version).Trim())
Note 'Git' 'ok' ((& git --version).Trim())

function Get-NodeMajor {
    if ($null -eq (Get-Command node -ErrorAction SilentlyContinue)) { return 0 }
    return [int]((& node --version).Trim().TrimStart('v').Split('.')[0])
}
# 24+: Senka runs TypeScript directly with --experimental-strip-types. An older
# Node fails with a syntax error that does not mention the version.
if ((Get-NodeMajor) -lt 24) {
    if ((Get-NodeMajor) -eq 0) { Install-WithWinget 'OpenJS.NodeJS.LTS' 'Node.js' }
    else {
        Write-Host "  .. Node $((& node --version).Trim()) is too old, upgrading"
        & winget upgrade --id OpenJS.NodeJS.LTS -e --silent --accept-source-agreements --accept-package-agreements
        if ((Get-NodeMajor) -lt 24) { & winget install --id OpenJS.NodeJS.LTS -e --silent --accept-source-agreements --accept-package-agreements }
        Update-PathFromRegistry
    }
    if ((Get-NodeMajor) -lt 24) { Fail 'Node.js 24 or newer is needed and could not be installed' 'winget install OpenJS.NodeJS.LTS  (then open a NEW terminal and run this again)' }
}
$nodeVersion = (& node --version).Trim()
Ok "Node $nodeVersion"
Note 'Node.js' 'ok' $nodeVersion

# --- 2. code (required) -------------------------------------------------------

Step '2. Senka code'

if (Test-Path -LiteralPath (Join-Path $Dir '.git')) {
    Write-Host "  .. updating $Dir"
    # The lockfiles are written by `npm install` below, not by a person, and a
    # rewritten one makes the pull refuse ("would be overwritten") and the
    # update check see a hand-edited copy. Measured 2026-10-07: every install
    # left app/package-lock.json modified. Only these, only when modified.
    $locks = @('package-lock.json', 'app/package-lock.json', 'extension/package-lock.json')
    $dirtyLocks = @(& git -C $Dir diff --name-only -- $locks)
    if ($dirtyLocks.Count -gt 0) { & git -C $Dir checkout -- $dirtyLocks }
    & git -C $Dir pull --ff-only
    if ($LASTEXITCODE -ne 0) { Fail 'git pull did not fast-forward' "Look at 'git -C $Dir status'; nothing was changed." }
} elseif (Test-Path -LiteralPath $Dir) {
    Fail "$Dir exists and is not a Senka clone" 'Pick another folder with -Dir, or move that one away.'
} else {
    Write-Host "  .. cloning into $Dir"
    & git clone $repo $Dir
    if ($LASTEXITCODE -ne 0) { Fail 'git clone failed' "Check the internet connection, then run this again ($repo)." }
}
Ok 'code is up to date'

Push-Location $Dir
try {
    & npm install --no-audit --no-fund
    if ($LASTEXITCODE -ne 0) { Fail 'npm install failed' "Run it again in $Dir and read the first error." }
} finally {
    Pop-Location
}
Ok 'dependencies installed'
Note 'Senka' 'ok' ((& git -C $Dir log -1 --format='%h %cd' --date=short).Trim())

# --- 3. subscription CLIs (extra) ---------------------------------------------

Step '3. Claude and GPT (your subscriptions)'

# Senka reaches Claude through the `claude` CLI and GPT through `codex`, each
# signed in to the person's own account. Installed here when missing; the
# sign-in is the person's to do, once, and is listed at the end.
$cliPlan = @(
    @{ Name = 'claude'; Label = 'Claude CLI'; Install = { & powershell -NoProfile -ExecutionPolicy Bypass -Command 'irm https://claude.ai/install.ps1 | iex' } },
    @{ Name = 'codex'; Label = 'Codex CLI (GPT)'; Install = { & npm install -g @openai/codex --no-audit --no-fund } }
)
foreach ($cli in $cliPlan) {
    if ($null -ne (Get-Command $cli.Name -ErrorAction SilentlyContinue)) {
        Ok "$($cli.Label) found"
        Note $cli.Label 'ok' 'already installed'
        continue
    }
    if ($SkipCli) {
        Note $cli.Label 'skipped' '-SkipCli; Senka will not offer it until it is installed'
        continue
    }
    Write-Host "  .. installing $($cli.Label)"
    try { & $cli.Install } catch { Warn "$($cli.Label): $_" }
    Update-PathFromRegistry
    if ($null -ne (Get-Command $cli.Name -ErrorAction SilentlyContinue)) {
        Ok "$($cli.Label) installed"
        Note $cli.Label 'ok' 'installed now'
    } else {
        Warn "$($cli.Label) did not install"
        Note $cli.Label 'FAILED' 'install it by hand; Senka offers it once it is there'
    }
}

# --- 4. your notes: vault, TODO list, rules (extra) ---------------------------

Step '4. Your notes (Obsidian vault, TODO list, rules)'

# Senka logs work into a vault, keeps a TODO list and reads a rules file -- each
# person their OWN. Without them the journal and todo tools are not offered and
# the worker runs with no rules. seed-knowledge.ps1 creates only what is
# missing; an existing vault, list or rules file is never touched.
$seed = Join-Path $Dir 'scripts\seed-knowledge.ps1'
# Same path the daemon hard-codes (homedir\Documents), not "My Documents".
$vaultDir = Join-Path $env:USERPROFILE 'Documents\Obsidian\Vault'
$vaultIsNew = -not (Test-Path -LiteralPath $vaultDir)
# $PSHOME, not PATH: Update-PathFromRegistry rebuilt PATH from the registry, and
# a call that cannot start leaves the PREVIOUS native exit code (0 after npm)
# in $LASTEXITCODE -- the step would read "ok" without having run. Hence the
# -1 first, and no lines at all counted as a failure: a healthy run always
# reports every kit file as created or kept. $global: -- a plain assignment
# makes a script-scope copy that the native call never updates.
$global:LASTEXITCODE = -1
$seedLines = @(& (Join-Path $PSHOME 'powershell.exe') -NoProfile -ExecutionPolicy Bypass -File $seed -HomeDir $env:USERPROFILE)
$seedExit = $LASTEXITCODE
$created = @($seedLines | Where-Object { $_ -like 'created *' }).Count
$kept = @($seedLines | Where-Object { $_ -like 'kept *' }).Count
$seedFailed = @($seedLines | Where-Object { $_ -like 'failed *' })
foreach ($line in $seedFailed) { Warn $line }
if ($seedExit -ne 0 -or $seedFailed.Count -gt 0 -or ($created + $kept) -eq 0) {
    $why = if ($seedFailed.Count -gt 0) { $seedFailed[0] } elseif ($seedExit -ne 0) { "seed-knowledge.ps1 ended with $seedExit" } else { 'seed-knowledge.ps1 reported no files' }
    Note 'Notes' 'FAILED' "$created created, $kept kept; $why"
} else {
    Ok "notes ready ($created created, $kept already there)"
    Note 'Notes' 'ok' "$created created, $kept already yours (never overwritten)"
}

# Obsidian is only the viewer: Senka writes plain markdown and works without it,
# so nothing here may stop the install -- not Install-WithWinget, whose missing-
# winget branch exits, and not winget's exit code, which is not reliable. What
# counts is whether Obsidian.exe is there afterwards.
function Test-Obsidian {
    # Per-user (the usual winget scope) and machine-wide installs.
    $paths = @(
        (Join-Path $env:LOCALAPPDATA 'Programs\Obsidian\Obsidian.exe'),
        (Join-Path $env:LOCALAPPDATA 'Obsidian\Obsidian.exe'),
        (Join-Path $env:ProgramFiles 'Obsidian\Obsidian.exe')
    )
    foreach ($p in $paths) { if (Test-Path -LiteralPath $p) { return $true } }
    return $false
}
if ($SkipObsidian) {
    Note 'Obsidian' 'skipped' '-SkipObsidian; the vault works without it'
} elseif (Test-Obsidian) {
    Ok 'Obsidian found'
    Note 'Obsidian' 'ok' 'already installed'
} elseif (-not $vaultIsNew) {
    # This script also runs for every update. Offered once, with the vault it
    # came for -- someone who removed Obsidian must not get it back each update.
    Note 'Obsidian' 'skipped' 'not installed; offered only with a new vault (winget install Obsidian.Obsidian)'
} elseif ($null -eq (Get-Command winget -ErrorAction SilentlyContinue)) {
    Warn 'Obsidian: winget is not available'
    Note 'Obsidian' 'FAILED' 'no winget; install Obsidian from obsidian.md -- the vault works without it meanwhile'
} else {
    Write-Host '  .. installing Obsidian'
    & winget install --id Obsidian.Obsidian -e --silent --accept-source-agreements --accept-package-agreements
    if (Test-Obsidian) { Ok 'Obsidian installed'; Note 'Obsidian' 'ok' 'installed now' }
    else { Warn 'Obsidian did not install'; Note 'Obsidian' 'FAILED' 'winget install Obsidian.Obsidian; the vault works without it meanwhile' }
}

# --- 5. the Senka window (extra) ----------------------------------------------

Step '5. Senka window and shortcuts'

$appDir = Join-Path $Dir 'app'
$electron = Join-Path $appDir 'node_modules\electron\dist\electron.exe'
$appReady = $false
if ($SkipApp) {
    Note 'Senka window' 'skipped' "-SkipApp; use http://127.0.0.1:$port in a browser"
} else {
    try {
        Push-Location $appDir -ErrorAction Stop
        try {
            Write-Host '  .. installing Electron (about 270 MB, once)'
            & npm install --no-audit --no-fund
            if ($LASTEXITCODE -ne 0) { throw "npm install in $appDir failed" }
            # A failed icon costs the icon, not the window: the shortcuts are
            # still made, with whatever icon.ico is already there. Its own
            # reason goes into the summary, where a bare "failed" said nothing.
            # "$_" per line: Windows PowerShell wraps each stderr line in an
            # ErrorRecord, and Out-String on those adds its own "+ ..." lines.
            $iconOut = @(& node (Join-Path $appDir 'make-icon.mjs') 2>&1 | ForEach-Object { "$_" })
            if ($LASTEXITCODE -ne 0) {
                $iconWhy = ($iconOut | Where-Object { $_ -match '^\s*\w*Error: ' } | Select-Object -First 1)
                if (-not $iconWhy) { $iconWhy = "make-icon.mjs exited $LASTEXITCODE" }
                Warn "Senka icon not updated: $iconWhy"
                Note 'Senka icon' 'FAILED' "$iconWhy (the previous icon is kept)"
            }
        } finally {
            Pop-Location
        }
        # Complete, not merely present: an extract that stopped part-way can
        # leave electron.exe without resources\ beside it, and then the
        # shortcut opens nothing. path.txt is written only after a full one.
        $electronPkg = Join-Path $appDir 'node_modules\electron'
        $electronComplete = {
            (Test-Path -LiteralPath $electron) -and
            (Test-Path -LiteralPath (Join-Path $electronPkg 'path.txt')) -and
            (Test-Path -LiteralPath (Join-Path $electronPkg 'dist\resources'))
        }
        if (-not (& $electronComplete)) {
            Write-Host '  .. Electron downloaded but did not unpack; unpacking it'
            Repair-ElectronBinary $appDir
        }
        if (-not (& $electronComplete)) { throw "Electron is incomplete in $electronPkg after npm install" }

        # A shortcut straight to electron.exe with the app folder as its
        # argument: the window runs from the clone, so `git pull` updates it
        # with everything else. No separate installer to fall behind.
        $shell = New-Object -ComObject WScript.Shell
        $places = @(
            (Join-Path ([Environment]::GetFolderPath('Desktop')) 'Senka.lnk'),
            (Join-Path ([Environment]::GetFolderPath('Programs')) 'Senka.lnk')
        )
        foreach ($lnk in $places) {
            $s = $shell.CreateShortcut($lnk)
            $s.TargetPath = $electron
            $s.Arguments = "`"$appDir`""
            $s.WorkingDirectory = $appDir
            $s.IconLocation = "$(Join-Path $appDir 'icon.ico'),0"
            $s.Description = 'Senka'
            $s.Save()
        }
        $appReady = $true
        Ok 'Senka window installed; shortcut on the desktop and in the Start menu'
        Note 'Senka window' 'ok' 'desktop + Start menu shortcut "Senka"'
    } catch {
        Warn "Senka window: $_"
        Note 'Senka window' 'FAILED' "$_  (Senka still works in a browser)"
    }
}

# --- 6. the VS Code panel (extra) ---------------------------------------------

Step '6. VS Code panel'

$code = Get-Command code -ErrorAction SilentlyContinue
if ($SkipExtension) {
    Note 'VS Code panel' 'skipped' '-SkipExtension'
} elseif ($null -eq $code) {
    Note 'VS Code panel' 'skipped' 'VS Code not found; run this again after installing it'
} else {
    try {
        $extDir = Join-Path $Dir 'extension'
        # Built here, not shipped: the .vsix is not committed (a binary drifts
        # from the source it claims to be), so every install packages the
        # source it just pulled.
        $vsix = Join-Path $extDir 'senka.vsix'
        Push-Location $extDir -ErrorAction Stop
        try {
            & npm install --no-audit --no-fund
            if ($LASTEXITCODE -ne 0) { throw 'npm install failed' }
            & npm run compile
            if ($LASTEXITCODE -ne 0) { throw 'compile failed' }
            & npm run package -- --out $vsix
            if ($LASTEXITCODE -ne 0) { throw 'packaging failed' }
        } finally {
            Pop-Location
        }
        & code --install-extension $vsix --force
        if ($LASTEXITCODE -ne 0) { throw 'code --install-extension failed' }
        Ok 'VS Code panel installed (reload VS Code to see it)'
        Note 'VS Code panel' 'ok' 'reload VS Code; the Senka icon is in the activity bar'
    } catch {
        Warn "VS Code panel: $_"
        Note 'VS Code panel' 'FAILED' "$_"
    }
}

# --- 7. start at sign-in (extra) ----------------------------------------------

Step '7. Start at sign-in'

$runner = Join-Path $Dir 'scripts\run-local.ps1'
if ($NoAutoStart) {
    Note 'Start at sign-in' 'skipped' '-NoAutoStart; the Senka window starts it when opened'
} else {
    try {
        # Only "no such task" means absent. Any other failure to READ the task
        # (access, CIM) must not be mistaken for absence: the next step would
        # be Register -Force over the owner's task.
        $existing = $null
        try {
            $existing = Get-ScheduledTask -TaskName $taskName -ErrorAction Stop
        } catch {
            if ($_.CategoryInfo.Category -ne 'ObjectNotFound') { throw "could not read the '$taskName' task: $_" }
        }
        $ours = $null -ne $existing -and @($existing.Actions | Where-Object { $_.Arguments -like "*$runner*" }).Count -gt 0
        if ($null -ne $existing -and -not $ours) {
            # Most likely the owner's task (run-daemon.ps1 with the vault keys).
            # Replacing it would quietly take away every key Senka had.
            Warn "A '$taskName' task already exists and starts Senka another way; left as it is."
            Note 'Start at sign-in' 'kept' "existing '$taskName' task left untouched"
        } else {
            $action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$runner`"" -ErrorAction Stop
            $trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME -ErrorAction Stop
            $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -ErrorAction Stop
            Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Force -ErrorAction Stop | Out-Null
            Ok 'Senka starts when you sign in'
            Note 'Start at sign-in' 'ok' "scheduled task '$taskName'"
        }
        if (-not (Test-Port $port)) { Start-ScheduledTask -TaskName $taskName -ErrorAction Stop }
    } catch {
        Warn "Start at sign-in: $_"
        Note 'Start at sign-in' 'FAILED' "$_"
    }
}

# --- 8. open it ---------------------------------------------------------------

if (-not $NoLaunch) {
    # The window waits for the daemon itself, and starts it if nothing is
    # listening. A browser does neither, so it gets a short wait first.
    if ($appReady) {
        # Inherited from a terminal inside VS Code, it would start Electron as
        # plain Node with no window (see scripts/app.ps1).
        Remove-Item Env:\ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
        Start-Process -FilePath $electron -ArgumentList "`"$appDir`"" -WorkingDirectory $appDir
    } else {
        if (-not (Test-Port $port)) {
            Start-Process -FilePath 'powershell.exe' -ArgumentList "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$runner`"" -WindowStyle Hidden
        }
        $deadline = (Get-Date).AddSeconds(25)
        while (-not (Test-Port $port) -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 500 }
        Start-Process "http://127.0.0.1:$port"
    }
}

# A started task or launcher only means something was launched. Whether Senka
# is actually answering is its own line, so "ok" above never stands in for it.
if (-not $NoAutoStart -or (-not $NoLaunch -and -not $appReady)) {
    $deadline = (Get-Date).AddSeconds(30)
    while (-not (Test-Port $port) -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 500 }
    if (Test-Port $port) { Note 'Senka running' 'ok' "answering on port $port" }
    else { Note 'Senka running' 'FAILED' "nothing on port $port after 30 s; see $Dir\state\run-local.log" }
} else {
    Note 'Senka running' 'skipped' 'not started by this run; the Senka window starts it'
}

# --- 9. onto the new code -----------------------------------------------------

# A Senka that was already running keeps the code it loaded: the pull above
# changes the disk, not the process. Measured 2026-10-07: an update looked done
# while the old version kept answering until the next sign-in. So: ask the
# running daemon which commit it loaded and from where, and restart it (it
# waits until nothing is running) when it is THIS copy and an older commit.

# One call to the local daemon over http, then https. A Tailscale certificate
# never names 127.0.0.1, so for LOOPBACK ONLY a name mismatch is accepted. In
# C#, not a PowerShell script block: .NET calls the check on another thread,
# where a script block fails ("no Runspace available") and the request with it
# -- measured 2026-10-07 against the owner's https daemon.
if (-not ('SenkaLoopbackTls' -as [type])) {
    Add-Type -TypeDefinition @'
using System.Net;
using System.Net.Security;
public static class SenkaLoopbackTls {
    public static readonly RemoteCertificateValidationCallback Callback = (sender, cert, chain, errors) => {
        if (errors == SslPolicyErrors.None) return true;
        var request = sender as HttpWebRequest;
        return request != null && request.RequestUri.IsLoopback;
    };
}
'@
}
# Why each scheme failed, for the summary when neither answered: "did not
# answer" alone hid a certificate refusal on 2026-10-07.
$script:SenkaCallErrors = @()
function Invoke-Senka([string]$method, [string]$path) {
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
    $script:SenkaCallErrors = @()
    foreach ($base in @("http://127.0.0.1:$port", "https://127.0.0.1:$port")) {
        $previous = [Net.ServicePointManager]::ServerCertificateValidationCallback
        if ($base.StartsWith('https')) { [Net.ServicePointManager]::ServerCertificateValidationCallback = [SenkaLoopbackTls]::Callback }
        try {
            $r = Invoke-WebRequest -UseBasicParsing -Method $method -Uri "$base$path" -TimeoutSec 15 -ErrorAction Stop
            return @{ Status = [int]$r.StatusCode; Body = [string]$r.Content }
        } catch [System.Net.WebException] {
            # An HTTP error status is an answer (404 from an older Senka, 409 from
            # one not started by a launcher); only no response at all tries the next.
            if ($null -ne $_.Exception.Response) {
                $body = ''
                try { $body = (New-Object IO.StreamReader($_.Exception.Response.GetResponseStream())).ReadToEnd() } catch { $body = "(body unreadable: $($_.Exception.Message))" }
                return @{ Status = [int]$_.Exception.Response.StatusCode; Body = $body }
            }
            $script:SenkaCallErrors += "$base -> $($_.Exception.Message)"
        } catch {
            # Not an HTTP answer at all; the next scheme is tried, and why is kept.
            $script:SenkaCallErrors += "$base -> $($_.Exception.Message)"
        } finally {
            [Net.ServicePointManager]::ServerCertificateValidationCallback = $previous
        }
    }
    return $null
}

# Same repository folder, asked of git rather than compared as text: git turns
# 8.3 short names (C:\Users\USERNA~1, which %USERPROFILE% can be) and slashes
# into one spelling, where a text comparison would silently skip the restart.
function Get-RepoTop([string]$path) {
    if (-not $path -or -not (Test-Path -LiteralPath $path)) { return $null }
    $top = ((& git -C $path rev-parse --show-toplevel 2>$null) | Out-String).Trim()
    if ($LASTEXITCODE -ne 0 -or -not $top) { return $null }
    return $top
}
function Same-Dir([string]$a, [string]$b) {
    $x = Get-RepoTop $a
    $y = Get-RepoTop $b
    return ($null -ne $x -and $null -ne $y -and [string]::Equals($x, $y, [StringComparison]::OrdinalIgnoreCase))
}

if (-not (Test-Port $port)) {
    Note 'New code in use' 'skipped' 'Senka is not running; it loads the new code when it starts'
} else {
    $disk = ((& git -C $Dir rev-parse HEAD) | Out-String).Trim()
    $v = $null
    if ($disk -notmatch '^[0-9a-f]{40}$') {
        Note 'New code in use' 'FAILED' "could not read this copy's commit (git said: $disk); restart Senka by hand"
    } else {
        $v = Invoke-Senka 'GET' '/api/version'
    }
    $restart = $false
    $why = ''
    if ($disk -notmatch '^[0-9a-f]{40}$') {
        # Said above.
    } elseif ($null -eq $v) {
        Note 'New code in use' 'FAILED' "something holds port $port but did not answer as Senka ($($script:SenkaCallErrors -join '; ')); restart Senka by hand"
    } elseif ($v.Status -eq 404) {
        # A Senka from before 2026-10-07 has no version route and cannot say
        # where it runs from. Restarted only for the standard folder, which is
        # where install.ps1 always put a colleague's copy.
        if (Same-Dir $Dir (Join-Path $env:USERPROFILE 'senka')) { $restart = $true; $why = 'the running Senka predates version reporting' }
        else { Note 'New code in use' 'skipped' "the running Senka cannot say where it runs from; restart it by hand if it is this copy" }
    } elseif ($v.Status -ne 200) {
        Note 'New code in use' 'FAILED' "Senka answered /api/version with $($v.Status); restart it by hand"
    } else {
        $info = $null
        try { $info = $v.Body | ConvertFrom-Json -ErrorAction Stop } catch { }
        if ($null -eq $info) {
            Note 'New code in use' 'FAILED' "Senka's /api/version answer could not be read; restart it by hand"
        } elseif (-not (Same-Dir ([string]$info.dir) $Dir)) {
            Note 'New code in use' 'skipped' "the Senka on port $port runs from $($info.dir), not from this copy; left alone"
        } elseif ([string]$info.running.full -eq $disk) {
            Note 'New code in use' 'ok' "Senka already runs $($disk.Substring(0, 7))"
        } else {
            $restart = $true
            $why = "it runs $([string]$info.running.sha), this copy is now $($disk.Substring(0, 7))"
        }
    }
    if ($restart) {
        $r = Invoke-Senka 'POST' '/api/restart'
        if ($null -ne $r -and ($r.Status -eq 200 -or $r.Status -eq 202)) {
            $when = if ($r.Body -match '"deferred"\s*:\s*true') { 'as soon as nothing is running' } else { 'now' }
            Note 'New code in use' 'ok' "Senka restarts onto the new code $when ($why)"
        } else {
            $said = if ($null -eq $r) { "no answer: $($script:SenkaCallErrors -join '; ')" } else { "$($r.Status) $($r.Body)" }
            Note 'New code in use' 'FAILED' "Senka did not accept the restart ($said); restart it by hand, or sign out and in"
        }
    }
}

# --- summary ------------------------------------------------------------------

Write-Host ''
Write-Host 'Summary' -ForegroundColor Cyan
foreach ($row in $summary) {
    $colour = switch ($row.State) { 'ok' { 'Green' } 'FAILED' { 'Red' } default { 'DarkGray' } }
    Write-Host ('  {0,-18} {1,-8} {2}' -f $row.Step, $row.State, $row.Detail) -ForegroundColor $colour
}

Write-Host ''
Write-Host 'Left for you, once:' -ForegroundColor Cyan
Write-Host '  1. Sign in to your subscriptions, in a NEW terminal:  claude   then   codex login'
Write-Host '  2. In Senka, Settings -> Accounts: any API keys you have (Kimi, DeepSeek, ...)'
Write-Host '  3. In Senka, Settings -> Team: Create account, then Join with the code you were sent'
Write-Host "  4. In Obsidian: Open folder as vault -> $vaultDir"
Write-Host "     Your rules: $(Join-Path $env:USERPROFILE '.claude\CLAUDE.md') -- a starting set, yours to change"
Write-Host ''
Write-Host "  Senka:  the 'Senka' shortcut, or http://127.0.0.1:$port"
Write-Host "  Update: Senka offers it in Settings when GitHub has a newer version; or run Senka-Setup.cmd again"
Write-Host ''
