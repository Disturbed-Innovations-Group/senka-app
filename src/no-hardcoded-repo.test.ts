/**
 * No repository is named in Senka: the folder a session was opened on IS the
 * repository, and merge, ship it, the job list, the preview and memory all
 * follow from it.
 *
 * Measured 2026-09-25: the merge queue, the preview and the memory folder were
 * all hard-coded to Stvorio's checkout, so a merge pressed in a Senka session
 * was handed to Stvorio's queue, which did not have the branch.
 *
 * Real git repositories and a real daemon; the queue and mq.ps1 are stand-ins
 * that record WHERE they were run and with what, because "which repository"
 * is the property under test.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdtemp, mkdir, access, readdir } from 'node:fs/promises';
import { tmpdir, homedir } from 'node:os';
import { existsSync } from 'node:fs';
import { join, basename } from 'node:path';
import { spawnSync } from 'node:child_process';

import { repoRoot, worktreeOn, hasPreviewWorktree } from './worktree.ts';
import { Daemon } from './daemon.ts';
import { Store } from './state.ts';
import type { Provider } from './providers.ts';

type G = (...args: string[]) => ReturnType<typeof spawnSync>;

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
  g('branch', 'feat/x');
  // The main checkout holds the integration branch, as on the owner's machine.
  g('checkout', '-q', '-b', 'development');
  return { dir, g };
}

/** A worktree of `dir` on `branch`, in a folder named `name`. */
async function worktree(r: { g: G }, branch: string, name: string): Promise<string> {
  const wt = join(await mkdtemp(join(tmpdir(), 'senka-nhr-wt-')), name);
  r.g('worktree', 'add', '-q', wt, branch);
  return wt;
}

/**
 * A stand-in script that records the folder it ran in and its arguments.
 * `which` (asked before a merge in a repository without its own orchestrator)
 * answers like an mq.ps1 with no home orchestrator and is not recorded: the
 * log holds only the calls that would move a branch.
 */
async function recorder(dir: string, name: string, reply: string): Promise<{ path: string; log: string }> {
  const log = join(dir, `${name}.log`);
  const path = join(dir, `${name}.ps1`);
  await writeFile(
    path,
    `if ($args[0] -eq 'which') { Write-Output 'fallback nema mq-home.txt'; exit 0 }\r\n` +
      `Add-Content -Encoding utf8 -Path '${log}' -Value ((Get-Location).Path + '>' + ($args -join '|'))\r\nWrite-Output '${reply}'\r\n`,
    'utf8',
  );
  return { path, log };
}

/** A merge answer that queued a job: wait for the job to finish and return it. */
async function settle(base: string, r: Record<string, unknown>): Promise<Record<string, unknown>> {
  if (typeof r['jobId'] !== 'string' || r['queued'] !== true) return r;
  // Patience by the clock, not a limit under test: a real merge took longer than this allowed at 100% CPU (2026-12-13).
  const until = Date.now() + 480_000;
  while (Date.now() < until) {
    const j = (await (await fetch(`${base}/api/merge-jobs/${r['jobId']}`)).json()) as Record<string, unknown>;
    if (['merged', 'already-merged', 'needs-owner', 'failed'].includes(String(j['state']))) return j;
    await new Promise((res) => setTimeout(res, 100));
  }
  throw new Error(`merge job ${String(r['jobId'])} did not finish`);
}

const silent: Provider = {
  id: 'silent',
  capabilities: [],
  async send() {
    return { text: '', toolCalls: [], stop: 'end' as const };
  },
};

