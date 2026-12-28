/**
 * Which model should answer this, and how hard it should think.
 *
 * Two decisions, in order:
 *
 *   1. WHO -- which vendor. Claude first for every class (the owner's call,
 *      2026-09-24); the others stay in play as fallbacks when Claude is down,
 *      when the person names one, or for a second opinion. Once the owner
 *      sets shares in the Spend tab (2026-10-01), auto instead goes to the
 *      provider furthest below its share of recent tokens -- see balance.ts.
 *   2. HOW HARD -- which of that vendor's models, and how long it reasons.
 *      A light request gets the vendor's MAIN model thinking less, never a
 *      smaller model: no Haiku-class model does any work here (see
 *      `isSmallModel` in providers.ts).
 *
 * The classifier runs BEFORE anyone sees the task and nothing checks its call,
 * so a misfiled hard task silently gets less and the error surfaces as "the
 * model is bad", never as a routing error. Two rules follow:
 *
 *   - When a request sits between two classes, take the HIGHER one.
 *   - An explicit choice always wins. Auto is a default, never an override.
 *
 * Since 2026-10-27 the judges (judges.ts) decide the class from what the
 * request asks; these keywords are the fallback when no judge answered, and
 * `riskFloor` is the one floor the judges cannot go under.
 */

import { createHash } from 'node:crypto';
import { modelFor, type Effort, type ModelTier, type ProviderConfig } from './providers.ts';
import { pickBalanced } from './balance.ts';

export type TaskClass = 'light' | 'standard' | 'hard' | 'frontier';

export interface Classification {
  readonly klass: TaskClass;
  /** Why, in words, so a wrong route can be argued with. */
  readonly reason: string;
  /**
   * Hard ONLY because it asks for a plan, a design or an approach: no word of
   * consequence (security, migration, production, billing, concurrency), no
   * debugging, no scope word, and a short brief. Still class hard -- Laya's
   * floor, the judges and the supervisor treat it as before -- but it runs
   * one rung lower (`rungFor`): Sonnet at high rather than Opus at high.
   * Measured: 31 of 141 hard/frontier routes 25.9.-13.10.2026 were sent
   * there by the word "plan" alone (docs/PLAN-effort.md, K2+).
   */
  readonly planShaped?: boolean;
}

/** Lowest to highest. */
export const CLASS_ORDER: readonly TaskClass[] = ['light', 'standard', 'hard', 'frontier'];

/**
 * Work that is mostly reading, listing or answering. English and Serbian: the
 * owner dictates in Serbian, and a rule that only knows English files every
 * Serbian request as "no signal".
 */
const LIGHT = [
  /^(what|where|which|who|when|is|are|does|do|can|list|show|read|find|explain|summar)/i,
  /\b(list|show|print|read|display|find|search|grep|look up|check)\b/i,
  /^(šta|sta|gde|gdje|koji|koja|koje|ko|kada|kad|da li|prikaži|prikazi|pokaži|pokazi|nađi|nadji|objasni|pročitaj|procitaj|izlistaj)(?![\p{L}])/iu,
];

/** Signals that a weaker effort will produce something that looks right and is not. */
const HARD = [
  // Scope: many files, or a whole system.
  /\b(refactor|redesign|rearchitect|migrate|rewrite|overhaul|restructure)\b/i,
  /\b(across|throughout|every|all)\s+(the\s+)?(file|module|component|service|test)s?\b/i,
  // Consequence: things that are expensive to get wrong.
  /\b(security|auth|authentication|authorization|permission|rls|policy|credential|token|secret)\b/i,
  /\b(migration|schema|database|production|deploy|billing|payment|credit|charge|refund)\b/i,
  /\b(concurrency|race condition|deadlock|transaction|atomic|idempoten)\b/i,
  // Difficulty stated outright.
  /\b(debug|diagnose|root cause|why (does|is|did)|investigate|figure out)\b/i,
  // The same, in Serbian. Stems, because Serbian inflects: "migracij" catches
  // migracija / migraciju / migracije. `(?<![\p{L}])` rather than `\b`, which
  // does not treat š, č or ž as letters.
  /(?<![\p{L}])(refaktor|prepiši|prepisi|migracij|šem[aeiu]|baz[aeiu] podataka|produkcij|naplat|plaćanj|placanj|kredit|povraćaj|povracaj)/iu,
  /(?<![\p{L}])(bezbednost|sigurnost|dozvol|autentifik|autorizac|lozink|ključ|kljuc)/iu,
  // Not "zašto": the owner asks "why" of every explanation he wants.
  /(?<![\p{L}])(istraži|istrazi|uzrok|debag|greška|greške|greske|pada|puca|ne radi)/iu,
];

