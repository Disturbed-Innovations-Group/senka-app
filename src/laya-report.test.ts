import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseLog, summarize, gateSentence, render, GATE } from './laya-report.ts';
import type { ShadowRecord } from './laya-shadow.ts';

const rec = (over: Partial<ShadowRecord>): ShadowRecord => ({
  ts: '2026-09-24T00:00:00.000Z',
  schema: 'klass-v1:light>standard>hard',
  sessionId: 's',
  source: 'auto',
  textLen: 10,
  textHash: 'abcdef012345',
  keywordKlass: 'standard',
  provider: 'gemini',
  latencyMs: 800,
  layaKlass: 'standard',
  layaP: { light: 0.2, standard: 0.6, hard: 0.2 },
  layaConfidence: 0.2,
  checkpoint: 'english',
  ...over,
});

/** A failure record: the same base, with no Laya answer at all. */
const fail = (error: string, extra: Partial<ShadowRecord> = {}): ShadowRecord => {
  const { layaKlass: _k, layaP: _p, layaConfidence: _c, checkpoint: _m, ...base } = rec(extra);
  return { ...base, error };
};

test('failures, including throttled ones, are counted -- never averaged in as answers', () => {
  const s = summarize([
    rec({}),
    fail('unavailable: ECONNREFUSED', { suppressed: 4 }),
    fail('timeout after 3000 ms'),
  ]);
  assert.equal(s.answered, 1);
  assert.equal(s.errors, 2);
  assert.equal(s.suppressed, 4);
  assert.deepEqual(s.errorKinds, { unavailable: 1, timeout: 1 });
  assert.equal(s.layaVsKeyword.n, 1, 'only answered records are compared');
});

test('the confusion matrix is keyword rows by Laya columns', () => {
  const s = summarize([rec({ keywordKlass: 'hard', layaKlass: 'standard' }), rec({ keywordKlass: 'hard', layaKlass: 'hard' })]);
  assert.equal(s.confusion.hard.standard, 1);
  assert.equal(s.confusion.hard.hard, 1);
  assert.equal(s.layaVsKeyword.agree, 1);
});

test('only explicit turns on a known provider count as labels', () => {
  const s = summarize([
    rec({ source: 'explicit', provider: 'claude', layaKlass: 'hard', keywordKlass: 'standard' }),
    rec({ source: 'explicit', provider: 'alpha' }),
    rec({ source: 'auto', provider: 'claude', layaKlass: 'hard' }),
  ]);
  assert.deepEqual(s.labelled, { n: 1, layaAgree: 1, keywordAgree: 0 });
});

test('the gate says NOT YET below the labelled minimum, and why', () => {
  const s = summarize([rec({ source: 'explicit', provider: 'claude', layaKlass: 'hard' })]);
  assert.match(gateSentence(s), /^ENFORCE NOT YET JUSTIFIED: only 1 of 50 labelled/);
});

test('the gate opens only when Laya beats the keywords on enough labelled turns', () => {
  const winning = Array.from({ length: GATE.minLabelled }, (_, i) =>
    rec({ source: 'explicit', provider: 'claude', layaKlass: 'hard', keywordKlass: i < 25 ? 'hard' : 'standard' }),
  );
  assert.match(gateSentence(summarize(winning)), /^ENFORCE JUSTIFIED/);

  const tied = winning.map((r) => ({ ...r, keywordKlass: 'hard' as const }));
  assert.match(gateSentence(summarize(tied)), /NOT YET.*needs \+10 points/);
});

test('a log that is mostly failures does not open the gate', () => {
  const good = Array.from({ length: 60 }, () => rec({ source: 'explicit', provider: 'claude', layaKlass: 'hard', keywordKlass: 'light' }));
  const bad = fail('unavailable: ECONNREFUSED', { suppressed: 20 });
  assert.match(gateSentence(summarize([...good, bad])), /failed \(limit 5%\)/);
});

test('mixed question schemas are called out, because answers depend on option order', () => {
  const out = render(summarize([rec({}), rec({ schema: 'klass-v2:hard>standard>light' })]));
  assert.match(out, /WARNING: 2 question schemas mixed/);
  assert.doesNotMatch(render(summarize([rec({}), rec({})])), /schemas mixed/);
});

test('a torn last line is counted and skipped, and the report still renders', () => {
  const { records, malformed } = parseLog(`${JSON.stringify(rec({}))}\n{"ts":"2026-09-2`);
  assert.equal(records.length, 1);
  assert.equal(malformed, 1);
  assert.match(render(summarize(records, malformed)), /1 unreadable line/);
});
