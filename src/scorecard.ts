/**
 * Which model actually finishes this owner's work -- measured, not believed.
 *
 * Senka runs five vendors under one set of rules, which makes a comparison
 * possible that no single-vendor tool can make: same owner, same repositories,
 * same proof gate, different model. Until 2026-09-25 nothing recorded it; the
 * router's order was a guess and "GPT is worse at this" was an opinion.
 *
 * MEASURE ONLY. Nothing here changes routing. With a handful of turns a ranking
 * would be noise with authority -- the same mistake as the cheap stuck-judge
 * removed on 2026-09-22 (supervisor.ts). The table is for the owner to read; a
 * router that consults it is a later step, once the counts are honest.
 *
 * One append-only JSONL file per daemon, next to the session logs. Two row
 * kinds, because a turn's review arrives after its outcome is stored:
 *   turn    -- who worked, at what class, how it ended, what the proof said, cost
 *   verdict -- what the reviewer / verifier then said about that worker's turn
 */

import { appendFile, readFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';

export type ScoreRow =
  | {
      readonly kind: 'turn';
      readonly at: string;
      readonly session: string;
      readonly provider: string;
      readonly model?: string;
      readonly klass?: string;
      readonly status: string;
      /** Whole-turn step budget; absent for uncapped work. */
      readonly stepCap?: number;
      /** 'pass' | 'fail' | 'unavailable', or absent when no proof ran. */
      readonly proof?: string;
      /**
       * Marginal cost. 0 for a subscription provider (cost.ts: a fact about
       * the bill); absent when unknown -- the two must never read alike.
       */
      readonly usd?: number;
      /** What the turn consumed, whatever the bill says: a subscription is not free capacity. */
      readonly inputTokens?: number;
      readonly outputTokens?: number;
      /**
       * The part of inputTokens the vendor served from its prompt cache. Until
       * 2026-09-26 it was folded into inputTokens and dropped, so a turn
       * reading "9.2M input" could not say whether that was 9.2M fresh tokens
       * or 9M cheap re-reads -- the one number that decides whether the
       * per-step CLI process is a cost problem.
       */
      readonly cachedTokens?: number;
      /** Part of inputTokens written into the cache; part of outputTokens spent thinking (docs/PLAN-effort.md Faza 0). */
      readonly cacheWriteTokens?: number;
      readonly thinkingTokens?: number;
      /**
       * The reasoning depth the turn's worker was asked for. Until 2026-10-13
       * it was only implied by the class -- and the class no longer fixes it
       * (a plan-shaped request, an A/B arm, a retry at max).
       */
      readonly effort?: string;
      /** The A/B arm this session runs in, when its class has one (classify.ts AB_ARMS). */
      readonly abArm?: string;
      /** docs/PLAN-effort.md: 'baseline' (Faza 0, routing as before the plan) or 'plan' (Faza 1 and A/B). Absent before 2026-10-13. */
      readonly effortStage?: string;
      /** Claude turns only: whether Ponytail's rules were in the worker's prompt (ponytail.ts). Absent before 2026-10-20. */
      readonly ponytail?: 'on' | 'off';
      /** Where the turn's wall time went (turn-timing.ts). Absent before 2026-10-23. */
      readonly timing?: import('./turn-timing.ts').TurnTiming;
      readonly fixRound: number;
    }
  | {
      readonly kind: 'verdict';
      readonly at: string;
      readonly session: string;
      /** The WORKER whose turn this verdict is about -- not the reviewer. */
      readonly provider: string;
      readonly verdict: string;
      /** Who judged, when known -- so a reviewer that never passes anything can be named. */
      readonly reviewer?: string;
    };

/**
 * How many recent review verdicts the alarm looks at, and how many it needs
 * before it speaks. Measured 2026-09-26: the first five reviews ever recorded
 * were all FIX, one of them rejecting a plan for containing no code. A reviewer
 * that never passes anything is not strict; it is misconfigured, and every
 * FIX it issues is a fix round the owner waits through.
 */
export const REVIEW_ALARM_WINDOW = 8;
export const REVIEW_ALARM_MIN = 5;

export async function appendScore(file: string, row: ScoreRow): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  await appendFile(file, `${JSON.stringify(row)}\n`, 'utf8');
}

