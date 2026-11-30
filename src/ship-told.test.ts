/**
 * A ship-it job that ENDS while Senka is off (2026-10-28, job 0263: pressed
 * 22:31, Senka restarted 22:46, ended 23:10 -- no session heard). On the next
 * start the session on its branch is told exactly once; a further restart
 * tells nobody, and history from before the first start is never replayed.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

import { Daemon } from './daemon.ts';
import { Store } from './state.ts';
import { ShipToldLedger } from './ship-told.ts';
import type { Provider } from './providers.ts';

const silent: Provider = {
  id: 'silent',
  capabilities: [],
  async send() {
    return { text: '', toolCalls: [], stop: 'end' as const };
  },
};

test('ShipToldLedger: fresh until written, per-session marks and the settled mark survive a reopen', async () => {
  const file = join(await mkdtemp(join(tmpdir(), 'senka-told-')), 'ship-told.json');
  const a = await ShipToldLedger.open(file);
  assert.equal(a.fresh, true);
  await a.mark('r|0263', ['s1']);
  const b = await ShipToldLedger.open(file);
  assert.equal(b.fresh, false);
  assert.equal(b.has('r|0263', 's1'), true);
  assert.equal(b.has('r|0263', 's2'), false);
  assert.equal(b.settled('r|0263'), false);
  await b.mark('r|0263', ['*']);
  assert.equal((await ShipToldLedger.open(file)).has('r|0263', 's2'), true, 'settled covers everyone');
  await writeFile(file, '{not json', 'utf8');
  await assert.rejects(ShipToldLedger.open(file), 'a broken file is an error, never an empty ledger');
});

async function shipLines(stateRoot: string, sid: string): Promise<string[]> {
  const snap = await new Store(stateRoot).load(sid);
  return (snap?.records ?? []).flatMap((r) => (r.t === 'outcome' && r.report.startsWith('Ship it') ? [r.report] : []));
}

async function until(f: () => Promise<boolean>, ms: number): Promise<void> {
  for (const end = Date.now() + ms; Date.now() < end;) {
    if (await f()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
}

test('a ship that ended while Senka was off is told once on the next start, and never again', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-told-repo-'));
  const g = (...args: string[]) => spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
  g('init', '-q', '-b', 'main');
  g('config', 'user.email', 't@t');
  g('config', 'user.name', 't');
  g('config', 'commit.gpgsign', 'false');
  g('commit', '-q', '--allow-empty', '-m', 'init');
  g('checkout', '-q', '-b', 'wip/session-a');
  const jobs = join(dir, '.git', 'merge-orchestrator', 'jobs');
  await mkdir(jobs, { recursive: true });
  const put = (n: string, v: unknown) => writeFile(join(jobs, n), JSON.stringify(v), 'utf8');
  // Old history, ended before Senka ever kept the ledger: never replayed.
  await put('0100-ship-it-a.json', { jobId: '0100-ship-it', type: 'ship-it', branch: 'wip/session-a', state: 'done', result: { exitCode: 0, summary: 'old' } });
  await put('0263-ship-it-a.json', { jobId: '0263-ship-it', type: 'ship-it', branch: 'wip/session-a wip/session-b', state: 'claimed' });

  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-told-state-'));
  const sid = await new Store(stateRoot).create('stvorio work', dir, []);
  const run = async (wait: (() => Promise<boolean>) | null, ms: number) => {
    const d = new Daemon({ port: 0, stateRoot, providers: [silent], system: 'test system', jobq: { scriptPath: join(dir, 'jobq.ps1'), repoDir: dir } });
    const { close } = await d.start();
    try {
      if (wait === null) await new Promise((r) => setTimeout(r, ms));
      else await until(wait, ms);
    } finally {
      await close();
    }
  };

  // 1. Senka runs while the ship is open, then is turned off (22:46).
  await run(null, 1500);
  assert.deepEqual(await shipLines(stateRoot, sid), [], 'nothing ended yet, and the old job is not replayed');

  // 2. The ship ends while no Senka runs (23:10).
  await put('0263-ship-it-a.json', { jobId: '0263-ship-it', type: 'ship-it', branch: 'wip/session-a wip/session-b', state: 'done', result: { exitCode: 0, summary: 'both live', finishedUtc: '2026-10-28T22:10:11Z' } });

  // 3. Next start: told exactly once.
  await run(async () => (await shipLines(stateRoot, sid)).length > 0, 30_000);
  const first = await shipLines(stateRoot, sid);
  assert.equal(first.length, 1, JSON.stringify(first));
  assert.match(first[0] ?? '', /^Ship it succeeded .*wip\/session-a.*both live/);

  // 4. Another restart: nothing more.
  await run(null, 2000);
  assert.deepEqual(await shipLines(stateRoot, sid), first);
});

test('ShipToldLedger: who pressed survives a reopen and is dropped once the job is settled', async () => {
  const file = join(await mkdtemp(join(tmpdir(), 'senka-told-')), 'ship-told.json');
  const a = await ShipToldLedger.open(file);
  await a.press('r|0280', 'presser');
  assert.equal((await ShipToldLedger.open(file)).presser('r|0280'), 'presser');
  await a.mark('r|0280', ['*']);
  assert.equal((await ShipToldLedger.open(file)).presser('r|0280'), null);
});

// 2026-10-31, job 0280: the shipped branch's session works in its own worktree; a folder match never told it.
test('a ship is told to the session working on its branch in a separate worktree', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-told-wt-'));
  const g = (...args: string[]) => spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
  g('init', '-q', '-b', 'main');
  g('config', 'user.email', 't@t');
  g('config', 'user.name', 't');
  g('config', 'commit.gpgsign', 'false');
  g('commit', '-q', '--allow-empty', '-m', 'init');
  const wt = `${dir}-wt`;
  g('worktree', 'add', '-q', '-b', 'wip/session-w', wt);
  const jobs = join(dir, '.git', 'merge-orchestrator', 'jobs');
  await mkdir(jobs, { recursive: true });
  const put = (n: string, v: unknown) => writeFile(join(jobs, n), JSON.stringify(v), 'utf8');
  await put('0280-ship-it-w.json', { jobId: '0280-ship-it', type: 'ship-it', branch: 'wip/session-w', state: 'claimed' });

  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-told-state-'));
  const sid = await new Store(stateRoot).create('worktree work', wt, []);
  const run = async (wait: (() => Promise<boolean>) | null, ms: number) => {
    const d = new Daemon({ port: 0, stateRoot, providers: [silent], system: 'test system', jobq: { scriptPath: join(dir, 'jobq.ps1'), repoDir: dir } });
    const { close } = await d.start();
    try {
      if (wait === null) await new Promise((r) => setTimeout(r, ms));
      else await until(wait, ms);
    } finally {
      await close();
    }
  };
  await run(null, 1500);
  await put('0280-ship-it-w.json', { jobId: '0280-ship-it', type: 'ship-it', branch: 'wip/session-w', state: 'done', result: { exitCode: 0, summary: 'live' } });
  await run(async () => (await shipLines(stateRoot, sid)).length > 0, 30_000);
  const lines = await shipLines(stateRoot, sid);
  assert.equal(lines.length, 1, JSON.stringify(lines));
  assert.match(lines[0] ?? '', /^Ship it succeeded .*wip\/session-w/);
});
