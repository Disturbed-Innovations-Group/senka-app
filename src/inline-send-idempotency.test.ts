/**
 * A reply from the rail row (docs/PLAN-odgovor-iz-reda.md): /api/status carries
 * the waiting question, and a reply naming its stop is taken once -- a second
 * one, from another tab or a double press, is refused with alreadyAnswered.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Daemon } from './daemon.ts';
import type { Provider, Turn } from './providers.ts';

const say = (text: string): Turn => ({ text, toolCalls: [], stop: 'end' });
const post = (url: string, body: unknown): Promise<Response> =>
  fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
type Rec = Record<string, unknown>;

test('a waiting question is on its status row and a reply to it is taken exactly once', async () => {
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-inline-state-'));
  const work = await mkdtemp(join(tmpdir(), 'senka-inline-work-'));
  const provider: Provider = { id: 'alpha', capabilities: ['shell', 'write'], async send() { return say('Koji TTL za keš biramo?'); } };
  const daemon = new Daemon({ port: 0, stateRoot, providers: [provider], system: 'test system' });
  const { port, close } = await daemon.start();
  const base = `http://127.0.0.1:${port}`;
  try {
    const { id } = (await (await post(`${base}/api/session`, { title: 't', workDir: work, scope: [] })).json()) as { id: string };
    assert.equal((await post(`${base}/api/session/${id}/send`, { text: 'start' })).status, 200);
    const recs = ((await (await fetch(`${base}/api/session/${id}`)).json()) as { records: Rec[] }).records;
    const outcome = [...recs].reverse().find((r) => r['t'] === 'outcome')!;
    const status = (await (await fetch(`${base}/api/status`)).json()) as { sessions: Rec[] };
    const row = status.sessions.find((s) => s['id'] === id)!;
    assert.equal(row['state'], 'question');
    assert.deepEqual(row['pendingPrompt'], { stopId: outcome['at'], kind: 'question', summary: 'Koji TTL za keš biramo?', report: 'Koji TTL za keš biramo?' });

    const stale = await post(`${base}/api/session/${id}/send`, { text: '300', replyToStopId: 'no-such-stop' });
    assert.equal(stale.status, 409, 'a reply to a stop that is not waiting is refused');

    assert.equal((await post(`${base}/api/session/${id}/send`, { text: '300', replyToStopId: outcome['at'] })).status, 200);
    const again = await post(`${base}/api/session/${id}/send`, { text: '300', replyToStopId: outcome['at'] });
    assert.equal(again.status, 409);
    assert.equal(((await again.json()) as Rec)['alreadyAnswered'], true);
    const after = ((await (await fetch(`${base}/api/session/${id}`)).json()) as { records: Rec[] }).records;
    assert.equal(after.filter((r) => r['t'] === 'user' && r['text'] === '300').length, 1, 'one answer in the log');
  } finally {
    await close();
  }
});
