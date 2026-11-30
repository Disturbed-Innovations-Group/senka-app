/**
 * "Set up the cloud worker" -- one button for the owner (docs/PLAN-cloud.md F2).
 *
 * The Fly worker needs its OWN Senka Cloud account, a worker id enrolled by
 * the owner, and the model keys -- all as Fly secrets. Done by hand that is
 * five steps and three secrets the owner would have to copy around. Done
 * here, from the owner's own signed-in desktop Senka, nobody sees a value:
 *
 *   0. everything that can refuse WITHOUT creating anything is checked first
 *      (signed in, app name, model keys, flyctl reachable)
 *   1. a fresh worker account is created (owner's address + "+senka-worker-<tag>",
 *      a random password that exists only in this process and in Fly)
 *   2. the owner's session mints a one-day enrolment code
 *   3. the worker's session redeems it -> worker id, labelled "fly-<tag>"
 *   4. every secret goes, on STDIN, to the configured target (WorkerTarget):
 *      Fly -- `flyctl secrets import --stage`; nothing is deployed here, staged
 *      secrets apply on the next `fly deploy` (a production step, "ship it");
 *      ssh -- the server's env file is replaced and its worker restarted, so
 *      the new worker runs at once and the previous worker account is retired.
 *
 * PARTIAL WORK IS ALWAYS NAMED. Once step 1 has run, every failure says which
 * account (and worker) now exists, and that pressing again makes a NEW one
 * with a new tag rather than repairing this one -- an orphan the owner was
 * told about, labelled so it can be told apart, is not a silent orphan.
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Cloud, CloudError, type SecretBox } from './cloud.ts';
import { JobBoard } from './job-board.ts';

export interface FlyResult {
  readonly code: number;
  readonly stdout: string;
  /** stderr tail with every value written to stdin removed; safe to show. */
  readonly said: string;
  readonly timedOut: boolean;
  /** stdout hit the cap: anything parsed from it is incomplete. */
  readonly truncated: boolean;
}

/** What runs flyctl. */
export type RunFly = (args: readonly string[], stdin?: string) => Promise<FlyResult>;

/** What runs ssh: same shape and the same scrubbing as flyctl. */
export type RunSsh = RunFly;

/**
 * WHERE THE WORKER RUNS (2026-10-14). It used to be only a Fly app; the owner's
 * worker now runs on his own server (a container reached over ssh). The target
 * is a small file the owner writes, `<stateRoot>/cloud-worker.json`:
 *
 *   {"target": {"kind": "fly", "app": "senka-worker"}}
 *   {"target": {"kind": "ssh", "host": "ovh-heavy",
 *               "envPath": "/etc/senka-worker.env",
 *               "restartCmd": "/usr/local/sbin/run-senka-worker"},
 *    "phonePageUrl": "https://..."}
 *
 * No file = no target: the button is off and says where to set one, instead of
 * guessing a Fly app that may run nothing (an orphan account every press).
 * The ssh values go into a remote command line, so each is held to a narrow
 * shape: a host that cannot start with '-' (no `-oProxyCommand=`), and two
 * absolute paths with no spaces, quotes or shell characters.
 */
export type WorkerTarget =
  | { readonly kind: 'fly'; readonly app: string }
  | { readonly kind: 'ssh'; readonly host: string; readonly envPath: string; readonly restartCmd: string };

export interface WorkerConfig {
  readonly target: WorkerTarget | null;
  /** The "ask from your phone" page, published wherever the owner chose; null = none. */
  readonly phonePageUrl: string | null;
  /** Why the file could not be used, when it exists; null when fine or absent. */
  readonly problem: string | null;
  readonly file: string;
}

export const WORKER_CONFIG_FILE = 'cloud-worker.json';
const SSH_HOST = /^[A-Za-z0-9_][A-Za-z0-9._@-]{0,252}$/;
const SAFE_PATH = /^\/[A-Za-z0-9._/-]{1,255}$/;

export function validSshHost(host: string): boolean {
  return SSH_HOST.test(host);
}
export function validRemotePath(path: string): boolean {
  return SAFE_PATH.test(path) && !path.split('/').includes('..');
}

