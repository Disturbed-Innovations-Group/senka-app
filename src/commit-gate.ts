/**
 * No commit without a fresh proof -- enforced at COMMIT time, not only at `done`.
 *
 * Until 2026-09-25 Senka's proof gate sat only on the `done` tool, and
 * `git commit -m x f` was allowed outright (auto-approve.test.ts pinned it). A
 * worker could commit broken code and the only check left was the merge queue,
 * running later with nobody watching.
 *
 * The check is not re-implemented here. It RUNS the canonical Claude Code hook,
 * `~/.claude/hooks/deny-unproven-commit.ps1`, as a subprocess -- the same way
 * Senka already calls `hooks/proof.ps1` (docs/BOUNDARIES.md: called, never
 * edited). That hook's tree hash must stay byte-identical to the one proof.ps1
 * writes into `.proof-green`, and a TypeScript port would be a third copy of
 * arithmetic that has already drifted once between two PowerShell copies
 * (PowerShell sorts culture-aware and strips CR from native output; a port that
 * missed either would refuse every commit as "stale").
 *
 * FAIL POLICY: open, like the hook itself. A missing script, a PowerShell that
 * will not start, or output that is not the hook's JSON allows the commit and
 * says so on stderr. A commit gate that fails closed on a machine without the
 * hook would block every commit Senka's workers make.
 */

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { appendFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { workerEnv } from './proc.ts';

export const DEFAULT_COMMIT_GATE = join(homedir(), '.claude', 'hooks', 'deny-unproven-commit.ps1');

/**
 * Every fail-open is written where the owner already looks for a broken gate:
 * `~/.claude/hook-failures.log`, in the hooks' own line format -- as well as to
 * the daemon's stderr, which nobody reads when the daemon runs as a service.
 * A gate that opens silently is indistinguishable from one that passed.
 */
export const DEFAULT_FAIL_LOG = join(homedir(), '.claude', 'hook-failures.log');

async function failOpen(msg: string, logFile: string): Promise<null> {
  const line = `commit-gate: ${msg} -- commit allowed UNPROVEN (fail open)`;
  console.error(line);
  await appendFile(
    logFile,
    `${new Date().toISOString()}\tsenka commit-gate\t${msg}\n`,
    'utf8',
  ).catch((e: unknown) => console.error(`commit-gate: could not write hook-failures.log: ${String(e)}`));
  return null;
}

/**
 * A cheap pre-filter, so the subprocess only starts for commands that could be
 * a commit. Deliberately loose: the hook owns the exact matcher (amend, `-a`
 * disjointness, global options before `commit`); this only has to never MISS.
 */
export function mightCommit(command: string): boolean {
  return /\bgit\b[\s\S]*\bcommit\b/.test(command) || CONTINUE_COMMIT.test(command);
}

/**
 * `cherry-pick --continue`, `revert --continue`, `merge --continue`,
 * `rebase --continue` finish by CREATING a commit, but the hook only knows the
 * word `commit`. Measured 2026-10-16: a conflict-marker commit went in through
 * `git cherry-pick --continue` and was never asked for a proof.
 */
const CONTINUE_COMMIT = /\bgit\b(?:\s+-\S+(?:\s+\S+)?)*?\s+(?:cherry-pick|revert|merge|rebase|am)\b[^|;&\n]*--continue\b/;

/**
 * What the hook is asked about: a continue-form is put to it as the plain
 * `git commit` it ends in, so the ONE canonical matcher stays the authority.
 * The rest of the command stays in front of it: its `cd` or `-C` names the tree.
 */
export function asCommit(command: string): string {
  if (/\bgit\b[\s\S]*\bcommit\b/.test(command) || !CONTINUE_COMMIT.test(command)) return command;
  const plain = command.replace(/\b(?:cherry-pick|revert|merge|rebase|am)\b[^|;&\n]*--continue\b/g, 'commit -m "continue"');
  return `${plain}\ngit commit -m "continue"`;
}

// A literal assignment standing alone (1 name, 2 value), or a `cd` / `git -C` (3) with its folder (4).
const FOLDER_STEP =
  /(?<=(?:^|[;&|\n])[ \t]*)(?:export[ \t]+)?([A-Za-z_]\w*)=("[^"$`]*"|'[^']*'|[^\s"'`$;&|()]+)(?=[ \t]*(?:[;&|\n]|$))|((?:(?<=(?:^|[;&|\n])[ \t]*)cd|\bgit(?:[ \t]+-c[ \t]+\S+|[ \t]+--[\w-]+(?:=\S+)?)*[ \t]+-C)[ \t]+)("[^"]*"|'[^']*'|[^\s"';&|()]+)/g;

/**
 * The command with the folder of every `cd` and `git -C` written out.
 *
 * The hook measures the folder the text names, but drops a variable or a
 * relative path and falls back to the session folder. Measured 2026-12-18:
 * `W="<worktree>"; cd "$W" && git commit` was refused on the session folder's
 * proof -- and an unproven tree passed on it. Only what the text itself settles
 * is written out: a literal assignment, a path relative to a known folder.
 * shortcut: `cd "$(...)"` and inherited variables still fall back, expand them here if one is refused.
 */
