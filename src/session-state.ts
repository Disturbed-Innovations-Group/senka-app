/**
 * What a session is doing right now, as one word the rail can draw an icon for.
 *
 * The owner keeps ten sessions open and does not watch them. A pulsing dot on
 * the running ones answered only "which are busy"; it could not say which one
 * is waiting on HIM -- a question asked, a change held for review, a turn that
 * stopped half way -- and it could not say which one was simply DONE, which is
 * the other half of the same question. Measured 2026-09-26: a finished turn
 * and a session that never started drew the same dim ring, and a deliberate
 * Stop, an out-of-steps run and a daemon restart mid-turn all drew the same
 * amber pause -- three different facts asking for three different reactions,
 * shown as one.
 *
 * Decided here, on the daemon, from the log and the live maps, rather than in
 * the page: the page sees a list of ids and titles, and guessing a state from
 * that would draw confident icons over facts it does not have.
 *
 * Order matters and is the whole function:
 *
 *   running    a turn is in flight right now -- nothing else is true yet
 *   attention  it cannot move without the owner: an approval it was refused,
 *              a change held for review, or a turn that failed
 *   question   the last answer ended by asking something
 *   done-open  finished, but the plan it was running still has open steps --
 *              not "waiting", but not the same claim as done either
 *   done       finished cleanly; nothing is waiting
 *   paused     stopped by the owner, or cut off by a daemon restart -- resume
 *              picks up where it left off
 *   (attention also covers a finished session whose MERGE stopped: merge-failed)
 *   exhausted  ran out of steps before finishing -- different from paused: the
 *              owner did not ask for this, and it is worth a look
 *   idle       never started; nothing is waiting
 */

export type SessionState =
  | 'running'
  | 'attention'
  | 'question'
  | 'done-open'
  | 'done'
  | 'paused'
  | 'exhausted'
  | 'idle';

/**
 * A note the daemon writes AFTER a turn's own ending (unfinishedNote,
 * autoMergeSkipped): never how the turn ended. Measured 2026-11-19 on the live
 * log: 86 of 261 turns stopped for approval were followed by
 * `auto-commit-skipped`, which then read as the session's state -- the rail
 * drew an idle ring over a session waiting for a yes.
 */
export function isTurnNote(status: string): boolean {
  return status === 'auto-commit-skipped' || status === 'auto-merge-skipped';
}

/** Why a session wants attention, so the icon can say which kind. */
export type AttentionKind = 'approval' | 'review' | 'failed' | 'supervisor' | 'fix-skipped' | 'merge' | 'no-worker';

/**
 * Why work that is not moving needs the owner -- ONE word for every way a
 * session stops, so the rail draws one alert and counts one thing (owner,
 * 2026-11-19: "ako rad stane, a ja nemam prikaz, rad trpi i čeka"). Derived
 * from the state above; `quiet` is the one the daemon adds itself, for a turn
 * that still counts as running but has not been heard from.
 */
export type StopKind =
  | AttentionKind
  | 'production'
  | 'question'
  | 'plan'
  | 'exhausted'
  | 'stopped'
  | 'interrupted'
  | 'quiet';

/** A running turn nobody has heard from for this long is said: a bash call ends at 10 minutes, so does bg_wait. */
export const QUIET_MS = 15 * 60_000;

export function stopKind(st: { readonly state: SessionState; readonly why?: AttentionKind }, last: LastOutcome | null): StopKind | undefined {
  switch (st.state) {
    case 'attention':
      return st.why === 'failed' && last?.status === 'production-unconfirmed' ? 'production' : st.why;
    case 'question':
      return 'question';
    case 'paused':
      return last?.status === 'interrupted' ? 'interrupted' : 'stopped';
    case 'exhausted':
      return 'exhausted';
    case 'done':
    case 'done-open':
      return last?.planWaits === true ? 'plan' : undefined;
    default:
      return undefined;
  }
}

