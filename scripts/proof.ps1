<#
.SYNOPSIS
  Proof gate for Senka: typecheck + tests, and only on green, write .proof-green.

.DESCRIPTION
  The commit gate (~/.claude/hooks/deny-unproven-commit.ps1) resolves the repository
  with `git rev-parse --show-toplevel`, so it applies in EVERY git repo on this
  machine, not only in stvorio-development. It then demands a fresh `.proof-green`
  token bound to the exact tree state.

  Measured 2026-09-17: the first commit in this repo was refused because no
  scripts/proof.ps1 existed here. That is the gate working correctly -- a new repo
  is not exempt from proof. The fix is to give this repo a real proof, never to
  bypass the guard.

  The token is bound to the tree, so re-run this after every change.

  Phase 0 reality: this repo currently holds documentation only -- no package.json,
  no TypeScript, no tests. Rather than pretend, each stage reports HOW it was proven:

    docs-only tree  -> markdown sanity (no empty files, no mojibake, no stray CRLF
                       in code fences) is the proof, and it is named as such.
    package.json    -> `npm run typecheck` and `npm test` become mandatory and a
                       missing script is a FAILURE, not a skip.

  A stage that cannot run must SAY so in the output. A silently skipped stage is the
  exact failure class this repo's own rules were written against: green on the
  wrapper, empty inside.

.PARAMETER Quiet
  Suppress per-stage output; only the verdict is printed.

.EXAMPLE
  ./scripts/proof.ps1
#>
[CmdletBinding()]
param([switch]$Quiet)

$ErrorActionPreference = 'Stop'

$repo = (& git rev-parse --show-toplevel 2>$null | Out-String).Trim()
if (-not $repo) { Write-Host 'PROOF FAIL: not inside a git repository.' -Foreground Red; exit 1 }
$repo = $repo -replace '/', '\'
$proofStarted = Get-Date

function Say([string]$m, [string]$c = 'Gray') { if (-not $Quiet) { Write-Host $m -Foreground $c } }

function Get-TreeState([string]$top) {
    # MUST stay bit-identical to Get-TreeState in
    # ~/.claude/hooks/deny-unproven-commit.ps1. The gate compares $token.tree to
    # its own computation; any divergence reads as "stale" forever and no commit
    # in this repo can ever pass. Copied verbatim 2026-09-17.
    #
    # The encoding pin is the load-bearing line: PowerShell decodes native stdout
    # with [Console]::OutputEncoding, and the hook process does not inherit the
    # shell's UTF-8. An em dash decoded as one char in one process and two in the
    # other made the same tree hash differently.
    $prevEAP = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    $prevOut = [Console]::OutputEncoding
    try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false) } catch { }

    # Three HEAD-ABSOLUTE signals: the staged tree, the unstaged diff, and the
    # content of untracked files. Never `git diff HEAD` -- that is HEAD-relative
    # and a parallel session moving HEAD produces both false blocks and a silent
    # hole where a commit inherits unproven content.
    $treeOid = ((& git -c core.quotepath=false -c core.autocrlf=false -c core.eol=lf -C $top write-tree 2>$null) | Out-String).Trim()
    # -join "`n", never Out-String: Out-String wraps at host console width and
    # serialises the same diff to different lengths in different processes.
    # The repo's OWN eol settings, never autocrlf=false (TODO -313, 2026-10-10):
    # with CRLF working copies autocrlf=false made the diff depend on git's stat
    # cache, not on content -- a touched file read as no diff or as the whole
    # file depending on which process last refreshed the index, so a proof run
    # from one tool was "stale" to a commit from another. Must match
    # ~/.claude/hooks/deny-unproven-commit.ps1.
    $diffRaw = ((& git -c core.quotepath=false -C $top diff --no-ext-diff --no-color --binary 2>$null) -join "`n")
    $untracked = (& git -c core.quotepath=false -C $top ls-files --others --exclude-standard 2>$null)

    try { [Console]::OutputEncoding = $prevOut } catch { }
    $ErrorActionPreference = $prevEAP

    $untrackedBlob = (($untracked | Where-Object { $_ -notmatch '\.proof-green' } | Sort-Object | ForEach-Object {
        $p = Join-Path $top $_
        if (Test-Path -LiteralPath $p -PathType Leaf) {
            $h = (Get-FileHash -LiteralPath $p -Algorithm SHA256 -ErrorAction SilentlyContinue).Hash
            "$_`t$h"
        }
    }) -join "`n")
    $combined = "--TREE--`n" + $treeOid + "`n--DIFF--`n" + $diffRaw + "`n--UNTRACKED--`n" + $untrackedBlob
    $sha = [System.Security.Cryptography.SHA256]::Create()
    return ([System.BitConverter]::ToString($sha.ComputeHash([System.Text.Encoding]::UTF8.GetBytes($combined)))).Replace('-', '').ToLower()
}

$failures = [System.Collections.Generic.List[string]]::new()
# src/proof.ts proofFoundNoRoom reads this exact start.
$noRoomText = "no room in this computer's check budget within the wait"
$stages = [System.Collections.Generic.List[string]]::new()

