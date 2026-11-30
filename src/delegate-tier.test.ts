/** `tier: "standard"` on delegate reaches delegateTo; anything else does not lower the sub-task. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runAgentLoop } from './agent-loop.ts';
import { delegateTool } from './delegate.ts';
import type { Provider, Turn } from './providers.ts';

async function tierSeen(input: Record<string, unknown>): Promise<unknown> {
  const dir = await mkdtemp(join(tmpdir(), 'senka-tier-'));
  let seen: unknown = 'never called';
  const caller: Provider = {
    id: 'caller',
    capabilities: [],
    async send(messages): Promise<Turn> {
      if (messages.some((m) => m.role === 'tool')) return { text: '', toolCalls: [{ id: 'f', name: 'done', input: { report: 'ok' } }], stop: 'tools' };
      return { text: '', toolCalls: [{ id: 'd1', name: 'delegate', input: { task: 'find x', ...input } }], stop: 'tools' };
    },
  };
  await runAgentLoop({
    provider: caller,
    ctx: { workDir: dir, scope: [] },
    system: 's',
    task: 't',
    delegateTo: async (_t, _c, _a, _m, _b, tier) => {
      seen = tier;
      return { report: 'r' };
    },
  });
  return seen;
}

test('delegate tier: "standard" is passed on; "strong", absent or junk is not', async () => {
  assert.equal(await tierSeen({ tier: 'standard' }), 'standard');
  assert.equal(await tierSeen({ tier: 'strong' }), undefined);
  assert.equal(await tierSeen({}), undefined);
  assert.equal(await tierSeen({ tier: 'bogus' }), undefined);
});

test('the delegate tool offers tier', () => {
  const props = (delegateTool([]).parameters as { properties: Record<string, { enum?: string[] }> }).properties;
  assert.deepEqual(props['tier']?.enum, ['standard', 'strong']);
});
