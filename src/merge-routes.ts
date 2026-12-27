/**
 * The merge and ship-it routes: `/api/session/:id/merge`, `/api/merge-jobs/:id`
 * (`/retry`, `/dismiss`, GET), `/api/session/:id/ship-it` and
 * `/api/session/:id/ship-it/waiting`.
 *
 * Moved out of daemon.ts on 2026-10-02 unchanged (pattern: profile-routes.ts).
 * The daemon's own merge machinery -- which queue a repository uses, the
 * declared target, the live-folder guard, the in-process merge queue, the ship
 * plan -- stays in the daemon and is handed in; these routes only decide what
 * to answer.
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import { existsSync } from 'node:fs';
import { basename } from 'node:path';
import { findShipApproval, resolveShipApproval, shipDeletionPlan, submitShipIt as submitToJobq, type JobqConfig, type ShipDestructiveApproval } from './jobq.ts';
import type { MergeJob, MergeQueue } from './merge-jobs.ts';
import { replacedBy } from './merge-progress.ts';
import { isAncestor, landedAsCopy } from './merge-resolve.ts';
import { truthSays, type MergeTruth } from './session-merge.ts';
import { currentBranch, git, lastMerge, repoIdentity, restoreShipRefs, worktreeOn, type WaitingMerge } from './worktree.ts';
import { lostFolder, lostFolderSays } from './session-folder.ts';
import { markShipOrigin, sessionShipBranches, shipSessionTitles } from './ship-origin.ts';
import { sessionFolderFacts, sessionShipPlan } from './session-ship.ts';
import type { MergeWaitingRow } from './merge-waiting.ts';

/** A local branch of that folder's repository -- never created on the way. A git failure is its own answer, not "no". */
async function branchExists(dir: string, name: string): Promise<'yes' | 'no' | 'error'> {
  const r = await git(['rev-parse', '--verify', '--quiet', `refs/heads/${name}`], dir).catch(() => null);
  if (r === null) return 'error';
  // --quiet: exit 1 with no output is "no such ref"; anything else is git failing.
  return r.code === 0 ? 'yes' : r.code === 1 ? 'no' : 'error';
}
import type { SessionSnapshot, Store } from './state.ts';

type ShipPlan =
  | {
      readonly ok: true;
      readonly integration: string;
      readonly production: string;
      readonly waiting: readonly WaitingMerge[];
      readonly aheadCount: number;
      readonly skippedMerges: number;
      /** integration IS production: ship it pushes it to GitHub (shipSingleBranch). */
      readonly single?: true;
      /** single, GitHub holds it all, but the site is not confirmed on it: why (a ship rebuilds without pushing). */
      readonly redeploy?: string;
    }
  | { readonly ok: false; readonly error: string };

type Chosen = { readonly ok: true; readonly branches: readonly string[] } | { readonly ok: false; readonly error: string };

/**
 * The queue of one of the OTHER repositories this session's task works in
 * (`snap.repos[index]`, the worktree a transfer made), or why it has none.
 *
 * Measured 2026-10-27: a task whose Stvorio branch waited for ship it showed an
 * empty sheet, because the sheet only read the session's own repository. Only
 * a repository with its own production chain uses it. One without it uses
 * the same merge-into-main path as a session opened in that repository;
 * otherwise a multi-repository task could merge its work but never offer it.
 * `movedTo` is dropped -- it is the session's OWN worktree and would make the
 * lookup answer for the wrong repository.
 */
async function otherRepoQueue(
  d: MergeRouteDeps,
  snap: SessionSnapshot,
  index: number,
): Promise<
  | { readonly ok: true; readonly queue: JobqConfig | null; readonly root: string; readonly snap: SessionSnapshot }
  | { readonly ok: false; readonly error: string }
> {
  const r = snap.repos[index];
  if (r === undefined) return { ok: false, error: 'that repository is not part of this session' };
  const { movedTo: _own, ...rest } = snap;
  const target = { ...rest, workDir: r.dir, repos: [] };
  const q = await d.queueFor(target).then(
    (queue) => ({ queue }),
    (e: unknown) => ({ error: `git did not answer: ${String(e)}` }),
  );
  if ('error' in q) return { ok: false, error: q.error };
  if (q.queue !== null) return { ok: true, queue: q.queue, root: q.queue.repoDir, snap: target };
  if (!d.hasMq) return { ok: false, error: `${r.repo} has no production path on this machine` };
  const root = await d.repoRootOf(target).catch(() => null);
  if (root === null) return { ok: false, error: `${r.repo} is not a readable git repository` };
  return { ok: true, queue: null, root, snap: target };
}

