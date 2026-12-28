# check-budget.ps1 -- how much of this computer the checks (typecheck, tests)
# may use, and who holds it. Dot-source it, then:
#
#     $b = Enter-CheckBudget -Threads 4 -What 'fast proof, 80 files'
#     if ($null -eq $b -and $script:CheckBudgetOutcome -in @('timeout', 'error')) { <no place: do not run> }
#     try { <typecheck, tests> } finally { $used = Exit-CheckBudget $b }
#
# WHY (2026-11-20): two "slots" limited HOW MANY checks ran, not how much of
# the machine they took, and a check that waited 10 minutes ran anyway.
# Measured over eight days: 68% of the session checks waited, 29% ran without
# a slot, and the PC sat at 100% with 28 test processes while the owner worked.
#
# HOW: the budget is a number of processor threads -- a share of this computer
# (config/check-budget.json "mainCpuPercent", overridden by the owner's
# settings in %LOCALAPPDATA%\senka-check-budget\settings.json). A check asks
# for as many threads as it is heavy; as many checks run as fit.
#   * A thread is a named mutex (Local\<pool>-token-<i>): Windows hands it back
#     when its owner dies however it dies, so a killed check never shrinks the
#     budget. A check takes ALL its threads or none (under one short allocator
#     mutex), so two big checks cannot each hold half and wait for the other.
#     shortcut: Local\ is one Windows sign-in -- a second one (another user, a
#     remote desktop session) has a budget of its own; Global\ when that exists.
#   * Waiting is one line, strictly in order (owner, 2026-12-14): merges first,
#     in the order they came, then everything else in the order it came. Nobody
#     passes anyone ahead -- not even a small check that would fit right now --
#     so while a merge waits, nothing behind it starts. Running checks are
#     never interrupted. A ticket file per waiter keeps the place.
#   * A waiter keeps its place as long as it lives. Only the FIRST in line has
#     a clock (firstInLineMaxSec, one hour): no room by then means a stuck
#     holder, so it leaves, naming who holds the room, and the line goes on.
#   * Waiting is not working: the waited seconds are written to the file
#     PROOF_WAIT_FILE names, and whoever limits the check adds them to its limit.
#   * The holder is put under a HARD CPU cap of exactly its share (a Windows
#     job object, inherited by every process it starts) and told its thread
#     count (SENKA_CHECK_THREADS), so it runs that many tests at once instead
#     of being throttled: an estimate that is wrong makes the check slower,
#     never the computer.
#
# NOTHING runs without a place: no room is said as that (scripts/proof.ps1: a
# red that ran nothing). Enter-TestSlot, the older name every other proof on
# this machine calls, takes the WHOLE budget (its size is unknown); its callers
# never looked at "no place", so there it ends the process with exit 75. It
# gets no cap of its own -- those callers cap themselves (heavy-cap.ps1), and a
# second, tighter job around a suite that runs six files at once starved it
# (2026-10-09: 70 min instead of 19).
#
# Every take and release is appended to events.jsonl in the budget folder.
# An error inside is "no place" too, loudly: a broken line must not let everyone through.
# ASCII only: Windows PowerShell 5.1 reads .ps1 as ANSI.

$CheckBudgetLibDir = $PSScriptRoot

# Where the budget keeps its state: the owner's settings, the event log, the
# waiting line. SENKA_CHECK_DIR moves it (tests).
function Get-CheckBudgetRoot {
    if ($env:SENKA_CHECK_DIR) { return $env:SENKA_CHECK_DIR }
    $base = if ($env:LOCALAPPDATA) { $env:LOCALAPPDATA } else { [IO.Path]::GetTempPath() }
    return (Join-Path $base 'senka-check-budget')
}

# The repository's defaults (config\check-budget.json beside the scripts
# folder), overridden key by key by the owner's settings on this computer.
function Get-CheckBudgetConfig {
    $cfg = $null
    $defaults = @()
    if ($env:SENKA_CHECK_CONFIG) { $defaults = @($env:SENKA_CHECK_CONFIG) }
    elseif ($CheckBudgetLibDir) { $defaults = @(Join-Path (Split-Path -Parent $CheckBudgetLibDir) 'config\check-budget.json') }
    foreach ($p in $defaults) {
        if ($null -ne $cfg -or -not (Test-Path -LiteralPath $p)) { continue }
        try { $cfg = [IO.File]::ReadAllText($p) | ConvertFrom-Json } catch { Write-Host "check-budget: $p is unreadable ($($_.Exception.Message))" }
    }
    $own = Join-Path (Get-CheckBudgetRoot) 'settings.json'
    if (Test-Path -LiteralPath $own) {
        try {
            $mine = [IO.File]::ReadAllText($own) | ConvertFrom-Json
            if ($null -eq $cfg) { $cfg = $mine }
            else { foreach ($pr in $mine.PSObject.Properties) { $cfg | Add-Member -NotePropertyName $pr.Name -NotePropertyValue $pr.Value -Force } }
        } catch { Write-Host "check-budget: $own is unreadable ($($_.Exception.Message)) -- the defaults apply" }
    }
    return $cfg
}

function Get-CheckSettingInt($Cfg, [string]$Name, [int]$Fallback, [string]$EnvName = '') {
    $v = 0
    if ($EnvName -and [int]::TryParse([string][Environment]::GetEnvironmentVariable($EnvName), [ref]$v) -and $v -gt 0) { return $v }
    if ($Name -and $null -ne $Cfg -and [int]::TryParse([string]$Cfg.$Name, [ref]$v) -and $v -gt 0) { return $v }
    return $Fallback
}

