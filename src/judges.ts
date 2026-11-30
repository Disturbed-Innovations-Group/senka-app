/**
 * Second opinions on how demanding a request is, from real models.
 *
 * The keyword classifier (classify.ts) reads words, not meaning: "sredi da se
 * kartice ne duplaju" names no risky word and is filed standard whatever it
 * takes. Laya (laya-shadow.ts) was meant to catch that, and measured 2026-09-25
 * it did not -- it filed "run the billing migration on production and fix the
 * RLS policy" as standard twice, at confidence 0.04-0.21.
 *
 * The same four requests put to Kimi k3 and DeepSeek v4 Pro (main models, low
 * reasoning effort, this module's prompt) came back 4/4 correct from both,
 * billing-on-production as HARD included. The price is time: 2.1 to 8.7 s per
 * answer on the owner's line, which is why JUDGE_WAIT_MS is 8 s and not the
 * 3 s first estimated.
 *
 * Three rules, each tested in judges.test.ts:
 *
 *   - Asked in parallel, each on its own timeout. One slow or broken judge
 *     never holds the others, and `askJudges` never rejects: a failure is a
 *     vote with `error` set, said on the task strip, never a silent absence.
 *   - Read strictly. A reply without exactly one agreeing `CLASS: <X>` line is
 *     no vote -- "HARD or FRONTIER" is not an answer, and neither is the
 *     prompt's own template echoed back.
 *   - The council decides (owner, 2026-10-27: "procena na kontekstu poruke,
 *     ne na dužini"). Three judges, `councilClass`: the majority, else the
 *     median; one answer alone never below standard. The judges may LOWER
 *     what the keywords said -- only `riskFloor` (classify.ts) and a judge
 *     naming a real risk keep a turn at hard. Laya is asked and shown, but
 *     does not vote; keywords and Laya decide only when no judge answered.
 *
 * Off switch: SENKA_JUDGES=0. Wait: SENKA_JUDGE_WAIT_MS.
 */

import type { TaskClass } from './classify.ts';
import { CLASS_ORDER } from './classify.ts';
import type { SupervisorPick } from './supervisor.ts';
import type { Usage } from './cost.ts';

/**
 * Who is asked, in this order on the strip. Three, so two answers arrive even
 * when one judge is slow or down (owner, 2026-10-27: "3 sudije"). Claude runs
 * on the owner's subscription through its CLI -- never an API key -- and is
 * the slowest to start, which the quorum below absorbs.
 *
 * Kimi is back as a judge only (owner, 2026-10-27). It was taken off on
 * 2026-10-25 because naming every session spent its weekly quota (157
 * "weekly (7-day) usage limit" 429s); naming now has its own list, NAMER_IDS.
 */
export const JUDGE_IDS: readonly string[] = ['claude', 'kimi', 'deepseek'];

/** Who names sessions and writes reject briefs (daemon.ts nameRoster). Never Kimi: see JUDGE_IDS. */
export const NAMER_IDS: readonly string[] = ['deepseek'];

/** Two judges that agree settle the class; the rest are cancelled, not waited for. */
export const JUDGE_QUORUM = 2;

/** A risk a judge may name that keeps the turn at hard or above. */
const RISKS = new Set(['production', 'security', 'billing', 'irreversible']);

/** Measured 2026-09-25: 7 of 8 answers inside 8 s, the slowest 8.7 s. */
export const JUDGE_WAIT_MS = 8000;

/**
 * SENKA_JUDGE_WAIT_MS, read. A value that is not a number of milliseconds is
 * said at startup and replaced by the default -- never read as 0, which would
 * silently turn the judges off.
 */
export function judgeWaitFrom(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return JUDGE_WAIT_MS;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) {
    console.error(`SENKA_JUDGE_WAIT_MS=${JSON.stringify(raw)} is not a number of milliseconds -- using ${JUDGE_WAIT_MS}`);
    return JUDGE_WAIT_MS;
  }
  return Math.round(n);
}

/** One judge's say on one request. */
export interface JudgeVote {
  readonly id: string;
  readonly model?: string;
  /** Present only when the reply was read cleanly. */
  readonly klass?: TaskClass;
  /** The judge's one sentence on why, when it gave one. */
  readonly reason?: string;
  /** The judge named a risk (production, security, billing, irreversible). */
  readonly risk?: string;
  /** Why there is no class: timeout, provider error, unreadable reply. */
  readonly error?: string;
  /**
   * Not asked at all (switched off, not configured, a fix round) -- drawn
   * muted, apart from a judge that was asked and FAILED, which is drawn red.
   */
  readonly skipped?: boolean;
  readonly ms: number;
  readonly usage?: Usage;
}

