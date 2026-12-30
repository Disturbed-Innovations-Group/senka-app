import { cliAvailability } from './availability-service.ts';
/**
 * Providers: the seam where one vendor becomes interchangeable with another.
 *
 * Every provider here speaks the same shape -- messages in, assistant text plus
 * tool-call requests out -- so the agent loop never learns which vendor answered.
 * Swapping is then a routing decision, not a rewrite.
 *
 * Two wire formats cover all four workers on this machine:
 *   anthropic       Claude
 *   openai-compat   Codex/OpenAI, Kimi (api.kimi.com/coding), DeepSeek
 *                   (api.deepseek.com, the vendor's own platform).
 *
 * Credentials are read from the environment by NAME. The value is never logged,
 * never placed in argv, and never enters a prompt -- the process that holds it
 * is the daemon, and secrets.ps1 is what puts it there.
 */

import type { ToolDefinition } from './tools.ts';
import { usageFrom, type Usage } from './cost.ts';
// A cycle (cli-provider imports types and ProviderFailure from here), safe
// because neither side calls the other while the modules are loading.
import { cliProvider, type CliKind } from './cli-provider.ts';
import { withKimiCli } from './kimi-live.ts';
import { liveText } from './cli-live.ts';
import { withDshHarness } from './dsh-live.ts';
import { withCodexLive } from './codex-live.ts';
import { withAgyLive } from './agy-live.ts';
import { adaptMedia } from './media.ts';
import { flatSystem, splitSystem } from './cache-boundary.ts';
import { currentHubTarget, type HubTarget } from './hub-protocol.ts';

/**
 * An image attached to a message.
 *
 * Base64 rather than a path or a URL: all three wire formats below take the
 * bytes inline, and a URL would mean the vendor fetching something from this
 * machine, which it cannot reach. `mime` is carried rather than guessed from
 * the bytes, because each format asks for it in a different field and a wrong
 * guess is rejected by the vendor rather than by us.
 */
export interface Attachment {
  readonly mime: string;
  readonly base64: string;
  /** What the human called it. Shown to them, never sent. */
  readonly name?: string;
}

/** A video rather than a still picture. Attachments carry both; the mime says which. */
export function isVideo(mime: string): boolean {
  return mime.toLowerCase().startsWith('video/');
}

/** What a model sees. See ProviderConfig.media. */
export interface MediaCapability {
  readonly image: 'native' | 'describe';
  readonly video: 'native' | 'frames' | 'describe';
}

/** The provider's media capability, or its wire's default when none is written. */
export function mediaOf(cfg: Pick<ProviderConfig, 'media'>): MediaCapability {
  return cfg.media ?? { image: 'native', video: 'frames' };
}

export interface Message {
  readonly role: 'user' | 'assistant' | 'tool';
  readonly content: string;
  /** Present on assistant turns that requested tools. */
  readonly toolCalls?: readonly RequestedTool[];
  /** Present on tool results, tying them back to the request. */
  readonly toolCallId?: string;
  /**
   * Images that belong to this message.
   *
   * Two sources, one field. On a USER turn these are what the person pasted. On
   * a TOOL turn they are what the tool returned -- a screenshot, a rendered
   * chart, an image an MCP server produced. No vendor accepts an image inside a
   * tool_result or a functionResponse, so each converter below emits the tool's
   * TEXT in the native result shape and then a following synthetic USER message
   * carrying the pixels. That extra message is the only way the bytes reach a
   * model at all, and it is invisible to the transcript, which stores ids.
   *
   * Measured 2026-09-24: before this, a tool that returned an image had it
   * turned into the literal string `[image]` (mcp.ts) or dropped outright, so a
   * screenshot tool could not have shown the model anything.
   */
  readonly images?: readonly Attachment[];
  /**
   * Images this message has, by id, before anyone has read them off disk.
   *
   * The transcript stores ids; `toMessages` is synchronous and cannot open a
   * file, so it passes the ids through and whoever is about to send the
   * conversation resolves them into `images`. A provider never sees this
   * field -- if it reaches one, the images were not attached, and that is a
   * bug rather than a silent omission.
   */
  readonly imageIds?: readonly string[];
  /** Internal references to media returned by a tool in this session. */
  readonly toolImageIds?: readonly string[];
  readonly toolImagesMissing?: number;
  /**
   * The number of the session-log record this message was rebuilt from
   * (state.ts toMessages). A fold cites it as "#n" and the `history` tool reads
   * the original by it. Never sent to a vendor; absent on in-run messages.
   */
  readonly rec?: number;
  /** Words a person typed, not a note the daemon wrote. A fold keeps these verbatim (compact.ts). */
  readonly human?: true;
  /**
   * The assistant turn exactly as its vendor returned it, for replay to that
   * same wire. See `NativeTurn`.
   */
  readonly native?: NativeTurn;
}

/**
 * An assistant turn's content blocks, verbatim, as the vendor sent them.
 *
 * Anthropic models think by default (adaptive thinking on Sonnet 5, Opus 5,
 * Fable 5.1), and a turn that calls a tool comes back with `thinking` blocks
 * carrying a signature. The API requires those blocks back, unchanged, in the
 * assistant message that precedes the tool results -- rebuilt from text and
 * tool_use alone, the next request of every tool loop is refused. So the
 * blocks are carried opaque and handed back as they came; no other wire
 * reads this field, so a fallback to another vendor simply does not see it.
 */
export interface NativeTurn {
  readonly wire: 'anthropic' | 'openai-compat';
  /**
   * The vendor's own turn, for replay to that same wire.
   *
   * For `anthropic` this is the array of content blocks (thinking, text,
   * tool_use) as the API returned them. For `openai-compat` it is the message
   * object itself ({ content, tool_calls?, reasoning_content? }) -- one object,
   * not an array, because that is what the chat/completions endpoint returns
   * and what it accepts back.
   */
  readonly blocks: readonly unknown[] | Record<string, unknown>;
}

/**
 * Whether `native` holds something worth replaying. An empty blocks array
 * (anthropic) or an empty object (openai-compat) carries nothing; sending it
 * would add noise, not evidence.
 */
export function hasNativeContent(native: NativeTurn): boolean {
  if (Array.isArray(native.blocks)) return native.blocks.length > 0;
  return Object.keys(native.blocks).length > 0;
}

export interface RequestedTool {
  readonly id: string;
  readonly name: string;
  readonly input: Readonly<Record<string, unknown>>;
  /**
   * Vendor-opaque data that must be echoed back with this exact call.
   *
   * Gemini 3.x attaches a thought_signature to every functionCall and REFUSES
   * the next request if history comes back without it:
   *   400 "Function call is missing a thought_signature in functionCall parts."
   * Measured 2026-09-18 -- it made Gemini unable to do any multi-step tool work
   * here, which looked like Gemini being broken rather than us dropping a field.
   *
   * Kept opaque on purpose: no other wire reads it, and nothing here interprets
   * it. It is carried, not understood.
   */
  readonly signature?: string;
}

export interface Turn {
  readonly text: string;
  readonly toolCalls: readonly RequestedTool[];
  /** Why the model stopped. 'tools' means it is waiting on results. */
  readonly stop: 'tools' | 'end' | 'length';
  /** A closed live process can continue from the recorded conversation in another charged step. */
  readonly resumeAfterLength?: true;
  /** What the vendor reported this call consumed. Absent on a test double. */
  readonly usage?: Usage;
  /** Which model actually answered, for pricing. */
  readonly model?: string;
  /** The vendor's own blocks, when replaying them is required. See `NativeTurn`. */
  readonly native?: NativeTurn;
  /** These calls belong to the model step before: a live CLI hands calls the model sent together over one by one (cli-live.ts). Not a new step of any budget. */
  readonly sameStep?: boolean;
  /** What the model reasoned in this step, where the vendor shows it. For the session record only: never replayed to a model. */
  readonly thinking?: string;
}

export type ProviderError =
  | { readonly kind: 'rate_limit'; readonly retryAfterMs: number | null }
  // `cooldownMs`: how long the router rests the provider. Absent, an hour -- a
  // bad key is not fixed by waiting. A CLI sign-in is fixed from a terminal
  // and re-checked sooner (cli-provider.ts LOGIN_REFUSAL_TTL_MS).
  // `reason`: what the cooldown says instead of "auth failed", for a refusal
  // that is fixed the same way but is not a sign-in (an outdated CLI).
  | { readonly kind: 'auth'; readonly cooldownMs?: number; readonly reason?: string }
  // `reason`: what the cooldown says, when "HTTP <status>" would be untrue
  // (a CLI check that did not answer has no HTTP status).
  | { readonly kind: 'transient'; readonly status: number; readonly reason?: string; readonly retryAfterMs?: number }
  | { readonly kind: 'fatal'; readonly message: string }
  // The team owner took server access away (hub-protocol.ts HUB_WHY_REVOKED).
  // The turn STOPS: no other provider takes it, so the member's own accounts
  // are never spent without them choosing it (plan D1). `reason`: the hub's words.
  | { readonly kind: 'revoked'; readonly reason: string };

export class ProviderFailure extends Error {
  // Declared and assigned explicitly, NOT as a constructor parameter property.
  // Node's --experimental-strip-types only ERASES types, it never emits code, so
  // `constructor(readonly detail: X)` throws ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX at
  // load time -- while `tsc --noEmit` stays green, because tsc would have emitted
  // the assignment. A green typecheck is not proof the file loads.
  readonly detail: ProviderError;
  /**
   * What the run this failure ended had already consumed, attached by the agent
   * loop on its way out. A worker that spent 30 steps and then hit a rate limit
   * paid for 30 steps; without this the tokens die with the exception and the
   * ledger says the attempt was free (TODO -316, 2026-10-11).
   */
  spent?: SpentUsage;
  /** Actual execution machine when a CLI can switch mid-attempt. */
  executionPlace?: string;

  constructor(detail: ProviderError, message: string) {
    super(message);
    this.detail = detail;
    this.name = 'ProviderFailure';
  }
}

