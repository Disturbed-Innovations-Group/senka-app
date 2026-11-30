/**
 * Read-only core for the nightly review. It never starts work: an owner action
 * must separately select a finding before it may become a subtask.
 */
export type AuditRecord =
  | { readonly t: 'user'; readonly at: string; readonly text: string }
  | { readonly t: 'outcome'; readonly at: string; readonly status: string; readonly report: string; readonly proof?: string; readonly openSteps?: readonly string[] };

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
  return morningReport(sessionsInAuditWindow(sessions, now, timeZone));
}

/** Accepts only keys that still exist in this report, once each. */
export function approveFindings(findings: readonly AuditFinding[], keys: readonly string[]): ApprovedFinding[] {
  const byKey = new Map(findings.map((finding) => [finding.key, finding] as const));
  const seen = new Set<string>();
  return keys.flatMap((key) => {
    if (seen.has(key)) return [];
    seen.add(key);
    const finding = byKey.get(key);
    return finding === undefined ? [] : [{ key, task: `${finding.proposal}\n\nDokaz uspeha: ${finding.success}` }];
  });
}

function short(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, 280);
}

function latest<T>(items: readonly T[]): T | undefined {
  return items.at(-1);
}

/** Finds explicit, still-open problems; checked completions stay out of the report. */
export function auditSessions(sessions: readonly AuditSession[]): AuditFinding[] {
  const findings: AuditFinding[] = [];
  for (const session of sessions) {
    const outcomes = session.records.filter((r): r is Extract<AuditRecord, { t: 'outcome' }> => r.t === 'outcome');
    const outcome = latest(outcomes);
    if (outcome === undefined) continue;
    const request = latest(session.records.filter((r): r is Extract<AuditRecord, { t: 'user' }> => r.t === 'user'));
    const attempted = short(request?.text ?? session.title);

    if (outcome.status === 'failed' || outcome.status === 'blocked') {
      findings.push({ key: `${session.id}:${outcome.at}`, kind: 'failed', sessionId: session.id, title: session.title, attempted, happened: short(outcome.report), proposal: 'Razdvojiti uzrok neuspeha i ponoviti samo bezbedan korak sa jasnom proverom.', success: 'Ponovljena provera prolazi ili jasno javlja prepreku.' });
    } else if (outcome.status === 'done' && outcome.proof === undefined) {
      findings.push({ key: `${session.id}:${outcome.at}`, kind: 'unconfirmed', sessionId: session.id, title: session.title, attempted, happened: 'Rad je prijavljen kao završen, ali dokaz provere nije zabeležen.', proposal: 'Dodati proveru rezultata pre prijave završetka.', success: 'Ishod sadrži jasan dokaz da je rezultat provereno dostupan.' });
    } else if (outcome.status === 'question' || outcome.status === 'review' || (outcome.openSteps?.length ?? 0) > 0) {
      findings.push({ key: `${session.id}:${outcome.at}`, kind: 'waiting', sessionId: session.id, title: session.title, attempted, happened: short(outcome.report), proposal: 'Jasno označiti odluku ili sledeći korak koji nedostaje, bez pokretanja rada unapred.', success: 'Sesija ima zabeleženu odluku ili provereno zatvoren sledeći korak.' });
    }
  }
  return findings;
}

/** Short owner-facing text, capped at five actionable proposals. */
export function morningReport(sessions: readonly AuditSession[]): string {
  const findings = auditSessions(sessions);
  if (findings.length === 0) return 'Pregled je završen: nema potvrđenih zastoja niti neproverenih završetaka.';
  return findings.slice(0, 5).map((f, i) => `${i + 1}. Pokušano je: ${f.attempted}. Desilo se: ${f.happened}. Predlažem: ${f.proposal} Uspeh: ${f.success}`).join('\n');
}
