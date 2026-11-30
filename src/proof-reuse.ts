/**
 * Not proving the same tree twice in one turn.
 *
 * Workers in a repository with a commit gate run the proof themselves -- they
 * cannot commit without it -- and then call `done`, whose gate ran the whole
 * suite again on the unchanged tree. Measured 2026-10-02: 190-210 s per turn,
 * twice, and the turn's compass waited for it.
 *
 * Reuse needs ALL of the following; any doubt runs the proof as before:
 *
 *   1. SEEN, IN ONE SHAPE, IN THE FOREGROUND: the worker ran the repository's
 *      own `scripts/proof.ps1` -- the file findProof prefers -- through `bash`,
 *      in exactly the shape PROOF_SHAPE allows: an optional `cd <dir> &&`,
 *      `pwsh`/`powershell` with harmless flags, `-File <...>/scripts/proof.ps1`,
 *      then only output trimming. Paths are literal characters only -- no `$`,
 *      backtick, braces or `..` -- so nothing can run inside them. Background
 *      runs never count: the worker keeps acting while they run, so a token
 *      written in their window proves nothing about who wrote it or which tree
 *      the tests saw.
 *   2. GREEN, SAID BY THE RUN: its own output carries the proof's green line
 *      (`proof: GREEN. token tree=<prefix>` -- the prefix must match the token
 *      -- or `PROOF GREEN`). The exit code is not used: `| tail` and
 *      `; echo $?` hide it (measured, 627a5229).
 *   3. WRITTEN BY THAT RUN, UNTOUCHED SINCE: the token's mtime is inside the
 *      run's window, and its bytes and mtime at the gate equal the snapshot
 *      taken the moment the run returned -- before the worker's next call. A
 *      token written by hand afterwards fails here, even one copying the hash
 *      the hook's deny message prints. Only the NEWEST run counts.
 *   4. FULL: the token says the test suite ran (tokenIsFull's allow-list).
 *   5. FRESH NOW: the commit hook, asked with SENKA_PROOF_PROBE=1, prints
 *      `SENKA-PROOF-FRESH <tree>` at its real allow, equal to the token's tree.
 *      The hook exits 0 in silence on ~9 paths that check nothing; only the
 *      marker counts.
 *
 * Known false refusal, kept on purpose: the bash tool keeps the HEAD of long
 * output (tools.ts clip), so a run of more than ~60 kB without `| tail` loses
 * its green line and the suite runs again -- slower, never wrong.
 *
 * What stays out of reach: files git ignores (node_modules, .env.local) are
 * outside the tree hash, and a process the worker started EARLIER could still
 * write during a foreground run -- both are the commit gate's own blind spots,
 * and a proof.ps1 edited to lie defeats the gate's own run just the same.
 */

import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { DEFAULT_COMMIT_GATE, runHook } from './commit-gate.ts';
import { canonicalPath } from './worktree.ts';

/** `/c/Users/x` (Git Bash) -> `C:/Users/x`; anything else unchanged. */
function winPath(p: string): string {
  const m = /^\/([a-zA-Z])\/(.*)$/.exec(p);
  return m === null ? p : `${m[1]!.toUpperCase()}:/${m[2]}`;
}

/** Literal path characters only: nothing a shell would expand or run. */
const LIT = '[A-Za-z0-9_.:\\\\/ -]';
const PATH = `(?:"(${LIT}+)"|'(${LIT}+)'|(${LIT.replace(' ', '')}+))`;
const SP = '[ \\t]';

/**
 * The only command shape counted as a proof run. Whole-command anchored, one
 * line, so nothing can ride along before or after it except output trimming.
 */
const PROOF_SHAPE = new RegExp(
  `^${SP}*(?:cd${SP}+${PATH}${SP}*&&${SP}*)?` +
    `(?:pwsh|powershell)(?:\\.exe)?(?:${SP}+-(?:NoProfile|NonInteractive|NoLogo)|${SP}+-ExecutionPolicy${SP}+Bypass)*` +
    `${SP}+-File${SP}+${PATH}` +
    `(?:${SP}+2>&1)?(?:${SP}*\\|${SP}*(?:tail|head)${SP}+(?:-n${SP}*)?-?\\d+)?(?:${SP}*;${SP}*echo${SP}+"?[A-Za-z_]+=\\$\\?"?)?${SP}*$`,
  'i',
);

