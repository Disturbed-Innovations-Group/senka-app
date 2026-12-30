/**
 * A fold must not lose what the person decided, and the model must be able to
 * read the original.
 *
 * Measured before this test (2026-10-20): `describe` kept no user message from
 * the folded middle, only the FIRST 12 commands, and no tool could read the
 * session's log -- so an owner's "do not touch main" said early in a long
 * session was gone after the first fold, with no way back to it.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Store, toMessages } from './state.ts';
import { compact, sizeOf } from './compact.ts';
import { historyText } from './history-tool.ts';

const DECISION = 'ODLUKA: ne diraj main granu, sve ide preko development-a i mq.ps1.';
const BUDGET = 400_000;

test('folding through an image result cites its original record and history only selects images explicitly', () => {
  const pair = [
    { role: 'assistant' as const, content: '', rec: 6, toolCalls: [{ id: 'call', name: 'shot', input: {} }] },
    { role: 'tool' as const, content: '', rec: 7, toolCallId: 'call', toolImageIds: ['one', 'two'] },
  ];
  const messages = [
    { role: 'user' as const, content: 'a long task', human: true as const },
    { role: 'assistant' as const, content: 'first note' },
    { role: 'assistant' as const, content: 'second note' },
    ...pair,
  ];
  const recent = [{ role: 'assistant' as const, content: 'after the picture' }];
  const folded = compact([...messages, ...recent, ...recent, ...recent], { budgetBytes: 1, keepRecent: 4 });
  assert.match(folded.summary, /Earlier tool images: #7/);
  assert.ok(!folded.messages.some((m) => m.toolCallId === 'call'), 'the cut result cannot be sent without its call');

  const kept = compact([...messages, ...recent, ...recent, ...recent], { budgetBytes: 1, keepRecent: 5 });
  assert.deepEqual(kept.messages.find((m) => m.toolCallId === 'call')?.toolImageIds, ['one', 'two']);

  const record = { t: 'result' as const, at: 'now', ok: true, detail: '[image returned below]', toolImageIds: ['one', 'two'] };
  const plain = historyText([record], { from: 0, to: 0 });
  assert.equal(plain.toolImageIds, undefined);
  assert.doesNotMatch(plain.text, /returned below/);
  assert.equal(historyText([record], { from: 0, includeImages: true }).ok, false);
  assert.deepEqual(historyText([record], { from: 0, to: 0, includeImages: true }).toolImageIds, ['one', 'two']);
  assert.deepEqual(historyText([record], { from: 0, to: 0, includeImages: true, imageIndex: 1 }).toolImageIds, ['two']);
});

test('a ~500 KB session folded: the decision at record #20 is kept verbatim and readable by number and by regex', async () => {
  const store = new Store(await mkdtemp(join(tmpdir(), 'senka-fold-')));
  const id = await store.create('fold', '.', []);
  const at = new Date().toISOString();
  let n = 1; // record 0 is the session head

  const step = async (i: number): Promise<void> => {
    const callId = `c${i}`;
    await store.append(id, { t: 'tool', at, provider: 'claude', name: 'bash', input: { command: `echo step-${i} ${'x'.repeat(900)}` }, callId });
    await store.append(id, { t: 'result', at, ok: true, detail: `out-${i} ${'y'.repeat(2_000)}`, callId });
    n += 2;
  };

  await store.append(id, { t: 'user', at, text: 'Uradi zadatak.', by: 'owner' });
  n++;
  for (let i = 0; n < 20; i++) {
    if (n === 19) {
      await store.append(id, { t: 'assistant', at, provider: 'claude', text: 'ok' });
      n++;
    } else await step(i);
  }
  assert.equal(n, 20);
  await store.append(id, { t: 'user', at, text: DECISION, by: 'owner' });
  for (let i = 100; i < 260; i++) await step(i);

  const snap = await store.load(id);
  assert.ok(snap !== null);
  const all = await store.allRecords(id);
  assert.ok(all !== null);
  assert.equal(all[20]?.t === 'user' ? all[20].text : '', DECISION, 'the decision is record #20 of the log');

  const messages = toMessages(snap, 'claude');
  assert.ok(sizeOf(messages) > 450_000, `the conversation is ~500 KB (${sizeOf(messages)})`);
  const f = compact(messages, { budgetBytes: BUDGET });
  assert.equal(f.compacted, true);
  assert.ok(f.afterBytes < BUDGET, `the fold still shrinks below the budget (${f.afterBytes})`);

  // In the folded conversation, verbatim, with its record number.
  const kept = f.messages.find((m) => m.content === DECISION);
  assert.ok(kept !== undefined, 'the decision survives the fold word for word');
  assert.equal(kept.rec, 20);

  // The summary cites records by their number in the log, and lists the LAST
  // commands of the folded middle, not the first.
  const middleCalls = f.summary.match(/#(\d+) echo step-(\d+)/g) ?? [];
  assert.ok(middleCalls.length > 0, 'commands are cited with "#n"');
  for (const c of middleCalls) {
    const [, no, step_] = /#(\d+) echo step-(\d+)/.exec(c) ?? [];
    const rec = all[Number(no)];
    assert.ok(rec?.t === 'tool' && JSON.stringify(rec.input).includes(`step-${step_} `), `${c} names its own record`);
  }
  assert.ok(!f.summary.includes('echo step-0 '), 'the earliest command is not what is kept');
  assert.ok(f.summary.includes('echo step-'), 'some command is kept');

  // And the original, read back: by number and by regex.
  const byNo = historyText(all, { from: 20, to: 20 });
  assert.equal(byNo.ok, true);
  assert.ok(byNo.text.startsWith('#20 ') && byNo.text.includes(DECISION), byNo.text.slice(0, 200));
  const byRe = historyText(all, { pattern: 'ne diraj main' });
  assert.ok(byRe.text.includes(`#20 user (owner): ${DECISION}`), byRe.text.slice(0, 200));
});

test('history: resume a long record at the cut even when the pattern occurs after it', () => {
  const ideas = Array.from({ length: 20 }, (_, i) => 'card-' + i);
  const detail = 'x'.repeat(6000 - 'tool result: '.length) + 'IDEAS=' + JSON.stringify(ideas);
  const record = { t: 'result' as const, at: 'now', ok: true, detail };
  const records = Array(775).fill(record);
  const range = { from: 774, to: 774 };
  assert.match(historyText(records, { ...range, pattern: 'IDEAS' }).text, /record cut at 6000/);
  const page = historyText(records, { ...range, offset: 6000 });
  assert.equal(page.text, '#774 IDEAS=' + JSON.stringify(ideas));
  assert.equal(historyText(records, { ...range, offset: 6000, pattern: 'result' }).text, page.text);
  assert.equal(historyText(records, { ...range, offset: -1 }).ok, false);
});

test('history: a bad regex and an empty request are refused, a range is clipped to the log', () => {
  const recs = [
    { t: 'user', at: 'a', text: 'prvo' },
    { t: 'assistant', at: 'b', provider: 'p', text: 'drugo' },
  ] as const;
  assert.equal(historyText(recs, { pattern: '(' }).ok, false);
  assert.equal(historyText(recs, {}).ok, false);
  const r = historyText(recs, { from: -5, to: 99 });
  assert.ok(r.text.includes('#0 user: prvo') && r.text.includes('#1 assistant (p): drugo'), r.text);
});

test('a fold keeps the person\'s words as messages, so a second fold keeps them again', () => {
  const big = 'z'.repeat(50_000);
  const msgs = [
    { role: 'user' as const, content: 'task', human: true as const, rec: 1 },
    { role: 'user' as const, content: 'odluka A', human: true as const, rec: 2 },
    ...Array.from({ length: 30 }, (_, i) => ({ role: 'assistant' as const, content: `${i} ${big}` })),
  ];
  const once = compact(msgs, { budgetBytes: 400_000, keepRecent: 4 });
  assert.ok(once.messages.some((m) => m.content === 'odluka A' && m.rec === 2));
  const twice = compact([...once.messages, ...Array.from({ length: 10 }, () => ({ role: 'assistant' as const, content: big }))], { budgetBytes: 100_000, keepRecent: 2 });
  assert.equal(twice.compacted, true);
  assert.ok(twice.messages.some((m) => m.content === 'odluka A'), 'still there after the second fold');
});
