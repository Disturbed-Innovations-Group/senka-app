/**
 * The cloud worker (docs/PLAN-cloud.md, F2): Senka without a window, in the
 * owner's container on Fly, taking jobs from the board while the PC is off.
 *
 *   node --experimental-strip-types src/cloud-worker.ts
 *
 * Environment (Fly secrets; never baked into the image):
 *   SENKA_CLOUD_URL, SENKA_CLOUD_KEY   the board (publishable key)
 *   SENKA_WORKER_EMAIL, _PASSWORD      the worker's OWN account, not the owner's
 *   SENKA_WORKER_ID                    its worker id (printed by the first enrol)
 *   SENKA_WORKER_ENROL_CODE            first start only: redeemed for the id
 *   KIMI_CODING_API_KEY, DEEPSEEK_API_KEY   the only key-funded models
 *   PORT                               the results page (default 8080)
 *
 * What it can NOT do, by construction: it holds no PROD, Netlify, Wasabi or
 * GitHub key; it never merges (the merge lock is a file on the PC); it gives
 * models no tools (cloud-ask.ts says why); its board account cannot delete.
 *
 * WHAT HAPPENS TO A JOB IT CLAIMED -- every path, because "it just vanished"
 * is the failure this file exists against:
 *   - finished: the result (or the failure and its reason) is on the board.
 *   - result refused by the database (a 4xx: a value Postgres will not store):
 *     a second finish says so, as a failure with the reason.
 *   - board unreachable to the end of the lease: nothing can be written; the
 *     board marks the job `interrupted` itself, and /health counts it.
 *   - lease lost (renewal refused, or no renewal succeeded for a whole lease):
 *     the work is stopped and nothing is published -- the board already shows
 *     `interrupted`, and a late result would be refused anyway (fencing).
 *   - worker stopping (deploy, restart): the job is stopped and finished as a
 *     failure "worker stopping", then the process exits.
 *
 * /health answers 503 unless the worker is actually able to work: signed in,
 * heartbeat AND claim both succeeded recently. A body saying `ok:false` under
 * a 200 is invisible to Fly's check.
 */

import { createServer, type Server } from 'node:http';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Cloud, CloudError, type SecretBox } from './cloud.ts';
import { JobBoard, type Claimed } from './job-board.ts';
import { availability, createProvider, KEY_FUNDED, KNOWN_PROVIDERS, type Provider } from './providers.ts';
import { runAsk } from './cloud-ask.ts';
import { runReview, type Gateway } from './cloud-review.ts';
import { runChatReply } from './chat-reply.ts';

/** The kinds this worker takes. Grows phase by phase (fix in F4). */
export const CLOUD_KINDS: readonly string[] = ['ask', 'pr_review', 'chat_reply'];

export interface JobOutcome {
  readonly ok: boolean;
  readonly result: unknown;
}

/** The part of JobBoard the loop needs; tests pass a fake. */
export interface LoopBoard {
  claim(workerId: string, kinds: readonly string[], leaseS?: number): Promise<Claimed | null>;
  extend(attemptId: string, leaseS?: number): Promise<boolean>;
  finish(attemptId: string, ok: boolean, result: unknown): Promise<boolean>;
}

export interface LoopOptions {
  readonly board: LoopBoard;
  readonly workerId: string;
  readonly kinds: readonly string[];
  readonly run: (job: Claimed, signal: AbortSignal) => Promise<JobOutcome>;
  readonly leaseS?: number;
  readonly extendEveryMs?: number;
  /** Aborted when the worker is stopping: the job is stopped and finished as a failure. */
  readonly stop?: AbortSignal;
  readonly log?: (line: string) => void;
  readonly now?: () => number;
  /** Backoff between finish retries; tests shorten it. */
  readonly retryMs?: number;
  /**
   * The board said the sign-in is gone. The worker signs in again (or exits);
   * the finish is then retried with the ORIGINAL result -- a lapsed sign-in is
   * not the database refusing the answer.
   */
  readonly onAuthLoss?: (why: string) => Promise<void>;
  /** How the worker waits out a lease it can no longer renew; tests pass a recorder. */
  readonly sleep?: (ms: number, stop: AbortSignal | undefined) => Promise<void>;
}

