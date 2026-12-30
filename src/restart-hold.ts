/**
 * What holds a waiting restart, and what the owner is told when it waits long.
 *
 * Measured 2026-11-19: the merge queue's code changed at 12:52, every merge
 * waited for Senka to restart onto it (queue-guard.ts), and the restart waited
 * seven and a half hours for "nothing is running" -- held, among others, by a
 * preview server (`static2`) a FINISHED session had left behind. Nobody was told.
 *
 * The rule: a background process holds a restart only while someone still
 * waits for it -- its session is mid-turn, its session's last turn did not end
 * cleanly done (a question, an approval, a stop, steps left open), or a
 * bg_watch is set on it. The process of a finished session is what bg_start
 * always said it is: killed when Senka restarts (exitForRestart). One that does
 * hold is left running when the drain is over, and the next start finds it
 * again (background.ts `init`): a job may take longer than any drain.
 */

import { sessionState, type LastOutcome, type SessionState } from './session-state.ts';
import type { Record_ } from './state.ts';

/** How long a restart may wait before the owner is told who holds it. SENKA_RESTART_NOTICE_MIN changes it. */
export const RESTART_NOTICE_MS = 5 * 60_000;

/**
 * How long a restart drains -- no new turns, running ones finish -- before it
 * goes anyway. Measured 2026-11-20: with no deadline a restart waited six hours
 * for "nothing is running" while 6-10 sessions kept starting new work, and the
 * merge queue stood the whole time. The owner's choice: 10 minutes.
 */
export const RESTART_DEADLINE_MS = 10 * 60_000;

/** The file a forced restart leaves: the sessions it cut off mid-turn, resumed once by the next start. */
export const RESUME_FILE = 'restart-resume.json';

const JOBS_TEXT = 'Background processes you started with bg_start go on through a restart: look with bg_list and wait for the ones still running; do not start them again.';
const CONTINUE_TEXT = 'Check what is already on disk, then go on from where you stopped; do not redo work that is already done.';
const RESUME_PREFIX = 'Senka restarted after its wait expired. The restart was requested by ';

/** Older session histories contain this resume message. */
export const RESUME_TEXT =
  `Senka restarted to load new code and cut your last turn off mid-way (its outcome above says "interrupted"). ${CONTINUE_TEXT}`;

export type RestartSource = 'a newly shipped version' | 'a merge queue update' | 'a request from the panel';

export function parseResume(text: string): { sessions: string[]; message: string } {
  const data = JSON.parse(text) as { sessions?: unknown; source?: unknown } | null;
  const ids = data?.sessions;
  const source = data?.source;
  const identified = source === 'a newly shipped version' || source === 'a merge queue update' || source === 'a request from the panel';
  return {
    sessions: Array.isArray(ids) ? ids.filter((x): x is string => typeof x === 'string' && x !== '') : [],
    message: identified ? `${RESUME_PREFIX}${source}. Your last turn was interrupted. ${CONTINUE_TEXT} ${JOBS_TEXT}` : RESUME_TEXT,
  };
}

export function isResumeText(text: string): boolean {
  return text === RESUME_TEXT || text.startsWith(RESUME_PREFIX);
}

/**
 * The file a draining restart keeps the messages people sent meanwhile in: no
 * new turn starts while it drains, and a refused message used to be lost --
 * the panel had drawn it, nothing had stored it (measured 2026-11-22: none of
 * the owner's messages in nine drains was kept). The next start runs each once.
 */
export const HELD_FILE = 'restart-held.json';

export interface HeldMessage {
  readonly session: string;
  readonly at: string;
  readonly text: string;
  readonly by?: string;
  readonly images?: readonly { readonly id: string; readonly mime: string; readonly bytes: number; readonly name?: string }[];
  readonly prefer?: string;
  readonly preferModel?: string;
  readonly preferEffort?: string;
}

/** The messages in a held file's text; anything that is not one is left out. */
export function parseHeld(text: string): HeldMessage[] {
  const list = (JSON.parse(text) as { messages?: unknown } | null)?.messages;
  if (!Array.isArray(list)) return [];
  return list.filter(
    (m): m is HeldMessage => typeof m === 'object' && m !== null && typeof m.session === 'string' && m.session !== '' && typeof m.text === 'string' && typeof m.at === 'string',
  );
}

/** One turn per session, its held messages joined in the order they were sent -- as a flushed inbox is. */
export function heldTurns(list: readonly HeldMessage[]): HeldMessage[] {
  const by = new Map<string, HeldMessage[]>();
  for (const m of list) by.set(m.session, [...(by.get(m.session) ?? []), m]);
  return [...by.values()].map((ms) => {
    const last = ms[ms.length - 1]!;
    const images = ms.flatMap((m) => m.images ?? []);
    return { ...last, at: ms[0]!.at, text: ms.map((m) => m.text).join('\n\n'), ...(images.length > 0 ? { images } : {}) };
  });
}

/** SENKA_RESTART_NOTICE_MIN, read. A value that is not a number of minutes is said at startup and replaced by the default. */
export function restartNoticeFrom(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return RESTART_NOTICE_MS;
  // Judged in milliseconds: 1e308 minutes is a number, and a threshold never reached.
  const ms = Math.round(Number(raw) * 60_000);
  if (!Number.isFinite(ms) || ms <= 0) {
    console.error(`SENKA_RESTART_NOTICE_MIN=${JSON.stringify(raw)} is not a number of minutes -- using ${RESTART_NOTICE_MS / 60_000}`);
    return RESTART_NOTICE_MS;
  }
  return ms;
}

