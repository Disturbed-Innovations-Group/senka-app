/**
 * Independent verification: another vendor writes a test, Senka runs it.
 *
 * The supervisor reads a DIGEST and answers in prose; it has no tools
 * (supervisor.ts: "you do not run tools"). "Tests passed" can still hide a
 * requirement nobody tested, and a reviewer that only reads cannot find that.
 *
 * So after a supervised turn passes review, a model from a DIFFERENT vendor
 * than the worker is given the task and the changed files, in a throwaway copy
 * of exactly this state, and writes ONE test aimed at the requirement most
 * likely to have been missed. It may write files; it may NOT run anything.
 * Senka runs the command it names, and the EXIT CODE is the verdict -- never
 * the verifier's own words about it.
 *
 * What makes the verdict trustworthy (each one a failure the silent-failure
 * review found in the first version):
 *   - the verifier may change exactly ONE file, the test it names. Touching the
 *     code under test (a stub that makes its own test pass) is "unavailable";
 *   - the command must be a test runner on that file -- no `;`, `|`, `&&`,
 *     `cd`, `$(...)` -- because it runs outside the policy gate;
 *   - a run that could not really happen (timeout, command not found, a
 *     missing PACKAGE) is "unavailable", not a failed test: the worker is only
 *     sent to fix its code when the test itself fails;
 *   - node_modules is linked in only AFTER the verifier has finished writing,
 *     so nothing it writes can land in the real dependencies through the link,
 *     and it is unlinked BEFORE the copy is removed -- if unlinking fails the
 *     copy is left in place and said, never deleted through the junction.
 */

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, symlink, unlink, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, normalize, isAbsolute } from 'node:path';
import { runProcess, killedMessage } from './proc.ts';
import { findBash } from './shell.ts';
import { gitBin } from './git-bin.ts';

export type VerifyVerdict =
  | { readonly kind: 'pass'; readonly command: string; readonly test: string; readonly output: string }
  | { readonly kind: 'fail'; readonly command: string; readonly test: string; readonly output: string }
  | { readonly kind: 'unavailable'; readonly why: string };

function git(args: readonly string[], cwd: string, env?: NodeJS.ProcessEnv): Promise<{ code: number; out: string; err: string }> {
  return new Promise((done) => {
    const child = spawn(gitBin(), [...args], { cwd, windowsHide: true, env: env ?? process.env });
    let out = '';
    let err = '';
    child.stdout.on('data', (d: Buffer) => (out += d.toString()));
    child.stderr.on('data', (d: Buffer) => (err += d.toString()));
    child.on('error', (e) => done({ code: -1, out, err: e.message }));
    child.on('close', (code) => done({ code: code ?? -1, out: out.trim(), err: err.trim() }));
  });
}

/**
 * A commit holding the work folder exactly as it is -- tracked edits, staged
 * edits and untracked (non-ignored) files -- without touching the real index.
 * `node_modules` is kept OUT even when it is a link, which `node_modules/` in
 * .gitignore does not match (the pattern with a slash matches directories).
 */
export async function snapshotCommit(dir: string): Promise<string> {
  const scratch = await mkdtemp(join(tmpdir(), 'senka-verify-index-'));
  const env = { ...process.env, GIT_INDEX_FILE: join(scratch, 'index') };
  try {
    const head = await git(['rev-parse', 'HEAD'], dir);
    if (head.code !== 0) throw new Error(`no HEAD in ${dir}: ${head.err}`);
    for (const args of [['read-tree', 'HEAD'], ['add', '-A'], ['rm', '--cached', '-r', '-q', '--ignore-unmatch', 'node_modules']]) {
      const r = await git(args, dir, env);
      if (r.code !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.err}`);
    }
    const tree = await git(['write-tree'], dir, env);
    if (tree.code !== 0) throw new Error(`git write-tree failed: ${tree.err}`);
    const commit = await git(['commit-tree', tree.out, '-p', head.out, '-m', 'senka verify snapshot'], dir, env);
    if (commit.code !== 0) throw new Error(`git commit-tree failed: ${commit.err}`);
    return commit.out;
  } finally {
    await rm(scratch, { recursive: true, force: true }).catch((e: unknown) => console.error(`verify: scratch index not removed: ${String(e)}`));
  }
}

function lastTagged(report: string, tag: string): string | null {
  const lines = report.split(/\r?\n/).map((l) => l.trim());
  const re = new RegExp(`^\`?${tag}:\\s*(.+?)\`?$`);
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = re.exec(lines[i] ?? '');
    if (m?.[1] !== undefined && m[1].trim() !== '') return m[1].trim().replace(/^`|`$/g, '');
  }
  return null;
}

/** The command the verifier asked Senka to run: the LAST `RUN:` line of its report. */
export function parseRun(report: string): string | null {
  return lastTagged(report, 'RUN');
}