# ------------------------------------------------------------- the proof lock
# One full suite at a time per repository, across every worktree of it.
#
# Measured 2026-10-01: two or three sessions ran this script at once, the
# ~290 s suite took over 600 s, a worker's bash call timed out twice in a row,
# and timing tests failed at random under the load -- a different set on every
# run -- so no commit could get a green token for an hour.
#
# The lock is a file held open with FileShare.None in the repository's COMMON
# git dir (shared by all its worktrees). Windows closes the handle when this
# process ends, however it ends, so a crashed or killed proof never leaves a
# lock behind for someone to clear by hand. Who holds it is written beside it,
# because a file locked that way cannot be read by the one waiting.
function Get-ProofLockDir([string]$top) {
    $common = (& git -C $top rev-parse --path-format=absolute --git-common-dir 2>$null | Out-String).Trim()
    if (-not $common) { return $null }
    return ($common -replace '/', '\')
}

function Enter-ProofLock([string]$top) {
    # A proof started from INSIDE a locked proof -- the suite has tests that run
    # this script -- must not queue behind its own parent: measured 2026-10-01,
    # such a nested run sat waiting on the lock its ancestor held, and the suite
    # would have hung for the whole wait. The holder marks its environment and
    # its descendants inherit the mark.
    if ($env:SENKA_PROOF_LOCK_HELD) {
        # Trusted only while that holder is alive: a mark leaked into some
        # shell would otherwise make every later proof there run unlocked.
        $holderPid = 0
        if ([int]::TryParse($env:SENKA_PROOF_LOCK_HELD, [ref]$holderPid) -and (Get-Process -Id $holderPid -ErrorAction SilentlyContinue)) {
            Say "LOCK  inside a proof that already holds the lock (pid $holderPid) -- not waiting on it" 'Cyan'
            return $null
        }
        Say "NOTE  stale SENKA_PROOF_LOCK_HELD=$env:SENKA_PROOF_LOCK_HELD (no such process) -- ignored, taking the lock" 'Yellow'
        Remove-Item Env:SENKA_PROOF_LOCK_HELD -ErrorAction SilentlyContinue
    }
    $dir = Get-ProofLockDir $top
    if (-not $dir) {
        # Said, never silent: running unlocked is the old behaviour, not a pass.
        Say 'NOTE  proof lock unavailable (git common dir not found) -- running without it' 'Yellow'
        return $null
    }
    $lockPath = Join-Path $dir 'senka-proof.lock'
    $whoPath = Join-Path $dir 'senka-proof.lock.who'
    $waitSec = 1800
    if ($env:SENKA_PROOF_LOCK_WAIT_SEC -match '^\d+$') { $waitSec = [int]$env:SENKA_PROOF_LOCK_WAIT_SEC }

    # FIFO queue in front of the lock. Measured 2026-10-02: with a bare retry
    # loop, three proofs of one branch in a row never got the lock -- sessions
    # that proved constantly won every race, and the one waiting longest failed
    # at 1800 s without having started. Now each waiter takes a ticket named by
    # its arrival time, and only the oldest LIVE ticket may try the lock.
    #
    # A ticket is held open with DeleteOnClose and without FileShare.Delete, so
    # Windows removes it when its process ends however it ends, and a live one
    # cannot be deleted by anyone else. Deleting an older ticket is therefore
    # the liveness probe: it succeeds only on a leftover nobody holds.
    $ticket = $null
    $ticketName = $null
    $queueDir = Join-Path $dir 'senka-proof.queue'
    try {
        if (-not (Test-Path -LiteralPath $queueDir)) { [void][System.IO.Directory]::CreateDirectory($queueDir) }
        $ticketName = '{0:D19}-{1}' -f [DateTime]::UtcNow.Ticks, $PID
        # Empty on purpose: a DeleteOnClose file cannot be opened by anyone who
        # does not share Delete, so its content is unreadable to the others.
        # Who and since when are in the name (arrival ticks, pid).
        $ticket = New-Object System.IO.FileStream((Join-Path $queueDir $ticketName),
            [System.IO.FileMode]::CreateNew, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::Read,
            4096, [System.IO.FileOptions]::DeleteOnClose)
    } catch {
        # Said, never silent: without a ticket this proof races like before.
        Say "NOTE  proof queue unavailable ($($_.Exception.Message)) -- waiting without a place in line" 'Yellow'
        if ($null -ne $ticket) { $ticket.Dispose() }
        $ticket = $null
    }

    $started = Get-Date
    $saidAt = $null
    try {
        while ($true) {
            # Who is ahead of me? Leftover tickets of dead processes are removed
            # on the way; a live one stops the scan.
            $ahead = 0
            $headWho = $null
            if ($null -ne $ticket) {
                $listed = @()
                try { $listed = @(Get-ChildItem -LiteralPath $queueDir -File -ErrorAction Stop | Sort-Object Name) } catch {
                    # Fairness only -- the lock still admits one suite at a
                    # time -- but said, so a queue that stopped working shows.
                    Say "NOTE  proof queue unreadable ($($_.Exception.Message)) -- this round tries the lock without its place in line" 'Yellow'
                }
                foreach ($f in $listed) {
                    if ($f.Name -eq $ticketName) { break }
                    if ($f.Name -gt $ticketName) { continue }
                    $tpid = 0; $tticks = [long]0
                    if ($f.Name -match '^(\d+)-(\d+)$') { [void][long]::TryParse($Matches[1], [ref]$tticks); [void][int]::TryParse($Matches[2], [ref]$tpid) }
                    $alive = $true
                    try { [System.IO.File]::Delete($f.FullName); $alive = $false } catch {
                        # Undeletable but its process is gone (an ACL, say):
                        # skipped, or one odd file would stall every proof.
                        if ($tpid -gt 0 -and -not (Get-Process -Id $tpid -ErrorAction SilentlyContinue)) { $alive = $false }
                    }
                    if ($alive) {
                        $ahead++
                        if ($null -eq $headWho) {
                            $since = if ($tticks -gt 0) { ([DateTime]::new($tticks, [DateTimeKind]::Utc)).ToLocalTime().ToString('HH:mm:ss') } else { '?' }
                            $headWho = "pid $tpid, waiting since $since"
                        }
                    }
                }
            }

            if ($ahead -eq 0) {
                try {
                    $fs = [System.IO.File]::Open($lockPath, [System.IO.FileMode]::OpenOrCreate, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None)
                    $who = "pid $PID in $top since $((Get-Date).ToString('HH:mm:ss'))"
                    try { [System.IO.File]::WriteAllText($whoPath, $who) } catch { }
                    # Inherited by npm and every test it starts (see the top of this function).
                    $env:SENKA_PROOF_LOCK_HELD = "$PID"
                    $waited = [int]((Get-Date) - $started).TotalSeconds
                    if ($waited -ge 2) { Say "LOCK  proof lock taken after waiting $waited s" 'Cyan' }
                    return $fs
                } catch {
                    # A .NET call's exception reaches PowerShell 5.1 wrapped; the
                    # sharing violation is the inner one. Anything else is not "busy".
                    $ex = $_.Exception
                    $busy = ($ex -is [System.IO.IOException]) -or ($ex.InnerException -is [System.IO.IOException])
                    if (-not $busy) { throw }
                }
            }

            $elapsed = ((Get-Date) - $started).TotalSeconds
            $holder = '(unknown)'
            try { $holder = [System.IO.File]::ReadAllText($whoPath) } catch { }
            $place = if ($ahead -gt 0) { "; $ahead proof(s) ahead in line, first: $headWho" } else { '; next in line' }
            if ($elapsed -ge $waitSec) {
                $failures.Add("proof lock still held after $waitSec s by $holder$place -- another proof of this repository is running; try again when it ends")
                Say "FAIL  proof lock busy for $waitSec s, held by $holder$place" 'Red'
                return $null
            }
            if ($null -eq $saidAt -or ((Get-Date) - $saidAt).TotalSeconds -ge 60) {
                # Always printed, -Quiet or not: a proof that sits silent for
                # minutes reads exactly like a hang.
                Write-Host "WAIT  another proof of this repository is running ($holder$place); one suite at a time. Waiting up to $waitSec s. In a 10-minute bash call, start the proof with bg_start instead." -Foreground Yellow
                $saidAt = Get-Date
            }
            Start-Sleep -Seconds 2
        }
    } finally {
        # Out of the line the moment the lock is taken or the wait is given up,
        # so the next waiter becomes the head.
        if ($null -ne $ticket) { $ticket.Dispose() }
    }
}

# A suite that hangs must not hold the lock for every other proof. Measured
# 2026-10-03: one proof's `node --test` stopped writing at 23:12 and still held
# the lock at 00:54 -- every Senka branch's proof failed behind it without
# starting. Each stage now has a wall clock; on expiry the whole process tree is
# killed and the stage fails by name, which releases the lock.
function Get-DescendantPids([int]$root) {
    # Taken BEFORE the kill, while parent links are intact: taskkill /T walks
    # them at kill time and misses a grandchild whose parent already exited.
    $all = @(Get-CimInstance Win32_Process -ErrorAction Stop | Select-Object ProcessId, ParentProcessId)
    $want = @{ $root = $true }
    $more = $true
    while ($more) {
        $more = $false
        foreach ($p in $all) {
            if ($want.ContainsKey([int]$p.ParentProcessId) -and -not $want.ContainsKey([int]$p.ProcessId)) { $want[[int]$p.ProcessId] = $true; $more = $true }
        }
    }
    return @($want.Keys | ForEach-Object { [int]$_ })
}

function Invoke-Stage([string]$name, [int]$limitSec, [string]$exe = 'npm.cmd', [string[]]$argv = $null) {
    if ($null -eq $argv) { $argv = @('run', $name) }
    $p = Start-Process -FilePath $exe -ArgumentList $argv -NoNewWindow -PassThru -WorkingDirectory $repo
    # Touching Handle before the exit is what makes ExitCode readable later
    # in PowerShell 5.1; without it ExitCode comes back empty.
    $null = $p.Handle
    if (-not $p.WaitForExit($limitSec * 1000)) {
        # Local to this function: under the script's 'Stop', taskkill's stderr
        # ("process not found" for a child that already exited) becomes a
        # terminating error through 2>&1, and a TIMED-OUT stage was reported as
        # "could not start" (2026-10-09, twice in a row) -- the timeout, its
        # survivors and the lock release were all lost.
        $ErrorActionPreference = 'Continue'
        $tree = $null
        try { $tree = Get-DescendantPids $p.Id } catch { }
        & taskkill.exe /T /F /PID $p.Id 2>&1 | Out-Null
        if ($null -ne $tree) { foreach ($d in $tree) { if (Get-Process -Id $d -ErrorAction SilentlyContinue) { & taskkill.exe /F /PID $d 2>&1 | Out-Null } } }
        $p.WaitForExit(10000) | Out-Null
        Start-Sleep -Milliseconds 500
        # Measured, not assumed: a survivor keeps loading the machine the next
        # proof in line is about to use, so it is named.
        # Never `$left = if (...) { @(...) }`: PowerShell unrolls an empty array
        # out of an if-expression into $null, and "nothing survived" would read
        # as "could not measure".
        $left = $null
        if ($null -ne $tree) { $left = [object[]]@($tree | Where-Object { Get-Process -Id $_ -ErrorAction SilentlyContinue }) }
        return @{ code = 124; timedOut = $true; survivors = $left; measured = ($null -ne $tree) }
    }
    $p.WaitForExit()
    return @{ code = $p.ExitCode; timedOut = $false }
}

# The Linux part of a split suite (scripts/run-tests.mjs) on the Fly heavy
# worker, on a snapshot of this tree: 'green' | 'red' | 'unavailable'. Green
# only with the worker's recorded verdict for this run, exit 0, and its LAST
# node:test summary reading pass > 0, fail 0 -- tests that run proofs print
# nested summaries earlier. 'unavailable' is never a pass: the caller runs the
# whole suite here instead. (2026-10-09, TODO -306: the full suite here took 32
# min idle and failed in 9 random files under load, each passing alone.)
function Invoke-FlyRemoteHalf([string]$top) {
    $rr = Join-Path $env:USERPROFILE '.claude\bin\remote-run.ps1'
    $judge = Join-Path $env:USERPROFILE '.claude\bin\heavy-proof.sh'
    if (-not (Test-Path -LiteralPath $rr) -or -not (Test-Path -LiteralPath $judge)) { Say 'NOTE  fly: remote-run.ps1 or heavy-proof.sh missing' 'Yellow'; return 'unavailable' }
    $b64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes("export NOBUILD=1`n" + [IO.File]::ReadAllText($judge)))
    $resultFile = Join-Path ([IO.Path]::GetTempPath()) ('senka-proof-fly-' + [guid]::NewGuid().ToString('N').Substring(0, 10) + '.json')
    Say 'RUN   npm run test:remote on the Fly heavy worker' 'Cyan'
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $out = @(& powershell -NoProfile -ExecutionPolicy Bypass -File $rr -RepoDir $top -Snapshot -CommandB64 $b64 -TimeoutSec 900 -ResultFile $resultFile 2>&1 | ForEach-Object { [string]$_ })
        $code = $LASTEXITCODE
    } finally { $ErrorActionPreference = $prevEap }
    $result = $null
    if (Test-Path -LiteralPath $resultFile) { try { $result = [IO.File]::ReadAllText($resultFile) | ConvertFrom-Json } catch { $result = $null }; Remove-Item -LiteralPath $resultFile -Force -ErrorAction SilentlyContinue }
    $text = [regex]::Replace(($out -join "`n"), '\x1b\[[0-9;]*m?', '')
    # `remote: machine` / `remote: LAN worker ... re-running on Fly` name the
    # host that ran it: several LAN workers and Fly share this call, and a red
    # verdict that does not say where it came from cannot be told apart from
    # the code (TODO -352, 2026-10-14: 4 reds, host unknown).
    $tail = @($out | Where-Object { $_ -match 'run-tests:|SKIP |test at |MQ-STEPS|^\S{0,3}\s*(pass|fail) \d+\s*$|remote: exit|remote: machine|remote: LAN worker' })
    foreach ($l in $tail) { Say "      $l" 'DarkGray' }
    if ($code -eq 75 -or $null -eq $result -or [string]$result.stage -ne 'done' -or $null -eq $result.exit -or [int]$result.exit -ne $code) { Say "NOTE  fly: no recorded verdict (exit $code)" 'Yellow'; return 'unavailable' }
    if ($code -ge 128 -or $result.signal -or $text -match '(?i)JavaScript heap out of memory|ENOSPC|no space left on device') { Say "NOTE  fly: the machine failed, not the code (exit $code)" 'Yellow'; return 'unavailable' }
    # This function owns only the Linux TEST half. heavy-proof also starts a
    # redundant typecheck in parallel; the authoritative typecheck runs below
    # on this machine. A killed remote typecheck must not discard clean remote
    # tests, but a missing/non-zero test step is always red.
    $steps = [regex]::Matches($text, '(?m)^MQ-STEPS typecheck=(\S+) tests=(\S+) build=(\S+)\s*$') | Select-Object -Last 1
    if ($code -ne 0 -and ($null -eq $steps -or [string]$steps.Groups[2].Value -ne '0')) { return 'red' }
    if ($null -ne $steps -and [string]$steps.Groups[2].Value -ne '0') { return 'red' }
    if ($code -ne 0) { Say "NOTE  fly: remote typecheck exit $($steps.Groups[1].Value) ignored; the local typecheck below is authoritative" 'Yellow' }
    $pass = [regex]::Matches($text, '(?m)^\S{0,3}\s*pass (\d+)\s*$') | Select-Object -Last 1
    $fail = [regex]::Matches($text, '(?m)^\S{0,3}\s*fail (\d+)\s*$') | Select-Object -Last 1
    if ($null -eq $pass -or $null -eq $fail -or [int]$pass.Groups[1].Value -le 0 -or [int]$fail.Groups[1].Value -ne 0) { Say 'NOTE  fly: exit 0 but no clean test summary could be read' 'Yellow'; return 'unavailable' }
    Say "OK    npm run test:remote on Fly ($($pass.Groups[1].Value) passed)" 'Green'
    return 'green'
}

