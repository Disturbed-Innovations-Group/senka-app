/**
 * Listing what each vendor offers, for the tier pickers.
 *
 * The fixtures are copied from REAL output captured 2026-10-01 on this machine
 * (trimmed to the fields read), not shapes written to make a parser pass:
 * `codex debug models`, `agy models`, and the Kimi `/models` answer. DeepSeek's
 * is the shape its API reference documents (api-docs.deepseek.com, List Models).
 */

import { strict as assert } from 'node:assert';
import { describe, it, test } from 'node:test';

import { KNOWN_PROVIDERS, isSmallModel, type ProviderConfig } from './providers.ts';
import { emptyWatch, findNewModels, freshFor, listModels, newerClaudeIds, parseAgyModels, parseCodexModels, parseOpenAiModels } from './models.ts';

const byId = (id: string): ProviderConfig => KNOWN_PROVIDERS.find((p) => p.id === id)!;

const CODEX = JSON.stringify({
  models: [
    { slug: 'gpt-6-astra', visibility: 'list' },
    { slug: 'gpt-reserve', visibility: 'hide' },
    { slug: 'gpt-5.6-sol', visibility: 'list' },
    { slug: 'gpt-5.6-terra', visibility: 'list' },
    { slug: 'gpt-5.6-luna', visibility: 'list' },
    { slug: 'gpt-5.5', visibility: 'list' },
    { slug: 'codex-auto-review', visibility: 'hide' },
  ],
});

const AGY = [
  'gemini-3.8-flash-high\tGemini 3.8 Flash (High)',
  'gemini-3.8-flash-low\tGemini 3.8 Flash (Low)',
  'gemini-3.1-pro-high\tGemini 3.1 Pro (High)',
  'gemini-3.1-pro-low\tGemini 3.1 Pro (Low)',
  'claude-opus-4-6-thinking\tClaude Opus 4.6 (Thinking)',
  'gpt-oss-120b-medium\tGPT-OSS 120B (Medium)',
  '',
].join('\r\n');

const DEEPSEEK = {
  object: 'list',
  data: [
    { id: 'deepseek-flash', object: 'model', owned_by: 'deepseek' },
    { id: 'deepseek-v4-pro', object: 'model', owned_by: 'deepseek' },
  ],
};

const KIMI = {
  object: 'list',
  data: [
    { id: 'kimi-for-coding' },
    { id: 'kimi-for-coding-highspeed' },
    { id: 'k3' },
    { id: 'k3-256k' },
    { id: 'k3.1-pro' },
    { id: 'k3.1-pro-highspeed' },
  ],
};

