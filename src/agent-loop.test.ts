/**
 * The loop is tested against a scripted provider rather than a live model: the
 * behaviour under test is the LOOP's, and a real model would make these cases
 * non-deterministic without testing anything extra.
 *
 * What matters here is what the loop does when things go wrong -- an exhausted
 * budget, an empty answer, a blocked call, a step limit. Each of those has a
 * wrong behaviour that looks like success, which is the failure class this
 * system exists against.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runAgentLoop, stepBudgetNote, type LoopOutcome } from './agent-loop.ts';
import { ProviderFailure, type Provider, type Turn } from './providers.ts';
import type { PolicyContext } from './policy.ts';
import type { McpRegistry, McpTool } from './mcp.ts';

/** A provider that replays a fixed script of turns. */
function scripted(turns: readonly Turn[], id = 'fake'): Provider {
  let i = 0;
  return {
    id,
    capabilities: ['shell', 'write'],
    async send(): Promise<Turn> {
      const t = turns[i++];
      if (t === undefined) throw new Error('script exhausted: the loop asked for more turns than scripted');
      return t;
    },
  };
}

const say = (text: string): Turn => ({ text, toolCalls: [], stop: 'end' });
const call = (name: string, input: Record<string, unknown>): Turn => ({
  text: '',
  toolCalls: [{ id: `c${Math.random().toString(36).slice(2, 8)}`, name, input }],
  stop: 'tools',
});

async function workspace(): Promise<PolicyContext> {
  const dir = await mkdtemp(join(tmpdir(), 'senka-loop-'));
  return { workDir: dir, scope: [] };
}

const base = { system: 'test', task: 'do the thing' };

test('Copilot sees every app tool even when the request names none of them', async () => {
  const appTools = ['edit_image', 'list_models', ...Array.from({ length: 20 }, (_, i) => `tool_${i}`)];
  const tool = (server: string, bareName: string): McpTool => ({
    name: `mcp__${server}__${bareName}`,
    server,
    bareName,
    description: 'unrelated',
    parameters: { type: 'object', properties: {} },
  });
  const mcp: McpRegistry = {
    tools: [
      ...appTools.map((name) => tool('stvorio', name)),
      ...appTools.map((name) => tool('other', name)),
    ],
    connected: ['stvorio', 'other'],
    failed: [],
    async call() { throw new Error('the model should not call a tool'); },
    retryFailed: async () => {},
    visibleTo: () => mcp,
    close: async () => {},
  };
  const provider = scripted([say('U redu.')]);
  const offered: string[] = [];
  await runAgentLoop({
    ...base,
    task: 'Ukloni crvenu fotelju sa ove slike.',
    ctx: { ...await workspace(), copilot: true, copilotSpend: { server: 'stvorio' } },
    mcp,
    provider: {
      ...provider,
      async send(messages, tools, system, signal) {
        offered.push(...tools.map((candidate) => candidate.name));
        return provider.send(messages, tools, system, signal);
      },
    },
  });
  assert.deepEqual(offered.filter((name) => name.startsWith('mcp__stvorio__')),
    appTools.map((name) => `mcp__stvorio__${name}`));
  assert.ok(offered.filter((name) => name.startsWith('mcp__other__')).length < appTools.length);

  // A message typed into a Copilot session in Senka's own panel carries no spend gate: the daemon names the server.
  const typed: string[] = [];
  await runAgentLoop({
    ...base,
    task: 'Ukloni crvenu fotelju sa ove slike.',
    ctx: { ...await workspace(), copilot: true },
    mcp,
    offerServer: 'stvorio',
    provider: { ...provider, async send(messages, tools, system, signal) { typed.push(...tools.map((t) => t.name)); return scripted([say('U redu.')]).send(messages, tools, system, signal); } },
  });
  assert.deepEqual(typed.filter((name) => name.startsWith('mcp__stvorio__')), appTools.map((name) => `mcp__stvorio__${name}`));
});

