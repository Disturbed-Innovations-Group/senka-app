/**
 * Finished cloud jobs become sessions on the desktop (docs/PLAN-cloud.md, F5).
 *
 * A question asked from the phone, or an @senka review, ran on the board while
 * the PC was off or busy. This puts its result where the owner works: one
 * read-only session per job -- "☁ <title>" -- holding what was asked, what came
 * back, and how it ended, plus a push that says only that it is there.
 *
 * Each job is imported ONCE, also across restarts: the imported ids and the
 * point from which jobs are taken are kept in a file next to the other state.
 * The first start takes jobs from NOW on -- thirty days of history dropped
 * into the rail at once would bury the one result the owner is waiting for.
 *
 * A session that could not be written completely is removed (or closed as
 * failed when even that fails) and the job is tried again next scan: half a
 * session looks complete in the rail. Same rule as a share import
 * (team-routes.ts).
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import type { InboxRow, JobBoard } from './job-board.ts';
import type { Record_ } from './state.ts';
import { githubLinkFromOutput } from './github-ref.ts';
import { unavailableReason } from './team-skills.ts';

/** The job kinds that have a result worth a session. */
export const RESULT_KINDS: ReadonlySet<string> = new Set(['ask', 'pr_review', 'chat_reply']);
/** The end states a job can reach; every one is reported, not only success. */
const ENDED: ReadonlySet<string> = new Set(['done', 'failed', 'expired', 'cancelled']);
const PAGE = 200;
/**
 * The watermark trails the newest change seen by this much. updated_at is
 * set when a transaction STARTS; one that commits later can land behind a
 * watermark set to the very newest row. Ids inside this margin are kept, so
 * nothing in it is imported twice.
 */
const MARGIN_MS = 10 * 60_000;

export interface ResultSessions {
  create(title: string, workDir: string): Promise<string>;
  append(id: string, rec: Record_): Promise<void>;
  remove(id: string): Promise<boolean>;
}

export interface ResultsStatus {
  readonly lastScanAt: string | null;
  readonly lastError: string | null;
  readonly imported: number;
  /**
   * Things the owner must know that a clean next pass does NOT undo: a
   * session left incomplete, a job that may repeat after a restart. Kept
   * (newest 20) until the daemon restarts; never cleared by a scan.
   */
  readonly notices: readonly string[];
}

interface Saved {
  /** Jobs changed at or after this are looked at; it moves forward with every scan. */
  since: string;
  /** Jobs already handled whose last change is at or after `since` (older ones need no memory). */
  ids: { id: string; u: string }[];
}

export interface CloudResultsOptions {
  readonly board: Pick<JobBoard, 'inbox'>;
  readonly sessions: ResultSessions;
  /** Where these sessions "live": an empty folder, not a repository. */
  readonly workDir: string;
  readonly stateFile: string;
  readonly push?: (title: string, body: string, tag: string) => Promise<void>;
  readonly log?: (line: string) => void;
  readonly now?: () => number;
}

function text(v: unknown, max = 20_000): string {
  return typeof v === 'string' ? v.slice(0, max) : '';
}

/** Title, what was asked, what came back, and how it ended -- from the job row alone. */
export function resultRecords(row: InboxRow, at: string): { title: string; records: Record_[]; ok: boolean } {
  const p = (row.payload ?? {}) as Record<string, unknown>;
  const r = (row.result ?? {}) as Record<string, unknown>;
  const where = row.worker_kind === 'cloud' ? '☁' : '⇄';
  const by = row.worker_label ?? row.worker_kind ?? 'a worker';
  const ok = row.status === 'done';
  const error = text(r['error'], 4000);
  const comparison = text((r['comparison'] as { text?: unknown } | undefined)?.text, 20_000);

  let title: string;
  let asked: string;
  let answer: string;
  if (row.kind === 'pr_review') {
    const target = `${text(p['repo'], 200)}#${String(p['pr'] ?? '?')}`;
    title = `${where} Review ${target}`;
    asked = `Review ${target}${p['requested_by'] ? ` (asked by ${text(p['requested_by'], 80)} on GitHub)` : ''}`;
    const url = text(r['comment_url'], 500);
    answer = [url !== '' ? `Posted on the PR: ${url}` : '', comparison].filter((s) => s !== '').join('\n\n');
  } else if (row.kind === 'chat_reply') {
    // A Slack mention: the answer never went to the channel (the owner's
    // decision), so THIS session is where it is read.
    const q = text(p['text'], 4000);
    const chan = text(p['channel'], 80);
    title = `${where}💬 ${q.split('\n')[0]!.slice(0, 60) || 'Slack message'}`;
    asked = `Slack${chan !== '' ? ` ${chan}` : ''}: ${q}`;
    answer = text(r['answer_text'], 20_000);
  } else {
    const q = text(p['question'], 4000);
    const schedule = text(p['schedule'], 80);
    title = schedule !== '' ? `${where}⏰ ${schedule}` : `${where} ${q.split('\n')[0]!.slice(0, 60) || 'Question'}`;
    asked = q;
    const answers = Array.isArray(r['answers']) ? (r['answers'] as Record<string, unknown>[]) : [];
    const each = answers
      .filter((a) => text(a['text']) !== '')
      .map((a) => `**${text(a['provider'], 40)}**${a['ok'] === true ? '' : ` (${text(a['why'], 200) || 'partial'})`}:\n${text(a['text'], 8000)}`);
    answer = [comparison !== '' ? `**Comparison:**\n${comparison}` : '', ...each].filter((s) => s !== '').join('\n\n');
  }
  const report = ok ? (comparison.split('\n')[0] ?? '').slice(0, 300) || `done by ${by}` : error || `the job ended as ${row.status}`;
  // A reviewed PR is linked as data, so its link pasted in the rail finds this session (github-ref.ts).
  const link = row.kind === 'pr_review' ? githubLinkFromOutput(`https://github.com/${text(p['repo'], 200)}/pull/${String(p['pr'] ?? '')}`) : null;
  const records: Record_[] = [
    ...(link !== null ? [{ t: 'github' as const, at, repo: link.repo, number: link.number, kind: 'pr' as const, role: 'reviewed' as const }] : []),
    { t: 'user', at, text: asked || '(no question in the job)' },
    ...(answer !== '' ? [{ t: 'assistant' as const, at, provider: by, text: answer }] : []),
    { t: 'outcome', at, provider: `cloud:${by}`, status: ok ? 'done' : 'failed', report },
  ];
  return { title, records, ok };
}

