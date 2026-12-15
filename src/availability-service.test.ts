import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AvailabilityService, cliAvailability, LOGIN_STALE_CAP_MS, LOGIN_SUCCESS_TTL_MS, LOGIN_REFUSAL_TTL_MS } from './availability-service.ts';
import { cliProvider } from './cli-provider.ts';
import { KNOWN_PROVIDERS, ProviderFailure, type ProviderError } from './providers.ts';
import { Router } from './router.ts';
import { Daemon } from './daemon.ts';
import { childScope } from './child-scope.ts';
import { runQuiet } from './cli-provider.ts';
import { killChildTree } from './worker-rpc.ts';

// A check that should ANSWER gets room: under the proof run, spawning the
// stand-in once took past a 2 s bound and a refusal read as "unknown".
// Tests that make the stand-in hang on purpose pass a short bound instead.
async function fixture(checkTimeoutMs = 10_000) {
  const dir = await mkdtemp(join(tmpdir(), 'senka-availability-'));
  const fake = join(dir, 'fake.mjs');
  const mode = join(dir, 'mode');
  const launched = join(dir, 'launched');
  await writeFile(mode, 'ok');
  await writeFile(fake, `
import { readFileSync, appendFileSync } from 'node:fs';
const mode = readFileSync(${JSON.stringify(mode)}, 'utf8');
if (process.argv.includes('login') || process.argv.includes('models')) {
  if (mode === 'hang') setInterval(() => {}, 1000);
  else if (mode === 'refuse') { console.error('Not logged in'); process.exitCode = 1; }
  else console.log(process.argv.includes('models') ? 'gemini-3.1-pro-high' : 'Logged in using ChatGPT');
} else {
  appendFileSync(${JSON.stringify(launched)}, 'step\\n');
  process.stdin.resume();
  process.stdin.on('end', () => {
    console.log(JSON.stringify({type:'item.completed', item:{type:'agent_message', text:JSON.stringify({text:'ran',tool_calls:[]})}}));
  });
}
`);
  const saved = { SENKA_FAKE_CLI_JS: process.env['SENKA_FAKE_CLI_JS'], SENKA_AGY_HOME: process.env['SENKA_AGY_HOME'] };
  process.env['SENKA_FAKE_CLI_JS'] = fake;
  process.env['SENKA_AGY_HOME'] = join(dir, 'home');
  const service = new AvailabilityService({ testCheckFake: true, testCheckTimeoutMs: checkTimeoutMs });
  const cfg = KNOWN_PROVIDERS.find(p => p.id === 'gpt')!;
  const provider = cliProvider(cfg, 'codex', cfg.model, undefined, 10_000, service);
  return { dir, mode, launched, service, provider, async cleanup() {
    await service.close();
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } };
}
const send = (p: ReturnType<typeof cliProvider>) => p.send([{ role: 'user', content: 'hi' }], [], 'test');
async function failure(work: () => Promise<unknown>): Promise<ProviderError> {
  try { await work(); assert.fail('must refuse'); }
  catch (e) { assert.ok(e instanceof ProviderFailure); return e.detail; }
}

test('a timed-out check keeps the prior subscription verdict and the real step RUNS', async () => {
  const f = await fixture(20_000); // it answers once before it hangs: 4 s was too short to start on a busy computer
  try {
    const ready = await f.service.refresh('codex');
    assert.equal(ready.state, 'ready');
    await writeFile(f.mode, 'hang');
    const a = f.service.refresh('codex');
    assert.equal(f.service.refresh('codex'), a, 'single-flight per provider');
    const unknown = await a;
    assert.equal(unknown.state, 'unknown');
    assert.deepEqual(unknown.lastDefinitive, ready.lastDefinitive);
    assert.equal(f.service.check('codex').kind, 'stale');
    assert.equal((await send(f.provider)).text, 'ran');
    assert.match(await readFile(f.launched, 'utf8'), /step/);
    assert.equal(f.service.usable({ ...unknown, lastDefinitive: { ok: true, why: '', at: Date.now() - LOGIN_STALE_CAP_MS } }), false, 'billing cap is strict');
  } finally { await f.cleanup(); }
});

