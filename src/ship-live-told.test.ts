/**
 * Owner, 2026-11-03: the rail showed "in production" in green while the
 * session itself never said "Ship it succeeded" -- the work had gone live
 * through another session's ship it. The session now hears it from the same
 * measurement the rail reads, once per landing.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Daemon } from './daemon.ts';
import { Store } from './state.ts';
import type { MergeJob } from './merge-jobs.ts';

test('a landing measured in production tells its session "Ship it succeeded" once', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'senka-ship-live-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const stateRoot = join(root, 'state');
  const repo = join(root, 'repo');
  await mkdir(repo, { recursive: true });
  const store = new Store(stateRoot);
  const id = await store.create('Ship badge', repo, []);
  // An older success, from before this landing, does not count for it.
  await store.append(id, { t: 'outcome', at: '2026-11-01T09:00:00Z', provider: 'merge', status: 'merge-landed', report: 'Ship it succeeded -- production is updated (older work).' });
  const daemon = new Daemon({ port: 0, stateRoot, providers: [], system: 'test', ownDir: repo, sweepStoppedMerges: false });
  const internal = daemon as unknown as { tellLive: (job: MergeJob, tip: string) => Promise<void> };
  const job: MergeJob = {
    id: '44444444-0000-4000-8000-000000000001',
    repo, root: repo, where: repo, sessionId: id, title: 'Ship badge',
    branch: 'feat/ship-badge', tip: 'a'.repeat(40), target: 'development',
    state: 'merged', words: 'Merged into development',
    at: '2026-11-03T09:00:00Z', updatedAt: '2026-11-03T09:00:00Z', attempt: 0,
  };
  const successes = async () => {
    const snap = await store.load(id);
    const out: string[] = [];
    for (const r of snap?.records ?? []) if (r.t === 'outcome' && r.report.startsWith('Ship it succeeded') && r.at > job.updatedAt) out.push(r.report);
    return out;
  };

  await internal.tellLive(job, job.tip);
  const told = await successes();
  assert.equal(told.length, 1, 'confirmed live: the session says Ship it succeeded');
  assert.match(told[0] ?? '', /feat\/ship-badge at aaaaaaaa/, 'naming the commit that is live');
  await internal.tellLive(job, job.tip);
  assert.equal((await successes()).length, 1, 'told once, also after a restart re-measures it');

  await internal.tellLive({ ...job, sessionId: 'external' }, job.tip);
  assert.equal((await successes()).length, 1, 'a merge with no session tells nobody');
});