# ---------------------------------------------------------------- stage: node
$pkg = Join-Path $repo 'package.json'
$hasPkg = Test-Path -LiteralPath $pkg

# The fast proof (SENKA_PROOF_SCOPE=affected, set by Senka's done gate):
# only the tests that can see this change (scripts/affected-tests.mjs).
# The merge queue proves the WHOLE suite on the merged tree before anything
# enters development (owner's choice 2026-10-23), and the token says the
# suite did not run whole, so nothing reuses it as a full proof.
# $affected: $null = the whole suite; @() = no test reaches the change.
# Decided BEFORE the repository's proof lock: the fast proof does not queue
# behind another session's whole suite of the same repository. It still takes
# its place in this computer's check budget (check-budget.ps1) -- ONE place
# for its typecheck and its tests, the line every repository's proofs wait in.
#
# The typecheck runs only when the change can alter its verdict (the
# selector's TYPECHECK line). Measured 2026-11-20: a session that only
# answered questions paid a typecheck behind every `done` -- 12 to 24 minutes
# on a busy PC -- for a tree the merge queue had already proven whole.
$affected = $null
$affectedWhy = ''
$fastArgs = $null
$skipTypecheck = $false
$typecheckWhy = ''
$selector = Join-Path $repo 'scripts\affected-tests.mjs'
$pkgNames = @()
if ($hasPkg) { try { $pkgNames = @((Get-Content -LiteralPath $pkg -Raw | ConvertFrom-Json).scripts.PSObject.Properties.Name) } catch { } }
# WHO asks (owner, 2026-11-20). The merge queue's proof names its deadline
# (PROOF_DEADLINE_UTC), or says PROOF_FULL: only it may use the rented server
# and Fly (below), and it always typechecks. PROOF_FULL says "the whole suite":
# an inherited SENKA_PROOF_SCOPE never makes it fast. Read once and removed,
# like the scope: the suite's own fixture proofs must not inherit it.
$fullAsked = $env:PROOF_FULL -eq '1'
Remove-Item Env:PROOF_FULL -ErrorAction SilentlyContinue
$mergeProof = [bool]$env:PROOF_DEADLINE_UTC -or $fullAsked
if ($env:SENKA_PROOF_SCOPE -eq 'affected' -and -not $fullAsked -and ($pkgNames -contains 'test:files') -and (Test-Path -LiteralPath $selector)) {
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    $sel = @(& node $selector $repo 2>$null | ForEach-Object { [string]$_ })
    $ErrorActionPreference = $prevEap
    $head = if ($sel.Count -gt 0) { $sel[0] } else { '' }
    if ($head -match '^NONE (.*)$') {
        $affected = @(); $affectedWhy = $Matches[1]
        Say "SKIP  tests: $affectedWhy (fast proof; the merge queue runs the whole suite)" 'Yellow'
    } elseif ($head -match '^FILES (\d+)') {
        $want = [int]$Matches[1]
        $list = @($sel | Select-Object -Skip 1 | Where-Object { $_ -match '\.test\.ts$' })
        if ($want -gt 0 -and $list.Count -eq $want) {
            $affected = $list
            $fastArgs = @('run', 'test:files', '--') + $affected
            Say "FAST  $($affected.Count) test file(s) reach this change (the merge queue runs the whole suite)" 'Cyan'
            # Above the selector's share: those files only, sized and shared -- not the whole suite on the whole budget (TODO -452).
            if ($head -match ' BROAD (.+)$') { Say "BROAD $($Matches[1]) -- only they run, shared with the second computer, not the whole suite" 'Yellow' }
        } else {
            # Never a vacuous fast run: a list that does not match its own count is unreadable.
            Say "NOTE  the test selector named $want file(s) but listed $($list.Count) -- the whole suite runs" 'Yellow'
        }
    } else {
        # FULL, or the selector said nothing readable: the whole suite, said.
        Say "NOTE  fast proof asked, the whole suite runs: $(if ($head) { $head } else { 'the test selector gave no answer' })" 'Yellow'
    }
    # Only on the fast path, never for a merge's proof, and only on a readable
    # "skip": anything else (an older selector, no line) typechecks, as before.
    if ($null -ne $affected -and -not $mergeProof) {
        $typeLine = [string](@($sel | Where-Object { $_ -match '^TYPECHECK (run|skip)\b' }) | Select-Object -Last 1)
        if ($typeLine -match '^TYPECHECK skip\s+(.+)$') { $skipTypecheck = $true; $typecheckWhy = $Matches[1] }
    }
}
# Read once, here: the suite's own fixture proofs must not inherit it.
Remove-Item Env:SENKA_PROOF_SCOPE -ErrorAction SilentlyContinue


