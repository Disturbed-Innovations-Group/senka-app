/**
 * Cloud work counted in the team report (TODO -263, docs/PLAN-cloud.md).
 *
 * The Fly worker calls Kimi and DeepSeek on the owner's keys, but it cannot
 * report that spend itself: usage rows belong to a TEAM MEMBER, and the
 * worker's own account is deliberately not one (it would show up in the
 * roster, and a worker able to write team rows has more reach than it
 * needs). `Cloud.record()` from the worker would return 'not-on-a-team' --
 * the silent zero this module exists to prevent.
 *
 * So the worker puts every call's tokens in the job's result
 * (cloud-ask.ts `usage`), and the OWNER's desktop Senka -- signed in, on the
 * team -- copies them into the report:
 *
 *   - from finished jobs (done/failed), AND from attempts that lost their job
 *     but reported late (job_events stale_finish, `late_result.usage`): those
 *     calls were paid for too.
 *   - priced by the provider's REAL id first (`kimi` is the prepaid coding key
 *     -> $0, `deepseek` per token), then labelled `<provider>·cloud`. Pricing
 *     by the labelled id would miss SUBSCRIPTION_PROVIDERS and charge Kimi per
 *     token. Raw token values go to priceOf, so a malformed count is UNPRICED
 *     (usd null), never a quiet $0.
 *   - one event per call, id from the call's own name
 *     (`cloudjob:<job>:answer:kimi`, `…:late:<attempt>:compare:kimi`), not
 *     its position: recorded again (next scan, restart) it is stored once.
 *   - attributed to the person signed in on this desktop, i.e. the owner whose
 *     keys paid. Another account's jobs are never on this board.
 *
 * What it cannot see is SAID in status(): finished cloud jobs with no usage
 * (results from before this existed), calls that reported no usage, and
 * scans that could not run. Cloud spend never passes through the desktop's
 * own Ledger: it was not spent on this machine.
 *
 * Runs while the PC is on and reads the last SCAN_DAYS each time, so work
 * finished while the PC was off is counted when it comes back.
 */

import { createHash } from 'node:crypto';

import type { Cloud } from './cloud.ts';
import { priceOf } from './cost.ts';
import type { InboxRow, JobBoard } from './job-board.ts';

/** How far back each scan reads; covers a PC that was off for weeks. */
export const SCAN_DAYS = 30;
export const CLOUD_SUFFIX = '·cloud';
/** Rows read per scan at most; beyond it the scan says it is incomplete. */
const MAX_ROWS = 20_000;

interface UsageItem {
  readonly provider: string;
  readonly model: string;
  /** Raw from the result: may be missing or non-numeric -> priced as unknown. */
  readonly inputTokens: unknown;
  readonly outputTokens: unknown;
  readonly cachedTokens: unknown;
  /** Stable name of the call; falls back to its position for older results. */
  readonly call: string;
}

function usageItems(result: unknown): UsageItem[] | null {
  const u = (result as { usage?: unknown } | null)?.usage;
  if (!Array.isArray(u)) return null;
  const out: UsageItem[] = [];
  u.forEach((x, i) => {
    if (typeof x !== 'object' || x === null) return;
    const r = x as Record<string, unknown>;
    if (typeof r['provider'] !== 'string' || typeof r['model'] !== 'string') return;
    out.push({
      provider: r['provider'],
      model: r['model'],
      inputTokens: r['inputTokens'],
      outputTokens: r['outputTokens'],
      cachedTokens: r['cachedTokens'],
      // The index is the RAW position, so skipping a malformed entry never
      // shifts another entry's id.
      call: typeof r['call'] === 'string' && r['call'] !== '' ? r['call'] : `#${i}`,
    });
  });
  return out;
}

export interface ImportStatus {
  readonly lastScanAt: string | null;
  readonly lastError: string | null;
  /** Calls handed to the report since this daemon started (repeats the server ignores included). */
  readonly queued: number;
  /** Finished cloud jobs whose result carries no usage at all (e.g. from before this existed). */
  readonly jobsWithoutUsage: number;
  /** Calls the worker said reported no usage: they may have cost something. */
  readonly unreportedCalls: number;
}

type ImportCloud = Pick<Cloud, 'status' | 'record' | 'select'>;