const DOTDOT = /(^|[\\/])\.\.([\\/]|$)/;

export interface ProofCommand {
  /** The folder the command runs in (`cd` target, else the given cwd). */
  readonly dir: string;
  /** The proof.ps1 it runs, resolved. */
  readonly script: string;
}

/** The proof run a command is, or null when it is anything else. */
export function parseProofCommand(command: string, cwd: string): ProofCommand | null {
  const m = PROOF_SHAPE.exec(command);
  if (m === null) return null;
  const cdRaw = m[1] ?? m[2] ?? m[3];
  const fileRaw = m[4] ?? m[5] ?? m[6];
  if (fileRaw === undefined) return null;
  // `..` would let resolve() drop a segment the shell still walks through.
  if (DOTDOT.test(fileRaw) || (cdRaw !== undefined && DOTDOT.test(cdRaw))) return null;
  const cd = cdRaw === undefined ? undefined : winPath(cdRaw.trim());
  const dir = cd === undefined ? resolve(cwd) : isAbsolute(cd) ? resolve(cd) : resolve(cwd, cd);
  const file = winPath(fileRaw.trim());
  const script = isAbsolute(file) ? resolve(file) : resolve(dir, file);
  if (!/[\\/]scripts[\\/]proof\.ps1$/i.test(script)) return null;
  return { dir, script };
}

/**
 * The green verdict a proof run printed, or null. Stvorio's proof.ps1 prints
 * `proof: GREEN. token tree=<12 hex>`; Senka's prints `PROOF GREEN`.
 */
export function greenLine(output: string): { prefix: string | null } | null {
  const withTree = /proof: GREEN\. token tree=([0-9a-f]{12,64})/.exec(output);
  if (withTree !== null) return { prefix: withTree[1]! };
  return /^[ \t]*PROOF GREEN[ \t]*$/m.test(output) ? { prefix: null } : null;
}

/**
 * Whether a parsed token says the FULL suite ran. An allow-list of the exact
 * shapes the proof scripts on this machine write -- never a pattern, so an
 * unknown shape counts as not full and the proof runs:
 *   stvorio scripts/proof.ps1   testsRun: true  (false with -SkipTests)
 *   senka scripts/proof.ps1     stages contains "npm run test"
 *   ~/.claude/hooks/proof.ps1   checks contains "test:<name>", never "test:none"
 */
export function tokenIsFull(t: { testsRun?: unknown; stages?: unknown; checks?: unknown }): boolean {
  if (t.testsRun !== undefined) return t.testsRun === true;
  if (Array.isArray(t.stages)) return t.stages.includes('npm run test');
  if (Array.isArray(t.checks)) return t.checks.some((c) => typeof c === 'string' && c.startsWith('test:') && c !== 'test:none');
  return false;
}

/** The token as it was at one moment: enough to tell whether anything rewrote it since. */
export interface TokenSnap {
  readonly mtimeMs: number;
  readonly sha256: string;
  readonly text: string;
}

/** `<top>/.proof-green` now, or why it cannot be read. */
export async function snapToken(top: string): Promise<{ snap: TokenSnap | null; why?: string }> {
  const file = join(top, '.proof-green');
  try {
    const st = await stat(file);
    const bytes = await readFile(file);
    return { snap: { mtimeMs: st.mtimeMs, sha256: createHash('sha256').update(bytes).digest('hex'), text: bytes.toString('utf8') } };
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return { snap: null, why: code === 'ENOENT' ? 'no .proof-green token' : `the token could not be read (${String((e as Error).message ?? e)})` };
  }
}

