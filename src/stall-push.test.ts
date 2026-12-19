/**
 * A run the stall check ENDS reaches the owner's phone (daemon.ts
 * `notifyOwner('stall-stopped')`). Its quiet "may be stuck" notice does not:
 * it is mostly long work, so it stays in the session.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Daemon } from './daemon.ts';
import type { Provider, Turn } from './providers.ts';

test('a stalled turn notes "may be stuck" in the session and pushes only "was stopped"', async () => {
  const work = await mkdtemp(join(tmpdir(), 'senka-stall-push-'));
  await writeFile(join(work, 'x.txt'), 'unchanged\n', 'utf8');
  let n = 0;
  const abc = 'ghijklmnopqrstuvwxyz';
  const provider: Provider = {
    id: 'claude',
    capabilities: ['shell', 'repo', 'write', 'judgement'],
    async send(_messages, tools): Promise<Turn> {
      // Judges and the supervisor ask with no tools; they are not the worker.
      if (tools.length === 0) return { text: 'VERDICT: PASS', toolCalls: [], stop: 'end' };
      n++;
      const one = (name: string, input: Record<string, unknown>): Turn => ({ text: '', toolCalls: [{ id: `c${n}`, name, input }], stop: 'tools' });
      // 41 different failures (the quiet notice at 40), then one file read
      // until the read check ends the run (the second stall event) -- two
      // ways alternating, or the identical-call guard would end it first.
      // (Both are whole-file reads: a grep's FIRST question of a file is a
      // search, not a re-read -- see stall-guard.ts FileRead.query.)
      if (n <= 41) return one('grep', { pattern: 'x', path: `missing-${abc[n % 20]}${abc[Math.floor(n / 20)]}` });
      if (n <= 53) return one('read', { path: n % 2 === 0 ? 'x.txt' : './x.txt' });
      return one('done', { report: 'never reached' });
    },
  };
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-stall-push-state-'));
  const daemon = new Daemon({ port: 0, stateRoot, providers: [provider], system: 't' });
  const pushed: { title: string; body: string }[] = [];
  (daemon as unknown as { push: { send: (m: { title: string; body: string }) => Promise<{ failed: string[]; removed: number }> } }).push = {
    send: async (m) => {
      pushed.push(m);
      return { failed: [], removed: 0 };
    },
  };
  const { port, close } = await daemon.start();
  const base = `http://127.0.0.1:${port}`;
  const post = async (u: string, b: unknown) =>
    (await (await fetch(`${base}${u}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) })).json()) as Record<string, unknown>;
  try {
    const { id } = (await post('/api/session', { title: 'stuck one', workDir: work, scope: [], proveBeforeDone: false })) as { id: string };
    await post(`/api/session/${id}/send`, { text: 'look at x.txt' });
    // The push is fired beside the turn, not awaited by it.
    for (let i = 0; i < 40 && pushed.length === 0; i++) await new Promise((r) => setTimeout(r, 50));
    await new Promise((r) => setTimeout(r, 200));
    const stuck = pushed.filter((p) => /may be stuck/.test(`${p.title} ${p.body}`) || /no durable progress/.test(p.body));
    assert.equal(stuck.length, 0, `pushed: ${JSON.stringify(pushed)}`);
    const stopped = pushed.filter((p) => p.title === 'Senka session was stopped');
    assert.equal(stopped.length, 1, `pushed: ${JSON.stringify(pushed)}`);
    assert.match(stopped[0]?.body ?? '', /x\.txt was read 12 times/);
    const recs = ((await (await fetch(`${base}/api/session/${id}`)).json()) as { records: { t: string; status?: string; report?: string }[] }).records;
    const outcome = recs.filter((r) => r.t === 'outcome').pop();
    assert.equal(outcome?.status, 'failed');
    assert.match(JSON.stringify(recs), /no durable progress for 40 steps/, 'the quiet notice is still in the session');
    assert.match(outcome?.report ?? '', /x\.txt was read 12 times/, 'the run went on to its second stall event');
  } finally {
    await close();
  }
});
