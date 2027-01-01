import { test } from 'node:test';
import assert from 'node:assert/strict';
import { approveFindings, auditSessions, morningReport, auditWindow, nightlyReport, sessionsInAuditWindow, type AuditSession } from './self-audit.ts';

test('nightly audit reports failure, missing proof and waiting decision, but not checked completion', () => {
  const findings = auditSessions([
    { id: 'failed', title: 'Čuvanje', records: [{ t: 'user', at: '2026-11-24T03:01:00Z', text: 'sačuvaj izveštaj' }, { t: 'outcome', at: '2026-11-24T03:02:00Z', status: 'failed', report: 'disk nije dostupan' }] },
    { id: 'unconfirmed', title: 'Provera', records: [{ t: 'outcome', at: '2026-11-24T03:02:00Z', status: 'done', report: 'gotovo' }] },
    { id: 'waiting', title: 'Izbor', records: [{ t: 'outcome', at: '2026-11-24T03:02:00Z', status: 'question', report: 'koju varijantu biraš?' }] },
    { id: 'checked', title: 'Završeno', records: [{ t: 'outcome', at: '2026-11-24T03:02:00Z', status: 'done', report: 'gotovo', proof: 'pass' }] },
  ]);
  assert.deepEqual(findings.map((f) => f.kind), ['failed', 'unconfirmed', 'waiting']);
  assert.deepEqual(approveFindings(findings, [findings[0]!.key, findings[0]!.key, 'stale']), [{ key: findings[0]!.key, task: `${findings[0]!.proposal}\n\nProof of success: ${findings[0]!.success}` }]);
  assert.match(morningReport([{ id: 'failed', title: 'Čuvanje', records: [{ t: 'outcome', at: '2026-11-24T03:02:00Z', status: 'failed', report: 'disk nije dostupan' }] }]), /Tried: /);
});

test('audit ties a result to its delivered request in record order', () => {
  const at = '2026-11-24T01:30:00Z';
  const queued = '2026-11-24T01:31:00Z';
  const dropped = '2026-11-24T01:32:00Z';
  const records: AuditSession['records'] = [
    { t: 'user', at, text: 'internal brief', shown: 'Objavljeni zahtev' },
    { t: 'user', at, text: 'dopuna tokom rada', midTurn: true },
    { t: 'user', at: queued, text: 'zahtev iz reda', midTurn: true },
    { t: 'user', at: dropped, text: 'odbačeni zahtev', midTurn: true },
    { t: 'outcome', at, status: 'failed', report: 'zastoj' },
    { t: 'flush', at, ats: [queued] },
    { t: 'user', at, text: 'noviji nezavršeni zahtev' },
    { t: 'outcome', at, status: 'auto-commit-skipped', report: 'tehnička napomena' },
    { t: 'dropped', at, ats: [dropped] },
  ];
  const session = (rows: AuditSession['records']): AuditSession => ({ id: 'session', title: 'Naslov', records: rows });
  const [finding] = auditSessions([session(records)]);
  assert.equal(finding?.attempted, 'Objavljeni zahtev dopuna tokom rada');
  assert.equal(finding?.key, `session:${at}`);

  const flushed = [...records, { t: 'flush', at, ats: [queued] }, { t: 'outcome', at, status: 'question', report: 'koji izbor?' }] as const;
  assert.equal(auditSessions([session(flushed)])[0]?.attempted, 'zahtev iz reda');
  const finished = [...flushed, { t: 'outcome', at, status: 'done', report: 'provereno', proof: 'pass' }] as const;
  assert.deepEqual(auditSessions([session(finished)]), []);
});

test('the five highest-priority findings are stable and reflect the completed day', () => {
  const now = new Date('2026-12-05T08:00:00+01:00');
  const from = '2026-12-04T02:00:00.000Z';
  const second = '2026-12-04T03:00:00Z';
  const last = '2026-12-05T01:59:59.999Z';
  const to = '2026-12-05T02:00:00.000Z';
  const make = (title: string, at: string, status: string, openSteps?: string[]): AuditSession => ({
    id: title, title, records: [{ t: 'outcome', at, status, report: 'ishod', ...(openSteps ? { openSteps } : {}) }],
  });
  const first: AuditSession = {
    id: 'earlier', title: 'Naslov', records: [
      { t: 'user', at: '2026-12-04T01:59:59.999Z', text: 'Zahtev pre početka prozora' },
      { t: 'outcome', at: from, status: 'blocked', report: 'zastoj na početku prozora' },
      { t: 'outcome', at: to, status: 'done', report: 'završeno u sledećem prozoru', proof: 'pass' },
    ],
  };
  const sessions = [
    make('Neproveren1', second, 'done'),
    make('Neproveren2', last, 'done'),
    make('Otvoreni koraci', second, 'done', ['korak']),
    make('Čeka odgovor', last, 'question'),
    make('Zastoj B', last, 'failed'),
    make('Zastoj A', last, 'failed'),
    make('Van prozora', to, 'failed'),
    first,
  ];
  const report = nightlyReport(sessions, now);
  assert.equal(report, nightlyReport([...sessions].reverse(), now));
  assert.deepEqual(report.split('\n').map(line => line.match(/^- \*\*(.*?)\*\* — /)?.[1]), [
    'Zastoj A', 'Zastoj B', 'Naslov', 'Čeka odgovor', 'Otvoreni koraci',
  ]);
  assert.equal(nightlyReport([...sessions, first, first], now), report);
  assert.doesNotMatch(report, /Zahtev pre početka prozora|Tried:|Suggestion:/);
});

test('03:00 Belgrade report includes after-midnight work and excludes activity outside yesterday-to-today', () => {
  // 03:00 in Belgrade in winter is 02:00 UTC; Intl supplies the zone's real offset.
  const now = new Date('2026-11-24T02:00:00.000Z');
  const window = auditWindow(now);
  assert.equal(window.from.toISOString(), '2026-11-23T02:00:00.000Z');
  assert.equal(window.to.toISOString(), now.toISOString());
  const sessions = [
    { id: 'before', title: 'Pre', records: [{ t: 'outcome' as const, at: '2026-11-23T01:59:59.000Z', status: 'failed', report: 'pre prozora' }] },
    { id: 'night', title: 'Posle ponoći', records: [{ t: 'user' as const, at: '2026-11-24T00:30:00.000Z', text: 'sačuvaj' }, { t: 'outcome' as const, at: '2026-11-24T00:31:00.000Z', status: 'failed', report: 'posle ponoći' }] },
    { id: 'after', title: 'Posle', records: [{ t: 'outcome' as const, at: '2026-11-24T02:00:00.000Z', status: 'failed', report: 'novi dan' }] },
  ];
  assert.deepEqual(sessionsInAuditWindow(sessions, now).map((s) => s.id), ['night']);
  assert.match(nightlyReport(sessions, now), /posle ponoći/);
});
