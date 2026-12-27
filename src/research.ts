/**
 * Web search and multi-source research: Perplexity first, Gemini second.
 *
 * Owner's decision 2026-10-30: Senka herself asks Perplexity (Agent API,
 * "fast" preset, on the owner's PERPLEXITY_API_KEY, for every session and the
 * team), and Gemini answers only when Perplexity cannot -- never silently: the
 * result names why the first backend failed (`fallback`). The history below is
 * why Gemini was the first backend.
 *
 * Senka's only way to reach the live web was `fetch` -- a URL the worker
 * already had to know. There was no way to ASK the web anything: no search,
 * no "read three pages and tell me", nothing a worker could hand a question to.
 *
 * Gemini rather than Perplexity: there is no Perplexity key on this machine
 * (checked before writing this), and the Gemini key is already the one voice.ts
 * uses for dictation -- same lookup, same rule. The `google_search` tool on a
 * `generateContent` call returns grounded text plus `groundingMetadata`, which
 * is exactly search-with-citations; nothing dedicated is needed for the first
 * backend.
 *
 * `research()` layers on top: several `web_search` calls, optionally reading
 * the pages that turned up (the same `fetch` logic as tools.ts -- HTTPS only,
 * private hosts refused, the response text capped), then one synthesis pass
 * with numbered citations. Bounded on every axis (sub-queries, pages, wall
 * time) because an unbounded "research this" is the delegate-recursion danger
 * in a different shape: a model that likes researching will happily spend an
 * afternoon and the owner's quota on one question.
 *
 * Both tools are READ_ONLY (see policy.ts) and offered to owner and non-owner
 * sessions alike -- they read the public web, they do not act with the owner's
 * authority. What they DO spend is the owner's API quota, so every session gets
 * a small per-turn cap (SessionBudget below), enforced here rather than trusted
 * to a system prompt.
 */

import type { ToolDefinition } from './tools.ts';
import { lookupKey, mayUseKey, redact } from './providers.ts';
import { usageFrom, type Usage } from './cost.ts';
import { fetchPublic, isPrivateHost } from './net-private.ts';

// ------------------------------------------------------------- availability

const KEY_NAMES = ['GOOGLE_AI_API_KEY', 'GEMINI_API_KEY'] as const;

/**
 * The model used for grounded search. Confirmed live on this key 2026-09-29 by
 * listing `v1beta/models` (gemini-3.8-flash is the current flash rung; 3.5 and
 * earlier are still served but 3.8 is what `gemini-flash-latest` resolves to)
 * and then by an actual `google_search`-tooled `generateContent` call, which is
 * what produced the grounding fixture research.test.ts parses.
 */
const MODEL = 'gemini-3.8-flash';

/** The model research bills under (exported for the daemon's ledger charge, TODO -377). */
export const WEB_RESEARCH_MODEL = MODEL;

/** The Gemini key name research falls back to, or null. Mirrors voice.ts's transcriptionKeyName. */
export function webResearchKeyName(): string | null {
  if (!mayUseKey('web-research')) return null;
  for (const n of KEY_NAMES) {
    if (lookupKey(n) !== null) return n;
  }
  return null;
}

/** Any backend at all -- Perplexity or Gemini. */
export function webSearchAvailable(): boolean {
  return perplexityKey() !== null || webResearchKeyName() !== null;
}

/**
 * Why web search is unavailable, in the owner's terms, or null when it works.
 *
 * Used by daemon startup and `/api/status` -- the same two-answer shape as
 * voice.ts's `voiceUnavailableWhy`: a key rule says NO key will ever help, a
 * missing key names the variable to set.
 */
export function webResearchUnavailableWhy(): string | null {
  if (!mayUseKey('web-research')) {
    return 'web search is off by policy (mayUseKey("web-research") is false)';
  }
  if (!webSearchAvailable()) {
    return `web_search: not offered -- neither ${PERPLEXITY_KEY_NAME} nor GOOGLE_AI_API_KEY is set (set ${[PERPLEXITY_KEY_NAME, ...KEY_NAMES].join(' or ')}, or save one in Settings)`;
  }
  return null;
}

export class WebResearchUnavailable extends Error {
  readonly reason: 'no-key' | 'policy' | 'rejected' | 'transport' | 'budget';
  constructor(reason: WebResearchUnavailable['reason'], message: string) {
    super(message);
    this.reason = reason;
    this.name = 'WebResearchUnavailable';
  }
}

// -------------------------------------------------------------- backend

export interface SearchSource {
  readonly title: string;
  readonly url: string;
}