export class CloudUsageImport {
  private readonly cloud: ImportCloud;
  private readonly board: Pick<JobBoard, 'inbox'>;
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  private readonly seen = new Set<string>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private running: Promise<number> | null = null;
  private lastScanAt: string | null = null;
  private lastError: string | null = null;
  private queued = 0;
  private jobsWithoutUsage = 0;
  private unreportedCalls = 0;

  constructor(opts: { cloud: ImportCloud; board: Pick<JobBoard, 'inbox'>; now?: () => number; log?: (line: string) => void }) {
    this.cloud = opts.cloud;
    this.board = opts.board;
    this.now = opts.now ?? Date.now;
    this.log = opts.log ?? ((l) => console.warn(l));
  }

  status(): ImportStatus {
    return {
      lastScanAt: this.lastScanAt,
      lastError: this.lastError,
      queued: this.queued,
      jobsWithoutUsage: this.jobsWithoutUsage,
      unreportedCalls: this.unreportedCalls,
    };
  }

  /** One scan. Returns how many calls were newly queued. Never throws. */
  scan(): Promise<number> {
    if (this.running !== null) return this.running;
    this.running = this.scanOnce()
      .catch((e: unknown) => {
        this.fail(e instanceof Error ? e.message : String(e));
        return 0;
      })
      .finally(() => {
        this.running = null;
      });
    return this.running;
  }

  private fail(msg: string): void {
    const shown = `cloud spend not counted yet: ${msg}`;
    // Logged once per distinct reason. The board not being installed on this
    // cloud yet (job_inbox missing) is the one quiet case.
    const notInstalled = /PGRST202/.test(msg) || /job_inbox/.test(msg) && /could not find/i.test(msg);
    if (!notInstalled && shown !== this.lastError) this.log(`cloud usage import failed: ${msg}`);
    this.lastError = shown;
  }

  private async scanOnce(): Promise<number> {
    const st = this.cloud.status();
    // Not signed in or not on a team: there is no report to count into.
    if (st['signedIn'] !== true || typeof st['teamId'] !== 'string') return 0;

    const since = new Date(this.now() - SCAN_DAYS * 86_400_000).toISOString();
    const { rows, complete } = await this.allRows(since);
    let added = 0;
    let withoutUsage = 0;
    let unreported = 0;
    let rowErrors = 0;

    for (const row of rows) {
      if (row.worker_kind !== 'cloud' || (row.status !== 'done' && row.status !== 'failed')) continue;
      try {
        const items = usageItems(row.result);
        if (items === null) {
          // Only a job that DID call models counts as a gap: a result with
          // answers but no usage (from before usage was reported). A job that
          // never reached a model (bad payload, unknown kind) cost nothing.
          if (Array.isArray((row.result as { answers?: unknown } | null)?.answers)) withoutUsage++;
          continue;
        }
        const n = (row.result as { unreportedCalls?: unknown } | null)?.unreportedCalls;
        if (typeof n === 'number' && n > 0) unreported += n;
        added += this.recordItems(items, `cloudjob:${row.id}`, row.finished_at ?? row.updated_at);
      } catch (e) {
        rowErrors++;
        this.log(`cloud usage import: job ${row.id} skipped (${(e as Error).message})`);
      }
    }

    // Attempts that lost their job but reported late: refused on the job, kept
    // in job_events with the late result -- and still paid for. The board
    // writes that row as `stale_finish`, or as `interrupted` when the lease ran
    // out between sweeps (job_current); both carry detail.late_result.
    // Paged on the event id: PostgREST caps every answer at the project's
    // max_rows WITHOUT saying so (1000 locally; the hosted value is set in the
    // dashboard). So a short page proves nothing -- only an EMPTY page ends the
    // read, whatever the server's cap is.
    const PAGE = 500;
    const lateRows: { id: number; job_id: string; attempt_id: string | null; at: string; detail: { late_result?: unknown } }[] = [];
    let afterId = 0;
    let lateComplete = false;
    while (lateRows.length < MAX_ROWS) {
      const page = await this.cloud.select<typeof lateRows>(
        'job_events',
        `select=id,job_id,attempt_id,at,detail&kind=in.(stale_finish,interrupted)&detail->late_result=not.is.null` +
          `&at=gte.${encodeURIComponent(since)}&id=gt.${afterId}&order=id.asc&limit=${PAGE}`,
      );
      // A 2xx that is not a list (a proxy page) is an error, not "nothing late".
      if (!Array.isArray(page)) throw new Error('the late-report query answered with something that is not a list');
      if (page.length === 0) {
        lateComplete = true;
        break;
      }
      lateRows.push(...page);
      afterId = page[page.length - 1]!.id;
    }
    // One attempt can leave two late rows (a refused full result, then the
    // small cost-only one): its unreported calls are counted once.
    const unreportedByAttempt = new Map<string, number>();
    for (const ev of lateRows) {
      try {
        const items = usageItems(ev.detail?.late_result);
        const n = (ev.detail?.late_result as { unreportedCalls?: unknown } | undefined)?.unreportedCalls;
        if (typeof n === 'number' && n > 0) {
          const key = `${ev.job_id}:${ev.attempt_id ?? 'x'}`;
          unreportedByAttempt.set(key, Math.max(unreportedByAttempt.get(key) ?? 0, n));
        }
        if (items === null || items.length === 0) continue;
        added += this.recordItems(items, `cloudjob:${ev.job_id}:late:${ev.attempt_id ?? 'x'}`, ev.at);
      } catch (e) {
        rowErrors++;
        this.log(`cloud usage import: late report for job ${ev.job_id} skipped (${(e as Error).message})`);
      }
    }

    for (const n of unreportedByAttempt.values()) unreported += n;
    this.queued += added;
    this.jobsWithoutUsage = withoutUsage;
    this.unreportedCalls = unreported;
    this.lastScanAt = new Date(this.now()).toISOString();
    if (!complete) this.fail(`more than ${MAX_ROWS} board rows in ${SCAN_DAYS} days; the newest were not read this scan`);
    else if (!lateComplete) this.fail(`more than ${MAX_ROWS} late reports in ${SCAN_DAYS} days; the newest were not read this scan`);
    else if (rowErrors > 0) this.fail(`${rowErrors} job(s) could not be read`);
    else this.lastError = null;
    return added;
  }