test('a timeout with no verdict refuses the step for 15 seconds, never a billing guess', async () => {
  const f = await fixture(4_000);
  try {
    await writeFile(f.mode, 'hang');
    const unknown = await f.service.refresh('codex');
    assert.equal(unknown.state, 'unknown');
    assert.equal(unknown.lastDefinitive, undefined);
    const d = await failure(() => send(f.provider));
    assert.equal(d.kind, 'transient');
    assert.ok(d.kind === 'transient');
    assert.equal(d.retryAfterMs, 15_000);
    assert.match(d.reason!, /not a verdict/);
    let clock = 1_000_000;
    const router = new Router([f.provider], () => clock);
    await router.run({ system: 'test', task: 'hi', ctx: { workDir: f.dir, scope: [] } });
    assert.equal(router.status()[0]!.until - clock, 15_000);
    clock += 15_001;
    assert.equal(router.eligible([]).length, 1);
    await assert.rejects(readFile(f.launched), /ENOENT/);
  } finally { await f.cleanup(); }
});

test('definitive refusal remains an auth failure with five-minute cooldown', async () => {
  const f = await fixture();
  try {
    await writeFile(f.mode, 'refuse');
    assert.equal((await f.service.refresh('codex')).state, 'unavailable');
    assert.deepEqual(await failure(() => send(f.provider)), { kind: 'auth', cooldownMs: 300_000 });
    const clock = 1_000_000;
    const router = new Router([f.provider], () => clock);
    await router.run({ system: 'test', task: 'hi', ctx: { workDir: f.dir, scope: [] } });
    assert.equal(router.status()[0]!.until - clock, 300_000);
    await assert.rejects(readFile(f.launched), /ENOENT/);
  } finally { await f.cleanup(); }
});

test('agy never launches when worker preparation fails', async () => {
  const f = await fixture();
  try {
    // Fake checks can pass, but no fake or real step may bypass preparation.
    const service = new AvailabilityService();
    try {
      const home = process.env['SENKA_AGY_HOME']!;
      await writeFile(home, 'a file cannot be a profile directory');
      await service.refresh('agy');
      const cfg = KNOWN_PROVIDERS.find(p => p.id === 'gemini')!;
      const provider = cliProvider(cfg, 'agy', cfg.model, undefined, 10_000, service);
      const d = await failure(() => send(provider));
      assert.ok(d.kind === 'transient');
      assert.equal(d.reason, 'agy gate preparation failed');
      await assert.rejects(readFile(f.launched), /ENOENT/);
    } finally { await service.close(); }
  } finally { await f.cleanup(); }
});

test('availability PROOF: a 2 s synchronous check leaves the main loop under 500 ms late', async t => {
  const f = await fixture();
  const service = new AvailabilityService({ testCheckStallMs: 2_000 });
  async function lagDuring(work: () => Promise<unknown>) {
    let last = performance.now();
    let max = 0;
    const beat = setInterval(() => { const now = performance.now(); max = Math.max(max, now - last - 10); last = now; }, 10);
    try { await new Promise(r => setTimeout(r, 30)); await work(); await new Promise(r => setTimeout(r, 30)); return Math.round(max); }
    finally { clearInterval(beat); }
  }
  try {
    const direct = await lagDuring(async () => { const until = performance.now() + 2_000; while (performance.now() < until) {} });
    const worker = await lagDuring(() => service.refresh('codex'));
    t.diagnostic(`check stall 2000 ms; in-process max main-thread lag ${direct} ms; worker max main-thread lag ${worker} ms`);
    assert.ok(direct > 1_500);
    assert.ok(worker < 500, `worker lag ${worker} ms`);
  } finally { await service.close(); await f.cleanup(); }
});

