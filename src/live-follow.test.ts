/**
 * The live daemon's folder is never merged into; it follows.
 *
 * Measured 2026-09-27: `main` checked out in senka-wt/live, mq.ps1 merged into
 * it, and a conflict left the running daemon's own folder mid-merge twice in
 * one day. Real git repositories throughout; the last two tests use the
 * owner's real mq.ps1 because what is under test is where a real merge lands.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

import { followDetached, followInOrder, describeFollow, sameDir } from './live-follow.ts';
import { Daemon } from './daemon.ts';
import { Store } from './state.ts';
import type { Provider } from './providers.ts';

type G = (...args: string[]) => ReturnType<typeof spawnSync>;
const at = (g: G, ref = 'HEAD') => String(g('rev-parse', ref).stdout).trim();

async function repo(prefix: string): Promise<{ dir: string; g: G }> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  const g: G = (...args) => spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
  g('init', '-q', '-b', 'main');
  g('config', 'user.email', 't@t');
  g('config', 'user.name', 't');
  g('config', 'commit.gpgsign', 'false');
  await writeFile(join(dir, 'a.txt'), 'one', 'utf8');
  g('add', 'a.txt');
  g('commit', '-qm', 'first');
  g('branch', 'development');
  g('branch', 'feat/x');
  return { dir, g };
}

/**
 * A repository whose ONLY long-lived branch is `development` -- so it is also the
 * production branch, and the live folder follows it. Since 2026-10-06 the live
 * daemon follows the production branch only: where `main` also exists, a merge
 * into `development` leaves the running system where it is until it is shipped.
 */
async function devOnlyRepo(prefix: string): Promise<{ dir: string; g: G }> {
  const r = await repo(prefix);
  r.g('checkout', '-q', '--detach');
  r.g('branch', '-D', 'main');
  return r;
}

/** A worktree of `r` at `ref`; detached when asked, like the live folder. */
async function worktree(r: { g: G }, ref: string, detached = false): Promise<{ dir: string; g: G }> {
  const dir = join(await mkdtemp(join(tmpdir(), 'senka-lf-wt-')), 'w');
  r.g('worktree', 'add', '-q', ...(detached ? ['--detach'] : []), dir, ref);
  return { dir, g: (...args) => spawnSync('git', args, { cwd: dir, encoding: 'utf8' }) };
}

async function commitIn(w: { dir: string; g: G }, file: string, text: string): Promise<void> {
  await writeFile(join(w.dir, file), text, 'utf8');
  w.g('add', file);
  w.g('commit', '-qm', `${file}: ${text}`);
}

const silent: Provider = {
  id: 'silent',
  capabilities: [],
  async send() {
    return { text: '', toolCalls: [], stop: 'end' as const };
  },
};

test('sameDir compares folders the way Windows does, 8.3 short names included', async () => {
  assert.equal(sameDir('C:\\Users\\a\\senka-wt\\live', 'c:/users/A/senka-wt/live/'), true);
  assert.equal(sameDir('C:\\Users\\a\\senka-wt\\live', 'C:\\Users\\a\\senka-wt\\live2'), false);
  // tmpdir() is spelled with the 8.3 short name on this machine; realpath is not.
  const d = await mkdtemp(join(tmpdir(), 'senka-lf-83-'));
  const { realpathSync } = await import('node:fs');
  assert.equal(sameDir(d, realpathSync.native(d)), true);
});

