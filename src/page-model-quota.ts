import { readFile, writeFile } from 'node:fs/promises';
import { renameWithRetry } from './owner-file.ts';

const DAY_MS = 24 * 60 * 60_000;
const ACTIVE_MS = 45_000;
const PER_PAGE = 20;
const PER_MEMBER = 100;

interface Charge {
  readonly page: string;
  readonly member: string;
  readonly request: string;
  readonly at: number;
  active: boolean;
}

type Reservation =
  | { readonly ok: true; readonly finish: () => Promise<void> }
  | { readonly ok: false; readonly reason: string };

/** The hub is the single writer. Record the reservation before starting any model call. */
export class PageModelQuota {
  private tail: Promise<unknown> = Promise.resolve();

  private readonly file: string;
  private readonly now: () => number;

  constructor(file: string, now: () => number = Date.now) {
    this.file = file;
    this.now = now;
  }

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const result = this.tail.then(work, work);
    this.tail = result;
    return result;
  }

  private async read(): Promise<Charge[]> {
    let raw: string;
    try {
      raw = await readFile(this.file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    const rows = JSON.parse(raw) as Charge[];
    if (!Array.isArray(rows) || rows.some((row) => !row || typeof row.page !== 'string' ||
      typeof row.member !== 'string' || typeof row.request !== 'string' ||
      !Number.isSafeInteger(row.at) || typeof row.active !== 'boolean')) {
      throw new Error('page model quota file is not valid');
    }
    return rows;
  }

  private async save(rows: Charge[]): Promise<void> {
    const tmp = `${this.file}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(rows), { encoding: 'utf8', mode: 0o600, flush: true });
    await renameWithRetry(tmp, this.file);
  }

  reserve(page: string, member: string, request: string): Promise<Reservation> {
    return this.serial(async () => {
      const at = this.now();
      const rows = (await this.read()).filter((row) => row.at > at - DAY_MS);
      if (rows.some((row) => row.member === member && row.request === request)) {
        return { ok: false, reason: 'This model request has already been counted.' };
      }
      if (rows.some((row) => row.active && row.at > at - ACTIVE_MS && (row.page === page || row.member === member))) {
        return { ok: false, reason: 'A model request is already running.' };
      }
      if (rows.filter((row) => row.page === page).length >= PER_PAGE ||
        rows.filter((row) => row.member === member).length >= PER_MEMBER) {
        return { ok: false, reason: 'The page or member has reached its 24-hour limit.' };
      }
      rows.push({ page, member, request, at, active: true });
      await this.save(rows);
      return { ok: true, finish: () => this.serial(async () => {
        const latest = await this.read();
        const row = latest.find((item) => item.at === at && item.member === member && item.request === request);
        if (row?.active !== true) return;
        row.active = false;
        await this.save(latest);
      }) };
    });
  }
}