export interface WebSearchResult {
  readonly answer: string;
  readonly sources: readonly SearchSource[];
  /**
   * False when the vendor answered but sent no grounding metadata at all --
   * distinct from an answer that legitimately found zero sources. A caller
   * must never present an ungrounded answer as searched; see `web_search`.
   */
  readonly grounded: boolean;
  readonly queries: readonly string[];
  /**
   * What the ONE grounding call consumed, read off the vendor's usageMetadata
   * (Gemini spelling). Absent when the vendor sent no counts. The daemon
   * charges it to the ledger under a provider id that is NOT a subscription
   * (see daemon.ts), so key-billed research stops looking free -- TODO -377.
   */
  readonly usage?: Usage;
  /** Which backend answered (`SearchBackend.id`). Absent reads as gemini, the only one before 2026-10-30. */
  readonly backend?: string;
  /** What the vendor itself billed, in USD, when it says (Perplexity does: usage.cost.total_cost). */
  readonly usd?: number;
  /** Set when an earlier backend failed and this one answered instead: why, per backend. */
  readonly fallback?: string;
}

/**
 * A pluggable search backend, so a second vendor (Perplexity, when a key
 * exists) can be added by name later without touching `web_search` or
 * `research`. Only `gemini` is implemented; the registry is exported so a
 * future backend is one entry, not a rewrite.
 */
export interface SearchBackend {
  readonly id: string;
  readonly available: () => boolean;
  readonly unavailableWhy: () => string | null;
  /** `signal` bounds the call; without one the backend applies its own timeout. */
  readonly search: (query: string, max: number, signal?: AbortSignal) => Promise<WebSearchResult>;
}

type GeminiGroundingChunk = { readonly web?: { readonly uri?: string; readonly title?: string } };
type GeminiCandidate = {
  readonly content?: { readonly parts?: { readonly text?: string }[] };
  readonly groundingMetadata?: {
    readonly groundingChunks?: readonly GeminiGroundingChunk[];
    readonly webSearchQueries?: readonly string[];
  };
  readonly finishReason?: string;
};
type GeminiReply = {
  readonly candidates?: readonly GeminiCandidate[];
  /** Set when the PROMPT was blocked: no candidate comes back at all. */
  readonly promptFeedback?: { readonly blockReason?: string };
};

/** The longest one grounded search may take. Without it a stalled connection held the turn until the OS gave up. */
const SEARCH_TIMEOUT_MS = 20_000;

function searchSignal(ms: number, stop?: AbortSignal): AbortSignal {
  stop?.throwIfAborted();
  const timeout = AbortSignal.timeout(ms);
  return stop ? AbortSignal.any([stop, timeout]) : timeout;
}

async function geminiGenerateGrounded(prompt: string, key: string, signal?: AbortSignal): Promise<GeminiReply> {
  let res: Response;
  try {
    res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent?key=${encodeURIComponent(key)}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: prompt }] }],
          tools: [{ google_search: {} }],
          generationConfig: { temperature: 0, maxOutputTokens: 2048 },
        }),
        ...(signal !== undefined ? { signal } : {}),
      },
    );
  } catch (e) {
    // Redacted like voice.ts: Gemini carries its key in the query string, and a
    // network-level failure from fetch can quote the URL it was given.
    throw new WebResearchUnavailable('transport', redact((e as Error).message));
  }
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new WebResearchUnavailable('rejected', redact(`HTTP ${res.status}: ${body.slice(0, 300)}`));
  }
  try {
    return (await res.json()) as GeminiReply;
  } catch (e) {
    throw new WebResearchUnavailable('rejected', redact(`the service answered ${res.status} with a body that is not JSON: ${(e as Error).message}`));
  }
}

/** De-duplicated sources, in the order they first appeared. */
function sourcesFrom(cand: GeminiCandidate | undefined): readonly SearchSource[] {
  const chunks = cand?.groundingMetadata?.groundingChunks ?? [];
  const seen = new Set<string>();
  const out: SearchSource[] = [];
  for (const c of chunks) {
    const url = c.web?.uri;
    if (url === undefined || url === '' || seen.has(url)) continue;
    seen.add(url);
    out.push({ title: c.web?.title ?? url, url });
  }
  return out;
}

/**
 * Google grounding hands back short-lived vertexaisearch redirect links, not the
 * page itself (measured 2026-12-23: a 302 to the real address); a worker cited
 * them as its source. Read the Location once, keep the redirect when that fails.
 */
export async function resolveGroundingRedirect(s: SearchSource, fetcher: typeof fetch = fetch, stop?: AbortSignal): Promise<SearchSource> {
  if (!s.url.startsWith('https://vertexaisearch.cloud.google.com/grounding-api-redirect/')) return s;
  try {
    const r = await fetcher(s.url, { method: 'HEAD', redirect: 'manual', signal: searchSignal(3000, stop) });
    const to = r.headers.get('location');
    return to !== null && to.startsWith('https://') ? { ...s, url: to } : s;
  } catch {
    return s;
  }
}