  private recordItems(items: readonly UsageItem[], idBase: string, when: string): number {
    let added = 0;
    for (const u of items) {
      // Never cut: two long ids cut to the same prefix would collide and the
      // second call would be dropped as "already sent". Over 100 characters
      // (the server's limit), the id becomes a hash of the whole of it.
      const full = `${idBase}:${u.call}`;
      const eventId = full.length <= 100 ? full : `cloudjob:h:${createHash('sha256').update(full).digest('hex')}`;
      if (this.seen.has(eventId)) continue;
      // Raw values in: priceOf turns a missing or bad count into usd null.
      const priced = priceOf(
        u.model,
        { inputTokens: u.inputTokens as number, outputTokens: u.outputTokens as number, ...(u.cachedTokens !== undefined ? { cachedTokens: u.cachedTokens as number } : {}) },
        u.provider,
      );
      const r = this.cloud.record({ ...priced, provider: `${u.provider}${CLOUD_SUFFIX}` }, new Date(when), eventId);
      // Remembered only when it really went into the report (or already was);
      // a sign-out mid-scan leaves it to be tried again.
      if (r === 'queued' || r === 'already-queued' || r === 'no-tokens') this.seen.add(eventId);
      if (r === 'queued') added++;
      if (r === 'bad-event-id' || r === 'bad-time') throw new Error(`refused by the report (${r})`);
    }
    return added;
  }

  /** Every page since `since`, paging on (updated_at, id) as job_inbox requires. */
  private async allRows(since: string): Promise<{ rows: InboxRow[]; complete: boolean }> {
    let from = since;
    let after: string | undefined;
    const out: InboxRow[] = [];
    while (out.length < MAX_ROWS) {
      const page = await this.board.inbox(from, 500, after);
      out.push(...page);
      if (page.length < 500) return { rows: out, complete: true };
      const last = page[page.length - 1]!;
      from = last.updated_at;
      after = last.id;
    }
    return { rows: out, complete: false };
  }

  start(intervalMs = 5 * 60_000): void {
    if (this.timer !== null) return;
    void this.scan();
    this.timer = setInterval(() => void this.scan(), intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
  }
}