export interface ProviderScore {
  readonly provider: string;
  turns: number;
  done: number;
  /** Ended as done with plan steps still open after the automatic continues. */
  doneOpen: number;
  /** Ended by asking the owner (ask_owner). */
  questions: number;
  failed: number;
  stopped: number;
  proofPass: number;
  proofFail: number;
  proofUnavailable: number;
  fixRounds: number;
  reviewPass: number;
  reviewFix: number;
  verified: number;
  verifyFailed: number;
  usd: number;
  /** Turns whose cost was not known (no usage reported, or a model with no rate). */
  usdUnknown: number;
  /** Turns whose worker reported no token count at all: not zero spend, an unread one. */
  noUsage: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
}

export interface Scorecard {
  /**
   * Said when none of the last REVIEW_ALARM_WINDOW review verdicts (at least
   * REVIEW_ALARM_MIN of them) was a PASS; null otherwise. Across all reviewers.
   */
  readonly reviewAlarm: string | null;
  /**
   * The same test per reviewer, keyed by the `reviewer` recorded on the row.
   * The daemon attaches only the alarm of the reviewer whose FIX it is showing
   * -- a strict reviewer must not be labelled by another one's history.
   */
  readonly reviewAlarms: Readonly<Record<string, string>>;
  /**
   * One line per provider most of whose recent turns recorded no token count:
   * its usage reader is not seeing what the vendor's tool prints (a new tool
   * version, a changed stream). Kimi and Gemini read 0 on every turn for
   * weeks before anyone looked (2026-12-22).
   */
  readonly usageAlarms: readonly string[];
  readonly rows: number;
  /** Lines that could not be parsed -- counted, never silently dropped. */
  readonly unreadable: number;
  readonly providers: readonly ProviderScore[];
  readonly byClass: Readonly<Record<string, readonly ProviderScore[]>>;
  /** The effort A/B (docs/PLAN-effort.md Faza 3), per arm; empty until a turn records one. */
  readonly arms: readonly ArmScore[];
}

/**
 * One A/B arm, counted PER SESSION -- the unit the arm is assigned by -- so a
 * cheaper arm that needs more fix rounds pays for them in its own numbers.
 */
export interface ArmScore {
  readonly arm: string;
  /** The class its turns ran at (a plan-shaped hard turn is 'hard' here too). */
  readonly klass: string;
  readonly sessions: number;
  readonly turns: number;
  /** Sessions whose last turn ended done. */
  readonly doneSessions: number;
  /**
   * Sessions whose FIRST proof run passed, and sessions whose first proof run
   * failed (docs/PLAN-effort.md Faza 3: "proof pass na prvom pokušaju"). A
   * session that failed and was then repaired counts as a failure here; what
   * the repair cost stays in fixRounds and in the session's tokens.
   */
  readonly proofPass: number;
  readonly proofFail: number;
  /** Turns that were fix rounds, and review FIX verdicts on the arm's sessions. */
  readonly fixRounds: number;
  readonly reviewFix: number;
  /** Tokens per session: median and 90th percentile. */
  readonly inputP50: number;
  readonly inputP90: number;
  readonly outputP50: number;
  readonly outputP90: number;
}

function quantile(values: readonly number[], q: number): number {
  if (values.length === 0) return 0;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((s.length - 1) * q))]!;
}