/** Tokens a run consumed, in the agent loop's tally shape. */
export interface SpentUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedTokens: number;
  readonly model: string;
}

/** Any thrown error, with the spend `attachSpent` put on it. */
type CarriesSpend = { spent?: SpentUsage };

/**
 * Add a run's tally to whatever it is throwing, so the spend leaves with it.
 *
 * Any error, not only a ProviderFailure: a tool or a state read throwing out
 * of the loop ends a run that was paid for just the same. Added to what is
 * already there -- an inner run's spend not yet charged -- because the two
 * tallies are different calls. A layer that CHARGES takes the spend off with
 * `takeSpent`, so an outer loop the error passes through afterwards adds only
 * its own steps and nothing is billed twice.
 *
 * Known limit: a sum keeps ONE model (the outer one), so an inner run on a
 * different model would be priced at the outer rate. No loop nests inside
 * another's `send` today; the first one that does should keep a spend per
 * model here instead of summing.
 */
export function attachSpent(e: unknown, t: SpentUsage | undefined): void {
  if (t === undefined || (t.inputTokens <= 0 && t.outputTokens <= 0)) return;
  if (typeof e !== 'object' || e === null) return;
  const prev = (e as CarriesSpend).spent;
  (e as CarriesSpend).spent = {
    inputTokens: t.inputTokens + (prev?.inputTokens ?? 0),
    outputTokens: t.outputTokens + (prev?.outputTokens ?? 0),
    cachedTokens: t.cachedTokens + (prev?.cachedTokens ?? 0),
    model: t.model !== '' ? t.model : (prev?.model ?? ''),
  };
}

/**
 * What a thrown error says was spent before it, or undefined when nothing was.
 * Read-only: for a record. To CHARGE it, use `takeSpent`.
 */
export function spentOf(e: unknown): SpentUsage | undefined {
  if (typeof e !== 'object' || e === null) return undefined;
  const s = (e as CarriesSpend).spent;
  return s !== undefined && (s.inputTokens > 0 || s.outputTokens > 0) ? s : undefined;
}

/**
 * The spend to charge, taken OFF the error so no later catch charges it again.
 * Every catch that bills a failed run uses this (TODO -316).
 */
export function takeSpent(e: unknown): SpentUsage | undefined {
  const s = spentOf(e);
  if (s !== undefined) delete (e as CarriesSpend).spent;
  return s;
}

export interface Provider {
  readonly id: string;
  /** Human-facing name. Optional so a test double need not invent one. */
  readonly label?: string;
  /** Capabilities a job can require. Routing filters on these before ranking. */
  readonly capabilities: readonly string[];
  /**
   * `signal` is Stop: when it aborts, the call should end as soon as it can --
   * a CLI kills its process tree, an HTTP call cancels the request. Optional,
   * so a test double need not honour it; the loop stops waiting either way.
   */
  send(messages: readonly Message[], tools: readonly ToolDefinition[], system: string, signal?: AbortSignal): Promise<Turn>;
  /**
   * The same provider, pinned to one model and one reasoning depth.
   *
   * How a turn gets "Sonnet at low" rather than whatever the provider's default
   * is. Optional so a test double need not implement it; a provider without it
   * is simply used as it is, which is what every turn did before tiers existed.
   */
  at?(tuning: Tuning): Provider;
}

/**
 * How hard a piece of work is, and therefore how strong a model it deserves.
 *
 * Three rungs, and deliberately no cheap one. The owner's rule (2026-09-24):
 * no Haiku-class model does any work, at any vendor. A light request gets the
 * vendor's MAIN model thinking less, never a smaller model -- see `Effort`.
 */
export type ModelTier = 'standard' | 'hard' | 'frontier';

/**
 * How long a model thinks before answering. One vocabulary for every vendor;
 * each wire translates it into its own field (see `effortFields`).
 */
export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export interface Tuning {
  readonly model: string;
  readonly effort?: Effort;
  /** The model is the person's pick for this one message, not the class's rung. */
  readonly manual?: true;
  /**
   * A sign-in probe targets the configured machine, or this computer when explicitly requested.
   */
  readonly probe?: true | 'local';
}

/**
 * The words of a refused MODEL, never of a refused account: Claude CLI
 * (measured 2026-11-11 with an unknown id) and the hub's decideRun. Only a
 * manual pick that hits one of these goes back to Auto (router.ts).
 */
const MODEL_REFUSED = /There's an issue with the selected model|is not one the hub runs|does not run on (?:Claude|Codex)/;
export function modelRefused(text: string): boolean {
  return MODEL_REFUSED.test(text);
}

/**
 * A small, cheap model: the Haiku class, under each vendor's own name.
 *
 * Refused everywhere -- in the tier map, in a model typed into Settings, in a
 * call already on its way. Matched per SEGMENT of the id, never as a
 * substring: `gemini` contains `mini`, and a substring test would ban the one
 * vendor whose name happens to include it.
 *
 * "mini" and "flash" are borderline -- stronger than a Haiku, weaker than the
 * vendor's main line. The rule for a borderline case is the same as for
 * routing: when unsure, go up. So they are banned too.
 */
const SMALL_SEGMENTS = new Set(['haiku', 'nano', 'mini', 'flash', 'lite', 'highspeed']);

/**
 * Gemini Flash from 3.6 up is NOT small, by measurement rather than by name.
 *
 * Google has shipped no Pro since 3.1 (3.5 Pro is announced and unreleased),
 * and its Flash line overtook it. Artificial Analysis Intelligence Index,
 * v4.1.1, one scale, 2026-10-02: 3.8 Flash 59 · 3.7 Flash 56 · 3.6 Flash 50 ·
 * 3.1 Pro 48. A rule that banned the word "flash" was banning the strongest
 * Gemini the subscription offers, and the owner asked why (2026-10-02).
 * Flash-Lite stays small; so does any Flash below 3.6.
 */
const GEMINI_FLASH_NOT_SMALL = /^gemini-(\d+)\.(\d+)-flash(?:-(?:low|medium|high))?(?:-preview)?$/;

/**
 * Ids the owner allowed BY NAME despite a small-sounding segment.
 *
 * kimi-for-coding-highspeed is K2.7 Code -- a full Kimi line one version behind
 * K2.8, not a cut-down model. The owner lifted its 2026-09-24 ban on 2026-10-02
 * so Kimi's three levels can be three different models. Measured that day: it
 * answers 200 with and without reasoning_effort low/medium/high.
 */
const ALLOWED_BY_OWNER = new Set(['kimi-for-coding-highspeed', 'k3.1-pro-highspeed']);

export function isSmallModel(model: string): boolean {
  const id = model.toLowerCase();
  if (ALLOWED_BY_OWNER.has(id)) return false;
  const flash = GEMINI_FLASH_NOT_SMALL.exec(id);
  if (flash !== null) {
    const major = Number(flash[1]);
    const minor = Number(flash[2]);
    if (major > 3 || (major === 3 && minor >= 6)) return false;
  }
  return id.split(/[-_.:/\s]+/).some((seg) => SMALL_SEGMENTS.has(seg));
}

/** Weakest to strongest. */
export const TIER_ORDER: readonly ModelTier[] = ['standard', 'hard', 'frontier'];

/**
 * The model a provider should run at a tier, or null when it has none it may run.
 *
 * A vendor without that exact rung goes UP to the next one it has, never down;
 * a vendor with nothing at or above it runs its strongest. Anything small is
 * skipped as if it were not listed, and the pinned `model` is the last resort
 * -- also only if it is not small.
 */
export function modelFor(cfg: ProviderConfig, tier: ModelTier): string | null {
  const ok = (m: string | undefined): m is string => m !== undefined && m !== '' && !isSmallModel(m);
  const tiers = cfg.tiers ?? {};
  const from = TIER_ORDER.indexOf(tier);
  for (const t of TIER_ORDER.slice(from)) {
    const m = tiers[t];
    if (ok(m)) return m;
  }
  for (const t of [...TIER_ORDER].reverse()) {
    const m = tiers[t];
    if (ok(m)) return m;
  }
  return ok(cfg.model) ? cfg.model : null;
}

export interface ProviderConfig {
  readonly id: string;
  /** Shown in the UI. The id is for routing; this is for humans. */
  readonly label: string;
  /**
   * How the vendor is reached. `cli` is the owner's SUBSCRIPTION through the
   * vendor's own CLI (cli-provider.ts); the other three are HTTP APIs paid per
   * token with a key, and only providers in KEY_FUNDED may use one.
   */
  readonly wire: 'anthropic' | 'openai-compat' | 'gemini' | 'cli';
  /** Chat models on this transport can publish incremental answer text. */
  readonly chatStream?: boolean;
  /** Which CLI, when `wire` is 'cli'. */
  readonly cli?: CliKind;
  readonly baseUrl: string;
  readonly model: string;
  /**
   * The same provider at several strengths.
   *
   * Routing used to pick a PROVIDER and stop there. `classify.ts` sends light
   * work to the cheapest provider under a comment promising "the cheapest that
   * will not embarrass itself" -- and then calls that provider's most EXPENSIVE
   * model, because one model id was all a provider had. Horizontal selection
   * with no vertical axis.
   *
   * Every id below was called once, live, on this machine's own keys before it
   * was written here. That is not ceremony: a DeepSeek flash id was in the
   * provider's own published model list and answered 404 "account has not
   * activated" on this account (2026-09). Taking ids from a catalogue rather than from a
   * call would have made the cheap tier fail silently on that one provider.
   *
   * A tier a provider does not have is ABSENT, never guessed at: `modelFor`
   * climbs to the next rung this vendor does have, never down.
   *
   * Every turn reads this map (2026-09-24). `model` is what runs when no tier
   * was asked for -- a test double, an old caller.
   */
  readonly tiers?: Partial<Record<ModelTier, string>>;
  /** The light class's own model (it shares the standard tier otherwise); only used when no rung is forced. */
  readonly lightModel?: string;
  /**
   * Environment variable NAMES that may hold the key, in order of preference.
   * A list rather than one name because this machine's vault predates the
   * daemon: the Anthropic key is stored as `ANTROPHIC` and the OpenAI one as
   * `OPEN_AI`. Measured 2026-09-18 -- the daemon asked for ANTHROPIC_API_KEY,
   * found nothing, and silently offered neither provider while both keys existed.
   */
  readonly keyEnv: readonly string[];
  readonly maxTokens: number;
  /**
   * Which output-budget field this endpoint accepts. OpenAI-compatible only.
   * Defaults to `max_tokens`; newer OpenAI models require the other and reject
   * both being present.
   */
  readonly tokenField?: 'max_tokens' | 'max_completion_tokens';
  readonly capabilities: readonly string[];
  /**
   * What this model can actually SEE, decided once per provider and acted on
   * in one place (media.ts, around `send`).
   *
   * `native`: the bytes go to the model. `describe`: the model cannot see this
   * kind of media; it gets a labelled description another model wrote.
   * `frames`: video as still frames (ffmpeg), for a model that sees images.
   *
   * Absent: `mediaOf` gives the wire's default -- images native, video as
   * frames -- which is what an unmeasured model got before, minus raw video.
   * Every value written below was measured live on 2026-10-02 with a two-colour
   * image, a red-then-blue clip and a no-media control. DeepSeek answered 200
   * and "NO IMAGE": it ignored the picture without a word, which is the reason
   * this field exists.
   */
  readonly media?: MediaCapability;
  /**
   * How this vendor takes a reasoning depth, and the value for each of ours.
   * Absent means none is sent: the model thinks as much as it does by default.
   */
  readonly reasoning?: {
    readonly field: 'output_config' | 'reasoning_effort' | 'thinkingConfig';
    readonly values: Partial<Record<Effort, string>>;
  };
}

