/**
 * The proof TODO -243 asked for: a rejection recorded by one process is in
 * `/api/status` of the NEXT one. Unit tests cover the file; this boots a real
 * Daemon on a state folder an earlier process left behind.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Daemon } from './daemon.ts';
import type { Provider } from './providers.ts';
import { appendUnhandled, unhandledRejectionHandler, EARLY_MS, UNHANDLED_FILE } from './unhandled.ts';

const provider: Provider = {
  id: 'stub',
  label: 'STUB',
  capabilities: ['shell'],
  async send() {
    return { text: 'ok', toolCalls: [], stop: 'end' as const };
  },
};

test('a rejection that restarted the previous process is in the next one\'s /api/status', async (t) => {
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-unhandled-'));
  t.after(() => rm(stateRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

  // The previous process: past its first minute, a stray rejection, exit 75.
  const codes: number[] = [];
  unhandledRejectionHandler({
    bootedAt: Date.now() - EARLY_MS - 5_000,
    now: Date.now,
    log: () => {},
    exit: (c) => codes.push(c),
    record: appendUnhandled(join(stateRoot, UNHANDLED_FILE)),
  })(new Error('forgotten catch in a background job'));
  assert.deepEqual(codes, [75]);

  // The next process.
  const daemon = new Daemon({ port: 0, stateRoot, providers: [provider], system: 'test' });
  const { port, close } = await daemon.start();
  // Bounded (TODO -289): in the full suite this file twice never finished --
  // 2400 s and 3600 s -- while alone it takes 4 s. A hook has no timeout of its
  // own, so a close() that never resolves held the whole proof. Now it fails
  // here, by name, and --test-force-exit ends any handle left behind.
  t.after(close, { timeout: 30_000 });

  const s = (await fetch(`http://127.0.0.1:${port}/api/status`).then((r) => r.json())) as { startupProblems?: string[] };
  const line = (s.startupProblems ?? []).find((p) => p.includes('unhandled rejection'));
  assert.ok(line !== undefined, `startupProblems: ${JSON.stringify(s.startupProblems)}`);
  assert.match(line, /^1 unhandled rejection restarted or stopped the daemon in the last 24 h \(last .+, exit 75\): Error: forgotten catch in a background job/);
});

test('a clean state folder adds nothing to /api/status', async (t) => {
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-unhandled-'));
  t.after(() => rm(stateRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const daemon = new Daemon({ port: 0, stateRoot, providers: [provider], system: 'test' });
  const { port, close } = await daemon.start();
  t.after(close, { timeout: 30_000 });
  const s = (await fetch(`http://127.0.0.1:${port}/api/status`).then((r) => r.json())) as { startupProblems?: string[] };
  assert.equal((s.startupProblems ?? []).some((p) => p.includes('unhandled')), false);
});
