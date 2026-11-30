/**
 * Delegates that WRITE code -- each in a git worktree and branch of its own --
 * and `adopt`, which brings one's commits into the caller's branch.
 *
 * The read-only delegate (delegate.ts) answers a question. This one does a
 * piece of the work, so a worker can split a job into parts that run side by
 * side. Everything that makes that safe is here, not in a prompt:
 *
 *   1. ISOLATION. A write delegate gets `delegate/<session>/<n>`, a fresh
 *      branch off the caller's CURRENT HEAD commit, in its own folder. Its
 *      write fence (`ctx.workDir`) is that folder, so two delegates editing the
 *      same file cannot see each other, and neither touches the caller's tree.
 *
 *   2. ONE LEVEL. It runs without `delegate`, `submit_merge` or `ask_owner`
 *      (delegate.ts WRITE_DELEGATE_TOOLS is an allow-list; the sub-loop gets no
 *      callbacks that would offer them).
 *
 *   3. NOTHING HIDDEN. After it finishes, the repository's own proof runs in its
 *      worktree. Loose files are committed BY NAME on its behalf only when that
 *      proof did not fail and the commit gate allows it; otherwise they stay
 *      uncommitted and the result says why. The result carries the proof as
 *      pass | fail | unavailable -- never folded into "ok".
 *
 *   4. ADOPT ONLY WHAT WE MADE. `adopt` accepts only branches this session's
 *      delegates created (a record the daemon keeps), cherry-picks them -- merge
 *      and rebase are refused by policy on purpose -- and on a conflict aborts,
 *      checks the tree is back where it was, and names the conflicting files.
 *
 *   5. CLEANUP IS SAFE. A worktree that holds nothing, or whose commits were
 *      adopted, is removed without --force (git itself refuses a dirty one);
 *      anything else is reported and left.
 */

