/**
 * One persistent worker, several requests in flight, and a bounded waiting room.
 * The clock starts at admission, not dispatch. A stuck worker cannot stop
 * that clock: it belongs to the HTTP thread. Expired replies never publish.
 *
 * A request that runs out of time is cancelled ALONE: its AbortController fires
 * in the worker (which reaps its git children through childScope) and nothing
 * else is touched. The worker is replaced only when it stops answering a ping,
 * i.e. its JavaScript is blocked. Measured 2026-09-29: 7+ sessions at 100% CPU,
 * one fs.stat 29 s -- with one request at a time and a restart on every expiry,
 * each late turn threw away every cache and queued the others behind it.
 */
import { Worker, type MessagePort } from 'node:worker_threads';
import { spawn } from 'node:child_process';
import { childScope } from './child-scope.ts';

type Request = { kind: 'request'; id: number; generation: number; deadline: number; input: unknown };
type Reply = { kind: 'reply'; id: number; generation: number; value?: unknown; error?: string };
type Pending = {
  /** `request.deadline` is when the WORKER stops; the caller may give up earlier. */
  request: Request;
  callerDeadline: number;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  /** Set once the caller was answered "late" while the work goes on for `onLate`. */
  late?: boolean;
  onLate?: (value: unknown) => void;
  onGiveUp?: () => void;
};

/** The caller's deadline passed, but its work is still running and may yet reach `onLate`. */
export class LateError extends Error {}

/** A request whose caller gives up at its deadline, while the work may run on to `until` for `onLate`. */
export interface LateOptions {
  readonly until: number;
  readonly onLate: (value: unknown) => void;
  /** The late work ended WITHOUT a result (error, crash, `until` passed, close). */
  readonly onGiveUp?: () => void;
}
type Live = {
  worker: Worker;
  generation: number;
  children: Set<number>;
  /** When the worker last answered anything (a ping, a reply, a child report). */
  heardAt: number;
  /**
   * Whether its code finished loading. Before that it cannot answer a ping --
   * measured in the full suite: a starting worker stayed silent 381 ms -- and
   * its silence says nothing; the requests' own deadlines cover a start that never ends.
   */
  online: boolean;
  ping: ReturnType<typeof setInterval> | undefined;
};

export interface WorkerRpcOptions {
  readonly name: string;
  readonly maxQueue?: number;
  /** Requests running in the worker at once. The context engine is async and re-entrant. */
  readonly maxConcurrent?: number;
  readonly backoffMs?: number;
  /** How often a busy worker is asked whether its JavaScript still runs. */
  readonly pingEveryMs?: number;
  /**
   * Silence longer than this, while requests are in flight, means blocked JS.
   * Generous on purpose: under the measured load the main loop itself ran 14 s
   * late, and a restart costs every cache -- only a worker that is really stuck
   * is worth that.
   */
  readonly unresponsiveMs?: number;
  /**
   * A worker that never says `ready` (an import that hangs) is replaced after
   * this. Without it the ping check never arms, and every turn would fall back
   * for the daemon's whole life with the worker never replaced.
   */
  readonly readyTimeoutMs?: number;
}

export class WorkerRpc {
  private live: Live | undefined;
  private generation = 0;
  private nextId = 0;
  private readonly active = new Map<number, Pending>();
  private readonly queue: Pending[] = [];
  private stopped = false;
  private restartAt = 0;
  private failures = 0;
  private wake: ReturnType<typeof setTimeout> | undefined;
  private readonly retiring = new Set<Promise<void>>();
  private readonly makeWorker: () => Worker;
  private readonly name: string;
  private readonly maxQueue: number;
  private readonly maxConcurrent: number;
  private readonly backoffMs: number;
  private readonly pingEveryMs: number;
  private readonly unresponsiveMs: number;
  private readonly readyTimeoutMs: number;

  constructor(makeWorker: () => Worker, options: WorkerRpcOptions) {
    this.makeWorker = makeWorker;
    this.name = options.name;
    this.maxQueue = options.maxQueue ?? 16;
    this.maxConcurrent = Math.max(1, options.maxConcurrent ?? 4);
    this.backoffMs = options.backoffMs ?? 100;
    this.pingEveryMs = options.pingEveryMs ?? 1_000;
    this.unresponsiveMs = options.unresponsiveMs ?? 30_000;
    this.readyTimeoutMs = options.readyTimeoutMs ?? 30_000;
  }

  /** The current worker's generation; a restart moves it. Exposed for tests. */
  get workerGeneration(): number { return this.generation; }
  /** Requests handed to a worker so far. Exposed for tests. */
  get dispatched(): number { return this.sent; }
  private sent = 0;