/**
 * Words of real consequence: production, data, money, security, deletion.
 * Narrower than HARD on purpose -- no "permission"/"dozvol", "token", "key":
 * a settings page that lists "allowed models" is not a security change.
 */
const RISK = [
  /\b(security|auth|authentication|authorization|rls|credential|secret|migration|schema|database|production|deploy|billing|payment|credit|charge|refund)\b/i,
  /\b(delete|drop|wipe|purge)\s+(the\s+|all\s+)?(data|rows?|tables?|users?|assets?|files?|records?)\b/i,
  /(?<![\p{L}])(migracij|šem[aeiu]|baz[aeiu] podataka|produkcij|naplat|plaćanj|placanj|kredit|povraćaj|povracaj|bezbednost|autentifik|autorizac|lozink)/iu,
  /(?<![\p{L}])(obriši|obrisi|briši|brisi|obrisati|brisanje)\s+(sve\s+)?(podat|redov|tabel|korisnik|asset|fajlov)/iu,
];

/**
 * Hard when the request names a real consequence, null otherwise. The one
 * floor the judges cannot vote a turn under (daemon.ts).
 */
export function riskFloor(request: string): { readonly klass: TaskClass; readonly reason: string } | null {
  for (const re of RISK) {
    const m = re.exec(request);
    if (m !== null) return { klass: 'hard', reason: `mentions "${m[0]}"` };
  }
  return null;
}

/**
 * Asked for a plan, a design, an approach. Hard as before -- but when nothing
 * in HARD matches beside it and the brief is short, plan-shaped (see
 * `Classification.planShaped`).
 */
const PLAN = [
  /\b(design|architect|plan|strategy|trade-?off|approach)\b/i,
  /(?<![\p{L}])(dizajn|strategij|pristup)/iu,
];

/**
 * Work where the strongest model and a second pair of eyes earn their cost:
 * the shape of a whole system, or a decision that is expensive to reverse.
 */
const FRONTIER = [
  /\b(architecture|rearchitect|cross-cutting|system-wide|whole system|from scratch|end-to-end design)\b/i,
  /(?<![\p{L}])(arhitektur|ceo sistem|celog sistema|cijeli sistem|od nule|orkestracij)/iu,
];

/**
 * The plan rung's limit: K2+ (docs/PLAN-effort.md, Faza 1) is a plan brief
 * "kraći od 600 znakova". Length no longer raises a CLASS (owner,
 * 2026-10-27: a 3307-character dictation of one settings page went to the
 * strongest model on its length alone); it only keeps a long plan off the
 * cheaper rung inside hard.
 */
const LONG_REQUEST = 600;

export function classify(request: string, opts: { readonly planOnly?: boolean } = {}): Classification {
  const text = request.trim();

  for (const re of FRONTIER) {
    const m = re.exec(text);
    if (m !== null) return { klass: 'frontier', reason: `mentions "${m[0]}"` };
  }

  for (const re of HARD) {
    const m = re.exec(text);
    if (m !== null) return { klass: 'hard', reason: `mentions "${m[0]}"` };
  }

  for (const re of PLAN) {
    const m = re.exec(text);
    if (m === null) continue;
    // At 600 characters or more it is a large job whatever it is called: hard
    // in full. K2+ needs FEWER than 600 (docs/PLAN-effort.md, Faza 1), so the
    // boundary is >=, unlike the plain long-brief rule below.
    if (text.length >= LONG_REQUEST) return { klass: 'hard', reason: `mentions "${m[0]}", ${text.length} characters of brief` };
    return { klass: 'hard', reason: `mentions "${m[0]}" -- a plan, nothing riskier`, planShaped: true };
  }

  // A light match only counts when the request is short: "explain why the
  // migration deadlocks" starts like a question and is not one.
  if (text.length < 200 && LIGHT.some((re) => re.test(text))) {
    return { klass: 'light', reason: 'reads as a question or a lookup' };
  }

  // A plan-mode session changes nothing and publishes nothing: with no
  // signal of difficulty above, it is light (docs/PLAN-effort.md, K1).
  if (opts.planOnly === true) {
    return { klass: 'light', reason: 'plan mode, no sign of difficulty' };
  }

  // Everything else. Standard rather than light, per the tie-break rule.
  return { klass: 'standard', reason: 'no signal either way' };
}