export interface LastOutcome {
  readonly status: string;
  readonly report: string;
  /**
   * Plan steps still open when the run ended after its automatic continues.
   * A "done" with this set is a different claim from a plain "done" and must
   * not draw the same checkmark.
   */
  readonly openSteps?: readonly string[];
  /** A plan handed in while the session is still in plan mode: it waits for the owner's OK. */
  readonly planWaits?: boolean;
  /** When the outcome was written: the id of this stop for an inline reply. */
  readonly at?: string;
}

/** What a waiting session asks, carried on its rail row so it can be answered there. */
export interface PendingPrompt {
  readonly stopId: string;
  readonly kind: 'question' | 'plan' | 'approval';
  readonly summary: string;
  readonly report?: string;
  readonly approval?: { readonly fingerprint: string; readonly reason: string };
}

const SUMMARY_MAX = 240;
const REPORT_MAX = 4096;

function clip(s: string, n: number): string {
  const t = s.trim();
  return t.length <= n ? t : `${t.slice(0, n - 1)}…`;
}

/** The question a report asks, in one line: the form's first question, the ask card's, the last line ending in "?", else the first line. */
export function questionSummary(report: string): string {
  const form = /<!--\s*senka:form\s+([\s\S]*?)-->/.exec(report);
  if (form !== null) {
    try {
      const q = (JSON.parse(form[1] ?? '') as { questions?: { text?: unknown }[] }).questions?.[0]?.text;
      if (typeof q === 'string' && q.trim() !== '') return clip(q, SUMMARY_MAX);
    } catch { /* not JSON: fall through to the prose */ }
  }
  const card = /\*\*Question:\*\*\s*(.+)/.exec(report);
  if (card?.[1] !== undefined) return clip(card[1], SUMMARY_MAX);
  const lines = report.replace(/<!--[\s\S]*?-->/g, '').split('\n').map((l) => l.trim()).filter((l) => l !== '' && !COMPASS.test(l));
  const asked = [...lines].reverse().find((l) => /\?[*_)\s]*$/.test(l));
  return clip(asked ?? lines[0] ?? '', SUMMARY_MAX);
}

/** The prompt a stopped session waits on, for question, plan and approval stops only. */
export function pendingPromptOf(
  st: { readonly state: SessionState; readonly why?: AttentionKind },
  last: LastOutcome | null,
  pendingApproval?: { readonly fingerprint: string; readonly reason: string },
): PendingPrompt | undefined {
  const kind = stopKind(st, last);
  if (kind === 'approval') {
    if (pendingApproval === undefined) return undefined;
    return { stopId: pendingApproval.fingerprint, kind: 'approval', summary: clip(pendingApproval.reason, SUMMARY_MAX), approval: pendingApproval };
  }
  if ((kind === 'question' || kind === 'plan') && last !== null && last.at !== undefined) {
    return { stopId: last.at, kind, summary: questionSummary(last.report), report: last.report.slice(0, REPORT_MAX) };
  }
  return undefined;
}

/**
 * Lines the compass appends to the end of an answer. They are navigation, not
 * the answer, so a question that sits just above them is still the last thing
 * the model said to the owner.
 */
const COMPASS = /^(📍|➡️|➡|🔓|👥)/u;

/**
 * Does this answer end by asking the owner something?
 *
 * A heuristic, and named as one: the model has no "I am asking" signal, so the
 * last line of prose is read. Only the LAST line counts -- a question in the
 * middle of a long answer that then goes on to do the work is not waiting on
 * anyone. Trailing markdown (`**`, `_`, `)`) is ignored so "**Da nastavim?**"
 * still reads as a question.
 */
export function endsWithQuestion(report: string): boolean {
  const lines = report
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== '');
  while (lines.length > 0 && COMPASS.test(lines[lines.length - 1] ?? '')) lines.pop();
  const last = lines[lines.length - 1];
  if (last === undefined) return false;
  return /[?？]\s*[*_)"'»”\]]*$/u.test(last);
}

