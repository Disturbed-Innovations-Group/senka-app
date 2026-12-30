/**
 * These tests are the owner's requirement stated as executable assertions:
 * when one provider stops working, the work continues on another, and the
 * conversation does not restart.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Router, handoverNote, recordStep, restByPlanWindows, type StepLog } from './router.ts';
import { ProviderFailure, type Provider, type ProviderError, type Turn } from './providers.ts';
import type { PolicyContext } from './policy.ts';
import { HUB_TURN_REVOKED } from './hub-protocol.ts';

async function workspace(): Promise<PolicyContext> {
  const dir = await mkdtemp(join(tmpdir(), 'senka-router-'));
  return { workDir: dir, scope: [] };
}

function working(id: string, turns: readonly Turn[], caps: readonly string[] = ['shell', 'write']): Provider {
  let i = 0;
  return {
    id,
    capabilities: caps,
    async send(): Promise<Turn> {
      const t = turns[i++];
      if (t === undefined) throw new Error(`${id}: script exhausted`);
      return t;
    },
  };
}

function broken(id: string, detail: ProviderError, caps: readonly string[] = ['shell', 'write']): Provider {
  return {
    id,
    capabilities: caps,
    async send(): Promise<Turn> {
      throw new ProviderFailure(detail, `${id} unavailable`);
    },
  };
}

const call = (name: string, input: Record<string, unknown>): Turn => ({
  text: '',
  toolCalls: [{ id: `c${Math.random().toString(36).slice(2, 8)}`, name, input }],
  stop: 'tools',
});

const base = { system: 'test', task: 'do the thing' };

test('an expired cooldown or a refreshed router does not certify a rejected account', () => {
  let now = 1;
  const first = new Router([], () => now);
  first.cooldown('claude', 50, 'subscription expired', 'auth', 'original-model', 'team.example');
  now += 100;
  assert.deepEqual(first.status(), []);
  const refreshed = new Router([], () => now, first.rejectedAccess);
  assert.equal(refreshed.rejectedAccess.get('claude')?.model, 'original-model');
  assert.equal(refreshed.rejectedAccess.get('claude')?.place, 'team.example');
});

test('an ended hub attempt leaves Claude available for new work on the local installation', async () => {
  let place = 'team.example';
  const claude: Provider = {
    id: 'claude',
    capabilities: ['shell', 'write'],
    async send() {
      if (place === 'local') return call('done', { report: 'finished locally' });
      const refusal = new ProviderFailure({ kind: 'auth', reason: 'the hub login expired' }, 'hub refused');
      refusal.executionPlace = place;
      place = 'local';
      throw refusal;
    },
  };
  const router = new Router([claude, working('codex', [call('done', { report: 'handled the interrupted turn' })])]);
  const req = { ...base, ctx: await workspace(), providerPlace: () => place };
  const first = await router.run(req);
  assert.equal(first.kind === 'completed' && first.provider, 'codex');
  assert.deepEqual(router.status(), []);
  const next = await router.run(req);
  assert.equal(next.kind === 'completed' && next.provider, 'claude');
});

test('a rate-limited provider is skipped and the next one finishes the work', async () => {
  // This is the whole point of the system, in one test.
  const ctx = await workspace();
  const router = new Router([
    broken('claude', { kind: 'rate_limit', retryAfterMs: 60_000 }),
    working('codex', [call('write', { path: 'out.txt', content: 'done by the fallback' }), call('done', { report: 'ok' })]),
  ]);

  const r = await router.run({ ...base, ctx });

  assert.equal(r.kind, 'completed');
  if (r.kind !== 'completed') return;
  assert.equal(r.provider, 'codex');
  assert.equal(await readFile(join(ctx.workDir, 'out.txt'), 'utf8'), 'done by the fallback');
  assert.deepEqual(r.attempts.map((a) => a.result), ['rate_limit', 'completed']);
});

test('the rate-limited provider stays out of the pool until its cooldown expires', async () => {
  let clock = 1_000_000;
  const router = new Router(
    [broken('claude', { kind: 'rate_limit', retryAfterMs: 60_000 }), working('codex', [])],
    () => clock,
  );

  await router.run({ ...base, ctx: await workspace() }).catch(() => {});
  assert.deepEqual(router.eligible([]).map((p) => p.id), ['codex'], 'claude is cooling down');

  clock += 61_000;
  assert.deepEqual(router.eligible([]).map((p) => p.id).sort(), ['claude', 'codex'], 'cooldown expired');
});

test('a CLI sign-in check that did not answer rests the provider a minute at most, and says why', async () => {
  // A timeout is not a sign-in verdict (availability-service.ts): it must
  // never cost the provider the hour a bad key does. Measured 2026-09-28: GPT
  // was gone for the day over one slow `codex login status`.
  let clock = 1_000_000;
  const router = new Router(
    [broken('gpt', { kind: 'transient', status: 503, reason: 'codex login status did not answer (timed out after 30000 ms)' }), working('kimi', [])],
    () => clock,
  );
  await router.run({ ...base, ctx: await workspace() }).catch(() => {});
  const cd = router.status().find((c) => c.providerId === 'gpt');
  assert.ok(cd !== undefined, 'it is resting');
  assert.ok(cd.until - clock <= 60_000, `for at most a minute, not ${cd.until - clock} ms`);
  assert.match(cd.why, /did not answer/, 'and the reason is the real one, not "HTTP 503"');
  clock += 61_000;
  assert.ok(router.eligible([]).some((p) => p.id === 'gpt'), 'back in the pool on the next turn after that');
});

test('a CLI sign-in refusal rests the provider only as long as the refusal is believed, not the key-error hour', async () => {
  let clock = 1_000_000;
  const router = new Router([broken('gpt', { kind: 'auth', cooldownMs: 5 * 60_000 }), working('kimi', [])], () => clock);
  await router.run({ ...base, ctx: await workspace() }).catch(() => {});
  const cd = router.status().find((c) => c.providerId === 'gpt');
  assert.equal(cd?.until !== undefined ? cd.until - clock : -1, 5 * 60_000);
  // An auth failure WITHOUT the hint still rests the hour: a bad API key is
  // not fixed by waiting.
  const keyed = new Router([broken('deepseek', { kind: 'auth' }), working('kimi', [])], () => clock);
  await keyed.run({ ...base, ctx: await workspace() }).catch(() => {});
  assert.equal((keyed.status().find((c) => c.providerId === 'deepseek')?.until ?? 0) - clock, 60 * 60 * 1000);
});

test('a FAILING TASK does not rotate providers -- only unavailability does', async () => {
  // The most likely way this system dies: treating "the task is wrong" as "the
  // provider is down" and burning every worker on work that cannot pass.
  const ctx = await workspace();
  const first = working('claude', [call('read', { path: 'missing.txt' }), call('done', { report: 'could not read it' })]);
  let secondWasCalled = false;
  const second: Provider = {
    id: 'codex',
    capabilities: ['shell', 'write'],
    async send(): Promise<Turn> {
      secondWasCalled = true;
      return { text: 'should not happen', toolCalls: [], stop: 'end' };
    },
  };

  const r = await new Router([first, second]).run({ ...base, ctx });

  assert.equal(r.kind, 'completed');
  if (r.kind !== 'completed') return;
  assert.equal(r.provider, 'claude');
  assert.equal(secondWasCalled, false, 'a task failure must not wake another vendor');
});

test('a blocked approval stays blocked instead of being retried elsewhere', async () => {
  const ctx = await workspace();
  let secondWasCalled = false;
  const r = await new Router([
    working('claude', [call('bash', { command: 'psql -c "DELETE FROM assets"' })]),
    {
      id: 'codex',
      capabilities: ['shell', 'write'],
      async send(): Promise<Turn> {
        secondWasCalled = true;
        return { text: '', toolCalls: [], stop: 'end' };
      },
    },
  ]).run({ ...base, ctx });

  assert.equal(r.kind, 'completed');
  if (r.kind !== 'completed') return;
  assert.equal(r.outcome.status, 'blocked');
  assert.equal(secondWasCalled, false, 'asking the human is not a provider failure');
});

test('a job needing a capability nobody has is named, not silently queued', async () => {
  const r = await new Router([working('kimi', [], ['write'])]).run({
    ...base,
    ctx: await workspace(),
    requires: ['shell'],
  });

  assert.equal(r.kind, 'no_eligible_worker');
  if (r.kind !== 'no_eligible_worker') return;
  assert.deepEqual(r.requires, ['shell']);
});

test('capability filtering happens before ranking', async () => {
  const ctx = await workspace();
  const r = await new Router([
    working('kimi', [], ['write']),
    working('codex', [call('done', { report: 'had the shell' })], ['shell', 'write']),
  ]).run({ ...base, ctx, requires: ['shell'] });

  assert.equal(r.kind, 'completed');
  if (r.kind !== 'completed') return;
  assert.equal(r.provider, 'codex');
});

test('when every provider is down the router says so instead of claiming success', async () => {
  const r = await new Router([
    broken('claude', { kind: 'rate_limit', retryAfterMs: 1000 }),
    broken('codex', { kind: 'auth' }),
    broken('kimi', { kind: 'transient', status: 503 }),
  ]).run({ ...base, ctx: await workspace() });

  assert.equal(r.kind, 'all_unavailable');
  if (r.kind !== 'all_unavailable') return;
  assert.deepEqual(r.attempts.map((a) => a.result), ['rate_limit', 'auth', 'transient']);
});

test('an auth failure cools down far longer than a rate limit', async () => {
  // A missing key is not fixed by waiting a minute.
  let clock = 0;
  const router = new Router([broken('codex', { kind: 'auth' })], () => clock);
  await router.run({ ...base, ctx: await workspace() });

  clock += 11 * 60 * 1000;
  assert.equal(router.eligible([]).length, 0, 'still out after 11 minutes');
  clock += 60 * 60 * 1000;
  assert.equal(router.eligible([]).length, 1, 'back after an hour');
});

test('the preferred provider goes first when it is available', async () => {
  const ctx = await workspace();
  const r = await new Router([
    working('claude', [call('done', { report: 'a' })]),
    working('codex', [call('done', { report: 'b' })]),
  ]).run({ ...base, ctx, prefer: 'codex' });

  assert.equal(r.kind, 'completed');
  if (r.kind !== 'completed') return;
  assert.equal(r.provider, 'codex');
});

test('a PINNED pick that fails hands the task to exactly ONE other worker, never the rest', async () => {
  // Measured 2026-09-27/28: a picked DeepSeek failed and Claude, Gemini and
  // the rest each re-ran the task -- four stacked answers from one message.
  // Measured 2026-09-30: ending the turn instead threw a 26-step task away.
  const ctx = await workspace();
  let thirdRan = false;
  const third: Provider = {
    id: 'kimi',
    capabilities: ['shell', 'write'],
    async send(): Promise<Turn> {
      thirdRan = true;
      return { text: 'kimi answered', toolCalls: [], stop: 'end' };
    },
  };
  const handoffs: string[] = [];
  const reasons: string[] = [];
  const r = await new Router([working('claude', [call('done', { report: 'finished' })]), third, broken('gemini', { kind: 'fatal', message: 'a misstep' })]).run({
    ...base,
    ctx,
    prefer: 'gemini',
    pin: true,
    onHandoff: (f, n, why) => { handoffs.push(`${f}->${n}`); reasons.push(why); },
  });
  assert.equal(r.kind, 'completed', 'the task is done, not reported as unavailable');
  if (r.kind !== 'completed') return;
  assert.equal(r.provider, 'claude');
  assert.deepEqual(r.attempts.map((a) => [a.provider, a.result]), [['gemini', 'fatal'], ['claude', 'completed']], 'the failed pick is recorded');
  assert.deepEqual(handoffs, ['gemini->claude'], 'the handover is said');
  assert.deepEqual(reasons, ['a misstep'], 'the handover says why before the fallback finishes');
  assert.equal(thirdRan, false, 'no third worker');
});

test('D1: access revoked mid-turn stops the turn with the owner\'s words -- the local worker is never called', async () => {
  // A hub step that answered once, then the owner took the access away.
  const run = async (detail: ProviderError) => {
    let sends = 0;
    const hub: Provider = {
      id: 'claude',
      capabilities: ['shell', 'write'],
      async send(): Promise<Turn> {
        if (sends++ === 0) return call('write', { path: 'half.txt', content: 'x' });
        throw new ProviderFailure(detail, `${HUB_TURN_REVOKED} (server access was revoked by the team owner: server models are off)`);
      },
    };
    let localCalls = 0;
    const local: Provider = {
      id: 'claude-local',
      capabilities: ['shell', 'write'],
      async send(): Promise<Turn> {
        localCalls++;
        return call('done', { report: 'finished on my own account' });
      },
    };
    const handoffs: string[] = [];
    const r = await new Router([hub, local]).run({ ...base, ctx: await workspace(), prefer: 'claude', onHandoff: (f, n) => handoffs.push(`${f}->${n}`) });
    return { r, localCalls, handoffs };
  };

  const { r, localCalls, handoffs } = await run({ kind: 'revoked', reason: 'server models are off' });
  assert.equal(localCalls, 0, 'no fallback to the member\'s own account');
  assert.deepEqual(handoffs, []);
  assert.equal(r.kind, 'completed');
  if (r.kind !== 'completed') return;
  assert.equal(r.provider, 'claude');
  assert.equal(r.outcome.status, 'failed');
  assert.match(r.outcome.report, /Server access was revoked by the team owner\. This turn was stopped\./);
  assert.deepEqual(r.attempts.map((a) => a.provider), ['claude']);

  // Control: the same worker failing for an ordinary reason DOES hand on, so
  // the zero above is the revoked branch's doing, not this setup's.
  const control = await run({ kind: 'rate_limit', retryAfterMs: null });
  assert.equal(control.localCalls, 1);
});

test('the worker that takes over is told what the failed one already did this turn (2026-09-30)', async () => {
  // The 26-step Gemini task: its steps lived only in Gemini's own messages,
  // so a takeover started from step one. They now ride along as text.
  const ctx = await workspace();
  let step = 0;
  const failsAfterAWrite: Provider = {
    id: 'gemini',
    capabilities: ['shell', 'write'],
    async send(): Promise<Turn> {
      step += 1;
      if (step === 1) return call('write', { path: 'half.txt', content: 'first half' });
      throw new ProviderFailure({ kind: 'fatal', message: 'a misstep' }, 'gemini: a misstep');
    },
  };
  let seenTask = '';
  const takesOver: Provider = {
    id: 'claude',
    capabilities: ['shell', 'write'],
    async send(messages): Promise<Turn> {
      seenTask = JSON.stringify(messages[messages.length - 1]);
      return call('done', { report: 'finished' });
    },
  };
  const r = await new Router([takesOver, failsAfterAWrite]).run({ ...base, ctx, prefer: 'gemini', pin: true });
  assert.equal(r.kind, 'completed');
  assert.match(seenTask, /HANDOVER: another worker started this task/);
  assert.match(seenTask, /gemini \(failed: a misstep\) did, in order:/);
  assert.match(seenTask, /- write .*half\.txt/, 'the step itself, with its input');
  assert.match(seenTask, /-> ok/, 'and how it ended');
});

test('the worker that takes over is told who it is, who worked before it, and the folder state now (2026-10-01)', async () => {
  // A Gemini takeover signed "RADILI: Claude" (nobody told it which model it
  // was) and re-read web/app.js twelve times looking for edits the step list
  // described. Each worker is now named in its system prompt, and the next
  // one gets the measured state, not only the steps.
  const ctx = await workspace();
  let step = 0;
  const failsAfterAWrite: Provider = {
    id: 'claude',
    capabilities: ['shell', 'write'],
    async send(): Promise<Turn> {
      step += 1;
      if (step === 1) return call('write', { path: 'half.txt', content: 'first half' });
      throw new ProviderFailure({ kind: 'rate_limit', retryAfterMs: null }, 'claude: session limit');
    },
  };
  const systems: Record<string, string> = {};
  let seenTask = '';
  const takesOver: Provider = {
    id: 'gemini',
    capabilities: ['shell', 'write'],
    async send(messages, _tools, system): Promise<Turn> {
      systems['gemini'] = system;
      seenTask = JSON.stringify(messages[messages.length - 1]);
      return call('done', { report: 'finished' });
    },
  };
  const labels: Record<string, string> = { claude: 'Claude (subscription)', gemini: 'Gemini (Google AI Pro)' };
  const r = await new Router([failsAfterAWrite, takesOver]).run({
    ...base,
    ctx,
    labelOf: (id) => labels[id] ?? id,
    stateNow: async () => 'git status --short:\n?? half.txt',
  });
  assert.equal(r.kind, 'completed');
  assert.match(systems['gemini'] ?? '', /You are Gemini \(Google AI Pro\) \(provider id "gemini"\)/);
  assert.match(systems['gemini'] ?? '', /never as another model/);
  assert.match(systems['gemini'] ?? '', /Claude \(subscription\) worked on this request before you/);
  assert.match(seenTask, /STATE NOW \(measured just before you started\):\\n.*\?\? half\.txt/);
  assert.match(seenTask, /Do not re-read whole files/);
});

test('the first worker is named too, and told nobody worked before it', async () => {
  let system = '';
  const only: Provider = {
    id: 'claude',
    capabilities: ['shell', 'write'],
    async send(_m, _t, s): Promise<Turn> {
      system = s;
      return call('done', { report: 'ok' });
    },
  };
  let asked = false;
  await new Router([only]).run({ ...base, ctx: await workspace(), labelOf: () => 'Claude', stateNow: async () => ((asked = true), 'x') });
  assert.match(system, /You are Claude \(provider id "claude"\)/);
  assert.doesNotMatch(system, /before you/);
  assert.equal(asked, false, 'no takeover, so the folder is not measured');
});

test('a worker that fails before doing anything adds no handover note', async () => {
  let seenTask = '';
  const takesOver: Provider = {
    id: 'claude',
    capabilities: ['shell', 'write'],
    async send(messages): Promise<Turn> {
      seenTask = JSON.stringify(messages[messages.length - 1]);
      return call('done', { report: 'finished' });
    },
  };
  await new Router([takesOver, broken('gemini', { kind: 'fatal', message: 'x' })]).run({ ...base, ctx: await workspace(), prefer: 'gemini', pin: true });
  assert.ok(seenTask !== '', 'the takeover ran');
  assert.doesNotMatch(seenTask, /HANDOVER/);
});

test('a long handover note drops the oldest steps WHOLE and keeps every header (who failed, why)', () => {
  const unit = (i: number) => `- bash ${'y'.repeat(80)} step-${i}\n  -> ok: result-${i}`;
  const note = handoverNote([
    { header: 'kimi (failed: first reason) did, in order:', steps: Array.from({ length: 150 }, (_, i) => unit(i)) },
    { header: 'gemini (failed: second reason) did, in order:', steps: Array.from({ length: 150 }, (_, i) => unit(1000 + i)) },
  ]);
  assert.ok(note.length < 17_000, String(note.length));
  assert.match(note, /kimi \(failed: first reason\) did, in order:/, 'the first header survives the cut');
  assert.match(note, /gemini \(failed: second reason\) did, in order:/);
  assert.match(note, /step-1149/, 'the newest step survives');
  assert.doesNotMatch(note, /step-0\b/, 'the oldest goes first');
  assert.match(note, /\d+ earlier step\(s\) omitted/);
  // A call never loses its result, nor a result its call.
  for (const m of note.matchAll(/step-(\d+)/g)) assert.match(note, new RegExp(`result-${m[1]}\\b`));
  for (const m of note.matchAll(/result-(\d+)/g)) assert.match(note, new RegExp(`step-${m[1]}\\b`));
});

test('only real calls are recorded, and a result joins the call it answers', () => {
  const log: StepLog = { steps: [], open: new Map() };
  // The loop's own checks carry no callId: never a "step" the worker took.
  recordStep(log, { type: 'tool', provider: 'g', detail: 'toolset offering 12 tools', toolName: 'toolset' });
  recordStep(log, { type: 'tool', provider: 'g', detail: 'stop-check', toolName: 'stop-check' });
  recordStep(log, { type: 'tool', provider: 'g', detail: 'read a', callId: 'c1', toolName: 'read', input: { path: 'a' } });
  recordStep(log, { type: 'tool', provider: 'g', detail: 'read b', callId: 'c2', toolName: 'read', input: { path: 'b' } });
  recordStep(log, { type: 'result', provider: 'g', detail: 'B', callId: 'c2', ok: false, full: 'no such file b' });
  recordStep(log, { type: 'result', provider: 'g', detail: 'A', callId: 'c1', ok: true, full: 'contents of a' });
  recordStep(log, { type: 'result', provider: 'g', detail: 'stray', callId: 'nobody', ok: true });
  assert.equal(log.steps.length, 2);
  assert.match(log.steps[0]!, /read \{"path":"a"\}\n {2}-> ok: contents of a$/);
  assert.match(log.steps[1]!, /read \{"path":"b"\}\n {2}-> FAILED: no such file b$/);
});

test('when the one worker that took over fails too, the turn ends -- no third', async () => {
  let thirdRan = false;
  const third: Provider = {
    id: 'kimi',
    capabilities: ['shell', 'write'],
    async send(): Promise<Turn> {
      thirdRan = true;
      return { text: 'kimi answered', toolCalls: [], stop: 'end' };
    },
  };
  const r = await new Router([broken('claude', { kind: 'rate_limit', retryAfterMs: null }), third, broken('deepseek', { kind: 'rate_limit', retryAfterMs: null })]).run({
    ...base,
    ctx: await workspace(),
    prefer: 'deepseek',
    pin: true,
  });
  assert.equal(r.kind, 'all_unavailable');
  assert.deepEqual(r.attempts.map((a) => a.provider), ['deepseek', 'claude']);
  assert.equal(thirdRan, false);
});

test('the tuner is told when a worker runs only because the picked one failed', async () => {
  const seen: string[] = [];
  const router = new Router([working('claude', [call('done', { report: 'a' })]), broken('deepseek', { kind: 'rate_limit', retryAfterMs: null })], () => 0);
  const r = await router.run({
    ...base,
    ctx: await workspace(),
    prefer: 'deepseek',
    pin: true,
    tune: (id, takeover) => {
      seen.push(`${id}:${takeover === true}`);
      return undefined;
    },
  });
  assert.equal(r.kind, 'completed');
  assert.deepEqual(seen.slice(-2), ['deepseek:false', 'claude:true']);
});

test('a pinned pick that is cooling down says so and hands the turn to one other', async () => {
  const clock = 0;
  const router = new Router([working('claude', [call('done', { report: 'a' }), call('done', { report: 'b' })]), broken('deepseek', { kind: 'rate_limit', retryAfterMs: null })], () => clock);
  await router.run({ ...base, ctx: await workspace(), prefer: 'deepseek', pin: true });
  const handoffs: string[] = [];
  const reasons: string[] = [];
  const r = await router.run({
    ...base,
    ctx: await workspace(),
    prefer: 'deepseek',
    pin: true,
    onHandoff: (f, n, why) => { handoffs.push(`${f}->${n}`); reasons.push(why); },
  });
  assert.equal(r.kind, 'completed');
  assert.match(r.attempts[0]!.detail, /cooling down/);
  assert.equal(r.attempts[0]!.provider, 'deepseek');
  assert.equal(r.attempts[1]!.provider, 'claude');
  assert.deepEqual(handoffs, ['deepseek->claude'], 'the handover is said before the other worker starts');
  assert.match(reasons[0] ?? '', /cooling down: rate limited/, 'the live handover keeps the reason instead of only naming the replacement');
});

test('a picked worker with no model it may run hands over -- and says so', async () => {
  const handoffs: string[] = [];
  const r = await new Router([working('claude', [call('done', { report: 'a' })]), working('gemini', [])]).run({
    ...base,
    ctx: await workspace(),
    prefer: 'gemini',
    pin: true,
    tune: (id) => (id === 'gemini' ? null : undefined),
    onHandoff: (f, n) => handoffs.push(`${f}->${n}`),
  });
  assert.equal(r.kind, 'completed');
  assert.deepEqual(r.attempts.map((a) => a.provider), ['gemini', 'claude']);
  assert.deepEqual(handoffs, ['gemini->claude'], 'never a silent swap of the name the person picked');
});

test('a picked worker that is not set up on this machine is named as such, not as "it lacks: "', async () => {
  const handoffs: string[] = [];
  const r = await new Router([working('claude', [call('done', { report: 'a' })])]).run({
    ...base,
    ctx: await workspace(),
    prefer: 'deepseek',
    pin: true,
    onHandoff: (f, n) => handoffs.push(`${f}->${n}`),
  });
  assert.equal(r.kind, 'completed');
  assert.match(r.attempts[0]!.detail, /not available on this machine/);
  assert.deepEqual(handoffs, ['deepseek->claude']);
  const alone = await new Router([broken('claude', { kind: 'rate_limit', retryAfterMs: null })], () => 0);
  await alone.run({ ...base, ctx: await workspace() });
  const none = await alone.run({ ...base, ctx: await workspace(), prefer: 'deepseek', pin: true });
  assert.equal(none.kind, 'all_unavailable', 'others exist but are busy: unavailable, not "none can ever"');
});

test('a pinned pick that is cooling down with nobody to take over still says why', async () => {
  const router = new Router([broken('deepseek', { kind: 'rate_limit', retryAfterMs: null })], () => 0);
  await router.run({ ...base, ctx: await workspace(), prefer: 'deepseek', pin: true });
  const r = await router.run({ ...base, ctx: await workspace(), prefer: 'deepseek', pin: true });
  assert.equal(r.kind, 'all_unavailable');
  assert.match(r.attempts[0]!.detail, /cooling down/);
});

test('a pinned pick that lacks a capability is named, and a capable worker does the task', async () => {
  const handoffs: string[] = [];
  const r = await new Router([working('claude', [call('done', { report: 'a' })], ['shell', 'write', 'vision']), working('deepseek', [], ['shell', 'write'])]).run({
    ...base,
    ctx: await workspace(),
    prefer: 'deepseek',
    pin: true,
    requires: ['vision'],
    onHandoff: (f, n) => handoffs.push(`${f}->${n}`),
  });
  assert.equal(r.kind, 'completed');
  assert.equal(r.attempts[0]?.provider, 'deepseek');
  assert.match(r.attempts[0]!.detail, /lacks: vision/);
  assert.deepEqual(handoffs, ['deepseek->claude']);
  const alone = await new Router([working('claude', [], ['shell', 'write', 'vision']), working('deepseek', [], ['shell', 'write'])]).run({
    ...base,
    ctx: await workspace(),
    prefer: 'deepseek',
    pin: true,
    requires: ['vision', 'audio'],
  });
  assert.equal(alone.kind, 'no_eligible_worker', 'nobody can: said, not guessed');
});

test('a provider the policy skips for this task is recorded and the work moves on', async () => {
  // The heavy-work cap (owner's rule, 2026-10-31, generalized 2026-11-01):
  // auto routing must not hand a hard task to a small-share model. The skip
  // is a per-task policy, not a provider failure, so it is named on the
  // attempt and the next worker takes the task.
  const handoffs: string[] = [];
  let gptRan = false;
  const gpt: Provider = {
    id: 'gpt',
    capabilities: ['shell', 'write'],
    async send(): Promise<Turn> {
      gptRan = true;
      return { text: '', toolCalls: [], stop: 'end' };
    },
  };
  const r = await new Router([gpt, working('claude', [call('done', { report: 'ok' })])]).run({
    ...base,
    ctx: await workspace(),
    prefer: 'gpt',
    skip: (id) => (id === 'gpt' ? 'auto routing gives this model light work only (this task is hard)' : undefined),
    onHandoff: (f, n) => handoffs.push(`${f}->${n}`),
  });
  assert.equal(r.kind, 'completed');
  assert.equal(r.provider, 'claude');
  assert.equal(gptRan, false, 'the capped provider never started');
  assert.deepEqual(r.attempts.map((a) => [a.provider, a.result]), [['gpt', 'fatal'], ['claude', 'completed']]);
  assert.match(r.attempts[0]!.detail, /light work only/);
  assert.deepEqual(handoffs, ['gpt->claude']);
});

test('an explicit pick passes no skip: the person\'s choice beats the cap', async () => {
  let claudeRan = false;
  const observer: Provider = {
    id: 'claude',
    capabilities: ['shell', 'write'],
    async send(): Promise<Turn> {
      claudeRan = true;
      return { text: '', toolCalls: [], stop: 'end' };
    },
  };
  const r = await new Router([observer, working('gpt', [call('done', { report: 'ok' })])]).run({
    ...base,
    ctx: await workspace(),
    prefer: 'gpt',
    pin: true,
    // No `skip` passed at all -- what the daemon does on an explicit turn.
  });
  assert.equal(r.kind, 'completed');
  assert.equal(r.provider, 'gpt');
  assert.equal(claudeRan, false);
});

test('an unpinned preference still falls through, as before', async () => {
  const r = await new Router([working('claude', [call('done', { report: 'a' })]), broken('deepseek', { kind: 'rate_limit', retryAfterMs: null })]).run({
    ...base,
    ctx: await workspace(),
    prefer: 'deepseek',
  });
  assert.equal(r.kind, 'completed');
});

test('history is handed to the fallback, so it resumes rather than restarting', async () => {
  const ctx = await workspace();
  let seenHistoryLength = 0;
  const observer: Provider = {
    id: 'codex',
    capabilities: ['shell', 'write'],
    async send(messages): Promise<Turn> {
      seenHistoryLength = messages.length;
      return { text: 'resumed', toolCalls: [], stop: 'end' };
    },
  };

  await new Router([broken('claude', { kind: 'rate_limit', retryAfterMs: 1000 }), observer]).run({
    ...base,
    ctx,
    history: [
      { role: 'user', content: 'first half of the work' },
      { role: 'assistant', content: 'I did the first half' },
    ],
  });

  assert.equal(seenHistoryLength, 3, 'two prior messages plus the task');
});

test('a plan window full rests the provider, and a fresh reading below 100% lifts only that rest', async () => {
  const clock = 1_000_000_000;
  const router = new Router([working('gpt', []), working('kimi', []), working('claude', [])], () => clock);
  const resets = clock / 1000 + 3600;
  const read = (gpt: number, kimi: number) => restByPlanWindows(router, [
    { provider: 'codex', windows: [{ key: 'seven_day', usedPercent: gpt, resetsAt: resets, expired: false }] },
    { provider: 'kimi', windows: [{ key: 'five_hour', usedPercent: 0, resetsAt: resets, expired: false }, { key: 'seven_day', usedPercent: kimi, resetsAt: resets, expired: false }] },
  ], clock);

  assert.deepEqual(read(100, 100), { gpt: 100, kimi: 100 });
  assert.deepEqual(router.eligible([]).map((p) => p.id), ['claude'], 'both full windows rest their provider');

  read(0, 100);
  assert.deepEqual(router.eligible([]).map((p) => p.id).sort(), ['claude', 'gpt'], 'gpt lifted at 0%, kimi still full stays out');

  router.cooldown('gpt', 60_000, 'rate limited');
  read(0, 100);
  assert.ok(!router.eligible([]).some((p) => p.id === 'gpt'), 'a rest for another reason is not lifted by a reading');

  restByPlanWindows(router, [{ provider: 'kimi', windows: [] }], clock);
  assert.ok(!router.eligible([]).some((p) => p.id === 'kimi'), 'no reading lifts nothing');
});

/** A provider that runs at a tuning and refuses one model the way its source does. */
function picky(id: string, refuse: string, refusal: (model: string) => ProviderFailure, ran: string[]): Provider {
  const at = (model: string): Provider => ({
    id,
    capabilities: ['shell', 'write'],
    at: (t) => at(t.model),
    async send(): Promise<Turn> {
      ran.push(model);
      if (model === refuse) throw refusal(model);
      return call('done', { report: `ran ${model}` });
    },
  });
  return at('');
}

