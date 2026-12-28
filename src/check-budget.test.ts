/**
 * This computer's check budget (scripts/check-budget.ps1), run for real: other
 * PowerShell processes hold and ask for threads in a private pool, the way
 * proofs of several sessions do.
 *
 * What the owner asked for (2026-11-20): checks may take a set share of the
 * computer and never more; as many run as fit; a check that dies gives its
 * share back. And (2026-12-14): one line, no exceptions -- merges first, then
 * strictly by arrival; nothing ever runs without a place.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { availableParallelism, tmpdir } from 'node:os';
import { join } from 'node:path';

const here = join(import.meta.dirname, '..');
const lib = join(here, 'scripts', 'check-budget.ps1');
const cpus = availableParallelism();
/** The share that makes the budget exactly four threads on this computer. */
const pct = Math.ceil(400 / cpus);
// Needs Windows (named mutexes, a job object) and at least four processors to share.
const skip = process.platform !== 'win32' || cpus < 4 || Math.floor((cpus * pct) / 100) !== 4;
let seq = 0;

interface Pool {
  readonly dir: string;
  readonly env: NodeJS.ProcessEnv;
}

async function pool(extra: Record<string, string> = {}): Promise<Pool> {
  const dir = await mkdtemp(join(tmpdir(), 'senka-budget-'));
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    SENKA_CHECK_DIR: dir,
    SENKA_CHECK_POOL: `senka-check-test-${process.pid}-${++seq}`,
    SENKA_CHECK_CONFIG: join(here, 'config', 'check-budget.json'),
    SENKA_CHECK_PERCENT: String(pct),
    // The node that runs this test, for the scenario that burns processor.
    SENKA_TEST_NODE: process.execPath,
    ...extra,
  };
  // Inside a test the library stands aside (a proof started by a test is part of that test).
  for (const k of ['NODE_TEST_CONTEXT', 'VITEST', 'PROOF_TEST_SLOT_HELD', 'SENKA_CHECK_HOLDER', 'PROOF_DEADLINE_UTC', 'SENKA_CHECK_THREADS', 'SENKA_CHECK_WAIT_SEC', 'SENKA_CHECK_HEAD_SEC', 'PROOF_WAIT_FILE', 'CLAUDE_HEAVY_CPU_TOTAL', 'CLAUDE_HEAVY_CAPPED']) delete env[k];
  return { dir, env };
}

async function script(p: Pool, name: string, body: string): Promise<string> {
  const file = join(p.dir, `${name}.ps1`);
  await writeFile(file, `$ErrorActionPreference = 'Stop'\n. '${lib}'\n${body}\n`, 'utf8');
  return file;
}

/** Runs a scenario to its end. */
async function run(p: Pool, name: string, body: string, env: Record<string, string> = {}): Promise<string> {
  return (await runCode(p, name, body, env)).out;
}

async function runCode(p: Pool, name: string, body: string, env: Record<string, string> = {}): Promise<{ out: string; code: number | null }> {
  const file = await script(p, name, body);
  const r = spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', file], { encoding: 'utf8', env: { ...p.env, ...env }, timeout: 180_000 });
  return { out: `${r.stdout}\n${r.stderr}`, code: r.status };
}

/** Waits its turn, says so, and holds until the file `<name>.go` appears (or 90 s pass). */
const waiter = (name: string, threads: number, extra = ''): string => `
$t = Enter-CheckBudget -Threads ${threads} -NoCap -What '${name}' ${extra}
Write-Host "${name} $script:CheckBudgetOutcome"
$until = (Get-Date).AddSeconds(90)
while ($null -ne $t -and (Get-Date) -lt $until -and -not (Test-Path -LiteralPath (Join-Path $env:SENKA_CHECK_DIR '${name}.go'))) { Start-Sleep -Milliseconds 150 }
$null = Exit-CheckBudget $t`;

const go = (p: Pool, name: string): Promise<void> => writeFile(join(p.dir, `${name}.go`), '', 'utf8');
/** Longer than three rounds of the line: whoever could start by now has. */
const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 5_000));

