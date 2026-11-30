/**
 * Rewind is measured on real files through the real tool path: a worker's
 * `write`/`edit` goes through `execute`, which records the checkpoint, and the
 * rewind is judged by what is on disk afterwards -- not by what the module
 * reports it did.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Checkpoints } from './checkpoints.ts';
import { execute } from './tools.ts';
import { applyRewinds, type Record_ } from './state.ts';
import type { PolicyContext } from './policy.ts';

async function setup(t: { after: (fn: () => Promise<void>) => void }) {
  const dir = await mkdtemp(join(tmpdir(), 'senka-rewind-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const work = join(dir, 'work');
  const cps = new Checkpoints(join(dir, 'checkpoints'));
  const ctxFor = (turnAt: string): PolicyContext => ({
    workDir: work,
    scope: [],
    autoApprove: true,
    reviewWrites: false,
    commitGate: false,
    checkpoint: cps.sink('s1', turnAt),
  });
  return { work, cps, ctxFor };
}

const T1 = '2026-10-02T10:00:00.000Z';
const T2 = '2026-10-02T10:05:00.000Z';
const T3 = '2026-10-02T10:10:00.000Z';

test('rewinding a turn puts back what the files held before it, and removes what it created', async (t) => {
  const { work, cps, ctxFor } = await setup(t);
  assert.equal((await execute({ tool: 'write', input: { path: 'a.txt', content: 'one' } }, ctxFor(T1))).ok, true);
  assert.equal((await execute({ tool: 'edit', input: { path: 'a.txt', old: 'one', new: 'two' } }, ctxFor(T2))).ok, true);
  assert.equal((await execute({ tool: 'write', input: { path: 'new/b.txt', content: 'made in T2' } }, ctxFor(T2))).ok, true);
  assert.equal((await execute({ tool: 'edit', input: { path: 'a.txt', old: 'two', new: 'three' } }, ctxFor(T3))).ok, true);

  const r = await cps.rewind('s1', T2);
  assert.equal(r.ok, true);
  assert.equal(await readFile(join(work, 'a.txt'), 'utf8'), 'one', 'the content from before T2, not from before T3');
  assert.equal(existsSync(join(work, 'new', 'b.txt')), false, 'a file T2 created is gone');
  if (r.ok) assert.deepEqual([...r.removed].map((p) => p.endsWith('b.txt')), [true]);
  assert.deepEqual((await cps.turns('s1')).map((x) => x.turnAt), [T1], 'only T1 is still rewindable');
});

test('a file changed by something else since is a conflict, and NOTHING is touched', async (t) => {
  const { work, cps, ctxFor } = await setup(t);
  await execute({ tool: 'write', input: { path: 'a.txt', content: 'mine' } }, ctxFor(T1));
  await execute({ tool: 'write', input: { path: 'b.txt', content: 'mine too' } }, ctxFor(T1));
  await writeFile(join(work, 'b.txt'), 'the person edited this', 'utf8');

  const r = await cps.rewind('s1', T1);
  assert.equal(r.ok, false);
  assert.ok(!r.ok && r.kind === 'conflict');
  if (!r.ok && r.kind === 'conflict') assert.deepEqual(r.conflicts.map((c) => c.path.endsWith('b.txt')), [true]);
  assert.equal(await readFile(join(work, 'a.txt'), 'utf8'), 'mine', 'all or nothing: the clean file was not rewound either');
  assert.equal(await readFile(join(work, 'b.txt'), 'utf8'), 'the person edited this');

  const forced = await cps.rewind('s1', T1, true);
  assert.equal(forced.ok, true);
  assert.equal(existsSync(join(work, 'a.txt')), false);
  assert.equal(existsSync(join(work, 'b.txt')), false);
});

test('a write that was recorded but never landed does not block a later rewind', async (t) => {
  const { work, cps, ctxFor } = await setup(t);
  await execute({ tool: 'write', input: { path: 'a.txt', content: 'one' } }, ctxFor(T1));
  // The checkpoint for T2's write is saved, then the write itself fails (disk
  // full, a lock): the file still holds "one", not the recorded after-content.
  await cps.record('s1', T2, join(work, 'a.txt'), 'one', 'two-that-never-landed');
  const r = await cps.rewind('s1', T2);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(await readFile(join(work, 'a.txt'), 'utf8'), 'one');
});

test('a rewind interrupted after some files is retried and finishes, not blamed on the person', async (t) => {
  const { work, cps, ctxFor } = await setup(t);
  await execute({ tool: 'write', input: { path: 'a.txt', content: 'a0' } }, ctxFor(T1));
  await execute({ tool: 'write', input: { path: 'b.txt', content: 'b0' } }, ctxFor(T1));
  await execute({ tool: 'write', input: { path: 'a.txt', content: 'a1' } }, ctxFor(T2));
  await execute({ tool: 'write', input: { path: 'b.txt', content: 'b1' } }, ctxFor(T2));
  // As if a first attempt restored a.txt and then stopped on b.txt.
  await writeFile(join(work, 'a.txt'), 'a0', 'utf8');
  const r = await cps.rewind('s1', T2);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(await readFile(join(work, 'b.txt'), 'utf8'), 'b0');
});

test('a forced rewind over a file whose old content was not kept says so, and does not call it replaced', async (t) => {
  const { work, cps, ctxFor } = await setup(t);
  const { mkdir } = await import('node:fs/promises');
  await mkdir(work, { recursive: true });
  await writeFile(join(work, 'big.txt'), 'x'.repeat(2_100_000), 'utf8');
  await execute({ tool: 'write', input: { path: 'big.txt', content: 'small now' } }, ctxFor(T2));

  const refused = await cps.rewind('s1', T2);
  assert.ok(!refused.ok && refused.kind === 'conflict');
  if (!refused.ok && refused.kind === 'conflict') assert.match(refused.conflicts[0]?.why ?? '', /was not kept/);

  const forced = await cps.rewind('s1', T2, true);
  assert.ok(forced.ok);
  if (forced.ok) {
    assert.deepEqual(forced.forced, [], 'nothing was replaced');
    assert.equal(forced.notRestored.length, 1);
  }
  assert.equal(await readFile(join(work, 'big.txt'), 'utf8'), 'small now', 'and the file is indeed untouched');
});

test('a damaged line in the middle of the log refuses the rewind; a torn last line does not', async (t) => {
  const { work, cps, ctxFor } = await setup(t);
  await execute({ tool: 'write', input: { path: 'a.txt', content: 'one' } }, ctxFor(T1));
  const log = join(work, '..', 'checkpoints', 's1.jsonl');
  const { appendFile } = await import('node:fs/promises');
  await appendFile(log, '{"k":"snap", torn', 'utf8');
  assert.equal((await cps.rewind('s1', T1)).ok, true, 'a torn LAST line is a crash mid-append');

  await execute({ tool: 'write', input: { path: 'b.txt', content: 'two' } }, ctxFor(T2));
  await appendFile(log, '\nnot json at all\n', 'utf8');
  await execute({ tool: 'write', input: { path: 'c.txt', content: 'three' } }, ctxFor(T3));
  const r = await cps.rewind('s1', T2);
  assert.ok(!r.ok && r.kind === 'corrupt');
  assert.equal(await readFile(join(work, 'b.txt'), 'utf8'), 'two', 'nothing touched');
});

test('the panel count is per distinct file, from that turn on', async (t) => {
  const { cps, ctxFor } = await setup(t);
  await execute({ tool: 'write', input: { path: 'a.txt', content: '1' } }, ctxFor(T1));
  await execute({ tool: 'write', input: { path: 'a.txt', content: '2' } }, ctxFor(T2));
  await execute({ tool: 'write', input: { path: 'b.txt', content: '2' } }, ctxFor(T2));
  await execute({ tool: 'write', input: { path: 'a.txt', content: '3' } }, ctxFor(T3));
  assert.deepEqual(
    (await cps.turns('s1')).map((x) => [x.files, x.fromHere]),
    [
      [1, 2],
      [2, 2],
      [1, 1],
    ],
  );
});

test('a file that exists but cannot be read is never recorded as absent', async (t) => {
  const { work, cps, ctxFor } = await setup(t);
  const { mkdir } = await import('node:fs/promises');
  await mkdir(join(work, 'locked'), { recursive: true });
  // A directory stands in for "there, but unreadable as a file" (EISDIR) --
  // the same branch an EBUSY/EACCES takes.
  const r = await execute({ tool: 'write', input: { path: 'locked', content: 'x' } }, ctxFor(T1));
  assert.equal(r.ok, false);
  assert.deepEqual(await cps.live('s1'), [], 'no snapshot claiming it did not exist');
});

test('a write whose checkpoint cannot be saved is refused and the file is unchanged', async (t) => {
  const { work, ctxFor } = await setup(t);
  await execute({ tool: 'write', input: { path: 'a.txt', content: 'before' } }, ctxFor(T1));
  const broken: PolicyContext = { ...ctxFor(T2), checkpoint: async () => Promise.reject(new Error('disk full')) };
  const r = await execute({ tool: 'edit', input: { path: 'a.txt', old: 'before', new: 'after' } }, broken);
  assert.equal(r.ok, false);
  assert.match('error' in r ? r.error : '', /rewind checkpoint .* could not be saved \(disk full\)/);
  assert.equal(await readFile(join(work, 'a.txt'), 'utf8'), 'before');
});

test('without a checkpoint sink, writes behave exactly as before', async (t) => {
  const { work } = await setup(t);
  const r = await execute({ tool: 'write', input: { path: 'a.txt', content: 'x' } }, { workDir: work, scope: [], autoApprove: true, reviewWrites: false, commitGate: false });
  assert.equal(r.ok, true);
  assert.equal(await readFile(join(work, 'a.txt'), 'utf8'), 'x');
});

test('the conversation drops the rewound turns and keeps what belongs to the session', () => {
  const at = (n: number): string => `2026-10-02T10:0${n}:00.000Z`;
  const records: Record_[] = [
    { t: 'session', at: at(0), id: 's1', title: 'x', workDir: 'C:/w', scope: [] },
    { t: 'user', at: at(1), text: 'first' },
    { t: 'assistant', at: at(1), provider: 'p', text: 'answer one' },
    { t: 'user', at: at(2), text: 'second' },
    { t: 'tool', at: at(2), provider: 'p', name: 'write', input: {} },
    { t: 'result', at: at(2), ok: true, detail: 'wrote' },
    { t: 'mode', at: at(3), planOnly: true },
    { t: 'rename', at: at(3), title: 'renamed' },
    { t: 'rewind', at: at(4), toAt: at(2), restored: [], removed: [] },
    { t: 'user', at: at(5), text: 'third' },
  ];
  const out = applyRewinds(records);
  assert.deepEqual(
    out.map((r) => r.t),
    ['session', 'user', 'assistant', 'mode', 'rename', 'rewind', 'user'],
  );
  assert.deepEqual(out.filter((r) => r.t === 'user').map((r) => (r.t === 'user' ? r.text : '')), ['first', 'third']);
});

test('a rewind whose turn was already folded away changes nothing', () => {
  const records: Record_[] = [
    { t: 'session', at: 'a', id: 's1', title: 'x', workDir: 'C:/w', scope: [] },
    { t: 'user', at: 'b', text: 'kept' },
    { t: 'rewind', at: 'c', toAt: 'gone', restored: [], removed: [] },
  ];
  assert.deepEqual(applyRewinds(records), records);
});