/**
 * The higher of two classes. How a second opinion (Laya) is folded in: it can
 * send work UP to a stronger model, never down to a weaker one.
 */
export function raise(a: TaskClass, b: TaskClass): TaskClass {
  return CLASS_ORDER.indexOf(a) >= CLASS_ORDER.indexOf(b) ? a : b;
}

/**
 * Fold Laya's answer into the keyword class.
 *
 * Laya here is the checkpoint fine-tuned on the owner's own requests
 * (scripts/laya_serve_senka.py, docs/laya.md). Measured 2026-10-03 on 56
 * held-out owner requests, this rule beat both inputs alone: 63% / 78% exact
 * (two label sets) against keywords' 54% / 69%, every hard request kept at hard,
 * and 8 of 12 light requests sent light -- which keywords alone never do.
 *
 *   - Laya's frontier is capped at hard, everywhere: 6 of its ~1100 training
 *     labels were frontier and the 56-request check had none, so that answer
 *     is not trusted to buy the strongest model and a supervisor.
 *   - Keywords say hard or frontier: a floor -- Laya may not lower them. The
 *     keyword rules name billing, migrations, production; those stay strong.
 *   - Otherwise Laya decides, down to light.
 */
export function layaDecide(
  keyword: TaskClass,
  laya: { readonly layaKlass: TaskClass } | null,
): { readonly klass: TaskClass; readonly raised: boolean; readonly lowered: boolean; readonly why?: string } {
  if (laya === null) return { klass: keyword, raised: false, lowered: false };
  const kw = CLASS_ORDER.indexOf(keyword);
  const capped: TaskClass = laya.layaKlass === 'frontier' ? 'hard' : laya.layaKlass;
  const klass = kw >= CLASS_ORDER.indexOf('hard') ? raise(keyword, capped) : capped;
  const k = CLASS_ORDER.indexOf(klass);
  if (k === kw) return { klass, raised: false, lowered: false };
  return { klass, raised: k > kw, lowered: k < kw, why: `Laya: ${laya.layaKlass} (keywords: ${keyword})` };
}

/** Outcomes that count as the work failing at its class. */
const FAILED = new Set(['failed', 'exhausted', 'rejected']);

/**
 * Two failures in a row send the next auto turn one class up -- and it keeps
 * climbing while the failures continue.
 *
 * `recent` is the session's outcomes, oldest first. The trailing run of
 * consecutive failures (with a known class) is what counts; the first success
 * ends the run and clears it. With two or more in the run, the target is one
 * class above the STRONGEST class in it: standard, standard -> hard; then a
 * failure at hard -> frontier. Measuring only "the last two, same class" sent a
 * third failure back down to the class that had already failed twice.
 *
 * Never lowers: the result is the higher of the request's own class and the
 * escalation. Nothing above frontier.
 */
export function escalateAfterFailures(
  klass: TaskClass,
  recent: readonly { readonly status: string; readonly klass?: string }[],
): { readonly klass: TaskClass; readonly escalated: boolean; readonly why?: string } {
  // A supervisor rejection REPLACES the 'done' its task recorded just before
  // it: the worker said done, the supervisor said no, and the task failed.
  const withClass: { status: string; klass?: string }[] = [];
  for (const r of recent) {
    if (r.klass === undefined || !(CLASS_ORDER as readonly string[]).includes(r.klass)) continue;
    if (r.status === 'rejected' && withClass.at(-1)?.status === 'done') withClass.pop();
    withClass.push(r);
  }
  const run: TaskClass[] = [];
  for (let i = withClass.length - 1; i >= 0; i--) {
    const r = withClass[i]!;
    if (!FAILED.has(r.status)) break;
    run.push(r.klass as TaskClass);
  }
  if (run.length < 2) return { klass, escalated: false };
  const strongest = run.reduce((a, b) => raise(a, b));
  const target = raise(klass, escalate(strongest));
  if (target === klass) return { klass, escalated: false };
  return { klass: target, escalated: true, why: `${run.length} failures in a row (up to ${strongest}) -> ${target}` };
}

