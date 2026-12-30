/**
 * A restart that drains: no new turns, running ones finish, and past the
 * deadline it goes anyway -- the sessions it cut off resume once after it.
 *
 * Measured 2026-11-20: with no deadline a restart waited six hours for
 * "nothing is running" while 6-10 sessions kept starting work; the merge queue
 * stood the whole time, until the owner forced it by hand.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Daemon } from './daemon.ts';
import { Store } from './state.ts';
import { RESTART_DEADLINE_MS, RESUME_FILE, parseResume } from './restart-hold.ts';
import type { Provider } from './providers.ts';
import { BackgroundProcs } from './background.ts';
import { alive } from './proc.ts';
import { findBash } from './shell.ts';

const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));
const exists = (p: string) => stat(p).then(() => true, () => false);

function counting(): { provider: Provider; calls: () => number } {
  let n = 0;
  return {
    calls: () => n,
    provider: {
      id: 'stub', label: 'STUB', capabilities: ['shell'],
      async send() {
        n++;
        return { text: 'ok', toolCalls: [], stop: 'end' as const };
      },
    },
  };
}

async function boot(stateRoot: string, provider: Provider, deadlineMs: number) {
  const before = process.env['SENKA_SUPERVISED'];
  process.env['SENKA_SUPERVISED'] = 'runner';
  const exits: number[] = [];
  const daemon = new Daemon({
    port: 0, stateRoot, providers: [provider], system: 'test',
    restartWhenIdle: true, restartCheckMs: 15, restartDeadlineMs: deadlineMs, mcpCloseGraceMs: 50,
    exitForRestart: () => void exits.push(Date.now()),
  });
  const { port, close } = await daemon.start();
  const inside = daemon as unknown as { busy: Set<string>; background: number };
  // The start's own tracked work (rearmShipWatches) counts as a running task and
  // would hold a draining restart; wait for it to settle, or the drain below
  // misses its "as soon as nothing runs" window while the machine is slow.
  for (let i = 0; i < 500 && inside.background !== 0; i++) await tick(10);
  return {
    base: `http://127.0.0.1:${port}`, daemon, exits, inside,
    close: async () => {
      await close();
      if (before === undefined) delete process.env['SENKA_SUPERVISED'];
      else process.env['SENKA_SUPERVISED'] = before;
    },
  };
}

test('the deadline is one named value, 10 minutes', () => {
  assert.equal(RESTART_DEADLINE_MS, 10 * 60_000);
});

test('while it drains a new turn is refused; once the work ends it goes at once, resuming nothing', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'senka-drain-idle-'));
  const s = new Store(root);
  const working = await s.create('working', root, []);
  const fresh = await s.create('fresh', root, []);
  const { provider } = counting();
  const d = await boot(root, provider, 60_000);
  t.after(d.close);

  d.inside.busy.add(working); // a turn in flight
  const r = await fetch(`${d.base}/api/restart`, { method: 'POST' });
  assert.equal(((await r.json()) as { deferred: boolean }).deferred, true);

  await assert.rejects(d.daemon.send(fresh, 'new work'), /restarting/, 'a new turn waits for the restart');
  await tick(100);
  assert.equal(d.exits.length, 0, 'not while the turn runs');

  const ended = Date.now();
  d.inside.busy.delete(working);
  await tick(150);
  assert.equal(d.exits.length, 1, 'gone as soon as nothing runs');
  assert.ok(d.exits[0]! - ended < 150);
  assert.equal(await exists(join(root, RESUME_FILE)), false, 'nothing was cut off, so nothing to resume');
});

test('past the deadline it goes anyway, saving the session it cut off first', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'senka-drain-deadline-'));
  const s = new Store(root);
  const hung = await s.create('hung', root, []);
  const { provider } = counting();
  const d = await boot(root, provider, 300);
  t.after(d.close);

  d.inside.busy.add(hung); // a turn that never ends
  const asked = Date.now();
  await fetch(`${d.base}/api/restart`, { method: 'POST' });
  await tick(150);
  assert.equal(d.exits.length, 0, 'still draining before the deadline');
  await tick(400);
  assert.equal(d.exits.length, 1, 'forced at the deadline');
  const waited = d.exits[0]! - asked;
  assert.ok(waited >= 300 && waited < 450, `exited after ${waited} ms`);
  const resume = parseResume(await readFile(join(root, RESUME_FILE), 'utf8'));
  assert.deepEqual(resume.sessions, [hung], 'saved before the exit');
  assert.match(resume.message, /wait expired.*request from the panel/);
});

test('past the deadline the job of a working session goes on; the server of a finished one is stopped', { skip: findBash() === null }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'senka-drain-jobs-'));
  const s = new Store(root);
  const working = await s.create('working', root, []);
  const finished = await s.create('finished', root, []);
  await s.append(finished, { t: 'user', at: '1', text: 'x' });
  await s.append(finished, { t: 'outcome', at: '2', provider: 'stub', status: 'done', report: 'y' });
  const d = await boot(root, counting().provider, 300);
  const bg = (d.daemon as unknown as { bg: BackgroundProcs }).bg;
  const start = (sessionId: string) => {
    const r = bg.start({ sessionId, command: 'sleep 300', cwd: root });
    assert.ok(r.ok);
    return r.rec;
  };
  const job = start(working);
  const server = start(finished);
  const next = new BackgroundProcs({ dir: join(root, 'bg'), log: () => {} });
  t.after(async () => {
    await next.shutdown();
    await d.close();
  });
  d.inside.busy.add(working);
  await fetch(`${d.base}/api/restart`, { method: 'POST' });
  for (let i = 0; i < 600 && d.exits.length === 0; i++) await tick(100);
  assert.equal(d.exits.length, 1);
  assert.ok(alive(job.pid!), 'the job goes on');
  assert.ok(!alive(server.pid!), 'the server does not');
  assert.deepEqual((await next.init()).found, [job.id], 'and the next start has it again');
});

test('a cut-off session resumes after the restart exactly once, its history kept', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'senka-drain-resume-'));
  const s = new Store(root);
  const id = await s.create('cut', root, []);
  const idle = await s.create('idle elsewhere', root, []);
  await s.append(id, { t: 'user', at: '1', text: 'the original task', by: 'owner' });
  // The forced restart wrote this file and the turn died mid-way; `idle` was listed but had finished.
  await s.append(idle, { t: 'user', at: '1', text: 'x' });
  await s.append(idle, { t: 'outcome', at: '2', provider: 'stub', status: 'done', report: 'y' });
  const { writeFile } = await import('node:fs/promises');
  await writeFile(join(root, RESUME_FILE), JSON.stringify({ at: 'x', sessions: [id, idle], source: 'a newly shipped version' }));

  const c = counting();
  const d = await boot(root, c.provider, 60_000);
  for (let i = 0; i < 100 && c.calls() === 0; i++) await tick(50);
  await tick(200);
  await d.close();

  const recs = (await s.load(id))!.records;
  const texts = recs.filter((r) => r.t === 'user').map((r) => (r.t === 'user' ? r.text : ''));
  assert.equal(texts.length, 2, 'the old task stays, the resume follows once');
  assert.equal(texts[0], 'the original task');
  assert.match(texts[1]!, /wait expired.*newly shipped version.*last turn was interrupted/);
  assert.ok(recs.some((r) => r.t === 'outcome' && r.status === 'interrupted'), 'the cut is said in the history');
  assert.equal((await s.load(idle))!.records.filter((r) => r.t === 'user').length, 1, 'a finished session is not resumed');
  assert.equal(await exists(join(root, RESUME_FILE)), false, 'the file was taken');

  // A second start over the same state resumes nothing again.
  const again = counting();
  const d2 = await boot(root, again.provider, 60_000);
  await tick(300);
  await d2.close();
  assert.equal(again.calls(), 0, 'no second resume');
  assert.equal((await s.load(id))!.records.filter((r) => r.t === 'user').length, 2);
  void t;
});