/**
 * Classify a failed response. The distinction is load-bearing for routing: a
 * rate limit means try another provider, a task failure means try again here.
 * Treating them alike produces endless model rotation on a broken task.
 */
function classify(status: number, retryAfter: string | null, body: string): ProviderError {
  if (status === 429) {
    const secs = retryAfter === null ? NaN : Number(retryAfter);
    return { kind: 'rate_limit', retryAfterMs: Number.isFinite(secs) ? secs * 1000 : null };
  }
  if (status === 402) return { kind: 'auth', reason: 'payment required' };
  if ((status === 401 || status === 403) && /"code"\s*:\s*"(?:subscription_expired|inactive_subscription)"/i.test(body))
    return { kind: 'auth', reason: 'subscription expired' };
  if (status === 403) return { kind: 'auth', reason: 'provider denied permission' };
  if (status === 401) return { kind: 'auth' };
  if (status >= 500) return { kind: 'transient', status };
  return { kind: 'fatal', message: `HTTP ${status}: ${body.slice(0, 400)}` };
}

/**
 * Where a key VALUE may be looked up, besides the environment.
 *
 * A function rather than an imported module, so `providers.ts` keeps knowing
 * nothing about encryption, DPAPI or files -- and so a test can supply a plain
 * Map without a credential store existing. Installed once at boot by the daemon.
 *
 * Null until then, which is the correct default: with nothing installed the
 * behaviour is exactly what it was before this seam existed.
 */
type KeyLookup = (name: string) => string | null;
let keyLookup: KeyLookup | null = null;

/**
 * Teach this module to consult the credential store.
 *
 * The store wins over the environment when both hold a name, because the store
 * is the operator typing a key into the UI just now, and the environment is
 * whatever the launch script injected minutes or days ago. The newer, explicit
 * intent is the right one -- and the status endpoint reports WHICH source is
 * live, so the losing value is never a silent surprise.
 */
export function useKeyLookup(lookup: KeyLookup | null): void {
  keyLookup = lookup;
}

/** The value behind one key name, store first, then the environment, or null. */
export function lookupKey(name: string): string | null {
  const stored = keyLookup === null ? null : keyLookup(name);
  if (stored !== null && stored !== '') return stored;
  const env = process.env[name];
  return env === undefined || env === '' ? null : env;
}

/** Where a resolved key came from, so the UI can say so. */
export type KeySource = 'store' | 'env';

/**
 * Which source answers for ONE key name, or null when neither does.
 *
 * The per-provider answer below is this, looped over a provider's names. Split
 * out because not everything that spends a key is a provider: dictation reads
 * its own name (voice.ts) and still has to tell the operator whether the key it
 * is using was typed into Settings or injected at launch -- without that, a key
 * saved in the panel and a stale one in the environment look identical.
 */
export function keySourceFor(name: string): KeySource | null {
  const stored = keyLookup === null ? null : keyLookup(name);
  if (stored !== null && stored !== '') return 'store';
  const env = process.env[name];
  return env === undefined || env === '' ? null : 'env';
}

/** The first of a provider's key names that is actually set, or null. */
export function resolveKeyName(cfg: ProviderConfig): string | null {
  for (const name of cfg.keyEnv) {
    if (lookupKey(name) !== null) return name;
  }
  return null;
}

/**
 * Which source answered for a provider's key, or null when none did.
 *
 * Reported in the status endpoint because "ready" alone hides the one confusion
 * this design can cause: a key typed in the UI while a stale one sits in the
 * environment. Without this the operator cannot tell which is being used.
 */
export function resolveKeySource(cfg: ProviderConfig): KeySource | null {
  for (const name of cfg.keyEnv) {
    const stored = keyLookup === null ? null : keyLookup(name);
    if (stored !== null && stored !== '') return 'store';
    const env = process.env[name];
    if (env !== undefined && env !== '') return 'env';
  }
  return null;
}

/**
 * The only providers that may be reached with an API key.
 *
 * The owner's rule (2026-09-24): work runs on subscriptions. DeepSeek has no
 * subscription, so it is billed per token; Kimi For Coding's key IS its
 * subscription (prepaid). Everything else -- Claude, GPT, Gemini -- must never
 * be called with a key, even if one is present in the environment or the
 * store: a key found by accident is still a per-token bill nobody chose.
 */
export const KEY_FUNDED: ReadonlySet<string> = new Set(['kimi', 'deepseek']);

/**
 * Extra ids allowed a key -- for TESTS of the HTTP dialects only.
 *
 * The anthropic/openai/gemini wires still exist (Kimi and DeepSeek use the
 * openai one, and an operator may add a key-funded vendor), and their dialect
 * tests must keep running. Nothing in the daemon calls this; the pattern is the
 * same as `clearKnownSecrets`. Returns the function that undoes it.
 */
const testPermitted = new Set<string>();
export function permitKeysForTests(ids: readonly string[]): () => void {
  for (const id of ids) testPermitted.add(id);
  return () => {
    for (const id of ids) testPermitted.delete(id);
  };
}

/**
 * Allowed a key although it is not work: dictation.
 *
 * KEY_FUNDED above is about WORKERS -- who may be paid per token to DO the work.
 * Dictation is not a worker: it is one short call per recording, made only while
 * the owner holds the microphone, and it replaces typing rather than replacing a
 * subscription. It went off with everything else on 2026-09-24 (TODO -138) and
 * the owner asked for it back on 2026-09-26.
 *
 * Kept OUT of KEY_FUNDED deliberately: the refusal a chat provider shows still
 * reads "only DeepSeek and Kimi may use one", which stays true of the WORK, and
 * nothing here lets Gemini answer a turn with a key.
 *
 * `web-research` joins it for the same shape of reason (research.ts): grounded
 * search is a short, bounded call the daemon itself makes through the Gemini
 * API -- never a worker answering a turn with the key -- and it is capped per
 * session besides. Read `mayUseKey('web-research')`, never `mayWorkerUseKey`.
 */
const KEY_ALLOWED_NOT_WORK: ReadonlySet<string> = new Set(['voice', 'web-research']);

/**
 * May this id spend an API key as a WORKER -- to DO the work?
 *
 * This is the question `availability()` and `requireKey()` ask, and it does NOT
 * include the dictation allowance. Ids are NOT a closed set: an entry in
 * `state/providers.json` may name any id matching /^[a-z0-9][a-z0-9-]*$/, so a
 * provider calling itself `voice` would otherwise be offered as a routable
 * worker -- and skip host pinning with it, since KEY_FUNDED_HOSTS pins only the
 * KEY_FUNDED ids. Found 2026-09-26 by reading this change as someone else's PR,
 * before it was committed: widening `mayUseKey` for dictation had widened the
 * worker gate too.
 */
export function mayWorkerUseKey(id: string): boolean {
  return KEY_FUNDED.has(id) || testPermitted.has(id);
}

/**
 * May this id spend an API key at all -- for the work, or for the one thing
 * that is NOT the work?
 *
 * Only dictation asks this (voice.ts). Nothing that routes a turn may.
 */
export function mayUseKey(id: string): boolean {
  return mayWorkerUseKey(id) || KEY_ALLOWED_NOT_WORK.has(id);
}

/** The only host each key-funded provider may send its key to. */
const KEY_FUNDED_HOSTS: Readonly<Record<string, string>> = {
  kimi: 'api.kimi.com',
  deepseek: 'api.deepseek.com',
};

