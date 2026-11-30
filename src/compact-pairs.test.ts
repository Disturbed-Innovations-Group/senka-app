/**
 * Compaction must not cut a tool call away from its result.
 *
 * This became real on 2026-09-19. Until that morning a replayed tool call was
 * prose, so folding could not break a pair -- there were no pairs. Now the
 * replay is structured, and a fold that keeps one half of a pair produces a
 * request the vendor rejects outright:
 *
 *   tool_result with no preceding tool_use  -> anthropic 400
 *   tool_use with no following tool_result  -> anthropic 400
 *
 * One direction was already handled. The other was not, and nothing would have
 * caught it until a long session folded in exactly the wrong place.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compact } from './compact.ts';
import type { Message } from './providers.ts';

/** A call/result pair, as the loop produces one. */
function pair(id: string, filler = ''): Message[] {
  return [
    { role: 'assistant', content: filler, toolCalls: [{ id, name: 'read', input: { path: `${id}.ts` } }] },
    { role: 'tool', content: `contents of ${id}`, toolCallId: id },
  ];
}

/** Every tool_use in the result has a matching tool_result after it, and vice versa. */
function pairsIntact(messages: readonly Message[]): { ok: boolean; why: string } {
  const called = new Set<string>();
  for (const m of messages) for (const c of m.toolCalls ?? []) called.add(c.id);

  const answered = new Set<string>();
  for (const m of messages) {
    if (m.role !== 'tool' || m.toolCallId === undefined) continue;
    if (!called.has(m.toolCallId)) return { ok: false, why: `result ${m.toolCallId} has no call` };
    answered.add(m.toolCallId);
  }
  for (const id of called) {
    if (!answered.has(id)) return { ok: false, why: `call ${id} has no result` };
  }
  return { ok: true, why: '' };
}

/** Enough bytes to force a fold. */
const BULK = 'x'.repeat(4000);

test('a long conversation of pairs folds without breaking any of them', async () => {
  const messages: Message[] = [{ role: 'user', content: 'the task' }];
  for (let i = 0; i < 40; i++) messages.push(...pair(`c${i}`, BULK));

  const r = compact(messages, { budgetBytes: 20_000 });
  assert.equal(r.compacted, true, 'it actually folded');

  const v = pairsIntact(r.messages);
  assert.equal(v.ok, true, v.why);
});

test('a call whose result falls outside the kept window is not kept alone', async () => {
  // The uncovered direction. The boundary is chosen so the window starts
  // between a call and its result.
  const messages: Message[] = [{ role: 'user', content: 'the task' }];
  for (let i = 0; i < 30; i++) messages.push(...pair(`c${i}`, BULK));

  // keepRecent odd, so the cut lands mid-pair.
  for (const keepRecent of [5, 7, 9, 11, 13]) {
    const r = compact(messages, { budgetBytes: 10_000, keepRecent });
    const v = pairsIntact(r.messages);
    assert.equal(v.ok, true, `keepRecent=${keepRecent}: ${v.why}`);
  }
});

test('the first user message survives every fold', async () => {
  // It is the task. Losing it is how a model ends up confidently doing
  // something nobody asked for.
  const messages: Message[] = [{ role: 'user', content: 'THE ORIGINAL TASK' }];
  for (let i = 0; i < 30; i++) messages.push(...pair(`c${i}`, BULK));

  const r = compact(messages, { budgetBytes: 8000 });
  assert.equal(r.messages[0]?.content, 'THE ORIGINAL TASK');
});

test('folding still reports what was already done on disk', async () => {
  // A summary that says "some changes were made" is what makes a model redo
  // work. The files and commands must survive by name.
  const messages: Message[] = [{ role: 'user', content: 'the task' }];
  messages.push({
    role: 'assistant',
    content: BULK,
    toolCalls: [{ id: 'w1', name: 'write', input: { path: 'src/important.ts', content: 'x' } }],
  });
  messages.push({ role: 'tool', content: 'written', toolCallId: 'w1' });
  messages.push({
    role: 'assistant',
    content: BULK,
    toolCalls: [{ id: 'b1', name: 'bash', input: { command: 'npm run build' } }],
  });
  messages.push({ role: 'tool', content: 'ok', toolCallId: 'b1' });
  for (let i = 0; i < 20; i++) messages.push(...pair(`c${i}`, BULK));

  const r = compact(messages, { budgetBytes: 12_000 });
  assert.match(r.summary, /src\/important\.ts/, 'the file is named');
  assert.match(r.summary, /npm run build/, 'the command is named');
});

test('a conversation under budget is returned untouched', async () => {
  const messages: Message[] = [{ role: 'user', content: 'small' }, ...pair('c1')];
  const r = compact(messages, { budgetBytes: 1_000_000 });

  assert.equal(r.compacted, false);
  assert.equal(r.messages, messages, 'the very same array, not a copy');
});

test('an unpaired call in the INPUT does not become a broken output', async () => {
  // The loop can produce this legitimately: a turn that was stopped, or one
  // whose result was never recorded. Folding must not propagate it.
  const messages: Message[] = [{ role: 'user', content: 'the task' }];
  for (let i = 0; i < 25; i++) messages.push(...pair(`c${i}`, BULK));
  messages.push({
    role: 'assistant',
    content: BULK,
    toolCalls: [{ id: 'orphan', name: 'read', input: { path: 'x.ts' } }],
  });

  const r = compact(messages, { budgetBytes: 10_000 });
  const v = pairsIntact(r.messages);
  assert.equal(v.ok, true, v.why);
});
