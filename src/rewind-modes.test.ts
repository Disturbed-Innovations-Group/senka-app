/**
 * Selective rewind (docs/PLAN-selektivno-vracanje.md): the conversation only
 * keeps the files, the files only keep the conversation and tell the model,
 * and a later rewind to an earlier turn still finds the kept files' snapshots.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Daemon } from './daemon.ts';
import { Store, toMessages } from './state.ts';
import type { Provider, Turn } from './providers.ts';

async function setup(t: { after: (fn: () => Promise<void>) => void }) {
  const dir = await mkdtemp(join(tmpdir(), 'senka-rwm-'));
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-rwm-state-'));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    await rm(stateRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  let calls = 0;
  const writer: Provider = {
    id: 'writer',
    capabilities: [],
    async send(messages): Promise<Turn> {
      const asked = messages.map((m, i) => ({ m, i })).filter(({ m }) => m.role === 'user' && /^(write v1|now v2)$/.test(m.content));
      const start = asked[asked.length - 1];
      if (start === undefined || messages.slice(start.i).some((m) => m.role === 'tool')) return { text: 'done', toolCalls: [], stop: 'end' };
      calls++;
      return { text: '', toolCalls: [{ id: `c${calls}`, name: 'write', input: { path: 'f.txt', content: start.m.content === 'write v1' ? 'v1' : 'v2' } }], stop: 'tools' };
    },
  };
  const daemon = new Daemon({ port: 0, stateRoot, providers: [writer], system: 'test system' });
  const { port, close } = await daemon.start();
  t.after(close);
  const base = `http://127.0.0.1:${port}`;
  const id = await new Store(stateRoot).create('rw', dir, []);
  const post = (path: string, body: unknown) => fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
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
  const listed = (await (await fetch(`${base}/api/session/${id}/checkpoints`)).json()) as { turns: { at: string; fullText: string }[] };
  return { dir, stateRoot, id, post, first: listed.turns[0]!.at, second: listed.turns[1]!.at, fullText: listed.turns[1]!.fullText };
}

test('conversation only: the message goes, the file stays, the model is told, and an earlier rewind still puts the file back', async (t) => {
  const s = await setup(t);
  assert.equal(s.fullText, 'now v2');
  assert.equal((await s.post(`/api/session/${s.id}/rewind`, { toAt: s.second, mode: 'nope' })).status, 400);
  const r = await s.post(`/api/session/${s.id}/rewind`, { toAt: s.second, mode: 'conversation' });
  assert.equal(r.status, 200);
  assert.equal(await readFile(join(s.dir, 'f.txt'), 'utf8'), 'v2', 'the disk is not touched');
  const snap = (await new Store(s.stateRoot).load(s.id))!;
  assert.deepEqual(snap.records.flatMap((x) => (x.t === 'user' ? [x.text] : [])), ['write v1']);
  assert.match(toMessages(snap).map((m) => m.content).join('\n'), /rewound the conversation to before .* keeping the files on disk/);
  // The kept file's snapshot is still live: rewinding the first turn puts it back to before v1 (no file).
  const back = await s.post(`/api/session/${s.id}/rewind`, { toAt: s.first, mode: 'both' });
  assert.equal(back.status, 200);
  assert.deepEqual(((await back.json()) as { removed: string[] }).removed.length, 1);
});

test('files only: the file goes back, the conversation stays, and the model is told which files', async (t) => {
  const s = await setup(t);
  const r = await s.post(`/api/session/${s.id}/rewind`, { toAt: s.second, mode: 'files' });
  assert.equal(r.status, 200);
  assert.equal(await readFile(join(s.dir, 'f.txt'), 'utf8'), 'v1');
  const snap = (await new Store(s.stateRoot).load(s.id))!;
  assert.deepEqual(snap.records.flatMap((x) => (x.t === 'user' ? [x.text] : [])), ['write v1', 'now v2'], 'the conversation is kept');
  assert.match(toMessages(snap).map((m) => m.content).join('\n'), /rewound files on disk to before the message at .* \(restored to their state before .*f\.txt\)/);
});

test('the panel offers the three choices on a message', async () => {
  const app = await readFile(new URL('../web/app.js', import.meta.url), 'utf8');
  assert.match(app, /'Vrati samo razgovor \(fajlovi ostaju\)'\), 'conversation'/);
  assert.match(app, /'files', files === 0\)/);
  assert.match(app, /JSON\.stringify\(\{ toAt: t\.at, mode, force \}\)/);
});

test('the panel requires confirmation before rewinding files and reports a failed confirmation', async () => {
  const app = await readFile(new URL('../web/app.js', import.meta.url), 'utf8');
  const source = app.match(/  async function doRewind\([\s\S]+?\r?\n  \}/)?.[0];
  assert.ok(source);
  const calls: string[] = [];
  const errors: string[] = [];
  let confirmed: boolean | Error = false;
  const host = {
    confirm: async () => {
      calls.push('confirm');
      if (confirmed instanceof Error) throw confirmed;
      return confirmed;
    },
    api: async (_path: string, req: { body: string }) => { calls.push(JSON.parse(req.body).mode); return {}; },
  };
  const rewind = new Function('host', 'tr', 'openSession', 'refreshStatus', 'input', 'turn', `${source}\nreturn doRewind;`)(
    host, (text: string) => text, () => {}, () => {}, { value: 'existing draft' },
    (_kind: string, _source: string, msg: string, className?: string) => { if (className === 'fo-err') errors.push(msg); },
  );
  const message = { at: 'message', text: 'A message' };
  await rewind('session', message, 'both');
  await rewind('session', message, 'files');
  confirmed = true;
  await rewind('session', message, 'files');
  await rewind('session', message, 'conversation');
  confirmed = new Error('confirmation unavailable');
  await rewind('session', message, 'both');
  assert.deepEqual(calls, ['confirm', 'confirm', 'confirm', 'files', 'conversation', 'confirm']);
  assert.deepEqual(errors, ['rewind failed: confirmation unavailable']);
});
