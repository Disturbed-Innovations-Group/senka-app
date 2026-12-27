/**
 * The sized check (scripts/check.mjs): what a check costs, where its files
 * run, and what a part run on the second computer proves.
 *
 * The rule the split must hold (owner, 2026-11-20): green only when every
 * file really ran somewhere and passed -- anything that did not come back
 * clean and complete is run again on this computer.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
// @ts-expect-error -- a plain .mjs script, no type declarations
import { decodeList, encodeList, estimate, judgeRemote, learn, normalizeFiles, noteWorker, offerPart, parseArgs, pickWorker, pickWorkers, planShare, readConfig, remoteScript, runOnServer, serverPlaces, threadsFor } from '../scripts/check.mjs';

const here = join(import.meta.dirname, '..');
const SIZES = [{ name: 'small', maxFiles: 15, threads: 2 }, { name: 'medium', maxFiles: 110, threads: 4 }, { name: 'large', threads: 8 }];

test('a check asks for threads by its size, the same sizes the budget library reads', async () => {
  const cfg = JSON.parse(await readFile(join(here, 'config', 'check-budget.json'), 'utf8')) as { sizes: unknown; mainCpuPercent: number; workerCpuPercent: number };
  // The owner's decisions (2026-11-20): half of the main computer, three quarters of the second.
  assert.equal(cfg.mainCpuPercent, 50);
  assert.equal(cfg.workerCpuPercent, 75);
  assert.deepEqual(cfg.sizes, SIZES);
  assert.deepEqual([1, 15, 16, 110, 111, 476].map((n) => threadsFor(n, cfg.sizes)), [2, 2, 4, 4, 8, 8]);
  assert.equal(threadsFor(5, undefined), null, 'no readable sizes: the whole budget');
});

test('the estimate is what the files took before over the threads, never shorter than the longest file', () => {
  const known = { 'src/a.test.ts': { ms: 10_000, n: 3 }, 'src/b.test.ts': { ms: 2000, n: 1 } };
  // Two timed files and one never timed (the default, 24 s): 36 s of work, one thread.
  assert.deepEqual(estimate(['src/a.test.ts', 'src/b.test.ts', 'src/new.test.ts'], known, 24_000, 1), { ms: 36_000, timed: 2 });
  // Three threads: 12 s of work each -- but the untimed file alone takes 24.
  assert.equal(estimate(['src/a.test.ts', 'src/b.test.ts', 'src/new.test.ts'], known, 24_000, 3).ms, 24_000);
  // Many threads do not make one long file shorter.
  assert.equal(estimate(['src/a.test.ts', 'src/b.test.ts'], known, 24_000, 8).ms, 10_000);
  assert.deepEqual(estimate(['src/x.test.ts'], undefined, 3000, 4), { ms: 3000, timed: 0 });
});

test('what a run took is eased into what was known, per platform; a red file teaches nothing', () => {
  const store = { win32: { 'src/a.test.ts': { ms: 10_000, n: 2 } } };
  learn(store, 'win32', { files: { 'src/a.test.ts': { ms: 20_000, pass: 3, fail: 0 }, 'src/b.test.ts': { ms: 500, pass: 1, fail: 0 }, 'src/red.test.ts': { ms: 90_000, pass: 0, fail: 1 }, 'src/zero.test.ts': { ms: 0, pass: 1, fail: 0 } } });
  assert.deepEqual(store.win32, { 'src/a.test.ts': { ms: 14_000, n: 3 }, 'src/b.test.ts': { ms: 500, n: 1 } });
  learn(store, 'linux', { files: { 'src/a.test.ts': { ms: 900, pass: 3, fail: 0 } } });
  assert.deepEqual((store as Record<string, unknown>)['linux'], { 'src/a.test.ts': { ms: 900, n: 1 } });
});

test('the split sends a file where the whole check ends sooner; files that need this computer stay', () => {
  const files = Array.from({ length: 40 }, (_, i) => `src/t${String(i).padStart(2, '0')}.test.ts`);
  const pinned = new Set(['src/t00.test.ts', 'src/t01.test.ts']);
  const local = { threads: 4, ms: () => 24_000 };
  const remote = { threads: 12, ms: () => 3000, startMs: 30_000 };
  const plan = planShare(files, { pinned, local, remote, minFiles: 8 });
  // Both sides end at about the same time, and that is far sooner than all 40 here (240 s).
  const here = (plan.local.length * 24_000) / 4;
  const there = 30_000 + (plan.remote.length * 3000) / 12;
  assert.equal(plan.local.length + plan.remote.length, 40);
  assert.ok(plan.local.includes('src/t00.test.ts') && plan.local.includes('src/t01.test.ts'), 'pinned files stay');
  assert.ok(plan.remote.length >= 30, `most of the work goes to the faster side: ${plan.remote.length}`);
  assert.ok(Math.max(here, there) <= 60_000, `the check ends in ${Math.max(here, there)} ms`);
  // The original order is kept on both sides.
  assert.deepEqual(plan.local, files.filter((f: string) => plan.local.includes(f)));
  // No second computer, or too few files that may move: everything here.
  assert.deepEqual(planShare(files, { pinned, local, remote: null, minFiles: 8 }), { local: files, remote: [] });
  assert.deepEqual(planShare(files.slice(0, 9), { pinned, local, remote, minFiles: 8 }), { local: files.slice(0, 9), remote: [] });
  // A slow second computer gets nothing rather than a token share.
  assert.deepEqual(planShare(files, { pinned, local, remote: { threads: 1, ms: () => 600_000, startMs: 30_000 }, minFiles: 8 }).remote, []);
});

test('a part run on the second computer counts only for files that came back clean and complete', () => {
  const sent = ['src/a.test.ts', 'src/b.test.ts', 'src/c.test.ts', 'src/d.test.ts', 'src/e.test.ts'];
  const record = {
    files: {
      'src/a.test.ts': { ms: 900, pass: 4, fail: 0, skips: [] },
      'src/b.test.ts': { ms: 800, pass: 2, fail: 1, skips: [] },
      // Ran no test there; skipped one that the allowed list does not name.
      'src/c.test.ts': { ms: 5, pass: 0, fail: 0, skips: [] },
      'src/d.test.ts': { ms: 700, pass: 3, fail: 0, skips: ['needs Windows'] },
      // src/e.test.ts never came back.
    },
  };
  assert.deepEqual(judgeRemote(sent, record, 1, []), {
    passed: ['src/a.test.ts'],
    failed: ['src/b.test.ts'],
    again: [
      { file: 'src/c.test.ts', why: 'it ran no test there' },
      { file: 'src/d.test.ts', why: 'a test skipped itself there' },
      { file: 'src/e.test.ts', why: 'no result came back for it' },
    ],
  });
  // A skip the repository allows on Linux is not a reason to run the file twice.
  assert.deepEqual(judgeRemote(['src/d.test.ts'], record, 0, ['src/d.test.ts :: needs Windows']).passed, ['src/d.test.ts']);
  // A red run that names no red file (a crash, a kill): nothing from it counts.
  const crashed = judgeRemote(['src/a.test.ts'], record, 137, []);
  assert.deepEqual([crashed.passed, crashed.failed, crashed.again.map((a: { file: string }) => a.file)], [[], [], ['src/a.test.ts']]);
  // No record at all: everything again. A broken entry is no result, never a crash.
  assert.equal(judgeRemote(sent, null, 0, []).again.length, 5);
  assert.deepEqual(judgeRemote(['src/a.test.ts'], { files: { 'src/a.test.ts': null } }, 0, []).again, [{ file: 'src/a.test.ts', why: 'no result came back for it' }]);
});

test('the second computer is told its own share, and the file list survives the trip', () => {
  const files = Array.from({ length: 240 }, (_, i) => `src/some-module-${i}.test.ts`);
  const b64 = encodeList(files);
  assert.deepEqual(decodeList(b64), files);
  const script = remoteScript(75, b64);
  // 75% of ITS processors, as a hard limit (taskset) and as the number of tests at a time.
  assert.match(script, /t=\$\(\( n \* 75 \/ 100 \)\)/);
  assert.match(script, /taskset -c 0-\$\(\(t-1\)\)/);
  assert.match(script, /node scripts\/check\.mjs --worker --threads "\$t" --files-gz '/);
  // The Node the repository asks for, where the merge queue's judge keeps it -- used, never installed from here.
  assert.match(script, /engines\|\|\{\}\)\.node/);
  assert.match(script, /for d in "\/data\/tools\/node\$want" "\/tmp\/node\$want"/);
  assert.match(script, /CHECK-NO-NODE Node \$want is not on this computer .*exit 75/);
  assert.doesNotMatch(script, /curl|wget|nodejs\.org|npm i|apt/, 'nothing is downloaded or installed on the other computer');
  // As a request header (base64 again) it stays far under the worker's 16 KB limit.
  assert.ok(Buffer.from(script, 'utf8').toString('base64').length < 8000, `the command is ${Buffer.from(script).toString('base64').length} characters`);
  assert.throws(() => remoteScript(75, "x'; rm -rf / #"), /not base64/);
  assert.match(remoteScript(900, b64), /n \* 100 \/ 100/, 'never more than the whole computer');
});

test('only a computer the owner enabled for checks gets work', () => {
  const second = { name: 'SecondUnit', ssh: 'korisnik@100.64.0.20', enabled: true, cpuPercent: 75, roles: ['checks'] };
  assert.equal(pickWorker({}), null);
  assert.equal(pickWorker({ workers: [{ ...second, enabled: false }] }), null);
  assert.equal(pickWorker({ workers: [{ ...second, roles: ['windows-tests'] }] }), null);
  assert.equal(pickWorker({ workers: [{ ...second, ssh: '' }] }), null);
  assert.deepEqual(pickWorker({ workers: [{ ...second, enabled: false }, second] }), second);
});

test('the call: a list file or names, never an unknown option; the settings on the computer override the defaults', async () => {
  assert.deepEqual(parseArgs(['src/a.test.ts', '--list', 'x.txt', '--estimate', '--threads', '4']), { files: ['src/a.test.ts'], list: 'x.txt', all: false, estimate: true, worker: false, threads: 4, filesGz: null });
  assert.equal(parseArgs(['--all']).all, true, 'the whole suite, for a session\'s own full proof');
  assert.deepEqual(parseArgs(['--bogus']), { error: 'unknown option --bogus' });
  assert.ok('error' in parseArgs(['--worker']), 'a worker call names its threads and its list');
  assert.deepEqual(normalizeFiles(['src\\a.test.ts', './src/b.test.ts', '"src/a.test.ts"', '', join(here, 'src', 'c.test.ts')], here), ['src/a.test.ts', 'src/b.test.ts', 'src/c.test.ts']);
  const dir = await mkdtemp(join(tmpdir(), 'senka-check-cfg-'));
  try {
    const env = { SENKA_CHECK_DIR: dir };
    assert.equal(readConfig(here, env).mainCpuPercent, 50);
    await writeFile(join(dir, 'settings.json'), JSON.stringify({ mainCpuPercent: 40, workers: [{ name: 'x', ssh: 'u@h', enabled: true }] }), 'utf8');
    const cfg = readConfig(here, env);
    assert.equal(cfg.mainCpuPercent, 40);
    assert.equal(cfg.workerCpuPercent, 75, 'a key the owner did not set keeps its default');
    assert.equal(cfg.workers.length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the reporter records every file: how long it took, what passed, failed and skipped', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-check-rep-'));
  try {
    await writeFile(join(dir, 'a.test.mjs'), "import { test } from 'node:test';\ntest('a1', async () => { await new Promise((r) => setTimeout(r, 120)); });\ntest('a2', { skip: 'not here' }, () => {});\ntest('a3', { todo: true }, () => { throw new Error('expected'); });\n", 'utf8');
    await writeFile(join(dir, 'b.test.mjs'), "import { test } from 'node:test';\ntest('b1', () => { throw new Error('red on purpose'); });\n", 'utf8');
    const record = join(dir, 'record.json');
    const env: NodeJS.ProcessEnv = { ...process.env, SENKA_CHECK_RECORD_FILE: record };
    // Inherited, it makes node --test skip every file.
    delete env['NODE_TEST_CONTEXT'];
    const r = spawnSync(process.execPath, ['--test', `--test-reporter=${pathToFileURL(join(here, 'scripts', 'check-reporter.mjs')).href}`, '--test-reporter-destination=stdout', 'a.test.mjs', 'b.test.mjs'], { cwd: dir, env, encoding: 'utf8', timeout: 120_000 });
    assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
    const got = JSON.parse(await readFile(record, 'utf8')) as { files: Record<string, { ms: number; pass: number; fail: number; skips: string[] }> };
    assert.deepEqual(Object.keys(got.files).sort(), ['a.test.mjs', 'b.test.mjs']);
    const a = got.files['a.test.mjs'];
    assert.ok(a !== undefined && a.ms >= 120 && a.fail === 0 && a.pass === 2, JSON.stringify(a));
    assert.deepEqual(a?.skips, ['a2']);
    const b = got.files['b.test.mjs'];
    assert.ok(b !== undefined && b.fail >= 1 && b.ms > 0, JSON.stringify(b));
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('the second PC first, then the server, then the Linux box; a turned-off one is never picked', () => {
  const pc = { id: 'nSECOND', ssh: 'korisnik@100.64.0.20', enabled: true, roles: ['checks'] };
  const server = { id: 'server:ovh-heavy', kind: 'server', ssh: 'ovh-heavy', enabled: true, roles: ['session-checks'], ports: [8080, 8082] };
  const box = { id: 'linux-box', kind: 'linux-box', ssh: 'local', enabled: true, roles: ['checks'] };
  assert.equal(pickWorker({ workers: [box, server, pc] }), pc);
  assert.equal(pickWorker({ workers: [box, server, { ...pc, enabled: false }] }), server);
  assert.equal(pickWorker({ workers: [box, { ...server, enabled: false }, { ...pc, enabled: false }] }), box);
});

test('a computer that refuses its part is recorded and the next one is asked; this computer only after all of them', async () => {
  const pc = { id: 'nSECOND', label: 'Second', ssh: 'korisnik@100.64.0.20', enabled: true, roles: ['checks'] };
  const server = { id: 'server:ovh-heavy', kind: 'server', label: 'Server', ssh: 'ovh-heavy', enabled: true, roles: ['session-checks'] };
  const workers = pickWorkers({ workers: [server, pc] });
  assert.deepEqual(workers, [pc, server]);
  const dir = await mkdtemp(join(tmpdir(), 'senka-offer-'));
  try {
    const note = (w: object, r: object) => noteWorker(w, r, 12, { SENKA_CHECK_DIR: dir });
    const broken = { ok: false as const, why: 'the worker stopped at "receive": bundle rejected' };
    const took = await offerPart(workers, async (w: unknown) => (w === pc ? broken : { ok: true, ms: 5, lines: [], exit: 0 }), note, Date.now() + 600_000);
    assert.equal(took.ok, true);
    assert.equal(took.worker, server);
    const none = await offerPart(workers, async (w: unknown) => { if (w === pc) throw new Error('boom'); return { ok: false, why: 'busy with another job for 60 s' }; }, note, Date.now() + 600_000);
    assert.equal(none.ok, false);
    assert.match(none.why, /Second: the client failed: boom; Server: busy/);
    // Out of time: nobody is asked, and that is not held against them.
    assert.equal((await offerPart(workers, async () => assert.fail('asked without time'), () => assert.fail('noted'), Date.now() + 30_000)).ok, false);
    const lines = (await readFile(join(dir, 'events.jsonl'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
    assert.deepEqual(lines.map((l) => [l['kind'], l['worker'], l['ok'], l['busy']]), [
      ['worker', 'nSECOND', false, false],
      ['worker', 'server:ovh-heavy', true, undefined],
      ['worker', 'nSECOND', false, false],
      ['worker', 'server:ovh-heavy', false, true],
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the server: 2 places, each with its own half of the 50% on its own processors', () => {
  const places = serverPlaces({ ports: [8080, 8082], machines: ['ovh-heavy', 'ovh-heavy-2'], maxChecks: 2, cpuPercent: 50 });
  assert.deepEqual(places, [
    { port: 8080, slot: 0, pct: 25, machine: 'ovh-heavy' },
    { port: 8082, slot: 1, pct: 25, machine: 'ovh-heavy-2' },
  ]);
  assert.equal(serverPlaces({ ports: [8080, 8082], maxChecks: 9, cpuPercent: 50 }).length, 2, 'never more places than workers');
  assert.equal(serverPlaces({ ports: [8080, 8082], maxChecks: 1, cpuPercent: 50 })[0]?.pct, 50);
  const b64 = encodeList(['src/a.test.ts']);
  // 16 processors at 25% = 4 each: place 0 on 0-3, place 1 on 4-7 -- together 8 of 16, never more.
  assert.match(remoteScript(25, b64, 0), /taskset -c 0-\$\(\(t-1\)\)/);
  assert.match(remoteScript(25, b64, 1), /taskset -c \$\(\(t\*1\)\)-\$\(\(t\*1\+t-1\)\)/);
});

test('a third check waits while both places on the server are taken, then takes the first that frees', async () => {
  const places = serverPlaces({ ports: [8080, 8082], machines: ['ovh-heavy', 'ovh-heavy-2'], maxChecks: 2, cpuPercent: 50 });
  const tried: number[] = [];
  let pauses = 0;
  const run = async (o: { port: number; commandB64: string }) => {
    tried.push(o.port);
    // Both taken for the first two rounds; then the second place frees.
    if (pauses < 2 || o.port === 8080) return { ok: false as const, why: 'busy with another job for 0 s' };
    assert.match(Buffer.from(o.commandB64, 'base64').toString('utf8'), /t=\$\(\( n \* 25 \/ 100 \)\)/);
    return { ok: true as const, exit: 0, lines: [], machine: 'ovh-heavy-2', ms: 1, verdict: {} };
  };
  const base = { root: '.', ssh: 'ovh-heavy', port: 8080, machine: '', commandB64: '', timeoutSec: 60, waitBusySec: 60 };
  const r = await runOnServer(base, places, encodeList(['src/a.test.ts']), run, async () => { pauses++; });
  assert.equal(r.ok, true);
  assert.equal(pauses, 2, 'it waited, it did not run outside the limit');
  assert.deepEqual(tried, [8080, 8082, 8080, 8082, 8080, 8082]);
  // Still taken after its wait: no verdict, that part runs on this computer.
  const late = await runOnServer({ ...base, waitBusySec: 0 }, places, encodeList(['src/a.test.ts']), async () => ({ ok: false as const, why: 'took another job first (busy)' }), async () => {});
  assert.equal(late.ok, false);
  // A failure that is not "busy" ends the wait at once.
  const down = await runOnServer(base, places, encodeList(['src/a.test.ts']), async () => ({ ok: false as const, why: 'ovh-heavy did not answer (ssh exit 255)' }), async () => assert.fail('must not wait'));
  assert.match(String((down as { why: string }).why), /ssh exit 255/);
});

test('TODO -667: a busy durations file is tried again; a refused write never leaves its temp file', async () => {
  // @ts-expect-error -- a plain .mjs script, no type declarations
  const { replaceFile } = await import('../scripts/check.mjs') as { replaceFile: (tmp: string, file: string, rename?: (a: string, b: string) => void, pause?: (ms: number) => void) => void };
  const { existsSync, renameSync } = await import('node:fs');
  const dir = await mkdtemp(join(tmpdir(), 'senka-durations-'));
  const file = join(dir, 'durations.json');
  const tmp = `${file}.1.tmp`;
  const busy = (code: string) => Object.assign(new Error(`${code}: operation not permitted, rename`), { code });
  try {
    // Windows says EPERM twice, then lets the rename through: the measurement is kept.
    await writeFile(file, '{"old":1}', 'utf8');
    await writeFile(tmp, '{"new":1}', 'utf8');
    let calls = 0;
    const pauses: number[] = [];
    replaceFile(tmp, file, (a, b) => { if (++calls < 3) throw busy('EPERM'); renameSync(a, b); }, (ms) => void pauses.push(ms));
    assert.equal(await readFile(file, 'utf8'), '{"new":1}');
    assert.deepEqual(pauses, [40, 80]);
    assert.equal(existsSync(tmp), false);

    // Busy to the end: said to the caller, the old file stays, the temp file does not.
    await writeFile(tmp, '{"newer":1}', 'utf8');
    pauses.length = 0;
    assert.throws(() => replaceFile(tmp, file, () => { throw busy('EBUSY'); }, (ms) => void pauses.push(ms)), /EBUSY/);
    assert.equal(pauses.length, 4);
    assert.equal(existsSync(tmp), false);
    assert.equal(await readFile(file, 'utf8'), '{"new":1}');

    // Anything else is not waited on.
    await writeFile(tmp, '{}', 'utf8');
    pauses.length = 0;
    assert.throws(() => replaceFile(tmp, file, () => { throw busy('ENOSPC'); }, (ms) => void pauses.push(ms)), /ENOSPC/);
    assert.equal(pauses.length, 0);
    assert.equal(existsSync(tmp), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
