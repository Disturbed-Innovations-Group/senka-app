/**
 * "Popravi ga" -- one button that continues a turn that fell over.
 *
 * Before this, a failed turn ended on "pošalji novu poruku da se nastavi": the
 * owner had to work out WHY it stopped and write the follow-up himself, while
 * the daemon already knew -- the stall guard names the file a model circled on,
 * the outcome records who failed and what the turn left on disk.
 *
 * The button must not simply run the same thing again. Measured 2026-10-02:
 * Gemini read web/app.css twelve times without changing it and was ended by
 * the stall check; the same model with the same message circles the same way.
 * So a fix:
 *
 *  1. goes to Claude, the house fixer, whenever Claude is up (owner's call
 *     2026-10-12: Claude Code proved the best at finishing someone else's
 *     work). When Claude itself failed, it runs one class higher, so the same
 *     model does not circle at the same depth. With Claude down, a DIFFERENT
 *     vendor than the one that failed;
 *  2. carries a recovery brief -- the original task, why it stopped, what is
 *     already on disk -- so the next worker verifies and finishes instead of
 *     exploring from zero, which is exactly where the failed one got lost;
 *  3. is limited to two attempts in a row. After that it is refused and the
 *     owner is told plainly: two failures is where a person decides.
 *
 * Pure: the daemon hands in the session's records and the vendors that are up.
 * Nothing here deletes, resets or stashes -- a fix only ever continues.
 */

import type { Record_ as SessionRecord } from './state.ts';
import { CLASS_ORDER, VENDOR_ORDER } from './classify.ts';
import { parse as parsePlan, PlanError, type Plan } from './plan.ts';
import { awaitsOwner } from './session-state.ts';

/** Every fix brief starts with this, so attempts can be counted from the log. */
export const FIX_MARK = '[fix it';

/** Also the mark of briefs logged before 2026-12-28: sessions on disk still hold it. */
export const isFixBrief = (text: string): boolean => text.startsWith(FIX_MARK) || text.startsWith('[popravi ga');

/** Two fixes in a row that both failed is where a person decides. */
export const FIX_LIMIT = 2;

/**
 * Outcomes a fix can act on. A question, an approval or a held diff is not a
 * failure. `rejected` is not either: it has its own three ways on in the panel
 * (rejectedActions), and a fix through the API must not bypass that choice.
 * The panel's FIXABLE (web/app.js) is this same set.
 */
const FIXABLE: ReadonlySet<string> = new Set(['failed', 'exhausted', 'interrupted', 'all_unavailable']);

/**
 * User records the daemon writes for itself: a supervisor's fix round, a
 * commit. They are neither the owner's task nor a fix, so they neither reset
 * the count of fixes nor stand in for "the original task".
 */
const SYSTEM_BY: ReadonlySet<string> = new Set(['supervisor', 'auto-commit']);

/** The fixer whenever it is up (see point 1 above). */
export const HOUSE_FIXER = 'claude';

export type FixKind = 'stall' | 'repeat' | 'provider' | 'tool' | 'steps' | 'other';

export type FixPlan =
  | { readonly ok: false; readonly why: string }
  | {
      readonly ok: true;
      /** The vendor that continues -- `prefer` on the ordinary send path. */
      readonly prefer: string;
      /** Who failed, so the panel can say "Claude continues after Gemini"; null when no record names them. */
      readonly failed: string | null;
      readonly attempt: number;
      readonly kind: FixKind;
      /** The failed turn's class, the fix's floor; null when no record carries it. */
      readonly klass: string | null;
      /** The user turn: shown in the transcript exactly as the worker gets it. */
      readonly text: string;
      /** The failed turn's own words, model and branch, for a permanent fix. */
      readonly report: string;
      readonly model: string | null;
      readonly branch: string | null;
    };

type Outcome = Extract<SessionRecord, { t: 'outcome' }>;
type User = Extract<SessionRecord, { t: 'user' }>;