/** Validates the parsed file. Throws with the reason; the loader turns it into `problem`. */
export function parseWorkerConfig(raw: unknown): { target: WorkerTarget | null; phonePageUrl: string | null } {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error('it is not a JSON object');
  const o = raw as Record<string, unknown>;
  let phonePageUrl: string | null = null;
  if (o['phonePageUrl'] !== undefined && o['phonePageUrl'] !== null) {
    const u = o['phonePageUrl'];
    if (typeof u !== 'string' || !/^https:\/\/[^\s"'<>]+$/.test(u)) throw new Error('phonePageUrl must be an https:// address');
    phonePageUrl = u;
  }
  const t = o['target'];
  if (t === undefined || t === null) return { target: null, phonePageUrl };
  if (typeof t !== 'object' || Array.isArray(t)) throw new Error('target must be an object');
  const tt = t as Record<string, unknown>;
  if (tt['kind'] === 'fly') {
    const app = tt['app'];
    if (typeof app !== 'string' || !validApp(app)) throw new Error('target.app is not a valid Fly app name');
    return { target: { kind: 'fly', app }, phonePageUrl };
  }
  if (tt['kind'] === 'ssh') {
    const { host, envPath, restartCmd } = tt;
    if (typeof host !== 'string' || !validSshHost(host)) throw new Error('target.host must be an ssh host or alias (letters, digits, . _ @ -; not starting with -)');
    if (typeof envPath !== 'string' || !validRemotePath(envPath)) throw new Error('target.envPath must be an absolute path without spaces or shell characters');
    if (typeof restartCmd !== 'string' || !validRemotePath(restartCmd)) throw new Error('target.restartCmd must be one absolute program path, no arguments');
    return { target: { kind: 'ssh', host, envPath, restartCmd }, phonePageUrl };
  }
  throw new Error('target.kind must be "fly" or "ssh"');
}

/** Read on every call (a tiny file the owner edits by hand); never throws. */
export function loadWorkerConfig(stateRoot: string): WorkerConfig {
  const file = join(stateRoot, WORKER_CONFIG_FILE);
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { target: null, phonePageUrl: null, problem: null, file };
    return { target: null, phonePageUrl: null, problem: `could not read it (${(e as Error).message})`, file };
  }
  try {
    return { ...parseWorkerConfig(JSON.parse(text.replace(/^﻿/, ''))), problem: null, file };
  } catch (e) {
    return { target: null, phonePageUrl: null, problem: (e as Error).message, file };
  }
}

/** The ssh delivery: where, and the runner that talks to it. */
export interface SshDelivery {
  readonly host: string;
  readonly envPath: string;
  readonly restartCmd: string;
  readonly run: RunSsh;
  /**
   * Whether the NEW worker id answered on the board after the restart: null =
   * seen, otherwise why not. A restart script that exits 0 proves nothing about
   * a worker that then fails to sign in. Default: the owner's board, polled for
   * up to a minute; tests pass a fake.
   */
  readonly seen?: (workerId: string) => Promise<string | null>;
}

/**
 * After an ssh setup the server runs the NEW worker; cloud workers enrolled
 * before stay listed on the board. Which of them this server ran is not known
 * here (labels say how a worker was ENROLLED -- the one moved off Fly is still
 * "fly-..."), so each is named with "may", never "remove it". The ids come from
 * the board (owner's view), never from the server's env file.
 */
export function previousWorkerWarnings(before: readonly { id: string; kind: string; label?: string }[], newId: string, host: string): string[] {
  return before
    .filter((w) => w.kind === 'cloud' && w.id !== newId)
    .map((w) => `cloud worker ${w.label ? `${w.label} ` : ''}(${w.id}) was enrolled before; if it ran on ${host} it is no longer served there and can be removed once the board shows it off`);
}

/** Polls the owner's board until `workerId` has been heard from (null), or says why not. */
export function boardSeen(owner: Cloud, timeoutMs = 60_000, everyMs = 3_000): (workerId: string) => Promise<string | null> {
  return async (workerId) => {
    const until = Date.now() + timeoutMs;
    let why = `it did not report to the board within ${Math.round(timeoutMs / 1000)} s`;
    for (;;) {
      try {
        const ws = await new JobBoard(owner).workers();
        if (ws.some((w) => w.id === workerId && w.seconds_ago !== null && w.seconds_ago < 120)) return null;
      } catch (e) {
        // Not "not seen": the board itself did not answer, and that is the reason given.
        why = `the board could not be read to check (${(e as Error).message})`;
      }
      if (Date.now() >= until) return why;
      await new Promise((r) => setTimeout(r, everyMs));
    }
  };
}

/** ssh options for an unattended call: never a prompt, never a hang on a dead host. */
const SSH_OPTS: readonly string[] = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10'];

export interface SetupDeps {
  /** The owner's signed-in cloud (the daemon's own). */
  readonly owner: Cloud;
  /** The Fly app; ignored when `ssh` is given. */
  readonly app: string;
  readonly runFly: RunFly;
  /** Deliver to a server over ssh instead of Fly: the env file is replaced and the worker restarted. */
  readonly ssh?: SshDelivery;
  /** Key values by NAME (providers.ts lookupKey); never logged. */
  readonly lookupKey: (name: string) => string | null;
  /** For tests: the worker's Cloud. Default: a fresh in-memory one. */
  readonly makeWorkerCloud?: () => Promise<{ cloud: Cloud; cleanup: () => Promise<void> }>;
  readonly random?: (bytes: number) => string;
  readonly log?: (line: string) => void;
}

export interface SetupResult {
  /** Where the secrets went: 'fly' = staged for the next deploy; 'ssh' = written and the worker restarted. */
  readonly target: 'fly' | 'ssh';
  /** The Fly app, or the ssh host. */
  readonly app: string;
  /** True only when the new worker was HEARD FROM on the board (ssh); Fly always false, it waits for a deploy. */
  readonly applied: boolean;
  readonly createdApp: boolean;
  readonly workerId: string;
  readonly workerLabel: string;
  readonly workerEmail: string;
  /** Names of what was staged, never values. */
  readonly staged: readonly string[];
  /** Keys that were not available here and so are NOT in the worker. */
  readonly missing: readonly string[];
  /** Things that did not go as planned but do not stop the worker. */
  readonly warnings: readonly string[];
}

export const MODEL_KEYS: readonly string[] = ['KIMI_CODING_API_KEY', 'DEEPSEEK_API_KEY'];

/** A refusal the owner can act on. The route answers it as a 400, not as a Senka bug. */
function refuse(message: string): CloudError {
  return new CloudError(message, 400);
}

class MemoryBox implements SecretBox {
  private readonly map = new Map<string, string>();
  async load(): Promise<void> {}
  get(name: string): string | null {
    return this.map.get(name) ?? null;
  }
  async set(name: string, value: string): Promise<void> {
    this.map.set(name, value);
  }
  async delete(name: string): Promise<boolean> {
    return this.map.delete(name);
  }
  reason(): string | null {
    return null;
  }
}

/** owner@x.com -> owner+senka-worker-ab12cd@x.com: valid, and mail reaches the owner. */
export function workerEmailFor(ownerEmail: string, tag: string): string {
  const at = ownerEmail.lastIndexOf('@');
  if (at <= 0) throw new Error(`the owner's email "${ownerEmail}" has no @`);
  const local = ownerEmail.slice(0, at).split('+')[0];
  return `${local}+senka-worker-${tag}@${ownerEmail.slice(at + 1)}`;
}

/** Fly app names: lowercase letters, digits and dashes. */
export function validApp(name: string): boolean {
  return /^[a-z][a-z0-9-]{1,61}[a-z0-9]$/.test(name);
}

function sshSaid(r: FlyResult): string {
  if (r.timedOut) return 'ssh did not answer in time';
  return r.said !== '' ? `ssh said: ${r.said}` : `ssh exited ${r.code}`;
}

function flySaid(r: FlyResult): string {
  if (r.timedOut) return 'flyctl did not answer in time';
  return r.said !== '' ? `flyctl said: ${r.said}` : `flyctl exited ${r.code}`;
}

/** Whether `app` is in `flyctl apps list --json`. Throws when the output cannot be read -- never "not there". */
export function appListed(r: FlyResult, app: string): boolean {
  if (r.truncated) throw refuse('the flyctl app list was too long to read; check the app by hand');
  let rows: unknown;
  try {
    rows = JSON.parse(r.stdout);
  } catch {
    throw refuse(`could not read flyctl's app list (${flySaid(r)})`);
  }
  if (!Array.isArray(rows)) throw refuse('flyctl\'s app list was not a list');
  return rows.some((x) => typeof x === 'object' && x !== null && ((x as { Name?: unknown }).Name === app || (x as { name?: unknown }).name === app));
}

export async function setupCloudWorker(d: SetupDeps): Promise<SetupResult> {
  const log = d.log ?? ((l) => console.log(l));
  const random = d.random ?? ((n: number) => randomBytes(n).toString('hex'));
  const warnings: string[] = [];

  // 0. Every refusal that needs nothing created.
  const ssh = d.ssh;
  if (ssh !== undefined) {
    if (!validSshHost(ssh.host)) throw refuse(`"${ssh.host}" is not a usable ssh host`);
    if (!validRemotePath(ssh.envPath) || !validRemotePath(ssh.restartCmd)) throw refuse('the ssh target\'s envPath and restartCmd must be plain absolute paths');
  } else if (!validApp(d.app)) throw refuse(`"${d.app}" is not a valid Fly app name`);
  const st = d.owner.status();
  if (st['signedIn'] !== true || typeof st['email'] !== 'string' || typeof st['url'] !== 'string') {
    throw refuse('sign in to Senka Cloud first (Settings → Team)');
  }
  const ownerEmail = st['email'];
  const url = st['url'];
  const key = d.owner.publicKey();
  if (key === null) throw refuse('this Senka has no cloud key configured');

  const keyLines: string[] = [];
  const missing: string[] = [];
  for (const name of MODEL_KEYS) {
    const v = d.lookupKey(name);
    if (v === null || v.trim() === '') missing.push(name);
    else if (/[\r\n]/.test(v)) throw refuse(`${name} contains a line break; refusing to stage it`);
    else keyLines.push(`${name}=${v}`);
  }
  if (keyLines.length === 0) throw refuse(`no model key is available on this PC (${missing.join(', ')}); the worker would have nothing to run`);

  let createdApp = false;
  if (ssh !== undefined) {
    // The same door step 4 will use, tried before any account exists: a host
    // that does not answer, or a sudo that would prompt, refuses here.
    const probe = await ssh.run([...SSH_OPTS, ssh.host, `sudo -n true && test -x ${ssh.restartCmd}`]);
    if (probe.code !== 0) {
      throw refuse(`cannot use ${ssh.host} over ssh (${sshSaid(probe)}). It needs key login without a prompt, passwordless sudo, and ${ssh.restartCmd} on the server.`);
    }
  } else {
    const apps = await d.runFly(['apps', 'list', '--json']);
    if (apps.code !== 0) throw refuse(`flyctl could not list apps (${flySaid(apps)}). If it is not logged in: flyctl auth login`);
    if (!appListed(apps, d.app)) {
      const made = await d.runFly(['apps', 'create', d.app, '--org', 'personal']);
      if (made.code !== 0) throw refuse(`could not create the Fly app "${d.app}" (${flySaid(made)})`);
      createdApp = true;
    }
  }
  const where = ssh !== undefined ? ssh.host : d.app;

  // 1-3. From here on, something exists; every failure says what.
  const tag = random(4);
  const workerLabel = `${ssh !== undefined ? 'srv' : 'fly'}-${tag}`;
  const workerEmail = workerEmailFor(ownerEmail, tag);
  const password = random(24);
  const again = 'Pressing the button again creates a NEW worker account with a new tag; it does not repair this one.';
  const made = d.makeWorkerCloud !== undefined ? await d.makeWorkerCloud() : await freshCloud(url, key);
  const workerCloud = made.cloud;
  let workerId: string;
  try {
    let signed: { confirmEmail: boolean };
    try {
      signed = await workerCloud.signUp(workerEmail, password);
    } catch (e) {
      // The server may have created the account before the answer was lost.
      const msg = `the worker account ${workerEmail} may have been created, but signing it up did not complete: ${(e as Error).message}. ${again}`;
      if (e instanceof CloudError) throw new CloudError(msg, e.status === 0 ? 0 : 400);
      throw new Error(msg, { cause: e });
    }
    if (signed.confirmEmail) {
      throw refuse(
        `the cloud wants ${workerEmail} confirmed by email before it can sign in. The account exists but cannot be used. ` +
          `Turn "Confirm email" off in the Senka Cloud project (Auth settings), then press again. ${again}`,
      );
    }
    try {
      const code = await new JobBoard(d.owner).createEnrolment(workerLabel);
      workerId = await new JobBoard(workerCloud).enrol(code);
    } catch (e) {
      const msg = `the worker account ${workerEmail} was created but not enrolled: ${(e as Error).message}. ${again}`;
      // A cloud refusal is the owner's to act on (400). Anything else is a bug
      // HERE: kept as a plain Error so the route answers 500 and logs it.
      if (e instanceof CloudError) throw new CloudError(msg, e.status === 0 ? 0 : 400);
      throw new Error(msg, { cause: e });
    }
  } finally {
    workerCloud.stop();
    try {
      await made.cleanup();
    } catch (e) {
      // Never let a temp-folder cleanup replace the error that matters.
      log(`cloud setup: could not remove a temporary folder (${(e as Error).message})`);
    }
  }

  // 4. Secrets, on stdin, staged for the next deploy.
  const lines = [
    `SENKA_CLOUD_URL=${url}`,
    `SENKA_CLOUD_KEY=${key}`,
    `SENKA_WORKER_EMAIL=${workerEmail}`,
    `SENKA_WORKER_PASSWORD=${password}`,
    `SENKA_WORKER_ID=${workerId}`,
    ...keyLines,
  ];
  const ready = `Worker ${workerLabel} (${workerEmail}, id ${workerId}) exists and is enrolled`;

  if (ssh !== undefined) {
    // 4 (ssh). The env file is REPLACED from stdin (never argv), checked
    // against the hash of what was sent (a stdin cut short must not be
    // restarted onto), then the worker restarted. The exit code says which
    // step failed: before the restart, the running worker keeps its OLD account.
    // The hash is of high-entropy secrets: it names the content, it does not reveal it.
    const body = `${lines.join('\n')}\n`;
    const sha = createHash('sha256').update(body, 'utf8').digest('hex');
    const cmd =
      `sudo -n install -m 600 -o root -g root /dev/stdin ${ssh.envPath} || exit 41; ` +
      `echo "${sha}  ${ssh.envPath}" | sudo -n sha256sum -c --status || exit 43; ` +
      `sudo -n ${ssh.restartCmd} || exit 42`;
    const put = await ssh.run([...SSH_OPTS, ssh.host, cmd], body);
    if (put.timedOut || (put.code !== 0 && put.code !== 41 && put.code !== 42 && put.code !== 43)) {
      // A dropped connection (ssh's own 255) can land after any step.
      throw refuse(
        `ssh to ${ssh.host} ${put.timedOut ? 'did not answer' : `ended without saying which step failed (${sshSaid(put)})`}: ${ssh.envPath} may or may not be replaced, and the worker may or may not have restarted. ${ready}. Check ${ssh.envPath} and the worker on ${ssh.host}. ${again}`,
      );
    }
    if (put.code === 41) {
      throw refuse(`could not write ${ssh.envPath} on ${ssh.host} (${sshSaid(put)}). ${ready}, but the server does not know it; the running worker keeps its old account. ${again}`);
    }
    if (put.code === 43) {
      throw refuse(`${ssh.envPath} on ${ssh.host} does not match what was sent (cut short?); the worker was NOT restarted onto it and keeps its old account until restarted -- do not restart it on this file. ${ready}. ${again}`);
    }
    if (put.code === 42) {
      throw refuse(`${ssh.envPath} on ${ssh.host} now holds the new worker, but restarting it failed (${sshSaid(put)}): the running worker still uses its OLD account until ${ssh.restartCmd} runs. ${ready}.`);
    }
    // Restarted is not running: the new id must be heard from on the board.
    const notSeen = await (ssh.seen ?? boardSeen(d.owner))(workerId);
    if (notSeen !== null) warnings.push(`the worker on ${ssh.host} was written and restarted, but ${notSeen}; check its logs there`);
    return {
      target: 'ssh',
      app: where,
      applied: notSeen === null,
      createdApp,
      workerId,
      workerLabel,
      workerEmail,
      staged: lines.map((l) => l.slice(0, l.indexOf('='))),
      missing,
      warnings,
    };
  }

  const imp = await d.runFly(['secrets', 'import', '--app', d.app, '--stage'], lines.join('\n'));
  if (imp.timedOut) {
    throw refuse(
      `flyctl did not answer while storing the secrets: they may or may not be in Fly. Worker ${workerLabel} (${workerEmail}, id ${workerId}) exists and is enrolled. ` +
        `Check with: flyctl secrets list --app ${d.app}. ${again}`,
    );
  }
  if (imp.code !== 0) {
    throw refuse(
      `could not store the secrets in Fly (${flySaid(imp)}). Worker ${workerLabel} (${workerEmail}, id ${workerId}) exists and is enrolled, ` +
        `but the Fly app does not know it. ${again}`,
    );
  }

  // A stale enrol code beside the new id: harmless (the worker prefers the
  // id), but said rather than left for the next reader to puzzle over.
  const listed = await d.runFly(['secrets', 'list', '--app', d.app, '--json']);
  if (listed.code !== 0 || listed.truncated) {
    warnings.push(`could not check Fly for a stale SENKA_WORKER_ENROL_CODE (${flySaid(listed)})`);
  } else if (listed.stdout.includes('"SENKA_WORKER_ENROL_CODE"')) {
    const unset = await d.runFly(['secrets', 'unset', 'SENKA_WORKER_ENROL_CODE', '--app', d.app, '--stage']);
    if (unset.code !== 0) warnings.push(`a stale SENKA_WORKER_ENROL_CODE is still set in Fly (${flySaid(unset)}); the worker ignores it`);
  }

  return {
    target: 'fly',
    app: where,
    applied: false,
    createdApp,
    workerId,
    workerLabel,
    workerEmail,
    staged: lines.map((l) => l.slice(0, l.indexOf('='))),
    missing,
    warnings,
  };
}

/**
 * The real flyctl, from the owner's install. stdout is kept for parsing (app
 * and secret NAME lists). stderr is kept as a short tail with every value we
 * wrote on stdin removed -- so a failure can say WHY, and still never show a
 * value. A timeout is reported as a timeout; the promise settles on `exit`
 * too, because a helper process holding the pipes must not hang the button.
 */
export function flyctlRunner(
  flyctl = join(process.env['USERPROFILE'] ?? process.env['HOME'] ?? '', '.fly', 'bin', process.platform === 'win32' ? 'flyctl.exe' : 'flyctl'),
  timeoutMs = 120_000,
): RunFly {
  return stdinRunner(flyctl, 'flyctl', timeoutMs);
}

/**
 * The owner's ssh (Windows OpenSSH or the system one), with the flyctl runner's
 * guarantees: values only on stdin, scrubbed from anything said, a timeout that
 * answers. Host aliases come from the owner's ~/.ssh/config.
 */
export function sshRunner(ssh = 'ssh', timeoutMs = 180_000): RunSsh {
  return stdinRunner(ssh, 'ssh', timeoutMs);
}

function stdinRunner(bin: string, label: string, timeoutMs: number): RunFly {
  const CAP = 1_000_000;
  return (args, stdin) =>
    new Promise((resolve) => {
      const values = (stdin ?? '')
        .split('\n')
        .map((l) => l.slice(l.indexOf('=') + 1))
        .filter((v) => v.length >= 4);
      const unvalue = (s: string): string => {
        let t = s;
        for (const v of values) t = t.split(v).join('[value]');
        return t;
      };
      const scrub = (s: string): string => unvalue(s).replace(/\s+/g, ' ').trim().slice(-300);
      let out = '';
      let err = '';
      let truncated = false;
      let timedOut = false;
      let settled = false;
      // Declared before `finish`, which a synchronous spawn failure calls at once.
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (code: number): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        // stdout too: a remote script that echoes its environment must not hand a value back.
        resolve({ code, stdout: unvalue(out), said: scrub(err), timedOut, truncated });
      };
      let child: ChildProcessWithoutNullStreams;
      try {
        child = spawn(bin, [...args], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
      } catch (e) {
        err = `could not start ${label}: ${(e as Error).message}`;
        finish(127);
        return;
      }
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (s: string) => {
        if (out.length + s.length > CAP) truncated = true;
        else out += s;
      });
      child.stderr.on('data', (s: string) => {
        // Kept long enough that a value is never cut in half before it is
        // scrubbed; only the scrubbed text is ever shortened.
        err = (err + s).slice(-65_536);
      });
      timer = setTimeout(() => {
        timedOut = true;
        child.kill();
        // If the pipes never close (a helper inherited them), still answer.
        setTimeout(() => finish(124), 2000).unref?.();
      }, timeoutMs);
      child.on('error', (e) => {
        err = `could not start ${label}: ${e.message}`;
        finish(127);
      });
      child.on('exit', (code) =>
        setTimeout(() => {
          // close never came: a helper still holds the pipes, so stdout may be cut.
          if (!settled) truncated = true;
          finish(timedOut ? 124 : (code ?? 1));
        }, 500).unref?.(),
      );
      child.on('close', (code) => finish(timedOut ? 124 : (code ?? 1)));
      child.stdin.on('error', () => {});
      child.stdin.end(stdin ?? '');
    });
}

async function freshCloud(url: string, key: string): Promise<{ cloud: Cloud; cleanup: () => Promise<void> }> {
  // The folder only ever holds this throwaway config; the session lives in memory.
  const root = await mkdtemp(join(tmpdir(), 'senka-setup-'));
  const c = new Cloud({ stateRoot: root, secrets: new MemoryBox(), env: {} });
  await c.load();
  await c.setConfig(url, key);
  return { cloud: c, cleanup: () => rm(root, { recursive: true, force: true }) };
}
