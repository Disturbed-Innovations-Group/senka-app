/**
 * Which repository a session belongs to, for the rail's repository filter.
 *
 * A session records the FOLDER it works in, and that folder is not the
 * repository. Measured 2026-09-28 on the live rail: twenty sessions in two
 * repositories offered five filter entries -- `senka` twice (the same folder
 * stored once with backslashes, once with forward slashes), `live` and
 * `auto-merge` (worktrees of Senka named by their own last segment), and
 * `stvorio-development` (stored with a trailing slash and a lower-case drive).
 * The owner asked for one entry per repository worked in.
 *
 * The answer is git's, not the folder name's: `fable-os-wt/*` are worktrees of
 * Senka too, and no rule about names would know that. A folder that no longer
 * exists cannot be asked, so it falls back to the `<repo>-wt/<name>` layout
 * this machine uses, and past that to the folder itself -- a row is never
 * dropped from the filter for want of an answer.
 */

import { stat } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';

import { repoRoot } from './worktree.ts';

async function isDir(p: string): Promise<boolean> {
  try {
    return (await stat(p)).isDirectory();
  } catch (e) {
    // Gone is an answer; anything else (no access, a share that timed out) is
    // not, and is said so -- the row still falls back, but not silently.
    const code = (e as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') console.error(`session repo: could not read ${p} -- ${String(e)}`);
    return false;
  }
}

/**
 * The repository a folder that is gone most likely belonged to.
 *
 * `C:\x\senka-wt\auto-merge` -> `C:\x\senka`, but only when that sibling
 * exists; a guess pointing at nothing would invent a repository.
 */
export async function guessRepo(dir: string): Promise<string> {
  const parent = dirname(dir);
  const name = basename(parent);
  if (/-wt$/i.test(name)) {
    const sibling = join(dirname(parent), name.slice(0, -3));
    if (await isDir(sibling)) return sibling;
  }
  return dir;
}

type Lookup = (dir: string) => Promise<string | null>;

/**
 * How long the status poll waits for one folder's answer. Past it the row goes
 * out without `repo` -- the panel then groups it by its folder -- and the
 * answer lands in the cache for the next poll. A git that hangs must never
 * hold the poll: a status call that does not answer reads as a dead daemon.
 */
const WAIT_MS = 1_500;
const GIT_LOOKUP_LIMIT_MS = 8_000;

export class SessionRepos {
  /**
   * Answers by the folder as stored. Git naming a main checkout is kept for
   * good -- a folder's repository does not change while it exists. Anything
   * else (not a repository, a guess, a failure) is kept only briefly, so a
   * folder that comes back, gets `git init`, or a git that recovers is re-asked.
   */
  private readonly known = new Map<string, { repo: string; until: number }>();
  /** Lookups still running, so a slow folder is asked once, not once per poll. */
  private readonly asking = new Map<string, Promise<string>>();
  // Starting hundreds of git processes at once stalled the event loop for 23 s.
  private readonly lookupLanes = Array.from({ length: 8 }, () => Promise.resolve());
  private nextLane = 0;

  private readonly base: string;
  private readonly lookup: Lookup;
  private readonly retryMs: number;
  private readonly waitMs: number;

  constructor(base: string, lookup: Lookup = (dir) => repoRoot(dir, AbortSignal.timeout(GIT_LOOKUP_LIMIT_MS)), retryMs = 60_000, waitMs = WAIT_MS) {
    this.base = base;
    this.lookup = lookup;
    this.retryMs = retryMs;
    this.waitMs = waitMs;
  }

  /** The repository of `workDir`, or undefined when there is no folder or the answer is not in yet. */
  async repoOf(workDir: string | undefined): Promise<string | undefined> {
    if (typeof workDir !== 'string' || workDir.trim() === '') return undefined;
    const hit = this.known.get(workDir);
    if (hit !== undefined && hit.until > Date.now()) return hit.repo;

    let pending = this.asking.get(workDir);
    if (pending === undefined) {
      const lane = this.nextLane++ % this.lookupLanes.length;
      pending = this.lookupLanes[lane]!.then(() => this.ask(workDir)).finally(() => this.asking.delete(workDir));
      this.lookupLanes[lane] = pending.then(() => undefined, () => undefined);
      this.asking.set(workDir, pending);
    }
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<undefined>((done) => (timer = setTimeout(() => done(undefined), this.waitMs)));
    try {
      return await Promise.race([pending, late]);
    } catch (e) {
      // ask() is built not to reject; if it ever does, one row loses its
      // repository and says why, rather than the whole poll failing.
      console.error(`session repo: lookup failed for ${workDir} -- ${String(e)}`);
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  }

  private async ask(workDir: string): Promise<string> {
    const abs = resolve(this.base, workDir.trim());
    let repo: string | null = null;
    let failed = true;
    if (await isDir(abs)) {
      try {
        repo = await this.lookup(abs);
        failed = false;
      } catch (e) {
        // Logged, then the fallback: git failing must not empty the filter,
        // and it must not pass silently for a git answer either.
        console.error(`session repo: git could not answer for ${abs} -- ${String(e)}`);
      }
    }
    // A plain folder that is not a repository is its own entry, like before.
    const answer = repo ?? (failed ? await guessRepo(abs) : abs);
    this.known.set(workDir, { repo: answer, until: repo !== null ? Infinity : Date.now() + this.retryMs });
    return answer;
  }
}