const tuneManual = (pick: string, autoModel: string) => (id: string, _takeover?: boolean, auto?: boolean) =>
  id === 'claude' ? (auto === true ? { model: autoModel } : { model: pick, manual: true as const }) : undefined;

test('a manual model the Claude CLI refuses runs again on the automatic model, and says so', async () => {
  const ran: string[] = [];
  const events: string[] = [];
  const cli = (m: string) =>
    new ProviderFailure({ kind: 'fatal', message: 'x' }, `claude CLI: There's an issue with the selected model (${m}). It may not exist or you may not have access to it.`);
  const r = await new Router([picky('claude', 'claude-fable-9', cli, ran)]).run({
    ...base,
    ctx: await workspace(),
    prefer: 'claude',
    pin: true,
    tune: tuneManual('claude-fable-9', 'claude-opus-5-6'),
    onEvent: (e) => e.type === 'error' && events.push(e.detail),
  });
  assert.equal(r.kind, 'completed');
  assert.deepEqual(ran, ['claude-fable-9', 'claude-opus-5-6']);
  assert.equal(r.kind === 'completed' ? r.outcome.status : '', 'done');
  assert.match(r.attempts[0]!.detail, /your choice claude-fable-9 was refused.*automatic model/);
  assert.ok(events.some((d) => /your choice claude-fable-9 was refused/.test(d)), 'said on the stream');
});