export interface MergeRouteDeps {
  readonly store: Store;
  readonly merges: MergeQueue;
  /** This session's repository queue (scripts/jobq.ps1), or null when it keeps none. */
  readonly queueFor: (snap: SessionSnapshot) => Promise<JobqConfig | null>;
  /** Hands a ship-it to the repository's queue; absent, jobq.ts submitShipIt (PowerShell, so a Linux test passes its own). */
  readonly submitShipIt?: typeof submitToJobq;
  /** Follow a ship-it job the repository's own queue runs to its end and tell the session (TODO -409). */
  readonly watchShipJob?: (sessionId: string, queue: JobqConfig, jobId: string, branches: readonly string[]) => void;
  /** The integration branch this repository DECLARES, or why there is none. */
  readonly declaredTarget: (where: string) => Promise<{ readonly target: string } | { readonly error: string }>;
  /** Whether this machine has mq.ps1 configured for repositories without a queue. */
  readonly hasMq: boolean;
  /** Refuses a merge into the folder the live daemon runs from; null when fine. */
  readonly liveGuard: (into: string | null, target: string) => string | null;
  readonly enqueueMerge: (sessionId: string, title: string, where: string, branch: string, target: string) => Promise<MergeJob | { error: string }>;
  readonly shipPlan: (repoDir: string) => Promise<ShipPlan>;
  readonly mergeWaiting: (repoDir: string, integration: string, production: string) => Promise<readonly MergeWaitingRow[]>;
  readonly chooseShipBranches: (asked: unknown, waiting: readonly WaitingMerge[], integration: string) => Chosen;
  /** The main checkout of the session's repository, or null when it is in none. */
  readonly repoRootOf: (snap: SessionSnapshot) => Promise<string | null>;
  /**
   * Ship it in a repository with no queue of its own: each ticked branch is
   * promoted through Senka's queue into the production branch, which is
   * pushed once it lands (the job's after-step).
   */
  readonly shipThroughMerges: (
    sessionId: string,
    snap: SessionSnapshot,
    root: string,
    branches: readonly string[],
    plan: Extract<ShipPlan, { ok: true }>,
    only?: boolean,
    packageBranches?: readonly string[],
  ) => Promise<
    | { readonly ok: true; readonly jobIds: readonly string[] }
    | { readonly ok: false; readonly error: string }
    | { readonly ok: false; readonly needsShipPackage: true; readonly packagePlan: { readonly selected: string; readonly branches: readonly string[] }; readonly error: string }
  >;
  /** "Ship only this": the ref with one waiting branch's own commits on production (daemon shipOnlyRef). */
  readonly shipOnlyRef: (
    root: string,
    branches: readonly string[],
    plan: { readonly production: string; readonly waiting: readonly WaitingMerge[] },
    packageBranches?: readonly string[],
  ) => Promise<
    | { readonly ok: true; readonly asTicked: boolean; readonly ref: { readonly name: string; readonly at: string } }
    | { readonly ok: false; readonly error: string }
    | { readonly ok: false; readonly needsShipPackage: true; readonly packagePlan: { readonly selected: string; readonly branches: readonly string[] }; readonly error: string }
  >;
  /** Ship it where one branch is both: push it to GitHub, then build and check the sites. */
  readonly shipSingleBranch: (sessionId: string, root: string, branch: string, redeployOnly: boolean) => Promise<{ readonly ok: true; readonly said: string } | { readonly ok: false; readonly error: string }>;
  /** The refusal for a repository with no production path. */
  readonly noShipPath: string;
  /** git's answer about a stopped job's branch, measured now (session-merge.ts). */
  readonly measureJob: (job: MergeJob) => Promise<MergeTruth>;
  /** The same for a branch read from a folder. */
  readonly measureBranch: (where: string, branch: string, target: string) => Promise<MergeTruth>;
  /**
   * Corrects the session's stored merge ending when nothing backs it any
   * more; answers the sentence written, or null when nothing was corrected.
   */
  readonly settleSession: (sessionId: string) => Promise<string | null>;
  readonly body: (req: IncomingMessage) => Promise<Record<string, unknown>>;
  readonly json: (res: ServerResponse, status: number, value: unknown) => undefined;
}

