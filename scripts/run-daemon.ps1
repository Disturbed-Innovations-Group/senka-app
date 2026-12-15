<#
.SYNOPSIS
  Launch the daemon with provider keys injected by reference. Called by the
  scheduled task, and usable by hand.

.DESCRIPTION
  Separate from install-service.ps1 so that changing HOW the daemon starts never
  requires re-registering the task.

  Keys are resolved one at a time. A key that is missing from the vault must not
  take the whole launch down with it -- starting with two providers is strictly
  better than not starting at all, and the daemon reports which ones it has.

.EXAMPLE
  ./scripts/run-daemon.ps1
  ./scripts/run-daemon.ps1 -Port 7777 -Bind 0.0.0.0
#>
[CmdletBinding()]
param(
    [int]$Port = 7777,
    [string]$Bind = '127.0.0.1',
    # The access token rides the same path as every provider key: resolved
    # from the vault by name and handed to the process by reference. It is
    # never a task argument -- a command line is readable by any process on
    # this machine. Absent from the vault means no token, which is correct for
    # a loopback bind and refused at startup for any other.
    #
    # BOTH TOKEN NAMES are listed. The system is called Senka; the vault entry
    # was made while it was called Fable, and it lives outside this
    # repository. `secrets.ps1 run` throws on a name it does not hold -- but
    # the loop below already resolves each key on its own inside a try/catch
    # for exactly that reason, so a name that is absent costs one log line and
    # nothing else. The daemon reads SENKA_TOKEN first and FABLE_TOKEN after,
    # so renaming the vault entry is all that is needed to finish the move.
    #
    # ONLY the keys the owner allows to be spent: DeepSeek's (no subscription
    # exists), Kimi's (the key IS its subscription), and GOOGLE_AI_API_KEY --
    # which pays for DICTATION and nothing else (providers.ts,
    # KEY_ALLOWED_NOT_WORK: one short call per recording, started by hand).
    # Claude and GPT run on their subscriptions through their CLIs; no Anthropic
    # or OpenAI key is handed to the daemon at all, and no worker may spend the
    # Google one -- Gemini answers turns through its CLI subscription.
    #
    # Measured 2026-09-26: with the policy fixed and this name absent, the
    # microphone stays hidden anyway -- the key is simply not in the process and
    # `transcriptionKeyName()` answers null. That is the half-fix this line
    # prevents. Only GOOGLE_AI_API_KEY is listed: the vault holds that name and
    # NOT GEMINI_API_KEY (checked by reference the same day), and a name the
    # vault lacks costs one log line here and nothing else.
    [string]$Keys = 'KIMI_CODING_API_KEY,DEEPSEEK_API_KEY,GOOGLE_AI_API_KEY,SENKA_TOKEN,FABLE_TOKEN'
)

$ErrorActionPreference = 'Continue'

# Ignore Ctrl+C for this launcher AND everything it starts. Measured 2026-09-30:
# twice in one day (00:44:53, 13:27:29), 12-20 s after a relaunch, the launch's
# log ended in `^C`, the launcher wrote nothing more, and the task went to Ready
# with 0xC000013A (STATUS_CONTROL_C_EXIT) -- Senka down until someone ran
# Start-ScheduledTask by hand. The task's own RestartCount does not help: it
# restarts a task that failed to START, not one that exited.
#
# A CTRL_C_EVENT broadcast to process group 0 reaches every process attached to
# the task's hidden console: this powershell, cmd, node. Nothing in Senka sends
# one, and its own children (windowsHide) get consoles of their own, so the
# sender is something else attached here. Rather than chase every candidate, the
# whole chain stops listening: SetConsoleCtrlHandler(NULL, TRUE) sets the
# process's "ignore Ctrl+C" flag, and Windows copies that flag into every child
# created afterwards. Set BEFORE the first child (tailscale, secrets.ps1) so none
# starts without it.
#
# Reproduced before relying on it (scratch harness: this launcher's shape,
# powershell -> cmd /d /c node, with a node child in the same console calling
# GenerateConsoleCtrlEvent(CTRL_C_EVENT, 0)): without the flag node's log ends
# in `^C` and the launcher never reaches its next line; with it node lives, exits
# 75 on its own, and the launcher reads the 75.
#
# Stopping still works: Stop-ScheduledTask and taskkill end processes outright,
# they never ask through Ctrl+C. A failure here must not stop the launch -- it
# is reported once the log exists, as an ALARM line of its own.
#
# The limit: this flag covers CTRL_C_EVENT only. CTRL_BREAK_EVENT and closing
# the console still arrive. The 2026-09-30 logs say `^C`, so Ctrl+C is what was
# sent; if a Break ever does the same, the log will show the same death with
# the guard "on", and that is the next thing to look at.
#
# ONLY when this process was started for this script (the scheduled task runs
# `powershell.exe -File run-daemon.ps1`). Run as `./scripts/run-daemon.ps1`
# inside an open shell, the flag would land on the owner's own shell, outlive
# the script, and pass into every command typed afterwards -- Ctrl+C would stop
# nothing in that window again, with no word said.
$ctrlCGuard = 'on (Ctrl+C only; Ctrl+Break still delivered)'
$ownProcess = @([Environment]::GetCommandLineArgs() | Where-Object { $_ -like '*run-daemon.ps1' }).Count -gt 0
if (-not $ownProcess) {
    $ctrlCGuard = 'skipped (running inside an existing shell; Ctrl+C there stays yours)'
} else {
    try {
        Add-Type -Namespace SenkaLauncher -Name Console -MemberDefinition @'
[DllImport("kernel32.dll", SetLastError = true)]
public static extern bool SetConsoleCtrlHandler(System.IntPtr handler, bool add);
'@ -ErrorAction Stop
        # The error code is read in the same statement: any engine work in
        # between may overwrite it.
        $set = [SenkaLauncher.Console]::SetConsoleCtrlHandler([IntPtr]::Zero, $true); $setErr = [Runtime.InteropServices.Marshal]::GetLastWin32Error()
        if (-not $set) { $ctrlCGuard = "FAILED (win32 error $setErr)" }
    } catch {
        $ctrlCGuard = "FAILED ($($_.Exception.Message))"
    }
}