  /**
   * With `late`, a request that misses `deadline` is answered "expired" as
   * usual, but the work already running is NOT cancelled: it goes on until
   * `late.until` and a result that arrives by then goes to `late.onLate`. A
   * build that is always a little slower than the deadline then still teaches
   * the next turn, instead of being thrown away every time.
   */
  request<T>(input: unknown, deadline: number, late?: LateOptions): Promise<T> {
    if (this.stopped) return Promise.reject(this.error('closed'));
    if (deadline <= Date.now()) return Promise.reject(this.error('deadline expired before admission'));
    if (this.queue.length + this.active.size >= this.maxQueue + this.maxConcurrent) {
      return Promise.reject(this.error('admission queue full (machine busy)'));
    }
    const workerDeadline = late === undefined ? deadline : Math.max(deadline, late.until);
    return new Promise<T>((resolve, reject) => {
      const pending: Pending = {
        request: { kind: 'request', id: ++this.nextId, generation: 0, deadline: workerDeadline, input },
        callerDeadline: deadline,
        resolve: (value) => resolve(value as T), reject,
        timer: setTimeout(() => this.expire(pending), Math.max(1, deadline - Date.now())),
        ...(late === undefined ? {} : { onLate: late.onLate }),
        ...(late?.onGiveUp === undefined ? {} : { onGiveUp: late.onGiveUp }),
      };
      this.queue.push(pending);
      this.pump();
    });
  }

  /** Invalidation is ordered on the same port as requests; a new worker has no cache. */
  notify(value: unknown): void {
    this.live?.worker.postMessage({ kind: 'notify', value });
  }

  private error(reason: string): Error { return new Error(`${this.name}: ${reason}`); }

  private expire(p: Pending): void {
    const index = this.queue.indexOf(p);
    if (index >= 0) this.queue.splice(index, 1);
    else if (this.active.get(p.request.id) !== p) return;
    clearTimeout(p.timer);
    // Running, and allowed to finish for `onLate`: the caller has its answer,
    // the work keeps its slot until the worker's own deadline. The reason says
    // so, so the caller can tell "dropped" from "still building".
    if (index < 0 && !p.late && p.onLate !== undefined && Date.now() < p.request.deadline) {
      p.reject(new LateError(this.error('deadline expired (machine busy); still building, for onLate').message));
      p.late = true;
      p.timer = setTimeout(() => this.expire(p), Math.max(1, p.request.deadline - Date.now()));
      return;
    }
    if (!p.late) p.reject(this.error('deadline expired (machine busy)'));
    else p.onGiveUp?.();
    if (this.active.delete(p.request.id)) {
      // Only this request's work stops; the worker and its caches stay.
      try { this.live?.worker.postMessage({ kind: 'cancel', id: p.request.id }); } catch { /* exited; `exit` handles it */ }
      this.idle();
    }
    this.pump();
  }

  private pump(): void {
    if (this.stopped || this.queue.length === 0 || this.retiring.size > 0) return;
    if (Date.now() < this.restartAt) {
      this.wake ??= setTimeout(() => { this.wake = undefined; this.pump(); }, this.restartAt - Date.now());
      return;
    }
    if (this.live === undefined && !this.start()) return;
    const live = this.live;
    if (live === undefined) return;
    while (this.active.size < this.maxConcurrent && this.queue.length > 0) {
      const p = this.queue.shift();
      if (p === undefined) break;
      p.request.generation = live.generation;
      this.active.set(p.request.id, p);
      if (this.active.size === 1) this.busy(live);
      this.sent++;
      try { live.worker.postMessage(p.request); }
      catch (e) {
        // This request's input could not be sent (e.g. not cloneable): it
        // fails alone. The worker and the other requests are fine.
        this.active.delete(p.request.id);
        clearTimeout(p.timer);
        p.reject(this.error(`request could not be sent: ${String(e)}`));
        this.idle();
      }
    }
  }