export type TickResult =
  | { readonly kind: 'idle' }
  | { readonly kind: 'finished'; readonly jobId: string; readonly ok: boolean; readonly stored: boolean; readonly why?: string }
  | { readonly kind: 'lost'; readonly jobId: string; readonly why: string };

/**
 * Postgres refuses a NUL character in text and jsonb; a model can emit one.
 * Walked value by value rather than patched in the JSON text: a regex over
 * the serialised form would also hit an answer that merely MENTIONS "\u0000"
 * (serialised as "\\u0000") and turn it into a different escape.
 */
export function storable(result: unknown): unknown {
  const clean = (v: unknown): unknown => {
    if (typeof v === 'string') return v.includes('\u0000') ? v.replaceAll('\u0000', '') : v;
    if (Array.isArray(v)) return v.map(clean);
    if (v !== null && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [clean(k) as string, clean(x)]));
    return v;
  };
  return clean(result ?? {});
}

/**
 * One claim-run-finish cycle. Never throws for a job's own failure: that is a
 * failed result on the board. It throws only when the claim itself fails,
 * which the caller records for /health and retries later.
 */
export async function tick(opts: LoopOptions): Promise<TickResult> {
  const log = opts.log ?? ((l) => console.log(l));
  const now = opts.now ?? Date.now;
  const leaseS = opts.leaseS ?? 300;
  const job = await opts.board.claim(opts.workerId, opts.kinds, leaseS);
  if (job === null) return { kind: 'idle' };

  const ctl = new AbortController();
  let lost: string | null = null;
  /** True when the BOARD said so; false when we only stopped hearing from it. */
  let lostByBoard = false;
  let stopping = false;
  let lastHeld = now();
  const onStop = (): void => {
    stopping = true;
    ctl.abort();
  };
  if (opts.stop?.aborted) onStop();
  opts.stop?.addEventListener('abort', onStop);

  // Renew well inside the lease. A renewal the board refuses -- or no renewal
  // succeeding for (almost) a whole lease -- means this attempt can no longer
  // be sure it holds the job: stop the work, publish nothing.
  const timer = setInterval(() => {
    opts.board.extend(job.attemptId, leaseS).then(
      (held) => {
        if (held) {
          lastHeld = now();
          return;
        }
        if (lost === null) {
          lost = 'the board says this attempt no longer holds the job';
          lostByBoard = true;
          log(`job ${job.jobId}: lease lost -- stopping, nothing will be published`);
          ctl.abort();
        }
      },
      (e: unknown) => {
        const silentFor = now() - lastHeld;
        log(`job ${job.jobId}: lease renewal failed (${(e as Error).message}); ${Math.round(silentFor / 1000)} s since the last good one`);
        if (silentFor > leaseS * 1000 - 15_000 && lost === null) {
          lost = `no lease renewal succeeded for ${Math.round(silentFor / 1000)} s; the board will have marked it interrupted`;
          log(`job ${job.jobId}: ${lost} -- stopping`);
          ctl.abort();
        }
      },
    );
  }, opts.extendEveryMs ?? Math.max(10_000, Math.floor((leaseS * 1000) / 3)));
  timer.unref?.();

  let outcome: JobOutcome;
  try {
    outcome = await opts.run(job, ctl.signal);
  } catch (e) {
    outcome = { ok: false, result: { error: e instanceof Error ? e.message : String(e) } };
  } finally {
    clearInterval(timer);
    opts.stop?.removeEventListener('abort', onStop);
  }

  const cost = costIn(outcome.result);
  if (lost !== null) {
    if (cost !== null) {
      // The calls already made were paid for. Report them as a REFUSED late
      // finish: the board keeps it in job_events (late_result), and the owner's
      // desktop counts it from there (cloud-usage-import.ts). Small body, so it
      // stays under the board's 16 KB late_result limit.
      if (lostByBoard) {
        await reportLateCost(opts, job, `lease lost: ${lost}`, cost, log);
        return { kind: 'lost', jobId: job.jobId, why: lost };
      }
      // We only stopped HEARING from the board. A renewal it committed but
      // whose answer was lost may still hold the lease -- so ask the board
      // itself before reporting, never infer it from our own clock.
      const held = await probeLease(opts, job, leaseS, log);
      if (held === null) {
        // Still unreachable: wait out the longest lease we could hold, then ask once more.
        const wait = lastHeld + 2 * leaseS * 1000 + 5_000 - now();
        if (wait > 0) await (opts.sleep ?? sleepUnlessStopped)(wait, opts.stop);
      }
      const final = held ?? (await probeLease(opts, job, leaseS, log));
      if (final === false) {
        await reportLateCost(opts, job, `lease lost: ${lost}`, cost, log);
      } else if (final === true) {
        // The board still holds the job for this attempt, but the work was
        // stopped: close it as a failure that says why, with what it cost.
        log(`job ${job.jobId}: the board still held the job after renewals failed; closing it as a failure`);
        return finishSafely(opts, job, { ok: false, result: { error: `stopped: ${lost}; ask again to run it`, ...cost } }, leaseS, log, now);
      } else {
        log(`job ${job.jobId}: the board stayed unreachable; the cost of this attempt could not be reported and will not be in the usage report`);
      }
    }
    return { kind: 'lost', jobId: job.jobId, why: lost };
  }
  if (stopping) {
    outcome = { ok: false, result: { error: 'the worker was stopping (deploy or restart); ask again to run it', ...(cost ?? {}) } };
  }

  const r = await finishSafely(opts, job, outcome, leaseS, log, now);
  // A refused finish keeps only the first 16 KB of a late result (an md5
  // beyond that): send the cost again on its own, small, so it is countable.
  if (r.kind === 'finished' && !r.stored && cost !== null && r.why?.startsWith('the attempt had lost the job')) {
    await reportLateCost(opts, job, 'the attempt had lost the job before it finished', cost, log);
  }
  return r;
}