# Already proven? (check-budget.ps1 Find-GreenTree): exactly this code passed
# exactly this proof before, in any session. Never for a merge.
$budgetLib = Join-Path $PSScriptRoot 'check-budget.ps1'
$known = $null
$greenTree = ''
$greenKind = 'full'
if ($hasPkg -and (Test-Path -LiteralPath $budgetLib)) {
    . $budgetLib
    $greenTree = Get-WorkTreeOid $repo
    if ($null -ne $affected) {
        $prevEap = $ErrorActionPreference
        $ErrorActionPreference = 'Continue'
        $base = ((& git -C $repo merge-base HEAD development 2>$null) | Out-String).Trim()
        if (-not $base) { $base = ((& git -C $repo merge-base HEAD origin/HEAD 2>$null) | Out-String).Trim() }
        $ErrorActionPreference = $prevEap
        $greenKind = "fast-$base"
    }
    if (-not $mergeProof) { $known = Find-GreenTree $greenTree $greenKind }
}

# Only where there is no check budget: with it the whole suite holds every
# thread, so there is one at a time already -- and a merge waiting on this lock
# stood behind an ordinary proof that had not even started (2026-12-14).
$proofLock = $null
if ($hasPkg -and $null -eq $affected -and $null -eq $known -and -not (Test-Path -LiteralPath $budgetLib)) { $proofLock = Enter-ProofLock $repo }
$lockFailed = $hasPkg -and $null -eq $proofLock -and ($failures | Where-Object { $_ -like 'proof lock still held*' })