/** Answers the request when it is a merge or ship-it route; false leaves it to the caller. */
export async function mergeRoute(path: string, req: IncomingMessage, res: ServerResponse, d: MergeRouteDeps): Promise<boolean> {
  /**
   * Merge this session's branch, without anyone typing its name.
   *
   * The branch is READ FROM THE SESSION'S OWN FOLDER rather than taken from
   * the request, and that is the whole point of the button: the owner should
   * not have to know or retype which branch a session has been working on.
   * A branch name arriving in a request body is also a branch that anything
   * able to reach this route could name.
   *
   * Queued, never performed here. `jobq` serialises merges behind one lock
   * and proves the outcome with `--is-ancestor`; a second path doing its own
   * merge is how two sessions come to merge at the same moment.
   */
  if (path.startsWith('/api/session/') && path.endsWith('/merge') && req.method === 'POST') {
    const id = path.split('/')[3] ?? '';
    const snap = id === '' ? null : await d.store.load(id).catch(() => null);
    if (snap === null) {
      d.json(res, 404, { ok: false, error: 'unknown session' });
      return true;
    }

    /**
     * The folder the WORK is in, which is not always the session's own.
     *
     * A model following the owner's rules makes a worktree for a substantial
     * task and works there, leaving the session pointing at the checkout it
     * was created in. Measured 2026-09-23: a session on Senka's main checkout
     * offered to merge `main` while its work sat committed on
     * `feat/compact-work` in a sibling folder.
     *
     * The move is recorded when the model makes the worktree, so this reads a
     * fact rather than searching for one -- that machine has fifteen
     * worktrees and picking by name or timestamp would be a lottery.
     */
    // Its folder deleted since the move: said, never run (`spawn git ENOENT`),
    // and never merged from the shared checkout instead -- that would merge
    // whatever branch someone else has there.
    const lost = lostFolder(snap);
    if (lost !== null) {
      d.json(res, 200, { ok: false, error: lostFolderSays(lost) });
      return true;
    }
    const where = snap.movedTo?.dir ?? snap.workDir;
    const branch = await currentBranch(where).catch(() => null);
    if (branch === null || branch === '') {
      d.json(res, 200, { ok: false, error: 'that folder is not on a git branch' });
      return true;
    }

    /**
     * Where finished work goes in THIS repository, read rather than assumed.
     *
     * Measured 2026-09-23: Senka's repository has no `development` -- `main`
     * is both its integration and its production branch -- while Stvorio has
     * both. A message saying "merged into development" was false in one of
     * the two repositories the owner uses daily.
     */
    // Only a target the repository DECLARES (see declaredTarget): the old
    // fallbacks -- the branch checked out now, or 'development' -- merged a
    // branch into itself or into a branch nobody uses.
    const declared = await d.declaredTarget(where);
    if ('error' in declared) {
      d.json(res, 200, { ok: false, branch, error: declared.error });
      return true;
    }
    const target = declared.target;
    /**
     * An integration branch cannot be merged into itself -- and WHY it is on
     * one decides what to say about it.
     *
     * The usual reason is the good one: this session merged its own branch a
     * moment ago, which is what left the folder here. Measured 2026-09-23 on
     * the owner's machine -- a merge landed at 08:45:25, he pressed the
     * button shortly after, and was told there was nothing to merge from. It
     * read as the button failing; the work was already in.
     *
     * So the last merge is named where git can name it. "Nothing to merge
     * because you never merged" and "nothing to merge because it just landed"
     * are opposite situations and must not share a sentence.
     */
    if (branch === target) {
      const last = await lastMerge(where).catch(() => null);
      if (last !== null) {
        d.json(res, 200, {
          ok: false,
          branch,
          // `merged` tells the panel this is finished work rather than a
          // refusal, so it can say so in its own words and its own colour.
          merged: { branch: last.branch, at: last.at, into: branch },
          error: `${last.branch} is already merged into ${branch} — there is nothing left to merge`,
        });
        return true;
      }
      d.json(res, 200, {
        ok: false,
        error: `this session is on ${branch} itself, so there is nothing to merge from`,
      });
      return true;
    }

    /**
     * THIS repository's merge path: its own queue when it keeps one,
     * otherwise the owner's machine-wide `mq.ps1`, run in the folder that
     * holds the integration branch (mq merges into what is checked out
     * where it runs). No repository is named here -- until 2026-09-25 every
     * merge went to Stvorio's queue, whatever folder the session was in.
     */
    /*
     * One orchestrator per merge. Until 2026-10-02 a repository with its own
     * jobq.ps1 (Stvorio) got the button's merges in THAT queue -- drained by a
     * model-driven worker -- while auto-merge put the same branch in this
     * daemon's queue. Measured that day: both took the orchestrator's lock
     * from the same folder (the lock's owner IS the folder), and the worker
     * wrecked the daemon's attempt mid-proof. Every merge from Senka now goes
     * through the daemon's queue, which runs the repository's orchestrator
     * itself (request, then merge); jobq is left to ship-it and to sessions
     * outside Senka.
     */
    if (!d.hasMq) {
      d.json(res, 200, { ok: false, branch, target, error: 'this repository has no merge queue, and this machine has no mq.ps1 configured' });
      return true;
    }
    const into = await worktreeOn(where, target).catch((e: unknown) => ({ gitError: String(e) }));
    if (into !== null && typeof into === 'object') {
      d.json(res, 200, { ok: false, branch, target, error: `git did not answer: ${into.gitError}` });
      return true;
    }
    const guard = d.liveGuard(into, target);
    if (guard !== null) {
      d.json(res, 200, { ok: false, branch, target, error: guard });
      return true;
    }
    /**
     * Nothing to merge is an ANSWER, not a queued job that quietly ends --
     * and it corrects the session's merge status on the way.
     *
     * Measured 2026-10-12: the Copilot session's folder was on a branch
     * already in development while its rail said "merge needs you"; Merge
     * found nothing to do and the stale status stayed. Only `landed` stops
     * here. `gone` cannot be (the branch was just read from the folder);
     * `open` is work to merge; `unknown` goes to the queue, which measures
     * again before it does anything. After the refusals above, so a folder
     * the live daemon runs from is still refused as that.
     */
    const truth = await d.measureBranch(where, branch, target);
    if (truth.kind === 'landed') {
      const settled = await d.settleSession(id);
      d.json(res, 200, {
        ok: false,
        branch,
        target,
        merged: { branch, into: target, at: null, how: truth.how },
        ...(settled !== null ? { settled } : {}),
        error: truthSays({ branch, target }, truth),
      });
      return true;
    }
    /**
     * Queued, not performed here. Until 2026-09-27 this ran mq.ps1 inside the
     * request -- up to five minutes with the button disabled and no list --
     * and a conflict ended it with instructions for the owner. The job lands
     * through mq.ps1 with the target named (merge-jobs.ts / mergeDeps.land),
     * resolves a conflict on a copy of the branch, and reports every step to
     * the side list. The answer is the job, at once.
     */
    const job = await d.enqueueMerge(id, snap.title ?? branch, where, branch, target);
    if ('error' in job) {
      d.json(res, 200, { ok: false, branch, target, error: job.error });
      return true;
    }
    d.json(res, 200, { ok: true, branch, target, jobId: job.id, state: job.state, words: job.words, queued: true });
    return true;
  }

  /**
   * Merge the branch a FOLDER is on, for callers that are not Senka sessions:
   * Claude Code sessions (`jobq.ps1 submit`, the stop hook's one move) and
   * scripts. 2026-10-06: three merge paths ran at once on one machine (Senka's
   * button, the jobq worker, sessions calling mq.ps1 themselves), each with its
   * own full proof -- 99% CPU, merges taking hours, and the jobq worker telling
   * the owner "fix the branch" for a red merge Senka could have fixed. One
   * queue: everything lands through this daemon's merge jobs.
   *
   * As with the session button, the branch is READ FROM THE FOLDER, never taken
   * from the request; the body only says which folder. The folder must be a
   * worktree of a repository with a declared integration branch.
   */
  if (path === '/api/merge/folder' && req.method === 'POST') {
    const b = await d.body(req).catch(() => ({}) as Record<string, unknown>);
    const dir = typeof b['dir'] === 'string' ? (b['dir'] as string) : '';
    const title = typeof b['title'] === 'string' ? (b['title'] as string).slice(0, 120) : '';
    if (dir === '' || !existsSync(dir)) {
      d.json(res, 400, { ok: false, error: 'dir must name an existing folder' });
      return true;
    }
    const branch = await currentBranch(dir).catch(() => null);
    if (branch === null || branch === '') {
      d.json(res, 200, { ok: false, error: 'that folder is not on a git branch' });
      return true;
    }
    const declared = await d.declaredTarget(dir);
    if ('error' in declared) {
      d.json(res, 200, { ok: false, branch, error: declared.error });
      return true;
    }
    // A caller may name the target: the integration branch (the default), or the
    // production branch for a `ship it` promotion -- so that one goes through this
    // queue and this panel too (one door, 2026-10-07). Nothing else: a typo must
    // not create a branch, and a merge into some other branch is not this queue's.
    let target = declared.target;
    const asked = typeof b['target'] === 'string' ? (b['target'] as string).trim() : '';
    if (asked !== '' && asked !== target) {
      const exists = ['main', 'master'].includes(asked) ? await branchExists(dir, asked) : 'no';
      if (exists === 'error') {
        d.json(res, 200, { ok: false, branch, error: `git did not answer whether ${asked} exists` });
        return true;
      }
      if (exists === 'no') {
        d.json(res, 200, { ok: false, branch, error: `target ${asked} is neither ${target} nor this repository's main/master` });
        return true;
      }
      target = asked;
    }
    if (branch === target) {
      d.json(res, 200, { ok: false, branch, target, error: `that folder is on ${target} itself, so there is nothing to merge from` });
      return true;
    }
    if (!d.hasMq) {
      d.json(res, 200, { ok: false, branch, target, error: 'this machine has no mq.ps1 configured' });
      return true;
    }
    const into = await worktreeOn(dir, target).catch((e: unknown) => ({ gitError: String(e) }));
    if (into !== null && typeof into === 'object') {
      d.json(res, 200, { ok: false, branch, target, error: `git did not answer: ${into.gitError}` });
      return true;
    }
    const guard = d.liveGuard(into, target);
    if (guard !== null) {
      d.json(res, 200, { ok: false, branch, target, error: guard });
      return true;
    }
    const job = await d.enqueueMerge('external', title || branch, dir, branch, target);
    if ('error' in job) {
      d.json(res, 200, { ok: false, branch, target, error: job.error });
      return true;
    }
    // The queue keeps one job per branch: a merge of this branch into ANOTHER
    // target already waiting comes back here. Said, never answered as this
    // target -- a ship-it promotion to main must not vanish into a development
    // job and be reported as queued for main (silent-failure review 2026-10-07).
    if (job.target !== target) {
      d.json(res, 200, {
        ok: false, branch, target: job.target, jobId: job.id,
        error: `${branch} is already in the queue into ${job.target} (job ${job.id}); merge into ${target} after it lands`,
      });
      return true;
    }
    d.json(res, 200, { ok: true, branch, target: job.target, jobId: job.id, state: job.state, words: job.words, queued: true });
    return true;
  }

  /**
   * "Try again" on a job that stopped: the same branch into the same target,
   * as a new job that follows the branch as it is now. Only a finished job
   * that did not land can be retried; a running one is already trying.
   */
  if (path.startsWith('/api/merge-jobs/') && path.endsWith('/retry') && req.method === 'POST') {
    const job = d.merges.get(path.slice('/api/merge-jobs/'.length, -'/retry'.length));
    if (job === undefined) {
      d.json(res, 404, { ok: false, error: 'unknown merge job' });
      return true;
    }
    if (job.state !== 'needs-owner' && job.state !== 'failed') {
      d.json(res, 200, { ok: false, error: `that merge is ${job.words}; there is nothing to retry` });
      return true;
    }
    // The session redid this work under another branch and that one landed:
    // "try again" would merge the replaced code a second time (2026-10-12).
    // Only an explicit ?force=1 ("try anyway") goes ahead.
    const replaced = replacedBy(d.merges.list(), job);
    const force = new URL(req.url ?? '', 'http://senka').searchParams.get('force') === '1';
    if (replaced !== undefined && !force) {
      const settled = await d.settleSession(job.sessionId);
      d.json(res, 200, {
        ok: false,
        replacedBy: replaced.branch,
        ...(settled !== null ? { settled } : {}),
        error: `${job.branch} was redone as ${replaced.branch}, which already landed in ${job.target}; trying again would merge the old code again -- dismiss it, or use "try anyway" if it holds work ${replaced.branch} does not`,
      });
      return true;
    }
    /**
     * Measured in git before anything is queued, and each case said as
     * itself: a branch already in the target (any route, or the same commit),
     * a branch deleted since, and a git that could not answer are three
     * different situations (2026-10-12). Only the first two stop here --
     * neither has anything to merge, force or not; an unanswered git goes to
     * the queue, which measures again.
     */
    const truth = await d.measureJob(job);
    if (truth.kind === 'landed' || truth.kind === 'gone') {
      const settled = await d.settleSession(job.sessionId);
      d.json(res, 200, {
        ok: false,
        truth: truth.kind,
        ...(truth.kind === 'landed' ? { merged: { branch: job.branch, into: job.target, at: null, how: truth.how } } : {}),
        ...(settled !== null ? { settled } : {}),
        error: truthSays(job, truth),
      });
      return true;
    }
    const where = existsSync(job.where) ? job.where : job.root;
    const again = await d.enqueueMerge(job.sessionId, job.title, where, job.branch, job.target);
    if ('error' in again) {
      d.json(res, 200, { ok: false, error: again.error });
      return true;
    }
    d.json(res, 200, { ok: true, jobId: again.id, state: again.state, words: again.words });
    return true;
  }

  /**
   * Take a finished merge off the list (the row's ✕, and "Clear all" once per
   * row). Nothing in git changes and the job's record stays on disk; a merge
   * still running is refused.
   */
  if (path.startsWith('/api/merge-jobs/') && path.endsWith('/dismiss') && req.method === 'POST') {
    const r = await d.merges.dismiss(path.slice('/api/merge-jobs/'.length, -'/dismiss'.length));
    if (r.ok) d.json(res, 200, r);
    else d.json(res, r.error === 'unknown merge job' ? 404 : r.busy === true ? 409 : 500, r);
    return true;
  }

  /** One merge job, for whoever wants to follow it to the end. */
  if (path.startsWith('/api/merge-jobs/') && req.method === 'GET') {
    const job = d.merges.get(path.slice('/api/merge-jobs/'.length));
    if (job === undefined) d.json(res, 404, { error: 'unknown merge job' });
    else d.json(res, 200, job);
    return true;
  }

  /**
   * Ship it: the production chain, asked for by the owner pressing a button.
   *
   * NOT a tool, and not in any toolset -- `toolset.ts` never names it, and a
   * test pins that. Production authorised by a model that read a conversation
   * is the exact failure `jobq.ps1`'s own `-ShipItPhrase` guard was written
   * against, and that reasoning is untouched by this route: a button the
   * owner presses is the person speaking, not a model inferring.
   *
   * The panel asks for a confirmation first, naming what the chain does.
   * Deleting data is not part of that chain and does not become part of it by
   * pressing a button.
   */
  if (path.startsWith('/api/session/') && path.endsWith('/ship-it') && req.method === 'POST') {
    const id = path.split('/')[3] ?? '';
    const snap = id === '' ? null : await d.store.load(id).catch(() => null);
    if (snap === null) {
      d.json(res, 404, { ok: false, error: 'unknown session' });
      return true;
    }
    // Every refusal also goes to the daemon log: on 2026-10-30 refused ships left
    // no trace anywhere but one red line in the session the owner did not read.
    const refuse = (error: string) => {
      console.error(`ship it: session ${id.slice(0, 8)} NOT shipped -- ${error}`);
      d.json(res, 200, { ok: false, error });
    };

    /**
     * Ship it publishes THIS session's repository through its own queue, or
     * through Senka's merge-to-production path when it keeps no queue.
     *
     * `repo` (an index into snap.repos) ships a section of another repository
     * of this task through THAT repository's path (otherRepoQueue), never
     * through the primary repository's queue.
     */
    const b = await d.body(req);
    let found: { q: JobqConfig | null } | { gitError: string };
    let shipRoot: string | null = null;
    let shipSnap = snap;
    if (b['repo'] !== undefined) {
      const other = Number.isInteger(b['repo']) ? await otherRepoQueue(d, snap, b['repo'] as number) : null;
      if (other === null || !other.ok) {
        refuse(other?.error ?? 'repo must be the index of one of this session\'s repositories');
        return true;
      }
      found = { q: other.queue };
      shipRoot = other.root;
      shipSnap = other.snap;
    } else found = await d.queueFor(snap).then((q) => ({ q }), (e: unknown) => ({ gitError: String(e) }));
    if ('gitError' in found) {
      refuse(`git did not answer: ${found.gitError}`);
      return true;
    }
    const queue = found.q;
    if (queue === null) {
      if (!d.hasMq) {
        // refuse() spelled out: pills/branch-truth tests pin the answer below word for word.
        console.error(`ship it: session ${id.slice(0, 8)} NOT shipped -- ${d.noShipPath}`);
        d.json(res, 200, { ok: false, error: d.noShipPath });
        return true;
      }
      // No queue of its own: the ticked branches go through Senka's own
      // queue into the production branch, which is then pushed.
      const root = shipRoot ?? await d.repoRootOf(snap);
      if (root === null) {
        refuse('this session is not in a git repository');
        return true;
      }
      const plan = await d.shipPlan(root);
      if (!plan.ok) {
        refuse(plan.error);
        return true;
      }
      // One branch: nothing to pick between -- all of it goes to GitHub, or none.
      if (plan.single === true) {
        if (plan.aheadCount === 0 && plan.redeploy === undefined) {
          refuse(`nothing is waiting: GitHub already holds ${plan.integration} and no site is left unconfirmed on it -- nothing was shipped`);
          return true;
        }
        // Nothing ahead of GitHub but the site unconfirmed: build and check again, no push.
        const r = await d.shipSingleBranch(id, root, plan.integration, plan.aheadCount === 0);
        if (r.ok) d.json(res, 200, { ok: true, said: r.said, jobIds: [], branches: plan.waiting.map((w) => w.branch) });
        else refuse(r.error);
        return true;
      }
      const only = b['only'] === true;
      // "Only this": one branch, shipped as its own commits, so what it
      // carries is NOT promoted and the ancestor-drag refusal does not apply.
      const chosen = only
        ? d.chooseShipBranches(b['branches'], plan.waiting.map((w) => ({ ...w, carries: [] })), plan.integration)
        : d.chooseShipBranches(b['branches'], plan.waiting, plan.integration);
      if (!chosen.ok || (only && chosen.branches.length !== 1)) {
        refuse(chosen.ok ? 'ship only this takes exactly one branch -- nothing was shipped' : chosen.error);
        return true;
      }
      const names = only ? {} : await restoreShipRefs(root, plan.waiting.filter((w) => chosen.branches.includes(w.branch)));
      if ('error' in names) {
        refuse(String(names.error));
        return true;
      }
      const packageBranches = Array.isArray(b['packageBranches']) && b['packageBranches'].every((x) => typeof x === 'string')
        ? b['packageBranches'] as string[]
        : undefined;
      const r = await d.shipThroughMerges(id, shipSnap, root, chosen.branches, plan, only, packageBranches);
      if (r.ok) d.json(res, 200, { ok: true, jobId: r.jobIds.join(', '), jobIds: r.jobIds, branches: chosen.branches });
      else if ('needsShipPackage' in r) d.json(res, 200, r);
      else refuse(r.error);
      return true;
    }

    /**
     * Only what the owner ticked, and only if it is still waiting.
     *
     * The waiting list is RECOMPUTED here rather than trusted from the
     * panel: the sheet may have been open for minutes, and a branch promoted
     * in between -- or a name nobody offered -- must not reach the queue.
     * Any bad name refuses the whole request; nothing is submitted.
     */
    const plan = await d.shipPlan(queue.repoDir);
    if (!plan.ok) {
      refuse(plan.error);
      return true;
    }
    if (plan.single === true) {
      refuse(`${plan.integration} is both the integration and the production branch, and this repository's own queue has no chain for that -- nothing was shipped`);
      return true;
    }
    const only = b['only'] === true;
    // "Only this" here too: the same ship/only- copy, handed to THIS repository's
    // queue as the one branch to promote -- its gate still checks every commit.
    const chosen = only
      ? d.chooseShipBranches(b['branches'], plan.waiting.map((w) => ({ ...w, carries: [] })), plan.integration)
      : d.chooseShipBranches(b['branches'], plan.waiting, plan.integration);
    if (!chosen.ok || (only && chosen.branches.length !== 1)) {
      refuse(chosen.ok ? 'ship only this takes exactly one branch -- nothing was shipped' : chosen.error);
      return true;
    }
    let shipBranches = chosen.branches;
    let selected: readonly { readonly branch: string; readonly tip: string }[] = plan.waiting.filter((w) => chosen.branches.includes(w.branch));
    if (only) {
      const packageBranches = Array.isArray(b['packageBranches']) && b['packageBranches'].every((x) => typeof x === 'string')
        ? b['packageBranches'] as string[]
        : undefined;
      const made = await d.shipOnlyRef(queue.repoDir, chosen.branches, plan, packageBranches);
      if (!made.ok) {
        if ('needsShipPackage' in made) d.json(res, 200, made);
        else refuse(made.error);
        return true;
      }
      // No heal path here: shipping it as ticked would carry the other work after all.
      if (made.asTicked) {
        refuse(`${chosen.branches[0]}'s own commits do not apply on ${plan.production} without the other work it carries -- nothing was shipped`);
        return true;
      }
      shipBranches = [made.ref.name];
      selected = [{ branch: made.ref.name, tip: made.ref.at }];
    } else {
      // A ticked branch whose name is gone (a merged resolved copy) gets it back
      // at the commit that was merged; jobq.ps1 otherwise blocks the WHOLE job.
      const names = await restoreShipRefs(queue.repoDir, selected);
      if ('error' in names) {
        refuse(names.error);
        return true;
      }
    }
    let deletions;
    try {
      deletions = await shipDeletionPlan(queue, plan.production, selected, plan.integration);
    } catch (e) {
      refuse(`could not inspect production deletions: ${String(e)} -- nothing was shipped`);
      return true;
    }

    let approval: ShipDestructiveApproval | undefined;
    if (deletions.items.length > 0) {
      if (b['destructiveApproval'] === undefined) {
        try {
          approval = await findShipApproval(queue, deletions);
        } catch (e) {
          refuse(`could not read prior production deletion approval: ${String(e)} -- nothing was shipped`);
          return true;
        }
      }
      if (approval === undefined) {
        const verdict = resolveShipApproval(deletions, b['destructiveApproval']);
        if (!verdict.ok) {
          const error = verdict.stale
            ? 'The deletion list changed; review the fresh list before continuing.'
            : verdict.missingRequired.length > 0
              ? `Required deletions are not approved: ${verdict.missingRequired.map((x) => x.path).join(', ')}`
              : undefined;
          d.json(res, 200, {
            ok: false,
            needsDestructiveApproval: true,
            deletionPlan: deletions,
            ...(error === undefined ? {} : { error }),
          });
          return true;
        }
        approval = verdict.approval;
      }
    }

    const submitShipIt = d.submitShipIt ?? submitToJobq;
    const r = await submitShipIt(queue, shipBranches, 60_000, approval);
    if (r.ok) d.watchShipJob?.(id, queue, r.jobId, shipBranches);
    if (r.ok) d.json(res, 200, { ok: true, jobId: r.jobId, branches: shipBranches });
    else refuse(r.output);
    return true;
  }

  /**
   * What ship it could publish from this session's repository, for the sheet
   * the owner ticks from. Guarded exactly like the POST: a session in another
   * repository gets the same refusal, not a list from the wrong project.
   */
  if (path.startsWith('/api/session/') && path.endsWith('/ship-it/waiting') && req.method === 'GET') {
    const id = path.split('/')[3] ?? '';
    const snap = id === '' ? null : await d.store.load(id).catch(() => null);
    if (snap === null) {
      d.json(res, 404, { ok: false, error: 'unknown session' });
      return true;
    }
    const jobs = d.merges.list();
    // `?mine=1`: the press itself, answered with this session's own rows only. Everybody else's
    // rows, their names and the unmerged work wait for "More": they made every press wait for a
    // walk over all sessions and their folders (owner, 2026-12-27).
    const mine = new URL(req.url ?? '', 'http://senka').searchParams.get('mine') === '1';
    // Shared by every repository section. If names cannot be read, ownership
    // still comes from merge facts; only the human-readable labels disappear.
    const sessionsPromise = mine ? Promise.resolve([]) : d.store.list().catch((e: unknown) => {
      console.error(`ship sheet: could not list sessions for branch names: ${String(e)}`);
      return [];
    });
    // One section per OTHER repository of this task, shipped through its own
    // queue (POST with `repo`). Its failure is that section's, never the sheet's.
    const othersPromise = Promise.all(
      snap.repos.map(async (r, index) => {
        const other = await otherRepoQueue(d, snap, index);
        if (!other.ok) return { index, repo: r.repo, ok: false as const, error: other.error };
        const p = await d.shipPlan(other.root).catch((e: unknown) => ({ ok: false as const, error: String(e) }));
        if (!p.ok) return { index, repo: r.repo, ok: false as const, error: p.error };
        const identity = await repoIdentity(other.root).catch((e: unknown) => ({ error: String(e) }));
        const repo = 'repo' in identity ? identity.repo : null;
        if (repo === null) console.error(`ship sheet: repository of ${other.root} unreadable, only its own branch is marked`);
        const checkedOut = existsSync(r.dir) ? await currentBranch(r.dir).catch(() => null) : null;
        const own = sessionShipBranches(jobs, id, r.dir, [r.branch, checkedOut], repo);
        // No repository read: no titles either, or another repository's session name could label a row.
        const titles = repo === null ? new Map<string, string>() : shipSessionTitles(jobs, await sessionsPromise, p.integration, repo);
        for (const b of own) if (!titles.has(b) && snap.title.trim() !== '') titles.set(b, snap.title.trim());
        return {
          index,
          repo: r.repo,
          ok: true as const,
          integration: p.integration,
          production: p.production,
          via: other.queue !== null ? 'queue' : 'push',
          // Original and conflict-resolved branch names recorded for this
          // session in this repository are the session's work.
          waiting: markShipOrigin(p.waiting, own, titles),
          aheadCount: p.aheadCount,
          skippedMerges: p.skippedMerges,
          ...(p.single === true ? { single: true } : {}),
          ...(p.redeploy !== undefined ? { redeploy: p.redeploy } : {}),
          // A folder that is gone holds nothing unshipped; one git cannot read is not ready.
          ...(existsSync(r.dir) ? { folder: checkedOut === null ? null : await sessionFolderFacts(r.dir, checkedOut, p.integration) } : {}),
        };
      }),
    );
    // The own repository unreadable: the other sections still answer, and a multi-repository task names it not ready.
    const failed = async ({ error }: { readonly error: string }) => {
      const repos = await othersPromise;
      const session = snap.repos.length === 0 ? {} : { session: sessionShipPlan([{ label: basename(snap.workDir), ok: false, error }, ...repos.map((r) => ({ ...r, repo: r.index, label: basename(r.repo) }))]) };
      d.json(res, 200, { ok: false, error, repos, ...session });
    };
    const found = await d.queueFor(snap).then((q) => ({ q }), (e: unknown) => ({ gitError: String(e) }));
    if ('gitError' in found) {
      await failed({ error: `git did not answer: ${found.gitError}` });
      return true;
    }
    const queue = found.q;
    let repoDir: string;
    if (queue !== null) repoDir = queue.repoDir;
    else if (!d.hasMq) {
      await failed({ error: d.noShipPath });
      return true;
    } else {
      const root = await d.repoRootOf(snap);
      if (root === null) {
        await failed({ error: 'this session is not in a git repository' });
        return true;
      }
      repoDir = root;
    }
    const planPromise = d.shipPlan(repoDir);
    // The branch names come from a valid ship plan. Start that dependent
    // measurement as soon as the plan answers, alongside session settlement.
    // Its own failure is logged and leaves the sheet without that section: the
    // ship list must not fall because of the rows beside it. A per-session
    // failure is already isolated inside (merge-waiting.ts).
    const mergeWaitingPromise = planPromise.then((p) =>
      p.ok && !mine
        ? d.mergeWaiting(repoDir, p.integration, p.production).catch((e: unknown) => {
            console.error(`merge waiting for ${repoDir}: ${String(e)}`);
            return [];
          })
        : [],
    );
    /**
     * Pressing ship it is also a look at where this session's work stands:
     * a "merge needs you" that git no longer backs is corrected here and the
     * answer says so (owner, 2026-10-12: "čak i da imam lošu informaciju, ako
     * kliknem na ship ... morao je da prepozna"). Awaited, so the rail the
     * panel re-reads after this answer is already the corrected one.
     */
    const [plan, mergeWaiting, settled, repos] = await Promise.all([planPromise, mergeWaitingPromise, d.settleSession(id), othersPromise]);
    /**
     * Each row says whether it is THIS session's work (ship-origin.ts), so the
     * sheet can show it green and ticked and the rest as offered alongside.
     * Only the session's own worktree counts as its folder; an unreadable
     * branch there just leaves the job-based answer.
     */
    const ownFolder = snap.movedTo?.dir ?? null;
    const ownBranch = ownFolder !== null && existsSync(ownFolder) ? await currentBranch(ownFolder).catch(() => null) : null;
    const identity = await repoIdentity(repoDir).catch((e: unknown) => ({ error: String(e) }));
    const repo = 'repo' in identity ? identity.repo : null;
    if (repo === null) console.error(`ship sheet: repository of ${repoDir} unreadable, only this session's own worktree branch is marked`);
    const own = sessionShipBranches(jobs, id, ownFolder, [snap.movedTo?.branch, ownBranch], repo);
    if (plan.ok && ownFolder !== null && existsSync(ownFolder)) {
      const parentBranches = new Set<string>();
      let subtaskBase = '';
      const seen = new Set<string>([id]);
      let cur: SessionSnapshot | null = snap;
      while (cur?.parent !== undefined && !seen.has(cur.parent) && seen.size <= 8) {
        const childId = cur.id;
        seen.add(cur.parent);
        const psnap: SessionSnapshot | null = await d.store.load(cur.parent).catch(() => null);
        if (psnap === null) break;
        let split: Extract<SessionSnapshot['records'][number], { readonly t: 'split' }> | undefined;
        for (let i = psnap.records.length - 1; i >= 0; i--) {
          const r = psnap.records[i];
          if (r?.t === 'split' && r.children.includes(childId)) {
            split = r;
            break;
          }
        }
        if (split === undefined) break;
        if (subtaskBase === '') subtaskBase = split.base;
        const homeBranch = split.homeDir !== '' && existsSync(split.homeDir) ? await currentBranch(split.homeDir).catch(() => null) : null;
        for (const b of sessionShipBranches(jobs, psnap.id, split.homeDir || null, [split.homeBranch, homeBranch], repo)) parentBranches.add(b);
        if (psnap.movedTo !== undefined) {
          const movedBranch = existsSync(psnap.movedTo.dir) ? await currentBranch(psnap.movedTo.dir).catch(() => null) : null;
          for (const b of sessionShipBranches(jobs, psnap.id, psnap.movedTo.dir, [psnap.movedTo.branch, movedBranch], repo)) parentBranches.add(b);
        }
        cur = psnap;
      }
      if (subtaskBase !== '' && parentBranches.size > 0) {
        const ownAdded = !(await isAncestor(ownFolder, 'HEAD', subtaskBase).catch(() => true));
        if (ownAdded) {
          for (const w of plan.waiting) {
            if (!parentBranches.has(w.branch) || own.has(w.branch)) continue;
            const carried =
              (await isAncestor(ownFolder, 'HEAD', w.tip).catch(() => false)) ||
              (await landedAsCopy(ownFolder, 'HEAD', w.tip, subtaskBase).catch(() => false));
            if (carried) own.add(w.branch);
          }
        }
      }
    }
    const ownFacts = plan.ok && ownFolder !== null && ownBranch !== null && ownBranch !== 'detached' ? await sessionFolderFacts(ownFolder, ownBranch, plan.integration) : undefined;
    // Each row's session name, for reading the list; a session list that cannot be read only leaves the names out.
    const sessions = plan.ok && repo !== null ? await sessionsPromise : [];
    const titles = plan.ok && repo !== null ? shipSessionTitles(jobs, sessions, plan.integration, repo) : new Map<string, string>();
    // This session's own rows are its work by the facts above, whatever the jobs say.
    for (const b of own) if (!titles.has(b) && snap.title.trim() !== '') titles.set(b, snap.title.trim());
    const ownWaiting = plan.ok ? markShipOrigin(plan.waiting, own, titles) : [];
    // What goes with an own branch is shown even here: promoting it promotes that too.
    const goesAlong = new Set(ownWaiting.filter((r) => r.origin === 'current').flatMap((r) => [r.branch, ...r.carries]));
    const shown = mine ? ownWaiting.filter((r) => goesAlong.has(r.branch)) : ownWaiting;
    // A task in several repositories ships as ONE: this session's rows in each, no ticking (session-ship.ts).
    const session = snap.repos.length === 0 ? undefined : sessionShipPlan([
      plan.ok
        ? { label: basename(repoDir), ok: true, integration: plan.integration, production: plan.production, via: queue !== null ? 'queue' : 'push', aheadCount: plan.aheadCount, waiting: ownWaiting, ...(plan.single === true ? { single: true } : {}), ...(plan.redeploy !== undefined ? { redeploy: plan.redeploy } : {}), ...(ownFacts !== undefined ? { folder: ownFacts } : {}) }
        : { label: basename(repoDir), ok: false, error: plan.error },
      ...repos.map((r) => ({ ...r, repo: r.index, label: basename(r.repo) })),
    ]);
    d.json(
      res,
      200,
      plan.ok
        ? {
            ok: true,
            ...(settled !== null ? { settled } : {}),
            integration: plan.integration,
            production: plan.production,
            // 'queue' = the repository's own chain (migrations, deploys);
            // 'push' = Senka's queue into the production branch, then a push.
            via: queue !== null ? 'queue' : 'push',
            ...(plan.single === true ? { single: true } : {}),
            ...(plan.redeploy !== undefined ? { redeploy: plan.redeploy } : {}),
            waiting: shown,
            // How many rows "More" would add; its presence says this answer is not the whole list.
            ...(mine ? { others: ownWaiting.length - shown.length } : {}),
            mergeWaiting,
            // So the sheet can say when work is waiting that no row names.
            aheadCount: plan.aheadCount,
            skippedMerges: plan.skippedMerges,
            repos,
            ...(session !== undefined ? { session } : {}),
          }
        : { ok: false, error: plan.error, ...(settled !== null ? { settled } : {}), repos, ...(session !== undefined ? { session } : {}) },
    );
    return true;
  }

  return false;
}