/** One step up, or the same class at the top. Used after repeated failures. */
export function escalate(k: TaskClass): TaskClass {
  return CLASS_ORDER[Math.min(CLASS_ORDER.indexOf(k) + 1, CLASS_ORDER.length - 1)] as TaskClass;
}

/**
 * Who is asked first, for every class. Claude leads; the rest follow so that an
 * unavailable Claude still routes rather than failing.
 */
export const VENDOR_ORDER: readonly string[] = ['claude', 'gpt', 'gemini', 'kimi', 'deepseek'];

/**
 * What a class buys: a rung on the vendor's ladder and a reasoning depth.
 *
 * Light and standard share the standard rung and differ only in effort -- the
 * whole point of the no-small-models rule.
 */
export const CLASS_PLAN: Readonly<Record<TaskClass, Rung>> = {
  light: { tier: 'standard', effort: 'low' },
  standard: { tier: 'standard', effort: 'medium' },
  hard: { tier: 'hard', effort: 'high' },
  // xhigh, not max, since 2026-10-13: Fable 5.1 scores 53 at both on the
  // Artificial Analysis index, for 120M against 190M output tokens. max is
  // what a failure at xhigh buys (`routeAfterFailures` deepen).
  frontier: { tier: 'frontier', effort: 'xhigh' },
};

/** A rung of the ladder: which of the vendor's models, thinking how long. */
export interface Rung {
  readonly tier: ModelTier;
  readonly effort: Effort;
}

/** A plan-shaped hard request (`Classification.planShaped`): the standard model, thinking hard. */
export const PLAN_RUNG: Rung = { tier: 'standard', effort: 'high' };

/** Which A/B comparison a turn belongs to. Light and standard have none: output is 4-5% of their cost. */
export type AbBucket = 'plan' | 'hard' | 'frontier';

/**
 * The A/B arms of docs/PLAN-effort.md Faza 3, per bucket. The FIRST arm of each
 * is the plan's default -- what runs when the experiment is off.
 *
 *   plan     -- Sonnet high vs Opus medium (today's Opus high is neither)
 *   hard     -- Opus high (today) vs Opus medium: -28% output tokens, -3 on AA
 *   frontier -- Fable xhigh vs Fable max (today) vs Opus xhigh (56 on AA, above Fable max's 53)
 *
 * Named for Claude, defined as rungs: another vendor runs the same comparison
 * on its own ladder (gpt: Sol high vs Sol medium ...).
 */
export const AB_ARMS: Readonly<Record<AbBucket, readonly { readonly id: string; readonly rung: Rung }[]>> = {
  plan: [
    { id: 'sonnet-high', rung: PLAN_RUNG },
    { id: 'opus-medium', rung: { tier: 'hard', effort: 'medium' } },
  ],
  hard: [
    { id: 'opus-high', rung: CLASS_PLAN.hard },
    { id: 'opus-medium', rung: { tier: 'hard', effort: 'medium' } },
  ],
  frontier: [
    { id: 'fable-xhigh', rung: CLASS_PLAN.frontier },
    { id: 'fable-max', rung: { tier: 'frontier', effort: 'max' } },
    { id: 'opus-xhigh', rung: { tier: 'hard', effort: 'xhigh' } },
  ],
};

/** The A/B experiment runs unless SENKA_EFFORT_AB=0; off, every turn takes its bucket's first arm. */
export function abEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env['SENKA_EFFORT_AB'] !== '0';
}

/**
 * docs/PLAN-effort.md, Faza 0: "Osnovno merenje: posle popravke dve nedelje
 * bez drugih promena". The measurement fix ships together with Faze 1 and 3,
 * so for the first BASELINE_DAYS after it runs Senka routes exactly as it did
 * before the plan -- BASELINE_PLAN, no plan rung, no plan-mode light, no A/B
 * arm -- and only measures. Then Faza 1 and the A/B arms start on their own.
 */
export const BASELINE_DAYS = 14;

/** The class plan as it ran before docs/PLAN-effort.md (its "Danas" column): what the baseline measures. */
export const BASELINE_PLAN: Readonly<Record<TaskClass, Rung>> = {
  light: { tier: 'standard', effort: 'low' },
  standard: { tier: 'standard', effort: 'medium' },
  hard: { tier: 'hard', effort: 'high' },
  frontier: { tier: 'frontier', effort: 'max' },
};

