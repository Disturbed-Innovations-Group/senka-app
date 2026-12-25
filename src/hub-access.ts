/**
 * Who may use which model on the hub: the ONE list, and the one decision.
 *
 * Plan: docs/PLAN-team-access.md. The team owner ticks models per member in
 * Settings -> Team; the choice is stored in Senka Cloud (hub_policies,
 * migration 20261021120000_hub_access.sql) and the HUB enforces it on every
 * run (hub-auth.ts, hub.ts). The client only shows it.
 *
 * The list of models is not invented here: it is every model the hub's two
 * CLIs run, read off KNOWN_PROVIDERS (providers.ts) -- the provider's own
 * model and its tiers. The same ids go to the screen (the daemon's
 * /api/cloud/hub/policies hands this list to the page), into
 * hub_policies.models, into set_hub_policy's check (hub_known_models() in
 * SQL, kept equal to this list by hub-access.test.ts) and into the hub's check
 * per run. A model id appears in exactly one place in the TypeScript.
 */

import { KEY_FUNDED, KNOWN_PROVIDERS, TIER_ORDER, type ModelTier } from './providers.ts';
import { TRANSCRIPTION_MODEL } from './voice.ts';

/** The CLIs the hub runs (hub.ts startRun). */
export type HubCli = 'claude' | 'codex' | 'agy';
const HUB_CLIS: readonly HubCli[] = ['claude', 'codex', 'agy'];
/** 'key': a call the hub forwards with ITS key (hub.ts /hub/proxy) -- Kimi, DeepSeek, dictation. */
export type HubWire = HubCli | 'key';
/** The provider id of dictation on the hub's Gemini key (voice.ts). */
export const HUB_DICTATION = 'dictation';

export interface HubModel {
  /** The model id the CLI is handed and the policy names, e.g. `claude-opus-5-5`. */
  readonly id: string;
  /** The provider in KNOWN_PROVIDERS (`claude`, `gpt`). */
  readonly provider: string;
  /** Its label there, for the screen ("Claude (subscription)"). */
  readonly providerLabel: string;
  readonly cli: HubWire;
  /** The lowest tier it serves; null when it is only the provider's default model. */
  readonly tier: ModelTier | null;
}

function deriveHubModels(): readonly HubModel[] {
  const out: HubModel[] = [];
  const seen = new Set<string>();
  for (const p of KNOWN_PROVIDERS) {
    const cli: HubWire | undefined =
      p.wire !== 'cli' && KEY_FUNDED.has(p.id) ? 'key' : p.wire === 'cli' && (HUB_CLIS as readonly string[]).includes(p.cli ?? '') ? (p.cli as HubCli) : undefined;
    if (cli === undefined) continue;
    const add = (id: string | undefined, tier: ModelTier | null): void => {
      if (id === undefined || id === '' || seen.has(id)) return;
      seen.add(id);
      out.push({ id, provider: p.id, providerLabel: p.label, cli, tier });
    };
    for (const t of TIER_ORDER) add(p.tiers?.[t], t);
    add(p.model, null);
  }
  out.push({ id: TRANSCRIPTION_MODEL, provider: HUB_DICTATION, providerLabel: 'Dictation', cli: 'key', tier: null });
  return out;
}

/** Every model the hub may run, in the providers' order (Claude first, cheapest tier first). */
export const HUB_MODELS: readonly HubModel[] = deriveHubModels();
export const HUB_MODEL_IDS: readonly string[] = HUB_MODELS.map((m) => m.id);

/** The CLI that runs a model ('key' for a forwarded call), or null for a model the hub does not run. */
export function hubCliOf(model: string): HubWire | null {
  return hubModelOf(model)?.cli ?? null;
}

/**
 * The model a run on the hub starts with: `model` when the hub runs it on that
 * CLI, else the cheapest one the hub runs there; null when it runs none. The
 * owner's overlay named claude-sonnet-5-5, which the hub never listed, so every
 * sign-in probe and step was refused 403 "not one the hub runs" (2026-12-24).
 * shortcut: this is the computer's copy of the hub's list; ship it refreshes both together.
 */
export function hubModelFor(cli: HubCli, model: string): string | null {
  if (hubCliOf(model) === cli) return model;
  return HUB_MODELS.find((m) => m.cli === cli)?.id ?? null;
}

/**
 * The listed model, or -- for agy, whose depth is the id's suffix and is
 * rewritten per class (classify.ts) -- the listed one of the same Gemini model
 * at another depth (gemini-3.8-flash-low is gemini-3.8-flash-medium's model).
 */
