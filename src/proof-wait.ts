/**
 * A limit on working time, not on waiting time.
 *
 * A check waits its turn in the computer's one line (scripts/check-budget.ps1)
 * and writes the seconds it has waited to the file PROOF_WAIT_FILE names.
 * Whoever would end the check for taking too long adds them to its limit:
 * until 2026-12-14 a merge that waited an hour behind others was killed for
 * being slow, and started again at the end of the line.
 */

import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

/** A fresh file for one limited run. */
export function newWaitFile(): string {
  return join(tmpdir(), `senka-proof-wait-${randomUUID()}`);
}

/** One merge job's file: the same one after a daemon restart, so a resumed job keeps what it waited. */
export function mergeWaitFile(jobId: string): string {
  return join(tmpdir(), `senka-merge-wait-${jobId}`);
}

/** Milliseconds waited so far; 0 when nothing waited yet (no file). */
export function waitedMs(file: string): number {
  try {
    const sec = Number(readFileSync(file, 'utf8').trim());
    return Number.isFinite(sec) && sec > 0 ? sec * 1000 : 0;
  } catch {
    return 0;
  }
}

/**
 * Calls `onTrip` once `ms` of time NOT spent waiting have passed. Returns the
 * cancel. What the file already said at the start belongs to an earlier run
 * and is not counted, unless the caller measures the whole job (`counted` 0).
 */
export function limitWork(ms: number, file: string, onTrip: () => void, counted = waitedMs(file)): () => void {
  const started = Date.now();
  let timer: NodeJS.Timeout;
  // The most it ever read: a read that meets the writer halfway says 0.
  let most = counted;
  const arm = (): void => {
    most = Math.max(most, waitedMs(file));
    const left = started + ms + (most - counted) - Date.now();
    if (left <= 0) onTrip();
    else timer = setTimeout(arm, left);
  };
  timer = setTimeout(arm, ms);
  return () => clearTimeout(timer);
}
