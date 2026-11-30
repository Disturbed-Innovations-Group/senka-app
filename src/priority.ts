/**
 * The daemon's own scheduling priority, raised to NORMAL when it starts below.
 *
 * Measured 2026-09-30 on the owner's machine: the scheduled task "Senka"
 * starts the daemon at BelowNormal (base priority 6), while every Claude Code
 * session and VS Code run at Normal (8). With 7+ sessions keeping the CPU
 * busy, Windows gave the daemon no time for seconds at a stretch: under a
 * 16-thread CPU burn the first /api/status took 30 s and the first session
 * open 22 s, with the stall probe reporting the event loop 6.4 s late -- the
 * panel's "daemon did not answer in 20 s", with no slow code on the path.
 *
 * Normal, not higher: the daemon competes on equal terms with the owner's own
 * tools instead of starving them when it is busy. Children spawned afterwards
 * (the CLIs, git, the workers' threads) inherit it. Never lowered: a priority
 * someone set higher on purpose is left as it is.
 */
import { constants, getPriority, setPriority } from 'node:os';

export interface PriorityOps {
  readonly get: () => number;
  readonly set: (priority: number) => void;
}

const osOps: PriorityOps = { get: () => getPriority(), set: (p) => setPriority(p) };

/**
 * One line for the daemon log: what the priority was and what it is now.
 * Node's scale is niceness -- a LARGER number is a LOWER priority.
 */
export function raiseToNormal(ops: PriorityOps = osOps): string {
  const normal = constants.priority.PRIORITY_NORMAL;
  let before: number;
  try {
    before = ops.get();
  } catch (e) {
    return `process priority: not read (${String(e)}); left as it is`;
  }
  if (before <= normal) return `process priority: ${name(before)}, left as it is`;
  try {
    ops.set(normal);
  } catch (e) {
    // Said, never thrown: a daemon at low priority is slow under load, not broken.
    return `process priority: ${name(before)} and could NOT be raised (${String(e)}) -- expect stalls while other programs keep the CPU busy`;
  }
  return `process priority: raised from ${name(before)} to normal`;
}

function name(p: number): string {
  const c = constants.priority;
  if (p <= c.PRIORITY_HIGHEST) return 'realtime';
  if (p <= c.PRIORITY_HIGH) return 'high';
  if (p <= c.PRIORITY_ABOVE_NORMAL) return 'above normal';
  if (p <= c.PRIORITY_NORMAL) return 'normal';
  if (p <= c.PRIORITY_BELOW_NORMAL) return 'below normal';
  return 'idle';
}
