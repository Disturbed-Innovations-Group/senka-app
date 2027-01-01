/**
 * Read-only core for the nightly review. It never starts work: an owner action
 * must separately select a finding before it may become a subtask.
 */
import { isTurnNote } from './session-state.ts';

type AuditOutcome = { readonly t: 'outcome'; readonly at: string; readonly status: string; readonly report: string; readonly proof?: string; readonly openSteps?: readonly string[] };
export type AuditRecord =
  | { readonly t: 'user'; readonly at: string; readonly text: string; readonly shown?: string; readonly midTurn?: true }
  | { readonly t: 'flush' | 'dropped'; readonly at: string; readonly ats: readonly string[] }
  | AuditOutcome;

export interface AuditSession {
  readonly id: string;
  readonly title: string;
  readonly records: readonly AuditRecord[];
}

export type AuditFindingKind = 'failed' | 'unconfirmed' | 'waiting';

export interface AuditFinding {
  readonly key: string;
  readonly kind: AuditFindingKind;
  readonly sessionId: string;
  readonly title: string;
  readonly at: string;
  readonly attempted: string;
  readonly happened: string;
  readonly proposal: string;
  readonly success: string;
}

export interface ApprovedFinding {
  readonly key: string;
  readonly task: string;
}

export const SELF_AUDIT_TIME_ZONE = 'Europe/Belgrade';

export interface AuditWindow {
  readonly from: Date;
  readonly to: Date;
}

function zonedParts(at: Date, timeZone: string): Record<string, number> {
  return Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(at).filter((part) => part.type !== 'literal').map((part) => [part.type, Number(part.value)]));
}

/** Converts a wall-clock time in a named zone without baking in its UTC offset. */
function atZone(parts: Record<string, number>, timeZone: string): Date {
  const target = Date.UTC(parts.year!, parts.month! - 1, parts.day!, parts.hour!, parts.minute!, parts.second ?? 0);
  let instant = target;
  for (let i = 0; i < 2; i++) {
    const actual = zonedParts(new Date(instant), timeZone);
    instant = target - (Date.UTC(actual.year!, actual.month! - 1, actual.day!, actual.hour!, actual.minute!, actual.second ?? 0) - instant);
  }
  return new Date(instant);
}

/** Yesterday 03:00 inclusive through today 03:00 exclusive, in the owner's zone. */
export function auditWindow(now: Date, timeZone = SELF_AUDIT_TIME_ZONE): AuditWindow {
  const local = zonedParts(now, timeZone);
  const todayAtThree = atZone({ ...local, hour: 3, minute: 0, second: 0 }, timeZone);
  const yesterdayCalendar = new Date(Date.UTC(local.year!, local.month! - 1, local.day!) - 24 * 3_600_000);
  const from = atZone({
    year: yesterdayCalendar.getUTCFullYear(),
    month: yesterdayCalendar.getUTCMonth() + 1,
    day: yesterdayCalendar.getUTCDate(),
    hour: 3,
    minute: 0,
    second: 0,
  }, timeZone);
  return { from, to: todayAtThree };
}

/** Keeps only activity in the completed local-day window, including work after midnight. */
export function sessionsInAuditWindow(sessions: readonly AuditSession[], now: Date, timeZone = SELF_AUDIT_TIME_ZONE): AuditSession[] {
  const { from, to } = auditWindow(now, timeZone);
  return sessions.flatMap((session) => {
    const records = session.records.filter((record) => {
      const at = Date.parse(record.at);
      return Number.isFinite(at) && at >= from.getTime() && at < to.getTime();
    });
    return records.length === 0 ? [] : [{ ...session, records }];
  });
}

/** The morning view always reads the same completed day, never a fixed UTC offset. */
export function nightlyReport(sessions: readonly AuditSession[], now: Date, timeZone = SELF_AUDIT_TIME_ZONE): string {
  const findings = prioritizedFindings(sessions, auditWindow(now, timeZone));
  if (findings.length === 0) return CLEAR_REVIEW;
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const f of findings) {
    if (seen.has(f.sessionId)) continue;
    seen.add(f.sessionId);
    const title = short(f.title) || 'Untitled session';
    const reason = f.kind === 'failed' ? 'Work stopped' : f.kind === 'waiting' ? 'Decision or next step pending' : 'Proof missing';
    const detail = f.kind === 'unconfirmed' ? '' : f.happened.split(/[.!?]\s/, 1)[0]!.slice(0, 100);
    lines.push(`- **${title}** — ${reason}${detail ? ': ' + detail : ''}`);
    if (lines.length === 5) break;
  }
  return lines.join('\n');
}

