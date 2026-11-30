/**
 * A model picked in the panel WHILE a turn works moves that same turn
 * (owner, 2026-11-18: "we change the model mid-work and nothing happens").
 * Before this the pin was read once, at the turn's start (resolvePin), so the
 * pick waited for the next message. Over HTTP, as the panel does it.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Daemon } from './daemon.ts';
import type { Provider, Turn } from './providers.ts';

const post = (url: string, body: unknown): Promise<Response> =>
  fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

type Rec = Record<string, unknown>;

test('over HTTP: a pick made mid-turn runs the next request on the picked worker, in the same turn, and is logged', async () => {
  const work = await mkdtemp(join(tmpdir(), 'senka-switch-work-'));
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-switch-state-'));
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  let called!: () => void;
  const started = new Promise<void>((r) => (called = r));
  const requests: string[] = [];
  const claude: Provider = {
    id: 'claude',
    capabilities: ['shell', 'write'],
    async send(): Promise<Turn> {
      requests.push('claude');
      called();
      await held;
      return { text: '', model: 'claude-opus-5-5', toolCalls: [{ id: 'w1', name: 'write', input: { path: 'a.txt', content: 'by claude' } }], stop: 'tools' };
    },
  };
  const gpt: Provider = {
    id: 'gpt',
    capabilities: ['shell', 'write'],
    async send(messages): Promise<Turn> {
      requests.push('gpt');
      const told = messages.some((m) => m.role === 'user' && /HANDOVER/.test(m.content));
      return { text: told ? 'gpt finished, after the handover' : 'gpt, no handover', model: 'gpt-5.6-sol', toolCalls: [], stop: 'end' };
    },
  };
  const daemon = new Daemon({ port: 0, stateRoot, providers: [claude, gpt], system: 'test system' });
  const { port, close } = await daemon.start();
  const base = `http://127.0.0.1:${port}`;
  try {
    const { id } = (await (await post(`${base}/api/session`, { title: 't', workDir: work, scope: [] })).json()) as { id: string };
    const turn = post(`${base}/api/session/${id}/send`, { text: 'write a.txt', prefer: 'claude' });
    await started;
    // The person picks GPT in the panel while Claude's request is out.
    const picked = await post(`${base}/api/session/${id}/mode`, { pick: { provider: 'gpt' } });
    assert.equal(picked.status, 200);
    release();
    assert.equal((await turn).status, 200);

    assert.deepEqual(requests, ['claude', 'gpt'], 'the request after the pick went to the picked worker');
    assert.equal(await readFile(join(work, 'a.txt'), 'utf8'), 'by claude', 'the step before the switch stays done');
    const recs = ((await (await fetch(`${base}/api/session/${id}`)).json()) as { records: readonly Rec[] }).records;
    const sw = recs.filter((r) => r['t'] === 'provider' && r['event'] === 'switch');
    assert.equal(sw.length, 1, 'the switch is in the session log, so a reload shows it');
    assert.equal(sw[0]!['id'], 'claude');
    assert.equal(sw[0]!['next'], 'gpt');
    const outcomes = recs.filter((r) => r['t'] === 'outcome');
    assert.equal(outcomes.length, 1, 'one turn, not a restart');
    assert.equal(outcomes[0]!['provider'], 'gpt');
    assert.equal(outcomes[0]!['report'], 'gpt finished, after the handover');
  } finally {
    release();
    await close();
  }
});