const SYSTEM = 'You classify requests sent to a coding assistant. Reply in the exact format asked and nothing else.';

/**
 * Worded from classify.ts's own classes, so every opinion is about the same
 * thing -- and about the CONTENT: measured 2026-10-27, a 3307-character
 * dictation that only rearranged one settings page went to the strongest
 * model on its length alone.
 */
export function judgePrompt(task: string, context = ''): string {
  return [
    'You judge how demanding a request to a coding assistant is, and so which model should do it.',
    'Judge the CONTENT only. Length is NOT a signal: a long dictated message can describe a simple change, and one short line can be a production migration.',
    '',
    'Look at four things:',
    '1. INTENT - a question or lookup, a change, a plan or design, debugging an unknown cause, operations (deploy, data).',
    '2. SCOPE - one screen or file, a few files, many files, a whole system.',
    '3. RISK - none, user data, production, security/auth, money/billing, irreversible deletion.',
    '4. UNKNOWNS - is the cause or the approach already known, or must it be found out.',
    '',
    'Classes:',
    'LIGHT: read, list, answer; nothing changes.',
    'STANDARD: a well-scoped change with a known approach and no special risk (e.g. rearrange, restyle or relabel elements on one page, even when described at length).',
    'HARD: many files; real risk (data, production, security, billing, migrations); debugging an unknown cause; a real trade-off between designs.',
    'FRONTIER: designing or re-architecting a whole system, or a decision that is expensive to reverse.',
    ...(context.trim() === '' ? [] : ['', 'Conversation so far (the request may continue it):', '"""', context.slice(0, 2000), '"""']),
    '',
    'Request:',
    '"""',
    task.slice(0, 6000),
    '"""',
    '',
    'Reply with ONE JSON object and nothing else:',
    '{"klass":"light|standard|hard|frontier","intent":"question|change|plan|debug|ops","scope":"one|few|many|system","risk":"none|data|production|security|billing|irreversible","reason":"<one sentence, in the request\'s language>"}',
  ].join('\n');
}

/**
 * A judge's answer, read strictly: one JSON object whose `klass` is a class,
 * or -- from a judge that answers in the older form -- one agreeing CLASS line.
 * Null otherwise, never a guess.
 */
export function parseVote(text: string): { readonly klass: TaskClass; readonly reason?: string; readonly risk?: string } | null {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start !== -1 && end > start) {
    try {
      const o = JSON.parse(text.slice(start, end + 1)) as Record<string, unknown>;
      const k = typeof o['klass'] === 'string' ? o['klass'].toLowerCase() : '';
      if (!(CLASS_ORDER as readonly string[]).includes(k)) return null;
      const reason = typeof o['reason'] === 'string' && o['reason'].trim() !== '' ? o['reason'].trim().slice(0, 200) : undefined;
      const risk = typeof o['risk'] === 'string' && o['risk'] !== 'none' ? o['risk'].toLowerCase() : undefined;
      return { klass: k as TaskClass, ...(reason !== undefined ? { reason } : {}), ...(risk !== undefined ? { risk } : {}) };
    } catch {
      return null;
    }
  }
  const k = parseClass(text);
  return k === null ? null : { klass: k };
}

/**
 * The council's class from the votes that answered. Null with none.
 *
 *   - one vote: that class, but never below standard -- one opinion alone
 *     does not buy the lightest effort;
 *   - a strict majority: its class;
 *   - otherwise the median, the higher middle on an even count (two votes
 *     that differ take the higher; three different take the middle one).
 */
export function councilClass(votes: readonly TaskClass[]): TaskClass | null {
  if (votes.length === 0) return null;
  if (votes.length === 1) return highest('standard', votes[0]);
  for (const c of CLASS_ORDER) {
    if (votes.filter((v) => v === c).length * 2 > votes.length) return c;
  }
  const sorted = [...votes].sort((a, b) => CLASS_ORDER.indexOf(a) - CLASS_ORDER.indexOf(b));
  return sorted[Math.floor(sorted.length / 2)]!;
}

/**
 * The last few exchanges before this request, oldest first, for the judges:
 * "ok, uradi to" alone reads as nothing. The request itself is left out when
 * it is already the last record.
 */
export function judgeContext(records: readonly { readonly t: string; readonly text?: unknown }[], current: string): string {
  const said = records.filter((r): r is { t: 'user' | 'assistant'; text: string } => (r.t === 'user' || r.t === 'assistant') && typeof r.text === 'string' && r.text.trim() !== '');
  const last = said.at(-1);
  const before = last !== undefined && last.t === 'user' && last.text.trim() === current.trim() ? said.slice(0, -1) : said;
  return before
    .slice(-4)
    .map((r) => `${r.t === 'user' ? 'Person' : 'Assistant'}: ${r.text.trim().slice(0, 500)}`)
    .join('\n');
}

