/**
 * Two guards around the merge queue (2026-11-15), each with its own log beside
 * the daemon's (state/queue-guard.log):
 *
 * 1. After every production -> integration backmerge: is production's tip
 *    really an ANCESTOR of integration now? Five backmerges in a row were
 *    closed as "already in development (landed as a copy)" while it was not,
 *    and every later selective ship conflicted.
 * 2. The queue's own code changed on disk: the next merge must not run on the
 *    old code still in memory. Measured: the fix for (1) landed on main at
 *    17:38, the daemon waited for idle to restart, and the backmerge queued by
 *    that same promotion ran at 17:48 on the old code and was skipped again.
 */
import { appendFile } from 'node:fs/promises';

type Git = (args: readonly string[], cwd: string) => Promise<{ code: number; text: string }>;
type Log = (line: string) => void;

/** The queue's code: every non-test src/merge-*.ts. */
export const QUEUE_CODE = ['src/merge-*.ts', ':(exclude)src/*.test.ts'] as const;

/** One line to the daemon log and the guard's own log; a log that cannot be written is said, never fatal. */
export function guardLog(file: string | null, error = false): Log {
  return (line) => {
    const text = `queue guard: ${line}`;
    if (error) console.error(text);
    else console.log(text);
    if (file !== null) {
      void appendFile(file, `[${new Date().toISOString()}] ${error ? 'ALARM ' : ''}${line}\n`, 'utf8').catch((e: unknown) =>
        console.error(`queue guard: could not write ${file}: ${String(e)}`),
      );
    }
  };
}

/**
 * After a backmerge ended as merged or already-merged: `tip` (production's tip
 * the backmerge carried) must be an ancestor of `target`. Answers the alarm
 * sentence, or null when it holds. A git that cannot answer is an alarm too.
 */
export async function measureBackmerge(git: Git, dir: string, tip: string, target: string): Promise<string | null> {
  const r = await git(['merge-base', '--is-ancestor', tip, target], dir);
  if (r.code === 0) return null;
  if (r.code === 1) return `${target} does NOT hold ${tip.slice(0, 8)} after the backmerge; the next selective ship will conflict again`;
  return `whether ${target} holds ${tip.slice(0, 8)} after the backmerge could not be measured (git exit ${r.code}: ${r.text.trim().slice(0, 200)})`;
}

/**
 * The merge queue's code moved since this daemon started: the signal is a
 * commit (the live folder's HEAD differs from the boot commit) AND the files
 * between them include QUEUE_CODE. On the first sighting of a new HEAD it
 * asks for a restart once; every check meanwhile answers why merges wait.
 */
export class QueueCodeGuard {
  private seen: string | null = null;
  private reason: string | null = null;

  private readonly dir: string;
  private readonly boot: string;
  private readonly git: Git;
  private readonly log: { info: Log; alarm: Log };
  private readonly restart: () => void;

  constructor(dir: string, boot: string, git: Git, log: { info: Log; alarm: Log }, restart: () => void) {
    this.dir = dir;
    this.boot = boot;
    this.git = git;
    this.log = log;
    this.restart = restart;
  }

  /** Why the next merge must wait for a restart, or null to go ahead. */
  async check(): Promise<string | null> {
    const head = await this.git(['rev-parse', 'HEAD'], this.dir);
    if (head.code !== 0) {
      // Not knowing is not "changed": merges go on, and that is said.
      this.log.alarm(`the live folder's HEAD could not be read (${head.text.trim().slice(0, 200)}); merges go on unguarded`);
      return null;
    }
    const now = head.text.trim();
    if (now === this.boot) return null;
    if (now === this.seen) return this.reason;
    const diff = await this.git(['diff', '--name-only', this.boot, now, '--', ...QUEUE_CODE], this.dir);
    if (diff.code !== 0) {
      this.log.alarm(`what changed between ${this.boot.slice(0, 8)} and ${now.slice(0, 8)} could not be read (${diff.text.trim().slice(0, 200)}); merges go on unguarded`);
      return null;
    }
    this.seen = now;
    const files = diff.text.split('\n').map((l) => l.trim()).filter((l) => l !== '');
    if (files.length === 0) {
      this.reason = null;
      return null;
    }
    this.reason = `the merge queue's code changed (${files.join(', ')}; ${this.boot.slice(0, 8)} -> ${now.slice(0, 8)}); merges wait for Senka to restart onto it`;
    this.log.info(`${this.reason}; restart requested`);
    this.restart();
    return this.reason;
  }
}
