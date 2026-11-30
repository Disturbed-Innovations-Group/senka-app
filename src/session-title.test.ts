import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Store, type Record_ } from './state.ts';
import { resolveTitle, resolveTitleFrom } from './session-title.ts';

async function store(): Promise<Store> {
  return new Store(await mkdtemp(join(tmpdir(), 'senka-title-')));
}

const user = (text: string): Record_ => ({ t: 'user', at: '2026-09-20T00:00:00Z', text });

const renamed = (title: string): Record_ => ({
  t: 'rename',
  at: '2026-09-20T01:00:00Z',
  title,
});

// The rename MECHANISM itself is covered in rename.test.ts. What is pinned
// here is the seam this file adds to it: a stored name, however it got there,
// must never be overwritten by a derived one, and `list()` must carry the
// first message the derivation needs.

test('list() carries the first user message alongside the resolved title', async () => {
  const s = await store();
  const id = await s.create('untitled', '.', []);
  await s.append(id, user('  \n  measure this  \n'));
  await s.append(id, renamed('named by hand'));

  const [row] = await s.list();
  assert.equal(row?.title, 'named by hand');
  // Raw, not trimmed: state.ts reports what the log says and leaves the
  // shortening to the presentation rule in session-title.ts.
  assert.equal(row?.firstMessage, '  \n  measure this  \n');
});

test('a session renamed to a real name never derives over it', async () => {
  const s = await store();
  const id = await s.create('untitled', '.', []);
  await s.append(id, user('a first message that would otherwise become the name'));
  await s.append(id, renamed('Refund path'));

  const [row] = await s.list();
  const r = resolveTitleFrom(row?.title, row?.firstMessage);
  assert.deepEqual(r, { title: 'Refund path', derived: false });
});

test('a log with no rename still reports its head title to the resolver', async () => {
  const s = await store();
  const id = await s.create('original', '.', []);

  const [row] = await s.list();
  assert.equal(row?.title, 'original');
  // No first message yet, so there is nothing to derive from either.
  assert.deepEqual(resolveTitleFrom(row?.title, row?.firstMessage), {
    title: 'original',
    derived: false,
  });
});

test('a default title derives from the first message', () => {
  for (const stored of ['untitled', 'session', '', '  ']) {
    const r = resolveTitle(stored, [user('Fix the refund path')]);
    assert.deepEqual(r, { title: 'Fix the refund path', derived: true }, stored);
  }
});

test('a hand-typed title is never replaced', () => {
  // Measured across the 45 live logs: 25 titles are terse and test-shaped but
  // human-chosen. Deriving over them would be a second, unasked-for behaviour.
  for (const stored of ['par-1', 'crash2', 'proof-gate-live']) {
    const r = resolveTitle(stored, [user('something else entirely')]);
    assert.deepEqual(r, { title: stored, derived: false }, stored);
  }
});

test('a default with no user message stays the default', () => {
  assert.deepEqual(resolveTitle('untitled', []), { title: 'untitled', derived: false });
  assert.deepEqual(resolveTitleFrom('untitled', undefined), { title: 'untitled', derived: false });
});

test('an empty first message derives nothing rather than a blank name', () => {
  assert.deepEqual(resolveTitleFrom('untitled', '   \n  \n'), {
    title: 'untitled',
    derived: false,
  });
});

test('derivation takes the first non-empty line', () => {
  const r = resolveTitleFrom('untitled', '\n\n  the real first line\nand a second');
  assert.deepEqual(r, { title: 'the real first line', derived: true });
});

test('a long first line is cut on a word boundary and marked', () => {
  const long = 'This first message runs on well past what a narrow rail could ever show';
  const r = resolveTitleFrom('session', long);

  assert.equal(r.derived, true);
  assert.ok(r.title.length <= 49, `got ${r.title.length}: ${r.title}`);
  assert.ok(r.title.endsWith('…'));
  // Cut between words, so the name does not end mid-word.
  assert.ok(long.startsWith(r.title.slice(0, -1)));
  assert.ok(!r.title.slice(0, -1).endsWith(' '));
});

test('a single very long word is cut hard rather than vanishing', () => {
  const r = resolveTitleFrom('untitled', 'x'.repeat(200));
  assert.equal(r.derived, true);
  assert.equal(r.title, `${'x'.repeat(48)}…`);
});

test('a corrupt log never throws: a name is not worth taking the rail down', () => {
  // `Store.load` casts each parsed line to Record_ without validating, so a
  // hand-edited or truncated log can put anything in these fields. Measured
  // live before this guard: one such row threw inside /api/status, the whole
  // poll returned 500, and the panel reported "daemon unreachable" while the
  // daemon was healthy. Every one of these must resolve, not throw.
  for (const stored of [42, null, undefined, {}, ['a'], true]) {
    assert.doesNotThrow(() => resolveTitleFrom(stored, 'a real message'), String(stored));
  }
  for (const msg of [42, null, {}, ['a'], true]) {
    assert.doesNotThrow(() => resolveTitleFrom('untitled', msg), String(msg));
  }

  // A non-string title is treated as absent, so the row still derives a name
  // from its first message rather than rendering whatever the number was.
  assert.deepEqual(resolveTitleFrom(42, 'Fix the refund path'), {
    title: 'Fix the refund path',
    derived: true,
  });
  // A non-string message derives nothing and leaves the default standing.
  assert.deepEqual(resolveTitleFrom('untitled', 42), { title: 'untitled', derived: false });
});

test('a corrupt user record does not stop a session from resolving', () => {
  const bad = { t: 'user', at: '2026-09-20T00:00:00Z', text: 42 } as unknown as Record_;
  assert.doesNotThrow(() => resolveTitle('untitled', [bad]));
  assert.deepEqual(resolveTitle('untitled', [bad]), { title: 'untitled', derived: false });
});
