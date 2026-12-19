import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Daemon } from './daemon.ts';
import type { Provider } from './providers.ts';

// The mark that lets a room turn spend is set in code by the door's own dispatch, for that
// app turn only, and does not outlive the dispatch (daemon.ts spendConfirmedTurns).
test('only a dispatch with a confirmed price marks its app turn, and the mark ends with the dispatch', async () => {
  const provider: Provider = { id: 'claude', capabilities: ['shell', 'write', 'judgement'], send: async () => ({ text: 'x', toolCalls: [], stop: 'end' }) };
  let n = 0;
  const seen: Array<{ turn: string; marked: boolean }> = [];
  let daemon: Daemon;
  const marks = (): Set<string> => (daemon as unknown as { spendConfirmedTurns: Set<string> }).spendConfirmedTurns;
  const post = async (body: Record<string, unknown>): Promise<Record<string, unknown>> => {
    if (body['action'] === 'claim') return { turn: null };
    if (body['action'] === 'dispatch') return { ok: true, turnId: `turn-${++n}`, threadId: 'th', projectId: 'pr', decision: 'create' };
    if (body['action'] === 'turn_status') {
      const turn = String(body['turnId']);
      seen.push({ turn, marked: marks().has(turn) });
      return { ok: true, status: 'done', result: { reply: 'ok' } };
    }
    return { ok: true };
  };
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-spend-mark-'));
  daemon = new Daemon({
    port: 0, stateRoot, providers: [provider], system: 't', judgeWaitMs: 0,
    copilotBridge: { url: 'https://bridge.invalid/fn', headers: {}, label: 'test', names: { product: 'App', mcpServer: 'app' } },
    copilotPost: post,
  } as never);
  const { close } = await daemon.start();
  try {
    const direct = daemon as unknown as {
      dispatchToCopilot(sessionId: string, title: string, input: Record<string, unknown>, attachments?: unknown[], confirmed?: boolean): Promise<unknown>;
    };
    await direct.dispatchToCopilot('s1', 'S', { request: 'render 2', generator: 'image', renders: true, targets: ['slika'], must: ['isti kadar'], change: 'prvi put' }, [], true);
    await direct.dispatchToCopilot('s1', 'S', { request: 'list the canvas', generator: 'image' });
    assert.deepEqual(seen, [{ turn: 'turn-1', marked: true }, { turn: 'turn-2', marked: false }]);
    assert.equal(marks().size, 0, 'no mark outlives its dispatch');
  } finally {
    await close();
  }
});
