import { Worker } from 'node:worker_threads';

// Measured on 2026-09-30: one status poll waited 30 s with 24 sessions while
// the loop stayed responsive. Polls may reuse disk/git/network reads for 5 s.
export const STATUS_SNAPSHOT_TTL_MS = 5_000;
export const STATUS_COLD_WAIT_MS = 1_500;
export const STATUS_PART_WAIT_MS = 2_000;

/** networkInterfaces is synchronous even when called by a background promise.
 * Measured on 2026-09-29: it held the daemon loop for seconds. The worker uses
 * the same address classification as startup, with a hard lifetime bound.
 */
export function statusAddresses(bind: string): Promise<readonly { kind: string; host: string }[]> {
  if (['127.0.0.1', '::1', 'localhost'].includes(bind)) return Promise.resolve([{ kind: 'this machine', host: '127.0.0.1' }]);
  return new Promise((resolve, reject) => {
    const worker = new Worker(`
      const { parentPort, workerData } = require('node:worker_threads');
      import(workerData.module).then(({ reachableAddresses }) => {
        parentPort.postMessage(reachableAddresses(workerData.bind));
      });
    `, { eval: true, workerData: { bind, module: new URL('./auth.ts', import.meta.url).href }, execArgv: ['--experimental-strip-types'] });
    const timer = setTimeout(() => {
      reject(new Error('address lookup exceeded 2000 ms'));
      void worker.terminate();
    }, STATUS_PART_WAIT_MS);
    worker.once('message', (value: readonly { kind: string; host: string }[]) => { clearTimeout(timer); resolve(value); });
    worker.once('error', (error) => { clearTimeout(timer); reject(error); });
    worker.once('exit', (code) => { clearTimeout(timer); reject(new Error(`address worker exited (${code})`)); });
  });
}

/**
 * How long a read waits for an ESSENTIAL part that has never been built.
 * The session rail is one: served empty, the panel says "No sessions yet" --
 * read as "all my sessions are gone" -- and drops every ticked row. The old
 * handler waited for it without any bound; this waits at most this long, and
 * only until the part's first COMPLETED attempt -- success or failure.
 */
export const STATUS_ESSENTIAL_WAIT_MS = 10_000;
/** A part still failing is said again this often; a new reason at once. */
const RELOG_MS = 10 * 60_000;

type Loaders<T> = { [K in keyof T]: () => Promise<T[K]> };
type Part = {
  at: number;
  /** The generation of the value currently held. Never moves backwards. */
  generation: number;
  attemptedGeneration: number;
  failed: boolean;
  flight?: Promise<void>;
  /** The generation the running read (if any) started for. */
  flightGeneration: number;
  /** Each reason with when it was last logged. */
  reasons: Map<string, number>;
  /** At least one read has finished, with a value or a failure. */
  settled: boolean;
};

/** Request-triggered stale-while-revalidate, with one outstanding read per part.
 * A timeout releases the build, but never starts a duplicate of uncancellable
 * disk work -- except when a rail change must be shown and the running read
 * began before it (see start()). Late results can recover a part, but an
 * older read never overwrites a newer one. Other parts keep refreshing.
 */
export class StatusSnapshot<T extends object> {
  private readonly values: T;
  private readonly parts = new Map<keyof T, Part>();
  private generation = 0;
  private startedGeneration = -1;
  private startedAt = 0;
  private first = true;
  private build: Promise<void> | undefined;
  private readonly essential: readonly (keyof T)[];

  constructor(empty: T, loaders: () => Loaders<T>, essential: readonly (keyof T)[] = []) {
    this.values = { ...empty };
    this.loaders = loaders;
    this.essential = essential;
    for (const key of Object.keys(empty) as (keyof T)[]) {
      this.parts.set(key, { at: 0, generation: -1, attemptedGeneration: -1, failed: false, flightGeneration: -1, reasons: new Map(), settled: false });
    }
  }
  private readonly loaders: () => Loaders<T>;

  /**
   * Something the snapshot shows has changed. `consistent`: the NEXT read must
   * show it -- a session created, renamed, finished or deleted. The panel
   * re-reads status right after such an action, and serving the old rows then
   * made a deleted session reappear in the rail until the next poll. Other
   * writes (a running turn's tool and assistant records) refresh in the
   * background and never make a read wait.
   */
  dirty(consistent = false): void {
    this.generation++;
    if (consistent) this.awaitGeneration = this.generation;
  }
  /** The newest generation a read must wait for; -1 when none. */
  private awaitGeneration = -1;
  /** The generation the last FINISHED build started at. */
  private completedGeneration = -1;

