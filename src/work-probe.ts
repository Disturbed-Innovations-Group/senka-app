/**
 * Did a shell command change the work folder?
 *
 * The prose-ending gate (agent-loop.ts) counts a run as WORK once it has
 * changed files, and until 2026-09-25 only `write` and `edit` counted. A model
 * that edits through the shell -- `sed -i`, a script, `git commit` -- left the
 * run looking like a conversation, so "next: phase 2" after shell-only work
 * skipped both the promise check and the proof. GPT does most of its editing
 * this way, so the hole was widest on exactly the non-Claude workers Senka
 * exists to run (TODO -151).
 *
 * The probe is git's own view of the folder: every porcelain line, plus size
 * and mtime of each path it names. A command that edits a tracked file, adds
 * one, deletes one or commits changes this fingerprint; `git status`, `ls` and
 * a test run that writes only ignored output do not.
 *
 * Null when git cannot answer (not a repository, git missing, or slower than
 * PROBE_TIMEOUT_MS): the caller then learns nothing, which is the honest
 * reading -- it never guesses "changed". The caller says so once per run.
 */

import { spawn, execFile } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { gitBin } from './git-bin.ts';
import { statements } from './outside-paths.ts';

/** A probe that takes longer than this is abandoned: it sits between every two tool calls. */
export const PROBE_TIMEOUT_MS = 10_000;