export interface FixOptions {
  /** Fixed instructions the daemon sends as user turns (COMMIT_INSTRUCTION). */
  readonly systemTexts?: readonly string[];
}

/** Whether a user record is the daemon talking to itself rather than a person. */
function isSystemTurn(r: User, opts: FixOptions): boolean {
  return (r.by !== undefined && SYSTEM_BY.has(r.by)) || (opts.systemTexts ?? []).includes(r.text);
}

/**
 * The outcome the panel is showing as "how the last turn ended", with its index.
 *
 * Housekeeping rows written after a turn (auto-commit-skipped, auto-merge-
 * skipped, fix-skipped) are not the turn's ending and are passed over.
 */
function lastTurnEnd(records: readonly SessionRecord[]): { o: Outcome; i: number } | null {
  for (let i = records.length - 1; i >= 0; i--) {
    const r = records[i]!;
    if (r.t === 'user' || r.t === 'flush') return null; // a newer message is already under way
    if (r.t === 'outcome' && !r.status.endsWith('-skipped')) return { o: r, i };
  }
  return null;
}

export function lastTurnOutcome(records: readonly SessionRecord[]): Outcome | null {
  return lastTurnEnd(records)?.o ?? null;
}

/** Fixes sent in a row since the owner last wrote something himself. */
export function fixAttemptsInARow(records: readonly SessionRecord[], opts: FixOptions = {}): number {
  let n = 0;
  for (let i = records.length - 1; i >= 0; i--) {
    const r = records[i]!;
    if (r.t !== 'user' || isSystemTurn(r, opts)) continue;
    if (!isFixBrief(r.text)) break;
    n++;
  }
  return n;
}

/** The task the failed run was working on: the newest message the owner wrote himself. */
export function originalTask(records: readonly SessionRecord[], opts: FixOptions = {}): string | null {
  // A message Stop dropped before the worker saw it is not the task that failed.
  const dropped = new Set(records.flatMap((r) => (r.t === 'dropped' ? r.ats : [])));
  for (let i = records.length - 1; i >= 0; i--) {
    const r = records[i]!;
    if (r.t === 'user' && r.midTurn === true && dropped.has(r.at)) continue;
    if (r.t === 'user' && !isSystemTurn(r, opts) && !isFixBrief(r.text) && r.text.trim() !== '') return r.text;
  }
  return null;
}

/**
 * The vendor that failed. An outcome the daemon writes for a turn that never
 * reached a worker's answer -- interrupted, all unavailable, a thrown send --
 * says `provider: '-'`; the turn's route line still names who it went to.
 */
export function failedVendor(records: readonly SessionRecord[], o: Outcome, at: number): string | null {
  if (o.provider !== '' && o.provider !== '-') return o.provider;
  const p = turnRoute(records, at)?.provider;
  return typeof p === 'string' && p !== '' ? p : null;
}

/** The route line of the turn that ended at `at`, if it wrote one. */
function turnRoute(records: readonly SessionRecord[], at: number): Extract<SessionRecord, { t: 'route' }> | null {
  for (let i = at - 1; i >= 0; i--) {
    const r = records[i]!;
    // A message typed WHILE the turn ran is stored inside it (midTurn), not at
    // its start: stopping there lost the route of any turn the owner wrote into.
    if (r.t === 'user' && r.midTurn === true) continue;
    if (r.t === 'user' || r.t === 'flush') break; // the route belongs to this turn or to none
    if (r.t === 'route') return r;
  }
  return null;
}

/**
 * The class the failed turn ran at: on the outcome for an auto turn, on the
 * route line for any turn. The fix runs at least at this class -- its brief
 * reads nothing like the task, and classifying the brief could drop it a tier.
 */
export function failedClass(records: readonly SessionRecord[], o: Outcome, at: number): string | null {
  if (o.klass !== undefined && o.klass !== '') return o.klass;
  return turnRoute(records, at)?.klass ?? null;
}

