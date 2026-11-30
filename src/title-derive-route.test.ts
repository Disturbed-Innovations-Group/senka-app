/**
 * What the rail is served for a session nobody named.
 *
 * The rename route and record are main's and are covered in rename.test.ts.
 * This is the seam added on top: a default-titled session reads as its first
 * message, the guess is flagged, keeping it goes through that SAME rename
 * route, and one unreadable log cannot take the status poll down.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Daemon } from './daemon.ts';
import { Store } from './state.ts';
import type { Provider } from './providers.ts';

const provider: Provider = {
  id: 'stub',
  label: 'STUB',
  capabilities: ['shell'],
  async send() {
    return { text: 'ok', toolCalls: [], stop: 'end' as const };
  },
};

async function boot() {
  const stateRoot = await mkdtemp(join(tmpdir(), 'fable-derive-'));
  const daemon = new Daemon({ port: 0, stateRoot, providers: [provider], system: 'test' });
  const { port, close } = await daemon.start();
  // A second Store over the same directory, for writing the fixtures a turn
  // would otherwise produce. The daemon's own store is private, and reaching
  // into it would be the test knowing more than a client can.
  return { store: new Store(stateRoot), base: `http://127.0.0.1:${port}`, close };
}

const post = async (url: string, body: unknown) =>
  fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

const make = async (base: string, title?: string): Promise<string> => {
  const r = await post(`${base}/api/session`, {
    ...(title === undefined ? {} : { title }),
    workDir: '.',
    scope: [],
  });
  return ((await r.json()) as { id: string }).id;
};

type Row = { id: string; title: string; titleDerived: boolean; unreadable?: boolean };
const rail = async (base: string): Promise<Row[]> =>
  ((await fetch(`${base}/api/status`).then((x) => x.json())) as { sessions: Row[] }).sessions;

test('a default-titled session reads as its first message, flagged as a guess', async (t) => {
  const { base, close, store } = await boot();
  t.after(close);

  const id = await make(base);
  await store.append(id, {
    t: 'user',
    at: new Date().toISOString(),
    text: 'Fix the refund path\nand then the rest',
  });

  const row = (await rail(base)).find((s) => s.id === id);
  // The FIRST LINE only -- a rail row is a name, not a paragraph.
  assert.equal(row?.title, 'Fix the refund path');
  assert.equal(row?.titleDerived, true);
});

test('keeping a derived name goes through the rename route and clears the flag', async (t) => {
  const { base, close, store } = await boot();
  t.after(close);

  const id = await make(base);
  await store.append(id, { t: 'user', at: new Date().toISOString(), text: 'Popravi refund put' });

  const before = (await rail(base)).find((s) => s.id === id);
  assert.equal(before?.titleDerived, true);

  // Click-to-keep sends the derived name back UNCHANGED. It must be stored,
  // not treated as a no-op: that is the whole affordance.
  const r = await post(`${base}/api/session/${id}/rename`, { title: before?.title });
  assert.equal(r.status, 200);

  const after = (await rail(base)).find((s) => s.id === id);
  assert.equal(after?.title, 'Popravi refund put');
  assert.equal(after?.titleDerived, false);

  // Exactly one rename record, and no `title` record anywhere: this branch
  // must not have reintroduced a second mechanism for the same thing.
  const snap = await store.load(id);
  assert.equal(snap?.records.filter((x) => x.t === 'rename').length, 1);
  assert.equal(snap?.records.some((x) => (x as { t: string }).t === 'title'), false);
});

test('a hand-typed name is never replaced by a derived one', async (t) => {
  const { base, close, store } = await boot();
  t.after(close);

  const id = await make(base, 'par-1');
  await store.append(id, { t: 'user', at: new Date().toISOString(), text: 'anything at all' });

  const row = (await rail(base)).find((s) => s.id === id);
  assert.equal(row?.title, 'par-1');
  assert.equal(row?.titleDerived, false);
});

test('the single-session GET resolves the same name as the rail', async (t) => {
  const { base, close, store } = await boot();
  t.after(close);

  const id = await make(base);
  await store.append(id, { t: 'user', at: new Date().toISOString(), text: 'One place to look' });

  const snap = (await fetch(`${base}/api/session/${id}`).then((x) => x.json())) as {
    title: string;
    titleDerived: boolean;
  };
  assert.equal(snap.title, 'One place to look');
  assert.equal(snap.titleDerived, true);
  // The fields main added to this route must survive the change.
  const full = (await fetch(`${base}/api/session/${id}`).then((x) => x.json())) as Record<
    string,
    unknown
  >;
  assert.ok('branch' in full, 'branch must still be served');
  assert.ok('cost' in full, 'cost must still be served');
});

test('one unreadable log does not take the whole poll down', async (t) => {
  const { base, close, store } = await boot();
  t.after(close);

  const healthy = await make(base, 'still here');
  const broken = await make(base);
  // The shape a hand-edited or truncated log produces. `Store.load` casts
  // without validating, so this reaches the resolver as a record.
  await store.append(broken, {
    t: 'user',
    at: new Date().toISOString(),
    text: 42,
  } as unknown as Parameters<typeof store.append>[1]);

  const r = await fetch(`${base}/api/status`);
  // Measured before the resolver was made total: this was a 500, and the
  // panel renders a failed status poll as "daemon unreachable" -- an empty
  // rail and a diagnosis pointing at a daemon that is working.
  assert.equal(r.status, 200);

  const rows = ((await r.json()) as { sessions: Row[] }).sessions;
  assert.equal(rows.find((s) => s.id === healthy)?.title, 'still here');

  // Still listed, and readable: a non-string message is nothing to derive
  // from rather than a throw, so it degrades to the stored default.
  const row = rows.find((s) => s.id === broken);
  assert.ok(row, 'the unreadable session must still be listed');
  assert.equal(row?.title, 'untitled');
  assert.equal(row?.titleDerived, false);
});