function hubModelOf(model: string): HubModel | undefined {
  const exact = HUB_MODELS.find((m) => m.id === model);
  if (exact !== undefined) return exact;
  const stem = /^(gemini-.+)-(low|medium|high)$/.exec(model)?.[1];
  return stem === undefined ? undefined : HUB_MODELS.find((m) => m.cli === 'agy' && m.id.replace(/-(low|medium|high)$/, '') === stem);
}

/**
 * The unit of a grant is the PROVIDER (owner, 2026-10-29): a ticked company
 * allows every model it has, including ones added to the list later. The
 * stored list still holds model ids (set_hub_policy checks them), and a
 * provider counts as granted when any of its ids is there -- so existing
 * policies keep at least what they had, without a data change.
 * shortcut: an id dropped from HUB_MODELS no longer names its provider; the
 * screen saves every id of a ticked provider, so one dropped id loses nothing.
 */
export function hubProviderOf(model: string): string | null {
  return hubModelOf(model)?.provider ?? null;
}

function providerGranted(p: HubPolicy, model: string): boolean {
  if (p.models === null) return true;
  const provider = hubProviderOf(model);
  return provider !== null && p.models.some((id) => hubProviderOf(id) === provider);
}

export type ServerAccess = 'none' | 'seats';

export interface HubSeatRef {
  readonly id: string;
  readonly provider: 'claude' | 'codex';
  readonly label: string;
  readonly status: string;
}

/** One member's policy, as my_hub_policy answers it. */
export interface HubPolicy {
  readonly teamId: string;
  readonly userId: string;
  readonly role: string;
  readonly serverAccess: ServerAccess;
  /** The seats granted, with provider and label; empty = no seat restriction (the hub's own sign-in). */
  readonly seats: readonly HubSeatRef[];
  /** null = every model in HUB_MODEL_IDS. */
  readonly models: readonly string[] | null;
  readonly version: number;
  /** Share of the subscription's weekly / 5-hour limit, in percent (hub-budget.ts); null = no limit. */
  readonly budgetWeekPct: number | null;
  readonly budget5hPct: number | null;
  /** The team owner's guaranteed share: others are refused once a limit is (100 - this)% full; null = none. */
  readonly reservePct: number | null;
}

/** A budget or reserve as the cloud sends it (numeric arrives as a number or a string). Absent/null = none; undefined = unreadable. */
function readPct(v: unknown, max: number): number | null | undefined {
  if (v === undefined || v === null) return null;
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) && n > 0 && n <= max ? n : undefined;
}

/** The hub's words when server models are off for someone (plan, part 2.2). */
export const HUB_OFF_MESSAGE =
  'server models are off for your account — ask the team owner, or sign in to your own accounts in Settings → Accounts';

export const HUB_REVOKED_MESSAGE = 'server access was revoked by the team owner';

export type HubDecision = { readonly ok: true } | { readonly ok: false; readonly error: string };

/**
 * May this policy start a run of `cli` with `model`? Pure, so the hub, the
 * poll re-check and the tests all judge the same way.
 */
export function decideRun(p: HubPolicy, cli: HubCli, model: string): HubDecision {
  if (p.serverAccess !== 'seats') return { ok: false, error: HUB_OFF_MESSAGE };
  const name = cli === 'codex' ? 'Codex (ChatGPT)' : cli === 'agy' ? 'Gemini' : 'Claude';
  // A model the hub does not run, or one run by the other CLI, is not "allowed
  // because models is null": null means every model in the list, not any string.
  const runsOn = hubCliOf(model);
  if (runsOn === null) return { ok: false, error: `the model ${model} is not one the hub runs` };
  if (runsOn !== cli) return { ok: false, error: `the model ${model} does not run on ${name}` };
  const seatProviders = new Set(p.seats.filter((s) => s.status !== 'disabled').map((s) => s.provider));
  // Seats are Claude and Codex sign-ins; Gemini has one sign-in on the hub, no seats.
  if (cli !== 'agy' && p.seats.length > 0 && !seatProviders.has(cli)) {
    return { ok: false, error: `your server access has no ${name} seat — ask the team owner` };
  }
  if (!providerGranted(p, model)) {
    return { ok: false, error: `the model ${model} is not allowed for your account on the server (its provider is not ticked) — ask the team owner` };
  }
  return { ok: true };
}

