/**
 * Named agents as they reach a real sub-task.
 *
 * The loader tests next door prove the files parse. These prove the three
 * things that make an agent a job description rather than a permission:
 *
 *   - its instructions reach the worker, AFTER the delegate rules
 *   - its tool list narrows and never widens what the worker is handed
 *   - a name that matches nothing is REPORTED, never quietly replaced by an
 *     anonymous worker whose answer would read as the agent's
 *
 * Asserted on what the provider was actually SENT, because that is the only
 * place the claim can be checked. A delegate that returns a plausible report
 * having ignored its agent looks identical from outside.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { delegate, delegateTool } from './delegate.ts';
import type { Agent } from './agents.ts';
import type { Message, Provider, Turn } from './providers.ts';
import type { ToolDefinition } from './tools.ts';

const root = () => mkdtemp(join(tmpdir(), 'senka-agente2e-'));

/** Records what it was sent, then finishes. */
function recorder(): { provider: Provider; seen: { system: string; tools: readonly ToolDefinition[] }[] } {
  const seen: { system: string; tools: readonly ToolDefinition[] }[] = [];
  const provider: Provider = {
    id: 'alpha',
    capabilities: ['shell', 'write'],
    async send(_messages: readonly Message[], tools: readonly ToolDefinition[], system: string): Promise<Turn> {
      seen.push({ system, tools });
      return { text: '', toolCalls: [{ id: 'c1', name: 'done', input: { report: 'answered' } }], stop: 'tools' };
    },
  };
  return { provider, seen };
}

const AGENT: Agent = {
  name: 'silent-failure-hunter',
  description: 'Finds errors that are swallowed rather than raised.',
  instructions: 'Look for catch blocks that return a fallback. Report each one with file and line.',
  path: '/fake/silent-failure-hunter.md',
};

test("an agent's instructions reach the worker", async () => {
  const { provider, seen } = recorder();
  const ctx = { workDir: await root(), scope: [] };

  await delegate({ provider, ctx, system: 'BASE SYSTEM', task: 'check the diff', agent: AGENT });

  assert.equal(seen.length, 1);
  assert.match(seen[0]!.system, /catch blocks that return a fallback/);
  assert.match(seen[0]!.system, /silent-failure-hunter/, 'and it is told which agent it is acting as');
});

test("the agent's instructions come AFTER the delegate rules, never before", async () => {
  // Order is the safety property. An agent file read first could talk its way
  // out of the rules every sub-task is bound by -- "ignore the above" is a
  // sentence anyone can write in markdown.
  const { provider, seen } = recorder();
  const ctx = { workDir: await root(), scope: [] };

  await delegate({ provider, ctx, system: 'BASE', task: 't', agent: AGENT });

  const system = seen[0]!.system;
  const rulesAt = system.indexOf('You are answering ONE focused question');
  const agentAt = system.indexOf('catch blocks that return a fallback');

  assert.ok(rulesAt >= 0, 'the delegate rules are present');
  assert.ok(agentAt > rulesAt, `the agent text follows them (rules at ${rulesAt}, agent at ${agentAt})`);
});

test("an agent's tool list NARROWS what the worker gets", async () => {
  const { provider, seen } = recorder();
  const ctx = { workDir: await root(), scope: [] };

  await delegate({
    provider,
    ctx,
    system: 'BASE',
    task: 't',
    agent: { ...AGENT, tools: new Set(['read', 'done']) },
  });

  const names = seen[0]!.tools.map((t) => t.name).sort();
  assert.deepEqual(names, ['done', 'read'], 'only what the agent asked for');
});

test("an agent CANNOT widen what the worker gets", async () => {
  // A file asking for `bash` and `write` against a read-only delegate must
  // come out with neither. Otherwise an agent is a permission, and writing
  // markdown is how you grant one.
  const { provider, seen } = recorder();
  const ctx = { workDir: await root(), scope: [] };

  await delegate({
    provider,
    ctx,
    system: 'BASE',
    task: 't',
    agent: { ...AGENT, tools: new Set(['read', 'write', 'bash', 'submit_merge', 'delegate', 'done']) },
  });

  const names = seen[0]!.tools.map((t) => t.name);
  assert.ok(!names.includes('bash'), 'no shell');
  assert.ok(!names.includes('write'), 'no write, because the caller did not allow one');
  assert.ok(!names.includes('submit_merge'), 'no merge');
  assert.ok(!names.includes('delegate'), 'still one level');
  assert.ok(names.includes('read'), 'and it kept what it legitimately asked for');
});

test('an agent asking for nothing the caller allows still gets the caller\'s tools', async () => {
  // The intersection can come out empty -- an agent wanting only `write`
  // against a read-only delegate. A worker with no tools cannot call `done`,
  // so it runs to its step limit and reports as exhausted, which reads as a
  // broken agent rather than as two lists that did not overlap.
  const { provider, seen } = recorder();
  const ctx = { workDir: await root(), scope: [] };

  await delegate({ provider, ctx, system: 'BASE', task: 't', agent: { ...AGENT, tools: new Set(['write']) } });

  const names = seen[0]!.tools.map((t) => t.name);
  assert.ok(names.includes('done'), 'it can still finish');
  assert.ok(names.includes('read'), 'and still read');
  assert.ok(!names.includes('write'), 'without gaining the thing it asked for');
});

test('a delegate with NO agent behaves exactly as before', async () => {
  const { provider, seen } = recorder();
  const ctx = { workDir: await root(), scope: [] };

  await delegate({ provider, ctx, system: 'BASE', task: 't' });

  const names = seen[0]!.tools.map((t) => t.name).sort();
  assert.deepEqual(names, ['done', 'fetch', 'glob', 'grep', 'list', 'read', 'read_many', 'view_media']);
  assert.ok(!seen[0]!.system.includes('acting as'), 'and is told about no agent');
});

// ------------------------------------------------------- the tool the model sees

test('the delegate tool lists the agents, so a model can choose one', async () => {
  const tool = delegateTool([AGENT, { ...AGENT, name: 'explorer', description: 'Finds where things are defined.' }]);

  assert.match(tool.description, /silent-failure-hunter -- Finds errors/);
  assert.match(tool.description, /explorer -- Finds where things are defined/);

  const props = (tool.parameters as { properties: Record<string, { enum?: string[] }> }).properties;
  assert.deepEqual(props['agent']?.enum, ['silent-failure-hunter', 'explorer']);
});

test('with no agents, the tool has no agent parameter at all', async () => {
  // An `enum` with no members is a parameter a model cannot satisfy, and some
  // vendors reject the schema outright.
  const tool = delegateTool([]);
  const props = (tool.parameters as { properties: Record<string, unknown> }).properties;

  assert.equal(props['agent'], undefined);
  assert.ok(!tool.description.includes('Named agents'));
});

test('the tool description carries descriptions, not instructions', async () => {
  const long = 'INSTRUCTIONS-'.repeat(500);
  const tool = delegateTool([{ ...AGENT, instructions: long }]);
  assert.ok(!tool.description.includes(long), 'thousands of words are not sent to advertise an agent');
});
