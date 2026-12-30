/**
 * Auto-merge: the per-session switch beside the merge button.
 *
 * Asked for 2026-09-27: "ako kažem merge, ovo bi moralo da merdžuje bez toga
 * da ja rešavam bilo šta". With the switch on, committed work goes to the
 * merge queue by itself -- the same queue, the same job, the same rail as a
 * press of Merge. Real git, a real daemon, the owner's real mq.ps1.
 *
 * What must NOT happen matters as much: loose work is not merged (the commit
 * comes first), and a merge that stopped is not queued again after every turn
 * for the same commit -- that would be a loop the owner has to watch.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { request } from 'node:http';

import { Daemon } from './daemon.ts';
import { Store } from './state.ts';
import type { Provider } from './providers.ts';

const REAL_MQ = join(homedir(), '.claude', 'bin', 'mq.ps1');
const skip = !existsSync(REAL_MQ) && 'no ~/.claude/bin/mq.ps1';
const FINAL = ['merged', 'already-merged', 'needs-owner', 'failed'];

/**
 * How long a test waits for a queued merge to reach a final state. The job
 * itself always ends (merged / failed / needs-owner; the daemon's own cut is
 * ORCHESTRATED_MERGE_MS, 50 min), so this bound only turns a hang into a
 * failure. A merge is ~10 s on a quiet machine, but it is a chain of real
 * powershell + git processes (mq.ps1 which/request/merge, the canonical
 * orchestrator): measured 2026-10-10 under the full-suite load (event loop up
 * to 15 s late, one fs op ~870 ms) it ran past the old 1200 x 100 ms poll and
 * the test failed with "no merge finished" while the merge was still going.
 */
const SETTLE_MS = 600_000;

/*
 * The orchestrator reads MQ_* from the environment before git config
 * (MQ_PROOF_REMOTE, MQ_PROOF_TIMEOUT_SEC, MQ_TRUST_JUDGED_TIP, ...), and the
 * daemon hands its own env to mq.ps1. This file runs inside a merge proof,
 * whose orchestrator sets them: inherited, a temp repo's merge would be sent
 * to a remote judge. These tests are about Senka's queue, not the machine's.
 */
for (const k of Object.keys(process.env)) if (/^MQ_/i.test(k)) delete process.env[k];

/** main + a committed branch; `conflict` makes main move on the same line. */
async function fixture(conflict: boolean) {
  const dir = await mkdtemp(join(tmpdir(), 'senka-am-'));
  const g = (...args: string[]) => spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
  g('init', '-q', '-b', 'main');
  g('config', 'user.email', 't@t');
  g('config', 'user.name', 't');
  g('config', 'commit.gpgsign', 'false');
  // Pinned here, not inherited from a global/system git config: a local proof.
  g('config', 'mq.proofRemote', 'off');
  await writeFile(join(dir, 'a.txt'), 'base\n', 'utf8');
  g('add', 'a.txt');
  g('commit', '-qm', 'base');
  g('branch', 'feat/x');
  const bare = join(await mkdtemp(join(tmpdir(), 'senka-am-origin-')), 'origin.git');
  spawnSync('git', ['clone', '-q', '--bare', dir, bare]);
  g('remote', 'add', 'origin', bare);
  g('fetch', '-q', 'origin');
  g('remote', 'set-head', 'origin', 'main');
  const live = join(await mkdtemp(join(tmpdir(), 'senka-am-live-')), 'live');
  g('checkout', '-q', '--detach');
  g('worktree', 'add', '-q', '--detach', live, 'main');

  const work = join(await mkdtemp(join(tmpdir(), 'senka-am-wt-')), 'x');
  g('worktree', 'add', '-q', work, 'feat/x');
  const wg = (...args: string[]) => spawnSync('git', args, { cwd: work, encoding: 'utf8' });
  await writeFile(join(work, 'a.txt'), 'from the branch\n', 'utf8');
  wg('commit', '-qam', 'feat: x');

  if (conflict) {
    const helper = join(await mkdtemp(join(tmpdir(), 'senka-am-h-')), 'h');
    g('worktree', 'add', '-q', helper, 'main');
    await writeFile(join(helper, 'a.txt'), 'from main\n', 'utf8');
    spawnSync('git', ['commit', '-qam', 'main moves'], { cwd: helper });
    g('worktree', 'remove', '--force', helper);
    spawnSync('git', ['checkout', '-q', '--detach', 'main'], { cwd: live });
  }
  return { g, work, wg, live };
}