/** `baseline`: Faza 0's two weeks, routing as before. `plan`: Faza 1 rungs and, unless SENKA_EFFORT_AB=0, the A/B arms. */
export type EffortStage = 'baseline' | 'plan';

/**
 * Which stage a turn runs in, `startedAt` being when the baseline began (the
 * daemon writes it once, state/effort-baseline.json). SENKA_EFFORT_STAGE =
 * baseline | plan overrides the calendar -- for the owner, and for tests.
 * `day` is 1 on the first day of the baseline.
 */
export function effortStage(
  startedAt: number,
  now: number,
  env: NodeJS.ProcessEnv = process.env,
): { readonly stage: EffortStage; readonly day: number; readonly forced: boolean } {
  const day = Math.max(1, Math.floor((now - startedAt) / 86_400_000) + 1);
  const forced = env['SENKA_EFFORT_STAGE'];
  if (forced === 'baseline' || forced === 'plan') return { stage: forced, day, forced: true };
  return { stage: day <= BASELINE_DAYS ? 'baseline' : 'plan', day, forced: false };
}

/**
 * The arm a session runs in, for one bucket. Assigned PER SESSION, never per
 * turn: a change of effort between requests invalidates the prompt cache
 * (platform docs, effort), and a session that flipped arms every turn would
 * pay that and blur the comparison. A hash of the session id, so the same
 * session lands in the same arm after a restart and nothing is stored.
 */
export function abArm(sessionId: string, bucket: AbBucket): { readonly id: string; readonly rung: Rung } {
  const arms = AB_ARMS[bucket];
  const h = createHash('sha256').update(`${bucket}|${sessionId}`).digest();
  return arms[h.readUInt32BE(0) % arms.length]!;
}

/** The bucket a turn's class falls in, or null when it has no comparison. */
export function abBucket(klass: TaskClass, planShaped: boolean): AbBucket | null {
  if (klass === 'hard') return planShaped ? 'plan' : 'hard';
  if (klass === 'frontier') return 'frontier';
  return null;
}

/**
 * What a turn runs at: the class's rung, refined.
 *
 *   - a plan-shaped hard request takes PLAN_RUNG
 *   - an A/B arm, when the session has one, replaces the bucket's rung
 *   - `deepen` (a failure at the top, see `routeAfterFailures`) raises the effort to max
 */
export function rungFor(klass: TaskClass, opts: { readonly planShaped?: boolean; readonly arm?: { readonly rung: Rung }; readonly deepen?: boolean } = {}): Rung {
  const base = opts.arm?.rung ?? (klass === 'hard' && opts.planShaped === true ? PLAN_RUNG : CLASS_PLAN[klass]);
  return opts.deepen === true ? { tier: base.tier, effort: 'max' } : base;
}

/**
 * Escalation with the finer rungs of docs/PLAN-effort.md:
 *
 *   - two failures in a row at a PLAN-SHAPED hard turn go to hard in full
 *     (Opus high), not to frontier: K2+ sits between standard and hard, so
 *     its failures are counted as standard ones
 *   - otherwise `escalateAfterFailures`, unchanged
 *   - a failure at frontier -- where no class is left to climb -- deepens the
 *     next turn to max: "max only after a failure at xhigh"
 *
 * `recent` records carry `planShaped` from the outcome records.
 */
export function routeAfterFailures(
  klass: TaskClass,
  planShaped: boolean,
  recent: readonly { readonly status: string; readonly klass?: string; readonly planShaped?: boolean }[],
): { readonly klass: TaskClass; readonly planShaped: boolean; readonly deepen: boolean; readonly escalated: boolean; readonly why?: string } {
  const counted = recent.map((r) => (r.planShaped === true && r.klass === 'hard' ? { status: r.status, klass: 'standard' } : r));
  // A plan-shaped request is itself counted one rung lower: two failures at
  // it climb to hard -- the same class, without the plan rung.
  const esc = escalateAfterFailures(planShaped && klass === 'hard' ? 'standard' : klass, counted);
  let out: TaskClass = esc.escalated ? esc.klass : klass;
  if (CLASS_ORDER.indexOf(out) < CLASS_ORDER.indexOf(klass)) out = klass;
  const keepsPlan = planShaped && out === 'hard' && !esc.escalated;
  // The last outcome with a class, after a rejection replaced its 'done'.
  const withClass = recent.filter((r) => r.klass !== undefined);
  const last = withClass.at(-1);
  const deepen = out === 'frontier' && last !== undefined && last.klass === 'frontier' && FAILED.has(last.status);
  const whys = [esc.escalated ? esc.why : undefined, deepen ? `${last!.status} at frontier -> effort max` : undefined].filter((s) => s !== undefined);
  return { klass: out, planShaped: keepsPlan, deepen, escalated: esc.escalated || deepen, ...(whys.length > 0 ? { why: whys.join('; ') } : {}) };
}

