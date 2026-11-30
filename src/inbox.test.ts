/**
 * A message sent while a turn runs joins that turn (daemon.ts inbox).
 *
 * Asked for 2026-10-11: adding a sentence used to mean pressing Stop first.
 * What must hold:
 *   - the loop hands the message to the model between two complete steps, so
 *     no tool call is left without its result;
 *   - over HTTP the send is answered at once and the message is stored and
 *     reaches the RUNNING turn, which changes what the model does;
 *   - a message that lands after the loop's last step is not lost: it runs as
 *     a turn of its own, once, without being duplicated in its history;
 *   - Stop drops what is still queued instead of running it as a new turn,
 *     and no later turn's history carries what it dropped;
 *   - a turn run for a late message is marked in the log, so a daemon that
 *     dies during it is closed as interrupted on restart;
 *   - a run that is not a turn (a fan-out) still refuses it -- see
 *     fanout-daemon.test.ts.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runAgentLoop } from './agent-loop.ts';
import { Daemon } from './daemon.ts';
import type { Message, Provider, Turn } from './providers.ts';
import { Store, closeInterrupted, toMessages, unfinished } from './state.ts';
import type { Record_, SessionSnapshot } from './state.ts';
import { originalTask } from './fix-it.ts';

const say = (text: string): Turn => ({ text, toolCalls: [], stop: 'end' });
const read = (path: string): Turn => ({
  text: '',
  toolCalls: [{ id: `r${Math.random().toString(36).slice(2, 8)}`, name: 'read', input: { path } }],
  stop: 'tools',
});

/** Every call has its result right after it: the pairing a vendor rejects when broken. */
function pairsIntact(messages: readonly Message[]): boolean {
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]!;
    for (const c of m.toolCalls ?? []) {
      const next = messages.slice(i + 1, i + 1 + (m.toolCalls?.length ?? 0));
      if (!next.some((n) => n.role === 'tool' && n.toolCallId === c.id)) return false;
    }
  }
  return true;
}

test('the loop hands an inbox message to the model after the step that was running, as a user message', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-inbox-'));
  await writeFile(join(dir, 'a.txt'), 'alpha');
  const seen: Message[][] = [];
  let pending: Message[] = [];
  const provider: Provider = {
    id: 'fake',
    capabilities: ['shell', 'write'],
    async send(messages): Promise<Turn> {
      seen.push([...messages]);
      if (seen.length === 1) {
        // The person types while this step runs.
        pending = [{ role: 'user', content: 'ALSO: say banana' }];
        return read('a.txt');
      }
      const told = messages.some((m) => m.role === 'user' && m.content.includes('say banana'));
      return say(told ? 'banana' : 'no news');
    },
  };
  const events: string[] = [];
  const out = await runAgentLoop({
    provider,
    ctx: { workDir: dir, scope: [] },
    system: 'test',
    task: 'read a.txt',
    takeInbox: async () => {
      const got = pending;
      pending = [];
      return got;
    },
    onEvent: (e) => {
      if (e.toolName === 'inbox') events.push(e.detail);
    },
  });

  assert.equal(out.status, 'done');
  assert.equal(out.report, 'banana', 'the model acted on the message it got mid-turn');
  const second = seen[1]!;
  const at = second.findIndex((m) => m.role === 'user' && m.content.includes('say banana'));
  assert.ok(at > 0, 'the message reached the second step');
  assert.equal(second[at - 1]!.role, 'tool', 'after the first step\'s result, not inside it');
  assert.ok(pairsIntact(second), 'no call left without its result');
  assert.deepEqual(events, ['your new message reached the worker']);
});

async function boot(provider: Provider): Promise<{ base: string; close: () => Promise<void> }> {
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-inbox-state-'));
  const daemon = new Daemon({ port: 0, stateRoot, providers: [provider], system: 'test system' });
  const { port, close } = await daemon.start();
  return { base: `http://127.0.0.1:${port}`, close };
}

const post = (url: string, body: unknown): Promise<Response> =>
  fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

type Rec = Record<string, unknown>;
const records = async (base: string, id: string): Promise<readonly Rec[]> =>
  ((await (await fetch(`${base}/api/session/${id}`)).json()) as { records: readonly Rec[] }).records;

/** A gate the test opens: the provider's first call waits on it. */
function gate(): { open: () => void; wait: Promise<void> } {
  let open!: () => void;
  const wait = new Promise<void>((r) => (open = r));
  return { open, wait };
}

