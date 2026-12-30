/**
 * A second, stronger model watching the hard work: direction before, review after.
 *
 * The owner's Claude Code setup runs every complex task past a supervisor --
 * Fable -- twice: a brief before the work ("what could go wrong, what must be
 * proven") and a digest after it ("does the result hold"), with up to two fix
 * rounds when it does not. This is that, for Senka, on any vendor.
 *
 * Two rules shape it, both learned the hard way in this repo:
 *
 *   - IT NEVER STOPS WORK. There was briefly a cheap model here that could end
 *     a run it judged stuck (agent-loop.ts, removed 2026-09-22): its false
 *     positives cost hours in sessions nobody was watching. So the gate only
 *     gives DIRECTION, and a failed review asks for a fix round, never a halt.
 *   - IT IS NEVER TRUSTED BY DEFAULT. A reply without a literal
 *     `VERDICT: PASS` is not a pass. An unreachable supervisor is reported as
 *     unreachable -- the work stands, but nobody is told it was reviewed.
 *
 * Only hard and frontier turns are supervised, and a review only runs when the
 * turn changed files: a second model costs money (auto-memory once cost three
 * times the work it summarised), and a turn that wrote nothing has nothing to
 * review.
 */

import type { Provider, Tuning } from './providers.ts';
import type { TaskClass } from './classify.ts';
import type { Usage } from './cost.ts';
import { replyLanguageName, type ReplyLang } from './reply-lang.ts';

/** Classes that get a supervisor. */
export const SUPERVISED: ReadonlySet<TaskClass> = new Set(['hard', 'frontier']);

/** How many times a failed review sends the work back before a person is told. */
export const MAX_FIX_ROUNDS = 2;

/**
 * Who supervises, in order. Claude's frontier model first -- the same Fable
 * that supervises in the owner's Claude Code -- then the strongest of the
 * others, so a Claude outage does not leave hard work unwatched.
 */
// Kimi and DeepSeek before Codex and Gemini (owner, 2026-10-27): a review reads a short digest, and the
// Codex/Gemini limits were spent on it (about 3/4 of their use, measured 2026-10-20..27).
export const SUPERVISOR_ORDER: readonly string[] = ['claude', 'kimi', 'deepseek', 'gpt', 'gemini'];

/**
 * Depth for the supervisor's own call. `high`, not `max`: its job is to read a
 * short brief and answer in a few lines, and max effort on the most expensive
 * model for that is spending without a reason.
 */
export const SUPERVISOR_EFFORT = 'high' as const;

/**
 * The supervisor's system prompt. Its words are shown to the person whose turn
 * it judges, so with their reply language known (reply-lang.ts) it writes in
 * that; without one, in the task's language as before. The verdict keywords
 * stay English either way -- parseVerdict reads them.
 */
export function supervisorSystem(lang?: ReplyLang): string {
  const language = lang === undefined ? 'in the same language as the task' : `in ${replyLanguageName(lang)} (keep the format keywords in English)`;
  return `You are the supervisor of a coding agent. You do not write code and you do not run tools.
You read a short brief and answer in the exact format asked, ${language}.
Be concrete: name files, checks and risks. Never pad. Never approve something you cannot see evidence for.`;
}

export interface GateInput {
  readonly task: string;
  readonly klass: TaskClass;
  readonly workDir: string;
}

export function gatePrompt(g: GateInput): string {
  return [
    `A ${g.klass} task is about to start in ${g.workDir}.`,
    '',
    'TASK:',
    g.task.slice(0, 6000),
    '',
    'Give the agent its DIRECTION before it starts. Stay inside what the TASK asks: if the owner asked for a plan, an answer or an opinion, the direction ends at that plan or answer -- never add implementation the owner did not ask for.',
    'Answer in this format and nothing else:',
    'VERDICT: PROCEED',
    'DIRECTION: <2-5 lines: the approach to prefer, what to look at first>',
    'RISKS: <1-4 lines: what is expensive to get wrong here>',
    'PROOF: <1-3 lines: what must be shown before calling it done>',
  ].join('\n');
}

