/**
 * What the daemon does with an unhandled promise rejection.
 *
 * One forgotten `.catch` on a fire-and-forget promise -- in a route, a
 * background job, a provider callback. Node's default exits with code 1, and
 * scripts/run-daemon.ps1 relaunches ONLY on 75 (RESTART_REQUESTED): any other
 * code ends its loop, so that default left Senka DOWN until the scheduled task
 * was started again. Continuing instead would keep a held Playbook lock or a
 * half-finished turn alive with no signal (review, 2026-10-02).
 *
 * So: log it, redacted, and exit 75 -- the launcher restarts in seconds and the
 * restart clears in-memory state. Within the first minute the same exit would
 * loop forever on a rejection the startup itself causes, so there it stays a
 * crash (1): loud, its log tail copied by the launcher, and down until someone
 * looks. Measured 2026-10-02: no such rejection in the kept launch logs -- this
 * is a net, not a fix.
 *
 * And it is RECORDED, not only logged. A rejection that repeats after the
 * first minute restarts the daemon every ~64 s forever, and with only the log
 * line the panel looks healthy between restarts. Memory is exactly what the
 * restart wipes, so the record is a file in the state folder
 * (`unhandled.jsonl`) that the NEXT process reads at startup and reports in
 * `/api/status` (startupProblems) and, once a day, as a push.
 */

import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { redact } from './providers.ts';

/** The launcher's "start me again" code (scripts/run-daemon.ps1). */
export const RESTART_EXIT = 75;
/** Before this much uptime, a rejection is treated as the startup's own. */
export const EARLY_MS = 60_000;
/** How far back the next process looks when reporting. */
export const REPORT_WINDOW_MS = 24 * 60 * 60 * 1000;
/** The record's name inside the daemon's state folder. */
export const UNHANDLED_FILE = 'unhandled.jsonl';
/**
 * The record keeps at most this many lines. A rejection every ~64 s is ~1350
 * a day, so a full day of the worst loop still fits and the count stays exact.
 */
export const KEEP_LINES = 2_000;

export interface UnhandledEntry {
  readonly at: string;
  readonly code: number;
  readonly detail: string;
}

export interface UnhandledDeps {
  readonly bootedAt: number;
  readonly now: () => number;
  readonly log: (line: string) => void;
  readonly exit: (code: number) => void;
  /**
   * Persist the entry before exiting. Synchronous on purpose: `exit` follows
   * at once, and an awaited write would never finish. Optional so tests and
   * hand-run tools can leave it out.
   */
  readonly record?: (entry: UnhandledEntry) => void;
}

/** The handler to register with `process.on('unhandledRejection', ...)`. */
export function unhandledRejectionHandler(d: UnhandledDeps): (reason: unknown) => void {
  return (reason) => {
    const early = d.now() - d.bootedAt < EARLY_MS;
    const code = early ? 1 : RESTART_EXIT;
    // Nothing before `exit` may throw: a throw here becomes an uncaught
    // exception, exit 1, and the launcher does not start that again.
    let detail: string;
    try {
      // Redacted: a provider error can quote a URL carrying a key (Gemini's
      // goes in the query string), and this lands in the log and the record.
      detail = redact(reason instanceof Error ? (reason.stack ?? reason.message) : String(reason));
    } catch {
      detail = '(reason could not be rendered)';
    }
    try {
      d.log(`UNHANDLED REJECTION -- ${early ? 'exiting 1 (within a minute of start)' : `restarting (exit ${RESTART_EXIT})`}: ${detail}`);
    } catch {
      // A broken log stream: the record below still says it.
    }
    if (d.record !== undefined) {
      try {
        d.record({ at: new Date(d.now()).toISOString(), code, detail });
      } catch (e) {
        // The exit must still happen: a record that could not be written is
        // said in the log, which is where it would have been seen anyway.
        try { d.log(`UNHANDLED REJECTION -- not recorded for the next start: ${String(e)}`); } catch { /* exit below regardless */ }
      }
    }
    d.exit(code);
  };
}

/** A synchronous appender for `record`, one JSON line per rejection. */
export function appendUnhandled(file: string): (entry: UnhandledEntry) => void {
  return (entry) => {
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, `${JSON.stringify(entry)}\n`, 'utf8');
  };
}