const geminiBackend: SearchBackend = {
  id: 'gemini',
  available: () => webResearchKeyName() !== null,
  unavailableWhy: () => (webResearchKeyName() !== null ? null : `${KEY_NAMES.join(' or ')} absent`),
  async search(query: string, max: number, signal?: AbortSignal): Promise<WebSearchResult> {
    const keyName = webResearchKeyName();
    if (keyName === null) {
      throw new WebResearchUnavailable('no-key', webResearchUnavailableWhy() ?? 'no web search key');
    }
    const key = lookupKey(keyName);
    if (key === null) {
      // Read a second time and re-checked, like voice.ts: a key removed in
      // Settings between the availability check and the call must not be cast
      // to a string and put on the wire as the literal `?key=null`.
      throw new WebResearchUnavailable('no-key', `${keyName} was there when search was offered and gone when it was used`);
    }
    const json = await geminiGenerateGrounded(query, key, signal ?? AbortSignal.timeout(SEARCH_TIMEOUT_MS));
    const cand = json.candidates?.[0];
    const answer = (cand?.content?.parts ?? []).map((p) => p.text ?? '').join('').trim();
    if (answer === '') {
      // A blocked prompt (no candidate) or a candidate stopped for SAFETY /
      // RECITATION / MAX_TOKENS comes back 200 with no text. Handed on as an
      // answer it read as a search that found nothing -- it is a refusal.
      const why = json.promptFeedback?.blockReason !== undefined
        ? `the prompt was blocked (blockReason ${json.promptFeedback.blockReason})`
        : cand === undefined
          ? 'no candidate came back'
          : `the answer was empty (finishReason ${cand.finishReason ?? 'not given'})`;
      throw new WebResearchUnavailable('rejected', `web search returned no answer: ${why}`);
    }
    const metadataPresent = cand?.groundingMetadata !== undefined;
    const sources = await Promise.all(sourcesFrom(cand).slice(0, Math.max(1, max)).map((s) => resolveGroundingRedirect(s, fetch, signal)));
    return {
      answer,
      sources,
      grounded: metadataPresent,
      queries: cand?.groundingMetadata?.webSearchQueries ?? [],
      usage: usageFrom('gemini', json),
      backend: 'gemini',
    };
  },
};

// -------------------------------------------------------------- perplexity

export const PERPLEXITY_KEY_NAME = 'PERPLEXITY_API_KEY';
/** The only place the Perplexity key is ever sent: in the Authorization header, never in a URL. */
const PERPLEXITY_URL = 'https://api.perplexity.ai/v1/agent';
/** The preset perplexity_ask uses: one search, a short cited answer (2-7 s, measured 2026-10-30). */
const PERPLEXITY_PRESET = 'fast';
/** The model id research bills Perplexity under; the vendor reports the price itself. */
/** Perplexity drifted into another language mid-answer (Armenian inside a Serbian table, 2026-11-02). */
export const PERPLEXITY_LANGUAGE_RULE =
  'Answer entirely in the language of the question, from the first word to the last, including table cells and citations. Never switch to another language or script.';
export const PERPLEXITY_MODEL = `perplexity-${PERPLEXITY_PRESET}`;

let sealedKeys: Readonly<Record<string, string>> = {};

/**
 * The values config/mcp.json named as `${VAR}` and the daemon took OUT of
 * process.env before any child existed (mcp.ts sealReferencedVars).
 * PERPLEXITY_API_KEY is named there for Senka's Perplexity MCP server, so it
 * is sealed -- research reads it here, and no worker's shell inherits it.
 */
export function useSealedKeys(sealed: Readonly<Record<string, string>>): void {
  sealedKeys = sealed;
}

function perplexityKey(): string | null {
  if (!mayUseKey('web-research')) return null;
  const v = lookupKey(PERPLEXITY_KEY_NAME) ?? sealedKeys[PERPLEXITY_KEY_NAME];
  return v === undefined || v === '' ? null : v;
}

/** The non-streamed Agent API reply, as captured live 2026-10-30 (research.test.ts PERPLEXITY_FIXTURE). */
type PerplexityReply = {
  readonly status?: string;
  readonly output?: readonly {
    readonly type?: string;
    readonly queries?: readonly string[];
    readonly results?: readonly { readonly url?: string; readonly title?: string | null }[];
    readonly content?: readonly { readonly type?: string; readonly text?: string }[];
  }[];
  readonly usage?: {
    readonly input_tokens?: number;
    readonly output_tokens?: number;
    readonly input_tokens_details?: { readonly cached_tokens?: number };
    readonly cost?: { readonly total_cost?: number };
  };
};