export function withLiteralPaths(command: string, cwd: string): string {
  const vars = new Map<string, string>();
  let here: string | null = cwd;
  return command.replace(FOLDER_STEP, (whole: string, name?: string, value?: string, verb?: string, arg?: string) => {
    if (name !== undefined) {
      vars.set(name, (value ?? '').replace(/^["']|["']$/g, ''));
      return whole;
    }
    const raw = arg ?? '';
    const path = raw.startsWith("'")
      ? raw.slice(1, -1)
      : raw.replace(/^"|"$/g, '').replace(/\$(?:\{(\w+)\}|(\w+))/g, (v: string, a?: string, b?: string) => vars.get(a ?? b ?? '') ?? v);
    const isCd = verb?.startsWith('cd') === true;
    const known = path !== '-' && !/[$`]|^~/.test(path) && (isAbsolute(path) || here !== null);
    if (!known) {
      if (isCd) here = null;
      return whole;
    }
    const full = isAbsolute(path) ? path : resolve(here ?? cwd, path).replace(/\\/g, '/');
    if (isCd) here = full.replace(/^\/([A-Za-z])\//, '$1:/');
    return `${verb}"${full}"`;
  });
}

// A hang, not a slow start: on a busy computer the hook alone outlasted 30 s
// (twice on 2026-12-12), and a timeout here lets the commit through UNPROVEN.
const TIMEOUT_MS = 120_000;

/**
 * Ask the canonical hook about one shell command.
 *
 * Returns the refusal reason, or null when the commit may proceed (including
 * every fail-open case).
 */
export async function commitRefusal(
  command: string,
  cwd: string,
  script: string = DEFAULT_COMMIT_GATE,
  /** Where fail-opens are recorded. A parameter so tests never write the owner's log. */
  logFile: string = DEFAULT_FAIL_LOG,
): Promise<string | null> {
  if (!mightCommit(command)) return null;
  const failOpen_ = (msg: string): Promise<null> => failOpen(msg, logFile);
  if (!existsSync(script)) return failOpen_(`${script} not found`);

  const out = await runHook(withLiteralPaths(asCommit(command), cwd), cwd, script);

  if (out.error !== undefined) return failOpen_(`hook did not run (${out.error})`);

  /**
   * Only exit 0 WITH silence is the hook's allow.
   *
   * A non-zero exit means the hook crashed before its own try/catch -- the
   * dot-sourced `lib\Resolve-CommandRepo.ps1` failing to load does exactly
   * that, and it never reaches the hook's own fail log. Reading that empty
   * stdout as "allow" was a commit with no proof and no trace anywhere.
   */
  const text = out.stdout.trim();
  if (out.code !== 0) {
    // A deny printed before a crash is still a deny.
    const denied = parseDeny(text);
    if (denied !== null) return denied;
    return failOpen_(`hook exited ${String(out.code)}: ${out.stderr.trim().slice(0, 300) || 'no stderr'}`);
  }
  if (text === '') return null;
  const denied = parseDeny(text);
  if (denied !== null) return denied;
  if (isHookJson(text)) return null;
  return failOpen_(`unreadable hook output (${text.slice(0, 120)})`);
}

export type HookRun = { code: number | null; stdout: string; stderr: string; error?: string };

/**
 * Run the hook once with a PreToolUse payload for `command`. Never throws.
 * `extraEnv` is for proof-reuse.ts's probe (SENKA_PROOF_PROBE); the commit
 * gate itself passes none, so its behaviour is unchanged.
 */
export function runHook(command: string, cwd: string, script: string, extraEnv: Readonly<Record<string, string>> = {}): Promise<HookRun> {
  if (!existsSync(script)) return Promise.resolve({ code: null, stdout: '', stderr: '', error: `${script} not found` });
  const shell = process.platform === 'win32' ? 'powershell' : 'pwsh';
  const payload = JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd });
  // The probe switch reaches the hook only when asked for here: inherited from
  // somewhere, it would put a marker line in front of a real commit's verdict.
  // Case-blind: Windows environment names are, and so is PowerShell's $env:.
  const env = workerEnv();
  for (const k of Object.keys(env)) if (k.toUpperCase() === 'SENKA_PROOF_PROBE') delete env[k];
  Object.assign(env, extraEnv);
  type Ran = HookRun;
  return new Promise<Ran>((done) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (r: Omit<Ran, 'stdout' | 'stderr'>): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      done({ ...r, stdout, stderr });
    };
    const child = spawn(shell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script], {
      cwd,
      env,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const timer = setTimeout(() => {
      child.kill();
      finish({ code: null, error: `timed out after ${TIMEOUT_MS} ms` });
    }, TIMEOUT_MS);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d: string) => (stdout += d));
    child.stderr.on('data', (d: string) => (stderr += d));
    child.on('error', (e) => finish({ code: null, error: e.message }));
    child.on('close', (code) => finish({ code }));
    child.stdin.on('error', () => undefined);
    child.stdin.end(payload);
  });
}

type HookOut = { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } };

function parse(text: string): HookOut | null {
  try {
    return JSON.parse(text) as HookOut;
  } catch {
    return null;
  }
}

function parseDeny(text: string): string | null {
  const h = parse(text)?.hookSpecificOutput;
  return h?.permissionDecision === 'deny' ? (h.permissionDecisionReason ?? 'commit refused: no fresh green proof for this tree') : null;
}

function isHookJson(text: string): boolean {
  return parse(text)?.hookSpecificOutput !== undefined;
}