test('a manual model the hub refuses (403 revoked, "not one the hub runs") runs again on Auto', async () => {
  const ran: string[] = [];
  const hub = (m: string) => new ProviderFailure({ kind: 'revoked', reason: `the hub refused (403): the model ${m} is not one the hub runs` }, `${HUB_TURN_REVOKED} (the hub refused (403): the model ${m} is not one the hub runs)`);
  const r = await new Router([picky('claude', 'claude-fable-5-2', hub, ran)]).run({
    ...base,
    ctx: await workspace(),
    prefer: 'claude',
    pin: true,
    tune: tuneManual('claude-fable-5-2', 'claude-sonnet-5-5'),
  });
  assert.equal(r.kind, 'completed');
  assert.deepEqual(ran, ['claude-fable-5-2', 'claude-sonnet-5-5']);
});

test('a manual pick that fails for any other reason is NOT swallowed into Auto', async () => {
  for (const failure of [
    new ProviderFailure({ kind: 'auth' }, "claude CLI: not logged in -- There's an issue with the selected model"),
    new ProviderFailure({ kind: 'transient', status: 503 }, 'claude CLI: network unreachable'),
    new ProviderFailure({ kind: 'revoked', reason: 'server access was revoked by the team owner' }, `${HUB_TURN_REVOKED} (server access was revoked by the team owner)`),
  ]) {
    const ran: string[] = [];
    await new Router([picky('claude', 'claude-fable-5-2', () => failure, ran)]).run({
      ...base,
      ctx: await workspace(),
      prefer: 'claude',
      pin: true,
      tune: tuneManual('claude-fable-5-2', 'claude-sonnet-5-5'),
    }).catch(() => undefined);
    assert.deepEqual(ran, ['claude-fable-5-2'], failure.message);
  }
});

