import { test } from 'node:test';
import assert from 'node:assert/strict';
import { summarise, type ScoreRow } from './scorecard.ts';

test('the effort arms table measures first-attempt proof success per session, retaining repair costs', () => {
  // docs/PLAN-effort.md, Faza 3: proof pass on the first attempt is a
  // session metric; a successful fix must not erase the initial failure.
  const turn = (session: string, status: string, proof: string, outputTokens: number, fixRound: number): ScoreRow => ({
    kind: 'turn',
    at: '2026-10-13T12:00:00Z',
    session,
    provider: 'claude',
    klass: 'hard',
    effort: 'medium',
    effortStage: 'plan',
    abArm: 'opus-medium',
    status,
    proof,
    inputTokens: outputTokens * 10,
    outputTokens,
    fixRound,
  });
  const rows = [
    turn('needed-repair', 'failed', 'fail', 100, 0),
    turn('needed-repair', 'done', 'pass', 50, 1),
    turn('passed-first-time', 'done', 'pass', 200, 0),
  ];

  const card = summarise(rows.map((row) => JSON.stringify(row)));
  assert.equal(card.arms.length, 1);
  const arm = card.arms[0]!;
  assert.equal(arm.sessions, 2);
  assert.equal(arm.turns, 3);
  assert.equal(arm.doneSessions, 2, 'both sessions eventually finished');
  assert.equal(arm.fixRounds, 1);
  assert.equal(arm.inputP50, 1500, 'the repaired session includes both attempts');
  assert.equal(arm.outputP50, 150, 'repair tokens remain charged to the arm');
  assert.equal(arm.proofFail, 1);
  assert.equal(arm.proofPass, 1, 'only passed-first-time passed proof on its first attempt; the repair is not another first-attempt success');
});
