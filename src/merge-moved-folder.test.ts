/**
 * A merge goes from the folder that holds the branch, read at enqueue time.
 *
 * Measured 2026-10-05: a turn built its submit_merge route at turn start, in
 * the shared checkout; Senka moved the session into its own worktree at the
 * first write; the merge then ran from the shared checkout, which holds the
 * integration branch, and the orchestrator refused it (exit 40) -- three times,
 * because "try again" copied the failed job's folder.
 *
 * Real git and a real daemon; mq.ps1 is a stand-in that fails, since only the
 * folder the new job records is under test.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

import { Daemon } from './daemon.ts';
import { Store } from './state.ts';

test('"try again" on a job from the shared checkout merges from the folder the session moved to', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-moved-'));
  const g = (...args: string[]) => spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
  g('init', '-q', '-b', 'development');
  g('config', 'user.email', 't@t');
  g('config', 'user.name', 't');
  g('config', 'commit.gpgsign', 'false');
  await writeFile(join(dir, 'a.txt'), 'a', 'utf8');
  g('add', '.');
  g('commit', '-qm', 'base');
  const wt = join(await mkdtemp(join(tmpdir(), 'senka-moved-wt-')), 'session');
  g('worktree', 'add', '-q', '-b', 'wip/session-x', wt);
  await writeFile(join(wt, 'b.txt'), 'b', 'utf8');
  spawnSync('git', ['add', '.'], { cwd: wt });
  spawnSync('git', ['commit', '-qm', 'work'], { cwd: wt });
  const tip = String(spawnSync('git', ['rev-parse', 'HEAD'], { cwd: wt, encoding: 'utf8' }).stdout).trim();

  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-moved-state-'));
  const store = new Store(stateRoot);
  // Created in the shared checkout, then moved -- the order a real session has.
  const sid = await store.create('work', dir, []);
  await store.append(sid, { t: 'moved', at: new Date().toISOString(), workDir: wt, branch: 'wip/session-x' });
  // ...and moved on again, to another branch: the session's folder is no
  // longer the one holding the branch being merged (silent-failure review).
  const wt2 = join(await mkdtemp(join(tmpdir(), 'senka-moved-wt2-')), 'next');
  g('worktree', 'add', '-q', '-b', 'wip/session-y', wt2);
  await store.append(sid, { t: 'moved', at: new Date().toISOString(), workDir: wt2, branch: 'wip/session-y' });

  // The job the stale route left behind: the shared checkout as its folder.
  const stale = '11111111-2222-3333-4444-555555555555';
  await mkdir(join(stateRoot, 'merges'), { recursive: true });
  await writeFile(join(stateRoot, 'merges', `${stale}.json`), JSON.stringify({
    id: stale, repo: join(dir, '.git').toLowerCase(), root: dir, where: dir, sessionId: sid, title: 'work',
    branch: 'wip/session-x', tip, target: 'development', state: 'failed', words: 'could not finish',
    at: new Date().toISOString(), updatedAt: new Date().toISOString(), attempt: 0, reason: 'mq.ps1 exit 40',
  }), 'utf8');

  const mq = join(stateRoot, 'mq.ps1');
  await writeFile(mq, "Write-Output 'fallback nema mq-home.txt'; if ($args[0] -eq 'which') { exit 0 }; exit 1\n", 'utf8');
  const live = await mkdtemp(join(tmpdir(), 'senka-moved-live-'));
  const daemon = new Daemon({ port: 0, stateRoot, providers: [], system: 't', mqScriptPath: mq, ownDir: live });
  const { port, close } = await daemon.start();
  try {
    const r = (await (await fetch(`http://127.0.0.1:${port}/api/merge-jobs/${stale}/retry`, { method: 'POST' })).json()) as Record<string, unknown>;
    assert.equal(r['ok'], true, JSON.stringify(r));
    const again = JSON.parse(await readFile(join(stateRoot, 'merges', `${String(r['jobId'])}.json`), 'utf8')) as { where: string };
    // realpath: tmpdir() may be the 8.3 short form (KORISN~1), git reports the long one.
    assert.equal(realpathSync.native(again.where), realpathSync.native(wt),'the new job merges from the folder holding wip/session-x -- not the shared checkout, not the session\'s later folder');
  } finally {
    await close();
  }
});
