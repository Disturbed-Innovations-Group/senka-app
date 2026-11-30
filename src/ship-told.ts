/**
 * Which sessions were already told how a ship-it job ended, kept on disk so a
 * job that ended while no daemon ran is told once on the next start -- and a
 * second restart tells nobody again (2026-10-28, job 0263: ended 23:10, daemon
 * restarted 22:46, no session heard).
 *
 * Keys are `${repo}|${jobId}|${sessionId}`; `${repo}|${jobId}|*` means the job
 * is settled for everyone. A missing file is a first start: every job that has
 * already ended is settled without a word, so old history is not replayed.
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

export class ShipToldLedger {
  private told = new Set<string>();
  /** Job key -> the session that pressed Ship it, so a restart mid-ship still tells it (0280, 2026-10-31). */
  private pressed = new Map<string, string>();
  private writing: Promise<void> = Promise.resolve();
  private readonly file: string;
  readonly fresh: boolean;
  private constructor(file: string, fresh: boolean) {
    this.file = file;
    this.fresh = fresh;
  }

  /** Loads the ledger; `fresh` when no file existed yet. An unreadable file throws (never read as empty: that would retell everything). */
  static async open(file: string): Promise<ShipToldLedger> {
    let text: string;
    try {
      text = await readFile(file, 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return new ShipToldLedger(file, true);
      throw e;
    }
    const l = new ShipToldLedger(file, false);
    const parsed = JSON.parse(text) as { told?: unknown };
    if (Array.isArray(parsed.told)) for (const k of parsed.told) if (typeof k === 'string') l.told.add(k);
    const pressed = (parsed as { pressed?: unknown }).pressed;
    if (pressed !== null && typeof pressed === 'object') {
      for (const [job, id] of Object.entries(pressed)) if (typeof id === 'string') l.pressed.set(job, id);
    }
    return l;
  }

  settled(job: string): boolean {
    return this.told.has(`${job}|*`);
  }

  has(job: string, sessionId: string): boolean {
    return this.settled(job) || this.told.has(`${job}|${sessionId}`);
  }

  /** The session that pressed Ship it for `job`, or null when none was recorded. */
  presser(job: string): string | null {
    return this.pressed.get(job) ?? null;
  }

  /** Records who pressed Ship it for `job` and writes the file. */
  async press(job: string, sessionId: string): Promise<void> {
    if (this.pressed.get(job) === sessionId) return;
    this.pressed.set(job, sessionId);
    await this.save();
  }

  /** Marks `who` (session ids, or '*' for the whole job) told and writes the file. */
  async mark(job: string, who: readonly string[]): Promise<void> {
    for (const w of who) this.told.add(`${job}|${w}`);
    // Settled: nobody is left to tell, so the presser need not be kept.
    if (who.includes('*')) this.pressed.delete(job);
    await this.save();
  }

  /** Writes the file as it stands -- also on a first start with nothing to mark, so the next start is not `fresh`. */
  async save(): Promise<void> {
    const snapshot = JSON.stringify({ told: [...this.told], pressed: Object.fromEntries(this.pressed) });
    const run = this.writing.then(async () => {
      await mkdir(dirname(this.file), { recursive: true });
      const tmp = `${this.file}.${process.pid}.tmp`;
      await writeFile(tmp, snapshot, 'utf8');
      await rename(tmp, this.file);
    });
    this.writing = run.catch(() => undefined);
    await run;
  }
}