test('a write requested by the model actually lands on disk', async () => {
  const ctx = await workspace();
  const out = await runAgentLoop({
    ...base,
    ctx,
    provider: scripted([
      call('write', { path: 'hello.txt', content: 'from the model' }),
      call('done', { report: 'wrote hello.txt' }),
    ]),
  });

  assert.equal(out.status, 'done');
  assert.equal(await readFile(join(ctx.workDir, 'hello.txt'), 'utf8'), 'from the model');
});

test('a denied call is reported to the model, and the loop continues', async () => {
  const ctx = await workspace();
  const seen: string[] = [];
  const out = await runAgentLoop({
    ...base,
    ctx,
    provider: scripted([
      call('read', { path: '.env.local' }),
      call('done', { report: 'understood, left the secret alone' }),
    ]),
    onEvent: (e) => { if (e.type === 'result') seen.push(e.detail); },
  });

  assert.equal(out.status, 'done');
  assert.ok(seen.some((s) => s.startsWith('ERROR: Refused by policy')), 'the model must be told why');
});

test('a destructive call BLOCKS the loop and names what needs approval', async () => {
  const ctx = await workspace();
  const out = await runAgentLoop({
    ...base,
    ctx,
    provider: scripted([call('bash', { command: 'psql -c \"DELETE FROM assets\"' })]),
  });

  assert.equal(out.status, 'blocked');
  assert.ok(out.pending !== undefined, 'the daemon needs a fingerprint to ask about');
  assert.match(out.report, /approval/i);
});

test('an approved fingerprint lets that exact call through', async () => {
  const ctx = await workspace();
  const probe = await runAgentLoop({
    ...base,
    ctx,
    provider: scripted([call('bash', { command: 'psql -c \"DELETE FROM assets\"' })]),
  });
  assert.equal(probe.status, 'blocked');
  const fp = probe.pending?.fingerprint;
  assert.ok(fp !== undefined);

  // The SAME call, now approved. It reaches bash (and fails there, because the
  // temp dir has no database client or database) -- which proves policy let it through.
  const out = await runAgentLoop({
    ...base,
    ctx,
    provider: scripted([call('bash', { command: 'psql -c \"DELETE FROM assets\"' }), call('done', { report: 'ran' })]),
    approved: new Set([fp]),
  });
  assert.equal(out.status, 'done', 'approval must lift the block');
});

test('an empty answer at the token budget is a failure, never an answer', async () => {
  // Measured on both OpenAI-compatible workers: HTTP 200, empty content,
  // finish_reason=length. A reasoning model spent the whole budget thinking.
  const ctx = await workspace();
  const out = await runAgentLoop({
    ...base,
    ctx,
    provider: scripted([{ text: '', toolCalls: [], stop: 'length' }]),
  });

  assert.equal(out.status, 'failed');
  assert.match(out.report, /token budget/i);
});

test('running out of steps is exhausted, not done', async () => {
  const ctx = await workspace();
  const turns = Array.from({ length: 10 }, () => call('list', { path: '.' }));
  const out = await runAgentLoop({ ...base, ctx, provider: scripted(turns), maxSteps: 3 });

  assert.equal(out.status, 'exhausted');
  assert.equal(out.steps, 3);
});

test('a step-capped turn is told its budget, and warned in time to answer instead of running out', async () => {
  // 2026-11-20: a light turn (20 steps, never said) spent every step on work
  // the owner did not ask for and ended "exhausted" with no answer.
  const ctx = await workspace();
  const systems: string[] = [];
  const heeds: Provider = {
    id: 'heeds',
    capabilities: ['shell', 'write'],
    async send(messages, _t, system): Promise<Turn> {
      systems.push(system);
      return /LAST STEPS: 2 step/.test(String(messages.at(-1)?.content))
        ? call('done', { report: 'answered before the budget ran out' })
        : call('list', { path: `.${'/.'.repeat(systems.length)}` });
    },
  };
  const out = await runAgentLoop({ ...base, ctx, provider: heeds, stepBudget: { limit: 5, used: 0 } });

  assert.equal(out.status, 'done');
  assert.match(systems[0] ?? '', /STEP BUDGET: .*5 model steps/);
  assert.doesNotMatch(systems[0] ?? '', /LAST STEPS/);
  assert.equal(systems[3], systems[0]);
  assert.equal(systems.length, 4);
});

