import { test } from 'node:test';
import assert from 'node:assert/strict';
import { approveFindings, auditSessions, morningReport, auditWindow, nightlyReport, sessionsInAuditWindow } from './self-audit.ts';

test('nightly audit reports failure, missing proof and waiting decision, but not checked completion', () => {
  const findings = auditSessions([
    { id: 'failed', title: 'Čuvanje', records: [{ t: 'user', at: '2026-11-24T03:01:00Z', text: 'sačuvaj izveštaj' }, { t: 'outcome', at: '2026-11-24T03:02:00Z', status: 'failed', report: 'disk nije dostupan' }] },
    { id: 'unconfirmed', title: 'Provera', records: [{ t: 'outcome', at: '2026-11-24T03:02:00Z', status: 'done', report: 'gotovo' }] },
    { id: 'waiting', title: 'Izbor', records: [{ t: 'outcome', at: '2026-11-24T03:02:00Z', status: 'question', report: 'koju varijantu biraš?' }] },
    { id: 'checked', title: 'Završeno', records: [{ t: 'outcome', at: '2026-11-24T03:02:00Z', status: 'done', report: 'gotovo', proof: 'pass' }] },
  ]);
  assert.deepEqual(findings.map((f) => f.kind), ['failed', 'unconfirmed', 'waiting']);
  assert.deepEqual(approveFindings(findings, [findings[0]!.key, findings[0]!.key, 'stale']), [{ key: findings[0]!.key, task: `${findings[0]!.proposal}\n\nDokaz uspeha: ${findings[0]!.success}` }]);
  assert.match(morningReport([{ id: 'failed', title: 'Čuvanje', records: [{ t: 'outcome', at: '2026-11-24T03:02:00Z', status: 'failed', report: 'disk nije dostupan' }] }]), /Pokušano je/);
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
