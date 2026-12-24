/**
 * Which models a provider offers right now, for the tier pickers in Settings.
 *
 * The ladder in providers.ts was written by hand, so a model the vendor added
 * last week could not be chosen at all -- the owner had to ask for a code
 * change. This module asks the vendor instead, ON CLICK only: a Settings open
 * must not spawn three CLIs and spend a sign-in check's worth of time.
 *
 * MEASURED 2026-10-01, one source per wire:
 *   - codex: `codex debug models` prints the catalogue as JSON,
 *     `{models:[{slug, visibility}]}`; `visibility: "hide"` marks internal ids.
 *   - agy:   `agy models` prints `id<TAB>Label` lines (and "Fetching..." on stderr).
 *   - claude: the CLI has NO listing command (checked `claude --help`), so its
 *     list is a fixed catalogue plus whatever the ladder already names.
 *   - openai-compat: `GET {baseUrl}/models`. Kimi answers four ids, DeepSeek
 *     its two (deepseek-flash, deepseek-v4-pro). A listed id is offered by the
 *     vendor, not proven enabled on this account.
 *
 * Small models are not hidden. They come back in `refused`, so the picker shows
 * the vendor's whole list and marks what the registry would refuse -- the owner
 * asked why models were missing (2026-10-02), and a list that silently drops
 * ids reads as "the vendor does not offer them".
 *
 * A failure never empties the picker. It falls back to the models the ladder
 * already names and says why, so the owner can still see and keep his current
 * choice -- an empty dropdown after a timeout would read as "nothing offered".
 */

import { join } from 'node:path';

import { TIER_ORDER, isSmallModel, lookupKey, type ProviderConfig } from './providers.ts';
import { runQuiet, childEnv, agyEnv } from './cli-provider.ts';
import { commandCandidate } from './cli-command.ts';

export interface ModelList {
  /** The ids that can be picked. */
  readonly models: readonly string[];
  /** Offered by the vendor but refused here as small. Shown, not pickable. */
  readonly refused: readonly string[];
  /** `live`: the vendor answered. `builtin`: what the ladder already names. */
  readonly source: 'live' | 'builtin';
  /** Why the vendor was not asked or did not answer. Never carries a key. */
  readonly error?: string;
  /** A caveat about a live list, in the owner's words. */
  readonly note?: string;
  /**
   * How many of `models` the vendor itself named. The ladder's own ids are
   * always added, so a count of `models` would include one the vendor dropped.
   */
  readonly count?: number;
}

/**
 * One line in the daemon log for a list that did not come back. The panel
 * gets a fixed sentence; this keeps the detail where it can be debugged --
 * an exit code, an error NAME, a capped first stderr line. Never a message
 * from fetch, which can carry the URL.
 */
function logFailure(id: string, what: string, detail: string): void {
  console.log(`models: ${id}: ${what}: ${detail.replace(/\s+/g, ' ').slice(0, 160)}`);
}

/**
 * Claude ids known to answer on the subscription CLI. The CLI cannot list its
 * models, so this is the one hand-kept list left -- and the ladder's own ids
 * are always added to it, so a model typed into the overlay never disappears.
 */
export const CLAUDE_CATALOGUE: readonly string[] = [
  'claude-fable-5-2',
  'claude-fable-5-1',
  'claude-fable-5',
  'claude-opus-5-5',
  'claude-opus-5',
  'claude-sonnet-5-6',
  'claude-sonnet-5-5',
  'claude-sonnet-5',
];

const LIST_TIMEOUT_MS = 30_000;
const ID = /^[A-Za-z0-9][\w.:/-]*$/;

/** `codex debug models`. Hidden ids are internal (codex-auto-review) and skipped. */
export function parseCodexModels(stdout: string): string[] {
  const parsed: unknown = JSON.parse(stdout);
  const models = (parsed as { models?: unknown }).models;
  if (!Array.isArray(models)) throw new Error('no models list in the answer');
  return models.flatMap((m) => {
    const o = m as { slug?: unknown; visibility?: unknown };
    return typeof o.slug === 'string' && ID.test(o.slug) && o.visibility !== 'hide' ? [o.slug] : [];
  });
}

/** `agy models`: `id<TAB>Label` per line. Anything else on stdout is ignored. */
export function parseAgyModels(stdout: string): string[] {
  return stdout.split(/\r?\n/).flatMap((line) => {
    const id = line.split('\t')[0]?.trim() ?? '';
    return line.includes('\t') && ID.test(id) ? [id] : [];
  });
}

/** An OpenAI-style `/models` answer: the ids, nothing else is read. */
export function parseOpenAiModels(body: unknown): string[] {
  const data = (body as { data?: unknown }).data;
  if (!Array.isArray(data)) throw new Error('no data list in the answer');
  return data.flatMap((m) => {
    const id = (m as { id?: unknown }).id;
    return typeof id === 'string' && ID.test(id) ? [id] : [];
  });
}

/** The ids the ladder already names, so a fallback still shows the current choice. */
export function ladderIds(cfg: ProviderConfig): string[] {
  const ids = TIER_ORDER.map((t) => cfg.tiers?.[t]).filter((m): m is string => typeof m === 'string' && m !== '');
  return [...new Set([...ids, cfg.model])];
}