test('an automatic model refused as a model is not retried -- only a manual pick goes back to Auto', async () => {
  const ran: string[] = [];
  const cli = (m: string) => new ProviderFailure({ kind: 'fatal', message: 'x' }, `claude CLI: There's an issue with the selected model (${m}).`);
  await new Router([picky('claude', 'claude-opus-5-6', cli, ran)]).run({
    ...base,
    ctx: await workspace(),
    prefer: 'claude',
    pin: true,
    tune: () => ({ model: 'claude-opus-5-6' }),
  }).catch(() => undefined);
  assert.deepEqual(ran, ['claude-opus-5-6']);
});

test('a model picked mid-turn runs the very next request, and the turn goes on with what was done', async () => {
  // Owner, 2026-11-18: "we change the model mid-work and nothing happens".
  // Before this the pin was read once, at the turn's start.
  const ctx = await workspace();
  const sent: string[] = [];
  let picked: { provider: string; model: string } | null = null;
  const tiered = (id: string, script: (model: string, n: number) => Turn): Provider => {
    let n = 0;
    const at = (t: { model: string }): Provider => ({
      id,
      capabilities: ['shell', 'write'],
      async send(): Promise<Turn> {
        sent.push(`${id}/${t.model}`);
        return script(t.model, n++);
      },
    });
    return { id, capabilities: ['shell', 'write'], at, send: () => Promise.reject(new Error('untuned')) };
  };
  const claude = tiered('claude', (_m, n) => {
    // The first answer is a step; the person picks GPT while it runs.
    if (n === 0) {
      picked = { provider: 'gpt', model: 'gpt-5.6-sol' };
      return call('write', { path: 'a.txt', content: 'by claude' });
    }
    return call('done', { report: 'claude should not get here' });
  });
  let gptTask = '';
  const gpt: Provider = {
    ...tiered('gpt', () => call('done', { report: 'finished by gpt' })),
  };
  const gptAt = gpt.at!;
  const gptTracked: Provider = { ...gpt, at: (t) => ({ ...gptAt(t), send: async (...args: Parameters<Provider['send']>) => { gptTask = JSON.stringify(args[0]); return gptAt(t).send(...args); } }) };
  const switches: string[] = [];
  const router = new Router([claude, gptTracked]);
  const r = await router.run({
    ...base,
    ctx,
    prefer: 'claude',
    pin: true,
    tune: (id) => ({ model: id === 'claude' ? 'claude-opus-5-6' : 'gpt-auto' }),
    switchTo: (id, model) => (picked === null || (picked.provider === id && picked.model === model) ? null : { provider: picked.provider, tuning: { model: picked.model, manual: true } }),
    onSwitch: (from, fromModel, to, toModel) => switches.push(`${from}/${fromModel} -> ${to}/${toModel}`),
  });
  assert.equal(r.kind, 'completed');
  if (r.kind !== 'completed') return;
  assert.equal(r.provider, 'gpt');
  assert.equal(r.outcome.status, 'done');
  // The request before the pick went to Claude's model, the one after to the picked GPT model -- not GPT's automatic one.
  assert.deepEqual(sent.slice(0, 2), ['claude/claude-opus-5-6', 'gpt/gpt-5.6-sol']);
  assert.deepEqual(switches, ['claude/claude-opus-5-6 -> gpt/gpt-5.6-sol']);
  assert.equal(await readFile(join(ctx.workDir, 'a.txt'), 'utf8'), 'by claude', 'the step before the switch stays done');
  assert.match(gptTask, /HANDOVER/, 'the new model is told what was already done');
  assert.match(gptTask, /switched the model/);
});