/** The arms table. Rows with no `abArm` (before 2026-10-13, light/standard, experiment off) are not in it. */
export function armScores(lines: readonly string[]): ArmScore[] {
  interface S { arm: string; klass: string; turns: number; last: string; firstProof: 'pass' | 'fail' | undefined; fixRounds: number; reviewFix: number; input: number; output: number }
  const sessions = new Map<string, S>();
  const armOf = new Map<string, string>();
  for (const line of lines) {
    if (line.trim() === '') continue;
    let v: unknown;
    try {
      v = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRow(v)) continue;
    if (v.kind === 'verdict') {
      const key = armOf.get(v.session);
      const s = key === undefined ? undefined : sessions.get(key);
      if (s !== undefined && v.verdict === 'FIX') s.reviewFix++;
      continue;
    }
    if (v.abArm === undefined) continue;
    const klass = v.klass ?? 'unclassified';
    const key = `${v.session}|${v.abArm}|${klass}`;
    armOf.set(v.session, key);
    let s = sessions.get(key);
    if (s === undefined) {
      s = { arm: v.abArm, klass, turns: 0, last: '', firstProof: undefined, fixRounds: 0, reviewFix: 0, input: 0, output: 0 };
      sessions.set(key, s);
    }
    s.turns++;
    s.last = v.status;
    if (s.firstProof === undefined && (v.proof === 'pass' || v.proof === 'fail')) s.firstProof = v.proof;
    if (v.fixRound > 0) s.fixRounds++;
    s.input += v.inputTokens ?? 0;
    s.output += v.outputTokens ?? 0;
  }
  const groups = new Map<string, S[]>();
  for (const s of sessions.values()) {
    const g = `${s.klass}|${s.arm}`;
    groups.set(g, [...(groups.get(g) ?? []), s]);
  }
  return [...groups.values()]
    .map((g) => ({
      arm: g[0]!.arm,
      klass: g[0]!.klass,
      sessions: g.length,
      turns: g.reduce((n, s) => n + s.turns, 0),
      doneSessions: g.filter((s) => s.last === 'done').length,
      proofPass: g.filter((s) => s.firstProof === 'pass').length,
      proofFail: g.filter((s) => s.firstProof === 'fail').length,
      fixRounds: g.reduce((n, s) => n + s.fixRounds, 0),
      reviewFix: g.reduce((n, s) => n + s.reviewFix, 0),
      inputP50: quantile(g.map((s) => s.input), 0.5),
      inputP90: quantile(g.map((s) => s.input), 0.9),
      outputP50: quantile(g.map((s) => s.output), 0.5),
      outputP90: quantile(g.map((s) => s.output), 0.9),
    }))
    .sort((a, b) => a.klass.localeCompare(b.klass) || a.arm.localeCompare(b.arm));
}

function blank(provider: string): ProviderScore {
  return {
    provider,
    turns: 0,
    done: 0,
    doneOpen: 0,
    questions: 0,
    failed: 0,
    stopped: 0,
    proofPass: 0,
    proofFail: 0,
    proofUnavailable: 0,
    fixRounds: 0,
    reviewPass: 0,
    reviewFix: 0,
    verified: 0,
    verifyFailed: 0,
    usd: 0,
    usdUnknown: 0,
    noUsage: 0,
    inputTokens: 0,
    outputTokens: 0,
    cachedTokens: 0,
  };
}

function isRow(v: unknown): v is ScoreRow {
  if (typeof v !== 'object' || v === null) return false;
  const r = v as Record<string, unknown>;
  return (r['kind'] === 'turn' || r['kind'] === 'verdict') && typeof r['provider'] === 'string';
}