$repoRoot = Split-Path -Parent $PSScriptRoot
$entry = Join-Path $repoRoot 'src\daemon.ts'
$secrets = Join-Path $env:USERPROFILE 'Documents\GitHub\stvorio-development\scripts\secrets.ps1'

$env:SENKA_PORT = "$Port"
$env:SENKA_BIND = $Bind

# This launcher, and only this launcher, will start the daemon again when it
# asks. The daemon reads this to decide whether the panel may offer a restart
# button at all: started any other way -- `npm run dev`, start.ps1 -- nothing
# would bring it back, and a button that strands the operator is worse than
# no button.
$env:SENKA_SUPERVISED = 'runner'

# The daemon exits with this code to mean "start me again". Any other code is
# a real stop and is propagated, so a crash still reaches the scheduled task's
# own RestartCount and a deliberate `exit 0` still ends the loop.
#
# Measured 2026-09-21 before relying on it: an exit code survives bare node
# (75) and secrets.ps1 (75), and an exit 0 stays 0. Re-measured 2026-09-28 for
# the statement-shaped loop through secrets.ps1: 75 arrives, relaunch in 4 s.
$RESTART_REQUESTED = 75
# Launches that die before node starts (secrets.ps1 threw) are retried this
# many times, 10 s apart, before the launcher gives up.
$MAX_LAUNCH_FAILURES = 5
# A daemon that dies on its own after 90 s or more (any code but 0 and 75) is
# started again after this pause, at most this many times in a row with no
# healthy restart between (Get-CrashRestart). Measured 2026-11-26: an exit 1
# after 15.6 h left Senka down 4 h 39 min, because the gate's answer was "stop".
$CRASH_RESTART_PAUSE_S = 15
$MAX_CRASH_RESTARTS = 5
# Seams, so src/launcher-gate.test.ts drives the loop without a real daemon,
# a real 90 s or a real pause: the clock a launch is timed by, and the pause.
$NewLaunchClock = { [Diagnostics.Stopwatch]::StartNew() }
$CrashPause = { param([int]$Seconds) Start-Sleep -Seconds $Seconds }

# The name a TLS certificate would be under, resolved HERE rather than in the
# daemon: asking Tailscale means a subprocess, and doing it at every startup
# would turn a missing Tailscale into a startup delay for an answer that
# changes about never. Absent means the daemon serves http, which it says out
# loud at startup and on /api/status.
$tailscale = @(
    'C:\Program Files\Tailscale\tailscale.exe',
    'C:\Program Files (x86)\Tailscale\tailscale.exe'
) | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1

$logDir = Join-Path $repoRoot 'state'
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
$log = Join-Path $logDir 'daemon.log'

# Asked before EVERY launch, not once per task start (2026-10-10): the task
# started at a moment Tailscale did not answer (09.10 19:07, likely before the
# tunnel was up), the failure was swallowed, and every restart for a day after
# served http -- the phone's microphone off, and mq.ps1's https guess failing.
# Tailscale first; when it does not answer, the one certificate already in
# state/tls names the domain (tailscale cert wrote it for this machine). Which
# source was used, or why none, is written to daemon.log.
function Resolve-TlsDomain {
    $why = ''
    if ($tailscale) {
        try {
            $raw = (& $tailscale status --json 2>$null | Out-String)
            $name = ([string]($raw | ConvertFrom-Json).Self.DNSName).TrimEnd('.')
            if ($name) { $env:SENKA_TLS_DOMAIN = $name; return "tailscale: $name" }
            $why = 'tailscale answered without a DNS name'
        } catch { $why = "tailscale did not answer ($($_.Exception.Message))" }
    } else { $why = 'tailscale.exe not found' }
    $certs = @(Get-ChildItem -LiteralPath (Join-Path $logDir 'tls') -Filter '*.crt' -ErrorAction SilentlyContinue)
    if ($certs.Count -eq 1) {
        $name = [IO.Path]::GetFileNameWithoutExtension($certs[0].Name)
        $env:SENKA_TLS_DOMAIN = $name
        return "$why; using the certificate on disk: $name"
    }
    if ($env:SENKA_TLS_DOMAIN) { return "$why; keeping the earlier domain $($env:SENKA_TLS_DOMAIN)" }
    return "$why; $($certs.Count) certificate(s) in state\tls -- http"
}

"[$(Get-Date -Format o)] starting on $($Bind):$Port; ignore Ctrl+C: $ctrlCGuard" | Add-Content -LiteralPath $log -Encoding utf8
if ($ctrlCGuard -like 'FAILED*') {
    "[$(Get-Date -Format o)] ALARM: Ctrl+C guard $ctrlCGuard -- a Ctrl+C on this console will stop Senka again (0xC000013A)" |
        Add-Content -LiteralPath $log -Encoding utf8
}

# An EARLIER LAUNCHER of this same file for this same port may still be running.
# Since 2026-10-15 the task starts this file through scripts/run-hidden.vbs
# (no Windows Terminal window), and Stop-ScheduledTask then ends only
# wscript.exe -- measured: the powershell under it lived on. Left alone, that
# older launcher would see its daemon killed below and act on it (restart it,
# or even roll the folder back), fighting this launch for the port. So it is
# stopped first, as a whole tree, which takes its daemon with it.
#
# Narrow on purpose: powershell.exe whose command line names THIS file (full
# path) and THIS port (-Port N, or none for the default 7777). Another folder's
# launcher, or this file on another port, is left alone.
# Compared as FILES, not as text: $PSCommandPath is always the long path, while
# a command line can carry a half-short one (C:\Users\USERNA~1\...\run-daemon.ps1)
# -- measured: a text match found no twin at all, and so did adding the 8.3
# form, which shortens the file name too. The -File argument is resolved with
# Get-Item, whose FullName is the long path.
try {
    $self = (Get-Item -LiteralPath $PSCommandPath -ErrorAction Stop).FullName
    $twins = @(Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" -ErrorAction Stop | Where-Object {
        $c = [string]$_.CommandLine
        if ([int]$_.ProcessId -eq $PID -or $c -notmatch '(?i)-File\s+(?:"([^"]+)"|(\S+))') { return $false }
        $file = if ($Matches[1]) { $Matches[1] } else { $Matches[2] }
        $theirFile = (Get-Item -LiteralPath $file -ErrorAction SilentlyContinue).FullName
        if (-not $theirFile -or -not [string]::Equals($theirFile, $self, [StringComparison]::OrdinalIgnoreCase)) { return $false }
        $theirs = if ($c -match '(?i)-Port\s+"?(\d+)') { [int]$Matches[1] } else { 7777 }
        $theirs -eq $Port
    })
    foreach ($t in $twins) {
        $out = & taskkill.exe /pid $t.ProcessId /T /F 2>&1 | Out-String
        "[$(Get-Date -Format o)] stopped an earlier launcher of this file for port $Port (pid $($t.ProcessId)): taskkill exit $LASTEXITCODE $($out.Trim())" |
            Add-Content -LiteralPath $log -Encoding utf8
    }
} catch {
    "[$(Get-Date -Format o)] could not look for an earlier launcher: $($_.Exception.Message)" |
        Add-Content -LiteralPath $log -Encoding utf8
}

