/** Path construction only. Existence is checked by availability-worker. */
import { join } from 'node:path';
import type { CliKind } from './cli-provider.ts';
import { posixCliPaths } from './cli-paths.ts';

/**
 * SENKA_REAL_CLI, taken OUT of the environment once at daemon start.
 *
 * Left in process.env, every child inherited it unless its spawn remembered
 * workerEnv(): a worker's `npm test` (2026-10-01), then mq.ps1's merge proof
 * (2026-10-05, fix/pinned-user-message -> main refused twice) ran the tests
 * that spend the REAL Codex. Per-call stripping was forgotten once per new
 * path; held here instead, no child can see it by default. Same move as the
 * MCP keys sealed in daemon.ts before any child exists.
 */
let realCliSealed = false;

/** Daemon start only: moves SENKA_REAL_CLI out of `env`. Returns whether it was on. */
export function sealRealCli(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env['SENKA_REAL_CLI'] === '1') realCliSealed = true;
  delete env['SENKA_REAL_CLI'];
  return realCliSealed;
}

function realCliOn(env: NodeJS.ProcessEnv): boolean {
  return realCliSealed || env['SENKA_REAL_CLI'] === '1';
}

/**
 * The environment for the availability worker. A worker thread has its own
 * copy of this module, so the sealed switch travels in the message, never
 * through process.env.
 */
export function cliCheckEnv(): NodeJS.ProcessEnv {
  return realCliSealed ? { ...process.env, SENKA_REAL_CLI: '1' } : { ...process.env };
}

/**
 * The executable and leading arguments for each CLI, or null when it may not run.
 *
 * The REAL CLIs are opt-in: only a process started with SENKA_REAL_CLI=1 (set
 * by run-daemon.ps1) reaches them. A test, a script run by hand, or a dev
 * daemon therefore never spends the owner's subscription by accident -- the
 * opposite default would make every forgotten flag a quiet bill.
 */
export function commandCandidate(
  kind: CliKind,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): { cmd: string; pre: readonly string[]; fake: boolean } | null {
  const NPM = join(env['APPDATA'] ?? join(env['USERPROFILE'] ?? '', 'AppData', 'Roaming'), 'npm', 'node_modules');
  if (kind === 'kimi') {
    // Its own stand-in: the Claude one (SENKA_FAKE_CLI_JS) speaks Claude's stream, not Kimi's.
    const fakeKimi = env['SENKA_FAKE_KIMI_JS'];
    if (fakeKimi !== undefined && fakeKimi !== '') return { cmd: process.execPath, pre: [fakeKimi], fake: true };
    if (!realCliOn(env)) return null;
    const js = env['SENKA_KIMI_JS'] ?? (platform !== 'win32' ? posixCliPaths(env).kimiJs : join(NPM, '@moonshot-ai', 'kimi-code', 'dist', 'main.mjs'));
    return { cmd: process.execPath, pre: [js], fake: false };
  }
  if (kind === 'dsh') {
    const fakeDsh = env['SENKA_FAKE_DSH_JS'];
    if (fakeDsh !== undefined && fakeDsh !== '') return { cmd: process.execPath, pre: [fakeDsh], fake: true };
    if (!realCliOn(env)) return null;
    // Senka's own install, beside agy-home: ~/dsh stays on the version the dsh-worktree skill was proven with.
    const local = env['LOCALAPPDATA'] ?? join(env['USERPROFILE'] ?? '', 'AppData', 'Local');
    const js = env['SENKA_DSH_JS'] ?? (platform !== 'win32' ? posixCliPaths(env).dshJs : join(local, 'senka', 'dsh', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'));
    return { cmd: process.execPath, pre: [js], fake: false };
  }
  const fake = env['SENKA_FAKE_CLI_JS'];
  if (fake !== undefined && fake !== '') return { cmd: process.execPath, pre: [fake], fake: true };
  if (!realCliOn(env)) return null;
  if (platform !== 'win32') {
    // A Mac: npm's globals sit under node's own prefix, not %APPDATA% (cli-paths.ts).
    const p = posixCliPaths(env);
    if (kind === 'claude') return { cmd: env['SENKA_CLAUDE_BIN'] ?? p.claude, pre: [], fake: false };
    if (kind === 'agy') return { cmd: env['SENKA_AGY_BIN'] ?? p.agy, pre: [], fake: false };
    return { cmd: process.execPath, pre: [env['SENKA_CODEX_JS'] ?? p.codexJs], fake: false };
  }
  if (kind === 'claude') {
    const exe = env['SENKA_CLAUDE_BIN'] ?? join(NPM, '@anthropic-ai', 'claude-code', 'bin', 'claude.exe');
    return { cmd: exe, pre: [], fake: false };
  }
  if (kind === 'agy') {
    const local = env['LOCALAPPDATA'] ?? join(env['USERPROFILE'] ?? '', 'AppData', 'Local');
    const exe = env['SENKA_AGY_BIN'] ?? join(local, 'agy', 'bin', 'agy.exe');
    return { cmd: exe, pre: [], fake: false };
  }
  const js = env['SENKA_CODEX_JS'] ?? join(NPM, '@openai', 'codex', 'bin', 'codex.js');
  return { cmd: process.execPath, pre: [js], fake: false };
}

/** Why a CLI is not offered, in the owner's terms. */
export function cliUnavailableWhy(kind: CliKind, env: NodeJS.ProcessEnv = process.env): string {
  if (kind === 'kimi') {
    if (env['SENKA_FAKE_KIMI_JS']) return 'the kimi CLI stand-in (SENKA_FAKE_KIMI_JS) does not exist';
    if (!realCliOn(env)) return 'subscription CLIs are off in this process (start the daemon with run-daemon.ps1 or run-local.ps1/.sh, which set SENKA_REAL_CLI=1)';
    return 'the Kimi Code CLI is not installed on this machine -- install it with `npm i -g @moonshot-ai/kimi-code`';
  }
  if (kind === 'dsh') {
    if (env['SENKA_FAKE_DSH_JS']) return 'the DeepSeek harness stand-in (SENKA_FAKE_DSH_JS) does not exist';
    if (!realCliOn(env)) return 'subscription CLIs are off in this process (start the daemon with run-daemon.ps1 or run-local.ps1/.sh, which set SENKA_REAL_CLI=1)';
    return 'the DeepSeek Harness is not installed for Senka -- install it with `npm i @deepseek-ai/dsh` in %LOCALAPPDATA%/senka/dsh (or set SENKA_DSH_JS)';
  }
  if (env['SENKA_FAKE_CLI_JS']) return `the ${kind} CLI stand-in (SENKA_FAKE_CLI_JS) does not exist`;
  if (!realCliOn(env)) return `subscription CLIs are off in this process (start the daemon with run-daemon.ps1 or run-local.ps1/.sh, which set SENKA_REAL_CLI=1)`;
  if (kind === 'agy') return 'the Antigravity CLI (agy) is not installed -- install it from antigravity.google/cli and sign in once by running `agy`';
  return `the ${kind} CLI is not installed on this machine (subscription route)`;
}