test('a mid-turn pick of a worker that is not available keeps the running one, says so, and does not loop', async () => {
  const ctx = await workspace();
  const errors: string[] = [];
  const router = new Router([
    working('claude', [call('write', { path: 'a.txt', content: 'x' }), call('done', { report: 'claude finished' })]),
  ]);
  const r = await router.run({
    ...base,
    ctx,
    switchTo: () => ({ provider: 'gemini' }),
    onEvent: (e) => { if (e.type === 'error') errors.push(e.detail ?? ''); },
  });
  assert.equal(r.kind, 'completed');
  if (r.kind !== 'completed') return;
  assert.equal(r.provider, 'claude');
  assert.equal(r.outcome.status, 'done');
  assert.equal(errors.filter((d) => /could not be switched to gemini/.test(d)).length, 1);
});

for (const reason of ['plan', 'near the cap'] as const) {
  test(`DeepSeek expands a light turn at ${reason} and keeps its work`, async () => {
    const ctx = await workspace();
    const budgets: string[] = [];
    let calls = 0;
    const plan = (state: 'running' | 'done') => call('plan', { steps: [{ id: 'work', text: 'Finish the work', state }] });
    const deepseek: Provider = {
      id: 'deepseek',
      capabilities: ['shell', 'write'],
      async send(_messages, _tools, system): Promise<Turn> {
        calls++;
        budgets.push(system);
        if (reason === 'plan' && calls === 1) return plan('running');
        if (reason === 'plan' && calls === 21) return plan('done');
        if (reason === 'plan' && calls === 22) return call('done', { report: 'Finished' });
        return call('write', { path: 'progress.txt', content: `step ${calls}` });
      },
    };
    const result = await new Router([deepseek]).run({ ...base, ctx, maxSteps: 20, deepSeekStandardSteps: 60 });
    assert.equal(result.kind, 'completed');
    assert.equal(result.stepCap, 60);
    assert.equal(result.outcome.status, reason === 'plan' ? 'done' : 'exhausted');
    assert.equal(calls, reason === 'plan' ? 22 : 60);
    const lastLight = reason === 'plan' ? 0 : 17;
    assert.match(budgets[lastLight]!, /20 model steps/);
    assert.match(budgets[lastLight + 1]!, /60 model steps/);
    assert.equal(await readFile(join(ctx.workDir, 'progress.txt'), 'utf8'), reason === 'plan' ? 'step 20' : 'step 60');
  });
}

