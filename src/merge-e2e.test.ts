/**
 * The whole promise, end to end: the owner presses Merge on a branch that
 * conflicts with the target, and it lands without him -- combined by a model,
 * proven by the repository's own check, accepted by a reviewer from another
 * vendor -- while the session's folder and uncommitted files stay untouched
 * and no folder is left mid-merge. Real git, a real daemon, the owner's real
 * mq.ps1; the models are stand-ins that do what a model would.
 *
 * The conflict is the one measured 2026-09-27, which failed twice that day and
 * waited for the owner both times.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

import { Daemon } from './daemon.ts';
import { Store } from './state.ts';
import type { Provider } from './providers.ts';

type G = (...args: string[]) => ReturnType<typeof spawnSync>;
const REAL_MQ = join(homedir(), '.claude', 'bin', 'mq.ps1');

const COMBINED = 'export function state(q: boolean, owner = false) {\n  return q || owner ? "question" : "done";\n}\n';

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'senka-e2e-'));
  const g: G = (...args) => spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
  g('init', '-q', '-b', 'main');
  g('config', 'user.email', 't@t');
  g('config', 'user.name', 't');
  g('config', 'commit.gpgsign', 'false');
  // The repository's own proof: both sides' intent must be in the file.
  await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'e2e', scripts: { proof: 'node check.js' } }), 'utf8');
  await writeFile(
    join(dir, 'check.js'),
    "const t = require('fs').readFileSync('state.ts','utf8');\n" +
      "if (!t.includes('owner') || !t.includes('\"done\"') || /<<<<<<<|>>>>>>>/.test(t)) { console.error('state.ts lost a side'); process.exit(1); }\n",
    'utf8',
  );
  await writeFile(join(dir, 'state.ts'), 'export function state(q: boolean) {\n  return q ? "question" : "idle";\n}\n', 'utf8');
  g('add', '.');
  g('commit', '-qm', 'base');
  g('branch', 'feat/rail');
  // Senka's own shape: no `development`; origin/HEAD declares `main`.
  const bare = join(await mkdtemp(join(tmpdir(), 'senka-e2e-origin-')), 'origin.git');
  spawnSync('git', ['clone', '-q', '--bare', dir, bare]);
  g('remote', 'add', 'origin', bare);
  g('fetch', '-q', 'origin');
  g('remote', 'set-head', 'origin', 'main');
  // Nothing holds main: the shape the live folder now has (detached).
  const live = join(await mkdtemp(join(tmpdir(), 'senka-e2e-live-')), 'live');
  g('checkout', '-q', '--detach');
  g('worktree', 'add', '-q', '--detach', live, 'main');

  const work = join(await mkdtemp(join(tmpdir(), 'senka-e2e-wt-')), 'rail');
  g('worktree', 'add', '-q', work, 'feat/rail');
  const wg: G = (...args) => spawnSync('git', args, { cwd: work, encoding: 'utf8' });
  await writeFile(join(work, 'state.ts'), 'export function state(q: boolean) {\n  return q ? "question" : "done";\n}\n', 'utf8');
  wg('commit', '-qam', 'feat(rail): done instead of idle');

  // main moves on the same lines (in a helper folder, removed after).
  const helper = join(await mkdtemp(join(tmpdir(), 'senka-e2e-h-')), 'h');
  g('worktree', 'add', '-q', helper, 'main');
  await writeFile(join(helper, 'state.ts'), 'export function state(q: boolean, owner = false) {\n  return q || owner ? "question" : "idle";\n}\n', 'utf8');
  spawnSync('git', ['commit', '-qam', 'widen: waiting on the owner'], { cwd: helper });
  g('worktree', 'remove', '--force', helper);
  spawnSync('git', ['checkout', '-q', '--detach', 'main'], { cwd: live });

  // The session keeps working meanwhile: uncommitted, and must stay so.
  await writeFile(join(work, 'notes.txt'), 'half-written, not committed', 'utf8');
  return { dir, g, work, wg, live };
}

/** The resolver: writes the combined file and says done -- what a good model does. */
const resolver: Provider = {
  id: 'claude',
  capabilities: ['shell', 'repo', 'write', 'judgement'],
  async send(messages) {
    const last = messages[messages.length - 1];
    if (last?.role === 'tool') return { text: '', toolCalls: [{ id: 'd', name: 'done', input: { report: 'kept both sides' } }], stop: 'tools' as const };
    return { text: '', toolCalls: [{ id: 'w', name: 'write', input: { path: 'state.ts', content: COMBINED } }], stop: 'tools' as const };
  },
};

