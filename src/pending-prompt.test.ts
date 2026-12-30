// What a waiting session asks, read for its rail row (docs/PLAN-odgovor-iz-reda.md).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pendingPromptOf, questionSummary } from './session-state.ts';
import { Store, stopStillOpen, waitingApproval, type Record_ } from './state.ts';

test('the approval that still waits: the newest one of a blocked turn, until it is granted or a new message begins another turn', () => {
  const turn = [
    { t: 'user', at: 'u1', text: 'go' },
    { t: 'outcome', at: 'o1', provider: 'x', status: 'blocked', report: '' },
    { t: 'approval', at: 'p1', fingerprint: 'fp', reason: 'r', granted: false },
  ] as unknown as Record_[];
  const plus = (...more: object[]) => [...turn, ...more] as unknown as Record_[];
  assert.deepEqual(waitingApproval(turn), { fingerprint: 'fp', reason: 'r' });
  assert.equal(waitingApproval(plus({ t: 'approval', at: 'p2', fingerprint: 'fp', reason: 'r', granted: true })), undefined, 'granted once, it waits no more');
  assert.deepEqual(waitingApproval(plus({ t: 'approval', at: 'p2', fingerprint: 'fp2', reason: 'other', granted: false })), { fingerprint: 'fp2', reason: 'other' }, 'replaced: the old one is not the waiting one');
  assert.equal(waitingApproval(plus({ t: 'user', at: 'u2', text: 'nešto drugo' })), undefined, 'answered by a new message');
  assert.equal(waitingApproval(turn.slice(0, 2)), undefined, 'blocked with nothing to approve');
  assert.equal(waitingApproval([turn[0]!, { t: 'outcome', at: 'o1', provider: 'x', status: 'done', report: '' }, turn[2]!] as unknown as Record_[]), undefined, 'a turn that was not blocked');
  assert.equal(waitingApproval([]), undefined);
});

test('the question is read from every form a report asks in', () => {
  assert.equal(questionSummary('Uvod.\n\n<!-- senka:form {"questions":[{"text":"Koji layout?","options":["A","B"]}]} -->'), 'Koji layout?');
  assert.equal(questionSummary('<!-- senka:ask -->\n**Question:** Da obrišem 12 fajlova?\n- da\n- ne'), 'Da obrišem 12 fajlova?');
  assert.equal(questionSummary('Gotovo je.\nKoji TTL biramo?\n📍 GDE SI: x'), 'Koji TTL biramo?');
  assert.equal(questionSummary('Plan je ispod.'), 'Plan je ispod.');
  assert.equal(questionSummary('x'.repeat(500)).length, 240);
});

test('a prompt only for question, plan and approval stops', () => {
  const last = { status: 'done', report: 'Koji?', at: 'A1' };
  assert.deepEqual(pendingPromptOf({ state: 'question' }, last), { stopId: 'A1', kind: 'question', summary: 'Koji?', report: 'Koji?' });
  assert.equal(pendingPromptOf({ state: 'done' }, { ...last, planWaits: true })?.kind, 'plan');
  const approval = { fingerprint: 'fp', reason: 'git worktree prune' };
  assert.deepEqual(pendingPromptOf({ state: 'attention', why: 'approval' }, { status: 'blocked', report: '', at: 'A2' }, approval),
    { stopId: 'fp', kind: 'approval', summary: 'git worktree prune', approval });
  assert.equal(pendingPromptOf({ state: 'attention', why: 'approval' }, { status: 'blocked', report: '', at: 'A2' }), undefined, 'no record, no inline approve');
  assert.equal(pendingPromptOf({ state: 'attention', why: 'review' }, last), undefined, 'a review opens the session');
  assert.equal(pendingPromptOf({ state: 'attention', why: 'failed' }, last), undefined);
  assert.equal(pendingPromptOf({ state: 'done' }, last), undefined);
  assert.equal(pendingPromptOf({ state: 'question' }, { status: 'done', report: 'Koji?' }), undefined, 'an outcome without its time has no stop id');
});

test('a stop is open until a user record follows it', () => {
  const recs = [
    { t: 'user', at: 'u1', text: 'go' },
    { t: 'outcome', at: 'o1', provider: 'x', status: 'blocked', report: '' },
    { t: 'approval', at: 'p1', fingerprint: 'fp', reason: 'r', granted: false },
  ] as unknown as Record_[];
  assert.equal(stopStillOpen(recs, 'o1'), true);
  assert.equal(stopStillOpen(recs, 'fp'), true);
  assert.equal(stopStillOpen(recs, 'nope'), false);
  assert.equal(stopStillOpen([...recs, { t: 'user', at: 'u2', text: 'ok' } as unknown as Record_], 'fp'), false);
});

test('Store.list carries the ungranted approval of a blocked turn, and drops it once granted', async () => {
  const root = await mkdtemp(join(tmpdir(), 'senka-pending-'));
  try {
    await mkdir(join(root, 'sessions'), { recursive: true });
    const head = { t: 'session', id: 'a', at: '2026-11-28T09:00:00.000Z', title: 'a', workDir: root };
    const base = [
      head,
      { t: 'user', at: '2026-11-28T10:00:01.000Z', text: 'hi' },
      { t: 'outcome', at: '2026-11-28T10:00:02.000Z', provider: 'x', status: 'blocked', report: 'needs approval' },
      { t: 'approval', at: '2026-11-28T10:00:03.000Z', fingerprint: 'fp', reason: 'git worktree prune', granted: false },
    ];
    const write = (recs: unknown[]) => writeFile(join(root, 'sessions', 'a.jsonl'), recs.map((r) => JSON.stringify(r)).join('\n') + '\n');
    await write(base);
    let row = (await new Store(root).list()).find((r) => r.id === 'a');
    assert.deepEqual(row?.pendingApproval, { fingerprint: 'fp', reason: 'git worktree prune' });
    assert.equal(row?.lastOutcome?.at, '2026-11-28T10:00:02.000Z');
    await write([...base, { t: 'approval', at: '2026-11-28T10:00:04.000Z', fingerprint: 'fp', reason: 'git worktree prune', granted: true }]);
    row = (await new Store(root).list()).find((r) => r.id === 'a');
    assert.equal(row?.pendingApproval, undefined);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
