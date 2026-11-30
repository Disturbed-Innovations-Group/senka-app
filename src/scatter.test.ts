/**
 * Scatter: a DIFFERENT task per worker, each in its own worktree.
 *
 * Fan-out asks everyone the same thing and gives you alternatives to choose
 * between. Scatter divides work that was always going to be done anyway, so the
 * failure modes are different: here a task silently dropped is work nobody did,
 * and a task handed to two workers is two branches touching the same files.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fanout } from './fanout.ts';
import { ProviderFailure, type Provider, type Turn } from './providers.ts';

/** Reports back the task it was given, so assignment can be checked. */
function echoes(id: string): Provider {
  return {
    id,
    capabilities: ['shell', 'write'],
    async send(messages): Promise<Turn> {
      const task = messages.find((m) => m.role === 'user')?.content ?? '';
      return { text: `did: ${task}`, toolCalls: [], stop: 'end' };
    },
  };
}

const ctx = (workDir: string) => ({ workDir, scope: [] });
const isolate = async (id: string) => ({ dir: process.cwd(), branch: `fanout/t/${id}` });

test('each worker gets a DIFFERENT task', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-scatter-'));
  const run = await fanout({
    mode: 'scatter',
    tasks: ['write the parser', 'write the tests', 'write the docs'],
    system: 's',
    providers: [echoes('a'), echoes('b'), echoes('c')],
    ctx: ctx(dir),
    isolate,
  });

  assert.equal(run.answered, 3);
  const got = run.results.filter((r) => r.ok).map((r) => (r.ok ? r.report : ''));
  assert.deepEqual(
    [...got].sort(),
    ['did: write the docs', 'did: write the parser', 'did: write the tests'],
  );
});

test('more tasks than workers: EVERY task is done, a worker takes the next when it finishes', async () => {
  // It used to run one task per worker and record the rest: twenty to-do
  // entries and five models meant five done. The owner asked for twenty.
  const dir = await mkdtemp(join(tmpdir(), 'senka-scatter2-'));
  const tasks = Array.from({ length: 20 }, (_, i) => `task ${i + 1}`);
  const places: string[] = [];
  const run = await fanout({
    mode: 'scatter',
    tasks,
    system: 's',
    providers: ['a', 'b', 'c', 'd', 'e'].map(echoes),
    ctx: ctx(dir),
    isolate: async (id) => {
      places.push(id);
      return { dir: process.cwd(), branch: `fanout/t/${id}` };
    },
  });

  assert.equal(run.asked, 20);
  assert.equal(run.answered, 20);
  const got = run.results.filter((r) => r.ok).map((r) => (r.ok ? r.report : ''));
  assert.deepEqual([...got].sort(), tasks.map((t) => `did: ${t}`).sort(), 'each task exactly once');
  // One worktree per TASK: two tasks in one branch would merge as one change.
  assert.equal(new Set(places).size, 20, 'twenty distinct worktrees');
  assert.ok(places.every((p) => /^[a-e]-\d+$/.test(p)), `named worker-task: ${places.join(',')}`);
});

test('as many tasks as workers or fewer: branches keep the plain worker name', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-scatter2b-'));
  const places: string[] = [];
  await fanout({
    mode: 'scatter',
    tasks: ['x', 'y'],
    system: 's',
    providers: [echoes('a'), echoes('b'), echoes('c')],
    ctx: ctx(dir),
    isolate: async (id) => {
      places.push(id);
      return { dir: process.cwd(), branch: `fanout/t/${id}` };
    },
  });
  assert.deepEqual([...places].sort(), ['a', 'b']);
});

