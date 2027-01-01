/**
 * The log keeps the order the records were made in.
 *
 * `append` awaits twice -- mkdir, then the write -- so two calls that are not
 * awaited by their caller interleave, and the second can reach the file first.
 * The daemon persists events fire-and-forget on purpose, so that is the normal
 * path rather than an edge case.
 *
 * Measured 2026-09-20 as a wrong ORDER, not a lost record: a worker sent two
 * plan updates in one turn and the reopened session showed the first list as
 * the latest state, so steps that had been finished appeared pending again. It
 * reproduced in about one full-suite run in three and never when its file ran
 * alone -- the shape of a bug that gets written off as a flaky test.
 *
 * The consequence is wider than plans. This log is replayed into the model's
 * conversation, where a tool_result landing before its tool_use is a malformed
 * exchange.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from './state.ts';

const root = () => mkdtemp(join(tmpdir(), 'senka-order-'));

const linesOf = async (dir: string, id: string): Promise<Record<string, unknown>[]> => {
  const raw = await readFile(join(dir, 'sessions', `${id}.jsonl`), 'utf8');
  return raw
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map((l) => JSON.parse(l) as Record<string, unknown>);
};

test('a conversation keeps one id and one category across reloads, including a legacy move', async () => {
  const dir = await root();
  const store = new Store(dir);
  const id = await store.create('old', dir, []);
  assert.equal((await store.load(id))?.chatSession, undefined);
  for (const chatSession of [true, false]) {
    await store.append(id, { t: 'mode', at: new Date().toISOString(), chatSession });
    await store.append(id, { t: 'mode', at: new Date().toISOString(), loop: true });
    const rows = await new Store(dir).list();
    assert.deepEqual(rows.map(r => [r.id, r.title, r.chatSession]), [[id, 'old', chatSession]]);
  }
});

test('a late rename queued behind removal cannot recreate a headerless session', async () => {
  const dir = await root();
  const changes: string[] = [];
  const store = new Store(dir, (kind) => changes.push(kind));
  const id = await store.create('old', dir, []);
  const other = await store.create('keep', dir, []);
  const removed = store.remove(id);
  const late = store.append(id, { t: 'rename', at: new Date().toISOString(), title: 'late' });
  await assert.rejects(late, { code: 'ENOENT' });
  assert.equal(await removed, true);
  assert.equal(await store.stamp(id), null);
  assert.deepEqual(changes, ['session', 'session', 'delete']);
  assert.equal((await store.load(other))?.title, 'keep');
});

test('appends that are never awaited still land in call order', async () => {
  // Exactly how the daemon writes: `void store.append(...)`, one after
  // another, with nothing awaiting them in between.
  const dir = await root();
  const store = new Store(dir);
  const id = await store.create('t', process.cwd(), []);

  const N = 40;
  for (let i = 0; i < N; i++) {
    void store.append(id, { t: 'assistant', at: new Date().toISOString(), provider: 'p', text: `msg-${i}` });
  }

  // Awaited through the queue: one more append settles behind all of them.
  await store.append(id, { t: 'assistant', at: new Date().toISOString(), provider: 'p', text: 'last' });

  const texts = (await linesOf(dir, id)).filter((r) => r['t'] === 'assistant').map((r) => r['text']);
  assert.deepEqual(
    texts,
    [...Array.from({ length: N }, (_, i) => `msg-${i}`), 'last'],
    'every record is present, in the order it was appended',
  );
});

test('plan updates are stored newest last, so reopening shows the latest state', async () => {
  // The exact failure measured: the reopened session read an EARLIER list as
  // the latest state, so finished steps appeared pending again.
  //
  // Six updates rather than the two that were measured. Checked by mutation:
  // with the queue removed, a two-update version of this test still passed --
  // two unawaited appends are too few for the interleaving to show, so it
  // would have been a test that stayed green while the bug was live.
  const dir = await root();
  const store = new Store(dir);
  const id = await store.create('t', process.cwd(), []);

  const states = ['pending', 'running', 'done'] as const;
  for (let i = 0; i < 6; i++) {
    void store.append(id, {
      t: 'plan',
      at: new Date().toISOString(),
      provider: 'p',
      // The first step's state walks the list, so each update is
      // distinguishable from every other one by content alone.
      steps: [
        { id: 's1', text: 'one', state: states[i % 3]!, note: `update-${i}` },
        { id: 's2', text: 'two', state: 'pending' },
      ],
    });
  }
  await store.append(id, { t: 'assistant', at: new Date().toISOString(), provider: 'p', text: 'settled' });

  const stored = (await linesOf(dir, id)).filter((r) => r['t'] === 'plan');
  assert.equal(stored.length, 6, 'every update was stored');

  const order = stored.map((r) => ((r['steps'] as { note?: string }[])[0]?.note ?? ''));
  assert.deepEqual(
    order,
    ['update-0', 'update-1', 'update-2', 'update-3', 'update-4', 'update-5'],
    'the updates are in the order they were made',
  );
});

test('a tool call is never stored after the result that answers it', async () => {
  // Reversed, this is a tool_result with no preceding tool_use -- which
  // vendors reject as a malformed conversation, and which reads as the
  // session being corrupt rather than as two writes racing.
  const dir = await root();
  const store = new Store(dir);
  const id = await store.create('t', process.cwd(), []);

  for (let i = 0; i < 20; i++) {
    void store.append(id, { t: 'tool', at: new Date().toISOString(), provider: 'p', name: 'read', input: {}, callId: `c${i}` });
    void store.append(id, { t: 'result', at: new Date().toISOString(), ok: true, detail: 'ok', callId: `c${i}` });
  }
  await store.append(id, { t: 'assistant', at: new Date().toISOString(), provider: 'p', text: 'done' });

  const records = await linesOf(dir, id);
  for (let i = 0; i < 20; i++) {
    const callAt = records.findIndex((r) => r['t'] === 'tool' && r['callId'] === `c${i}`);
    const resultAt = records.findIndex((r) => r['t'] === 'result' && r['callId'] === `c${i}`);
    assert.notEqual(callAt, -1, `call c${i} was stored`);
    assert.notEqual(resultAt, -1, `result c${i} was stored`);
    assert.ok(callAt < resultAt, `c${i}: the call is stored before its result (call ${callAt}, result ${resultAt})`);
  }
});

test('a failed write does not poison the writes that follow it', async () => {
  // The queue links on `.catch`, so one bad append must not silently stop
  // every later record for that session -- which would be a log that goes
  // quiet rather than one that reports a problem.
  const dir = await root();
  const store = new Store(dir);
  const id = await store.create('t', process.cwd(), []);

  // A record that cannot be serialised: JSON.stringify throws on a cycle.
  const cyclic: Record<string, unknown> = { t: 'assistant', at: '', provider: 'p', text: 'x' };
  cyclic['self'] = cyclic;
  await assert.rejects(
    () => store.append(id, cyclic as never),
    'the failure reaches the caller that made it',
  );

  await store.append(id, { t: 'assistant', at: new Date().toISOString(), provider: 'p', text: 'after' });
  const texts = (await linesOf(dir, id)).filter((r) => r['t'] === 'assistant').map((r) => r['text']);
  assert.deepEqual(texts, ['after'], 'the session kept writing');
});

test('two sessions do not queue behind each other', async () => {
  // The queue is per session. One session's slow write must not hold up
  // another's -- five parallel sessions are the normal case here.
  const dir = await root();
  const store = new Store(dir);
  const a = await store.create('a', process.cwd(), []);
  const b = await store.create('b', process.cwd(), []);

  await Promise.all([
    store.append(a, { t: 'assistant', at: new Date().toISOString(), provider: 'p', text: 'a1' }),
    store.append(b, { t: 'assistant', at: new Date().toISOString(), provider: 'p', text: 'b1' }),
    store.append(a, { t: 'assistant', at: new Date().toISOString(), provider: 'p', text: 'a2' }),
    store.append(b, { t: 'assistant', at: new Date().toISOString(), provider: 'p', text: 'b2' }),
  ]);

  assert.deepEqual(
    (await linesOf(dir, a)).filter((r) => r['t'] === 'assistant').map((r) => r['text']),
    ['a1', 'a2'],
  );
  assert.deepEqual(
    (await linesOf(dir, b)).filter((r) => r['t'] === 'assistant').map((r) => r['text']),
    ['b1', 'b2'],
  );
});
