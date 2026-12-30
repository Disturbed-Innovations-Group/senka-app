/**
 * The supervisor's gate no longer holds the start (owner, 2026-10-09).
 *
 * Measured that morning: the gate held a three-read task for 8.4 of 13.4 s,
 * and supervised turns for a median 20 s. Now the worker reads while the
 * supervisor thinks; the first CHANGE and `done` wait for the direction; a
 * call decided before the direction reached the model is not run but asked
 * again with it. The owner's two conditions, each pinned below: the direction
 * still comes before any change, and a supervised turn never ends without a
 * gate record -- a direction or UNAVAILABLE -- written before its outcome.
 *
 * Deterministic: the supervisor answers only when the test releases it (a
 * latch), never on a timer racing the turn's own setup.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { Daemon } from './daemon.ts';
import { needsDirection } from './agent-loop.ts';
import type { Message, Provider, Turn } from './providers.ts';

const run = promisify(execFile);

type Plan = 'read-write-done' | 'read-done' | 'prose';

/**
 * One double plays worker and supervisor. The supervisor answers when
 * `release()` is called (or fails, with `fail`). `onWorkerStep(n)` lets a test
 * release the gate -- or press Stop -- at an exact point in the worker's run.
 */
function actor(plan: Plan, o: { fail?: boolean; onWorkerStep?: (n: number, release: () => void) => void } = {}) {
  let release!: () => void;
  const released = new Promise<void>((r) => (release = r));
  const seen = { steps: 0, withDirection: [] as boolean[], gateAnswered: false };
  const provider: Provider = {
    id: 'claude',
    capabilities: ['shell', 'repo', 'write', 'judgement'],
    async send(messages: readonly Message[], _tools, system, signal): Promise<Turn> {
      if (system.startsWith('You are the supervisor')) {
        if ((messages[0]?.content ?? '').includes('Give the agent its DIRECTION')) {
          await Promise.race([
            released,
            new Promise<never>((_, bad) => signal?.addEventListener('abort', () => bad(new Error('aborted')), { once: true })),
          ]);
          seen.gateAnswered = true;
          if (o.fail === true) throw new Error('HTTP 503 overloaded');
          return { text: 'VERDICT: PROCEED\nDIRECTION: write out.ts with the value 2', toolCalls: [], stop: 'end' };
        }
        return { text: 'VERDICT: PASS', toolCalls: [], stop: 'end' };
      }
      const n = ++seen.steps;
      seen.withDirection.push(system.includes('SUPERVISOR DIRECTION'));
      o.onWorkerStep?.(n, release);
      if (plan === 'prose') return { text: 'It reads b.txt next.', toolCalls: [], stop: 'end' };
      const last = messages[messages.length - 1];
      const directed = system.includes('SUPERVISOR DIRECTION');
      if (!messages.some((m) => m.role === 'tool')) return { text: '', toolCalls: [{ id: `r${n}`, name: 'read', input: { path: 'README.md' } }], stop: 'tools' };
      const wrote = messages.some((m) => m.role === 'tool' && /(?:^|\n)(?:wrote|edited)/.test(m.content));
      if (plan === 'read-write-done' && !wrote) {
        return { text: '', toolCalls: [{ id: `w${n}`, name: 'write', input: { path: 'out.ts', content: `export const v = ${directed ? 2 : 1};\n` } }], stop: 'tools' };
      }
      void last;
      return { text: '', toolCalls: [{ id: `d${n}`, name: 'done', input: { report: 'finished' } }], stop: 'tools' };
    },
  };
  return { provider, seen, release: () => release() };
}

async function repo(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'senka-agate-'));
  await run('git', ['init', '-q'], { cwd: dir });
  await run('git', ['config', 'user.email', 't@t'], { cwd: dir });
  await run('git', ['config', 'user.name', 't'], { cwd: dir });
  await writeFile(join(dir, 'README.md'), 'x\n');
  await run('git', ['add', 'README.md'], { cwd: dir });
  await run('git', ['commit', '-q', '-m', 'init'], { cwd: dir });
  return dir;
}

