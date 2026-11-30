/**
 * Workspace rot: the state a repository's folders drift into that no turn
 * causes and no turn notices, found and -- where it is reversible -- fixed by
 * the Repair button in the branch bar.
 *
 * Measured 2026-10-11: a session's proof failed twice because it ran in the
 * senka repository's main checkout, DETACHED and 226 commits behind
 * `development`. Its tests were ten days old; every red line in the report was
 * the folder, not the work. The same turn's auto-commit then failed with
 * `spawn git ENOENT` -- Node's word for a cwd that does not exist -- and an
 * empty worktree identical to `development` was left behind. Nothing in Senka
 * said any of it; the owner was told to fix it by hand.
 *
 * Three fixes, all reversible and all deleting nothing:
 *   - a detached, clean main checkout behind the integration branch is moved
 *     onto its tip (followDetached: refuses on a branch or with changes);
 *   - worktree entries whose folder is already gone are pruned (git's own
 *     bookkeeping; no file is touched);
 *   - a session whose own folder was deleted is brought back to one that
 *     exists (see Rehome; TODO -321). Until then commit, merge and ship it
 *     all failed for it with `spawn git ENOENT`, and Repair only said so.
 *
 * Everything else is REPORTED with the command that would fix it, never done:
 * an empty-looking worktree may be one an outside session created a minute
 * ago (nothing here can see Claude Code sessions run outside Senka), and a
 * merge left mid-way may be someone's merge in progress.
 */

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { followInOrder, sameDir, type Follow } from './live-follow.ts';
import { gitFailed, integrationBranch, listWorktrees, productionBranch } from './worktree.ts';
import { gitBin } from './git-bin.ts';

export type RotKind =
  | 'stale-checkout' // main checkout detached and behind the integration branch
  | 'missing-worktree' // git lists a worktree whose folder is gone
  | 'leftover-worktree' // clean, no commits of its own: probably finished with
  | 'stuck-merge' // a merge or rebase left mid-way
  | 'live-behind' // the folder Senka runs from is behind
  | 'session-folder-missing' // the session's own folder no longer exists
  | 'check-failed'; // git did not answer one of the questions above

export interface RotFinding {
  readonly kind: RotKind;
  readonly dir: string;
  /** Repair fixes it on click; otherwise it is reported only. */
  readonly fixable: boolean;
  /** One sentence for the owner: what is wrong, or why it is not fixed. */
  readonly reason: string;
  /** What would fix it by hand, for a finding Repair does not fix. */
  readonly command: string | null;
  /** session-folder-missing only: where Repair brings the session back to. */
  readonly rehome?: Rehome;
}

/**
 * Where a session whose folder was deleted goes back to:
 *   - 'recreate': the branch survives and no folder holds it, so the worktree
 *     is added again at the same path -- the state before the deletion, and
 *     the branch's unmerged commits stay the session's;
 *   - 'home': the branch is gone too, so the folder the session started in.
 *     The move record then names that folder, which reads as no move at all
 *     (state.ts).
 * A branch some other folder holds is NOT a destination: that folder may be
 * another session's, or the shared checkout, and two sessions writing in one
 * folder is the very thing worktrees exist against. It is reported by name.
 */
export interface Rehome {
  readonly how: 'recreate' | 'home';
  readonly dir: string;
  /** The branch the session continues on; null for 'home', where it is whatever that folder is on. */
  readonly branch: string | null;
}

export interface RotScan {
  readonly repo: string | null;
  readonly integration: string | null;
  readonly findings: readonly RotFinding[];
  /** git failing is not "nothing wrong": said, and the button stays usable. */
  readonly error: string | null;
}

