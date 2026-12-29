/**
 * One morning brief: every day at 08:00 the owner's Senka gathers what is
 * already known elsewhere (self-audit, waiting sessions, the Copilot room,
 * product news) into one page, one phone push and one app report.
 *
 * Nothing here starts work or acts on gathered data -- it only reads and
 * summarizes, then leaves the result for the owner to open.
 */

import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { AuditSession } from './self-audit.ts';
import type { DigestCloud } from './room-digest.ts';
import type { RoomObservationRow } from './cloud.ts';
import type { Publisher, PageMeta, PageVersion } from './pages.ts';
import type { PushMessage, SendResult } from './push.ts';
import type { ReportBody } from './copilot-report.ts';
import type { SupervisorPick } from './supervisor.ts';
import type { JudgeVote } from './judges.ts';
import type { ReplyLang } from './reply-lang.ts';
import { replyLanguageName } from './reply-lang.ts';
import { hasCyrillic, toLatin } from './latin.ts';

/** The local hour the morning brief is due from, every day. */
export const BRIEF_HOUR = 8;
/** At most this many news items go into one brief. */
export const MAX_NEWS_ITEMS = 5;
/** At most this many room observations are summarized. */
export const MAX_OBSERVATIONS = 30;
/** At most this many waiting sessions are listed. */
export const MAX_WAITING_SESSIONS = 10;
/** How long the news fetch waits before it is called unavailable. */
export const NEWS_TIMEOUT_MS = 15_000;
/** How long the model has to answer before the fallback is used. */
export const SUMMARY_TIMEOUT_MS = 20_000;
/** The model is asked at most once per brief; the fallback is cheap. */
export const SUMMARY_VENDORS = 1;
/** The brief page id; the same id makes a new version of the same link daily. */
export const BRIEF_PAGE_ID = 'morning-brief';
/** Product news source, Markdown variant (the HTML page is client-rendered). */
export const NEWS_URL = 'https://docs.x.ai/docs/release-notes.md';

