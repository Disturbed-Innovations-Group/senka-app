/**
 * The desktop's claim loop (desktop-jobs.ts) without a network.
 */

import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';

import { DesktopJobs, pickModels } from './desktop-jobs.ts';
import type { Claimed } from './job-board.ts';
import type { Provider, Turn } from './providers.ts';

const NOW = Date.parse('2026-10-06T10:00:00Z');

function model(id: string, offered: unknown[][] = []): Provider & { offered: unknown[][] } {
  return {
    id,
    capabilities: [],
    offered,
    async send(_m, tools): Promise<Turn> {
      offered.push([...tools]);
      return { text: 'AGREED', toolCalls: [], stop: 'end', usage: { inputTokens: 5, outputTokens: 5 } };
    },
  };
}

class FakeBoard {
  claims = 0;
  kinds: readonly string[] = [];
  job: Claimed | null = { jobId: 'j1', attemptId: 'a1', kind: 'ask', payload: { question: 'q?' }, leaseUntil: new Date(NOW + 300_000).toISOString() };
  finished: { ok: boolean; result: unknown }[] = [];
  async claim(_w: string, kinds: readonly string[]): Promise<Claimed | null> {
    this.claims++;
    this.kinds = kinds;
    const j = this.job;
    this.job = null;
    return j;
  }
  async extend(): Promise<boolean> {
    return true;
  }
  async finish(_a: string, ok: boolean, result: unknown): Promise<boolean> {
    this.finished.push({ ok, result });
    return true;
  }
}

const present = { workerId: 'w1', lastBeatAt: new Date(NOW - 30_000).toISOString() };

function jobs(board: FakeBoard, over: { presence?: typeof present | { workerId: null; lastBeatAt: null }; providers?: Provider[] } = {}): DesktopJobs {
  return new DesktopJobs({
    board,
    presence: () => over.presence ?? present,
    providers: () => over.providers ?? [model('claude'), model('kimi')],
    gateway: async () => ({}),
    now: () => NOW,
  });
}

describe('DesktopJobs', () => {
  it('a present PC claims exactly the kinds it advertises and runs the job with NO tools offered', async () => {
    const board = new FakeBoard();
    const claude = model('claude');
    const r = await jobs(board, { providers: [claude, model('kimi')] }).once();
    assert.equal(r?.kind, 'finished');
    assert.deepEqual([...board.kinds], ['ask', 'pr_review', 'chat_reply']);
    assert.equal(board.finished[0]?.ok, true);
    assert.ok(claude.offered.length > 0 && claude.offered.every((t) => t.length === 0), 'no tool was offered to any call');
  });

  it('no claim when this PC is not present (never registered, or a stale heartbeat)', async () => {
    const a = new FakeBoard();
    await jobs(a, { presence: { workerId: null, lastBeatAt: null } }).once();
    const b = new FakeBoard();
    await jobs(b, { presence: { workerId: 'w1', lastBeatAt: new Date(NOW - 10 * 60_000).toISOString() } }).once();
    assert.equal(a.claims + b.claims, 0);
  });

  it('no claim when no model is available: the cloud should answer instead', async () => {
    const board = new FakeBoard();
    await jobs(board, { providers: [] }).once();
    assert.equal(board.claims, 0);
  });

  it('models in preferred order, at most three', () => {
    const picked = pickModels([model('deepseek'), model('kimi'), model('gpt'), model('claude'), model('gemini')]).map((p) => p.id);
    assert.deepEqual(picked, ['claude', 'gpt', 'kimi']);
  });

  it('a claim that throws is in status, not an exception', async () => {
    const board = new FakeBoard();
    board.claim = async () => {
      throw new Error('could not reach the cloud');
    };
    const j = jobs(board);
    assert.equal(await j.once(), null);
    assert.match(j.status().lastError ?? '', /could not reach/);
  });
});
