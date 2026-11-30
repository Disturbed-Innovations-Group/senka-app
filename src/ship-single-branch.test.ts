/**
 * Ship it in a repository whose ONE branch is both integration and production.
 *
 * Measured 2026-10-31 (AR-Sense, only `main`, a Netlify site): the Ship it
 * pill was grey -- "main is both the integration and the production branch
 * here, so there is nothing separate to ship to" -- while 5 commits of main
 * were on no GitHub and on no site. There, ship it is: push main to origin,
 * build the site, check the live site serves it.
 *
 * origin is a bare repository on disk, so the push is real. The site repo is
 * only measured (its pill), never shipped: a ship would call Netlify.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

import { SingleShipState } from './single-ship-state.ts';
import { Daemon } from './daemon.ts';
import { Store } from './state.ts';

const out = (r: ReturnType<typeof spawnSync>) => String(r.stdout ?? '').trim();

/** A repository with only `main`: one piece of work merged into it, not yet pushed. */
async function mainOnly(root: string, name: string, withOrigin: boolean): Promise<{ dir: string; origin: string }> {
  const origin = join(root, `${name}.git`);
  const dir = join(root, name);
  spawnSync('git', ['init', '-q', '-b', 'main', dir]);
  const g = (...a: string[]) => spawnSync('git', a, { cwd: dir, encoding: 'utf8' });
  g('config', 'user.email', 't@t');
  g('config', 'user.name', 't');
  g('config', 'commit.gpgsign', 'false');
  await writeFile(join(dir, 'a.txt'), 'one', 'utf8');
  g('add', 'a.txt');
  g('commit', '-qm', 'first');
  if (withOrigin) {
    spawnSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
    g('remote', 'add', 'origin', origin);
    g('push', '-q', 'origin', 'main');
  }
  g('checkout', '-q', '-b', 'feat/x');
  await writeFile(join(dir, 'x.txt'), 'x', 'utf8');
  g('add', 'x.txt');
  g('commit', '-qm', 'work on feat/x');
  g('checkout', '-q', 'main');
  g('merge', '--no-ff', '-q', 'feat/x', '-m', "Merge branch 'feat/x' into main");
  return { dir, origin };
}

test('ship it where main is the only branch: pressable, and it pushes main to GitHub', async () => {
  const root = await mkdtemp(join(tmpdir(), 'senka-ship1-'));
  const site = await mainOnly(root, 'site', true);
  // A Netlify-linked folder, the way AR-Sense has one: a site Netlify builds from Git.
  await mkdir(join(site.dir, '.netlify'));
  await writeFile(join(site.dir, '.netlify', 'state.json'), JSON.stringify({ siteId: '00000000-0000-4000-8000-000000000000' }), 'utf8');
  const plain = await mainOnly(root, 'plain', true);
  const lonely = await mainOnly(root, 'lonely', false);

  const mq = join(root, 'mq.ps1');
  await writeFile(mq, "if ($args[0] -eq 'which') { Write-Output 'fallback'; exit 0 }\r\nexit 50\r\n", 'utf8');
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-ship1-state-'));
  const daemon = new Daemon({ port: 0, stateRoot, providers: [], system: 'test', mqScriptPath: mq });
  const { port, close } = await daemon.start();
  const base = `http://127.0.0.1:${port}`;
  const get = async (p: string) => (await (await fetch(`${base}${p}`)).json()) as Record<string, unknown>;
  const post = async (p: string, b: unknown) =>
    (await (await fetch(`${base}${p}`, { method: 'POST', body: JSON.stringify(b) })).json()) as Record<string, unknown>;
  const store = new Store(stateRoot);
  try {
    // The AR-Sense case: one branch, a site, work not on GitHub -- the pill MUST be pressable.
    const s1 = await store.create('site', site.dir, []);
    const f1 = await get(`/api/session/${s1}/branch`);
    assert.equal(f1['target'], 'main');
    assert.equal(f1['canShip'], true, `the pill must be pressable, it says: ${String(f1['shipReason'])}`);
    const w1 = await get(`/api/session/${s1}/ship-it/waiting`);
    assert.equal(w1['ok'], true, JSON.stringify(w1));
    assert.equal(w1['single'], true);
    assert.equal(w1['aheadCount'], 2, 'the merge and its commit are not on GitHub');
    assert.deepEqual((w1['waiting'] as { branch: string }[]).map((x) => x.branch), ['feat/x']);

    // No GitHub remote: grey, and the reason says exactly that.
    const s3 = await store.create('lonely', lonely.dir, []);
    const f3 = await get(`/api/session/${s3}/branch`);
    assert.equal(f3['canShip'], false);
    assert.match(String(f3['shipReason']), /only branch here and this repository has no GitHub remote \(origin\)/);

    // No site: ship it pushes main, and that is production.
    const s2 = await store.create('plain', plain.dir, []);
    assert.equal((await get(`/api/session/${s2}/branch`))['canShip'], true);
    const shipped = await post(`/api/session/${s2}/ship-it`, { branches: [] });
    assert.equal(shipped['ok'], true, JSON.stringify(shipped));
    assert.match(String(shipped['said']), /main pushed to GitHub/);
    const local = out(spawnSync('git', ['rev-parse', 'main'], { cwd: plain.dir, encoding: 'utf8' }));
    assert.equal(out(spawnSync('git', ['rev-parse', 'main'], { cwd: plain.origin, encoding: 'utf8' })), local, 'GitHub holds the local main');
    const snap = await store.load(s2);
    const ends = (snap?.records ?? []).flatMap((r) => (r.t === 'outcome' ? [r.report] : []));
    assert.ok(ends.some((r) => r.startsWith('Ship it succeeded')), `the session is told: ${JSON.stringify(ends)}`);
    const after = await get(`/api/session/${s2}/ship-it/waiting`);
    assert.equal(after['aheadCount'], 0, 'nothing is waiting once pushed');
  } finally {
    await close();
  }
});