test('a detached, clean folder follows the branch; one on a branch or with changes is refused, with a reason', async () => {
  const r = await repo('senka-lf-unit-');
  const live = await worktree(r, 'development', true);
  const dev = await worktree(r, 'development');
  await commitIn(dev, 'b.txt', 'new');

  const moved = await followDetached(live.dir, 'development');
  assert.equal(moved.moved, true, describeFollow(moved));
  assert.equal(at(live.g), at(r.g, 'development'));
  assert.equal(String(live.g('branch', '--show-current').stdout).trim(), '', 'still detached');

  const again = await followDetached(live.dir, 'development');
  assert.equal(again.moved, false);
  assert.equal(!again.moved && again.current, true, 'already at the tip is not a refusal');

  await commitIn(dev, 'c.txt', 'newer');
  await writeFile(join(live.dir, 'a.txt'), 'someone is editing here', 'utf8');
  const dirty = await followDetached(live.dir, 'development');
  assert.equal(dirty.moved, false);
  assert.match(describeFollow(dirty), /NOT moved: .*uncommitted changes/);

  const onBranch = await followDetached(dev.dir, 'development');
  assert.match(describeFollow(onBranch), /NOT moved: .*is on branch development/);
});

test('follows of one folder run in order and end at the tip, however they overlap', async () => {
  const r = await repo('senka-lf-order-');
  const live = await worktree(r, 'development', true);
  const dev = await worktree(r, 'development');
  await commitIn(dev, 'b.txt', 'one');
  const first = followInOrder(live.dir, 'development');
  await commitIn(dev, 'c.txt', 'two');
  const second = followInOrder(live.dir, 'development');
  await Promise.all([first, second]);
  assert.equal(at(live.g), at(r.g, 'development'), 'the live folder ends at the newest tip');
});

test('a second follow of the same folder does not start while the first is still running', async () => {
  // Discriminating, not lucky: the first follow is held open by a gate, and
  // the second must not have begun until the gate is released.
  const dir = await mkdtemp(join(tmpdir(), 'senka-lf-gate-'));
  const log: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let calls = 0;
  const fake = async (): Promise<import('./live-follow.ts').Follow> => {
    const n = ++calls;
    log.push(`start ${n}`);
    if (n === 1) await gate;
    log.push(`end ${n}`);
    return { moved: false, current: true, at: `sha${n}` };
  };
  const a = followInOrder(dir, 'main', fake);
  const b = followInOrder(dir, 'main', fake);
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(log, ['start 1'], 'the second follow waits for the first');
  release();
  await Promise.all([a, b]);
  assert.deepEqual(log, ['start 1', 'end 1', 'start 2', 'end 2']);
});

test('a merge that changes package.json says npm install is needed', async () => {
  const r = await repo('senka-lf-deps-');
  const live = await worktree(r, 'development', true);
  const dev = await worktree(r, 'development');
  await commitIn(dev, 'package.json', '{"dependencies":{"x":"1"}}');
  const f = await followDetached(live.dir, 'development');
  assert.equal(f.moved && f.reinstall, true);
  assert.match(describeFollow(f), /npm install/);

  await commitIn(dev, 'd.txt', 'no deps');
  const g = await followDetached(live.dir, 'development');
  assert.equal(g.moved && g.reinstall, false);
  assert.doesNotMatch(describeFollow(g), /npm install/);
});

test('submit_merge re-checks the guard at merge time, not only when the turn started', async () => {
  const { execute } = await import('./tools.ts');
  const dir = await mkdtemp(join(tmpdir(), 'senka-lf-prep-'));
  const mq = join(dir, 'mq.ps1');
  const ran = join(dir, 'ran.txt');
  await writeFile(mq, `Set-Content -Path '${ran}' -Value x; exit 0\n`, 'utf8');
  const r = await execute({ tool: 'submit_merge', input: { branch: 'feat/x' } }, { workDir: dir, scope: [] }, undefined, undefined, {
    script: mq,
    dir,
    target: 'main',
    prepare: async () => ({ error: 'the live daemon runs from X, which holds main' }),
  });
  assert.equal(r.ok, false);
  if (r.ok || 'needsApproval' in r || 'needsReview' in r) return;
  assert.match(r.error, /live daemon runs from/);
  assert.equal(existsSync(ran), false, 'mq.ps1 was never run');
});