/**
 * The newest step list of the task the failed turn was working, when it still
 * has open steps.
 *
 * The walk stops at the start of that TASK, which is not always the failed
 * turn's own start:
 *  - a message typed while the turn ran (midTurn) sits inside it;
 *  - a fix turn is the same task continued. A fix that failed before any worker
 *    ran (prep threw, every vendor resting, Stop) wrote no list of its own, so
 *    stopping at its brief would lose the original list for good on the next
 *    fix. Passing it, the newest list in the fix chain wins.
 * A list from an earlier task is never taken.
 *
 * Records come from disk and may be truncated or older than today's shape, so
 * each list is parsed exactly as a live `plan` call is. One that does not parse
 * is logged and passed over -- a bad record must neither break the fix button
 * nor hand the fixer a list the panel cannot draw.
 */
function planOf(records: readonly SessionRecord[], at: number, approvedPlanAt?: string): Plan | null {
  for (let i = at - 1; i >= 0; i--) {
    const r = records[i]!;
    if (r.t === 'outcome' && r.at === approvedPlanAt) return null;
    if ((r.t === 'user' || r.t === 'flush') && approvedPlanAt !== undefined && r.approvedPlanAt === approvedPlanAt) continue;
    if (r.t === 'user' && (r.midTurn === true || isFixBrief(r.text))) continue;
    if (r.t === 'user' || r.t === 'flush') return null;
    if (r.t !== 'plan') continue;
    let plan: Plan;
    try {
      plan = parsePlan((r as { steps?: unknown }).steps);
    } catch (e) {
      console.error(`fix: plan record at ${r.at} not taken over -- ${e instanceof PlanError ? e.message : String(e)}`);
      continue;
    }
    return plan;
  }
  return null;
}

export function openPlanOf(records: readonly SessionRecord[], at: number): Plan | null {
  const plan = planOf(records, at);
  return plan?.steps.some((s) => s.state !== 'done') ? plan : null;
}

// Dictation can split “hajde uvedi” into a greeting and the noun “vesti”.
export function chatOrderText(text: string): string {
  return text.replace(/^\s*hajdu vesti\s+/iu, 'Uvedi ');
}