if ($hasPkg -and -not $lockFailed -and $null -eq $known) {
  try {
    $json = Get-Content -LiteralPath $pkg -Raw | ConvertFrom-Json
    $scripts = $json.scripts
    # The suite: ~290 s quiet, 471 s under the lock, 1613 s unlocked beside other
    # suites at 100% CPU (2026-10-03). 40 minutes is a hang, not a slow run --
    # a single hung TEST is named sooner by --test-timeout in package.json.
    # Senka's gate hands over its own, tighter budgets (src/proof.ts) so these
    # fire before its outer timeout does.
    function Get-LimitSec([string]$envValue, [int]$default) {
        $v = 0
        if ([int]::TryParse("$envValue", [ref]$v) -and $v -gt 0) { return [Math]::Min($v, 86400) }
        return $default
    }
    $limits = @{
        typecheck = (Get-LimitSec $env:SENKA_PROOF_TYPECHECK_SEC 600)
        test      = (Get-LimitSec $env:SENKA_PROOF_STAGE_SEC 2400)
    }

    # A split suite: the Linux part on Fly first; when it is green the `test`
    # stage below runs only `test:windows` here. Together they are the whole
    # suite (src/run-tests.test.ts holds that). Fly red is red; Fly unavailable
    # runs the whole suite here, as before. SENKA_PROOF_SPLIT=0 turns it off.
    $testArgs = $fastArgs
    $flyRed = $false
    $names = if ($scripts) { @($scripts.PSObject.Properties.Name) } else { @() }

    # WHO asks decides where the Linux part may go (owner, 2026-11-20). The
    # merge queue's whole-suite proof ($mergeProof, above) may use the rented
    # server and Fly: its reserve. A proof a SESSION starts never does
    # (measured the same day: a session's full proof ran its Linux part on the
    # rented server). Its whole suite goes through scripts/check.mjs --all,
    # which reaches only a computer the owner turned on at home and runs the
    # rest here, inside the budget; a tree without that script runs it all here.
    $homeOnly = $null -eq $affected -and -not $mergeProof -and ($names -contains 'test:files') -and (Test-Path -LiteralPath (Join-Path $repo 'scripts\check.mjs'))

    if ($null -eq $affected -and $mergeProof -and $env:SENKA_PROOF_SPLIT -ne '0' -and ($names -contains 'test:remote') -and ($names -contains 'test:windows')) {
        $fly = Invoke-FlyRemoteHalf $repo
        # test:windows:split (2026-10-15) sends the Windows half to the owner's
        # second PC and finishes here only what needs THIS PC; it falls back to
        # the plain half itself. Absent (an older tree) -> the plain half here.
        $winScript = if ($names -contains 'test:windows:split') { 'test:windows:split' } else { 'test:windows' }
        if ($fly -eq 'green') { $testArgs = @('run', $winScript); $stages.Add('npm run test:remote (Fly)') }
        elseif ($fly -eq 'red') { $flyRed = $true; $failures.Add('npm run test:remote is red on the Fly worker'); Say 'FAIL  npm run test:remote on Fly' 'Red' }
        else { Say 'NOTE  Fly did not answer -- the whole suite runs here' 'Yellow' }
    }

    # ---- this computer's check budget (scripts/check-budget.ps1) ----------
    # ONE place for the whole proof -- the typecheck and the tests together --
    # sized by how many test files it runs. 2026-11-20: a proof waited for a
    # slot twice (typecheck, then tests) and after 10 minutes ran without one;
    # 29% of the session proofs in eight days ran that way, with the PC at
    # 100%. Now it waits once, runs under a hard CPU cap of exactly its share
    # with as many tests at a time as it holds threads, and no room in time is
    # a red said as that -- never a run outside the budget.
    $runTypecheck = -not $skipTypecheck
    $runTests = -not $flyRed -and -not ($null -ne $affected -and $affected.Count -eq 0)
    $budget = $null
    $noRoom = $false
    $waitedSec = 0
    $listFile = $null
    $testExe = 'npm.cmd'
    $testLabel = if ($null -ne $testArgs) { "npm run $($testArgs[1])" } else { 'npm run test' }
    if ($homeOnly) {
        $testExe = 'node.exe'
        $testArgs = @('scripts/check.mjs', '--all')
        $testLabel = 'node scripts/check.mjs --all'
    }
    if ($runTypecheck -or $runTests) {
        if (Test-Path -LiteralPath $budgetLib) {
            # A fast proof asks for what its size needs; the whole suite asks
            # for the whole budget.
            $want = 0
            $what = "the whole suite of $(Split-Path -Leaf $repo)"
            if ($null -ne $affected) {
                $want = Get-CheckThreadsFor $(if ($runTests) { $affected.Count } else { 0 })
                $what = "fast proof of $(Split-Path -Leaf $repo): $(if ($runTests) { "$($affected.Count) test file(s)" } else { 'typecheck only' })"
            }
            # The caller's own limit (src/proof.ts hands SENKA_PROOF_LOCK_WAIT_SEC
            # so that wait + typecheck + suite fit inside its timeout), less what
            # the proof lock already took. Absent, or a caller that counts the
            # waiting apart (PROOF_WAIT_FILE): the line's own rule.
            $waitSec = 0
            if (-not $env:PROOF_WAIT_FILE -and $env:SENKA_PROOF_LOCK_WAIT_SEC -match '^\d+$' -and [int]$env:SENKA_PROOF_LOCK_WAIT_SEC -gt 0) {
                $waitSec = [Math]::Max(30, [int]$env:SENKA_PROOF_LOCK_WAIT_SEC - [int]((Get-Date) - $proofStarted).TotalSeconds)
            }
            # The affected files go to scripts/check.mjs as a list FILE: it runs
            # as many at a time as this proof holds threads, remembers how long
            # each took, and hands a share to the second computer. (Through
            # npm.cmd a long list also met cmd's 8191-character limit.) A tree
            # without it runs test:files, as before.
            if ($runTests -and $null -ne $affected -and (Test-Path -LiteralPath (Join-Path $repo 'scripts\check.mjs'))) {
                $listFile = Join-Path ([IO.Path]::GetTempPath()) ('senka-check-list-' + [guid]::NewGuid().ToString('N').Substring(0, 10) + '.txt')
                [IO.File]::WriteAllLines($listFile, [string[]]$affected, (New-Object Text.UTF8Encoding($false)))
                $testExe = 'node.exe'
                $testArgs = @('scripts/check.mjs', '--list', "`"$listFile`"")
                $testLabel = 'node scripts/check.mjs'
                # What it should cost, said BEFORE the wait for room (from what
                # each file took in earlier checks). Never a gate.
                $prevEap = $ErrorActionPreference
                $ErrorActionPreference = 'Continue'
                $est = @(& node (Join-Path $repo 'scripts\check.mjs') --estimate --threads $(if ($want -gt 0) { $want } else { 8 }) --list $listFile 2>$null | ForEach-Object { [string]$_ }) | Select-Object -Last 1
                $ErrorActionPreference = $prevEap
                if ($est -match '^check: (about [^(]+)') {
                    $about = $Matches[1].Trim()
                    Say "      estimate: $about" 'DarkGray'
                    $what = "$what, $about"
                }
            }
            # The whole suite holds the whole budget, so no other check runs beside
            # it, and its width is already bounded (package.json concurrency). A
            # hard cap on top throttled it in bursts: daemon starts inside tests
            # took 225 s, the suite 1452 s instead of ~300-770 s, and timing tests
            # failed (2026-11-20). Only a fast proof sharing the budget is capped.
            $budget = Enter-CheckBudget -Threads $want -MaxWaitSec $waitSec -What $what -NoCap:($null -eq $affected)
            if ($null -eq $budget -and $script:CheckBudgetOutcome -in @('timeout', 'error')) {
                # A merge's proof too: it never runs outside the line. Exit 75 (below)
                # tells the merge queue that this is not a verdict on the code.
                $noRoom = $true
                $failures.Add("$noRoomText -- $script:CheckBudgetWhy. Nothing ran on this computer, so this says nothing about the code; call done again when they end")
                Say 'FAIL  no room in the check budget (nothing ran on this computer)' 'Red'
            }
        } else {
            Say "NOTE  $budgetLib missing -- the proof runs outside the machine's check budget" 'Yellow'
        }
    }

    if ($null -ne $budget) { $waitedSec = $budget.Waited }
    # The same code may have been proven while this one waited its turn.
    if ($null -ne $budget -and $budget.Waited -ge 2 -and -not $mergeProof) { $known = Find-GreenTree $greenTree $greenKind }

    foreach ($name in @('typecheck', 'test')) {
        if ($noRoom -or $null -ne $known) { break }
        if ($name -eq 'typecheck' -and $skipTypecheck) {
            $stages.Add("typecheck: not needed ($typecheckWhy)")
            Say "SKIP  typecheck: $typecheckWhy (fast proof; the merge queue typechecks the merged tree)" 'Yellow'
            continue
        }
        if ($name -eq 'test' -and $flyRed) { continue }
        if ($name -eq 'test' -and $null -ne $affected -and $affected.Count -eq 0) { $stages.Add("tests: none affected ($affectedWhy)"); continue }
        $defined = $scripts -and ($scripts.PSObject.Properties.Name -contains $name)
        if (-not $defined) {
            # package.json exists but the script is missing -> failure, never a skip.
            $failures.Add("package.json has no '$name' script")
            Say "FAIL  npm run $name -- script not defined" 'Red'
            continue
        }
        Say "RUN   npm run $name" 'Cyan'
        $stageSec = $limits[$name]
        # The gate (src/proof.ts) sized its timeout as lock wait + typecheck +
        # suite; what this proof did not spend waiting or typechecking is still
        # inside it. Under the check budget the whole suite needs more than the
        # 900 s the gate hands over (2026-11-20: killed at 944 s and 973 s).
        if ($name -eq 'test' -and $env:SENKA_PROOF_LOCK_WAIT_SEC -match '^\d+$') {
            $left = [int]([int]$env:SENKA_PROOF_LOCK_WAIT_SEC + $limits['typecheck'] + $limits['test'] + $(if ($waitSec -eq 0) { $waitedSec } else { 0 }) - ((Get-Date) - $proofStarted).TotalSeconds)
            if ($left -gt $stageSec) {
                $stageSec = $left
                Say "      the suite may take $left s: the time this proof did not spend waiting for its turn" 'DarkGray'
            }
        }
        $failedList = $null
        $flaky = $null
        $prevTemp = $null
        $testTmp = $null
        try {
            if ($name -eq 'test') {
                # scripts/failed-files-reporter.mjs writes the files with a failing
                # test here; a missing file after a red run means "could not tell".
                $failedList = Join-Path ([IO.Path]::GetTempPath()) ("senka-test-failures-" + [guid]::NewGuid().ToString('N').Substring(0, 8) + '.txt')
                $env:PROOF_TEST_FAILURES_FILE = $failedList
                # The tests' own temp folders go to a fresh folder outside %TEMP%,
                # removed below (TODO -311, 2026-10-10): with %TEMP% at 1.38 million
                # entries every git command in a test repo there took 0.6-2 s, and
                # the Windows part 23.7 min instead of 4.3. Covers the whole-suite
                # fallback and the flaky rerun, which do not go through
                # scripts/run-tests.mjs (that one makes its own folder too).
                $prevTemp = @{ TEMP = $env:TEMP; TMP = $env:TMP; TMPDIR = $env:TMPDIR }
                # Same root as scripts/run-tests.mjs (testTempBase): beside %TEMP%,
                # in its own 8.3 spelling, so the tests still meet the short path.
                $testBase = Join-Path (Split-Path -Parent ([IO.Path]::GetTempPath().TrimEnd('\'))) 'senka-test-tmp'
                # Runs left by a proof that died (a kill skips the finally below)
                # are swept here too: this path does not always go through run-tests.mjs.
                try {
                    Get-ChildItem -LiteralPath $testBase -Directory -Filter 'run-*' -ErrorAction Stop |
                        Where-Object { $_.LastWriteTime -lt (Get-Date).AddHours(-24) } |
                        ForEach-Object {
                            $old = $_.FullName
                            try { Remove-Item -LiteralPath $old -Recurse -Force -ErrorAction Stop }
                            catch { Say "NOTE  could not remove an old test temp folder $old ($($_.Exception.Message))" 'Yellow' }
                        }
                } catch [System.Management.Automation.ItemNotFoundException] { }
                catch { Say "NOTE  could not list $testBase ($($_.Exception.Message))" 'Yellow' }
                $testTmp = Join-Path $testBase ("run-proof-$PID-" + [DateTime]::UtcNow.Ticks)
                try {
                    New-Item -ItemType Directory -Force -Path $testTmp | Out-Null
                    $env:TEMP = $testTmp; $env:TMP = $testTmp; $env:TMPDIR = $testTmp
                } catch {
                    Say "NOTE  could not make a fresh temp folder ($($_.Exception.Message)) -- the tests use %TEMP%" 'Yellow'
                    $testTmp = $null
                }
            }
            if ($name -eq 'test' -and $null -ne $testArgs) { Say "RUN   $testLabel $(if ($null -ne $affected) { "($($affected.Count) affected file(s))" } elseif ($homeOnly) { '(the whole suite: here and on the computers turned on at home, never the server or Fly)' } else { '(the rest of the suite)' })" 'Cyan' }
            try { $r = if ($name -eq 'test' -and $null -ne $testArgs) { Invoke-Stage $name $stageSec $testExe $testArgs } else { Invoke-Stage $name $stageSec } }
            finally { Remove-Item Env:PROOF_TEST_FAILURES_FILE -ErrorAction SilentlyContinue }
            # Flaky, not red (owner's choice 2026-10-07, TODO -291): the full suite had
            # 1-3 failures per run, each time in a different file, each passing alone
            # -- 1 green run in 11. The failed files run ONCE more, alone; green there
            # is a pass that NAMES them, red stays red. Never on a timeout, never
            # when the failing files cannot be read, never for more than 5 files.
            if ($name -eq 'test' -and -not $r.timedOut -and $null -ne $r.code -and $r.code -ne 0) {
                # The reporter writes {files, pass, fail}; a failure with no file is "?".
                $first = $null
                try { $first = [IO.File]::ReadAllText($failedList) | ConvertFrom-Json } catch { }
                $files = @()
                if ($null -ne $first -and $null -ne $first.files) {
                    $files = @(@($first.files) | ForEach-Object {
                        $f = ([string]$_).Trim() -replace '/', '\'
                        if ($f.StartsWith($repo + '\', [StringComparison]::OrdinalIgnoreCase)) { $f.Substring($repo.Length + 1) } else { $f }
                    } | Where-Object { $_ -ne '' } | Sort-Object -Unique)
                }
                $missing = @($files | Where-Object { -not (Test-Path -LiteralPath (Join-Path $repo $_)) })
                if ($null -eq $first) {
                    Say "NOTE  no record of the failing files -- no rerun, the red run stands" 'Yellow'
                } elseif ([int]$first.fail -le 0 -or $files.Count -eq 0) {
                    Say "NOTE  the red did not come from a failing test (reporter saw $($first.fail)) -- no rerun" 'Yellow'
                } elseif ($files.Count -gt 5) {
                    Say "NOTE  $($files.Count) files failed -- too many to call flaky, no rerun" 'Yellow'
                } elseif ($missing.Count -gt 0) {
                    Say "NOTE  failing file(s) not in this tree ($($missing -join ', ')) -- no rerun" 'Yellow'
                } else {
                    Say "RUN   rerun of the $($files.Count) failing file(s), alone: $($files -join ', ')" 'Cyan'
                    # The same command the hook proof uses (package.json test:rerun), files appended.
                    $rerunArgs = @('run', 'test:rerun', '--') + @($files | ForEach-Object { "`"$_`"" })
                    # Its own, smaller budget: the full stage's 2400 s again could outlast
                    # Senka's outer gate (src/proof.ts) and end red for the wrong reason.
                    $rerunSec = [Math]::Min($stageSec, 600)
                    # Inherited, it makes node --test skip every file and exit 0: a vacuous green.
                    Remove-Item Env:NODE_TEST_CONTEXT -ErrorAction SilentlyContinue
                    $rerunList = $failedList + '.rerun'
                    $env:PROOF_TEST_FAILURES_FILE = $rerunList
                    try { $rr = Invoke-Stage 'test-rerun' $rerunSec 'npm.cmd' $rerunArgs }
                    finally { Remove-Item Env:PROOF_TEST_FAILURES_FILE -ErrorAction SilentlyContinue }
                    $second = $null
                    try { $second = [IO.File]::ReadAllText($rerunList) | ConvertFrom-Json } catch { }
                    Remove-Item -LiteralPath $rerunList -ErrorAction SilentlyContinue
                    # Green only when the rerun RAN tests and failed none -- an exit
                    # code alone could be a run of nothing.
                    if (-not $rr.timedOut -and $rr.code -eq 0 -and $null -ne $second -and [int]$second.pass -gt 0 -and [int]$second.fail -eq 0) { $flaky = $files }
                    elseif (-not $rr.timedOut -and $rr.code -eq 0) {
                        Say "FAIL  the rerun ran no tests or left no record (pass $($second.pass), fail $($second.fail)) -- not flaky" 'Red'
                    }
                    elseif ($rr.timedOut) {
                        $rrKill = if (-not $rr.measured) { 'process tree kill not confirmed' }
                                  elseif (@($rr.survivors).Count -gt 0) { "KILL FAILED: still running pid $(@($rr.survivors) -join ', ')" }
                                  else { 'process tree killed' }
                        Say "FAIL  the rerun did not finish in $rerunSec s ($rrKill) -- not flaky" 'Red'
                    }
                    else { Say "FAIL  the rerun is red too (exit $($rr.code)) -- not flaky" 'Red' }
                }
            }
        } catch {
            $failures.Add("npm run $name could not start: $($_.Exception.Message)")
            Say "FAIL  npm run $name could not start" 'Red'
            continue
        } finally {
            if ($null -ne $failedList) { Remove-Item -LiteralPath $failedList -ErrorAction SilentlyContinue }
            if ($null -ne $prevTemp) {
                $env:TEMP = $prevTemp.TEMP; $env:TMP = $prevTemp.TMP; $env:TMPDIR = $prevTemp.TMPDIR
                $prevTemp = $null
            }
            if ($null -ne $testTmp) {
                try { Remove-Item -LiteralPath $testTmp -Recurse -Force -ErrorAction Stop }
                catch { Say "NOTE  could not remove the tests' temp folder $testTmp ($($_.Exception.Message))" 'Yellow' }
                $testTmp = $null
            }
        }
        if ($null -ne $flaky) {
            # Said on its own line (FLAKY:) so the orchestrator's log and the panel show it.
            $stages.Add("npm run test (flaky, passed alone on rerun: $($flaky -join ', '))")
            Say "FLAKY: $($flaky -join ', ') -- failed in the full run, passed alone on rerun" 'Yellow'
            # Counted across runs (shared .git, so every worktree adds to one log): a
            # file that is "flaky" every time is a real bug that only shows under
            # load, and the count is what makes that visible.
            try {
                $common = (& git -C $repo rev-parse --git-common-dir 2>$null | Out-String).Trim()
                if ($common) {
                    if (-not [IO.Path]::IsPathRooted($common)) { $common = Join-Path $repo $common }
                    $flakyLog = Join-Path $common 'proof-flaky.log'
                    $stamp = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
                    [IO.File]::AppendAllLines($flakyLog, [string[]]@($flaky | ForEach-Object { "$stamp`t$_" }))
                    $seen = @([IO.File]::ReadAllLines($flakyLog))
                    foreach ($ff in $flaky) {
                        $n = @($seen | Where-Object { $_.EndsWith("`t$ff") }).Count
                        $tone = if ($n -ge 3) { 'Red' } else { 'Yellow' }
                        Say "      $ff has been flaky $n time(s) ($flakyLog)$(if ($n -ge 3) { ' -- look for a real race' })" $tone
                    }
                }
            } catch { Say "NOTE  the flaky log could not be written: $($_.Exception.Message)" 'Yellow' }
            Say "OK    npm run test (with the rerun above)" 'Green'
            continue
        }
        if ($r.timedOut) {
            $kill = if (-not $r.measured) { 'process tree kill not confirmed (the tree could not be listed)' }
                    elseif (@($r.survivors).Count -gt 0) { "KILL FAILED: still running pid $(@($r.survivors) -join ', ')" }
                    else { 'process tree killed' }
            $failures.Add("npm run $name did not finish in $stageSec s -- $kill; the proof lock is released (a hung test, or SENKA_PROOF_STAGE_SEC / SENKA_PROOF_TYPECHECK_SEC too low)")
            Say "FAIL  npm run $name (no end after $stageSec s; $kill)" 'Red'
        } elseif ($null -eq $r.code) {
            $failures.Add("npm run $name ended with an unreadable exit code")
            Say "FAIL  npm run $name (exit code unreadable)" 'Red'
        } elseif ($r.code -eq 75) {
            # The stage found no place of its own (check-budget.ps1 Enter-WindowsSuiteSlot).
            $failures.Add("$noRoomText -- npm run $name found no place (exit 75), so this says nothing about the code")
            Say "FAIL  npm run $name found no place (exit 75)" 'Red'
        } elseif ($r.code -ne 0) {
            $failures.Add("npm run $name exited $($r.code)")
            Say "FAIL  npm run $name (exit $($r.code))" 'Red'
        } else {
            # Never 'npm run test' for the fast proof: that exact stage is what
            # marks a token FULL (src/proof-reuse.ts tokenIsFull).
            if ($name -eq 'test' -and $null -ne $affected) { $stages.Add("npm run test:affected ($($affected.Count) files)") } else { $stages.Add("npm run $name") }
            Say "OK    npm run $name" 'Green'
        }
    }
  } finally {
    # The budget first, then the lock: both as soon as the suite is done -- the
    # markdown pass and the token need neither, and the next proof should not
    # wait on them. What the check really used goes to the budget's event log
    # (how long it waited, processor and memory), for the next estimate.
    if ($null -ne $budget) {
        $used = Exit-CheckBudget $budget @{ repo = (Split-Path -Leaf $repo); scope = $(if ($null -ne $affected) { 'fast' } else { 'full' }); files = $(if ($null -ne $affected) { $affected.Count } else { -1 }); ok = ($failures.Count -eq 0) }
        if ($null -ne $used -and $used.CpuSec -ge 0) { Say "      the check held $($budget.Threads) thread(s) for $($used.WallSec) s and used $($used.AvgThreads) on average (peak memory $($used.PeakMB) MB)" 'DarkGray' }
    }
    if ($null -ne $listFile) { Remove-Item -LiteralPath $listFile -Force -ErrorAction SilentlyContinue }
    if ($null -ne $proofLock) {
        $proofLock.Dispose()
        Remove-Item Env:SENKA_PROOF_LOCK_HELD -ErrorAction SilentlyContinue
    }
  }
} elseif (-not $hasPkg) {
    Say 'NOTE  no package.json yet -- typecheck/tests are not applicable to this tree' 'Yellow'
}

