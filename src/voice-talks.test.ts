/**
 * The corner voice's talk outlives a restart (owner, 2026-12-23: turned off and
 * on, she could not repeat what they had just said). Written through the daemon,
 * read back by a NEW daemon on the same state folder, and put back into a fresh
 * panel's book (web/voice-flow.js) the way voice.js does when a talk opens.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Daemon } from './daemon.ts';
import { MAX_ROWS, talkFrom } from './voice-talks.ts';

const flow = await import(pathToFileURL(join(import.meta.dirname, '..', 'web', 'voice-flow.js')).href);

test('a talk written in one run is told back after a cold restart, and only on this computer', async (t) => {
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-voice-talks-'));
  t.after(() => rm(stateRoot, { recursive: true, force: true }));

  // First run: the panel writes the talk as it goes.
  const kept: Record<string, unknown>[] = [];
  const book = flow.privateTalks((id: string, epoch: string | undefined, rows: unknown[] | null) => kept.push({ id, epoch: epoch ?? null, rows: rows ?? [] }));
  const talk = book.open('glas-1', undefined);
  talk.write('user', 'Dogovorili smo da Stvorio lista ide prva', 1, true);
  talk.write('assistant', 'Važi, prvo Stvorio pa Senka', 1, true);
  talk.write('user', 'I da mute gasi samo mikrofon', 2, true);
  talk.write('assistant', 'Tako je', 2, true);
  talk.close();
  const last = kept.at(-1)!;
  assert.equal(last['id'], 'glas-1');

  let daemon = new Daemon({ port: 0, stateRoot, providers: [], system: 'test' });
  let { port, close } = await daemon.start();
  let base = `http://127.0.0.1:${port}`;
  const put = (id: string, body: unknown, origin = base) => fetch(`${base}/api/voice/talk/${id}`, { method: 'PUT', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  try {
    assert.equal((await put('glas-1', last)).status, 200);
    assert.equal((await put('glas-1', last, 'null')).status, 403, 'a page from elsewhere cannot write it');
    assert.equal((await put('..%2Fsessions', last)).status, 400, 'no path out of the folder');
  } finally { await close(); }

  // Cold restart: a new daemon on the same folder, a new panel with an empty book.
  daemon = new Daemon({ port: 0, stateRoot, providers: [], system: 'test' });
  ({ port, close } = await daemon.start());
  base = `http://127.0.0.1:${port}`;
  try {
    const res = await fetch(`${base}/api/voice/talk/glas-1`, { headers: { origin: base } });
    assert.equal(res.status, 200);
    const saved = (await res.json() as { talk: unknown }).talk;
    const fresh = flow.privateTalks();
    assert.deepEqual(fresh.recent('glas-1'), [], 'nothing before it is read back');
    assert.equal(fresh.restore('glas-1', 'closed since', saved), false, 'a talk from before the session was closed does not come back');
    assert.equal(fresh.restore('glas-1', undefined, saved), true);
    // "Ponovi šta smo pričali": the last exchanges, word for word, oldest first.
    assert.deepEqual(fresh.recent('glas-1').map((r: { role: string; text: string }) => [r.role, r.text]), [
      ['user', 'Dogovorili smo da Stvorio lista ide prva'], ['assistant', 'Važi, prvo Stvorio pa Senka'],
      ['user', 'I da mute gasi samo mikrofon'], ['assistant', 'Tako je'],
    ]);
    assert.equal(fresh.recent('glas-1', 'stvorio')[0].text, 'Dogovorili smo da Stvorio lista ide prva');
    assert.equal((await fetch(`${base}/api/voice/talk/nobody`, { headers: { origin: base } }).then(r => r.json()) as { talk: unknown }).talk, null, 'no talk is made up');

    // The owner removed the talk: the file goes with it.
    assert.equal((await put('glas-1', { epoch: null, rows: [] })).status, 200);
    assert.deepEqual(await readdir(join(stateRoot, 'voice-talks')), []);
  } finally { await close(); }
});

test('a session missing from a short list keeps its talk; a closed one does not', () => {
  const told: (unknown[] | null)[] = [];
  const book = flow.privateTalks((_id: string, _e: unknown, rows: unknown[] | null) => told.push(rows));
  book.open('a', undefined).write('user', 'Prva', 1, true);
  told.length = 0;
  book.reconcile([]);
  assert.deepEqual(told, [], 'not in this list is not ended');
  book.open('a', undefined).write('user', 'Druga', 1, true);
  told.length = 0;
  book.reconcile([{ id: 'a', done: true }]);
  assert.deepEqual(told, [null]);
});

test('a talk body is cleaned and capped', () => {
  assert.equal(talkFrom({}), null);
  const many = Array.from({ length: MAX_ROWS + 5 }, (_, i) => ({ role: 'user', text: `r${i}`, turn: i, at: i }));
  const t = talkFrom({ epoch: 5, rows: [{ role: 'system', text: 'x' }, ...many] })!;
  assert.equal(t.epoch, null);
  assert.equal(t.rows.length, MAX_ROWS);
  assert.equal(t.rows.at(-1)!.text, `r${MAX_ROWS + 4}`);
});
