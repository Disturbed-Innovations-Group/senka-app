/**
 * One answer per key for a couple of seconds, and one question in flight.
 *
 * The panel asks the same git facts several times around one click -- the
 * session open, the branch bar, the poll -- and clicking down the session
 * list fires them for every row passed. Measured 2026-09-26: nine quick
 * clicks queued enough git processes that `/api/status` took 24-31 s and a
 * branch bar 53 s, against 0.2 s when idle.
 *
 * Callers put what invalidates the answer INTO the key (a session's record
 * count, say), so the time limit only has to cover changes nobody logged.
 * A rejected question is not kept: the next caller asks again.
 */
export class ShortMemo<T> {
  /** `at` is null while the question is in flight: it is shared however long it takes. */
  private readonly entries = new Map<string, { at: number | null; value: Promise<T> }>();

  private readonly ttlMs: number;
  private readonly now: () => number;

  // Plain fields, not parameter properties: node's --experimental-strip-types
  // refuses syntax that emits code.
  constructor(ttlMs: number, now: () => number = Date.now) {
    this.ttlMs = ttlMs;
    this.now = now;
  }

  private fresh(e: { at: number | null }, t: number): boolean {
    return e.at === null || t - e.at < this.ttlMs;
  }

  get(key: string, ask: () => Promise<T>): Promise<T> {
    const t = this.now();
    const hit = this.entries.get(key);
    if (hit !== undefined && this.fresh(hit, t)) return hit.value;

    // Old answers are dropped as new ones arrive, so the map holds at most
    // what was asked within one time limit.
    for (const [k, e] of this.entries) if (!this.fresh(e, t)) this.entries.delete(k);

    const value = ask();
    const entry: { at: number | null; value: Promise<T> } = { at: null, value };
    this.entries.set(key, entry);
    value.then(
      () => { entry.at = this.now(); },
      () => { if (this.entries.get(key) === entry) this.entries.delete(key); },
    );
    return value;
  }
}
