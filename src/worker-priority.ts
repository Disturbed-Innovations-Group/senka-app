/**
 * Fan-out workers run BELOW the daemon, so several writing at once cannot starve the panel.
 *
 * Measured 2026-10-11: a six-worker scatter over the Stvorio repo ran six
 * `tsc --noEmit` at once (1.4 and 1.7 GB each), plus tests and a `grep -rn`
 * across every worker's copy. The CPU sat at 91-99 %, and the panel said
 * "the daemon did not answer in 20 s". priority.ts raised the daemon to
 * Normal -- and every child it spawned inherited Normal too, so the workers
 * competed with the daemon on equal terms and the daemon lost.
 *
 * A worker's run is marked with an AsyncLocalStorage store (fanout.ts wraps
 * each worker in `asBackgroundWorker`), and each place that starts a process
 * for a worker calls `lowerIfBackground` right after spawn(). On Windows a
 * process created by a BelowNormal parent is itself BelowNormal, so the CLI's
 * or the shell's own children (tsc, npm, node --test) follow without being
 * touched here. The window between spawn() and the lowering is one synchronous
 * call; a shell has not started its first command by then.
 *
 * Below Normal, not Idle: the workers still get every cycle nobody else wants,
 * so on an idle machine a fan-out runs exactly as fast as before.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { constants, setPriority } from 'node:os';

const background = new AsyncLocalStorage<true>();

/** Run `work` as a background worker: every process it starts through the hooked spawns is lowered. */
export function asBackgroundWorker<T>(work: () => Promise<T>): Promise<T> {
  return background.run(true, work);
}

export function isBackgroundWorker(): boolean {
  return background.getStore() === true;
}

/**
 * Appended to a worker's timeout message. A BelowNormal process on a machine
 * busy with Normal work gets only leftover CPU, so "timed out" may mean
 * "starved", not "slow code" -- and the worker reading it should know which.
 */
export function belowNormalNote(): string {
  return isBackgroundWorker() ? ' (this fan-out worker runs at below-normal priority; a machine busy with other work can starve it)' : '';
}

export type SetPriority = (pid: number, priority: number) => void;

/** When each failure kind was last written to the daemon log. */
const lastSaid = new Map<string, number>();
const SAY_AGAIN_MS = 60 * 60_000;

/**
 * The process is already gone. ESRCH on POSIX; on Windows libuv reports a pid
 * it cannot open as EINVAL (ERROR_INVALID_PARAMETER).
 */
function exited(code: string | undefined): boolean {
  return code === 'ESRCH' || (process.platform === 'win32' && code === 'EINVAL');
}

/**
 * Lower `child` to BelowNormal when it was started by a background worker.
 * Returns whether it was lowered. Never throws: a worker at Normal is the old
 * behaviour, slower for the panel but not broken -- so it is said in the
 * daemon log and the command runs. Said once an hour per error code, not
 * once a lifetime: a failure that keeps happening for days must keep showing.
 */
export function lowerIfBackground(
  child: { readonly pid?: number | undefined },
  set: SetPriority = setPriority,
  now: () => number = Date.now,
): boolean {
  if (!isBackgroundWorker() || child.pid === undefined) return false;
  try {
    set(child.pid, constants.priority.PRIORITY_BELOW_NORMAL);
    return true;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (exited(code)) return false;
    const key = code ?? 'unknown';
    const at = now();
    const last = lastSaid.get(key);
    if (last === undefined || at - last >= SAY_AGAIN_MS) {
      lastSaid.set(key, at);
      console.error(`worker priority: could not lower pid ${child.pid} (${String(e)}) -- fan-out workers run at normal priority and can slow the panel`);
    }
    return false;
  }
}
