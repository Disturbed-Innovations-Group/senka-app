/**
 * Ship it's Netlify step against a fake Netlify: the build starts only inside
 * a window, and the window is closed -- and read back closed -- whatever happens.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { deployStatus, publishedCommit, startBuild, waitDeploy } from './netlify-build.mjs';

const SITE = 'd0005fe1-5916-47c8-b545-5bd9490b3995';

function fake(opts: { stopped: boolean; postFails?: boolean; patchTrueFails?: boolean }) {
  let stopped = opts.stopped;
  const calls: string[] = [];
  const f = (async (url: string, init: { method: string; body?: string }) => {
    const path = new URL(url).pathname.replace('/api/v1', '');
    calls.push(`${init.method} ${path}`);
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
    if (init.method === 'GET') return json(200, { build_settings: { stop_builds: stopped } });
    if (init.method === 'PATCH') {
      const want = (JSON.parse(init.body ?? '{}') as { build_settings: { stop_builds: boolean } }).build_settings.stop_builds;
      if (want && opts.patchTrueFails) return json(500, { message: 'down' });
      stopped = want;
      return json(200, {});
    }
    if (opts.postFails || stopped) return json(422, { message: 'builds are stopped' });
    return json(200, { id: 'b1', deploy_id: 'd1' });
  }) as unknown as typeof fetch;
  return { f, calls, stopped: () => stopped };
}

test('a stopped site: opened, built, stopped again and read back', async () => {
  const n = fake({ stopped: true });
  const r = await startBuild(SITE, 't', n.f);
  assert.deepEqual(r, { ok: true, restored: true, buildId: 'b1', deployId: 'd1' });
  assert.deepEqual(n.calls, [`GET /sites/${SITE}`, `PATCH /sites/${SITE}`, `POST /sites/${SITE}/builds`, `PATCH /sites/${SITE}`, `GET /sites/${SITE}`]);
  assert.equal(n.stopped(), true);
});

test('a refused build still stops builds again, and is a failure', async () => {
  const n = fake({ stopped: true, postFails: true });
  const r = await startBuild(SITE, 't', n.f);
  assert.equal(r.ok, false);
  assert.equal(r.restored, true);
  assert.match(r.error ?? '', /422/);
  assert.equal(n.stopped(), true);
});

test('builds left on is said loudly, never as success', async () => {
  const n = fake({ stopped: true, patchTrueFails: true });
  const r = await startBuild(SITE, 't', n.f);
  assert.equal(r.ok, false);
  assert.match(r.error ?? '', /STILL ON/);
});

test('automatic builds already on: no second build', async () => {
  const n = fake({ stopped: false });
  const r = await startBuild(SITE, 't', n.f);
  assert.equal(r.ok, true);
  assert.ok(r.skipped);
  assert.deepEqual(n.calls, [`GET /sites/${SITE}`]);
});

// Owner, 2026-10-29: "in production" is what the site serves, not what was pushed.
test('the published deploy names its commit; a hand upload names none', async () => {
  const sha = 'a'.repeat(40);
  const site = (d: unknown) => (async () => new Response(JSON.stringify({ published_deploy: d }))) as unknown as typeof fetch;
  assert.deepEqual(await publishedCommit(SITE, 't', site({ id: 'd1', commit_ref: sha, state: 'ready' })), { ok: true, commit: sha, deployId: 'd1', state: 'ready' });
  assert.equal((await publishedCommit(SITE, 't', site({ id: 'd2', commit_ref: null, state: 'ready' }))).commit, null);
  assert.equal((await publishedCommit(SITE, 't', site(null))).ok, false);
});

test('the recovery status reads one deploy without waiting or starting a build', async () => {
  const calls: string[] = [];
  const fake: typeof fetch = async (url, init) => {
    calls.push(`${init?.method ?? 'GET'} ${String(url)}`);
    return new Response(JSON.stringify({ state: 'building', commit_ref: 'c' }));
  };
  const status = await deployStatus('d1', 'test-token', fake);
  assert.equal(status.state, 'building');
  assert.equal(status.commit, 'c');
  assert.deepEqual(calls, ['GET https://api.netlify.com/api/v1/deploys/d1']);
});

test('a deploy is waited for until ready; an error or the deadline is a failure', async () => {
  const seq = (states: string[]) => {
    let i = 0;
    return (async () => new Response(JSON.stringify({ state: states[Math.min(i++, states.length - 1)], commit_ref: 'c' }))) as unknown as typeof fetch;
  };
  const fast = { sleep: async () => undefined, everyMs: 1 };
  assert.deepEqual(await waitDeploy('d1', 't', seq(['building', 'processing', 'ready']), fast), { ok: true, state: 'ready', commit: 'c' });
  assert.equal((await waitDeploy('d1', 't', seq(['building', 'error']), fast)).ok, false);
  let t = 0;
  const late = await waitDeploy('d1', 't', seq(['building']), { ...fast, timeoutMs: 10, now: () => (t += 6) });
  assert.equal(late.ok, false);
  assert.match(late.error ?? '', /still building/);
});