test('status paths have no synchronous filesystem calls (source guard); slow checks stay ready', async t => {
  const source = (file: string) => readFile(new URL(file, import.meta.url), 'utf8');
  const daemonSource = await source('daemon.ts');
  const status = daemonSource.slice(daemonSource.indexOf('  providerStatus():'), daemonSource.indexOf('  private desktopActive'));
  const routeStart = daemonSource.indexOf("    if (path === '/api/status'");
  assert.notEqual(routeStart, -1, 'the status route is included in the source guard');
  const route = daemonSource.slice(routeStart, daemonSource.indexOf('\n    if (', routeStart + 1));
  const providers = await source('providers.ts');
  for (const src of [status, route, providers.slice(providers.indexOf('export function availability('), providers.indexOf('function requireKey(')), await source('availability-service.ts'), await source('cli-command.ts')]) {
    assert.doesNotMatch(src, /\b(?:exists|access|stat|lstat|readFile|readdir|realpath|open)Sync\s*\(/);
  }
  assert.doesNotMatch(status, /cliCommand\(/);
  const f = await fixture(4_000);
  await writeFile(f.mode, 'hang');
  assert.equal((await f.service.refresh('codex')).state, 'unknown');
  t.mock.method(cliAvailability, 'snapshot', (kind: 'claude' | 'codex' | 'agy') => f.service.snapshot(kind));
  t.mock.method(cliAvailability, 'check', (kind: 'claude' | 'codex' | 'agy') => f.service.check(kind));
  const daemon = new Daemon({ port: 0, stateRoot: join(f.dir, 'state'), providers: [f.provider], system: 'test' });
  const { port, close } = await daemon.start();
  try {
    // The worker really timed out; status uses that unknown snapshot without
    // turning it into a router cooldown or an unavailable provider.
    const row = daemon.providerStatus().all.find(p => p.id === 'gpt')!;
    assert.equal(row.state, 'ready');
    assert.equal(row.check.kind, 'unknown');
    const response = await fetch(`http://127.0.0.1:${port}/api/status`);
    const body = await response.json() as { all: { id: string; state: string; check: { kind: string } }[] };
    assert.equal(body.all.find(p => p.id === 'gpt')!.state, 'ready');
    assert.equal(body.all.find(p => p.id === 'gpt')!.check.kind, 'unknown');
    assert.equal(daemon.providerStatus().cooling.length, 0);
  } finally { await close(); t.mock.restoreAll(); await f.cleanup(); }
});


test('success/refusal TTLs refresh in the background and retain the last definitive verdict', async t => {
  const f = await fixture();
  try {
    const ready = await f.service.refresh('codex');
    const realNow = Date.now;
    let now = ready.checkedAt + LOGIN_SUCCESS_TTL_MS - 1;
    t.mock.method(Date, 'now', () => now);
    assert.equal(f.service.snapshot('codex')?.state, 'ready');
    now++;
    const pending = f.service.snapshot('codex')!;
    assert.equal(pending.state, 'unknown');
    assert.deepEqual(pending.lastDefinitive, ready.lastDefinitive);
    await f.service.refresh('codex');
    t.mock.restoreAll();
    await writeFile(f.mode, 'refuse');
    const refused = await f.service.refresh('codex');
    assert.equal(refused.state, 'unavailable');
    now = refused.checkedAt + LOGIN_REFUSAL_TTL_MS - 1;
    t.mock.method(Date, 'now', () => now);
    assert.equal(f.service.snapshot('codex')?.state, 'unavailable');
    now++;
    const retrying = f.service.snapshot('codex')!;
    assert.equal(retrying.state, 'unknown');
    assert.equal(f.service.usable(retrying), false, 'a prior refusal never authorizes a step');
    await f.service.refresh('codex');
    t.mock.restoreAll();
    assert.equal(Date.now, realNow);
  } finally { t.mock.restoreAll(); await f.cleanup(); }
});

test('a signed-out codex whose re-check only hangs says "not signed in", not "machine busy", and is not shown ready', async t => {
  const f = await fixture(20_000); // answers once, then hangs (as above)
  try {
    await writeFile(f.mode, 'refuse');
    const refused = await f.service.refresh('codex');
    assert.equal(refused.state, 'unavailable');
    // The refusal expires; the next check hangs.
    await writeFile(f.mode, 'hang');
    const realNow = Date.now();
    t.mock.method(Date, 'now', () => realNow + LOGIN_REFUSAL_TTL_MS + 1);
    const pending = f.service.snapshot('codex')!;
    assert.equal(pending.state, 'unknown');
    assert.match(f.service.refusal(pending) ?? '', /not signed in|Not logged in|codex login/i);
    const d = await failure(() => send(f.provider));
    assert.equal(d.kind, 'auth', 'the real reason, with the auth cooldown');
    t.mock.method(cliAvailability, 'snapshot', (kind: 'claude' | 'codex' | 'agy') => f.service.snapshot(kind));
    const { availability } = await import('./providers.ts');
    const verdict = availability(KNOWN_PROVIDERS.find(p => p.id === 'gpt')!);
    assert.equal(verdict.ok, false, 'the panel must not call it ready');
    await assert.rejects(readFile(f.launched), /ENOENT/);
  } finally { t.mock.restoreAll(); await f.cleanup(); }
});

test('a CLI that keeps not answering says "maybe signed out" after three tries (ported from loginCache)', async () => {
  const f = await fixture(4_000);
  try {
    await writeFile(f.mode, 'hang');
    const first = await f.service.refresh('codex');
    await f.service.refresh('codex');
    const third = await f.service.refresh('codex');
    assert.doesNotMatch(first.why, /signed out/);
    assert.match(third.why, /not answered 3 times in a row; if it is signed out, run `codex login`/);
  } finally { await f.cleanup(); }
});

test('a failing availability WORKER is said as such -- never "run codex login"', async t => {
  const f = await fixture();
  const lines: string[] = [];
  t.mock.method(console, 'log', (l: string) => lines.push(l));
  try {
    (f.service as unknown as { rpc: { request: () => Promise<never> } }).rpc.request = () => Promise.reject(new Error('worker crashed: boom'));
    for (let i = 0; i < 4; i++) await f.service.refresh('codex');
    const s = f.service.snapshot('codex')!;
    assert.equal(s.state, 'unknown');
    assert.match(s.why, /availability worker failed/);
    assert.doesNotMatch(s.why, /codex login|signed out/);
    // Same reason four times: logged once.
    assert.equal(lines.filter(l => /availability worker failed/.test(l)).length, 1);
  } finally { t.mock.restoreAll(); await f.cleanup(); }
});

test('a clock that moves back expires a verdict instead of keeping it fresh forever', async t => {
  const f = await fixture();
  try {
    const ready = await f.service.refresh('codex');
    t.mock.method(Date, 'now', () => ready.checkedAt - 60_000);
    assert.equal(f.service.snapshot('codex')?.state, 'unknown', 'a negative age counts as expired');
    assert.equal(f.service.usable({ ...ready, state: 'unknown' }), false, 'and no stale run on it');
  } finally { t.mock.restoreAll(); await f.cleanup(); }
});

test('claude (no sign-in check, no billing guess) is not refused while the first check is still out', async () => {
  const f = await fixture();
  // The worker's first answer takes 5 s; the step must not wait for it.
  const service = new AvailabilityService({ testCheckStallMs: 5_000 });
  try {
    const cfg = KNOWN_PROVIDERS.find(p => p.id === 'claude')!;
    const provider = cliProvider(cfg, 'claude', cfg.model, undefined, 10_000, service);
    // The stand-in speaks codex's format, so the claude parse may fail -- what
    // matters is that the CLI was LAUNCHED, not turned away as "not a verdict".
    const outcome = await send(provider).then(() => 'answered', (e: unknown) => String(e));
    assert.doesNotMatch(outcome, /not a verdict/);
    assert.match(await readFile(f.launched, 'utf8'), /step/);
  } finally { await service.close(); await f.cleanup(); }
});

test('a cold step waits at most two seconds while the check finishes in the background', async () => {
  const f = await fixture();
  const service = new AvailabilityService({ testCheckStallMs: 3_000 });
  try {
    const start = performance.now();
    const cold = await service.beforeStep('codex');
    const elapsed = performance.now() - start;
    assert.equal(cold.state, 'unknown');
    assert.equal(service.usable(cold), false);
    assert.ok(elapsed < 2_500, `cold wait ${elapsed} ms`);
    assert.equal((await service.refresh('codex')).state, 'ready', 'the late answer still publishes');
  } finally { await service.close(); await f.cleanup(); }
});

test('a check child started inside a worker request is tracked and, on POSIX, killable as a group', async () => {
  const tracked: number[] = [];
  const ctl = new AbortController();
  const run = childScope.run({ signal: ctl.signal, track: (c) => { if (c.pid !== undefined) tracked.push(c.pid); } },
    () => runQuiet(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], process.env, 60_000));
  await new Promise(r => setTimeout(r, 300));
  assert.equal(tracked.length, 1, 'the worker must learn the child pid, or its termination cannot reap it');
  const pid = tracked[0]!;
  // Exactly what the parent does to a retired worker's children; the stand-in is
  // node, not git, so the Windows still-git check is told it is ours.
  await killChildTree(pid, async () => true);
  const r = await run;
  assert.equal(r.timedOut, false);
  await new Promise(r2 => setTimeout(r2, 200));
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
});

test('runQuiet timeout kills its whole POSIX process group, including a spawned child', { skip: process.platform === 'win32' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-availability-tree-'));
  const childPidFile = join(dir, 'child.pid');
  const tracked: number[] = [];
  let parentPid = 0;
  let childPid = 0;
  try {
    const script = `
      const { spawn } = require('node:child_process');
      const { writeFileSync } = require('node:fs');
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      writeFileSync(${JSON.stringify(childPidFile)}, String(child.pid));
      setInterval(() => {}, 1000);
    `;
    const result = await childScope.run(
      { signal: new AbortController().signal, track: (c) => { if (c.pid !== undefined) tracked.push(c.pid); } },
      () => runQuiet(process.execPath, ['-e', script], process.env, 2_000),
    );
    assert.equal(result.timedOut, true);
    assert.equal(tracked.length, 1);
    parentPid = tracked[0]!;
    childPid = Number(await readFile(childPidFile, 'utf8'));

    const gone = async (pid: number): Promise<boolean> => {
      for (let i = 0; i < 20; i++) {
        try {
          process.kill(pid, 0);
          // A container's PID 1 may reap an orphan slowly. A zombie cannot run
          // and proves the process-group signal reached it, even though kill(0)
          // keeps seeing its PID until the parent collects the exit status.
          if (process.platform === 'linux') {
            const stat = await readFile(`/proc/${pid}/stat`, 'utf8').catch(() => '');
            const stateAt = stat.lastIndexOf(') ') + 2;
            if (stateAt >= 2 && stat[stateAt] === 'Z') return true;
          }
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code === 'ESRCH') return true;
        }
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      return false;
    };
    assert.equal(await gone(parentPid), true, 'the check parent must be gone');
    assert.equal(await gone(childPid), true, 'the check child must be gone with its process group');
  } finally {
    if (parentPid > 0) { try { process.kill(-parentPid, 'SIGKILL'); } catch { /* already gone */ } }
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
