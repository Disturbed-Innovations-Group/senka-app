# check-budget.ps1 -- how much of this computer the checks (typecheck, tests)
# may use, and who holds it. Dot-source it, then:
#
#     $b = Enter-CheckBudget -Threads 4 -What 'fast proof, 80 files'
#     if ($null -eq $b -and $script:CheckBudgetOutcome -eq 'timeout') { <no room: do not run> }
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
#   * Waiting is first come, first served, with a ticket file per waiter. A
#     smaller check may pass a bigger one while there is room for it, but
#     nobody passes a merge, or a check that has waited starveSec.
#   * The holder is put under a HARD CPU cap of exactly its share (a Windows
#     job object, inherited by every process it starts) and told its thread
#     count (SENKA_CHECK_THREADS), so it runs that many tests at once instead
#     of being throttled: an estimate that is wrong makes the check slower,
#     never the computer.
#
# A check that says how big it is (scripts/proof.ps1) never runs without its
# threads: no room in time is a red, said as that. Enter-TestSlot, the older
# name every other proof on this machine calls, takes the WHOLE budget (its
# size is unknown) and keeps its old contract: after the wait it runs anyway,
# recorded as over-budget. It gets no cap of its own -- those callers cap
# themselves (heavy-cap.ps1), and a second, tighter job around a suite that
# runs six files at once starved it (2026-10-09: 70 min instead of 19).
#
# Every take and release is appended to events.jsonl in the budget folder.
# Errors inside fail open, loudly: a broken budget must not block every proof.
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