test('work done before a handover still earns the next worker its share of a growing step budget', async () => {
  const ctx = await workspace();
  let calls = 0;
  const worker = (id: string): Provider => ({
    id, capabilities: ['shell', 'write'],
    async send(): Promise<Turn> {
      calls++;
      if (calls === 6) throw new ProviderFailure({ kind: 'rate_limit', retryAfterMs: 60_000 }, 'rate limited');
      if (calls === 24) return call('done', { report: 'Finished' });
      return calls < 6 ? call('write', { path: 'a.txt', content: `step ${calls}` }) : call('list', { path: `.${'/.'.repeat(calls)}` });
    },
  });
  const r = await new Router([worker('claude'), worker('gpt')]).run({ ...base, ctx, prefer: 'claude', maxSteps: 20, growSteps: true });
  assert.equal(r.kind === 'completed' && r.outcome.status, 'done');
  assert.equal(r.kind === 'completed' && r.stepCap, 40);
});

test('visual input filters the picked model and all fallbacks before they can run', async () => {
  const ctx = await workspace();
  const done = call('done', { report: 'Finished' });
  const deepseek = working('deepseek', [done]);
  const framesOnly = working('claude', [done]);
  const nativeVideo = working('kimi', [done]);
  const router = new Router([deepseek, framesOnly, nativeVideo]);
  const result = await router.run({
    ...base, ctx, prefer: 'deepseek', pin: true,
    visual: { kind: 'video', supports: (id) => id === 'kimi' },
  });
  assert.equal(result.kind, 'completed');
  assert.equal(result.provider, 'kimi');
  assert.match(result.attempts[0]!.detail, /native video input/);
  const unavailable = await router.run({ ...base, ctx, visual: { kind: 'image', supports: () => false } });
  assert.deepEqual(unavailable, { kind: 'no_eligible_worker', requires: ['native image input'], attempts: [] });
  const text = await router.run({ ...base, ctx, prefer: 'deepseek' });
  assert.equal(text.kind, 'completed');
  assert.equal(text.provider, 'deepseek');
});

