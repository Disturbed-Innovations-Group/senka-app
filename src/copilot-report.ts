/**
 * Reports go to the app (two-way talk, part 4).
 *
 * After a turn ends with `done` in ANY session -- development and Copilot
 * alike -- and when the Copilot bridge is configured and running, the report
 * is POSTed to the bridge url with the bridge's own Authorization header, as
 * the `report` action:
 *
 *   { action: "report", sessionKey, kind: "session" | "daily", title, report,
 *     summary, actorUserId?, threadId? }
 *
 * The app upserts on (host, sessionKey, kind), so a later turn's report
 * replaces the earlier one: the newest is always sent. The Copilot room's
 * weekly summary goes the same way, using the existing wire kind "daily" for
 * compatibility with the app, with a separate key for the week.
 *
 * A failure is SAID -- console.error and the session's own log, with the
 * session id and the reason -- and retried at most once, after 5 s. Never a
 * loop, never a throw into the turn that finished.
 */

import { pointsSummary } from './turn-summary.ts';
import type { ReplyLang } from './reply-lang.ts';

export const REPORT_TITLE_MAX = 200;
export const REPORT_TEXT_MAX = 60_000;
export const REPORT_SUMMARY_MAX = 1_000;
export const REPORT_RETRY_MS = 5_000;

export type ReportPost = (body: Record<string, unknown>) => Promise<Record<string, unknown>>;

export interface ReportBody {
  readonly action: 'report';
  readonly sessionKey: string;
  readonly kind: 'session' | 'daily';
  readonly title: string;
  readonly report: string;
  readonly summary: string;
  readonly actorUserId?: string;
  readonly threadId?: string;
}

/** Points 2 and 5 of the five-point answer joined, else its first paragraph; capped. */
export function reportSummary(report: string): string {
  let joined: string | null = null;
  try {
    joined = pointsSummary(report);
  } catch {
    joined = null;
  }
  const first = report.trim().split(/\r?\n\s*\r?\n/)[0] ?? '';
  return (joined !== null && joined.trim() !== '' ? joined : first).trim().slice(0, REPORT_SUMMARY_MAX);
}

export function sessionReportBody(i: {
  readonly sessionId: string;
  readonly title: string;
  readonly report: string;
  readonly actorUserId?: string;
  readonly threadId?: string;
}): ReportBody {
  return {
    action: 'report',
    sessionKey: i.sessionId,
    kind: 'session',
    title: (i.title.trim() === '' ? i.sessionId : i.title.trim()).slice(0, REPORT_TITLE_MAX),
    report: i.report.slice(0, REPORT_TEXT_MAX),
    summary: reportSummary(i.report),
    ...(i.actorUserId !== undefined && i.actorUserId !== '' ? { actorUserId: i.actorUserId } : {}),
    ...(i.threadId !== undefined && i.threadId !== '' ? { threadId: i.threadId } : {}),
  };
}

const WEEKLY_TITLES: Record<ReplyLang, string> = {
  en: 'Weekly summary',
  sr: 'Nedeljni izveštaj',
  de: 'Wochenbericht',
  fr: 'Rapport hebdomadaire',
  es: 'Informe semanal',
  it: 'Rapporto settimanale',
  pt: 'Relatório semanal',
  nl: 'Weekoverzicht',
  pl: 'Raport tygodniowy',
  tr: 'Haftalık rapor',
  ru: 'Еженедельный отчёт',
  uk: 'Щотижневий звіт',
  ar: 'التقرير الأسبوعي',
};

export function weeklyReportTitle(week: string, lang: ReplyLang): string {
  return `${WEEKLY_TITLES[lang]} ${week}`;
}

/** The app currently accepts the legacy wire kind "daily"; the visible report is weekly. */
export function weeklyReportBody(week: string, summary: string, lang: ReplyLang): ReportBody {
  return {
    action: 'report',
    sessionKey: `week:${week}`,
    kind: 'daily',
    title: weeklyReportTitle(week, lang),
    report: summary.slice(0, REPORT_TEXT_MAX),
    summary: reportSummary(summary),
  };
}

export interface ReporterDeps {
  readonly post: ReportPost;
  /** console.error in the daemon. */
  readonly error: (line: string) => void;
  /** The session's own log (a stored error record); absent for the daily one. Must not throw. */
  readonly sessionLog?: (sessionId: string, line: string) => Promise<void>;
  readonly sleep?: (ms: number) => Promise<void>;
}

/**
 * Send one report: one try, and at most one retry after 5 s. Resolves true
 * when the app took it. Never throws; every failure is logged with the key
 * and the reason.
 */
export async function sendReport(body: ReportBody, deps: ReporterDeps, logSession?: string): Promise<boolean> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let last = '';
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const a = await deps.post(body as unknown as Record<string, unknown>);
      if (a['ok'] === true) return true;
      last = typeof a['error'] === 'string' ? a['error'] : `the app answered without ok: ${JSON.stringify(a).slice(0, 200)}`;
    } catch (e) {
      last = e instanceof Error ? e.message : String(e);
    }
    const line = `copilot report (${body.kind} ${body.sessionKey}): attempt ${attempt} of 2 failed -- ${last}${attempt === 1 ? '; retrying once in 5 s' : '; not retried again'}`;
    deps.error(line);
    if (logSession !== undefined && deps.sessionLog !== undefined) await deps.sessionLog(logSession, line).catch(() => undefined);
    if (attempt === 1) await sleep(REPORT_RETRY_MS);
  }
  return false;
}