test('the merge button refuses to merge into the daemon\'s own folder, and never runs mq.ps1', async () => {
  const r = await repo('senka-lf-guard-');
  const live = await worktree(r, 'development');   // the old shape: live HOLDS the branch
  const work = await worktree(r, 'feat/x');
  const tools = await mkdtemp(join(tmpdir(), 'senka-lf-tools-'));
  const mqLog = join(tools, 'mq.log');
  const mq = join(tools, 'mq.ps1');
  await writeFile(mq, `Add-Content -Path '${mqLog}' -Value ran\r\nWrite-Output 'MERGE-OVANO'\r\n`, 'utf8');

  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-lf-state-'));
  const daemon = new Daemon({ port: 0, stateRoot, providers: [silent], system: 't', mqScriptPath: mq, ownDir: live.dir });
  const { port, close } = await daemon.start();
  try {
    const id = await new Store(stateRoot).create('g', work.dir, []);
    const res = (await (await fetch(`http://127.0.0.1:${port}/api/session/${id}/merge`, { method: 'POST' })).json()) as Record<string, unknown>;
    assert.equal(res['ok'], false, JSON.stringify(res));
    assert.match(String(res['error']), /live daemon runs from .*checkout --detach development/);
    assert.equal(existsSync(mqLog), false, 'mq.ps1 was never run');
  } finally {
    await close();
  }
});

const REAL_MQ = join(homedir(), '.claude', 'bin', 'mq.ps1');
const noMq = !existsSync(REAL_MQ) && 'no ~/.claude/bin/mq.ps1 on this machine';
/** How long one real mq.ps1 merge job may take before the test gives up on it. */
const MERGE_BUDGET_MS = 300_000;

async function mergeButton(workDir: string, ownDir: string): Promise<Record<string, unknown>> {
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-lf-state-'));
  const daemon = new Daemon({ port: 0, stateRoot, providers: [silent], system: 't', mqScriptPath: REAL_MQ, ownDir });
  const { port, close } = await daemon.start();
  try {
    const id = await new Store(stateRoot).create('m', workDir, []);
    const base = `http://127.0.0.1:${port}`;
    const r = (await (await fetch(`${base}/api/session/${id}/merge`, { method: 'POST' })).json()) as Record<string, unknown>;
    if (r['queued'] !== true) return r;
    // The button queues; the outcome is the job's.
    const until = Date.now() + MERGE_BUDGET_MS;
    while (Date.now() < until) {
      const j = (await (await fetch(`${base}/api/merge-jobs/${String(r['jobId'])}`)).json()) as Record<string, unknown>;
      if (['merged', 'already-merged', 'needs-owner', 'failed'].includes(String(j['state']))) {
        return { ...r, ...j, ok: j['state'] === 'merged' || j['state'] === 'already-merged' };
      }
      await new Promise((res) => setTimeout(res, 100));
    }
    throw new Error('merge job did not finish');
  } finally {
    await close();
  }
}

test('a clean merge lands and the detached live folder moves onto the new tip', { skip: noMq }, async () => {
  const r = await devOnlyRepo('senka-lf-clean-');
  const live = await worktree(r, 'development', true);
  const work = await worktree(r, 'feat/x');
  await commitIn(work, 'x.txt', 'feature');

  const res = await mergeButton(work.dir, live.dir);
  assert.equal(res['ok'], true, JSON.stringify(res));
  assert.equal(r.g('merge-base', '--is-ancestor', 'feat/x', 'development').status, 0, 'feat/x is in development');
  assert.equal(at(live.g), at(r.g, 'development'), 'live follows the new tip');
  assert.match(String(res['live']), /live folder moved/);
  assert.equal(await readFile(join(live.dir, 'x.txt'), 'utf8'), 'feature', 'the merged file is in the live folder');
});