export interface RecentUnhandled {
  readonly entries: readonly UnhandledEntry[];
  readonly unreadable: number;
  /** The record holds more lines than it keeps: `entries` is a floor, not a count. */
  readonly capped: boolean;
  /** Why the trim did not happen, when it did not. */
  readonly trimError?: string;
}

/** Entries dated this far ahead of `now` (a clock change) still count, no further. */
const FUTURE_SLACK_MS = 5 * 60 * 1000;

/**
 * Entries from the last `windowMs`, oldest first. A missing file is no
 * rejection; an unreadable line is skipped and counted, never fatal -- the
 * caller reports it.
 *
 * The file is trimmed to the window (older lines dropped), capped at
 * KEEP_LINES, and rewritten through a temporary file renamed over it -- never
 * truncated in place, so a process that dies mid-trim cannot empty the record.
 */
export async function recentUnhandled(
  file: string,
  now: number,
  windowMs = REPORT_WINDOW_MS,
): Promise<RecentUnhandled> {
  // SYNCHRONOUS from read to rename, on purpose: with no event-loop turn in
  // between, the handler cannot append a line that the rewrite then drops.
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { entries: [], unreadable: 0, capped: false };
    throw e;
  }
  const lines = text.split('\n').filter((l) => l.trim() !== '');
  const entries: UnhandledEntry[] = [];
  const kept: string[] = [];
  let unreadable = 0;
  for (const line of lines) {
    try {
      const e = JSON.parse(line) as Partial<UnhandledEntry>;
      const t = typeof e.at === 'string' ? Date.parse(e.at) : NaN;
      if (Number.isNaN(t) || typeof e.code !== 'number' || typeof e.detail !== 'string') { unreadable++; continue; }
      if (now - t <= windowMs && t - now <= FUTURE_SLACK_MS) {
        entries.push({ at: e.at as string, code: e.code, detail: e.detail });
        kept.push(line);
      }
    } catch {
      unreadable++;
    }
  }
  // At the cap the count is a floor: an earlier start may already have cut
  // lines from inside the window, and nothing here can know how many.
  const capped = kept.length >= KEEP_LINES;
  const out = kept.slice(-KEEP_LINES);
  let trimError: string | undefined;
  if (out.length !== lines.length) {
    const tmp = `${file}.tmp`;
    try {
      writeFileSync(tmp, out.length === 0 ? '' : `${out.join('\n')}\n`, 'utf8');
      renameSync(tmp, file);
    } catch (e) {
      trimError = String(e);
    }
  }
  return { entries, unreadable, capped, ...(trimError === undefined ? {} : { trimError }) };
}

/** The one line `/api/status` shows for recent rejections, or null when there are none. */
export function unhandledProblem(r: RecentUnhandled): string | null {
  const parts: string[] = [];
  const n = r.entries.length;
  if (n > 0) {
    const last = r.entries[n - 1]!;
    const firstLine = last.detail.split('\n')[0] ?? '';
    const short = firstLine.length > 200 ? `${firstLine.slice(0, 200)}...` : firstLine;
    const count = r.capped ? `at least ${n}` : `${n}`;
    parts.push(`${count} unhandled rejection${n === 1 ? '' : 's'} restarted or stopped the daemon in the last 24 h (last ${last.at}, exit ${last.code}): ${short}`);
  }
  if (r.unreadable > 0) parts.push(`${r.unreadable} unreadable line(s) in ${UNHANDLED_FILE}`);
  if (r.trimError !== undefined) parts.push(`${UNHANDLED_FILE} not trimmed: ${r.trimError}`);
  return parts.length === 0 ? null : parts.join('; ');
}

/**
 * The daily push about rejections: due once per calendar day (UTC). The day
 * is marked only AFTER a confirmed send (`markDailyPush`), so a failed send is
 * tried again on the next start instead of using the day up in silence.
 */
export async function dailyPushDue(markerFile: string, now: number): Promise<boolean> {
  const last = await readFile(markerFile, 'utf8').then((t) => t.trim(), (e: NodeJS.ErrnoException) => {
    if (e.code === 'ENOENT') return '';
    throw e;
  });
  return last !== new Date(now).toISOString().slice(0, 10);
}

export async function markDailyPush(markerFile: string, now: number): Promise<void> {
  await writeFile(markerFile, new Date(now).toISOString().slice(0, 10), 'utf8');
}
