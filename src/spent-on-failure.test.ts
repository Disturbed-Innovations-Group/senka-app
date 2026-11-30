/**
 * TODO -316: tokens a run spent before its vendor failed must reach the ledger.
 *
 * A worker that spends at step 1 and is rate limited at step 2 was paid for at
 * step 1. Until 2026-10-11 that spend died with the exception on every path
 * the failure could take -- router fallback, fan-out worker, scatter planner,
 * delegate -- and the ledger called the attempt free. Each path is proven here
 * by calling it, not by looking for a trace of it.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runAgentLoop } from './agent-loop.ts';
import { Router } from './router.ts';
import { delegate } from './delegate.ts';
import { compare } from './compare.ts';
import { Daemon } from './daemon.ts';
import { ProviderFailure, spentOf, type Provider, type Turn } from './providers.ts';

const usage = (n: number) => ({ inputTokens: n, outputTokens: n / 10 });

/** Spends `n` input tokens on a harmless step, then its vendor rate-limits it. */
function spendsThenFails(id: string, n = 100): Provider {
  let step = 0;
  return {
    id,
    capabilities: ['shell', 'write'],
    async send(): Promise<Turn> {
      step++;
      if (step === 1) {
        return {
          text: '',
          toolCalls: [{ id: `c${id}`, name: 'plan', input: { steps: [{ id: 's', text: 'look', state: 'doing' }] } }],
          stop: 'tools',
          usage: usage(n),
          model: 'test-model',
        };
      }
      throw new ProviderFailure({ kind: 'rate_limit', retryAfterMs: null }, `${id} slow down`);
    },
  };
}

/** Answers at once, spending `n`. */
function answers(id: string, n = 50): Provider {
  return {
    id,
    capabilities: ['shell', 'write'],
    async send(messages): Promise<Turn> {
      return {
        text: `did: ${messages.find((m) => m.role === 'user')?.content ?? ''}`,
        toolCalls: [],
        stop: 'end',
        usage: usage(n),
        model: 'test-model',
      };
    },
  };
}

const ws = async () => ({ workDir: await mkdtemp(join(tmpdir(), 'senka-spent-')), scope: [] });

test('the loop sends what it spent out WITH the vendor failure', async () => {
  const err = await runAgentLoop({ provider: spendsThenFails('a'), ctx: await ws(), system: 's', task: 't' }).then(
    () => null,
    (e: unknown) => e,
  );
  assert.ok(err instanceof ProviderFailure, 'still rethrown: the router decides');
  assert.equal(spentOf(err)?.inputTokens, 100);
  assert.equal(spentOf(err)?.model, 'test-model');
});

test('a failure that already carries an inner spend gets the sum, not a replacement', async () => {
  const inner = new ProviderFailure({ kind: 'rate_limit', retryAfterMs: null }, 'x');
  inner.spent = { inputTokens: 7, outputTokens: 1, cachedTokens: 0, model: 'inner' };
  let step = 0;
  const p: Provider = {
    id: 'a',
    capabilities: [],
    async send(): Promise<Turn> {
      if (++step === 1) {
        return { text: '', toolCalls: [{ id: 'c', name: 'plan', input: { steps: [] } }], stop: 'tools', usage: usage(100), model: 'outer' };
      }
      throw inner;
    },
  };
  const err = await runAgentLoop({ provider: p, ctx: await ws(), system: 's', task: 't' }).catch((e: unknown) => e);
  assert.equal(spentOf(err)?.inputTokens, 107);
});

test('the router records a failed attempt\'s spend before falling through', async () => {
  const router = new Router([spendsThenFails('a'), answers('b')]);
  const r = await router.run({ system: 's', task: 't', ctx: await ws() });
  assert.equal(r.kind, 'completed');
  const failed = r.attempts.find((x) => x.provider === 'a');
  assert.equal(failed?.result, 'rate_limit');
  assert.equal(failed?.usage?.inputTokens, 100);
});

test('a delegate whose vendor fails hands its spend back to the caller', async () => {
  const r = await delegate({ provider: spendsThenFails('a'), ctx: await ws(), system: 's', task: 't' });
  assert.match(r.report, /could not run/);
  assert.equal(r.usage?.inputTokens, 100);
});

test('a comparison returns what the comparer spent (it used to be dropped even on success)', async () => {
  const c = await compare({
    question: 'q',
    answers: [
      { provider: 'x', text: 'one', ok: true },
      { provider: 'y', text: 'two', ok: true },
    ],
    provider: answers('z', 40),
    ctx: await ws(),
    system: 's',
  });
  assert.equal(c.usage?.inputTokens, 40);
});