/** What a result says it cost: usage rows and calls that reported none. Kept through every replacement of the result. */
function costIn(result: unknown): { usage: unknown[]; unreportedCalls?: number } | null {
  const r = result as { usage?: unknown; unreportedCalls?: unknown } | null;
  const usage = Array.isArray(r?.usage) && r.usage.length > 0 ? r.usage : null;
  const unreported = typeof r?.unreportedCalls === 'number' && r.unreportedCalls > 0 ? r.unreportedCalls : undefined;
  if (usage === null && unreported === undefined) return null;
  return { usage: usage ?? [], ...(unreported !== undefined ? { unreportedCalls: unreported } : {}) };
}

/** The cost of a lost attempt, as a late finish the board refuses and records. Failure is logged, never swallowed. */
async function reportLateCost(
  opts: LoopOptions,
  job: Claimed,
  why: string,
  cost: { usage: unknown[]; unreportedCalls?: number },
  log: (l: string) => void,
): Promise<void> {
  try {
    const stored = await opts.board.finish(job.attemptId, false, storable({ error: why, ...cost }));
    if (stored) log(`job ${job.jobId}: the cost report was stored as the job's result (the board still held it)`);
  } catch (e) {
    log(`job ${job.jobId}: could not report the cost of a lost attempt (${(e as Error).message}); those calls will not be in the usage report`);
  }
}

/**
 * Does the board still hold this job for this attempt? true / false from the
 * board itself; null when it cannot say. A lapsed sign-in is repaired and
 * asked again (it is not "unreachable"), and every other failure is logged
 * with its reason, never swallowed.
 */