function Enter-CheckBudget([int]$Threads = 0, [switch]$Merge, [int]$MaxWaitSec = 0, [string]$What = '', [int]$Percent = 0, [switch]$NoCap) {
    # Why the call returned: 'acquired' | 'timeout' (no room in time) |
    # 'skipped' (inside a holder or a test, or a merge with no time to wait) | 'error'.
    $script:CheckBudgetOutcome = 'skipped'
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
        if ($MaxWaitSec -le 0) { $MaxWaitSec = Get-CheckSettingInt $cfg 'maxWaitSec' 1800 'SENKA_CHECK_WAIT_SEC' }
        $starveSec = Get-CheckSettingInt $cfg 'starveSec' 120
        # A caller that will be killed (the merge queue) says when, in
        # PROOF_DEADLINE_UTC: never wait into the time the suite itself needs.
        $deadlineRaw = [Environment]::GetEnvironmentVariable('PROOF_DEADLINE_UTC')
        if ($deadlineRaw) {
            $Merge = $true
            $deadline = [DateTime]::MinValue
            if ([DateTime]::TryParse($deadlineRaw, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::RoundtripKind, [ref]$deadline)) {
                $reserve = Get-CheckSettingInt $null '' 480 'PROOF_TEST_RESERVE_SEC'
                $left = [int]($deadline.ToUniversalTime() - [DateTime]::UtcNow).TotalSeconds - $reserve
                if ($left -le 0) {
                    Write-Host "check-budget: no time left to wait before the caller's deadline (the suite needs ~$reserve s) -- running WITHOUT a place in the budget."
                    Write-CheckEvent @{ kind = 'over-budget'; merge = $true; what = $What; why = 'no time left before the deadline' }
                    return $null
                }
                if ($left -lt $MaxWaitSec) { $MaxWaitSec = $left }
            } else { Write-Host "check-budget: PROOF_DEADLINE_UTC '$deadlineRaw' is unreadable -- using the default wait." }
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
        $saidAt = $null
        while ($true) {
            # Who may not be passed: a merge (by anyone who is not one), and
            # any check that has waited starveSec. The rest wait in line but
            # give way to a smaller check that fits right now.
            $blocked = $null
            $ahead = 0
            foreach ($f in @(Get-ChildItem -LiteralPath $queueDir -File -ErrorAction SilentlyContinue | Sort-Object Name)) {
                if ($f.Name -ge $ticketName) { break }
                if ($f.Name -notmatch '^([01])(\d{19})-(\d+)-(\d+)$') { continue }
                $tprio = $Matches[1]; $tticks = [long]$Matches[2]; $tpid = [int]$Matches[3]; $tneed = [int]$Matches[4]
                $alive = $true
                try { [System.IO.File]::Delete($f.FullName); $alive = $false } catch { if (-not (Get-Process -Id $tpid -ErrorAction SilentlyContinue)) { $alive = $false } }
                if (-not $alive) { continue }
                $ahead++
                $waitedThere = ([DateTime]::UtcNow - [DateTime]::new($tticks, [DateTimeKind]::Utc)).TotalSeconds
                if ($null -eq $blocked -and (($tprio -eq '0' -and -not $Merge) -or $waitedThere -ge $starveSec)) { $blocked = "pid $tpid (wants $tneed, waiting $([int]$waitedThere) s$(if ($tprio -eq '0') { ', a merge' }))" }
            }
            if ($null -eq $blocked) { $tokens = Get-CheckTokens $pool $total $need }
            if ($null -ne $tokens) { break }
            $elapsed = ((Get-Date) - $start).TotalSeconds
            if ($elapsed -ge $MaxWaitSec) {
                Write-Host "check-budget: no room for $need thread(s) after $MaxWaitSec s ($ahead other check(s) ahead in line)."
                $script:CheckBudgetOutcome = 'timeout'
                Write-CheckEvent @{ kind = 'timeout'; threads = $need; total = $total; waited = [int]$elapsed; what = $What; merge = [bool]$Merge }
                return $null
            }
            if ($null -eq $saidAt -or ((Get-Date) - $saidAt).TotalSeconds -ge 60) {
                $held = @(Get-ChildItem -LiteralPath $holdDir -File -Filter '*.json' -ErrorAction SilentlyContinue | ForEach-Object {
                    try { $h = [IO.File]::ReadAllText($_.FullName) | ConvertFrom-Json; if (Get-Process -Id ([int]$h.pid) -ErrorAction SilentlyContinue) { "$($h.threads) by pid $($h.pid)$(if ($h.what) { " ($($h.what))" })" } } catch { }
                })
                $why = if ($null -ne $blocked) { "behind $blocked" } else { "in use: $(if ($held.Count) { $held -join '; ' } else { 'by checks that left no note' })" }
                # Always printed: a check that sits silent for minutes reads like a hang.
                Write-Host "check-budget: waiting for $need of $total thread(s) -- $why. Max $MaxWaitSec s."
                $saidAt = Get-Date
            }
            Start-Sleep -Milliseconds 1500
        }
        $ticket.Dispose(); $ticket = $null
        $waited = [int]((Get-Date) - $start).TotalSeconds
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
        return @{ Tokens = $tokens; Threads = $need; Total = $total; Percent = $budget.Percent; Started = (Get-Date); Waited = $waited; Cap = $cap; Capped = (-not $NoCap); Cpu0 = $cpu0; Holder = $holder; What = $What; Merge = [bool]$Merge }
    } catch {
        $script:CheckBudgetOutcome = 'error'
        Write-Host "check-budget: the budget logic failed ($($_.Exception.Message)) -- running WITHOUT a place in the budget."
        Write-CheckEvent @{ kind = 'over-budget'; merge = [bool]$Merge; what = $What; why = "the budget logic failed: $($_.Exception.Message)" }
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
    # A caller's own short wait (heavy.ps1 asks for 5 s) is a question, not a run.
    $probe = $MaxWaitSec -gt 0
    # 600 s, as before: the merge queue kills a proof after 1200 s and the wait counts toward it.
    if ($MaxWaitSec -le 0) { $MaxWaitSec = Get-TestSlotSetting 'PROOF_TEST_SLOT_WAIT_SEC' 600 }
    $isMerge = [bool][Environment]::GetEnvironmentVariable('PROOF_DEADLINE_UTC')
    $t = Enter-CheckBudget -Threads 0 -MaxWaitSec $MaxWaitSec -NoCap -What 'a check that does not say its size'
    $script:TestSlotOutcome = $script:CheckBudgetOutcome
    if ($null -ne $t) {
        # heavy.ps1 caps itself right after this call (heavy-cap.ps1, 75% by
        # default): at the budget instead. A merge's proof capped itself
        # BEFORE asking for the slot and keeps that cap.
        if (-not $isMerge -and $env:CLAUDE_HEAVY_CAPPED -ne '1' -and -not $env:CLAUDE_HEAVY_CPU_TOTAL -and $t.Percent -ge 10) {
            [Environment]::SetEnvironmentVariable('CLAUDE_HEAVY_CPU_TOTAL', "$($t.Percent)", 'Process')
            $t.SetHeavy = $true
        }
    } elseif ($script:CheckBudgetOutcome -eq 'timeout' -and -not $probe) {
        # The old contract: after the wait the caller runs anyway. Recorded --
        # this is the only way the budget is ever exceeded.
        Write-Host 'check-budget: running WITHOUT a place in the budget (OVER BUDGET) -- a stuck holder must not block every proof.'
        Write-CheckEvent @{ kind = 'over-budget'; waited = $MaxWaitSec; merge = $isMerge }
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
# same order. Fail-open as before: a dead holder's mutex is taken over, a
# stuck one is waited out for PROOF_WIN_SUITE_WAIT_SEC (default 900 s), and a
# PROOF_DEADLINE_UTC caller never waits into the time its suite needs.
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
            if ($budget -le 0) { Write-Host 'windows-suite: no time left to wait -- running WITHOUT the Windows-suite slot.'; return $null }
            if ($budget -lt $MaxWaitSec) { $MaxWaitSec = $budget }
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
            if (Test-CheckMutexTaken $m 10000) {
                if ($announced) { Write-Host "windows-suite: got the slot after $([int]((Get-Date) - $start).TotalSeconds) s." }
                [Environment]::SetEnvironmentVariable('PROOF_WIN_SUITE_HELD', '1', 'Process')
                $script:WindowsSuiteOutcome = 'acquired'
                return $m
            }
            if (-not $announced) { Write-Host "windows-suite: another Windows test suite is running on this PC -- waiting, max $MaxWaitSec s..."; $announced = $true }
            if (((Get-Date) - $start).TotalSeconds -ge $MaxWaitSec) {
                Write-Host "windows-suite: still busy after $MaxWaitSec s -- running WITHOUT the slot (a stuck holder must not block every proof)."
                $m.Dispose()
                $script:WindowsSuiteOutcome = 'timeout'
                return $null
            }
        }
    } catch {
        $script:WindowsSuiteOutcome = 'error'
        Write-Host "windows-suite: slot logic failed ($($_.Exception.Message)) -- running WITHOUT the slot."
        if ($m) { try { $m.Dispose() } catch { Write-Host "windows-suite: dispose: $($_.Exception.Message)" } }
        return $null
    }
}

function Exit-WindowsSuiteSlot($Slot) {
    if ($null -eq $Slot) { return }
    [Environment]::SetEnvironmentVariable('PROOF_WIN_SUITE_HELD', $null, 'Process')
    try { $Slot.ReleaseMutex() } catch { Write-Host "windows-suite: release failed ($($_.Exception.Message)); the slot frees when this process exits." }
    try { $Slot.Dispose() } catch { Write-Host "windows-suite: dispose: $($_.Exception.Message)" }
}
