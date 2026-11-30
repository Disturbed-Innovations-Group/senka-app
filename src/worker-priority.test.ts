/**
 * Fan-out workers run below the daemon, and at most a few of them at once.
 *
 * Measured 2026-10-11: a six-worker scatter kept the CPU at 91-99 % with six
 * `tsc` runs, and the panel said "the daemon did not answer in 20 s". These
 * tests hold both halves of the fix: the lowering reaches the processes a
 * worker starts, and the slot bound holds. The real Windows measurement --
 * a worker's grandchild reporting BelowNormal -- is in
 * worker-priority-windows.test.ts (scripts/windows-only-tests.txt).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { constants, tmpdir } from 'node:os';
import { join } from 'node:path';
import { asBackgroundWorker, belowNormalNote, isBackgroundWorker, lowerIfBackground } from './worker-priority.ts';
import { DEFAULT_MAX_PARALLEL, fanout } from './fanout.ts';
import type { Provider, Turn } from './providers.ts';

test('worker-priority: outside a worker nothing is lowered', () => {
  const calls: number[] = [];
  assert.equal(isBackgroundWorker(), false);
  assert.equal(lowerIfBackground({ pid: 4242 }, (pid) => calls.push(pid)), false);
  assert.deepEqual(calls, []);
});

test('worker-priority: inside a worker -- across awaits -- the child is set to below normal', async () => {
  const calls: [number, number][] = [];
  const lowered = await asBackgroundWorker(async () => {
    await new Promise((r) => setTimeout(r, 5));
    return lowerIfBackground({ pid: 4242 }, (pid, p) => calls.push([pid, p]));
  });
  assert.equal(lowered, true);
  assert.deepEqual(calls, [[4242, constants.priority.PRIORITY_BELOW_NORMAL]]);
  assert.equal(isBackgroundWorker(), false, 'the mark does not leak out of the worker');
});

test('worker-priority: a child without a pid (spawn failed) and an exited child are not errors', async () => {
  await asBackgroundWorker(async () => {
    assert.equal(lowerIfBackground({ pid: undefined }, () => assert.fail('no pid, no call')), false);
    const esrch = Object.assign(new Error('gone'), { code: 'ESRCH' });
    assert.equal(lowerIfBackground({ pid: 1 }, () => { throw esrch; }), false);
  });
});

test('worker-priority: a failure that keeps happening is said again an hour later, not once a lifetime', async () => {
  const said: string[] = [];
  const orig = console.error;
  console.error = (m: string) => said.push(m);
  try {
    await asBackgroundWorker(async () => {
      const eperm = () => { throw Object.assign(new Error('denied'), { code: 'EPERM' }); };
      let t = 1_000_000_000;
      lowerIfBackground({ pid: 7 }, eperm, () => t);
      t += 60_000;
      lowerIfBackground({ pid: 7 }, eperm, () => t);
      assert.equal(said.length, 1, 'not repeated within the hour');
      t += 60 * 60_000;
      lowerIfBackground({ pid: 7 }, eperm, () => t);
      assert.equal(said.length, 2, 'said again after an hour');
      assert.match(said[0]!, /could not lower pid 7/);
    });
  } finally {
    console.error = orig;
  }
});

test('worker-priority: a timeout inside a worker says the worker was below normal; outside it says nothing', async () => {
  assert.equal(belowNormalNote(), '');
  await asBackgroundWorker(async () => assert.match(belowNormalNote(), /below-normal priority/));
});

/** Records how many workers are inside `send` at once. */
function counted(id: string, live: { now: number; max: number }): Provider {
  return {
    id,
    capabilities: ['shell', 'write'],
    async send(messages): Promise<Turn> {
      live.now++;
      live.max = Math.max(live.max, live.now);
      await new Promise((r) => setTimeout(r, 20));
      live.now--;
      const task = messages.find((m) => m.role === 'user')?.content ?? '';
      return { text: `did: ${task}`, toolCalls: [], stop: 'end' };
    },
  };
}

const isolate = async (id: string) => ({ dir: process.cwd(), branch: `fanout/t/${id}` });

test('scatter: seven workers, twelve tasks -- never more than DEFAULT_MAX_PARALLEL at once, every task done', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-slots-'));
  const live = { now: 0, max: 0 };
  const tasks = Array.from({ length: 12 }, (_, i) => `task ${i + 1}`);
  const run = await fanout({
    mode: 'scatter',
    tasks,
    system: 's',
    providers: ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((id) => counted(id, live)),
    ctx: { workDir: dir, scope: [] },
    isolate,
  });
  assert.equal(run.answered, 12);
  assert.equal(live.max, DEFAULT_MAX_PARALLEL, `at most ${DEFAULT_MAX_PARALLEL} at once, measured ${live.max}`);
});