async function probeLease(opts: LoopOptions, job: Claimed, leaseS: number, log: (l: string) => void = () => {}): Promise<boolean | null> {
  for (let tries = 0; tries < 2; tries++) {
    try {
      return await opts.board.extend(job.attemptId, leaseS);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (tries === 0 && isAuthLoss(e) && opts.onAuthLoss !== undefined) {
        log(`job ${job.jobId}: sign-in lapsed while asking about the lease (${msg}); signing in again`);
        await opts.onAuthLoss(`lease probe: ${msg}`);
        continue;
      }
      log(`job ${job.jobId}: could not ask the board about the lease (${msg})`);
      return null;
    }
  }
  return null;
}

function sleepUnlessStopped(ms: number, stop: AbortSignal | undefined): Promise<void> {
  return new Promise((res) => {
    if (stop?.aborted) return res();
    const done = (): void => {
      clearTimeout(t);
      stop?.removeEventListener('abort', done);
      res();
    };
    const t = setTimeout(done, ms);
    stop?.addEventListener('abort', done, { once: true });
  });
}

async function finishSafely(
  opts: LoopOptions,
  job: Claimed,
  outcome: JobOutcome,
  leaseS: number,
  log: (l: string) => void,
  now: () => number,
): Promise<TickResult> {
  let until = now() + leaseS * 1000;
  const retryMs = opts.retryMs ?? 2000;
  let result = storable(outcome.result);
  let ok = outcome.ok;
  let refusedOnce = false;
  // finish is idempotent per attempt on the board, so every retry is safe.
  for (let attempt = 1; ; attempt++) {
    // A stopping worker has kill_timeout (30 s) left, not a whole lease.
    if (opts.stop?.aborted) until = Math.min(until, now() + 20_000);
    try {
      const stored = await opts.board.finish(job.attemptId, ok, result);
      if (!stored) log(`job ${job.jobId}: the board refused the result -- this attempt had lost the job`);
      return stored
        ? { kind: 'finished', jobId: job.jobId, ok, stored }
        : { kind: 'finished', jobId: job.jobId, ok, stored, why: 'the attempt had lost the job before it finished' };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (isAuthLoss(e) && opts.onAuthLoss !== undefined) {
        // Not the result's fault: sign in again and retry the SAME body.
        log(`job ${job.jobId}: sign-in lapsed while reporting (${msg}); signing in again`);
        await opts.onAuthLoss(`finish: ${msg}`);
      } else if (e instanceof CloudError && (e.status === 400 || e.status === 413 || e.status === 422) && !refusedOnce) {
        // The database refusing THIS result (a value it will not store, a body
        // too big). Retrying the same body is pointless; say so as the failure.
        refusedOnce = true;
        log(`job ${job.jobId}: the board refused the result (${msg}); reporting that instead`);
        ok = false;
        // The answers are dropped; what they COST is kept (a 1 MB result is
        // the expensive kind, and the one most likely to be refused).
        result = storable({ error: `the result could not be stored: ${msg}`, ...(costIn(result) ?? {}) });
        continue;
      }
      if (now() + retryMs * attempt >= until) {
        log(`job ${job.jobId}: could not report the result before the lease ran out (${msg}); the board will mark it interrupted`);
        return { kind: 'finished', jobId: job.jobId, ok, stored: false, why: `could not reach the board: ${msg}` };
      }
      await new Promise((r) => setTimeout(r, Math.min(30_000, retryMs * attempt)));
    }
  }
}