test('over HTTP: a message sent while the turn works is answered at once and changes what the running turn does', async () => {
  const work = await mkdtemp(join(tmpdir(), 'senka-inbox-work-'));
  await writeFile(join(work, 'a.txt'), 'alpha');
  const first = gate();
  const called = gate();
  const seen: Message[][] = [];
  const provider: Provider = {
    id: 'alpha',
    capabilities: ['shell', 'write'],
    async send(messages): Promise<Turn> {
      seen.push([...messages]);
      if (!messages.some((m) => m.role === 'tool')) {
        called.open();
        await first.wait;
        return read('a.txt');
      }
      return say(messages.some((m) => m.role === 'user' && m.content.includes('ALSO-X')) ? 'saw ALSO-X' : 'missed it');
    },
  };
  const { base, close } = await boot(provider);
  try {
    const { id } = (await (await post(`${base}/api/session`, { title: 't', workDir: work, scope: [] })).json()) as { id: string };
    const turn = post(`${base}/api/session/${id}/send`, { text: 'start reading' });
    await called.wait;

    const t0 = Date.now();
    const added = await post(`${base}/api/session/${id}/send`, { text: 'ALSO-X please' });
    assert.equal(added.status, 200, 'accepted, not refused as "already running a turn"');
    assert.ok(Date.now() - t0 < 2000, 'answered at once, not after the running turn');
    // Stored and visible before the worker has even taken it.
    assert.ok((await records(base, id)).some((r) => r['t'] === 'user' && r['text'] === 'ALSO-X please' && r['midTurn'] === true));

    first.open();
    assert.equal((await turn).status, 200);

    const recs = await records(base, id);
    const outcomes = recs.filter((r) => r['t'] === 'outcome');
    assert.equal(outcomes.length, 1, 'one turn: the message joined it rather than starting another');
    assert.equal(outcomes[0]!['report'], 'saw ALSO-X');
    const last = seen[seen.length - 1]!;
    assert.ok(pairsIntact(last), 'the history the model got has every call paired');
  } finally {
    first.open();
    await close();
  }
});

