/**
 * Ship it in a repository with no queue of its own (Senka itself).
 *
 * Measured 2026-10-11: the Ship it pill was grey in every Senka session --
 * "no merge queue in this repository (no scripts/jobq.ps1)" -- although the
 * repository has development and main, and the owner's definition of ship it
 * there is simply "poravnaj development sa mainom, pošalji na GitHub". Now the
 * ticked branches are promoted through Senka's own merge queue (mq.ps1) into
 * main, and main and development are pushed to origin when the merge lands.
 *
 * The mq.ps1 here is a stand-in that really merges (in a throwaway worktree),
 * and origin is a bare repository on disk, so the push is real too.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

import { Daemon } from './daemon.ts';
import { Store } from './state.ts';

type G = (...args: string[]) => ReturnType<typeof spawnSync>;
const git = (cwd: string): G => (...args) => spawnSync('git', args, { cwd, encoding: 'utf8' });
const out = (r: ReturnType<typeof spawnSync>) => String(r.stdout ?? '').trim();

async function merging(dir: string): Promise<string> {
  const path = join(dir, 'mq.ps1');
  await writeFile(
    path,
    [
      "if ($args[0] -eq 'which') { Write-Output 'fallback nema mq-home.txt'; exit 0 }",
      '$b = $args[2]; $t = $args[4]',
      '$tmp = Join-Path ([IO.Path]::GetTempPath()) ("mqstub-" + [guid]::NewGuid())',
      'git worktree add -q $tmp $t 2>&1 | Out-Null',
      "git -C $tmp merge --no-ff -q $b -m \"Merge branch '$b' into $t\" 2>&1 | Out-Null",
      '$code = $LASTEXITCODE',
      'git worktree remove --force $tmp 2>&1 | Out-Null',
      'if ($code -ne 0) { Write-Output \"KONFLIKT\"; exit 20 }',
      "Write-Output 'MERGE-OVANO'",
      'exit 0',
    ].join('\r\n'),
    'utf8',
  );
  return path;
}

async function jobDone(base: string, id: string): Promise<Record<string, unknown>> {
  for (let i = 0; i < 1200; i++) {
    const j = (await (await fetch(`${base}/api/merge-jobs/${id}`)).json()) as Record<string, unknown>;
    if (['merged', 'already-merged', 'needs-owner', 'failed'].includes(String(j['state']))) return j;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`merge job ${id} did not finish`);
}

/** The session's "Ship it succeeded" lines; waits a moment, since the line is written right after the job ends. */
async function shipLines(stateRoot: string, sid: string, want: number): Promise<string[]> {
  let found: string[] = [];
  for (let i = 0; i < 50; i++) {
    const snap = await new Store(stateRoot).load(sid);
    found = (snap?.records ?? []).flatMap((r) => (r.t === 'outcome' && r.report.startsWith('Ship it succeeded') ? [r.report] : []));
    if (found.length >= want) return found;
    await new Promise((r) => setTimeout(r, 100));
  }
  return found;
}