/** One proof run seen finished in this turn. */
export interface SeenRun {
  readonly top: string;
  readonly script: string;
  /** Taken before the process was started. */
  readonly startMs: number;
  /** When it returned. */
  readonly endMs: number;
  /** What its own output said, or null when it printed no green line. */
  readonly green: { prefix: string | null } | null;
  /** The token right after it returned, or null with the reason. */
  readonly snap: TokenSnap | null;
  readonly snapWhy?: string;
}

/**
 * A finished foreground command, recorded as a proof run when it is one; null
 * when it is not a proof run at all. Never throws: a failure to look is kept
 * on the record as its reason, so the gate can say it.
 */
export async function recordRun(
  command: string,
  cwd: string,
  startMs: number,
  endMs: number,
  output: string,
  topOf: (dir: string) => Promise<string | null>,
): Promise<SeenRun | null> {
  const p = parseProofCommand(command, cwd);
  if (p === null) return null;
  let top: string | null;
  try {
    top = await topOf(p.dir);
  } catch (e) {
    return { top: p.dir, script: p.script, startMs, endMs, green: null, snap: null, snapWhy: `git did not name the repository (${String(e)})` };
  }
  if (top === null) return { top: p.dir, script: p.script, startMs, endMs, green: null, snap: null, snapWhy: 'not a repository' };
  const s = await snapToken(top);
  return { top, script: p.script, startMs, endMs, green: greenLine(output), snap: s.snap, ...(s.why !== undefined ? { snapWhy: s.why } : {}) };
}

/**
 * The gate's own green run, recorded directly rather than parsed from a made-up
 * command: a repository path with `~`, `(x86)` or a non-ASCII letter is fine
 * for the gate (it ran the proof itself) but outside PROOF_SHAPE's literals.
 */
export async function gateRun(top: string, startMs: number, endMs: number, output: string): Promise<SeenRun> {
  const s = await snapToken(top);
  return { top, script: join(top, 'scripts', 'proof.ps1'), startMs, endMs, green: greenLine(output), snap: s.snap, ...(s.why !== undefined ? { snapWhy: s.why } : {}) };
}

const NO_RUN = 'no run of scripts/proof.ps1 was seen in this turn';

/**
 * The tree the newest proof run of `top`'s own scripts/proof.ps1 proved, and
 * why not when it did not. Only the newest run counts.
 */
export async function provenTree(runs: readonly SeenRun[], top: string): Promise<{ tree: string | null; why: string }> {
  const own = join(top, 'scripts', 'proof.ps1');
  if (!existsSync(own)) return { tree: null, why: 'this repository has no scripts/proof.ps1 to reuse' };
  const mine = runs.filter((r) => canonicalPath(r.top) === canonicalPath(top) && canonicalPath(r.script) === canonicalPath(own));
  if (mine.length === 0) return { tree: null, why: NO_RUN };
  const r = mine.reduce((a, b) => (b.startMs > a.startMs ? b : a));
  if (r.snap === null) return { tree: null, why: `the newest proof run left no readable token (${r.snapWhy ?? 'unknown'})` };
  if (r.green === null) return { tree: null, why: 'the newest proof run did not print a green verdict' };
  // A second at the end only: a filesystem may report the write slightly after
  // the process returned. None at the start -- a token from before the run is
  // exactly what a red run leaves behind.
  if (r.snap.mtimeMs < r.startMs || r.snap.mtimeMs > r.endMs + 1000) {
    return { tree: null, why: 'the newest proof run did not write the token (it went red, or the token is from another run)' };
  }
  const now = await snapToken(top);
  if (now.snap === null) return { tree: null, why: `the token is gone or unreadable at the gate (${now.why ?? 'unknown'})` };
  if (now.snap.sha256 !== r.snap.sha256 || now.snap.mtimeMs !== r.snap.mtimeMs) {
    return { tree: null, why: 'the token was rewritten after the proof run' };
  }
  let t: { tree?: unknown; testsRun?: unknown; stages?: unknown; checks?: unknown };
  try {
    t = JSON.parse(now.snap.text.replace(/^\uFEFF/, '')) as typeof t;
  } catch (e) {
    return { tree: null, why: `the token is not JSON (${String((e as Error).message ?? e)})` };
  }
  if (typeof t.tree !== 'string' || t.tree === '') return { tree: null, why: 'the token names no tree' };
  if (r.green.prefix !== null && !t.tree.startsWith(r.green.prefix)) {
    return { tree: null, why: 'the token names a different tree than the run printed' };
  }
  if (!tokenIsFull(t)) return { tree: null, why: 'the token proves typecheck only, not the test suite' };
  return { tree: t.tree, why: 'proven by the newest proof run in this turn' };
}

