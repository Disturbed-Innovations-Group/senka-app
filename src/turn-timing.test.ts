import { test } from 'node:test';
import assert from 'node:assert/strict';
import { turnTiming } from './turn-timing.ts';
import type { Record_ } from './state.ts';

const T0 = Date.parse('2026-10-23T10:00:00.000Z');
const at = (s: number): string => new Date(T0 + s * 1000).toISOString();
const tool = (s: number, id: string, name: string, input: unknown = {}): Record_ =>
  ({ t: 'tool', at: at(s), provider: 'p', name, input, callId: id }) as Record_;
const result = (s: number, id: string): Record_ => ({ t: 'result', at: at(s), ok: true, detail: '', callId: id }) as Record_;

test('a turn splits into proof, tests, waiting, tools and the model as the rest', () => {
  const recs: Record_[] = [
    { t: 'user', at: at(0), text: 'go' } as Record_,
    tool(10, 'a', 'read'), result(12, 'a'),
    tool(20, 'b', 'bash', { command: 'cd x && npm run typecheck' }), result(80, 'b'),
    tool(90, 'c', 'bg_wait'), result(150, 'c'),
    tool(160, 'd', 'bash', { command: 'git status' }), result(161, 'd'),
    tool(200, 'e', 'done'), result(500, 'e'),
  ];
  const t = turnTiming(recs, T0, T0 + 600_000);
  assert.deepEqual(t, { wallMs: 600_000, modelMs: 177_000, proofMs: 300_000, testsMs: 60_000, waitMs: 60_000, toolsMs: 3_000 });
});

test('parallel calls never push the model share below zero, and an earlier turn is not counted', () => {
  const recs: Record_[] = [
    tool(-50, 'old', 'bash', { command: 'npm test' }), result(-1, 'old'),
    tool(0, 'a', 'grep'), tool(0, 'b', 'grep'), result(10, 'a'), result(10, 'b'),
    tool(5, 'lost', 'read'),
  ];
  const t = turnTiming(recs, T0, T0 + 10_000);
  assert.equal(t.modelMs, 0);
  assert.equal(t.toolsMs, 10_000);
  assert.equal(t.testsMs, 0);
});
