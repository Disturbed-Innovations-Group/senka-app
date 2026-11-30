/**
 * The rail must be told about every stop, through the real status route.
 *
 * Measured 2026-11-19 on the live log: 86 of 261 turns that stopped for an
 * approval were followed by the daemon's own `auto-commit-skipped` note, and
 * the status row then read that note as the session's state -- an idle ring
 * and no Approve. A turn with no worker left read idle too, and a turn that
 * hung sent nothing at all. One word per stop (`stop`), on while it waits and
 * off the moment work goes on.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Daemon } from './daemon.ts';
import { Store } from './state.ts';
import { QUIET_MS } from './session-state.ts';

test('HTTP status names every stop, drops it when work goes on, and says a silent turn', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'senka-stop-alert-'));
  let close: (() => Promise<void>) | undefined;
  t.after(async () => {
    try { await close?.(); } finally { await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
  });
  const stateRoot = join(root, 'state');
  const repo = join(root, 'repo');
  await mkdir(repo, { recursive: true });
  const store = new Store(stateRoot);
  const at = '2026-11-19T09:00:00Z';
  const outcome = (status: string, provider = 'gpt') => ({ t: 'outcome' as const, at, provider, status, report: `ended ${status}` });

  // The lost approval, exactly as the live log has it: the turn's ending, then the note.
  const blocked = await store.create('Waits for a yes', repo, []);
  await store.append(blocked, outcome('blocked'));
  await store.append(blocked, { t: 'approval', at, fingerprint: 'f', reason: 'deleting a folder', call: 'bash:{}', granted: false });
  await store.append(blocked, outcome('auto-commit-skipped', 'auto-commit'));
  const noWorker = await store.create('Nobody could take it', repo, []);
  await store.append(noWorker, outcome('all_unavailable', '-'));
  const fine = await store.create('Finished', repo, []);
  await store.append(fine, outcome('done'));

  const daemon = new Daemon({ port: 0, stateRoot, providers: [], system: 'test', ownDir: repo, sweepStoppedMerges: false });
  const internal = daemon as unknown as {
    sessionRepos: { repoOf: (dir: string) => Promise<string | undefined> };
    busy: Set<string>;
    lastBeat: Map<string, number>;
    broadcast: (id: string, e: unknown) => void;
  };
  internal.sessionRepos.repoOf = async () => undefined;
  const started = await daemon.start();
  close = started.close;

  const row = async (id: string) => {
    const response = await fetch(`http://127.0.0.1:${started.port}/api/status`);
    assert.equal(response.status, 200);
    const status = await response.json() as { sessions: { id: string; state: string; why?: string; stop?: string; quietMin?: number }[] };
    const r = status.sessions.find((s) => s.id === id);
    assert.ok(r, 'the session is in the status response');
    return { state: r.state, why: r.why, stop: r.stop, quietMin: r.quietMin };
  };

  assert.deepEqual(await row(blocked), { state: 'attention', why: 'approval', stop: 'approval', quietMin: undefined }, 'the note after it does not hide the approval');
  assert.deepEqual(await row(noWorker), { state: 'attention', why: 'no-worker', stop: 'no-worker', quietMin: undefined });
  assert.deepEqual(await row(fine), { state: 'done', why: undefined, stop: undefined, quietMin: undefined }, 'finished work raises nothing');

  // Work goes on: the alert is gone at once.
  internal.busy.add(blocked);
  internal.broadcast(blocked, { type: 'text', detail: 'working' });
  assert.deepEqual(await row(blocked), { state: 'running', why: undefined, stop: undefined, quietMin: undefined });

  // The turn still counts as running but has not been heard from: said, as that.
  internal.lastBeat.set(blocked, Date.now() - QUIET_MS - 2 * 60_000);
  assert.deepEqual(await row(blocked), { state: 'running', why: undefined, stop: 'quiet', quietMin: 17 });

  // One event from it and it is no longer quiet.
  internal.broadcast(blocked, { type: 'result', detail: 'the tool came back' });
  assert.equal((await row(blocked)).stop, undefined);

  // A turn never heard from in this daemon's life is not called quiet.
  internal.busy.add(fine);
  assert.equal((await row(fine)).stop, undefined);
  internal.busy.delete(fine);

  // The turn ends where it began: still waiting for the yes.
  internal.busy.delete(blocked);
  assert.equal((await row(blocked)).stop, 'approval');
});
