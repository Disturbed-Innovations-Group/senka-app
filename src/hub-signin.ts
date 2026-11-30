/**
 * The hub's Claude sign-in, started from this computer.
 *
 * On 2026-11-25 it was done by hand: ssh to the hub's server, start the CLI's
 * own sign-in inside the hub's container, copy the link out of the terminal,
 * open it, paste the code back. Here Senka does the same through
 * scripts/hub-signin.sh on the server, and the person's part is the browser:
 * open the link, sign in, paste the code into Senka.
 *
 * What passes through this computer: the link and the code. Neither is logged
 * or written to a session. The long-lived token the sign-in produces never
 * leaves the server -- the script moves it into the hub's own file.
 *
 * Only the hub's owner can do this: it needs ssh to the server (the same host
 * scripts/hub-deploy.sh ships to, HUB_SSH). For anyone else the first call
 * fails and says so.
 */

import { spawn } from 'node:child_process';

/** One command on the hub's server; `input` goes to its stdin, never onto a command line. */
export type Ssh = (command: string, input?: string) => Promise<{ readonly code: number | null; readonly out: string; readonly err: string }>;

/** The server scripts/hub-deploy.sh ships the hub to. */
export function hubSshHost(env: NodeJS.ProcessEnv = process.env): string {
  return env['HUB_SSH'] ?? 'ovh-heavy';
}

export function sshTo(host: string, timeoutMs = 30_000): Ssh {
  return (command, input) =>
    new Promise((done) => {
      let out = '';
      let err = '';
      let settled = false;
      const finish = (code: number | null, extra = ''): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        done({ code, out, err: err + extra });
      };
      // BatchMode: a host that wants a password is an answer ("cannot reach it"), never a prompt nobody sees.
      const child = spawn('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', '-o', 'LogLevel=ERROR', host, command], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
      const timer = setTimeout(() => {
        child.kill();
        finish(null, `no answer from ${host} within ${timeoutMs / 1000} s`);
      }, timeoutMs);
      child.stdout.on('data', (d: Buffer) => (out += d.toString()));
      child.stderr.on('data', (d: Buffer) => (err += d.toString()));
      child.on('error', (e) => finish(null, `ssh could not start: ${e.message}`));
      child.on('close', (code) => finish(code));
      child.stdin.on('error', () => undefined); // a command that exits before reading its input is reported by its exit code
      child.stdin.end(input ?? '');
    });
}

const SCRIPT = 'sudo -n /srv/senka-hub/hub-signin.sh';
const said = (r: { code: number | null; out: string; err: string }): string => (r.err.trim() || r.out.trim() || `exit ${String(r.code)}`).split('\n').slice(-1)[0]!.slice(0, 300);
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export type SignInKind = 'token' | 'login';

/** The only link this hands on: Anthropic's own authorisation page, over https. */
function authorizeLink(text: string): string | null {
  const line = text.trim().split(/\s+/)[0] ?? '';
  try {
    const u = new URL(line);
    return u.protocol === 'https:' && u.hostname === 'claude.ai' && u.pathname === '/oauth/authorize' ? u.href : null;
  } catch {
    return null; // not a URL: whatever the terminal showed is not passed on as a link
  }
}

/**
 * Null when the server ssh reaches IS the hub this computer's Claude runs on;
 * otherwise why not. The two are configured apart (HUB_SSH, and the hub's
 * address), and a sign-in made on one server would be "confirmed" by asking
 * the other. The hub's /health names its running process (`instance`): read
 * once over the server's loopback and once over the hub's address, it must match.
 */
export async function sameHub(ssh: Ssh, hubUrl: string, get: typeof fetch = fetch): Promise<string | null> {
  const instanceOf = (text: string): string | null => {
    try {
      const i = (JSON.parse(text) as { instance?: unknown }).instance;
      return typeof i === 'string' && i !== '' ? i : null;
    } catch {
      return null; // not the hub's health answer
    }
  };
  const viaSsh = await ssh('curl -fsS -m 5 http://127.0.0.1:7790/health');
  const there = viaSsh.code === 0 ? instanceOf(viaSsh.out) : null;
  if (there === null) return `the team server was not reached over ssh, or runs no hub that can sign in from here: ${said(viaSsh)}`;
  let here: string | null;
  try {
    here = instanceOf(await (await get(`${hubUrl.replace(/\/+$/, '')}/health`, { signal: AbortSignal.timeout(8_000) })).text());
  } catch (e) {
    return `the team server did not answer at its own address: ${e instanceof Error ? e.message : String(e)}`;
  }
  return here === there ? null : 'the server reached over ssh is not the team server this computer uses -- set HUB_SSH to that server';
}

/** Starts the sign-in on the hub and waits for the link the CLI prints. */
export async function startHubSignIn(ssh: Ssh, kind: SignInKind, waitMs = 30_000, pollMs = 1_000): Promise<{ ok: true; link: string } | { ok: false; error: string }> {
  const started = await ssh(`${SCRIPT} start ${kind === 'login' ? 'login' : 'token'}`);
  if (started.code !== 0) return { ok: false, error: `the sign-in could not be started on the team server: ${said(started)}` };
  const until = Date.now() + waitMs;
  for (;;) {
    const r = await ssh(`${SCRIPT} link`);
    if (r.code === 0) {
      const link = authorizeLink(r.out);
      return link !== null ? { ok: true, link } : { ok: false, error: 'the team server answered with something that is not a sign-in link' };
    }
    // 3: the CLI has not printed it yet.
    if (r.code !== 3) return { ok: false, error: `the sign-in on the team server stopped: ${said(r)}` };
    if (Date.now() >= until) return { ok: false, error: `the team server printed no sign-in link within ${Math.round(waitMs / 1000)} s` };
    await sleep(pollMs);
  }
}

/** Gives the sign-in the code from the browser and waits for its verdict. */
export async function finishHubSignIn(ssh: Ssh, code: string, waitMs = 90_000, pollMs = 2_000): Promise<{ ok: true } | { ok: false; error: string }> {
  const typed = code.trim();
  // The same shape the script accepts: refused here, a paste of something else never crosses the network.
  if (!/^[A-Za-z0-9_#.-]{4,512}$/.test(typed)) return { ok: false, error: 'that is not a sign-in code -- copy the code the sign-in page shows' };
  const sent = await ssh(`${SCRIPT} code`, `${typed}\n`);
  if (sent.code !== 0) return { ok: false, error: `the code was not accepted: ${said(sent)}` };
  const until = Date.now() + waitMs;
  for (;;) {
    const r = await ssh(`${SCRIPT} state`);
    const state = r.out.trim().split('\n').slice(-1)[0] ?? '';
    if (r.code !== 0) return { ok: false, error: `the team server did not say how the sign-in ended: ${said(r)}` };
    if (state === 'done') return { ok: true };
    if (state.startsWith('failed')) return { ok: false, error: state.replace(/^failed:?\s*/, '') || 'the sign-in failed' };
    if (Date.now() >= until) return { ok: false, error: `the sign-in did not finish within ${Math.round(waitMs / 1000)} s -- start it again for a new link` };
    await sleep(pollMs);
  }
}