/** Run one job by its kind. Unknown kinds are a visible refusal, not a crash. */
export async function runJob(job: Claimed, signal: AbortSignal, providers: readonly Provider[], gateway?: Gateway): Promise<JobOutcome> {
  if (job.kind === 'pr_review') {
    if (gateway === undefined) return { ok: false, result: { error: 'this worker has no GitHub gateway' } };
    return runReview(job.payload, { jobId: job.jobId, attemptId: job.attemptId }, providers, gateway, signal);
  }
  if (job.kind === 'chat_reply') {
    if (gateway === undefined) return { ok: false, result: { error: 'this worker has no Slack gateway' } };
    return runChatReply(job.payload, { jobId: job.jobId, attemptId: job.attemptId }, providers, gateway, signal);
  }
  if (job.kind === 'ask') {
    const q = (job.payload as { question?: unknown } | null)?.question;
    if (typeof q !== 'string' || q.trim() === '') return { ok: false, result: { error: 'an ask job needs payload.question' } };
    const r = await runAsk({ question: q, providers, signal });
    // Some answer arrived: the job did its work, even when degraded (fewer
    // answers than asked, or no comparison). `degraded` says so on the page.
    return { ok: r.answered > 0, result: r };
  }
  return { ok: false, result: { error: `this worker does not run "${job.kind}" jobs` } };
}

/** The models this container may use: the key-funded ones whose key is present. */
export function cloudProviders(): { providers: Provider[]; missing: string[] } {
  const providers: Provider[] = [];
  const missing: string[] = [];
  for (const cfg of KNOWN_PROVIDERS) {
    if (!KEY_FUNDED.has(cfg.id)) continue;
    const a = availability(cfg);
    if (a.ok) providers.push(createProvider(cfg));
    else missing.push(`${cfg.id}: ${a.why}`);
  }
  return { providers, missing };
}

/** What /health reports, and whether the worker can actually work right now. */
export interface WorkerHealth {
  readonly started: string;
  lastBeatOkAt: number | null;
  lastBeatError: string | null;
  lastClaimOkAt: number | null;
  lastClaimError: string | null;
  jobs: number;
  /** Claimed jobs whose result never reached the board (board marks them interrupted). */
  unstored: number;
  lost: number;
  busy: boolean;
}

export function healthy(h: WorkerHealth, now: number): { ok: boolean; why: string | null } {
  if (h.lastBeatOkAt === null || now - h.lastBeatOkAt > 90_000) return { ok: false, why: `no good heartbeat${h.lastBeatError ? `: ${h.lastBeatError}` : ' yet'}` };
  // A long job holds the loop; its claim is "recent" for as long as it runs.
  if (!h.busy && (h.lastClaimOkAt === null || now - h.lastClaimOkAt > 60_000)) {
    return { ok: false, why: `cannot take jobs${h.lastClaimError ? `: ${h.lastClaimError}` : ' yet'}` };
  }
  return { ok: true, why: null };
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

function need(env: NodeJS.ProcessEnv, name: string): string {
  const v = env[name];
  if (v === undefined || v.trim() === '') throw new Error(`${name} is not set`);
  return v.trim();
}

/** A sign-in that is gone: the refresh token died, the session was cleared. */
function isAuthLoss(e: unknown): boolean {
  if (e instanceof CloudError && (e.status === 401 || e.status === 403) && !/not your worker/i.test(e.message)) return true;
  return e instanceof Error && /sign in (again|first)|not signed in/i.test(e.message);
}

/** The results page, with the board's public address filled in. Nothing secret goes in. */
export async function renderPage(url: string, key: string): Promise<string> {
  const here = dirname(fileURLToPath(import.meta.url));
  // cloud/web, not web/: web/ is the desktop panel, every file there is served
  // by the daemon (static-assets.test.ts), and this page is not part of it.
  const html = await readFile(join(here, '..', 'cloud', 'web', 'index.html'), 'utf8');
  const cfg = JSON.stringify({ url, key }).replace(/</g, '\\u003c');
  return html.replace('/*__SENKA_CLOUD__*/', `window.SENKA_CLOUD = ${cfg};`);
}

/** The page talks to the board and nothing else. One policy for both ways the page is served. */
export const PAGE_CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src https: http://127.0.0.1:*; img-src data:; base-uri 'none'; form-action 'none'";

/**
 * The same page for a static host (the team web host, scripts/build-phone-page.mts):
 * config inline, the policy as a <meta> tag. frame-ancestors is a header-only
 * directive (ignored in a meta), so a static copy cannot forbid framing.
 */
export async function renderStaticPage(url: string, key: string): Promise<string> {
  const html = await renderPage(url, key);
  const anchor = '<meta charset="utf-8">';
  if (!html.includes(anchor)) throw new Error(`cloud/web/index.html has no ${anchor}; the policy would be missing from the static page`);
  return html.replace(anchor, `${anchor}\n<meta http-equiv="Content-Security-Policy" content="${PAGE_CSP}">`);
}

function serve(port: number, page: () => Promise<string>, health: () => { code: number; body: Record<string, unknown> }): Server {
  const server = createServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0];
    if (path === '/health') {
      const h = health();
      res.writeHead(h.code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify(h.body));
      return;
    }
    if (path === '/' || path === '/index.html') {
      page().then(
        (html) => {
          res.writeHead(200, {
            'content-type': 'text/html; charset=utf-8',
            'cache-control': 'no-store',
            'content-security-policy': `${PAGE_CSP}; frame-ancestors 'none'`,
            'x-content-type-options': 'nosniff',
            'referrer-policy': 'no-referrer',
          });
          res.end(html);
        },
        (e: unknown) => {
          res.writeHead(500, { 'content-type': 'text/plain' });
          res.end(`page unavailable: ${(e as Error).message}`);
        },
      );
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('not found');
  });
  server.listen(port, '0.0.0.0');
  return server;
}