test('scatter: maxParallel is honoured, and a worker waiting for a slot is never announced as started', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-slots2-'));
  const live = { now: 0, max: 0 };
  let started = 0;
  let maxStartedAhead = 0;
  const run = await fanout({
    mode: 'scatter',
    tasks: ['1', '2', '3', '4', '5'],
    system: 's',
    providers: ['a', 'b', 'c', 'd'].map((id) => counted(id, live)),
    ctx: { workDir: dir, scope: [] },
    isolate,
    maxParallel: 2,
    onTaskStart: () => {
      started++;
    },
    onWorkerSettled: () => {
      maxStartedAhead = Math.max(maxStartedAhead, started);
      started--;
    },
  });
  assert.equal(run.answered, 5);
  assert.equal(live.max, 2);
  assert.ok(maxStartedAhead <= 2, `announced-but-unfinished never above the bound: ${maxStartedAhead}`);
});

test('fanout: the same task to seven writers runs at most DEFAULT_MAX_PARALLEL at once; consensus is not bounded', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-slots3-'));
  const writers = { now: 0, max: 0 };
  const w = await fanout({ mode: 'fanout', task: 't', system: 's', providers: ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((id) => counted(id, writers)), ctx: { workDir: dir, scope: [] }, isolate });
  assert.equal(w.answered, 7);
  assert.equal(writers.max, DEFAULT_MAX_PARALLEL);

  const advisors = { now: 0, max: 0 };
  const c = await fanout({ mode: 'consensus', task: 't', system: 's', providers: ['a', 'b', 'c', 'd', 'e'].map((id) => counted(id, advisors)), ctx: { workDir: dir, scope: [] } });
  assert.equal(c.answered, 5);
  assert.equal(advisors.max, 5, 'consensus asks everyone at once');
});

test('scatter: Stop pressed while workers wait for a slot -- they leave, the rest is named never started', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-slots4-'));
  let stop = false;
  const live = { now: 0, max: 0 };
  const slow: Provider = {
    id: 'x',
    capabilities: ['shell', 'write'],
    async send(): Promise<Turn> {
      stop = true;
      await new Promise((r) => setTimeout(r, 20));
      return { text: 'done', toolCalls: [], stop: 'end' };
    },
  };
  const run = await fanout({
    mode: 'scatter',
    tasks: ['1', '2', '3', '4'],
    system: 's',
    providers: [slow, counted('y', live), counted('z', live)],
    ctx: { workDir: dir, scope: [] },
    isolate,
    maxParallel: 1,
    shouldStop: () => stop,
  });
  const never = run.results.filter((r) => !r.ok && /never started \(stopped\)/.test(r.why));
  assert.ok(never.length >= 1, `unstarted tasks are named: ${JSON.stringify(run.results)}`);
  assert.equal(live.max, 0, 'nobody else started after Stop');
});

test('fanout: Stop pressed while writers wait for a slot -- they make no worktree and are named never started', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-slots5-'));
  let stop = false;
  const made: string[] = [];
  const first: Provider = {
    id: 'a',
    capabilities: ['shell', 'write'],
    async send(): Promise<Turn> {
      stop = true;
      await new Promise((r) => setTimeout(r, 20));
      return { text: 'done', toolCalls: [], stop: 'end' };
    },
  };
  const live = { now: 0, max: 0 };
  const run = await fanout({
    mode: 'fanout',
    task: 't',
    system: 's',
    providers: [first, counted('b', live), counted('c', live)],
    ctx: { workDir: dir, scope: [] },
    isolate: async (id) => {
      made.push(id);
      return { dir: process.cwd(), branch: `fanout/t/${id}` };
    },
    maxParallel: 1,
    shouldStop: () => stop,
  });
  assert.deepEqual(made, ['a'], 'only the worker that ran got a worktree');
  const never = run.results.filter((r) => !r.ok && /never started/.test(r.why)).map((r) => r.provider);
  assert.deepEqual(never.sort(), ['b', 'c']);
});

test('scatter: a maxParallel that is not a number falls back to the default instead of hanging', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-slots6-'));
  const live = { now: 0, max: 0 };
  const run = await fanout({
    mode: 'scatter',
    tasks: ['1', '2', '3', '4', '5'],
    system: 's',
    providers: ['a', 'b', 'c', 'd', 'e'].map((id) => counted(id, live)),
    ctx: { workDir: dir, scope: [] },
    isolate,
    maxParallel: Number('not a number'),
  });
  assert.equal(run.answered, 5);
  assert.equal(live.max, DEFAULT_MAX_PARALLEL);
});