/** Starts a scenario and resolves when it prints `marker`; the process keeps running. */
async function start(p: Pool, name: string, body: string, marker: RegExp): Promise<{ child: ChildProcess; out: () => string; until: (m: RegExp, ms?: number) => Promise<void> }> {
  const file = await script(p, name, body);
  const child = spawn('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', file], { env: p.env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let out = '';
  child.stdout?.on('data', (d: Buffer) => (out += d.toString()));
  child.stderr?.on('data', (d: Buffer) => (out += d.toString()));
  const until = async (m: RegExp, ms = 60_000): Promise<void> => {
    const end = Date.now() + ms;
    while (!m.test(out)) {
      if (Date.now() > end) throw new Error(`"${name}" never printed ${m}; it printed: ${out}`);
      if (child.exitCode !== null && !m.test(out)) throw new Error(`"${name}" ended (exit ${child.exitCode}) without printing ${m}; it printed: ${out}`);
      await new Promise((r) => setTimeout(r, 100));
    }
  };
  await until(marker);
  return { child, out: () => out, until };
}

function kill(child: ChildProcess): void {
  if (child.pid !== undefined) spawnSync('taskkill', ['/T', '/F', '/PID', String(child.pid)], { stdio: 'ignore' });
}

/** Holds `threads` until the file `release` appears in the pool's folder (or 90 s pass). */
const holder = (threads: number, extra = ''): string => `
$t = Enter-CheckBudget -Threads ${threads} -NoCap -What 'holder' ${extra}
Write-Host "HELD $script:CheckBudgetOutcome $($t.Threads)"
$until = (Get-Date).AddSeconds(90)
while ((Get-Date) -lt $until -and -not (Test-Path -LiteralPath (Join-Path $env:SENKA_CHECK_DIR 'release'))) { Start-Sleep -Milliseconds 150 }
$null = Exit-CheckBudget $t
Write-Host 'RELEASED'`;

test('the budget is a share of the processors; a check asks for threads by how many test files it runs', { skip }, async () => {
  const p = await pool();
  try {
    const out = await run(p, 'math', `
$b = Get-CheckBudget
Write-Host "budget=$($b.Threads) of $($b.Logical) at $($b.Percent)%"
$half = Get-CheckBudget 50
Write-Host "half=$($half.Threads)"
Write-Host "sizes=$(Get-CheckThreadsFor 0),$(Get-CheckThreadsFor 15),$(Get-CheckThreadsFor 16),$(Get-CheckThreadsFor 110),$(Get-CheckThreadsFor 111),$(Get-CheckThreadsFor 400)"`);
    assert.match(out, new RegExp(`budget=4 of ${cpus} at ${pct}%`), out);
    assert.match(out, new RegExp(`half=${Math.floor(cpus / 2)}\\b`), out);
    // config/check-budget.json: small to 15 files, medium to 110, large above.
    assert.match(out, /sizes=2,2,4,4,8,8/, out);
  } finally {
    await rm(p.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('a check takes all its threads or none, a smaller one runs beside it, and a killed check gives its threads back', { skip }, async () => {
  const p = await pool();
  let a: ChildProcess | undefined;
  try {
    const h = await start(p, 'a', holder(3), /HELD acquired 3/);
    a = h.child;
    // Three more do not fit beside three of four: no room, and not one thread kept.
    const b = await run(p, 'b', `
$script:napped = 0
function Start-Sleep([int]$Milliseconds) { $script:napped += $Milliseconds; [System.Threading.Thread]::Sleep($Milliseconds) }
$t = Enter-CheckBudget -Threads 3 -NoCap -MaxWaitSec 2
Write-Host "B outcome=$script:CheckBudgetOutcome got=$($null -ne $t) napped=$script:napped"`);
    assert.match(b, /B outcome=timeout got=False/, b);
    assert.match(b, new RegExp(`no room for 3 thread\\(s\\) after \\d+ s -- in use: 3 by pid ${h.child.pid} \\(holder, .+, \\d+ s elapsed\\)\\.`), b);
    // The message carries the measured time, which a busy computer stretches; the naps asked for do not
    // depend on load, and whole 1.5 s naps would add up to 3 s of a 2 s limit.
    assert.ok(Number(/after (\d+) s/.exec(b)?.[1]) >= 2, b);
    assert.ok(Number(/napped=(\d+)/.exec(b)?.[1]) < 2500, b);
    // One does: as many checks run as fit.
    const c = await run(p, 'c', `
$t = Enter-CheckBudget -Threads 1 -NoCap -MaxWaitSec 20
Write-Host "C outcome=$script:CheckBudgetOutcome threads=$($t.Threads) env=$env:SENKA_CHECK_THREADS held=$env:PROOF_TEST_SLOT_HELD"
$null = Exit-CheckBudget $t
Write-Host "C after env=[$env:SENKA_CHECK_THREADS] held=[$env:PROOF_TEST_SLOT_HELD]"`);
    assert.match(c, /C outcome=acquired threads=1 env=1 held=1/, c);
    assert.match(c, /C after env=\[\] held=\[\]/, c);
    // The holder is killed, not released: Windows hands its threads back.
    kill(h.child);
    const d = await run(p, 'd', `
$t = Enter-CheckBudget -Threads 0 -NoCap -MaxWaitSec 30
Write-Host "D outcome=$script:CheckBudgetOutcome threads=$($t.Threads)"
$null = Exit-CheckBudget $t`);
    assert.match(d, /D outcome=acquired threads=4/, d);
    // Every take is on the record, with how long it waited.
    const events = (await readFile(join(p.dir, 'events.jsonl'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as { kind: string; threads: number });
    assert.deepEqual(events.map((e) => `${e.kind}:${e.threads}`), ['timeout:3', 'check:1', 'check:4']);
  } finally {
    if (a !== undefined) kill(a);
    await rm(p.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('one line: a merge goes before checks already waiting, nothing behind it starts while it waits, and then the order is kept', { skip }, async () => {
  const p = await pool();
  const started: ChildProcess[] = [];
  const WAITS = /waiting for \d of 4 thread\(s\)/;
  try {
    const a = await start(p, 'a', holder(3), /HELD acquired 3/);
    started.push(a.child);
    const big = await start(p, 'big', waiter('BIG', 4), WAITS);
    started.push(big.child);
    // One thread is free and a small check would fit, but it does not pass the big one ahead of it.
    const small = await start(p, 'small', waiter('SMALL', 1), WAITS);
    started.push(small.child);
    assert.match(small.out(), /behind pid \d+ \(wants 4, waiting \d+ s\)/, small.out());
    // Two merges arrive last; the second fits, the first does not.
    const m1 = await start(p, 'm1', waiter('M1', 4, '-Merge'), WAITS);
    started.push(m1.child);
    const m2 = await start(p, 'm2', waiter('M2', 1, '-Merge'), WAITS);
    started.push(m2.child);
    assert.match(m2.out(), /behind pid \d+ \(wants 4, waiting \d+ s, a merge\)/, m2.out());
    const all = { BIG: big, SMALL: small, M1: m1, M2: m2 };
    const running = (): string => Object.entries(all).filter(([n, x]) => x.out().includes(`${n} acquired`)).map(([n]) => n).join(',');
    await settle();
    assert.equal(running(), '', 'while the merge waits for room nothing behind it starts');
    assert.doesNotMatch(a.out(), /RELEASED/, 'and the check that was running is left alone');

    await writeFile(join(p.dir, 'release'), '', 'utf8');
    await m1.until(/M1 acquired/);
    await settle();
    assert.equal(running(), 'M1', 'the merge that came first starts first, though two checks were there before it');
    await go(p, 'M1');
    await m2.until(/M2 acquired/);
    // Three threads are free beside M2: the small check fits, the big one ahead of it does not.
    await settle();
    assert.equal(running(), 'M1,M2');
    await go(p, 'M2');
    await big.until(/BIG acquired/);
    await settle();
    assert.doesNotMatch(small.out(), /SMALL acquired/, 'order of arrival among ordinary checks');
    await go(p, 'BIG');
    await small.until(/SMALL acquired/);
    await go(p, 'SMALL');
  } finally {
    for (const c of started) kill(c);
    await rm(p.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('holder names require a verified start time; inaccessible services and reused PIDs are omitted', { skip }, async () => {
  const p = await pool();
  const proof = await runCode(p, 'holder-notes', `
$held = Join-Path $env:SENKA_CHECK_DIR 'test-holders'
[void][IO.Directory]::CreateDirectory($held)
$now = [DateTime]::UtcNow
function Get-Process {
    [CmdletBinding()]
    param([int]$Id)
    switch ($Id) {
        101 { [pscustomobject]@{ StartTime = $now.AddMinutes(-10) } }
        102 { [pscustomobject]@{ StartTime = $null } }
        103 { [pscustomobject]@{ StartTime = $now.AddMinutes(-1) } }
    }
}
foreach ($id in 101,102,103) {
    $note = @{ pid = $id; threads = 3; since = $now.AddMinutes(-5).ToString('o'); what = "check-$id" }
    [IO.File]::WriteAllText((Join-Path $held "$id.json"), ($note | ConvertTo-Json -Compress))
}
[IO.File]::WriteAllText((Join-Path $env:SENKA_CHECK_DIR 'events.jsonl'), '{"kind":"check","what":"check-101","threads":3,"wall":420}')
Write-Host "HOLDERS $((Get-CheckHolders $held) -join '; ')"
`);
  assert.equal(proof.code, 0, proof.out);
  assert.match(proof.out, /3 by pid 101 \(check-101, about 420 s based on last run, 30\d s elapsed\)/);
  assert.match(proof.out, /unverified record for pid 102: process start time unavailable/);
  assert.match(proof.out, /1 holder record\(s\) could not be verified/);
  assert.doesNotMatch(proof.out, /check-10[23]/);
});

test('a merge that stays first in line without room leaves, naming who holds it, and the line goes on', { skip }, async () => {
  const p = await pool();
  const started: ChildProcess[] = [];
  try {
    const a = await start(p, 'a', holder(3), /HELD acquired 3/);
    started.push(a.child);
    // The note of a check long gone, under a pid that another process has now: it holds nothing.
    await writeFile(join(p.dir, String(p.env['SENKA_CHECK_POOL']), 'holders', `${process.pid}.json`), JSON.stringify({ pid: process.pid, threads: 4, since: '2020-01-01T00:00:00Z', what: 'long gone' }), 'utf8');
    const merge = await start({ ...p, env: { ...p.env, SENKA_CHECK_HEAD_SEC: '8' } }, 'merge', waiter('MERGE', 4, '-Merge'), /waiting for 4 of 4/);
    started.push(merge.child);
    // Behind it longer than that clock allows the first: its place is kept.
    const next = await start({ ...p, env: { ...p.env, SENKA_CHECK_HEAD_SEC: '8' } }, 'next', waiter('NEXT', 1), /waiting for 1 of 4/);
    started.push(next.child);
    await merge.until(/MERGE timeout/);
    assert.match(merge.out(), new RegExp(`no room for 4 thread\\(s\\) after \\d+ s \\(\\d+ s of it first in line\\) -- in use: 3 by pid ${a.child.pid} \\(holder, .+, \\d+ s elapsed\\)\\.`), merge.out());
    await next.until(/NEXT acquired/);
    await go(p, 'NEXT');
    const events = (await readFile(join(p.dir, 'events.jsonl'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
    assert.ok(events.some((e) => e['kind'] === 'timeout' && e['merge'] === true && e['stuck'] === true && String(e['why']).includes(String(a.child.pid))), JSON.stringify(events));
    assert.ok(!events.some((e) => e['kind'] === 'over-budget'), 'nothing ran outside the line');
  } finally {
    for (const c of started) kill(c);
    await rm(p.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('the time in line is written down for whoever limits the check, and moves its deadline', { skip }, async () => {
  const p = await pool();
  const started: ChildProcess[] = [];
  try {
    const a = await start(p, 'a', holder(4), /HELD acquired 4/);
    started.push(a.child);
    const file = join(p.dir, 'waited');
    // Seconds waited earlier in the same limited run are added to, not replaced.
    await writeFile(file, '100', 'utf8');
    const deadline = new Date(Date.now() + 60_000).toISOString();
    const w = await start({ ...p, env: { ...p.env, PROOF_WAIT_FILE: file, PROOF_DEADLINE_UTC: deadline } }, 'w', `
$t = Enter-CheckBudget -Threads 2 -NoCap
Write-Host "W $script:CheckBudgetOutcome deadline=$env:PROOF_DEADLINE_UTC inner=[$env:PROOF_WAIT_FILE]"
$null = Exit-CheckBudget $t
Write-Host "W after=[$env:PROOF_WAIT_FILE]"`, /waiting for 2 of 4/);
    started.push(w.child);
    // 60 s are less than the 480 s a suite needs: a deadline that did not move would end the wait at once.
    await settle();
    await writeFile(join(p.dir, 'release'), '', 'utf8');
    await w.until(/W after=/);
    const waited = Number(await readFile(file, 'utf8')) - 100;
    assert.ok(waited >= 4 && waited < 90, `waited ${waited} s`);
    const moved = Date.parse(/deadline=(\S+)/.exec(w.out())?.[1] ?? '') - Date.parse(deadline);
    assert.equal(Math.round(moved / 1000), waited, w.out());
    assert.match(w.out(), /W acquired .* inner=\[\]/, 'what runs inside the check does not write there');
    assert.ok(w.out().includes(`W after=[${file}]`), w.out());
  } finally {
    for (const c of started) kill(c);
    await rm(p.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('the holder runs under a hard cap of its share: six busy threads get the two it holds', { skip }, async () => {
  const p = await pool();
  try {
    const burn = join(p.dir, 'burn.cjs');
    await writeFile(burn, "const { Worker, isMainThread } = require('node:worker_threads');\nif (isMainThread) { for (let i = 0; i < 6; i++) new Worker(__filename); } else { const end = Date.now() + 5000; while (Date.now() < end) { /* spin */ } }\n", 'utf8');
    const proof = await runCode(p, 'cap', `
$t = Enter-CheckBudget -Threads 2 -What 'burn'
Write-Host "CAP [$($t.Cap)] env=$env:SENKA_CHECK_THREADS"
try {
    $timer = [Diagnostics.Stopwatch]::StartNew()
    $before = [SenkaCheckJob]::CpuSeconds()
    & $env:SENKA_TEST_NODE '${burn}'
    if ($LASTEXITCODE -ne 0) { throw "CPU workload exited with $LASTEXITCODE" }
    $after = [SenkaCheckJob]::CpuSeconds()
    if ($before -lt 0 -or $after -lt 0) { throw 'CPU accounting unavailable' }
    $avg = ($after - $before) / $timer.Elapsed.TotalSeconds
    Write-Host ('USED avg=' + $avg.ToString('F8', [Globalization.CultureInfo]::InvariantCulture))
} finally {
    $null = Exit-CheckBudget $t
}`);
    assert.equal(proof.code, 0, proof.out);
    assert.match(proof.out, /CAP \[hard cap [\d.,]+%\] env=2/, proof.out);
    const avg = Number(/USED avg=([\d.]+)/.exec(proof.out)?.[1]);
    // Use the measured average before it is rounded for display, keeping the cap assertion.
    assert.ok(avg > 0 && avg <= 2.6, `six spinning threads used ${avg} processor threads on average under a cap of 2: ${proof.out}`);
  } finally {
    await rm(p.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('the installer puts the proofs that load test-slot.ps1 into the same budget, keeps the old file, and can put it back', { skip }, async () => {
  const p = await pool();
  try {
    const bin = join(p.dir, 'bin');
    const old = "function Enter-TestSlot { 'OLD LIBRARY' }\r\nfunction Exit-TestSlot($Slot) { }\r\n";
    await mkdir(bin);
    await writeFile(join(bin, 'test-slot.ps1'), old, 'utf8');
    const install = (...extra: string[]) => {
      const r = spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(here, 'scripts', 'install-check-budget.ps1'), '-BinDir', bin, ...extra], { encoding: 'utf8', env: p.env, timeout: 120_000 });
      return { code: r.status, out: `${r.stdout}\n${r.stderr}` };
    };
    // Before the library is shipped to the checkout it points at: in place, and nothing changes.
    const early = install('-Source', join(p.dir, 'not-shipped-yet'));
    assert.equal(early.code, 0, early.out);
    assert.match(early.out, /proofs still use the old two slots/, early.out);
    const stillOld = await run(p, 'before-ship', `
. '${join(bin, 'test-slot.ps1')}'
Write-Host "BEFORE $(Enter-TestSlot)"`);
    assert.match(stillOld, /BEFORE OLD LIBRARY/, stillOld);

    const first = install('-Source', here);
    assert.equal(first.code, 0, first.out);
    assert.match(first.out, /every proof on this computer now uses the check budget -- 4 of/, first.out);
    // Twice: the kept old file must still be the old file, not the pointer.
    assert.equal(install('-Source', here).code, 0);
    assert.equal(await readFile(join(bin, 'test-slot.legacy.ps1'), 'utf8'), old);
    // Nothing is copied: the library every proof loads is the checkout's own.
    await assert.rejects(readFile(join(bin, 'check-budget.ps1'), 'utf8'));
    // A proof that loads the old path gets the budget, with its old names.
    const out = await run(p, 'through-pointer', `
. '${join(bin, 'test-slot.ps1')}'
$s = Enter-TestSlot
Write-Host "POINTER outcome=$script:TestSlotOutcome threads=$($s.Threads) name=$($s.What)"
Exit-TestSlot $s`);
    assert.match(out, /POINTER outcome=acquired threads=4 name=local check via .+ \(whole budget\)/, out);
    const undo = install('-Uninstall');
    assert.equal(undo.code, 0, undo.out);
    assert.equal(await readFile(join(bin, 'test-slot.ps1'), 'utf8'), old);
  } finally {
    await rm(p.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('the older names every other proof calls take the whole budget, and without a place they end the caller instead of letting it run', { skip }, async () => {
  const p = await pool();
  let a: ChildProcess | undefined;
  try {
    const h = await start(p, 'a', holder(1), /HELD acquired 1/);
    a = h.child;
    const busy = await runCode(p, 'slot-busy', `
try {
    $s = Enter-TestSlot
    Write-Host 'RAN WITHOUT A PLACE'
} catch { Write-Host 'CAUGHT' } finally { Write-Host 'FINALLY' }`, { PROOF_TEST_SLOT_WAIT_SEC: '2' });
    assert.equal(busy.code, 75, busy.out);
    assert.match(busy.out, /NO PLACE -- no room for 4 thread\(s\)[\s\S]*FINALLY/, busy.out);
    assert.doesNotMatch(busy.out, /RAN WITHOUT A PLACE|CAUGHT/, busy.out);
    // A merge whose killer does not count the waiting apart: the same, never a run outside the line.
    const merge = await runCode(p, 'slot-merge', `
$s = Enter-TestSlot
Write-Host 'RAN WITHOUT A PLACE'`, { PROOF_DEADLINE_UTC: new Date(Date.now() + 10_000).toISOString() });
    assert.equal(merge.code, 75, merge.out);
    assert.doesNotMatch(merge.out, /RAN WITHOUT A PLACE/, merge.out);
    // A short wait of the caller's own is a question: it gets the answer and goes on.
    const probe = await runCode(p, 'slot-probe', `
$s = Enter-TestSlot -MaxWaitSec 2
Write-Host "PROBE outcome=$script:TestSlotOutcome got=$($null -ne $s)"`);
    assert.equal(probe.code, 0, probe.out);
    assert.match(probe.out, /PROBE outcome=timeout got=False/, probe.out);
    assert.doesNotMatch(await readFile(join(p.dir, 'events.jsonl'), 'utf8'), /over-budget/);
    kill(h.child);
    const free = await run(p, 'slot-free', `
$s = Enter-TestSlot
Write-Host "SLOT outcome=$script:TestSlotOutcome threads=$($s.Threads) heavy=[$env:CLAUDE_HEAVY_CPU_TOTAL] cap=[$($s.Cap)]"
Exit-TestSlot $s
Write-Host "AFTER heavy=[$env:CLAUDE_HEAVY_CPU_TOTAL] held=[$env:PROOF_TEST_SLOT_HELD]"`);
    // The whole budget, and the caller's own cap (heavy-cap.ps1) is told the budget's share.
    assert.match(free, new RegExp(`SLOT outcome=acquired threads=4 heavy=\\[${pct}\\] cap=\\[no cap of its own\\]`), free);
    assert.match(free, /AFTER heavy=\[\] held=\[\]/, free);
    // Inside a holder (a proof's own tests run proofs) nothing is taken twice.
    const nested = await run(p, 'nested', `
$t = Enter-CheckBudget -Threads 2
Write-Host "NESTED outcome=$script:CheckBudgetOutcome got=$($null -ne $t)"`, { PROOF_TEST_SLOT_HELD: '1' });
    assert.match(nested, /NESTED outcome=skipped got=False/, nested);
    // ...while that holder is there. A process that outlived the check which started it takes its own place.
    const gone = spawnSync(process.execPath, ['-e', '0']).pid;
    const orphan = await run(p, 'orphan', `
$t = Enter-CheckBudget -Threads 2 -NoCap
Write-Host "ORPHAN outcome=$script:CheckBudgetOutcome threads=$($t.Threads) holder=$env:SENKA_CHECK_HOLDER"
$null = Exit-CheckBudget $t
Write-Host "ORPHAN after held=[$env:PROOF_TEST_SLOT_HELD] holder=[$env:SENKA_CHECK_HOLDER]"`, { PROOF_TEST_SLOT_HELD: '1', SENKA_CHECK_HOLDER: String(gone) });
    assert.match(orphan, new RegExp(`the check that started this process \\(pid ${gone}\\) has ended`), orphan);
    assert.match(orphan, /ORPHAN outcome=acquired threads=2 holder=\d+/, orphan);
    assert.match(orphan, /ORPHAN after held=\[\] holder=\[\]/, orphan);
  } finally {
    if (a !== undefined) kill(a);
    await rm(p.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