/** One earlier review of the same task, handed to the next round's reviewer. */
export interface PriorReview {
  /** How many files that round changed; absent (an older record, a verification) counts as changed. */
  readonly files?: number;
  readonly round: number;
  readonly provider: string;
  readonly verdict: string;
  readonly body: string;
}

export interface ReviewInput {
  /** The OWNER's own words. The only authority on what was asked. */
  readonly task: string;
  readonly klass: TaskClass;
  readonly direction: string | null;
  readonly report: string;
  /** Files this worker's own tools changed. */
  readonly files: readonly string[];
  readonly added: number;
  readonly removed: number;
  /**
   * Files that changed in the folder during the turn but NOT through this
   * worker's tools -- another session in a shared checkout, usually.
   */
  readonly foreign?: readonly string[];
  /** 'pass' | 'unavailable' | undefined (no proof ran). */
  readonly proof?: string;
  readonly round: number;
  /** How many of `round` went to an independent test, not to a review: each kind has its own MAX_FIX_ROUNDS. */
  readonly verifyRound?: number;
  /** Earlier rounds' verdicts on this same task, oldest first. */
  readonly earlier?: readonly PriorReview[];
  /** What the system itself measured about the work landing (landedNote): never to be waited for or re-proved by the agent. */
  readonly landed?: string;
  /** Visual work (visual-proof.ts): what the answer shows, what of it is missing, or why nothing visible changed. */
  readonly display?: { readonly shown: readonly string[]; readonly missing: readonly string[]; readonly noChange?: string };
}

/** The fix item for visual work whose display Senka measured as incomplete; null when nothing is missing. A reviewer's PASS does not outrank it. */
export function displayFix(r: Pick<ReviewInput, 'display'>): string | null {
  const missing = r.display?.missing ?? [];
  return missing.length === 0 ? null : `1. [WORKER] The work is visual and is not fully shown: ${missing.join('; ')}. done when: every picture is opened with view_media, on a published gallery page, and named in done's \`visual\``;
}

/**
 * The TASK a review judges against, with what the owner (or a colleague)
 * said WHILE the work ran -- taken in by the worker, or still queued because
 * the turn was already finishing -- appended after the first message.
 *
 * Measured 2026-10-13: the first message was a question ("zašto ... o čemu se
 * radi?"), the gate said "answer, don't change code", and mid-way the owner
 * wrote "ajde 347, popravi". The worker read it, but the reviewer was handed
 * only the first message, so it kept judging an explanation, rejected it after
 * two rounds, and put Accept / Do what it asks / Implement in front of an
 * owner who had already said what they wanted. The later words are the owner's
 * too, and the newest wins.
 */
export function taskWithLaterWords(task: string, later: readonly string[]): string {
  if (later.length === 0) return task;
  return [
    task,
    '',
    'SAID LATER, WHILE THE WORK RAN (newest last; unmarked lines are the owner, a colleague is named -- where the owner\'s later words differ from the message above or from any DIRECTION, they win):',
    ...later.map((w) => `- ${w}`),
  ].join('\n');
}

/** Longest report+evidence the reviewer is shown; measured 2026-10-21: 25 of 29 "evidence cut off" rejections came from a 6000 cap on 6.8k-27k texts. */
export const REPORT_CAP = 30_000;

/** Head and tail kept, the cut said plainly: a reviewer must never mistake Senka's cut for the agent's. */
export function clipReport(s: string, cap: number = REPORT_CAP): string {
  if (s.length <= cap) return s;
  const head = Math.floor(cap * 0.6);
  const tail = cap - head;
  return `${s.slice(0, head)}\n\n[SENKA SHORTENED THIS TEXT: ${s.length - cap} characters omitted from the middle. The agent did not cut it -- do not reject for a missing or truncated part.]\n\n${s.slice(s.length - tail)}`;
}

