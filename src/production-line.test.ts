/**
 * One production line per session (owner, 2026-12-22): each live measurement is
 * written as a new record, but every reader sees only the newest -- two
 * measurements leave exactly one line with the last value, and nothing else goes.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, isProductionLine } from './state.ts';

test('two measurements leave exactly one production line, the last one', async () => {
  const store = new Store(await mkdtemp(join(tmpdir(), 'senka-prodline-')));
  const id = await store.create('x', tmpdir(), []);
  await store.append(id, { t: 'outcome', at: '2026-12-22T10:00:00Z', provider: 'claude', status: 'done', report: 'the work' });
  await store.append(id, { t: 'outcome', at: '2026-12-22T10:01:00Z', provider: 'merge', status: 'merge-landed', report: 'Ship it succeeded -- main ... (a at 11111111), measured live' });
  await store.append(id, { t: 'outcome', at: '2026-12-22T10:02:00Z', provider: 'merge', status: 'merge-failed', report: 'merge needs you' });
  await store.append(id, { t: 'outcome', at: '2026-12-22T10:03:00Z', provider: 'merge', status: 'merge-landed', report: 'Ship it succeeded -- main ... (a at 22222222), measured live' });
  for (const records of [(await store.load(id))!.records, (await store.conversation(id))!]) {
    const lines = records.filter(isProductionLine);
    assert.equal(lines.length, 1);
    assert.match(lines[0]!.t === 'outcome' ? lines[0]!.report : '', /22222222/);
    const others = records.filter((r) => r.t === 'outcome' && !isProductionLine(r)).map((r) => (r.t === 'outcome' ? r.report : ''));
    assert.deepEqual(others, ['the work', 'merge needs you'], 'every other record stays');
  }
});

test('the Media rail: made files of every session, newest first, once each, nothing hidden', async () => {
  const { railMedia } = await import('./media-links.ts');
  const root = await mkdtemp(join(tmpdir(), 'senka-mrail-'));
  const store = new Store(root);
  const a = await store.create('a', tmpdir(), []);
  const b = await store.create('b', tmpdir(), []);
  const c = await store.create('c', tmpdir(), []);
  await store.append(a, { t: 'outcome', at: '2026-12-22T10:00:00Z', provider: 'claude', status: 'done', report: 'x', media: [{ url: 'https://h/dl/1.png', kind: 'image' }, { url: 'https://h/p/page', kind: 'page' }] } as never);
  await store.append(b, { t: 'outcome', at: '2026-12-22T11:00:00Z', provider: 'claude', status: 'done', report: 'y', media: [{ url: 'https://h/dl/2.mp4', kind: 'video' }, { url: 'https://h/dl/1.png', kind: 'image' }] } as never);
  await store.append(c, { t: 'outcome', at: '2026-12-22T12:00:00Z', provider: 'claude', status: 'done', report: 'z', media: [{ url: 'https://h/dl/3.png', kind: 'image' }] } as never);
  const items = await railMedia(join(root, 'sessions'), (id) => id !== c);
  assert.deepEqual(items.map((m) => [m.url, m.session]), [['https://h/dl/2.mp4', b], ['https://h/dl/1.png', b]]);
});