/** Whether any judge named a risk that keeps the turn at hard or above. */
export function judgesSawRisk(votes: readonly JudgeVote[]): boolean {
  return votes.some((v) => v.risk !== undefined && RISKS.has(v.risk));
}

/**
 * The class, read strictly: every `CLASS:` line must name the same single
 * class with nothing but emphasis around it. Null otherwise -- never a guess.
 */
export function parseClass(text: string): TaskClass | null {
  const re = /^[ \t]*\**[ \t]*CLASS[ \t]*:[ \t]*\**[ \t]*(LIGHT|STANDARD|HARD|FRONTIER)[ \t]*\**[ \t]*$/gim;
  const found = new Set([...text.matchAll(re)].map((m) => m[1]!.toLowerCase()));
  if (found.size !== 1) return null;
  return [...found][0] as TaskClass;
}

/** The highest of the classes given; `fallback` when there are none. */
export function highest(fallback: TaskClass, ...classes: readonly (TaskClass | undefined)[]): TaskClass {
  let top = CLASS_ORDER.indexOf(fallback);
  for (const c of classes) {
    if (c === undefined) continue;
    const i = CLASS_ORDER.indexOf(c);
    if (i > top) top = i;
  }
  return CLASS_ORDER[top]!;
}

/**
 * Ask every judge at once. Resolves when each has answered, failed or timed
 * out -- so never later than `timeoutMs` plus a tick. Never rejects.
 */
export async function askJudges(
  picks: readonly SupervisorPick[],
  task: string,
  opts: {
    readonly timeoutMs?: number;
    readonly signal?: AbortSignal;
    readonly now?: () => number;
    /** The conversation before this request, so "ok, uradi" is judged by what it continues. */
    readonly context?: string;
    /** Settle as soon as this many judges agree; the rest are cancelled. Absent: wait for all. */
    readonly quorum?: number;
  } = {},
): Promise<JudgeVote[]> {
  const timeoutMs = opts.timeoutMs ?? JUDGE_WAIT_MS;
  const now = opts.now ?? Date.now;
  const prompt = judgePrompt(task, opts.context);
  // Aborted once `quorum` judges agree: the class is decided, a later answer
  // could not change it, and a running CLI or request is not left billing.
  const settled = new AbortController();
  const tally = new Map<TaskClass, number>();

  return Promise.all(
    picks.map(async (p): Promise<JudgeVote> => {
      const started = now();
      const ms = (): number => Math.max(0, Math.round(now() - started));
      const ctl = new AbortController();
      const onOuter = (): void => ctl.abort();
      opts.signal?.addEventListener('abort', onOuter, { once: true });
      settled.signal.addEventListener('abort', onOuter, { once: true });
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const turn = await Promise.race([
          p.provider.send([{ role: 'user', content: prompt }], [], SYSTEM, ctl.signal),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              // The call is cancelled, not only abandoned: a late answer must
              // not keep a connection open and bill a turn that moved on.
              ctl.abort();
              reject(new Error(`no answer within ${timeoutMs} ms`));
            }, timeoutMs);
            timer.unref?.();
          }),
        ]);
        const model = turn.model ?? p.tuning.model;
        const usage = turn.usage !== undefined ? { usage: turn.usage } : {};
        const vote = parseVote(turn.text);
        if (vote === null) {
          // A reply cut off by its token budget says so: "unreadable ''" would
          // blame the format for what was a length limit.
          const cut = turn.stop === 'length' ? 'cut off at its token limit' : 'unreadable reply';
          return { id: p.provider.id, model, error: `${cut} ${JSON.stringify(turn.text.trim().slice(0, 60))}`, ms: ms(), ...usage };
        }
        const agreeing = (tally.get(vote.klass) ?? 0) + 1;
        tally.set(vote.klass, agreeing);
        if (opts.quorum !== undefined && agreeing >= opts.quorum) settled.abort();
        return { id: p.provider.id, model, ...vote, ms: ms(), ...usage };
      } catch (e) {
        if (opts.signal?.aborted === true) return { id: p.provider.id, model: p.tuning.model, error: 'stopped', ms: ms() };
        if (settled.signal.aborted) return { id: p.provider.id, model: p.tuning.model, error: 'not needed: two judges agreed', skipped: true, ms: ms() };
        return { id: p.provider.id, model: p.tuning.model, error: String((e as Error)?.message ?? e).slice(0, 160), ms: ms() };
      } finally {
        if (timer !== undefined) clearTimeout(timer);
        opts.signal?.removeEventListener('abort', onOuter);
        settled.signal.removeEventListener('abort', onOuter);
      }
    }),
  );
}
