/**
 * Long work is not cut off (owner, 2026-12-30): a bash command at its limit
 * goes on in the background, and a background job outlives a restart of Senka.
 * REAL processes; "the first daemon" is a node process that really exits.
 */

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BackgroundProcs, runBgTool, type BgRecord, type WatchEvent } from './background.ts';
import { execute } from './tools.ts';
import { findBash } from './shell.ts';
import { alive } from './proc.ts';
import type { PolicyContext } from './policy.ts';

const NO_BASH = { skip: findBash() === null };
const nodeShell = { file: process.execPath, args: (c: string) => ['-e', c] };
const made: BackgroundProcs[] = [];
const make = (o: ConstructorParameters<typeof BackgroundProcs>[0]): BackgroundProcs => {
  const p = new BackgroundProcs({ log: () => {}, ...o });
  made.push(p);
  return p;
};
after(async () => {
  for (const p of made) await p.shutdown().catch(() => undefined);
});
const dir = (): Promise<string> => mkdtemp(join(tmpdir(), 'senka-bg-restart-'));

/** bash with a small limit, its overrun taken by `procs`, as agent-loop.ts wires it. */
function bash(procs: BackgroundProcs, workDir: string, command: string, limitMs: number) {
  const ctx: PolicyContext = {
    workDir, scope: [], commitGate: false, bashTimeoutMs: limitMs,
    handOver: (p) => procs.adopt({ sessionId: 's', command, cwd: workDir }, p)?.id ?? null,
  };
  return execute({ tool: 'bash', input: { command } }, ctx);
}

test('a bash command at its limit goes on in the background, whole output and real exit code', NO_BASH, async () => {
  const work = await dir();
  const procs = make({ dir: await dir() });
  for (const code of [0, 7]) {
    const r = await bash(procs, work, `echo first; sleep 6; echo last; exit ${code}`, 3_000);
    assert.ok(r.ok, JSON.stringify(r));
    assert.match(r.content, /NOT stopped/);
    assert.match(r.content, /first/);
    assert.doesNotMatch(r.content, /last/);
    const id = /bg-[0-9a-f]{8}/.exec(r.content)![0];
    const w = await runBgTool({ tool: 'bg_wait', input: { id, timeoutSec: 60 } }, { workDir: work, scope: [], commitGate: false }, { procs, sessionId: 's' });
    // A failure is a failure of the call, never a quiet end.
    assert.equal(w.ok, code === 0, JSON.stringify(w));
    assert.match(w.ok ? w.content : (w as { error: string }).error, new RegExp(`exited with code ${code}\\n[\\s\\S]*last`));
    const all = procs.output(id);
    assert.ok(all.ok && /first[\s\S]*last/.test(all.text));
  }
});

test('nobody to take it (no background, or Senka going down): the command is killed as before', NO_BASH, async () => {
  const work = await dir();
  const down = make({ dir: await dir() });
  await down.shutdown();
  const r = await bash(down, work, 'sleep 60', 500);
  assert.ok(!r.ok && 'error' in r);
  assert.match(r.error, /timed out after 500 ms/);
});

test('the same command is not started twice in one session and folder', async () => {
  const work = await dir();
  const procs = make({ dir: await dir(), shell: nodeShell });
  const ctx: PolicyContext = { workDir: work, scope: [], commitGate: false };
  const start = (sessionId: string) => runBgTool({ tool: 'bg_start', input: { command: 'setInterval(()=>{},1000)' } }, ctx, { procs, sessionId });
  assert.equal((await start('s')).ok, true);
  const again = await start('s');
  assert.match((again as { error: string }).error, /already runs in this folder as bg-/);
  assert.equal((await start('other')).ok, true, "another session's job is not this one's");
});