/** The local calendar day of `t` (YYYY-MM-DD). */
export function localDay(t: Date): string {
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${t.getFullYear()}-${p(t.getMonth() + 1)}-${p(t.getDate())}`;
}

/** Due every day from 08:00 local time; `lastDay` stops duplicates. */
export function briefDue(now: Date, lastDay: string | null): boolean {
  return now.getHours() >= BRIEF_HOUR && lastDay !== localDay(now);
}

/** One product-news item parsed from release notes. */
export interface NewsItem {
  readonly month: string;
  readonly title: string;
  readonly text: string;
}

/** Result of fetching the news: items, or a plain reason they are absent. */
export interface NewsResult {
  readonly ok: true;
  readonly items: readonly NewsItem[];
  readonly source: string;
}

export interface NewsFailure {
  readonly ok: false;
  readonly reason: string;
  readonly source: string;
}

/** Month names we recognize as section headers, newest first. */
const MONTH_RE = /^(?:January|February|March|April|May|June|July|August|September|October|November|December)(?:\s+\d{4})?$/;

/** Parse x.ai release-notes.md: month headers, then `### Item title`. */
export function parseReleaseNotes(md: string, now = new Date()): (NewsItem & { readonly monthKey: string })[] {
  const currentMonth = now.toLocaleString('en-US', { month: 'long' });
  const currentYear = String(now.getFullYear());
  const currentMonthKey = `${currentMonth} ${currentYear}`;

  const out: (NewsItem & { readonly monthKey: string })[] = [];
  let month = '';
  let monthKey = '';
  const lines = md.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const m = line.match(/^##\s+(.+)$/);
    if (m !== null && MONTH_RE.test(m[1]!.trim())) {
      month = m[1]!.trim();
      monthKey = month.includes(' ') ? month : `${month} ${currentYear}`;
      continue;
    }
    const item = line.match(/^###\s+(.+)$/);
    if (item !== null && month !== '') {
      const title = item[1]!.trim();
      // First paragraph: following non-empty, non-header lines.
      let j = i + 1;
      const para: string[] = [];
      while (j < lines.length) {
        const l = lines[j]!.trim();
        if (l === '' || /^#{1,3}\s/.test(l)) break;
        para.push(l);
        j++;
      }
      const text = para.join(' ').replace(/\s+/g, ' ').trim();
      out.push({ month, monthKey, title, text });
    }
  }

  // The file is newest-first. Keep the current month; if it has no items yet,
  // fall back to the newest items from the months above.
  const current = out.filter((x) => x.monthKey === currentMonthKey);
  if (current.length > 0) return current.slice(0, MAX_NEWS_ITEMS);
  return out.slice(0, MAX_NEWS_ITEMS);
}

/** Fetch product news; failures are visible, never invented. */
export async function fetchProductNews(
  url = NEWS_URL,
  timeoutMs = NEWS_TIMEOUT_MS,
  fetchImpl: typeof fetch = fetch,
): Promise<NewsResult | NewsFailure> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  timer.unref?.();
  try {
    const res = await fetchImpl(url, { signal: ctl.signal });
    if (!res.ok) return { ok: false, reason: `HTTP ${res.status}`, source: url };
    const md = await res.text();
    const items = parseReleaseNotes(md);
    if (items.length === 0) return { ok: false, reason: 'no items found', source: url };
    return { ok: true, items, source: url };
  } catch (e) {
    return { ok: false, reason: e instanceof Error ? e.message : String(e), source: url };
  } finally {
    clearTimeout(timer);
  }
}

/** What goes to the cheap model for the daily summary. */
export interface SummarizeInput {
  readonly day: string;
  readonly audit: string;
  readonly waiting: readonly { readonly title: string; readonly why: string }[];
  readonly room: string;
  readonly news: readonly NewsItem[];
}

/** The model's one-paragraph summary, or a fallback. */
export interface SummarizeResult {
  readonly text: string;
  readonly source: 'model' | 'fallback';
  readonly by?: string;
  readonly tried?: string;
}

function summaryPrompt(input: SummarizeInput, lang: ReplyLang): string {
  const news = input.news.length === 0 ? '(no news)' : input.news.map((n) => `- ${n.month}: ${n.title}`).join('\n');
  return [
    'You write the opening paragraph of a daily morning brief. Use only the facts below. Do not add anything that is not listed.',
    '',
    `Day: ${input.day}`,
    '',
    'What needs attention (from Senka self-audit):',
    input.audit.slice(0, 1200),
    '',
    `Waiting sessions (${input.waiting.length}):`,
    input.waiting.slice(0, MAX_WAITING_SESSIONS).map((w) => `- ${w.title}: ${w.why}`).join('\n') || '(none)',
    '',
    'Room activity (last 24h):',
    input.room.slice(0, 1200),
    '',
    'Product news:',
    news,
    '',
    `Write one short paragraph in ${replyLanguageName(lang)} (3-5 sentences) that tells the owner what this morning looks like: what needs them, whether the room was active, and whether there is product news. No lists, no headings, no invented facts.`,
  ].join('\n');
}

function fallbackSummary(input: SummarizeInput, lang: ReplyLang): string {
  const waiting = input.waiting.length;
  const news = input.news.length;
  if (lang === 'sr') {
    const parts: string[] = [
      `Jutarnji pregled za ${input.day}.`,
      waiting > 0 ? `${waiting} sesija čeka tvoju odluku.` : 'Nijedna sesija ne čeka odluku.',
      input.audit.includes('no confirmed') ? 'Nema potvrđenih zastoja ni neproverenih završetaka.' : 'Ima stvari koje traže pažnju u self-auditu.',
      news > 0 ? `Ima ${news} svežih vesti o proizvodu.` : 'Nema svežih vesti o proizvodu.',
    ];
    return parts.join(' ');
  }
  const parts: string[] = [
    `Morning brief for ${input.day}.`,
    waiting > 0 ? `${waiting} session(s) are waiting for your decision.` : 'No sessions are waiting for a decision.',
    input.audit.includes('no confirmed')
      ? 'No confirmed blockers or unverified completions.'
      : 'The self-audit has items that need attention.',
    news > 0 ? `There are ${news} fresh product-news items.` : 'No fresh product-news items.',
  ];
  return parts.join(' ');
}

/** Ask one cheap model for the opening paragraph; if it fails, use the fallback. */
export async function summarizeBrief(
  picks: readonly SupervisorPick[],
  input: SummarizeInput,
  lang: ReplyLang,
  opts: { readonly timeoutMs?: number; readonly env?: NodeJS.ProcessEnv } = {},
): Promise<SummarizeResult> {
  if ((opts.env ?? process.env)['SENKA_MORNING_MODEL'] === '0') {
    return { text: fallbackSummary(input, lang), source: 'fallback', tried: 'off (SENKA_MORNING_MODEL=0)' };
  }
  if (picks.length === 0) return { text: fallbackSummary(input, lang), source: 'fallback', tried: 'no vendor available' };
  const prompt = summaryPrompt(input, lang);
  const timeoutMs = opts.timeoutMs ?? SUMMARY_TIMEOUT_MS;
  const tried: string[] = [];
  for (const p of picks.slice(0, SUMMARY_VENDORS)) {
    const ctl = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const turn = await Promise.race([
        p.provider.send([{ role: 'user', content: prompt }], [], 'You write a short daily summary using only the provided facts.', ctl.signal),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            ctl.abort();
            reject(new Error(`no answer within ${timeoutMs} ms`));
          }, timeoutMs);
          timer.unref?.();
        }),
      ]);
      const text = typeof turn.text === 'string' ? turn.text.trim() : '';
      const one = text.split(/\n\n/)[0] ?? text;
      const clean = one.replace(/\s+/g, ' ').trim();
      if (clean.length > 0 && clean.length <= 600) {
        return { text: lang === 'sr' && hasCyrillic(clean) ? toLatin(clean) : clean, source: 'model', by: `${p.provider.id}/${turn.model ?? p.tuning.model}` };
      }
      tried.push(`${p.provider.id}: unusable answer (${clean.length} chars)`);
    } catch (e) {
      tried.push(`${p.provider.id}: ${String((e as Error)?.message ?? e).slice(0, 120)}`);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
  return { text: fallbackSummary(input, lang), source: 'fallback', tried: tried.join('; ') };
}