export interface ScanOptions {
  /** The folder the running daemon loads its code from; followLive owns it. */
  readonly ownDir: string;
  /** Folders a running turn works in: never moved under it. */
  readonly busyDirs: readonly string[];
  /** Pinned in tests; otherwise measured with integrationBranch. */
  readonly integration?: string;
  /**
   * Where to look when the session folder is gone and its nearest surviving
   * parent is outside the repository (worktrees live in `<repo>-wt/<slug>`,
   * beside it): the folder the session started in.
   */
  readonly fallbackDir?: string;
  /** The branch the session's recorded move named, for choosing where Repair brings it back to. */
  readonly movedBranch?: string;
}

function git(args: readonly string[], cwd: string): Promise<{ code: number; text: string }> {
  return new Promise((done) => {
    const child = spawn(gitBin(), [...args], { cwd, windowsHide: true });
    let text = '';
    child.stdout.on('data', (d: Buffer) => (text += d.toString()));
    child.stderr.on('data', (d: Buffer) => (text += d.toString()));
    child.on('error', (e) => done({ code: -1, text: e.message }));
    child.on('close', (code) => done({ code: code ?? -1, text: text.trim() }));
  });
}

/** Runs `fn` over `items`, at most `limit` at a time, keeping order. */
async function pool<T, R>(items: readonly T[], limit: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

const q = (p: string) => `"${p}"`;

/**
 * The nearest folder that still exists, from `dir` upward. A session whose
 * folder was deleted under it still names a place inside its repository.
 */
export function nearestExisting(dir: string): string | null {
  let cur = resolve(dir);
  for (;;) {
    if (existsSync(cur)) return cur;
    const up = resolve(cur, '..');
    if (up === cur) return null;
    cur = up;
  }
}

/**
 * Where the session goes back to (see Rehome), or why nowhere. Read-only: a
 * branch git cannot be asked about is a reason, never "the branch is gone" --
 * that would send a session with unmerged commits to a fresh branch.
 */
async function rehomeFor(
  gone: string,
  branch: string | undefined,
  trees: readonly { dir: string; branch: string | null; prunable: boolean }[],
  repo: string,
  home: string | undefined,
): Promise<Rehome | { why: string }> {
  if (branch !== undefined && branch !== '') {
    const held = trees.find((t) => t.branch === branch && !t.prunable && existsSync(t.dir) && !sameDir(t.dir, gone));
    if (held !== undefined) {
      return { why: `Its branch ${branch} is checked out in ${held.dir}, which may be another session's folder, so Repair does not move the session there. Open a session in that folder, or remove it and press Repair again.` };
    }
    // --quiet: exit 1 means "no such branch"; anything else is git failing.
    const has = await git(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], repo);
    if (has.code === 0) return { how: 'recreate', dir: gone, branch };
    if (has.code !== 1) return { why: `Repair could not tell whether branch ${branch} still exists (${has.text || 'git gave no answer'}), so it does not move the session.` };
  }
  if (home !== undefined && home !== '' && existsSync(home)) return { how: 'home', dir: resolve(home), branch: null };
  return { why: 'There is no folder to bring it back to.' };
}

function missingFinding(gone: string, dest: Rehome): RotFinding {
  const does =
    dest.how === 'recreate'
      ? `Its branch ${dest.branch} still exists, so Repair adds the worktree again at the same place and the session continues there.`
      : `Its branch is gone too, so Repair brings the session back to ${dest.dir}, the folder it started in -- as if it had never moved: if other sessions have uncommitted work there, its next change gets a worktree of its own.`;
  return {
    kind: 'session-folder-missing',
    dir: gone,
    fixable: true,
    reason: `This session's folder no longer exists, so git cannot run there (that is what "spawn git ENOENT" means). ${does}`,
    command: null,
    rehome: dest,
  };
}

/**
 * A merge or rebase left mid-way in this worktree, by its git dir's marker
 * files. A git failure is its own answer, never "nothing stuck".
 */
