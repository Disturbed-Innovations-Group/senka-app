import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, appendFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ShortMemo } from './short-memo.ts';
import { Store } from './state.ts';

test('one question in flight is shared, however long it takes', async () => {
  let t = 0;
  const memo = new ShortMemo<number>(1000, () => t);
  let asked = 0;
  let release!: (v: number) => void;
  const ask = () => { asked++; return new Promise<number>((r) => { release = r; }); };
  const a = memo.get('k', ask);
  t = 5000; // far past the time limit, still in flight
  const b = memo.get('k', ask);
  release(7);
  assert.equal(await a, 7);
  assert.equal(await b, 7);
  assert.equal(asked, 1);
});

test('an answer is kept for the time limit, then asked again', async () => {
  let t = 0;
  const memo = new ShortMemo<number>(1000, () => t);
  let asked = 0;
  const ask = async () => ++asked;
  assert.equal(await memo.get('k', ask), 1);
  t = 999;
  assert.equal(await memo.get('k', ask), 1);
  t = 2000;
  assert.equal(await memo.get('k', ask), 2);
  assert.equal(await memo.get('other', ask), 3, 'another key is its own question');
});

test('a failed question is not kept', async () => {
  const memo = new ShortMemo<number>(60_000);
  await assert.rejects(memo.get('k', async () => { throw new Error('git died'); }));
  assert.equal(await memo.get('k', async () => 4), 4);
});

test('a session log read twice unchanged is the same records; an append is seen', async () => {
  const root = await mkdtemp(join(tmpdir(), 'senka-parse-cache-'));
  try {
    const store = new Store(root);
    const id = await store.create('t', root, []);
    const first = await store.load(id);
    await store.append(id, { t: 'user', at: new Date().toISOString(), text: 'hello' } as never);
    const second = await store.load(id);
    assert.equal(second!.records.length, first!.records.length + 1, 'the append is not hidden by the cache');

    // A copy each time: a caller changing its array must not change the next load.
    (second!.records as unknown[]).length = 0;
    const third = await store.load(id);
    assert.equal(third!.records.length, first!.records.length + 1);

    // A write the store did not make -- another process -- is seen too.
    await mkdir(join(root, 'sessions'), { recursive: true });
    await appendFile(join(root, 'sessions', `${id}.jsonl`), `${JSON.stringify({ t: 'user', at: '', text: 'x' })}\n`);
    assert.equal((await store.load(id))!.records.length, first!.records.length + 2);

    assert.equal(await store.remove(id), true);
    assert.equal(await store.load(id), null, 'a removed session is gone, not served from memory');
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
