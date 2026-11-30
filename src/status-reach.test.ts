/**
 * /api/status must not call os.networkInterfaces() on every request: it is
 * synchronous, and on the owner's machine one call took seconds -- a CPU
 * profile of the live daemon (2026-09-29) found 44.5 s of 60 inside it, the
 * event loop 4-24 s late, and Copilot turns taking minutes.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Daemon } from './daemon.ts';

test('the reachable-address list is computed once and reused within the minute', async () => {
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-reach-'));
  const daemon = new Daemon({ port: 0, stateRoot, providers: [], system: 't' });
  const { close } = await daemon.start();
  try {
    const reach = (b: string) => (daemon as unknown as { reachable: (b: string) => readonly unknown[] }).reachable(b);
    const first = reach('0.0.0.0');
    assert.ok(first.length >= 1, 'loopback at least');
    // Same instance: nothing was recomputed.
    assert.equal(reach('0.0.0.0'), first);
    // Control: another bind is a different answer, not the cached one.
    assert.notEqual(reach('127.0.0.1'), first);
  } finally {
    await close();
  }
});

test('the status route reads the background snapshot, never reachableAddresses directly', async () => {
  const src = await readFile(join(process.cwd(), 'src', 'daemon.ts'), 'utf8');
  const calls = [...src.matchAll(/reachableAddresses\(/g)].length;
  // Exactly one call left: inside Daemon.reachable.
  assert.equal(calls, 1, `reachableAddresses( appears ${calls} times`);
  assert.match(src, /addresses: slow\.addresses/);
  assert.match(src, /const list = await statusAddresses\(bind\)/);
});
