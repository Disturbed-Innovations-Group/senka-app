/**
 * The scorecard's two additions of 2026-09-26: cached tokens kept apart, and
 * an alarm when the supervisor passes nothing.
 *
 * The real file on that day held five review verdicts, all FIX -- one of them
 * rejecting a plan the owner asked for because it contained no code.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { summarise, REVIEW_ALARM_MIN, REVIEW_ALARM_WINDOW } from './scorecard.ts';

const verdict = (v: string, reviewer?: string) =>
  JSON.stringify({ kind: 'verdict', at: 'x', session: 's', provider: 'claude', verdict: v, ...(reviewer ? { reviewer } : {}) });

test('five FIX verdicts in a row raise the alarm, naming the reviewers', () => {
  const lines = [verdict('FIX', 'gpt/gpt-6-astra'), verdict('FIX', 'gemini'), verdict('FIX'), verdict('FIX'), verdict('FIX')];
  const c = summarise(lines);
  assert.match(c.reviewAlarm ?? '', /not passed any of the last 5 reviews/);
  assert.match(c.reviewAlarm ?? '', /gpt\/gpt-6-astra, gemini/);
});

test('control: fewer than the minimum, or one PASS in the window, stays quiet', () => {
  assert.equal(summarise(Array(REVIEW_ALARM_MIN - 1).fill(verdict('FIX'))).reviewAlarm, null);
  assert.equal(summarise([verdict('PASS'), ...Array(REVIEW_ALARM_WINDOW - 1).fill(verdict('FIX'))]).reviewAlarm, null);
});

test('a PASS older than the window no longer protects', () => {
  const c = summarise([verdict('PASS'), ...Array(REVIEW_ALARM_WINDOW).fill(verdict('FIX'))]);
  assert.notEqual(c.reviewAlarm, null);
});

test('per reviewer: one that never passes is named, one that does is not', () => {
  const lines = [
    ...Array(5).fill(verdict('FIX', 'gemini')),
    verdict('PASS', 'claude/fable'),
    ...Array(5).fill(verdict('FIX', 'claude/fable')),
  ];
  const c = summarise(lines);
  assert.match(c.reviewAlarms['gemini'] ?? '', /not passed any/);
  assert.equal(c.reviewAlarms['claude/fable'], undefined, 'its PASS is inside its own window');
});

test('verification verdicts do not count as reviews', () => {
  assert.equal(summarise(Array(REVIEW_ALARM_WINDOW).fill(verdict('VERIFY FAILED'))).reviewAlarm, null);
});

test('cached tokens are summed apart from input tokens', () => {
  const turn = (i: number, c?: number) =>
    JSON.stringify({ kind: 'turn', at: 'x', session: 's', provider: 'claude', status: 'done', inputTokens: i, ...(c !== undefined ? { cachedTokens: c } : {}), fixRound: 0 });
  const c = summarise([turn(1000, 900), turn(500), turn(200, 150)]);
  assert.equal(c.providers[0]?.inputTokens, 1700);
  assert.equal(c.providers[0]?.cachedTokens, 1050);
});