/**
 * May this policy have the hub forward a call to `provider` for `model` with
 * the hub's key? Like decideRun, but seats do not apply: they are CLI
 * sign-ins, and a key call uses none.
 */
export function decideKeyCall(p: HubPolicy, provider: string, model: string): HubDecision {
  if (p.serverAccess !== 'seats') return { ok: false, error: HUB_OFF_MESSAGE };
  const m = HUB_MODELS.find((x) => x.id === model && x.cli === 'key');
  if (m === undefined || m.provider !== provider) return { ok: false, error: `the model ${model} is not one the hub calls for ${provider}` };
  if (!providerGranted(p, model)) {
    return { ok: false, error: `the model ${model} is not allowed for your account on the server (its provider is not ticked) — ask the team owner` };
  }
  return { ok: true };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Read one row of my_hub_policy. Anything that is not exactly the expected
 * shape is null -- and null is a refusal at every caller (fail closed), never
 * "no restriction".
 */
export function parseHubPolicy(row: unknown): HubPolicy | null {
  if (typeof row !== 'object' || row === null) return null;
  const r = row as Record<string, unknown>;
  const access = r['server_access'];
  if (access !== 'none' && access !== 'seats') return null;
  if (typeof r['team_id'] !== 'string' || typeof r['user_id'] !== 'string' || typeof r['role'] !== 'string') return null;
  const models = r['models'];
  if (models !== null && !(Array.isArray(models) && models.every((m) => typeof m === 'string'))) return null;
  const rawSeats = r['seats'] ?? [];
  if (!Array.isArray(rawSeats)) return null;
  const seats: HubSeatRef[] = [];
  for (const s of rawSeats as unknown[]) {
    if (typeof s !== 'object' || s === null) return null;
    const o = s as Record<string, unknown>;
    if (typeof o['id'] !== 'string' || !UUID.test(o['id'])) return null;
    if (o['provider'] !== 'claude' && o['provider'] !== 'codex') return null;
    seats.push({ id: o['id'], provider: o['provider'], label: String(o['label'] ?? ''), status: String(o['status'] ?? '') });
  }
  const version = Number(r['version']);
  if (!Number.isFinite(version)) return null;
  // A cloud before 20261028140000_hub_budgets.sql sends none of these: no limit, as before.
  const budgetWeekPct = readPct(r['budget_week_pct'], 100);
  const budget5hPct = readPct(r['budget_5h_pct'], 100);
  const reservePct = readPct(r['reserve_pct'], 99.99);
  if (budgetWeekPct === undefined || budget5hPct === undefined || reservePct === undefined) return null;
  return {
    teamId: r['team_id'],
    userId: r['user_id'],
    role: r['role'],
    serverAccess: access,
    seats,
    models: models === null ? null : (models as string[]),
    version,
    budgetWeekPct,
    budget5hPct,
    reservePct,
  };
}

/** Check a policy the owner's screen sends, before it reaches the cloud (which checks again). */
export function checkPolicyInput(
  b: Record<string, unknown>,
): { access: ServerAccess; seats: string[]; models: string[] | null; budgetWeekPct: number | null; budget5hPct: number | null } | string {
  const access = b['access'];
  if (access !== 'none' && access !== 'seats') return 'access is none or seats';
  const seats = b['seats'] ?? [];
  if (!Array.isArray(seats) || !seats.every((s) => typeof s === 'string' && UUID.test(s))) return 'seats must be a list of seat ids';
  const models = b['models'] ?? null;
  if (models !== null) {
    if (!Array.isArray(models) || !models.every((m) => typeof m === 'string')) return 'models must be a list of model ids, or null';
    const unknown = (models as string[]).filter((m) => !HUB_MODEL_IDS.includes(m));
    if (unknown.length > 0) return `unknown model id: ${unknown.join(', ')}`;
    if (models.length === 0 && access === 'seats') return 'pick at least one model, or turn server models off';
  }
  const budgetWeekPct = readPct(b['budgetWeekPct'] === '' ? null : b['budgetWeekPct'], 100);
  const budget5hPct = readPct(b['budget5hPct'] === '' ? null : b['budget5hPct'], 100);
  if (budgetWeekPct === undefined || budget5hPct === undefined) return 'a budget is a percentage above 0 and at most 100, or empty for no limit';
  return { access, seats: seats as string[], models: models === null || models.length === 0 ? null : (models as string[]), budgetWeekPct, budget5hPct };
}
