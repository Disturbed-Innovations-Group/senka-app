/**
 * Reading five answers to one question.
 *
 * The comparer is a model, so what can be tested deterministically is the
 * SHAPE around it: what it is asked, who is asked to do it, and what happens
 * when the answers are missing, singular, or absent entirely.
 *
 * Those are the cases that turn a comparison into a misleading one -- "3 of 5
 * answered" presented as a consensus of five, a model marking its own work
 * without saying so, or a failed comparison handing back its last words as
 * though they were the comparison.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compare, consensusRoles, pickComparer, type Answer } from './compare.ts';
import type { Message, Provider, Turn } from './providers.ts';
import type { ToolDefinition } from './tools.ts';

const root = () => mkdtemp(join(tmpdir(), 'senka-compare-'));

/** Answers with a fixed report, recording what it was asked. */
function comparer(report = 'AGREED\nnothing\n\nDISAGREED\nnothing'): {
  provider: Provider;
  seen: { task: string; system: string }[];
} {
  const seen: { task: string; system: string }[] = [];
  return {
    seen,
    provider: {
      id: 'judge',
      capabilities: [],
      async send(messages: readonly Message[], _t: readonly ToolDefinition[], system: string): Promise<Turn> {
        const last = messages[messages.length - 1];
        seen.push({ task: typeof last?.content === 'string' ? last.content : '', system });
        return { text: '', toolCalls: [{ id: 'c1', name: 'done', input: { report } }], stop: 'tools' };
      },
    },
  };
}

const ANSWERS: readonly Answer[] = [
  { provider: 'alpha', text: 'The migration is safe.', ok: true },
  { provider: 'beta', text: 'It drops a column.', ok: true },
];

test('the comparer is given the question and every answer, named', async () => {
  // Naming is the point. "Two models disagree" is unusable; "alpha says safe,
  // beta says it drops a column" can be checked against the code.
  const { provider, seen } = comparer();
  const ctx = { workDir: await root(), scope: [] };

  await compare({ question: 'is this migration safe?', answers: ANSWERS, provider, ctx, system: 'BASE' });

  const task = seen[0]!.task;
  assert.match(task, /is this migration safe\?/);
  assert.match(task, /--- alpha ---/);
  assert.match(task, /--- beta ---/);
  assert.match(task, /The migration is safe\./);
  assert.match(task, /It drops a column\./);
});

test('the judge decides by evidence, keeps the divergence, and labels its answer as its own', async () => {
  // Owner, 2026-11-01: one detailed report with for/against and a reasoned
  // conclusion. Since 2026-12-19 it is a JUDGE: it reads both rounds, checks
  // the disputed claims itself and never decides by how many said a thing.
  const { provider, seen } = comparer();
  const ctx = { workDir: await root(), scope: [] };

  await compare({ question: 'q', answers: ANSWERS, provider, ctx, system: 'BASE' });

  const system = seen[0]!.system;
  assert.match(system, /JUDGE of a consensus run/);
  assert.match(system, /FINAL ANSWER/);
  assert.match(system, /STILL DISPUTED/);
  assert.match(system, /WHO CHANGED POSITION/);
  assert.match(system, /Never decide by counting/);
  assert.match(system, /CHECK the claims the workers still dispute/);
  assert.match(system, /FOR and AGAINST/);
  assert.match(system, /Never smooth a disagreement/);
  assert.match(system, /ONLY ONE SAW IT/);
  assert.match(system, /TOOLS AND FAILURES/);
  assert.match(system, /Label it as yours/);
  assert.match(system, /Never invent a position/);
  assert.doesNotMatch(system, /six points/, 'the short answer shape is not imposed on the report');
});

test('a missing answer is NAMED, and counted', async () => {
  // A consensus of two presented as a consensus of four is worse than no
  // consensus: the person reads agreement where two models simply were not
  // there.
  const { provider, seen } = comparer();
  const ctx = { workDir: await root(), scope: [] };

  const r = await compare({
    question: 'q',
    answers: [
      ...ANSWERS,
      { provider: 'gamma', text: '', ok: false, why: 'rate limited' },
      { provider: 'delta', text: '', ok: true },
    ],
    provider,
    ctx,
    system: 'BASE',
  });

  assert.equal(r.answered, 2);
  assert.equal(r.asked, 4);
  assert.deepEqual(r.missing, ['gamma', 'delta']);
  // And the comparer itself is told, so it can say so in its own words.
  // With the reason, when there is one: "rate limited" and "said nothing" weigh differently.
  assert.match(seen[0]!.task, /did not answer: gamma \(rate limited\), delta/);
});

test('an empty answer counts as missing, not as an answer that said nothing', async () => {
  // A worker that returned `ok` with no text has not answered. Passing it
  // through would give the comparer a blank column to reason about.
  const { provider } = comparer();
  const ctx = { workDir: await root(), scope: [] };

  const r = await compare({
    question: 'q',
    answers: [{ provider: 'alpha', text: 'Something.', ok: true }, { provider: 'beta', text: '   ', ok: true }],
    provider,
    ctx,
    system: 'BASE',
  });

  assert.deepEqual(r.missing, ['beta']);
});

test('one answer is reported as one opinion, not as a comparison', async () => {
  // Running a model to "compare" a single answer would produce a restatement
  // that reads like a second opinion.
  const { provider, seen } = comparer();
  const ctx = { workDir: await root(), scope: [] };

  const r = await compare({
    question: 'q',
    answers: [{ provider: 'alpha', text: 'Only me.', ok: true }, { provider: 'beta', text: '', ok: false, why: 'down' }],
    provider,
    ctx,
    system: 'BASE',
  });

  assert.equal(r.answered, 1);
  assert.match(r.text, /Only alpha answered/);
  assert.match(r.text, /one opinion rather than a comparison/);
  assert.deepEqual(seen, [], 'no model was run');
});