/** A room observation as one short block, like room-digest.ts but shorter. */
function observationLine(o: RoomObservationRow): string {
  const gen = o.model ? `${o.generator}/${o.model}` : o.generator;
  return `- [${o.at.slice(0, 16).replace('T', ' ')}] ${gen} · ${o.outcome}: ${o.request.replace(/\s+/g, ' ').slice(0, 160)}`;
}

/** Build the markdown body of the brief page. */
export function composeBrief(input: {
  readonly day: string;
  readonly audit: string;
  readonly waiting: readonly { readonly title: string; readonly why: string }[];
  readonly room: { readonly count: number; readonly rows: readonly RoomObservationRow[] };
  readonly news: NewsResult | NewsFailure;
  readonly summary: string;
  /** The Tim / Kreator watch (creator-routes.ts watchSection); absent or null: nothing to say. */
  readonly creator?: string | null;
}): string {
  const waitingList =
    input.waiting.length === 0
      ? 'No session is waiting for a decision.'
      : input.waiting
          .slice(0, MAX_WAITING_SESSIONS)
          .map((w, i) => `${i + 1}. **${w.title}** — ${w.why}`)
          .join('\n');

  const roomSection =
    input.room.count === 0
      ? 'The room is quiet.'
      : [
          `${input.room.count} requests in the last 24 hours${input.room.rows.length < input.room.count ? ` (${input.room.rows.length} shown)` : ''}.`,
          ...input.room.rows.map(observationLine),
        ].join('\n');

  const newsSection =
    input.news.ok === false
      ? `The news source could not be read (${input.news.reason}).`
      : input.news.items.length === 0
        ? 'No fresh product news.'
        : input.news.items.map((n, i) => `${i + 1}. **${n.title}** — ${n.text.slice(0, 200)}${n.text.length > 200 ? '…' : ''}`).join('\n');

  return [
    `## ${input.summary}`,
    '',
    '### What needs me',
    input.audit,
    '',
    '### Waiting sessions',
    waitingList,
    '',
    '### The room in short',
    roomSection,
    '',
    '### Product news',
    newsSection,
    '',
    ...(input.creator == null ? [] : ['### Team / Creator', input.creator, '']),
    `_Published ${input.day}._`,
  ].join('\n');
}