function safeHost(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

/**
 * Can this provider be offered right now, and if not, why -- in the owner's terms.
 */
export function availability(cfg: ProviderConfig): { readonly ok: true } | { readonly ok: false; readonly why: string } {
  if (cfg.wire === 'cli') {
    if (cfg.cli === undefined) return { ok: false, why: 'no CLI named for this provider' };
    // Claude on the hub (hub-client.ts): this computer's own CLI is not used.
    if (cfg.cli === 'claude' && currentHubTarget(lookupKey) !== null) return { ok: true };
    // Codex too, when this computer has no usable one of its own (cli-provider codexRunsOnHub).
    if (cfg.cli === 'codex' && currentHubTarget(lookupKey) !== null && cliAvailability.unusable('codex')) return { ok: true };
    // And Gemini (cli-provider agyRunsOnHub): a member needs no Google sign-in of their own.
    if (cfg.cli === 'agy' && currentHubTarget(lookupKey) !== null && cliAvailability.unusable('agy')) return { ok: true };
    const snap = cliAvailability.snapshot(cfg.cli);
    if (snap === undefined) return { ok: true };
    if (snap.state === 'unavailable') return { ok: false, why: snap.why };
    // Only slow to re-check, but the last real answer was "not signed in".
    const refused = cliAvailability.refusal(snap);
    return refused === null ? { ok: true } : { ok: false, why: refused };
  }
  // A built-in subscription provider that an override in Settings moved onto a
  // key wire would quietly start billing per token. Said, and refused.
  const builtIn = KNOWN_PROVIDERS.find((k) => k.id === cfg.id);
  if (builtIn?.wire === 'cli') {
    return { ok: false, why: `an override in Settings moved ${cfg.id} off its subscription CLI onto an API -- remove it; ${cfg.id} runs on its subscription only` };
  }
  if (!mayWorkerUseKey(cfg.id)) {
    return { ok: false, why: `not used: ${cfg.id} is not called with an API key -- only ${[...KEY_FUNDED].join(' and ')} may use one` };
  }
  // The key-funded ids are pinned to their own endpoints, so an override that
  // keeps the id and points it elsewhere cannot spend the key on another vendor.
  const host = KEY_FUNDED_HOSTS[cfg.id];
  if (host !== undefined && !safeHost(cfg.baseUrl).endsWith(host)) {
    return { ok: false, why: `${cfg.id} may only call ${host} with its key; this entry points at ${safeHost(cfg.baseUrl) || '(nothing)'}` };
  }
  return resolveKeyName(cfg) !== null || keyViaHub(cfg) !== null
    ? { ok: true }
    : { ok: false, why: `no key: save one in Settings, or set ${cfg.keyEnv.join(' or ')} in the environment` };
}

/**
 * The team hub that makes this key-funded provider's calls with ITS key
 * (hub.ts /hub/proxy), for a computer with no key of its own; null when this
 * computer has the key, or no hub. The owner's key never comes here.
 */
export function keyViaHub(cfg: ProviderConfig): HubTarget | null {
  if (!KEY_FUNDED.has(cfg.id) || resolveKeyName(cfg) !== null) return null;
  return currentHubTarget(lookupKey);
}

/** Base URL and bearer for an OpenAI-compatible call: the hub's forwarder when keyViaHub, the vendor otherwise. */
async function openAiEndpoint(cfg: ProviderConfig): Promise<{ base: string; token: string }> {
  const hub = keyViaHub(cfg);
  if (hub === null) return { base: cfg.baseUrl, token: requireKey(cfg) };
  const token = hub.fresh !== undefined ? await hub.fresh() : hub.token;
  if (token === null) throw new ProviderFailure({ kind: 'auth', reason: 'Senka Cloud sign-in expired' }, `${cfg.id}: the Senka Cloud sign-in expired; sign in again to use ${cfg.id} through the team server`);
  return { base: `${hub.url}/hub/proxy/${cfg.id}`, token };
}

function requireKey(cfg: ProviderConfig): string {
  // Checked on the way out as well as when the list is built: a provider
  // object created any other way still cannot spend a key it is not allowed.
  if (!mayWorkerUseKey(cfg.id)) {
    throw new ProviderFailure(
      { kind: 'fatal', message: `${cfg.id} may not use an API key` },
      `${cfg.id}: refused to call with an API key -- only ${[...KEY_FUNDED].join(' and ')} may use one; ${cfg.id} runs on its subscription or not at all.`,
    );
  }
  const name = resolveKeyName(cfg);
  if (name === null) {
    throw new ProviderFailure(
      { kind: 'auth' },
      `${cfg.id}: none of ${cfg.keyEnv.join(', ')} is set. Save one in Settings, or launch the daemon through secrets.ps1 run -Keys <name>.`,
    );
  }
  return lookupKey(name) as string;
}

/**
 * A URL safe to put in an error, a log or a screenshot.
 *
 * Gemini takes its API key in the QUERY STRING, so the plain URL is a secret.
 * Measured 2026-09-18: a 400 from Gemini produced an error message containing
 * the live key, which was then written to the session log on disk and shown in
 * the UI. Redacting at the point of formatting is the only reliable place --
 * every caller that touches the URL would otherwise have to remember.
 */
export function safeUrl(url: string): string {
  try {
    const u = new URL(url);
    for (const k of [...u.searchParams.keys()]) {
      // Anything that looks like a credential, not a fixed list: vendors add
      // parameters, and a list that must be updated is a list that will be out
      // of date the day a vendor changes.
      if (/key|token|secret|auth|sig|password/i.test(k)) u.searchParams.set(k, 'REDACTED');
    }
    return u.toString();
  } catch {
    // Not a parseable URL: return nothing rather than risk passing the original
    // through. A missing URL costs a debugging hop; a leaked key costs a key.
    return '(url withheld)';
  }
}

/**
 * Redact credentials anywhere inside a free-text message.
 *
 * `safeUrl` handles a URL you are holding; this handles a string that MIGHT
 * contain one -- an exception from fetch, a vendor's error body, anything on
 * its way to a log. It is deliberately blunt: a false positive costs a
 * debugging hop, a miss costs a key.
 */
/**
 * Exact values known to be secrets, scrubbed by literal match.
 *
 * The patterns below recognise a SHAPE -- `sk-...`, `AIza...`, a key-ish query
 * parameter. A key an operator typed into the UI need not have any of those
 * shapes: a vendor may issue a bare hex string, and several do. Those would sail
 * straight through pattern matching into a log file.
 *
 * So the store's values are registered here and matched literally. Held longest
 * first, so a key that contains another as a prefix is scrubbed whole rather
 * than leaving a tail behind.
 */
let knownSecrets: readonly string[] = [];

/** For a process that must redact without this one (bg-host.mjs). Only ever passed through a pipe. */
export const knownSecretValues = (): readonly string[] => knownSecrets;

/**
 * Tell the redactor the exact values it must never let through.
 *
 * Called by the daemon whenever the store changes. Values shorter than 8
 * characters are ignored on purpose: a short string appears inside ordinary
 * text, and scrubbing it would corrupt every message that happens to contain it
 * while protecting something too weak to be a real credential anyway.
 */
export function useKnownSecrets(values: readonly string[]): void {
  // PURELY additive. A value that was once a secret never stops being one for
  // logging: a key deleted from the store while a request that captured it is
  // still in flight would otherwise have its error formatted after the refresh
  // with the value no longer listed -- and a bare-hex vendor key, the exact case
  // this list exists for, matches no shape pattern.
  //
  // An empty list must NOT clear, or deleting the last remaining key -- which
  // sends exactly `[]` -- would undo this for the one key most likely to be in
  // flight. Clearing is a separate, test-only call.
  knownSecrets = [...new Set([...knownSecrets, ...values.filter((v) => v.length >= 8)])].sort(
    (a, b) => b.length - a.length,
  );
}

/**
 * Forget every registered secret.
 *
 * For tests only: module-level state left behind leaks one test file's values
 * into the next. Nothing in the daemon calls this, and nothing should -- see the
 * reason `useKnownSecrets` never shrinks.
 */
export function clearKnownSecrets(): void {
  knownSecrets = [];
}

/**
 * Values of credential-named environment variables, for `useKnownSecrets`.
 *
 * The daemon is started through `secrets.ps1 run -Keys ...`, so the vault's keys
 * (KIMI_CODING_API_KEY, DEEPSEEK_API_KEY, FABLE_TOKEN, GOOGLE_AI_API_KEY, ...)
 * live in its environment, not in Senka's own store -- which is empty on the
 * owner's machine. Until 2026-10-25 nothing told the redactor about them, so a
 * worker's `secrets.ps1 export` printed four of them straight into a session.
 */
export function envSecretValues(env: Readonly<Record<string, string | undefined>>): string[] {
  const named = /(^|_)(API_?KEY|KEY|TOKEN|SECRET|PASSWORD|PAT)$/i;
  return Object.entries(env)
    .filter(([k, v]) => named.test(k) && typeof v === 'string' && v.length >= 16)
    .map(([, v]) => v as string);
}

/**
 * Only the registered literal values, none of the shape patterns.
 *
 * For text a worker goes on to act on (a file it read, a command's output): a
 * shape pattern would rewrite a test fixture's fake `sk-...` and make the next
 * edit's old text match nothing. A real key value never belongs there.
 */
export function redactKnown(text: string): string {
  let out = text;
  for (const secret of knownSecrets) if (out.includes(secret)) out = out.split(secret).join('REDACTED');
  return out;
}

export function redact(text: string): string {
  let out = text;
  // Literal values first: a known key must not survive because its shape was
  // unfamiliar to the patterns below.
  for (const secret of knownSecrets) out = out.split(secret).join('REDACTED');
  return out
    .replace(/([?&](?:[a-z_]*(?:key|token|secret|auth|sig|password)[a-z_]*)=)[^&\s"']+/gi, '$1REDACTED')
    // Vendor key shapes that travel in headers or bodies rather than URLs.
    .replace(/\b(sk-[A-Za-z0-9_-]{16,}|AIza[A-Za-z0-9_-]{20,})\b/g, 'REDACTED');
}

async function post(url: string, headers: Record<string, string>, body: unknown, signal?: AbortSignal): Promise<unknown> {
  return (await request(url, headers, body, signal)).json();
}

/**
 * The same call streamed (`stream: true`), each answer piece passed to
 * `onText` as it arrives; returns the body the plain call would have, so
 * usage and reasoning are read the same way (Chat for Kimi and DeepSeek).
 */
export async function postStreamed(url: string, headers: Record<string, string>, body: Record<string, unknown>, onText: (text: string) => void, signal?: AbortSignal): Promise<unknown> {
  const res = await request(url, headers, { ...body, stream: true, stream_options: { include_usage: true } }, signal);
  // Some compatible servers answer a stream request with a single JSON body.
  if (res.headers.get('content-type')?.includes('application/json')) return res.json();
  let complete = false;
  let content = '';
  let reasoning = '';
  let finish: string | undefined;
  let usage: unknown;
  const calls = new Map<number, { id: string; type: 'function'; function: { name: string; arguments: string } }>();
  let rest = '';
  const take = (line: string): void => {
    if (!line.startsWith('data:')) return;
    const data = line.slice(5).trim();
    if (data === '[DONE]') {
      complete = true;
      return;
    }
    if (!data) return;
    let c: { usage?: unknown; choices?: { delta?: { content?: unknown; reasoning_content?: unknown; reasoning?: unknown; tool_calls?: (OpenAIToolCall & { index: number })[] }; finish_reason?: unknown; usage?: unknown }[] };
    try {
      c = JSON.parse(data) as typeof c;
    } catch {
      throw new Error('Invalid chat stream event');
    }
    if ('error' in c) throw new Error('The provider interrupted the chat stream');
    const ch = c.choices?.[0];
    // Kimi puts the usage in the last choice, DeepSeek beside the choices.
    if (c.usage != null) usage = c.usage;
    else if (ch?.usage != null) usage = ch.usage;
    if (typeof ch?.finish_reason === 'string') finish = ch.finish_reason;
    // Function arguments arrive as JSON fragments, sometimes interleaved between calls.
    for (const part of ch?.delta?.tool_calls ?? []) {
      const call = calls.get(part.index) ?? { id: '', type: 'function' as const, function: { name: '', arguments: '' } };
      call.id += part.id ?? '';
      call.function.name += part.function?.name ?? '';
      call.function.arguments += part.function?.arguments ?? '';
      calls.set(part.index, call);
    }
    const r = ch?.delta?.reasoning_content ?? ch?.delta?.reasoning;
    if (typeof r === 'string') reasoning += r;
    if (typeof ch?.delta?.content === 'string' && ch.delta.content !== '') {
      content += ch.delta.content;
      onText(ch.delta.content);
    }
  };
  const decoder = new TextDecoder();
  for await (const chunk of res.body ?? []) {
    rest += decoder.decode(chunk as Uint8Array, { stream: true });
    const lines = rest.split('\n');
    rest = lines.pop() ?? '';
    for (const l of lines) take(l.trim());
  }
  take((rest + decoder.decode()).trim());
  if (!complete && !finish) throw new Error('Incomplete chat stream');
  return {
    choices: [{ message: { content, ...(calls.size ? { tool_calls: [...calls.values()] } : {}), ...(reasoning !== '' ? { reasoning_content: reasoning } : {}) }, ...(finish !== undefined ? { finish_reason: finish } : {}) }],
    ...(usage !== undefined ? { usage } : {}),
  };
}

async function request(url: string, headers: Record<string, string>, body: unknown, signal?: AbortSignal): Promise<Response> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
    ...(signal !== undefined ? { signal } : {}),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    // The vendor's own message carries the actual reason; the URL alone says
    // only that something was refused.
    throw new ProviderFailure(
      classify(res.status, res.headers.get('retry-after'), text),
      // The body is redacted too: some vendors echo the request, key included.
      `${safeUrl(url)} -> ${res.status}${text === '' ? '' : `: ${redact(text.slice(0, 400))}`}`,
    );
  }
  return res;
}

// ---------------------------------------------------------------- anthropic

interface AnthropicBlock {
  type: string;
  text?: string;
  id?: string;
  name?: string;
  input?: Record<string, unknown>;
}

/**
 * Exported so the shape can be MEASURED rather than asserted about its source.
 *
 * Measured 2026-09-20: tests that matched the source text of these three
 * functions were all green while not one of them put an image on the wire.
 * A test that reads code cannot tell you the code runs.
 */
export function toAnthropic(messages: readonly Message[]): unknown[] {
  const out: unknown[] = [];
  for (const m of messages) {
    if (m.role === 'tool') {
      // Anthropic is the one wire that takes an image INSIDE the tool_result:
      // its content may be an array of blocks. So the pixels stay attached to
      // the result they came from, and no synthetic user message is needed.
      const inner: string | unknown[] =
        m.images !== undefined && m.images.length > 0
          ? [
              ...(m.content !== '' ? [{ type: 'text', text: m.content }] : []),
              ...m.images.map((img) => ({
                type: 'image',
                source: { type: 'base64', media_type: img.mime, data: img.base64 },
              })),
            ]
          : m.content;
      out.push({
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: m.toolCallId, content: inner }],
      });
      continue;
    }
    // The turn as Claude sent it -- thinking blocks, signatures and all. Checked
    // first: rebuilding it from text and tool_use drops the thinking the API
    // requires back, and the next request of the tool loop is refused. Another
    // wire's native turn (Kimi's openai-compat) falls through to the rebuild.
    if (m.role === 'assistant' && m.native?.wire === 'anthropic' && hasNativeContent(m.native)) {
      out.push({ role: 'assistant', content: m.native.blocks });
      continue;
    }
    if (m.role === 'assistant' && m.toolCalls !== undefined && m.toolCalls.length > 0) {
      const blocks: unknown[] = [];
      if (m.content !== '') blocks.push({ type: 'text', text: m.content });
      for (const c of m.toolCalls) blocks.push({ type: 'tool_use', id: c.id, name: c.name, input: c.input });
      out.push({ role: 'assistant', content: blocks });
      continue;
    }

    // Images ride as blocks BEFORE the text: every vendor's own guidance puts
    // them first, and a question that refers to "this" reads correctly only
    // once the thing it names has been given.
    if (m.role === 'user' && m.images !== undefined && m.images.length > 0) {
      const blocks: unknown[] = m.images.map((img) => ({
        type: 'image',
        source: { type: 'base64', media_type: img.mime, data: img.base64 },
      }));
      if (m.content !== '') blocks.push({ type: 'text', text: m.content });
      out.push({ role: 'user', content: blocks });
      continue;
    }

    out.push({ role: m.role, content: m.content });
  }
  return out;
}