/** The tree the commit hook says is proven right now -- only from its marker. */
export async function hookFreshTree(top: string, script: string = DEFAULT_COMMIT_GATE): Promise<{ tree: string | null; why: string }> {
  const out = await runHook('git commit -m senka-proof-check', top, script, { SENKA_PROOF_PROBE: '1' });
  if (out.error !== undefined) return { tree: null, why: `the commit hook did not run (${out.error})` };
  if (out.code !== 0) return { tree: null, why: `the commit hook exited ${String(out.code)}: ${out.stderr.trim().split(/\r?\n/)[0] ?? ''}` };
  const m = /^SENKA-PROOF-FRESH ([0-9a-f]{64})\s*$/m.exec(out.stdout);
  if (m !== null) return { tree: m[1]!, why: 'the commit hook confirms this tree' };
  const deny = /"permissionDecisionReason"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(out.stdout);
  if (deny !== null) {
    // The hook's first line is generic; its "Reason:" line says which check failed.
    const text = deny[1]!.replace(/\\n/g, '\n');
    const reason = /^Reason: (.*)$/m.exec(text)?.[1] ?? text.split('\n')[0]!;
    return { tree: null, why: `the commit hook refused: ${reason.slice(0, 200)}` };
  }
  return { tree: null, why: 'the commit hook allowed without checking (no marker: off-switch, error, or not gated)' };
}

export interface ReuseVerdict {
  readonly reuse: boolean;
  /** Said in the trace either way, so "why did it run the suite again" has an answer. */
  readonly why: string;
}

/**
 * A command that names proof.ps1 but is not a run PROOF_SHAPE accepts. Kept
 * so the gate can say so: otherwise "proof run in an unfamiliar shape" reads
 * exactly like "no proof run", and every such turn quietly pays the suite
 * again (Fable review, 2026-10-02).
 */
export function isNearMissProof(command: string, cwd: string): boolean {
  return /proof\.ps1/i.test(command) && parseProofCommand(command, cwd) === null;
}

/** May the done gate reuse a proof seen in this turn, for the tree in `top`? */
export async function mayReuseProof(
  runs: readonly SeenRun[],
  top: string,
  hookTree: (top: string) => Promise<{ tree: string | null; why: string }> = hookFreshTree,
  nearMisses: readonly string[] = [],
): Promise<ReuseVerdict> {
  let proven: { tree: string | null; why: string };
  try {
    proven = await provenTree(runs, top);
  } catch (e) {
    return { reuse: false, why: `the proof run could not be checked: ${String(e)}` };
  }
  if (proven.tree === null && proven.why === NO_RUN && nearMisses.length > 0) {
    const last = nearMisses[nearMisses.length - 1]!.replace(/\s+/g, ' ');
    return { reuse: false, why: `proof.ps1 seen but command shape not recognised: ${last.length > 160 ? `${last.slice(0, 160)}…` : last}` };
  }
  if (proven.tree === null) return { reuse: false, why: proven.why };
  let now: { tree: string | null; why: string };
  try {
    now = await hookTree(top);
  } catch (e) {
    return { reuse: false, why: `the commit hook could not be asked: ${String(e)}` };
  }
  if (now.tree === null) return { reuse: false, why: now.why };
  if (now.tree !== proven.tree) return { reuse: false, why: 'the tree changed after the proof this turn ran' };
  return { reuse: true, why: 'the newest proof run in this turn already proves this exact tree' };
}
