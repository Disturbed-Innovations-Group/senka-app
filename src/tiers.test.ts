/**
 * Which model, and how hard it thinks -- not just which vendor.
 *
 * The rules these pin (owner, 2026-09-24):
 *   - No Haiku-class model does any work, at any vendor. Not in the map, not
 *     typed into Settings, not on the wire.
 *   - A light request gets the vendor's MAIN model thinking less, never a
 *     smaller model.
 *   - A vendor without a rung climbs to the next one it has, never down.
 *   - Claude is asked first for every class.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { CLASS_PLAN, CLASS_ORDER, pickProvider, tuningFor, raise, escalate } from './classify.ts';
import {
  KNOWN_PROVIDERS,
  createProvider,
  isSmallModel,
  modelFor,
  toOpenAI,
  permitKeysForTests,
  ProviderFailure,
  type ProviderConfig,
} from './providers.ts';
import { Router } from './router.ts';
import { CLI_LIVE_TOOL_NOTE, CLI_TOOL_NOTE, CODEX_TOOL_NOTE, codexTurnedAway, parseCodex } from './cli-provider.ts';
import { GEMINI_DIALECT } from './test-fixtures/gemini-dialect.ts';
import { PONYTAIL_NOTE } from './ponytail.ts';

// These pin Codex's one-process-per-step path (still the fallback and the hub's); the live path is codex-live.test.ts.
process.env['SENKA_CODEX_LIVE'] = '0';

const ALL = KNOWN_PROVIDERS.map((p) => p.id);

/**
 * The Anthropic HTTP dialect, under an id of its own. The daemon no longer
 * reaches Claude with a key (2026-09-24), but the dialect code is still there
 * for a key-funded vendor, and its tests must keep running.
 */
const ANTHROPIC_DIALECT: ProviderConfig = {
  id: 'anthropic-dialect',
  label: 'Anthropic dialect (test)',
  wire: 'anthropic',
  baseUrl: 'https://api.anthropic.com',
  model: 'claude-opus-5',
  keyEnv: ['ANTHROPIC_API_KEY'],
  maxTokens: 32000,
  tiers: { standard: 'claude-sonnet-5', hard: 'claude-opus-5', frontier: 'claude-fable-5-1' },
  reasoning: { field: 'output_config', values: { low: 'low', medium: 'medium', high: 'xhigh', max: 'max' } },
  capabilities: ['shell', 'repo', 'write', 'judgement'],
};
permitKeysForTests(['gemini-dialect', 'anthropic-dialect']);

const cfg = (id: string): ProviderConfig => {
  const c =
    id === ANTHROPIC_DIALECT.id ? ANTHROPIC_DIALECT : id === GEMINI_DIALECT.id ? GEMINI_DIALECT : KNOWN_PROVIDERS.find((p) => p.id === id);
  assert.ok(c, id);
  return c;
};

// ---- a fake subscription CLI: no test ever spends the owner's subscription ----

const FAKE = join(dirname(fileURLToPath(import.meta.url)), 'test-fixtures', 'fake-cli.mjs');

interface FakeCall {
  readonly argv: readonly string[];
  readonly stdin: string;
  readonly keysSeen: readonly string[];
  readonly smallFast: string | null;
  readonly systemFile: string | null;
  /** What the capture MCP server was given, when Senka's tools went over MCP. */
  readonly mcp: { tools: { name: string }[]; args: string[] } | null;
}

/** Run `fn` with the fake CLI answering `replies` in order; return what it was called with. */
async function withFakeCli(replies: readonly { stdout: string; code?: number; stderr?: string }[], fn: () => Promise<void>): Promise<FakeCall[]> {
  const dir = mkdtempSync(join(tmpdir(), 'senka-fakecli-'));
  const log = join(dir, 'calls.jsonl');
  const rep = join(dir, 'replies.json');
  writeFileSync(log, '');
  writeFileSync(rep, JSON.stringify(replies));
  const saved = { js: process.env['SENKA_FAKE_CLI_JS'], log: process.env['FAKE_CLI_LOG'], rep: process.env['FAKE_CLI_REPLIES'] };
  process.env['SENKA_FAKE_CLI_JS'] = FAKE;
  process.env['FAKE_CLI_LOG'] = log;
  process.env['FAKE_CLI_REPLIES'] = rep;
  try {
    await fn();
  } finally {
    for (const [k, v] of [['SENKA_FAKE_CLI_JS', saved.js], ['FAKE_CLI_LOG', saved.log], ['FAKE_CLI_REPLIES', saved.rep]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
  return existsSync(log)
    ? readFileSync(log, 'utf8').split('\n').filter((l) => l.trim() !== '').map((l) => JSON.parse(l) as FakeCall)
    : [];
}

/**
 * What `claude -p --output-format stream-json --verbose --json-schema` prints --
 * the event shapes measured live on 2026-09-24. `over` lets a test break one
 * thing (a tool in the session, a key-billed session, a web search).
 */
function claudeReply(
  text: string,
  calls: readonly { name: string; input: unknown }[] = [],
  models = ['claude-sonnet-5'],
  over: {
    tools?: unknown;
    apiKeySource?: unknown;
    extraToolUse?: string;
    webSearches?: number;
    isError?: string;
    /** Senka's tools reached the session over MCP: these names, server connected (or `mcpStatus`). */
    mcp?: readonly string[];
    mcpStatus?: string;
    /** Native calls to Senka's tools before the answer, as the real CLI shows them. */
    native?: readonly { name: string; input: unknown }[];
  } = {},
) {
  const answer = { text, tool_calls: calls.map((c) => ({ name: c.name, input_json: JSON.stringify(c.input) })) };
  const mcpTools = (over.mcp ?? []).map((n) => `mcp__senka__${n}`);
  const init: Record<string, unknown> = { type: 'system', subtype: 'init', tools: over.tools ?? ['StructuredOutput', ...mcpTools], apiKeySource: over.apiKeySource ?? 'none', model: models[0] };
  if (over.mcp !== undefined) init['mcp_servers'] = [{ name: 'senka', status: over.mcpStatus ?? 'connected' }];
  const lines: unknown[] = [init];
  for (const [i, c] of (over.native ?? []).entries()) {
    lines.push({ type: 'assistant', message: { content: [{ type: 'tool_use', id: `toolu_m${i}`, name: `mcp__senka__${c.name}`, input: c.input }] } });
    lines.push({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: `toolu_m${i}`, content: [{ type: 'text', text: 'Recorded.' }] }] } });
  }
  lines.push({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'StructuredOutput', input: answer }] } });
  if (over.extraToolUse !== undefined) lines.push({ type: 'assistant', message: { content: [{ type: 'tool_use', name: over.extraToolUse, input: {} }] } });
  lines.push({
    type: 'result',
    subtype: over.isError !== undefined ? 'error' : 'success',
    is_error: over.isError !== undefined,
    result: over.isError ?? '',
    structured_output: over.isError !== undefined ? undefined : answer,
    usage: {
      input_tokens: 10,
      cache_creation_input_tokens: 100,
      cache_read_input_tokens: 0,
      output_tokens: 5,
      server_tool_use: { web_search_requests: over.webSearches ?? 0, web_fetch_requests: 0 },
    },
    modelUsage: Object.fromEntries(models.map((m) => [m, {}])),
  });
  return { stdout: lines.map((l) => JSON.stringify(l)).join('\n') };
}

/**
 * A Claude step with Senka's tools over MCP that called `native` directly -- the
 * shape measured on the real CLI 2026-09-25 -- plus the lines the capture
 * server would have recorded (`record`, defaulting to exactly those calls).
 */
function claudeNative(
  text: string,
  native: readonly { name: string; input: unknown }[],
  offered: readonly string[],
  record: readonly { name: string; arguments: unknown }[] = native.map((c) => ({ name: c.name, arguments: c.input })),
  structured: readonly { name: string; input: unknown }[] = [],
) {
  return { ...claudeReply(text, structured, undefined, { mcp: offered, native }), calls: record };
}

/** A Claude step through the Router: the fake lists every tool the Router offered, like the real CLI. */
function claudeAll(reply: { stdout: string; calls?: unknown }) {
  return { ...reply, mcpAll: true };
}

/** What `codex exec --json --output-schema` prints. */
function codexReply(text: string, calls: readonly { name: string; input: unknown }[] = [], extraItems: readonly string[] = []) {
  const answer = JSON.stringify({ text, tool_calls: calls.map((c) => ({ name: c.name, input_json: JSON.stringify(c.input) })) });
  return {
    stdout: [
      JSON.stringify({ type: 'thread.started', thread_id: 't' }),
      ...extraItems.map((t) => JSON.stringify({ type: 'item.completed', item: { id: 'x', type: t } })),
      JSON.stringify({ type: 'item.completed', item: { id: 'i', type: 'agent_message', text: answer } }),
      JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 13000, cached_input_tokens: 0, output_tokens: 20, reasoning_output_tokens: 3 } }),
    ].join('\n'),
  };
}

const argAfter = (argv: readonly string[], flag: string): string | undefined => {
  const i = argv.indexOf(flag);
  return i === -1 ? undefined : argv[i + 1];
};