export class CloudResults {
  private readonly o: CloudResultsOptions;
  private readonly now: () => number;
  private saved: Saved | null = null;
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private st: { lastScanAt: string | null; lastError: string | null; imported: number } = { lastScanAt: null, lastError: null, imported: 0 };
  private lastLogged: string | null = null;

  constructor(o: CloudResultsOptions) {
    this.o = o;
    this.now = o.now ?? Date.now;
  }

  private readonly notices: string[] = [];

  status(): ResultsStatus {
    return { ...this.st, notices: [...this.notices] };
  }

  private notice(text: string): void {
    this.notices.push(`${new Date(this.now()).toISOString()} ${text}`);
    if (this.notices.length > 20) this.notices.shift();
    this.o.log?.(`cloud results: ${text}`);
  }


  private async load(): Promise<Saved> {
    if (this.saved !== null) return this.saved;
    try {
      const v = JSON.parse(await readFile(this.o.stateFile, 'utf8')) as Partial<Saved>;
      if (typeof v.since === 'string' && Array.isArray(v.ids)) {
        this.saved = {
          since: v.since,
          ids: v.ids.filter((x): x is { id: string; u: string } => typeof x === 'object' && x !== null && typeof x.id === 'string' && typeof x.u === 'string'),
        };
        return this.saved;
      }
      throw new Error('the file does not hold {since, ids}');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
        // An unreadable file is NOT "never ran": starting from now would skip
        // whatever finished since the last good save. Said, and the scan stops.
        throw new Error(`cloud results state ${this.o.stateFile} is unreadable: ${(e as Error).message}`);
      }
      // First start: jobs from now on.
      this.saved = { since: new Date(this.now()).toISOString(), ids: [] };
      await this.persist();
      return this.saved;
    }
  }

  private async persist(): Promise<void> {
    const s = this.saved;
    if (s === null) return;
    await mkdir(dirname(this.o.stateFile), { recursive: true });
    const tmp = `${this.o.stateFile}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify({ since: s.since, ids: s.ids }), 'utf8');
    await rename(tmp, this.o.stateFile);
  }

  private fail(why: string): void {
    this.st.lastError = why;
    // Logged once per distinct reason; only "the board is not installed yet"
    // (PostgREST PGRST202) is quiet -- a malformed answer is a real error.
    if (why !== this.lastLogged && !/PGRST202/.test(why)) this.o.log?.(`cloud results: ${why}`);
    this.lastLogged = why;
  }

  /** Remember a handled job; a failed save is said (it may repeat after a restart) and the pass goes on. */
  private async remember(saved: Saved, row: InboxRow): Promise<void> {
    saved.ids.push({ id: row.id, u: row.updated_at });
    try {
      await this.persist();
    } catch (e) {
      this.notice(`job ${row.id} imported but not remembered (it may repeat after a restart): ${(e as Error).message}`);
    }
  }

  /** One pass. Returns how many sessions were created. Never throws. */
  async scan(): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    try {
      const saved = await this.load();
      const seen = new Set(saved.ids.map((x) => x.id));
      const rows: InboxRow[] = [];
      let from = saved.since;
      let after: string | undefined;
      for (;;) {
        const page = await this.o.board.inbox(from, PAGE, after);
        if (!Array.isArray(page)) throw new Error('the board answered the inbox with something that is not a list');
        rows.push(...page);
        if (page.length < PAGE) break;
        from = page[page.length - 1]!.updated_at;
        after = page[page.length - 1]!.id;
      }
      let made = 0;
      let trouble = false;
      /** The oldest change this pass could not finish: the watermark must not pass it. */
      let holdAt: string | null = null;
      for (const row of rows) {
        if (!RESULT_KINDS.has(row.kind) || !ENDED.has(row.status) || seen.has(row.id)) continue;
        const at = row.finished_at ?? row.updated_at;
        const { title, records, ok } = resultRecords(row, at);
        const id = await this.o.sessions.create(title.slice(0, 80), this.o.workDir);
        let done = 0;
        try {
          for (const rec of records) {
            await this.o.sessions.append(id, rec);
            done++;
          }
        } catch (e) {
          let removed = false;
          try {
            removed = await this.o.sessions.remove(id);
          } catch (re) {
            this.o.log?.(`cloud results: could not remove partial session ${id}: ${(re as Error).message}`);
          }
          trouble = true;
          if (removed) {
            // Clean: nothing left behind, so the job is tried again next pass.
            this.fail(`job ${row.id}: session incomplete, removed, will retry (${(e as Error).message})`);
            if (holdAt === null || Date.parse(row.updated_at) < Date.parse(holdAt)) holdAt = row.updated_at;
            continue;
          }
          // The partial session stays. Retrying would leave one more every
          // minute, so the job counts as handled and the session says why.
          try {
            await this.o.sessions.append(id, { t: 'outcome', at: new Date(this.now()).toISOString(), provider: 'cloud-import', status: 'failed', report: `import incomplete: ${done} of ${records.length} records` });
          } catch (me) {
            this.o.log?.(`cloud results: could not mark partial session ${id} failed: ${(me as Error).message}`);
          }
          this.fail(`job ${row.id}: session ${id} is incomplete and could not be removed; not retried (${(e as Error).message})`);
          this.notice(`session ${id} (job ${row.id}) is incomplete -- open it, or delete it from the rail`);
          seen.add(row.id);
          await this.remember(saved, row);
          continue;
        }
        seen.add(row.id);
        await this.remember(saved, row);
        made++;
        this.st.imported++;
        try {
          await this.o.push?.(title.slice(0, 60), ok ? 'Result is in.' : 'It did not finish -- open it for the reason.', `cloud-${row.id.slice(0, 8)}`);
        } catch (e) {
          this.o.log?.(`cloud results: push failed: ${(e as Error).message}`);
        }
      }

      // Move the watermark: up to the newest change seen, less a margin for
      // late commits, never past a job this pass still has to retry, never
      // backwards. Ids older than it need no memory any more.
      // Compared as instants, never as strings: Postgres writes
      // "...:00.123456+00:00", toISOString() "...:00.123Z", and those do not
      // sort the same way.
      const newest = rows.reduce<number | null>((m, r) => {
        const t = Date.parse(r.updated_at);
        return Number.isFinite(t) && (m === null || t > m) ? t : m;
      }, null);
      if (newest !== null) {
        let next = newest - MARGIN_MS;
        if (holdAt !== null) next = Math.min(next, Date.parse(holdAt));
        if (next > Date.parse(saved.since)) {
          saved.since = new Date(next).toISOString();
          // A second of slack: an id right at the edge is kept, never dropped.
          saved.ids = saved.ids.filter((x) => Date.parse(x.u) >= next - 1000);
          try {
            await this.persist();
          } catch (e) {
            this.fail(`the import position could not be saved: ${(e as Error).message}`);
            trouble = true;
          }
        }
      }

      this.st.lastScanAt = new Date(this.now()).toISOString();
      // A job that failed to import in THIS pass keeps its error in status.
      if (!trouble) {
        this.st.lastError = null;
        this.lastLogged = null;
      }
      return made;
    } catch (e) {
      // Off a team (local mode, Cloud.asUser's 409) there is no board to read: not a failure of the
      // import. Only that answer -- signed out stays what it was, an error the panel shows.
      if ((e as { status?: unknown }).status === 409 && unavailableReason(e) === 'no-team') {
        this.st.lastError = null;
        this.lastLogged = null;
        return 0;
      }
      this.fail((e as Error).message);
      return 0;
    } finally {
      this.running = false;
    }
  }

  start(intervalMs = 60_000): void {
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

/** The session folder: an empty directory, created on demand. */
export async function resultsWorkDir(stateRoot: string): Promise<string> {
  const dir = join(stateRoot, 'cloud-results');
  await mkdir(dir, { recursive: true });
  return dir;
}
