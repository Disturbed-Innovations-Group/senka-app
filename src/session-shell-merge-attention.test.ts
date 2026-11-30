/**
 * A merge handed in from a shell in a session's own worktree keeps
 * sessionId 'external' on disk. Read as the session's (session-merge.ts
 * attributeShellMerges), it must not only replace the rail's old landing mark
 * but also make an otherwise finished session ask for the owner's attention.
 * Written by an independent verifier (2026-10-15, "Chat fajlovi dizajn").
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Daemon } from './daemon.ts';
import { Store } from './state.ts';
import type { MergeJob } from './merge-jobs.ts';
import { MergeTruthCache, ProductionTruthCache } from './session-merge.ts';

test('HTTP status marks a finished session as needing attention when its newer shell merge needs the owner', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'senka-shell-attention-'));
  let close: (() => Promise<void>) | undefined;
  t.after(async () => {
    try { await close?.(); } finally { await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
  });
  const stateRoot = join(root, 'state');
  const repo = join(root, 'repo');
  const work = join(root, 'session-worktree');
  await mkdir(repo, { recursive: true });
  await mkdir(work, { recursive: true });
  const store = new Store(stateRoot);
  const id = await store.create('Chat files design', repo, []);
  await store.append(id, {
    t: 'moved', at: '2026-10-15T09:00:00Z',
    workDir: work, branch: 'feat/chat-preview',
  });
  await store.append(id, {
    t: 'outcome', at: '2026-10-15T09:10:00Z',
    provider: 'gpt', status: 'done', report: 'The chat changes are ready.',
  });

  const old: MergeJob = {
    id: '33333333-0000-4000-8000-000000000001',
    repo, root: repo, where: work, sessionId: id, title: 'Earlier chat work',
    branch: 'feat/chat-old', tip: '1'.repeat(40), target: 'development',
    state: 'merged', words: 'Merged into development',
    at: '2026-10-14T09:00:00Z', updatedAt: '2026-10-14T09:00:00Z',
    dismissed: '2026-10-14T10:00:00Z', attempt: 0,
  };
  const shell: MergeJob = {
    id: '33333333-0000-4000-8000-000000000002',
    repo, root: repo, where: work, sessionId: 'external', title: 'New chat preview',
    branch: 'feat/chat-preview', tip: '2'.repeat(40), target: 'development',
    state: 'needs-owner', words: 'Waiting for the owner to resolve a conflict',
    reason: 'conflicts',
    at: '2026-10-15T09:20:00Z', updatedAt: '2026-10-15T09:20:00Z', attempt: 0,
  };
  await mkdir(join(stateRoot, 'merges'), { recursive: true });
  for (const job of [old, shell]) {
    await writeFile(join(stateRoot, 'merges', `${job.id}.json`), JSON.stringify(job), 'utf8');
  }

  const daemon = new Daemon({
    port: 0, stateRoot, providers: [], system: 'test',
    ownDir: repo, sweepStoppedMerges: false,
  });
  // Replace only repository measurements: the real store, attribution, status
  // handler and session-state decision are exercised over HTTP. No git is needed.
  const internal = daemon as unknown as {
    sessionRepos: { repoOf: (dir: string) => Promise<string | undefined> };
    mergeTruth: MergeTruthCache;
    productionTruth: ProductionTruthCache;
  };
  internal.sessionRepos.repoOf = async () => undefined;
  internal.mergeTruth = new MergeTruthCache(async () => ({ kind: 'open', tip: shell.tip }));
  internal.productionTruth = new ProductionTruthCache(async () => ({ kind: 'in', branch: 'main' }));
  await internal.mergeTruth.measureNow(shell);
  const started = await daemon.start();
  close = started.close;

  const response = await fetch(`http://127.0.0.1:${started.port}/api/status`);
  assert.equal(response.status, 200);
  const status = await response.json() as {
    sessions: {
      id: string; state: string; why?: string;
      merge?: { id: string; state: string; production?: string };
    }[];
  };
  const row = status.sessions.find((s) => s.id === id);
  assert.ok(row, 'the session is present in the real status response');
  assert.equal(row.merge?.id, shell.id, 'the newer shell job replaces the historical landing');
  assert.equal(row.merge?.state, 'needs-owner');
  assert.equal(row.merge?.production, undefined, 'the older production status does not describe this work');
  assert.deepEqual(
    { state: row.state, why: row.why },
    { state: 'attention', why: 'merge' },
    'a merge waiting on the owner must not leave the session marked done',
  );
});
