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

test('a provider whose finished turns carry no token count is named: its reader is blind, the work was not free', () => {
  const turn = (provider: string, tokens: number | null, status = 'done') =>
    JSON.stringify({ kind: 'turn', at: '2026-12-22T10:00:00.000Z', session: `s-${provider}`, provider, status, fixRound: 0, ...(tokens !== null ? { inputTokens: tokens, outputTokens: tokens > 0 ? 1 : 0, cachedTokens: 0 } : {}) });
  const card = summarise([
    // Written as 0 + 0 before 2026-12-22, as absent since: both are "no count".
    turn('kimi', 0), turn('kimi', null), turn('kimi', 0),
    turn('claude', 500), turn('claude', 500), turn('claude', null),
    // Two finished turns are too few to say anything; a stopped turn may have run no model step.
    turn('gemini', null), turn('gemini', null), turn('gemini', null, 'stopped'),
  ]);
  assert.equal(card.usageAlarms.length, 1);
  assert.match(card.usageAlarms[0]!, /^kimi: 3 of its last 3 finished turns recorded no token count/);
  assert.equal(card.providers.find((p) => p.provider === 'kimi')?.noUsage, 3);
  assert.equal(card.providers.find((p) => p.provider === 'claude')?.noUsage, 1);
});