test('a growing step budget gets another share only for work that moved since the last one', async () => {
  const run = async (writes: (n: number) => boolean): Promise<{ out: LoopOutcome; systems: string[] }> => {
    const systems: string[] = [];
    const provider: Provider = {
      id: 'mover',
      capabilities: ['shell', 'write'],
      async send(_m, _t, system): Promise<Turn> {
        systems.push(system);
        const n = systems.length;
        return writes(n) ? call('write', { path: 'a.txt', content: `step ${n}` }) : call('list', { path: `.${'/.'.repeat(n)}` });
      },
    };
    const out = await runAgentLoop({ ...base, ctx: await workspace(), provider, stepBudget: { limit: 8, used: 0, growBy: 8 } });
    return { out, systems };
  };
  const still = await run(() => false);
  assert.equal(still.out.status, 'exhausted');
  assert.equal(still.systems.length, 8, 'reading alone earns nothing');
  assert.match(still.out.report, /8 steps limit; in its last steps no file changed and no plan step was finished/);

  const once = await run((n) => n === 1);
  assert.equal(once.systems.length, 16, 'one change earns one share, then it ends');

  const last = await run((n) => n === 8);
  assert.equal(last.systems.length, 16, 'a change on the very last step counts too');
  assert.equal(last.systems[15], last.systems[0], 'the system prompt stays stable for the live process');
  assert.match(last.systems[0] ?? '', /8 model steps in this turn, and 8 more/);
});

test('halfway through a step budget with no file changed, the worker is told to start the change (session 7f542762)', async () => {
  // 2026-11-23: a 60-step turn spent ~55 steps reading and changed nothing; nothing told it until the last two.
  assert.doesNotMatch(stepBudgetNote(60, 29, false), /HALFWAY/);
  assert.match(stepBudgetNote(60, 30, false), /HALFWAY: 30 of 60 steps used and no file changed yet/);
  assert.doesNotMatch(stepBudgetNote(60, 30, true), /HALFWAY/, 'a run that is changing files is not nagged');
  assert.doesNotMatch(stepBudgetNote(60, 58, false), /HALFWAY/, 'on the last steps only LAST STEPS speaks');
});

test('a step budget says from the first step that waiting with bg_wait is free and bash looks are not (session 944a6769)', () => {
  // 2026-11-29: a render was followed with `tail` of its log, a charged step each, until the 60 steps ran out mid-render.
  assert.match(stepBudgetNote(60, 0, false), /bg_wait on a background process that is still running is not charged.*bash look/);
  assert.match(stepBudgetNote(60, 0, true, true), /bg_wait on a background process that is still running is not charged/);
});

test('a changed turn is warned in time to deliver and can record finished plan steps before reporting', () => {
  assert.doesNotMatch(stepBudgetNote(60, 53, true), /WRAP-UP/);
  assert.doesNotMatch(stepBudgetNote(60, 54, false), /WRAP-UP/);
  const wrapUp = stepBudgetNote(60, 54, true);
  assert.match(wrapUp, /WRAP-UP: .*6 steps left/);
  assert.equal(stepBudgetNote(60, 57, true), wrapUp, 'the system prompt stays stable for the live process');
  assert.match(wrapUp, /If commit and merge submission are part of this task, complete them before calling `done`/);
  // Session 99ad8c83: with 6 steps left it installed a dependency for the next part and ended on it.
  assert.match(wrapUp, /Do not start a new part of the work now/);
  assert.match(stepBudgetNote(60, 58, true), /update the whole plan.*final step for `done`/);
  assert.match(stepBudgetNote(60, 59, true), /Call `done` NOW with what you have and what is still open/);
});