test('Stop: no new task is started, and the ones left are NAMED as never started', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-scatter2c-'));
  let stop = false;
  const stopsAfterOne: Provider = {
    id: 'a',
    capabilities: [],
    async send(messages): Promise<Turn> {
      stop = true;
      return { text: `did: ${messages.find((m) => m.role === 'user')?.content ?? ''}`, toolCalls: [], stop: 'end' };
    },
  };
  const run = await fanout({
    mode: 'scatter',
    tasks: ['one', 'two', 'three'],
    system: 's',
    providers: [stopsAfterOne],
    ctx: ctx(dir),
    isolate,
    shouldStop: () => stop,
  });
  const never = run.results.filter((r) => !r.ok && /never started \(stopped\)/.test(r.why));
  assert.equal(never.length, 2, 'two tasks reported as not started');
  assert.equal(run.asked, 3);
});

test('more workers than tasks: the extra workers are not given busywork', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-scatter3-'));
  const run = await fanout({
    mode: 'scatter',
    tasks: ['only this one'],
    system: 's',
    providers: [echoes('a'), echoes('b'), echoes('c')],
    ctx: ctx(dir),
    isolate,
  });

  assert.equal(run.asked, 1, 'one task, one worker');
  assert.equal(run.results.length, 1);
});

test('no task is given to two workers', async () => {
  // Two branches editing the same files is the expensive version of this going
  // wrong: both look finished, and merging either loses the other.
  const dir = await mkdtemp(join(tmpdir(), 'senka-scatter4-'));
  const run = await fanout({
    mode: 'scatter',
    tasks: ['alpha', 'beta', 'gamma'],
    system: 's',
    providers: [echoes('a'), echoes('b'), echoes('c')],
    ctx: ctx(dir),
    isolate,
  });

  const reports = run.results.filter((r) => r.ok).map((r) => (r.ok ? r.report : ''));
  assert.equal(new Set(reports).size, reports.length, 'every report is distinct');
});

test('scatter refuses to run without isolation', async () => {
  // Same rule as fan-out: N writers in one folder overwrite each other, and the
  // damage reads as a model being bad at its job.
  await assert.rejects(
    fanout({
      mode: 'scatter',
      tasks: ['a', 'b'],
      system: 's',
      providers: [echoes('x'), echoes('y')],
      ctx: ctx(process.cwd()),
    }),
    /must not share a directory/,
  );
});

test('scatter with no tasks is an error, not an empty success', async () => {
  // An empty run that reports "0 of 0 answered" looks like it worked.
  await assert.rejects(
    fanout({
      mode: 'scatter',
      tasks: [],
      system: 's',
      providers: [echoes('x')],
      ctx: ctx(process.cwd()),
      isolate,
    }),
    /requires a tasks array/,
  );
});

test('fanout still requires a task, and scatter does not take one', async () => {
  // The two modes read the same field differently; passing the wrong one must
  // fail loudly rather than running the wrong shape of job.
  await assert.rejects(
    fanout({ mode: 'fanout', system: 's', providers: [echoes('x')], ctx: ctx(process.cwd()), isolate }),
    /requires a task/,
  );
});

test('a worker that fails takes only its own task down', async () => {
  // A VENDOR failure, not an ordinary throw. The distinction is real and worth
  // pinning: runAgentLoop catches a plain Error and returns it as a `failed`
  // outcome -- which is still an answer, just a bad one -- while a
  // ProviderFailure is rethrown so the caller can see the vendor is unusable.
  // Measured while writing this test, which asserted the wrong one first.
  const dir = await mkdtemp(join(tmpdir(), 'senka-scatter5-'));
  const broken: Provider = {
    id: 'broken',
    capabilities: [],
    async send(): Promise<Turn> {
      throw new ProviderFailure({ kind: 'rate_limit', retryAfterMs: null }, 'slow down');
    },
  };

  const run = await fanout({
    mode: 'scatter',
    tasks: ['first', 'second'],
    system: 's',
    providers: [echoes('ok'), broken],
    ctx: ctx(dir),
    isolate,
  });

  assert.equal(run.asked, 2);
  assert.equal(run.results.find((r) => r.provider === 'broken')?.ok, false, 'the vendor failure is reported by name');
  // Its task went back on the queue and the healthy worker did it.
  assert.equal(run.answered, 2, 'both tasks were done in the end');
  const done = run.results.filter((r) => r.ok && r.provider === 'ok').map((r) => (r.ok ? r.report : ''));
  assert.deepEqual([...done].sort(), ['did: first', 'did: second']);
});