if ($null -ne $known) {
    # Named as what it is: never 'npm run test', which says the suite ran in THIS proof.
    $stages.Add("unchanged since a green proof at $($known.at) in $($known.where): $(@($known.stages) -join '; ')")
    Say "SAME  exactly this code already passed at $($known.at) (in $($known.where)) -- typecheck and tests are not run again" 'Green'
    Write-CheckEvent @{ kind = 'reused'; repo = (Split-Path -Leaf $repo); scope = $(if ($null -ne $affected) { 'fast' } else { 'full' }) }
}

# ------------------------------------------------------- stage: markdown sanity
# Named proof for a docs-only tree. Catches the two failures actually measured on
# this machine: mojibake from PowerShell ANSI writes, and empty files that look done.
$md = @(Get-ChildItem -LiteralPath $repo -Recurse -Filter '*.md' -File -ErrorAction SilentlyContinue |
        Where-Object { $_.FullName -notmatch '\\node_modules\\|\\dist\\' })

if ($md.Count -eq 0) {
    Say 'NOTE  no markdown files found' 'Yellow'
} else {
    # This stage answers only for its own findings: an earlier stage's failure
    # must not be reported as a markdown failure (and hide an OK).
    $mdBefore = $failures.Count
    foreach ($f in $md) {
        $rel = $f.FullName.Substring($repo.Length + 1)
        if ($f.Length -eq 0) { $failures.Add("$rel is empty"); continue }
        $raw = [System.IO.File]::ReadAllText($f.FullName)
        # Mojibake signatures from ANSI-encoded writes of UTF-8 text. Built from code
        # points on purpose: writing the literal bytes here is what broke this very
        # script on first run -- PS 5.1 read them as ANSI and the parser died.
        $mojibake = @(
            ([char]0x00C3 + [char]0x00A2 + [char]0x00E2),   # em-dash, curly quotes
            ([char]0x00C3 + [char]0x00B0 + [char]0x00C5),   # emoji
            ([char]0x00C3 + [char]0x00A2 + [char]0x00C2)    # NBSP, arrows
        )
        foreach ($sig in $mojibake) {
            if ($raw.Contains($sig)) { $failures.Add("$rel contains mojibake"); break }
        }
        # Unclosed fenced code block. The fence is built at runtime so this file can
        # be scanned by its own rule without tripping it.
        $fence = [string]::new([char]0x60, 3)
        $fences = ([regex]::Matches($raw, '(?m)^' + $fence)).Count
        if ($fences % 2 -ne 0) { $failures.Add("$rel has an unclosed code fence") }
    }
    if ($failures.Count -eq $mdBefore) {
        $stages.Add("markdown sanity ($($md.Count) files)")
        Say "OK    markdown sanity -- $($md.Count) file(s), no mojibake, fences balanced" 'Green'
    } else {
        Say 'FAIL  markdown sanity' 'Red'
    }
}