const EPHEMERAL = { type: 'ephemeral' } as const;

/**
 * The system prompt as Anthropic blocks, the stable half marked for caching.
 *
 * Anthropic caches only what is marked, and only a prefix: tools, then system,
 * then messages. Marking the stable half caches tools + rules across turns;
 * the per-request memories and skills ride after it uncached, so choosing a
 * different memory costs that memory, not the 50 KB in front of it.
 */
export function anthropicSystem(system: string): unknown[] {
  const { stable, volatile } = splitSystem(system);
  const blocks: unknown[] = [];
  if (stable !== '') blocks.push({ type: 'text', text: stable, cache_control: EPHEMERAL });
  if (volatile !== '') blocks.push({ type: 'text', text: volatile });
  return blocks;
}

/**
 * Mark the end of the conversation so the next step of the same tool loop
 * reads all of it from cache. That is the expensive repeat: a loop of twenty
 * steps re-sends the whole transcript twenty times.
 *
 * Only the last USER-role message, and only a block that may carry the mark --
 * thinking blocks may not, and an assistant turn is never last in a request.
 * Anything else is left alone: a missing breakpoint costs money, a refused
 * request costs the turn.
 */
export function withMessageBreakpoint(messages: unknown[]): unknown[] {
  const last = messages[messages.length - 1] as { role?: string; content?: unknown } | undefined;
  if (last === undefined || last.role !== 'user') return messages;
  const blocks: Record<string, unknown>[] =
    typeof last.content === 'string'
      ? last.content === ''
        ? []
        : [{ type: 'text', text: last.content }]
      : Array.isArray(last.content)
        ? (last.content as Record<string, unknown>[]).map((b) => ({ ...b }))
        : [];
  const tail = blocks[blocks.length - 1];
  if (tail === undefined || !['text', 'tool_result', 'image'].includes(String(tail['type']))) return messages;
  tail['cache_control'] = EPHEMERAL;
  return [...messages.slice(0, -1), { ...last, content: blocks }];
}

function anthropicProvider(cfg: ProviderConfig, model: string, effort: Effort | undefined): Provider {
  return {
    id: cfg.id,
    label: cfg.label,
    capabilities: cfg.capabilities,
    at: (t) => createProvider(cfg, t),
    async send(messages, tools, system, signal) {
      refuseSmall(cfg, model);
      const json = (await post(
        `${cfg.baseUrl}/v1/messages`,
        { 'x-api-key': requireKey(cfg), 'anthropic-version': '2023-06-01' },
        {
          model,
          max_tokens: cfg.maxTokens,
          ...effortFields(cfg, effort),
          // Omitted rather than sent as `[]` when there is nothing to say.
          ...(system.trim() === '' ? {} : { system: anthropicSystem(system) }),
          messages: withMessageBreakpoint(toAnthropic(messages)),
          tools: tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters })),
        },
        signal,
      )) as { content?: AnthropicBlock[]; stop_reason?: string };

      const blocks = json.content ?? [];
      const text = blocks.filter((b) => b.type === 'text').map((b) => b.text ?? '').join('');
      const toolCalls = blocks
        .filter((b) => b.type === 'tool_use')
        .map((b) => ({ id: b.id ?? '', name: b.name ?? '', input: b.input ?? {} }));

      return {
        usage: usageFrom('anthropic', json),
        model,
        text,
        toolCalls,
        // Only when there is something the rebuild would lose: a thinking or
        // redacted_thinking block. A plain text/tool_use turn replays fine
        // either way, and leaving it off keeps transcripts unchanged.
        ...(blocks.some((b) => b.type === 'thinking' || b.type === 'redacted_thinking')
          ? { native: { wire: 'anthropic' as const, blocks } }
          : {}),
        stop: toolCalls.length > 0 ? 'tools' : json.stop_reason === 'max_tokens' ? 'length' : 'end',
      };
    },
  };
}

// ------------------------------------------------------------ openai-compat

interface OpenAIToolCall {
  id?: string;
  function?: { name?: string; arguments?: string };
}

/**
 * One attachment as this dialect's content part. A video is `video_url`, the
 * same data-URL shape: measured 2026-10-02 on Kimi k3, a 26 MB mp4 sent this
 * way was watched ("red blue"). Only a provider whose media capability says
 * `video: 'native'` is ever handed one (media.ts); the rest get frames.
 */