test('no answers at all is said plainly, and nothing is run', async () => {
  const { provider, seen } = comparer();
  const ctx = { workDir: await root(), scope: [] };

  const r = await compare({
    question: 'q',
    answers: [{ provider: 'alpha', text: '', ok: false, why: 'down' }],
    provider,
    ctx,
    system: 'BASE',
  });

  assert.equal(r.answered, 0);
  assert.match(r.text, /nothing to compare/);
  assert.deepEqual(seen, []);
});

test('a comparison that did NOT finish is LABELLED, not passed off as one', async () => {
  // Its last words are not the comparison. Handing them back as though they
  // were is the silent failure this whole project is against.
  //
  // It has to actually fail to finish: a provider returning `stop: 'end'` with
  // no tool calls ends the turn as DONE, so the first version of this test
  // measured the happy path while claiming to measure the sad one. Calling a
  // tool every step and never `done` is what stops it short.
  //
  // WHICH non-done status it gets is deliberately not asserted. This model
  // repeats one identical call, so since 2026-09-22 it ends as `failed` -- the
  // loop recognises the repetition -- where before it ran to a step ceiling and
  // ended `exhausted`. The property worth pinning is that an unfinished
  // comparison says so on its front, whatever the reason was.
  const ctx = { workDir: await root(), scope: [] };
  const stubborn: Provider = {
    id: 'judge',
    capabilities: [],
    async send(): Promise<Turn> {
      return {
        text: '',
        toolCalls: [{ id: `c${Math.random()}`, name: 'list', input: { path: '.' } }],
        stop: 'tools',
      };
    },
  };

  const r = await compare({ question: 'q', answers: ANSWERS, provider: stubborn, ctx, system: 'BASE' });

  assert.equal(r.answered, 2, 'the counts stay honest');
  assert.match(r.text, /ended as "(?!done)/, 'a non-done status is on the front of it');
  assert.match(r.text, /may be incomplete/);
});

// ----------------------------------------------------------- who answers, who judges

test('the judge never answers: one model is kept back, or one that was not named', () => {
  const p = (...ids: string[]) => ids.map((id) => ({ id }));
  const ids = (r: { answerers: readonly { id: string }[]; judge: { id: string } | null }) => ({ answerers: r.answerers.map((x) => x.id), judge: r.judge?.id ?? null });

  // Everyone was asked and three or more are there: the first is kept back.
  assert.deepEqual(ids(consensusRoles(p('a', 'b', 'c', 'd'), p('a', 'b', 'c', 'd'))), { answerers: ['b', 'c', 'd'], judge: 'a' });
  assert.deepEqual(ids(consensusRoles(p('a', 'b', 'c'), p('a', 'b', 'c'))), { answerers: ['b', 'c'], judge: 'a' });
  // A named subset: a model that was not asked judges, and everyone named answers.
  assert.deepEqual(ids(consensusRoles(p('b', 'c'), p('a', 'b', 'c'))), { answerers: ['b', 'c'], judge: 'a' });
  assert.deepEqual(ids(consensusRoles(p('c'), p('a', 'b', 'c'))), { answerers: ['c'], judge: 'a' });
});

test('two models both answer and NOBODY judges; one model answers alone', () => {
  // Keeping one of two back would leave one answer and nothing to challenge;
  // letting one of them judge is a model marking its own work.
  const two = consensusRoles([{ id: 'a' }, { id: 'b' }], [{ id: 'a' }, { id: 'b' }]);
  assert.deepEqual(two.answerers.map((x) => x.id), ['a', 'b']);
  assert.equal(two.judge, null);

  const one = consensusRoles([{ id: 'a' }], [{ id: 'a' }]);
  assert.deepEqual(one.answerers.map((x) => x.id), ['a']);
  assert.equal(one.judge, null);

  const none = consensusRoles([], [{ id: 'a' }]);
  assert.deepEqual(none.answerers, [], 'nobody named that is available: the caller refuses the run');
});

// ----------------------------------------------------------- who compares (the cloud worker's one-round comparison)

test('the comparer is someone who did NOT answer, when there is one', async () => {
  // A model weighing its own answer against four others is marking its own
  // work, and the bias reads as a well-argued comparison that happens to
  // favour one column.
  const providers = [
    { id: 'alpha', capabilities: [], send: async () => ({ text: '', toolCalls: [], stop: 'end' as const }) },
    { id: 'beta', capabilities: [], send: async () => ({ text: '', toolCalls: [], stop: 'end' as const }) },
    { id: 'gamma', capabilities: [], send: async () => ({ text: '', toolCalls: [], stop: 'end' as const }) },
  ];

  const picked = pickComparer(providers, ['alpha', 'beta']);
  assert.equal(picked?.provider.id, 'gamma');
  assert.equal(picked?.conflicted, false);
});

test('when everyone answered, the conflict is FLAGGED rather than hidden', async () => {
  // A biased comparison is still worth more than five columns nobody reads --
  // but only if the person knows to read it that way.
  const providers = [
    { id: 'alpha', capabilities: [], send: async () => ({ text: '', toolCalls: [], stop: 'end' as const }) },
    { id: 'beta', capabilities: [], send: async () => ({ text: '', toolCalls: [], stop: 'end' as const }) },
  ];

  const picked = pickComparer(providers, ['alpha', 'beta']);
  assert.notEqual(picked, null);
  assert.equal(picked?.conflicted, true);
});

test('no provider at all yields no comparer, rather than a crash', async () => {
  assert.equal(pickComparer([], ['alpha']), null);
});
