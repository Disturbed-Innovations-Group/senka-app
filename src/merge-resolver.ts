/**
 * Resolving a conflict without the owner: a model combines the two sides in
 * the throwaway folder, the repository's proof must pass, and a supervisor
 * from another vendor must accept EXACTLY what will be committed. Only then
 * does the daemon commit it and hand the copy back to the queue to land.
 *
 * The owner is asked only when a person is genuinely needed: the model says
 * the two changes cannot both stay (`UNRESOLVABLE:`), or the checks or the
 * review still refuse after a fix round. A model or machine that is simply
 * unavailable is reported as that (`infra`), never as a decision for him.
 */

import { lstatSync, rmdirSync } from 'node:fs';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join, normalize } from 'node:path';

import { pickFixer } from './fix-it.ts';
import { splitFixItems } from './supervisor.ts';
import type { MergeJob, RedIntegration, Resolution } from './merge-jobs.ts';
import {
  bothSidesDiff,
  closeResolution,
  git,
  leftoverMarkers,
  linkNodeModules,
  openResolution,
  resolutionDir,
  resolvedBranch,
  scriptTestsFor,
  sidesLog,
} from './merge-resolve.ts';

export interface ResolverDeps {
  /** The repository's main checkout (worktree add, node_modules). */
  repoRoot(job: MergeJob): Promise<string>;
  /**
   * One model turn in `dir` that may read, write and edit files -- no shell. Returns its
   * report and the paths it wrote (relative to `dir`, or absolute).
   * `unavailable` when no model could run -- an outage, not an answer.
   * `exhausted` when a model ran but used up its steps: an attempt that did not
   * finish, NOT an outage -- its edits are still on disk. `avoid` names the
   * vendors that already ran out, so the next turn goes to someone else.
   */
  edit(
    dir: string,
    task: string,
    signal?: AbortSignal,
    avoid?: readonly string[],
  ): Promise<
    | { readonly report: string; readonly touched: readonly string[] }
    | { readonly unavailable: string }
    | { readonly exhausted: string; readonly by: string; readonly touched: readonly string[] }
  >;
  /** The repository's proof in `dir`. */
  proof(dir: string): Promise<{ readonly ok: true } | { readonly ok: false; readonly why: string; readonly output: string }>;
  /** Install dependencies in `dir` when they differ from the main checkout's. */
  install(dir: string): Promise<{ readonly ok: boolean; readonly output: string }>;
  /** The repository's production build in `dir`; absent = a red build is not fixed here. */
  build?(dir: string): Promise<{ readonly ok: boolean; readonly output: string }>;
  /**
   * Another vendor's verdict on the staged result. `error`: no such reviewer could
   * answer. `task` says what the change was meant to do (default: a conflict merge).
   */
  review(job: MergeJob, diff: string, files: readonly string[], task?: string): Promise<{ readonly pass: true } | { readonly pass: false; readonly items: string } | { readonly error: string }>;
  /** One of the repository's script tests (`scripts/test-*.ps1`) run in `dir`; absent = this machine cannot run them, and the reviewer is told so. */
  scriptTest?(dir: string, test: string): Promise<{ readonly ok: boolean; readonly output: string }>;
  /** What the owner was already told about a merge, by its common ancestor and both tips. */
  verdicts?: { get(key: string): Promise<string | null>; put(key: string, why: string): Promise<void> };
}

const UNRESOLVABLE = /^\s*UNRESOLVABLE:\s*(.+)$/m;

/**
 * Steps a resolving or fixing model gets: a WRITER's budget. Measured
 * 2026-10-10: the resolver ran on delegate()'s read-only default of 12 steps,
 * and feat/plan-html-current failed three times on one plain web/app.css
 * conflict (two independent blocks, both to keep) with "Stopped at the 12
 * steps this run was given" -- each time reported as "no model could combine
 * the changes right now", as if every provider were down.
 */
export const RESOLVER_MAX_STEPS = 40;

/**
 * A model that runs out of steps hands over ONCE to another vendor, with what
 * it left on disk, before the job is given up. Not more: two models running
 * out on one merge is worth a person's look.
 */
const MAX_HANDOFFS = 1;

/**
 * Who ran out, said truthfully: with one vendor up the handover goes back to
 * the same one, and "2 models" would send the owner looking for a second.
 */
export function ranOutWho(by: readonly string[]): string {
  const distinct = [...new Set(by)];
  return distinct.length === 1 && by.length > 1
    ? `${distinct[0]} ran out of steps ${by.length} times (no other vendor was up)`
    : `${by.length} models ran out of steps (${by.join(', then ')})`;
}

function handoffNote(by: string, why: string): string {
  return [
    `A previous model (${by}) ran out of steps before finishing this. Its edits are still in this folder:`,
    `continue from what is on disk -- check the listed files, finish combining them, remove any markers left -- rather than starting over.`,
    `Its last words: ${why.slice(0, 400)}`,
  ].join('\n');
}