# ------------------------------------------------------- stage: conflict markers
# A commit that still carries merge-conflict markers passes typecheck and tests
# when they sit in a string or a comment (measured 2026-10-16: web/app.js was
# committed with a leftover marker block and went to the merge queue). A file
# is flagged only when it holds BOTH an opening and a closing marker at the
# start of a line, so a lone literal in a test fixture does not trip it.
# Built at runtime so this script does not contain the markers itself.
$open  = '(?m)^' + ('<' * 7) + ' '
$close = '(?m)^' + ('>' * 7) + ' '
$cmBefore = $failures.Count
$tracked = @(& git -C $repo ls-files -co --exclude-standard 2>$null)
foreach ($rel in $tracked) {
    if ($rel -notmatch '\.(ts|tsx|js|mjs|cjs|json|css|html|ps1|md|yml|yaml)$') { continue }
    $p = Join-Path $repo $rel
    if (-not (Test-Path -LiteralPath $p -PathType Leaf)) { continue }
    $raw = [System.IO.File]::ReadAllText($p)
    if ([regex]::IsMatch($raw, $open) -and [regex]::IsMatch($raw, $close)) {
        $failures.Add("$rel contains merge-conflict markers")
    }
}
if ($failures.Count -eq $cmBefore) {
    $stages.Add('conflict markers')
    Say "OK    conflict markers -- $($tracked.Count) file(s) scanned, none left" 'Green'
} else {
    Say 'FAIL  conflict markers' 'Red'
}

