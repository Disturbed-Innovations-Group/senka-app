/**
 * Repro for the model-context gap that turns one bad answer into an hour of
 * retries: the `read` tool answers the model with the whole file, the loop
 * emits only the first 300 characters to the UI, and the conversation the
 * provider receives carries the whole file back -- but the MODEL was told
 * in the system prompt that "full" is what it sees.
 *
 * A model whose next call depends on bytes past what `resultText` keeps is
 * then told, effectively, "the tool said so" with the evidence invisible.
 * Claude Code answers every tool with its full output inside a persistent
 * process; this harness replayed the file wholesale while truncating only
 * the screen copy.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runAgentLoop } from './agent-loop.ts';
import type { Provider, Turn } from './providers.ts';
import type { PolicyContext } from './policy.ts';

/** What the loop emits for the UI: the first 300 characters of a result. */
const SHOWN = 300;

/** A provider that records the conversation it is handed each step. */
function recording(turns: readonly Turn[]): { provider: Provider; conversations: unknown[][] } {
  const conversations: unknown[][] = [];
  let i = 0;
  return {
    conversations,
    provider: {
      id: 'fake',
      capabilities: ['shell', 'write'],
      async send(messages): Promise<Turn> {
        conversations.push(messages.map((m) => m.content));
        const t = turns[i++];
        if (t === undefined) throw new Error('script exhausted');
        return t;
      },
    },
  };
}

const call = (name: string, input: Record<string, unknown>): Turn => ({
  text: '',
  toolCalls: [{ id: `c${Math.random().toString(36).slice(2, 8)}`, name, input }],
  stop: 'tools',
});

test('the conversation carries the result the model was promised, not the display copy', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-full-ctx-'));
  // A file whose interesting byte sits well past the 300-character display cut.
  const body = `${'x'.repeat(SHOWN * 3)}INTERESTING_TAIL_MARKER`;
  await writeFile(join(dir, 'big.txt'), body, 'utf8');
  const ctx: PolicyContext = { workDir: dir, scope: [] };

  const { provider, conversations } = recording([
    call('read', { path: 'big.txt' }),
    { text: 'done', toolCalls: [], stop: 'end' },
  ]);

  const out = await runAgentLoop({
    system: 'test',
    task: 'read the file',
    ctx,
    provider,
  });

  assert.equal(out.status, 'done');
  // The last request the provider received must contain the FULL file content
  // as the tool result -- the display string (300 chars) is only for the UI
  // and must never be what the model reads back.
  const last = conversations.at(-1)!;
  const toolText = last
    .filter((c): c is string => typeof c === 'string')
    .find((c) => c.includes('INTERESTING_TAIL_MARKER'));
  assert.notEqual(
    toolText,
    undefined,
    `the model's conversation must carry the full tool result past the ${SHOWN}-character display cut; got: ${JSON.stringify(last.filter((c): c is string => typeof c === 'string').slice(-2))}`,
  );
  assert.ok(toolText!.length > SHOWN, 'the result must be longer than the display copy');
});
