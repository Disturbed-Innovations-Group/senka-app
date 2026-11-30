/**
 * Requests this daemon has not finished answering, by age.
 *
 * Measured 2026-10-14 23:20-23:50, eight sessions running: the Senka app's
 * network process held all six of the connections Chromium allows to one
 * host, five of them open for over 45 minutes and none replaced. Every click
 * after that queued INSIDE the app and never reached the daemon, which sat at
 * 0 % CPU answering curl in 1-4 s -- while the panel said "the daemon did not
 * answer in 20 s". Nothing on this side could say what those six requests
 * were, because nothing kept a list.
 *
 * This keeps it. A request still open after `warnMs` is logged once, with its
 * method and path; when it finally ends, how long it took and whether it was
 * answered is logged too. The event streams, `/mcp` (whose calls wait on a
 * whole turn) and box doors are never warned about -- staying open is what
 * they are for -- but they ARE counted in `byPath()`: they are the first
 * suspects when a client's connections are all taken.
 */
export interface OpenRequest {
  readonly method: string;
  readonly path: string;
  readonly ageMs: number;
}

interface Closable {
  once(event: 'close', listener: () => void): unknown;
  /** True once the whole response was handed to the socket: answered, not abandoned. */
  readonly writableFinished?: boolean;
}

export interface OpenRequestsOptions {
  readonly warnMs?: number;
  readonly log?: (line: string) => void;
  readonly now?: () => number;
  /** Injected for the test; real timers otherwise. */
  readonly setTimer?: (fn: () => void, ms: number) => { cancel(): void };
}

/** How many times each key occurs: `['a', 'b', 'a']` -> `{ a: 2, b: 1 }`. */
export function countBy(keys: readonly string[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const k of keys) out[k] = (out[k] ?? 0) + 1;
  return out;
}

/** Long by design: these hold a connection until the client leaves. */
export function isLongLived(path: string): boolean {
  return path === '/mcp' || path.endsWith('/events') || path.startsWith('/box-door/');
}

export class OpenRequests {
  private readonly open = new Map<number, { method: string; path: string; at: number }>();
  private nextId = 0;
  private readonly warnMs: number;
  private readonly log: (line: string) => void;
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => { cancel(): void };

  // Plain fields, not parameter properties: node's --experimental-strip-types
  // refuses syntax that emits code.
  constructor(opts: OpenRequestsOptions = {}) {
    this.warnMs = opts.warnMs ?? 30_000;
    this.log = opts.log ?? ((line) => console.log(line));
    this.now = opts.now ?? Date.now;
    this.setTimer =
      opts.setTimer ??
      ((fn, ms) => {
        const t = setTimeout(fn, ms);
        t.unref();
        return { cancel: () => clearTimeout(t) };
      });
  }

  /** Follow one request until its response closes. `path` is the pathname only -- never the query. */
  track(method: string, path: string, res: Closable): void {
    const id = this.nextId++;
    const at = this.now();
    // Every request is COUNTED, long-lived ones included -- they are the first
    // suspects for six pinned connections. Only the slow-request warning and
    // slow() leave them out, because for them staying open is not slow.
    this.open.set(id, { method, path, at });
    if (isLongLived(path)) {
      res.once('close', () => this.open.delete(id));
      return;
    }
    let warned = false;
    const timer = this.setTimer(() => {
      warned = true;
      this.log(`open-requests: ${method} ${path} still unanswered after ${Math.round(this.warnMs / 1000)} s (${this.open.size} request(s) open)`);
    }, this.warnMs);
    res.once('close', () => {
      timer.cancel();
      this.open.delete(id);
      // Which way it ended is the question asked next time: did the daemon
      // ever answer, or did the client give up and close the connection?
      if (warned) {
        const how = res.writableFinished === true ? 'answered' : 'closed unanswered (the client gave up or the connection dropped)';
        this.log(`open-requests: ${method} ${path} ${how} after ${Math.round((this.now() - at) / 1000)} s`);
      }
    });
  }

  /** Requests open longer than the warning limit, oldest first. Long-lived paths are not slow, and are not listed. */
  slow(): OpenRequest[] {
    const t = this.now();
    return [...this.open.values()]
      .filter((r) => !isLongLived(r.path))
      .map((r) => ({ method: r.method, path: r.path, ageMs: t - r.at }))
      .filter((r) => r.ageMs >= this.warnMs)
      .sort((a, b) => b.ageMs - a.ageMs);
  }

  /** Every open request, long-lived ones included, counted by `METHOD path`. */
  byPath(): Record<string, number> {
    return countBy([...this.open.values()].map((r) => `${r.method} ${r.path}`));
  }
}