/**
 * Paths a resolution may never change, whatever the model thinks helps:
 * dependencies (node_modules is a junction into the real one), git's own
 * files, and the files that DEFINE the proof -- a proof edited to pass
 * proves nothing.
 */
export function isProtected(rel: string): boolean {
  const p = rel.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
  return (
    p === 'node_modules' || p.startsWith('node_modules/') ||
    p === '.git' || p.startsWith('.git/') ||
    p === 'package.json' || p === 'package-lock.json' ||
    p === 'scripts/proof.ps1' || p === 'hooks/proof.ps1' ||
    p.startsWith('.githooks/') || p.startsWith('.husky/')
  );
}

export function resolverTask(o: {
  readonly branch: string;
  readonly target: string;
  readonly files: readonly string[];
  readonly ours: string;
  readonly theirs: string;
  readonly extra?: string;
}): string {
  return [
    `Two branches changed the same lines. Combine them in the files listed below, in this folder.`,
    ``,
    `Branch being merged: ${o.branch}. Its commits:`,
    o.ours || '(none listed)',
    ``,
    `Changes that arrived on ${o.target} meanwhile:`,
    o.theirs || '(none listed)',
    ``,
    `Conflicted files (they contain <<<<<<< ======= >>>>>>> markers):`,
    ...o.files.map((f) => `- ${f}`),
    ``,
    `Rules:`,
    `- Keep what BOTH sides meant. Usually both are additions and both stay; read the surrounding code, types and callers so the combination compiles and behaves.`,
    `- Remove every conflict marker. Change other source files only if the combination needs it.`,
    `- Never edit node_modules, package.json, package-lock.json, or the proof scripts, and do not weaken or delete tests.`,
    `- If the two changes truly contradict each other (one requires what the other forbids), do not pick one: end your report with one line`,
    `  UNRESOLVABLE: <one plain sentence a non-programmer can decide on>`,
    ...(o.extra !== undefined ? [``, o.extra] : []),
  ].join('\n');
}