/** A model's acknowledgment in Chat has no dispatch receipt. */
export function chatReply(report: string, sr: boolean): string {
  const start = report.replace(/^[\s*_]+/u, '');
  if (!/^(?:važi|vazi|важи|dogovoreno|razume(?:o|la) sam nalog|razumem nalog|prihvatam zadatak|kre[ćc]em|pokrenu(?:o|la) sam|on it|will do|got it|i’ll start|i'll start)(?=$|[\s.,!…:*—-])/iu.test(start))
    return report;
  const notice = sr || /^(?:važi|vazi|важи|dogovoreno|razum|prihvatam|kre|pokren)/iu.test(start)
    ? 'Zadatak nije pokrenut. Napiši „Hajde napravi“ da otvorim radnu sesiju.'
    : 'No task started. Send “Build it” to open a work session.';
  return report + '\n\n' + notice;
}

/** Only a direct order at the start of the message can leave Chat. */
export function chatDirective(text: string, records: readonly SessionRecord[] = []): 'plan' | 'work' | null {
  const message = chatOrderText(text).trim();
  if (message.includes('?') || /(?:^|[\s,])(?:ako|ukoliko|ili|možda|mozda|da li|nemoj|ne još|ne jos|if|or|maybe|perhaps|unless|don['’]?t|do not|not yet)(?=$|[\s,.!])/iu.test(message)) return null;
  // A bare go-ahead needs a concrete offer from the preceding Chat reply.
  if (/^(?:hajde|ajde|(?:može|moze),? hajde)[.!]*$/iu.test(message)) {
    const last = lastTurnOutcome(records);
    if (!last?.chat || last.status !== 'done' || last.chatChild || last.plan) return null;
    const offer = /(?:^|[.!]\s+)(?:mogu da|hoćeš da|hoces da|želiš da|zelis da|da li da) (?:ti |to |ti to )?(?:napravim|uradim|pokrenem|otvorim|primenim|implementiram|prebacim|krenem)(?=$|[\s,.!?])[^.!?]*[.!?]?$/iu;
    return offer.test(last.report.trim()) ? 'work' : null;
  }
  let order = message.replace(/^(?:(?:ok|okej|u redu|važi|vazi|može|moze|molim te|hajde|ajde|hajmo|ajmo|sad|sada|onda|yes|okay|please|now|then|let['’]?s)[,\s]+)+/iu, '');
  // Normalize “hajde da napraviš” and “hajde da napravimo” before checking for a plan.
  if (/^(?:hajde|ajde|hajmo|ajmo)[,\s]/iu.test(message)) {
    order = order.replace(/^da (?:to |mi |ga |je )?(napravi|uradi|pokrene|otvori|prebaci|krene)(?:š|s|mo)?(?=$|[\s,.!:])/iu,
      (_, stem: string) => stem.replace(/e$/iu, 'i'));
  }
  if (/^otvori (?:mi )?(?:novu )?(?:radnu )?sesiju(?=$|[\s,.!:])/iu.test(order)) return 'work';
  if (/^(?:prebaci|prenesi|pošalji|posalji) (?:ovo |to |zadatak |ovaj zadatak )?u (?:novu )?(?:radnu )?sesiju(?=$|[\s,.!:])/iu.test(order)) return 'work';
  if (/^open (?:me )?(?:a |the )?(?:new )?(?:work )?session(?=$|[\s,.!:])/iu.test(order)) return 'work';
  if (/^(?:make|write|draft|create|prepare|give)\s+(?:me\s+)?(?:[\p{L}-]+\s+){0,3}plan(?=$|[\s,.!:])/iu.test(order)) return 'plan';
  // An English order names its object (“Fix the header”): a bare verb is also a noun (“Change of topic”).
  if (/^(?:do|build|fix|make|change|apply|implement|add|remove|create|update|replace|rename|write|test|check|analy[sz]e|design) (?:it|this|that|these|those|the|a|an|my|our)(?=$|[\s,.!:])/iu.test(order)) return 'work';
  if (/^(?:napravi|sastavi|napiši|napisi|izradi|pripremi|daj|razradi|uradi|osmisli|kreiraj)\s+(?:mi\s+)?(?:[\p{L}-]+\s+){0,3}plan(?=$|[\s,.!:])/iu.test(order)) return 'plan';
  if (/^(?:promeni|primeni|uradi|napravi|izmeni|ispravi|popravi|dodaj|ukloni|skloni|sredi|izmeni|izvršavaj|završi|zavrsi|ubaci|podesi|odradi|proveri|testiraj|analiziraj|dizajniraj|prebaci u (?:rad|sesiju)|izbaci|osmisli|kreiraj|izradi|napiši|napisi|prepravi|zameni|ažuriraj|azuriraj|sprovedi|pokreni|izvedi|izvrši|izvrsi|implementiraj|uvedi|kreni|započni|zapocni|pređi na (?:rad|izvršenje)|predji na (?:rad|izvrsenje))(?=$|[\s,.!:])/iu.test(order)) return 'work';
  return null;
}

/** Chat replies between a proposal and the owner's decision do not replace the proposal. */
export function chatApproval(records: readonly SessionRecord[], text: string) {
  if (!/^(?:(?:sprovedi|pokreni|izvedi|izvrši|primeni|implementiraj) (?:ovaj |taj |ceo )?plan[.!]?|Pokreni plan\. Izvedi ga ceo, fazu po fazu, do kraja\.|Plan approved\. Carry it out to the end\.)$/iu.test(text.trim())) return null;
  const i = records.findLastIndex(r => r.t === 'outcome' && r.status === 'done' && !!r.plan?.trim());
  const o = records[i];
  if (o?.t !== 'outcome' || !o.plan) return null;
  const started = records.some(r => r.t === 'outcome' && r.chatPlanAt === o.at);
  return { at: o.at, brief: o.plan, plan: proposalSteps(records, i), started };
}

/** Keep an approved proposal tied to its execution turns, including answers to blockers. */
export function approvedPlanFor(
  records: readonly SessionRecord[], text: string, continuing: boolean,
): { at: string; brief: string; plan: Plan | null } | null {
  const end = lastTurnEnd(records);
  if (end === null) return null;

  const start = records.slice(0, end.i).findLast((r) => r.t === 'flush' || (r.t === 'user' && r.midTurn !== true));
  const approvedAt = start?.t === 'user' || start?.t === 'flush' ? start.approvedPlanAt : undefined;
  const waiting = end.o.status === 'done' && end.o.plan === undefined && awaitsOwner(end.o.report);
  const goAhead = /^(?:(?:ok|okej|u redu)[,.! ]+)?(?:(?:hajde|ajde|onda)[ ]+)?(?:uradi|izvedi|sprovedi|izvrši|primeni|implementiraj) (?:taj |ovaj |ceo |odobreni )?plan[.!]?$/iu;
  if (approvedAt !== undefined && (waiting || end.o.status !== 'done') &&
    (continuing || waiting || /^(?:continue|nastavi|resume)[.!]?$/i.test(text.trim()))) {
    const proposal = records.findIndex((r) => r.t === 'outcome' && r.at === approvedAt);
    const previous = records[proposal];
    if (previous?.t === 'outcome') {
      return { at: approvedAt, brief: previous.plan ?? previous.report, plan: planOf(records, end.i, approvedAt) ?? proposalSteps(records, proposal) };
    }
  }

  if (end.o.status !== 'done' || !(goAhead.test(text.trim()) || text.trim() === 'Plan approved. Carry it out to the end.' || text.trim() === 'Pokreni plan. Izvedi ga ceo, fazu po fazu, do kraja.')) return null;
  const plan = proposalSteps(records, end.i);
  if (end.o.plan === undefined && plan === null) return null;
  return { at: end.o.at, brief: end.o.plan ?? end.o.report, plan };
}

function proposalSteps(records: readonly SessionRecord[], at: number): Plan | null {
  const plan = planOf(records, at);
  return plan === null ? null : { ...plan, steps: plan.steps.map(({ id, text }) => ({ id, text, state: 'pending' })) };
}

/**
 * The open step list of the turn the panel shows as last -- for a turn about to
 * continue it (a fix, the supervisor's fix round). Null while a newer message
 * is already under way, or when that turn left no open list.
 */
export function openPlanOfLastTurn(records: readonly SessionRecord[]): Plan | null {
  const end = lastTurnEnd(records);
  return end === null ? null : openPlanOf(records, end.i);
}

/** What kind of failure this was, from the outcome's own words. */
export function fixKind(o: Pick<Outcome, 'status' | 'report'>): FixKind {
  const r = o.report ?? '';
  if (r.startsWith('Ended by the stall check')) return 'stall';
  if (r.startsWith('The model asked for the same thing') || r.startsWith('The model waited on the same still-running')) return 'repeat';
  if (o.status === 'exhausted') return 'steps';
  if (o.status === 'all_unavailable' || /rate.?limit|quota|timed? ?out|\b429\b|\b5\d\d\b|ECONN|overloaded|unavailable/i.test(r)) return 'provider';
  if (/must be|invalid|schema|got no `?\w+`? field|malformed|unknown tool/i.test(r)) return 'tool';
  return 'other';
}

/**
 * Who continues: Claude whenever it is up, including after Claude failed (the
 * fix then runs a class higher -- fixClass). With Claude down, the first vendor
 * in the house order that is up and is NOT the one that failed; that vendor
 * itself only when nobody else is up, and never for a stall or a repeat -- the
 * same model at the same depth circles the same way.
 */
export function pickFixer(failed: string | null, kind: FixKind, available: readonly string[]): string | null {
  const up = new Set(available);
  if (up.has(HOUSE_FIXER)) return HOUSE_FIXER;
  for (const id of VENDOR_ORDER) if (up.has(id) && id !== failed) return id;
  for (const id of available) if (id !== failed) return id;
  if (failed !== null && kind !== 'stall' && kind !== 'repeat' && up.has(failed)) return failed;
  return null;
}

/**
 * The fix's class floor: the failed turn's class, one rung higher when the
 * fixer is the vendor that failed. Null when no valid class was recorded and
 * the fixer is someone else; the lowest class's next rung when the same vendor
 * continues with no record, so a same-vendor fix is never at the bottom.
 */
export function fixClass(failedKlass: string | null, sameVendor: boolean): string | null {
  const order = CLASS_ORDER as readonly string[];
  const i = order.indexOf(failedKlass ?? '');
  if (!sameVendor) return i < 0 ? null : order[i]!;
  return order[Math.min(Math.max(i, 0) + 1, order.length - 1)]!;
}

const STEER: Readonly<Record<FixKind, string>> = {
  stall:
    'The previous worker kept re-reading the same file without changing anything and was stopped. ' +
    'Do NOT re-read files to re-check them. Read each file you need once, decide, and act.',
  repeat:
    'The previous worker made the identical tool call several times in a row and was stopped. ' +
    'If it was waiting on a long run (bg_wait), wait with a longer timeoutSec or omit the pattern; otherwise act on the answer you already have. ' +
    'The last few tool results are already in this conversation, above -- read them there instead of running the same command again to get the same answer.',
  provider:
    'The previous worker was cut off by its provider (limit, timeout or outage), not by the task. ' +
    'Continue the task from where it stopped.',
  tool:
    'The previous worker called a tool with invalid arguments. Read the error below and call tools with the exact shape they require.',
  steps:
    'The previous worker ran out of steps before finishing. Spend steps on changes, not on re-exploring.',
  other: 'Find out from the state on disk what is already done before changing anything.',
};

/** Decide whether a fix can run, and build it. */
export function planFix(records: readonly SessionRecord[], available: readonly string[], opts: FixOptions = {}): FixPlan {
  const end = lastTurnEnd(records);
  if (end === null) return { ok: false, why: 'there is no finished turn to fix' };
  const o = end.o;
  if (!FIXABLE.has(o.status)) return { ok: false, why: `the last turn did not fail (${o.status}) — nothing to fix` };

  const done = fixAttemptsInARow(records, opts);
  if (done >= FIX_LIMIT) {
    return {
      ok: false,
      why: `${FIX_LIMIT} fix attempts in a row did not succeed — this needs your decision; write what should be done`,
    };
  }

  const kind = fixKind(o);
  const failed = failedVendor(records, o, end.i);
  const prefer = pickFixer(failed, kind, available);
  if (prefer === null) return { ok: false, why: 'no other worker is available to take over' };

  const attempt = done + 1;
  const task = originalTask(records, opts);
  const w = o.work;
  const onDisk =
    w === undefined
      ? 'not recorded for that turn'
      : w === null
        ? 'could not be measured'
        : w.files === 0
          ? 'that turn changed no files (earlier turns may have)'
          : `that turn changed ${w.files} file(s) (+${w.added} -${w.removed})${w.uncommitted ? ', NOT committed' : ''}: ${w.names.join(', ')}`;
  const report = (o.report ?? '').trim().slice(0, 800);
  const who = failed === null ? 'an unrecorded worker' : `${failed}${o.model !== undefined ? ` (${o.model})` : ''}`;

  const text = [
    `${FIX_MARK} · attempt ${attempt}/${FIX_LIMIT}]`,
    '',
    `The previous turn, by ${who}, ended with status "${o.status}".`,
    report === '' ? '' : `Why it stopped: ${report}`,
    '',
    STEER[kind],
    '',
    `Work on disk: ${o.branch ? `branch ${o.branch}; ` : ''}${onDisk}.`,
    'Start with `git status --short` and `git diff --stat` to see everything already done in this folder, by any turn.',
    'Some or all of the task may already be done. If it is, say so and show the proof; do not redo it.',
    'Never delete, reset, stash or revert existing work. Continue it.',
    '',
    task === null ? 'The original task is in the conversation above.' : `The original task:\n${task.slice(0, 2000)}`,
  ]
    .filter((l, i, a) => !(l === '' && a[i - 1] === ''))
    .join('\n');

  const klass = fixClass(failedClass(records, o, end.i), failed !== null && prefer === failed);
  return { ok: true, prefer, failed, attempt, kind, klass, text, report: (o.report ?? '').trim(), model: o.model ?? null, branch: o.branch ?? null };
}

/**
 * Failures that are Senka's own: a guard that ended a run, a tool the worker
 * could not call, a step budget. Each recurs on the next task until Senka's
 * code changes, so a fix of the turn alone leaves it to happen again. A
 * provider outage or a task-specific failure ('other') is not Senka's code.
 */
const SENKA_KINDS: ReadonlySet<FixKind> = new Set(['stall', 'repeat', 'tool', 'steps']);

export function needsPermanentFix(kind: FixKind): boolean {
  return SENKA_KINDS.has(kind);
}

/**
 * One failure CLASS, stable across sessions: the kind plus the report with the
 * parts that differ every time (paths, numbers, ids) taken out. Two sessions
 * stopped by the same guard for the same reason share it, so one permanent
 * fix answers both.
 */
export function failureSignature(kind: FixKind, report: string): string {
  const shape = report
    .toLowerCase()
    .replace(/[a-z]:[\\/][^\s,;)]+|\/[^\s,;)]*\/[^\s,;)]+/g, '<path>')
    .replace(/\b[0-9a-f]{7,}\b/g, '<id>')
    .replace(/\d+/g, '#')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300);
  let h = 0x811c9dc5;
  for (let i = 0; i < shape.length; i++) h = Math.imul(h ^ shape.charCodeAt(i), 0x01000193) >>> 0;
  return `${kind}-${h.toString(16).padStart(8, '0')}`;
}

export interface PermanentFixInput {
  readonly kind: FixKind;
  readonly signature: string;
  readonly report: string;
  readonly failed: string | null;
  readonly model: string | null;
  /** The session the failure happened in, and its folder/branch: evidence, not the place to work. */
  readonly originSession: string;
  readonly originBranch: string | null;
}

/**
 * The first message of a permanent-fix session. The worker is in a worktree of
 * Senka's own repository, branched from the integration branch, and its job is
 * the CLASS, not the turn that failed: that turn is being continued by the fix
 * button in its own session.
 */
export function permanentFixBrief(f: PermanentFixInput): string {
  const who = f.failed === null ? 'an unrecorded worker' : `${f.failed}${f.model !== null ? ` (${f.model})` : ''}`;
  return [
    `[permanent fix · ${f.signature}]`,
    '',
    `A Senka run by ${who} in session ${f.originSession}${f.originBranch !== null ? ` (branch ${f.originBranch})` : ''} was ended by Senka itself (${f.kind}):`,
    f.report.slice(0, 1200),
    '',
    'That turn is already being continued in its own session. Your job is that this does not happen again:',
    '1. Find the Senka code that produced this ending (the report text above is printed by it; grep for it).',
    '2. Decide whether Senka was RIGHT to end the run (the worker really was stuck) or WRONG (a false positive, a missing tool, a budget that cannot fit the work).',
    '3. Check this branch (it starts at the integration branch) and `git log --oneline -30` for an existing fix. If it is already fixed, say so with the commit and stop.',
    '4. If Senka was wrong: fix the class in Senka\'s code, with a test that reproduces the false ending first. If Senka was right: improve what the worker is told (tool description, guard message) so the next worker does not walk into it, with a test.',
    '5. Run the proof (`npm test` or the repo\'s proof script; if node_modules is missing, `npm ci` first) and commit only the files you changed.',
    '',
    'Never delete, reset, stash or revert existing work. Change only Senka\'s source and tests.',
  ].join('\n');
}
