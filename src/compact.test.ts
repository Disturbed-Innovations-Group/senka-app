/**
 * Compaction is where a long session either survives or starts contradicting
 * itself. Each test pins one way it could go wrong silently.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compact, sizeOf } from './compact.ts';
import type { Message } from './providers.ts';

const user = (content: string): Message => ({ role: 'user', content });
const bot = (content: string): Message => ({ role: 'assistant', content });
const callTurn = (id: string, name: string, input: Record<string, unknown>): Message => ({
  role: 'assistant',
  content: '',
  toolCalls: [{ id, name, input }],
});
const toolResult = (id: string, content: string): Message => ({ role: 'tool', content, toolCallId: id });

/** A conversation long enough to force folding. */
function longConversation(): Message[] {
  const out: Message[] = [user('THE ORIGINAL TASK: refactor the billing module')];
  for (let i = 0; i < 40; i++) {
    out.push(callTurn(`c${i}`, 'write', { path: `src/file${i}.ts`, content: 'x'.repeat(400) }));
    out.push(toolResult(`c${i}`, `wrote src/file${i}.ts`));
  }
  out.push(user('now finish it'));
  return out;
}

test('a conversation inside the budget is returned untouched', () => {
  const msgs = [user('hello'), bot('hi')];
  const r = compact(msgs, { budgetBytes: 100_000 });

  assert.equal(r.compacted, false);
  assert.equal(r.droppedMessages, 0);
  assert.deepEqual(r.messages, msgs);
});

test('folding actually shrinks the conversation', () => {
  const msgs = longConversation();
  const r = compact(msgs, { budgetBytes: 5_000 });

  assert.equal(r.compacted, true);
  assert.ok(r.afterBytes < r.beforeBytes, `${r.afterBytes} < ${r.beforeBytes}`);
  assert.ok(r.droppedMessages > 0);
});

test('THE TASK is never dropped', () => {
  // A conversation that forgets what it was asked to do is worse than one that
  // fails loudly, because it keeps working on the wrong thing.
  const r = compact(longConversation(), { budgetBytes: 2_000 });

  assert.equal(r.messages[0]?.content, 'THE ORIGINAL TASK: refactor the billing module');
});

test('the most recent exchanges survive verbatim', () => {
  const r = compact(longConversation(), { budgetBytes: 5_000, keepRecent: 6 });

  assert.equal(r.messages.at(-1)?.content, 'now finish it', 'the newest message is where the work is');
});

test('the summary names files already touched, so work is not redone', () => {
  const r = compact(longConversation(), { budgetBytes: 5_000 });

  assert.match(r.summary, /Files already touched/);
  assert.match(r.summary, /src\/file0\.ts/);
  assert.match(r.summary, /Do not redo work/);
});

test('commands that were run are carried into the summary', () => {
  const msgs: Message[] = [user('build it')];
  for (let i = 0; i < 30; i++) {
    msgs.push(callTurn(`c${i}`, 'bash', { command: `npm run step-${i}` }));
    msgs.push(toolResult(`c${i}`, 'x'.repeat(500)));
  }
  msgs.push(user('continue'));

  const r = compact(msgs, { budgetBytes: 3_000 });
  assert.match(r.summary, /Commands already run/);
  // The LAST ones: where the work stood when it was folded (2026-10-20).
  assert.match(r.summary, /npm run step-24\n/);
  assert.doesNotMatch(r.summary, /npm run step-0\n/);
});

test('an earlier decision is preserved rather than silently lost', () => {
  const msgs: Message[] = [user('design the schema')];
  msgs.push(bot('I decided to use a single table with a discriminator column, because the two entities share 90% of their fields and joins were the bottleneck in the previous design.'));
  for (let i = 0; i < 30; i++) {
    msgs.push(callTurn(`c${i}`, 'write', { path: `src/f${i}.ts`, content: 'y'.repeat(400) }));
    msgs.push(toolResult(`c${i}`, 'ok'));
  }
  msgs.push(user('keep going'));

  const r = compact(msgs, { budgetBytes: 4_000 });
  assert.match(r.summary, /Statements made earlier/);
  assert.match(r.summary, /discriminator column/);
});

test('a tool result whose request was folded away is removed with it', () => {
  // An orphaned tool_result is rejected by the provider (measured: anthropic
  // answers 400), or read as the result of something else. Either way the turn
  // fails for a reason that looks nothing like its cause.
  const msgs: Message[] = [user('task')];
  for (let i = 0; i < 40; i++) {
    msgs.push(callTurn(`c${i}`, 'read', { path: `f${i}.ts` }));
    msgs.push(toolResult(`c${i}`, 'z'.repeat(300)));
  }

  const r = compact(msgs, { budgetBytes: 3_000, keepRecent: 5 });

  const liveIds = new Set<string>();
  for (const m of r.messages) for (const c of m.toolCalls ?? []) liveIds.add(c.id);
  for (const m of r.messages) {
    if (m.role === 'tool' && m.toolCallId !== undefined) {
      assert.ok(liveIds.has(m.toolCallId), `orphaned tool result survived: ${m.toolCallId}`);
    }
  }
});

test('compaction is deterministic -- the same input folds the same way twice', () => {
  // Asking a model to summarise itself costs a round trip, can fail, and gives
  // different text every run, which makes a bug here unreproducible.
  const msgs = longConversation();
  const a = compact(msgs, { budgetBytes: 5_000 });
  const b = compact(msgs, { budgetBytes: 5_000 });

  assert.equal(a.summary, b.summary);
  assert.deepEqual(a.messages, b.messages);
});

test('sizeOf counts tool call arguments, not just prose', () => {
  const plain = [user('short')];
  const withCall = [user('short'), callTurn('c1', 'write', { path: 'a.ts', content: 'x'.repeat(5000) })];

  assert.ok(sizeOf(withCall) > sizeOf(plain) + 4000, 'a large tool argument must count toward the budget');
});
