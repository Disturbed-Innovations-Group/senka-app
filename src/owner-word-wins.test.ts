/**
 * The owner's later word beats the review of his earlier one.
 *
 * Measured 2026-10-13 (session 2ac6aca6): the first message was a question,
 * the gate said "answer, don't change code", two fix rounds argued about the
 * explanation. At 18:32 the owner wrote "ajde 347, popravi" while the worker's
 * proof ran; the message sat in the inbox, the supervisor reviewed the OLD
 * task, rejected it after round 2, and put Accept / Do what it asks /
 * Implement in front of the owner -- while that "popravi" was about to run anyway.
 *
 *   - a message still queued when a turn ends is part of that turn's review,
 *     and a FIX it overtakes starts no fix round and rejects nothing: the
 *     message runs next, and the work is recorded as NOT accepted;
 *   - a message the worker took in mid-turn is part of the TASK the reviewer
 *     judges against, not lost behind the first message.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { Daemon } from './daemon.ts';
import { taskWithLaterWords } from './supervisor.ts';
import type { Message, Provider, Turn } from './providers.ts';

const run = promisify(execFile);

async function repo(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'senka-owner-word-'));
  await run('git', ['init', '-q'], { cwd: dir });
  await run('git', ['config', 'user.email', 't@t'], { cwd: dir });
  await run('git', ['config', 'user.name', 't'], { cwd: dir });
  await writeFile(join(dir, 'README.md'), 'x\n');
  await run('git', ['add', 'README.md'], { cwd: dir });
  await run('git', ['commit', '-q', '-m', 'init'], { cwd: dir });
  return dir;
}

function gate(): { open: () => void; wait: Promise<void> } {
  let open!: () => void;
  const wait = new Promise<void>((r) => (open = r));
  return { open, wait };
}

const reply = (text: string): Turn => ({ text, toolCalls: [], stop: 'end' });
const lastUser = (ms: readonly Message[]): string => [...ms].reverse().find((m) => m.role === 'user')?.content ?? '';

type Rec = { t: string; status?: string; verdict?: string; stage?: string; text?: string; report?: string; by?: string; workDir?: string };

async function boot(worker: Provider, supervisor: Provider) {
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-owner-word-state-'));
  const daemon = new Daemon({ port: 0, stateRoot, providers: [worker], supervisors: [supervisor], system: 't' });
  const { port, close } = await daemon.start();
  const base = `http://127.0.0.1:${port}`;
  const post = (u: string, b: unknown) => fetch(`${base}${u}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
  // Without auto-merge's note: the fixture repo has nowhere to merge, and that note is not a turn.
  const records = async (id: string): Promise<Rec[]> =>
    ((await (await fetch(`${base}/api/session/${id}`)).json()) as { records: Rec[] }).records.filter((r) => r.status !== 'auto-merge-skipped');
  return { post, records, close };
}

test('taskWithLaterWords: nothing said later leaves the task as it was; something said later is added, newest last', () => {
  assert.equal(taskWithLaterWords('zašto?', []), 'zašto?');
  const t = taskWithLaterWords('zašto?', ['ajde', 'popravi']);
  assert.match(t, /^zašto\?\n/);
  assert.match(t, /SAID LATER, WHILE THE WORK RAN .*they win/);
  assert.ok(t.indexOf('- ajde') < t.indexOf('- popravi'));
});

test('a message still queued when the turn ends: the review reads it, a FIX starts no round and rejects nothing, the message runs next', async () => {
  const work = await repo();
  const finishing = gate();
  const reached = gate();
  const reviewTasks: string[] = [];
  let step = 0;
  let lateTask = '';
  const worker: Provider = {
    id: 'claude',
    capabilities: ['shell', 'repo', 'write', 'judgement'],
    async send(messages: readonly Message[]): Promise<Turn> {
      const last = messages[messages.length - 1];
      if (lastUser(messages).includes('LATE-POPRAVI')) {
        lateTask = lastUser(messages);
        if (last?.role === 'tool') return { text: '', toolCalls: [{ id: 'd2', name: 'done', input: { report: 'popravljeno' } }], stop: 'tools' };
        return { text: '', toolCalls: [{ id: 'w2', name: 'write', input: { path: 'src/fix.ts', content: 'export const fixed = 1;\n' } }], stop: 'tools' };
      }
      step++;
      if (step === 1) return { text: '', toolCalls: [{ id: 'w1', name: 'write', input: { path: 'src/a.ts', content: 'export const a = 1;\n' } }], stop: 'tools' };
      // The last step: the owner writes while it is being finished.
      reached.open();
      await finishing.wait;
      return { text: '', toolCalls: [{ id: 'd1', name: 'done', input: { report: 'samo objašnjenje' } }], stop: 'tools' };
    },
  };
  const supervisor: Provider = {
    id: 'gpt',
    capabilities: [],
    async send(messages: readonly Message[]): Promise<Turn> {
      const p = messages[0]?.content ?? '';
      if (p.includes('Give the agent its DIRECTION')) return reply('VERDICT: PROCEED\nDIRECTION: this is a question, do not change code');
      reviewTasks.push(p);
      return reply(reviewTasks.length === 1 ? 'VERDICT: FIX\n1. explain better' : 'VERDICT: PASS');
    },
  };
  const { post, records, close } = await boot(worker, supervisor);
  try {
    const { id } = (await (await post('/api/session', { title: 't', workDir: work, scope: [] })).json()) as { id: string };
    const turn = post(`/api/session/${id}/send`, { text: 'fix the auth check in src/a.ts' });
    await reached.wait;
    assert.equal((await post(`/api/session/${id}/send`, { text: 'LATE-POPRAVI ajde popravi' })).status, 200);
    finishing.open();
    await turn;

    let recs: Rec[] = [];
    for (const t0 = Date.now(); Date.now() - t0 < 15_000; ) {
      recs = await records(id);
      if (recs.filter((r) => r.t === 'outcome' && r.status === 'done').length >= 2) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.match(reviewTasks[0] ?? '', /SAID LATER, WHILE THE WORK RAN[^\n]*\n- LATE-POPRAVI ajde popravi/, 'the first turn was reviewed, with the queued message in its task');
    assert.ok(
      recs.some((r) => r.t === 'outcome' && r.status === 'fix-skipped' && /newer message is waiting.*NOT accepted/s.test(r.report ?? '')),
      'the FIX is recorded as not acted on, and the work as not accepted',
    );
    assert.equal(recs.filter((r) => r.t === 'user' && r.by === 'supervisor').length, 0, 'no fix round started');
    assert.equal(recs.filter((r) => r.t === 'outcome' && r.status === 'rejected').length, 0, 'nothing rejected in front of the owner');
    // An escalated line is what pushes "Senka needs your decision" to the phone.
    assert.equal(recs.filter((r) => r.t === 'supervisor' && r.stage === 'escalated').length, 0, 'no decision asked of an owner who just decided');
    assert.equal(recs.filter((r) => r.t === 'flush').length, 1, 'the late message started a turn of its own');
    assert.equal(recs.filter((r) => r.t === 'outcome' && r.status === 'done').length, 2, 'and that turn finished');
    const sessionWork = [...recs].reverse().find((r) => r.t === 'moved')?.workDir ?? work;
    assert.ok(existsSync(join(sessionWork, 'src', 'fix.ts')), 'doing what the late message asked in the session worktree');
    // The skipped round's findings are carried, not dropped: the late
    // message's turn was handed them, with the message.
    assert.match(lateTask, /LATE-POPRAVI[\s\S]*REVIEW FINDINGS NOT YET ADDRESSED[^\n]*\n1\. explain better/);
  } finally {
    finishing.open();
    await close();
  }
});

test('a message the worker took in mid-turn is part of the task the reviewer judges', async () => {
  const work = await repo();
  const writing = gate();
  const reached = gate();
  let reviewTask = '';
  let workerHeard = false;
  const worker: Provider = {
    id: 'claude',
    capabilities: ['shell', 'repo', 'write', 'judgement'],
    async send(messages: readonly Message[]): Promise<Turn> {
      const last = messages[messages.length - 1];
      if (last?.role === 'user' && lastUser(messages).includes('MID-POPRAVI')) {
        workerHeard = true;
        return { text: '', toolCalls: [{ id: 'd', name: 'done', input: { report: 'popravljeno' } }], stop: 'tools' };
      }
      if (last?.role === 'tool') return { text: '', toolCalls: [{ id: 'd0', name: 'done', input: { report: 'no news' } }], stop: 'tools' };
      reached.open();
      await writing.wait;
      return { text: '', toolCalls: [{ id: 'w', name: 'write', input: { path: 'src/a.ts', content: 'export const a = 2;\n' } }], stop: 'tools' };
    },
  };
  const supervisor: Provider = {
    id: 'gpt',
    capabilities: [],
    async send(messages: readonly Message[]): Promise<Turn> {
      const p = messages[0]?.content ?? '';
      if (p.includes('Give the agent its DIRECTION')) return reply('VERDICT: PROCEED\nDIRECTION: this is a question, do not change code');
      reviewTask = p;
      return reply('VERDICT: PASS');
    },
  };
  const { post, records, close } = await boot(worker, supervisor);
  try {
    const { id } = (await (await post('/api/session', { title: 't', workDir: work, scope: [] })).json()) as { id: string };
    const turn = post(`/api/session/${id}/send`, { text: 'fix the auth check in src/a.ts' });
    await reached.wait;
    assert.equal((await post(`/api/session/${id}/send`, { text: 'MID-POPRAVI ajde popravi' })).status, 200);
    writing.open();
    await turn;
    const recs = await records(id);
    assert.equal(recs.filter((r) => r.t === 'outcome').at(-1)?.status, 'done');
    // Taken in by the worker, not left queued: it reached the review through
    // heardMidTurn, not through the inbox.
    assert.equal(recs.filter((r) => r.t === 'flush').length, 0, 'the message joined the running turn');
    assert.ok(workerHeard, 'the worker read it before calling done');
    assert.match(reviewTask, /SAID LATER, WHILE THE WORK RAN[^\n]*\n- MID-POPRAVI ajde popravi/);
  } finally {
    writing.open();
    await close();
  }
});
