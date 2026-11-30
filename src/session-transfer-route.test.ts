/**
 * "Transfer this session" from a freshly started daemon.
 *
 * Measured 2026-11-02: a Stvorio session transferred to Senka left no record at
 * all. Until a turn runs, the daemon does not know the session's worktree, so
 * the route carried from the SHARED main checkout -- 1021 other sessions' files
 * there -- and refused. The session then kept naming the old repository.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';

import { Daemon } from './daemon.ts';
import { Store } from './state.ts';
import type { Provider } from './providers.ts';

const silent: Provider = {
  id: 'silent',
  capabilities: [],
  async send() {
    return { text: '', toolCalls: [], stop: 'end' as const };
  },
};

async function repo(prefix: string) {
  const dir = realpathSync.native(await mkdtemp(join(tmpdir(), prefix)));
  const g = (...args: string[]) => spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
  g('init', '-q', '-b', 'main');
  g('config', 'user.email', 't@t');
  g('config', 'user.name', 't');
  g('config', 'commit.gpgsign', 'false');
  await writeFile(join(dir, 'a.txt'), 'one', 'utf8');
  g('add', 'a.txt');
  g('commit', '-qm', 'first');
  g('branch', 'development');
  return { dir, g };
}

const same = (a: string, b: string) => resolve(a).toLowerCase() === resolve(b).toLowerCase();

test('transfer carries from the session\'s own worktree, not the dirty shared checkout, and the session then names the new repository', async () => {
  const own = await repo('senka-xfer-own-');
  const other = await repo('senka-xfer-other-');
  const wt = join(realpathSync.native(await mkdtemp(join(tmpdir(), 'senka-xfer-wt-'))), 'wt');
  own.g('worktree', 'add', '-q', '-b', 'wip/own', wt, 'development');
  const gw = (...args: string[]) => spawnSync('git', args, { cwd: wt, encoding: 'utf8' });
  await writeFile(join(wt, 'b.txt'), 'mine', 'utf8');
  gw('add', 'b.txt');
  gw('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'my work');
  // Another session's unsaved file in the shared main checkout.
  await writeFile(join(own.dir, 'theirs.txt'), 'not mine', 'utf8');

  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-xfer-state-'));
  const store = new Store(stateRoot);
  const id = await store.create('moving', own.dir, []);
  await store.append(id, { t: 'moved', at: new Date().toISOString(), workDir: wt, branch: 'wip/own' });

  // Started AFTER the move was written: it has never run a turn for this session.
  const daemon = new Daemon({ port: 0, stateRoot, providers: [silent], system: 'test system' });
  const { port, close } = await daemon.start();
  const base = `http://127.0.0.1:${port}`;
  try {
    const r = (await (await fetch(`${base}/api/session/${id}/transfer`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ repo: other.dir }),
    })).json()) as { ok: boolean; error?: string; repo?: string; dir?: string; branch?: string; files?: number; oldRemoved?: boolean };
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.files, 1, 'my one file travelled');
    assert.ok(r.repo !== undefined && same(r.repo, other.dir), `the answer names the new repository: ${String(r.repo)}`);
    const gt = (...args: string[]) => spawnSync('git', args, { cwd: r.dir, encoding: 'utf8' }).stdout;
    assert.match(gt('log', '-1', '--format=%s'), /transfer:/, 'one transfer commit in the target');
    assert.match(gt('ls-files'), /b\.txt/);

    const snap = (await (await fetch(`${base}/api/session/${id}`)).json()) as { workDir: string; branch: string | null; movedTo?: { dir: string } };
    assert.ok(snap.movedTo !== undefined && r.dir !== undefined && same(snap.movedTo.dir, r.dir), 'the session works there now');
    assert.equal(snap.branch, r.branch, 'and its branch is read from there, not from the old checkout');
    assert.ok(same(snap.workDir, other.dir), `the session now belongs to the new repository: ${snap.workDir}`);

    assert.equal(r.oldRemoved, true, JSON.stringify(r));
    assert.equal(existsSync(wt), false, 'the old worktree is gone');
    assert.equal(own.g('branch', '--list', 'wip/own').stdout.trim(), '', 'and its branch');
    assert.equal(existsSync(join(own.dir, 'theirs.txt')), true, "the shared checkout's other files are untouched");
  } finally {
    await close();
  }
});