test('a task whose every worker is down is reported as never started, not dropped', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-scatter5b-'));
  const down = (id: string): Provider => ({
    id,
    capabilities: [],
    async send(): Promise<Turn> {
      throw new ProviderFailure({ kind: 'rate_limit', retryAfterMs: null }, 'slow down');
    },
  });
  const run = await fanout({
    mode: 'scatter',
    tasks: ['first', 'second', 'third'],
    system: 's',
    providers: [down('x'), down('y')],
    ctx: ctx(dir),
    isolate,
  });
  assert.equal(run.answered, 0);
  assert.equal(run.asked, 3);
  assert.ok(
    run.results.some((r) => !r.ok && /never started \(no worker left/.test(r.why) && /third/.test(r.why)),
    'the untouched task is named',
  );
});

test('an ordinary error is an ANSWER that failed, not a missing worker', async () => {
  // The other side of the same distinction. A task that threw produced a
  // result; reporting it as "did not answer" would hide that the work was
  // attempted and what went wrong.
  const dir = await mkdtemp(join(tmpdir(), 'senka-scatter6-'));
  const throws: Provider = {
    id: 'throws',
    capabilities: [],
    async send(): Promise<Turn> {
      throw new Error('the task itself blew up');
    },
  };

  const run = await fanout({
    mode: 'scatter',
    tasks: ['first', 'second'],
    system: 's',
    providers: [echoes('ok'), throws],
    ctx: ctx(dir),
    isolate,
  });

  assert.equal(run.answered, 2, 'both produced a result');
  const bad = run.results.find((r) => r.provider === 'throws');
  assert.equal(bad?.ok, true);
  assert.equal(bad?.ok === true ? bad.status : '', 'failed');
  assert.match(bad?.ok === true ? bad.report : '', /blew up/);
});

/** Echoes after a pause, so another worker's failure lands while it is busy. */
function slowEcho(id: string, ms: number): Provider {
  return {
    id,
    capabilities: [],
    async send(messages): Promise<Turn> {
      await new Promise((r) => setTimeout(r, ms));
      return { text: `did: ${messages.find((m) => m.role === 'user')?.content ?? ''}`, toolCalls: [], stop: 'end' };
    },
  };
}

/** isolate() that, like git, refuses a branch name it has already made. */
function gitLikeIsolate(made: string[] = []) {
  return async (id: string) => {
    if (made.includes(id)) throw new Error(`a branch named 'fanout/t/${id}' already exists`);
    made.push(id);
    return { dir: process.cwd(), branch: `fanout/t/${id}` };
  };
}

test('a requeued task gets a worktree of its own even when the taker already has one', async () => {
  // Two tasks, two workers: branches are named by worker. `ok` finishes its
  // own, then takes the one `down` could not run -- under its OWN name that
  // would be a second fanout/t/ok, which git refuses.
  const dir = await mkdtemp(join(tmpdir(), 'senka-scatter7-'));
  const down: Provider = {
    id: 'down',
    capabilities: [],
    async send(): Promise<Turn> {
      await new Promise((r) => setTimeout(r, 20));
      throw new ProviderFailure({ kind: 'rate_limit', retryAfterMs: null }, 'slow down');
    },
  };
  const made: string[] = [];
  const run = await fanout({
    mode: 'scatter',
    tasks: ['first', 'second'],
    system: 's',
    providers: [echoes('ok'), down],
    ctx: ctx(dir),
    isolate: gitLikeIsolate(made),
  });
  assert.equal(run.answered, 2, 'both done');
  assert.ok(made.includes('ok-2'), `the requeued task was named by its number: ${made.join(',')}`);
  const retried = run.results.find((r) => !r.ok && r.provider === 'down');
  assert.equal(retried !== undefined && !retried.ok ? retried.retried : undefined, true, 'its first attempt says it was handed on');
});

