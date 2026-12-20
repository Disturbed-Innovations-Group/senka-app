/** `tier: "standard"` on delegate reaches delegateTo; anything else does not lower the sub-task. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runAgentLoop } from './agent-loop.ts';
import { delegateTool } from './delegate.ts';
import { ProviderFailure, type Provider, type Turn } from './providers.ts';
import { Daemon } from './daemon.ts';
import type { LoopOptions } from './agent-loop.ts';

async function tierSeen(input: Record<string, unknown>): Promise<unknown> {
  const dir = await mkdtemp(join(tmpdir(), 'senka-tier-'));
  let seen: unknown = 'never called';
  const caller: Provider = {
    id: 'caller',
    capabilities: [],
    async send(messages): Promise<Turn> {
      if (messages.some((m) => m.role === 'tool')) return { text: '', toolCalls: [{ id: 'f', name: 'done', input: { report: 'ok' } }], stop: 'tools' };
      return { text: '', toolCalls: [{ id: 'd1', name: 'delegate', input: { task: 'find x', ...input } }], stop: 'tools' };
    },
  };
  await runAgentLoop({
    provider: caller,
    ctx: { workDir: dir, scope: [] },
    system: 's',
    task: 't',
    delegateTo: async (_t, _c, _a, _m, _b, tier) => {
      seen = tier;
      return { report: 'r' };
    },
  });
  return seen;
}

test('delegate tier: "standard" is passed on; "strong", absent or junk is not', async () => {
  assert.equal(await tierSeen({ tier: 'standard' }), 'standard');
  assert.equal(await tierSeen({ tier: 'strong' }), undefined);
  assert.equal(await tierSeen({}), undefined);
  assert.equal(await tierSeen({ tier: 'bogus' }), undefined);
});

test('a read delegate retries with an eligible provider after authentication fails', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-delegate-auth-'));
  const attempted: string[] = [];
  const expired: Provider = {
    id: 'expired', capabilities: [],
    async send() {
      attempted.push('expired');
      throw new ProviderFailure({ kind: 'auth' }, 'subscription requires renewal');
    },
  };
  let fallbackProblem: 'auth' | 'fatal' | undefined;
  const ready: Provider = {
    id: 'ready', capabilities: [],
    async send() {
      attempted.push('ready');
      if (fallbackProblem === 'auth') throw new ProviderFailure({ kind: 'auth' }, 'second subscription requires renewal');
      if (fallbackProblem === 'fatal') throw new ProviderFailure({ kind: 'fatal', message: 'CLI failed' }, 'CLI failed');
      return { text: 'review from the available model', toolCalls: [], stop: 'end' };
    },
  };
  const daemon = new Daemon({ port: 0, stateRoot: dir, providers: [expired, ready], system: 's' });
  const inside = daemon as unknown as { delegateFor(id: string, env: unknown): NonNullable<LoopOptions['delegateTo']> };
  const run = inside.delegateFor('test', { mcp: null, boxSystem: 's', touched: new Set() });
  const answer = await run('read the notes', { workDir: dir, scope: [] });
  assert.deepEqual(attempted, ['expired', 'ready']);
  assert.match(answer.report, /review from the available model/);
  for (const problem of ['auth', 'fatal'] as const) {
    fallbackProblem = problem;
    const failure = await run('read the notes', { workDir: dir, scope: [] });
    assert.equal(failure.ok, false);
    assert.match(failure.report, problem === 'auth' ? /second subscription/ : /CLI failed/);
  }
});

test('a read delegate moves past a failed login and a refused model, trying each provider once', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-delegate-mixed-'));
  const attempted: string[] = [];
  const provider = (id: string, failure?: ProviderFailure): Provider => ({
    id, capabilities: [],
    async send() {
      attempted.push(id);
      if (failure !== undefined) throw failure;
      return { text: 'answer from the last model', toolCalls: [], stop: 'end' };
    },
  });
  const daemon = new Daemon({
    port: 0, stateRoot: dir, system: 's',
    providers: [
      provider('expired', new ProviderFailure({ kind: 'auth' }, 'subscription requires renewal')),
      provider('refused', new ProviderFailure({ kind: 'fatal', message: 'invalid model selection' }, 'invalid model selection')),
      provider('ready'),
    ],
  });
  const inside = daemon as unknown as { delegateFor(id: string, env: unknown): NonNullable<LoopOptions['delegateTo']> };
  const run = inside.delegateFor('test', { mcp: null, boxSystem: 's', touched: new Set() });
  const answer = await run('read the notes', { workDir: dir, scope: [] });
  assert.deepEqual(attempted, ['expired', 'refused', 'ready']);
  assert.match(answer.report, /refused refused its configured model; retrying on ready/);
  assert.match(answer.report, /answer from the last model/);
});

test('the delegate tool offers tier', () => {
  const props = (delegateTool([]).parameters as { properties: Record<string, { enum?: string[] }> }).properties;
  assert.deepEqual(props['tier']?.enum, ['standard', 'strong']);
});