# A daemon from an EARLIER launch of this same code may still hold our port.
# Measured 2026-09-27: Stop-ScheduledTask ended the previous wrapper but not the
# node under it (cmd /d /c node ... is a separate tree); that node kept the port,
# and the new launch could never serve.
#
# Narrow on purpose: only the process LISTENING ON THIS PORT, and only when it
# runs THIS entry file. Another daemon from the same folder on another port (a
# probe) and a daemon from another worktree are left alone. Stopped as a whole
# tree, because killing only node or only cmd leaves the other half behind.
# Every outcome is logged -- including "the port is held by something else".
try {
    $holders = @(Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue |
        Select-Object -ExpandProperty OwningProcess -Unique)
    foreach ($procId in $holders) {
        $p = Get-CimInstance Win32_Process -Filter "ProcessId=$procId" -ErrorAction Stop
        $cmd = if ($p) { [string]$p.CommandLine } else { '' }
        if ($cmd -ne '' -and $cmd.IndexOf($entry, [StringComparison]::OrdinalIgnoreCase) -ge 0) {
            $out = & taskkill.exe /pid $procId /T /F 2>&1 | Out-String
            "[$(Get-Date -Format o)] stopped an earlier daemon holding port $Port (pid $procId): taskkill exit $LASTEXITCODE $($out.Trim())" |
                Add-Content -LiteralPath $log -Encoding utf8
        } else {
            "[$(Get-Date -Format o)] port $Port is held by pid $procId, which is not this daemon ($cmd); not touched -- this launch will fail to bind" |
                Add-Content -LiteralPath $log -Encoding utf8
        }
    }
} catch {
    "[$(Get-Date -Format o)] could not check who holds port $($Port): $($_.Exception.Message)" |
        Add-Content -LiteralPath $log -Encoding utf8
}

<#
.SYNOPSIS
  Run one launch, and run it again for as long as the daemon asks.

.DESCRIPTION
  There are three ways this script starts the daemon -- no secrets helper, no
  key resolved, and the normal path -- and every one of them has to honour a
  restart request. Written once here rather than three times below: a restart
  that works only when the vault happens to hold a key would be a button that
  does nothing on exactly the machines that need it most.

  The launch is a scriptblock so each caller keeps its own command line.

  CALLED AS A STATEMENT, and it returns nothing through the pipeline -- the
  exit code travels in $script:DaemonExit. Measured 2026-09-28: when this was
  `exit (Invoke-DaemonLoop {...})`, PowerShell captured the launch's output
  through a pipe, every process the daemon spawned inherited that pipe, and
  after node exited 75 a surviving grandchild (a Chrome for a CDP probe, a dev
  server) held it open: `& $Launch` never returned, port 7777 stayed empty,
  nothing relaunched. The same grandchild against a statement-shaped call:
  back in 3 s with exit 75.

  Each launch writes its output to its OWN file (New-LaunchLog), not to
  daemon.log: a grandchild also keeps the file its daemon wrote to, and the
  next launch could not open that one again ("being used by another process").
#>
function New-LaunchLog {
    $f = Join-Path $logDir "daemon-$(Get-Date -Format 'yyyyMMdd-HHmmss-fff').log"
    # The last ten launches are kept; one a grandchild still holds is skipped.
    Get-ChildItem -LiteralPath $logDir -Filter 'daemon-*.log' -ErrorAction SilentlyContinue |
        Sort-Object LastWriteTime -Descending | Select-Object -Skip 9 |
        ForEach-Object { Remove-Item -LiteralPath $_.FullName -ErrorAction SilentlyContinue }
    "[$(Get-Date -Format o)] this launch writes its output to $f" | Add-Content -LiteralPath $log -Encoding utf8
    $f
}

# --- health gate (src/launcher-gate.test.ts runs these two functions verbatim) ---

<#
.SYNOPSIS
  Did the daemon record an unhandled rejection at or after $Since?

.DESCRIPTION
  An exit 75 is not proof of health. src/unhandled.ts exits 75 on a stray
  promise rejection after the first minute, and appends {at, code, detail} to
  state/unhandled.jsonl FIRST -- `at` as ISO 8601 UTC (Date.toISOString). A 75
  with a line from this launch is a death, not a requested restart.

  Only the last lines are read: entries are appended, so this launch's would be
  at the end. Returns @{ Found = <bool>; Problem = <string or $null> }:
  - no file: not found, no problem -- the behaviour of a daemon that predates
    the record;
  - a file that EXISTS but cannot be read: not found, and a Problem -- "we do
    not know" is not "healthy", so the caller must not promote on it;
  - lines that do not parse are skipped and COUNTED in Problem.
