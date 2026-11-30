/**
 * docs/PLAN-effort.md, Faze 0, 1 i 3: finer rungs than the four classes.
 *
 *   - for the first two weeks (Faza 0, baseline) nothing of that runs: routing
 *     is the class plan from before, and no session gets an A/B arm
 *
 *   - a request that is hard ONLY for asking for a plan runs Sonnet at high
 *   - frontier runs Fable at xhigh; max only after a failure there
 *   - two failures at the plan rung climb to hard in full, not to frontier
 *   - hard, plan and frontier sessions each get one A/B arm, by session id
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  classify,
  pickProvider,
  tuningFor,
  rungFor,
  routeAfterFailures,
  abArm,
  abBucket,
  abEnabled,
  AB_ARMS,
  CLASS_PLAN,
  PLAN_RUNG,
  BASELINE_PLAN,
  BASELINE_DAYS,
  effortStage,
} from './classify.ts';
import { KNOWN_PROVIDERS, effortFields, type ProviderConfig } from './providers.ts';

const claude = KNOWN_PROVIDERS.find((p) => p.id === 'claude')!;
const o = (status: string, klass: string, planShaped?: boolean) => ({ status, klass, ...(planShaped === true ? { planShaped } : {}) });

test('a short request that only asks for a plan is hard, plan-shaped', () => {
  for (const q of ['napravi plan za novi onboarding ekran', 'propose an approach for the settings page', 'dizajn za listu sesija']) {
    const c = classify(q);
    assert.equal(c.klass, 'hard', q);
    assert.equal(c.planShaped, true, q);
  }
});

test('a plan with a word of consequence, debugging or scope is hard in full', () => {
  for (const q of [
    'plan the database migration for credits',
    'napravi plan za migraciju baze',
    'plan the auth token refresh',
    'zašto pada build, napravi plan',
    'plan to refactor across all the files',
  ]) {
    const c = classify(q);
    assert.equal(c.klass, 'hard', q);
    assert.equal(c.planShaped, undefined, q);
  }
});

test('a long plan is a large job: hard in full', () => {
  const c = classify(`plan the next steps: ${'x '.repeat(400)}`);
  assert.equal(c.klass, 'hard');
  assert.equal(c.planShaped, undefined);
});

test('frontier words still win over a plan', () => {
  assert.equal(classify('plan the architecture of the whole system').klass, 'frontier');
});

test('pickProvider carries plan-shaped out', () => {
  assert.equal(pickProvider('napravi plan za onboarding', ['claude']).planShaped, true);
  assert.equal(pickProvider('fix the auth check', ['claude']).planShaped, undefined);
});

test('plan mode with no sign of difficulty is light; with one, it is not', () => {
  assert.equal(classify('promeni boju dugmeta na sajtu', { planOnly: true }).klass, 'light');
  assert.equal(classify('promeni boju dugmeta na sajtu').klass, 'standard', 'outside plan mode nothing changes');
  assert.equal(classify('fix the auth check', { planOnly: true }).klass, 'hard');
});

test('the plan rung is the standard model at high; frontier is xhigh', () => {
  assert.deepEqual(PLAN_RUNG, { tier: 'standard', effort: 'high' });
  assert.equal(CLASS_PLAN.frontier.effort, 'xhigh');
  assert.deepEqual(rungFor('hard', { planShaped: true }), PLAN_RUNG);
  assert.deepEqual(rungFor('hard'), { tier: 'hard', effort: 'high' });
  assert.deepEqual(rungFor('standard', { planShaped: true }), CLASS_PLAN.standard, 'only a hard class takes the plan rung');
  const t = tuningFor(claude, 'hard', rungFor('hard', { planShaped: true }))!;
  assert.equal(t.model, 'claude-sonnet-5-5');
  assert.equal(t.effort, 'high');
  const f = tuningFor(claude, 'frontier')!;
  assert.equal(f.model, 'claude-fable-5-2');
  assert.equal(f.effort, 'xhigh');
});

test('deepen raises the effort to max on the same model', () => {
  assert.deepEqual(rungFor('frontier', { deepen: true }), { tier: 'frontier', effort: 'max' });
  const arm = AB_ARMS.frontier.find((a) => a.id === 'opus-xhigh')!;
  assert.deepEqual(rungFor('frontier', { arm, deepen: true }), { tier: 'hard', effort: 'max' });
});

test('two failures at the plan rung climb to hard in full, not to frontier', () => {
  const r = routeAfterFailures('hard', true, [o('failed', 'hard', true), o('failed', 'hard', true)]);
  assert.equal(r.klass, 'hard');
  assert.equal(r.planShaped, false, 'Opus at high now, not Sonnet');
  assert.equal(r.escalated, true);
  assert.equal(r.deepen, false);
});

test('one failure at the plan rung keeps it', () => {
  const r = routeAfterFailures('hard', true, [o('failed', 'hard', true)]);
  assert.equal(r.klass, 'hard');
  assert.equal(r.planShaped, true);
  assert.equal(r.escalated, false);
});

test('two failures at hard in full still climb to frontier', () => {
  const r = routeAfterFailures('hard', false, [o('failed', 'hard'), o('failed', 'hard')]);
  assert.equal(r.klass, 'frontier');
  assert.equal(r.escalated, true);
});

test('standard escalation is unchanged', () => {
  assert.equal(routeAfterFailures('standard', false, [o('failed', 'standard'), o('failed', 'standard')]).klass, 'hard');
  assert.equal(routeAfterFailures('standard', false, [o('failed', 'standard')]).escalated, false);
});

test('a failure at frontier deepens the next frontier turn to max; a success does not', () => {
  const failed = routeAfterFailures('frontier', false, [o('failed', 'frontier')]);
  assert.equal(failed.klass, 'frontier');
  assert.equal(failed.deepen, true);
  assert.match(failed.why ?? '', /max/);
  assert.equal(routeAfterFailures('frontier', false, [o('failed', 'frontier'), o('done', 'frontier')]).deepen, false);
  assert.equal(routeAfterFailures('hard', false, [o('failed', 'frontier')]).deepen, false, 'only a frontier turn deepens');
});

test('the A/B arm is fixed per session and bucket, and every arm is reached', () => {
  for (const bucket of ['plan', 'hard', 'frontier'] as const) {
    const seen = new Set<string>();
    for (let i = 0; i < 300; i++) {
      const a = abArm(`session-${i}`, bucket);
      assert.deepEqual(abArm(`session-${i}`, bucket), a, 'same session, same arm');
      seen.add(a.id);
    }
    assert.equal(seen.size, AB_ARMS[bucket].length, `${bucket}: every arm gets sessions`);
  }
});

test('the arms are the comparisons of the plan, defaults first', () => {
  assert.deepEqual(AB_ARMS.plan.map((a) => a.id), ['sonnet-high', 'opus-medium']);
  assert.deepEqual(AB_ARMS.hard.map((a) => a.id), ['opus-high', 'opus-medium']);
  assert.deepEqual(AB_ARMS.frontier.map((a) => a.id), ['fable-xhigh', 'fable-max', 'opus-xhigh']);
  assert.deepEqual(AB_ARMS.hard[0]!.rung, CLASS_PLAN.hard);
  assert.deepEqual(AB_ARMS.frontier[0]!.rung, CLASS_PLAN.frontier);
  assert.deepEqual(AB_ARMS.plan[0]!.rung, PLAN_RUNG);
});

test('only hard, plan and frontier have an A/B bucket', () => {
  assert.equal(abBucket('light', false), null);
  assert.equal(abBucket('standard', false), null);
  assert.equal(abBucket('hard', true), 'plan');
  assert.equal(abBucket('hard', false), 'hard');
  assert.equal(abBucket('frontier', false), 'frontier');
});

test('SENKA_EFFORT_AB=0 turns the experiment off', () => {
  assert.equal(abEnabled({}), true);
  assert.equal(abEnabled({ SENKA_EFFORT_AB: '0' }), false);
});

test('xhigh on a vendor with no xhigh of its own falls back to its deepest measured value', () => {
  const cfg = { reasoning: { field: 'reasoning_effort', values: { low: 'low', medium: 'medium', high: 'high', max: 'max' } } } as unknown as ProviderConfig;
  assert.deepEqual(effortFields(cfg, 'xhigh'), { reasoning_effort: 'max' });
  const kimi = KNOWN_PROVIDERS.find((p) => p.id === 'kimi')!;
  assert.deepEqual(effortFields(kimi, 'xhigh'), { reasoning_effort: 'high' });
});

test('the daemon runs a session at its arm and writes effort and arm on the scorecard', async () => {
  // A real daemon and registry: the wire body is the proof, not the route line alone.
  const { mkdtemp, rm, readFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { Daemon } = await import('./daemon.ts');
  const { modelFor } = await import('./providers.ts');
  const kimi = KNOWN_PROVIDERS.find((p) => p.id === 'kimi')!;
  const realFetch = globalThis.fetch;
  const bodies: any[] = [];
  process.env['KIMI_CODING_API_KEY'] = 'test-key-not-real';
  delete process.env['SENKA_EFFORT_AB'];
  // Past the baseline: the stage in which arms run at all (the baseline test is below).
  process.env['SENKA_EFFORT_STAGE'] = 'plan';
  globalThis.fetch = (async (u: string | URL | Request, init?: RequestInit) => {
    const url = String(u);
    if (!url.includes('api.kimi.com')) return realFetch(u as never, init);
    bodies.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5 } }), { status: 200 });
  }) as typeof fetch;
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-ab-'));
  const work = await mkdtemp(join(tmpdir(), 'senka-ab-work-'));
  const daemon = new Daemon({ port: 0, stateRoot, system: 't', judgeWaitMs: 0 });
  const { port, close } = await daemon.start();
  try {
    const base = `http://127.0.0.1:${port}`;
    const post = async (p: string, b: unknown) =>
      (await realFetch(`${base}${p}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) })).json();
    const run = async (text: string) => {
      const { id } = (await post('/api/session', { title: 't', workDir: work, scope: [] })) as { id: string };
      bodies.length = 0;
      await post(`/api/session/${id}/send`, { text, prefer: 'kimi' });
      const snap = (await (await realFetch(`${base}/api/session/${id}`)).json()) as { records: Record<string, any>[] };
      return { id, route: snap.records.find((r) => r['t'] === 'route')! };
    };
    const rows = async (session: string): Promise<Record<string, any>[]> => {
      for (let i = 0; i < 100; i++) {
        const text = await readFile(join(stateRoot, 'scorecard.jsonl'), 'utf8').catch(() => '');
        const found = text.split('\n').filter((l) => l.trim() !== '').map((l) => JSON.parse(l)).filter((r) => r.kind === 'turn' && r.session === session);
        if (found.length > 0) return found;
        await new Promise((r) => setTimeout(r, 100));
      }
      return [];
    };

    for (const [text, bucket] of [
      ['sredi migraciju baze podataka', 'hard'],
      ['napravi plan za onboarding ekran', 'plan'],
    ] as const) {
      const { id, route } = await run(text);
      const arm = abArm(id, bucket);
      const want = { model: modelFor(kimi, arm.rung.tier), effort: arm.rung.effort };
      assert.equal(route['klass'], 'hard', text);
      assert.equal(route['model'], want.model, `${text}: the arm's model (${arm.id})`);
      assert.equal(route['effort'], want.effort, `${text}: the arm's effort (${arm.id})`);
      assert.match(route['reason'], new RegExp(`A/B arm: ${arm.id}`));
      if (bucket === 'plan') assert.match(route['reason'], /plan rung/);
      assert.ok(bodies.some((b) => b.model === want.model), `${text}: that model went on the wire`);
      const [row] = await rows(id);
      assert.ok(row, `${text}: a scorecard row`);
      assert.equal(row!['abArm'], arm.id);
      assert.equal(row!['effort'], want.effort);
      assert.equal(row!['effortStage'], 'plan');
    }
  } finally {
    await close();
    globalThis.fetch = realFetch;
    delete process.env['KIMI_CODING_API_KEY'];
    delete process.env['SENKA_EFFORT_STAGE'];
    await rm(stateRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    await rm(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('the arms table counts per session: tokens, done, proof, fix rounds and FIX verdicts', async () => {
  const { armScores } = await import('./scorecard.ts');
  const turn = (session: string, abArm: string | undefined, status: string, output: number, fixRound = 0, proof?: string) =>
    JSON.stringify({ kind: 'turn', at: 'x', session, provider: 'claude', klass: 'hard', status, inputTokens: output * 10, outputTokens: output, fixRound, ...(abArm !== undefined ? { abArm } : {}), ...(proof !== undefined ? { proof } : {}) });
  const lines = [
    turn('s1', 'opus-high', 'done', 100, 0, 'pass'),
    JSON.stringify({ kind: 'verdict', at: 'x', session: 's1', provider: 'claude', verdict: 'FIX' }),
    turn('s1', 'opus-high', 'done', 50, 1, 'pass'),
    turn('s2', 'opus-high', 'failed', 300),
    turn('s3', 'opus-medium', 'done', 80, 0, 'fail'),
    turn('s4', undefined, 'done', 999),
  ];
  const arms = armScores(lines);
  assert.equal(arms.length, 2, 'a row without an arm is not in the table');
  const high = arms.find((a) => a.arm === 'opus-high')!;
  assert.equal(high.sessions, 2);
  assert.equal(high.turns, 3);
  assert.equal(high.doneSessions, 1);
  assert.equal(high.proofPass, 1, 'proof counts per session, by its first run: s1 passed first time, s2 never ran it');
  assert.equal(high.proofFail, 0);
  assert.equal(high.fixRounds, 1);
  assert.equal(high.reviewFix, 1);
  assert.equal(high.outputP50, 150, 'a session sums its turns: 150 and 300');
  assert.equal(high.outputP90, 150);
  const medium = arms.find((a) => a.arm === 'opus-medium')!;
  assert.equal(medium.sessions, 1);
  assert.equal(medium.proofFail, 1);
});

test('the baseline keeps the class plan from before the effort plan', () => {
  // docs/PLAN-effort.md section 1 ("Danas") and Faza 0: two weeks with nothing else changed.
  assert.equal(BASELINE_DAYS, 14);
  assert.deepEqual(BASELINE_PLAN, {
    light: { tier: 'standard', effort: 'low' },
    standard: { tier: 'standard', effort: 'medium' },
    hard: { tier: 'hard', effort: 'high' },
    frontier: { tier: 'frontier', effort: 'max' },
  });
});

test('the stage: baseline for 14 days from its start, then the plan; SENKA_EFFORT_STAGE overrides', () => {
  const day = 86_400_000;
  const t0 = Date.parse('2026-10-13T16:00:00Z');
  assert.deepEqual(effortStage(t0, t0, {}), { stage: 'baseline', day: 1, forced: false });
  assert.equal(effortStage(t0, t0 + 14 * day - 1, {}).stage, 'baseline', 'the last moment of day 14');
  assert.equal(effortStage(t0, t0 + 14 * day, {}).stage, 'plan', 'day 15');
  assert.equal(effortStage(t0, t0 + 3 * day, { SENKA_EFFORT_STAGE: 'plan' }).stage, 'plan');
  assert.equal(effortStage(t0, t0 + 30 * day, { SENKA_EFFORT_STAGE: 'baseline' }).stage, 'baseline');
  assert.equal(effortStage(t0, t0 + 3 * day, { SENKA_EFFORT_STAGE: 'nonsense' }).stage, 'baseline', 'an unknown value does not end the baseline');
  // SENKA_EFFORT_AB does not shorten the baseline either: it only chooses arms once the plan runs.
  assert.equal(effortStage(t0, t0, { SENKA_EFFORT_AB: '1' }).stage, 'baseline');
});

test('a new daemon starts the baseline: routes as before the plan, no A/B arm, and remembers when it began', async () => {
  const { mkdtemp, rm, readFile, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { Daemon } = await import('./daemon.ts');
  const { modelFor } = await import('./providers.ts');
  const kimi = KNOWN_PROVIDERS.find((p) => p.id === 'kimi')!;
  const realFetch = globalThis.fetch;
  const bodies: any[] = [];
  process.env['KIMI_CODING_API_KEY'] = 'test-key-not-real';
  delete process.env['SENKA_EFFORT_AB'];
  delete process.env['SENKA_EFFORT_STAGE'];
  globalThis.fetch = (async (u: string | URL | Request, init?: RequestInit) => {
    const url = String(u);
    if (!url.includes('api.kimi.com')) return realFetch(u as never, init);
    bodies.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5 } }), { status: 200 });
  }) as typeof fetch;
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-baseline-'));
  const work = await mkdtemp(join(tmpdir(), 'senka-baseline-work-'));
  const boot = async () => {
    const daemon = new Daemon({ port: 0, stateRoot, system: 't', judgeWaitMs: 0 });
    const { port, close } = await daemon.start();
    const base = `http://127.0.0.1:${port}`;
    const post = async (p: string, b: unknown) =>
      (await realFetch(`${base}${p}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) })).json();
    const run = async (text: string, planOnly = false) => {
      const { id } = (await post('/api/session', { title: 't', workDir: work, scope: [], ...(planOnly ? { planOnly: true } : {}) })) as { id: string };
      bodies.length = 0;
      await post(`/api/session/${id}/send`, { text, prefer: 'kimi' });
      const snap = (await (await realFetch(`${base}/api/session/${id}`)).json()) as { records: Record<string, any>[] };
      return { id, route: snap.records.find((r) => r['t'] === 'route')! };
    };
    return { run, close };
  };
  const rows = async (session: string): Promise<Record<string, any>[]> => {
    for (let i = 0; i < 100; i++) {
      const text = await readFile(join(stateRoot, 'scorecard.jsonl'), 'utf8').catch(() => '');
      const found = text.split('\n').filter((l) => l.trim() !== '').map((l) => JSON.parse(l)).filter((r) => r.kind === 'turn' && r.session === session);
      if (found.length > 0) return found;
      await new Promise((r) => setTimeout(r, 100));
    }
    return [];
  };
  const hardModel = modelFor(kimi, 'hard');
  try {
    let d = await boot();
    try {
      for (const text of ['sredi migraciju baze podataka', 'napravi plan za onboarding ekran']) {
        const { id, route } = await d.run(text);
        assert.equal(route['klass'], 'hard', text);
        assert.equal(route['model'], hardModel, `${text}: the hard model, as before the plan (no plan rung, no arm)`);
        assert.equal(route['effort'], BASELINE_PLAN.hard.effort, text);
        assert.doesNotMatch(route['reason'], /A\/B arm|plan rung/, text);
        assert.match(route['reason'], /effort baseline: day 1 of 14/, text);
        assert.ok(bodies.some((b) => b.model === hardModel && b.reasoning_effort === 'high'), `${text}: that went on the wire`);
        const [row] = await rows(id);
        assert.ok(row, `${text}: a scorecard row`);
        assert.equal(row!['abArm'], undefined, 'no arm during the baseline');
        assert.equal(row!['effortStage'], 'baseline');
        assert.equal(row!['effort'], 'high');
      }
      const started = JSON.parse(await readFile(join(stateRoot, 'effort-baseline.json'), 'utf8')) as { startedAt: string };
      assert.ok(Math.abs(Date.now() - Date.parse(started.startedAt)) < 60_000, 'the start is written when the first turn is routed');
    } finally {
      await d.close();
    }

    // Fifteen days later (a restart reads the start back): Faza 1 and the arms run.
    await writeFile(join(stateRoot, 'effort-baseline.json'), JSON.stringify({ startedAt: new Date(Date.now() - 15 * 86_400_000).toISOString() }));
    d = await boot();
    try {
      const { id, route } = await d.run('sredi migraciju baze podataka');
      const arm = abArm(id, 'hard');
      assert.match(route['reason'], new RegExp(`A/B arm: ${arm.id}`));
      assert.doesNotMatch(route['reason'], /effort baseline/);
      const [row] = await rows(id);
      assert.equal(row!['abArm'], arm.id);
      assert.equal(row!['effortStage'], 'plan');
    } finally {
      await d.close();
    }
  } finally {
    globalThis.fetch = realFetch;
    delete process.env['KIMI_CODING_API_KEY'];
    await rm(stateRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    await rm(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