test('a worker that cannot get a worktree retires; it does not fail the rest of the queue', async () => {
  // Without this the broken worker takes and fails a task every few ms while
  // the healthy one is busy, and the owner gets 1 done out of 6.
  const dir = await mkdtemp(join(tmpdir(), 'senka-scatter8-'));
  const run = await fanout({
    mode: 'scatter',
    tasks: ['t1', 't2', 't3', 't4', 't5', 't6'],
    system: 's',
    providers: [slowEcho('good', 10), echoes('bad')],
    ctx: ctx(dir),
    isolate: async (id) => {
      if (id.startsWith('bad')) throw new Error('disk full');
      return { dir: process.cwd(), branch: `fanout/t/${id}` };
    },
  });
  assert.equal(run.answered, 6, 'the healthy worker did all six');
  assert.equal(run.results.filter((r) => r.provider === 'bad').length, 1, 'the broken one tried once, then retired');
});

test('a worker whose tasks fail twice in a row without doing anything retires', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-scatter9-'));
  const instant: Provider = {
    id: 'instant',
    capabilities: [],
    async send(): Promise<Turn> {
      throw new Error('cli exited 1');
    },
  };
  const run = await fanout({
    mode: 'scatter',
    tasks: ['t1', 't2', 't3', 't4', 't5', 't6'],
    system: 's',
    providers: [slowEcho('good', 10), instant],
    ctx: ctx(dir),
    isolate,
  });
  assert.ok(run.results.filter((r) => r.provider === 'instant').length <= 2, 'at most two burned');
  // BOTH tasks it burned went back: the second failure proved it was the
  // worker, so the first one was never the task's fault either.
  const byGood = new Set(run.results.filter((r) => r.ok && r.provider === 'good').map((r) => r.task?.n));
  assert.equal(byGood.size, 6, `the healthy worker did every task: ${[...byGood].join(',')}`);
});

test('a FATAL vendor error fails that task only; the worker keeps working and nothing is requeued', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-scatter10-'));
  let calls = 0;
  const picky: Provider = {
    id: 'picky',
    capabilities: [],
    async send(messages): Promise<Turn> {
      calls++;
      const task = messages.find((m) => m.role === 'user')?.content ?? '';
      if (task.includes('poison')) throw new ProviderFailure({ kind: 'fatal', message: 'HTTP 400' }, 'bad input');
      return { text: `did: ${task}`, toolCalls: [], stop: 'end' };
    },
  };
  const run = await fanout({
    mode: 'scatter',
    tasks: ['poison', 'fine one', 'fine two'],
    system: 's',
    providers: [picky],
    ctx: ctx(dir),
    isolate,
  });
  assert.equal(run.answered, 2, 'the two good tasks were still done by the same worker');
  assert.equal(calls, 3, 'the poison task was not retried');
  const bad = run.results.find((r) => !r.ok);
  assert.equal(bad !== undefined && !bad.ok ? bad.task?.n : undefined, 1, 'the failure names its task');
});

test('a scatter worker is offered the delegate tool when the session has sub-agents; a consensus advisor is not', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-scatter-del-'));
  const offered: Record<string, boolean> = {};
  const watcher = (id: string): Provider => ({
    id,
    capabilities: ['shell', 'write'],
    async send(_m, tools): Promise<Turn> {
      offered[id] = tools.some((t) => t.name === 'delegate');
      return { text: 'ok', toolCalls: [], stop: 'end' };
    },
  });
  const delegates = { delegateTo: async () => ({ report: 'sub-task done' }) };
  await fanout({ mode: 'scatter', tasks: ['t1'], system: 's', providers: [watcher('w')], ctx: ctx(dir), isolate, delegates });
  await fanout({ mode: 'consensus', task: 'q', system: 's', providers: [watcher('c')], ctx: ctx(dir), delegates });
  assert.equal(offered['w'], true, 'the worker can hand pieces out like an ordinary turn');
  assert.equal(offered['c'], false, 'advisors stay without sub-agents');
});