/** The reviewer: another vendor, accepts. */
const reviewer: Provider = {
  id: 'gpt',
  capabilities: ['judgement'],
  async send() {
    return { text: 'VERDICT: PASS\nboth the owner predicate and the done state survive', toolCalls: [], stop: 'end' as const };
  },
};

/** Press Merge in a fresh fixture with these reviewers; the finished job and the fixture. */
async function pressMerge(supervisors: Provider[] | undefined) {
  const f = await fixture();
  const mainBefore = String(f.g('rev-parse', 'main').stdout).trim();
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-e2e-state-'));
  const daemon = new Daemon({
    port: 0, stateRoot, providers: [resolver], ...(supervisors !== undefined ? { supervisors } : {}), system: 't', mqScriptPath: REAL_MQ, ownDir: f.live,
  });
  const { port, close } = await daemon.start();
  const base = `http://127.0.0.1:${port}`;
  try {
    const id = await new Store(stateRoot).create('rail', f.work, []);
    const r = (await (await fetch(`${base}/api/session/${id}/merge`, { method: 'POST' })).json()) as Record<string, unknown>;
    let job: Record<string, unknown> = {};
    // Patience by the clock, not a limit under test: a real merge took longer than 1800 polls at 100% CPU (2026-12-13).
    const until = Date.now() + 480_000;
    while (Date.now() < until) {
      job = (await (await fetch(`${base}/api/merge-jobs/${String(r['jobId'])}`)).json()) as Record<string, unknown>;
      if (['merged', 'already-merged', 'needs-owner', 'failed'].includes(String(job['state']))) break;
      await new Promise((res) => setTimeout(res, 100));
    }
    return { f, job, mainBefore };
  } finally {
    await close();
  }
}