export function reviewPrompt(r: ReviewInput): string {
  const earlier = r.earlier ?? [];
  const foreign = r.foreign ?? [];
  return [
    `Review a finished ${r.klass} task. Fix round so far: ${r.round} of ${MAX_FIX_ROUNDS}.`,
    '',
    "TASK (the owner's own words -- the ONLY authority on what was asked):",
    r.task.slice(0, 4000),
    '',
    ...(r.direction !== null
      ? ['DIRECTION GIVEN BEFORE THE WORK (advice from a supervisor, NOT the owner -- where it asks for more than the TASK, the TASK wins):', r.direction.slice(0, 2000), '']
      : []),
    `CHANGED BY THIS AGENT: ${r.files.length} file(s), +${r.added} -${r.removed}`,
    ...r.files.slice(0, 30).map((f) => `  ${f}`),
    ...(foreign.length > 0
      ? [
          `CHANGED IN THE FOLDER BY SOMEONE ELSE during this turn (another session; not this agent's work, not to be judged or explained): ${foreign.length} file(s)`,
          ...foreign.slice(0, 15).map((f) => `  ${f}`),
        ]
      : []),
    `PROOF: ${r.proof === 'pass' ? 'tests/typecheck passed' : r.proof === 'unavailable' ? 'no proof command in this repo' : r.proof === 'unverified' ? 'the proof gave no verdict (computer busy or cut short): not confirmed, not failed' : 'no proof was run'}`,
    '',
    ...(earlier.length > 0
      ? [
          'EARLIER REVIEWS OF THIS SAME TASK (oldest first). Stay consistent with them: a later round checks that their items were answered. It adds a new item only for a defect the latest work itself introduced. It MAY withdraw an earlier item, and says so, when that item rested on a wrong premise: a message that is not the owner\'s request, something the TASK never asked for, or a part the agent has since shown done.',
          ...earlier.flatMap((e) => [`--- round ${e.round}, ${e.provider}: ${e.verdict}`, e.body.slice(0, 1500)]),
          '',
        ]
      : []),
    ...(r.landed !== undefined && r.landed !== ''
      ? ["MEASURED BY THE SYSTEM JUST NOW (from git, not the agent's words -- newer than the report below):", r.landed, '']
      : []),
    ...(r.display === undefined
      ? []
      : [
          "VISUAL WORK -- what the person sees under the answer (measured by the system):",
          ...(r.display.shown.length > 0 ? r.display.shown.map((x) => `  ${x}`) : ['  nothing']),
          ...r.display.missing.map((x) => `  MISSING: ${x}`),
          ...(r.display.noChange === undefined ? [] : [`  The agent says nothing visible changed: ${r.display.noChange}`]),
          '  If something the TASK asked to change is in none of the pictures, answer FIX.',
          '',
        ]),
    "THE AGENT'S OWN REPORT:",
    clipReport(r.report),
    '',
    'Rules:',
    '- Judge the work against the TASK. If the owner asked for a plan, an answer or an opinion, a sound plan or answer IS the complete deliverable: never ask for implementation, code, screenshots of an implementation or a merge the owner did not ask for.',
    "- Problems that exist in the repository but were not caused by this agent (other sessions' files, tests that were already failing, flaky tests) are not fix items.",
    '- A short owner reply ("yes", "the first way") approves what the agent proposed just before it: that proposal is quoted in the TASK, and doing it is in scope.',
    '- If the agent ends by asking the owner a decision, what depends on that decision is not a fix item.',
    '- Never ask the agent to wait for a queued merge or to prove one: the system lands and measures it (see MEASURED above).',
    '',
    'Answer in this format and nothing else:',
    'VERDICT: PASS   -- when the report and the evidence show the task is done and proven',
    'VERDICT: FIX    -- otherwise, followed by numbered items. Each starts with a tag and ends with "done when: <a check the agent can run>":',
    '  [WORKER] the agent can do it now, in this folder, with its own tools',
    '  [WAITS]  already happening by itself (merge queue, build)',
    "  [OWNER]  needs the owner's button or decision (Ship it, deleting data, a key)",
    '  [OUT]    the owner did not ask for it',
    'Only [WORKER] items send the work back. If none of your items is [WORKER], answer PASS.',
  ].join('\n');
}

/**
 * Reviewers for a fix round: whoever reviewed the earlier rounds FIRST, then
 * the rest in their usual order.
 *
 * Measured 2026-09-25: rounds 0 and 1 went to GPT, whose round 0 said
 * "implementation is not needed for this request"; round 2 fell through to
 * Gemini (GPT's CLI dropped its socket), which never saw that and rejected
 * the work for not implementing. A new judge each round is a new rulebook
 * each round. The same one is kept whenever it is up -- and when it is not,
 * the earlier verdicts travel in the prompt (`earlier`).
 */