/**
 * Pick a provider for a request, given who is actually available.
 *
 * Returns null when nothing is available: the caller then lets the router report
 * that plainly rather than pinning a preference that cannot run.
 *
 * With `balance`, the provider furthest below its share of recent tokens is
 * chosen instead of the first in VENDOR_ORDER. No shares set, or every
 * provider with a share down, falls back to the plain order -- a turn never
 * dies for want of a candidate.
 */
export function pickProvider(
  request: string,
  available: readonly string[],
  balance?: { readonly shares: Readonly<Record<string, number>>; readonly used: Readonly<Record<string, number>> },
  opts: { readonly planOnly?: boolean } = {},
): { readonly provider: string | null; readonly klass: TaskClass; readonly reason: string; readonly planShaped?: boolean } {
  const { klass, reason, planShaped } = classify(request, opts);
  const balanced = balance === undefined ? null : pickBalanced(available, balance.shares, balance.used, VENDOR_ORDER);
  // Said when balancing is on but could not choose, so a turn that went to
  // the plain order is not mistaken for one the balance sent there.
  const fellBack = balanced === null && balance !== undefined && Object.keys(balance.shares).length > 0;
  return {
    provider: balanced ?? firstUp(available),
    klass,
    ...(planShaped === true ? { planShaped: true } : {}),
    reason: fellBack ? `${reason}; balance: no model with a share is up, plain order` : reason,
  };
}

/** A model with at least this share (percent) carries the heavy work; the rest are helpers (owner, 2026-10-26). */
export const MAIN_SHARE = 25;
/** A helper whose 5-hour window is this used (percent) gets no more work, so its plan never runs dry mid-task. */
export const WINDOW_BRAKE = 80;

/**
 * Who answers once the class is final. Hard and frontier go to the main models
 * only; light goes to helpers first, standard to both. A helper is out of play
 * once its weekly token share reaches its share or its 5-hour window passes
 * WINDOW_BRAKE. When the preferred circle is empty (all mains down, all helpers
 * at their cap) the next circle answers -- a turn never dies for want of a
 * candidate. `helperFailed`: the session's last turn failed on a helper, so
 * this one goes to a main. No shares set: null, the caller keeps its pick.
 */
export function pickForClass(
  klass: TaskClass,
  available: readonly string[],
  balance: { readonly shares: Readonly<Record<string, number>>; readonly used: Readonly<Record<string, number>> },
  windows: Readonly<Record<string, number>> = {},
  helperFailed = false,
): string | null {
  const { shares, used } = balance;
  const withShare = available.filter((id) => (shares[id] ?? 0) > 0);
  if (withShare.length === 0) return null;
  const mains = withShare.filter((id) => (shares[id] ?? 0) >= MAIN_SHARE);
  const total = Object.keys(shares).reduce((n, id) => n + Math.max(0, used[id] ?? 0), 0);
  const roomy = (id: string): boolean =>
    (windows[id] ?? 0) < WINDOW_BRAKE && (total === 0 || (used[id] ?? 0) / total < (shares[id] ?? 0) / 100);
  const helpers = withShare.filter((id) => (shares[id] ?? 0) < MAIN_SHARE && roomy(id));
  const hardWork = klass === 'hard' || klass === 'frontier' || helperFailed;
  const circles: (readonly string[])[] = hardWork ? [mains, withShare] : klass === 'light' ? [helpers, mains, withShare] : [[...mains, ...helpers], withShare];
  for (const c of circles) {
    const p = pickBalanced(c, shares, used, VENDOR_ORDER);
    if (p !== null) return p;
  }
  return null;
}

/** The first vendor in VENDOR_ORDER that is up. */
export function firstUp(available: readonly string[]): string | null {
  const up = new Set(available);
  for (const id of VENDOR_ORDER) if (up.has(id)) return id;
  return null;
}

