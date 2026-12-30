/**
 * The computer half of "model on the hub, tools on the computer" (hub.ts is
 * the other half, hub-protocol.ts what they say).
 *
 * A computer with SENKA_HUB_URL and SENKA_HUB_TOKEN (the key store, or the
 * environment) runs its Claude steps on the hub instead of a local CLI. The
 * hub's process is handed to the rest of Senka as a child process look-alike
 * (HubChild): stdout, stderr, stdin, close -- so cli-live.ts and runChild
 * drive it exactly as they drive a local `claude`, and nothing above them
 * changes. A tool call the hub's CLI makes arrives as a `call` event; it is
 * POSTed to the run's local live server (the one a local live MCP server would
 * POST to), held there until the agent loop runs it through ITS policy gate,
 * and the answer goes back to the hub. Nothing listens on the computer for the
 * hub: every connection is opened from here.
 */

import { EventEmitter } from 'node:events';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { PassThrough, Writable } from 'node:stream';
import { appendFile, writeFile } from 'node:fs/promises';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { lookupKey } from './providers.ts';
import { HUB_POLL_MS, HUB_REVOKED_MARK, HUB_WHY_REVOKED, currentHubTarget, type HubAnswer, type HubEvent, type HubRunSpec, type HubTarget } from './hub-protocol.ts';
import type { HubWindows } from './plan-usage.ts';

export type { HubTarget };

/** The hub this computer uses (key store first, then the environment), or null when it uses its own CLI. */
export function hubTarget(lookup: (name: string) => string | null = lookupKey): HubTarget | null {
  return currentHubTarget(lookup);
}

/** A hub that cannot be reached for this long, poll after poll, has lost the run. Under the hub's own idle limit. */
const LOST_MS = 90_000;
const RETRY_MS = 2_000;
const REQUEST_MS = 30_000;

export class HubError extends Error {
  readonly status: number;
  /** The hub's machine-readable reason, when it gave one (HUB_WHY_REVOKED). */
  readonly why: string | undefined;
  /** A 401 on the person's Senka Cloud sign-in (not a typed SENKA_HUB_TOKEN): says what to sign in to again. */
  readonly cloudSignIn: boolean;
  constructor(status: number, message: string, why?: string, cloudSignIn = false) {
    super(message);
    this.status = status;
    this.why = why;
    this.cloudSignIn = cloudSignIn;
  }
}

/** The token to send now: the live one for a Cloud sign-in, the typed one otherwise. */
async function bearer(target: HubTarget, refused?: string): Promise<string> {
  if (target.fresh === undefined) return target.token;
  const t = await target.fresh(refused);
  if (t === null) throw new HubError(401, 'the Senka Cloud sign-in expired and could not be renewed; sign in again');
  return t;
}

/**
 * One request. A 401 on a Cloud token is answered the way Cloud.asUser answers
 * one: renew once, send once more. Measured 2026-10-26: a parked run kept the
 * token it started with, an hour later every poll was refused as expired, and
 * the router benched Claude for an hour although nothing was signed out.
 */
async function request(target: HubTarget, path: string, body?: unknown, timeoutMs = REQUEST_MS): Promise<Record<string, unknown>> {
  if (target.fresh === undefined) return send(target.url, target.token, path, body, timeoutMs);
  try {
    const token = await bearer(target);
    try {
      return await send(target.url, token, path, body, timeoutMs);
    } catch (e) {
      if (!(e instanceof HubError) || e.status !== 401 || e.why === HUB_WHY_REVOKED) throw e;
      return await send(target.url, await bearer(target, token), path, body, timeoutMs);
    }
  } catch (e) {
    // Tagged where it is known which token was sent; the failure reads it (cli-provider.ts hubFailure).
    if (e instanceof HubError && e.status === 401 && e.why !== HUB_WHY_REVOKED) throw new HubError(401, e.message, e.why, true);
    throw e;
  }
}

/** The same request, for the team's shared MCP tools (hub-mcp.ts). */
export { request as hubRequest };