for (const mode of ['single', 'handover', 'switch', 'auto retry', 'failure at limit'] as const) {
  test(`a light turn shares its 20 steps through ${mode}`, async () => {
    const ctx = await workspace();
    let calls = 0;
    let switched = false;
    const received: string[] = [];
    const worker = (id: string, model = ''): Provider => ({
      id, capabilities: ['shell', 'write'],
      at: (t) => worker(id, t.model),
      async send(messages): Promise<Turn> {
        calls++;
        received.push(messages.map((m) => m.content).join('\n'));
        if (id === 'claude' && ((mode === 'handover' && calls === 8) || (mode === 'failure at limit' && calls === 20))) {
          throw new ProviderFailure({ kind: 'rate_limit', retryAfterMs: 60_000 }, 'rate limited');
        }
        if (mode === 'auto retry' && model === 'manual' && calls === 8) {
          throw new ProviderFailure({ kind: 'fatal', message: 'model refused' }, "There's an issue with the selected model (manual).");
        }
        // Distinct real writes: the stall guard must not be what ends this run.
        return call('write', { path: 'progress.txt', content: `step ${calls}` });
      },
    });
    const router = new Router([worker('claude'), worker('gpt')]);
    const r = await router.run({
      ...base, ctx, maxSteps: 20, prefer: 'claude',
      history: [{ role: 'user', content: 'preserve this context' }],
      inheritedPlan: { at: new Date().toISOString(), steps: [{ id: '1', text: 'finish the work', state: 'pending' }] },
      ...(mode === 'auto retry' ? { tune: tuneManual('manual', 'automatic') } : {}),
      ...(mode === 'switch' ? {
        switchTo: (id: string) => !switched && id === 'claude' && calls >= 7 ? { provider: 'gpt' } : null,
        onSwitch: () => { switched = true; },
      } : {}),
    });
    assert.equal(r.kind, 'completed');
    if (r.kind !== 'completed') return;
    assert.equal(r.outcome.status, 'exhausted');
    assert.equal(calls, 20, 'all attempts spend the SAME budget, including a failed model request');
    assert.equal(r.outcome.steps, 20);
    assert.match(r.outcome.report, /20 steps.*not finished/);
    assert.equal(await readFile(join(ctx.workDir, 'progress.txt'), 'utf8'), mode === 'failure at limit' ? 'step 19' : 'step 20');
    assert.ok(received.every((m) => m.includes('preserve this context')));
    if (mode === 'failure at limit') {
      assert.equal(r.provider, 'claude');
      assert.deepEqual(r.attempts.map((attempt) => attempt.result), ['rate_limit']);
    } else if (mode !== 'single') {
      assert.ok(r.attempts.length >= 2);
    }
    if (mode === 'switch') assert.ok(switched);
  });
}