/**
 * The heavy-work cap (owner's rule, 2026-10-31, generalized 2026-11-01): AUTO
 * routing keeps the hard and frontier classes on the main models -- those whose
 * share (Settings → Spend) is at least MAIN_SHARE. A model with a smaller share
 * does fewer and lighter jobs, so one heavy turn cannot burn its (possibly
 * small) weekly limit; the smallest limit used to be hard-coded as the Codex
 * cap, now it is just the usual case of a small share. With NO shares
 * configured the rule has no basis and stays off -- the same "no shares, no
 * class routing" pickForClass answers. An explicit pick passes no skip, so the
 * person's choice always runs. Returns the reason the provider was skipped, or
 * undefined when it may take the task.
 */
export function heavyWorkSkip(
  klass: TaskClass | undefined,
  shares: Readonly<Record<string, number>>,
  id: string,
): string | undefined {
  if (klass !== 'hard' && klass !== 'frontier') return undefined;
  if (Object.keys(shares).length === 0) return undefined;
  const share = shares[id] ?? 0;
  if (share >= MAIN_SHARE) return undefined;
  return `auto routing keeps ${klass} work on the main models (share ${MAIN_SHARE}% or more in Settings → Spend; ${id} has ${share}%) -- raise its share or pick it explicitly to send it this task`;
}

/**
 * The model and effort a given vendor should use for a class.
 *
 * Null when that vendor has no model it may run -- every one it lists is small.
 */
export function tuningFor(
  cfg: ProviderConfig,
  klass: TaskClass,
  rung?: Rung,
): { readonly model: string; readonly effort: Effort; readonly tier: ModelTier } | null {
  const plan = rung ?? CLASS_PLAN[klass];
  const model = rung === undefined && klass === 'light' && cfg.lightModel ? cfg.lightModel : modelFor(cfg, plan.tier);
  if (model === null) return null;
  // agy's Gemini carries its depth in the model id (gemini-3.8-flash-low/
  // -medium/-high, gemini-4-argon-low/-medium/-high) and refuses `--effort`
  // beside it, so the class's depth is written INTO the id. Until 2026-10-18
  // the id's own suffix won instead: light and standard both ran Flash High,
  // hard Argon Medium, and the A/B arms gave Gemini one and the same id.
  // agy has no deeper level than high, so xhigh and max run as high. The
  // route line still reports the depth that RAN.
  if (cfg.cli === 'agy' && AGY_DEPTH_SUFFIX.test(model)) {
    const depth = agyDepth(plan.effort);
    return { model: model.replace(AGY_DEPTH_SUFFIX, `-${depth}`), effort: depth, tier: plan.tier };
  }
  return { model, effort: plan.effort, tier: plan.tier };
}

const AGY_DEPTH_SUFFIX = /-(low|medium|high)$/;

/** The depth agy can run for a class's effort: it lists low, medium and high only. */
function agyDepth(effort: Effort): 'low' | 'medium' | 'high' {
  return effort === 'low' || effort === 'medium' ? effort : 'high';
}

/**
 * The owner asks to carry out a plan (a whole list of phases), not to answer one
 * message. Such a turn gets no step cap: session 6a79f608 (2026-12-15), "izvedi
 * ostatak plana do kraja", was judged standard and stopped at 60 steps with
 * 10 phases open while it was still writing code.
 */
const RUNS_PLAN = [
  /(?<![\p{L}])(?:izvedi|izvrši|izvrsi|sprovedi|odradi|nastavi|završi|zavrsi|primeni|implementiraj)(?:\s+[\p{L}\d]+){0,5}?\s+plan(?:a|u|om)?(?![\p{L}])/iu,
  /\b(?:carry out|execute|implement|finish|continue)(?:\s+\w+){0,5}?\s+plan\b/i,
];

export function runsPlan(request: string): boolean {
  return RUNS_PLAN.some((re) => re.test(request));
}

/**
 * Bounds for ordinary turns only; callers exclude Copilot and supervisor repairs.
 * Standard's 60 is a share, given again while the work moves: of the 13 turns it
 * ended by 2026-12-28, 11 had changed files.
 */
export function stepCapFor(klass: TaskClass): number | undefined {
  return klass === 'light' ? 20 : klass === 'standard' ? 60 : undefined;
}