import { spawn } from 'node:child_process';
import { existsSync, lstatSync, readlinkSync, rmdirSync, symlinkSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { delegate, type DelegateOptions, type DelegateResult } from './delegate.ts';
import { makeWorktree, resolveBase, checkoutTop, repoRoot, currentBranch, defaultBranch } from './worktree.ts';
import { linkNodeModules } from './merge-resolve.ts';
import { hookPaths, hookSurface, hooksInstalled, openNoHooks, packageHookChanges, packageHookChangesWorking, symlinkedPackageTargets, touchedPaths, type HookSurface } from './git-no-hooks.ts';
import { FAST_PROOF_ENV, runProof, type ProofResult } from './proof.ts';
import { gate, type ToolDefinition } from './tools.ts';
import type { PolicyContext } from './policy.ts';
import type { LoopEvent } from './agent-loop.ts';
import { gitBin } from './git-bin.ts';

function git(args: readonly string[], cwd: string): Promise<{ code: number; text: string }> {
  return new Promise((done) => {
    const c = spawn(gitBin(), ['-c', 'core.quotepath=false', ...args], { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let text = '';
    c.stdout.on('data', (d: Buffer) => (text += d.toString()));
    c.stderr.on('data', (d: Buffer) => (text += d.toString()));
    c.on('error', (e) => done({ code: -1, text: e.message }));
    c.on('close', (code) => done({ code: code ?? -1, text: text.trim() }));
  });
}

const norm = (p: string): string => resolve(p).toLowerCase();

/**
 * At most `cap` of the functions handed to the returned runner run at once;
 * the rest wait their turn in order. Used by the agent loop for the delegate
 * calls of one step. A cap below 1 (or not a number) is treated as 1.
 */
export function limiter(cap: number): <T>(f: () => Promise<T>) => Promise<T> {
  const max = Number.isFinite(cap) && cap >= 1 ? Math.floor(cap) : 1;
  let active = 0;
  const waiting: (() => void)[] = [];
  return async <T>(f: () => Promise<T>): Promise<T> => {
    // A finishing run HANDS its slot to the next waiter rather than freeing it,
    // so a newcomer can never slip in between and exceed the cap.
    if (active >= max) await new Promise<void>((go) => waiting.push(go));
    else active++;
    try {
      return await f();
    } finally {
      const next = waiting.shift();
      if (next !== undefined) next();
      else active--;
    }
  };
}

/** One write delegate this session started. */
export interface DelegateBranch {
  readonly n: number;
  readonly branch: string;
  readonly dir: string;
  /** The commit it started from -- the caller's HEAD at the time. */
  readonly base: string;
  /** The repository's main checkout, so `adopt` can refuse another repository. */
  readonly repo: string;
  adopted: boolean;
  removed: boolean;
}

/**
 * The daemon's record of which delegate branches each session made.
 *
 * `adopt` is validated against THIS, not against the branch name: a name is
 * something a model can type, and `delegate/<other-session>/1` must not become
 * a way to pull another session's work into this one.
 *
 * In memory: a daemon restart forgets it, and the branches then can no longer
 * be adopted by the tool (they stay in git, untouched, for a human).
 */
export class DelegateBranches {
  private readonly bySession = new Map<string, { next: number; recs: Map<string, DelegateBranch> }>();

  private entry(sessionId: string): { next: number; recs: Map<string, DelegateBranch> } {
    let e = this.bySession.get(sessionId);
    if (e === undefined) {
      e = { next: 1, recs: new Map() };
      this.bySession.set(sessionId, e);
    }
    return e;
  }

  /** The next delegate number for this session. Claimed synchronously, so parallel delegates never share one. */
  claim(sessionId: string): number {
    const e = this.entry(sessionId);
    return e.next++;
  }

  add(sessionId: string, rec: DelegateBranch): void {
    this.entry(sessionId).recs.set(rec.branch, rec);
  }

  get(sessionId: string, branch: string): DelegateBranch | undefined {
    return this.bySession.get(sessionId)?.recs.get(branch);
  }

  list(sessionId: string): readonly DelegateBranch[] {
    return [...(this.bySession.get(sessionId)?.recs.values() ?? [])];
  }
}

export type ProofVerdict = 'pass' | 'fail' | 'unavailable';

export interface WriteDelegateResult {
  readonly ok: boolean;
  readonly n?: number;
  readonly branch?: string;
  readonly worktree?: string;
  readonly base?: string;
  readonly commits: readonly { readonly sha: string; readonly subject: string }[];
  readonly diffstat: string;
  readonly report: string;
  readonly proof: ProofVerdict;
  /** The proof's command, or why there was none, or the tail of a failure. */
  readonly proofDetail?: string;
  /** Who committed: the delegate itself, Senka on its behalf, both, or nobody. */
  readonly committedBy: 'delegate' | 'senka' | 'both' | 'nobody';
  /** Files still uncommitted in the worktree, and why, when any are. */
  readonly uncommitted: readonly string[];
  readonly notes: readonly string[];
  /** True when the worktree was removed because it held nothing. */
  readonly worktreeRemoved: boolean;
  readonly error?: string;
}

export interface WriteDelegateOptions {
  readonly sessionId: string;
  readonly registry: DelegateBranches;
  /** The CALLER's context, with `workDir` resolved to where it works now. */
  readonly parentCtx: PolicyContext;
  readonly provider: DelegateOptions['provider'];
  readonly system: string;
  readonly task: string;
  readonly agent?: DelegateOptions['agent'];
  readonly mcp?: DelegateOptions['mcp'];
  readonly recall?: DelegateOptions['recall'];
  readonly maxSteps?: number;
  readonly shouldStop?: () => boolean;
  /** Each event of the delegate's loop, labelled with its number. */
  readonly onEvent?: (n: number, e: LoopEvent) => void;
  /** Where delegate worktrees go. Absent: `<repo>-wt/delegates` beside the main checkout. */
  readonly worktreeParent?: string;
  /** Proof timeout for the post-run proof. */
  readonly proofTimeoutMs?: number;
  /** For tests: the loop to run. Absent: the real delegate(). */
  readonly run?: (o: DelegateOptions) => Promise<DelegateResult>;
}

function failed(error: string, extra: Partial<WriteDelegateResult> = {}): WriteDelegateResult {
  return {
    ok: false,
    commits: [],
    diffstat: '',
    report: '',
    proof: 'unavailable',
    committedBy: 'nobody',
    uncommitted: [],
    notes: [],
    worktreeRemoved: false,
    error,
    ...extra,
  };
}

/** Porcelain -z paths (both sides of a rename), node_modules left out. */
async function loosePaths(dir: string): Promise<readonly string[] | null> {
  const r = await new Promise<{ code: number; out: string }>((done) => {
    const c = spawn(gitBin(), ['-c', 'core.quotepath=false', 'status', '--porcelain', '-z', '--untracked-files=all'], {
      cwd: dir,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    c.stdout.on('data', (d: Buffer) => (out += d.toString()));
    c.on('error', () => done({ code: -1, out: '' }));
    c.on('close', (code) => done({ code: code ?? -1, out }));
  });
  if (r.code !== 0) return null;
  const parts = r.out.split('\0');
  const paths: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i] ?? '';
    if (entry.length < 4) continue;
    const xy = entry.slice(0, 2);
    paths.push(entry.slice(3));
    // A rename or copy carries its ORIGINAL path as the next NUL field.
    if (xy[0] === 'R' || xy[0] === 'C') {
      i++;
      if (parts[i] !== undefined && parts[i] !== '') paths.push(parts[i] as string);
    }
  }
  return paths.filter((p) => p !== 'node_modules' && !p.startsWith('node_modules/'));
}

/** Commits on HEAD since `base`. Null when git could not say -- never [] standing in for "unknown". */
async function commitsSince(dir: string, base: string): Promise<{ sha: string; subject: string }[] | null> {
  const r = await git(['log', '--reverse', '--format=%H%x09%s', `${base}..HEAD`], dir);
  if (r.code !== 0) return null;
  if (r.text === '') return [];
  return r.text.split('\n').map((l) => {
    const [sha, ...rest] = l.split('\t');
    return { sha: (sha ?? '').trim(), subject: rest.join('\t').trim() };
  });
}

/** Quote a path for the display command the commit gate reads. */
const q = (p: string): string => `"${p.replace(/"/g, '\\"')}"`;

/**
 * Remove a delegate worktree, safely: the node_modules junction first (a
 * removal that follows it deletes the repository's real one), then
 * `git worktree remove` WITHOUT --force, so git refuses a folder with work.
 * Returns null on success, else why it stayed.
 */
export async function removeDelegateWorktree(repo: string, dir: string): Promise<string | null> {
  if (!existsSync(dir)) return null;
  const nm = join(dir, 'node_modules');
  let linkedTo: string | null = null;
  try {
    if (lstatSync(nm).isSymbolicLink()) {
      linkedTo = readlinkSync(nm);
      rmdirSync(nm);
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') return `its node_modules link could not be removed: ${String(e)}`;
  }
  const rm = await git(['worktree', 'remove', dir], repo);
  if (rm.code === 0) return null;
  const why = rm.text || `git worktree remove exited ${rm.code}`;
  // Kept: put its dependencies back, or the kept worktree cannot run its proof.
  if (linkedTo !== null) {
    try {
      symlinkSync(linkedTo, nm, 'junction');
    } catch (e) {
      return `${why} (and its node_modules link could not be restored: ${String(e)})`;
    }
  }
  return why;
}

/** Run one write delegate end to end. Never throws: a failure is the result. */
export async function runWriteDelegate(opts: WriteDelegateOptions): Promise<WriteDelegateResult> {
  // Filled as soon as a worktree exists, so a throw AFTER that still names it:
  // a branch the caller was never told about may already hold written files.
  const made: { rec?: DelegateBranch } = {};
  try {
    return await runWriteDelegateInner(opts, made);
  } catch (e) {
    const rec = made.rec;
    return failed(
      `the write delegate could not run: ${String(e)}`,
      rec === undefined
        ? {}
        : { n: rec.n, branch: rec.branch, worktree: rec.dir, base: rec.base, notes: [`its worktree ${rec.dir} (branch ${rec.branch}) was created and is LEFT in place; it may hold work`] },
    );
  }
}

/**
 * `git worktree add` calls into ONE repository, one at a time. Parallel
 * delegates otherwise race on git's own ref and config locks, and lose with a
 * generic error that reads as a broken delegate rather than a busy lock.
 */
const addChains = new Map<string, Promise<unknown>>();
function serialPerRepo<T>(repo: string, f: () => Promise<T>): Promise<T> {
  const key = norm(repo);
  const prev = addChains.get(key) ?? Promise.resolve();
  const next = prev.then(f, f);
  addChains.set(key, next.catch(() => undefined));
  return next;
}

async function runWriteDelegateInner(opts: WriteDelegateOptions, made: { rec?: DelegateBranch }): Promise<WriteDelegateResult> {
  const p = opts.parentCtx;
  // Plan mode is decided before anything is created: a worktree made for a
  // delegate that is then refused would be a change plan mode forbids.
  if (p.planOnly === true) return failed('plan mode: a write delegate would change something, so none is started');
  if (p.workRootError !== undefined) return failed(`work folder unresolved (${p.workRootError}); no write delegate is started`);

  const top = await checkoutTop(p.workDir);
  if (top === null) return failed(`write delegates need a git repository, and ${p.workDir} is not in one`);
  const repo = await repoRoot(top);
  if (repo === null) return failed(`the main checkout of ${top} could not be found`);
  const base = await resolveBase(top, 'HEAD');
  const parent = opts.worktreeParent ?? join(dirname(repo), `${basename(repo)}-wt`, 'delegates');

  // A number whose branch AND folder are both free. After a daemon restart the
  // counter starts at 1 again, and git refusing an existing name is kept as a
  // refusal (worktree.ts) -- so the used ones are stepped over here instead.
  const created = await serialPerRepo(repo, async (): Promise<{ n: number; dir: string; branch: string } | null> => {
    for (let tries = 0; tries < 100; tries++) {
      const n = opts.registry.claim(opts.sessionId);
      const branch = `delegate/${opts.sessionId}/${n}`;
      const taken = await git(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], repo);
      if (taken.code === 0 || existsSync(join(parent, `${opts.sessionId}-${n}`))) continue;
      const wt = await makeWorktree({ repoDir: repo, parentDir: parent, base, runId: opts.sessionId, branchPrefix: 'delegate' }, String(n));
      return { n, ...wt };
    }
    return null;
  });
  if (created === null) return failed('no free delegate branch name was found');
  const n = created.n;
  const wt = created;
  const rec: DelegateBranch = { n, branch: wt.branch, dir: wt.dir, base, repo, adopted: false, removed: false };
  opts.registry.add(opts.sessionId, rec);
  made.rec = rec;

  const notes: string[] = [];
  const deps = await linkNodeModules(repo, wt.dir).catch((e: unknown) => `failed: ${String(e)}`);
  if (deps === 'install') notes.push('dependencies are NOT installed in the delegate worktree (package files differ from the main checkout, or it has none); a proof that needs them may fail for that reason');
  else if (deps !== 'linked' && deps !== 'none') notes.push(`node_modules could not be linked: ${deps}`);

  // The caller's context with the folder swapped for the delegate's own. The
  // resolver and the isolation hook are the CALLER's -- left in, they would
  // point the delegate's writes back at the caller's folder.
  const { workRoot: _wr, workRootSettled: _ws, isolateBeforeWrite: _iw, workRootError: _we, ...rest } = p;
  const ctx: PolicyContext = { ...rest, workDir: wt.dir, planOnly: false };

  const run = opts.run ?? delegate;
  const r = await run({
    mode: 'write',
    provider: opts.provider,
    ctx,
    system: opts.system,
    task: opts.task,
    ...(opts.agent !== undefined ? { agent: opts.agent } : {}),
    ...(opts.mcp !== undefined ? { mcp: opts.mcp } : {}),
    ...(opts.recall !== undefined ? { recall: opts.recall } : {}),
    ...(opts.maxSteps !== undefined ? { maxSteps: opts.maxSteps } : {}),
    ...(opts.shouldStop !== undefined ? { shouldStop: opts.shouldStop } : {}),
    ...(opts.onEvent !== undefined ? { onEvent: (e: LoopEvent) => opts.onEvent?.(n, e) } : {}),
  });

  // Stopped: nothing more is done in its name. No proof, and above all no
  // commit of half-finished files on its behalf -- the work stays as it is.
  let stopped = false;
  try {
    stopped = opts.shouldStop?.() === true;
  } catch {
    stopped = true;
  }
  if (stopped) {
    return failed('stopped by you: no proof was run and nothing was committed on the delegate\'s behalf', {
      n,
      branch: wt.branch,
      worktree: wt.dir,
      base,
      report: r.report,
      notes: [`its worktree ${wt.dir} is left exactly as the delegate left it`],
    });
  }

  const ownRead = await commitsSince(wt.dir, base);
  if (ownRead === null) notes.push('git could not list the delegate\'s own commits');
  const own = ownRead ?? [];
  const loose = await loosePaths(wt.dir);
  if (loose === null) notes.push('git could not list the worktree\'s uncommitted files');
  const headNow = await git(['rev-parse', 'HEAD'], wt.dir);

  // Nothing at all -- MEASURED three ways, each of which must answer: no
  // commits, no loose files, HEAD still the base. An unknown is never read as
  // "nothing", because the branch delete below would take its commits along.
  if (ownRead !== null && own.length === 0 && loose !== null && loose.length === 0 && headNow.code === 0 && headNow.text === base) {
    const why = await removeDelegateWorktree(repo, wt.dir);
    let branchGone = false;
    if (why === null) {
      rec.removed = true;
      const del = await git(['branch', '-D', wt.branch], repo);
      branchGone = del.code === 0;
      if (!branchGone) notes.push(`its empty branch ${wt.branch} could not be deleted: ${del.text}`);
    } else notes.push(`the empty worktree stays at ${wt.dir}: ${why}`);
    return {
      ok: true,
      n,
      branch: wt.branch,
      worktree: wt.dir,
      base,
      commits: [],
      diffstat: '',
      report: r.report,
      proof: 'unavailable',
      proofDetail: 'nothing to prove: the delegate changed nothing',
      committedBy: 'nobody',
      uncommitted: [],
      notes: [...notes, why === null ? `the delegate changed nothing; its worktree${branchGone ? ' and branch were' : ' was'} removed` : ''].filter((s) => s !== ''),
      worktreeRemoved: why === null,
    };
  }

  // The repository's own proof, where the work IS.
  // The fast proof (proof.ts FAST_PROOF_ENV): the whole suite runs when the adopted work is merged.
  const proof: ProofResult = await runProof({ workDir: wt.dir, env: FAST_PROOF_ENV, ...(opts.proofTimeoutMs !== undefined ? { timeoutMs: opts.proofTimeoutMs } : {}) });
  const proofDetail =
    proof.kind === 'pass' ? proof.command : proof.kind === 'fail' ? `${proof.command} exited ${proof.exitCode}: ${proof.output.trim().slice(-1500)}` : proof.why;

  let senkaCommitted = false;
  let uncommitted: readonly string[] = loose ?? ['<unknown: git status failed>'];
  // "Could not run" is a proof that did not happen, not a repository without
  // one: it must not wave a commit through the way a missing proof does.
  const proofBroken = proof.kind === 'unavailable' && /^could not run/.test(proof.why);
  if (loose !== null && loose.length > 0) {
    if (proof.kind === 'fail') {
      notes.push(`the proof FAILED, so the ${loose.length} changed file(s) were NOT committed on the delegate's behalf; they are left uncommitted in ${wt.dir}`);
    } else if (proofBroken) {
      notes.push(`the proof could not run, so the ${loose.length} changed file(s) were NOT committed on the delegate's behalf; they are left uncommitted in ${wt.dir}`);
    } else {
      // Through the same gate a worker's own commit goes through: policy, the
      // commit-time proof hook, the owner's hooks. An ask cannot be answered
      // here, so it is treated as a refusal and said.
      const message = `delegate ${n}: ${opts.task.split('\n')[0]?.trim().slice(0, 60) ?? 'work'}`;
      const display = `git add -- ${loose.map(q).join(' ')} && git commit -m ${q(message)} -- ${loose.map(q).join(' ')}`;
      // This commit runs the repository's hooks (on purpose: the owner's
      // checks). If the delegate itself left files where git looks for hooks,
      // that would run ITS code here, past the gate -- so nothing is committed.
      let leftHooks: string[];
      try {
        const sf = await hookSurface(wt.dir);
        const targets = await symlinkedPackageTargets(wt.dir);
        leftHooks = [
          ...hookPaths(loose, sf),
          ...(await packageHookChangesWorking(wt.dir, loose, hooksInstalled(sf))),
          ...loose.filter((p) => targets.includes(p.replace(/\\/g, '/').toLowerCase())).map((p) => `${p} (the target of a package.json symlink)`),
        ];
      } catch (e) {
        leftHooks = [`(could not check: ${e instanceof Error ? e.message : String(e)})`];
      }
      const verdict = leftHooks.length > 0 ? null : await gate({ tool: 'bash', input: { command: display } }, ctx);
      if (verdict === null) {
        notes.push(`NOT committed on the delegate's behalf: it left files git would run on this machine (${leftHooks.join(', ')}); they stay uncommitted in ${wt.dir}`);
      } else if (verdict.kind !== 'allow') {
        notes.push(`not committed on the delegate's behalf: ${verdict.reason}`);
      } else {
        // `-- paths` on the commit too: only these files, never whatever else
        // the delegate may have staged itself.
        const add = await git(['add', '--', ...loose], wt.dir);
        const commit = add.code === 0 ? await git(['commit', '-m', message, '--', ...loose], wt.dir) : add;
        if (commit.code !== 0) notes.push(`committing on the delegate's behalf failed: ${commit.text.slice(0, 500)}`);
        else senkaCommitted = true;
      }
      const after = await loosePaths(wt.dir);
      uncommitted = after ?? loose;
    }
  }

  const commitsRead = await commitsSince(wt.dir, base);
  if (commitsRead === null) notes.push('git could not list the branch\'s commits after the run; read them with git log');
  const commits = commitsRead ?? [];
  const stat = await git(['diff', '--stat', `${base}..HEAD`], wt.dir);
  const committedBy: WriteDelegateResult['committedBy'] =
    own.length > 0 && senkaCommitted ? 'both' : own.length > 0 ? 'delegate' : senkaCommitted ? 'senka' : 'nobody';
  if (commits.length > 0) notes.push(`adopt it with adopt(branch: "${wt.branch}"); until then its worktree stays at ${wt.dir}`);
  else if (commitsRead === null) notes.push(`its worktree stays at ${wt.dir}: what it holds could not be read`);
  else notes.push(`its worktree stays at ${wt.dir}: it holds uncommitted work and is never removed by force`);

  return {
    ok: true,
    n,
    branch: wt.branch,
    worktree: wt.dir,
    base,
    commits,
    diffstat: stat.code === 0 ? stat.text : `(diffstat unavailable: ${stat.text})`,
    report: r.report,
    proof: proof.kind,
    proofDetail,
    committedBy,
    uncommitted,
    notes,
    worktreeRemoved: false,
  };
}

/** What the caller's model reads back. JSON, because it is data it acts on. */
export function writeDelegateText(r: WriteDelegateResult): string {
  return JSON.stringify(
    {
      ok: r.ok,
      ...(r.error !== undefined ? { error: r.error } : {}),
      ...(r.n !== undefined ? { delegate: r.n } : {}),
      ...(r.branch !== undefined ? { branch: r.branch } : {}),
      ...(r.worktree !== undefined ? { worktree: r.worktree, worktreeRemoved: r.worktreeRemoved } : {}),
      ...(r.base !== undefined ? { base: r.base } : {}),
      commits: r.commits,
      diffstat: r.diffstat,
      proof: r.proof,
      ...(r.proofDetail !== undefined ? { proofDetail: r.proofDetail } : {}),
      committedBy: r.committedBy,
      uncommitted: r.uncommitted,
      notes: r.notes,
      report: r.report,
    },
    null,
    2,
  );
}

/** Adapter to the shape the daemon's delegate callback already handles. */
export async function writeDelegateAsReport(opts: WriteDelegateOptions): Promise<DelegateResult> {
  let steps = 0;
  let usage: DelegateResult['usage'];
  const r = await runWriteDelegate({
    ...opts,
    run: async (o) => {
      const d = await (opts.run ?? delegate)(o);
      steps = d.steps;
      usage = d.usage;
      return d;
    },
  });
  return { report: writeDelegateText(r), steps, ok: r.ok, ...(usage !== undefined ? { usage } : {}) };
}

// --- adopt ----------------------------------------------------------------

export const ADOPT_TOOL: ToolDefinition = {
  name: 'adopt',
  description:
    "Bring a write delegate's commits into YOUR current branch, by cherry-pick. Only branches made by this session's own " +
    'write delegates can be adopted. On a conflict nothing is left half-applied: the cherry-pick is aborted and the ' +
    'conflicting files are named, so you can adopt in another order or redo that part yourself.',
  parameters: {
    type: 'object',
    properties: {
      branch: { type: 'string', description: 'The delegate branch, exactly as the delegate result named it (delegate/<session>/<n>)' },
    },
    required: ['branch'],
  },
};

export interface AdoptResult {
  readonly ok: boolean;
  readonly branch: string;
  /** The new commits on the caller's branch, oldest first. */
  readonly adopted: readonly { readonly sha: string; readonly subject: string }[];
  readonly conflicts: readonly string[];
  readonly error?: string;
  readonly notes: readonly string[];
  /** Absolute paths the adopted commits changed in the caller's checkout. */
  readonly files?: readonly string[];
  /** Set when the adopt was refused because the commits touch the in-tree git hooks folder (repo-relative). */
  readonly hookFiles?: readonly string[];
}

export function adoptText(r: AdoptResult): string {
  return JSON.stringify(r, null, 2);
}

/**
 * Cherry-pick a delegate branch into the caller's checkout.
 *
 * Never leaves a half state: a failed cherry-pick is aborted, and the abort is
 * CHECKED (HEAD back where it was, no CHERRY_PICK_HEAD). An abort that did not
 * take is said as loudly as possible rather than reported as a clean refusal.
 */
export async function adoptBranch(opts: {
  readonly sessionId: string;
  readonly registry: DelegateBranches;
  readonly branch: string;
  /** The caller's current work folder. */
  readonly workDir: string;
}): Promise<AdoptResult> {
  const branch = opts.branch.trim();
  const no = (error: string, extra: Partial<AdoptResult> = {}): AdoptResult => ({ ok: false, branch, adopted: [], conflicts: [], error, notes: [], ...extra });
  let noHooks: Awaited<ReturnType<typeof openNoHooks>> | null = null;

  try {
    const rec = opts.registry.get(opts.sessionId, branch);
    if (rec === undefined) {
      return no(`${branch} was not made by this session's write delegates, so it cannot be adopted. Only branches returned by your own delegate(mode: "write") calls are accepted.`);
    }
    const top = await checkoutTop(opts.workDir);
    if (top === null) return no(`${opts.workDir} is not in a git repository`);
    const repo = await repoRoot(top);
    if (repo === null || norm(repo) !== norm(rec.repo)) return no(`${branch} belongs to ${rec.repo}, not to the repository of ${top}`);
    if (norm(top) === norm(rec.dir)) return no('adopt runs in YOUR checkout, not in the delegate\'s worktree');

    const here = await currentBranch(top);
    if (here === null) return no('git could not name your current branch');
    if (here === 'detached') return no('your checkout is on a detached HEAD; adopt needs a branch to add the commits to');
    if (here === branch) return no('you are on that branch already');
    // Work never lands on the integration branch or the declared default
    // directly -- they only receive merges through the orchestrator.
    const dev = await git(['rev-parse', '--verify', '--quiet', 'refs/heads/development'], top);
    const protectedNames = new Set([...(dev.code === 0 ? ['development'] : []), ...[await defaultBranch(top)].filter((b): b is string => b !== null)]);
    if (protectedNames.has(here)) {
      return no(`you are on ${here}, which only receives merges; move to your own branch first (the merge then goes through submit_merge)`);
    }

    const list = await git(['rev-list', '--reverse', `${rec.base}..${branch}`], top);
    if (list.code !== 0) return no(`the delegate branch could not be read: ${list.text}`);
    const shas = list.text.split('\n').map((s) => s.trim()).filter((s) => s !== '');
    if (shas.length === 0) {
      return no(`${branch} has no commits to adopt`, { notes: rec.removed ? [] : [`if it holds uncommitted work, it is in ${rec.dir}`] });
    }

    // Hooks are code that runs on THIS machine. A delegate (or a box) whose
    // commits put files into the repository's in-tree hook folder would have
    // them run with the owner's rights at his next commit -- so the whole adopt
    // is refused, before anything is picked, and the files are named. Listed
    // per commit (git log), not as a diff: a hook added and later removed
    // would still have fired during the pick. TODO -252, measured 2026-10-03.
    // Checked over exactly the commits about to be picked (shas above).
    let surface: HookSurface;
    let hookFiles: string[];
    try {
      surface = await hookSurface(top);
      const touched = await touchedPaths(top, shas);
      hookFiles = hookPaths(touched, surface);
      // package.json: keys that can make something run, always; any script
      // change while hooks are installed (TODO -256). Versions and
      // dependencies pass. And a file a package.json symlink points to.
      hookFiles.push(...(await packageHookChanges(top, shas, hooksInstalled(surface))));
      const targets = await symlinkedPackageTargets(top);
      hookFiles.push(...touched.filter((p) => targets.includes(p.replace(/\\/g, '/').toLowerCase())).map((p) => `${p} (the target of a package.json symlink)`));
    } catch (e) {
      return no(`adopt refused: what git would run in this repository could not be checked (${e instanceof Error ? e.message : String(e)}); nothing changed`);
    }
    if (hookFiles.length > 0) {
      return no(
        `adopt refused: ${branch} changes files git runs on this machine (${hookFiles.join(', ')}${surface.why.length > 0 ? `; because ${surface.why.join('; ')}` : ''}). ` +
          'They would run at the next commit with your rights, so nothing was adopted and nothing changed; the branch and its worktree are kept. ' +
          'Redo the work without touching them -- a hook change is for the owner to make himself.',
        { hookFiles, notes: rec.removed ? [] : [`the delegate's worktree stays at ${rec.dir}`] },
      );
    }

    const before = await git(['rev-parse', 'HEAD'], top);
    if (before.code !== 0) return no(`HEAD could not be read: ${before.text}`);
    const head0 = before.text.trim();

    // -x records where each commit came from, so the history says it was a
    // delegate's work rather than looking authored on this branch. Hooks OFF
    // for the pick and its abort: a mechanical copy of commits already made,
    // and nothing a picked commit wrote may fire while later ones land. The
    // owner's own commits still run his hooks.
    noHooks = await openNoHooks();
    const off = noHooks.config;
    const pick = await git([...off, 'cherry-pick', '-x', ...shas], top);
    if (pick.code !== 0) {
      const u = await git([...off, 'diff', '--name-only', '--diff-filter=U'], top);
      const conflicts = u.code === 0 ? u.text.split('\n').map((s) => s.trim()).filter((s) => s !== '') : [];
      // Aborted unconditionally: with several commits, the first may have
      // landed before the second failed, and the sequencer then holds a state
      // that only --abort unwinds. With nothing in progress it is a no-op.
      await git([...off, 'cherry-pick', '--abort'], top);
      const after = await git([...off, 'rev-parse', 'HEAD'], top);
      // Both markers of a pick in progress: CHERRY_PICK_HEAD, and the sequencer
      // a multi-commit pick leaves (which would refuse the next adopt).
      const seq = await git([...off, 'rev-parse', '--path-format=absolute', '--git-path', 'sequencer'], top);
      const stillPicking =
        (await git([...off, 'rev-parse', '-q', '--verify', 'CHERRY_PICK_HEAD'], top)).code === 0 ||
        seq.code !== 0 ||
        existsSync(seq.text.trim());
      if (stillPicking || after.code !== 0 || after.text.trim() !== head0) {
        return no(
          `ALARM: the cherry-pick failed AND the abort did not restore ${top} (HEAD ${after.text.trim()} vs ${head0}${stillPicking ? ', cherry-pick still in progress' : ''}). ` +
            'Do not keep working there until it is looked at: run git status in that folder.',
          { conflicts },
        );
      }
      return no(
        u.code !== 0
          ? `the cherry-pick failed and was aborted (your branch is exactly as it was), but the conflicting files could not be listed: ${pick.text.slice(0, 600)}`
          : conflicts.length > 0
            ? `adopting ${branch} conflicts with your branch; the cherry-pick was aborted and your branch is exactly as it was`
            : `the cherry-pick was refused and nothing changed: ${pick.text.slice(0, 600)}`,
        { conflicts },
      );
    }

    const made = await git(['log', '--reverse', '--format=%H%x09%s', `${head0}..HEAD`], top);
    if (made.code !== 0) {
      return no(`ALARM: the cherry-pick reported success but its commits could not be read back (${made.text}); check git log in ${top}`);
    }
    const adopted = made.text
      .split('\n')
      .filter((l) => l.trim() !== '')
      .map((l) => {
        const [sha, ...rest] = l.split('\t');
        return { sha: (sha ?? '').trim(), subject: rest.join('\t').trim() };
      });
    if (adopted.length !== shas.length) {
      return no(`ALARM: ${shas.length} commit(s) were to be adopted but ${adopted.length} landed on ${here}; check git log in ${top}`, { adopted });
    }
    rec.adopted = true;
    const changed = await git(['diff', '--name-only', head0, 'HEAD'], top);
    const files = changed.code === 0 ? changed.text.split('\n').map((s) => s.trim()).filter((s) => s !== '').map((f) => resolve(top, f)) : [];

    const notes: string[] = [];
    if (!rec.removed) {
      const why = await removeDelegateWorktree(rec.repo, rec.dir);
      if (why === null) {
        rec.removed = true;
        notes.push(`its worktree ${rec.dir} was removed; the branch ${branch} is kept as the record`);
      } else {
        notes.push(`its worktree stays at ${rec.dir}: ${why}`);
      }
    }
    return { ok: true, branch, adopted, conflicts: [], notes, files };
  } catch (e) {
    return no(`adopt failed: ${String(e)}`);
  } finally {
    if (noHooks !== null) await noHooks.dispose();
  }
}