async function send(url: string, token: string, path: string, body: unknown, timeoutMs: number): Promise<Record<string, unknown>> {
  const res = await fetch(`${url}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    json = text === '' ? {} : (JSON.parse(text) as Record<string, unknown>);
  } catch {
    throw new HubError(res.status, `the hub answered ${res.status} with something that is not JSON: ${text.slice(0, 200)}`);
  }
  if (!res.ok) throw new HubError(res.status, `the hub refused (${res.status}): ${String(json['error'] ?? text.slice(0, 200))}`, typeof json['why'] === 'string' ? json['why'] : undefined);
  return json;
}

/** The hub's own Codex limits (account/rateLimits/read on its sign-in), as JSON; null when the hub has no Codex. */
export async function hubCodexLimits(target: HubTarget): Promise<string | null> {
  const r = await request(target, '/hub/codex-limits', undefined, 25_000);
  return typeof r['limits'] === 'string' ? r['limits'] : null;
}

/** The hub's Claude limits as a rate_limit_event line (hub.ts /hub/claude-limits); null when it has no reading. */
export async function hubClaudeLimits(target: HubTarget): Promise<string | null> {
  const r = await request(target, '/hub/claude-limits', undefined, 25_000);
  return typeof r['event'] === 'string' ? r['event'] : null;
}

/** Kimi's windows as the hub last read them (hub.ts /hub/kimi-limits): key -> percent and reset, or null when it has none. */
export async function hubKimiLimits(target: HubTarget): Promise<HubWindows | null> {
  return hubWindows(target, '/hub/kimi-limits');
}

/** Gemini's windows as agy on the hub last said them (hub.ts /hub/gemini-limits), or null when it has none. */
export async function hubGeminiLimits(target: HubTarget): Promise<HubWindows | null> {
  return hubWindows(target, '/hub/gemini-limits');
}

async function hubWindows(target: HubTarget, path: string): Promise<HubWindows | null> {
  const r = await request(target, path, undefined, 25_000);
  const w = r['windows'];
  if (w === null || typeof w !== 'object') return null;
  const out: Record<string, { usedPercent: number; resetsAt: number }> = {};
  for (const [k, v] of Object.entries(w as Record<string, { usedPercent?: unknown; resetsAt?: unknown }>)) {
    if (typeof v?.usedPercent === 'number' && typeof v.resetsAt === 'number') out[k] = { usedPercent: v.usedPercent, resetsAt: v.resetsAt };
  }
  // readAt: when the hub read it (its own poll or a run), so the card's age is the hub's, not this request's.
  const readAt = typeof r['readAt'] === 'number' ? r['readAt'] : null;
  // why: the hub's reason its last read failed (hub.ts agyUsageWhy), kept with no figure too so the card can say it.
  const why = typeof r['why'] === 'string' && r['why'] !== '' ? r['why'] : null;
  if (Object.keys(out).length === 0 && why === null) return null;
  return { windows: out, readAt, ...(why !== null ? { why } : {}) };
}

/** The hub's long-lived Claude sign-in as it reports it (hub.ts /hub/logins): when it ends, and how its check at the hub's start went. */
export interface HubLongLived {
  readonly expiresAt: string | null;
  readonly revision?: string;
  readonly startProbe: { readonly at: string; readonly ok: boolean; readonly why?: string } | null;
}

/** Null when the hub runs Claude on an ordinary login -- one that can end without warning. */
export async function hubLongLived(target: HubTarget): Promise<HubLongLived | null> {
  const l = (await request(target, '/hub/logins', undefined, 25_000))['claudeLongLived'];
  if (l === null || typeof l !== 'object') return null;
  const o = l as Record<string, unknown>;
  const p = o['startProbe'] !== null && typeof o['startProbe'] === 'object' ? (o['startProbe'] as Record<string, unknown>) : null;
  return {
    expiresAt: typeof o['expiresAt'] === 'string' ? o['expiresAt'] : null,
    ...(typeof o['revision'] === 'string' ? { revision: o['revision'] } : {}),
    startProbe: p === null ? null : { at: String(p['at'] ?? ''), ok: p['ok'] === true, ...(typeof p['why'] === 'string' ? { why: p['why'] } : {}) },
  };
}

/** Where a live run's tool calls go on this computer: LiveRun's own server and token. */
export interface LocalLive {
  readonly url: string;
  readonly token: string;
}

/**
 * The hub's process, shaped like the child process cli-live.ts and runChild
 * read. `pid` is undefined: nothing runs here, so killTree has nothing to
 * kill; `stop()` ends it on the hub instead.
 */
export class HubChild extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly stdin: Writable;
  readonly pid: number | undefined = undefined;
  exitCode: number | null = null;
  /** Capture mode: the hub's recorded calls, written into `callsFile` before close. */
  recorded: string | undefined;
  /** agy: the hub's gate decisions log, with the exit. */
  gate: string | undefined;
  private done = false;
  private stopping = false;
  private readonly liveRequests = new AbortController();
  private readonly target: HubTarget;
  readonly id: string;
  private readonly live: LocalLive | undefined;
  private readonly callsFile: string | undefined;

  /** The hub this run is on, as login-watch.ts names a place. */
  get host(): string {
    return new URL(this.target.url).host;
  }

  constructor(target: HubTarget, id: string, live: LocalLive | undefined, callsFile: string | undefined) {
    super();
    this.target = target;
    this.id = id;
    this.live = live;
    this.callsFile = callsFile;
    // The prompt goes down in one piece, like a local process's stdin.end(input).
    let pending = '';
    this.stdin = new Writable({
      write: (chunk: Buffer | string, _enc, cb) => {
        pending += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
        cb();
      },
      final: (cb) => {
        request(this.target, `/hub/run/${this.id}/stdin`, { data: pending, end: true }).then(
          () => cb(),
          (e: unknown) => {
            this.diagnostic(`[hub: the prompt did not reach the hub: ${(e as Error).message}]`);
            void this.stop('the prompt did not arrive');
            cb();
          },
        );
      },
    });
    this.stdin.on('error', () => undefined);
    void this.pump();
  }

  // A request may fail after the run has already closed its streams.
  private diagnostic(detail: string): void {
    if (this.stderr.writableEnded || this.stderr.destroyed) console.error(detail);
    else this.stderr.write(`\n${detail}`);
  }

  /** End the run on the hub. Never throws; the run ends there on its own anyway when nobody asks. */
  async stop(why = 'Senka ended this step'): Promise<void> {
    if (this.done || this.stopping) return;
    this.stopping = true;
    this.liveRequests.abort(new Error(why));
    try {
      await request(this.target, `/hub/run/${this.id}/kill`, { why }, 10_000);
    } catch (e) {
      console.error(`hub-client: run ${this.id} could not be stopped on the hub (${(e as Error).message}); the hub ends it after its idle limit`);
    }
  }

  /** ChildProcess.kill look-alike. */
  kill(): boolean {
    void this.stop();
    return true;
  }

  private async pump(): Promise<void> {
    let after = 0;
    let lostSince = 0;
    let why: string | undefined;
    let code: number | null = null;
    for (;;) {
      let events: HubEvent[];
      try {
        const r = await request(this.target, `/hub/run/${this.id}/events?after=${after}&wait=${HUB_POLL_MS}`, undefined, HUB_POLL_MS + 15_000);
        events = (r['events'] as HubEvent[] | undefined) ?? [];
        lostSince = 0;
      } catch (e) {
        // A run the hub no longer knows (ended and forgotten, hub restarted) cannot come back.
        if (e instanceof HubError && e.status === 404) {
          why = `the hub no longer knows this run (${e.message})`;
          break;
        }
        // Final: request() already renewed once. Waiting 90 s and calling it a lost connection would hide a sign-out.
        if (e instanceof HubError && e.status === 401) {
          why = e.message;
          break;
        }
        if (lostSince === 0) lostSince = Date.now();
        if (Date.now() - lostSince > LOST_MS) {
          why = `the hub could not be reached for ${Math.round(LOST_MS / 1000)} s (${(e as Error).message})`;
          void this.stop('its computer lost the connection');
          break;
        }
        await new Promise((ok) => setTimeout(ok, RETRY_MS));
        continue;
      }
      let exited = false;
      for (const e of events) {
        after = Math.max(after, e.seq);
        if (e.type === 'stdout') this.stdout.write(e.data);
        else if (e.type === 'stderr') this.stderr.write(e.data);
        else if (e.type === 'call') void this.relay(e.call, e.name, e.args);
        else if (e.type === 'exit') {
          code = e.code;
          this.recorded = e.recorded;
          this.gate = e.gate;
          // Revoked: a fixed mark, so the provider can tell it apart from any
          // other way a process ends (cli-provider.ts revokedOnHub).
          if (e.why === HUB_WHY_REVOKED) this.stderr.write(`\n${HUB_REVOKED_MARK} ${e.detail ?? ''}`);
          else if (e.why !== undefined) this.stderr.write(`\n[hub: ${e.why}]`);
          exited = true;
        }
      }
      if (exited) break;
    }
    if (why !== undefined) this.stderr.write(`\n[hub: ${why}]`);
    // Live: relay() already wrote each call here as it ran; the hub's copy only arrives with the exit.
    if (this.live === undefined && this.callsFile !== undefined && this.recorded !== undefined) {
      await writeFile(this.callsFile, this.recorded, 'utf8').catch((e: unknown) => this.stderr.write(`\n[hub: the recorded calls could not be written here: ${String(e)}]`));
    }
    this.done = true;
    this.liveRequests.abort();
    this.exitCode = code;
    this.stdout.end();
    this.stderr.end();
    // After the streams have given out their last data, as a real process's close does.
    await Promise.all([ended(this.stdout), ended(this.stderr)]);
    this.emit('exit', code, null);
    this.emit('close', code, null);
  }

  /** One tool call: to the local live server (held until the loop runs it), then its answer back to the hub. */
  private async relay(call: number, name: string, args: Record<string, unknown>): Promise<void> {
    let answer: HubAnswer;
    if (this.live === undefined) {
      answer = { text: 'this run takes no tool calls', isError: true };
    } else {
      let failed = false;
      try {
        const { url, token } = this.live;
        const body = JSON.stringify({ token, name, arguments: args });
        // The loopback live server holds the response while the tool runs, sometimes beyond fetch's five-minute header limit.
        const res = await new Promise<IncomingMessage>((resolve, reject) => {
          const req = httpRequest(url, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
            signal: this.liveRequests.signal,
          }, resolve);
          req.once('error', reject);
          req.end(body);
        });
        res.setEncoding('utf8');
        let text = '';
        for await (const chunk of res) text += chunk;
        const status = res.statusCode ?? 0;
        failed = status < 200 || status >= 300;
        answer = failed ? { text: `Senka on the computer refused the call (${status}): ${text.slice(0, 200)}`, isError: true } : JSON.parse(text) as HubAnswer;
      } catch (e) {
        failed = true;
        answer = { text: `the call could not reach Senka on the computer: ${(e as Error).message}`, isError: true };
      }
      // Recorded BEFORE the answer goes back, as claude-live-mcp.mjs does for a
      // local process: LiveRun reads this file the moment the `result` line
      // arrives, and the hub's own record only comes with the exit, seconds
      // later. Measured 2026-10-25 (session 7d22f9e1): two bash calls ran, the
      // file was still empty, and the whole answer was refused as unrecorded.
      if (this.callsFile !== undefined) {
        await appendFile(this.callsFile, `${JSON.stringify({ name, arguments: args, ...(failed ? { failed: true } : {}) })}\n`, 'utf8').catch((e: unknown) => {
          // It ran; only the bookkeeping failed -- the answer is then refused as unrecorded.
          const detail = `[hub: call ${call} (${name}) could not be recorded here: ${String(e)}]`;
          this.diagnostic(detail);
        });
      }
    }
    if (this.liveRequests.signal.aborted) return;
    try {
      await request(this.target, `/hub/run/${this.id}/answer`, { call, answer });
    } catch (e) {
      // The CLI is waiting for its answer only while its run is still active.
      if (this.liveRequests.signal.aborted) return;
      this.stderr.write(`\n[hub: the answer to call ${call} (${name}) did not reach the hub: ${(e as Error).message}]`);
      void this.stop('an answer could not be delivered');
    }
  }
}

/** Resolves once a stream that is being read has ended; at most a second for one nobody reads. */
function ended(s: PassThrough): Promise<void> {
  if (s.readableEnded) return Promise.resolve();
  return new Promise((ok) => {
    const t = setTimeout(ok, 1_000);
    t.unref?.();
    s.once('end', () => {
      clearTimeout(t);
      ok();
    });
  });
}

/**
 * Start a run on the hub. Throws a HubError (with the hub's status) when the
 * hub refuses or cannot be reached; the caller says it in the router's terms.
 */
export async function startHubRun(target: HubTarget, spec: HubRunSpec, live?: LocalLive, callsFile?: string): Promise<HubChild> {
  // Imported here: hub-access reads KNOWN_PROVIDERS at load, and providers.ts imports this file.
  const { hubModelFor } = await import('./hub-access.ts');
  const model = hubModelFor(spec.cli ?? 'claude', spec.model);
  if (model !== null && model !== spec.model) {
    console.warn(`hub: ${spec.model} is not a model the hub runs; this run asks ${model}`);
    spec = { ...spec, model };
  }
  let r: Record<string, unknown>;
  try {
    r = await request(target, '/hub/run', spec);
  } catch (e) {
    if (e instanceof HubError) throw e;
    throw new HubError(0, `the hub at ${target.url} could not be reached: ${(e as Error).message}`);
  }
  const id = r['id'];
  if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/.test(id)) throw new HubError(502, `the hub started a run but sent no run id: ${JSON.stringify(r).slice(0, 200)}`);
  // Near the owner's limit for this person (hub-budget.ts); the Subscription block shows the same share.
  if (typeof r['warning'] === 'string') console.warn(`hub: ${r['warning']}`);
  return new HubChild(target, id, live, callsFile);
}

/**
 * One whole step on the hub without a live channel (capture or plain mode):
 * the prompt in, everything out. Like cli-provider's runChild, a timeout or a
 * Stop ends the run -- on the hub, where it runs -- and rejects. `onStdout`
 * (Chat) sees the output as it arrives.
 */
export async function runOnHub(
  target: HubTarget,
  spec: HubRunSpec,
  input: string,
  timeoutMs: number,
  signal?: AbortSignal,
  cli = 'claude',
  onStdout?: (chunk: string) => void,
): Promise<{ code: number | null; stdout: string; stderr: string; recorded: string | undefined; gate?: string }> {
  if (signal?.aborted === true) throw new Error(`${cli} CLI step stopped by you before it started`);
  // The step's time limit starts now, not when the hub answers: a slow start
  // reply uses up the same budget, and one that comes too late ends the run.
  const deadline = Date.now() + timeoutMs;
  const child = await startHubRun(target, spec);
  return new Promise((resolve, reject) => {
    let out = '';
    let err = '';
    let settled = false;
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d: string) => {
      out += d;
      if (!settled) onStdout?.(d);
    });
    child.stderr.on('data', (d: string) => (err += d));
    const finish = (f: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onStop);
      f();
    };
    const onTimeout = (): void => {
      void child.stop('the step timed out');
      finish(() => reject(new HubError(504, `${cli} CLI step on the hub timed out after ${timeoutMs} ms`)));
    };
    const remaining = deadline - Date.now();
    const timer = setTimeout(onTimeout, Math.max(0, remaining));
    timer.unref?.();
    const onStop = (): void => {
      void child.stop('stopped by the person');
      finish(() => reject(new Error(`${cli} CLI step stopped by you`)));
    };
    child.on('close', (code: number | null) => finish(() => resolve({ code, stdout: out, stderr: err, recorded: child.recorded, ...(child.gate !== undefined ? { gate: child.gate } : {}) })));
    // A Stop pressed while the hub was still answering the start request has
    // already fired: listening now would miss it, the prompt would go down and
    // the run would complete as if nobody had stopped it. End it on the hub.
    if (signal?.aborted === true) {
      onStop();
      return;
    }
    // The start reply came after the step's time limit: end the run, send no prompt.
    if (remaining <= 0) {
      onTimeout();
      return;
    }
    signal?.addEventListener('abort', onStop, { once: true });
    child.stdin.end(input);
  });
}

/** The HubChild as the type cli-live.ts and runChild take: it implements every member they touch. */
export function asChild(c: HubChild): ChildProcessWithoutNullStreams {
  return c as unknown as ChildProcessWithoutNullStreams;
}