test('over HTTP: a message that lands after the last step runs as its own turn, once', async () => {
  const work = await mkdtemp(join(tmpdir(), 'senka-inbox-work-'));
  const first = gate();
  const called = gate();
  const seen: Message[][] = [];
  const provider: Provider = {
    id: 'alpha',
    capabilities: ['shell', 'write'],
    async send(messages): Promise<Turn> {
      seen.push([...messages]);
      const lastUser = [...messages].reverse().find((m) => m.role === 'user')?.content ?? '';
      if (lastUser.includes('LATE')) return say('handled LATE');
      called.open();
      // The final answer is being written when the person sends: there is no
      // next step for the loop to hand it to.
      await first.wait;
      return say('first done');
    },
  };
  const { base, close } = await boot(provider);
  try {
    const { id } = (await (await post(`${base}/api/session`, { title: 't', workDir: work, scope: [] })).json()) as { id: string };
    const turn = post(`${base}/api/session/${id}/send`, { text: 'start' });
    await called.wait;
    assert.equal((await post(`${base}/api/session/${id}/send`, { text: 'LATE addition' })).status, 200);
    first.open();
    await turn;

    let outcomes: Rec[] = [];
    for (const t0 = Date.now(); Date.now() - t0 < 10_000; ) {
      outcomes = (await records(base, id)).filter((r) => r['t'] === 'outcome');
      if (outcomes.length >= 2) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.deepEqual(outcomes.map((o) => o['report']), ['first done', 'handled LATE'], 'the late message was not lost');

    const flushed = seen.find((ms) => ([...ms].reverse().find((m) => m.role === 'user')?.content ?? '').includes('LATE'))!;
    assert.equal(
      flushed.filter((m) => m.role === 'user' && m.content.includes('LATE addition')).length,
      1,
      'handed once: not also replayed from the stored record',
    );
    const users = (await records(base, id)).filter((r) => r['t'] === 'user' && r['text'] === 'LATE addition');
    assert.equal(users.length, 1, 'stored once');
  } finally {
    first.open();
    await close();
  }
});

async function bootAt(stateRoot: string, provider: Provider): Promise<{ base: string; close: () => Promise<void> }> {
  const daemon = new Daemon({ port: 0, stateRoot, providers: [provider], system: 'test system' });
  const { port, close } = await daemon.start();
  return { base: `http://127.0.0.1:${port}`, close };
}

test('Stop with a message still queued stops: the message is dropped, no turn starts for it', async () => {
  const work = await mkdtemp(join(tmpdir(), 'senka-inbox-work-'));
  await writeFile(join(work, 'a.txt'), 'alpha');
  const first = gate();
  const called = gate();
  const seen: Message[][] = [];
  const provider: Provider = {
    id: 'alpha',
    capabilities: ['shell', 'write'],
    async send(messages): Promise<Turn> {
      seen.push([...messages]);
      const lastUser = [...messages].reverse().find((m) => m.role === 'user')?.content ?? '';
      if (lastUser.includes('NEXT-Z')) return say('next done');
      called.open();
      await first.wait;
      return read('a.txt');
    },
  };
  const { base, close } = await boot(provider);
  try {
    const { id } = (await (await post(`${base}/api/session`, { title: 't', workDir: work, scope: [] })).json()) as { id: string };
    const turn = post(`${base}/api/session/${id}/send`, { text: 'start reading' });
    await called.wait;
    assert.equal((await post(`${base}/api/session/${id}/send`, { text: 'QUEUED-Y' })).status, 200);
    // Stored before Stop, as it would be: the person sees what they wrote.
    for (const t0 = Date.now(); Date.now() - t0 < 5000; ) {
      if ((await records(base, id)).some((r) => r['t'] === 'user' && r['text'] === 'QUEUED-Y')) break;
      await new Promise((r) => setTimeout(r, 20));
    }

    const stopped = (await (await post(`${base}/api/session/${id}/stop`, {})).json()) as { wasRunning: boolean; dropped?: number };
    assert.deepEqual(stopped, { wasRunning: true, dropped: 1 }, 'the queued message is named as dropped');
    first.open();
    assert.equal((await turn).status, 200);

    // Long enough for a flush turn (or its 1 s retry) to have started.
    await new Promise((r) => setTimeout(r, 1500));
    const recs = await records(base, id);
    const outcomes = recs.filter((r) => r['t'] === 'outcome');
    assert.deepEqual(outcomes.map((o) => o['status']), ['stopped'], 'one turn, stopped -- nothing started after Stop');
    assert.equal(recs.filter((r) => r['t'] === 'flush').length, 0, 'no turn began for the dropped message');
    assert.ok(
      !seen.some((ms) => ms.some((m) => m.role === 'user' && m.content.includes('QUEUED-Y'))),
      'the worker never got the dropped message',
    );
    // Idle: a stop now finds nothing running.
    assert.deepEqual(await (await post(`${base}/api/session/${id}/stop`, {})).json(), { wasRunning: false });

    // Kept in the log for the person, and marked as never handed over.
    const queuedRec = recs.find((r) => r['t'] === 'user' && r['text'] === 'QUEUED-Y');
    assert.ok(queuedRec !== undefined, 'the dropped message stays in the log');
    const marks = recs.filter((r) => r['t'] === 'dropped');
    assert.equal(marks.length, 1, 'one dropped record');
    assert.deepEqual(marks[0]!['ats'], [queuedRec['at']], 'naming exactly that message');

    // The next turn's history does not carry it.
    assert.equal((await post(`${base}/api/session/${id}/send`, { text: 'NEXT-Z go' })).status, 200);
    const next = seen.find((ms) => ([...ms].reverse().find((m) => m.role === 'user')?.content ?? '').includes('NEXT-Z'));
    assert.ok(next !== undefined, 'the next turn reached the model');
    assert.ok(next.some((m) => m.role === 'user' && m.content.includes('start reading')), 'earlier history is still there');
    assert.ok(
      !next.some((m) => m.role === 'user' && m.content.includes('QUEUED-Y')),
      'the message Stop dropped is not in the history the next turn is handed',
    );
    assert.deepEqual(
      (await records(base, id)).filter((r) => r['t'] === 'outcome').map((o) => o['report']).slice(-1),
      ['next done'],
    );
  } finally {
    first.open();
    await close();
  }
});

test('a daemon that dies during a turn run for a late message leaves it closed as interrupted on restart', async () => {
  const work = await mkdtemp(join(tmpdir(), 'senka-inbox-work-'));
  const root = await mkdtemp(join(tmpdir(), 'senka-inbox-state-'));
  const first = gate();
  const called = gate();
  const lateRunning = gate();
  const never = gate();
  const provider: Provider = {
    id: 'alpha',
    capabilities: ['shell', 'write'],
    async send(messages): Promise<Turn> {
      const lastUser = [...messages].reverse().find((m) => m.role === 'user')?.content ?? '';
      if (lastUser.includes('LATE')) {
        // The flush turn is under way when the "crash" is taken.
        lateRunning.open();
        await never.wait;
        return say('late done');
      }
      called.open();
      await first.wait;
      return say('first done');
    },
  };
  const { base, close } = await bootAt(root, provider);
  const copy = await mkdtemp(join(tmpdir(), 'senka-inbox-crash-'));
  let id = '';
  try {
    ({ id } = (await (await post(`${base}/api/session`, { title: 't', workDir: work, scope: [] })).json()) as { id: string });
    const turn = post(`${base}/api/session/${id}/send`, { text: 'start' });
    await called.wait;
    assert.equal((await post(`${base}/api/session/${id}/send`, { text: 'LATE addition' })).status, 200);
    first.open();
    await turn;
    await lateRunning.wait;

    const live = await records(base, id);
    const firstOutcome = live.findIndex((r) => r['t'] === 'outcome');
    const flush = live.findIndex((r) => r['t'] === 'flush');
    assert.ok(firstOutcome >= 0 && flush > firstOutcome, 'the late turn marked its start after the previous outcome');
    // The state directory exactly as a process killed right now leaves it.
    await cp(root, copy, { recursive: true });
  } finally {
    never.open();
    await close();
  }

  // Raw log: open before recovery, closed after, idempotently.
  const s = new Store(copy);
  assert.equal(unfinished((await s.load(id))!), true, 'the late turn is seen as open');

  // A fresh daemon over the crashed state: the first thing a client sees is the truth.
  const fresh = await bootAt(copy, provider);
  try {
    const status = (await (await fetch(`${fresh.base}/api/status`)).json()) as { interrupted: readonly string[] };
    assert.deepEqual(status.interrupted, [id], 'startup recovery names the session');
    const recs = await records(fresh.base, id);
    const last = recs.findLast((r) => r['t'] === 'outcome');
    assert.equal(last?.['status'], 'interrupted');
    const notices = recs.filter((r) => r['t'] === 'notice' && r['source'] === 'interruption');
    assert.equal(notices.length, 1, 'the restart notice is recorded once');
    assert.match(String(notices[0]?.['detail']), /Senka restarted while this work was running and cut it off/);
    assert.equal(recs.filter((r) => r['t'] === 'user' && r['text'] === 'LATE addition').length, 1, 'the message is in the log once');
    assert.equal(unfinished((await s.load(id))!), false);
    assert.deepEqual(await closeInterrupted(s), [], 'nothing left to close');
  } finally {
    await fresh.close();
  }
});

test('toMessages and the fix-it task leave out what Stop dropped, whichever record landed first', () => {
  const recs: Record_[] = [
    { t: 'user', at: '2026-10-11T10:00:00.000Z', text: 'the task' },
    // Order-free: the dropped mark may be written before the message's own record.
    { t: 'dropped', at: '2026-10-11T10:00:02.000Z', ats: ['2026-10-11T10:00:01.000Z'] },
    { t: 'user', at: '2026-10-11T10:00:01.000Z', text: 'DROPPED-W', midTurn: true },
    { t: 'user', at: '2026-10-11T10:00:01.500Z', text: 'TAKEN-V', midTurn: true },
    { t: 'outcome', at: '2026-10-11T10:00:03.000Z', provider: 'alpha', status: 'stopped', report: 'stopped' },
  ];
  const ms = toMessages({ records: recs } as unknown as SessionSnapshot);
  const users = ms.filter((m) => m.role === 'user').map((m) => m.content);
  assert.ok(users.includes('the task'));
  assert.ok(users.includes('TAKEN-V'), 'a message the worker was handed stays history');
  assert.ok(!users.includes('DROPPED-W'), 'the dropped one is not');
  assert.equal(originalTask(recs.filter((r) => !(r.t === 'user' && r.text === 'TAKEN-V'))), 'the task', 'nor is it the task a fix-it continues');
});