export function preferReviewer(picks: readonly SupervisorPick[], reviewer: string | undefined): readonly SupervisorPick[] {
  if (reviewer === undefined) return picks;
  const same = picks.filter((p) => p.provider.id === reviewer);
  return same.length === 0 ? picks : [...same, ...picks.filter((p) => p.provider.id !== reviewer)];
}

export type Verdict = 'PROCEED' | 'PASS' | 'FIX';

/** Which verdicts each stage may return. Anything else at that stage is no verdict. */
export const GATE_VERDICTS: readonly Verdict[] = ['PROCEED'];
export const REVIEW_VERDICTS: readonly Verdict[] = ['PASS', 'FIX'];

/**
 * The verdict, read strictly. Null -- never a pass -- unless the reply has a
 * `VERDICT: <TOKEN>` line where:
 *
 *   - the token is one this stage allows (a PROCEED at review is not a pass);
 *   - nothing but emphasis follows the token on that line, so the prompt's own
 *     template echoed back ("VERDICT: PASS   -- when ...") or "PASS/FIX" is
 *     not read as an answer;
 *   - every such line agrees -- a reply naming two different verdicts has not
 *     given one.
 */
export function parseVerdict(
  text: string,
  allowed: readonly Verdict[],
): { readonly verdict: Verdict; readonly body: string } | null {
  const re = /^[ \t]*\**[ \t]*VERDICT[ \t]*:[ \t]*\**[ \t]*(PROCEED|PASS|FIX)[ \t]*\**[ \t]*$/gim;
  const found = [...text.matchAll(re)];
  if (found.length === 0) return null;
  const tokens = new Set(found.map((m) => m[1]!.toUpperCase()));
  if (tokens.size !== 1) return null;
  const verdict = [...tokens][0] as Verdict;
  if (!allowed.includes(verdict)) return null;
  const first = found[0]!;
  const body = text.slice((first.index ?? 0) + first[0].length).trim();
  return { verdict, body };
}

export interface FixItems {
  /** Items the agent can do itself; an untagged item (an older reviewer) counts here. */
  readonly worker: readonly string[];
  /** Items that wait on something else, with their tag. */
  readonly other: readonly { readonly tag: 'WAITS' | 'OWNER' | 'OUT'; readonly text: string }[];
}

/** A FIX body split by the reviewer's tags (see reviewPrompt). */
export function splitFixItems(body: string): FixItems {
  const chunks: string[] = [];
  for (const line of body.split(/\r?\n/)) {
    if (/^\s*\d+[.)]\s/.test(line) || chunks.length === 0) chunks.push(line);
    else chunks[chunks.length - 1] += `\n${line}`;
  }
  const worker: string[] = [];
  const other: { tag: 'WAITS' | 'OWNER' | 'OUT'; text: string }[] = [];
  for (const c of chunks) {
    if (c.trim() === '') continue;
    const m = /\[(WORKER|WAITS|OWNER|OUT)\]/i.exec(c);
    const tag = m === null ? 'WORKER' : (m[1]!.toUpperCase() as 'WORKER' | 'WAITS' | 'OWNER' | 'OUT');
    if (tag === 'WORKER') worker.push(c.trim());
    else other.push({ tag, text: c.trim() });
  }
  return { worker, other };
}

/** The work order handed back to the agent after a FIX. */
export function fixTask(items: string, round: number): string {
  return [
    `Supervisor review, fix round ${round} of ${MAX_FIX_ROUNDS}. The work is not accepted yet.`,
    '',
    items,
    '',
    'Fix every item, prove it (run the checks), then call done with what you changed and how you proved it.',
  ].join('\n');
}

export interface SupervisorPick {
  readonly provider: Provider;
  readonly tuning: Tuning;
}