test('ship it with no jobq: ticked work merges into main, and main and development are pushed', async () => {
  const root = await mkdtemp(join(tmpdir(), 'senka-ship-'));
  const origin = join(root, 'origin.git');
  spawnSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  const dir = join(root, 'repo');
  spawnSync('git', ['init', '-q', '-b', 'main', dir]);
  const g = git(dir);
  g('config', 'user.email', 't@t');
  g('config', 'user.name', 't');
  g('config', 'commit.gpgsign', 'false');
  g('remote', 'add', 'origin', origin);
  await writeFile(join(dir, 'a.txt'), 'one', 'utf8');
  g('add', 'a.txt');
  g('commit', '-qm', 'first');
  g('push', '-q', 'origin', 'main');
  g('checkout', '-q', '-b', 'development');
  // Two pieces of work, each merged into development the way the queue does.
  for (const [b, f] of [['feat/x', 'x.txt'], ['feat/y', 'y.txt']] as const) {
    g('checkout', '-q', '-b', b, 'development');
    await writeFile(join(dir, f), b, 'utf8');
    g('add', f);
    g('commit', '-qm', `work on ${b}`);
    g('checkout', '-q', 'development');
    g('merge', '--no-ff', '-q', b, '-m', `Merge branch '${b}' into development`);
  }
  const yTip = out(g('rev-parse', 'feat/y'));
  // The session works in its own worktree, as Senka's sessions do.
  const wt = join(root, 'session');
  g('worktree', 'add', '-q', '-b', 'wip/s', wt, 'development');

  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-ship-state-'));
  const daemon = new Daemon({ port: 0, stateRoot, providers: [], system: 'test', mqScriptPath: await merging(root) });
  const { port, close } = await daemon.start();
  const base = `http://127.0.0.1:${port}`;
  const get = async (p: string) => (await (await fetch(`${base}${p}`)).json()) as Record<string, unknown>;
  const post = async (p: string, b: unknown) =>
    (await (await fetch(`${base}${p}`, { method: 'POST', body: JSON.stringify(b) })).json()) as Record<string, unknown>;
  try {
    const sid = await new Store(stateRoot).create('ship', wt, []);
    const facts = await get(`/api/session/${sid}/branch`);
    assert.equal(facts['canShip'], true, `the pill is pressable: ${String(facts['shipReason'])}`);

    const w = await get(`/api/session/${sid}/ship-it/waiting`);
    assert.equal(w['ok'], true, JSON.stringify(w));
    assert.equal(w['via'], 'push');
    assert.deepEqual(((w['waiting'] as { branch: string }[]) ?? []).map((x) => x.branch).sort(), ['feat/x', 'feat/y']);

    // Only feat/x ticked: feat/y must NOT reach main.
    const one = await post(`/api/session/${sid}/ship-it`, { branches: ['feat/x'] });
    assert.equal(one['ok'], true, JSON.stringify(one));
    const j1 = await jobDone(base, String((one['jobIds'] as string[])[0]));
    assert.equal(j1['state'], 'merged', JSON.stringify(j1));
    assert.equal(j1['target'], 'main');
    assert.match(String(j1['live']), /main and development pushed to origin/);
    assert.equal(spawnSync('git', ['merge-base', '--is-ancestor', out(g('rev-parse', 'feat/x')), 'main'], { cwd: dir }).status, 0, 'feat/x is in main');
    assert.equal(spawnSync('git', ['merge-base', '--is-ancestor', yTip, 'main'], { cwd: dir }).status, 1, 'feat/y (not ticked) is NOT');
    assert.equal(out(git(origin)('rev-parse', 'main')), out(g('rev-parse', 'main')), 'origin has the new main');
    const said = await shipLines(stateRoot, sid, 1);
    assert.equal(said.length, 1, 'the session gets one short final confirmation');
    assert.match(said[0] ?? '', /production is updated \(ship it: feat\/x → main\); main is pushed to GitHub/);

    // The rest: everything waiting is ticked, so development itself is promoted.
    const rest = await post(`/api/session/${sid}/ship-it`, { branches: ['feat/y'] });
    assert.equal(rest['ok'], true, JSON.stringify(rest));
    const j2 = await jobDone(base, String((rest['jobIds'] as string[])[0]));
    assert.equal(j2['state'], 'merged', JSON.stringify(j2));
    assert.match(String(j2['branch']), /^ship\/development-/, 'all ticked: development\'s own tip');
    assert.equal(spawnSync('git', ['merge-base', '--is-ancestor', 'development', 'main'], { cwd: dir }).status, 0, 'main now holds all of development');
    assert.equal(out(g('diff', '--stat', 'development', 'main')), '', 'and the same files');
    assert.equal(out(git(origin)('rev-parse', 'main')), out(g('rev-parse', 'main')), 'origin main is the local main');
    assert.equal(out(git(origin)('rev-parse', 'development')), out(g('rev-parse', 'development')), 'origin development is the local development');
    assert.equal((await shipLines(stateRoot, sid, 2)).length, 2, 'the second ship confirms too');

    // GitHub refuses the next push: the work lands in main, but no confirmation is written.
    g('checkout', '-q', '-b', 'feat/z', 'development');
    await writeFile(join(dir, 'z.txt'), 'z', 'utf8');
    g('add', 'z.txt');
    g('commit', '-qm', 'work on feat/z');
    g('checkout', '-q', 'development');
    g('merge', '--no-ff', '-q', 'feat/z', '-m', "Merge branch 'feat/z' into development");
    g('remote', 'set-url', 'origin', join(root, 'no-such-origin.git'));
    const bad = await post(`/api/session/${sid}/ship-it`, { branches: ['feat/z'] });
    assert.equal(bad['ok'], true, JSON.stringify(bad));
    const j3 = await jobDone(base, String((bad['jobIds'] as string[])[0]));
    assert.equal(j3['state'], 'merged', JSON.stringify(j3));
    assert.match(String(j3['live']), /NOT pushed to origin/);
    assert.equal((await shipLines(stateRoot, sid, 3)).length, 2, 'a failed push says no "Ship it succeeded"');
  } finally {
    await close();
  }
});