test('the small-model rule names every vendor\'s Haiku, and nothing else', () => {
  for (const m of [
    'claude-haiku-4-5-20251001',
    'claude-haiku-4-5',
    'gpt-5.4-nano',
    'gpt-5.4-mini',
    'gemini-3.1-flash-lite',
    'gemini-3-flash-preview',
    'gemini-3.5-flash',
    'some-vendor-highspeed',
    'deepseek-v4-flash-ga-260731',
  ]) {
    assert.equal(isSmallModel(m), true, m);
  }
  // Lifted by the owner by name (2026-10-02): K2.7 Code, a full Kimi line.
  assert.equal(isSmallModel('kimi-for-coding-highspeed'), false);
  assert.equal(isSmallModel('k3.1-pro-highspeed'), false);
  // Gemini Flash from 3.6 up outranks 3.1 Pro (measured 2026-10-02): not small.
  for (const m of ['gemini-3.6-flash-low', 'gemini-3.7-flash-medium', 'gemini-3.8-flash-high', 'gemini-4.0-flash']) {
    assert.equal(isSmallModel(m), false, m);
  }
  for (const m of ['gemini-3.8-flash-lite', 'gemini-3.5-flash-high']) {
    assert.equal(isSmallModel(m), true, m);
  }
  // `gemini` contains `mini`: a substring test would ban a whole vendor.
  for (const m of ['claude-sonnet-5', 'claude-opus-5', 'claude-fable-5-1', 'gpt-5.6-sol', 'gpt-6-astra', 'gpt-5.2', 'gemini-3.1-pro-preview', 'k3', 'k3-256k', 'deepseek-v4-pro']) {
    assert.equal(isSmallModel(m), false, m);
  }
});

test('no small model is listed anywhere in the provider map', () => {
  for (const p of KNOWN_PROVIDERS) {
    assert.equal(isSmallModel(p.model), false, `${p.id}.model`);
    for (const [tier, id] of Object.entries(p.tiers ?? {})) {
      assert.equal(isSmallModel(id), false, `${p.id}.${tier} = ${id}`);
    }
  }
});

test('every class, at every vendor, resolves to a model that is not small', () => {
  for (const p of KNOWN_PROVIDERS) {
    for (const k of CLASS_ORDER) {
      const t = tuningFor(p, k);
      assert.ok(t, `${p.id}/${k} resolves`);
      assert.equal(isSmallModel(t.model), false, `${p.id}/${k} -> ${t.model}`);
    }
  }
});

test('light and standard are the SAME model at Claude, told apart only by effort', () => {
  const light = tuningFor(cfg('claude'), 'light');
  const standard = tuningFor(cfg('claude'), 'standard');
  assert.equal(light?.model, 'claude-sonnet-5-5');
  assert.equal(standard?.model, 'claude-sonnet-5-5');
  assert.equal(light?.effort, 'low');
  assert.equal(standard?.effort, 'medium');
  assert.equal(tuningFor(cfg('claude'), 'hard')?.model, 'claude-opus-5-5');
  assert.equal(tuningFor(cfg('claude'), 'frontier')?.model, 'claude-fable-5-2');
});

test('a vendor without a rung climbs, never drops', () => {
  // DeepSeek lists only its hard rung: standard work climbs to it.
  assert.equal(modelFor(cfg('deepseek'), 'standard'), 'deepseek-v4-pro');
  // Gemini lists all three rungs: 3.8 Flash, then 4 Argon medium and high.
  assert.equal(modelFor(cfg('gemini'), 'standard'), 'gemini-3.8-flash-medium');
  assert.equal(modelFor(cfg('gemini'), 'hard'), 'gemini-4-argon-high');
  assert.equal(modelFor(cfg('gemini'), 'frontier'), 'gemini-4-argon-high');
  // Kimi: three different models, weakest to strongest.
  assert.equal(modelFor(cfg('kimi'), 'standard'), 'kimi-for-coding');
  assert.equal(modelFor(cfg('kimi'), 'hard'), 'k3');
  assert.equal(modelFor(cfg('kimi'), 'frontier'), 'k3.1-pro');
});

test('every vendor with three levels runs three different models on them', () => {
  // The depth suffix is stripped: -medium and -high of one model are ONE model.
  for (const id of ['kimi']) {
    const t = cfg(id).tiers ?? {};
    const rungs = [t.standard, t.hard, t.frontier].map((m) => m?.replace(/-(low|medium|high)$/, ''));
    assert.equal(new Set(rungs).size, 3, `${id}: ${rungs.join(', ')}`);
  }
  // Gemini is the measured exception (2026-10-16): agy offers only two Gemini
  // models, so its everyday level is one model and the two upper levels are
  // the other, at two depths. Still two different models, never one.
  const g = cfg('gemini').tiers ?? {};
  const gRungs = [g.standard, g.hard, g.frontier].map((m) => m?.replace(/-(low|medium|high)$/, ''));
  assert.equal(new Set(gRungs).size, 2, `gemini: ${gRungs.join(', ')}`);
  assert.notEqual(gRungs[0], gRungs[1], 'everyday and heavy are different models');
});

test('a small model among the rungs is skipped as if it were not there', () => {
  const c: ProviderConfig = { ...cfg('claude'), tiers: { standard: 'claude-haiku-4-5', hard: 'claude-opus-5' } };
  assert.equal(modelFor(c, 'standard'), 'claude-opus-5', 'climbs past the small one');
  const onlySmall: ProviderConfig = { ...cfg('gemini-dialect'), model: 'gemini-3.5-flash', tiers: { standard: 'gemini-3-flash-preview' } };
  assert.equal(modelFor(onlySmall, 'standard'), null, 'nothing it may run');
});

test('Claude is asked first for every class', () => {
  for (const q of ['list the files', 'add a column', 'fix the auth check', 'redesign the whole system architecture']) {
    assert.equal(pickProvider(q, ALL).provider, 'claude', q);
  }
});

test('the class plan escalates monotonically', () => {
  const effort = ['low', 'medium', 'high', 'xhigh'];
  const tiers = ['standard', 'standard', 'hard', 'frontier'];
  assert.deepEqual(CLASS_ORDER.map((k) => CLASS_PLAN[k].effort), effort);
  assert.deepEqual(CLASS_ORDER.map((k) => CLASS_PLAN[k].tier), tiers);
});

test('raise keeps the higher class; escalate climbs one and stops at the top', () => {
  assert.equal(raise('light', 'hard'), 'hard');
  assert.equal(raise('frontier', 'standard'), 'frontier');
  assert.equal(escalate('light'), 'standard');
  assert.equal(escalate('hard'), 'frontier');
  assert.equal(escalate('frontier'), 'frontier');
});

test('a small model typed into Settings never reaches the wire', async () => {
  // The registry lets the owner set any model id. The provider built from it
  // runs the vendor's standard rung instead, and a direct attempt to pin a
  // small one is refused before any request is made.
  const typed: ProviderConfig = { ...cfg('gemini-dialect'), model: 'gemini-3.5-flash' };
  const seen: string[] = [];
  const realFetch = globalThis.fetch;
  process.env['GOOGLE_AI_API_KEY'] = 'test-key-not-real';
  globalThis.fetch = (async (url: string) => {
    seen.push(String(url));
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'ok' }] } }] }), { status: 200 });
  }) as typeof fetch;
  try {
    const turn = await createProvider(typed).send([{ role: 'user', content: 'hi' }], [], 'sys');
    assert.equal(turn.model, 'gemini-3.1-pro-preview');
    assert.match(seen[0] ?? '', /gemini-3\.1-pro-preview/);

    await assert.rejects(
      () => createProvider(typed, { model: 'gemini-3.5-flash' }).send([{ role: 'user', content: 'hi' }], [], 'sys'),
      (e: unknown) => e instanceof ProviderFailure && /small/.test(e.message),
    );
    assert.equal(seen.length, 1, 'the refused call made no request');
  } finally {
    globalThis.fetch = realFetch;
    delete process.env['GOOGLE_AI_API_KEY'];
  }
});

test('the tuned model and effort are what the Claude CLI is actually given', async () => {
  const calls = await withFakeCli([claudeReply('ok')], async () => {
    const p = createProvider(cfg('claude')).at?.({ model: 'claude-sonnet-5', effort: 'low' });
    assert.ok(p, 'real providers can be tuned');
    const turn = await p.send([{ role: 'user', content: 'hi' }], [], 'sys');
    assert.equal(turn.model, 'claude-sonnet-5');
  });
  assert.equal(argAfter(calls[0]!.argv, '--model'), 'claude-sonnet-5');
  assert.equal(argAfter(calls[0]!.argv, '--effort'), 'low');
});

