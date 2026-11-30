/**
 * The merge list's "all" tick: every repository's merges, its own jobq queue
 * and its merge lock, with no session picked and with a session whose folder
 * is no git repository (owner's ask 2026-11-21).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

import { Daemon } from './daemon.ts';
import { Store } from './state.ts';
import type { Provider } from './providers.ts';

const stub: Provider = { id: 'claude', capabilities: ['shell'], async send() { return { text: '', toolCalls: [], stop: 'end' as const }; } };

/** A repository with a merge lock held by a person, a merge record of the daemon, and optionally its own jobq queue. */
async function repo(name: string, stateRoot: string, withQueue: boolean) {
  const root = await mkdtemp(join(tmpdir(), `senka-all-${name}-`));
  spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: root });
  const orch = join(root, '.git', 'merge-orchestrator');
  await mkdir(join(orch, 'lock'), { recursive: true });
  await writeFile(join(orch, 'lock', 'owner.json'), JSON.stringify({ branch: `feat/lock-${name}`, phase: 'proof', heldBy: 'human' }), 'utf8');
  if (withQueue) {
    await mkdir(join(root, 'scripts'), { recursive: true });
    await writeFile(join(root, 'scripts', 'jobq.ps1'), '', 'utf8');
    await mkdir(join(orch, 'jobs'), { recursive: true });
    await writeFile(join(orch, 'jobs', '0001-x.json'), JSON.stringify({ jobId: `q-${name}`, type: 'merge', state: 'queued', seq: 1, branch: `feat/queued-${name}`, attempts: 0 }), 'utf8');
  }
  const at = '2026-11-21T10:00:00Z';
  const job = {
    id: `job-${name}`, repo: name, root, where: root, sessionId: 's', title: name, branch: `feat/${name}`, tip: 'abc', target: 'main',
    state: 'failed', words: 'failed', at, updatedAt: at, attempt: 0,
  };
  await mkdir(join(stateRoot, 'merges'), { recursive: true });
  await writeFile(join(stateRoot, 'merges', `${job.id}.json`), JSON.stringify(job), 'utf8');
  return root;
}

test('all: no session, and a session in a folder that is no git repository, list every repository with its queue and lock', async () => {
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-all-state-'));
  await repo('alpha', stateRoot, false);
  await repo('stv', stateRoot, true);
  const plain = await mkdtemp(join(tmpdir(), 'senka-all-plain-'));
  const daemon = new Daemon({ port: 0, stateRoot, providers: [stub], system: 't' });
  const { port, close } = await daemon.start();
  const get = async (q: string) => (await (await fetch(`http://127.0.0.1:${port}/api/jobs${q}`)).json()) as {
    jobs: Array<{ branch: string; repoName?: string }>;
    otherLocks?: Array<{ repoName: string; lock: { branch: string } }>;
  };
  try {
    const id = await new Store(stateRoot).create('plain', plain, []);
    for (const [label, q] of [['(a) no session', '?all=1'], ['(b) not a git folder', `?session=${id}&all=1`]] as const) {
      const a = await get(q);
      const branches = a.jobs.map((j) => j.branch);
      assert.ok(branches.includes('feat/alpha') && branches.includes('feat/stv'), `${label}: both repositories' merges`);
      // (c) the other repository's own queue, tagged with its name
      assert.ok(a.jobs.some((j) => j.branch === 'feat/queued-stv' && j.repoName?.includes('-stv-')), `${label}: stv's own jobq job, named`);
      assert.deepEqual(a.otherLocks?.map((l) => `${l.lock.branch}`).sort(), ['feat/lock-alpha', 'feat/lock-stv'], `${label}: both locks, named`);
    }
    assert.deepEqual((await get('')).otherLocks ?? [], [], 'without all nothing is added');
  } finally {
    await close();
  }
});