function openAiPart(img: Attachment): unknown {
  const url = `data:${img.mime};base64,${img.base64}`;
  return isVideo(img.mime) ? { type: 'video_url', video_url: { url } } : { type: 'image_url', image_url: { url } };
}

export function toOpenAI(
  messages: readonly Message[],
  system: string,
  opts: { readonly replayReasoning?: boolean } = {},
): unknown[] {
  const out: unknown[] = [{ role: 'system', content: flatSystem(system) }];
  for (const m of messages) {
    if (m.role === 'tool') {
      // The tool message itself is text only -- this dialect rejects an image
      // part inside a `tool` role. The pixels follow as a separate user turn,
      // which is the only place the schema allows an image_url. The tool text
      // still names what the picture is, so the two read as one result.
      out.push({ role: 'tool', tool_call_id: m.toolCallId, content: m.content });
      if (m.images !== undefined && m.images.length > 0) {
        out.push({
          role: 'user',
          content: m.images.map(openAiPart),
        });
      }
      continue;
    }
    // The turn as its vendor sent it -- reasoning, tool calls, all -- so that
    // replaying the exact blocks to the SAME wire loses nothing the model needs
    // to continue. Checked BEFORE the toolCalls rebuild: the rebuild would
    // drop reasoning_content, and a reasoning model that cannot see its own
    // past reasoning re-derives it from prose after every fold (2026-10-27
    // Kimi stall).
    // Kimi and DeepSeek (`replayReasoning`): DeepSeek's API answers 400 when a
    // request with tools does not pass back the reasoning_content of earlier
    // turns (api-docs.deepseek.com, Thinking Mode). Others: the plain rebuild.
    if (
      opts.replayReasoning === true &&
      m.role === 'assistant' &&
      m.native?.wire === 'openai-compat' &&
      hasNativeContent(m.native)
    ) {
      const raw = m.native.blocks as Record<string, unknown>;
      out.push({
        role: 'assistant',
        content: (raw['content'] as string | null | undefined) ?? null,
        ...(raw['tool_calls'] !== undefined ? { tool_calls: raw['tool_calls'] } : {}),
        ...(raw['reasoning_content'] !== undefined ? { reasoning_content: raw['reasoning_content'] } : {}),
      });
      continue;
    }
    if (m.role === 'assistant' && m.toolCalls !== undefined && m.toolCalls.length > 0) {
      out.push({
        role: 'assistant',
        content: m.content === '' ? null : m.content,
        tool_calls: m.toolCalls.map((c) => ({
          id: c.id,
          type: 'function',
          function: { name: c.name, arguments: JSON.stringify(c.input) },
        })),
      });
      continue;
    }

    // A data: URL, not a base64 field: this dialect carries the bytes inside
    // the URL string and takes the mime type from it, which is why the mime is
    // stored rather than guessed. Same ordering as the others -- images first.
    if (m.role === 'user' && m.images !== undefined && m.images.length > 0) {
      const parts: unknown[] = m.images.map(openAiPart);
      if (m.content !== '') parts.push({ type: 'text', text: m.content });
      out.push({ role: 'user', content: parts });
      continue;
    }

    out.push({ role: m.role, content: m.content });
  }
  return out;
}

function openAiProvider(cfg: ProviderConfig, model: string, effort: Effort | undefined): Provider {
  return {
    id: cfg.id,
    label: cfg.label,
    capabilities: cfg.capabilities,
    at: (t) => createProvider(cfg, t),
    async send(messages, tools, system, signal) {
      refuseSmall(cfg, model);
      const endpoint = await openAiEndpoint(cfg);
      const toChat = liveText.getStore();
      const json = (await (toChat !== undefined ? (u: string, h: Record<string, string>, b: Record<string, unknown>, s?: AbortSignal) => postStreamed(u, h, b, toChat, s) : post)(
        `${endpoint.base}/chat/completions`,
        { authorization: `Bearer ${endpoint.token}` },
        {
          model,
          ...effortFields(cfg, effort),
          // ONE spelling, chosen per provider. Measured 2026-09-18, all three
          // OpenAI-compatible endpoints answered 400 to the naive options:
          //   gpt-5.2  "Unsupported parameter: 'max_tokens' ... use max_completion_tokens"
          //   DeepSeek "max_tokens and max_completion_tokens cannot be set at the same time"
          // so sending both is rejected too. The field name is part of a
          // provider's dialect, not a detail the caller can paper over.
          ...(cfg.tokenField === 'max_completion_tokens'
            ? { max_completion_tokens: cfg.maxTokens }
            : { max_tokens: cfg.maxTokens }),
          messages: toOpenAI(messages, system, { replayReasoning: cfg.id === 'kimi' || cfg.id === 'deepseek' }),
          tools: tools.map((t) => ({
            type: 'function',
            function: { name: t.name, description: t.description, parameters: inlineSchemaRefs(t.parameters, t.name) },
          })),
        },
        signal,
      )) as {
        choices?: {
          message?: {
            content?: string | null;
            tool_calls?: OpenAIToolCall[];
            reasoning_content?: string | null;
            reasoning?: string | null;
          };
          finish_reason?: string;
        }[];
      };

      const choice = json.choices?.[0];
      const msg = choice?.message;
      const raw = msg?.tool_calls ?? [];
      const toolCalls: RequestedTool[] = [];
      for (const c of raw) {
        let input: Record<string, unknown> = {};
        try {
          const parsed: unknown = JSON.parse(c.function?.arguments ?? '{}');
          // `null`, a list or a bare value parse fine but are no arguments --
          // the same rule cli-provider.ts applies. Cast through, a `null` here
          // crashed the loop on its first read of the input.
          input =
            parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
              ? (parsed as Record<string, unknown>)
              : { __parse_error: c.function?.arguments ?? '' };
        } catch {
          // Malformed arguments are reported to the model as a tool error rather
          // than crashing the loop; it can correct itself on the next turn.
          input = { __parse_error: c.function?.arguments ?? '' };
        }
        toolCalls.push({ id: c.id ?? '', name: c.function?.name ?? '', input });
      }

      // A reasoning model that exhausts max_tokens on reasoning returns HTTP 200
      // with empty content and finish_reason=length -- a silent failure measured
      // on both Kimi and DeepSeek. It is surfaced as 'length', never as an answer.
      // The vendor's own message is kept as `native` so a later fold can hand the
      // exact blocks back to this wire: reasoning_content is what lets a k-class
      // model continue its own train of thought instead of re-deriving an hour
      // of work from the prose alone (2026-10-27, Kimi stall after fold).
      const reasoning = msg?.reasoning_content ?? msg?.reasoning ?? null;
      const nativeTurn =
        reasoning !== null && reasoning !== undefined && reasoning !== ''
          ? {
              wire: 'openai-compat' as const,
              blocks: {
                content: msg?.content ?? null,
                ...(raw.length > 0 ? { tool_calls: raw } : {}),
                reasoning_content: reasoning,
              } as Record<string, unknown>,
            }
          : undefined;
      return {
        usage: usageFrom('openai-compat', json),
        model,
        text: msg?.content ?? '',
        toolCalls,
        stop: toolCalls.length > 0 ? 'tools' : choice?.finish_reason === 'length' ? 'length' : 'end',
        ...(nativeTurn !== undefined ? { native: nativeTurn } : {}),
        ...(typeof reasoning === 'string' && reasoning.trim() !== '' ? { thinking: reasoning } : {}),
      };
    },
  };
}

// ------------------------------------------------------------------ gemini

interface GeminiPart {
  text?: string;
  functionCall?: { name?: string; args?: Record<string, unknown> };
  /** Opaque, required back verbatim alongside the call it arrived with. */
  thoughtSignature?: string;
}

export function toGemini(messages: readonly Message[]): unknown[] {
  const out: unknown[] = [];
  for (const m of messages) {
    if (m.role === 'tool') {
      out.push({
        role: 'user',
        parts: [{ functionResponse: { name: m.toolCallId ?? 'tool', response: { result: m.content } } }],
      });
      // Gemini's functionResponse takes no image, so the pixels follow as a
      // separate user turn with inlineData -- the same shape a pasted image
      // uses below.
      if (m.images !== undefined && m.images.length > 0) {
        out.push({
          role: 'user',
          parts: m.images.map((img) => ({ inlineData: { mimeType: img.mime, data: img.base64 } })),
        });
      }
      continue;
    }
    const parts: unknown[] = [];

    // `inlineData`, this dialect's spelling, and first in the array for the
    // same reason as the other two: the text usually refers to the image.
    for (const img of m.role === 'user' ? (m.images ?? []) : []) {
      parts.push({ inlineData: { mimeType: img.mime, data: img.base64 } });
    }

    if (m.content !== '') parts.push({ text: m.content });
    for (const c of m.toolCalls ?? []) {
      // The signature travels back attached to the same part it arrived on.
      // Gemini 3.x rejects the whole request if it is missing, so dropping it
      // here would end every multi-step turn at step two.
      parts.push({
        functionCall: { name: c.name, args: c.input },
        ...(c.signature !== undefined ? { thoughtSignature: c.signature } : {}),
      });
    }
    if (parts.length === 0) continue;
    // Gemini calls the assistant "model", and rejects any other spelling.
    out.push({ role: m.role === 'assistant' ? 'model' : 'user', parts });
  }
  return out;
}

/**
 * Strip JSON Schema keywords Gemini rejects.
 *
 * Its function-declaration parser is a strict subset of JSON Schema and answers
 * HTTP 400 for anything outside it -- measured 2026-09-18 on `$schema` and
 * `additionalProperties`, which arrive from MCP servers that publish full JSON
 * Schema. The failure names the offending field, so the fix is a filter rather
 * than a guess, but it is a DENY-list on purpose: an unknown keyword that Gemini
 * does accept should keep working rather than be silently dropped.
 */