#>
function Test-UnhandledSince {
    param([string]$File, [datetime]$Since)
    if (-not (Test-Path -LiteralPath $File)) { return @{ Found = $false; Problem = $null } }
    try {
        $lines = @(Get-Content -LiteralPath $File -Tail 5 -Encoding utf8 -ErrorAction Stop)
    } catch {
        return @{ Found = $false; Problem = "could not read $($File): $($_.Exception.Message)" }
    }
    $sinceUtc = $Since.ToUniversalTime()
    $bad = 0
    foreach ($line in $lines) {
        try {
            $at = ($line | ConvertFrom-Json).at
            $t = [datetime]::Parse($at, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::RoundtripKind).ToUniversalTime()
            if ($t -ge $sinceUtc) { return @{ Found = $true; Problem = $null } }
        } catch {
            $bad++
        }
    }
    $problem = if ($bad -gt 0) { "$bad unreadable line(s) at the end of $File" } else { $null }
    return @{ Found = $false; Problem = $problem }
}

<#
.SYNOPSIS
  The consecutive-unhandled-death count for Get-HealthGate. Pure.

.DESCRIPTION
  Counts unhandled deaths of ONE commit in a row: another commit (a new merge,
  a rollback) starts over at 1, and anything but an unhandled death -- a clean
  restart, a crash with another code -- resets it to 0.
  Returns @{ Streak = <int>; Of = <sha> }.
#>
function Get-UnhealthyStreak {
    param([int]$Streak, [string]$Of, [string]$Current, [bool]$Unhandled)
    if (-not $Unhandled) { return @{ Streak = 0; Of = $Current } }
    if ($Of -eq $Current) { return @{ Streak = $Streak + 1; Of = $Current } }
    return @{ Streak = 1; Of = $Current }
}

<#
.SYNOPSIS
  What the loop does after one launch ended. Pure: no git, no files, no log.

.DESCRIPTION
  Returns @{ Action = 'restart' | 'rollback' | 'stop'; Promote = <bool>; RolledBack = <bool> }
  (+ Cause on a rollback: 'fast' | 'streak'; + Reason on a stop).

  - A HEALTHY run -- 90 s or more, and not an unhandled-rejection death --
    RE-ARMS the rollback. Before 2026-10-03 the rollback was once per launcher
    process: after one, a second bad merge days later ended the loop and left
    Senka down (TODO -176). An unhealthy long run never re-arms (TODO -259).
  - A clean 75 (no unhandled record from this launch) is a requested restart:
    the commit it ran is promoted to "last good".
  - A death -- any code but 75 (0 included), or a 75 with an unhandled record -- right
    after a restart, on a commit other than the last good one, is rolled back
    once (until a healthy run re-arms it) when it came within 90 s ('fast'), OR
    when it is the 2nd unhandled death in a row of this same commit
    ('streak'). src/unhandled.ts exits 75 only after 60 s, so an unhandled
    death of merged code usually lands past 90 s; before the streak rule that
    meant a restart every minute or two, forever (TODO -259).
  - An unhealthy 75 that is not rolled back restarts as before, but its commit
    is never promoted.
#>
function Get-HealthGate {
    param(
        [int]$Code,
        [double]$Lived,
        [bool]$Unhandled,
        [bool]$AfterRestart,
        [bool]$RolledBack,
        [string]$LastGood,
        [string]$Current,
        # Consecutive unhandled deaths of $Current, this one included, with no
        # healthy run between (the loop keeps it; 0 when this was not one).
        [int]$UnhealthyStreak = 0
    )
    if ($Lived -ge 90 -and -not $Unhandled) { $RolledBack = $false }
    if ($Code -eq 75 -and -not $Unhandled) {
        return @{ Action = 'restart'; Promote = $true; RolledBack = $RolledBack }
    }
    # Exit 0 counts too: right after a restart onto new code, an entry that
    # returns early also exits 0 -- silently -- and is no proof of a deliberate
    # stop. Past 90 s, or with no restart behind it, 0 stays a stop.
    $died = ($Code -ne 75) -or $Unhandled
    $fast = $Lived -lt 90
    $streak = $Unhandled -and $UnhealthyStreak -ge 2
    if ($died -and $AfterRestart -and -not $RolledBack -and ($fast -or $streak) -and $LastGood -and $LastGood -ne $Current) {
        return @{ Action = 'rollback'; Promote = $false; RolledBack = $true; Cause = $(if ($fast) { 'fast' } else { 'streak' }) }
    }
    if ($Code -eq 75) {
        return @{ Action = 'restart'; Promote = $false; RolledBack = $RolledBack }
    }
    # Said, because there are five ways to decline and the log must tell them apart.
    $why = if (-not $AfterRestart) { 'not right after a restart' }
        elseif ($Lived -ge 90) { 'it ran 90 s or more, so the start itself worked' }
        elseif ($RolledBack) { 'already rolled back once, with no healthy run since' }
        elseif (-not $LastGood) { 'no earlier healthy commit to go back to' }
        elseif ($LastGood -eq $Current) { 'it died on the last healthy commit itself' }
        else { 'exit 0 is a stop' }
    return @{ Action = 'stop'; Promote = $false; RolledBack = $RolledBack; Reason = $why }
}

<#
.SYNOPSIS
  Whether a death the gate stops on is started again, and the count. Pure.

