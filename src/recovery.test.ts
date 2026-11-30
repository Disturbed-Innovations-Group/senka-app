/**
 * What happens to a turn the daemon did not live to finish.
 *
 * A turn writes the user's message first and its outcome last. A process that
 * dies in between leaves the first without the second, and nothing afterwards
 * ever says so -- the log reads as a question still being worked on, forever,
 * and the UI renders exactly that. A system that lies about its own state is
 * worse than one that stops.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, unfinished, closeInterrupted } from './state.ts';
import { Daemon } from './daemon.ts';

async function store(): Promise<Store> {
  return new Store(await mkdtemp(join(tmpdir(), 'senka-recover-')));
}

test('a turn cut off mid-work is recognised as unfinished', async () => {
  const s = await store();
  const id = await s.create('t', process.cwd(), []);
  await s.append(id, { t: 'user', at: '1', text: 'do the thing' });
  await s.append(id, { t: 'tool', at: '2', provider: 'claude', name: 'read', input: {}, callId: 'c1' });
  await s.append(id, { t: 'result', at: '3', ok: true, detail: 'contents', callId: 'c1' });
  // and then the process died: no outcome.

  assert.equal(unfinished((await s.load(id))!), true);
});

test('a completed turn is not', async () => {
  const s = await store();
  const id = await s.create('t', process.cwd(), []);
  await s.append(id, { t: 'user', at: '1', text: 'do it' });
  await s.append(id, { t: 'outcome', at: '2', provider: 'claude', status: 'done', report: 'did it' });

  assert.equal(unfinished((await s.load(id))!), false);
});

test('a turn that finished INSTANTLY is not called interrupted', async () => {
  // Both records can carry the same millisecond. Deciding by timestamp would
  // call a completed turn interrupted whenever the model answered fast, which
  // is the most common case for a short question.
  const s = await store();
  const id = await s.create('t', process.cwd(), []);
  const at = new Date().toISOString();
  await s.append(id, { t: 'user', at, text: 'hi' });
  await s.append(id, { t: 'outcome', at, provider: 'claude', status: 'done', report: 'hello' });

  assert.equal(unfinished((await s.load(id))!), false);
});

test('an interrupted turn followed by a NEW one is still interrupted', async () => {
  // Order matters, not counting: one answered turn does not excuse an earlier
  // unanswered one... but the LAST message is what the UI is waiting on.
  const s = await store();
  const id = await s.create('t', process.cwd(), []);
  await s.append(id, { t: 'user', at: '1', text: 'first' });
  await s.append(id, { t: 'outcome', at: '2', provider: 'claude', status: 'done', report: 'ok' });
  await s.append(id, { t: 'user', at: '3', text: 'second' });

  assert.equal(unfinished((await s.load(id))!), true, 'the second message has no answer');
});

test('a session that was never sent anything is not interrupted', async () => {
  const s = await store();
  assert.equal(unfinished((await s.load(await s.create('t', process.cwd(), [])))!), false);
});

test('closing writes a real outcome the client can render', async () => {
  const s = await store();
  const id = await s.create('t', process.cwd(), []);
  await s.append(id, { t: 'user', at: '1', text: 'do the thing' });

  const closed = await closeInterrupted(s);
  assert.deepEqual(closed, [id]);

  const snap = (await s.load(id))!;
  const last = snap.records[snap.records.length - 1];
  assert.equal(last?.t, 'outcome');
  assert.equal(last?.t === 'outcome' ? last.status : '', 'interrupted');
  assert.match(last?.t === 'outcome' ? last.report : '', /stopped while this turn was running/);
  assert.equal(unfinished(snap), false, 'and it is no longer unfinished');
});

test('closing is idempotent: a second run finds nothing', async () => {
  // The daemon restarts often. A second pass must not stack outcomes.
  const s = await store();
  const id = await s.create('t', process.cwd(), []);
  await s.append(id, { t: 'user', at: '1', text: 'x' });

  assert.deepEqual(await closeInterrupted(s), [id]);
  assert.deepEqual(await closeInterrupted(s), [], 'nothing left to close');
});

test('closing leaves finished sessions alone', async () => {
  const s = await store();
  const done = await s.create('done', process.cwd(), []);
  await s.append(done, { t: 'user', at: '1', text: 'x' });
  await s.append(done, { t: 'outcome', at: '2', provider: 'claude', status: 'done', report: 'y' });

  const before = (await s.load(done))!.records.length;
  assert.deepEqual(await closeInterrupted(s), []);
  assert.equal((await s.load(done))!.records.length, before, 'untouched');
});

test('the daemon closes interrupted turns before it accepts a connection', async () => {
  // End to end: a log left mid-turn by a dead process, then a fresh daemon over
  // the same state directory. The FIRST thing any client can observe must
  // already be the truth.
  const root = await mkdtemp(join(tmpdir(), 'senka-recover-e2e-'));
  const s = new Store(root);
  const id = await s.create('t', process.cwd(), []);
  await s.append(id, { t: 'user', at: '1', text: 'a turn nobody finished' });

  const daemon = new Daemon({ port: 0, stateRoot: root, providers: [], system: 'test' });
  const { port, close } = await daemon.start();
  try {
    const status = (await (await fetch(`http://127.0.0.1:${port}/api/status`)).json()) as {
      interrupted: readonly string[];
    };
    assert.deepEqual(status.interrupted, [id], 'status names which session died');

    const snap = (await (await fetch(`http://127.0.0.1:${port}/api/session/${id}`)).json()) as {
      records: readonly Record<string, unknown>[];
    };
    const last = snap.records.findLast((r) => r['t'] === 'outcome');
    assert.equal(last?.['status'], 'interrupted', 'the client sees a finished turn, not a spinner');
    assert.equal(snap.records.filter((r) => r['t'] === 'notice' && r['source'] === 'interruption').length, 1, 'the restart notice is visible before the first connection');
  } finally {
    await close();
  }
});

test('the interrupted turn is NOT retried', async () => {
  // A turn that died may already have written files, submitted a merge, spent
  // money. Re-running it unattended would repeat whichever part completed.
  const root = await mkdtemp(join(tmpdir(), 'senka-noretry-'));
  const s = new Store(root);
  const id = await s.create('t', process.cwd(), []);
  await s.append(id, { t: 'user', at: '1', text: 'delete the thing' });

  let called = false;
  const provider = {
    id: 'watcher',
    capabilities: [],
    async send() {
      called = true;
      return { text: 'x', toolCalls: [], stop: 'end' as const };
    },
  };

  const { close } = await new Daemon({ port: 0, stateRoot: root, providers: [provider], system: 't' }).start();
  try {
    assert.equal(called, false, 'no model was woken to redo the work');
  } finally {
    await close();
  }
});