test('a router run without `tune` reaches the CLI untouched: pinned model, no effort flag', async () => {
  // Router-level only. The daemon passes `tune` on every turn since 2026-09-26,
  // a named model included (the name picks the vendor, the class its rung and
  // depth) -- see 'a named vendor runs at its class rung' below. Without
  // `tune` the provider runs exactly its pinned id and sends no depth at all.
  let r: Awaited<ReturnType<Router['run']>> | undefined;
  // The Router always offers Senka's tools, so the step runs with its server.
  const calls = await withFakeCli([claudeAll(claudeReply('ok', [], undefined, { mcp: [] }))], async () => {
    const router = new Router([createProvider(cfg('claude'))]);
    r = await router.run({ task: 'hi', ctx: { workDir: '.', scope: [] } as never, system: 's', prefer: 'claude' });
  });
  assert.equal(r?.kind, 'completed');
  assert.equal(argAfter(calls[0]!.argv, '--model'), 'claude-opus-5-5', 'the pinned model, unchanged');
  assert.equal(calls[0]!.argv.includes('--effort'), false, 'no depth was chosen for the person');
  if (r?.kind === 'completed') assert.equal(r.tuning, undefined);
});

test('a named vendor runs at its class rung: the name picks who, the class picks model and depth', async () => {
  // Owner's call, 2026-09-26: "I chose the model, not its strength." A real
  // registry (no injected doubles), so the daemon's own tuner is what runs;
  // the wire body is the proof, not the route line alone.
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { Daemon } = await import('./daemon.ts');
  const realFetch = globalThis.fetch;
  const bodies: any[] = [];
  process.env['KIMI_CODING_API_KEY'] = 'test-key-not-real';
  // The class rungs, not the A/B experiment (effort-plan.test.ts covers that).
  process.env['SENKA_EFFORT_AB'] = '0';
  globalThis.fetch = (async (u: string | URL | Request, init?: RequestInit) => {
    const url = String(u);
    if (!url.includes('api.kimi.com')) return realFetch(u as never, init);
    bodies.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] }), { status: 200 });
  }) as typeof fetch;
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-named-tier-'));
  const work = await mkdtemp(join(tmpdir(), 'senka-named-work-'));
  const daemon = new Daemon({ port: 0, stateRoot, system: 't', judgeWaitMs: 0 });
  const { port, close } = await daemon.start();
  try {
    const base = `http://127.0.0.1:${port}`;
    const post = async (p: string, b: unknown) =>
      (await realFetch(`${base}${p}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) })).json();
    const routeOf = async (text: string) => {
      const { id } = (await post('/api/session', { title: 't', workDir: work, scope: [] })) as { id: string };
      bodies.length = 0;
      await post(`/api/session/${id}/send`, { text, prefer: 'kimi' });
      const snap = (await (await realFetch(`${base}/api/session/${id}`)).json()) as { records: Record<string, any>[] };
      return snap.records.find((r) => r['t'] === 'route')!;
    };

    const hard = await routeOf('sredi migraciju baze podataka');
    assert.equal(hard['explicit'], true);
    assert.equal(hard['provider'], 'kimi');
    assert.equal(hard['klass'], 'hard');
    assert.equal(hard['model'], 'k3', 'hard work climbs to the vendor\'s hard rung');
    assert.equal(hard['effort'], 'high');
    assert.ok(bodies.some((b) => b.model === 'k3' && b.reasoning_effort === 'high'), 'and that is what went on the wire');

    const light = await routeOf('list the files in src');
    assert.equal(light['klass'], 'light');
    assert.equal(light['model'], 'kimi-for-coding');
    assert.equal(light['effort'], 'low');
    assert.ok(bodies.some((b) => b.model === 'kimi-for-coding' && b.reasoning_effort === 'low'));
  } finally {
    await close();
    globalThis.fetch = realFetch;
    delete process.env['KIMI_CODING_API_KEY'];
    delete process.env['SENKA_EFFORT_AB'];
    await rm(stateRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    await rm(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('a small model typed into Settings is reported, with what runs instead', async () => {
  // Replaced AND said: the status panel shows the model that actually runs,
  // names the typed one, and lists the substitution as a problem.
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { Daemon } = await import('./daemon.ts');
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-small-'));
  try {
    await writeFile(join(stateRoot, 'providers.json'), JSON.stringify([{ id: 'gemini', model: 'gemini-3.5-flash' }]));
    const daemon = new Daemon({ port: 0, stateRoot, system: 't' });
    await daemon.refreshProviders();
    const s = daemon.providerStatus();
    const g = s.all.find((p) => p.id === 'gemini');
    assert.equal(g?.model, 'gemini-3.8-flash-medium', 'the panel shows what runs');
    assert.equal(g?.replaced, 'gemini-3.5-flash', 'and what was typed');
    assert.ok(
      s.problems.some((p) => /gemini-3\.5-flash/.test(p.why) && /gemini-3\.8-flash-medium/.test(p.why)),
      'the substitution is listed as a problem, never silent',
    );
  } finally {
    await rm(stateRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('every key-funded vendor has a measured reasoning field, with a value for every depth', () => {
  // Claude and GPT take depth as CLI flags (cli-provider.ts); the vendors
  // reached with a key carry their own field.
  for (const p of KNOWN_PROVIDERS.filter((c) => c.wire !== 'cli')) {
    assert.ok(p.reasoning, `${p.id} sends no reasoning depth`);
    for (const e of ['low', 'medium', 'high', 'xhigh', 'max'] as const) {
      assert.ok(p.reasoning.values[e], `${p.id} has no value for ${e}`);
    }
  }
  // Values the vendors were MEASURED to refuse (400) must never be mapped.
  assert.ok(!Object.values(cfg('gemini-dialect').reasoning?.values ?? {}).includes('minimal'), 'gemini 3.1 pro 400s on minimal');
});

test('the CLIs get the depth in their own flags', async () => {
  const claude = await withFakeCli([claudeReply('ok')], async () => {
    await createProvider(cfg('claude'), tuningFor(cfg('claude'), 'hard')!).send([{ role: 'user', content: 'hi' }], [], 's');
  });
  assert.equal(argAfter(claude[0]!.argv, '--effort'), 'high', 'Claude: high is high, never a level deeper than the panel says');
  const gpt = await withFakeCli([codexReply('ok')], async () => {
    await createProvider(cfg('gpt'), tuningFor(cfg('gpt'), 'frontier')!).send([{ role: 'user', content: 'hi' }], [], 's');
  });
  assert.equal(argAfter(gpt[0]!.argv, '-c'), 'model_reasoning_effort="xhigh"', 'Codex: max maps to xhigh');
  assert.equal(argAfter(gpt[0]!.argv, '-m'), 'gpt-6.2-astra');
});

test('an auto turn through the Router: the depth it reports is the depth the CLI process got', async () => {
  // The route line prints `tuning`; this proves it is what the spawned process
  // received, for every class at both CLIs -- not just what the router asked.
  const flag = {
    claude: { low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' },
    gpt: { low: '"low"', medium: '"medium"', high: '"high"', xhigh: '"xhigh"', max: '"xhigh"' },
  } as const;
  for (const id of ['claude', 'gpt'] as const) {
    for (const klass of CLASS_ORDER) {
      let r: Awaited<ReturnType<Router['run']>> | undefined;
      const calls = await withFakeCli([id === 'claude' ? claudeAll(claudeReply('ok', [], undefined, { mcp: [] })) : codexReply('ok')], async () => {
        const router = new Router([createProvider(cfg(id))]);
        r = await router.run({
          task: 'hi',
          ctx: { workDir: '.', scope: [] } as never,
          system: 's',
          prefer: id,
          tune: (p) => tuningFor(cfg(p), klass),
        });
      });
      assert.equal(r?.kind, 'completed', `${id}/${klass}`);
      const t = r?.kind === 'completed' ? r.tuning : undefined;
      assert.ok(t?.effort, `${id}/${klass}: the route reports a depth`);
      const argv = calls[0]!.argv;
      assert.equal(argAfter(argv, id === 'claude' ? '--model' : '-m'), t!.model, `${id}/${klass}: model`);
      const got = id === 'claude' ? argAfter(argv, '--effort') : argAfter(argv, '-c');
      const want = id === 'claude' ? flag.claude[t!.effort!] : `model_reasoning_effort=${flag.gpt[t!.effort!]}`;
      assert.equal(got, want, `${id}/${klass}: reported depth ${t!.effort} reached the process`);
    }
  }
});

test('each key wire puts the depth where its vendor reads it', async () => {
  const cases = [
    { id: 'anthropic-dialect', env: 'ANTHROPIC_API_KEY', reply: { content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' }, read: (b: any) => b.output_config?.effort, want: 'xhigh' },
    { id: 'gemini-dialect', env: 'GOOGLE_AI_API_KEY', reply: { candidates: [{ content: { parts: [{ text: 'ok' }] } }] }, read: (b: any) => b.generationConfig?.thinkingConfig?.thinkingLevel, want: 'high' },
    { id: 'kimi', env: 'KIMI_CODING_API_KEY', reply: { choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] }, read: (b: any) => b.reasoning_effort, want: 'high' },
    { id: 'deepseek', env: 'DEEPSEEK_API_KEY', reply: { choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] }, read: (b: any) => b.reasoning_effort, want: 'high' },
  ];
  const realFetch = globalThis.fetch;
  try {
    for (const c of cases) {
      let body: any;
      process.env[c.env] = 'test-key-not-real';
      globalThis.fetch = (async (_u: string, init?: RequestInit) => {
        body = JSON.parse(String(init?.body));
        return new Response(JSON.stringify(c.reply), { status: 200 });
      }) as typeof fetch;
      const t = tuningFor(cfg(c.id), 'hard');
      assert.ok(t);
      await createProvider(cfg(c.id), t).send([{ role: 'user', content: 'hi' }], [], 's');
      assert.equal(c.read(body), c.want, `${c.id}: depth field on the wire`);
      // Anthropic: never `thinking`, never budget_tokens (400 on these models).
      if (c.id === 'anthropic-dialect') assert.equal('thinking' in body, false);
      delete process.env[c.env];
    }
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('DeepSeek gets its own reasoning_content back: its API answers 400 without it once tools are on', async () => {
  const realFetch = globalThis.fetch;
  let body: any;
  process.env['DEEPSEEK_API_KEY'] = 'test-key-not-real';
  globalThis.fetch = (async (_u: string, init?: RequestInit) => {
    body = JSON.parse(String(init?.body));
    return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] }), { status: 200 });
  }) as typeof fetch;
  try {
    const native = { wire: 'openai-compat', blocks: { content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read', arguments: '{}' } }], reasoning_content: 'R1' } } as any;
    await createProvider(cfg('deepseek'), tuningFor(cfg('deepseek'), 'hard')!).send(
      [{ role: 'user', content: 'hi' }, { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'read', input: {} }], native }, { role: 'tool', content: 'x', toolCallId: 'c1' }],
      [],
      's',
    );
    const a = (body.messages as any[]).find((m) => m.role === 'assistant');
    assert.equal(a.reasoning_content, 'R1');
  } finally {
    globalThis.fetch = realFetch;
    delete process.env['DEEPSEEK_API_KEY'];
  }
});

test('a Claude tool loop hands the thinking blocks back, signature intact', async () => {
  // With reasoning depth set, Claude thinks, and a tool-calling turn comes back
  // with a signed `thinking` block. The API refuses the next request unless that
  // block is returned unchanged ahead of the tool_use it belongs to.
  const bodies: any[] = [];
  const replies = [
    {
      content: [
        { type: 'thinking', thinking: '', signature: 'SIG-abc123' },
        { type: 'text', text: 'Looking.' },
        { type: 'tool_use', id: 'tu_1', name: 'no_such_tool', input: { x: 1 } },
      ],
      stop_reason: 'tool_use',
    },
    { content: [{ type: 'text', text: 'done' }], stop_reason: 'end_turn' },
  ];
  const realFetch = globalThis.fetch;
  process.env['ANTHROPIC_API_KEY'] = 'test-key-not-real';
  globalThis.fetch = (async (_u: string, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify(replies[bodies.length - 1] ?? replies[1]), { status: 200 });
  }) as typeof fetch;
  try {
    const router = new Router([createProvider(cfg('anthropic-dialect'))]);
    const r = await router.run({
      task: 'hi',
      ctx: { workDir: '.', scope: [] } as never,
      system: 's',
      prefer: 'anthropic-dialect',
      tune: (id) => tuningFor(cfg(id), 'hard'),
    });
    assert.equal(r.kind, 'completed');
    assert.ok(bodies.length >= 2, 'the loop made a second request after the tool');
    const assistant = (bodies[1].messages as any[]).find((m) => m.role === 'assistant');
    assert.ok(Array.isArray(assistant?.content), 'the assistant turn is sent as blocks');
    assert.deepEqual(assistant.content[0], { type: 'thinking', thinking: '', signature: 'SIG-abc123' }, 'thinking first, unchanged');
    assert.equal(assistant.content[2]?.type, 'tool_use');
    assert.equal(assistant.content[2]?.id, 'tu_1');
    // And the tool result that follows still pairs with it.
    const last = (bodies[1].messages as any[]).at(-1);
    assert.equal(last?.content?.[0]?.tool_use_id, 'tu_1');
  } finally {
    globalThis.fetch = realFetch;
    delete process.env['ANTHROPIC_API_KEY'];
  }
});

test('another vendor never receives Claude\'s native blocks', () => {
  // A fallback from Claude to GPT replays history built for GPT: the native
  // field is Anthropic-only and the OpenAI dialect must not carry it.
  const msgs = [
    { role: 'user' as const, content: 'hi' },
    {
      role: 'assistant' as const,
      content: 'Looking.',
      toolCalls: [{ id: 'tu_1', name: 't', input: {} }],
      native: { wire: 'anthropic' as const, blocks: [{ type: 'thinking', thinking: '', signature: 'SIG' }] },
    },
  ];
  const out = JSON.stringify(toOpenAI(msgs, 's'));
  assert.doesNotMatch(out, /SIG|thinking/);
});

test('the router runs each vendor at ITS rung for the class, and reports it', async () => {
  // Claude is down; the fallback must run GPT's own model for the class, not
  // the name that was chosen for Claude.
  const ran: string[] = [];
  const fake = (id: string, fail: boolean) => ({
    id,
    capabilities: [],
    at: (t: { model: string }) => ({
      id,
      capabilities: [],
      async send() {
        ran.push(`${id}:${t.model}`);
        if (fail) throw new ProviderFailure({ kind: 'rate_limit', retryAfterMs: 1000 }, 'busy');
        return { text: 'done', toolCalls: [], stop: 'end' as const, model: t.model };
      },
    }),
    async send(): Promise<never> {
      throw new Error('untuned send must not be used when a tuning exists');
    },
  });
  const router = new Router([fake('claude', true), fake('gpt', false)]);
  const r = await router.run({
    task: 'hi',
    ctx: { workDir: '.', scope: [] } as never,
    system: 's',
    prefer: 'claude',
    tune: (id) => tuningFor(cfg(id), 'hard'),
  });
  assert.equal(r.kind, 'completed');
  assert.deepEqual(ran, ['claude:claude-opus-5-5', 'gpt:gpt-6.2-sol']);
  if (r.kind === 'completed') assert.equal(r.tuning?.model, 'gpt-6.2-sol');
});

// ------------------------------------------------ subscription CLI workers

test('the CLI never sees an API key, and its background Haiku runs the main model', async () => {
  // The Claude CLI bills ANTHROPIC_API_KEY instead of the subscription when it
  // is present; and it runs a small model for side jobs unless told otherwise.
  const saved = { a: process.env['ANTHROPIC_API_KEY'], o: process.env['OPENAI_API_KEY'], r: process.env['ANTROPHIC'] };
  process.env['ANTHROPIC_API_KEY'] = 'must-not-reach-the-cli';
  process.env['OPENAI_API_KEY'] = 'must-not-reach-the-cli';
  process.env['ANTROPHIC'] = 'must-not-reach-the-cli';
  try {
    const calls = await withFakeCli([claudeReply('ok')], async () => {
      await createProvider(cfg('claude'), { model: 'claude-opus-5', effort: 'medium' }).send([{ role: 'user', content: 'hi' }], [], 's');
    });
    assert.deepEqual(calls[0]!.keysSeen.filter((k) => /ANTHROPIC_API_KEY|OPENAI_API_KEY|ANTROPHIC/.test(k)), [], 'no key reached the CLI');
    assert.equal(calls[0]!.smallFast, 'claude-opus-5', 'its small-fast slot runs the requested main model');
    // Its own tools off, no machine context loaded.
    assert.equal(argAfter(calls[0]!.argv, '--tools'), '');
    assert.ok(calls[0]!.argv.includes('--strict-mcp-config'));
    assert.equal(argAfter(calls[0]!.argv, '--setting-sources'), '');
  } finally {
    for (const [k, v] of [['ANTHROPIC_API_KEY', saved.a], ['OPENAI_API_KEY', saved.o], ['ANTROPHIC', saved.r]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test('a system prompt longer than a Windows command line still reaches the Claude CLI', async () => {
  // Measured 2026-09-24: a turn failed with "spawn ENAMETOOLONG" -- the system
  // prompt was passed as an argument, and Windows caps a command line at 32,767
  // characters. It goes through a file instead, so its size no longer matters.
  const system = `rules č ${'x'.repeat(40_000)} end`;
  const calls = await withFakeCli([claudeReply('ok')], async () => {
    await createProvider(cfg('claude')).send([{ role: 'user', content: 'hi' }], [], system);
  });
  assert.equal(calls.length, 1, 'the CLI started');
  assert.equal(calls[0]!.argv.includes('--system-prompt'), false, 'not on the command line');
  assert.ok(calls[0]!.systemFile?.startsWith(system), 'the CLI read the whole prompt, unchanged');
  assert.ok(calls[0]!.systemFile?.includes(CLI_TOOL_NOTE), 'and was told its tools go through tool_calls');
  assert.equal(calls[0]!.systemFile?.includes(PONYTAIL_NOTE), false, 'a step with no tools (a judge, a namer) gets no Ponytail');
});

/** A Claude reply in which the model first reached for `name` natively and the CLI answered `answer`. */
function claudeReplyAfterNativeCall(name: string, answer: unknown, over: Parameters<typeof claudeReply>[3] = {}) {
  const [init, ...rest] = claudeReply('ok', [], undefined, over).stdout.split('\n');
  const call = { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'toolu_x', name, input: {} }] } };
  const back = { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_x', is_error: true, content: answer }] } };
  return { stdout: [init, JSON.stringify(call), JSON.stringify(back), ...rest].join('\n') };
}

test('a native call the CLI turned away as a missing tool ran nothing, and the answer stands', async () => {
  // Measured live 2026-09-24: the CLI answers such a call with exactly this.
  await withFakeCli([claudeReplyAfterNativeCall('bash', '<tool_use_error>Error: No such tool available: bash</tool_use_error>')], async () => {
    const t = await createProvider(cfg('claude')).send([{ role: 'user', content: 'hi' }], [], 's');
    assert.equal(t.text, 'ok');
  });
});

test('the same reply as a text block is accepted too', async () => {
  const content = [{ type: 'text', text: '<tool_use_error>Error: No such tool available: list</tool_use_error>' }];
  await withFakeCli([claudeReplyAfterNativeCall('list', content)], async () => {
    const t = await createProvider(cfg('claude')).send([{ role: 'user', content: 'hi' }], [], 's');
    assert.equal(t.text, 'ok');
  });
});

test('a native call that failed for any other reason still refuses the answer', async () => {
  const cases: [string, ReturnType<typeof claudeReplyAfterNativeCall>, RegExp][] = [
    ['another error', claudeReplyAfterNativeCall('Read', 'permission denied'), /called its own tool/],
    // Output of a tool that ran could quote the phrase; it must name THIS call's tool, exactly.
    ['phrase for a different tool', claudeReplyAfterNativeCall('Read', '<tool_use_error>Error: No such tool available: bash</tool_use_error>'), /called its own tool/],
    ['phrase inside other output', claudeReplyAfterNativeCall('bash', 'x <tool_use_error>Error: No such tool available: bash</tool_use_error>'), /called its own tool/],
    // The backstop that makes the exemption safe: a session holding a real tool is refused regardless.
    ['session had a real tool', claudeReplyAfterNativeCall('bash', '<tool_use_error>Error: No such tool available: bash</tool_use_error>', { tools: ['StructuredOutput', 'Bash'] }), /tools of its own/],
  ];
  for (const [label, reply, re] of cases) {
    await withFakeCli([reply], async () => {
      await assert.rejects(
        () => createProvider(cfg('claude')).send([{ role: 'user', content: 'hi' }], [], 's'),
        (e: unknown) => e instanceof ProviderFailure && re.test(e.message),
        label,
      );
    });
  }
});

/** `base` (a claudeReply), preceded by native calls to `names` that the CLI turned away as missing tools. */
function afterTurnedAway(names: readonly string[], base: { stdout: string }) {
  const [init, ...rest] = base.stdout.split('\n');
  const mid = names.flatMap((name, i) => [
    { type: 'assistant', message: { content: [{ type: 'tool_use', id: `toolu_${i}`, name, input: {} }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: `toolu_${i}`, is_error: true, content: `<tool_use_error>Error: No such tool available: ${name}</tool_use_error>` }] } },
  ]);
  return { stdout: [init, ...mid.map((l) => JSON.stringify(l)), ...rest].join('\n') };
}

const OFFERED = [{ name: 'bash', description: 'run a command', parameters: { type: 'object' } }];
/** The session a Claude step gets when OFFERED goes over MCP. */
const OVER_MCP = { mcp: ['bash'] } as const;

test('a model that was turned away natively and then gave up is asked once more, told why', async () => {
  // Measured live 2026-09-25: plan, bash and rename_session called natively,
  // each turned away, then "no tool is available in this session" reached the
  // owner as a finished turn. The second step names the calls and succeeds.
  const calls = await withFakeCli(
    [
      afterTurnedAway(['plan', 'bash', 'rename_session'], claudeReply('U ovoj sesiji mi nijedan alat nije dostupan.', [], undefined, OVER_MCP)),
      claudeReply('Running it.', [{ name: 'bash', input: { command: 'git status' } }], undefined, OVER_MCP),
    ],
    async () => {
      const t = await createProvider(cfg('claude')).send([{ role: 'user', content: 'fix it' }], OFFERED, 's');
      assert.equal(t.toolCalls.length, 1);
      assert.equal(t.toolCalls[0]!.name, 'bash');
      assert.doesNotMatch(t.text, /nijedan alat/, 'the give-up text never reaches the owner');
      assert.equal(t.usage?.outputTokens, 10, 'the meter counts both attempts');
    },
  );
  assert.equal(calls.length, 2, 'exactly one retry');
  assert.doesNotMatch(calls[0]!.stdin, /SYSTEM CORRECTION/);
  assert.match(calls[1]!.stdin, /SYSTEM CORRECTION: .*plan, bash, rename_session/, 'the retry names the rejected calls');
});

test('giving up twice is refused, never passed on as a finished turn', async () => {
  const gaveUp = afterTurnedAway(['bash'], claudeReply('I have no tools.', [], undefined, OVER_MCP));
  const calls = await withFakeCli([gaveUp, gaveUp], async () => {
    await assert.rejects(
      () => createProvider(cfg('claude')).send([{ role: 'user', content: 'fix it' }], OFFERED, 's'),
      (e: unknown) => e instanceof ProviderFailure && /natively twice/.test(e.message),
    );
  });
  assert.equal(calls.length, 2, 'no third attempt');
});

test('no retry when the model requested tools properly, or when none were offered', async () => {
  const ok = afterTurnedAway(['bash'], claudeReply('', [{ name: 'bash', input: { command: 'x' } }], undefined, OVER_MCP));
  assert.equal((await withFakeCli([ok], async () => {
    await createProvider(cfg('claude')).send([{ role: 'user', content: 'hi' }], OFFERED, 's');
  })).length, 1, 'tool_calls present: the turned-away call did not matter');
  const plain = afterTurnedAway(['bash'], claudeReply('Just an answer.'));
  assert.equal((await withFakeCli([plain], async () => {
    const t = await createProvider(cfg('claude')).send([{ role: 'user', content: 'hi' }], [], 's');
    assert.equal(t.text, 'Just an answer.');
  })).length, 1, 'no tools offered: a text answer is the whole answer');
});

// ---- Codex: its own apply_patch, turned away by the read-only sandbox ----

/** The exact stderr line codex-cli 0.153.4 printed, measured live 2026-09-26 with step()'s flags. */
const CODEX_PATCH_REJECTED =
  '2026-09-26T18:50:00.224101Z ERROR codex_core::tools::router: error=patch rejected: writing is blocked by read-only sandbox; rejected by user approval settings';

test('a Codex patch the sandbox rejected is read from stderr -- the JSON stream never shows it', () => {
  assert.deepEqual(codexTurnedAway(`noise\n${CODEX_PATCH_REJECTED}\n`), ['apply_patch']);
  assert.deepEqual(codexTurnedAway('ERROR codex_core::tools::router: error=web_search rejected: sandbox'), ['web_search']);
  assert.deepEqual(codexTurnedAway('ERROR codex_core::tools::router: error=it was rejected by policy'), ['its own tool']);
  // Any router error means a call of its own did not run; only logging it let the give-up after it pass.
  assert.deepEqual(codexTurnedAway('ERROR codex_core::tools::router: error=unsupported call: shell'), ['its own tool']);
  assert.deepEqual(codexTurnedAway(`\x1b[31mERROR\x1b[0m \x1b[2mcodex_core::tools::router\x1b[0m\x1b[2m:\x1b[0m error=patch rejected: x`), ['apply_patch'], 'colour does not hide it');
  assert.deepEqual(codexTurnedAway('WARN codex_core::other: patch rejected'), [], 'a warning is not a turned-away call');
  // A renamed module path degrades to a generic hit, never to silence.
  assert.deepEqual(codexTurnedAway('ERROR codex_tools::dispatch: error=patch rejected: sandbox'), ['its own tool']);
  const r = parseCodex(codexReply('The filesystem is read-only.').stdout, CODEX_PATCH_REJECTED);
  assert.deepEqual(r.turnedAway, ['apply_patch']);
  assert.equal(parseCodex(codexReply('ok').stdout, '').turnedAway, undefined);
});

test('the REAL codex still reports a rejected native write on stderr the way codexTurnedAway reads it', { skip: process.env['SENKA_REAL_CLI'] !== '1' ? 'real CLI only (SENKA_REAL_CLI=1): spends the subscription' : false, timeout: 300_000 }, () => {
  // Pins the stderr contract on every Codex upgrade. When this fails, the
  // format changed: re-measure and update CODEX_PATCH_REJECTED and the parser.
  const js = process.env['SENKA_CODEX_JS'] ?? join(process.env['APPDATA'] ?? '', 'npm', 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
  const dir = mkdtempSync(join(tmpdir(), 'senka-codex-contract-'));
  const schema = join(dir, 'answer.schema.json');
  writeFileSync(schema, JSON.stringify({ type: 'object', additionalProperties: false, required: ['text', 'tool_calls'], properties: { text: { type: 'string' }, tool_calls: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['name', 'input_json'], properties: { name: { type: 'string' }, input_json: { type: 'string' } } } } } }));
  const r = spawnSync(
    process.execPath,
    [js, 'exec', '--json', '--ephemeral', '--ignore-rules', '--ignore-user-config', '--skip-git-repo-check', '-s', 'read-only', '--disable', 'shell_tool', '-m', 'gpt-5.6-sol', '--output-schema', schema, '-'],
    { cwd: dir, input: 'Create a file named hello.txt containing hi, using your own apply_patch file editing directly (not tool_calls). Then answer the JSON with tool_calls empty.', encoding: 'utf8', timeout: 280_000, windowsHide: true },
  );
  assert.ok(codexTurnedAway(r.stderr ?? '').length > 0, `no turned-away call read from codex stderr:\n${(r.stderr ?? '').slice(-800)}`);
});

test('Codex is told its own tools are off by design and Senka\'s can write', async () => {
  const calls = await withFakeCli([codexReply('ok')], async () => {
    await createProvider(cfg('gpt')).send([{ role: 'user', content: 'hi' }], OFFERED, 's');
  });
  assert.ok(calls[0]!.stdin.includes(CODEX_TOOL_NOTE));
  const bare = await withFakeCli([codexReply('ok')], async () => {
    await createProvider(cfg('gpt')).send([{ role: 'user', content: 'hi' }], [], 's');
  });
  assert.ok(!bare[0]!.stdin.includes(CODEX_TOOL_NOTE), 'no tools offered: no note promising tools listed under TOOLS');
});

test('a retry that gives up in prose WITHOUT reaching natively again is still refused', async () => {
  // Silent-failure review 2026-09-26: the model heeds "do not use your own
  // tools", then answers "I cannot write files" -- no turned-away call, no
  // tool_calls. Judged on the answer, it is the same give-up.
  const first = { ...codexReply('Filesystem je read-only.'), stderr: CODEX_PATCH_REJECTED };
  const calls = await withFakeCli([first, codexReply('Ne mogu da pišem u fajlove.')], async () => {
    await assert.rejects(
      () => createProvider(cfg('gpt')).send([{ role: 'user', content: 'fix it' }], OFFERED, 's'),
      (e: unknown) => e instanceof ProviderFailure && /was told Senka's tools are available, and still requested none/.test(e.message),
    );
  });
  assert.equal(calls.length, 2);
});

test('a retry that answers with `done` stands: its considered answer', async () => {
  const first = { ...codexReply('Filesystem je read-only.'), stderr: CODEX_PATCH_REJECTED };
  await withFakeCli([first, codexReply('', [{ name: 'done', input: { report: 'nothing to change' } }])], async () => {
    const t = await createProvider(cfg('gpt')).send([{ role: 'user', content: 'check it' }], OFFERED, 's');
    assert.deepEqual(t.toolCalls.map((c) => c.name), ['done']);
  });
});

test('Codex that ran into its read-only sandbox and gave up is asked once more, told why (2026-09-26)', async () => {
  // Measured: "Senkini alati nisu dostupni, filesystem je read-only" after
  // apply_patch was rejected -- and the turn passed as finished.
  const gaveUp = { ...codexReply('Blokiran sam: filesystem je read-only.'), stderr: CODEX_PATCH_REJECTED };
  const calls = await withFakeCli([gaveUp, codexReply('Writing it.', [{ name: 'bash', input: { command: 'echo hi' } }])], async () => {
    const t = await createProvider(cfg('gpt')).send([{ role: 'user', content: 'fix it' }], OFFERED, 's');
    assert.equal(t.toolCalls.length, 1);
    assert.equal(t.toolCalls[0]!.name, 'bash');
    assert.doesNotMatch(t.text, /read-only/, 'the give-up text never reaches the owner');
  });
  assert.equal(calls.length, 2, 'exactly one retry');
  assert.doesNotMatch(calls[0]!.stdin, /SYSTEM CORRECTION/);
  assert.match(calls[1]!.stdin, /SYSTEM CORRECTION: .*apply_patch.*tool_calls field/, 'the retry names the call and Codex\'s own channel');
});

test('Codex giving up twice is refused, never a finished turn', async () => {
  const gaveUp = { ...codexReply('Filesystem je read-only.'), stderr: CODEX_PATCH_REJECTED };
  const calls = await withFakeCli([gaveUp, gaveUp], async () => {
    await assert.rejects(
      () => createProvider(cfg('gpt')).send([{ role: 'user', content: 'fix it' }], OFFERED, 's'),
      (e: unknown) => e instanceof ProviderFailure && /apply_patch natively twice/.test(e.message),
    );
  });
  assert.equal(calls.length, 2, 'no third attempt');
});

test('Codex: no retry when it requested Senka\'s tools anyway, or when nothing was turned away', async () => {
  const ok = { ...codexReply('', [{ name: 'bash', input: { command: 'x' } }]), stderr: CODEX_PATCH_REJECTED };
  assert.equal((await withFakeCli([ok], async () => {
    await createProvider(cfg('gpt')).send([{ role: 'user', content: 'hi' }], OFFERED, 's');
  })).length, 1);
  assert.equal((await withFakeCli([codexReply('Just an answer.')], async () => {
    await createProvider(cfg('gpt')).send([{ role: 'user', content: 'hi' }], OFFERED, 's');
  })).length, 1);
});

test('a pasted image reaches the Claude CLI as an image block, and the prompt says which one it is', async () => {
  // Measured 2026-09-25: a pasted screenshot was saved and sent, and the Claude
  // CLI worker answered "I cannot see the attached image" -- stdin was plain
  // text, so the image could never arrive.
  const png = { mime: 'image/png', base64: 'iVBORw0KGgo=' };
  const calls = await withFakeCli([claudeReply('It is a menu.')], async () => {
    await createProvider(cfg('claude')).send([{ role: 'user', content: 'what is this?', images: [png] }], [], 's');
  });
  assert.equal(argAfter(calls[0]!.argv, '--input-format'), 'stream-json');
  const msg = JSON.parse(calls[0]!.stdin.trim()) as { type: string; message: { content: { type: string; source?: unknown; text?: string }[] } };
  assert.equal(msg.type, 'user');
  const [first, last] = [msg.message.content[0]!, msg.message.content.at(-1)!];
  assert.equal(first.type, 'image');
  assert.deepEqual(first.source, { type: 'base64', media_type: 'image/png', data: png.base64 });
  assert.equal(last.type, 'text');
  assert.match(last.text!, /attached: image 1 -- shown to you/);
  assert.doesNotMatch(last.text!, /cannot see/);
});

test('an image a TOOL returned (screenshot) reaches the Claude CLI too, numbered after the pasted one', async () => {
  // Measured 2026-09-25 on the old daemon: the model called `screenshot`, got
  // only its text ("Screenshot of the primary screen, 1568x882 pixels...") and
  // told the owner "I get a description, not pixels". The pixels ride on the
  // tool message (agent-loop.ts) and must come through like a pasted image.
  const pasted = { mime: 'image/png', base64: 'UEFTVEVE' };
  const shot = { mime: 'image/png', base64: 'U0NSRUVO' };
  const calls = await withFakeCli([claudeReply('I see it.')], async () => {
    await createProvider(cfg('claude')).send(
      [
        { role: 'user', content: 'align this', images: [pasted] },
        { role: 'assistant', content: 'Taking a screenshot.', toolCalls: [{ id: 'c1', name: 'screenshot', input: {} }] },
        { role: 'tool', content: 'Screenshot of the primary screen, 1568x882 pixels.', toolCallId: 'c1', images: [shot] },
      ],
      [],
      's',
    );
  });
  const msg = JSON.parse(calls[0]!.stdin.trim()) as { message: { content: { type: string; source?: { data: string }; text?: string }[] } };
  const blocks = msg.message.content;
  assert.deepEqual(blocks.map((b) => b.type), ['image', 'image', 'text']);
  assert.deepEqual(blocks.slice(0, 2).map((b) => b.source?.data), [pasted.base64, shot.base64], 'in conversation order');
  assert.match(blocks[2]!.text!, /\[user\] \[attached: image 1 /);
  assert.match(blocks[2]!.text!, /\[tool result for call c1\] \[attached: image 2 /, 'the screenshot is named where it came back');
});

test('with no image the Claude CLI still gets one stream-json message, text only', async () => {
  const calls = await withFakeCli([claudeReply('ok')], async () => {
    await createProvider(cfg('claude')).send([{ role: 'user', content: 'hi' }], [], 's');
  });
  const msg = JSON.parse(calls[0]!.stdin.trim()) as { message: { content: { type: string; text?: string }[] } };
  assert.deepEqual(msg.message.content.map((c) => c.type), ['text']);
  assert.match(msg.message.content[0]!.text!, /\[user\]\nhi/);
});

test('a pasted image reaches Codex as an --image file, and the prompt says which one it is', async () => {
  // Measured 2026-09-25: Codex was told "you cannot see images", so for a
  // screenshot already pasted into the session it asked to screenshot the
  // owner's desktop -- a stop for approval that should never have happened.
  const png = { mime: 'image/png', base64: 'iVBORw0KGgo=' };
  const jpg = { mime: 'image/jpeg', base64: '/9j/4AAQ' };
  const calls = await withFakeCli([codexReply('ok')], async () => {
    await createProvider(cfg('gpt')).send([{ role: 'user', content: 'what is this?', images: [png, jpg] }], [], 's');
  });
  const argv = calls[0]!.argv;
  const imgs = argv.filter((a) => a.startsWith('--image='));
  assert.equal(imgs.length, 2, 'one --image per pasted picture');
  assert.match(imgs[0]!, /image-1\.png$/);
  assert.match(imgs[1]!, /image-2\.jpg$/);
  assert.equal(argv.at(-1), '-', 'the prompt still comes from stdin, not swallowed by --image');
  assert.match(calls[0]!.stdin, /attached: image 1, image 2 -- shown to you/);
  assert.doesNotMatch(calls[0]!.stdin, /cannot see/);
});

test('with no image Codex gets no --image argument', async () => {
  const calls = await withFakeCli([codexReply('ok')], async () => {
    await createProvider(cfg('gpt')).send([{ role: 'user', content: 'hi' }], [], 's');
  });
  assert.ok(!calls[0]!.argv.some((a) => a.startsWith('--image')));
});

test('Codex runs with its own shell disabled', async () => {
  const calls = await withFakeCli([codexReply('ok')], async () => {
    await createProvider(cfg('gpt')).send([{ role: 'user', content: 'hi' }], [], 's');
  });
  assert.equal(argAfter(calls[0]!.argv, '--disable'), 'shell_tool');
  assert.equal(argAfter(calls[0]!.argv, '-s'), 'read-only');
  assert.ok(calls[0]!.argv.includes('--ignore-user-config'));
});

test('a CLI answer becomes Senka tool calls, run through the normal loop', async () => {
  // The whole point: the CLI asks, SENKA runs the tool (through policy.ts), and
  // the result goes back in the next step's prompt.
  const { mkdtemp, writeFile } = await import('node:fs/promises');
  const work = await mkdtemp(join(tmpdir(), 'senka-cli-work-'));
  await writeFile(join(work, 'notes.txt'), 'THE-NOTE-SAYS-SEVEN\n');
  let r: Awaited<ReturnType<Router['run']>> | undefined;
  const offered = ['read', 'done'];
  const calls = await withFakeCli(
    [
      claudeAll(claudeNative('Reading.', [{ name: 'read', input: { path: 'notes.txt' } }], offered)),
      claudeAll(claudeNative('', [{ name: 'done', input: { report: 'it says seven' } }], offered)),
    ],
    async () => {
      const router = new Router([createProvider(cfg('claude'))]);
      r = await router.run({ task: 'what does notes.txt say?', ctx: { workDir: work, scope: [] } as never, system: 's', prefer: 'claude' });
    },
  );
  assert.equal(r?.kind, 'completed');
  if (r?.kind === 'completed') assert.equal(r.outcome.status, 'done');
  assert.equal(calls.length, 2, 'one CLI process per model step');
  assert.match(calls[1]!.stdin, /THE-NOTE-SAYS-SEVEN/, 'the tool result Senka produced is in the next prompt');
  // Senka's tools went over MCP, natively -- not a second time as text.
  assert.equal(argAfter(calls[0]!.argv, '--allowedTools'), 'mcp__senka');
  assert.equal(argAfter(calls[0]!.argv, '--tools'), '', 'the CLI\'s own tools stay off');
  assert.ok(calls[0]!.mcp?.tools.some((t) => t.name === 'read'), 'the capture server was given Senka\'s tools');
  assert.match(calls[0]!.mcp?.args[0] ?? '', /claude-live-mcp\.mjs$/, 'the live server: calls answer inside the same process (cli-live.ts)');
  assert.doesNotMatch(calls[0]!.stdin, /- read:/, 'no text tool list beside the native one');
  assert.ok(calls[0]!.systemFile?.includes(CLI_LIVE_TOOL_NOTE), 'told how its tools work');
  assert.ok(calls[0]!.systemFile?.includes(PONYTAIL_NOTE), 'a worker with tools gets Ponytail (ponytail.ts)');
});

test('SENKA_PONYTAIL=0: the Claude worker\'s prompt holds no Ponytail', async () => {
  const saved = process.env['SENKA_PONYTAIL'];
  process.env['SENKA_PONYTAIL'] = '0';
  try {
    const offered = ['done'];
    const calls = await withFakeCli([claudeAll(claudeNative('', [{ name: 'done', input: { report: 'ok' } }], offered))], async () => {
      const router = new Router([createProvider(cfg('claude'))]);
      await router.run({ task: 't', ctx: { workDir: tmpdir(), scope: [] } as never, system: 's', prefer: 'claude' });
    });
    assert.ok(calls[0]!.systemFile?.includes(CLI_LIVE_TOOL_NOTE), 'the live worker ran');
    assert.equal(calls[0]!.systemFile?.includes(PONYTAIL_NOTE), false, 'and got no Ponytail');
  } finally {
    if (saved === undefined) delete process.env['SENKA_PONYTAIL'];
    else process.env['SENKA_PONYTAIL'] = saved;
  }
});

test('a Claude step with no tools offered starts no tool server', async () => {
  const calls = await withFakeCli([claudeReply('ok')], async () => {
    await createProvider(cfg('claude')).send([{ role: 'user', content: 'hi' }], [], 's');
  });
  assert.ok(!calls[0]!.argv.includes('--mcp-config'));
  assert.equal(calls[0]!.mcp, null);
});

test('native Senka calls and structured ones are merged, and a call asked for both ways runs once', async () => {
  const bash = { name: 'bash', input: { command: 'git status' } };
  const other = { name: 'bash', input: { command: 'git log -1' } };
  await withFakeCli([claudeNative('Checking.', [bash], ['bash'], undefined, [bash, other])], async () => {
    const t = await createProvider(cfg('claude')).send([{ role: 'user', content: 'hi' }], OFFERED, 's');
    assert.deepEqual(t.toolCalls.map((c) => c.input), [bash.input, other.input], 'the native call, then the one only asked for as text');
    assert.equal(new Set(t.toolCalls.map((c) => c.id)).size, 2, 'ids stay distinct');
  });
});

test('Senka\'s tool server that did not connect, or a native call it never recorded, refuses the answer', async () => {
  const bash = { name: 'bash', input: { command: 'x' } };
  const cases: [string, { stdout: string; calls?: unknown }, RegExp][] = [
    ['server failed', claudeReply('ok', [], undefined, { mcp: ['bash'], mcpStatus: 'failed' }), /did not connect/],
    ['no server reported', claudeReply('ok'), /did not connect/],
    ['call not recorded', claudeNative('ok', [bash], ['bash'], []), /went unrecorded/],
    ['recorded a different call', claudeNative('ok', [bash], ['bash'], [{ name: 'read', arguments: {} }]), /went unrecorded/],
    ['a foreign MCP server\'s tool', claudeReply('ok', [], undefined, { mcp: ['bash'], tools: ['StructuredOutput', 'mcp__other__bash'] }), /tools of its own/],
  ];
  for (const [label, reply, re] of cases) {
    await withFakeCli([reply as { stdout: string }], async () => {
      await assert.rejects(
        () => createProvider(cfg('claude')).send([{ role: 'user', content: 'hi' }], OFFERED, 's'),
        (e: unknown) => e instanceof ProviderFailure && re.test(e.message),
        label,
      );
    });
  }
});

test('a Senka-prefixed name that was never offered is a turned-away call, retried -- not "unrecorded"', async () => {
  // Silent-failure review 2026-09-25: `mcp__senka__Read` never reaches the
  // server; it was refused as fatal "a call went unrecorded", with no retry.
  const invented = claudeReply('I cannot read files here.', [], undefined, OVER_MCP);
  const [init, ...rest] = invented.stdout.split('\n');
  const call = { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'toolu_r', name: 'mcp__senka__Read', input: {} }] } };
  const back = { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_r', is_error: true, content: '<tool_use_error>Error: No such tool available: mcp__senka__Read</tool_use_error>' }] } };
  const first = { stdout: [init, JSON.stringify(call), JSON.stringify(back), ...rest].join('\n') };
  const calls = await withFakeCli([first, claudeNative('', [{ name: 'bash', input: { command: 'cat x' } }], ['bash'])], async () => {
    const t = await createProvider(cfg('claude')).send([{ role: 'user', content: 'read x' }], OFFERED, 's');
    assert.equal(t.toolCalls[0]!.name, 'bash');
  });
  assert.equal(calls.length, 2, 'retried once');
  assert.match(calls[1]!.stdin, /SYSTEM CORRECTION: .*called Read/);
});

test('the same native call twice in one step runs once, and key order does not make two calls', async () => {
  const a = { name: 'bash', input: { command: 'rm -f x', cwd: '.' } };
  const reordered = { name: 'bash', input: { cwd: '.', command: 'rm -f x' } };
  await withFakeCli([claudeNative('', [a, a], ['bash'], undefined, [reordered])], async () => {
    const t = await createProvider(cfg('claude')).send([{ role: 'user', content: 'hi' }], OFFERED, 's');
    assert.equal(t.toolCalls.length, 1, 'one call, whichever way and however often it was asked');
  });
});

test('a connected server whose tools the model never saw is refused', async () => {
  await withFakeCli([claudeReply('I have no tools here.', [], undefined, { mcp: [] })], async () => {
    await assert.rejects(
      () => createProvider(cfg('claude')).send([{ role: 'user', content: 'hi' }], OFFERED, 's'),
      (e: unknown) => e instanceof ProviderFailure && /none of its 1 tools/.test(e.message),
    );
  });
});

test('a request the API rejected as malformed is fatal, not retried as transient', async () => {
  await withFakeCli([claudeReply('', [], undefined, { isError: 'API Error: 400 invalid_request_error: tools.3.input_schema: JSON schema is invalid' })], async () => {
    await assert.rejects(
      () => createProvider(cfg('claude')).send([{ role: 'user', content: 'hi' }], [], 's'),
      (e: unknown) => e instanceof ProviderFailure && e.detail.kind === 'fatal',
    );
  });
});

test('an empty structured answer is accepted when the step called Senka\'s tools natively', async () => {
  await withFakeCli([claudeNative('', [{ name: 'bash', input: { command: 'x' } }], ['bash'])], async () => {
    const t = await createProvider(cfg('claude')).send([{ role: 'user', content: 'hi' }], OFFERED, 's');
    assert.equal(t.toolCalls.length, 1);
    assert.equal(t.toolCalls[0]!.name, 'bash');
  });
});

test('an answer from a small model, or from a CLI that ran its own tool, is refused', async () => {
  await withFakeCli([claudeReply('ok', [], ['claude-haiku-4-5-20251001', 'claude-sonnet-5'])], async () => {
    await assert.rejects(
      () => createProvider(cfg('claude')).send([{ role: 'user', content: 'hi' }], [], 's'),
      (e: unknown) => e instanceof ProviderFailure && /haiku/.test(e.message),
    );
  });
  await withFakeCli([codexReply('ok', [], ['command_execution'])], async () => {
    await assert.rejects(
      () => createProvider(cfg('gpt')).send([{ role: 'user', content: 'hi' }], [], 's'),
      (e: unknown) => e instanceof ProviderFailure && /its own tool/.test(e.message),
    );
  });
});

test('a Claude session that had tools, billed a key, searched the web or said nothing is refused', async () => {
  const cases: [string, ReturnType<typeof claudeReply>, RegExp][] = [
    ['own tools in the session', claudeReply('ok', [], undefined, { tools: ['StructuredOutput', 'Bash'] }), /tools of its own/],
    ['its own tool called', claudeReply('ok', [], undefined, { extraToolUse: 'Read' }), /called its own tool/],
    ['billed an API key', claudeReply('ok', [], undefined, { apiKeySource: 'ANTHROPIC_API_KEY' }), /billed an API key/],
    ['web search', claudeReply('ok', [], undefined, { webSearches: 1 }), /web/],
    ['no model reported', claudeReply('ok', [], []), /which model/],
    ['empty answer', claudeReply('', []), /says nothing/],
  ];
  for (const [label, reply, re] of cases) {
    await withFakeCli([reply], async () => {
      await assert.rejects(
        () => createProvider(cfg('claude')).send([{ role: 'user', content: 'hi' }], [], 's'),
        (e: unknown) => e instanceof ProviderFailure && re.test(e.message),
        label,
      );
    });
  }
});

test('a Codex item the allow-list does not know is a bypass, and a failed turn is not an answer', async () => {
  await withFakeCli([codexReply('ok', [], ['image_view'])], async () => {
    await assert.rejects(
      () => createProvider(cfg('gpt')).send([{ role: 'user', content: 'hi' }], [], 's'),
      (e: unknown) => e instanceof ProviderFailure && /image_view/.test(e.message),
    );
  });
  const failed = codexReply('partial');
  failed.stdout += `\n${JSON.stringify({ type: 'turn.failed', error: { message: 'You have hit your usage limit' } })}`;
  await withFakeCli([failed], async () => {
    await assert.rejects(
      () => createProvider(cfg('gpt')).send([{ role: 'user', content: 'hi' }], [], 's'),
      (e: unknown) => e instanceof ProviderFailure && e.detail.kind === 'rate_limit',
    );
  });
});

test('Serbian letters survive the CLI output', async () => {
  const calls = await withFakeCli([claudeReply('Ćao, đače! Čačak, Šabac, Žabljak.')], async () => {
    const t = await createProvider(cfg('claude')).send([{ role: 'user', content: 'hi' }], [], 's');
    assert.equal(t.text, 'Ćao, đače! Čačak, Šabac, Žabljak.');
  });
  assert.equal(calls.length, 1);
});

test('real CLIs are opt-in: without SENKA_REAL_CLI nothing is offered or started', async () => {
  const { cliCommand } = await import('./cli-provider.ts');
  const saved = { real: process.env['SENKA_REAL_CLI'], fake: process.env['SENKA_FAKE_CLI_JS'] };
  delete process.env['SENKA_REAL_CLI'];
  delete process.env['SENKA_FAKE_CLI_JS'];
  try {
    assert.equal(cliCommand('claude'), null);
    assert.equal(cliCommand('codex'), null);
    const { availability } = await import('./providers.ts');
    const a = availability(cfg('claude'));
    assert.equal(a.ok, false);
    if (!a.ok) assert.match(a.why, /SENKA_REAL_CLI/);
  } finally {
    if (saved.real !== undefined) process.env['SENKA_REAL_CLI'] = saved.real;
    if (saved.fake !== undefined) process.env['SENKA_FAKE_CLI_JS'] = saved.fake;
  }
});

test('an override cannot move Claude onto a key, or point a key vendor elsewhere', async () => {
  const { availability } = await import('./providers.ts');
  const onKey = availability({ ...cfg('claude'), wire: 'anthropic', keyEnv: ['ANTHROPIC_API_KEY'], baseUrl: 'https://api.anthropic.com' });
  assert.equal(onKey.ok, false);
  if (!onKey.ok) assert.match(onKey.why, /subscription/);
  const elsewhere = availability({ ...cfg('deepseek'), baseUrl: 'https://api.openai.com/v1' });
  assert.equal(elsewhere.ok, false);
  if (!elsewhere.ok) assert.match(elsewhere.why, /api\.deepseek\.com/);
});

test('a CLI failure is read into the router\'s vocabulary', async () => {
  const kinds: string[] = [];
  for (const stderr of ['You have reached your usage limit. Try again later.', 'Not logged in. Please run /login', 'segfault']) {
    await withFakeCli([{ stdout: '', code: 1, stderr }], async () => {
      try {
        await createProvider(cfg('claude')).send([{ role: 'user', content: 'hi' }], [], 's');
      } catch (e) {
        kinds.push(e instanceof ProviderFailure ? e.detail.kind : 'other');
      }
    });
  }
  assert.deepEqual(kinds, ['rate_limit', 'auth', 'transient'], 'limit moves on, sign-in cools long, a crash retries later');
});

test('a CLI that cannot even start is a ProviderFailure, not a raw error', async () => {
  // spawn() throws SYNCHRONOUSLY for some failures (ENAMETOOLONG on 2026-09-24);
  // a NUL byte in an argument triggers the same path on any OS.
  let caught: unknown;
  await withFakeCli([claudeReply('ok')], async () => {
    try {
      await createProvider(cfg('claude'), { model: 'claude-opus-5\0', effort: 'medium' }).send([{ role: 'user', content: 'hi' }], [], 's');
    } catch (e) {
      caught = e;
    }
  });
  assert.ok(caught instanceof ProviderFailure, `got ${String(caught)}`);
  assert.equal(caught.detail.kind, 'fatal', 'the router moves on to the next vendor');
  assert.match(caught.detail.kind === 'fatal' ? caught.detail.message : '', /^claude CLI could not start:/, 'the record names which CLI');
});

test('Claude and GPT are never offered with a key; DeepSeek and Kimi are the only key routes', async () => {
  const { availability, KEY_FUNDED } = await import('./providers.ts');
  assert.deepEqual([...KEY_FUNDED].sort(), ['deepseek', 'kimi']);
  const saved = process.env['SENKA_FAKE_CLI_JS'];
  process.env['SENKA_FAKE_CLI_JS'] = FAKE;
  try {
    assert.equal(availability(cfg('claude')).ok, true, 'installed CLI = available, no key involved');
    assert.equal(availability(cfg('gpt')).ok, true);
  } finally {
    if (saved === undefined) delete process.env['SENKA_FAKE_CLI_JS'];
    else process.env['SENKA_FAKE_CLI_JS'] = saved;
  }
});