.DESCRIPTION
  A daemon that ran 90 s or more and then exited with anything but 0 (a
  deliberate stop) or 75 (the gate's own restart) did start, so it is started
  again -- at most $Max times in a row; a healthy restart (a clean 75) resets
  the count. A death before 90 s stays the gate's (rollback or stop) and is
  never retried here: that would be a loop.
  Returns @{ Restart = <bool>; Count = <int>; Exhausted = <bool> }.
#>
function Get-CrashRestart {
    param([int]$Code, [double]$Lived, [bool]$Unhandled, [int]$Count, [int]$Max)
    if ($Code -eq 75 -and -not $Unhandled) { return @{ Restart = $false; Count = 0; Exhausted = $false } }
    if ($Code -eq 0 -or $Code -eq 75 -or $Lived -lt 90) { return @{ Restart = $false; Count = $Count; Exhausted = $false } }
    if ($Count -ge $Max) { return @{ Restart = $false; Count = $Count; Exhausted = $true } }
    return @{ Restart = $true; Count = $Count + 1; Exhausted = $false }
}

<#
.SYNOPSIS
  What ended the daemon, as far as Windows tells: its exit code and its last
  lines. Pure. Windows has no signals and does not say who ended a process;
  what it cannot tell is said as "unknown", with the raw code.
#>
function Get-ExitCause {
    param([int]$Code, [string[]]$Tail = @())
    $u = [BitConverter]::ToUInt32([BitConverter]::GetBytes([int32]$Code), 0)
    $why = switch ($u) {
        1 {
            # Node prints its version under the trace of an uncaught error.
            if ($Tail -match '^Node\.js v\d') { 'node itself: an uncaught error, its trace is copied above' }
            else { 'unknown: no error trace (an uncaught error in node leaves one), so most likely ended from outside -- taskkill /F, Task Manager; Windows does not say who' }
        }
        134 { 'node aborted itself: a V8 fatal error, such as out of memory' }
        3221225477 { 'a crash in native code: access violation' }
        3221225725 { 'a crash in native code: stack overflow' }
        3221226505 { 'a fatal error in node or native code (fail-fast; out of memory can end this way)' }
        3221225786 { 'ended from outside: Ctrl+C, Ctrl+Break or its console closed' }
        1073807364 { 'ended from outside: Windows ended it (often a log-off or shutdown)' }
        default { 'unknown' }
    }
    "$why; exit $Code ($('0x{0:X8}' -f $u))"
}

# --- end health gate ---

function Invoke-DaemonLoop {
    param([scriptblock]$Launch)

    $afterRestart = $false
    $rolledBack = $false
    $unhandledFile = Join-Path $logDir 'unhandled.jsonl'
    # Unhandled deaths of one commit in a row (Get-UnhealthyStreak, TODO -259).
    $unhealthyStreak = 0
    $streakOf = ''
    # The commit the PREVIOUS launch ran: what "back" means if the next one
    # dies. Read here, before each start -- not from the folder's reflog, which
    # any other checkout in between would shift.
    $lastGood = $null
    $current = $null
    # Failure unless the loop says otherwise: an unforeseen path must never
    # reach `exit` as 0, which the scheduled task reads as a deliberate stop.
    $script:DaemonExit = 1
    $launchFailures = 0
    # Deaths past 90 s started again in a row (Get-CrashRestart).
    $crashRestarts = 0
    do {
        $current = (& git -C $repoRoot rev-parse HEAD 2>$null | Out-String).Trim()
        $script:runLog = New-LaunchLog
        "[$(Get-Date -Format o)] tls domain -- $(Resolve-TlsDomain)" | Add-Content -LiteralPath $log -Encoding utf8
        $started = Get-Date
        # UTC and a monotonic clock for the gate: local wall time loses or gains
        # an hour across a daylight-saving change, and the gate reads both.
        $startedUtc = [DateTime]::UtcNow
        $clock = & $NewLaunchClock
        # Cleared, so a launch that never reached node cannot pass on the code
        # of the `git` above as its own.
        $global:LASTEXITCODE = $null
        try {
            & $Launch
            $code = if ($null -eq $LASTEXITCODE) { 1 } else { $LASTEXITCODE }
        } catch {
            # A host error AFTER the daemon started is not a failed launch.
            # Measured 2026-09-28 in the retry test: a launch that followed two
            # caught throws raised "No process is on the other end of the pipe
            # ... setting the console window title" while its node was already
            # serving. Launching again would start a second daemon onto a held
            # port. So: if this launch's daemon holds the port, wait for it.
            $fresh = @(Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue |
                Select-Object -ExpandProperty OwningProcess -Unique |
                Where-Object { (Get-Process -Id $_ -ErrorAction SilentlyContinue).StartTime -ge $started })
            if ($fresh.Count -gt 0) {
                "[$(Get-Date -Format o)] host error while the daemon runs (pid $($fresh -join ',')): $($_.Exception.Message) -- waiting for it instead of launching a second one" |
                    Add-Content -LiteralPath $log -Encoding utf8
                Wait-Process -Id $fresh -ErrorAction SilentlyContinue
                $code = $RESTART_REQUESTED
                continue
            }
            # secrets.ps1 THROWS (a key gone from the vault, DPAPI refusing).
            # That output no longer rides a pipe into the log, so it is said here.
            #
            # And it is RETRIED: measured 2026-09-28 14:29, a relaunch died this
            # way with nothing in the log, the launcher exited, and the
            # scheduled task stayed "Ready" -- Senka down for 70 minutes. The
            # task does not revive an exited launcher, so this loop must.
            $launchFailures++
            "[$(Get-Date -Format o)] the launch failed before the daemon started (attempt $launchFailures of $MAX_LAUNCH_FAILURES): $($_.Exception.Message)" |
                Add-Content -LiteralPath $log -Encoding utf8
            if ($launchFailures -lt $MAX_LAUNCH_FAILURES) {
                Start-Sleep -Seconds 10
                $code = $RESTART_REQUESTED
                continue
            }
            "[$(Get-Date -Format o)] GAVE UP after $launchFailures failed launches -- Senka is DOWN; Start-ScheduledTask Senka once the cause above is fixed" |
                Add-Content -LiteralPath $log -Encoding utf8
            $code = 1
        }
        # A launch that got as far as running the daemon clears the count.
        $launchFailures = 0
        "[$(Get-Date -Format o)] daemon exited $code after $([int]((Get-Date) - $started).TotalSeconds)s; its output: $script:runLog" |
            Add-Content -LiteralPath $log -Encoding utf8
        $lived = $clock.Elapsed.TotalSeconds
        # A 75 the daemon took because of an unhandled rejection (src/unhandled.ts
        # records it before exiting) is a death, not a requested restart.
        $unhandled = $false
        $unknown = $false
        if ($code -eq $RESTART_REQUESTED) {
            $rec = Test-UnhandledSince -File $unhandledFile -Since $startedUtc
            $unhandled = $rec.Found
            if ($rec.Problem) {
                "[$(Get-Date -Format o)] unhandled-rejection record: $($rec.Problem)" | Add-Content -LiteralPath $log -Encoding utf8
                $unknown = $true
            }
            # A record the daemon could NOT write (disk full, ACL) still leaves
            # its line in this launch's own output.
            if (-not $unhandled) {
                try {
                    $unhandled = [bool](Get-Content -LiteralPath $script:runLog -Tail 40 -Encoding utf8 -ErrorAction Stop |
                        Select-String -SimpleMatch 'UNHANDLED REJECTION -- restarting' -Quiet)
                } catch {
                    "[$(Get-Date -Format o)] could not read this launch's output for an unhandled rejection: $($_.Exception.Message)" |
                        Add-Content -LiteralPath $log -Encoding utf8
                    $unknown = $true
                }
            }
        }
        if ($unhandled) {
            "[$(Get-Date -Format o)] that exit 75 followed an unhandled rejection (state/unhandled.jsonl) -- treated as a crash, not a requested restart" |
                Add-Content -LiteralPath $log -Encoding utf8
        }
        $tail = @()
        if (($code -ne 0 -and $code -ne $RESTART_REQUESTED) -or $unhandled) {
            # A crash is kept where people look: the tail of that launch's own
            # file, copied here -- the file itself is pruned after ten launches.
            try {
                $tail = @(Get-Content -LiteralPath $script:runLog -Tail 40 -Encoding utf8 -ErrorAction Stop)
                $tail | ForEach-Object { "    | $_" } | Add-Content -LiteralPath $log -Encoding utf8
            } catch {
                "[$(Get-Date -Format o)] could not copy the crashed launch's output: $($_.Exception.Message)" |
                    Add-Content -LiteralPath $log -Encoding utf8
            }
        }
        # The health gate (Get-HealthGate). The daemon restarts itself after a
        # merge moves this folder onto new code; if THAT code dies at once,
        # nobody is watching (it happens at the first idle moment). Back to the
        # commit the last healthy launch ran, and start that, loudly, instead of
        # staying down. A healthy run (90 s+) arms the rollback again.
        $s = Get-UnhealthyStreak -Streak $unhealthyStreak -Of $streakOf -Current ([string]$current) -Unhandled $unhandled
        $unhealthyStreak = $s.Streak
        $streakOf = $s.Of
        $gate = Get-HealthGate -Code $code -Lived $lived -Unhandled $unhandled -AfterRestart $afterRestart `
            -RolledBack $rolledBack -LastGood ([string]$lastGood) -Current ([string]$current) -UnhealthyStreak $unhealthyStreak
        $rolledBack = $gate.RolledBack
        # "Could not tell" is not "healthy": no promotion on an unreadable record.
        if ($gate.Promote -and -not $unknown) { $lastGood = $current }
        $crash = Get-CrashRestart -Code $code -Lived $lived -Unhandled $unhandled -Count $crashRestarts -Max $MAX_CRASH_RESTARTS
        $crashRestarts = $crash.Count
        if ($gate.Action -eq 'restart') {
            "[$(Get-Date -Format o)] restart requested; starting again$(if ($unhandled -or $unknown) { ' (the commit it ran is NOT marked good)' })" |
                Add-Content -LiteralPath $log -Encoding utf8
            $afterRestart = $true
            $code = $RESTART_REQUESTED
            continue
        }
        if ($gate.Action -eq 'rollback') {
            $co = & git -C $repoRoot checkout -q --detach $lastGood 2>&1 | Out-String
            $coExit = $LASTEXITCODE
            $now = (& git -C $repoRoot rev-parse HEAD 2>$null | Out-String).Trim()
            if ($coExit -ne 0 -or $now -ne $lastGood) {
                # Starting again here would start the code that just died, on a
                # rollback the log claims happened. Stop, and say exactly why.
                "[$(Get-Date -Format o)] ALARM: ROLLBACK FAILED -- the daemon on $current died after $([int]$lived)s (exit $code), and checking out $lastGood did not work (git exit $coExit, HEAD is $now): $($co.Trim()). Senka is DOWN; fix the folder, then Start-ScheduledTask Senka." |
                    Add-Content -LiteralPath $log -Encoding utf8
                if ($code -eq $RESTART_REQUESTED -or $code -eq 0) { $code = 1 }
                break
            }
            $alarm = if ($gate.Cause -eq 'streak') {
                "ALARM: rolled back $current -> $($now): $unhealthyStreak consecutive unhandled deaths at >=90 s (this one after $([int]$lived)s) ($($co.Trim())). The merged code starts but keeps dying -- its output is copied above, from $script:runLog."
            } else {
                "ALARM: the daemon restarted onto $current died after $([int]$lived)s (exit $code$(if ($unhandled) { ', unhandled rejection' })); rolled back to $now ($($co.Trim())) and starting that. The merged code does not start -- its output is copied above, from $script:runLog."
            }
            "[$(Get-Date -Format o)] $alarm" |
                Add-Content -LiteralPath $log -Encoding utf8
            $code = $RESTART_REQUESTED
            continue
        }
        # Only a stop gets here, and a death past 90 s always does.
        if ($crash.Restart -or $crash.Exhausted) {
            $said = "the daemon exited $code after $([int]$lived)s on its own -- cause: $(Get-ExitCause -Code $code -Tail $tail)"
            if ($crash.Restart) {
                "[$(Get-Date -Format o)] CRASH: $said. Starting it again in $CRASH_RESTART_PAUSE_S s (crash restart $($crash.Count) of $MAX_CRASH_RESTARTS in a row; a healthy restart resets the count)" |
                    Add-Content -LiteralPath $log -Encoding utf8
                & $CrashPause $CRASH_RESTART_PAUSE_S
                $code = $RESTART_REQUESTED
                continue
            }
            "[$(Get-Date -Format o)] CRASH: $said. $MAX_CRASH_RESTARTS crash restarts in a row are used up -- not starting it again" |
                Add-Content -LiteralPath $log -Encoding utf8
        }
        "[$(Get-Date -Format o)] gate: stop ($($gate.Reason)) -- the launcher ends here with exit $code; Senka stays DOWN until Start-ScheduledTask Senka" |
            Add-Content -LiteralPath $log -Encoding utf8
    } while ($code -eq $RESTART_REQUESTED)

    $script:DaemonExit = $code
}

# The real daemon may reach the owner's subscription CLIs (claude, codex).
# Opt-in by design: without this a test, a hand-run script or a dev daemon can
# never spend the subscription by accident (src/cli-provider.ts cliCommand).
$env:SENKA_REAL_CLI = '1'

# Node's pool for file work, DNS and crypto: 4 threads unless told otherwise,
# and every fs call in the daemon -- session logs, memories, the vault, an
# untracked file being counted -- waits for one. Measured 2026-09-29 by the
# daemon's own stall probe: a single fs.stat took 29 s while the four were
# busy. Must be in the environment BEFORE node starts; setting it from inside
# the daemon is too late for a pool that already exists. Takes effect on the
# next START OF THE TASK -- a restart through the panel reuses this script as
# it was loaded.
$env:UV_THREADPOOL_SIZE = '16'

if (-not (Test-Path -LiteralPath $secrets)) {
    "[$(Get-Date -Format o)] secrets.ps1 not found; starting with whatever is already in the environment" |
        Add-Content -LiteralPath $log -Encoding utf8
    Invoke-DaemonLoop {
        & cmd /d /c "node --experimental-strip-types `"$entry`" >> `"$script:runLog`" 2>&1"
    }
    exit $script:DaemonExit
}

# Keys named by config/mcp.json as ${VAR}. Added HERE, not to the -Keys default:
# the scheduled task passes its own -Keys list, so a default the task overrides
# would never reach the live daemon. STVORIO_MCP_KEY_PROD opens the owner's
# Stvorio account (its server is ownerOnly -- colleagues never see its tools).
# Absent from the vault, the server is named "not set" in the MCP status and
# nothing else changes. STVORIO_MCP_KEY_DEV is named by config/copilot-bridge.json:
# the key the Stvorio Copilot bridge answers with (DEV until `ship it` points it
# at PROD). PERPLEXITY_API_KEY runs Senka's own Perplexity server (shared with
# the team, on the owner's key) and is the first web_search/research backend
# (src/research.ts reads it from the sealed values, not from process.env).
# The *_SENKA_* names feed the one-click connectors (config/connectors.json):
# client ids/secrets hand Senka to Google and Notion, refresh tokens are written
# by src/connectors.ts through scripts/connector-vault.ps1 after the owner
# approves. They are read BY NAME only; a missing one turns its app off, nothing
# more.
$mcpKeys = @(
    'STVORIO_MCP_KEY_PROD',
    'STVORIO_MCP_KEY_DEV',
    'PERPLEXITY_API_KEY',
    'GOOGLE_SENKA_CLIENT_ID',
    'GOOGLE_SENKA_CLIENT_SECRET',
    'GOOGLE_SENKA_REFRESH_TOKEN',
    'NOTION_MCP_CLIENT_ID',
    'NOTION_MCP_REFRESH_TOKEN'
)
$wanted = @($Keys -split ',' | ForEach-Object { $_.Trim() } | Where-Object { $_ -ne '' }) + $mcpKeys | Select-Object -Unique

# --- key resolution (src/launcher-keys.test.ts runs these two functions verbatim) ---

<#
.SYNOPSIS
  The key names a secrets.ps1 "Not in vault" throw names, or @() for any other message.

.DESCRIPTION
  The launch itself is the probe (TODO -260). secrets.ps1 checks every name
  BEFORE it decrypts anything or starts the child, and throws
  "Not in vault: A, B. Run ./scripts/secrets.ps1 list ..." -- caught here
  in-process, since the tool runs with `&`. The format is pinned on both sides:
  a comment at the throw site in ~/.claude/scripts/secrets.ps1, and the test.
#>
function Get-MissingKeyNames {
    param([string]$Message)
    if ($Message -match '^Not in vault: (.+?)\.') {
        return @($Matches[1] -split ',' | ForEach-Object { $_.Trim() } | Where-Object { $_ -ne '' })
    }
    return @()
}

<#
.SYNOPSIS
  The slow path, one secrets.ps1 call per key -- only when the fast one could not tell.

.DESCRIPTION
  Used when a launch threw something that is NOT a recognisable "Not in vault"
  message (a reworded tool, DPAPI refusing). Each key on its own, so one bad
  key cannot take the others down -- the 2026-09-18 rule, kept as the fallback.
  $Probe is the call; a test passes one that needs no vault.
#>
function Resolve-KeysSlowly {
    param([string[]]$Names, [scriptblock]$Probe)
    $ok = @()
    $dropped = [ordered]@{}
    foreach ($k in $Names) {
        try {
            & $Probe $k
            if ($LASTEXITCODE -eq 0) { $ok += $k } else { $dropped[$k] = "its probe exited $LASTEXITCODE" }
        } catch {
            # Kept, not swallowed: the reason goes to the log beside the name.
            $dropped[$k] = "its probe threw: $($_.Exception.Message)"
        }
    }
    return @{ Ok = $ok; Dropped = $dropped }
}

<#
.SYNOPSIS
  What to do after a launch threw before its child started. Pure.

.DESCRIPTION
  Returns @{ Action = 'drop' | 'outer' | 'slow' | 'keyless'; Gone = <names> }.
  - 'drop'   : the vault named SOME keys missing -- launch again without them.
  - 'outer'  : hand the throw to Invoke-DaemonLoop, which retries in 10 s with
               the full list. Used when the vault named EVERY key missing (it
               reads as empty -- missing, or being rewritten by a `set` right
               now) and for a message that is not "Not in vault" at all.
  - 'slow'   : the last attempt, unknown message: one probe per key, so a
               single bad key cannot keep Senka down.
  - 'keyless': the last attempt, every key missing: start without keys and say
               so, rather than not at all.
#>
function Get-KeyDecision {
    param([string]$Message, [string[]]$Wanted, [bool]$LastAttempt)
    $gone = @(Get-MissingKeyNames -Message $Message)
    if ($gone.Count -gt 0) {
        $left = @($Wanted | Where-Object { $gone -notcontains $_ })
        if ($left.Count -gt 0) { return @{ Action = 'drop'; Gone = $gone } }
        if ($LastAttempt) { return @{ Action = 'keyless'; Gone = $gone } }
        return @{ Action = 'outer'; Gone = $gone }
    }
    if ($LastAttempt) { return @{ Action = 'slow'; Gone = @() } }
    return @{ Action = 'outer'; Gone = @() }
}

# --- end key resolution ---

function Write-MissingKey {
    param([string]$Name, [string]$Reason = '')
    $why = if ($Reason) { "dropped ($Reason)" } else { 'not in the vault' }
    if ($mcpKeys -contains $Name) { "[$(Get-Date -Format o)] $Name $why -- the MCP server that names it in config/mcp.json will show as 'not set'" | Add-Content -LiteralPath $log -Encoding utf8 }
    else { "[$(Get-Date -Format o)] $Name $why -- that provider will not be offered" | Add-Content -LiteralPath $log -Encoding utf8 }
}

<#
.SYNOPSIS
  After a launch threw before its child started: decide (Get-KeyDecision), log,
  and leave the keys for the retry in $script:keyed -- or rethrow to the loop.
#>
function Update-KeyedAfterThrow {
    param(
        [System.Management.Automation.ErrorRecord]$Err,
        # The loop's attempt count and its limit, passed by the launch block.
        [Nullable[int]]$Attempt,
        [Nullable[int]]$MaxAttempts
    )
    $message = $Err.Exception.Message
    # Fails OPEN: if the count did not arrive (a rename in Invoke-DaemonLoop),
    # treat this as the last attempt -- Senka starts with what the vault has,
    # loudly, instead of "never the last attempt" keeping it down in silence.
    if ($null -eq $Attempt -or $null -eq $MaxAttempts) {
        "[$(Get-Date -Format o)] key check: the launch attempt count did not arrive -- treating this as the last attempt" | Add-Content -LiteralPath $log -Encoding utf8
        $last = $true
    } else {
        $last = $Attempt -ge ($MaxAttempts - 1)
    }
    $d = Get-KeyDecision -Message $message -Wanted $script:keyed -LastAttempt $last
    switch ($d.Action) {
        'drop' {
            foreach ($k in $d.Gone) { Write-MissingKey $k }
            $script:keyed = @($script:keyed | Where-Object { $d.Gone -notcontains $_ })
        }
        'keyless' {
            "[$(Get-Date -Format o)] the vault named EVERY key missing on the last attempt -- starting with NO provider key; the next restart checks again" | Add-Content -LiteralPath $log -Encoding utf8
            $script:keyed = @()
        }
        'slow' {
            "[$(Get-Date -Format o)] the keyed launch threw something other than 'Not in vault' on the last attempt ($message) -- checking each key on its own" | Add-Content -LiteralPath $log -Encoding utf8
            $r = Resolve-KeysSlowly -Names $script:keyed -Probe {
                param($k) & $secrets run -Keys $k -- powershell -NoProfile -Command "exit 0" 2>$null | Out-Null
            }
            foreach ($k in $r.Dropped.Keys) { Write-MissingKey $k $r.Dropped[$k] }
            $script:keyed = @($r.Ok)
        }
        default {
            if ($d.Gone.Count -gt 0) {
                "[$(Get-Date -Format o)] the vault named EVERY key missing ($($d.Gone -join ', ')) -- it reads as empty or mid-rewrite; retrying with the full list" | Add-Content -LiteralPath $log -Encoding utf8
            }
            throw $Err
        }
    }
    "[$(Get-Date -Format o)] keys by reference (after the vault check): $(if ($script:keyed.Count -gt 0) { $script:keyed -join ', ' } else { 'NONE' })" | Add-Content -LiteralPath $log -Encoding utf8
}

# Every wanted key goes to EVERY launch; there is no separate probe, and the
# list is rebuilt from $wanted each time (a key added since, or a vault read
# that failed once, costs nothing on the next launch). One missing key still
# never prevents the daemon from starting with the ones the vault holds
# (measured 2026-09-18: ANTHROPIC_API_KEY absent killed the whole launcher) --
# the launch drops what the vault names as missing and goes again. Measured
# 2026-10-04: the old probe ran secrets.ps1 once per key, 28 s for 7 keys on a
# cold task start; the vault's own name check takes 45 ms.
"[$(Get-Date -Format o)] keys requested: $($wanted -join ', ')" | Add-Content -LiteralPath $log -Encoding utf8
# Node's stderr is merged into stdout by cmd, BEFORE PowerShell sees it.
# secrets.ps1 runs with $ErrorActionPreference = 'Stop', and under `*>&1` a
# single line a native child writes to stderr becomes a terminating error there.
# Measured 2026-09-24: one informational console.error at startup killed the
# daemon -- exit 1, nothing in the log after "Running with 3 secret(s)", no
# server. Any later console.error (laya-shadow, desktop trail) would have done
# the same mid-session. cmd /c returns node's exit code, so 75 still restarts.
#
# No PowerShell pipe anywhere on a launch line: cmd writes the launch's own log
# (>>), and the loop is called as a statement. See Invoke-DaemonLoop for why --
# a pipe is held open by every grandchild of the daemon.
#
# A "Not in vault" throw comes BEFORE the child starts, so the retry inside the
# block is the same launch, not a second daemon. Anything the retry throws goes
# to the loop's own launch-failure handling.
Invoke-DaemonLoop {
    $script:keyed = @($wanted)
    try {
        if ($script:keyed.Count -eq 0) { & cmd /d /c "node --experimental-strip-types `"$entry`" >> `"$script:runLog`" 2>&1" }
        else { & $secrets run -Keys $script:keyed -- cmd /d /c "node --experimental-strip-types `"$entry`" >> `"$script:runLog`" 2>&1" }
    } catch {
        # Only a throw from BEFORE the child started is about keys. cmd creates
        # this launch's log the moment it runs; if the file exists, the daemon
        # was started and this is the host error Invoke-DaemonLoop already
        # handles (waiting for that daemon, never launching a second one).
        if (Test-Path -LiteralPath $script:runLog) { throw }
        Update-KeyedAfterThrow -Err $_ -Attempt $launchFailures -MaxAttempts $MAX_LAUNCH_FAILURES
        if ($script:keyed.Count -eq 0) { & cmd /d /c "node --experimental-strip-types `"$entry`" >> `"$script:runLog`" 2>&1" }
        else { & $secrets run -Keys $script:keyed -- cmd /d /c "node --experimental-strip-types `"$entry`" >> `"$script:runLog`" 2>&1" }
    }
}
exit $script:DaemonExit