const perplexityBackend: SearchBackend = {
  id: 'perplexity',
  available: () => perplexityKey() !== null,
  unavailableWhy: () => (perplexityKey() !== null ? null : `${PERPLEXITY_KEY_NAME} absent`),
  async search(query: string, max: number, signal?: AbortSignal): Promise<WebSearchResult> {
    const key = perplexityKey();
    if (key === null) throw new WebResearchUnavailable('no-key', `${PERPLEXITY_KEY_NAME} was there when search was offered and gone when it was used`);
    let res: Response;
    try {
      res = await fetch(PERPLEXITY_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
        body: JSON.stringify({ preset: PERPLEXITY_PRESET, instructions: PERPLEXITY_LANGUAGE_RULE, input: [{ type: 'message', role: 'user', content: query }], stream: false }),
        signal: signal ?? AbortSignal.timeout(SEARCH_TIMEOUT_MS),
      });
    } catch (e) {
      throw new WebResearchUnavailable('transport', redact(`Perplexity: ${(e as Error).message}`));
    }
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new WebResearchUnavailable('rejected', redact(`Perplexity HTTP ${res.status}: ${body.slice(0, 300)}`));
    }
    let json: PerplexityReply;
    try {
      json = (await res.json()) as PerplexityReply;
    } catch (e) {
      throw new WebResearchUnavailable('rejected', redact(`Perplexity answered ${res.status} with a body that is not JSON: ${(e as Error).message}`));
    }
    const out = json.output ?? [];
    const answer = out
      .filter((o) => o.type === 'message')
      .flatMap((o) => o.content ?? [])
      .filter((p) => p.type === 'output_text')
      .map((p) => p.text ?? '')
      .join('')
      .trim();
    if (answer === '') throw new WebResearchUnavailable('rejected', `Perplexity returned no answer (status ${json.status ?? 'not given'})`);
    const blocks = out.filter((o) => o.type === 'search_results');
    const seen = new Set<string>();
    const sources: SearchSource[] = [];
    for (const r of blocks.flatMap((b) => b.results ?? [])) {
      if (r.url === undefined || r.url === '' || seen.has(r.url)) continue;
      seen.add(r.url);
      sources.push({ title: r.title ?? r.url, url: r.url });
    }
    const u = json.usage;
    const usd = u?.cost?.total_cost;
    return {
      answer,
      sources: sources.slice(0, Math.max(1, max)),
      // A search_results block is the vendor saying it searched, even when it found nothing.
      grounded: blocks.length > 0,
      queries: blocks.flatMap((b) => b.queries ?? []),
      ...(u !== undefined
        ? { usage: { inputTokens: u.input_tokens ?? 0, outputTokens: u.output_tokens ?? 0, cachedTokens: u.input_tokens_details?.cached_tokens ?? 0 } }
        : {}),
      ...(typeof usd === 'number' && Number.isFinite(usd) ? { usd } : {}),
      backend: 'perplexity',
    };
  },
};

/** Backends in preference order: Perplexity first, Gemini second (owner, 2026-10-30). */
export const SEARCH_BACKENDS: readonly SearchBackend[] = [perplexityBackend, geminiBackend];

function anyBackendAvailable(): boolean {
  return SEARCH_BACKENDS.some((b) => b.available());
}

/** Which backends would answer, in order -- for the startup line and the status. */
export function webResearchBackends(): readonly string[] {
  return SEARCH_BACKENDS.filter((b) => b.available()).map((b) => b.id);
}

/**
 * Ask the backends in order until one answers. A failure is never silent: the
 * answer from a later backend carries `fallback` with every earlier reason,
 * and when all fail the error names each. `signalFor` gives every attempt its
 * own bound, so a first backend that used up its time does not abort the next.
 */