test('ship it where main is the only branch: a site left unconfirmed after the push is waiting, and a retry builds it again without pushing', async () => {
  const root = await mkdtemp(join(tmpdir(), 'senka-ship1r-'));
  const site = await mainOnly(root, 'site', true);
  const siteId = '00000000-0000-4000-8000-000000000001';
  await mkdir(join(site.dir, '.netlify'));
  await writeFile(join(site.dir, '.netlify', 'state.json'), JSON.stringify({ siteId }), 'utf8');
  const g = (...a: string[]) => spawnSync('git', a, { cwd: site.dir, encoding: 'utf8' });
  const mainSha = out(g('rev-parse', 'main'));

  // Netlify, stood in for: the first build fails, the next one goes live on main.
  const builds: string[] = [];
  let activeStatus = 'building';
  let live = '';
  let releaseBuild: (() => void) | undefined;
  let held = false;
  const netlifyStep = async (args: readonly string[]) => {
    if (args[0] === siteId) {
      const intent = new SingleShipState(stateRoot, site.dir, 'main').read();
      assert.equal(intent?.tip, mainSha, 'exact intent on disk before build');
      assert.equal(intent?.phase, 'pending');
      assert.ok(Date.parse(intent.startedAt) <= Date.parse(intent.pushedAt ?? ''), 'push confirmation follows the durable intent');
      builds.push(args[0]);
      if (held) await new Promise<void>((resolve) => { releaseBuild = resolve; });
      if (builds.length > 1) live = mainSha;
      return builds.length === 1 ? { ok: false, error: 'boom: build refused' } : { ok: true, buildId: 'b2', deployId: 'd2' };
    }
    if (args[0] === 'wait') {
      assert.deepEqual(new SingleShipState(stateRoot, site.dir, 'main').read()?.builds, [{ site: siteId, buildId: 'b2', deployId: 'd2' }]);
      return { ok: true };
    }
    if (args[0] === 'published') return { ok: true, commit: live };
    if (args[0] === 'status' && args[1] === 'interrupted-deploy') return { ok: true, state: activeStatus };
    return { ok: false, error: `unexpected netlify step ${args.join(' ')}` };
  };
  const mq = join(root, 'mq.ps1');
  await writeFile(mq, "if ($args[0] -eq 'which') { Write-Output 'fallback'; exit 0 }\r\nexit 50\r\n", 'utf8');
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-ship1r-state-'));
  const daemon = new Daemon({ port: 0, stateRoot, providers: [], system: 'test', mqScriptPath: mq, netlifyStep });
  let { port, close } = await daemon.start();
  let base = `http://127.0.0.1:${port}`;
  const get = async (p: string) => (await (await fetch(`${base}${p}`)).json()) as Record<string, unknown>;
  const post = async (p: string, b: unknown) =>
    (await (await fetch(`${base}${p}`, { method: 'POST', body: JSON.stringify(b) })).json()) as Record<string, unknown>;
  const store = new Store(stateRoot);
  const ending = async (sid: string, starts: RegExp) => {
    for (let i = 0; i < 100; i++) {
      const found = ((await store.load(sid))?.records ?? []).flatMap((r) => (r.t === 'outcome' && starts.test(r.report) ? [r.report] : []));
      if (found.length > 0) return found;
      await new Promise((r) => setTimeout(r, 100));
    }
    return [];
  };
  try {
    const sid = await store.create('site', site.dir, []);
    const intentFile = new SingleShipState(stateRoot, site.dir, 'main').file;
    assert.equal(spawnSync('git', ['config', 'senka.fixture-intent', intentFile.replaceAll('\\', '/')], { cwd: site.origin }).status, 0);
    await writeFile(join(site.origin, 'hooks', 'pre-receive'),
      `#!/bin/sh\nintent=$(git config --get senka.fixture-intent) || exit 1\ntest -f "$intent" || exit 1\ngrep -q '${mainSha}' "$intent" || exit 1\n`, { mode: 0o755 });
    const state = new SingleShipState(stateRoot, site.dir, 'main');
    state.begin(mainSha);
    const first = await post(`/api/session/${sid}/ship-it`, { branches: [] });
    assert.equal(first['ok'], true, `a saved intent before push is recoverable: ${JSON.stringify(first)}`);
    assert.equal(out(spawnSync('git', ['rev-parse', 'main'], { cwd: site.origin, encoding: 'utf8' })), mainSha, 'GitHub holds main');
    assert.equal((await ending(sid, /NOT confirmed.*boom/)).length, 1, 'the failed build is said in the session');
    assert.equal((await ending(sid, /^Ship it succeeded/)).length, 0, 'a failed deployment must not create a green success outcome');

    await close();
    const attempt = state.read();
    assert.ok(attempt);
    state.recordBuild(attempt.id, { site: siteId, deployId: 'interrupted-deploy' });
    const restarted = new Daemon({ port: 0, stateRoot, providers: [], system: 'test', mqScriptPath: mq, netlifyStep });
    ({ port, close } = await restarted.start());
    base = `http://127.0.0.1:${port}`;
    assert.equal(builds.length, 1, 'restart must not build');
    const active = await get(`/api/session/${sid}/ship-it/waiting`);
    assert.equal(active['ok'], false);
    assert.match(String(active['error']), /deploy is still in progress/);
    assert.equal((await post(`/api/session/${sid}/ship-it`, { branches: [] }))['ok'], false);
    assert.equal(builds.length, 1, 'another build would duplicate the surviving deploy');
    activeStatus = 'error';
    // GitHub has everything, the site does not: still waiting, with the reason.
    const w = await get(`/api/session/${sid}/ship-it/waiting`);
    assert.equal(w['single'], true, JSON.stringify(w));
    assert.equal(w['aheadCount'], 0);
    assert.match(String(w['redeploy']), /GitHub has main, but the site is not confirmed on it \(.*boom.*\) -- Ship it builds the site again/);

    // A push now would fail (no such push URL): the retry must not push at all.
    g('remote', 'set-url', '--push', 'origin', join(root, 'no-such-origin.git'));
    held = true;
    const retry = await post(`/api/session/${sid}/ship-it`, { branches: [] });
    assert.equal(retry['ok'], true, `the retry must not push: ${JSON.stringify(retry)}`);
    assert.match(String(retry['said']), /main already on GitHub/);
    const duplicate = await post(`/api/session/${sid}/ship-it`, { branches: [] });
    assert.equal(duplicate['ok'], false, 'concurrent retry refused');
    assert.equal(builds.length, 2);
    releaseBuild?.();
    const success = await ending(sid, /^Ship it succeeded/);
    assert.equal(success.length, 1, 'the retry ends live');
    assert.match(success[0] ?? '', new RegExp(`checked live at ${mainSha.slice(0, 8)}; deployment d2`), 'the green outcome records the exact live commit and deployment');
    assert.equal(builds.length, 2, 'the site was built again');

    // Confirmed: nothing waits, and a press says so.
    const after = await get(`/api/session/${sid}/ship-it/waiting`);
    assert.equal(after['redeploy'], undefined, JSON.stringify(after));
    const none = await post(`/api/session/${sid}/ship-it`, { branches: [] });
    assert.equal(none['ok'], false);
    assert.match(String(none['error']), /nothing is waiting/);

    // A crash immediately after push leaves only the pre-push intent.
    state.begin(mainSha);
    const alreadyLive = await get(`/api/session/${sid}/ship-it/waiting`);
    assert.equal(alreadyLive['redeploy'], undefined);
    assert.equal(state.read()?.phase, 'live');
    assert.equal(builds.length, 2, 'status closes an already live intent without building');

    live = '';
    const old = state.begin(mainSha);
    const newer = state.begin(mainSha);
    state.recordPush(newer.id);
    state.finish(old.id, null);
    assert.equal(state.read()?.id, newer.id, 'old completion cannot settle a newer attempt');
    assert.equal(state.read()?.phase, 'pending');
    // Local behind remote must not offer retry, even though aheadCount is zero.
    g('update-ref', 'refs/heads/main', mainSha + '^');
    const stale = await get(`/api/session/${sid}/ship-it/waiting`);
    assert.equal(stale['ok'], false);
    assert.match(String(stale['error']), /stale ship/);
    assert.equal((await post(`/api/session/${sid}/ship-it`, { branches: [] }))['ok'], false);
    g('update-ref', 'refs/heads/main', mainSha);
    const parent = out(g('rev-parse', mainSha + '^'));
    assert.equal(spawnSync('git', ['update-ref', 'refs/heads/main', parent], { cwd: site.origin }).status, 0);
    const remoteStale = await get(`/api/session/${sid}/ship-it/waiting`);
    assert.equal(remoteStale['ok'], false, 'local matches intent but remote differs');
    assert.match(String(remoteStale['error']), /stale ship/);
    assert.equal(spawnSync('git', ['update-ref', 'refs/heads/main', mainSha], { cwd: site.origin }).status, 0);

    await writeFile(join(site.dir, 'x.txt'), 'new work', 'utf8');
    assert.equal(g('commit', '-qm', 'new work after the failed deploy', '--', 'x.txt').status, 0);
    const waiting = await get(`/api/session/${sid}/ship-it/waiting`);
    assert.equal(waiting['ok'], true, JSON.stringify(waiting));
    assert.equal(waiting['aheadCount'], 1);
    assert.equal(waiting['redeploy'], undefined, 'never retry the older commit');
    assert.equal(state.read()?.tip, mainSha, 'reading the plan does not start a new attempt');
    assert.equal(builds.length, 2);
    g('update-ref', 'refs/heads/main', mainSha);

    await writeFile(state.file, '{broken', 'utf8');
    const broken = await get(`/api/session/${sid}/ship-it/waiting`);
    assert.equal(broken['ok'], false);
    assert.match(String(broken['error']), /state.*failed/);
    assert.equal(builds.length, 2);
  } finally {
    await close();
  }
});


test('single ship state fails visibly on writes and rejects old completion', async () => {
  const root = await mkdtemp(join(tmpdir(), 'senka-single-state-'));
  const state = new SingleShipState(root, root, 'main');
  assert.equal(state.read(), null, 'old state root has no pending intent');
  await writeFile(join(root, 'single-ships'), 'blocked', 'utf8');
  assert.throws(() => state.begin('a'.repeat(40)), /EEXIST|ENOTDIR/);
});