/** What the brief needs from its environment. */
export interface MorningBriefDeps {
  readonly stateRoot: string;
  readonly product: string;
  readonly sessions: () => Promise<readonly AuditSession[]>;
  readonly cloud: DigestCloud;
  readonly pages: { publish(input: { readonly title?: unknown; readonly markdown?: unknown; readonly id?: unknown }, who: Publisher): Promise<{ readonly meta: PageMeta; readonly version: PageVersion }> };
  readonly push: { send(msg: PushMessage): Promise<SendResult> };
  readonly report: (body: ReportBody) => Promise<boolean>;
  readonly nameRoster: () => { readonly picks: readonly SupervisorPick[]; readonly skipped: readonly JudgeVote[] };
  readonly replyLang: () => Promise<ReplyLang>;
  /** The creator's Senka only: what waits for a place on the Tim / Kreator page. */
  readonly creator?: () => Promise<string | null>;
  readonly now?: () => Date;
  readonly log?: (line: string) => void;
  readonly newsUrl?: string;
  readonly newsTimeoutMs?: number;
}

interface Marker {
  readonly lastDay?: string;
  readonly at?: string;
  readonly pageId?: string;
  readonly version?: number;
}

/** How one tick ended. */
export type BriefOutcome =
  | { readonly kind: 'not-due' }
  | { readonly kind: 'skipped'; readonly why: string }
  | { readonly kind: 'sent'; readonly day: string; readonly version: number; readonly pageId: string; readonly model: 'model' | 'fallback' }
  | { readonly kind: 'error'; readonly error: string };

/** The daily scheduler: checks every few minutes whether the brief is due. */
export class MorningBrief {
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<BriefOutcome> | null = null;
  private sentDay: string | null = null;
  private last: { readonly at: string; readonly outcome: BriefOutcome } | null = null;
  private readonly opts: MorningBriefDeps;

  constructor(opts: MorningBriefDeps) {
    this.opts = opts;
  }

  private get markerFile(): string {
    return join(this.opts.stateRoot, 'morning-brief.json');
  }

  status(): Record<string, unknown> {
    return { last: this.last };
  }

  private async marker(): Promise<Marker | null> {
    try {
      return JSON.parse(await readFile(this.markerFile, 'utf8')) as Marker;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
      this.once(`marker:${(e as Error).message}`, `morning brief: ${this.markerFile} unreadable (${(e as Error).message}); no completed day could be read`);
      return null;
    }
  }

  private async mark(m: Marker): Promise<void> {
    const tmp = `${this.markerFile}.${process.pid}.${Date.now()}.tmp`;
    try {
      await writeFile(tmp, JSON.stringify(m), 'utf8');
      await rename(tmp, this.markerFile);
    } catch (e) {
      console.error(`morning brief: could not record that day ${m.lastDay ?? 'unknown'} was done (${(e as Error).message}); a restart could send it again`);
    }
  }

  /** One check. `force` sends it now regardless of the hour. Never throws. */
  tick(force = false): Promise<BriefOutcome> {
    if (this.running !== null) return this.running;
    this.running = this.run(force)
      .catch((e: unknown): BriefOutcome => {
        this.once(`run:${(e as Error).message}`, `morning brief: ${(e as Error).message}`);
        return { kind: 'error', error: (e as Error).message };
      })
      .then((outcome) => {
        if (outcome.kind !== 'not-due') this.last = { at: new Date().toISOString(), outcome };
        return outcome;
      })
      .finally(() => { this.running = null; });
    return this.running;
  }

  private once(key: string, line: string): void {
    if (this.opts.log === undefined) {
      console.log(line);
      return;
    }
    this.opts.log(line);
  }