async function stuckIn(dir: string): Promise<'merge' | 'rebase' | null | { error: string }> {
  const r = await git(['rev-parse', '--absolute-git-dir'], dir);
  const gd = r.text.split('\n')[0]?.trim() ?? '';
  if (r.code !== 0 || gd === '') return { error: r.text };
  if (existsSync(join(gd, 'rebase-merge')) || existsSync(join(gd, 'rebase-apply'))) return 'rebase';
  if (existsSync(join(gd, 'MERGE_HEAD'))) return 'merge';
  return null;
}

/**
 * Read-only. Lists what is wrong with the repository `sessionDir` is in.
 * `sessionDir` may itself be gone: that is a finding, and the scan goes on
 * from the nearest folder that still exists.
 */
export async function scanWorkspaceRot(sessionDir: string, opts: ScanOptions): Promise<RotScan> {
  const findings: RotFinding[] = [];
  const at = nearestExisting(sessionDir);
  if (at !== resolve(sessionDir)) {
    findings.push({
      kind: 'session-folder-missing',
      dir: resolve(sessionDir),
      fixable: false,
      reason: 'This session\'s folder no longer exists, so git cannot run there (that is what "spawn git ENOENT" means). Start a new session in an existing folder.',
      command: null,
    });
  }
  const missing = findings.length > 0;
  const lost = 'this session\'s folder is gone and its repository could not be found, so nothing else was checked';
  const candidates = [at, missing && opts.fallbackDir !== undefined ? nearestExisting(opts.fallbackDir) : null].filter(
    (d, i, all): d is string => d !== null && all.indexOf(d) === i,
  );
  if (candidates.length === 0) return { repo: null, integration: null, findings, error: missing ? lost : null };

  let trees: Awaited<ReturnType<typeof listWorktrees>> | null = null;
  for (const dir of candidates) {
    try {
      trees = await listWorktrees(dir);
      break;
    } catch (e) {
      const msg = String(e);
      if (!/not a git repository/i.test(msg)) return { repo: null, integration: null, findings, error: `git did not answer: ${msg}` };
    }
  }
  // Not a repository is a plain answer for a session that never was in one;
  // for one whose folder vanished, the scan did not reach its repository.
  if (trees === null) return { repo: null, integration: null, findings, error: missing ? lost : null };
  const main = trees[0];
  if (main === undefined) return { repo: null, integration: null, findings, error: null };
  const integration = opts.integration ?? (await integrationBranch(main.dir));
  const busy = (d: string) => opts.busyDirs.some((b) => sameDir(b, d));

  // The repository was reached: now the missing session folder can be given
  // somewhere to go back to, or say exactly why it cannot.
  if (missing) {
    const gone = resolve(sessionDir);
    const i = findings.findIndex((f) => f.kind === 'session-folder-missing');
    const dest = await rehomeFor(gone, opts.movedBranch, trees, main.dir, opts.fallbackDir);
    if (i >= 0) findings[i] = 'why' in dest ? { ...findings[i]!, reason: `${findings[i]!.reason} ${dest.why}` } : missingFinding(gone, dest);
  }

  // Entries whose folder is gone: git's bookkeeping, pruned on click.
  for (const t of trees) {
    if (t.prunable || !existsSync(t.dir)) {
      findings.push({
        kind: 'missing-worktree',
        dir: t.dir,
        fixable: true,
        reason: `git still lists a worktree at ${t.dir}, but the folder is gone.`,
        command: 'git worktree prune',
      });
    }
  }

  const alive = trees.filter((t) => !t.prunable && existsSync(t.dir));
  const checked = await pool(alive, 8, async (t) => {
    const out: RotFinding[] = [];
    const failed = (what: string, text: string) =>
      out.push({ kind: 'check-failed', dir: t.dir, fixable: false, reason: `Could not check ${what} in ${t.dir}: ${text || 'git gave no answer'}`, command: null });
    const stuck = await stuckIn(t.dir);
    if (typeof stuck === 'object' && stuck !== null) failed('for a merge in progress', stuck.error);
    else if (stuck !== null) {
      out.push({
        kind: 'stuck-merge',
        dir: t.dir,
        fixable: false,
        reason: `A ${stuck} was left half-done in ${t.dir}. It may be someone's merge in progress, so Repair does not touch it.`,
        command: `git -C ${q(t.dir)} ${stuck} --abort`,
      });
    }
    if (integration === null) return out;
    const isMain = t === main;
    const isOwn = sameDir(t.dir, opts.ownDir);

    if (t.branch === null && (isMain || isOwn)) {
      // The live folder follows the PRODUCTION branch where one exists (since
      // 2026-10-06); measured against development it would always look behind.
      let target = integration;
      if (isOwn) {
        const prod = await productionBranch(t.dir, integration);
        if (gitFailed(prod)) {
          failed('which branch the live folder follows', prod.error);
          return out;
        }
        if (prod !== 'none') target = prod;
      }
      const behind = await git(['rev-list', '--count', `HEAD..${target}`], t.dir);
      const n = Number(behind.text);
      // A failed count is not "up to date": that is the very state this exists to catch.
      if (behind.code !== 0 || !Number.isFinite(n) || behind.text === '') {
        failed(`how far behind ${target} it is`, behind.text);
        return out;
      }
      if (n === 0) return out;
      if (isOwn) {
        out.push({
          kind: 'live-behind',
          dir: t.dir,
          fixable: false,
          reason: `The folder Senka runs from is ${n} commit${n === 1 ? '' : 's'} behind ${target}. Senka moves it after every merge into ${target}; a restart picks the code up.`,
          command: `git -C ${q(t.dir)} checkout --detach ${target}`,
        });
        return out;
      }
      const dirty = await git(['status', '--porcelain', '--untracked-files=no'], t.dir);
      const why =
        dirty.code !== 0
          ? `git did not answer there: ${dirty.text}`
          : dirty.text !== ''
            ? 'it has uncommitted changes, so Repair will not move it'
            : busy(t.dir)
              ? 'a session is running a turn in it right now'
              : null;
      out.push({
        kind: 'stale-checkout',
        dir: t.dir,
        fixable: why === null,
        reason:
          `The main folder ${t.dir} is ${n} commit${n === 1 ? '' : 's'} behind ${integration}; checks run there test old code.` +
          (why === null ? '' : ` Not moved: ${why}.`),
        command: why === null ? null : `git -C ${q(t.dir)} checkout --detach ${integration}`,
      });
      return out;
    }

    // A worktree on a branch of its own, clean, with no commits the
    // integration branch lacks: probably finished with. Reported only.
    if (!isMain && !isOwn && t.branch !== null && t.branch !== integration && !busy(t.dir)) {
      const [st, ahead] = await Promise.all([
        git(['status', '--porcelain'], t.dir),
        git(['rev-list', '--count', `${integration}..HEAD`], t.dir),
      ]);
      if (st.code !== 0 || ahead.code !== 0) {
        failed('whether it is finished with', st.code !== 0 ? st.text : ahead.text);
      } else if (st.text === '' && Number(ahead.text) === 0) {
        out.push({
          kind: 'leftover-worktree',
          dir: t.dir,
          fixable: false,
          reason: `${t.dir} (${t.branch}) has no changes and nothing that is not already in ${integration}. It may be finished with, or a session may have just created it.`,
          command: `git worktree remove ${q(t.dir)}`,
        });
      }
    }
    return out;
  });
  for (const list of checked) findings.push(...list);
  return {
    repo: main.dir,
    integration,
    findings,
    // Without the integration branch nothing can be called behind or finished
    // with: said, so the button cannot read the skipped checks as all clear.
    error: integration === null ? `could not tell the integration branch of ${main.dir}, so folders were not compared with it` : null,
  };
}