test('with a production branch beside it, a merge into development leaves the live folder where it is', { skip: noMq }, async () => {
  const r = await repo('senka-lf-staysput-');
  const live = await worktree(r, 'main', true);
  const before = at(live.g);
  const work = await worktree(r, 'feat/x');
  await commitIn(work, 'x.txt', 'feature');

  const res = await mergeButton(work.dir, live.dir);
  assert.equal(res['ok'], true, JSON.stringify(res));
  assert.equal(r.g('merge-base', '--is-ancestor', 'feat/x', 'development').status, 0, 'feat/x is in development');
  assert.equal(at(live.g), before, 'the running system did not move');
  assert.match(String(res['live']), /stays on main; it follows development only when that is shipped/);
});

// Two merges settle in a row, each with its own budget; the suite-wide
// --test-timeout must not cut that short with a less clear message.
test('after a merge moves the live folder, the daemon restarts itself -- once, and only when nothing is running', { skip: noMq, timeout: 2 * MERGE_BUDGET_MS + 60_000 }, async () => {
  const r = await devOnlyRepo('senka-lf-restart-');
  const live = await worktree(r, 'development', true);
  const work = await worktree(r, 'feat/x');
  await commitIn(work, 'x.txt', 'feature');
  // A second merge queued behind the first: the restart the first one plans
  // must wait for this one too, or it would cut it off halfway.
  r.g('branch', 'feat/y', 'development');
  const work2 = await worktree(r, 'feat/y');
  await commitIn(work2, 'y.txt', 'second');

  const exits: number[] = [];
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-lf-state-'));
  const daemon = new Daemon({
    port: 0, stateRoot, providers: [silent], system: 't', mqScriptPath: REAL_MQ, ownDir: live.dir,
    restartWhenIdle: true, restartCheckMs: 20, exitForRestart: () => void exits.push(Date.now()),
  });
  const { port, close } = await daemon.start();
  const base = `http://127.0.0.1:${port}`;
  try {
    const store = new Store(stateRoot);
    const id = await store.create('m', work.dir, []);
    const id2 = await store.create('m2', work2.dir, []);
    const post = async (s: string) => (await (await fetch(`${base}/api/session/${s}/merge`, { method: 'POST' })).json()) as Record<string, unknown>;
    const q = await post(id);
    const q2 = await post(id2);
    const settle = async (jobId: unknown) => {
      let j: Record<string, unknown> = {};
      // A wall-clock budget, not a count of polls, shared with mergeButton
      // above. 600 polls of 50 ms (~30 s) were measured too short on
      // 2026-10-03: at 100% CPU two real mq.ps1 merges in a row took over
      // 110 s, the second was still 'merging' at the deadline, and this test
      // failed two unrelated merges (a package-lock rename among them).
      const until = Date.now() + MERGE_BUDGET_MS;
      while (Date.now() < until && !['merged', 'failed', 'needs-owner'].includes(String(j['state']))) {
        await new Promise((res) => setTimeout(res, 50));
        j = (await (await fetch(`${base}/api/merge-jobs/${String(jobId)}`)).json()) as Record<string, unknown>;
      }
      return j;
    };
    const j = await settle(q['jobId']);
    const j2 = await settle(q2['jobId']);
    assert.equal(j['state'], 'merged', JSON.stringify(j));
    assert.equal(j2['state'], 'merged', JSON.stringify(j2));
    assert.match(String(j['live']), /restarts itself .* as soon as nothing is running \(restart pending\)/);
    // The restart itself is waited for, not guessed at: 300 ms was too short at 100% CPU (2026-12-13, 0 exits).
    const until = Date.now() + 60_000;
    while (exits.length === 0 && Date.now() < until) await new Promise((res) => setTimeout(res, 50));
    await new Promise((res) => setTimeout(res, 300)); // time for a wrong second one
    assert.equal(exits.length, 1, 'restarted exactly once');
    // Not while the second merge was still running.
    assert.ok((exits[0] ?? 0) >= Date.parse(String(j2['updatedAt'])), `exit ${exits[0]} came after the last merge ended ${String(j2['updatedAt'])}`);
  } finally {
    await close();
  }
});