async function searchInOrder(query: string, max: number, signalFor?: () => AbortSignal): Promise<WebSearchResult> {
  const misses: string[] = [];
  let last: unknown;
  for (const b of SEARCH_BACKENDS) {
    if (!b.available()) continue;
    const signal = signalFor?.();
    try {
      const r = await b.search(query, max, signal);
      return misses.length === 0 ? r : { ...r, fallback: misses.join('; ') };
    } catch (e) {
      last = e;
      misses.push(`${b.id} failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  if (misses.length === 0) throw new WebResearchUnavailable('no-key', webResearchUnavailableWhy() ?? 'no search backend is available');
  // One backend tried: its own error, reason and all. Several: every reason.
  if (misses.length === 1) throw last;
  throw new WebResearchUnavailable('rejected', misses.join('; '));
}

// ---------------------------------------------------------------- web_search

export const WEB_SEARCH_TOOL: ToolDefinition = {
  name: 'web_search',
  description:
    'Search the live web and get back a short grounded answer plus the sources it came from. Use for anything ' +
    'that might have changed since training, or that needs a citable source -- current events, prices, releases, ' +
    'facts about a specific person or company. Each call spends a shared quota (a small number of searches per turn).',
  parameters: {
    type: 'object',
    properties: {
      query: { type: 'string' },
      max: { type: 'number', description: 'Max sources to return, default 5.' },
    },
    required: ['query'],
  },
};

/**
 * Search the live web. Never presents an ungrounded answer as searched: if the
 * vendor's reply carries no grounding metadata at all, `grounded: false` is
 * returned and the caller (the tool dispatch in agent-loop.ts) says so in the
 * text handed back to the model, rather than quoting a plain, unsearched answer
 * as if it were sourced.
 */
export async function webSearch(query: string, max = 5, stop?: AbortSignal): Promise<WebSearchResult> {
  if (!anyBackendAvailable()) {
    throw new WebResearchUnavailable('no-key', webResearchUnavailableWhy() ?? 'no search backend is available');
  }
  const q = query.trim();
  if (q === '') throw new WebResearchUnavailable('rejected', 'a query is needed');
  return searchInOrder(q, Math.max(1, Math.min(max, 10)), stop && (() => searchSignal(SEARCH_TIMEOUT_MS, stop)));
}

function addUsage(cur: Usage | undefined, u: Usage): Usage {
  return {
    inputTokens: (cur?.inputTokens ?? 0) + (u.inputTokens ?? 0),
    outputTokens: (cur?.outputTokens ?? 0) + (u.outputTokens ?? 0),
    ...(cur?.cachedTokens !== undefined || u.cachedTokens !== undefined
      ? { cachedTokens: (cur?.cachedTokens ?? 0) + (u.cachedTokens ?? 0) }
      : {}),
  };
}

export const DEEPSEEK_SEARCH_MODEL = 'deepseek-v4-flash';

export function deepSeekSearchAvailable(): boolean {
  return mayUseKey('web-research') && lookupKey('DEEPSEEK_API_KEY') !== null;
}

/** The Messages web_search tool used by DeepSeek Harness's own search provider. */
export async function deepSeekWebSearch(query: string, max = 5, stop?: AbortSignal): Promise<WebSearchResult> {
  const key = mayUseKey('web-research') ? lookupKey('DEEPSEEK_API_KEY') : null;
  if (key === null) throw new WebResearchUnavailable('no-key', 'DeepSeek web search is unavailable');
  const q = query.trim();
  if (q === '' || q.length > 2_000 || !Number.isInteger(max) || max < 1 || max > 10) {
    throw new WebResearchUnavailable('rejected', 'Give a search query of 1–2,000 characters and at most 10 sources');
  }
  const res = await fetch('https://api.deepseek.com/anthropic/v1/messages', {
    method: 'POST',
    redirect: 'error',
    signal: searchSignal(30_000, stop),
    headers: {
      'x-api-key': key,
      authorization: `Bearer ${key}`,
      'anthropic-version': '2023-06-01',
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      model: DEEPSEEK_SEARCH_MODEL,
      max_tokens: 4096,
      messages: [{ role: 'user', content: `Perform a web search for the query: ${q}` }],
      tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: 1 }],
      thinking: { type: 'disabled' },
    }),
  }).catch(() => { throw new WebResearchUnavailable('transport', 'DeepSeek web search request failed'); });
  if (res.status === 402) throw new WebResearchUnavailable('rejected', 'DeepSeek web search: insufficient account balance (HTTP 402)');
  if (!res.ok) throw new WebResearchUnavailable('rejected', `DeepSeek web search returned HTTP ${res.status}`);
  const badResponse = () => new WebResearchUnavailable('rejected', 'DeepSeek returned no valid native web search result');
  const payload = await res.json().catch(() => { throw badResponse(); }) as { content?: unknown } | null;
  if (!Array.isArray(payload?.content)) throw badResponse();
  const blocks = payload.content.filter((block): block is Record<string, unknown> => block !== null && typeof block === 'object' && !Array.isArray(block));
  const results = blocks.filter((block) => block.type === 'web_search_tool_result');
  if (results.length === 0 || results.some((block) => !Array.isArray(block.content))) throw badResponse();
  const sources = new Map<string, SearchSource>();
  for (const block of results) {
    for (const item of block.content as unknown[]) {
      if (item === null || typeof item !== 'object') throw badResponse();
      const source = item as Record<string, unknown>;
      if (source.type !== 'web_search_result' || typeof source.url !== 'string' || source.url.length > 2048 || !URL.canParse(source.url)) throw badResponse();
      const url = new URL(source.url);
      if (url.protocol !== 'https:' || url.username !== '' || url.password !== '' || isPrivateHost(url.hostname)) continue;
      if (!sources.has(url.href)) {
        sources.set(url.href, { url: url.href, title: typeof source.title === 'string' && source.title.trim() !== '' ? source.title.slice(0, 300) : url.hostname });
      }
    }
  }
  const answer = blocks.filter((block) => block.type === 'text' && typeof block.text === 'string').map((block) => block.text).join('\n').slice(0, 8_000);
  return {
    answer: sources.size === 0 ? 'No public HTTPS sources found.' : answer,
    sources: [...sources.values()].slice(0, max),
    grounded: sources.size > 0,
    queries: [q],
    backend: 'deepseek',
    usage: usageFrom('anthropic', payload),
  };
}

export function kimiSearchAvailable(): boolean {
  return mayUseKey('web-research') && lookupKey('KIMI_CODING_API_KEY') !== null;
}

/**
 * Kimi Code's own WebSearch service (kimi-code 2.3.1 MoonshotWebSearchProvider:
 * POST <coding base>/search, { text_query }), on the Kimi For Coding key and
 * plan -- measured 2026-12-23: HTTP 200 with `search_results`. No token count
 * comes back, so nothing is charged: it is part of the subscription.
 */
export async function kimiWebSearch(query: string, max = 5, stop?: AbortSignal): Promise<WebSearchResult> {
  const key = mayUseKey('web-research') ? lookupKey('KIMI_CODING_API_KEY') : null;
  if (key === null) throw new WebResearchUnavailable('no-key', 'Kimi web search is unavailable');
  const q = query.trim();
  if (q === '' || q.length > 2_000 || !Number.isInteger(max) || max < 1 || max > 10) {
    throw new WebResearchUnavailable('rejected', 'Give a search query of 1–2,000 characters and at most 10 sources');
  }
  const res = await fetch('https://api.kimi.com/coding/v1/search', {
    method: 'POST',
    redirect: 'error',
    signal: searchSignal(30_000, stop),
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ text_query: q }),
  }).catch(() => { throw new WebResearchUnavailable('transport', 'Kimi web search request failed'); });
  if (!res.ok) throw new WebResearchUnavailable('rejected', `Kimi web search returned HTTP ${res.status}`);
  const payload = await res.json().catch(() => null) as { search_results?: unknown } | null;
  if (!Array.isArray(payload?.search_results)) throw new WebResearchUnavailable('rejected', 'Kimi returned no valid web search result');
  const sources = new Map<string, SearchSource>();
  const snippets: string[] = [];
  for (const item of payload.search_results as unknown[]) {
    if (item === null || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    if (typeof r.url !== 'string' || r.url.length > 2048 || !URL.canParse(r.url)) continue;
    const url = new URL(r.url);
    if (url.protocol !== 'https:' || url.username !== '' || url.password !== '' || isPrivateHost(url.hostname) || sources.has(url.href)) continue;
    if (sources.size >= max) break;
    const title = typeof r.title === 'string' && r.title.trim() !== '' ? r.title.slice(0, 300) : url.hostname;
    sources.set(url.href, { url: url.href, title });
    const text = typeof r.snippet === 'string' && r.snippet.trim() !== '' ? r.snippet : typeof r.content === 'string' ? r.content : '';
    if (text.trim() !== '') snippets.push(`[${title}](${url.href}): ${text.trim().slice(0, 1_500)}`);
  }
  return {
    answer: sources.size === 0 ? 'No public HTTPS sources found.' : snippets.join('\n\n').slice(0, 8_000),
    sources: [...sources.values()],
    grounded: sources.size > 0,
    queries: [q],
    backend: 'kimi',
  };
}

/** Gemini's own Google Search grounding, first for a Gemini worker (not after Perplexity, as for the others). */
export function geminiWebSearch(query: string, max = 5, stop?: AbortSignal): Promise<WebSearchResult> {
  return geminiBackend.search(query, Math.max(1, Math.min(max, 10)), searchSignal(SEARCH_TIMEOUT_MS, stop));
}

export function geminiSearchAvailable(): boolean {
  return geminiBackend.available();
}

// ------------------------------------------------------------------ budget

/**
 * A simple per-session cap: at most `limit` searches per TURN (one call to
 * `runAgentLoop`), reset by the caller between turns. Kept here rather than in
 * daemon.ts because the number belongs next to what it is limiting; daemon.ts
 * only owns WHICH session maps to which budget.
 *
 * "Per turn" rather than lifetime: a long research session legitimately spends
 * many searches, and a lifetime cap would silently stop working days later on
 * a cap nobody remembers setting. A turn is the unit the owner can see (one
 * message, one bill) and the one `research()` itself is bounded within.
 */
export const DEFAULT_SEARCH_LIMIT = 30;

export class SessionBudget {
  private used = 0;
  private readonly limit: number;
  constructor(limit: number = DEFAULT_SEARCH_LIMIT) {
    this.limit = limit;
  }

  /** Throws when the cap is hit, naming the limit so the refusal is self-explaining. */
  spend(n = 1): void {
    if (this.used + n > this.limit) {
      throw new WebResearchUnavailable(
        'budget',
        `web search limit reached for this turn (${this.limit} searches). Use what you already found, or ask the owner before spending more.`,
      );
    }
    this.used += n;
  }

  remaining(): number {
    return Math.max(0, this.limit - this.used);
  }
}

// ------------------------------------------------------------------ fetch

/** Strip tags and collapse whitespace. Good enough for a synthesis prompt, not a renderer. */
function htmlToText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

const MAX_PAGE_CHARS = 8_000;

/** Fetch one page as text, the same rules as tools.ts's `fetch` (https-only, no private hosts). */
async function fetchPageText(url: string): Promise<{ ok: true; text: string } | { ok: false; error: string }> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { ok: false, error: `not a URL: ${url}` };
  }
  if (parsed.protocol !== 'https:') return { ok: false, error: `only https is allowed, not ${parsed.protocol}` };
  if (isPrivateHost(parsed.hostname)) return { ok: false, error: `refusing to fetch a private address: ${parsed.hostname}` };
  try {
    const res = await fetchPublic(parsed, {
      headers: { accept: 'text/*, application/json;q=0.9, */*;q=0.1' },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
    const contentType = res.headers.get('content-type') ?? '';
    const body = await res.text();
    const text = contentType.includes('html') ? htmlToText(body) : body;
    return { ok: true, text: text.length > MAX_PAGE_CHARS ? text.slice(0, MAX_PAGE_CHARS) : text };
  } catch (e) {
    return { ok: false, error: `fetch failed: ${(e as Error).message}` };
  }
}

// ------------------------------------------------------------------ research

export const RESEARCH_TOOL: ToolDefinition = {
  name: 'research',
  description:
    'Answer a broader question by planning several searches, optionally reading the top pages, and writing a short ' +
    'report with numbered citations [1] [2] mapping to a source list. Slower and more thorough than web_search -- ' +
    'use it for "what is the state of X", comparisons, or anything one search will not settle. Bounded: at most a ' +
    "handful of sub-queries and pages, and a time budget, so it always finishes and reports what it could not reach.",
  parameters: {
    type: 'object',
    properties: {
      question: { type: 'string' },
      depth: { type: 'number', description: '1 (quick, 2 sub-queries) to 3 (thorough, up to 5). Default 2.' },
    },
    required: ['question'],
  },
};

export interface ResearchSource extends SearchSource {
  readonly n: number;
  /** Whether the page itself was fetched for full text, beyond the search snippet. */
  readonly fetched: boolean;
}

export interface ResearchResult {
  readonly report: string;
  readonly sources: readonly ResearchSource[];
  readonly subQueries: readonly string[];
  readonly failed: readonly string[];
  /** True if the time or call budget cut the research short of its plan. */
  readonly truncated: boolean;
  /**
   * Summed usage across every GEMINI grounding search the run made, for the
   * ledger. Absent when the vendor sent no counts at all (TODO -377).
   */
  readonly usage?: Usage;
  /** The same for the Perplexity searches, with the USD Perplexity itself billed. */
  readonly perplexity?: { readonly usage?: Usage; readonly usd?: number };
}

const MAX_SUBQUERIES = 5;
const MAX_PAGES = 6;
const TIME_BUDGET_MS = 60_000;

/** 1→2 sub-queries, 2→3 (default), 3→5. Clamped so a model cannot ask for an unbounded depth. */
function subQueryCountFor(depth: number): number {
  if (depth <= 1) return 2;
  if (depth === 2) return 3;
  return MAX_SUBQUERIES;
}

/**
 * Split a question into a few concrete sub-queries, without a second model
 * call: a real LLM planning call would double the latency and the cost for a
 * step that a plain heuristic covers well enough for a bounded tool. The
 * question itself is always the first sub-query, since a single web_search on
 * the raw text is frequently the best answer on its own.
 */
function planSubQueries(question: string, count: number): readonly string[] {
  const base = question.trim();
  const queries = [base];
  const angles = ['latest', 'comparison', 'pros and cons', 'official source', 'recent news'];
  for (const angle of angles) {
    if (queries.length >= count) break;
    queries.push(`${base} ${angle}`);
  }
  return queries.slice(0, count);
}

/**
 * Multi-step research: plan sub-queries, search each, fetch the top pages,
 * synthesise a report with numbered citations. Every bound is enforced
 * regardless of what the model asked for (`depth` only picks a point inside
 * the bound), so a run always finishes and always reports what it skipped --
 * an unbounded "keep researching" is the same recursion danger `delegate.ts`
 * guards against, in a shape that spends a vendor's search quota instead of
 * another provider's tokens.
 */
export async function research(question: string, depth = 2, budget?: SessionBudget): Promise<ResearchResult> {
  if (!anyBackendAvailable()) {
    throw new WebResearchUnavailable('no-key', webResearchUnavailableWhy() ?? 'no search backend is available');
  }
  const q = question.trim();
  if (q === '') throw new WebResearchUnavailable('rejected', 'a question is needed');

  const start = Date.now();
  const timeLeft = () => TIME_BUDGET_MS - (Date.now() - start);

  const subQueries = planSubQueries(q, subQueryCountFor(depth));
  const failed: string[] = [];
  const bySourceUrl = new Map<string, ResearchSource>();
  const snippets: string[] = [];
  let truncated = false;
  let budgetHit = false;
  let answered = 0;
  let nextN = 1;
  let usage: Usage | undefined;
  let pplxUsage: Usage | undefined;
  let pplxUsd: number | undefined;

  for (const sub of subQueries) {
    if (timeLeft() <= 0) {
      truncated = true;
      break;
    }
    try {
      budget?.spend();
      const r = await searchInOrder(sub, 5, () => AbortSignal.timeout(Math.max(1, Math.min(SEARCH_TIMEOUT_MS, timeLeft()))));
      answered++;
      if (r.backend === 'perplexity') {
        if (r.usage !== undefined) pplxUsage = addUsage(pplxUsage, r.usage);
        if (r.usd !== undefined) pplxUsd = (pplxUsd ?? 0) + r.usd;
      } else if (r.usage !== undefined) usage = addUsage(usage, r.usage);
      // Labelled the way web_search labels it: an answer the vendor sent no
      // grounding for is the model's own words, and must not sit among the
      // searched ones looking the same. A fallback is labelled too.
      const via = r.fallback !== undefined ? ` (answered by ${r.backend ?? 'gemini'} -- ${r.fallback})` : '';
      snippets.push(`Sub-query: ${sub}${r.grounded ? '' : ' (ungrounded — not confirmed as searched)'}${via}\n${r.answer}`);
      for (const s of r.sources) {
        if (bySourceUrl.has(s.url)) continue;
        bySourceUrl.set(s.url, { ...s, n: nextN++, fetched: false });
      }
    } catch (e) {
      const why = e instanceof WebResearchUnavailable ? e.message : (e as Error).message;
      failed.push(`search "${sub}": ${why}`);
      // A budget refusal ends the whole run rather than the one sub-query: every
      // remaining search would fail the identical way, and continuing would
      // just accumulate the same message once per sub-query.
      if (e instanceof WebResearchUnavailable && e.reason === 'budget') {
        truncated = true;
        budgetHit = true;
        break;
      }
    }
  }

  // Not one search answered: there is nothing to report on, and a "report"
  // of only failure notes returned as a success reads to the model as
  // research that found nothing. A failure, with every reason.
  if (answered === 0) {
    throw new WebResearchUnavailable(budgetHit ? 'budget' : 'rejected', failed.length > 0 ? failed.join('; ') : 'no sub-query ran before the time budget ran out');
  }

  // Fetch the top pages for full text, bounded by MAX_PAGES and whatever time
  // is left. Sources are already numbered in discovery order, so the numbers
  // in the final report match regardless of which pages fetching reached.
  const toFetch = [...bySourceUrl.values()].slice(0, MAX_PAGES);
  for (const source of toFetch) {
    if (timeLeft() <= 0) {
      truncated = true;
      break;
    }
    const page = await fetchPageText(source.url);
    if (page.ok) {
      snippets.push(`[${source.n}] ${source.title} (${source.url})\n${page.text}`);
      bySourceUrl.set(source.url, { ...source, fetched: true });
    } else {
      failed.push(`fetch ${source.url}: ${page.error}`);
    }
  }
  if (bySourceUrl.size > MAX_PAGES) truncated = true;

  const sources = [...bySourceUrl.values()].sort((a, b) => a.n - b.n);
  const citationList = sources.map((s) => `[${s.n}] ${s.title} -- ${s.url}`).join('\n');
  const report = [
    `Research on: ${q}`,
    '',
    snippets.length === 0 ? '(no search results came back)' : snippets.join('\n\n'),
    '',
    'Sources:',
    citationList === '' ? '(none)' : citationList,
  ].join('\n');

  return {
    report,
    sources,
    subQueries,
    failed,
    truncated,
    ...(usage !== undefined ? { usage } : {}),
    ...(pplxUsage !== undefined || pplxUsd !== undefined
      ? { perplexity: { ...(pplxUsage !== undefined ? { usage: pplxUsage } : {}), ...(pplxUsd !== undefined ? { usd: pplxUsd } : {}) } }
      : {}),
  };
}