function porcelain(dir: string, timeoutMs: number): Promise<string | null> {
  return new Promise((done) => {
    let settled = false;
    const finish = (v: string | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      done(v);
    };
    // stderr ignored rather than piped-and-unread: git's CRLF warnings on a
    // large tree would fill an unread pipe and hang the probe.
    const child = spawn(gitBin(), ['-c', 'core.quotepath=false', 'status', '--porcelain=v1', '-uall'], {
      cwd: dir,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const timer = setTimeout(() => {
      child.kill();
      finish(null);
    }, timeoutMs);
    let out = '';
    child.stdout.on('data', (d: Buffer) => (out += d.toString()));
    child.on('error', () => finish(null));
    child.on('close', (code) => finish(code === 0 ? out : null));
  });
}

/**
 * The repository's top folder for `dir`, or null when git cannot say. Porcelain
 * paths are relative to it, not to `dir` -- a session whose folder is a
 * subfolder of the repository would otherwise stat every path in the wrong
 * place. Never throws.
 */
export function repoTop(dir: string): Promise<string | null> {
  return new Promise((done) => {
    execFile(gitBin(), ['rev-parse', '--show-toplevel'], { cwd: dir, windowsHide: true, timeout: PROBE_TIMEOUT_MS }, (err, stdout) => {
      const top = String(stdout ?? '').trim();
      done(err === null && top !== '' ? resolve(top) : null);
    });
  });
}

/**
 * The folder's state per path: porcelain line plus size and mtime, keyed by
 * the path git names (relative to the repository's top). Null when git cannot
 * say. Never throws.
 */
export async function workPrints(dir: string, top: string = dir, timeoutMs: number = PROBE_TIMEOUT_MS): Promise<ReadonlyMap<string, string> | null> {
  const text = await porcelain(dir, timeoutMs);
  if (text === null) return null;
  const lines = text.split('\n').map((l) => l.replace(/\r$/, '')).filter((l) => l !== '');
  // Stat'ed in parallel: one after another, a tree with hundreds of untracked
  // files would add their latencies up between every two tool calls.
  const prints = await Promise.all(
    lines.map(async (line): Promise<[string, string]> => {
      const m = /^[ MTADRCU?!]{1,2} (.+)$/.exec(line);
      const path = m?.[1]?.split(' -> ').pop()?.replace(/^"|"$/g, '');
      if (path === undefined) return [line, `${line}\t`];
      // A path that vanished between the listing and the stat is itself a
      // change the next fingerprint will show; recorded, not an error.
      const s = await stat(join(top, path)).then(
        (x) => `${x.size}:${x.mtimeMs}`,
        () => 'gone',
      );
      return [path, `${line}\t${s}`];
    }),
  );
  return new Map(prints);
}

/** The folder's fingerprint, or null when git cannot say. Never throws. */
export async function workFingerprint(dir: string): Promise<string | null> {
  const prints = await workPrints(dir);
  return prints === null ? null : [...prints.values()].join('\n');
}

/** Longer than a probe: asked once at each end of a turn, and no answer costs a whole proof. */
const STATE_TIMEOUT_MS = 60_000;

/**
 * The folder's commit and every uncommitted change as one text, or null when
 * git cannot say. The same text at both ends of a turn means the turn left
 * nothing to prove. Never throws.
 */
export async function turnState(dir: string): Promise<string | null> {
  const top = await repoTop(dir).catch(() => null);
  if (top === null) return null;
  const [head, prints] = await Promise.all([
    new Promise<string | null>((done) => {
      execFile(gitBin(), ['rev-parse', 'HEAD'], { cwd: dir, windowsHide: true, timeout: STATE_TIMEOUT_MS }, (e, out) => done(e === null ? String(out).trim() : null));
    }),
    workPrints(dir, top, STATE_TIMEOUT_MS),
  ]);
  return head === null || prints === null ? null : [head, ...prints.values()].join('\n');
}

/**
 * A shell command that only READS: every segment (split on `&&`, `||`, `;`,
 * `|`) is a known reader -- git's read verbs, a test or type check run, a
 * search, a listing.
 *
 * Why it matters: a test run takes minutes, and in a checkout another session
 * works in, whatever that session saves in those minutes shows up as "changed
 * across this command". Measured 2026-09-25: a full test run of 198 s spanned
 * another session's commit. Changes seen across a read-only command are not
 * this run's doing and are not reported as its paths.
 */
export function readOnlyShell(cmd: string): boolean {
  // The scanner skips here-doc bodies, which may run substitutions.
  if (/<<|\$\(|`/.test(cmd)) return false;
  const segments = statements(cmd)
    .map((s) => s.trim().replace(/\s*[12]?>\s*(?:&[12]|\/dev\/null|\$null|nul)\s*$/i, '').trim())
    .filter((s) => s !== '');
  if (segments.length === 0) return false;
  const reader =
    /^(?:cd|pwd|echo|printf|true|test|\[|git\s+(?:--no-optional-locks\s+|-C\s+\S+\s+|-c\s+\S+\s+)*(?:status|log|diff|show|rev-parse|rev-list|ls-files|ls-tree|branch(?:\s+--(?:show-current|list)\b.*)?$|worktree\s+list|merge-base|merge-tree|blame|grep|cat-file|describe|remote(?:\s+-v)?$|for-each-ref|shortlog|hash-object(?!.*\s-w\b))|npm\s+(?:test|run\s+(?:test|typecheck|lint|check)\b|ls)|npx\s+tsc\b.*--noEmit|tsc\b.*--noEmit|node\s+--test\b|node\s+--experimental-strip-types\s+--test\b|(?:npx\s+)?(?:vitest|jest|eslint)\b|(?:pwsh|powershell)(?:\.exe)?\s+.*\bproof\.ps1\b|\.?[\\/]?scripts[\\/]proof\.ps1\b|grep|rg|cat|type|ls|dir|head|tail|find|wc|uniq|cut|jq|stat|file|which|where|date|Get-Content|Get-ChildItem|Select-String|Test-Path|Measure-Object)\b/i;
  // Flags that turn a reader into a writer: a redirect, find's -delete/-exec,
  // a fixer (--fix, --write), a snapshot update (-u, --update), in-place and
  // output-file options.
  const writes = /[>]|\s-(?:delete|exec)\b|\s--(?:fix|write|update|update-snapshots|in-place|output)\b|\s-u\b/;
  const statusOnly = /^(?:[a-z_]\w*=\$\?|exit(?:\s+[0-9]+|\s+"?\$(?:\?|[a-z_]\w*)"?)?)$/i;
  return segments.every((s) => statusOnly.test(s) || (reader.test(s) && !writes.test(s)));
}

/**
 * The paths whose state differs between two readings: changed, appeared, or
 * gone (a commit makes a dirty path clean, which is a change too).
 */
export function changedPaths(before: ReadonlyMap<string, string>, after: ReadonlyMap<string, string>): string[] {
  const out = new Set<string>();
  for (const [p, v] of after) if (before.get(p) !== v) out.add(p);
  for (const p of before.keys()) if (!after.has(p)) out.add(p);
  return [...out];
}

/**
 * The changed paths git TRACKS: `changedPaths` minus those whose porcelain
 * line is `??` on the side that still names them.
 *
 * What the stall guard (stall-guard.ts) counts as durable progress. A worker
 * that writes `scratch1.cjs`, `scratch2.cjs`, ... and runs each into the same
 * error changes the folder on every step -- `changedPaths` sees work -- while
 * nothing that would survive the session has moved. The status letters are
 * already in each print value (`workPrints`), so this costs no extra git call.
 *
 * A path gone from `after` is judged by its `before` line: a tracked file that
 * a commit made clean is progress, a scratch file deleted is not. (`git add` of
 * a scratch file turns `??` into `A ` and does count: staged is on its way to
 * a commit.)
 */
export function changedTracked(before: ReadonlyMap<string, string>, after: ReadonlyMap<string, string>): string[] {
  return changedPaths(before, after).filter((p) => !(after.get(p) ?? before.get(p) ?? '').startsWith('??'));
}