/** A worker that finishes every turn at once: what makes a turn END. */
const finisher: Provider = {
  id: 'alpha',
  capabilities: ['shell', 'write'],
  async send() {
    return { text: '', toolCalls: [{ id: `d${Math.random().toString(36).slice(2, 8)}`, name: 'done', input: { report: 'finished' } }], stop: 'tools' as const };
  },
};

/**
 * One request on its own connection (no keep-alive). The daemon and this test
 * share one event loop; under load it ran 15 s late (stall-probe, 2026-10-10),
 * so fetch's pooled socket was reused in the same instant the server's
 * keep-alive timer closed it -- `fetch failed: read ECONNRESET` on a route
 * that was never reached. A fresh socket per call cannot race that timer.
 */
function http(port: number, method: string, path: string, body?: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const req = request(
      { host: '127.0.0.1', port, method, path, agent: false, headers: data === undefined ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('error', reject);
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          try {
            resolve({ status: res.statusCode ?? 0, body: JSON.parse(text) as Record<string, unknown> });
          } catch {
            reject(new Error(`${method} ${path}: HTTP ${res.statusCode} with a body that is not JSON: ${text.slice(0, 200)}`));
          }
        });
      },
    );
    req.on('error', reject);
    req.end(data);
  });
}

async function start(live: string, providers: Provider[] = []) {
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-am-state-'));
  // No resolver model: a clean branch still lands; a conflict cannot be combined and stops.
  const daemon = new Daemon({
    port: 0, stateRoot, providers, system: 't', mqScriptPath: REAL_MQ, ownDir: live,
    // A restart after a test merge must not exit the test runner.
    exitForRestart: () => {},
  });
  const { port, close } = await daemon.start();
  const call = (method: string, p: string, body?: unknown) => http(port, method, p, body);
  const get = async (p: string) => (await call('GET', p)).body;
  const mode = (id: string, body: unknown) => call('POST', `/api/session/${id}/mode`, body);
  const mergeJobs = async (sid: string) => {
    const status = (await get('/api/status'))['sessions'] as { id: string; merge?: { id?: string; state: string } }[];
    return status.find((s) => s.id === sid)?.merge;
  };
  const settle = async (sid: string) => {
    const t0 = Date.now();
    let m: Awaited<ReturnType<typeof mergeJobs>>;
    const seen: string[] = [];
    while (Date.now() - t0 < SETTLE_MS) {
      m = await mergeJobs(sid);
      const s = `${m?.state ?? 'none'}`;
      if (seen.at(-1)?.startsWith(`${s}@`) !== true) seen.push(`${s}@${Date.now() - t0}ms`);
      if (m !== undefined && FINAL.includes(m.state)) return m;
      await new Promise((r) => setTimeout(r, 250));
    }
    throw new Error(`no merge finished in ${Date.now() - t0} ms; states: ${seen.join(' -> ')}; last: ${JSON.stringify(m)}`);
  };
  const send = async (id: string, text: string) => (await call('POST', `/api/session/${id}/send`, { text })).body;
  const merge = (id: string) => call('POST', `/api/session/${id}/merge`, {});
  return { stateRoot, close, mode, mergeJobs, settle, send, merge };
}