describe('parsers', () => {
  it('codex: hidden ids are skipped', () => {
    assert.deepEqual(parseCodexModels(CODEX), ['gpt-6-astra', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna', 'gpt-5.5']);
  });

  it('agy: first column of each tab line', () => {
    assert.deepEqual(parseAgyModels(`Fetching available models...\r\n${AGY}`), [
      'gemini-3.8-flash-high',
      'gemini-3.8-flash-low',
      'gemini-3.1-pro-high',
      'gemini-3.1-pro-low',
      'claude-opus-4-6-thinking',
      'gpt-oss-120b-medium',
    ]);
  });

  it('deepseek: the ids, in the vendor order', () => {
    assert.deepEqual(parseOpenAiModels(DEEPSEEK), ['deepseek-flash', 'deepseek-v4-pro']);
  });

  it('kimi: items with no task_type are kept', () => {
    assert.deepEqual(parseOpenAiModels(KIMI), [
      'kimi-for-coding',
      'kimi-for-coding-highspeed',
      'k3',
      'k3-256k',
      'k3.1-pro',
      'k3.1-pro-highspeed',
    ]);
  });
});

const ran = (stdout: string, code: number | null = 0, extra: Partial<{ timedOut: boolean; error: string }> = {}) =>
  async () => ({ stdout, stderr: '', code, timedOut: false, ...extra });

const REAL = { SENKA_REAL_CLI: '1', APPDATA: 'C:\\x', LOCALAPPDATA: 'C:\\y' };

describe('listModels', () => {
  it('codex live: small models are removed, the ladder ids are kept', async () => {
    const r = await listModels(byId('gpt'), { run: ran(CODEX), env: REAL });
    assert.equal(r.source, 'live');
    assert.ok(r.models.includes('gpt-5.6-terra'));
    assert.ok(!r.models.includes('gpt-reserve'));
  });

  it('agy live: nothing the vendor offers is hidden -- small ids come back as refused, not dropped', async () => {
    const r = await listModels(byId('gemini'), { run: ran(AGY), env: REAL });
    assert.equal(r.source, 'live');
    assert.ok(r.models.includes('gemini-3.8-flash-high'));
    // The ladder ids are selectable even where this older fixture lacks them.
    for (const id of ['gemini-4-neon-medium', 'gemini-4-carbon-high']) assert.ok(r.models.includes(id), id);
    const offered = parseAgyModels(AGY);
    for (const id of offered) assert.ok(r.models.includes(id) || r.refused.includes(id), `${id} is shown`);
    assert.equal(r.count, new Set(offered).size, 'the count is the vendor\'s whole list');
    for (const id of r.refused) assert.equal(isSmallModel(id), true, id);
  });

  it('the real agy list of 2026-10-02 hides nothing and refuses nothing', async () => {
    const real = [
      'gemini-3.8-flash-high', 'gemini-3.8-flash-medium', 'gemini-3.8-flash-low',
      'gemini-3.7-flash-high', 'gemini-3.7-flash-medium', 'gemini-3.7-flash-low',
      'gemini-3.6-flash-high', 'gemini-3.6-flash-medium', 'gemini-3.6-flash-low',
      'gemini-3.1-pro-high', 'gemini-3.1-pro-low',
      'claude-sonnet-4-6', 'claude-opus-4-6-thinking', 'gpt-oss-120b-medium',
    ];
    const r = await listModels(byId('gemini'), { run: ran(real.map((id) => `${id}\t${id}`).join('\n')), env: REAL });
    assert.equal(r.count, 14);
    assert.deepEqual(r.refused, []);
    for (const id of real) assert.ok(r.models.includes(id), id);
  });

  it('the real agy list of 2026-10-16 (3.8 Flash and 4 Argon only) hides nothing and refuses nothing', async () => {
    const real = [
      'gemini-4-argon-medium', 'gemini-4-argon-high', 'gemini-4-argon-low',
      'gemini-4-neon-medium', 'gemini-4-carbon-high',
      'gemini-3.8-flash-high', 'gemini-3.8-flash-medium', 'gemini-3.8-flash-low',
      'claude-opus-5-5-low', 'claude-opus-5-5-medium', 'claude-opus-5-5-high',
      'claude-sonnet-5-5-low', 'claude-sonnet-5-5-medium', 'claude-sonnet-5-5-high',
      'gpt-oss-120b-medium',
    ];
    const r = await listModels(byId('gemini'), { run: ran(`Fetching available models...\r\n${real.map((id) => `${id}\t${id}`).join('\r\n')}`), env: REAL });
    assert.equal(r.count, 15);
    assert.deepEqual(r.refused, []);
    for (const id of real) assert.ok(r.models.includes(id), id);
    for (const id of Object.values(byId('gemini').tiers ?? {})) assert.ok(real.includes(id!), `the ladder runs on what agy offers: ${id}`);
  });

  it('a timeout falls back to the current ladder and says so, never an empty list', async () => {
    const r = await listModels(byId('gpt'), { run: ran('', null, { timedOut: true }), env: REAL });
    assert.equal(r.source, 'builtin');
    assert.match(r.error ?? '', /did not answer/);
    assert.ok(r.models.includes('gpt-6.3-astra'));
  });

  it('a CLI the daemon may not run falls back without spawning', async () => {
    let spawned = false;
    const r = await listModels(byId('gpt'), {
      run: async () => {
        spawned = true;
        return { stdout: '', stderr: '', code: 0, timedOut: false };
      },
      env: {},
    });
    assert.equal(spawned, false);
    assert.equal(r.source, 'builtin');
  });

  it('claude: the known list plus the ladder, marked as such', async () => {
    const r = await listModels(byId('claude'), { env: REAL });
    assert.equal(r.source, 'builtin');
    assert.match(r.note ?? '', /cannot list/);
    assert.ok(r.models.includes('claude-fable-5-2'));
    assert.ok(r.models.includes('claude-opus-5-6'));
  });

  it('openai-compat: sends the key as a bearer and never puts it in the answer', async () => {
    let auth = '';
    const fakeFetch = (async (_url: string, init: RequestInit) => {
      auth = (init.headers as Record<string, string>)['authorization'] ?? '';
      return new Response(JSON.stringify(DEEPSEEK), { status: 200 });
    }) as unknown as typeof fetch;
    const r = await listModels(byId('deepseek'), { fetch: fakeFetch, key: () => 'sk-test-secret' });
    assert.equal(auth, 'Bearer sk-test-secret');
    assert.equal(r.source, 'live');
    assert.ok(!JSON.stringify(r).includes('sk-test-secret'));
    assert.ok(r.models.includes('deepseek-v4-pro'));
  });

  it('openai-compat: an HTTP refusal reports the status only', async () => {
    const fakeFetch = (async () => new Response('{"error":"key sk-test-secret invalid"}', { status: 401 })) as unknown as typeof fetch;
    const r = await listModels(byId('kimi'), { fetch: fakeFetch, key: () => 'sk-test-secret' });
    assert.equal(r.error, 'the provider answered HTTP 401');
    assert.ok(!JSON.stringify(r).includes('sk-test-secret'));
  });

  it('count is the vendor’s own, not inflated by the ladder ids', async () => {
    const r = await listModels(byId('kimi'), {
      fetch: (async () => new Response(JSON.stringify({ data: [{ id: 'k3' }] }), { status: 200 })) as unknown as typeof fetch,
      key: () => 'x',
    });
    assert.equal(r.count, 1);
    assert.ok(r.models.includes('kimi-for-coding'), 'the ladder id is still selectable');
  });

  it('a fault inside Senka is not reported as "could not be reached"', async () => {
    const r = await listModels(byId('kimi'), {
      key: () => {
        throw new Error('store broke');
      },
    });
    assert.match(r.error ?? '', /inside Senka/);
  });

  it('openai-compat with no key does not call out', async () => {
    let called = false;
    const fakeFetch = (async () => {
      called = true;
      return new Response('{}');
    }) as unknown as typeof fetch;
    const r = await listModels(byId('kimi'), { fetch: fakeFetch, key: () => null });
    assert.equal(called, false);
    assert.match(r.error ?? '', /no key/);
  });
});

test('daily watch: only newer Claude ids are candidates, and only unseen ids are news', async () => {
  const page = 'claude-opus-5-6 claude-opus-5-5 claude-opus-4-5-20251101 claude-opus-6 claude-opus-5-6-and-sonnet claude-haiku-9';
  assert.deepEqual(newerClaudeIds(page, ['claude-opus-5-6', 'claude-sonnet-5-6']), ['claude-opus-6']);

  const state = emptyWatch();
  const cfg = KNOWN_PROVIDERS.find((p) => p.id === 'deepseek')!;
  const offers = (...ids: string[]) => ({
    key: () => 'k',
    fetch: (async () => new Response(JSON.stringify({ data: ids.map((id) => ({ id })) }))) as typeof fetch,
  });
  assert.deepEqual(await findNewModels([cfg], state, offers('deepseek-v4-pro')), {}, 'the first look is the baseline');
  assert.deepEqual(await findNewModels([cfg], state, offers('deepseek-v4-pro', 'deepseek-v5-pro')), { deepseek: ['deepseek-v5-pro'] });
  assert.deepEqual(freshFor('deepseek'), [], 'freshFor reads what the running watch holds, not this state');
  assert.deepEqual(await findNewModels([cfg], state, offers('deepseek-v4-pro', 'deepseek-v5-pro')), {}, 'said once');
});
