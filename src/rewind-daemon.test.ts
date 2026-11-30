/**
 * Rewind through a real daemon: a worker writes through the ordinary tool
 * loop, the panel's two routes take one turn back, and the proof is the file
 * on disk and the session log -- what the owner would see on reopening.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Daemon } from './daemon.ts';
import { Store } from './state.ts';
import type { Provider, Turn } from './providers.ts';

test('the panel rewinds one turn: its file edit is undone and its messages are gone', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-rw-'));
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-rw-state-'));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    await rm(stateRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  // Turn 1 writes v1, turn 2 overwrites it with v2: ONE write per turn, judged
  // from the conversation rather than a call count -- the loop asks again
  // after an answer without `done`, and a counter would write a second time.
  let calls = 0;
  const writer: Provider = {
    id: 'writer',
    capabilities: [],
    async send(messages): Promise<Turn> {
      const asked = messages.map((m, i) => ({ m, i })).filter(({ m }) => m.role === 'user' && /^(write v1|now v2)$/.test(m.content));
      const turnStart = asked[asked.length - 1];
      if (turnStart === undefined || messages.slice(turnStart.i).some((m) => m.role === 'tool')) {
        return { text: 'done', toolCalls: [], stop: 'end' };
      }
      calls++;
      const content = turnStart.m.content === 'write v1' ? 'v1' : 'v2';
      return { text: '', toolCalls: [{ id: `c${calls}`, name: 'write', input: { path: 'f.txt', content } }], stop: 'tools' };
    },
  };

  const daemon = new Daemon({ port: 0, stateRoot, providers: [writer], system: 'test system' });
  const { port, close } = await daemon.start();
  t.after(close);
  const base = `http://127.0.0.1:${port}`;
  const id = await new Store(stateRoot).create('rw', dir, []);
  const post = (path: string, body: unknown) =>
    fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const turn = async (text: string, outcomes: number) => {
    assert.equal((await post(`/api/session/${id}/send`, { text })).status, 200);
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const raw = await readFile(join(stateRoot, 'sessions', `${id}.jsonl`), 'utf8').catch(() => '');
      if ((raw.match(/"t":"outcome"/g) ?? []).length >= outcomes) return;
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.fail('the turn never finished');
  };

  await turn('write v1', 1);
  await turn('now v2', 2);
  assert.equal(await readFile(join(dir, 'f.txt'), 'utf8'), 'v2');

  const listed = (await (await fetch(`${base}/api/session/${id}/checkpoints`)).json()) as { turns: { at: string; text: string; files: number }[] };
  assert.deepEqual(listed.turns.map((x) => [x.text, x.files]), [['write v1', 1], ['now v2', 1]]);
  const second = listed.turns[1]?.at ?? '';

  // Someone edits the file by hand: the rewind refuses and names it.
  await writeFile(join(dir, 'f.txt'), 'hand edit', 'utf8');
  const refused = await post(`/api/session/${id}/rewind`, { toAt: second });
  assert.equal(refused.status, 409);
  assert.match(((await refused.json()) as { error: string }).error, /files changed since the session wrote them: .*f\.txt/);
  assert.equal(await readFile(join(dir, 'f.txt'), 'utf8'), 'hand edit', 'nothing touched');

  await writeFile(join(dir, 'f.txt'), 'v2', 'utf8');
  const ok = await post(`/api/session/${id}/rewind`, { toAt: second });
  assert.equal(ok.status, 200);
  assert.equal(await readFile(join(dir, 'f.txt'), 'utf8'), 'v1', 'the file is back to what turn 1 left');

  const snap = await new Store(stateRoot).load(id);
  const users = (snap?.records ?? []).flatMap((r) => (r.t === 'user' ? [r.text] : []));
  assert.deepEqual(users, ['write v1'], 'the rewound message is gone from the conversation');
  assert.ok(snap?.records.some((r) => r.t === 'rewind'), 'and the rewind itself is on record');

  assert.equal((await post(`/api/session/${id}/rewind`, { toAt: 'not-a-turn' })).status, 400);
});
