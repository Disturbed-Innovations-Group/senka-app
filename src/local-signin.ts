/**
 * A subscription sign-in of THIS computer's own CLI, inside Senka (owner, 2026-12-24):
 * click the model, open the vendor's page, type or paste one code, connected.
 *
 * Only the vendors' official flows, read off the CLIs themselves (measured 2026-12-24):
 *   codex  `codex login --device-auth`: prints auth.openai.com/codex/device and a
 *          one-time code; the person types the code on that page, the CLI exits 0.
 *   claude `claude auth login --claudeai`: prints a claude.ai/oauth/authorize link and
 *          reads the code from that page on stdin ("Paste code here if prompted").
 * Gemini (agy) has no such flow from the command line; it keeps the terminal window.
 *
 * The CLI writes its token where it always does, in this person's own profile
 * (~/.codex, ~/.claude), so nothing new is stored. The link, the code and the
 * CLI's output pass only between the child and the panel: never logged.
 * The team server is never involved -- a person on no team signs in to their own account.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { readClaudeStatus, type ToolSpec } from './accounts.ts';

/** Variables that would make the CLI sign in with someone else's credential instead of the person's subscription. */
const NOT_PASSED = ['SENKA_HUB_URL', 'SENKA_HUB_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'OPENAI_API_KEY', 'CODEX_API_KEY'];
const DEADLINE_MS = 15 * 60_000; // the codex code says it expires in 15 minutes
const LINK_WAIT_MS = 30_000;

export type LocalSignInState = 'waiting' | 'done' | 'failed' | 'none';
export interface LocalSignInStart { readonly ok: boolean; readonly link?: string; readonly code?: string; readonly needsCode?: boolean; readonly error?: string }

/** What the CLI printed, read for the one link (and code) this hands on; anything else is ignored. */
export function readPrompt(id: string, raw: string): { link: string; code?: string } | null {
  const text = raw.replace(/\x1b\[[0-9;]*m/g, '');
  if (id === 'codex') {
    const link = /https:\/\/auth\.openai\.com\/codex\/device\b/.exec(text)?.[0];
    const code = /\b[A-Z0-9]{4}-[A-Z0-9]{4,6}\b/.exec(text.slice(text.indexOf('code')))?.[0];
    return link !== undefined && code !== undefined ? { link, code } : null;
  }
  if (id === 'claude-code') {
    for (const word of text.split(/\s+/)) {
      try {
        const u = new URL(word);
        if (u.protocol === 'https:' && u.hostname === 'claude.ai' && u.pathname === '/oauth/authorize') return { link: u.href };
      } catch { /* not a URL */ }
    }
  }
  return null;
}

/** The words a signed-out Claude carries; the picker reads "not signed in" + "on this computer" as "connect your subscription" here. */
export const CLAUDE_SIGNED_OUT = 'Claude is not signed in on this computer -- connect your subscription';

/**
 * What `claude auth status` said, as a sign-in verdict (availability-worker.ts),
 * so a Claude nobody signed in to is offered "connect" before the first turn
 * fails. Read through readClaudeStatus's allow-list: `loggedIn` only, no token.
 * A hang, a crash or unreadable output is not a verdict.
 */
export function claudeVerdict(r: { stdout: string; stderr: string; code: number | null; timedOut: boolean; error?: string }): { ok: boolean; transient?: boolean; why: string } {
  const s = readClaudeStatus({ stdout: r.stdout, stderr: r.stderr, code: r.code, timedOut: r.timedOut, spawnFailed: r.error !== undefined });
  if (s.state === 'signed-in') return { ok: true, why: '' };
  if (s.state === 'signed-out') return { ok: false, why: CLAUDE_SIGNED_OUT };
  return { ok: false, transient: true, why: 'claude auth status did not answer -- not a sign-in verdict; asked again on the next step' };
}

export function signInArgs(id: string): readonly string[] | null {
  return id === 'codex' ? ['login', '--device-auth'] : id === 'claude-code' ? ['auth', 'login', '--claudeai'] : null;
}

interface Run { readonly child: ChildProcess; state: LocalSignInState; why: string }

export class LocalSignIns {
  private readonly runs = new Map<string, Run>();
  private readonly start_: (spec: ToolSpec, args: readonly string[], env: NodeJS.ProcessEnv) => ChildProcess;
  constructor(start: (spec: ToolSpec, args: readonly string[], env: NodeJS.ProcessEnv) => ChildProcess = spawnCli) {
    this.start_ = start;
  }

  /** Start one (a sign-in left over for this tool is ended first) and answer its link once the CLI printed it. */
  start(spec: ToolSpec): Promise<LocalSignInStart> {
    const args = signInArgs(spec.id);
    if (args === null) return Promise.resolve({ ok: false, error: 'this tool has no sign-in Senka can run inside the app' });
    this.cancel(spec.id);
    const env = { ...process.env };
    for (const k of NOT_PASSED) delete env[k];
    let child: ChildProcess;
    try {
      child = this.start_(spec, args, env);
    } catch (e) {
      return Promise.resolve({ ok: false, error: `the sign-in could not start: ${(e as Error).message}` });
    }
    const run: Run = { child, state: 'waiting', why: '' };
    this.runs.set(spec.id, run);
    const kill = setTimeout(() => { if (run.state === 'waiting') { run.state = 'failed'; run.why = 'the sign-in expired; start it again'; child.kill(); } }, DEADLINE_MS);
    kill.unref?.();
    let seen = '';
    return new Promise((resolve) => {
      let answered = false;
      const answer = (r: LocalSignInStart): void => { if (!answered) { answered = true; clearTimeout(wait); resolve(r); } };
      const wait = setTimeout(() => { answer({ ok: false, error: 'the sign-in did not show its link in time' }); child.kill(); }, LINK_WAIT_MS);
      const read = (d: Buffer): void => {
        if (answered) return;
        seen += d.toString();
        const p = readPrompt(spec.id, seen);
        if (p !== null) answer({ ok: true, link: p.link, ...(p.code !== undefined ? { code: p.code } : {}), needsCode: p.code === undefined });
      };
      child.stdout?.on('data', read);
      child.stderr?.on('data', read);
      child.stdin?.on('error', () => undefined);
      child.once('error', (e) => { run.state = 'failed'; run.why = e.message; answer({ ok: false, error: `the sign-in could not start: ${e.message}` }); });
      child.once('close', (code) => {
        clearTimeout(kill);
        if (run.state === 'waiting') { run.state = code === 0 ? 'done' : 'failed'; run.why = code === 0 ? '' : `the sign-in ended without success (exit ${String(code)})`; }
        answer({ ok: false, error: run.why || 'the sign-in ended before it showed a link' });
      });
    });
  }

  /** Give the code from the vendor's page to a waiting sign-in (claude); it goes to the CLI's stdin only. */
  code(id: string, code: string): { ok: boolean; error?: string } {
    const run = this.runs.get(id);
    const clean = code.trim();
    if (run === undefined || run.state !== 'waiting') return { ok: false, error: 'no sign-in is waiting; start it again' };
    if (clean === '' || /\s/.test(clean) || clean.length > 400) return { ok: false, error: 'that is not a sign-in code' };
    run.child.stdin?.write(`${clean}\n`);
    return { ok: true };
  }

  state(id: string): { state: LocalSignInState; why?: string } {
    const run = this.runs.get(id);
    return run === undefined ? { state: 'none' } : { state: run.state, ...(run.why !== '' ? { why: run.why } : {}) };
  }

  cancel(id: string): void {
    const run = this.runs.get(id);
    if (run !== undefined && run.state === 'waiting') { run.state = 'failed'; run.why = 'cancelled'; run.child.kill(); }
    this.runs.delete(id);
  }
}

function spawnCli(spec: ToolSpec, args: readonly string[], env: NodeJS.ProcessEnv): ChildProcess {
  // codex is a node script (accounts.ts catalogue); claude a binary.
  const js = spec.bin.endsWith('.js');
  return spawn(js ? process.execPath : spec.bin, js ? [spec.bin, ...args] : [...args], { env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
}
