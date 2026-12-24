/** Production measurements share one persisted record per session. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, isProductionLine } from './state.ts';

test('a new measurement replaces the persisted value for its own session', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'senka-prodline-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new Store(root);
  const id = await store.create('x', tmpdir(), []);
  const other = await store.create('y', tmpdir(), []);
  const first = { t: 'outcome', at: '2026-12-22T10:01:00Z', provider: 'merge', status: 'production-unconfirmed', report: 'Production not confirmed' } as const;
  const latest = { ...first, at: '2026-12-22T10:03:00Z', status: 'merge-landed', report: 'Ship it succeeded -- measured live' };
  await store.append(id, { t: 'outcome', at: '2026-12-22T10:00:00Z', provider: 'claude', status: 'done', report: 'the work' });
  await store.append(id, first);
  await store.append(other, { ...first, productionAfter: 99 });
  const otherLog = join(root, 'sessions', `${other}.jsonl`);
  const before = await readFile(otherLog, 'utf8');
  assert.doesNotMatch(before, /productionAfter/, 'a copied measurement takes its position in the new log');
  const reader = new Store(root);
  await reader.load(id); // An already populated read cache must see the replacement.

  await Promise.all([
    store.append(id, { t: 'outcome', at: '2026-12-22T10:02:00Z', provider: 'merge', status: 'merge-failed', report: 'merge needs you' }),
    store.append(id, latest),
  ]);

  assert.equal(await readFile(otherLog, 'utf8'), before);
  const raw = (await reader.allRecords(id))!;
  assert.equal(raw.filter(isProductionLine).length, 1);
  assert.equal(raw[2]?.t === 'outcome' && raw[2].report, latest.report);
  const snapshot = (await reader.load(id))!;
  assert.deepEqual(snapshot.recordNos, [0, 1, 3, 2], 'existing history references stay valid');
  for (const records of [snapshot.records, (await reader.conversation(id))!]) {
    assert.deepEqual(records.flatMap((r) => r.t === 'outcome' ? [r.report] : []),
      ['the work', 'merge needs you', latest.report]);
  }
});

test('updating a legacy log replaces its newest measurement and preserves the archived history', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'senka-prodline-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new Store(root);
  const id = await store.create('old', tmpdir(), []);
  const first = { t: 'outcome', at: '2026-12-22T10:01:00Z', provider: 'merge', status: 'production-unmeasured', report: 'No measurement yet' } as const;
  const second = { ...first, at: '2026-12-22T10:02:00Z', status: 'production-unconfirmed', report: 'Production not confirmed' };
  await appendFile(join(root, 'sessions', `${id}.jsonl`), `${JSON.stringify(first)}\n${JSON.stringify(second)}\n`);
  const latest = { ...first, at: '2026-12-22T10:03:00Z', status: 'merge-landed', report: 'Ship it succeeded -- measured live' };
  await store.append(id, latest);
  const reports = (records: Awaited<ReturnType<Store['allRecords']>>) =>
    records!.flatMap((r) => r.t === 'outcome' && isProductionLine(r) ? [r.report] : []);
  assert.deepEqual(reports(await store.allRecords(id)), [first.report, latest.report]);
  assert.deepEqual(reports(await store.conversation(id)), [latest.report]);
});

test('the Media rail: one session\'s own made files only, newest first, once each', async () => {
  const { railMedia } = await import('./media-links.ts');
  const root = await mkdtemp(join(tmpdir(), 'senka-mrail-'));
  const store = new Store(root);
  const a = await store.create('a', tmpdir(), []);
  const b = await store.create('b', tmpdir(), []);
  const c = await store.create('c', tmpdir(), []);
  await store.append(a, { t: 'outcome', at: '2026-12-22T10:00:00Z', provider: 'claude', status: 'done', report: 'x', media: [{ url: 'https://h/dl/1.png', kind: 'image' }, { url: 'https://h/p/page', kind: 'page' }] } as never);
  await store.append(b, { t: 'outcome', at: '2026-12-22T11:00:00Z', provider: 'claude', status: 'done', report: 'y', media: [{ url: 'https://h/dl/2.mp4', kind: 'video' }, { url: 'https://h/dl/1.png', kind: 'image' }] } as never);
  await store.append(c, { t: 'outcome', at: '2026-12-22T12:00:00Z', provider: 'claude', status: 'done', report: 'z', media: [{ url: 'https://h/dl/3.png', kind: 'image' }] } as never);
  const only = (s: string) => railMedia(join(root, 'sessions'), (id) => id === s);
  assert.deepEqual((await only(a)).map((m) => [m.url, m.session]), [['https://h/dl/1.png', a]]);
  assert.deepEqual((await only(b)).map((m) => [m.url, m.session]), [['https://h/dl/2.mp4', b], ['https://h/dl/1.png', b]]);
  assert.deepEqual((await only(c)).map((m) => m.url), ['https://h/dl/3.png']);
  assert.deepEqual(await only('../' + a), [], 'a path in the id reaches no log');
});

test('a file of session B is not reachable with session A\'s link or without a signature', async (t) => {
  const { dlPath, dlResolve } = await import('./downloads.ts');
  const root = await mkdtemp(join(tmpdir(), 'senka-dl-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const fileA = join(root, '2026-12-23', 'a-aaaaaaaa', 'a.png');
  const relB = '2026-12-23/b-bbbbbbbb/b.png';
  const sigA = new URL('http://x' + dlPath('k', root, fileA)).searchParams.get('s') ?? '';
  assert.equal(dlResolve('k', root, relB, sigA), null, "A's signature opens no file of B");
  assert.equal(dlResolve('k', root, relB, ''), null, 'no signature opens nothing');
  assert.equal(dlResolve('k', root, '2026-12-23/a-aaaaaaaa/a.png', sigA), fileA, "A's own link still opens A's file");
});

test('the Media list of session B is refused with session A\'s key, with no key, and with B\'s id alone', async () => {
  const { sessionMediaKey, sessionMediaKeyOk } = await import('./downloads.ts');
  const secret = 'daemon-token';
  const keyA = sessionMediaKey(secret, 'session-a');
  assert.equal(sessionMediaKeyOk(secret, 'session-a', keyA), true);
  assert.equal(sessionMediaKeyOk(secret, 'session-b', keyA), false);
  assert.equal(sessionMediaKeyOk(secret, 'session-b', ''), false);
  assert.equal(sessionMediaKeyOk(secret, '', sessionMediaKey(secret, '')), false);
  assert.equal(sessionMediaKeyOk('other-token', 'session-a', keyA), false);
});