/** Runs `BackgroundProcs` in a process of its own, starts `command` there, lets it go (or crashes) and exits. */
async function firstDaemon(state: string, command: string, how: 'release' | 'crash'): Promise<BgRecord> {
  const script = join(await dir(), 'first.mts');
  await writeFile(script, `
    import { BackgroundProcs } from ${JSON.stringify(new URL('./background.ts', import.meta.url).href)};
    import { useKnownSecrets } from ${JSON.stringify(new URL('./providers.ts', import.meta.url).href)};
    useKnownSecrets(['sk-test-0123456789abcdef']);
    const procs = new BackgroundProcs({ dir: ${JSON.stringify(state)}, log: () => {}, shell: { file: process.execPath, args: (c) => ['-e', c] } });
    const r = procs.start({ sessionId: 's', command: ${JSON.stringify(command)}, cwd: ${JSON.stringify(tmpdir())}, name: 'job' });
    await procs.wait(r.rec.id, { pattern: 'before', timeoutMs: 30000 });
    procs.addWatch(r.rec.id, { pattern: 'before|READY', message: 'ready' });
    await procs.flushed(r.rec.id);
    await new Promise((r) => setTimeout(r, 300));
    if (${JSON.stringify(how)} === 'release') await procs.shutdown(new Set([r.rec.id]));
    console.log(JSON.stringify(r.rec));
    process.exit(0);
  `, 'utf8');
  return await new Promise((res, rej) =>
    execFile(process.execPath, ['--experimental-strip-types', '--no-warnings', script], { windowsHide: true, timeout: 60_000 }, (e, out, err) => (e ? rej(new Error(`${e.message}\n${err}`)) : res(JSON.parse(out) as BgRecord))));
}

const JOB = (ms: number, code: number): string =>
  `console.log('before'); setTimeout(()=>{console.log('READY key=sk-test-0123456789abcdef');console.error('late')},${ms}); setTimeout(()=>{console.log('end');process.exit(${code})},${ms + 1500});`;

for (const how of ['release', 'crash'] as const) {
  test(`a job outlives the daemon (${how}): the next one reads its output, fires its watch and learns its exit code`, async () => {
    const state = await dir();
    const left = await firstDaemon(state, JOB(6_000, 7), how);
    assert.ok(alive(left.pid!), 'still running with no Senka');
    const events: WatchEvent[] = [];
    const next = make({ dir: state, shell: nodeShell, onWatch: (e) => void events.push(e) });
    const boot = await next.init();
    assert.deepEqual([boot.found, boot.lost], [[left.id], []]);
    assert.equal(next.runningCount('s'), 1);
    const w = await next.wait(left.id, { timeoutMs: 60_000 });
    assert.ok(w.ok && w.why === 'exit', JSON.stringify(w));
    assert.equal(w.rec.exitCode, 7);
    const out = next.output(left.id);
    assert.ok(out.ok);
    assert.match(out.text, /before[\s\S]*READY key=REDACTED[\s\S]*! late[\s\S]*end/);
    assert.equal(out.text.match(/before/g)?.length, 1, 'nothing read twice');
    // The watch was set after "before" was printed: only what came later fires it.
    if (how === 'release') assert.deepEqual(events.map((e) => [e.kind, e.message, /READY/.test(e.lines.join())])[0], ['match', 'ready', true]);
    assert.doesNotMatch(await readFile(next.logFile(left.id), 'utf8'), /sk-test/);
    await next.settled('s');
    assert.ok(!existsSync(join(state, `${left.id}.exit`)));
  });
}

test('a job that ended while no Senka ran is reported with its real exit code', async () => {
  const state = await dir();
  const left = await firstDaemon(state, JOB(500, 3), 'release');
  for (let i = 0; i < 300 && !existsSync(join(state, `${left.id}.exit`)); i++) await new Promise((r) => setTimeout(r, 100));
  const events: WatchEvent[] = [];
  const next = make({ dir: state, onWatch: (e) => void events.push(e) });
  assert.deepEqual((await next.init()).found, [left.id]);
  const w = await next.wait(left.id, { timeoutMs: 30_000 });
  assert.ok(w.ok && w.rec.exitCode === 3 && w.rec.state === 'exited');
});

test('a job found again is stopped as a tree; one killed from outside is said, never a success', async () => {
  for (const outside of [false, true]) {
    const state = await dir();
    const left = await firstDaemon(state, JOB(120_000, 0), 'release');
    const next = make({ dir: state });
    await next.init();
    if (outside) process.kill(left.pid!, 'SIGKILL');
    else await next.stop(left.id);
    const w = await next.wait(left.id, { timeoutMs: 30_000 });
    assert.ok(w.ok);
    assert.equal(w.rec.state, outside ? 'exited' : 'stopped');
    assert.equal(w.rec.exitCode, -1);
    assert.ok(!alive(left.pid!));
  }
});