  private start(): boolean {
    let live: Live;
    try {
      live = { worker: this.makeWorker(), generation: ++this.generation, children: new Set(), heardAt: Date.now(), online: false, ping: undefined };
    } catch (e) {
      this.rejectPending(`worker could not start: ${String(e)}`);
      this.delayRestart();
      return false;
    }
    this.live = live;
    const notReady = setTimeout(() => {
      if (!live.online) this.crashed(live, `unresponsive: not ready within ${this.readyTimeoutMs} ms (its code never finished loading)`);
    }, this.readyTimeoutMs);
    notReady.unref();
    live.worker.once('exit', () => clearTimeout(notReady));
    live.worker.on('message', (message: Reply | { kind: 'child'; pid: number; started: boolean } | { kind: 'pong' } | { kind: 'ready' }) => {
      if (this.live !== live) return;
      live.heardAt = Date.now();
      // `ready` comes once the worker's handler is listening -- the worker's own
      // 'online' event fires before its modules have loaded, too early to judge.
      if (message.kind === 'ready') { live.online = true; clearTimeout(notReady); return; }
      if (message.kind === 'pong') return;
      if (message.kind === 'child') {
        if (message.started) live.children.add(message.pid);
        else live.children.delete(message.pid);
        return;
      }
      const p = this.active.get(message.id);
      if (p === undefined || message.generation !== live.generation) return;
      if (p.late) {
        // The caller was already answered; only a result goes on, to `onLate`.
        clearTimeout(p.timer);
        this.active.delete(message.id);
        if (message.error === undefined && Date.now() < p.request.deadline) p.onLate?.(message.value);
        else p.onGiveUp?.();
        this.idle();
        this.pump();
        return;
      }
      // Timers can run late under OS load; a reply cannot overtake its deadline.
      if (Date.now() >= p.callerDeadline) { this.expire(p); return; }
      clearTimeout(p.timer);
      this.active.delete(message.id);
      this.failures = 0;
      if (message.error !== undefined) p.reject(this.error(message.error));
      else p.resolve(message.value);
      this.idle();
      this.pump();
    });
    live.worker.on('error', (e) => {
      console.error(`${this.name}: worker error: ${e.stack ?? e.message}`);
      this.crashed(live, e.message);
    });
    live.worker.on('exit', (code) => this.crashed(live, `worker exited (${code})`));
    // AFTER the listeners: attaching a 'message' listener refs a Worker again,
    // so an unref() before it never took effect -- the worker held the process
    // whenever it existed (measured 2026-10-07 on a bare Worker: unref then
    // on('message') -> the process never exits). busy() refs it while work is
    // in flight -- bounded by the request deadlines -- and idle() lets go.
    live.worker.unref();
    return true;
  }

  /** Requests in flight: keep the process alive for them and watch the worker's pulse. */
  private busy(live: Live): void {
    live.worker.ref();
    live.heardAt = Date.now();
    live.ping ??= setInterval(() => {
      if (this.live !== live) return;
      const silentMs = Date.now() - live.heardAt;
      if (live.online && silentMs > this.unresponsiveMs) {
        this.crashed(live, `unresponsive: no answer to a ping for ${silentMs} ms (its JavaScript is blocked)`);
        return;
      }
      try { live.worker.postMessage({ kind: 'ping' }); } catch { /* exited; `exit` handles it */ }
    }, this.pingEveryMs);
  }

  private idle(): void {
    const live = this.live;
    if (live === undefined || this.active.size > 0) return;
    clearInterval(live.ping);
    live.ping = undefined;
    live.worker.unref();
  }

  private rejectPending(reason: string): void {
    for (const p of [...this.active.values(), ...this.queue]) {
      clearTimeout(p.timer);
      if (p.late) p.onGiveUp?.();
      else p.reject(this.error(reason));
    }
    this.active.clear();
    this.queue.length = 0;
  }

  private delayRestart(): void {
    this.restartAt = Date.now() + Math.min(5_000, this.backoffMs * 2 ** Math.min(this.failures++, 6));
  }

  private crashed(live: Live, reason: string): void {
    if (this.live !== live) return;
    // Said even with nothing pending: a worker that dies between turns would
    // otherwise leave no trace, and the next turn's fallback would be the first sign.
    if (!this.stopped) console.error(`${this.name}: worker replaced (${this.active.size} in flight): ${reason}`);
    this.rejectPending(`worker crashed: ${reason}`);
    this.retire(live);
  }

  private retire(live: Live): void {
    if (this.live === live) this.live = undefined;
    clearInterval(live.ping);
    live.ping = undefined;
    this.delayRestart();
    // Cancel first, allowing AbortSignal to reap git. If JS is blocked, the
    // parent still owns the PIDs and kills them after terminating the worker.
    try { live.worker.postMessage({ kind: 'cancel' }); } catch { /* already exited */ }
    const cleanup = (async () => {
      await new Promise<void>((done) => setTimeout(done, 100));
      await live.worker.terminate();
      await Promise.all([...live.children].map((pid) => killChildTree(pid)));
    })();
    this.retiring.add(cleanup);
    void cleanup.finally(() => { this.retiring.delete(cleanup); this.pump(); }).catch((e: unknown) => console.error(`${this.name}: child cleanup failed: ${String(e)}`));
  }