// An ALLOW-list, not a deny-list. The first attempt denied the fields the error
// named -- `$schema`, `additionalProperties` -- and the next request failed on
// `propertyNames` instead. Chasing a strict parser one keyword at a time is an
// endless game; naming what it DOES accept ends it. Measured 2026-09-18 against
// 47 MCP tool schemas.
const GEMINI_SCHEMA_KEYS = new Set([
  'type',
  'format',
  'description',
  'nullable',
  'enum',
  'items',
  'properties',
  'required',
  'minimum',
  'maximum',
  'minItems',
  'maxItems',
  'anyOf',
]);

function cleanForGemini(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(cleanForGemini);
  if (value === null || typeof value !== 'object') return value;

  const src = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(src)) {
    if (!GEMINI_SCHEMA_KEYS.has(k)) continue;
    // `properties` is a map of NAMES to schemas: its keys are user-chosen and
    // must not be filtered, only their values cleaned.
    out[k] =
      k === 'properties' && v !== null && typeof v === 'object' && !Array.isArray(v)
        ? Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([name, sub]) => [name, cleanForGemini(sub)]))
        : cleanForGemini(v);
  }
  // A parameters object with everything stripped is still a valid empty schema;
  // Gemini rejects a bare `{}` for a declared function, so give it a shape.
  if (out['type'] === undefined && out['properties'] !== undefined) out['type'] = 'object';
  return out;
}

/**
 * A tool schema with every local `$ref` replaced by the schema it names.
 *
 * Kimi's endpoint rejects the WHOLE request when any one tool uses a `$ref`
 * chain: `tools.function.parameters is not a valid moonshot flavored json
 * schema ... At path 'properties.breakpoints': detected infinite recursion`.
 * Measured 2026-10-16..25: the `rea` MCP server's schemas are built entirely
 * from `$defs` references (none actually recursive), and 41 Kimi turns died on
 * them before doing anything. A schema that is truly recursive keeps its shape
 * up to the cycle and becomes `{}` (anything) there, which every validator
 * accepts. Refs that do not point into this document are dropped, siblings
 * kept.
 */
export function inlineSchemaRefs(schema: unknown, name = '?'): unknown {
  if (schema === null || typeof schema !== 'object' || Array.isArray(schema)) return schema;
  const root = schema as Record<string, unknown>;
  // A DAG that references each level twice doubles per level: 20 levels measured
  // at 61.8 MB. Past this many nodes a ref becomes `{}` (and is said) instead.
  let budget = INLINE_NODE_BUDGET;

  const lookup = (ref: string): unknown => {
    if (!ref.startsWith('#/')) return undefined;
    let node: unknown = root;
    for (const raw of ref.slice(2).split('/')) {
      let part: string;
      try {
        part = decodeURIComponent(raw).replace(/~1/g, '/').replace(/~0/g, '~');
      } catch {
        return undefined; // a malformed %-escape is an unresolvable ref, not a dead request
      }
      if (node === null || typeof node !== 'object') return undefined;
      node = (node as Record<string, unknown>)[part];
    }
    return node;
  };

  const walk = (value: unknown, stack: readonly string[]): unknown => {
    if (Array.isArray(value)) return value.map((v) => walk(v, stack));
    if (value === null || typeof value !== 'object') return value;
    budget--;
    const src = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    const ref = src['$ref'];
    if (typeof ref === 'string') {
      const target = lookup(ref);
      const why = target === undefined ? 'unresolvable' : stack.includes(ref) ? 'recursive' : budget <= 0 ? 'too large to inline' : null;
      if (why !== null) {
        warnDroppedRef(name, ref, why);
      } else if (typeof target === 'boolean') {
        // `false` means "nothing allowed"; turning it into {} would mean "anything".
        if (Object.keys(src).length === 1) return target;
      } else {
        const resolved = walk(target, [...stack, ref]);
        if (resolved !== null && typeof resolved === 'object' && !Array.isArray(resolved)) Object.assign(out, resolved);
      }
    }
    for (const [k, v] of Object.entries(src)) {
      if (k === '$ref' || k === '$defs' || k === 'definitions') continue;
      out[k] =
        k === 'properties' && v !== null && typeof v === 'object' && !Array.isArray(v)
          ? Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([name, sub]) => [name, walk(sub, stack)]))
          : walk(v, stack);
    }
    return out;
  };

  return walk(root, []);
}

/** Nodes one tool schema may expand to; rea's largest measured is under 200. */
const INLINE_NODE_BUDGET = 5000;

const droppedRefsSaid = new Set<string>();
/** Said once per tool and ref: a constraint dropped from a schema is never silent. */
function warnDroppedRef(tool: string, ref: string, why: string): void {
  const key = `${tool} ${ref} ${why}`;
  if (droppedRefsSaid.has(key)) return;
  droppedRefsSaid.add(key);
  console.warn(`tool schema ${tool}: $ref ${ref} is ${why}; sent as {} (anything) to the openai-compat wire`);
}

function geminiProvider(cfg: ProviderConfig, model: string, effort: Effort | undefined): Provider {
  return {
    id: cfg.id,
    label: cfg.label,
    capabilities: cfg.capabilities,
    at: (t) => createProvider(cfg, t),
    async send(messages, tools, system, signal) {
      refuseSmall(cfg, model);
      const key = requireKey(cfg);
      const json = (await post(
        `${cfg.baseUrl}/models/${model}:generateContent?key=${encodeURIComponent(key)}`,
        {},
        {
          systemInstruction: { parts: [{ text: flatSystem(system) }] },
          contents: toGemini(messages),
          tools: [
            {
              functionDeclarations: tools.map((t) => ({
                name: t.name,
                description: t.description,
                parameters: cleanForGemini(t.parameters),
              })),
            },
          ],
          generationConfig: { maxOutputTokens: cfg.maxTokens, ...effortFields(cfg, effort) },
        },
        signal,
      )) as { candidates?: { content?: { parts?: GeminiPart[] }; finishReason?: string }[] };

      const parts = json.candidates?.[0]?.content?.parts ?? [];
      const text = parts.map((p) => p.text ?? '').join('');
      const toolCalls = parts
        .filter((p) => p.functionCall !== undefined)
        .map((p, i) => ({
          // Gemini does not issue call ids; one is synthesised so tool results
          // can be matched back, and the NAME is used as the id because that is
          // what its functionResponse keys on.
          id: p.functionCall?.name ?? `call-${i}`,
          name: p.functionCall?.name ?? '',
          input: p.functionCall?.args ?? {},
          // Carried through the loop untouched, so the next request can hand it
          // back. Without it Gemini answers 400 on the SECOND step of any turn.
          ...(p.thoughtSignature !== undefined ? { signature: p.thoughtSignature } : {}),
        }));

      return {
        usage: usageFrom('gemini', json),
        model,
        text,
        toolCalls,
        stop:
          toolCalls.length > 0
            ? 'tools'
            : json.candidates?.[0]?.finishReason === 'MAX_TOKENS'
              ? 'length'
              : 'end',
      };
    },
  };
}

/**
 * The model a provider actually runs when no tuning is given.
 *
 * Its pinned `model` -- unless that is small, in which case its standard rung.
 * ONE function, read by both the provider and the status panel: a panel that
 * showed the typed id while the wire carried another would be the same silent
 * substitution this rule exists to prevent, one layer up.
 */
export function effectiveModel(cfg: ProviderConfig): string {
  return isSmallModel(cfg.model) ? (modelFor(cfg, 'standard') ?? cfg.model) : cfg.model;
}

/**
 * Build a provider, optionally pinned to one model and one reasoning depth.
 *
 * Without a tuning it runs `effectiveModel(cfg)`. If even that is small (the
 * vendor lists nothing else), `send` refuses rather than calling it.
 */
export function createProvider(cfg: ProviderConfig, tuning?: Tuning): Provider {
  return withMedia(cfg, rawProvider(cfg, tuning));
}

/**
 * Every message a provider is sent passes through `adaptMedia` first: the
 * history, this turn's pasted pictures and a tool's screenshot all meet only
 * here (router.ts historyFor is synchronous and sees the first of the three).
 * `at` is wrapped too -- the CLI's returns a bare provider.
 */
const MEDIA_WRAPPED = new WeakSet<Provider>();
function withMedia(cfg: ProviderConfig, p: Provider): Provider {
  // An HTTP provider's `at` already returns createProvider(...), wrapped once.
  if (MEDIA_WRAPPED.has(p)) return p;
  const media = mediaOf(cfg);
  const inner = p.at;
  const wrapped: Provider = {
    ...p,
    ...(inner !== undefined ? { at: (t: Tuning) => withMedia(cfg, inner(t)) } : {}),
    async send(messages, tools, system, signal) {
      const adapted = await adaptMedia(messages, media, signal);
      const send = () => p.send(adapted, tools, system, signal);
      return cfg.chatStream ? send() : liveText.exit(send);
    },
  };
  MEDIA_WRAPPED.add(wrapped);
  return wrapped;
}

function rawProvider(cfg: ProviderConfig, tuning?: Tuning): Provider {
  const model = tuning?.model ?? effectiveModel(cfg);
  const effort = tuning?.effort;
  if (cfg.wire === 'cli') {
    if (cfg.cli === undefined) throw new Error(`${cfg.id}: wire 'cli' without a cli kind`);
    // Codex's tool-carrying steps run in one live codex process per turn, as Claude's do (codex-live.ts); SENKA_CODEX_LIVE=0 keeps the old step.
    if (cfg.cli === 'codex') return withCodexLive(cliProvider(cfg, cfg.cli, model, effort), (t) => rawProvider(cfg, t), model, effort);
    // Gemini's the same way, in a profile of its own per process (agy-live.ts); SENKA_AGY_LIVE=0 keeps the old step.
    if (cfg.cli === 'agy') return withAgyLive(cliProvider(cfg, cfg.cli, model, effort), (t) => rawProvider(cfg, t), model, effort);
    return cliProvider(cfg, cfg.cli, model, effort);
  }
  if (cfg.wire === 'anthropic') return anthropicProvider(cfg, model, effort);
  if (cfg.wire === 'gemini') return geminiProvider(cfg, model, effort);
  // Kimi's tool-carrying steps run in the Kimi Code CLI, as Claude's do (kimi-live.ts).
  if (cfg.id === 'kimi') return withKimiCli(cfg, openAiProvider(cfg, model, effort), (t) => rawProvider(cfg, t), model, effort);
  // DeepSeek's run in the DeepSeek Harness the same way (dsh-live.ts); SENKA_DSH_LIVE=0 keeps the old loop.
  if (cfg.id === 'deepseek') return withDshHarness(cfg, openAiProvider(cfg, model, effort), (t) => rawProvider(cfg, t), model, effort);
  return openAiProvider(cfg, model, effort);
}

