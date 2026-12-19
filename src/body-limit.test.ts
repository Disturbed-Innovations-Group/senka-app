/** A request over the limit gets a readable 413 and is not held in memory (bug hunt 2026-12-18, finding 6). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Daemon } from './daemon.ts';

test('an oversized JSON body and an oversized recording are answered with 413', async (t) => {
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-body-limit-'));
  const { port, close } = await new Daemon({ port: 0, stateRoot, providers: [], system: 't' }).start();
  t.after(async () => {
    await close();
    await rm(stateRoot, { recursive: true, force: true, maxRetries: 5 });
  });
  const big = new Uint8Array(33 * 1024 * 1024).fill(0x20);
  const post = (path: string, type: string, body: string | Uint8Array<ArrayBuffer>) =>
    fetch(`http://127.0.0.1:${port}${path}`, { method: 'POST', headers: { 'content-type': type }, body });

  const json = await post('/api/speak', 'application/json', big);
  assert.equal(json.status, 413);
  assert.deepEqual(await json.json(), { ok: false, error: 'The request is too large.' });
  assert.equal((await post('/api/transcribe', 'audio/webm', big)).status, 413);
  // Still up, and an ordinary malformed body is still the 400 it was.
  assert.equal((await post('/api/speak', 'application/json', '{')).status, 400);
});
