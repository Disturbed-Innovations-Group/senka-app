import { test } from 'node:test';
import assert from 'node:assert/strict';
import { QueueCodeGuard, measureBackmerge } from './queue-guard.ts';

const BOOT = 'a'.repeat(40);
const FIX = 'b'.repeat(40);
const OTHER = 'c'.repeat(40);

/** A fake git: HEAD is whatever `head.now` says; the diff answers by target commit. */
function fakeGit(head: { now: string }, diffs: Record<string, string>) {
  return async (args: readonly string[]) => {
    if (args[0] === 'rev-parse') return { code: 0, text: `${head.now}\n` };
    if (args[0] === 'diff') return { code: 0, text: diffs[args[3] as string] ?? '' };
    throw new Error(`unexpected git ${args.join(' ')}`);
  };
}

function guard(head: { now: string }, diffs: Record<string, string>) {
  const restarts: number[] = [];
  const lines: string[] = [];
  const log = { info: (l: string) => lines.push(l), alarm: (l: string) => lines.push(`ALARM ${l}`) };
  const g = new QueueCodeGuard('/live', BOOT, fakeGit(head, diffs), log, () => restarts.push(1));
  return { g, restarts, lines };
}

test('fix not arrived: HEAD unchanged, or moved without queue code -- no wait, no restart', async () => {
  const head = { now: BOOT };
  const { g, restarts } = guard(head, { [OTHER]: '' });
  assert.equal(await g.check(), null);
  head.now = OTHER;
  assert.equal(await g.check(), null);
  assert.equal(restarts.length, 0);
});

test('fix arrived: queue code changed -- merges wait and exactly one restart is asked', async () => {
  const head = { now: FIX };
  const { g, restarts, lines } = guard(head, { [FIX]: 'src/merge-jobs.ts\n' });
  const why = await g.check();
  assert.match(why ?? '', /merge-jobs\.ts.*aaaaaaaa -> bbbbbbbb/);
  assert.equal(restarts.length, 1);
  assert.equal(lines.length, 1);
});

test('repeated signal: the same fix checked again -- still waiting, no second restart', async () => {
  const head = { now: FIX };
  const { g, restarts } = guard(head, { [FIX]: 'src/merge-jobs.ts\n' });
  await g.check();
  assert.notEqual(await g.check(), null);
  assert.notEqual(await g.check(), null);
  assert.equal(restarts.length, 1);
});

test('a git that cannot read HEAD is said, and merges go on', async () => {
  const lines: string[] = [];
  const g = new QueueCodeGuard('/live', BOOT, async () => ({ code: 128, text: 'fatal: not a git repository' }), { info: (l) => lines.push(l), alarm: (l) => lines.push(`ALARM ${l}`) }, () => assert.fail('no restart'));
  assert.equal(await g.check(), null);
  assert.match(lines[0] ?? '', /^ALARM .*could not be read/);
});

test('backmerge measured: ancestor ok, not ancestor and git failure are alarms', async () => {
  const answer = (code: number) => async () => ({ code, text: code === 128 ? 'fatal: bad object' : '' });
  assert.equal(await measureBackmerge(answer(0), '/r', FIX, 'development'), null);
  assert.match((await measureBackmerge(answer(1), '/r', FIX, 'development')) ?? '', /does NOT hold bbbbbbbb/);
  assert.match((await measureBackmerge(answer(128), '/r', FIX, 'development')) ?? '', /could not be measured/);
});