test('a merge handed in by FOLDER (jobq, Claude Code sessions) lands in the same queue, branch read from the folder', { skip: !existsSync(REAL_MQ) && 'no ~/.claude/bin/mq.ps1' }, async () => {
  const f = await fixture();
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-e2e-state-'));
  const daemon = new Daemon({ port: 0, stateRoot, providers: [], system: 't', mqScriptPath: REAL_MQ, ownDir: f.live });
  const { port, close } = await daemon.start();
  const base = `http://127.0.0.1:${port}`;
  const post = async (body: unknown) =>
    (await (await fetch(`${base}/api/merge/folder`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).json()) as Record<string, unknown>;
  try {
    const r = await post({ dir: f.work, title: 'from jobq' });
    assert.equal(r['ok'], true, JSON.stringify(r));
    assert.equal(r['branch'], 'feat/rail', 'the branch comes from the folder');
    assert.equal(r['target'], 'main');
    const job = (await (await fetch(`${base}/api/merge-jobs/${String(r['jobId'])}`)).json()) as Record<string, unknown>;
    assert.equal(job['branch'], 'feat/rail');

    // The panel's row carries the work order and the step track (2026-10-07).
    const list = (await (await fetch(`${base}/api/jobs`)).json()) as { jobs: Record<string, unknown>[] };
    const row = list.jobs.find((x) => x['id'] === r['jobId']);
    assert.ok(row, JSON.stringify(list));
    assert.equal(typeof row['repoName'], 'string');
    assert.ok('step' in row && 'usualMin' in row, JSON.stringify(row));

    // A folder that does not exist, or one sitting on the target itself, is refused.
    assert.equal((await post({ dir: join(f.dir, 'nope') }))['ok'], false);
    const onTarget = await post({ dir: f.live });
    assert.equal(onTarget['ok'], false);

    // A named target must be the integration branch or main/master -- never
    // some other branch, and never one that does not exist.
    const other = await post({ dir: f.work, target: 'release/1' });
    assert.equal(other['ok'], false);
    assert.match(String(other['error']), /neither/);
    assert.equal((await post({ dir: f.work, target: 'master' }))['ok'], false, 'master does not exist in this repository');

    // mq.ps1 hands a ship-it target over only to a Senka that says it honours it.
    const st = (await (await fetch(`${base}/api/status`)).json()) as Record<string, unknown>;
    assert.equal(st['mergeFolderTargets'], true);
  } finally {
    await close();
  }
});

test('a model is never its own reviewer: same vendor, or no reviewer at all, refuses the merge as unavailable', { skip: !existsSync(REAL_MQ) && 'no ~/.claude/bin/mq.ps1' }, async () => {
  // The resolver is 'claude'; a 'claude' reviewer would approve its own work.
  const selfReview: Provider = { ...reviewer, id: 'claude' };
  for (const supervisors of [[selfReview], undefined]) {
    const { f, job, mainBefore } = await pressMerge(supervisors);
    assert.equal(job['state'], 'failed', JSON.stringify(job));
    assert.match(String(job['reason']), /different vendor/);
    assert.equal(String(f.g('rev-parse', 'main').stdout).trim(), mainBefore, 'nothing landed');
    assert.doesNotMatch(String(f.g('worktree', 'list', '--porcelain').stdout), /senka-merge-/, 'and no folder is left');
  }
});

test('the rail learns each session\'s merge from /api/status, and "try again" makes a new job only for a stopped one', { skip: !existsSync(REAL_MQ) && 'no ~/.claude/bin/mq.ps1' }, async () => {
  const f = await fixture();
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-e2e-state-'));
  // No model: the conflict cannot be combined, so the job stops (failed).
  const daemon = new Daemon({ port: 0, stateRoot, providers: [], system: 't', mqScriptPath: REAL_MQ, ownDir: f.live });
  const { port, close } = await daemon.start();
  const base = `http://127.0.0.1:${port}`;
  const get = async (p: string) => (await (await fetch(`${base}${p}`)).json()) as Record<string, unknown>;
  const post = async (p: string) => (await (await fetch(`${base}${p}`, { method: 'POST' })).json()) as Record<string, unknown>;
  const settle = async (id: string) => {
    const until = Date.now() + 480_000; // patience by the clock, as below
    while (Date.now() < until) {
      const j = await get(`/api/merge-jobs/${id}`);
      if (['merged', 'already-merged', 'needs-owner', 'failed'].includes(String(j['state']))) return j;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error('did not finish');
  };
  try {
    const sid = await new Store(stateRoot).create('rail', f.work, []);
    const first = await post(`/api/session/${sid}/merge`);
    const done = await settle(String(first['jobId']));
    assert.equal(done['state'], 'failed', JSON.stringify(done));

    const row = ((await get('/api/status'))['sessions'] as { id: string; merge?: { state: string; target: string } }[]).find((s) => s.id === sid);
    assert.deepEqual({ state: row?.merge?.state, target: row?.merge?.target }, { state: 'failed', target: 'main' });

    const again = await post(`/api/merge-jobs/${String(first['jobId'])}/retry`);
    assert.equal(again['ok'], true, JSON.stringify(again));
    assert.notEqual(again['jobId'], first['jobId'], 'a new job');
    const second = await settle(String(again['jobId']));
    assert.equal(second['branch'], 'feat/rail');
    assert.equal((await get(`/api/merge-jobs/${String(first['jobId'])}`))['state'], 'failed', 'the old one is kept as it was');

    // Only a stopped job is retried; an unknown one is refused.
    assert.equal((await post('/api/merge-jobs/does-not-exist/retry'))['ok'], false);

    // A stopped merge is still listed, with what its cleanup left if anything,
    // however old -- only a LANDED merge ages out of the list. One row per
    // branch: the retry replaced the first job, so the newest stands for it.
    const listed = ((await get(`/api/jobs?session=${sid}`))['jobs'] as { id: string; state: string }[]).map((j) => j.id);
    assert.ok(listed.includes(String(again['jobId'])), 'the stopped retry is listed');
    assert.ok(!listed.includes(String(first['jobId'])), 'the job it replaced is history, not a second row');
  } finally {
    await close();
  }
});

test('a conflicting branch lands without the owner, both sides kept, session brought up to it, nothing left mid-merge', { skip: !existsSync(REAL_MQ) && 'no ~/.claude/bin/mq.ps1' }, async () => {
  const f = await fixture();
  const tip = String(f.wg('rev-parse', 'HEAD').stdout).trim();
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-e2e-state-'));
  const daemon = new Daemon({
    port: 0, stateRoot, providers: [resolver], supervisors: [reviewer], system: 't', mqScriptPath: REAL_MQ, ownDir: f.live,
  });
  const { port, close } = await daemon.start();
  const base = `http://127.0.0.1:${port}`;
  const seen: string[] = [];
  try {
    const id = await new Store(stateRoot).create('rail', f.work, []);
    const r = (await (await fetch(`${base}/api/session/${id}/merge`, { method: 'POST' })).json()) as Record<string, unknown>;
    assert.equal(r['queued'], true, JSON.stringify(r));

    let job: Record<string, unknown> = {};
    // Patience by the clock, not a limit under test: a real merge took longer than 1800 polls at 100% CPU (2026-12-13).
    const until = Date.now() + 480_000;
    while (Date.now() < until) {
      job = (await (await fetch(`${base}/api/merge-jobs/${String(r['jobId'])}`)).json()) as Record<string, unknown>;
      if (seen[seen.length - 1] !== job['state']) seen.push(String(job['state']));
      if (['merged', 'already-merged', 'needs-owner', 'failed'].includes(String(job['state']))) break;
      await new Promise((res) => setTimeout(res, 100));
    }
    assert.equal(job['state'], 'merged', JSON.stringify(job));
    assert.ok(seen.includes('resolving'), `went through resolving: ${seen.join(' > ')}`);

    // Landed, with both sides.
    assert.equal(f.g('merge-base', '--is-ancestor', tip, 'main').status, 0, 'the session tip is in main');
    assert.equal(String(f.g('show', 'main:state.ts').stdout), COMBINED);
    // The session: brought up to the landed resolution (2026-11-02, adoptLanded), so its
    // next merge does not meet the same conflict; its own commits kept, uncommitted file untouched.
    const head = String(f.wg('rev-parse', 'HEAD').stdout).trim();
    assert.notEqual(head, tip);
    assert.equal(f.g('merge-base', '--is-ancestor', tip, head).status, 0, 'the session tip is kept under the resolution');
    assert.equal(f.g('merge-base', '--is-ancestor', head, 'main').status, 0, 'the session holds what landed');
    assert.match(String(job['adopted']), /now holds the resolution/);
    assert.equal(await readFile(join(f.work, 'notes.txt'), 'utf8'), 'half-written, not committed');
    // No folder mid-merge, no resolution folder left, the live folder followed.
    const worktrees = String(f.g('worktree', 'list', '--porcelain').stdout);
    assert.doesNotMatch(worktrees, /senka-merge-|mq-main/);
    assert.equal(String(spawnSync('git', ['rev-parse', 'HEAD'], { cwd: f.live, encoding: 'utf8' }).stdout).trim(), String(f.g('rev-parse', 'main').stdout).trim());
    assert.match(String(job['live']), /live folder moved/);
  } finally {
    await close();
  }
});
