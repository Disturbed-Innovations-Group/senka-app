/**
 * What the owner's shell profile prints on every command.
 *
 * The bash tool runs `bash -lc <command>` -- a LOGIN shell, so the profile
 * runs every time, and whatever the profile prints lands in every command's
 * output. A line like "nvm: default version not found" or a greeting on stderr
 * then precedes every result: a command that printed nothing no longer reads
 * "(no output)", and a failing command's first line is the profile's, not the
 * command's. The stall guard (stall-guard.ts) compares failures by their first
 * lines, so noise there made every failure look the same and none of them
 * look like the real error.
 *
 * Measured, not configured: `bash -lc true` prints nothing of its own, so what
 * it prints IS the noise. Run TWICE and only lines present in both are kept --
 * a line that differs between runs (a timestamp, a one-off warning) is not
 * "printed on every command", and stripping it could hide a real line that
 * happens to match once.
 */

import { runProcess } from './proc.ts';

/** How long one measuring run may take; a profile slower than this is not measured. */
const MEASURE_TIMEOUT_MS = 15_000;

/** How long a measurement is trusted before it is taken again. */
export const NOISE_TTL_MS = 10 * 60_000;

function lines(text: string): string[] {
  return text
    .split('\n')
    .map((l) => l.replace(/\r$/, '').trim())
    .filter((l) => l !== '');
}

/**
 * The profile's lines, present in two runs of `bash -lc true`. Empty when the
 * profile prints nothing -- and also when a run failed or timed out: a
 * measurement that did not finish must not strip anything.
 */
export async function measureShellNoise(shellPath: string): Promise<readonly string[]> {
  const once = async (): Promise<string[] | null> => {
    const r = await runProcess(shellPath, ['-lc', 'true'], { timeoutMs: MEASURE_TIMEOUT_MS });
    if (r.code === 0 && r.killed === undefined) return lines(r.text);
    // Nothing is stripped then (safe), but the owner's log says why the
    // profile's noise will stay in every command's output.
    console.error(`shell noise: not measured: \`${shellPath} -lc true\` ${r.killed !== undefined ? `was killed (${String(r.killed)})` : `exited ${String(r.code)}`}`);
    return null;
  };
  const first = await once();
  if (first === null || first.length === 0) return [];
  const second = await once();
  if (second === null) return [];
  const again = new Set(second);
  return [...new Set(first.filter((l) => again.has(l)))];
}

/**
 * `text` without the profile's lines -- only from its START, and each noise
 * line at most once.
 *
 * The profile runs before the command, so what it prints comes first. A line
 * further down that happens to read the same is the COMMAND's output, and
 * removing it would hide a real line from the worker without a trace. Lines
 * are compared trimmed, whole-line only; what remains keeps its own
 * whitespace (the first line of a diff or a YAML file is indented on purpose).
 */
export function stripNoise(text: string, noise: readonly string[]): string {
  if (noise.length === 0 || text === '') return text;
  const left = new Map<string, number>();
  for (const l of noise) left.set(l, (left.get(l) ?? 0) + 1);
  const all = text.split('\n');
  /** Index just past the last noise line removed; 0 while none was. */
  let cut = 0;
  for (let i = 0; i < all.length; i++) {
    const l = (all[i] ?? '').replace(/\r$/, '').trim();
    if (l === '') continue;
    const n = left.get(l) ?? 0;
    if (n === 0) break;
    left.set(l, n - 1);
    cut = i + 1;
  }
  // Leading whitespace of what remains is kept; the trailing end is trimmed
  // as before, so "(no output)" still reads for a profile-only result.
  return cut === 0 ? text : all.slice(cut).join('\n').trimEnd();
}

/**
 * One measurement per daemon process, refreshed when it is older than
 * NOISE_TTL_MS. Only the FIRST measurement is waited for (`current`); after
 * that a stale one is answered at once and refreshed in the background --
 * stripping is a courtesy, and no turn is held for it every ten minutes.
 */
export function noiseCache(
  measure: () => Promise<readonly string[]>,
  ttlMs: number = NOISE_TTL_MS,
  now: () => number = Date.now,
): { current(): Promise<readonly string[]>; refresh(): Promise<readonly string[]> } {
  let value: readonly string[] = [];
  let at = Number.NEGATIVE_INFINITY;
  let measured = false;
  let running: Promise<readonly string[]> | null = null;
  const refresh = (): Promise<readonly string[]> => {
    if (running !== null) return running;
    running = measure()
      .then(
        (v) => {
          value = v;
          return v;
        },
        (e: unknown) => {
          // A failed measurement keeps the last good one and is said.
          console.error(`shell noise: not measured: ${String(e)}`);
          return value;
        },
      )
      .finally(() => {
        at = now();
        measured = true;
        running = null;
      });
    return running;
  };
  return {
    current(): Promise<readonly string[]> {
      if (!measured) return refresh();
      if (now() - at >= ttlMs) void refresh();
      return Promise.resolve(value);
    },
    refresh,
  };
}