# ------------------------------------------------------------------- verdict
if ($failures.Count -gt 0) {
    Write-Host ''
    Write-Host 'PROOF FAIL' -Foreground Red
    foreach ($f in $failures) { Write-Host "  - $f" -Foreground Red }
    $token = Join-Path $repo '.proof-green'
    if (Test-Path -LiteralPath $token) {
        Remove-Item -LiteralPath $token -Force
        Write-Host '  (.proof-green removed)' -Foreground Red
    }
    # 75: every failure is "no room" -- nothing was found wrong, nothing was run.
    if (@($failures | Where-Object { -not $_.StartsWith($noRoomText) }).Count -eq 0) { exit 75 }
    exit 1
}

# Remembered only when the code is still what it was when this proof began: a
# file changed while the tests ran was not what they tested. 'full' includes a
# merge's own whole-suite run.
if ($null -eq $known -and $greenTree -and (Get-WorkTreeOid $repo) -eq $greenTree) { Save-GreenTree $greenTree $greenKind (Split-Path -Leaf $repo) $stages }

# `tree` is the field the commit gate reads and compares against its own
# Get-TreeState. Omit it and the gate sees an empty token and refuses every
# commit as stale -- measured 2026-09-17, three refusals in a row with
# "token : " blank. provenAt and stages are for the human record only.
$payload = @{
    tree     = (Get-TreeState $repo)
    provenAt = (Get-Date).ToString('o')
    stages   = @($stages)
} | ConvertTo-Json -Compress

[System.IO.File]::WriteAllText(
    (Join-Path $repo '.proof-green'),
    $payload,
    (New-Object System.Text.UTF8Encoding($false))
)

Write-Host ''
Write-Host 'PROOF GREEN' -Foreground Green
foreach ($s in $stages) { Write-Host "  + $s" -Foreground Green }
if (-not $hasPkg) {
    Write-Host '  ! docs-only tree: no typecheck, no tests -- this proof is weaker by design' -Foreground Yellow
    Write-Host '    and becomes mandatory the moment package.json appears.' -Foreground Yellow
}
exit 0
