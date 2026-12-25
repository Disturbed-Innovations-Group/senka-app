/**
 * The launcher's health gate (TODO -176), run VERBATIM from run-daemon.ps1.
 *
 * Two holes, both measured in the code on 2026-10-03:
 *  - any exit 75 promoted its commit to "last good", although src/unhandled.ts
 *    exits 75 on a stray rejection -- a death looked like a requested restart;
 *  - the rollback was once per launcher process, so a second bad merge days
 *    later ended the loop and left Senka down.
 *
 * The block between the `# --- health gate` markers is taken from the script
 * itself, not copied, and driven through scenarios in a real powershell.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { appendUnhandled, unhandledRejectionHandler, EARLY_MS, UNHANDLED_FILE } from './unhandled.ts';

const SCRIPTS = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts');
const onWindows = process.platform === 'win32';

async function gateBlock(): Promise<string> {
  const ps1 = (await readFile(join(SCRIPTS, 'run-daemon.ps1'), 'utf8')).replace(/\r\n/g, '\n');
  const m = ps1.match(/^# --- health gate [^\n]*\n([\s\S]*?)\n# --- end health gate ---$/m);
  assert.ok(m, 'run-daemon.ps1 holds the health-gate block');
  return m[1]!;
}

/** Runs the gate block (or `prefix`) plus `body` in powershell; `body` writes one JSON line. */
async function ps(body: string, prefix?: string): Promise<unknown> {
  const dir = await mkdtemp(join(tmpdir(), 'launcher-gate-'));
  try {
    const file = join(dir, 'gate.ps1');
    // BOM: PowerShell 5.1 reads a BOM-less script in the ANSI code page.
    await writeFile(file, `﻿${(prefix ?? (await gateBlock())).replace(/\n/g, '\r\n')}\r\n${body.replace(/\n/g, '\r\n')}\r\n`, 'utf8');
    const r = spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', file], { encoding: 'utf8', windowsHide: true, timeout: 60_000 });
    assert.equal(r.status, 0, `powershell failed: ${r.stderr}`);
    const line = r.stdout.trim().split(/\r?\n/).pop() ?? '';
    return JSON.parse(line);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

type Gate = { Action: 'restart' | 'rollback' | 'stop'; Promote: boolean; RolledBack: boolean };

const call = (o: { code: number; lived: number; unhandled?: boolean; after?: boolean; rolled?: boolean; last?: string; cur?: string; streak?: number }) =>
  `Get-HealthGate -Code ${o.code} -Lived ${o.lived} -Unhandled $${o.unhandled === true} -AfterRestart $${o.after !== false} ` +
  `-RolledBack $${o.rolled === true} -LastGood '${o.last ?? 'aaa'}' -Current '${o.cur ?? 'bbb'}' -UnhealthyStreak ${o.streak ?? 0}`;

test('the gate, case by case', { skip: !onWindows }, async () => {
  const cases: [string, Parameters<typeof call>[0], Gate][] = [
    ['a clean 75 is a requested restart and promotes its commit', { code: 75, lived: 3000 }, { Action: 'restart', Promote: true, RolledBack: false }],
    ['(a) an unhandled 75 at 65 s after a restart, on new code, is rolled back and NOT promoted', { code: 75, lived: 65, unhandled: true }, { Action: 'rollback', Promote: false, RolledBack: true }],
    ['an unhandled 75 after a long run restarts, unpromoted', { code: 75, lived: 4000, unhandled: true }, { Action: 'restart', Promote: false, RolledBack: false }],
    ['a crash within 90 s after a restart rolls back', { code: 1, lived: 20 }, { Action: 'rollback', Promote: false, RolledBack: true }],
    ['a second crash before any healthy run is NOT rolled back again -- bounded, no loop', { code: 1, lived: 20, rolled: true }, { Action: 'stop', Promote: false, RolledBack: true }],
    ['a crash on the very first launch has nothing to go back to', { code: 1, lived: 20, after: false }, { Action: 'stop', Promote: false, RolledBack: false }],
    ['a crash on the last good commit itself is not "rolled back" onto itself', { code: 1, lived: 20, cur: 'aaa' }, { Action: 'stop', Promote: false, RolledBack: false }],
    ['a crash after 90 s is not the merged code failing to start', { code: 1, lived: 200 }, { Action: 'stop', Promote: false, RolledBack: false }],
    ['exit 0 within 90 s after a restart onto new code is a silent early return -- rolled back', { code: 0, lived: 20 }, { Action: 'rollback', Promote: false, RolledBack: true }],
    ['exit 0 after a long run is a stop', { code: 0, lived: 200 }, { Action: 'stop', Promote: false, RolledBack: false }],
    // TODO -259: unhandled deaths past 90 s.
    ['-259: the 1st unhandled death at 120 s restarts, unpromoted -- it may be the environment', { code: 75, lived: 120, unhandled: true, streak: 1 }, { Action: 'restart', Promote: false, RolledBack: false }],
    ['-259: the 2nd in a row of the same commit is the code -- rolled back', { code: 75, lived: 120, unhandled: true, streak: 2 }, { Action: 'rollback', Promote: false, RolledBack: true }],
    ['-259: an unhealthy long run does NOT re-arm a spent rollback', { code: 75, lived: 4000, unhandled: true, rolled: true, streak: 1 }, { Action: 'restart', Promote: false, RolledBack: true }],
    ['-259: a healthy long run re-arms it and promotes', { code: 75, lived: 4000, rolled: true }, { Action: 'restart', Promote: true, RolledBack: false }],
    ['-259: a streak on the last good commit itself never rolls back onto itself', { code: 75, lived: 120, unhandled: true, streak: 5, cur: 'aaa' }, { Action: 'restart', Promote: false, RolledBack: false }],
    ['-259: a spent rollback is not spent again by a streak -- no ping-pong', { code: 75, lived: 120, unhandled: true, streak: 3, rolled: true }, { Action: 'restart', Promote: false, RolledBack: true }],
  ];
  const body = `$out = @(${cases.map(([, c]) => `(${call(c)})`).join(', ')})\n$out | ForEach-Object { [pscustomobject]$_ } | ConvertTo-Json -Compress`;
  const got = (await ps(body)) as Gate[];
  assert.equal(got.length, cases.length);
  cases.forEach(([name, , want], i) => assert.deepEqual({ Action: got[i]!.Action, Promote: got[i]!.Promote, RolledBack: got[i]!.RolledBack }, want, name));
});

test('(b) a healthy run re-arms the rollback, so a second bad merge days later is rolled back too', { skip: !onWindows }, async () => {
  // The loop's own state threading, launch after launch.
  const body = [
    '$rolled = $false; $last = $null; $after = $false; $log = @()',
    "$runs = @(@{c='A';code=75;lived=3000}, @{c='B';code=1;lived=30}, @{c='A';code=75;lived=3000}, @{c='C';code=1;lived=30})",
    'foreach ($r in $runs) {',
    '  $g = Get-HealthGate -Code $r.code -Lived $r.lived -Unhandled $false -AfterRestart $after -RolledBack $rolled -LastGood ([string]$last) -Current $r.c',
    '  $rolled = $g.RolledBack; if ($g.Promote) { $last = $r.c }; if ($g.Action -ne \'stop\') { $after = $true }',
    '  $log += "$($r.c):$($g.Action)"',
    '}',
    '$log | ConvertTo-Json -Compress',
  ].join('\n');
  // Before the fix the 4th was "stop": Senka down after the second bad merge.
  assert.deepEqual(await ps(body), ['A:restart', 'B:rollback', 'A:restart', 'C:rollback']);
});

test('-259: a merge that dies of unhandled rejections past 90 s is rolled back at the 2nd death, and the gate re-arms on a healthy run', { skip: !onWindows }, async () => {
  // The loop's threading, with the streak counter run through its own function.
  const body = [
    "$rolled = $false; $last = $null; $after = $false; $streak = 0; $of = ''; $log = @()",
    // L healthy; X dies unhandled at 120 s twice; back on L, healthy; Y dies fast.
    "$runs = @(@{c='L';code=75;lived=3000;u=$false}, @{c='X';code=75;lived=120;u=$true}, @{c='X';code=75;lived=120;u=$true}, @{c='L';code=75;lived=3000;u=$false}, @{c='Y';code=1;lived=20;u=$false})",
    'foreach ($r in $runs) {',
    '  $s = Get-UnhealthyStreak -Streak $streak -Of $of -Current $r.c -Unhandled $r.u; $streak = $s.Streak; $of = $s.Of',
    '  $g = Get-HealthGate -Code $r.code -Lived $r.lived -Unhandled $r.u -AfterRestart $after -RolledBack $rolled -LastGood ([string]$last) -Current $r.c -UnhealthyStreak $streak',
    '  $rolled = $g.RolledBack; if ($g.Promote) { $last = $r.c }; if ($g.Action -ne \'stop\') { $after = $true }',
    '  $log += "$($r.c):$($g.Action)$(if ($g.Cause) { \'/\' + $g.Cause })"',
    '}',
    '$log | ConvertTo-Json -Compress',
  ].join('\n');
  // Before the fix: X:restart forever, and Y found the rollback re-armed by X's unhealthy long runs.
  assert.deepEqual(await ps(body), ['L:restart', 'X:restart', 'X:rollback/streak', 'L:restart', 'Y:rollback/fast']);
});

test('-259: the streak counts one commit in a row and resets on anything healthy', { skip: !onWindows }, async () => {
  const body = [
    "$a = Get-UnhealthyStreak -Streak 0 -Of '' -Current 'X' -Unhandled $true",
    "$b = Get-UnhealthyStreak -Streak $a.Streak -Of $a.Of -Current 'X' -Unhandled $true",
    "$c = Get-UnhealthyStreak -Streak $b.Streak -Of $b.Of -Current 'Y' -Unhandled $true",
    "$d = Get-UnhealthyStreak -Streak $c.Streak -Of $c.Of -Current 'Y' -Unhandled $false",
    '@($a.Streak, $b.Streak, $c.Streak, $d.Streak) | ConvertTo-Json -Compress',
  ].join('\n');
  assert.deepEqual(await ps(body), [1, 2, 1, 0]);
});

test('(c) the unhandled record, as src/unhandled.ts writes it, is what marks a 75 as a death', { skip: !onWindows }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'launcher-gate-'));
  try {
    const file = join(dir, UNHANDLED_FILE);
    const missing = join(dir, 'nothing.jsonl');
    const since = new Date(Date.now() - 30_000);
    // One from an earlier launch, then this launch's own -- written by the real handler.
    appendUnhandled(file)({ at: new Date(since.getTime() - 3_600_000).toISOString(), code: 75, detail: 'earlier' });
    const earlierOnly = join(dir, 'earlier.jsonl');
    await writeFile(earlierOnly, await readFile(file, 'utf8'), 'utf8');
    unhandledRejectionHandler({ bootedAt: Date.now() - EARLY_MS - 5_000, now: Date.now, log: () => {}, exit: () => {}, record: appendUnhandled(file) })(new Error('late'));
    const garbage = join(dir, 'garbage.jsonl');
    await writeFile(garbage, 'not json\n{"at":"nonsense"}\n', 'utf8');
    // $Since as the launcher has it: a LOCAL Get-Date, compared to UTC `at`.
    const sinceLocal = `[datetime]::Parse('${since.toISOString()}', [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::RoundtripKind).ToLocalTime()`;
    const locked = join(dir, 'locked.jsonl');
    await writeFile(locked, await readFile(file, 'utf8'), 'utf8');
    const body = [
      `$s = ${sinceLocal}`,
      // Held exclusively, the way an antivirus scan or a sharing violation would.
      `$hold = [IO.File]::Open('${locked}', 'Open', 'Read', 'None')`,
      `$r = @('${file}', '${earlierOnly}', '${missing}', '${garbage}', '${locked}') | ForEach-Object { $x = Test-UnhandledSince -File $_ -Since $s; [pscustomobject]@{ f = $x.Found; p = [bool]$x.Problem } }`,
      '$hold.Close()',
      '$r | ConvertTo-Json -Compress',
    ].join('\n');
    assert.deepEqual(await ps(body), [
      { f: true, p: false }, // this launch's record
      { f: false, p: false }, // only an earlier one
      { f: false, p: false }, // no file: a daemon that predates the record
      { f: false, p: true }, // damaged lines are counted, not silently skipped
      { f: false, p: true }, // exists but unreadable: "unknown", never "healthy"
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('the loop decides through the gate and reads the record from its own state folder', async () => {
  const ps1 = (await readFile(join(SCRIPTS, 'run-daemon.ps1'), 'utf8')).replace(/\r\n/g, '\n');
  const loop = ps1.slice(ps1.indexOf('function Invoke-DaemonLoop {'));
  assert.match(loop, /\$unhandledFile = Join-Path \$logDir 'unhandled\.jsonl'/);
  assert.match(loop, /Test-UnhandledSince -File \$unhandledFile -Since \$startedUtc/);
  assert.match(loop, /\$gate = Get-HealthGate /);
  assert.match(loop, /if \(\$gate\.Promote -and -not \$unknown\) \{ \$lastGood = \$current \}/, 'an unreadable record never promotes');
  // -259: the streak is counted by its pure function, right before the gate, and passed in.
  assert.match(loop, /\$s = Get-UnhealthyStreak -Streak \$unhealthyStreak -Of \$streakOf -Current \(\[string\]\$current\) -Unhandled \$unhandled\n\s*\$unhealthyStreak = \$s\.Streak\n\s*\$streakOf = \$s\.Of\n\s*\$gate = Get-HealthGate [^\n]*\n[^\n]*-UnhealthyStreak \$unhealthyStreak/);
  assert.match(loop, /consecutive unhandled deaths at >=90 s/, 'a streak rollback says so, apart from the fast one');
  assert.match(loop, /\$lived = \$clock\.Elapsed\.TotalSeconds/, 'monotonic, not wall time across a DST change');
  assert.match(loop, /if \(\$coExit -ne 0 -or \$now -ne \$lastGood\) \{[\s\S]*?ROLLBACK FAILED[\s\S]*?break/, 'a failed rollback stops loudly instead of restarting the dead code');
  assert.match(loop, /gate: stop \(\$\(\$gate\.Reason\)\)/, 'every stop says why');
  assert.match(loop, /UNHANDLED REJECTION -- restarting/, "a record the daemon could not write is still caught in the launch's own output");
  assert.doesNotMatch(loop, /\n\s*\$lastGood = \$current\n/, 'no promotion outside the gate');
  // The file name is the daemon's: one constant, two languages.
  assert.equal(UNHANDLED_FILE, 'unhandled.jsonl');
});

test('the line the launcher looks for in a launch\'s output is the one the daemon actually prints', async () => {
  // A reworded message would quietly turn the fallback into "no record ->
  // healthy -> promote". Bound both ways: the launcher's literal, and the
  // handler's real output.
  const ps1 = (await readFile(join(SCRIPTS, 'run-daemon.ps1'), 'utf8')).replace(/\r\n/g, '\n');
  const marker = ps1.match(/Select-String -SimpleMatch '([^']+)' -Quiet/)?.[1];
  assert.ok(marker, 'the launcher scans its output for a fixed marker');
  const lines: string[] = [];
  unhandledRejectionHandler({ bootedAt: 0, now: () => EARLY_MS + 5, log: (l) => lines.push(l), exit: () => {} })(new Error('x'));
  assert.ok(lines[0]!.includes(marker), `daemon printed: ${lines[0]}; launcher looks for: ${marker}`);
});

/**
 * 2026-11-26: the daemon exited 1 after 15.6 h and the gate's answer was
 * "stop" -- Senka down 4 h 39 min. Invoke-DaemonLoop itself, VERBATIM, with
 * the launch, the clock and the pause swapped for stand-ins: no real daemon,
 * no real 90 s, no real pause.
 */
async function loopPrefix(): Promise<string> {
  const ps1 = (await readFile(join(SCRIPTS, 'run-daemon.ps1'), 'utf8')).replace(/\r\n/g, '\n');
  const loop = ps1.match(/^function Invoke-DaemonLoop \{\n[\s\S]*?\n\}$/m)?.[0];
  assert.ok(loop, 'run-daemon.ps1 holds Invoke-DaemonLoop');
  const consts = ['RESTART_REQUESTED', 'MAX_LAUNCH_FAILURES', 'CRASH_RESTART_PAUSE_S', 'MAX_CRASH_RESTARTS'].map((n) => {
    const line = ps1.match(new RegExp(`^\\$${n} = \\d+$`, 'm'))?.[0];
    assert.ok(line, `run-daemon.ps1 names $${n}`);
    return line;
  });
  const stubs = [
    '$logDir = $PSScriptRoot; $repoRoot = $PSScriptRoot; $Port = 1',
    "function git { 'c0ffee' }",
    "function Resolve-TlsDomain { 'test' }",
    "function New-LaunchLog { $f = Join-Path $logDir ('launch-' + [guid]::NewGuid().ToString('N') + '.log'); [IO.File]::WriteAllText($f, ''); $f }",
    // One run: the code it exits with, the seconds the clock says it lived, its output. Past the list: a long run that stops.
    'function Get-Run { if ($script:i -lt $script:runs.Count) { $script:runs[$script:i] } else { @{ code = 0; lived = 9999 } } }',
    '$NewLaunchClock = { [pscustomobject]@{ Elapsed = [timespan]::FromSeconds((Get-Run).lived) } }',
    '$CrashPause = { param([int]$Seconds) $script:pauses += $Seconds }',
    'function Run-Scenario { param([object[]]$Runs)',
    '  $script:runs = $Runs; $script:i = 0; $script:pauses = @()',
    "  $script:log = Join-Path $logDir ('daemon-' + [guid]::NewGuid().ToString('N') + '.txt')",
    '  Invoke-DaemonLoop { $r = Get-Run; $script:i++; if ($r.out) { Add-Content -LiteralPath $script:runLog -Value $r.out -Encoding utf8 }; $global:LASTEXITCODE = $r.code }',
    "  [pscustomobject]@{ exit = $script:DaemonExit; launched = $script:i; pauses = ($script:pauses -join ','); log = [IO.File]::ReadAllText($script:log) }",
    '}',
  ];
  return [await gateBlock(), ...consts, loop, ...stubs].join('\n');
}

test('a death past 90 s is started again after a pause, bounded, and the log says the code and the cause', { skip: !onWindows }, async () => {
  const ps1 = await readFile(join(SCRIPTS, 'run-daemon.ps1'), 'utf8');
  const P = Number(ps1.match(/^\$CRASH_RESTART_PAUSE_S = (\d+)/m)![1]);
  const M = Number(ps1.match(/^\$MAX_CRASH_RESTARTS = (\d+)/m)![1]);
  assert.ok(P > 0 && M > 0, 'a real pause and a real bound');
  const body = [
    "$crash = @{ code = 1; lived = 200; out = @('mcp roster: unreal not running', 'stall-probe: event loop 8433 ms late') }",
    '$M = $MAX_CRASH_RESTARTS',
    '$out = @(',
    '  (Run-Scenario @(@{ code = 0; lived = 200 })),',
    '  (Run-Scenario @(@{ code = 75; lived = 3000 }, @{ code = 0; lived = 200 })),',
    '  (Run-Scenario @(@{ code = 1; lived = 20 })),',
    '  (Run-Scenario @($crash, @{ code = 0; lived = 200 })),',
    '  (Run-Scenario @(1..($M + 1) | ForEach-Object { $crash })),',
    '  (Run-Scenario (@(1..$M | ForEach-Object { $crash }) + @(@{ code = 75; lived = 3000 }, $crash, @{ code = 0; lived = 200 })))',
    ')',
    '$out | ConvertTo-Json -Compress -Depth 3',
  ].join('\n');
  type Run = { exit: number; launched: number; pauses: string; log: string };
  const [stop0, restart75, fast, crash, bound, reset] = (await ps(body, await loopPrefix())) as Run[];
  const pauses = (n: number) => Array(n).fill(P).join(',');

  // 0: a stop, as before -- one launch, no pause, no CRASH line.
  assert.deepEqual([stop0!.exit, stop0!.launched, stop0!.pauses], [0, 1, '']);
  assert.doesNotMatch(stop0!.log, /CRASH/);
  // 75: a requested restart, as before -- straight back, no pause.
  assert.deepEqual([restart75!.exit, restart75!.launched, restart75!.pauses], [0, 2, '']);
  assert.match(restart75!.log, /restart requested; starting again/);
  assert.doesNotMatch(restart75!.log, /CRASH/);
  // A death before 90 s is the gate's, never a crash restart.
  assert.deepEqual([fast!.exit, fast!.launched, fast!.pauses], [1, 1, '']);
  assert.match(fast!.log, /gate: stop \(not right after a restart\)/);
  assert.doesNotMatch(fast!.log, /CRASH/);
  // A death past 90 s: the code, the cause, the time it ran and the attempt, BEFORE the pause and the next launch.
  assert.deepEqual([crash!.exit, crash!.launched, crash!.pauses], [0, 2, pauses(1)]);
  const line = new RegExp(`CRASH: the daemon exited 1 after 200s on its own -- cause: unknown: no error trace[^\\n]*; exit 1 \\(0x00000001\\)\\. Starting it again in ${P} s \\(crash restart 1 of ${M} in a row`);
  assert.match(crash!.log, line);
  assert.ok(crash!.log.search(line) < crash!.log.lastIndexOf('daemon exited 0'), 'said before the next launch');
  assert.match(crash!.log, /\n {4}\| stall-probe: event loop 8433 ms late/, "the launch's own last lines are still copied");
  // The bound: M restarts, then a stop that says why.
  assert.deepEqual([bound!.exit, bound!.launched, bound!.pauses], [1, M + 1, pauses(M)]);
  assert.match(bound!.log, new RegExp(`crash restart ${M} of ${M} in a row`));
  assert.match(bound!.log, new RegExp(`${M} crash restarts in a row are used up -- not starting it again[\\s\\S]*gate: stop`));
  // A healthy restart between resets the count.
  assert.deepEqual([reset!.exit, reset!.launched, reset!.pauses], [0, M + 3, pauses(M + 1)]);
  assert.doesNotMatch(reset!.log, /used up/);
});

test('the cause of a death is what the exit code and the last lines tell, and "unknown" otherwise', { skip: !onWindows }, async () => {
  const body = [
    "$r = @((Get-ExitCause -Code 1 -Tail @('Error: boom', '    at x (y.ts:1:1)', 'Node.js v22.12.0')),",
    '  (Get-ExitCause -Code 1), (Get-ExitCause -Code (-1073741819)), (Get-ExitCause -Code (-1073741510)), (Get-ExitCause -Code 42))',
    '$r | ConvertTo-Json -Compress',
  ].join('\n');
  const [uncaught, bare, av, ctrlC, other] = (await ps(body)) as string[];
  assert.match(uncaught!, /^node itself: an uncaught error.*; exit 1 \(0x00000001\)$/);
  assert.match(bare!, /^unknown: no error trace.*ended from outside.*; exit 1 \(0x00000001\)$/);
  assert.match(av!, /access violation; exit -1073741819 \(0xC0000005\)$/);
  assert.match(ctrlC!, /^ended from outside: Ctrl\+C.*\(0xC000013A\)$/);
  assert.equal(other, 'unknown; exit 42 (0x0000002A)');
});

test('the loop asks Get-CrashRestart after the gate and pauses through its seam', async () => {
  const ps1 = (await readFile(join(SCRIPTS, 'run-daemon.ps1'), 'utf8')).replace(/\r\n/g, '\n');
  const loop = ps1.slice(ps1.indexOf('function Invoke-DaemonLoop {'));
  assert.match(loop, /\$crash = Get-CrashRestart -Code \$code -Lived \$lived -Unhandled \$unhandled -Count \$crashRestarts -Max \$MAX_CRASH_RESTARTS/);
  assert.match(loop, /\$clock = & \$NewLaunchClock/);
  assert.match(loop, /& \$CrashPause \$CRASH_RESTART_PAUSE_S/);
  assert.match(ps1, /^\$NewLaunchClock = \{ \[Diagnostics\.Stopwatch\]::StartNew\(\) \}$/m, 'the real clock is monotonic');
  assert.match(ps1, /^\$CrashPause = \{ param\(\[int\]\$Seconds\) Start-Sleep -Seconds \$Seconds \}$/m, 'the real pause sleeps');
});

test('-176: two bad merges in turn never become the version rolled back to -- it stays the last good one', { skip: !onWindows }, async () => {
  // B and C both die: fast (code 1) and slow (two unhandled 75s past 90 s). Each launch rolls back to $last.
  const body = [
    '$rolled = $false; $last = $null; $after = $false; $streak = 0; $prev = $null; $log = @()',
    "$runs = @(@{c='A';code=75;lived=3000;u=$false}, @{c='B';code=1;lived=30;u=$false}, @{c='A';code=75;lived=3000;u=$false}, @{c='C';code=75;lived=120;u=$true}, @{c='C';code=75;lived=120;u=$true}, @{c='A';code=75;lived=3000;u=$false}, @{c='B';code=1;lived=30;u=$false})",
    'foreach ($r in $runs) {',
    '  if ($r.u -and $r.c -eq $prev) { $streak++ } elseif ($r.u) { $streak = 1 } else { $streak = 0 }; $prev = $r.c',
    '  $g = Get-HealthGate -Code $r.code -Lived $r.lived -Unhandled $r.u -AfterRestart $after -RolledBack $rolled -LastGood ([string]$last) -Current $r.c -UnhealthyStreak $streak',
    '  $rolled = $g.RolledBack; if ($g.Promote) { $last = $r.c }; if ($g.Action -ne \'stop\') { $after = $true }',
    '  $log += "$($r.c):$($g.Action):$last"',
    '}',
    '$log | ConvertTo-Json -Compress',
  ].join('\n');
  assert.deepEqual(await ps(body), ['A:restart:A', 'B:rollback:A', 'A:restart:A', 'C:restart:A', 'C:rollback:A', 'A:restart:A', 'B:rollback:A']);
});