  private async run(force: boolean): Promise<BriefOutcome> {
    const now = (this.opts.now ?? (() => new Date()))();
    const day = localDay(now);
    const prior = await this.marker();
    if (!force && (this.sentDay === day || !briefDue(now, prior?.lastDay ?? null))) return { kind: 'not-due' };

    const team = this.opts.cloud.teamOrNull();
    if (team === null) {
      this.once('no-team', 'morning brief: not signed in to the team cloud or no team picked -- no brief');
      return { kind: 'skipped', why: 'not signed in to the team cloud, or no team picked (Settings -> Team)' };
    }
    const mine = (await this.opts.cloud.teams()).find((t) => t.id === team);
    if (mine === undefined || (mine.role !== 'owner' && mine.role !== 'admin')) {
      this.once('member', "morning brief: this Senka is a team member, not its owner or an admin -- the brief is opened on the owner's");
      return { kind: 'skipped', why: 'this Senka is a team member, not its owner or an admin' };
    }

    // Read sources in parallel. Room observations for the last 24 hours.
    const since = new Date(now.getTime() - 24 * 60 * 60_000).toISOString();
    const [sessions, roomGot, news, lang] = await Promise.all([
      this.opts.sessions(),
      this.opts.cloud.observationsReceived(since, MAX_OBSERVATIONS).catch((e: unknown) => {
        this.once(`room:${(e as Error).message}`, `morning brief: room observations could not be read (${(e as Error).message})`);
        return { rows: [] as RoomObservationRow[], more: false };
      }),
      fetchProductNews(this.opts.newsUrl ?? NEWS_URL, this.opts.newsTimeoutMs ?? NEWS_TIMEOUT_MS).catch((e: unknown) => ({
        ok: false as const,
        reason: String((e as Error)?.message ?? e),
        source: this.opts.newsUrl ?? NEWS_URL,
      })),
      this.opts.replyLang(),
    ]);

    const { nightlyReport } = await import('./self-audit.ts');
    const auditText = nightlyReport(sessions, now);

    // Waiting sessions: not done, last outcome is a stop or has open steps/plan.
    const waiting = sessions
      .filter((s) => {
        const last = s.records.filter((r) => r.t === 'outcome').at(-1);
        if (last === undefined) return false;
        return last.status === 'failed' || last.status === 'blocked' || last.status === 'question' || last.status === 'review' || (last.openSteps?.length ?? 0) > 0;
      })
      .map((s) => {
        const last = s.records.filter((r) => r.t === 'outcome').at(-1)!;
        const why =
          last.status === 'failed'
            ? 'failed'
            : last.status === 'blocked'
              ? 'waiting for approval'
              : last.status === 'question'
                ? 'question'
                : last.status === 'review'
                  ? 'review'
                  : 'open steps';
        return { title: s.title, why };
      })
      .slice(0, MAX_WAITING_SESSIONS);

    const summaryInput: SummarizeInput = {
      day,
      audit: auditText,
      waiting,
      room:
        roomGot.rows.length === 0
          ? 'The room was quiet in the last 24 hours.'
          : `${roomGot.rows.length} requests in the last 24 hours.`,
      news: news.ok ? news.items : [],
    };

    const roster = this.opts.nameRoster();
    const summary = await summarizeBrief(roster.picks, summaryInput, lang);
    if (summary.tried !== undefined && summary.tried !== '') {
      this.once(`summary:${summary.tried}`, `morning brief: model summary fell back (${summary.tried})`);
    }

    const creator = this.opts.creator === undefined ? null : await this.opts.creator().catch((e: unknown) => `Could not be read (${String((e as Error)?.message ?? e)}).`);
    const body = composeBrief({
      day,
      audit: auditText,
      waiting,
      room: { count: roomGot.rows.length + (roomGot.more ? 1 : 0), rows: roomGot.rows },
      news,
      summary: summary.text,
      creator,
    });

    const title = `Morning brief — ${day}`;
    const page = await this.opts.pages.publish({ id: BRIEF_PAGE_ID, title, markdown: body }, { actor: 'senka' });

    const waitingCount = waiting.length;
    const pushBody =
      waitingCount > 0
        ? `Waiting sessions: ${waitingCount}. ${news.ok ? `Product news: ${news.items.length}` : 'The news source could not be read'}.`
        : `Nothing is waiting. ${news.ok ? `Product news: ${news.items.length}` : 'The news source could not be read'}.`;
    const pushResult = await this.opts.push.send({ title: 'Morning brief', body: pushBody, url: `/page/${BRIEF_PAGE_ID}`, tag: `morning-${day}` });
    if (pushResult.failed.length > 0) {
      this.once(`push:${day}`, `morning brief: push reached ${pushResult.sent} device(s), failed on ${pushResult.failed.length}`);
    }

    const reportBody: ReportBody = {
      action: 'report',
      sessionKey: `day:${day}`,
      kind: 'daily',
      title,
      report: body,
      summary: summary.text,
    };
    const reportOk = await this.opts.report(reportBody);
    if (!reportOk) {
      this.once(`report:${day}`, `morning brief: app report not accepted for day:${day}`);
    }

    this.sentDay = day;
    await this.mark({ lastDay: day, at: now.toISOString(), pageId: BRIEF_PAGE_ID, version: page.version.n });
    return { kind: 'sent', day, version: page.version.n, pageId: BRIEF_PAGE_ID, model: summary.source };
  }

  start(intervalMs = 5 * 60_000): void {
    void this.tick();
    this.timer = setInterval(() => void this.tick(), intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
  }
}