  async read(): Promise<T & { snapshot: { ageMs: number; building: boolean; parts: Record<string, 'fresh' | 'stale' | 'pending'>; loaded: readonly (keyof T)[] } }> {
    const first = this.first;
    this.first = false;
    this.start();
    // A cold start, or a structural change not built yet: wait, but bounded --
    // a read never waits longer than STATUS_COLD_WAIT_MS, whatever the disk does.
    const waitFor = first ? this.startedGeneration : this.completedGeneration < this.awaitGeneration ? this.awaitGeneration : -1;
    if (waitFor >= 0) {
      const deadline = Date.now() + STATUS_COLD_WAIT_MS;
      // Satisfied only when every part HOLDS a value built for the change (or
      // has failed and stopped trying) -- a finished build is not enough: a
      // part whose old read was still running would serve the pre-change rows.
      const caughtUp = (): boolean => [...this.parts.values()].every((p) => p.generation >= waitFor || (p.failed && p.flight === undefined));
      while (!caughtUp() && Date.now() < deadline) {
        this.start();
        await this.until(this.build ?? this.anyFlight(), deadline);
      }
    }
    // An essential part never ATTEMPTED to the end: wait for its first answer,
    // longer. A failure also ends the wait -- a store that keeps failing must
    // not make every poll wait 10 s; the part is then served stale, once, and said.
    const pending = this.essential.filter((k) => !this.parts.get(k)!.settled);
    if (pending.length > 0) {
      const deadline = Date.now() + STATUS_ESSENTIAL_WAIT_MS;
      while (pending.some((k) => !this.parts.get(k)!.settled) && Date.now() < deadline) {
        this.start();
        await this.until(this.build ?? this.anyFlight(), deadline);
      }
    }
    const now = Date.now();
    const parts: Record<string, 'fresh' | 'stale' | 'pending'> = {};
    let ageMs = 0;
    for (const [key, part] of this.parts) {
      if (part.at !== 0) ageMs = Math.max(ageMs, now - part.at);
      parts[String(key)] = part.failed ? 'stale' : part.at === 0 ? 'pending'
        : part.generation !== this.generation || now - part.at >= STATUS_SNAPSHOT_TTL_MS ? 'stale' : 'fresh';
    }
    const loaded = [...this.parts].filter(([, part]) => part.at !== 0).map(([key]) => key);
    return { ...this.values, snapshot: { ageMs, building: this.build !== undefined || [...this.parts.values()].some((p) => p.flight !== undefined), parts, loaded } };
  }

  /** Wait for `work` or the deadline, whichever is first; a short sleep when there is nothing to wait on. */
  private async until(work: Promise<unknown> | undefined, deadline: number): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const left = Math.max(0, deadline - Date.now());
    await Promise.race([
      work ?? new Promise<void>((resolve) => setTimeout(resolve, Math.min(50, left))),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, left); }),
    ]);
    clearTimeout(timer);
  }

  private anyFlight(): Promise<unknown> | undefined {
    const flights = [...this.parts.values()].map((p) => p.flight).filter((f): f is Promise<void> => f !== undefined);
    return flights.length === 0 ? undefined : Promise.race(flights);
  }

  /** Start one background build if none runs and anything is due. */
  private start(): void {
    // A part skipped because its old read was still running must catch up as
    // soon as it settles, even if the other parts have consumed the dirty mark.
    const missedWrite = [...this.parts.values()].some((p) => p.flight === undefined && p.attemptedGeneration !== this.generation);
    if (this.build === undefined && (missedWrite || this.startedGeneration !== this.generation || Date.now() - this.startedAt >= STATUS_SNAPSHOT_TTL_MS)) {
      this.startedAt = Date.now();
      this.startedGeneration = this.generation;
      const generation = this.generation;
      // Even synchronous prefixes of async loaders run off the request stack.
      this.build = new Promise<void>((resolve) => setImmediate(resolve)).then(async () => {
        const loaders = this.loaders();
        await Promise.all([...this.parts].map(async ([key, part]) => {
          // A read already running is not duplicated -- unless it began before
          // a rail change the next read must show (a deletion), in which case
          // its result would be the pre-change rows: supersede it.
          const supersede = part.flight !== undefined && part.flightGeneration < this.awaitGeneration && generation >= this.awaitGeneration;
          if (part.flight !== undefined && !supersede) return;
          part.attemptedGeneration = generation;
          part.flightGeneration = generation;
          const fail = (error: unknown): void => {
            part.failed = true;
            const reason = String(error);
            const last = part.reasons.get(reason);
            if (last === undefined || Date.now() - last >= RELOG_MS) {
              part.reasons.set(reason, Date.now());
              console.error(`status snapshot ${String(key)}: ${reason}${last === undefined ? '' : ` (still failing since ${Math.round((Date.now() - last) / 60_000)} min ago)`}`);
            }
          };
          const flight: Promise<void> = Promise.resolve().then(loaders[key]).then((value) => {
            // An older read finishing after a newer one never overwrites it.
            if (generation < part.generation) return;
            this.values[key] = value;
            part.at = Date.now();
            part.generation = generation;
            part.failed = false;
            part.reasons.clear();
          }, fail).finally(() => { part.settled = true; if (part.flight === flight) delete part.flight; });
          part.flight = flight;
          let timer: ReturnType<typeof setTimeout> | undefined;
          await Promise.race([
            flight,
            new Promise<void>((resolve) => {
              timer = setTimeout(() => { fail(`exceeded ${STATUS_PART_WAIT_MS} ms`); resolve(); }, STATUS_PART_WAIT_MS);
              timer.unref();
            }),
          ]);
          clearTimeout(timer);
        }));
      }).finally(() => {
        this.build = undefined;
        this.completedGeneration = Math.max(this.completedGeneration, generation);
      });
    }
  }
}