/** The TEST file the verifier wrote: the LAST `TEST:` line. */
export function parseTest(report: string): string | null {
  return lastTagged(report, 'TEST');
}

const slash = (p: string): string => normalize(p).split('\\').join('/').replace(/^\.\//, '');

/** Runners the verifier may name. Anything else is refused, not attempted. */
const RUNNERS: ReadonlySet<string> = new Set(['node', 'npx', 'pytest', 'python', 'python3', 'deno', 'bun', 'vitest', 'jest']);

/**
 * Why a RUN command may not be run, or null when it may.
 *
 * It runs OUTSIDE the policy gate, written by a model, so it is held to a
 * shape: one test runner, on the named test file, nothing chained.
 */
export function runCommandProblem(command: string, test: string): string | null {
  if (/[;&|`$<>\n\r]/.test(command)) return 'the command chains or redirects (; & | ` $ < >) -- only a single test-runner call is run';
  if (/(^|\s)cd(\s|$)/.test(command)) return 'the command changes directory';
  if (command.includes('..')) return 'the command reaches outside the copy (..)';
  const first = command.trim().split(/\s+/)[0] ?? '';
  if (!RUNNERS.has(first)) return `"${first}" is not a test runner Senka will run (${[...RUNNERS].join(', ')})`;
  if (!slash(command).includes(slash(test))) return `the command does not run the named test (${test})`;
  return null;
}

/**
 * A failure that says nothing about the work: the test could not really run.
 * A missing PACKAGE (a bare specifier) is the environment; a missing RELATIVE
 * module can be the very file the work was supposed to create, so it stays a
 * real failure.
 */
export function environmentFailure(code: number, output: string, killed: string | null): string | null {
  if (killed !== null) return killed;
  if (code === 126 || code === 127) return `the runner could not start (exit ${code})`;
  if (/command not found|is not recognized as an internal or external command/i.test(output)) return 'the runner was not found';
  const pkg = /Cannot find (?:module|package) '([^'.\/][^']*)'/.exec(output);
  if (pkg !== null && !isAbsolute(pkg[1] ?? '')) return `a dependency is missing in the copy (${pkg[1]})`;
  if (/No test files? found/i.test(output)) return 'the runner found no test';
  return null;
}

export function verifierTask(input: { task: string; files: readonly string[] }): string {
  return [
    'You are an INDEPENDENT VERIFIER. Another model (from a different vendor) just did this task:',
    '',
    input.task.slice(0, 6000),
    '',
    `Files it changed: ${input.files.slice(0, 40).join(', ') || '(none listed)'}`,
    '',
    'This folder is a private copy of its work. Read the changed files and the existing tests, then write ONE',
    'focused test aimed at the requirement most likely to have been MISSED or broken -- not one that restates',
    'what is obviously there. Use the test framework and naming the project already uses.',
    'Write ONLY that one test file. Do not change any other file: a test that passes because you changed the',
    'code is not a verification, and it will be discarded. You cannot run anything.',
    '',
    'Then call done. The LAST two lines of your report must be exactly:',
    'TEST: <path of the test file you wrote, relative to this folder>',
    'RUN: <ONE test-runner command on that file, no ; | && or cd -- e.g. node --test src/x.test.ts>',
  ].join('\n');
}

export interface VerifyOptions {
  /** The worker's folder: the state to verify. */
  readonly workDir: string;
  readonly task: string;
  readonly files: readonly string[];
  /** Runs the verifier model in `dir` with write access (the daemon's delegate). */
  readonly runVerifier: (dir: string, task: string) => Promise<{ report: string }>;
  readonly timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 5 * 60_000;

/** Paths git reports as changed in the copy, relative, forward slashes. */
async function changedIn(copy: string): Promise<string[] | null> {
  const r = await git(['-c', 'core.quotepath=false', 'status', '--porcelain=v1', '-uall'], copy);
  if (r.code !== 0) return null;
  const out: string[] = [];
  for (const raw of r.out.split('\n')) {
    const m = /^[ MTADRCU?!]{1,2} (.+)$/.exec(raw.replace(/\r$/, ''));
    const p = m?.[1]?.split(' -> ').pop()?.replace(/^"|"$/g, '');
    if (p !== undefined && p !== '') out.push(slash(p));
  }
  return out;
}

export async function verify(opts: VerifyOptions): Promise<VerifyVerdict> {
  let commit: string;
  try {
    commit = await snapshotCommit(opts.workDir);
  } catch (e) {
    return { kind: 'unavailable', why: `could not snapshot the work: ${(e as Error).message}` };
  }

  const parent = await mkdtemp(join(tmpdir(), 'senka-verify-'));
  const copy = join(parent, 'copy');
  const added = await git(['worktree', 'add', '--detach', copy, commit], opts.workDir);
  if (added.code !== 0) {
    await rm(parent, { recursive: true, force: true }).catch((e: unknown) => console.error(`verify: ${parent} not removed: ${String(e)}`));
    return { kind: 'unavailable', why: `could not make the verification copy: ${added.err}` };
  }

  const modules = join(resolve(opts.workDir), 'node_modules');
  const linked = join(copy, 'node_modules');
  let junction = false;
  let verdict: VerifyVerdict;
  try {
    verdict = await (async (): Promise<VerifyVerdict> => {
      const asked = await opts.runVerifier(copy, verifierTask({ task: opts.task, files: opts.files }));
      // A delegate that ran out of steps says so in front of its report; what
      // follows may be half a test, so it is not run.
      if (/^\[the sub-task ended as/.test(asked.report)) return { kind: 'unavailable', why: `the verifier did not finish: ${asked.report.slice(0, 200)}` };
      const command = parseRun(asked.report);
      const test = parseTest(asked.report);
      if (command === null || test === null) return { kind: 'unavailable', why: 'the verifier named no TEST and RUN' };
      if (isAbsolute(test) || slash(test).startsWith('..')) return { kind: 'unavailable', why: `the test path is outside the copy: ${test}` };

      // Exactly one file changed, and it is the named test.
      const changed = await changedIn(copy);
      if (changed === null) return { kind: 'unavailable', why: 'could not read what the verifier changed' };
      const others = changed.filter((p) => p !== slash(test));
      if (!changed.includes(slash(test))) return { kind: 'unavailable', why: `the named test ${test} was not written` };
      if (others.length > 0) return { kind: 'unavailable', why: `the verifier changed files other than its test (${others.slice(0, 5).join(', ')}) -- its result is discarded` };

      const problem = runCommandProblem(command, test);
      if (problem !== null) return { kind: 'unavailable', why: `RUN refused: ${problem}` };

      const bash = findBash();
      if (bash === null) return { kind: 'unavailable', why: "no bash to run the verifier's command" };

      // Linked only now, after the verifier's last write.
      if (existsSync(modules) && !existsSync(linked)) {
        await symlink(modules, linked, 'junction');
        junction = true;
      }

      const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
      // -c, not -lc: a login shell would load the owner's profile into a
      // command a model wrote.
      const out = await runProcess(bash, ['-c', command], { cwd: copy, timeoutMs });
      const killed = killedMessage(out, timeoutMs);
      const testText = await readFile(join(copy, test), 'utf8').catch(() => '');
      const output = `${killed !== null ? `[${killed}]\n` : ''}${out.text.slice(-4000)}`;
      const shown = testText === '' ? test : `${test}\n---\n${testText.slice(0, 6000)}`;
      if (out.code === 0 && killed === null) return { kind: 'pass', command, test: shown, output };
      const env = environmentFailure(out.code, out.text, killed);
      if (env !== null) return { kind: 'unavailable', why: `the test could not really run (${env}): ${out.text.slice(-500)}` };
      return { kind: 'fail', command, test: shown, output };
    })();
  } catch (e) {
    verdict = { kind: 'unavailable', why: `verification failed to run: ${(e as Error).message}` };
  }

  // Cleanup. The junction FIRST, by unlink; if that fails, the copy is LEFT --
  // a recursive removal that followed the junction would empty the real
  // node_modules -- and the verdict says where it is.
  if (junction) {
    const gone = await unlink(linked).then(
      () => true,
      (e: unknown) => {
        console.error(`verify: could not unlink the node_modules link at ${linked}: ${String(e)} -- copy LEFT in place`);
        return false;
      },
    );
    if (!gone) {
      const note = ` [verification copy left at ${copy}: its node_modules link could not be removed safely]`;
      return verdict.kind === 'unavailable' ? { ...verdict, why: verdict.why + note } : { ...verdict, output: verdict.output + note };
    }
  }
  const removed = await git(['worktree', 'remove', '--force', copy], opts.workDir);
  if (removed.code !== 0) console.error(`verify: worktree remove failed for ${copy}: ${removed.err}`);
  await rm(parent, { recursive: true, force: true }).catch((e: unknown) => console.error(`verify: ${parent} not removed: ${String(e)}`));
  const pruned = await git(['worktree', 'prune'], opts.workDir);
  if (pruned.code !== 0) console.error(`verify: worktree prune failed: ${pruned.err}`);
  return verdict;
}

/** What the worker is told when the verifier's test fails. */
export function verifyFixTask(v: Extract<VerifyVerdict, { kind: 'fail' }>, verifier: string, round: number, max: number): string {
  return [
    `Independent verification, fix round ${round} of ${max}. A model from a different vendor (${verifier}) wrote a test`,
    'against your work in a private copy, and it FAILS when run:',
    '',
    `Command: ${v.command}`,
    'Test:',
    v.test,
    '',
    'Output (end):',
    v.output,
    '',
    'Either fix the code so this requirement holds, or -- if the test itself is wrong -- say exactly why in your report.',
    'Then prove it (run the checks) and call done.',
  ].join('\n');
}