# This computer's budget: @{ Threads; Percent; Logical }.
function Get-CheckBudget([int]$Percent = 0, $Cfg = $null) {
    $logical = [Environment]::ProcessorCount
    $v = 0
    if ($Percent -le 0 -and [int]::TryParse([string]$env:SENKA_CHECK_PERCENT, [ref]$v) -and $v -gt 0) { $Percent = $v }
    if ($Percent -le 0) {
        if ($null -eq $Cfg) { $Cfg = Get-CheckBudgetConfig }
        $Percent = Get-CheckSettingInt $Cfg 'mainCpuPercent' 0
        if ($Percent -le 0) { $Percent = 50; Write-Host "check-budget: no readable setting 'mainCpuPercent' -- half of this computer is used" }
    }
    if ($Percent -gt 100) { $Percent = 100 }
    return @{ Threads = [Math]::Max(1, [int][Math]::Floor($logical * $Percent / 100)); Percent = $Percent; Logical = $logical }
}

# How many threads a check of this many test files asks for (config "sizes").
# 0 = the whole budget (no readable sizes).
function Get-CheckThreadsFor([int]$Files, $Cfg = $null) {
    if ($null -eq $Cfg) { $Cfg = Get-CheckBudgetConfig }
    $last = 0
    if ($null -ne $Cfg) {
        foreach ($s in @($Cfg.sizes)) {
            $t = 0; $m = 0
            if (-not [int]::TryParse([string]$s.threads, [ref]$t) -or $t -le 0) { continue }
            $last = $t
            if ([int]::TryParse([string]$s.maxFiles, [ref]$m) -and $m -gt 0 -and $Files -le $m) { return $t }
        }
    }
    return $last
}

function Write-CheckEvent([hashtable]$Fields) {
    try {
        $dir = Get-CheckBudgetRoot
        if (-not (Test-Path -LiteralPath $dir)) { [void][IO.Directory]::CreateDirectory($dir) }
        $Fields['at'] = [DateTime]::UtcNow.ToString('o')
        $Fields['host'] = $env:COMPUTERNAME
        $Fields['pid'] = $PID
        if ($env:SENKA_CHECK_ID) { $Fields['id'] = $env:SENKA_CHECK_ID }
        $line = ($Fields | ConvertTo-Json -Compress -Depth 4) + "`n"
        for ($i = 0; $i -lt 5; $i++) {
            try { [IO.File]::AppendAllText((Join-Path $dir 'events.jsonl'), $line, (New-Object Text.UTF8Encoding($false))); return }
            catch { Start-Sleep -Milliseconds 80 }   # another check is appending right now
        }
        Write-Host 'check-budget: the event log is busy -- this event was not recorded'
    } catch { Write-Host "check-budget: the event log could not be written ($($_.Exception.Message))" }
}

function Test-CheckMutexTaken($Mutex, [int]$Ms) {
    try { return $Mutex.WaitOne($Ms) }
    catch {
        # PowerShell wraps the .NET exception; look one level in.
        $ex = $_.Exception
        if ($ex -isnot [System.Threading.AbandonedMutexException] -and $ex.InnerException) { $ex = $ex.InnerException }
        if ($ex -is [System.Threading.AbandonedMutexException]) { return $true }   # its holder died: ours now
        throw
    }
}

# $Need threads or none, decided under the allocator so nobody holds a part.
function Get-CheckTokens([string]$Pool, [int]$Total, [int]$Need) {
    $alloc = New-Object System.Threading.Mutex($false, "Local\$Pool-alloc")
    $own = $false
    $got = @()
    try {
        $own = Test-CheckMutexTaken $alloc 5000
        if (-not $own) { return $null }
        for ($i = 0; $i -lt $Total -and $got.Count -lt $Need; $i++) {
            $m = New-Object System.Threading.Mutex($false, "Local\$Pool-token-$i")
            if (Test-CheckMutexTaken $m 0) { $got += $m } else { $m.Dispose() }
        }
        if ($got.Count -lt $Need) {
            foreach ($m in $got) { $m.ReleaseMutex(); $m.Dispose() }
            $got = @()
            return $null
        }
        $out = $got
        $got = @()
        return , $out
    } catch {
        foreach ($m in $got) { try { $m.ReleaseMutex(); $m.Dispose() } catch { Write-Host "check-budget: a thread could not be handed back ($($_.Exception.Message)); it frees when this process ends" } }
        throw
    } finally {
        if ($own) { $alloc.ReleaseMutex() }
        $alloc.Dispose()
    }
}