test('no source file names a repository', async () => {
  // Every shipped file, not only the daemon: a helper added later must not be
  // able to bring the name back. Tests are exempt -- fixtures may name one.
  const files: string[] = [];
  for (const sub of ['src', 'web']) {
    for (const f of await readdir(join(process.cwd(), sub), { recursive: true })) {
      if (/\.(ts|js|mjs)$/.test(f) && !/\.test\.ts$/.test(f)) files.push(join(sub, f));
    }
  }
  assert.ok(files.length > 20, `found the sources (${files.length})`);
  for (const f of files) {
    const src = await readFile(join(process.cwd(), f), 'utf8');
    // Comments may tell history; code may not name a checkout.
    const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    assert.equal(/stvorio/i.test(code), false, `${f}: no Stvorio path in code`);
    assert.equal(/Documents['"`,\s\\/]+['"`]?GitHub/.test(code), false, `${f}: no Documents/GitHub path in code`);
  }
});

test('repoRoot, worktreeOn, hasPreviewWorktree read the repository, from any of its folders', async () => {
  const r = await repo('senka-nhr-root-');
  const wt = await worktree(r, 'feat/x', 'x');
  const fromMain = await repoRoot(r.dir);
  const fromWt = await repoRoot(wt);
  assert.ok(fromMain !== null && fromWt !== null);
  assert.equal(fromWt.toLowerCase(), fromMain.toLowerCase(), 'a worktree names its main checkout');
  assert.equal(basename(fromMain), basename(r.dir));

  const dev = await worktreeOn(wt, 'development');
  assert.ok(dev !== null);
  assert.equal(basename(dev), basename(r.dir), 'development is checked out in the main folder');
  assert.equal(await worktreeOn(wt, 'no-such-branch'), null);

  assert.equal(await hasPreviewWorktree(wt, 'preview'), false, 'no preview worktree yet');
  const prev = join(await mkdtemp(join(tmpdir(), 'senka-nhr-prev-')), 'preview');
  r.g('worktree', 'add', '-q', '--detach', prev, 'development');
  assert.equal(await hasPreviewWorktree(wt, 'preview'), true, 'now the repository keeps one');

  assert.equal(await repoRoot(await mkdtemp(join(tmpdir(), 'senka-nhr-plain-'))), null, 'a plain folder has no repository');
});

test('merge, ship it, jobs and preview follow the SESSION\'s repository', async () => {
  // A: keeps no queue -- merges through mq.ps1, has no ship-it path.
  // B: keeps scripts/jobq.ps1 -- merges and ships through it.
  const a = await repo('senka-nhr-a-');
  const b = await repo('senka-nhr-b-');
  await mkdir(join(b.dir, 'scripts'));
  const jobq = await recorder(join(b.dir, 'scripts'), 'jobq', 'Primljeno: 0042-merge');
  const tools = await mkdtemp(join(tmpdir(), 'senka-nhr-tools-'));
  const mq = await recorder(tools, 'mq', 'MERGE-OVANO');

  const aWork = await worktree(a, 'feat/x', 'ax');
  // Real work on A's branch: a branch with nothing new is already merged,
  // and the queue now says so without calling mq.ps1.
  await writeFile(join(aWork, 'x.txt'), 'work', 'utf8');
  spawnSync('git', ['add', 'x.txt'], { cwd: aWork });
  spawnSync('git', ['commit', '-qm', 'work'], { cwd: aWork });
  const bWork = await worktree(b, 'feat/x', 'bx');
  const bPreview = join(await mkdtemp(join(tmpdir(), 'senka-nhr-bp-')), 'preview');
  b.g('worktree', 'add', '-q', '--detach', bPreview, 'development');

  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-nhr-state-'));
  const daemon = new Daemon({
    port: 0,
    stateRoot,
    providers: [silent],
    system: 'test system',
    mqScriptPath: mq.path,
    previewUrl: 'http://127.0.0.1:9/',
    previewWorktree: 'preview',
  });
  const { port, close } = await daemon.start();
  const base = `http://127.0.0.1:${port}`;
  const get = async (p: string) => (await (await fetch(`${base}${p}`)).json()) as Record<string, unknown>;
  const post = async (p: string) => (await (await fetch(`${base}${p}`, { method: 'POST' })).json()) as Record<string, unknown>;
  try {
    const store = new Store(stateRoot);
    const inA = await store.create('a', aWork, []);
    const inB = await store.create('b', bWork, []);

    // Merge in A: no queue of its own, so the daemon's queue lands it through
    // mq.ps1 -- run in the folder holding development. (The stand-in mq.ps1
    // does not really merge, so the job ends refusing to call it merged.)
    const ma = await post(`/api/session/${inA}/merge`);
    assert.equal(ma['ok'], true, JSON.stringify(ma));
    assert.equal(ma['queued'], true, 'queued, answered at once');
    assert.equal(ma['target'], 'development');
    const job = await settle(base, ma);
    assert.equal(job['state'], 'failed', JSON.stringify(job));
    assert.match(String(job['reason']), /mq\.ps1 answered 0, but feat\/x is not in development/);
    const mqCalls = (await readFile(mq.log, 'utf8')).trim().split(/\r?\n/);
    assert.equal(mqCalls.length, 1);
    const [mqWhere, mqArgs] = (mqCalls[0] ?? '').split('>');
    assert.equal(basename(mqWhere ?? '').toLowerCase(), basename(a.dir).toLowerCase(), 'in A\'s development folder');
    assert.equal(mqArgs, 'merge|-Branch|feat/x|-Target|development', 'the target travels with every merge');

    // Merge in B: B keeps a jobq.ps1, but since 2026-10-02 a merge from Senka
    // never goes there (one orchestrator per merge -- jobq's worker and this
    // queue raced for one branch). It is the daemon's queue, run in B.
    // B's branch has nothing new: since 2026-10-12 the button answers that at
    // once, measured in B's own git, instead of queuing a job that quietly
    // ends "already merged" (session-merge.ts). Neither jobq nor mq runs.
    const mb = await post(`/api/session/${inB}/merge`);
    assert.equal(mb['ok'], false, JSON.stringify(mb));
    assert.equal(mb['jobId'], undefined, 'nothing queued for nothing');
    assert.deepEqual(mb['merged'], { branch: 'feat/x', into: 'development', at: null, how: 'same-commit' });
    assert.match(String(mb['error']), /nothing to merge/);
    assert.equal((await readFile(mq.log, 'utf8')).trim().split(/\r?\n/).length, 1, 'mq.ps1 ran only for A');
    await assert.rejects(access(jobq.log), 'jobq.ps1 was never called for a merge');

    // Ship it: since 2026-10-11 A (no queue of its own, but mq.ps1 and a main
    // beside development) ships through the daemon's queue and a push; B
    // through its own jobq chain. Both list what waits, each from its own repo.
    const wa = await get(`/api/session/${inA}/ship-it/waiting`);
    assert.equal(wa['ok'], true, JSON.stringify(wa));
    assert.equal(wa['production'], 'main');
    assert.equal(wa['via'], 'push', 'A ships by merging into main and pushing');
    const wb = await get(`/api/session/${inB}/ship-it/waiting`);
    assert.equal(wb['ok'], true, JSON.stringify(wb));
    assert.equal(wb['production'], 'main');
    assert.equal(wb['via'], 'queue', "B ships through its own queue's chain");

    // The job list is the session's repository's. A has no jobq.ps1 but merges
    // through the daemon's own queue, and its job is listed there.
    const ja = await get(`/api/jobs?session=${inA}`);
    assert.equal(ja['configured'], true);
    assert.deepEqual((ja['jobs'] as { id: string }[]).map((j) => j.id), [ma['jobId']]);
    assert.equal((await get(`/api/jobs?session=${inB}`))['configured'], true);
    assert.equal((await get('/api/jobs'))['configured'], false, 'no session, no machine-wide queue');

    // Preview: B keeps a preview worktree, A does not.
    assert.equal((await get(`/api/preview?session=${inB}`))['url'], 'http://127.0.0.1:9/');
    const pa = await get(`/api/preview?session=${inA}`);
    assert.equal(pa['url'], null);
    assert.equal(pa['foreign'], true);
    assert.match(String(pa['error']), /no preview server/);
  } finally {
    await close();
  }
  await assert.rejects(access(join(a.dir, 'scripts', 'jobq.ps1')), 'A never gained a queue');
});

test('a SESSION\'s submit_merge in a repository with no queue merges through mq.ps1, like the button', async () => {
  // Measured 2026-09-27: in Senka's own repository every session's submit_merge
  // answered "no merge queue is configured" while the panel's button merged
  // fine through mq.ps1 -- and policy refuses git merge, so the model had no
  // path left and stopped to ask the owner, session after session.
  const a = await repo('senka-nhr-sm-');
  const aWork = await worktree(a, 'feat/x', 'smx');
  await writeFile(join(aWork, 'x.txt'), 'work', 'utf8');
  spawnSync('git', ['add', 'x.txt'], { cwd: aWork });
  spawnSync('git', ['commit', '-qm', 'work'], { cwd: aWork });
  const tools = await mkdtemp(join(tmpdir(), 'senka-nhr-smtools-'));
  const mq = await recorder(tools, 'mq', 'MERGE-OVANO');

  let toolAnswer = '';
  const merger: Provider = {
    id: 'claude',
    capabilities: ['shell', 'repo', 'write', 'judgement'],
    async send(messages) {
      const last = messages[messages.length - 1];
      if (last?.role === 'tool') {
        toolAnswer = String(last.content);
        return { text: '', toolCalls: [{ id: 'd1', name: 'done', input: { report: 'merged' } }], stop: 'tools' as const };
      }
      return { text: '', toolCalls: [{ id: 'm1', name: 'submit_merge', input: { branch: 'feat/x' } }], stop: 'tools' as const };
    },
  };

  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-nhr-smstate-'));
  const daemon = new Daemon({ port: 0, stateRoot, providers: [merger], system: 't', mqScriptPath: mq.path });
  const { port, close } = await daemon.start();
  const base = `http://127.0.0.1:${port}`;
  const post = async (u: string, b: unknown) =>
    (await (await fetch(`${base}${u}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) })).json()) as Record<string, unknown>;
  try {
    const { id } = (await post('/api/session', { title: 't', workDir: aWork, scope: [], proveBeforeDone: false })) as { id: string };
    await post(`/api/session/${id}/send`, { text: 'merge it' });

    // The tool queues the same job the button would, and answers at once.
    const queued = /queued the merge of feat\/x into development as job (\S+) /.exec(toolAnswer);
    assert.ok(queued !== null, toolAnswer);
    assert.doesNotMatch(toolAnswer, /no merge queue is configured/);
    await settle(base, { jobId: queued[1], queued: true });

    const calls = (await readFile(mq.log, 'utf8')).trim().split(/\r?\n/);
    assert.equal(calls.length, 1, 'mq.ps1 ran once');
    const [where, args] = (calls[0] ?? '').split('>');
    assert.equal(basename(where ?? '').toLowerCase(), basename(a.dir).toLowerCase(), 'in the folder holding development');
    assert.equal(args, 'merge|-Branch|feat/x|-Target|development', 'the target travels with it');
  } finally {
    await close();
  }
});

test('a repository that declares no integration branch gets a reason from submit_merge, and mq.ps1 is never run', async () => {
  // No `development`, no origin/HEAD: integrationBranch's last resort is the
  // branch checked out now, which from a session on feat/x is feat/x itself.
  const dir = await mkdtemp(join(tmpdir(), 'senka-nhr-nodecl-'));
  const g: G = (...args) => spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
  g('init', '-q', '-b', 'main');
  g('config', 'user.email', 't@t');
  g('config', 'user.name', 't');
  g('config', 'commit.gpgsign', 'false');
  await writeFile(join(dir, 'a.txt'), 'one', 'utf8');
  g('add', 'a.txt');
  g('commit', '-qm', 'first');
  g('branch', 'feat/x');
  const work = await worktree({ g }, 'feat/x', 'ndx');
  const tools = await mkdtemp(join(tmpdir(), 'senka-nhr-ndtools-'));
  const mq = await recorder(tools, 'mq', 'MERGE-OVANO');

  let toolAnswer = '';
  const merger: Provider = {
    id: 'claude',
    capabilities: ['shell', 'repo', 'write', 'judgement'],
    async send(messages) {
      const last = messages[messages.length - 1];
      if (last?.role === 'tool') {
        toolAnswer = String(last.content);
        return { text: '', toolCalls: [{ id: 'd1', name: 'done', input: { report: 'stopped' } }], stop: 'tools' as const };
      }
      return { text: '', toolCalls: [{ id: 'm1', name: 'submit_merge', input: { branch: 'feat/x' } }], stop: 'tools' as const };
    },
  };
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-nhr-ndstate-'));
  const daemon = new Daemon({ port: 0, stateRoot, providers: [merger], system: 't', mqScriptPath: mq.path });
  const { port, close } = await daemon.start();
  const base = `http://127.0.0.1:${port}`;
  const post = async (u: string, b: unknown) =>
    (await (await fetch(`${base}${u}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) })).json()) as Record<string, unknown>;
  try {
    const { id } = (await post('/api/session', { title: 't', workDir: work, scope: [], proveBeforeDone: false })) as { id: string };
    await post(`/api/session/${id}/send`, { text: 'merge it' });
    assert.match(toolAnswer, /declares no integration branch/);
    assert.equal(existsSync(mq.log), false, 'mq.ps1 was never run');
  } finally {
    await close();
  }
});

/**
 * The owner's real mq.ps1, not a stand-in: what is under test is that the
 * merge LANDS in a branch no folder holds, and a recorder cannot show that.
 * A machine without it skips rather than passing on nothing.
 */
const REAL_MQ = join(homedir(), '.claude', 'bin', 'mq.ps1');
const hasRealMq = existsSync(REAL_MQ);

/** Every worktree git knows, as paths -- the before/after a merge must leave equal. */
function worktreePaths(g: G): string[] {
  return String(g('worktree', 'list', '--porcelain').stdout)
    .split(/\r?\n/)
    .filter((l) => l.startsWith('worktree '))
    .sort();
}

async function mergeIn(dir: string, mqScriptPath: string, label: string): Promise<Record<string, unknown>> {
  const stateRoot = await mkdtemp(join(tmpdir(), `senka-nhr-state-${label}-`));
  const daemon = new Daemon({ port: 0, stateRoot, providers: [silent], system: 'test system', mqScriptPath });
  const { port, close } = await daemon.start();
  try {
    const id = await new Store(stateRoot).create(label, dir, []);
    const base = `http://127.0.0.1:${port}`;
    const r = (await (await fetch(`${base}/api/session/${id}/merge`, { method: 'POST' })).json()) as Record<string, unknown>;
    // The button queues; the outcome is the job's. `ok` keeps meaning "landed".
    const j = await settle(base, r);
    return { ...r, ...j, ok: j['state'] === 'merged' || j['state'] === 'already-merged' };
  } finally {
    await close();
  }
}

test('no folder holds the integration branch: the merge lands anyway, and leaves no folder behind', { skip: !hasRealMq && 'no ~/.claude/bin/mq.ps1 on this machine' }, async () => {
  // C's main checkout is on main and the session on feat/x: development
  // exists but is checked out nowhere -- Senka's own shape on 2026-09-26.
  const c = await repo('senka-nhr-c-');
  c.g('checkout', '-q', 'main');
  const cWork = await worktree(c, 'feat/x', 'cx');
  await writeFile(join(cWork, 'x.txt'), 'work', 'utf8');
  spawnSync('git', ['add', 'x.txt'], { cwd: cWork });
  spawnSync('git', ['commit', '-qm', 'work'], { cwd: cWork });
  const before = worktreePaths(c.g);

  const r = await mergeIn(cWork, REAL_MQ, 'c');
  assert.equal(r['ok'], true, JSON.stringify(r));
  assert.equal(r['target'], 'development');
  assert.equal(c.g('merge-base', '--is-ancestor', 'feat/x', 'development').status, 0, 'feat/x is in development');
  assert.deepEqual(worktreePaths(c.g), before, 'the folder made for the merge is gone');
  assert.equal(String(c.g('rev-parse', '--abbrev-ref', 'HEAD').stdout).trim(), 'main', 'the main checkout was not moved');
});

test('no folder holds it and the merge conflicts: refused, development untouched, no folder left', { skip: !hasRealMq && 'no ~/.claude/bin/mq.ps1 on this machine' }, async () => {
  const c = await repo('senka-nhr-k-');
  await writeFile(join(c.dir, 'a.txt'), 'development side', 'utf8');
  c.g('commit', '-qam', 'dev side');
  c.g('checkout', '-q', 'main');
  const cWork = await worktree(c, 'feat/x', 'kx');
  await writeFile(join(cWork, 'a.txt'), 'feature side', 'utf8');
  spawnSync('git', ['commit', '-qam', 'feature side'], { cwd: cWork });
  const dev = String(c.g('rev-parse', 'development').stdout).trim();
  const before = worktreePaths(c.g);

  const r = await mergeIn(cWork, REAL_MQ, 'k');
  // A conflict must never read as merged. The silent test provider combines
  // nothing, so the attempt fails with that reason -- not dressed up as a
  // decision for the owner.
  assert.equal(r['ok'], false, JSON.stringify(r));
  assert.equal(r['state'], 'failed', JSON.stringify(r));
  assert.match(String(r['reason']), /conflict markers/);
  assert.ok(String(r['reason']).length > 0);
  assert.equal(String(c.g('rev-parse', 'development').stdout).trim(), dev, 'development did not move');
  assert.deepEqual(worktreePaths(c.g), before, 'no folder left behind');
});

test('only origin has the integration branch: a local one is made from it, and the merge lands', { skip: !hasRealMq && 'no ~/.claude/bin/mq.ps1 on this machine' }, async () => {
  const src = await repo('senka-nhr-o-');
  const clone = await mkdtemp(join(tmpdir(), 'senka-nhr-clone-'));
  spawnSync('git', ['clone', '-q', src.dir, clone]);
  const g: G = (...args) => spawnSync('git', args, { cwd: clone, encoding: 'utf8' });
  g('config', 'user.email', 't@t');
  g('config', 'user.name', 't');
  g('config', 'commit.gpgsign', 'false');
  g('checkout', '-q', '-b', 'feat/y', 'origin/feat/x');
  // The clone checked out origin's HEAD (development); only origin keeps it now.
  g('branch', '-q', '-D', 'development');
  await writeFile(join(clone, 'y.txt'), 'y', 'utf8');
  g('add', 'y.txt');
  g('commit', '-qm', 'y');
  assert.notEqual(g('rev-parse', '--verify', '--quiet', 'refs/heads/development').status, 0, 'no local development yet');

  const r = await mergeIn(clone, REAL_MQ, 'o');
  assert.equal(r['ok'], true, JSON.stringify(r));
  assert.equal(g('merge-base', '--is-ancestor', 'feat/y', 'development').status, 0, 'feat/y is in development');
  assert.equal(String(g('rev-parse', '--abbrev-ref', 'development@{u}').stdout).trim(), 'origin/development', 'made from origin');
});