/** A junction made for the proof comes out again before anything else runs there. */
function unlinkNodeModules(dir: string): void {
  const nm = join(dir, 'node_modules');
  try {
    if (lstatSync(nm).isSymbolicLink()) rmdirSync(nm);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
}

function relative(dir: string, p: string): string {
  const n = normalize(p);
  const d = normalize(dir).replace(/[\\/]+$/, '');
  return n.toLowerCase().startsWith(`${d.toLowerCase()}\\`) || n.toLowerCase().startsWith(`${d.toLowerCase()}/`) ? n.slice(d.length + 1) : n;
}

/**
 * The reviewer's last objection, appended to a stop it caused. The objection
 * was only ever handed to the next model round; the job and the session kept
 * "not accepted by the reviewer" with no why (measured 2026-10-12,
 * wip/session-bd6d9df5 refused twice). One line, so the panel shows it whole.
 */
export function reviewerSaid(items: string): string {
  return oneLine('the reviewer said', items);
}

function reviewRefusal(base: Resolution, items: string): Resolution {
  if (base.ok) return base;
  const worker = /\[WORKER\]/i.test(items) ? splitFixItems(items).worker : [];
  return worker.length === 0 ? base : { ...base, returnToSession: worker.join('\n') };
}

function oneLine(who: string, text: string): string {
  const said = text.replace(/\s+/g, ' ').trim();
  if (said === '') return '';
  return ` -- ${who}: ${said.length > 500 ? `${said.slice(0, 500)}…` : said}`;
}

/**
 * The owner's stops by merge, in one JSON file, the newest 200 kept. An
 * unreadable file reads as empty and is rewritten: at worst one merge is tried again.
 */
export function mergeVerdicts(file: string): NonNullable<ResolverDeps['verdicts']> {
  type All = Record<string, { why: string; at: string }>;
  const read = async (): Promise<All> => JSON.parse(await readFile(file, 'utf8').catch((e: NodeJS.ErrnoException) => (e.code === 'ENOENT' ? '{}' : Promise.reject(e)))) as All;
  return {
    get: async (key) => (await read())[key]?.why ?? null,
    put: async (key, why) => {
      const all = await read().catch((): All => ({}));
      all[key] = { why, at: new Date().toISOString() };
      const kept = Object.entries(all).sort((a, b) => (a[1].at < b[1].at ? 1 : -1)).slice(0, 200);
      await writeFile(file, JSON.stringify(Object.fromEntries(kept), null, 1), 'utf8');
    },
  };
}

/** The last lines of a check's output that say something, CR-free. */
function tailLines(output: string, n: number): string {
  return output.replace(/\r/g, '').split('\n').filter((l) => l.trim() !== '').slice(-n).join('\n');
}

/** A merge by what it combines: the common ancestor and both tips. Null when git cannot say. */
async function mergeKey(dir: string): Promise<string | null> {
  const tips = await git(['rev-parse', 'HEAD', 'MERGE_HEAD'], dir);
  const base = await git(['merge-base', 'HEAD', 'MERGE_HEAD'], dir);
  if (tips.code !== 0 || base.code !== 0) return null;
  return [base.text, ...tips.text.split(/\s+/)].join(':');
}

/**
 * Who combines a merge: the house fixer whenever it is up (fix-it.ts
 * pickFixer -- one definition of that rule), passing over a vendor that ran
 * out of steps on this merge; with none other, the first up continues from
 * what is on disk. The router's order alone once decided it: GPT resolved a
 * one-hunk conflict three times on 2026-10-12 and Claude refused it as reviewer.
 */
export function resolverWorker(up: readonly string[], avoid: readonly string[]): string | undefined {
  return pickFixer(null, 'other', up.filter((id) => !avoid.includes(id))) ?? up[0];
}

export async function resolveConflict(
  deps: ResolverDeps,
  job: MergeJob,
  n: number,
  signal?: AbortSignal,
  options: { readonly conflict?: 'target' } = {},
): Promise<Resolution> {
  const repoRoot = await deps.repoRoot(job);
  const plannedDir = resolutionDir(repoRoot, job.id, n);
  const plannedBranch = resolvedBranch(job.branch, job.id, n);
  const cleanup = () => closeResolution(repoRoot, plannedDir, plannedBranch);
  const infra = (why: string): Resolution => ({ ok: false, why, infra: true, cleanup });
  const owner = (why: string): Resolution => ({ ok: false, why, infra: false, cleanup });

  let folder: Awaited<ReturnType<typeof openResolution>>;
  try {
    folder = await openResolution({ repoRoot, jobId: job.id, n, branch: job.branch, tip: job.tip, target: job.target, ...options });
  } catch (e) {
    return infra(`the merge could not be prepared: ${String((e as Error).message ?? e)}`);
  }
  const { dir } = folder;

  // The target moved and now merges clean into the copy: nothing to resolve.
  if (folder.conflicted.length === 0) return { ok: true, branch: folder.branch, cleanup };

  const files = folder.conflicted;
  const targetWins = options.conflict === 'target';
  // The same merge -- same ancestor, same two tips -- already put to the owner
  // is not combined and reviewed again only to repeat the same message
  // (Stvorio wip/session-49f21c53: three identical stops, 2026-10-23..25).
  const key = targetWins || deps.verdicts === undefined ? null : await mergeKey(dir);
  const before = key === null ? null : await deps.verdicts!.get(key).catch(() => null);
  if (before !== null) return owner(`${before} (the same merge was stopped before and was not tried again; it is tried when the branch or ${job.target} changes)`);
  const refuse = async (why: string): Promise<Resolution> => {
    // A lost record costs one repeated attempt, never a wrong merge.
    if (key !== null) await deps.verdicts!.put(key, why).catch((e: unknown) => console.log(`merge verdict for ${job.branch} not recorded: ${String(e)}`));
    return owner(why);
  };
  const { ours, theirs } = await sidesLog(dir, job.target, job.tip);
  const gitFile = await readFile(join(dir, '.git'), 'utf8').catch(() => null);
  let extra: string | undefined;
  let lastRefusal: 'markers' | 'checks' | 'review' | 'protected' = 'markers';
  let lastReview = '';
  let lastChecks = '';

  // Past the job's deadline nothing more may start here: the job is already
  // published as failed, and a late commit would land under no job at all.
  const stopped = () => infra('stopped: the merge job ran past its deadline');
  // A call, not a property read: the signal changes while this function waits.
  const late = (): boolean => signal?.aborted === true;
  const ranOut: string[] = [];
  // What a model that ran out of steps wrote is still on disk: it is screened
  // and staged with the next model's writes, never left out of either.
  const carried = new Set<string>();
  let handoff: string | undefined;
  let ranOutFinal: string | null = null;
  // What the last model left on disk was checked too: the stop says how it failed.
  const ranOutStop = (why: string) => infra(`${why}${oneLine('what was left on disk', (extra ?? '').split('\n')[0] ?? '')}`);
  for (let round = 1; round <= 2; round++) {
    if (late()) return stopped();
    if (ranOutFinal !== null) return ranOutStop(ranOutFinal);
    if (handoff !== undefined) {
      extra = extra === undefined ? handoff : `${handoff}\n\n${extra}`;
      handoff = undefined;
    }
    let e: Awaited<ReturnType<ResolverDeps['edit']>>;
    if (targetWins) {
      const picked = await git(['checkout', '--theirs', '--', ...files], dir);
      if (picked.code !== 0) return infra(`${job.target} could not be selected for the backmerge conflicts: ${picked.text}`);
      e = { report: `${job.target} kept for every conflict`, touched: [] };
    } else {
      e = await deps.edit(dir, resolverTask({ branch: job.branch, target: job.target, files, ours, theirs, ...(extra !== undefined ? { extra } : {}) }), signal, ranOut);
    }
    if ('unavailable' in e) return infra(`no model could combine the changes right now: ${e.unavailable}`);
    if ('exhausted' in e) {
      // An unfinished attempt, not an outage, and not a verdict either: the
      // checks and the reviewer judge what it left on disk like any round's
      // (two models' work was once given up unchecked, jobs ab948c23 and
      // d5779762). Only if that fails does another vendor go on from the
      // disk, and the round lost is not counted against it.
      for (const p of e.touched) carried.add(p);
      if (ranOut.length >= MAX_HANDOFFS) ranOutFinal = `${ranOutWho([...ranOut, e.by])} combining ${files.join(', ')}; last: ${e.exhausted.slice(0, 300)}`;
      else {
        ranOut.push(e.by);
        handoff = handoffNote(e.by, e.exhausted);
        round--;
      }
      extra = undefined;
      e = { report: e.exhausted, touched: e.touched };
    }
    const said = UNRESOLVABLE.exec(e.report);
    if (said !== null) return refuse(said[1]?.trim() ?? 'the two changes contradict each other');

    // git's own pointer file for this folder: a model that rewrote it could
    // point the commit at another repository.
    if ((await readFile(join(dir, '.git'), 'utf8').catch(() => null)) !== gitFile) {
      return infra('the resolving model changed git\'s own files; the attempt was discarded');
    }
    const touched = [...new Set([...carried, ...e.touched].map((p) => relative(dir, p)))];
    const forbidden = touched.filter(isProtected);
    if (forbidden.length > 0) {
      lastRefusal = 'protected';
      extra = `Round ${round} edited files a resolution may not change: ${forbidden.join(', ')}. Restore them and combine only the source.`;
      await git(['checkout', 'HEAD', '--', ...forbidden.filter((f) => !f.startsWith('node_modules') && f !== '.git')], dir);
      // Put back, so no longer carried: the next round is judged on its own.
      for (const p of [...carried]) if (forbidden.includes(relative(dir, p))) carried.delete(p);
      continue;
    }
    const staged = [...new Set([...files, ...touched])];
    const markers = await leftoverMarkers(dir, staged);
    if (markers.length > 0) {
      if (targetWins) return infra(`git left conflict markers after selecting ${job.target}: ${markers.join(', ')}`);
      lastRefusal = 'markers';
      extra = `Round ${round} left conflict markers in: ${markers.join(', ')}. Remove them.`;
      continue;
    }

    if (late()) return stopped();
    // Dependencies exist only while the proof runs: a model never sees them
    // as files it could "fix", and nothing it writes reaches the real ones.
    const nm = await linkNodeModules(repoRoot, dir).catch((err: unknown) => `failed: ${String(err)}`);
    if (nm === 'install') {
      const i = await deps.install(dir);
      if (!i.ok) return infra(`the checks could not run: installing dependencies failed (${i.output.split('\n').slice(-2).join(' ')})`);
    } else if (typeof nm === 'string' && nm.startsWith('failed')) {
      return infra(`the checks could not run: ${nm}`);
    }
    let p: Awaited<ReturnType<ResolverDeps['proof']>>;
    try {
      p = await deps.proof(dir);
    } finally {
      unlinkNodeModules(dir);
    }
    if (!p.ok) {
      if (/^unavailable/i.test(p.why)) return infra(`the checks could not run: ${p.why}`);
      lastRefusal = 'checks';
      lastChecks = `the proof fails: ${tailLines(p.output, 4)}`;
      if (targetWins) return owner(`the ${job.target}-side backmerge fails the checks${oneLine('after the merge', lastChecks)}`);
      extra = `The combined code does not pass the repository's checks:\n${p.output.split('\n').slice(-40).join('\n')}\nFix the combination (not the tests).`;
      continue;
    }

    // The script tests of the merged files, on the merged files: the proof
    // runs none of them (a .ps1 conflict was "proven" by a typecheck).
    const tests = await scriptTestsFor(dir, staged);
    const runTest = deps.scriptTest;
    const ran: string[] = runTest === undefined && tests.length > 0 ? [`NOT RUN (this machine cannot run them): ${tests.join(', ')}`] : [];
    let red: string | null = null;
    for (const t of tests) {
      if (runTest === undefined) break;
      if (late()) return stopped();
      const s = await runTest(dir, t);
      if (!s.ok) {
        red = `${t} FAILS after the merge. Its output:\n${tailLines(s.output, 40)}`;
        lastChecks = `${t} fails after the merge: ${tailLines(s.output, 6)}`;
        break;
      }
      ran.push(`${t}: PASS\n${tailLines(s.output, 15)}`);
    }
    if (red !== null) {
      lastRefusal = 'checks';
      if (targetWins) return owner(`the ${job.target}-side backmerge fails a script test${oneLine('after the merge', lastChecks)}`);
      extra = `The combined code passes the proof, but a script test of the merged files fails AFTER the merge:\n${red}\nFix the combination (not the test).`;
      continue;
    }

    // Stage exactly what will be committed, and review exactly that -- against
    // both sides, with the script tests it passed.
    const add = await git(['add', '--', ...staged], dir);
    if (add.code !== 0) return infra(`the resolution could not be staged: ${add.text}`);
    const r = targetWins
      ? { pass: true as const }
      : await deps.review(job, [
        `### Script tests run on the merged files\n${ran.length > 0 ? ran.join('\n\n') : 'none: no scripts/test-*.ps1 names a file this merge commits'}`,
        await bothSidesDiff(dir, job.target, staged, 12_000),
      ].join('\n\n').slice(0, 60_000), staged);
    if ('error' in r) return infra(`the combined result could not be reviewed: ${r.error}`);
    if (!r.pass) {
      lastRefusal = 'review';
      lastReview = r.items;
      extra = `A reviewer from another vendor did not accept the combination:\n${r.items}`;
      await git(['reset', '-q'], dir);
      continue;
    }

    // Accepted: the daemon commits the merge, never the model.
    if (late()) return stopped();
    const c = await git(['commit', '--no-edit'], dir);
    if (c.code !== 0) return infra(`the resolution could not be committed: ${c.text}`);
    return { ok: true, branch: folder.branch, cleanup };
  }

  // A reviewer or the checks still refusing may be a real contradiction the
  // owner should see. A model that would not finish the job is not his
  // decision -- that is a failed attempt, with the reason.
  if (ranOutFinal !== null) return ranOutStop(ranOutFinal);
  if (lastRefusal === 'review') {
    const why = `the combined result was not accepted by the reviewer after a fix round${reviewerSaid(lastReview)}`;
    return reviewRefusal(await refuse(why), lastReview);
  }
  if (lastRefusal === 'checks') return refuse(`the combined code still fails the checks after a fix round${oneLine('after the merge', lastChecks)}`);
  return infra(lastRefusal === 'protected' ? 'the model kept editing files a merge may not change' : 'the model left conflict markers after two rounds');
}

/**
 * Files that DEFINE what passing means. A red fix ("make the checks pass") may
 * never change them: weakening the check is the cheapest way to green
 * (silent-failure-hunter H5, 2026-10-06).
 */
export function isCheckConfig(rel: string): boolean {
  const p = rel.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
  const base = p.split('/').pop() ?? p;
  return (
    /^tsconfig[^/]*\.json$/.test(base) ||
    /^(vitest|vite|jest|playwright)\.config\.[cm]?[jt]s$/.test(base) ||
    /^(\.eslintrc.*|eslint\.config\.[cm]?[jt]s)$/.test(base) ||
    /^scripts\/check-[^/]+\.[cm]?[jt]s$/.test(p) ||
    p.startsWith('src/test/') ||
    /(^|\/)setup-?tests?\.[cm]?[jt]sx?$/.test(p)
  );
}

export function isTestFile(rel: string): boolean {
  return /\.(test|spec)\.[cm]?[jt]sx?$/.test(rel.replace(/\\/g, '/'));
}

/**
 * What the folder ACTUALLY changed against HEAD -- read from git, never from
 * what the model says it touched: writes through a shell or formatter are not
 * reported, and an edit from an earlier round is still on disk.
 */
async function changedFiles(dir: string): Promise<string[] | null> {
  // porcelain v2: no line starts with a space. v1's " M path" lost its leading
  // space to the git helper's trim and the first path came out cut short.
  // -z: paths raw (no octal escapes for non-ASCII names), records split on NUL.
  const s = await git(['status', '--porcelain=v2', '-z', '-uall', '--no-renames'], dir);
  if (s.code !== 0) return null;
  const paths: string[] = [];
  for (const l of s.text.split('\0')) {
    if (l.startsWith('? ')) paths.push(l.slice(2));
    else if (l.startsWith('1 ')) paths.push(l.split(' ').slice(8).join(' '));
    else if (l.startsWith('u ')) paths.push(l.split(' ').slice(10).join(' '));
  }
  return paths
    .map((p) => p.trim())
    .filter((p) => p !== '' && p !== 'node_modules' && !p.startsWith('node_modules/') && p !== '.proof-green');
}

/** A path as a model writes it in a TEST CHANGE line: `x`, "x", ./x, x: -> x. */
function normalizeClaimed(p: string): string {
  return p.replace(/\\/g, '/').replace(/^[`'"]+|[`'",:;.]+$/g, '').replace(/^\.\//, '');
}

/** Put protected files back exactly as HEAD has them (a NEW file is removed). */
async function restore(dir: string, files: readonly string[]): Promise<void> {
  for (const f of files) {
    if (f === '.git' || f.startsWith('node_modules')) continue;
    const tracked = await git(['cat-file', '-e', `HEAD:${f}`], dir);
    if (tracked.code === 0) await git(['checkout', 'HEAD', '--', f], dir);
    else await rm(join(dir, f), { force: true });
  }
}

export function fixTask(o: {
  readonly branch: string;
  readonly target: string;
  readonly phase: string;
  readonly files: readonly string[];
  readonly ours: string;
  readonly log: string;
  readonly extra?: string;
}): string {
  return [
    `${o.branch} merges into ${o.target} without conflicts, but the MERGED code fails the repository's ${o.phase || 'checks'}. This folder holds exactly that merged code. Make it pass.`,
    ``,
    `Branch being merged: ${o.branch}. Its commits:`,
    o.ours || '(none listed)',
    ``,
    ...(o.files.length > 0 ? [`Failing test files:`, ...o.files.map((f) => `- ${f}`), ``] : []),
    `The end of the failing output:`,
    o.log,
    ``,
    `Rules:`,
    `- Fix the CODE so the branch's intent and everything already on ${o.target} both work. Read the failing tests, the code they cover, and what the branch changed.`,
    `- Never edit node_modules, package.json, package-lock.json, the proof scripts, tsconfig/vite/vitest/eslint config, or test setup files.`,
    `- Change a test file only when the branch deliberately changed the behaviour it checks. For each test file you change, add one line to your report:`,
    `  TEST CHANGE: <path> -- <why the new expectation is the intended behaviour>`,
    `  A test file changed without that line is reverted. Never delete, skip or loosen a test.`,
    `- If passing would mean undoing what the branch is for, do not undo it: end your report with one line`,
    `  UNRESOLVABLE: <one plain sentence a non-programmer can decide on>`,
    ...(o.extra !== undefined ? [``, o.extra] : []),
  ].join('\n');
}

/**
 * The merge is clean but the merged code is red (mq.ps1 exit 30, 2026-10-06).
 * Same folder, same rules as a conflict: a copy with the target merged in, a
 * model edits, the checks must pass, another vendor reviews exactly what is
 * committed, the daemon commits. The copy then lands through mq.ps1, which runs
 * its full proof and build on it again -- nothing here can put red code on the
 * target by itself.
 *
 * `from` is what actually landed red: the branch, or a conflict-resolved copy of
 * it (a fix built on the bare branch would re-open the same conflict).
 *
 * Before any model runs, the checks run on the copy as it is: green there means
 * the red was the machine or an order-dependent test, and the copy goes back to
 * mq unchanged (`edited: false`, so the owner is never told a model tried).
 */
export async function fixRedIntegration(deps: ResolverDeps, job: MergeJob, n: number, red: RedIntegration, signal?: AbortSignal, from?: string): Promise<Resolution> {
  const repoRoot = await deps.repoRoot(job);
  const plannedDir = resolutionDir(repoRoot, job.id, n);
  const plannedBranch = resolvedBranch(job.branch, job.id, n);
  const cleanup = () => closeResolution(repoRoot, plannedDir, plannedBranch);
  let log = red.log;
  let report = '';
  const failure = (why: string, infra: boolean): Extract<Resolution, { readonly ok: false }> => ({
    ok: false, why, infra, cleanup, fixerDiagnostics: { report, checksTail: log },
  });
  const infra = (why: string) => failure(why, true);
  const owner = (why: string) => failure(why, false);
  const stopped = () => infra('stopped: the merge job ran past its deadline');
  const late = (): boolean => signal?.aborted === true;

  if (red.phase === 'build' && deps.build === undefined) {
    return infra('the merged code fails its build, and this machine cannot run the build to check a fix');
  }
  try {
    let tip = job.tip;
    if (from !== undefined && from !== job.branch) {
      const r = await git(['rev-parse', '--verify', `${from}^{commit}`], repoRoot);
      if (r.code !== 0) return infra(`the copy that landed red (${from}) could not be read: ${r.text}`);
      tip = r.text.trim();
    }
    let folder: Awaited<ReturnType<typeof openResolution>>;
    try {
      folder = await openResolution({ repoRoot, jobId: job.id, n, branch: job.branch, tip, target: job.target });
    } catch (e) {
      return infra(`the merged code could not be prepared for a fix: ${String((e as Error).message ?? e)}`);
    }
    const { dir } = folder;
    if (folder.conflicted.length > 0) {
      return infra(`${job.target} moved and now conflicts with ${job.branch}; this fix attempt was dropped`);
    }

    /** The checks with dependencies linked only for their duration; the build too when the build was red. */
    const check = async (): Promise<{ readonly ok: true } | { readonly ok: false; readonly output: string } | Resolution> => {
      const nm = await linkNodeModules(repoRoot, dir).catch((err: unknown) => `failed: ${String(err)}`);
      if (nm === 'install') {
        const i = await deps.install(dir);
        if (!i.ok) return infra(`the checks could not run: installing dependencies failed (${i.output.split('\n').slice(-2).join(' ')})`);
      } else if (typeof nm === 'string' && nm.startsWith('failed')) {
        return infra(`the checks could not run: ${nm}`);
      }
      try {
        const p = await deps.proof(dir);
        if (!p.ok) {
          if (/^unavailable/i.test(p.why)) return infra(`the checks could not run: ${p.why}`);
          return { ok: false, output: p.output };
        }
        if (red.phase === 'build' && deps.build !== undefined) {
          const b = await deps.build(dir);
          if (!b.ok) return { ok: false, output: b.output };
        }
        return { ok: true };
      } finally {
        unlinkNodeModules(dir);
      }
    };
    const isResolution = (x: unknown): x is Resolution => typeof x === 'object' && x !== null && 'cleanup' in x;

    if (late()) return stopped();
    const first = await check();
    if (isResolution(first)) return first;
    if (first.ok) return { ok: true, branch: folder.branch, cleanup, edited: false };

    const sides = await sidesLog(dir, job.target, tip).catch(() => ({ ours: '', theirs: '' }));
    const gitFile = await readFile(join(dir, '.git'), 'utf8').catch(() => null);
    log = first.output.split('\n').slice(-60).join('\n') || log;
    let extra: string | undefined;
    let lastRefusal: 'nothing' | 'checks' | 'review' | 'protected' = 'nothing';
    let lastReview = '';
    let rechecked = false;
    // Justifications accumulate: a test changed (and justified) in round 1 is
    // still on disk in round 2, whose report need not repeat the line.
    const justified = new Set<string>();
    const ranOut: string[] = [];
    let handoff: string | undefined;
    let ranOutFinal: string | null = null;
    const ranOutStop = (why: string) => infra(`${why}${oneLine('what was left on disk', (extra ?? '').split('\n')[0] ?? '')}`);
    for (let round = 1; round <= 2; round++) {
      if (late()) return stopped();
      if (ranOutFinal !== null) return ranOutStop(ranOutFinal);
      if (handoff !== undefined) {
        extra = extra === undefined ? handoff : `${handoff}\n\n${extra}`;
        handoff = undefined;
      }
      let e = await deps.edit(dir, fixTask({ branch: job.branch, target: job.target, phase: red.phase, files: red.files, ours: sides.ours, log, ...(extra !== undefined ? { extra } : {}) }), signal, ranOut);
      if ('unavailable' in e) return infra(`no model could fix the merged code right now: ${e.unavailable}`);
      if ('exhausted' in e) {
        // Out of steps is not a verdict: what it left on disk is screened,
        // checked and reviewed like any round's, and lands if it passes.
        // changedFiles() reads the folder from git, so a failed attempt's
        // edits are staged with the next model's work.
        if (ranOut.length >= MAX_HANDOFFS) ranOutFinal = `${ranOutWho([...ranOut, e.by])} fixing the merged code; last: ${e.exhausted.slice(0, 300)}`;
        else {
          ranOut.push(e.by);
          handoff = handoffNote(e.by, e.exhausted);
          round--;
        }
        extra = undefined;
        e = { report: e.exhausted, touched: e.touched };
      }
      report = e.report;
      const said = UNRESOLVABLE.exec(report);
      if (said !== null) return owner(said[1]?.trim() ?? 'making the checks pass would undo what the branch is for');
      if ((await readFile(join(dir, '.git'), 'utf8').catch(() => null)) !== gitFile) {
        return infra('the fixing model changed git\'s own files; the attempt was discarded');
      }
      const changed = await changedFiles(dir);
      if (changed === null) return infra('git could not say what the fix changed');
      for (const m of e.report.matchAll(/^\s*TEST CHANGE:\s*(\S+)/gm)) justified.add(normalizeClaimed(m[1] ?? ''));
      const forbidden = changed.filter((f) => isProtected(f) || isCheckConfig(f) || (isTestFile(f) && !justified.has(f)));
      if (forbidden.length > 0) {
        lastRefusal = 'protected';
        extra = `Round ${round} changed files a fix may not change (or a test file without a TEST CHANGE line): ${forbidden.join(', ')}. They were put back. Fix only the source, or justify each test change.`;
        await restore(dir, forbidden);
        continue;
      }
      if (changed.length === 0) {
        // The model may be right that nothing needs changing: a red that came
        // from the machine (load, test order) is not in the code. So the checks
        // are asked again, once, as they are before any model runs. Measured
        // 2026-11-20, job f364f3db: stopped here with the checks never re-run,
        // and the same tip landed untouched 85 minutes later (job a8a0b13c).
        if (!rechecked) {
          rechecked = true;
          if (late()) return stopped();
          const again = await check();
          if (isResolution(again)) return again;
          if (again.ok) return { ok: true, branch: folder.branch, cleanup, edited: false };
          log = again.output.split('\n').slice(-60).join('\n') || log;
        }
        lastRefusal = 'nothing';
        extra = `Round ${round} changed no file. The checks were run again on this folder as it is and still fail (the output above is the newest). Change the code.`;
        continue;
      }

      if (late()) return stopped();
      const p = await check();
      if (isResolution(p)) return p;
      if (!p.ok) {
        lastRefusal = 'checks';
        log = p.output.split('\n').slice(-60).join('\n');
        extra = `After round ${round} the checks still fail (the output above is the newest). Fix the code, not the tests.`;
        continue;
      }

      // The checks themselves may write (a snapshot filled in, a generated file):
      // anything new since the screening above was never screened -- refuse.
      const after = await changedFiles(dir);
      if (after === null) return infra('git could not say what the checks changed');
      const appeared = after.filter((f) => !changed.includes(f));
      if (appeared.length > 0) {
        return infra(`running the checks changed files nobody screened (${appeared.slice(0, 3).join(', ')}); the fix was not committed`);
      }
      // Stage EVERYTHING the folder changed: that is exactly what the checks saw.
      // The files are NAMED (the screened list), not "everything minus two
      // excluded folders": git 2.54 treats an excluded-but-ignored pathspec
      // as an explicitly named ignored path and refuses the whole add
      // (measured 2026-10-16, "paths are ignored by one of your .gitignore").
      if (after.length > 0) {
        const add = await git(['add', '-A', '--', ...after], dir);
        if (add.code !== 0) return infra(`the fix could not be staged: ${add.text}`);
      }
      const diff = await git(['diff', '--cached', 'HEAD'], dir);
      if (diff.code !== 0) return infra(`the fix could not be read back for review: ${diff.text}`);
      const tests = changed.filter(isTestFile);
      const r = await deps.review(
        job,
        `### The fix against the merged code (git diff --cached HEAD)\n${diff.text}`.slice(0, 60_000),
        changed,
        `${job.branch} merged cleanly into ${job.target} but the merged code failed its ${red.phase || 'checks'}${red.files.length > 0 ? ` (${red.files.join(', ')})` : ''}. This change makes them pass. Check that it fixes the CODE, keeps what the branch is for, and changes nothing unrelated.` +
          (tests.length > 0
            ? ` It also changes test files (${tests.join(', ')}); accept that only if each new expectation is the behaviour the branch deliberately introduced, never a loosened or skipped test.`
            : ' It changes no test file.'),
      );
      if ('error' in r) return infra(`the fix could not be reviewed: ${r.error}`);
      if (!r.pass) {
        lastRefusal = 'review';
        lastReview = r.items;
        extra = `A reviewer from another vendor did not accept the fix:\n${r.items}`;
        await git(['reset', '-q'], dir);
        continue;
      }
      if (late()) return stopped();
      const c = await git(['commit', '-q', '-m', `fix: make ${job.branch} pass the checks after merging ${job.target}`], dir);
      if (c.code !== 0) return infra(`the fix could not be committed: ${c.text}`);
      return { ok: true, branch: folder.branch, cleanup, edited: true };
    }

    if (ranOutFinal !== null) return ranOutStop(ranOutFinal);
    if (lastRefusal === 'review') {
      const why = `the fix for the failing checks was not accepted by the reviewer after a second round${reviewerSaid(lastReview)}`;
      return reviewRefusal(owner(why), lastReview);
    }
    if (lastRefusal === 'checks') {
      const why = `the merged code still fails its ${red.phase || 'checks'} after two fix rounds${red.files.length > 0 ? ` (${red.files.slice(0, 3).join(', ')})` : ''}`;
      // The author session used to get only `why` and started by guessing (job c61d9529, 2026-12-10).
      return {
        ...owner(why),
        returnToSession:
          `${job.branch} → ${job.target} stopped: ${why}. The newest failing output of the checks on the merged code:\n${log.slice(-4000)}\n\n` +
          `If this red is the machine (a timeout, a test that depends on load or timing), show it with a measurement and make the test independent of load; otherwise fix the cause. ` +
          `Then prove it on this session's branch, commit the named files and submit_merge (into the integration branch); the queue takes it from there.`,
      };
    }
    // 'nothing' is only reached after the recheck above came back red.
    return infra(lastRefusal === 'protected' ? 'the model kept changing files a fix may not change' : 'the checks failed again when re-run, and the model did not change any file');
  } catch (e) {
    // Every throw still carries the cleanup, so the copy never outlives the job.
    return infra(`the fix stopped: ${String((e as Error).message ?? e)}`);
  }
}