test('a hard turn remains uncapped and can finish beyond 60 steps', async () => {
  let calls = 0;
  const ctx = await workspace();
  const provider: Provider = {
    id: 'uncapped', capabilities: ['write'],
    async send() {
      calls++;
      return calls === 62 ? call('done', { report: 'finished' }) : call('write', { path: 'p.txt', content: `${calls}` });
    },
  };
  const r = await new Router([provider]).run({ ...base, ctx });
  assert.equal(r.kind === 'completed' ? r.outcome.status : r.kind, 'done');
  assert.equal(calls, 62);
});

// Until 2026-12-30 the router dropped `scratch`: the commit message asked for a tool no worker was ever given (TODO -902).
test('a commit turn\'s scratch tool reaches the worker through the router', async () => {
  const offered: string[][] = [];
  const confirmed: string[] = [];
  const worker: Provider = {
    id: 'claude',
    capabilities: ['shell', 'write'],
    async send(_messages, tools) {
      offered.push(tools.map((t) => t.name));
      return offered.length === 1 ? call('scratch', { path: 'probe.log', reason: 'throwaway' }) : call('done', { report: 'committed' });
    },
  };
  const run = async (extra: object) => new Router([worker]).run({ ...base, ctx: await workspace(), needs: [], ...extra } as Parameters<Router['run']>[0]);
  await run({ scratch: async (path: string) => { confirmed.push(path); return { ok: true as const }; } });
  assert.ok(offered[0]?.includes('scratch'));
  assert.deepEqual(confirmed, ['probe.log']);
  offered.length = 1;
  await run({});
  assert.ok(!offered[1]?.includes('scratch'), 'an ordinary turn is not offered it');
});