  /**
   * Ends the current worker and what it was doing, and WAITS for it -- but the
   * RPC stays usable: the next request starts a fresh worker. For a shared
   * service whose owner (one daemon of several in a process) is closing: a
   * process must not exit with a worker still running, because on Windows that
   * aborts it (libuv async.c assertion, measured 2026-10-07: five daemon test
   * files failed whole when a busy availability worker was left to the exit).
   */
  async shutdownWorker(): Promise<void> {
    this.rejectPending('closed');
    if (this.live !== undefined) this.retire(this.live);
    // A planned shutdown is not a crash: no backoff for the next request.
    this.failures = 0;
    this.restartAt = 0;
    await Promise.all(this.retiring);
  }

  async close(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.wake);
    this.rejectPending('closed');
    if (this.live !== undefined) this.retire(this.live);
    await Promise.all(this.retiring);
  }
}

/**
 * Kills a retired worker's child and what it started: its process group on
 * POSIX, `taskkill /T` on Windows. `isOurs` is the Windows pid-reuse check;
 * exported, with that seam, so a test can kill a non-git child the same way.
 */
export async function killChildTree(pid: number, isOurs: (pid: number) => Promise<boolean> = isGit): Promise<void> {
  if (process.platform !== 'win32') {
    try { process.kill(-pid, 'SIGKILL'); } catch { /* already exited */ }
    return;
  }
  // A PID is reaped here exactly when the worker's JS was blocked and never saw
  // its child exit -- so Windows may have handed the number to another program.
  // Only a process that is STILL git.exe is killed; a missed git is harmless.
  if (!(await isOurs(pid))) return;
  await new Promise<void>((done) => {
    const child = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    const timer = setTimeout(() => { child.kill(); done(); }, 5_000);
    child.once('error', () => { clearTimeout(timer); done(); });
    child.once('close', () => { clearTimeout(timer); done(); });
  });
}

/** Whether `pid` is a running git.exe right now (Windows `tasklist`, bounded). */
function isGit(pid: number): Promise<boolean> {
  return new Promise<boolean>((done) => {
    let out = '';
    const child = spawn('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { windowsHide: true });
    const timer = setTimeout(() => { child.kill(); done(false); }, 5_000);
    child.stdout.on('data', (d: Buffer) => (out += d.toString()));
    child.once('error', () => { clearTimeout(timer); done(false); });
    child.once('close', () => { clearTimeout(timer); done(/^"git\.exe","\d+"/im.test(out.trim())); });
  });
}

/** Server works over any MessagePort, including a worker's parentPort. */
export function serveWorker(
  port: MessagePort,
  run: (input: unknown, signal: AbortSignal, deadline: number) => Promise<unknown>,
  notify: (value: unknown) => void = () => {},
): void {
  const running = new Map<number, AbortController>();
  port.on('message', (message: Request | { kind: 'cancel'; id?: number } | { kind: 'notify'; value: unknown } | { kind: 'ping' }) => {
    // Answered from this worker's own event loop: blocked JS cannot answer.
    if (message.kind === 'ping') { port.postMessage({ kind: 'pong' }); return; }
    if (message.kind === 'cancel') {
      if (message.id === undefined) for (const ctl of running.values()) ctl.abort();
      else running.get(message.id)?.abort();
      return;
    }
    if (message.kind === 'notify') { notify(message.value); return; }
    const ctl = new AbortController();
    running.set(message.id, ctl);
    const reply = (result: { value: unknown } | { error: string }): void => {
      port.postMessage({ kind: 'reply', id: message.id, generation: message.generation, ...result });
    };
    if (Date.now() >= message.deadline) { running.delete(message.id); reply({ error: 'deadline expired before execution' }); return; }
    const timer = setTimeout(() => ctl.abort(), message.deadline - Date.now());
    void childScope.run({
      signal: ctl.signal,
      track: (child) => {
        if (child.pid === undefined) return;
        const pid = child.pid;
        port.postMessage({ kind: 'child', pid, started: true });
        child.once('close', () => port.postMessage({ kind: 'child', pid, started: false }));
      },
    }, async () => {
      try { reply({ value: await run(message.input, ctl.signal, message.deadline) }); }
      catch (e) {
        // The reply carries the message; the stack stays here, on the daemon's stderr.
        if (!ctl.signal.aborted) console.error(`worker request failed: ${e instanceof Error ? e.stack ?? e.message : String(e)}`);
        reply({ error: String(e) });
      }
      finally { clearTimeout(timer); running.delete(message.id); }
    });
  });
  // From here on a ping is answered; silence before this is only loading.
  port.postMessage({ kind: 'ready' });
}