export function summarise(lines: readonly string[]): Scorecard {
  const all = new Map<string, ProviderScore>();
  const byClass = new Map<string, Map<string, ProviderScore>>();
  /** The class of each session's latest turn, so a verdict lands in the right bucket. */
  const lastClass = new Map<string, string>();
  let rows = 0;
  let unreadable = 0;
  /** PASS / FIX review verdicts in file order, for the alarm. */
  const reviews: { verdict: string; reviewer?: string }[] = [];
  /** Per provider, whether each turn carried a token count, in file order. */
  const counted = new Map<string, boolean[]>();

  const touch = (map: Map<string, ProviderScore>, p: string): ProviderScore => {
    let s = map.get(p);
    if (s === undefined) {
      s = blank(p);
      map.set(p, s);
    }
    return s;
  };

  for (const line of lines) {
    if (line.trim() === '') continue;
    let v: unknown;
    try {
      v = JSON.parse(line);
    } catch {
      unreadable++;
      continue;
    }
    if (!isRow(v)) {
      unreadable++;
      continue;
    }
    rows++;
    // A stopped or failed turn may have ended before any model step: only finished work is evidence of a blind reader.
    if (v.kind === 'turn' && (v.status === 'done' || v.status === 'done-open' || v.status === 'question')) {
      const list = counted.get(v.provider) ?? [];
      list.push(hasUsage(v));
      counted.set(v.provider, list);
    }
    if (v.kind === 'verdict' && (v.verdict === 'PASS' || v.verdict === 'FIX')) {
      reviews.push({ verdict: v.verdict, ...(v.reviewer !== undefined ? { reviewer: v.reviewer } : {}) });
    }
    const klass = v.kind === 'turn' ? (v.klass ?? 'unclassified') : (lastClass.get(`${v.session}|${v.provider}`) ?? 'unclassified');
    if (v.kind === 'turn') lastClass.set(`${v.session}|${v.provider}`, klass);
    let perClass = byClass.get(klass);
    if (perClass === undefined) {
      perClass = new Map();
      byClass.set(klass, perClass);
    }
    for (const s of [touch(all, v.provider), touch(perClass, v.provider)]) {
      if (v.kind === 'turn') {
        s.turns++;
        if (v.status === 'done') s.done++;
        else if (v.status === 'done-open') s.doneOpen++;
        else if (v.status === 'question') s.questions++;
        else if (v.status === 'failed' || v.status === 'exhausted') s.failed++;
        else if (v.status === 'stopped') s.stopped++;
        if (v.proof === 'pass') s.proofPass++;
        else if (v.proof === 'fail') s.proofFail++;
        else if (v.proof === 'unavailable') s.proofUnavailable++;
        if (v.fixRound > 0) s.fixRounds++;
        if (typeof v.usd === 'number') s.usd += v.usd;
        else s.usdUnknown++;
        if (!hasUsage(v)) s.noUsage++;
        if (typeof v.inputTokens === 'number') s.inputTokens += v.inputTokens;
        if (typeof v.outputTokens === 'number') s.outputTokens += v.outputTokens;
        if (typeof v.cachedTokens === 'number') s.cachedTokens += v.cachedTokens;
      } else {
        if (v.verdict === 'PASS') s.reviewPass++;
        else if (v.verdict === 'FIX') s.reviewFix++;
        else if (v.verdict === 'VERIFIED') s.verified++;
        else if (v.verdict === 'VERIFY FAILED') s.verifyFailed++;
      }
    }
  }

  const sorted = (m: Map<string, ProviderScore>): ProviderScore[] => [...m.values()].sort((a, b) => b.turns - a.turns);
  return {
    reviewAlarm: reviewAlarm(reviews),
    reviewAlarms: Object.fromEntries(
      [...new Set(reviews.map((r) => r.reviewer).filter((r): r is string => r !== undefined))]
        .map((who) => [who, reviewAlarm(reviews.filter((r) => r.reviewer === who))] as const)
        .filter((e): e is readonly [string, string] => e[1] !== null),
    ),
    usageAlarms: [...counted].flatMap(([provider, list]) => {
      const recent = list.slice(-USAGE_ALARM_WINDOW);
      const blind = recent.filter((ok) => !ok).length;
      return recent.length >= USAGE_ALARM_MIN && blind * 2 > recent.length
        ? [`${provider}: ${blind} of its last ${recent.length} finished turns recorded no token count -- its usage reader is not seeing what the vendor's tool prints.`]
        : [];
    }),
    rows,
    unreadable,
    providers: sorted(all),
    byClass: Object.fromEntries([...byClass].map(([k, m]) => [k, sorted(m)])),
    arms: armScores(lines),
  };
}

const USAGE_ALARM_WINDOW = 10;
const USAGE_ALARM_MIN = 3;

/** Whether a turn row carries a token count: absent (not reported) and 0 + 0 (how it was written before 2026-12-22) both mean none. */
function hasUsage(v: { inputTokens?: number; outputTokens?: number }): boolean {
  return (typeof v.inputTokens === 'number' ? v.inputTokens : 0) + (typeof v.outputTokens === 'number' ? v.outputTokens : 0) > 0;
}

function reviewAlarm(reviews: readonly { verdict: string; reviewer?: string }[]): string | null {
  const recent = reviews.slice(-REVIEW_ALARM_WINDOW);
  if (recent.length < REVIEW_ALARM_MIN || recent.some((r) => r.verdict === 'PASS')) return null;
  const who = [...new Set(recent.map((r) => r.reviewer).filter((r): r is string => r !== undefined))];
  return (
    `The supervisor has not passed any of the last ${recent.length} reviews` +
    `${who.length > 0 ? ` (reviewers: ${who.join(', ')})` : ''}. ` +
    'A reviewer that never passes is more likely misjudging the task than the work -- read its items against what was actually asked.'
  );
}

/** Read and summarise; a file that does not exist yet is an empty card. */
export async function readScorecard(file: string): Promise<Scorecard> {
  const text = await readFile(file, 'utf8').catch((e: NodeJS.ErrnoException) => {
    if (e.code === 'ENOENT') return '';
    throw e;
  });
  return summarise(text.split('\n'));
}