# The hard cap: this process and everything it starts, at $Rate hundredths of a
# percent of ALL processors (2500 = a quarter of the machine); 0 lifts it.
# One unnamed job per process -- a fresh job is always empty, so it nests under
# whatever job the caller is already in (measured 2026-10-08, heavy-cap.ps1).
function Set-CheckCpuCap([int]$Rate) {
    try {
        if (-not ('SenkaCheckJob' -as [type])) {
            Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class SenkaCheckJob {
    [StructLayout(LayoutKind.Sequential)]
    struct CpuRate { public uint ControlFlags; public uint Rate; }
    [StructLayout(LayoutKind.Sequential)]
    struct Accounting {
        public long TotalUserTime; public long TotalKernelTime; public long ThisPeriodTotalUserTime; public long ThisPeriodTotalKernelTime;
        public uint TotalPageFaultCount; public uint TotalProcesses; public uint ActiveProcesses; public uint TotalTerminatedProcesses;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct BasicLimit {
        public long PerProcessUserTimeLimit; public long PerJobUserTimeLimit; public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize; public UIntPtr MaximumWorkingSetSize; public uint ActiveProcessLimit;
        public UIntPtr Affinity; public uint PriorityClass; public uint SchedulingClass;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct IoCounters { public ulong ReadOps; public ulong WriteOps; public ulong OtherOps; public ulong ReadBytes; public ulong WriteBytes; public ulong OtherBytes; }
    [StructLayout(LayoutKind.Sequential)]
    struct ExtendedLimit {
        public BasicLimit Basic; public IoCounters Io;
        public UIntPtr ProcessMemoryLimit; public UIntPtr JobMemoryLimit; public UIntPtr PeakProcessMemoryUsed; public UIntPtr PeakJobMemoryUsed;
    }
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern IntPtr CreateJobObjectW(IntPtr attrs, string name);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetInformationJobObject(IntPtr job, int infoClass, ref CpuRate info, int length);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool QueryInformationJobObject(IntPtr job, int infoClass, out Accounting info, int length, IntPtr returned);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool QueryInformationJobObject(IntPtr job, int infoClass, out ExtendedLimit info, int length, IntPtr returned);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll")]
    static extern IntPtr GetCurrentProcess();
    static IntPtr job = IntPtr.Zero;
    // JobObjectCpuRateControlInformation = 15; ENABLE = 0x1, HARD_CAP = 0x4.
    static bool Rate(IntPtr j, int rate) {
        CpuRate info = new CpuRate();
        if (rate > 0) { info.ControlFlags = 0x1 | 0x4; info.Rate = (uint)rate; }
        return SetInformationJobObject(j, 15, ref info, Marshal.SizeOf(typeof(CpuRate)));
    }
    public static string Cap(int rate) {
        if (job != IntPtr.Zero) return Rate(job, rate) ? "ok" : "cap failed (" + Marshal.GetLastWin32Error() + ")";
        if (rate <= 0) return "ok";
        IntPtr j = CreateJobObjectW(IntPtr.Zero, null);
        if (j == IntPtr.Zero) return "create failed (" + Marshal.GetLastWin32Error() + ")";
        if (!Rate(j, rate)) { int e = Marshal.GetLastWin32Error(); CloseHandle(j); return "cap failed (" + e + ")"; }
        if (!AssignProcessToJobObject(j, GetCurrentProcess())) { int e = Marshal.GetLastWin32Error(); CloseHandle(j); return "assign failed (" + e + ")"; }
        job = j;
        return "ok";
    }
    // Processor seconds used by everything in the job so far; -1 = cannot tell.
    public static double CpuSeconds() {
        Accounting a;
        if (job == IntPtr.Zero || !QueryInformationJobObject(job, 1, out a, Marshal.SizeOf(typeof(Accounting)), IntPtr.Zero)) return -1;
        return (a.TotalUserTime + a.TotalKernelTime) / 10000000.0;
    }
    // Most memory the job's processes held together, in bytes; -1 = cannot tell.
    public static long PeakBytes() {
        ExtendedLimit x;
        if (job == IntPtr.Zero || !QueryInformationJobObject(job, 9, out x, Marshal.SizeOf(typeof(ExtendedLimit)), IntPtr.Zero)) return -1;
        return (long)x.PeakJobMemoryUsed.ToUInt64();
    }
}
'@
        }
        $r = [SenkaCheckJob]::Cap($Rate)
        if ($r -ne 'ok') { return "not capped: $r" }
        if ($Rate -le 0) { return 'cap lifted' }
        return ('hard cap {0:0.#}%' -f ($Rate / 100.0))
    } catch {
        return "not capped: $($_.Exception.Message)"
    }
}

# Who holds threads right now, from the notes the holders keep. A note whose
# process is gone -- or whose pid now belongs to a process started later
# (Windows reuses them) -- is a leftover and is removed.
function Get-CheckHolders([string]$HoldDir) {
    $out = @()
    $unverified = 0
    foreach ($f in @(Get-ChildItem -LiteralPath $HoldDir -File -Filter '*.json' -ErrorAction SilentlyContinue)) {
        try { $h = [IO.File]::ReadAllText($f.FullName) | ConvertFrom-Json } catch { continue }   # being written right now
        $p = Get-Process -Id ([int]$h.pid) -ErrorAction SilentlyContinue
        $born = $null
        if ($null -ne $p) { try { $born = $p.StartTime.ToUniversalTime() } catch { } }
        $since = [DateTime]::MaxValue
        # PowerShell 7's ConvertFrom-Json already made it a date.
        if ($h.since -is [DateTime]) { $since = $h.since.ToUniversalTime() }
        elseif (-not [DateTime]::TryParse([string]$h.since, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::AdjustToUniversal, [ref]$since)) { $since = [DateTime]::MaxValue }
        if ($null -eq $p -or ($null -ne $born -and $born -gt $since)) { Remove-Item -LiteralPath $f.FullName -Force -ErrorAction SilentlyContinue; continue }
        # Windows may reuse this PID for a service whose start time we cannot read.
        if ($null -eq $born -or $since -eq [DateTime]::MaxValue) {
            $unverified++
            $reason = if ($null -eq $born) { 'process start time unavailable' } else { 'invalid record time' }
            $out += "unverified record for pid $($h.pid): $reason"
            continue
        }
        $name = if ($h.what) { $h.what } elseif ($h.merge) { 'merge check' } else { 'check' }
        $age = [Math]::Max(0, [int]([DateTime]::UtcNow - $since).TotalSeconds)
        if ($name -notmatch '\babout \d') {
            # Bound the lookup even on a machine with months of check history.
            $log = Join-Path (Get-CheckBudgetRoot) 'events.jsonl'
            $estimate = 'duration unknown (no previous run)'
            foreach ($line in @(Get-Content -LiteralPath $log -Tail 200 -ErrorAction SilentlyContinue)) {
                try { $event = $line | ConvertFrom-Json -ErrorAction Stop } catch { continue } # concurrent append
                if ($event.kind -ne 'check' -or $event.threads -ne $h.threads -or $event.wall -le 0) { continue }
                if ($name -like '* (whole budget)' -and $event.what -eq 'a check that does not say its size' -and $event.merge -eq $h.merge) {
                    $estimate = "about $($event.wall) s based on last legacy check"
                }
                if ($event.what -eq $name) {
                    $estimate = "about $($event.wall) s based on last run"
                }
            }
            $name = "$name, $estimate"
        }
        $out += "$($h.threads) by pid $($h.pid) ($name, $age s elapsed)"
    }
    if ($unverified -gt 0) { $out += "$unverified holder record(s) could not be verified" }
    return , $out
}

function Enter-CheckBudget([int]$Threads = 0, [switch]$Merge, [int]$MaxWaitSec = 0, [string]$What = '', [int]$Percent = 0, [switch]$NoCap) {
    # Why the call returned: 'acquired' | 'skipped' (inside a holder or a test:
    # run) | 'timeout' (no room) | 'error' (the line itself failed) -- the last
    # two mean: do not run. $script:CheckBudgetWhy says it in words.
    $script:CheckBudgetOutcome = 'skipped'
    $script:CheckBudgetWhy = ''
    # A check started BY a check that already holds its threads (the suite's
    # tests run proof.ps1 on fixture repos) is part of that check: waiting for
    # more would block the outer one on itself (2026-10-06). Same for a proof
    # started by a test (NODE_TEST_CONTEXT, VITEST).
    if ([Environment]::GetEnvironmentVariable('PROOF_TEST_SLOT_HELD') -eq '1') {
        # ...while that check is still there. A process that outlived the check
        # which started it (SENKA_CHECK_HOLDER names it) is on its own: it must
        # not run outside the budget for the rest of its life without a word.
        $hp = 0
        $by = [Environment]::GetEnvironmentVariable('SENKA_CHECK_HOLDER')
        if (-not $by -or -not [int]::TryParse($by, [ref]$hp) -or $hp -eq $PID -or (Get-Process -Id $hp -ErrorAction SilentlyContinue)) { return $null }
        Write-Host "check-budget: the check that started this process (pid $hp) has ended -- taking a place of its own."
    }
    if ([Environment]::GetEnvironmentVariable('NODE_TEST_CONTEXT') -or [Environment]::GetEnvironmentVariable('VITEST')) { return $null }
    $tokens = $null
    $ticket = $null
    try {
        $cfg = Get-CheckBudgetConfig
        $budget = Get-CheckBudget $Percent $cfg
        $total = [int]$budget.Threads
        $need = if ($Threads -le 0 -or $Threads -gt $total) { $total } else { $Threads }
        # 0 = no limit on the whole wait; only the first in line has a clock.
        if ($MaxWaitSec -le 0) { $MaxWaitSec = Get-CheckSettingInt $null '' 0 'SENKA_CHECK_WAIT_SEC' }
        $headSec = Get-CheckSettingInt $cfg 'firstInLineMaxSec' 3600 'SENKA_CHECK_HEAD_SEC'
        # Whoever limits this check adds the seconds in this file to its limit.
        $waitFile = [Environment]::GetEnvironmentVariable('PROOF_WAIT_FILE')
        $waitBase = 0
        if ($waitFile -and (Test-Path -LiteralPath $waitFile)) { $null = [int]::TryParse([IO.File]::ReadAllText($waitFile).Trim(), [ref]$waitBase) }
        # A caller that will be killed (the merge queue) says when, in
        # PROOF_DEADLINE_UTC. One that does not count the waiting apart must
        # not have the wait eat the time the suite itself needs.
        $deadline = [DateTime]::MinValue
        $deadlineRaw = [Environment]::GetEnvironmentVariable('PROOF_DEADLINE_UTC')
        if ($deadlineRaw) {
            $Merge = $true
            if (-not [DateTime]::TryParse($deadlineRaw, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::RoundtripKind, [ref]$deadline)) {
                $deadline = [DateTime]::MinValue
                Write-Host "check-budget: PROOF_DEADLINE_UTC '$deadlineRaw' is unreadable -- waiting as if there were none."
            } elseif (-not $waitFile) {
                $reserve = Get-CheckSettingInt $null '' 480 'PROOF_TEST_RESERVE_SEC'
                $left = [Math]::Max(1, [int]($deadline.ToUniversalTime() - [DateTime]::UtcNow).TotalSeconds - $reserve)
                if ($MaxWaitSec -le 0 -or $left -lt $MaxWaitSec) { $MaxWaitSec = $left }
            }
        }
        $pool = if ($env:SENKA_CHECK_POOL) { $env:SENKA_CHECK_POOL } else { 'senka-check' }
        $base = Join-Path (Get-CheckBudgetRoot) $pool
        $queueDir = Join-Path $base 'queue'
        $holdDir = Join-Path $base 'holders'
        foreach ($d in @($queueDir, $holdDir)) { if (-not (Test-Path -LiteralPath $d)) { [void][IO.Directory]::CreateDirectory($d) } }
        # The ticket: <0 merge | 1 other><arrival ticks>-<pid>-<threads>. Held
        # open with DeleteOnClose, so Windows removes it when this process ends
        # however it ends, and deleting an older one succeeds only on a leftover.
        $ticketName = '{0}{1:D19}-{2}-{3}' -f $(if ($Merge) { 0 } else { 1 }), [DateTime]::UtcNow.Ticks, $PID, $need
        $ticket = New-Object System.IO.FileStream((Join-Path $queueDir $ticketName), [System.IO.FileMode]::CreateNew, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::Read, 4096, [System.IO.FileOptions]::DeleteOnClose)
        $start = Get-Date
        $headAt = $null
        $saidAt = $null
        while ($true) {
            $blocked = $null   # the first one ahead; nobody is passed
            # Stop: a line that cannot be read is not an empty line.
            foreach ($f in @(Get-ChildItem -LiteralPath $queueDir -File -ErrorAction Stop | Sort-Object Name)) {
                if ($f.Name -ge $ticketName) { break }
                if ($f.Name -notmatch '^([01])(\d{19})-(\d+)-(\d+)$') { continue }
                $tprio = $Matches[1]; $tticks = [long]$Matches[2]; $tpid = [int]$Matches[3]; $tneed = [int]$Matches[4]
                $alive = $true
                try { [System.IO.File]::Delete($f.FullName); $alive = $false } catch { if (-not (Get-Process -Id $tpid -ErrorAction SilentlyContinue)) { $alive = $false } }
                if (-not $alive) { continue }
                $waitedThere = ([DateTime]::UtcNow - [DateTime]::new($tticks, [DateTimeKind]::Utc)).TotalSeconds
                $blocked = "pid $tpid (wants $tneed, waiting $([int]$waitedThere) s$(if ($tprio -eq '0') { ', a merge' }))"
                break
            }
            if ($null -eq $blocked) { $tokens = Get-CheckTokens $pool $total $need }
            if ($null -ne $tokens) { break }
            $elapsed = ((Get-Date) - $start).TotalSeconds
            if ($waitFile) { try { [IO.File]::WriteAllText($waitFile, "$($waitBase + [int]$elapsed)") } catch { } }   # being read this instant: the next round writes it
            if ($null -ne $blocked) { $headAt = $null } elseif ($null -eq $headAt) { $headAt = Get-Date }
            $headFor = if ($null -ne $headAt) { [int]((Get-Date) - $headAt).TotalSeconds } else { 0 }
            $spent = $MaxWaitSec -gt 0 -and $elapsed -ge $MaxWaitSec
            $stuck = $headFor -ge $headSec
            $say = $null -eq $saidAt -or ((Get-Date) - $saidAt).TotalSeconds -ge 60
            if ($spent -or $stuck -or $say) {
                $held = Get-CheckHolders $holdDir
                $why = if ($null -ne $blocked) { "behind $blocked$(if ($held.Count) { "; in use: $($held -join '; ')" })" } else { "in use: $(if ($held.Count) { $held -join '; ' } else { 'by checks whose processes could not be confirmed' })" }
            }
            if ($spent -or $stuck) {
                $script:CheckBudgetOutcome = 'timeout'
                $script:CheckBudgetWhy = "no room for $need thread(s) after $([int]$elapsed) s$(if ($stuck) { " ($headFor s of it first in line)" }) -- $why"
                Write-Host "check-budget: $script:CheckBudgetWhy."
                Write-CheckEvent @{ kind = 'timeout'; threads = $need; total = $total; waited = [int]$elapsed; what = $What; merge = [bool]$Merge; stuck = $stuck; why = $why }
                return $null
            }
            if ($say) {
                # Always printed: a check that sits silent for minutes reads like a hang.
                Write-Host "check-budget: waiting for $need of $total thread(s) -- $why."
                $saidAt = Get-Date
            }
            # The last nap ends at the limit: whole naps made a 2 s wait last 3 s.
            $nap = if ($MaxWaitSec -gt 0) { [Math]::Min(1500.0, [Math]::Ceiling(($MaxWaitSec - $elapsed) * 1000)) } else { 1500 }
            Start-Sleep -Milliseconds ([int]$nap)
        }
        $ticket.Dispose(); $ticket = $null
        $waited = [int]((Get-Date) - $start).TotalSeconds
        $null = Get-CheckHolders $holdDir   # clears the leftovers
        if ($waitFile) {
            try { [IO.File]::WriteAllText($waitFile, "$($waitBase + $waited)") } catch { Write-Host "check-budget: the waited time could not be written ($($_.Exception.Message))" }
            # The limit moved by the wait; what runs inside this check does not wait on its account.
            if ($deadline -ne [DateTime]::MinValue) { [Environment]::SetEnvironmentVariable('PROOF_DEADLINE_UTC', $deadline.ToUniversalTime().AddSeconds($waited).ToString('o'), 'Process') }
            [Environment]::SetEnvironmentVariable('PROOF_WAIT_FILE', $null, 'Process')
        }
        $cap = 'no cap of its own'
        $cpu0 = -1
        if (-not $NoCap) {
            $cap = Set-CheckCpuCap ([int][Math]::Round(10000.0 * $need / $budget.Logical))
            try { $cpu0 = [SenkaCheckJob]::CpuSeconds() } catch { }
        }
        # Children of this process (the suite it is about to run) inherit both.
        [Environment]::SetEnvironmentVariable('PROOF_TEST_SLOT_HELD', '1', 'Process')
        [Environment]::SetEnvironmentVariable('SENKA_CHECK_HOLDER', "$PID", 'Process')
        [Environment]::SetEnvironmentVariable('SENKA_CHECK_THREADS', "$need", 'Process')
        $holder = Join-Path $holdDir "$PID.json"
        try { [IO.File]::WriteAllText($holder, (@{ pid = $PID; threads = $need; since = [DateTime]::UtcNow.ToString('o'); what = $What; merge = [bool]$Merge } | ConvertTo-Json -Compress)) } catch { $holder = $null }
        Write-Host "check-budget: $need of $total thread(s) taken (the budget is $($budget.Percent)% of this computer's $($budget.Logical)); $cap$(if ($waited -ge 2) { "; waited $waited s" })"
        $script:CheckBudgetOutcome = 'acquired'
        return @{ Tokens = $tokens; Threads = $need; Total = $total; Percent = $budget.Percent; Started = (Get-Date); Waited = $waited; Cap = $cap; Capped = (-not $NoCap); Cpu0 = $cpu0; Holder = $holder; WaitFile = $waitFile; What = $What; Merge = [bool]$Merge }
    } catch {
        $script:CheckBudgetOutcome = 'error'
        $script:CheckBudgetWhy = "the line itself failed: $($_.Exception.Message)"
        Write-Host "check-budget: $script:CheckBudgetWhy -- no place, nothing may run."
        Write-CheckEvent @{ kind = 'queue-error'; merge = [bool]$Merge; what = $What; why = $_.Exception.Message }
        if ($null -ne $tokens) { foreach ($m in $tokens) { try { $m.ReleaseMutex(); $m.Dispose() } catch { Write-Host "check-budget: a thread could not be handed back ($($_.Exception.Message)); it frees when this process ends" } } }
        return $null
    } finally {
        if ($null -ne $ticket) { $ticket.Dispose() }
    }
}

# Hands the threads back and lifts the cap. Returns what the check used:
# @{ WallSec; CpuSec; AvgThreads; PeakMB } (-1 where it cannot be told).
function Exit-CheckBudget($Ticket, [hashtable]$Note = $null) {
    if ($null -eq $Ticket) { return $null }
    $wall = 0.001; $cpu = -1; $peak = -1
    try {
        $wall = [Math]::Max(0.001, ((Get-Date) - $Ticket['Started']).TotalSeconds)
        if ($Ticket['Capped']) {
            try {
                $c = [SenkaCheckJob]::CpuSeconds()
                if ($c -ge 0 -and $Ticket['Cpu0'] -ge 0) { $cpu = [Math]::Round($c - $Ticket['Cpu0'], 1) }
                $p = [SenkaCheckJob]::PeakBytes()
                if ($p -ge 0) { $peak = [int]($p / 1MB) }
            } catch { Write-Host "check-budget: what the check used could not be read ($($_.Exception.Message))" }
            $lift = Set-CheckCpuCap 0
            if ($lift -ne 'cap lifted' -and $Ticket['Cap'] -like 'hard cap*') { Write-Host "check-budget: $lift -- this process stays capped until it ends" }
        }
    } catch {
        Write-Host "check-budget: closing the check failed ($($_.Exception.Message)) -- its threads are handed back all the same"
    } finally {
        # Whatever happened above (the caller may run under 'Stop' or strict mode), the threads go back.
        [Environment]::SetEnvironmentVariable('PROOF_TEST_SLOT_HELD', $null, 'Process')
        [Environment]::SetEnvironmentVariable('SENKA_CHECK_HOLDER', $null, 'Process')
        [Environment]::SetEnvironmentVariable('SENKA_CHECK_THREADS', $null, 'Process')
        if ($Ticket['WaitFile']) { [Environment]::SetEnvironmentVariable('PROOF_WAIT_FILE', $Ticket['WaitFile'], 'Process') }
        if ($Ticket['SetHeavy']) { [Environment]::SetEnvironmentVariable('CLAUDE_HEAVY_CPU_TOTAL', $null, 'Process') }
        foreach ($m in @($Ticket['Tokens'])) {
            try { $m.ReleaseMutex() } catch { Write-Host "check-budget: release failed ($($_.Exception.Message)); the thread frees when this process ends." }
            try { $m.Dispose() } catch { Write-Host "check-budget: dispose: $($_.Exception.Message)" }
        }
        if ($Ticket['Holder']) { Remove-Item -LiteralPath $Ticket['Holder'] -Force -ErrorAction SilentlyContinue }
    }
    $used = @{ WallSec = [int]$wall; CpuSec = $cpu; AvgThreads = $(if ($cpu -ge 0) { [Math]::Round($cpu / $wall, 1) } else { -1 }); PeakMB = $peak }
    $ev = @{ kind = 'check'; threads = $Ticket.Threads; total = $Ticket.Total; waited = $Ticket.Waited; wall = $used.WallSec; cpu = $cpu; avgThreads = $used.AvgThreads; peakMB = $peak; cap = $Ticket.Cap; what = $Ticket.What; merge = $Ticket.Merge }
    if ($null -ne $Note) { foreach ($k in $Note.Keys) { $ev[$k] = $Note[$k] } }
    Write-CheckEvent $ev
    return $used
}

# ---- green results, remembered by the code they proved ----------------------
# The same code is not proven twice (owner, 2026-12-14): a session that only
# answered a question, a second turn, or another session on the same files
# started the whole check again. One small file per result in the budget folder,
# named by the CONTENT of the work folder -- so one changed letter is new code.
# Never asked for a merge: the merge queue always proves the merged tree whole.

# The git tree of everything in the work folder (staged, unstaged, untracked),
# built on a copy of the index. '' = could not be told; the caller then runs.
function Get-WorkTreeOid([string]$Top) {
    $ErrorActionPreference = 'Continue'   # git warns on stderr; under 'Stop' PowerShell 5.1 throws on that
    $idx = Join-Path ([IO.Path]::GetTempPath()) ('check-tree-' + [guid]::NewGuid().ToString('N').Substring(0, 10) + '.idx')
    $prev = $env:GIT_INDEX_FILE
    try {
        $real = ((& git -C $Top rev-parse --path-format=absolute --git-path index 2>$null) | Out-String).Trim()
        if (-not $real -or -not (Test-Path -LiteralPath $real)) { return '' }
        Copy-Item -LiteralPath $real -Destination $idx -ErrorAction Stop
        $env:GIT_INDEX_FILE = $idx
        # A file git was told to overlook (assume-unchanged, skip-worktree) can differ without changing the tree.
        if (@(& git -C $Top ls-files -v 2>$null | Where-Object { $_ -cmatch '^[a-zS] ' }).Count -gt 0) { return '' }
        $null = & git -C $Top add --all 2>$null
        if ($LASTEXITCODE -ne 0) { return '' }
        # The proof's own token is not the code. Not as an exclude above: git fails on a pathspec that names an ignored file.
        $null = & git -C $Top rm -q --cached --ignore-unmatch -- .proof-green 2>$null
        if ($LASTEXITCODE -ne 0) { return '' }
        $oid = ((& git -C $Top write-tree 2>$null) | Out-String).Trim()
        if ($LASTEXITCODE -eq 0 -and $oid -match '^[0-9a-f]{40,64}$') { return $oid }
        return ''
    } catch {
        Write-Host "check-budget: this folder's content could not be read as one tree ($($_.Exception.Message)) -- no earlier result is reused"
        return ''
    } finally {
        if ($null -eq $prev) { Remove-Item Env:GIT_INDEX_FILE -ErrorAction SilentlyContinue } else { $env:GIT_INDEX_FILE = $prev }
        Remove-Item -LiteralPath $idx -Force -ErrorAction SilentlyContinue
    }
}

# $Kind: 'full', or 'fast-<merge base>' (what a fast proof runs depends on what
# the change is measured against). Another Node is another result.
function Get-GreenFile([string]$Tree, [string]$Kind) {
    $node = ((& node --version) | Out-String).Trim() -replace '[^\w.]', ''
    return (Join-Path (Join-Path (Get-CheckBudgetRoot) 'green') "$Tree-$Kind-$node.json")
}

# The remembered green run of exactly this code, or $null. A full one also answers a fast question.
function Find-GreenTree([string]$Tree, [string]$Kind) {
    if (-not $Tree) { return $null }
    foreach ($k in @('full', $Kind) | Select-Object -Unique) {
        $f = Get-GreenFile $Tree $k
        # A week: long enough for a paused session, short enough that a test which depends on the date is run again.
        if (-not (Test-Path -LiteralPath $f) -or (Get-Item -LiteralPath $f).LastWriteTimeUtc -lt [DateTime]::UtcNow.AddDays(-7)) { continue }
        try { return ([IO.File]::ReadAllText($f) | ConvertFrom-Json) } catch { Write-Host "check-budget: $f is unreadable ($($_.Exception.Message)) -- the check runs" }
    }
    return $null
}

function Save-GreenTree([string]$Tree, [string]$Kind, [string]$Where, $Stages) {
    if (-not $Tree) { return }
    try {
        $f = Get-GreenFile $Tree $Kind
        $dir = Split-Path -Parent $f
        [void][IO.Directory]::CreateDirectory($dir)
        Get-ChildItem -LiteralPath $dir -File -Filter '*.json' | Where-Object { $_.LastWriteTimeUtc -lt [DateTime]::UtcNow.AddDays(-7) } | Remove-Item -Force -ErrorAction SilentlyContinue
        [IO.File]::WriteAllText($f, (@{ at = [DateTime]::UtcNow.ToString('o'); where = $Where; stages = @($Stages) } | ConvertTo-Json -Compress), (New-Object Text.UTF8Encoding($false)))
    } catch { Write-Host "check-budget: this green result was not remembered ($($_.Exception.Message)) -- the same code will be checked again" }
}

# ---- the older names: every other proof on this machine calls these ---------
# (the hook proof the merge queue runs, Stvorio's proof, heavy.ps1). They do
# not say how big they are, so they take the whole budget, one at a time.
function Get-TestSlotSetting([string]$Name, [int]$Default) {
    $v = 0
    $raw = [Environment]::GetEnvironmentVariable($Name)
    if ($raw -and [int]::TryParse($raw, [ref]$v) -and $v -gt 0) { return $v }
    return $Default
}

function Enter-TestSlot([int]$Slots = 0, [int]$MaxWaitSec = 0) {
    $script:TestSlotOutcome = 'skipped'
    # A caller's own short wait (heavy.ps1 asks for 5 s) is a question; it reads the answer.
    $probe = $MaxWaitSec -gt 0
    if ($MaxWaitSec -le 0) { $MaxWaitSec = Get-TestSlotSetting 'PROOF_TEST_SLOT_WAIT_SEC' 0 }
    $isMerge = [bool][Environment]::GetEnvironmentVariable('PROOF_DEADLINE_UTC')
    $caller = if ($MyInvocation.ScriptName) { Split-Path -Leaf $MyInvocation.ScriptName } else { 'Enter-TestSlot' }
    $label = if ($isMerge) { 'merge' } else { 'local' }
    $t = Enter-CheckBudget -Threads 0 -MaxWaitSec $MaxWaitSec -NoCap -What "$label check via $caller (whole budget)"
    $script:TestSlotOutcome = $script:CheckBudgetOutcome
    if ($null -ne $t) {
        # heavy.ps1 caps itself right after this call (heavy-cap.ps1, 75% by
        # default): at the budget instead. A merge's proof capped itself
        # BEFORE asking for the slot and keeps that cap.
        if (-not $isMerge -and $env:CLAUDE_HEAVY_CAPPED -ne '1' -and -not $env:CLAUDE_HEAVY_CPU_TOTAL -and $t.Percent -ge 10) {
            [Environment]::SetEnvironmentVariable('CLAUDE_HEAVY_CPU_TOTAL', "$($t.Percent)", 'Process')
            $t.SetHeavy = $true
        }
    } elseif ($script:CheckBudgetOutcome -in @('timeout', 'error') -and -not $probe) {
        # These callers run whatever this returns, so "no place" has to end them.
        Write-Host "check-budget: NO PLACE -- $script:CheckBudgetWhy. Nothing ran, so this says nothing about the code; try again (exit 75)."
        exit 75
    }
    return $t
}

function Exit-TestSlot($Slot) {
    if ($null -eq $Slot) { return }
    $null = Exit-CheckBudget $Slot
}

# ---- the Windows suite: ONE local run at a time -----------------------------
# WHY (2026-10-15): a merge proof's `npm run test:windows` and a session's ran
# side by side and the PC sat at 100% CPU. The Windows half normally runs on
# the second PC (win-run.ps1); this mutex covers what still runs HERE.
# Always taken AFTER the budget, never before -- every caller locks in the
# same order. A dead holder's mutex is taken over; a stuck one is waited out
# for PROOF_WIN_SUITE_WAIT_SEC (default 900 s), then this run ends with exit 75.
function Enter-WindowsSuiteSlot([int]$MaxWaitSec = 0) {
    $script:WindowsSuiteOutcome = 'skipped'
    if ([Environment]::GetEnvironmentVariable('PROOF_WIN_SUITE_HELD') -eq '1') { return $null }
    if ([Environment]::GetEnvironmentVariable('NODE_TEST_CONTEXT') -or [Environment]::GetEnvironmentVariable('VITEST')) { return $null }
    if ($MaxWaitSec -le 0) { $MaxWaitSec = Get-TestSlotSetting 'PROOF_WIN_SUITE_WAIT_SEC' 900 }
    $deadlineRaw = [Environment]::GetEnvironmentVariable('PROOF_DEADLINE_UTC')
    if ($deadlineRaw) {
        $deadline = [DateTime]::MinValue
        if ([DateTime]::TryParse($deadlineRaw, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::RoundtripKind, [ref]$deadline)) {
            # The Windows half alone: ~260 s quiet (2026-10-10, 4.3 min).
            $reserve = Get-TestSlotSetting 'PROOF_WIN_SUITE_RESERVE_SEC' 360
            $budget = [int]($deadline.ToUniversalTime() - [DateTime]::UtcNow).TotalSeconds - $reserve
            if ($budget -lt $MaxWaitSec) { $MaxWaitSec = [Math]::Max(1, $budget) }
        }
    }
    $m = $null
    try {
        $name = [Environment]::GetEnvironmentVariable('PROOF_WIN_SUITE_NAME')
        if (-not $name) { $name = 'claude-windows-suite' }
        $m = New-Object System.Threading.Mutex($false, "Local\$name")
        $start = Get-Date
        $announced = $false
        while ($true) {
            if (Test-CheckMutexTaken $m ([Math]::Min(10000, $MaxWaitSec * 1000))) {
                if ($announced) { Write-Host "windows-suite: got the slot after $([int]((Get-Date) - $start).TotalSeconds) s." }
                [Environment]::SetEnvironmentVariable('PROOF_WIN_SUITE_HELD', '1', 'Process')
                $script:WindowsSuiteOutcome = 'acquired'
                return $m
            }
            if (-not $announced) { Write-Host "windows-suite: another Windows test suite is running on this PC -- waiting, max $MaxWaitSec s..."; $announced = $true }
            if (((Get-Date) - $start).TotalSeconds -ge $MaxWaitSec) {
                Write-Host "windows-suite: NO PLACE -- another Windows suite still runs after $MaxWaitSec s. Nothing ran, so this says nothing about the code (exit 75)."
                $m.Dispose()
                exit 75
            }
        }
    } catch {
        Write-Host "windows-suite: NO PLACE -- the slot logic failed ($($_.Exception.Message)). Nothing ran (exit 75)."
        exit 75
    }
}

function Exit-WindowsSuiteSlot($Slot) {
    if ($null -eq $Slot) { return }
    [Environment]::SetEnvironmentVariable('PROOF_WIN_SUITE_HELD', $null, 'Process')
    try { $Slot.ReleaseMutex() } catch { Write-Host "windows-suite: release failed ($($_.Exception.Message)); the slot frees when this process exits." }
    try { $Slot.Dispose() } catch { Write-Host "windows-suite: dispose: $($_.Exception.Message)" }
}
