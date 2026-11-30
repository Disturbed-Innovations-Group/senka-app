/**
 * TODO -351: the model's own merge request (submit_merge) is not the owner's
 * hand. While the supervisor holds a session's work, a job it queued would be
 * newer than the hold, and the merge queue would land it as if the owner had
 * pressed merge. So the tool refuses, and says why; without a hold it queues
 * as before.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

import { Daemon } from './daemon.ts';
import { Store } from './state.ts';
import type { Provider, Turn } from './providers.ts';

/** main + feat/x committed in its own worktree; origin/HEAD declares main. */
async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'senka-hsm-'));
  const g = (...args: string[]) => spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
  g('init', '-q', '-b', 'main');
  g('config', 'user.email', 't@t');
  g('config', 'user.name', 't');
  g('config', 'commit.gpgsign', 'false');
  await writeFile(join(dir, 'a.txt'), 'base\n', 'utf8');
  g('add', 'a.txt');
  g('commit', '-qm', 'base');
  g('branch', 'feat/x');
  const bare = join(await mkdtemp(join(tmpdir(), 'senka-hsm-origin-')), 'origin.git');
  spawnSync('git', ['clone', '-q', '--bare', dir, bare]);
  g('remote', 'add', 'origin', bare);
  g('fetch', '-q', 'origin');
  g('remote', 'set-head', 'origin', 'main');
  g('checkout', '-q', '--detach');
  const work = join(await mkdtemp(join(tmpdir(), 'senka-hsm-wt-')), 'x');
  g('worktree', 'add', '-q', work, 'feat/x');
  await writeFile(join(work, 'a.txt'), 'from the branch\n', 'utf8');
  spawnSync('git', ['commit', '-qam', 'feat: x'], { cwd: work });
  return { work };
}

/** Calls submit_merge once, then finishes; keeps what the tool answered. */
function merger(seen: string[]): Provider {
  return {
    id: 'alpha',
    capabilities: ['shell', 'repo', 'write'],
    async send(messages): Promise<Turn> {
      const last = messages[messages.length - 1];
      if (last?.role === 'tool') {
        seen.push(String(last.content));
        return { text: '', toolCalls: [{ id: 'd', name: 'done', input: { report: 'asked for the merge' } }], stop: 'tools' };
      }
      return { text: '', toolCalls: [{ id: 'm', name: 'submit_merge', input: { branch: 'feat/x' } }], stop: 'tools' };
    },
  };
}

async function turn(held: boolean): Promise<{ seen: string[]; jobs: number }> {
  const f = await fixture();
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-hsm-state-'));
  const seen: string[] = [];
  // The queue never reaches mq here when held; when not held the job may fail
  // on this fake path -- what is measured is only whether it was queued.
  const daemon = new Daemon({ port: 0, stateRoot, providers: [merger(seen)], system: 't', mqScriptPath: join(stateRoot, 'no-mq.ps1') });
  const { port, close } = await daemon.start();
  const base = `http://127.0.0.1:${port}`;
  try {
    const store = new Store(stateRoot);
    const sid = await store.create('x', f.work, []);
    await fetch(`${base}/api/session/${sid}/mode`, { method: 'POST', headers: { 'content-type': 'application/json', connection: 'close' }, body: JSON.stringify({ autoMerge: false }) });
    if (held) {
      await store.append(sid, { t: 'supervisor', at: new Date().toISOString(), stage: 'review', verdict: 'FIX', text: '1. fix it' });
      await store.append(sid, { t: 'outcome', at: new Date().toISOString(), provider: 'supervisor', status: 'fix-skipped', report: 'fix round 1 not started' });
    }
    await fetch(`${base}/api/session/${sid}/send`, { method: 'POST', headers: { 'content-type': 'application/json', connection: 'close' }, body: JSON.stringify({ text: 'merge it' }) });
    const status = (await (await fetch(`${base}/api/status`, { headers: { connection: 'close' } })).json()) as { sessions: { id: string; merge?: unknown }[] };
    return { seen, jobs: status.sessions.filter((s) => s.id === sid && s.merge !== undefined).length };
  } finally {
    await close();
  }
}

/** `mq.ps1 merge` from the session's own folder: POST /api/merge/folder, recorded as 'external'. */
async function fromShell(held: boolean): Promise<{ state: string; reason?: string }> {
  const f = await fixture();
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-hsm-state-'));
  const daemon = new Daemon({ port: 0, stateRoot, providers: [], system: 't', mqScriptPath: join(stateRoot, 'no-mq.ps1') });
  const { port, close } = await daemon.start();
  const base = `http://127.0.0.1:${port}`;
  const post = (p: string, b: unknown) => fetch(`${base}${p}`, { method: 'POST', headers: { 'content-type': 'application/json', connection: 'close' }, body: JSON.stringify(b) });
  try {
    const store = new Store(stateRoot);
    const sid = await store.create('x', f.work, []);
    await post(`/api/session/${sid}/mode`, { autoMerge: false });
    if (held) await store.append(sid, { t: 'outcome', at: new Date().toISOString(), provider: 'supervisor', status: 'rejected', report: 'no' });
    const r = (await (await post('/api/merge/folder', { dir: f.work })).json()) as { ok?: boolean; jobId?: string; error?: string };
    assert.ok(typeof r.jobId === 'string', JSON.stringify(r));
    for (const t0 = Date.now(); Date.now() - t0 < 60_000; ) {
      const j = (await (await fetch(`${base}/api/merge-jobs/${r.jobId}`, { headers: { connection: 'close' } })).json()) as { job?: { state: string; reason?: string }; state?: string; reason?: string };
      const job = j.job ?? (j as { state: string; reason?: string });
      if (['merged', 'already-merged', 'needs-owner', 'failed'].includes(job.state)) return job;
      await new Promise((res) => setTimeout(res, 200));
    }
    throw new Error('the job never ended');
  } finally {
    await close();
  }
}

test('mq.ps1 from a held session\'s own folder (external) stops before landing, and says whose hold', async () => {
  const job = await fromShell(true);
  assert.equal(job.state, 'needs-owner', JSON.stringify(job));
  assert.match(job.reason ?? '', /merged from a shell in the folder of session .* rejected -- only the owner can land it now/);
});

test('control: the same shell merge without a hold is not stopped by the hold check', async () => {
  const job = await fromShell(false);
  // It goes on to land through mq (a fake path here) -- whatever ends it, it is not the hold.
  assert.doesNotMatch(job.reason ?? '', /only the owner can land it now/, JSON.stringify(job));
});

test('submit_merge is refused while the supervisor holds the work, and the model is told why', async () => {
  const { seen, jobs } = await turn(true);
  assert.equal(jobs, 0, 'no merge job');
  assert.match(seen.join('\n'), /not queued: the supervisor asked for fixes that are not answered yet/);
});

test('control: without a hold, submit_merge queues the merge as before', async () => {
  const { seen, jobs } = await turn(false);
  assert.match(seen.join('\n'), /queued the merge of feat\/x/, seen.join('\n'));
  assert.equal(jobs, 1);
});