/**
 * The compass's NEXT line names a decision only the owner can make.
 *
 * Measured 2026-09-25: an answer ended "➡️ SLEDEĆE: tvoja odluka o breakpointu
 * (predlog 1440px)" with no question mark anywhere. It was waiting on the
 * owner in every sense, but read as finished work -- so the supervisor
 * reviewed it, demanded the code the owner had not yet decided on, and the
 * session ended rejected.
 */
const NEXT_IS_OWNER =
  /^(?:➡️|➡)\s*(?:\*\*)?\s*(?:SLEDE[ĆC]E|NEXT)\s*:?\s*(?:\*\*)?\s*:?\s*.*(?:\btvoj[aeu]?\s+(?:odluk|izbor|potvrd|odgovor)|\bčekam\s+(?:tebe|tvoj)|\byour\s+(?:decision|call|choice|answer|confirmation|go-ahead)\b|\bwaiting\s+(?:on|for)\s+you\b)/iu;

/**
 * The compass's NEXT line names the owner's decision -- the explicit form,
 * without the trailing-question heuristic. A supervisor fix round may be left
 * unreviewed only on this: "Should I also run X?" at the end of a fix round is
 * not a reason to drop the supervisor's open items.
 */
export function nextIsOwnersDecision(report: string): boolean {
  return report.split(/\r?\n/).some((l) => NEXT_IS_OWNER.test(l.trim()));
}

/**
 * Is this answer waiting on the owner? A trailing question, or a compass whose
 * next step is the owner's decision. The same heuristic as endsWithQuestion,
 * named as one.
 */
export function awaitsOwner(report: string): boolean {
  // A question window (owner-tools.ts withQuestionForm) is waiting on him by construction.
  return report.includes('<!-- senka:form ') || endsWithQuestion(report) || nextIsOwnersDecision(report) || lastLineWaitsForOwner(report);
}

/**
 * The last prose line says it waits for the owner ("Čekam tvoju odluku: reci go ..."),
 * with no question mark. Measured 2026-12-24: DeepSeek ended a to-do list this way.
 * shortcut: Serbian/English phrases, last line only; widen if another wording shows up.
 */
const WAITS_FOR_OWNER = /\b[čc]ekam\s+(?:tebe|tvoj\w*|odgovor|odluku|go)\b|\breci\s+go\b|\b(?:waiting\s+(?:on|for)\s+your?|awaiting\s+your|say\s+go)\b/iu;

function lastLineWaitsForOwner(report: string): boolean {
  const lines = report.split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== '');
  while (lines.length > 0 && COMPASS.test(lines[lines.length - 1] ?? '')) lines.pop();
  return WAITS_FOR_OWNER.test(lines[lines.length - 1] ?? '');
}

/**
 * What the supervisor does after a supervised turn ends -- decided ONCE.
 *
 * The daemon both marks the turn's outcome as "review follows" and runs the
 * review from this one answer, so the two can never disagree. Every non-null
 * plan ends in a supervisor record (a verdict, or a said SKIPPED); null means
 * no supervisor record follows the outcome at all.
 *
 * Why the mark exists (owner, 2026-10-14): a supervised turn's "done" was drawn
 * as a green final answer while the supervisor had yet to read it -- and when
 * it sent the work back, the green box stayed green over a fix round running
 * underneath it ("kako može da mi da odgovor ako i dalje radi?").
 */
export type ReviewPlan = 'review' | 'skip-unmeasured' | 'skip-no-changes' | 'skip-owner' | 'skip-foreign' | null;