/**
 * How a session's own last turn ended: the newest outcome a worker or the
 * supervisor wrote, or null when a message came after it (a turn began and has
 * not ended). Notes about delivery (`deliveryBy`: the merge queue, auto-commit,
 * auto-merge) are skipped: whether the work has landed says nothing about
 * whether the session still needs its dev server -- and a "production not
 * confirmed" note written while Senka waits to restart would otherwise hold
 * the very restart it waits for.
 */
export function lastTurnOutcome(records: readonly Record_[], deliveryBy: ReadonlySet<string>): LastOutcome | null {
  for (let i = records.length - 1; i >= 0; i--) {
    const r = records[i];
    if (r?.t === 'user' || r?.t === 'flush') return null;
    if (r?.t === 'outcome' && !deliveryBy.has(r.provider)) {
      return { status: r.status, report: r.report, ...(r.openSteps !== undefined ? { openSteps: r.openSteps } : {}) };
    }
  }
  return null;
}

/** That ending as one of the rail's states: only `done` is a finished session. */
export function turnState(records: readonly Record_[], deliveryBy: ReadonlySet<string>): SessionState {
  // A held proposal holds a restart by itself (it lives only in memory), so it is not asked here.
  return sessionState({ running: false, heldProposal: false, last: lastTurnOutcome(records, deliveryBy) }).state;
}

/** What is known about the session of a running background process. */
export interface ProcSession {
  /** The name the rail shows, or `session <id8>`. */
  readonly title: string;
  /** Mid-turn right now. */
  readonly running: boolean;
  /** A bg_watch still waits on the process. */
  readonly watched: boolean;
  /** The owner tucked the session away as done. */
  readonly tucked: boolean;
  /** How its last turn ended (turnState); null when its log could not be read. */
  readonly state: SessionState | null;
}

const WAITS: Partial<Record<SessionState, string>> = {
  question: 'is waiting for your answer',
  attention: 'needs you',
  paused: 'is paused',
  exhausted: 'ran out of steps',
  'done-open': 'ended with plan steps open',
};

/**
 * Why a running background process holds a restart, or null: its session is
 * finished and nothing watches it. Not knowing is never "finished".
 */
export function procHold(s: ProcSession): string | null {
  if (s.running) return `its session "${s.title}" is running`;
  if (s.watched) return `session "${s.title}" watches it (bg_watch)`;
  if (s.state === null) return `its session "${s.title}" could not be read`;
  if (s.tucked || s.state === 'done') return null;
  return `its session "${s.title}" ${WAITS[s.state] ?? 'has not finished its turn'}`;
}

export interface HeldProc {
  readonly id: string;
  readonly name: string;
  readonly pid: number | null;
  readonly command: string;
  /** procHold's sentence. */
  readonly why: string;
}

/** Everything a waiting restart waits for. */
export interface Holds {
  /** Sessions mid-turn, by the name the rail shows. */
  readonly sessions: readonly string[];
  readonly procs: readonly HeldProc[];
  /** Held changes, background tasks, merges in progress: already plain words. */
  readonly other: readonly string[];
  /** Ids of running processes that do NOT hold: their sessions are finished. Stopped before the restart leaves. */
  readonly free: readonly string[];
}

/**
 * The holds in plain words, one line each; empty when nothing holds.
 *   owner   the daemon log and the owner's panel: names, pids, commands
 *   brief   a lock screen: names and pids, never a command (push-words.ts)
 *   counts  a colleague: how many, nothing of the owner's sessions or processes
 */
export function holdLines(h: Holds, as: 'owner' | 'brief' | 'counts'): string[] {
  const out: string[] = [];
  if (h.sessions.length > 0) {
    out.push(`${h.sessions.length} session(s) running${as === 'counts' ? '' : ` (${h.sessions.map((t) => `"${t}"`).join(', ')})`}`);
  }
  out.push(...h.other);
  if (as === 'counts') {
    if (h.procs.length > 0) out.push(`${h.procs.length} background process(es) still in use`);
    return out;
  }
  for (const p of h.procs) {
    const pid = p.pid === null ? 'pid unknown' : `pid ${p.pid}`;
    const cmd = p.command.length > 100 ? `${p.command.slice(0, 100)}…` : p.command;
    out.push(as === 'owner' ? `background process ${p.id} "${p.name}" (${pid}: ${cmd}) -- ${p.why}` : `process "${p.name}" (${pid}) -- ${p.why}`);
  }
  return out;
}

const span = (ms: number): string => (ms < 60_000 ? `${Math.round(ms / 1000)} s` : `${Math.round(ms / 60_000)} min`);

/** The owner's notice for a restart that has waited past `ms`: who holds it, safe for a lock screen. */
export function heldNotice(h: Holds, ms: number): { readonly title: string; readonly body: string } {
  const body = `Held by: ${holdLines(h, 'brief').join('; ')}`;
  return { title: `Senka has waited more than ${span(ms)} to restart`, body: body.length > 600 ? `${body.slice(0, 599)}…` : body };
}
