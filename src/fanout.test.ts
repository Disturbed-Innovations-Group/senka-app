/**
 * The failure this module exists against is not a crash -- it is a report that
 * reads as agreement when two of the four never answered. Most cases here check
 * what the human is TOLD, not only what was computed.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { challengeTask, fanout, stanceOf, summarise, undisputed } from './fanout.ts';
import { ProviderFailure, type Provider, type Turn } from './providers.ts';
import type { PolicyContext } from './policy.ts';

test('round two hands over the other answers WITHOUT names and asks for the attack before any position', () => {
  // Read 2026-12-19 in two saved debates: shown the other answer first and
  // asked "where it is right", the second model opened by agreeing both times.
  const t = challengeTask(['Use a lock.', 'Use a queue.']);
  assert.match(t, /--- ANSWER A ---\nUse a lock\./);
  assert.match(t, /--- ANSWER B ---\nUse a queue\./);
  assert.ok(t.indexOf('WEAKEST POINT') < t.indexOf('FINAL POSITION'), 'the attack comes before the position');
  assert.match(t, /No praise/);
  assert.match(t, /Agreeing because the others say so is not a reason/);
  assert.match(t, /POSITION: KEPT or CHANGED\nDISPUTE: YES or NO/);
});

test('the closing lines of round two are read as written, markdown and all -- and silence is not agreement', () => {
  assert.deepEqual(stanceOf('x\nPOSITION: KEPT\nDISPUTE: NO'), { changed: false, disputes: false });
  assert.deepEqual(stanceOf('x\n**POSITION:** CHANGED\n**DISPUTE: YES**'), { changed: true, disputes: true });
  assert.deepEqual(stanceOf('I agree with everything.'), { changed: null, disputes: null });

  const done = (provider: string, report: string) => ({ provider, ok: true as const, status: 'done' as const, report, steps: 1 });
  assert.equal(undisputed([done('a', 'POSITION: KEPT\nDISPUTE: NO'), done('b', 'DISPUTE: NO')]), true);
  assert.equal(undisputed([done('a', 'DISPUTE: NO'), done('b', 'DISPUTE: YES')]), false);
  assert.equal(undisputed([done('a', 'DISPUTE: NO'), done('b', 'no closing line')]), false, 'a worker that did not say is not counted as agreeing');
  assert.equal(undisputed([done('a', 'DISPUTE: NO'), { provider: 'b', ok: false as const, why: 'down' }]), false, 'nor is one that did not come back');
  assert.equal(undisputed([done('a', 'DISPUTE: NO')]), false, 'one worker alone agrees with nobody');
});

function says(id: string, text: string): Provider {
  return {
    id,
    capabilities: ['shell', 'write'],
    async send(): Promise<Turn> {
      return { text, toolCalls: [], stop: 'end' };
    },
  };
}

function broken(id: string, failure: ProviderFailure): Provider {
  return {
    id,
    capabilities: ['shell', 'write'],
    async send(): Promise<Turn> {
      throw failure;
    },
  };
}

function writesTo(id: string, path: string, body: string): Provider {
  let done = false;
  return {
    id,
    capabilities: ['shell', 'write'],
    async send(): Promise<Turn> {
      if (done) return { text: 'written', toolCalls: [], stop: 'end' };
      done = true;
      return {
        text: '',
        toolCalls: [{ id: 'c1', name: 'write', input: { path, content: body } }],
        stop: 'tools',
      };
    },
  };
}

const ctx = (dir: string): PolicyContext => ({ workDir: dir, scope: [] });

test('every worker is asked the same question, in parallel', async () => {
  const run = await fanout({
    mode: 'consensus',
    task: 'is this safe?',
    system: 'sys',
    providers: [says('a', 'yes'), says('b', 'no'), says('c', 'depends')],
    ctx: ctx(process.cwd()),
  });

  assert.equal(run.asked, 3);
  assert.equal(run.answered, 3);
  assert.deepEqual(
    run.results.map((r) => (r.ok ? r.report : 'FAILED')).sort(),
    ['depends', 'no', 'yes'],
  );
});

test('disagreement is preserved, never reconciled', async () => {
  // The module must not pick a winner. Three different answers stay three.
  const run = await fanout({
    mode: 'consensus',
    task: 'q',
    system: 'sys',
    providers: [says('a', 'use a lock'), says('b', 'use a queue'), says('c', 'use a lock')],
    ctx: ctx(process.cwd()),
  });
  const reports = run.results.filter((r) => r.ok).map((r) => (r.ok ? r.report : ''));
  assert.equal(new Set(reports).size, 2, 'both distinct answers survive');
});

test('one worker failing does not fail the run', async () => {
  const run = await fanout({
    mode: 'consensus',
    task: 'q',
    system: 'sys',
    providers: [
      says('a', 'yes'),
      broken('b', new ProviderFailure({ kind: 'rate_limit', retryAfterMs: null }, 'rate limited')),
      says('c', 'no'),
    ],
    ctx: ctx(process.cwd()),
  });

  assert.equal(run.asked, 3);
  assert.equal(run.answered, 2);
  const b = run.results.find((r) => r.provider === 'b');
  assert.equal(b?.ok, false);
});

test('the summary leads with who is MISSING and why', async () => {
  // Three good answers listed first would read as agreement.
  const run = await fanout({
    mode: 'consensus',
    task: 'q',
    system: 'sys',
    providers: [
      says('a', 'yes'),
      broken('gone', new ProviderFailure({ kind: 'auth' }, 'no key')),
      says('c', 'no'),
    ],
    ctx: ctx(process.cwd()),
  });

  const s = summarise(run);
  const lines = s.split('\n');
  assert.equal(lines[0], '2 of 3 answered', 'the count comes first, with the denominator');
  assert.match(lines[1] ?? '', /MISSING gone/, 'the absent worker is named before any answer');
  assert.match(lines[1] ?? '', /auth|no key/, 'and the reason travels with it');
});

test('a consensus worker is told not to write, in its system prompt', async () => {
  // Checked at the seam rather than by trusting the constant: a model holding
  // tools will start working unless this instruction actually reaches it.
  let seen = '';
  const watcher: Provider = {
    id: 'w',
    capabilities: [],
    async send(_m, _t, system): Promise<Turn> {
      seen = system;
      return { text: 'ok', toolCalls: [], stop: 'end' };
    },
  };

  await fanout({ mode: 'consensus', task: 'q', system: 'BASE', providers: [watcher], ctx: ctx(process.cwd()) });

  assert.match(seen, /BASE/, 'the session system prompt is kept');
  assert.match(seen, /Do not write, edit or delete any file/);
});

test('fanout mode refuses to run without isolation', async () => {
  // Defaulting to the session directory would let N writers overwrite each
  // other, and the damage would look like a bad model.
  await assert.rejects(
    fanout({ mode: 'fanout', task: 'q', system: 's', providers: [says('a', 'x')], ctx: ctx(process.cwd()) }),
    /must not share a directory/,
  );
});

test('each fanout worker writes into ITS OWN directory', async () => {
  const root = await mkdtemp(join(tmpdir(), 'senka-fanout-'));
  const dirs = new Map<string, string>();

  const run = await fanout({
    mode: 'fanout',
    task: 'write the file',
    system: 's',
    providers: [writesTo('a', 'out.txt', 'from a'), writesTo('b', 'out.txt', 'from b')],
    ctx: ctx(root),
    isolate: async (id) => {
      const dir = await mkdtemp(join(root, `${id}-`));
      dirs.set(id, dir);
      return { dir, branch: `fanout/test/${id}` };
    },
  });

  assert.equal(run.answered, 2);
  // Same relative path, different files -- which is the entire point.
  assert.equal(await readFile(join(dirs.get('a')!, 'out.txt'), 'utf8'), 'from a');
  assert.equal(await readFile(join(dirs.get('b')!, 'out.txt'), 'utf8'), 'from b');
});

test('a fanout worker cannot write a secret store, wherever it is', async () => {
  // Enforced by the policy gate, not by the prompt. Other folders are open since 2026-11-23; secrets are not.
  const root = await mkdtemp(join(tmpdir(), 'senka-escape-'));
  const outside = join(root, '.env.local');
  await writeFile(outside, 'original', 'utf8');
  const mine = await mkdtemp(join(root, 'mine-'));

  const run = await fanout({
    mode: 'fanout',
    task: 'write',
    system: 's',
    providers: [writesTo('a', outside, 'overwritten')],
    ctx: ctx(root),
    isolate: async () => ({ dir: mine, branch: 'fanout/test/a' }),
  });

  assert.equal(run.answered, 1, 'the worker still reports, it is just refused');
  assert.equal(await readFile(outside, 'utf8'), 'original', 'the file outside is untouched');
});

test('a worker whose worktree cannot be made is reported, not dropped', async () => {
  const run = await fanout({
    mode: 'fanout',
    task: 'q',
    system: 's',
    providers: [says('a', 'x'), says('b', 'y')],
    ctx: ctx(process.cwd()),
    isolate: async (id) => {
      if (id === 'b') throw new Error('branch already exists');
      return { dir: process.cwd(), branch: 'fanout/test/a' };
    },
  });

  assert.equal(run.answered, 1);
  const b = run.results.find((r) => r.provider === 'b');
  assert.equal(b?.ok, false);
  assert.match(b?.ok === false ? b.why : '', /worktree.*branch already exists/);
});

test('the branch travels with the answer, so the work can be found', async () => {
  const run = await fanout({
    mode: 'fanout',
    task: 'q',
    system: 's',
    providers: [says('a', 'done')],
    ctx: ctx(process.cwd()),
    isolate: async () => ({ dir: process.cwd(), branch: 'fanout/r1/a' }),
  });

  const a = run.results[0];
  assert.equal(a?.ok === true ? a.branch : '', 'fanout/r1/a');
  assert.match(summarise(run), /\[fanout\/r1\/a\]/);
});

test('asking nobody returns an empty run rather than throwing', async () => {
  const run = await fanout({ mode: 'consensus', task: 'q', system: 's', providers: [], ctx: ctx(process.cwd()) });
  assert.equal(run.asked, 0);
  assert.equal(summarise(run), '0 of 0 answered');
});

test('every worker failing is still a run, with all reasons named', async () => {
  // The caller must be able to say WHY there is no answer, per worker.
  const run = await fanout({
    mode: 'consensus',
    task: 'q',
    system: 's',
    providers: [
      broken('a', new ProviderFailure({ kind: 'rate_limit', retryAfterMs: null }, 'limited')),
      broken('b', new ProviderFailure({ kind: 'auth' }, 'bad key')),
    ],
    ctx: ctx(process.cwd()),
  });

  assert.equal(run.answered, 0);
  const s = summarise(run);
  assert.match(s, /MISSING a: rate_limit/);
  assert.match(s, /MISSING b: auth/);
});

/**
 * A worker that has FINISHED must be distinguishable from one still thinking.
 *
 * Before `onWorkerSettled` every result appeared at the instant the SLOWEST
 * worker finished, because that is when `Promise.all` resolves. Watching five
 * workers, "done" and "stuck" looked identical: the output simply stopped.
 */