/**
 * The last line of the no-small-models rule: checked on the way OUT, where it
 * cannot be routed around. Fatal rather than a rate limit, so the router
 * records it and moves on instead of cooling the vendor down.
 */
function refuseSmall(cfg: ProviderConfig, model: string): void {
  if (isSmallModel(model)) {
    throw new ProviderFailure(
      { kind: 'fatal', message: `${model} is a small model` },
      `${cfg.id}: refused to call ${model} -- small (Haiku-class) models do no work here. Pick a main model in Settings.`,
    );
  }
}

/**
 * The request fields that set reasoning depth, in this vendor's dialect.
 *
 * Empty unless the provider's config says which field it takes: every vendor
 * spells it differently, and a field a model does not know is a 400 at best
 * and silently ignored at worst. Each `reasoning` entry was measured live.
 */
export function effortFields(cfg: ProviderConfig, effort: Effort | undefined): Record<string, unknown> {
  const r = cfg.reasoning;
  if (effort === undefined || r === undefined) return {};
  // xhigh arrived 2026-10-13, after these maps were measured: a vendor (or a
  // Settings overlay) with no xhigh of its own gets its deepest measured value,
  // never no depth at all.
  const value = r.values[effort] ?? (effort === 'xhigh' ? (r.values.max ?? r.values.high) : undefined);
  if (value === undefined) return {};
  switch (r.field) {
    case 'output_config':
      return { output_config: { effort: value } };
    case 'reasoning_effort':
      return { reasoning_effort: value };
    case 'thinkingConfig':
      return { thinkingConfig: { thinkingLevel: value } };
  }
}

/**
 * The four workers measured on this machine. Base URLs and key names come from
 * the existing propose scripts, whose headers record why each one is what it is
 * (a Kimi For Coding key 401s on Moonshot). DeepSeek is called on its own
 * platform with a platform.deepseek.com key, DEEPSEEK_API_KEY.
 */
export const KNOWN_PROVIDERS: readonly ProviderConfig[] = [
  {
    id: 'claude',
    label: 'Claude (subscription)',
    chatStream: true,
    // The owner's Claude subscription through the Claude CLI -- never an API
    // key (2026-09-24). Reasoning depth goes as the CLI's own --effort.
    wire: 'cli',
    cli: 'claude',
    baseUrl: '',
    // 5.6 since 2026-12-25 (owner); Claude Code 2.1.357 answered on it.
    model: 'claude-opus-5-6',
    keyEnv: [],
    maxTokens: 32000,
    // Haiku removed 2026-09-24 -- no small model does any work here, and the
    // CLI's own background Haiku is redirected (cli-provider.ts childEnv).
    tiers: {
      standard: 'claude-sonnet-5-6',
      hard: 'claude-opus-5-6',
      frontier: 'claude-fable-5-2',
    },
    capabilities: ['shell', 'repo', 'write', 'judgement'],
    // Images as stream-json blocks (cli-provider.ts claudeStdin); no video input.
    media: { image: 'native', video: 'frames' },
  },
  {
    id: 'gpt',
    label: 'GPT (ChatGPT subscription)',
    chatStream: true,
    // The owner's ChatGPT subscription through the Codex CLI -- never an API
    // key (2026-09-24). Codex's own shell is disabled; Senka runs the tools.
    wire: 'cli',
    cli: 'codex',
    baseUrl: '',
    model: 'gpt-6.2-sol',
    keyEnv: [],
    maxTokens: 16000,
    // nano and mini removed 2026-09-24 as small models; standard and hard are
    // both Sol, told apart by reasoning depth rather than by a weaker model.
    // 6.2 since 2026-11-18 (owner); Codex CLI >= 0.170.0 lists it.
    // Frontier is 6.3 Astra since 2026-12-18 (owner); Codex CLI 0.177.1 lists
    // it and answered on it. There is no 6.3 Sol, so the lower rungs stay 6.2.
    tiers: {
      standard: 'gpt-6.2-sol',
      hard: 'gpt-6.2-sol',
      frontier: 'gpt-6.3-astra',
    },
    capabilities: ['shell', 'repo', 'write', 'judgement'],
    // Images as `--image` files; Codex takes nothing else.
    media: { image: 'native', video: 'frames' },
  },
  {
    id: 'gemini',
    label: 'Gemini (Google AI Pro)',
    chatStream: true,
    // The owner's Google AI Pro plan through the Antigravity CLI (agy) --
    // never an API key (2026-09-24). Google closed the Gemini CLI to personal
    // accounts; agy signs in with the same account. Senka's tools reach it over
    // MCP and a hook refuses agy's own (agy.ts).
    wire: 'cli',
    cli: 'agy',
    baseUrl: '',
    // `agy models` on this account, 2026-10-16: only TWO Gemini models are
    // left -- 3.8 Flash and 4 Argon, each low/medium/high (3.1 Pro, 3.6 and
    // 3.7 Flash are gone; until 2026-10-02 the ladder was 3.6 < 3.7 < 3.8
    // Flash). Three different models is no longer possible, so everyday work
    // runs 3.8 Flash and the two upper levels 4 Argon. The depth follows the
    // class (classify.ts tuningFor rewrites the suffix): light Flash Low,
    // standard Flash Medium, hard and frontier Argon High -- measured
    // 2026-10-18, Argon High took no longer than Medium (31.2 s vs 31.5 s on
    // the same tool-calling step), and all six ids called Senka's tool.
    // 2026-12-23: the ladder is the four new ids, measured the same day (6 of 6
    // correct for Hydrogen, Neon and Carbon; Carbon 4x slower): light Hydrogen,
    // everyday Neon, hard and frontier Carbon (the owner's choice).
    model: 'gemini-4-neon-medium',
    keyEnv: [],
    maxTokens: 16000,
    lightModel: 'gemini-4-hydrogen-low',
    tiers: {
      standard: 'gemini-4-neon-medium',
      hard: 'gemini-4-carbon-high',
      frontier: 'gemini-4-carbon-high',
    },
    capabilities: ['shell', 'repo', 'write', 'judgement'],
    // agy's stdin takes text only; the media go as files its view_file opens,
    // one exact path each (agy-gate.mjs). A 26 MB mp4 was watched that way.
    media: { image: 'native', video: 'native' },
  },
  {
    id: 'kimi',
    label: 'Kimi k3',
    chatStream: true,
    wire: 'openai-compat',
    baseUrl: 'https://api.kimi.com/coding/v1',
    model: 'k3.1-pro',
    keyEnv: ['KIMI_CODING_API_KEY'],
    maxTokens: 8000,
    // k3/k3-256k answer 200 but return EMPTY text at a 16-token budget -- they
    // are thinking models and spend it before any content. Not a fault, but a
    // caller here must set a budget big enough.
    // `GET /models` on this key, 2026-10-02: kimi-for-coding-highspeed (K2.7
    // Code, 256k), kimi-for-coding (K2.8 Preview, 1M), k3 (1M) and k3-256k (the
    // same K3 cut to 256k, no video in). Three different models, weakest to
    // strongest: K2.7 < K2.8 (vendor: "close to K3", lower one-pass success) <
    // K3. highspeed was banned 2026-09-24; the owner lifted that on 2026-10-02
    // so no two levels share one model.
    // 2026-10-24: the owner asked for Kimi's three best models -- K3.1 Pro
    // strongest, K3 middle, Kimi For Coding (K2.8) for the simplest work. So
    // the ladder is K2.8 < K3 < K3.1 Pro. `/models` on this key, 2026-10-24,
    // lists six ids -- those three plus k3-256k, kimi-for-coding-highspeed
    // (K2.7) and k3.1-pro-highspeed -- and all six stay selectable in Settings.
    tiers: {
      standard: 'kimi-for-coding',
      hard: 'k3',
      frontier: 'k3.1-pro',
    },
    // Measured 2026-09-24: reasoning_effort low/medium/high accepted, and it
    // moves reasoning tokens on k3 (14 / 20 / 46 on one prompt).
    reasoning: { field: 'reasoning_effort', values: { low: 'low', medium: 'medium', high: 'high', xhigh: 'high', max: 'high' } },
    capabilities: ['shell', 'repo', 'write'],
    // image_url and video_url both read; a 26 MB mp4 data URL was watched.
    media: { image: 'native', video: 'native' },
  },
  {
    id: 'deepseek',
    label: 'DeepSeek v4 Pro',
    chatStream: true,
    wire: 'openai-compat',
    // DeepSeek-V4-Pro-0813 on DeepSeek's own platform (owner, 2026-11-02).
    baseUrl: 'https://api.deepseek.com',
    model: 'deepseek-v4-pro',
    keyEnv: ['DEEPSEEK_API_KEY'],
    maxTokens: 8000,
    // v4 Pro only: v4-flash removed 2026-09-24 as a small model. Standard work
    // climbs to the hard rung (modelFor never goes down), so it is not listed twice.
    tiers: {
      hard: 'deepseek-v4-pro',
    },
    // DeepSeek maps medium and xhigh to high but takes max as its own level.
    reasoning: { field: 'reasoning_effort', values: { low: 'low', medium: 'high', high: 'high', xhigh: 'high', max: 'max' } },
    capabilities: ['shell', 'repo', 'write'],
    // Text only: HTTP 200 and "NO IMAGE" / "NO VIDEO" with the media attached.
    media: { image: 'describe', video: 'describe' },
  },
];
