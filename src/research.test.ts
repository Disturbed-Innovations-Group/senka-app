/**
 * `web_search` / `research`: Senka's first way to ask the web something rather
 * than only fetch a URL it already knew.
 *
 * The grounding fixture below is the REAL shape `gemini-3.8-flash` returned for
 * a `google_search`-tooled `generateContent` call, captured 2026-09-29 (see
 * research.ts's module doc and the live-proof probe run alongside this PR) --
 * not invented. `groundingChunks[].web.uri` is a Google redirect URL and
 * `.title` is the source's name, which is exactly what a caller needs for a
 * clickable citation; the raw target URL is not in the payload at all.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  webSearch,
  research,
  webSearchAvailable,
  webResearchUnavailableWhy,
  webResearchKeyName,
  SessionBudget,
  WebResearchUnavailable,
  WEB_SEARCH_TOOL,
  RESEARCH_TOOL,
  useSealedKeys,
  webResearchBackends,
  PERPLEXITY_LANGUAGE_RULE,
  kimiWebSearch,
  resolveGroundingRedirect,
} from './research.ts';
import { decide } from './policy.ts';

/** The exact live response captured for "What is the current stable version of Node.js". */
const GROUNDING_FIXTURE = {
  candidates: [
    {
      content: {
        parts: [
          {
            text: 'As of September 2026:\n\n* **Active LTS (recommended for production):** **v24.21.0** (Node.js 24 "Krypton")\n* **Latest / Current (cutting edge):** **v26.10.0** (Node.js 26)',
          },
        ],
        role: 'model',
      },
      finishReason: 'STOP',
      index: 0,
      groundingMetadata: {
        searchEntryPoint: { renderedContent: '<style>...</style><div class="container">...</div>' },
        groundingChunks: [
          { web: { uri: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/AAA1', title: 'endoflife.date' } },
          { web: { uri: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/AAA2', title: 'nodejs.org' } },
          { web: { uri: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/AAA3', title: 'nodejs.org' } },
          { web: { uri: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/AAA4', title: 'nodejs.org' } },
        ],
        groundingSupports: [
          { segment: { endIndex: 20, text: 'As of September 2026' }, groundingChunkIndices: [0] },
          { segment: { startIndex: 89, endIndex: 105, text: 'js 24 "Krypton")' }, groundingChunkIndices: [1, 2] },
          { segment: { startIndex: 164, endIndex: 170, text: 'js 26)' }, groundingChunkIndices: [1, 3] },
        ],
        webSearchQueries: ['node js latest version', 'nodejs release schedule current LTS version'],
      },
    },
  ],
  usageMetadata: { promptTokenCount: 139, candidatesTokenCount: 105, totalTokenCount: 489 },
  modelVersion: 'gemini-3.8-flash',
  responseId: 'lXS7aqqlJvKPxN8Pkce2kQY',
};

/** Swap global fetch for one JSON response, restoring it even when the test throws. */
async function withFetch<T>(body: unknown, status: number, fn: () => Promise<T>): Promise<T> {
  const real = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })) as typeof fetch;
  try {
    return await fn();
  } finally {
    globalThis.fetch = real;
  }
}

/**
 * The keys are read from the environment; tests set exactly the ones given
 * (Gemini by default, no Perplexity) and restore whatever was there.
 */
async function withKeys<T>(keys: { gemini?: boolean; perplexity?: boolean }, fn: () => Promise<T>): Promise<T> {
  const names = ['GOOGLE_AI_API_KEY', 'GEMINI_API_KEY', 'PERPLEXITY_API_KEY'] as const;
  const saved = names.map((n) => process.env[n]);
  for (const n of names) delete process.env[n];
  if (keys.gemini === true) process.env['GOOGLE_AI_API_KEY'] = 'test-key';
  if (keys.perplexity === true) process.env['PERPLEXITY_API_KEY'] = 'pplx-test-key';
  useSealedKeys({});
  try {
    return await fn();
  } finally {
    names.forEach((n, i) => {
      const v = saved[i];
      if (v === undefined) delete process.env[n];
      else process.env[n] = v;
    });
  }
}

const withKey = <T>(fn: () => Promise<T>): Promise<T> => withKeys({ gemini: true }, fn);
const withoutKey = <T>(fn: () => Promise<T>): Promise<T> => withKeys({}, fn);

// ------------------------------------------------------------- availability

test('no key: web search is not offered, and says which variable would fix it', () =>
  withoutKey(async () => {
    assert.equal(webSearchAvailable(), false);
    assert.equal(webResearchKeyName(), null);
    const why = webResearchUnavailableWhy();
    assert.notEqual(why, null);
    assert.match(why ?? '', /GOOGLE_AI_API_KEY/);
    await assert.rejects(
      () => webSearch('anything'),
      (e: unknown) => e instanceof WebResearchUnavailable && e.reason === 'no-key',
    );
  }));

test('a key present: web search is offered', () =>
  withKey(async () => {
    assert.equal(webSearchAvailable(), true);
    assert.equal(webResearchUnavailableWhy(), null);
  }));

// ------------------------------------------------------ real fixture parsing

test('the real grounding fixture parses into an answer, sources and queries', () =>
  withKey(() =>
    withFetch(GROUNDING_FIXTURE, 200, async () => {
      const r = await webSearch('what node version is current');
      assert.match(r.answer, /Node\.js 24/);
      assert.equal(r.grounded, true);
      assert.deepEqual(r.queries, ['node js latest version', 'nodejs release schedule current LTS version']);
      // Four chunks in the fixture, all distinct URLs -- none are dropped or merged.
      assert.equal(r.sources.length, 4);
      assert.equal(r.sources[0]?.title, 'endoflife.date');
      assert.match(r.sources[0]?.url ?? '', /^https:\/\/vertexaisearch\.cloud\.google\.com\//);
      // TODO -377: the vendor's usageMetadata is carried up for the ledger.
      assert.equal(r.usage?.inputTokens, 139);
      assert.equal(r.usage?.outputTokens, 105);
    }),
  ));

test('`max` caps the number of sources returned', () =>
  withKey(() =>
    withFetch(GROUNDING_FIXTURE, 200, async () => {
      const r = await webSearch('what node version is current', 2);
      assert.equal(r.sources.length, 2);
    }),
  ));

test('a reply with NO grounding metadata is never presented as searched', () =>
  withKey(() =>
    withFetch({ candidates: [{ content: { parts: [{ text: 'a plain answer' }] }, finishReason: 'STOP' }] }, 200, async () => {
      const r = await webSearch('anything');
      assert.equal(r.grounded, false, 'no groundingMetadata key at all means this was never actually searched');
      assert.equal(r.sources.length, 0);
    }),
  ));

test('a source with no title falls back to its URL', () =>
  withKey(() =>
    withFetch(
      {
        candidates: [
          {
            content: { parts: [{ text: 'x' }] },
            groundingMetadata: { groundingChunks: [{ web: { uri: 'https://example.invalid/a' } }] },
          },
        ],
      },
      200,
      async () => {
        const r = await webSearch('x');
        assert.equal(r.sources[0]?.title, 'https://example.invalid/a');
      },
    ),
  ));

test('duplicate source URLs across chunks are de-duplicated', () =>
  withKey(() =>
    withFetch(
      {
        candidates: [
          {
            content: { parts: [{ text: 'x' }] },
            groundingMetadata: {
              groundingChunks: [
                { web: { uri: 'https://example.invalid/a', title: 'A' } },
                { web: { uri: 'https://example.invalid/a', title: 'A' } },
                { web: { uri: 'https://example.invalid/b', title: 'B' } },
              ],
            },
          },
        ],
      },
      200,
      async () => {
        const r = await webSearch('x');
        assert.equal(r.sources.length, 2);
      },
    ),
  ));

test('an HTTP error is classified as rejected, carrying the service message', () =>
  withKey(() =>
    withFetch({ error: { message: 'model not found' } }, 404, async () => {
      await assert.rejects(
        () => webSearch('x'),
        (e: unknown) => e instanceof WebResearchUnavailable && e.reason === 'rejected' && /404/.test(e.message),
      );
    }),
  ));

test('a 200 that is not JSON is rejected, not reported as a network failure', () =>
  withKey(async () => {
    const real = globalThis.fetch;
    globalThis.fetch = (async () => new Response('<html>captive portal</html>', { status: 200 })) as typeof fetch;
    try {
      await assert.rejects(
        () => webSearch('x'),
        (e: unknown) => e instanceof WebResearchUnavailable && e.reason === 'rejected' && /not JSON/.test(e.message),
      );
    } finally {
      globalThis.fetch = real;
    }
  }));

test('an empty query is refused before any call is made', () =>
  withKey(async () => {
    let called = false;
    const real = globalThis.fetch;
    globalThis.fetch = (async () => {
      called = true;
      return new Response('{}', { status: 200 });
    }) as typeof fetch;
    try {
      await assert.rejects(() => webSearch('   '), (e: unknown) => e instanceof WebResearchUnavailable);
      assert.equal(called, false, 'an empty query must not spend a call');
    } finally {
      globalThis.fetch = real;
    }
  }));

// ----------------------------------------------------------------- budget

test('SessionBudget refuses once the per-turn cap is reached', () => {
  const budget = new SessionBudget(2);
  budget.spend();
  budget.spend();
  assert.throws(
    () => budget.spend(),
    (e: unknown) => e instanceof WebResearchUnavailable && e.reason === 'budget' && /limit reached/.test(e.message),
  );
});

test('SessionBudget.remaining reports what is left, never negative', () => {
  const budget = new SessionBudget(3);
  assert.equal(budget.remaining(), 3);
  budget.spend();
  assert.equal(budget.remaining(), 2);
});

test('web_search consumes the budget passed to it by the caller (daemon wiring)', () =>
  withKey(() =>
    withFetch(GROUNDING_FIXTURE, 200, async () => {
      // research.ts's webSearch() itself takes no budget -- the daemon spends it
      // before calling, exactly as the agent-loop.ts dispatch and daemon.ts's
      // webResearchTools closure do. This test proves the budget type actually
      // throws in the shape that wiring depends on.
      const budget = new SessionBudget(1);
      budget.spend();
      assert.throws(() => budget.spend(), (e: unknown) => e instanceof WebResearchUnavailable && e.reason === 'budget');
    }),
  ));

test('research() stops issuing sub-queries once the given budget is exhausted, and says so', () =>
  withKey(() =>
    withFetch(GROUNDING_FIXTURE, 200, async () => {
      const budget = new SessionBudget(1);
      const r = await research('what is the state of X', 3, budget);
      // depth 3 plans up to 5 sub-queries; the budget of 1 must cut it to one
      // search and mark the run truncated rather than silently returning a
      // partial report that looks complete.
      assert.equal(r.truncated, true);
      assert.equal(budget.remaining(), 0);
    }),
  ));

// -------------------------------------------------------- citation mapping

test('research() numbers sources in discovery order and the report cites them', () =>
  withKey(() =>
    withFetch(GROUNDING_FIXTURE, 200, async () => {
      const r = await research('what node version is current', 1);
      assert.equal(r.sources.length, 4);
      assert.deepEqual(r.sources.map((s) => s.n), [1, 2, 3, 4]);
      for (const s of r.sources) {
        assert.match(r.report, new RegExp(`\\[${s.n}\\] ${s.title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
      }
    }),
  ));

test('research() sums the usage of its grounding calls for the ledger', () =>
  withKey(() =>
    withFetch(GROUNDING_FIXTURE, 200, async () => {
      // depth 1 -> 2 sub-queries, each answered by the identical fixture with
      // 139 in / 105 out, so the summed usage is exactly double one call.
      const r = await research('what node version is current', 1);
      assert.equal(r.usage?.inputTokens, 278);
      assert.equal(r.usage?.outputTokens, 210);
    }),
  ));

test('research() de-duplicates the same source across multiple sub-queries', () =>
  withKey(() =>
    withFetch(GROUNDING_FIXTURE, 200, async () => {
      // depth 1 -> 2 sub-queries; both search calls return the identical fixture,
      // so the same 4 URLs would appear twice if discovery did not de-duplicate.
      const r = await research('what node version is current', 1);
      const urls = r.sources.map((s) => s.url);
      assert.equal(new Set(urls).size, urls.length, 'no URL should be numbered twice');
    }),
  ));

test('a failed sub-query is reported by name, and does not stop the others', () =>
  withKey(async () => {
    let n = 0;
    const real = globalThis.fetch;
    globalThis.fetch = (async () => {
      n++;
      if (n === 1) return new Response(JSON.stringify({ error: 'nope' }), { status: 500 });
      return new Response(JSON.stringify(GROUNDING_FIXTURE), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    try {
      const r = await research('what node version is current', 1);
      assert.ok(r.failed.length >= 1, 'the first sub-query\'s failure must be reported');
      assert.ok(r.sources.length > 0, 'a later sub-query can still succeed');
    } finally {
      globalThis.fetch = real;
    }
  }));

test('research() refuses an empty question before spending anything', () =>
  withKey(async () => {
    await assert.rejects(() => research('   '), (e: unknown) => e instanceof WebResearchUnavailable);
  }));

test('research() where EVERY sub-query failed is a failure naming each one, not an empty report', () =>
  withKey(() =>
    withFetch({ error: 'quota' }, 429, async () => {
      await assert.rejects(
        () => research('what node version is current', 1),
        (e: unknown) =>
          e instanceof WebResearchUnavailable && e.reason === 'rejected' && /search "what node version is current": HTTP 429/.test(e.message) && /latest/.test(e.message),
      );
    }),
  ));

test('an empty answer is a refusal naming the finishReason -- never "(no text)" handed on as an answer', () =>
  withKey(() =>
    withFetch({ candidates: [{ content: { parts: [] }, finishReason: 'SAFETY' }] }, 200, async () => {
      await assert.rejects(
        () => webSearch('x'),
        (e: unknown) => e instanceof WebResearchUnavailable && e.reason === 'rejected' && /finishReason SAFETY/.test(e.message),
      );
    }),
  ));

test('a blocked prompt (no candidates) is a refusal naming the blockReason', () =>
  withKey(() =>
    withFetch({ promptFeedback: { blockReason: 'PROHIBITED_CONTENT' } }, 200, async () => {
      await assert.rejects(
        () => webSearch('x'),
        (e: unknown) => e instanceof WebResearchUnavailable && /blockReason PROHIBITED_CONTENT/.test(e.message),
      );
    }),
  ));

test('every search call carries an abort signal -- a stalled connection cannot hold the turn forever', () =>
  withKey(async () => {
    const signals: (AbortSignal | undefined)[] = [];
    const real = globalThis.fetch;
    globalThis.fetch = (async (_u: unknown, init?: RequestInit) => {
      signals.push(init?.signal ?? undefined);
      return new Response(JSON.stringify(GROUNDING_FIXTURE), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    try {
      await webSearch('x');
      await research('y', 1);
      assert.ok(signals.length >= 3);
      assert.ok(signals.every((s) => s instanceof AbortSignal), 'no call went out unbounded');
    } finally {
      globalThis.fetch = real;
    }
  }));

test('research() labels an ungrounded sub-answer as not confirmed as searched', () =>
  withKey(() =>
    withFetch({ candidates: [{ content: { parts: [{ text: 'from memory' }] }, finishReason: 'STOP' }] }, 200, async () => {
      const r = await research('anything', 1);
      assert.match(r.report, /Sub-query: anything \(ungrounded — not confirmed as searched\)\nfrom memory/);
    }),
  ));

// --------------------------------------------------------------- policy

test('web_search and research are read-only: allowed in plan mode', () => {
  const ctx = { workDir: 'C:\\work\\repo', scope: [], planOnly: true };
  assert.equal(decide({ tool: 'web_search', input: { query: 'x' } }, ctx).kind, 'allow');
  assert.equal(decide({ tool: 'research', input: { question: 'x' } }, ctx).kind, 'allow');
});

test('plan mode still refuses a write beside the two read-only tools', () => {
  const ctx = { workDir: 'C:\\work\\repo', scope: [], planOnly: true };
  assert.equal(decide({ tool: 'write', input: { path: 'a.ts', content: 'x' } }, ctx).kind, 'deny');
});

// ------------------------------------------------------------- tool shape

test('both tools are named and described for the model, with required fields', () => {
  assert.equal(WEB_SEARCH_TOOL.name, 'web_search');
  assert.deepEqual(WEB_SEARCH_TOOL.parameters['required'], ['query']);
  assert.equal(RESEARCH_TOOL.name, 'research');
  assert.deepEqual(RESEARCH_TOOL.parameters['required'], ['question']);
});

// ------------------------------------------------- Perplexity first, Gemini second

/**
 * The REAL non-streamed Agent API reply (`POST /v1/agent`, preset "fast"),
 * captured live 2026-10-30 for "What is the current stable version of
 * Node.js?" -- trimmed to three of its search results; field names untouched.
 */
const PERPLEXITY_FIXTURE = {
  id: 'resp_1c085935-c3cf-4366-9019-6a80ebafbc7e',
  object: 'response',
  status: 'completed',
  model: 'openai/gpt-6-luna',
  output: [
    {
      type: 'search_results',
      queries: ['What is the current stable version of Node.js?'],
      results: [
        { id: 1, title: 'Releases · nodejs/node - GitHub', url: 'https://github.com/nodejs/node/releases', source: 'web' },
        { id: 2, title: 'Node.js — Node.js Releases', url: 'https://nodejs.org/en/about/previous-releases', source: 'web' },
        { id: 3, title: 'Node.js — Download Node.js®', url: 'https://nodejs.org/en/download', source: 'web' },
      ],
    },
    {
      type: 'message',
      role: 'assistant',
      status: 'completed',
      content: [{ type: 'output_text', text: 'The latest stable Node.js release is **v26.13.0 (LTS)**. Node.js 27 is currently an alpha release, not stable.[2][3]', annotations: [] }],
    },
  ],
  usage: { input_tokens: 5317, output_tokens: 40, input_tokens_details: { cached_tokens: 1780 }, cost: { total_cost: 0.00148, currency: 'USD' } },
};

type Seen = { url: string; headers: Record<string, string>; body: string };

/** Route by host: Perplexity and Gemini each get their own status and body; every call is recorded. */
async function withVendors<T>(
  pplx: { status: number; body: unknown },
  gemini: { status: number; body: unknown },
  fn: (seen: Seen[]) => Promise<T>,
): Promise<T> {
  const real = globalThis.fetch;
  const seen: Seen[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    seen.push({ url, headers: { ...((init?.headers ?? {}) as Record<string, string>) }, body: String(init?.body ?? '') });
    const r = url.startsWith('https://api.perplexity.ai/') ? pplx : url.includes('generativelanguage.googleapis.com') ? gemini : { status: 404, body: {} };
    return new Response(JSON.stringify(r.body), { status: r.status, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  try {
    return await fn(seen);
  } finally {
    globalThis.fetch = real;
  }
}

test('both keys: Perplexity answers first, with its sources, usage and own bill; Gemini is never called', () =>
  withKeys({ gemini: true, perplexity: true }, () =>
    withVendors({ status: 200, body: PERPLEXITY_FIXTURE }, { status: 200, body: GROUNDING_FIXTURE }, async (seen) => {
      assert.deepEqual(webResearchBackends(), ['perplexity', 'gemini']);
      const r = await webSearch('what node version is current');
      assert.equal(r.backend, 'perplexity');
      assert.equal(r.fallback, undefined);
      assert.match(r.answer, /v26\.13\.0/);
      assert.equal(r.grounded, true);
      assert.deepEqual(r.sources.map((s) => s.url), ['https://github.com/nodejs/node/releases', 'https://nodejs.org/en/about/previous-releases', 'https://nodejs.org/en/download']);
      assert.equal(r.usage?.inputTokens, 5317);
      assert.equal(r.usd, 0.00148);
      assert.equal(seen.length, 1);
      // The key travels ONLY in Perplexity's Authorization header -- never in a URL.
      assert.equal(seen[0]?.url, 'https://api.perplexity.ai/v1/agent');
      assert.equal(seen[0]?.headers['authorization'], 'Bearer pplx-test-key');
      // Language rule travels with every Perplexity call (it once drifted into Armenian mid-table).
      assert.equal(JSON.parse(seen[0]?.body ?? '{}').instructions, PERPLEXITY_LANGUAGE_RULE);
    }),
  ));

test('Perplexity refused (429): Gemini answers, and the fallback names why -- never silent', () =>
  withKeys({ gemini: true, perplexity: true }, () =>
    withVendors({ status: 429, body: { error: { message: 'Request rate limit exceeded' } } }, { status: 200, body: GROUNDING_FIXTURE }, async (seen) => {
      const r = await webSearch('x');
      assert.equal(r.backend, 'gemini');
      assert.match(r.fallback ?? '', /perplexity failed: Perplexity HTTP 429/);
      // The Perplexity key is never sent to Google.
      const google = seen.find((s) => s.url.includes('googleapis'));
      assert.ok(google !== undefined);
      assert.ok(!google.url.includes('pplx-test-key') && !JSON.stringify(google.headers).includes('pplx-test-key'));
    }),
  ));

test('Stop during Perplexity cancels the request without trying Gemini', t =>
  withKeys({ gemini: true, perplexity: true }, async () => {
    const stop = new AbortController();
    const calls = t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
      stop.abort();
      init.signal?.throwIfAborted();
      throw new Error('request was not cancelled');
    });
    await assert.rejects(webSearch('today', 5, stop.signal), { name: 'AbortError' });
    assert.equal(calls.mock.callCount(), 1);
    assert.ok(calls.mock.calls[0]?.arguments[1]?.signal?.aborted);
  }));

test('both backends fail: the error names each one', () =>
  withKeys({ gemini: true, perplexity: true }, () =>
    withVendors({ status: 500, body: {} }, { status: 503, body: {} }, async () => {
      await assert.rejects(
        () => webSearch('x'),
        (e: unknown) => e instanceof WebResearchUnavailable && /perplexity failed/.test(e.message) && /gemini failed/.test(e.message),
      );
    }),
  ));

test('only a Perplexity key: web search is offered and nothing reaches Google', () =>
  withKeys({ perplexity: true }, () =>
    withVendors({ status: 200, body: PERPLEXITY_FIXTURE }, { status: 200, body: GROUNDING_FIXTURE }, async (seen) => {
      assert.equal(webResearchUnavailableWhy(), null);
      const r = await webSearch('x');
      assert.equal(r.backend, 'perplexity');
      assert.ok(seen.every((s) => s.url.startsWith('https://api.perplexity.ai/')));
    }),
  ));

test('the key sealed out of process.env (config/mcp.json) is the one research uses', () =>
  withKeys({}, () =>
    withVendors({ status: 200, body: PERPLEXITY_FIXTURE }, { status: 200, body: GROUNDING_FIXTURE }, async (seen) => {
      assert.notEqual(webResearchUnavailableWhy(), null);
      useSealedKeys({ PERPLEXITY_API_KEY: 'pplx-sealed-key' });
      const r = await webSearch('x');
      assert.equal(r.backend, 'perplexity');
      assert.equal(seen[0]?.headers['authorization'], 'Bearer pplx-sealed-key');
      useSealedKeys({});
    }),
  ));

test('research(): Perplexity usage and bill are kept apart from Gemini usage for the ledger', () =>
  withKeys({ gemini: true, perplexity: true }, () =>
    withVendors({ status: 200, body: PERPLEXITY_FIXTURE }, { status: 200, body: GROUNDING_FIXTURE }, async () => {
      const r = await research('what node version is current', 1);
      assert.equal(r.usage, undefined);
      assert.equal(r.perplexity?.usage?.inputTokens, 5317 * 2);
      assert.ok(Math.abs((r.perplexity?.usd ?? 0) - 0.00296) < 1e-9);
    }),
  ));

test('research(): a sub-query Gemini answered after Perplexity failed is labelled so', () =>
  withKeys({ gemini: true, perplexity: true }, () =>
    withVendors({ status: 429, body: {} }, { status: 200, body: GROUNDING_FIXTURE }, async () => {
      const r = await research('x', 1);
      assert.match(r.report, /answered by gemini -- perplexity failed: Perplexity HTTP 429/);
      assert.equal(r.perplexity, undefined);
      assert.ok(r.usage !== undefined);
    }),
  ));

test('Kimi native search: the coding key in the header, public https sources only, bad input never sent', async (t) => {
  const saved = process.env['KIMI_CODING_API_KEY'];
  process.env['KIMI_CODING_API_KEY'] = 'kimi-test-key';
  t.after(() => { if (saved === undefined) delete process.env['KIMI_CODING_API_KEY']; else process.env['KIMI_CODING_API_KEY'] = saved; });
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string | URL, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    return Response.json({ search_results: [
      { title: 'Release', url: 'https://nodejs.org/en/about/releases', snippet: 'Node 26 is LTS' },
      { title: 'Local', url: 'https://127.0.0.1/x', snippet: 'private' },
      { title: 'Plain', url: 'http://example.com/', snippet: 'not https' },
    ] });
  });
  await assert.rejects(kimiWebSearch('   '), /1–2,000 characters/);
  assert.equal(calls.length, 0);
  const r = await kimiWebSearch('node lts', 5);
  assert.equal(calls[0]?.url, 'https://api.kimi.com/coding/v1/search');
  assert.equal((calls[0]?.init?.headers as Record<string, string>).authorization, 'Bearer kimi-test-key');
  assert.deepEqual(JSON.parse(String(calls[0]?.init?.body)), { text_query: 'node lts' });
  assert.deepEqual(r.sources.map((s) => s.url), ['https://nodejs.org/en/about/releases']);
  assert.equal(r.grounded, true);
  assert.equal(r.backend, 'kimi');
  assert.match(r.answer, /Node 26 is LTS/);
  assert.doesNotMatch(r.answer, /kimi-test-key/);
});

test('a Gemini grounding redirect is cited as the page it points at, or kept when that fails', async () => {
  const redirect = { title: 'nodejs.org', url: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/AAA1' };
  const to = (location: string | null) => (async () => new Response(null, { status: 302, headers: location === null ? {} : { location } })) as typeof fetch;
  assert.equal((await resolveGroundingRedirect(redirect, to('https://nodejs.org/en/about/previous-releases'))).url, 'https://nodejs.org/en/about/previous-releases');
  assert.equal((await resolveGroundingRedirect(redirect, to(null))).url, redirect.url);
  assert.equal((await resolveGroundingRedirect(redirect, (async () => { throw new Error('offline'); }) as typeof fetch)).url, redirect.url);
  const plain = { title: 'x', url: 'https://example.com/' };
  assert.equal(await resolveGroundingRedirect(plain, to('https://elsewhere.test/')), plain);
});