/** Accepts only keys that still exist in this report, once each. */
export function approveFindings(findings: readonly AuditFinding[], keys: readonly string[]): ApprovedFinding[] {
  const byKey = new Map(findings.map((finding) => [finding.key, finding] as const));
  const seen = new Set<string>();
  return keys.flatMap((key) => {
    if (seen.has(key)) return [];
    seen.add(key);
    const finding = byKey.get(key);
    return finding === undefined ? [] : [{ key, task: `${finding.proposal}\n\nProof of success: ${finding.success}` }];
  });
}

function short(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, 280);
}

/** Track requests in log order: an early inbox message can belong to a later flush. */
function latestCompleted(records: readonly AuditRecord[], before: number | undefined): { outcome: AuditOutcome; request: string } | undefined {
  const flushed = new Set<string>();
  const dropped = new Set<string>();
  const inbox = new Map<string, string[]>();
  for (const r of records) {
    if (r.t === 'flush') for (const at of r.ats) flushed.add(at);
    if (r.t === 'dropped') for (const at of r.ats) dropped.add(at);
    if (r.t === 'user' && r.midTurn === true) {
      const messages = inbox.get(r.at) ?? [];
      messages.push(r.shown ?? r.text);
      inbox.set(r.at, messages);
    }
  }
  let request: string[] = [];
  let latest: { outcome: AuditOutcome; request: string } | undefined;
  for (const r of records) {
    if (r.t === 'user') {
      if (r.midTurn !== true) request = [r.shown ?? r.text];
      else if (request.length > 0 && !flushed.has(r.at) && !dropped.has(r.at)) request.push(r.shown ?? r.text);
    } else if (r.t === 'flush') {
      request = r.ats.flatMap((at) => dropped.has(at) ? [] : inbox.get(at) ?? []);
    } else if (r.t === 'outcome' && !isTurnNote(r.status)) {
      if (before === undefined || Date.parse(r.at) < before) latest = { outcome: r, request: short(request.join(' ')) };
      request = [];
    }
  }
  return latest;
}

/** Finds explicit, still-open problems at the end of the selected day. */
export function auditSessions(sessions: readonly AuditSession[], window?: AuditWindow): AuditFinding[] {
  const findings: AuditFinding[] = [];
  for (const session of sessions) {
    const completed = latestCompleted(session.records, window?.to.getTime());
    if (completed === undefined) continue;
    const { outcome, request } = completed;
    if (window !== undefined && Date.parse(outcome.at) < window.from.getTime()) continue;
    const details = { key: `${session.id}:${outcome.at}`, sessionId: session.id, title: session.title, at: outcome.at, attempted: request || short(session.title) };

    if (outcome.status === 'failed' || outcome.status === 'blocked') {
      findings.push({ ...details, kind: 'failed', happened: short(outcome.report), proposal: 'Find what caused the failure and repeat only the safe step, with a clear check.', success: 'The repeated check passes or clearly names the obstacle.' });
    } else if (outcome.status === 'question' || outcome.status === 'review' || (outcome.openSteps?.length ?? 0) > 0) {
      findings.push({ ...details, kind: 'waiting', happened: short(outcome.report), proposal: 'Name the missing decision or next step, without starting work ahead of it.', success: 'The session has a recorded decision, or its next step is closed and checked.' });
    } else if (outcome.status === 'done' && outcome.proof === undefined) {
      findings.push({ ...details, kind: 'unconfirmed', happened: 'The work was reported as finished, but no proof was recorded.', proposal: 'Check the result before reporting it finished.', success: 'The outcome carries clear proof that the result is there.' });
    }
  }
  return findings;
}

const CLEAR_REVIEW = 'The review is done: no confirmed blockers or unverified completions.';

function prioritizedFindings(sessions: readonly AuditSession[], window?: AuditWindow): AuditFinding[] {
  const findings = auditSessions(sessions, window);
  const priority: Record<AuditFindingKind, number> = { failed: 0, waiting: 1, unconfirmed: 2 };
  findings.sort((a, b) => priority[a.kind] - priority[b.kind] || Date.parse(b.at) - Date.parse(a.at) || a.key.localeCompare(b.key));
  return findings;
}

/** Short owner-facing text, capped at five actionable proposals. */
export function morningReport(sessions: readonly AuditSession[], window?: AuditWindow): string {
  const findings = prioritizedFindings(sessions, window);
  if (findings.length === 0) return CLEAR_REVIEW;
  return findings.slice(0, 5).map((f, i) => `${i + 1}. Tried: ${f.attempted}. What happened: ${f.happened}. Suggestion: ${f.proposal} Success: ${f.success}`).join('\n');
}
