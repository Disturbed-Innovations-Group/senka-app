/**
 * The background "has GitHub's production branch moved?" fetch, asked ONCE per
 * repository and never with a sign-in window.
 *
 * Measured 2026-11-03: every open session's branch bar fetched origin/main from
 * its own worktree, with a 60 s pause keyed on that worktree. When main moved,
 * ~55 sessions of one repository fetched at the same moment, and with no valid
 * GitHub sign-in each fetch opened its own Git Credential Manager window --
 * about sixty of them. Two daemons on the machine doubled it.
 *
 * So: keyed on the repository's shared `.git` (the same from every worktree),
 * the result stamped in that `.git` so every daemon process reads it, and
 * `credential.interactive=never` so a missing sign-in is a quiet "not verified"
 * (the caller treats false as unknown), never a window. Signing in stays where
 * the owner does it: a push or fetch he runs himself is untouched.
 */

import { readFile, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';

export type FetchGit = (args: readonly string[], cwd: string, signal?: AbortSignal) => Promise<{ code: number; text: string }>;

/** A success is fresh this long; a failure (no sign-in, offline) is not retried for longer. */
export const OK_MS = 60_000;
export const FAIL_MS = 10 * 60_000;
const FETCH_TIMEOUT_MS = 30_000;

interface Stamp { readonly at: number; readonly ok: boolean }

const inFlight = new Map<string, Promise<boolean>>();

async function readStamp(file: string): Promise<Stamp | null> {
  try {
    const v = JSON.parse(await readFile(file, 'utf8')) as Partial<Stamp>;
    return typeof v.at === 'number' && typeof v.ok === 'boolean' ? { at: v.at, ok: v.ok } : null;
  } catch {
    return null;
  }
}

/**
 * Fetch `origin/<branch>` for the repository `where` is in, at most once per
 * window for that repository across every worktree and daemon process.
 * True when origin/<branch> is known fresh; false when it is not (never throws).
 */
export async function fetchProductionQuietly(git: FetchGit, where: string, branch: string, now: () => number = Date.now): Promise<boolean> {
  const r = await git(['rev-parse', '--path-format=absolute', '--git-common-dir'], where);
  const common = r.code === 0 ? (r.text.split('\n').map((l) => l.trim()).find((l) => isAbsolute(l)) ?? '') : '';
  if (common === '') return false;
  const key = `${process.platform === 'win32' ? common.toLowerCase() : common}\n${branch}`;
  const running = inFlight.get(key);
  if (running !== undefined) return running;
  const file = join(common, `senka-fetch-${branch.replace(/[^A-Za-z0-9._-]/g, '_')}.json`);
  const p = (async () => {
    const stamp = await readStamp(file);
    if (stamp !== null && now() - stamp.at < (stamp.ok ? OK_MS : FAIL_MS)) return stamp.ok;
    // Claim before fetching, so another daemon arriving meanwhile reads a fresh
    // stamp instead of fetching too. shortcut: read-then-write is not atomic, two
    // processes in the same few ms can both fetch; a lock file if that is ever seen.
    await writeFile(file, JSON.stringify({ at: now(), ok: stamp?.ok ?? false })).catch(() => undefined);
    const fetched = await git(
      ['-c', 'credential.interactive=never', 'fetch', '--quiet', '--no-tags', 'origin', branch],
      where,
      AbortSignal.timeout(FETCH_TIMEOUT_MS),
    );
    const ok = fetched.code === 0;
    if (!ok) console.error(`background fetch of origin/${branch} in ${common} failed, not retried for ${FAIL_MS / 60_000} min: ${fetched.text.split('\n').pop() ?? ''}`);
    await writeFile(file, JSON.stringify({ at: now(), ok })).catch(() => undefined);
    return ok;
  })().finally(() => inFlight.delete(key));
  inFlight.set(key, p);
  return p;
}