test('a turn\'s end merges only when the switch is on', { skip }, async () => {
  const f = await fixture(false);
  const d = await start(f.live, [finisher]);
  try {
    // Switched OFF: a finished turn on committed work merges nothing.
    const off = await new Store(d.stateRoot).create('x', f.work, []);
    await d.mode(off, { autoMerge: false });
    await d.send(off, 'go');
    await quiet();
    assert.equal(await d.mergeJobs(off), undefined, 'switch off: no merge');

    // ON, but switched on while the work was loose -- so the switch itself queued
    // nothing, and only the turn's end, after the commit, can.
    await writeFile(join(f.work, 'a.txt'), 'loose edit\n', 'utf8');
    const on = await new Store(d.stateRoot).create('x2', f.work, []);
    await d.mode(on, { autoMerge: true });
    await quiet();
    assert.equal(await d.mergeJobs(on), undefined, 'nothing while loose');
    f.wg('commit', '-qam', 'commit the loose work');
    await d.send(on, 'go');
    const done = await d.settle(on);
    assert.equal(done.state, 'merged', JSON.stringify(done));
  } finally {
    await d.close();
  }
});

const quiet = () => new Promise((r) => setTimeout(r, 1500));

test('the mode route takes autoMerge as a boolean and says what it holds', async () => {
  const f = await fixture(false);
  const d = await start(f.live);
  try {
    const sid = await new Store(d.stateRoot).create('x', f.work, []);
    // A session starts with it ON (owner's default since 2026-10-02).
    assert.equal((await new Store(d.stateRoot).load(sid))?.autoMerge, true);
    const bad = await d.mode(sid, { autoMerge: 'yes' });
    assert.equal(bad.status, 400);
    const off = await d.mode(sid, { autoMerge: false });
    assert.deepEqual([off.status, off.body['autoMerge']], [200, false]);
    // Switched off, it stays off.
    const snap = await new Store(d.stateRoot).load(sid);
    assert.equal(snap?.autoMerge, false);
    await quiet();
    assert.equal(await d.mergeJobs(sid), undefined, 'switching it off queues nothing');
  } finally {
    await d.close();
  }
});

test('switched on, committed work is queued by itself and lands', { skip }, async () => {
  const f = await fixture(false);
  const tip = String(f.wg('rev-parse', 'HEAD').stdout).trim();
  const d = await start(f.live);
  try {
    const sid = await new Store(d.stateRoot).create('x', f.work, []);
    const on = await d.mode(sid, { autoMerge: true });
    assert.deepEqual([on.status, on.body['autoMerge']], [200, true]);
    assert.equal((await new Store(d.stateRoot).load(sid))?.autoMerge, true, 'the switch survives in the log');

    const done = await d.settle(sid);
    assert.equal(done.state, 'merged', JSON.stringify(done));
    assert.equal(f.g('merge-base', '--is-ancestor', tip, 'main').status, 0, 'the tip is in main');
  } finally {
    await d.close();
  }
});

test('loose work is not merged: the commit comes first', { skip }, async () => {
  const f = await fixture(false);
  await writeFile(join(f.work, 'a.txt'), 'not committed\n', 'utf8');
  const d = await start(f.live);
  try {
    const sid = await new Store(d.stateRoot).create('x', f.work, []);
    await d.mode(sid, { autoMerge: true });
    await quiet();
    assert.equal(await d.mergeJobs(sid), undefined, 'nothing queued while the folder is dirty');
  } finally {
    await d.close();
  }
});

test('untracked scratch files do not hold auto-merge: the commits land', { skip }, async () => {
  const f = await fixture(false);
  const tip = String(f.wg('rev-parse', 'HEAD').stdout).trim();
  // What a worker leaves behind and the commit turn rightly keeps out (2026-10-23).
  await writeFile(join(f.work, '.probe.log'), 'scratch', 'utf8');
  const d = await start(f.live);
  try {
    const sid = await new Store(d.stateRoot).create('x', f.work, []);
    await d.mode(sid, { autoMerge: true });
    const done = await d.settle(sid);
    assert.equal(done.state, 'merged', JSON.stringify(done));
    assert.equal(f.g('merge-base', '--is-ancestor', tip, 'main').status, 0, 'the tip is in main');
  } finally {
    await d.close();
  }
});