async function turn(provider: Provider, work: string, during?: (daemon: Daemon, id: string) => void | Promise<void>) {
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-agate-state-'));
  const daemon = new Daemon({ port: 0, stateRoot, providers: [provider], supervisors: [provider], system: 't' });
  const { port, close } = await daemon.start();
  const base = `http://127.0.0.1:${port}`;
  try {
    const post = async (u: string, b: unknown) =>
      (await fetch(`${base}${u}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) })).json();
    const { id } = (await post('/api/session', { title: 't', workDir: work, scope: [] })) as { id: string };
    await during?.(daemon, id);
    // "auth" makes it hard by its keywords: supervised.
    await post(`/api/session/${id}/send`, { text: 'fix the auth check in out.ts' });
    const snap = (await (await fetch(`${base}/api/session/${id}`)).json()) as { records: Record<string, unknown>[] };
    return snap.records;
  } finally {
    await close();
  }
}

const workDirOf = (records: Record<string, unknown>[], fallback: string): string =>
  String(records.find((r) => r['t'] === 'moved')?.['workDir'] ?? fallback);
const gateOf = (records: Record<string, unknown>[]) => records.findIndex((r) => r['t'] === 'supervisor' && r['stage'] === 'gate');
const outcomeOf = (records: Record<string, unknown>[]) => records.findIndex((r) => r['t'] === 'outcome');

test('reads run while the supervisor thinks; a change decided before the direction is asked again WITH it', async () => {
  // The gate answers only once the worker has decided its write without it.
  const a = actor('read-write-done', { onWorkerStep: (n, release) => n === 2 && release() });
  const work = await repo();
  const records = await turn(a.provider, work);
  assert.equal(a.seen.withDirection[0], false, 'the first step went out without waiting for the supervisor');
  assert.equal(records[gateOf(records)]?.['verdict'], 'PROCEED');
  assert.match(JSON.stringify(records), /NOT RUN: the supervisor's direction arrived/, 'the write decided without the direction did not run');
  assert.equal(await readFile(join(workDirOf(records, work), 'out.ts'), 'utf8'), 'export const v = 2;\n', 'the file holds the change decided WITH the direction');
  assert.ok(gateOf(records) < outcomeOf(records), 'the gate record lands before the outcome');
  assert.equal(records[outcomeOf(records)]?.['status'], 'done');
});

test('a done decided before the direction is asked again too', async () => {
  const a = actor('read-done', { onWorkerStep: (n, release) => n === 2 && release() });
  const records = await turn(a.provider, await repo());
  assert.match(JSON.stringify(records), /NOT RUN: the supervisor's direction arrived/);
  assert.equal(a.seen.withDirection.at(-1), true, 'the done that ended the turn was decided with the direction');
  // The turn's own outcome, not the auto-commit/auto-merge notes after it.
  assert.equal(records[outcomeOf(records)]?.['status'], 'done');
});

test('a change the owner approved by its exact fingerprint runs even when decided before the direction', async () => {
  // Session 2c6c5315, 2026-10-10: the approved call came back byte-identical,
  // was answered NOT RUN, and the approval was lost to a re-worded retry.
  const a = actor('read-write-done', { onWorkerStep: (n, release) => n === 2 && release() });
  const work = await repo();
  const approvedCall = `write:${JSON.stringify({ path: 'out.ts', content: 'export const v = 1;\n' })}`;
  const records = await turn(a.provider, work, (daemon, id) => daemon.approve(id, approvedCall, 'test approval'));
  assert.doesNotMatch(JSON.stringify(records), /NOT RUN: the supervisor's direction arrived/, 'the approved call was not thrown back');
  assert.equal(await readFile(join(workDirOf(records, work), 'out.ts'), 'utf8'), 'export const v = 1;\n', 'the approved call ran as approved');
  assert.match(JSON.stringify(records), /you approved this exact call/, 'the override is on the record, not silent');
  assert.equal(records[outcomeOf(records)]?.['status'], 'done');
});

test('a call approved under ANOTHER fingerprint (a hook, create_skill, desktop look) runs too: the ask carried its call key', async () => {
  // TODO -317: the grant names the hook's fingerprint, the gate asks by the call.
  const a = actor('read-write-done', { onWorkerStep: (n, release) => n === 2 && release() });
  const work = await repo();
  const call = `write:${JSON.stringify({ path: 'out.ts', content: 'export const v = 1;\n' })}`;
  const records = await turn(a.provider, work, async (daemon, id) => {
    const store = (daemon as unknown as { store: { append(id: string, rec: unknown): Promise<void> } }).store;
    await store.append(id, { t: 'approval', at: new Date().toISOString(), fingerprint: 'h1a2b3c4d', reason: 'hook asks', call, granted: false });
    await daemon.approve(id, 'h1a2b3c4d', 'hook asks');
  });
  assert.doesNotMatch(JSON.stringify(records), /NOT RUN: the supervisor's direction arrived/, 'the approved call was not thrown back');
  assert.equal(await readFile(join(workDirOf(records, work), 'out.ts'), 'utf8'), 'export const v = 1;\n', 'the approved call ran as approved');
});

test('a real blocked turn writes the asked call key on its ask record', async () => {
  // The persisting half of -317: if the daemon stopped writing `call`, the
  // optional field would still typecheck and the fix would silently not apply.
  const command = 'psql -c "DELETE FROM assets"';
  const provider: Provider = {
    id: 'claude',
    capabilities: ['shell', 'repo', 'write', 'judgement'],
    async send(messages: readonly Message[], _tools, system): Promise<Turn> {
      if (system.startsWith('You are the supervisor')) return { text: 'VERDICT: PROCEED\nDIRECTION: go', toolCalls: [], stop: 'end' };
      if (messages.some((m) => m.role === 'tool')) return { text: '', toolCalls: [{ id: 'd', name: 'done', input: { report: 'x' } }], stop: 'tools' };
      return { text: '', toolCalls: [{ id: 'b', name: 'bash', input: { command } }], stop: 'tools' };
    },
  };
  const records = await turn(provider, await repo());
  const ask = records.find((r) => r['t'] === 'approval' && r['granted'] === false);
  assert.ok(ask !== undefined, 'the turn stopped for approval');
  assert.equal(ask['call'], `bash:${JSON.stringify({ command })}`);
});

test('a grant without its ask record still covers only its own fingerprint', async () => {
  // An old record (no `call`) or a stray grant must not unlock the gate.
  const a = actor('read-write-done', { onWorkerStep: (n, release) => n === 2 && release() });
  const work = await repo();
  const records = await turn(a.provider, work, (daemon, id) => daemon.approve(id, 'h1a2b3c4d', 'hook asks'));
  assert.match(JSON.stringify(records), /NOT RUN: the supervisor's direction arrived/);
  assert.equal(await readFile(join(workDirOf(records, work), 'out.ts'), 'utf8'), 'export const v = 2;\n');
});

test('a turn that answers in prose ends a gate still thinking, recorded BEFORE the outcome', async () => {
  const a = actor('prose'); // never released
  const records = await turn(a.provider, await repo());
  const g = gateOf(records);
  assert.ok(g >= 0, 'the supervised turn has its gate record');
  assert.equal(records[g]?.['verdict'], 'UNAVAILABLE');
  assert.match(String(records[g]?.['text']), /turn ended before the supervisor answered/);
  assert.ok(g < outcomeOf(records), 'inside this turn, before its outcome -- never in the next one');
});

test('Stop while a change waits for the direction: stopped, and the gate is recorded as stopped', async () => {
  let stopIt: (() => void) | undefined;
  const a = actor('read-write-done', { onWorkerStep: (n) => n === 2 && setTimeout(() => stopIt?.(), 100) });
  const work = await repo();
  const records = await turn(a.provider, work, (daemon, id) => {
    stopIt = () => void daemon.stop(id);
  });
  assert.equal(records[outcomeOf(records)]?.['status'], 'stopped');
  const g = gateOf(records);
  assert.equal(records[g]?.['verdict'], 'UNAVAILABLE');
  assert.match(String(records[g]?.['text']), /stopped by you/);
  assert.equal(existsSync(join(workDirOf(records, work), 'out.ts')), false, 'nothing was written: the stopped gate did not unlock the change');
});

test('a supervisor that does not answer still leaves its mark: UNAVAILABLE, and the work goes on', async () => {
  const a = actor('read-write-done', { fail: true, onWorkerStep: (n, release) => n === 1 && release() });
  const work = await repo();
  const records = await turn(a.provider, work);
  assert.equal(records[gateOf(records)]?.['verdict'], 'UNAVAILABLE', 'never silently absent');
  assert.doesNotMatch(JSON.stringify(records), /NOT RUN/, 'no direction came, so nothing is asked again');
  assert.ok(existsSync(join(workDirOf(records, work), 'out.ts')));
});

test('needsDirection: looking is free, every change, done and anything that runs code wait', () => {
  for (const name of ['read', 'grep', 'glob', 'list', 'bg_output', 'screenshot', 'list_windows']) assert.equal(needsDirection(name, {}), false, name);
  assert.equal(needsDirection('bash', { command: 'git status' }), false, 'a read-only command');
  assert.equal(needsDirection('bash', { command: 'git log --oneline -5' }), false);
  for (const name of ['write', 'edit', 'done', 'delegate', 'adopt', 'some_tool_added_later']) assert.equal(needsDirection(name, {}), true, name);
  for (const command of [
    'rm -rf build',
    "echo $(sed -i 's/a/b/' src/x.ts)",
    'cat `rm -f build/out`',
    "find . -name '*.tmp' -execdir rm {} \\;",
    'find . -ok rm {} \\;',
    "git -c core.fsmonitor='touch x' status",
    'npm test',
    'node --test src/a.test.ts',
    'powershell -File scripts/proof.ps1',
  ]) {
    assert.equal(needsDirection('bash', { command }), true, command);
  }
});

test('a reviewed turn that changed no file gets no independent test; one that did still does', async () => {
  const pass: Provider = { id: 'gpt', capabilities: ['judgement'], send: async () => ({ text: 'VERDICT: PASS', toolCalls: [], stop: 'end' }) };
  const daemon = new Daemon({ port: 0, stateRoot: await mkdtemp(join(tmpdir(), 'senka-agate-state-')), providers: [pass], supervisors: [pass], system: 't', verify: true });
  const { port, close } = await daemon.start();
  try {
    const made = await fetch(`http://127.0.0.1:${port}/api/session`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: 't', workDir: await repo(), scope: [] }) });
    const { id } = (await made.json()) as { id: string };
    const verified: string[][] = [];
    const inside = daemon as unknown as {
      review(id: string, input: object, worker: object): Promise<unknown>;
      verifyAfterPass(id: string, input: { files: string[] }): Promise<null>;
    };
    inside.verifyAfterPass = async (_id, input) => { verified.push(input.files); return null; };
    const input = { task: 'propose icons', klass: 'frontier', direction: null, report: 'the plan', added: 0, removed: 0, foreign: [], round: 0, earlier: [] };
    await inside.review(id, { ...input, files: [] }, { provider: 'claude', workDir: '.' });
    assert.deepEqual(verified, []);
    await inside.review(id, { ...input, files: ['a.ts'] }, { provider: 'claude', workDir: '.' });
    assert.deepEqual(verified, [['a.ts']]);
    // A fix round that changed nothing: what counts is whether an earlier round did.
    const round1 = (files: number) => ({ ...input, files: [], round: 1, earlier: [{ round: 0, provider: 'gpt', verdict: 'FIX', body: 'x', files }] });
    await inside.review(id, round1(0), { provider: 'claude', workDir: '.' });
    assert.equal(verified.length, 1);
    await inside.review(id, round1(2), { provider: 'claude', workDir: '.' });
    assert.equal(verified.length, 2);
  } finally {
    await close();
  }
});