test('a turn with visual work not yet shown is told at wrap-up to keep steps for the pictures (session 465f101a)', () => {
  // 2026-12-03: web/app.js and app.css changed; the first word about showing it came as done's refusal on step 60, so the turn ended "exhausted".
  const visual = stepBudgetNote(60, 54, true, false, true);
  assert.match(visual, /WRAP-UP: .*screen.*browser_screenshot.*view_media.*publish_page.*`visual`/s);
  assert.doesNotMatch(stepBudgetNote(60, 54, true), /browser_screenshot/, 'work nobody can see is told nothing');
});

test('a maxSteps-only run (a delegate) is told its budget and warned before the end too', async () => {
  const ctx = await workspace();
  const systems: string[] = [];
  const heeds: Provider = {
    id: 'heeds',
    capabilities: ['shell', 'write'],
    async send(messages, _t, system): Promise<Turn> {
      systems.push(system);
      return /LAST STEPS: 2 step/.test(String(messages.at(-1)?.content)) ? call('done', { report: 'answered in time' }) : call('list', { path: `.${'/.'.repeat(systems.length)}` });
    },
  };
  const out = await runAgentLoop({ ...base, ctx, provider: heeds, maxSteps: 5 });

  assert.equal(out.status, 'done');
  assert.match(systems[0] ?? '', /STEP BUDGET: .*5 model steps/);
  assert.equal(systems[3], systems[0]);
});

test('a maxSteps-only run (a delegate, Research) is not charged for the further calls of one model step (session 0a72ef8a)', async () => {
  const ctx = await workspace();
  const run = (sameStep: boolean): Promise<LoopOutcome> => {
    let n = 0;
    const provider: Provider = {
      id: 'live',
      capabilities: ['shell', 'write'],
      async send(): Promise<Turn> {
        n++;
        const t = n === 8 ? call('done', { report: 'answered' }) : call('list', { path: `.${'/.'.repeat(n)}` });
        return n > 1 && sameStep ? { ...t, sameStep } : t;
      },
    };
    return runAgentLoop({ ...base, ctx, provider, maxSteps: 3 });
  };
  assert.equal((await run(true)).status, 'done');
  assert.equal((await run(false)).status, 'exhausted', 'separate model steps still run out');
});

test('a provider failure is rethrown so the router can switch, not swallowed', async () => {
  const ctx = await workspace();
  const dying: Provider = {
    id: 'ratelimited',
    capabilities: [],
    async send(): Promise<Turn> {
      throw new ProviderFailure({ kind: 'rate_limit', retryAfterMs: 60_000 }, '429');
    },
  };

  await assert.rejects(
    () => runAgentLoop({ ...base, ctx, provider: dying }),
    (e: unknown) => e instanceof ProviderFailure && e.detail.kind === 'rate_limit',
  );
});

test('history carries across providers, so a second one resumes the first', async () => {
  const ctx = await workspace();
  const first = await runAgentLoop({
    ...base,
    ctx,
    provider: scripted([call('write', { path: 'step1.txt', content: 'a' }), say('did step one')], 'provider-a'),
  });
  assert.equal(first.status, 'done');

  const second = await runAgentLoop({
    ...base,
    task: 'continue',
    ctx,
    provider: scripted([call('write', { path: 'step2.txt', content: 'b' }), say('did step two')], 'provider-b'),
    history: first.messages,
  });

  assert.equal(second.status, 'done');
  // The second provider was handed everything the first said and did.
  assert.ok(second.messages.length > first.messages.length);
  assert.equal(await readFile(join(ctx.workDir, 'step1.txt'), 'utf8'), 'a');
  assert.equal(await readFile(join(ctx.workDir, 'step2.txt'), 'utf8'), 'b');
});

test('edit refuses a string that is absent or ambiguous', async () => {
  const ctx = await workspace();
  const seen: string[] = [];
  await runAgentLoop({
    ...base,
    ctx,
    provider: scripted([
      call('write', { path: 'f.txt', content: 'x\nx\n' }),
      call('edit', { path: 'f.txt', old: 'x', new: 'y' }),
      call('edit', { path: 'f.txt', old: 'zzz', new: 'y' }),
      call('done', { report: 'tried' }),
    ]),
    onEvent: (e) => { if (e.type === 'result') seen.push(e.detail); },
  });

  assert.ok(seen.some((s) => /appears 2 times/.test(s)), 'ambiguous edit must be refused');
  assert.ok(seen.some((s) => /not found/.test(s)), 'missing string must be refused');
  // Neither edit applied: the file is untouched.
  assert.equal(await readFile(join(ctx.workDir, 'f.txt'), 'utf8'), 'x\nx\n');
});