test('a repository with nowhere to merge is SAID -- once, not after every turn', async () => {
  const f = await fixture(false);
  // No `development`, no origin/HEAD: the target cannot be declared.
  f.g('remote', 'set-head', 'origin', '-d');
  const d = await start(f.live, [finisher]);
  try {
    const sid = await new Store(d.stateRoot).create('x', f.work, []);
    await d.mode(sid, { autoMerge: true });
    await d.send(sid, 'go');
    await d.send(sid, 'go again');
    const records = (await new Store(d.stateRoot).load(sid))?.records ?? [];
    const notes = records.filter((r) => r.t === 'outcome' && r.status === 'auto-merge-skipped');
    assert.equal(notes.length, 1, `said once, found ${notes.length}`);
    assert.equal(await d.mergeJobs(sid), undefined, 'and nothing queued');
  } finally {
    await d.close();
  }
});

/**
 * Measured 2026-10-10: "Klikabilni planovi" read `done` in the rail while its
 * merge had failed twice. The stop is now the session's own last outcome.
 */
test('a merge that stopped is written to its session, so the rail does not read "done"', { skip }, async () => {
  const f = await fixture(true);
  const d = await start(f.live);
  try {
    const sid = await new Store(d.stateRoot).create('x', f.work, []);
    await d.mode(sid, { autoMerge: true });
    const first = await d.settle(sid);
    assert.ok(first.state === 'failed' || first.state === 'needs-owner', JSON.stringify(first));
    const t0 = Date.now();
    let last: { status: string; provider: string } | undefined;
    while (Date.now() - t0 < 30_000) {
      const recs = (await new Store(d.stateRoot).load(sid))?.records ?? [];
      const o = [...recs].reverse().find((r) => r.t === 'outcome');
      last = o?.t === 'outcome' ? { status: o.status, provider: o.provider } : undefined;
      if (last?.status === 'merge-failed') break;
      await new Promise((r) => setTimeout(r, 250));
    }
    assert.deepEqual(last, { status: 'merge-failed', provider: 'merge' });
  } finally {
    await d.close();
  }
});

test('a merge that stops WHILE the session runs a turn is written after that turn, not dropped', { skip }, async () => {
  const f = await fixture(true);
  let release: () => void = () => undefined;
  const gate = new Promise<void>((r) => { release = r; });
  // A worker that holds the session's turn (its FIRST call) open until the
  // test lets it finish. Later calls -- the merge resolver's -- end at once,
  // so the merge can stop while the turn is still running.
  let calls = 0;
  const holder: Provider = {
    id: 'alpha',
    capabilities: ['shell', 'write'],
    async send() {
      if (calls++ === 0) await gate;
      return { text: '', toolCalls: [{ id: `d${Math.random().toString(36).slice(2, 8)}`, name: 'done', input: { report: 'finished' } }], stop: 'tools' as const };
    },
  };
  const d = await start(f.live, [holder]);
  try {
    const sid = await new Store(d.stateRoot).create('x', f.work, []);
    await d.mode(sid, { autoMerge: false });
    const turn = d.send(sid, 'go');
    // The turn is running; the merge is queued now (the Merge button -- the
    // auto switch never starts one mid-turn) and stops meanwhile.
    await new Promise((r) => setTimeout(r, 500));
    const pressed = await d.merge(sid);
    assert.equal(pressed.status, 200, JSON.stringify(pressed.body));
    const first = await d.settle(sid);
    assert.ok(first.state === 'failed' || first.state === 'needs-owner', JSON.stringify(first));
    release();
    await turn;
    const t0 = Date.now();
    let last: string | undefined;
    while (Date.now() - t0 < 30_000) {
      const recs = (await new Store(d.stateRoot).load(sid))?.records ?? [];
      const o = [...recs].reverse().find((r) => r.t === 'outcome');
      last = o?.t === 'outcome' ? o.status : undefined;
      if (last === 'merge-failed') break;
      await new Promise((r) => setTimeout(r, 250));
    }
    assert.equal(last, 'merge-failed', 'the turn ended "done" and the stop was written after it');
  } finally {
    release();
    await d.close();
  }
});