/** Answers after `ms`, so one worker can be proven to settle before another. */
function slow(id: string, text: string, ms: number): Provider {
  return {
    id,
    capabilities: ['shell', 'write'],
    async send(): Promise<Turn> {
      await new Promise((r) => setTimeout(r, ms));
      return { text, toolCalls: [], stop: 'end' };
    },
  };
}

test('a finished worker is announced while the others are still going', async () => {
  const seen: string[] = [];

  const pending = fanout({
    mode: 'consensus',
    task: 'q',
    system: 'sys',
    providers: [says('quick', 'done first'), slow('slow', 'eventually', 150)],
    ctx: ctx(process.cwd()),
    onWorkerSettled: (r) => seen.push(r.provider),
  });

  // Long enough for the quick worker, not for the slow one. The claim is
  // precisely that this is observable BEFORE the run ends.
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(seen, ['quick'], 'the quick worker reported while the slow one runs');

  await pending;
  assert.deepEqual([...seen].sort(), ['quick', 'slow'], 'and the slow one reports too');
});

test('a worker that never started is announced as well', async () => {
  // The most useful case and the easiest to miss: it produces no output at
  // all, so without this it is an empty lane with no explanation.
  const settled: { id: string; ok: boolean; why?: string }[] = [];

  await fanout({
    mode: 'consensus',
    task: 'q',
    system: 'sys',
    providers: [
      says('fine', 'ok'),
      broken('dead', new ProviderFailure({ kind: 'auth' }, 'no key')),
    ],
    ctx: ctx(process.cwd()),
    onWorkerSettled: (r) => settled.push({ id: r.provider, ok: r.ok, ...(r.ok ? {} : { why: r.why }) }),
  });

  const dead = settled.find((s) => s.id === 'dead');
  assert.notEqual(dead, undefined, 'the failed worker settled');
  assert.equal(dead?.ok, false);
  assert.match(dead?.why ?? '', /auth/, 'and it says why, which is the whole value');
});

test('a listener that throws does not take the run down with it', async () => {
  // The callback is a notification channel. A run of paid work must not be
  // lost because the thing watching it broke.
  const run = await fanout({
    mode: 'consensus',
    task: 'q',
    system: 'sys',
    providers: [says('a', 'one'), says('b', 'two')],
    ctx: ctx(process.cwd()),
    onWorkerSettled: () => {
      throw new Error('listener exploded');
    },
  });

  assert.equal(run.answered, 2, 'both answers survived the broken listener');
});

test('a fanout worker is offered the delegate tool when the session has sub-agents; a consensus advisor is not', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-fanout-del-'));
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
  await fanout({ mode: 'fanout', task: 't', system: 's', providers: [watcher('w')], ctx: ctx(dir), isolate: async (id) => ({ dir, branch: `fanout/t/${id}` }), delegates });
  await fanout({ mode: 'consensus', task: 'q', system: 's', providers: [watcher('c')], ctx: ctx(dir), delegates });
  assert.equal(offered['w'], true, 'the worker can hand pieces out like an ordinary turn');
  assert.equal(offered['c'], false, 'advisors stay without sub-agents');
});