/**
 * Reviewers for work a given vendor did: every OTHER vendor first.
 *
 * Until 2026-09-25 the review went to the first vendor in SUPERVISOR_ORDER that
 * was up -- Claude, almost always -- including for work Claude had just done.
 * A model reviewing its own vendor's output shares its blind spots; compare.ts
 * already states the rule for comparisons ("never one of the answerers"), and
 * this applies it to review.
 *
 * The worker's own vendor is kept, LAST, only when nobody else is up: an
 * unreviewed turn is worse than a self-reviewed one, and `sameVendor` makes
 * the weaker review say what it is.
 */
export function excludeWorker(
  picks: readonly SupervisorPick[],
  worker: string | undefined,
): { readonly picks: readonly SupervisorPick[]; readonly sameVendor: boolean } {
  if (worker === undefined) return { picks, sameVendor: false };
  const others = picks.filter((p) => p.provider.id !== worker);
  if (others.length > 0) return { picks: others, sameVendor: false };
  return { picks, sameVendor: picks.length > 0 };
}

export interface Asked {
  /** Always a parsed verdict: an unreadable reply never comes back as an answer. */
  readonly verdict: Verdict;
  readonly body: string;
  readonly raw: string;
  readonly provider: string;
  readonly model: string;
  readonly usage?: Usage;
  /**
   * Supervisors tried before this one, and why each failed. Said with the
   * answer, so "GPT reviewed it" never hides "Fable was down".
   */
  readonly fellThrough?: string;
}

/**
 * How long one supervisor call may take before the next is tried. A hung
 * endpoint must not hold the session -- the gate before any work starts, or
 * the busy slot after it -- with no line on screen and Stop doing nothing.
 */
export const SUPERVISOR_TIMEOUT_MS = 120_000;

/**
 * Ask the first supervisor that answers. A provider failure, a timeout or an
 * empty reply moves to the next; all failing returns every reason, so the
 * caller can say "unreachable" rather than pretend a review happened.
 */
export async function ask(
  picks: readonly SupervisorPick[],
  prompt: string,
  allowed: readonly Verdict[],
  timeoutMs: number = SUPERVISOR_TIMEOUT_MS,
  signal?: AbortSignal,
  /** The reply language of the person whose turn this judges (reply-lang.ts). */
  lang?: ReplyLang,
): Promise<{ ok: true; asked: Asked } | { ok: false; why: string }> {
  const why: string[] = [];
  const system = supervisorSystem(lang);
  for (const p of picks) {
    // Stopped: no further pick is asked. An aborted call lands in the catch
    // below like any failure, and without this the next supervisor would be
    // started for a turn nobody is waiting on.
    if (signal?.aborted === true) return { ok: false, why: 'stopped by you' };
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const turn = await Promise.race([
        p.provider.send([{ role: 'user', content: prompt }], [], system, signal),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`timed out after ${timeoutMs} ms`)), timeoutMs);
          timer.unref?.();
        }),
      ]);
      if (turn.text.trim() === '') {
        why.push(`${p.provider.id}: empty reply`);
        continue;
      }
      // A reply this stage cannot read is the SUPERVISOR's failure, handled
      // like an empty one: the next pick is asked. Turning it into a fix round
      // would bill the worker for the supervisor's formatting -- and two of
      // them would mark good work rejected. A FIX with no items is the same.
      const parsed = parseVerdict(turn.text, allowed);
      if (parsed === null) {
        why.push(`${p.provider.id}: unparseable reply (${JSON.stringify(turn.text.trim().slice(0, 80))})`);
        continue;
      }
      if (parsed.verdict === 'FIX' && parsed.body.trim() === '') {
        why.push(`${p.provider.id}: FIX with no items`);
        continue;
      }
      return {
        ok: true,
        asked: {
          verdict: parsed.verdict,
          body: parsed.body,
          raw: turn.text,
          provider: p.provider.id,
          model: turn.model ?? p.tuning.model,
          ...(turn.usage !== undefined ? { usage: turn.usage } : {}),
          ...(why.length > 0 ? { fellThrough: why.join('; ') } : {}),
        },
      };
    } catch (e) {
      why.push(`${p.provider.id}: ${String((e as Error).message ?? e).slice(0, 160)}`);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
  return { ok: false, why: why.length === 0 ? 'no supervisor model is available' : why.join('; ') };
}