test('an MCP tool the instructions name by its full name is offered, whatever words the request has', async () => {
  // 20 tools: above the small-surface floor, so the word filter decides.
  const tools = Array.from({ length: 20 }, (_, i) => ({ name: `mcp__other__tool_${i}`, server: 'other', bareName: `tool_${i}`, description: `start thing ${i}`, parameters: {} }));
  tools.push({ name: 'mcp__senka__senka_fanout', server: 'senka', bareName: 'senka_fanout', description: 'Fan out to several models', parameters: {} });
  const mcp = { tools, connected: [], failed: [], call: async () => ({ text: '', isError: false }), retryFailed: async () => {}, visibleTo: () => mcp, close: async () => {} };
  const offered: string[][] = [];
  const provider: Provider = {
    id: 'fake',
    capabilities: ['shell'],
    async send(_m, t): Promise<Turn> {
      offered.push(t.map((x) => x.name));
      return call('done', { report: 'ok' });
    },
  };
  const run = (system: string) => runAgentLoop({ system, task: 'Start the Playbook now.', ctx: { workDir: tmpdir(), scope: [] }, provider, mcp: mcp as never });
  await run('PLAYBOOK: call mcp__senka__senka_fanout with mode=consensus.');
  assert.ok(offered.at(-1)!.includes('mcp__senka__senka_fanout'), `named in the system prompt: ${offered.at(-1)!.join(',')}`);
  await run('no tool named here');
  assert.ok(!offered.at(-1)!.includes('mcp__senka__senka_fanout'), 'not named: the word filter still decides');
});

// Phase 6 (docs/PLAN-kontekst-usteda.md): past 600k tokens in one step the worker starts fresh from the note.
test('a step past 600k input tokens folds the conversation into a note before the next step; below it nothing folds', async () => {
  const { FRESH_START_TOKENS } = await import('./agent-loop.ts');
  assert.equal(FRESH_START_TOKENS, 600_000, 'the owner\'s threshold');
  const history = Array.from({ length: 30 }, (_, i) => ({ role: i % 2 === 0 ? 'user' as const : 'assistant' as const, content: `earlier message ${i}` }));
  const run = async (tokens: number) => {
    const sent: number[] = [];
    const details: string[] = [];
    let k = 0;
    const provider: Provider = {
      id: 'fake',
      capabilities: [],
      async send(messages): Promise<Turn> {
        sent.push(messages.length);
        return k++ === 0
          ? { text: '', toolCalls: [{ id: 'c1', name: 'list', input: { path: '.' } }], stop: 'tools', usage: { inputTokens: tokens, outputTokens: 10, cachedTokens: 0 } }
          : { text: 'gotovo', toolCalls: [], stop: 'end' };
      },
    };
    const dir = await mkdtemp(join(tmpdir(), 'senka-fresh-'));
    await runAgentLoop({ provider, ctx: { workDir: dir, scope: [] }, system: 'RULES', task: 'nastavi', history, onEvent: (e) => { details.push(e.detail); } });
    return { sent, details };
  };
  const big = await run(FRESH_START_TOKENS + 1);
  assert.ok((big.sent[1] ?? 0) < (big.sent[0] ?? 0), `the second step got ${big.sent[1]} messages after ${big.sent[0]}`);
  assert.ok(big.details.some((d) => /passed 600000 tokens: folded \d+ earlier messages into a note and started the worker fresh/.test(d)));
  const small = await run(FRESH_START_TOKENS);
  assert.ok((small.sent[1] ?? 0) > (small.sent[0] ?? 0), 'at the threshold itself the conversation only grows');
  assert.ok(!small.details.some((d) => /started the worker fresh/.test(d)));
});