export function reviewPlan(input: {
  readonly supervised: boolean;
  readonly status: string;
  readonly asked: boolean;
  /** Files this turn changed; null when the change could not be measured. */
  readonly ownFiles: number | null;
  /**
   * Whether this turn's own tool calls changed, or may have changed, a file
   * (agent-loop `onTouched`, '*' included, or a background process started).
   * Only consulted when the folder could not be measured.
   */
  readonly callsMayHaveWritten: boolean;
  readonly inFix: boolean;
  readonly foreignFiles: number;
  readonly report: string;
  /** A person asked for the reviewer (`/review`): it runs even when no file in the folder changed (a scene saved elsewhere). */
  readonly requested?: boolean;
}): ReviewPlan {
  if (!input.supervised || input.status !== 'done' || input.asked) return null;
  if (input.requested === true) return 'review';
  // The folder could not be measured (measured 2026-10-25: the before-snapshot
  // timed out on a busy machine), but every call of the turn was probed and
  // none wrote -- a branch made and pushed. That is "nothing to review", not
  // a failure; only a turn whose calls may have written stays unmeasured.
  if (input.ownFiles === null) return input.callsMayHaveWritten || input.inFix ? 'skip-unmeasured' : 'skip-no-changes';
  if (input.ownFiles === 0 && (input.inFix ? nextIsOwnersDecision(input.report) : awaitsOwner(input.report))) return 'skip-owner';
  if (input.ownFiles > 0 || input.inFix) return 'review';
  if (input.foreignFiles > 0) return 'skip-foreign';
  return null;
}

export function sessionState(input: {
  readonly running: boolean;
  readonly heldProposal: boolean;
  readonly last: LastOutcome | null;
}): { readonly state: SessionState; readonly why?: AttentionKind } {
  if (input.running) return { state: 'running' };

  // A held proposal is checked before the log: it lives only in memory, so it
  // is the fresher of the two, and a 'review' outcome whose proposal is gone
  // (accepted, rejected, or lost with a restart) is no longer waiting on anyone.
  if (input.heldProposal) return { state: 'attention', why: 'review' };

  const last = input.last;
  if (last === null) return { state: 'idle' };

  switch (last.status) {
    case 'blocked':
      return { state: 'attention', why: 'approval' };
    case 'failed':
      return { state: 'attention', why: 'failed' };
    // No worker could take the turn (limits, sign-in, network): it read 'idle'
    // until 2026-11-19, the same dim ring as a session that never started.
    case 'all_unavailable':
    case 'no_eligible_worker':
      return { state: 'attention', why: 'no-worker' };
    // The supervisor still did not accept the work after its fix rounds.
    case 'rejected':
      return { state: 'attention', why: 'supervisor' };
    // The supervisor asked for a fix round that never ran.
    case 'fix-skipped':
      return { state: 'attention', why: 'fix-skipped' };
    // The work was finished but its merge stopped (daemon.ts
    // mergeOutcomeToSession). Measured 2026-10-10: such a session read "done"
    // while its branch sat unmerged.
    case 'merge-failed':
      return { state: 'attention', why: 'merge' };
    // The branch can be merged and pushed while the live site still does not
    // prove it serves that work. This needs attention, but is not a merge error.
    case 'production-unconfirmed':
      return { state: 'attention', why: 'failed' };
    // The same merge landed later: the work is done after all.
    case 'merge-landed':
      return { state: 'done' };
    // Stopped on purpose, or cut off by a daemon restart: both resume from
    // where they left off, and neither is a failure. `exhausted` used to sit
    // here too, but the owner did not ask for that one to stop -- it is its
    // own state below.
    case 'stopped':
    case 'interrupted':
      return { state: 'paused' };
    case 'exhausted':
      return { state: 'exhausted' };
    case 'done':
      // A report waiting on the owner (a closing question, or a compass whose
      // next step is the owner's decision) wins even over open plan steps: the
      // owner is being asked something, and that is the more urgent fact.
      if (awaitsOwner(last.report)) return { state: 'question' };
      if (last.openSteps !== undefined && last.openSteps.length > 0) return { state: 'done-open' };
      return { state: 'done' };
    default:
      // 'review' without a held proposal, or a status added later that this
      // function does not know: nothing it can honestly say is waiting.
      return { state: 'idle' };
  }
}