/**
 * A failed merge of an unchanged branch used to wait for the owner forever:
 * autoMergeCheck skips the same tip. When another merge lands, the target has
 * moved, and the failed one is tried again by itself.
 */
test('a failed merge is queued again by itself when another merge lands in the target', { skip }, async () => {
  const f = await fixture(true);
  const d = await start(f.live);
  try {
    const sid = await new Store(d.stateRoot).create('x', f.work, []);
    await d.mode(sid, { autoMerge: true });
    const first = await d.settle(sid);
    // No model is configured, so the conflict cannot be combined: an infra stop.
    assert.equal(first.state, 'failed', JSON.stringify(first));

    // Another branch, clean, lands in main.
    f.g('branch', 'feat/y', 'main');
    const other = join(await mkdtemp(join(tmpdir(), 'senka-am-y-')), 'y');
    f.g('worktree', 'add', '-q', other, 'feat/y');
    await writeFile(join(other, 'y.txt'), 'y\n', 'utf8');
    spawnSync('git', ['add', 'y.txt'], { cwd: other });
    spawnSync('git', ['commit', '-qm', 'feat: y'], { cwd: other });
    const sid2 = await new Store(d.stateRoot).create('y', other, []);
    await d.mode(sid2, { autoMerge: true });
    const landed = await d.settle(sid2);
    assert.equal(landed.state, 'merged', JSON.stringify(landed));

    const t0 = Date.now();
    while (Date.now() - t0 < SETTLE_MS && (await d.mergeJobs(sid))?.id === first.id) await new Promise((r) => setTimeout(r, 250));
    assert.notEqual((await d.mergeJobs(sid))?.id, first.id, 'the failed branch got a new attempt');
    await d.settle(sid);
  } finally {
    await d.close();
  }
});

test('a merge that stopped is not queued again for the same commit', { skip }, async () => {
  const f = await fixture(true);
  const d = await start(f.live);
  try {
    const sid = await new Store(d.stateRoot).create('x', f.work, []);
    await d.mode(sid, { autoMerge: true });
    const first = await d.settle(sid);
    assert.ok(first.state === 'failed' || first.state === 'needs-owner', JSON.stringify(first));

    // Off and on again -- what a turn's end does, as far as the check goes.
    await d.mode(sid, { autoMerge: false });
    await d.mode(sid, { autoMerge: true });
    await quiet();
    const again = await d.mergeJobs(sid);
    assert.equal(again?.id, first.id, 'the same stopped job, no new one');

    // The branch moves past it: now a new attempt is due.
    await writeFile(join(f.work, 'b.txt'), 'more\n', 'utf8');
    f.wg('add', 'b.txt');
    f.wg('commit', '-qm', 'more');
    await d.mode(sid, { autoMerge: true });
    // Polled with a time bound, not 100 x 100 ms: the enqueue is several git
    // calls, which under load alone outlast ten seconds.
    const t0 = Date.now();
    while (Date.now() - t0 < SETTLE_MS && (await d.mergeJobs(sid))?.id === first.id) await new Promise((r) => setTimeout(r, 250));
    assert.notEqual((await d.mergeJobs(sid))?.id, first.id, 'a new commit gets a new attempt');
    await d.settle(sid);
  } finally {
    await d.close();
  }
});