async function boot(providers: readonly Provider[]) {
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-spent-d-'));
  const daemon = new Daemon({ port: 0, stateRoot, providers, system: 'test system' });
  const { port, close } = await daemon.start();
  const base = `http://127.0.0.1:${port}`;
  const ledger = (id: string) => (daemon as unknown as { ledger: { forSession(s: string): { input: number } } }).ledger.forSession(id).input;
  return { daemon, base, close, ledger };
}

async function session(base: string, workDir: string): Promise<string> {
  const r = await fetch(`${base}/api/session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'spent', workDir }),
  });
  return ((await r.json()) as { id: string }).id;
}

test('an ordinary turn: the first vendor\'s spend before its fallback reaches the ledger', async () => {
  // The case the owner pays for most often: Claude rate-limited mid-turn, GPT finishes.
  const { daemon, base, close, ledger } = await boot([spendsThenFails('a'), answers('b')]);
  try {
    const id = await session(base, (await ws()).workDir);
    await daemon.send(id, 'do it', 'a', 'owner');
    assert.equal(ledger(id), 150, '100 from the failed attempt + 50 from the one that finished');
  } finally {
    await close();
  }
});

test('a scatter worker that spends and then fails is charged, and its requeued task too', async () => {
  const { execFileSync } = await import('node:child_process');
  const { writeFile } = await import('node:fs/promises');
  const repo = await mkdtemp(join(tmpdir(), 'senka-spent-repo-'));
  const git = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: repo });
  git('init', '-q', '-b', 'main');
  await writeFile(join(repo, 'a.txt'), 'a\n');
  git('add', 'a.txt');
  git('commit', '-qm', 'init');

  const { daemon, base, close, ledger } = await boot([answers('good', 100), spendsThenFails('flaky', 30)]);
  try {
    const id = await session(base, repo);
    const run = await daemon.fanout(id, 't1\nt2\nt3', 'scatter');
    assert.equal(run.answered, 3);
    assert.equal(ledger(id), 330, 'three tasks done at 100 each + the 30 the flaky worker spent before failing');
  } finally {
    await close();
  }
});

test('a run that ends on a NON-vendor throw still carries its spend', async () => {
  // A tool or a state read blowing up ends a paid-for run just the same.
  let step = 0;
  const p: Provider = {
    id: 'a',
    capabilities: [],
    async send(): Promise<Turn> {
      if (++step === 1) {
        return { text: '', toolCalls: [{ id: 'c', name: 'plan', input: { steps: [] } }], stop: 'tools', usage: usage(100), model: 'm' };
      }
      throw new TypeError('something inside blew up');
    },
  };
  // A plain throw from send() is turned into a failed OUTCOME (with usage), so
  // the escaping case is a throw from the caller-supplied hook.
  const r = await runAgentLoop({ provider: p, ctx: await ws(), system: 's', task: 't' }).catch((e: unknown) => e);
  const spent = r instanceof Error ? spentOf(r) : (r as { usage?: { inputTokens: number } }).usage;
  assert.equal(spent?.inputTokens, 100, 'either way, the 100 are not lost');
});

test('a spend charged and rethrown is NOT charged again by an outer layer', async () => {
  const { takeSpent, attachSpent } = await import('./providers.ts');
  const e = new ProviderFailure({ kind: 'rate_limit', retryAfterMs: null }, 'x');
  attachSpent(e, { inputTokens: 100, outputTokens: 10, cachedTokens: 0, model: 'm' });
  assert.equal(takeSpent(e)?.inputTokens, 100, 'the first catch charges it');
  assert.equal(takeSpent(e), undefined, 'and it is gone for the next');
  attachSpent(e, { inputTokens: 5, outputTokens: 0, cachedTokens: 0, model: 'outer' });
  assert.equal(spentOf(e)?.inputTokens, 5, 'an outer loop adds only its own steps');
});

test('router: a non-vendor throw from a later provider does not lose the earlier failed spend', async () => {
  const charged: { provider: string; input: number }[] = [];
  const exploding: Provider = {
    id: 'b',
    capabilities: ['shell', 'write'],
    async send(): Promise<Turn> {
      return { text: '', toolCalls: [], stop: 'end' };
    },
  };
  const router = new Router([spendsThenFails('a'), exploding]);
  await router
    .run({
      system: 's',
      task: 't',
      ctx: await ws(),
      onAttemptSpent: (provider, s) => charged.push({ provider, input: s.inputTokens }),
      onHandoff: () => {
        throw new Error('the handoff listener blew up');
      },
    })
    .catch(() => undefined);
  assert.deepEqual(charged, [{ provider: 'a', input: 100 }], 'charged at the failure, before anything after it could throw');
});