export type RotOutcome =
  | { readonly finding: RotFinding; readonly result: 'fixed'; readonly detail: string }
  | { readonly finding: RotFinding; readonly result: 'refused'; readonly detail: string }
  | { readonly finding: RotFinding; readonly result: 'reported' };

/**
 * Applies the two fixes to the findings of one scan. Every refusal says why;
 * nothing is deleted and nothing with changes in it is moved (followDetached
 * checks again at the moment of the move, so a change made since the scan
 * still stops it).
 */
export async function fixWorkspaceRot(
  scan: RotScan,
  follow: (dir: string, target: string) => Promise<Follow> = (d, t) => followInOrder(d, t),
  /**
   * How a missing session folder is fixed. `ready` is asked BEFORE anything
   * changes (a turn running says why not); `write` records the session's move
   * into the destination (the daemon's `moved` record). Absent, the finding is
   * refused, never half-fixed.
   */
  record?: { readonly ready: () => string | null; readonly write: (dest: Rehome) => Promise<void> },
): Promise<readonly RotOutcome[]> {
  const out: RotOutcome[] = [];
  let pruned: { code: number; text: string } | null = null;
  const prune = async () => (pruned ??= await git(['worktree', 'prune', '-v'], scan.repo as string));
  for (const f of scan.findings) {
    if (!f.fixable) {
      out.push({ finding: f, result: 'reported' });
      continue;
    }
    if (f.kind === 'session-folder-missing' && f.rehome !== undefined && scan.repo !== null) {
      const dest = f.rehome;
      if (record === undefined) {
        out.push({ finding: f, result: 'refused', detail: 'nothing to record the move with' });
        continue;
      }
      const notNow = record.ready();
      if (notNow !== null) {
        out.push({ finding: f, result: 'refused', detail: notNow });
        continue;
      }
      if (dest.how === 'recreate') {
        // The deleted folder is usually still registered, holding the branch:
        // git refuses to check it out twice until the entry is pruned.
        await prune();
        const added = await git(['worktree', 'add', dest.dir, dest.branch as string], scan.repo);
        if (added.code !== 0) {
          out.push({ finding: f, result: 'refused', detail: `git worktree add failed: ${added.text}` });
          continue;
        }
      }
      try {
        await record.write(dest);
      } catch (e) {
        const why = String(e instanceof Error ? e.message : e);
        // The folder is back at the path the session's last move already
        // names, so the session can work there even without a new record:
        // what happened is said as done, with what did not.
        out.push(
          dest.how === 'recreate'
            ? { finding: f, result: 'fixed', detail: `worktree added again at ${dest.dir}; the move could not be recorded (${why})` }
            : { finding: f, result: 'refused', detail: why },
        );
        continue;
      }
      const deps = dest.how === 'recreate' ? '; dependencies are not installed in it yet' : '';
      out.push({ finding: f, result: 'fixed', detail: `session moved to ${dest.dir}${deps}` });
      continue;
    }
    if (f.kind === 'stale-checkout' && scan.integration !== null) {
      const r = await follow(f.dir, scan.integration);
      if (r.moved) {
        const deps = r.reinstall ? '; package.json changed, so run npm install there before the next check' : '';
        out.push({ finding: f, result: 'fixed', detail: `moved ${r.from.slice(0, 7)} -> ${r.to.slice(0, 7)}${deps}` });
      }
      else if (r.current) out.push({ finding: f, result: 'fixed', detail: `already at ${r.at.slice(0, 7)}` });
      else out.push({ finding: f, result: 'refused', detail: r.why });
      continue;
    }
    if (f.kind === 'missing-worktree' && scan.repo !== null) {
      // One prune covers every missing entry.
      const p = await prune();
      out.push(
        p.code === 0
          ? { finding: f, result: 'fixed', detail: 'entry pruned' }
          : { finding: f, result: 'refused', detail: `git worktree prune failed: ${p.text}` },
      );
      continue;
    }
    out.push({ finding: f, result: 'refused', detail: 'nothing to fix it with' });
  }
  return out;
}