test('a restart waits for a change held for review and for background work, then happens', async () => {
  // Both live only in this process: a held diff is in memory (a restart
  // would drop the worker's output), and a consensus comparison or a push
  // runs after its turn released the session.
  let exits = 0;
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-lf-block-'));
  const d = new Daemon({ port: 0, stateRoot, providers: [silent], system: 't', restartWhenIdle: true, restartCheckMs: 15, exitForRestart: () => void exits++ });
  const inside = d as unknown as {
    proposals: Map<string, unknown>;
    track: <T>(start: () => Promise<T>) => Promise<T>;
    planRestart: (source: 'a merge queue update') => string;
  };
  const tick = () => new Promise((r) => setTimeout(r, 80));

  // One blocker at a time, so each is proven on its own.
  inside.proposals.set('held', { sessionId: 's' });
  assert.match(inside.planRestart('a merge queue update'), /\(restart pending\)/);
  await tick();
  assert.equal(exits, 0, 'not while a change waits for review');

  let release!: () => void;
  void inside.track(() => new Promise<void>((r) => (release = r)));
  inside.proposals.delete('held');
  await tick();
  assert.equal(exits, 0, 'not while background work runs');

  release();
  await tick();
  assert.equal(exits, 1, 'and then it restarts');
});

test('a daemon NOT started by run-daemon.ps1 never restarts itself -- it says to restart it instead', { skip: noMq }, async () => {
  // planRestart() falls back to process.env.SENKA_SUPERVISED when the test
  // does not pass restartWhenIdle -- exactly this test's setup. Run proof.ps1
  // FROM INSIDE the live daemon that run-daemon.ps1 started (which sets that
  // var in its own real environment) and the test's child process inherits
  // it, so this assertion depended on where proof.ps1 happened to run rather
  // than on the code under test. Measured live 2026-09-27: identical failure
  // every time from that shell, gone the moment the var is cleared here.
  const savedEnv = process.env['SENKA_SUPERVISED'];
  delete process.env['SENKA_SUPERVISED'];
  try {
    const r = await devOnlyRepo('senka-lf-norestart-');
    const live = await worktree(r, 'development', true);
    const work = await worktree(r, 'feat/x');
    await commitIn(work, 'x.txt', 'feature');
    const res = await mergeButton(work.dir, live.dir);
    assert.equal(res['state'], 'merged', JSON.stringify(res));
    assert.match(String(res['live']), /restart Senka to load the new server code/);
  } finally {
    if (savedEnv === undefined) delete process.env['SENKA_SUPERVISED'];
    else process.env['SENKA_SUPERVISED'] = savedEnv;
  }
});

test('a conflicting merge is refused and the live folder is left exactly as it was', { skip: noMq }, async () => {
  const r = await repo('senka-lf-conflict-');
  const dev = await worktree(r, 'development');
  await commitIn(dev, 'a.txt', 'development side');
  // Nothing may hold development for the new shape; the helper folder goes.
  r.g('worktree', 'remove', '--force', dev.dir);
  const live = await worktree(r, 'development', true);
  const work = await worktree(r, 'feat/x');
  await commitIn(work, 'a.txt', 'feature side');
  const liveBefore = at(live.g);
  const devBefore = at(r.g, 'development');

  const res = await mergeButton(work.dir, live.dir);
  // Never "merged"; the silent provider combines nothing, so the attempt
  // fails with that reason, and nothing moved anywhere.
  assert.equal(res['ok'], false, JSON.stringify(res));
  assert.equal(res['state'], 'failed', JSON.stringify(res));
  assert.equal(at(r.g, 'development'), devBefore, 'development did not move');
  assert.equal(at(live.g), liveBefore, 'live did not move');
  assert.equal(String(live.g('status', '--porcelain').stdout).trim(), '', 'no conflict markers, nothing staged in live');
  assert.equal(existsSync(String(live.g('rev-parse', '--git-path', 'MERGE_HEAD').stdout).trim()) ? 'mid-merge' : 'clean', 'clean');
});