export async function main(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const url = need(env, 'SENKA_CLOUD_URL');
  const key = need(env, 'SENKA_CLOUD_KEY');
  const email = need(env, 'SENKA_WORKER_EMAIL');
  const password = need(env, 'SENKA_WORKER_PASSWORD');
  const port = Number(env['PORT'] ?? 8080);

  const cloud = new Cloud({ stateRoot: await mkdtemp(join(tmpdir(), 'senka-worker-')), secrets: new MemoryBox(), env });
  await cloud.load();
  await cloud.signIn(email, password);
  const board = new JobBoard(cloud);

  let workerId = env['SENKA_WORKER_ID']?.trim() ?? '';
  if (workerId === '') {
    workerId = await board.enrol(need(env, 'SENKA_WORKER_ENROL_CODE'));
    // Printed once, to be saved as SENKA_WORKER_ID: a code works only once.
    console.log(`enrolled: SENKA_WORKER_ID=${workerId}`);
  }

  const { providers, missing } = cloudProviders();
  for (const m of missing) console.log(`model not available here: ${m}`);
  if (providers.length === 0) throw new Error('no model is available in this container -- refusing to take jobs it cannot run');

  const h: WorkerHealth = {
    started: new Date().toISOString(),
    lastBeatOkAt: null,
    lastBeatError: null,
    lastClaimOkAt: null,
    lastClaimError: null,
    jobs: 0,
    unstored: 0,
    lost: 0,
    busy: false,
  };

  // A dead sign-in is repaired once with the password the worker holds; if
  // that fails too, the process exits so Fly restarts it -- never a zombie
  // that heartbeats nothing and claims nothing forever.
  let reauthing: Promise<void> | null = null;
  const reauth = (why: string): Promise<void> => {
    reauthing ??= cloud.signIn(email, password).then(
      () => {
        console.log(`signed in again after: ${why}`);
        reauthing = null;
      },
      (e: unknown) => {
        console.error(`cannot sign in again (${(e as Error).message}) after: ${why} -- exiting so the machine restarts`);
        process.exit(1);
      },
    );
    return reauthing;
  };

  // The gateways, as this worker: it holds no GitHub or Slack key; each
  // gateway checks the sign-in AND that this attempt still holds the job.
  const gateway: Gateway = (path, body) => cloud.invoke<Record<string, unknown>>(path, body);

  const caps = { kinds: CLOUD_KINDS, models: providers.map((p) => p.id), tools: 'none' };
  const beat = async (): Promise<void> => {
    try {
      await board.heartbeat(workerId, caps);
      h.lastBeatOkAt = Date.now();
      h.lastBeatError = null;
    } catch (e) {
      h.lastBeatError = (e as Error).message;
      console.log(`heartbeat failed: ${h.lastBeatError}`);
      if (isAuthLoss(e)) await reauth(`heartbeat: ${h.lastBeatError}`);
    }
  };
  // The first beat is awaited: a worker that cannot reach the board at all
  // says so at once instead of serving a page that looks alive.
  await beat();
  if (h.lastBeatOkAt === null) throw new Error(`the first heartbeat failed: ${h.lastBeatError}`);
  const beatTimer = setInterval(() => void beat(), 30_000);

  const server = serve(
    port,
    () => renderPage(url, key),
    () => {
      const v = healthy(h, Date.now());
      return { code: v.ok ? 200 : 503, body: { ok: v.ok, why: v.why, worker: workerId, models: caps.models, ...h } };
    },
  );
  console.log(`cloud worker ${workerId} up: models ${caps.models.join(', ')}; kinds ${CLOUD_KINDS.join(', ')}; page on :${port}`);

  const stop = new AbortController();
  const onSignal = (): void => {
    if (stop.signal.aborted) return;
    console.log('stopping: the job in flight (if any) is finished as "worker stopping"; nothing new is taken');
    stop.abort();
  };
  process.on('SIGTERM', onSignal);
  process.on('SIGINT', onSignal);

  while (!stop.signal.aborted) {
    let r: TickResult;
    try {
      h.busy = true;
      r = await tick({
        board,
        workerId,
        kinds: CLOUD_KINDS,
        stop: stop.signal,
        onAuthLoss: reauth,
        run: (job, signal) => runJob(job, signal, providers, gateway),
      });
      h.lastClaimOkAt = Date.now();
      h.lastClaimError = null;
    } catch (e) {
      h.lastClaimError = (e as Error).message;
      console.log(`claim failed: ${h.lastClaimError}`);
      if (isAuthLoss(e)) await reauth(`claim: ${h.lastClaimError}`);
      r = { kind: 'idle' };
    } finally {
      h.busy = false;
    }
    if (r.kind === 'finished') {
      h.jobs++;
      if (!r.stored) h.unstored++;
      console.log(`job ${r.jobId}: finished ok=${r.ok} stored=${r.stored}${r.why ? ` (${r.why})` : ''}`);
      continue;
    }
    if (r.kind === 'lost') {
      h.lost++;
      console.log(`job ${r.jobId}: lost (${r.why})`);
      continue;
    }
    // One listener per idle pass, removed when the pass ends: a listener left
    // on the long-lived stop signal every 5 s grows without bound.
    await new Promise<void>((res) => {
      const wake = (): void => {
        clearTimeout(t);
        res();
      };
      const t = setTimeout(() => {
        stop.signal.removeEventListener('abort', wake);
        res();
      }, 5000);
      stop.signal.addEventListener('abort', wake, { once: true });
    });
  }

  clearInterval(beatTimer);
  await new Promise((res) => server.close(() => res(undefined)));
  console.log('cloud worker stopped');
}

// Resolved on both sides: on Windows argv[1] can be relative or differently
// cased, and a bare string compare silently never starts the worker.
if (process.argv[1] !== undefined && resolve(fileURLToPath(import.meta.url)).toLowerCase() === resolve(process.argv[1]).toLowerCase()) {
  main().then(
    () => process.exit(0),
    (e: unknown) => {
      console.error(`cloud worker stopped: ${e instanceof Error ? e.message : String(e)}`);
      process.exit(1);
    },
  );
}