/** Dedupe, always keep what the ladder names, and set the small ones apart. */
export function finish(live: readonly string[], cfg: ProviderConfig): { models: string[]; refused: string[] } {
  const all = [...new Set([...live, ...ladderIds(cfg)])].filter((m) => m !== '');
  return { models: all.filter((m) => !isSmallModel(m)), refused: all.filter((m) => isSmallModel(m)) };
}

type Run = typeof runQuiet;

export interface ListDeps {
  readonly run?: Run;
  readonly fetch?: typeof fetch;
  readonly env?: NodeJS.ProcessEnv;
  readonly key?: (name: string) => string | null;
}

/** Ask the vendor which models it offers. Never throws. */
export async function listModels(cfg: ProviderConfig, deps: ListDeps = {}): Promise<ModelList> {
  const env = deps.env ?? process.env;
  const run = deps.run ?? runQuiet;
  const fallback = (error: string): ModelList => ({ ...finish([], cfg), source: 'builtin', error });
  /** Only a throw while talking to the vendor is a network fault. */
  let fetching = false;

  try {
    if (cfg.wire === 'cli') {
      if (cfg.cli === 'claude') {
        return {
          ...finish(CLAUDE_CATALOGUE, cfg),
          source: 'builtin',
          note: 'The Claude CLI cannot list its models, so this is the known list.',
        };
      }
      const kind = cfg.cli === 'agy' ? 'agy' : 'codex';
      const bin = commandCandidate(kind, env);
      if (bin === null) return fallback(`the ${kind} CLI is not available to this daemon`);
      const childEnvFor =
        kind === 'agy'
          ? agyEnv(
              cfg.model,
              env['SENKA_AGY_HOME'] ||
                join(env['LOCALAPPDATA'] ?? join(env['USERPROFILE'] ?? '.', 'AppData', 'Local'), 'senka', 'agy-home'),
              env,
            )
          : childEnv(cfg.model, env);
      const args = kind === 'agy' ? ['models'] : ['debug', 'models'];
      const r = await run(bin.cmd, [...bin.pre, ...args], childEnvFor, LIST_TIMEOUT_MS);
      const what = kind === 'agy' ? 'agy models' : 'codex debug models';
      if (r.timedOut) return fallback(`${what} did not answer in ${LIST_TIMEOUT_MS / 1000} s`);
      if (r.error !== undefined) {
        logFailure(cfg.id, what, `could not start: ${r.error}`);
        return fallback(`${what} could not be started`);
      }
      if (r.code !== 0) {
        logFailure(cfg.id, what, `exit ${String(r.code)}: ${r.stderr.split(/\r?\n/).find((l) => l.trim() !== '') ?? ''}`);
        return fallback(`${what} exited ${String(r.code)}`);
      }
      let ids: string[];
      try {
        ids = kind === 'agy' ? parseAgyModels(r.stdout) : parseCodexModels(r.stdout);
      } catch (e) {
        // The parse error's MESSAGE is discarded: it quotes the text it choked on.
        logFailure(cfg.id, what, `unparseable answer (${e instanceof Error ? e.name : 'error'}, ${r.stdout.length} chars)`);
        return fallback(`${what} answered in a form this version does not understand`);
      }
      if (ids.length === 0) return fallback(`${what} listed no models`);
      return { ...finish(ids, cfg), source: 'live', count: new Set(ids).size };
    }

    if (cfg.wire === 'openai-compat') {
      const key = cfg.keyEnv.map((n) => (deps.key ?? lookupKey)(n)).find((v) => v !== null && v !== '') ?? null;
      if (key === null) return fallback('no key is saved for this provider, so its models cannot be listed');
      const f = deps.fetch ?? fetch;
      fetching = true;
      const res = await f(`${cfg.baseUrl.replace(/\/+$/, '')}/models`, {
        headers: { authorization: `Bearer ${key}` },
        signal: AbortSignal.timeout(LIST_TIMEOUT_MS),
      });
      // The status only: a body may echo request details, and nothing in it is
      // worth the risk of quoting.
      fetching = false;
      if (!res.ok) return fallback(`the provider answered HTTP ${String(res.status)}`);
      let ids: string[];
      try {
        ids = parseOpenAiModels(await res.json());
      } catch {
        return fallback('the provider answered in a form this version does not understand');
      }
      if (ids.length === 0) return fallback('the provider listed no text models');
      return {
        ...finish(ids, cfg),
        source: 'live',
        count: new Set(ids).size,
        note: 'Offered by the provider. Not every id is necessarily enabled on your account.',
      };
    }

    return fallback('this provider cannot list its models');
  } catch (e) {
    // Only a throw from the fetch itself is "unreachable". A throw anywhere
    // else is this code failing (a bad env build, a key store fault), and
    // dressed as a network outage it would never be looked at. The message is
    // never used -- a failed fetch's text can carry the URL.
    const name = e instanceof Error ? e.name : 'error';
    logFailure(cfg.id, fetching ? 'fetch' : 'list', name);
    return fallback(fetching ? 'the provider could not be reached' : `listing failed inside Senka (${name}) -- see the daemon log`);
  }
}
