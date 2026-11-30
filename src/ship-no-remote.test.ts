/**
 * The owner's ship-it ask (2026-10-22): when the ticked work lands in main,
 * the session itself gets one short final confirmation -- "Ship it succeeded".
 *
 * ship-push.test.ts pins that confirmation where an `origin` remote exists:
 * merge landed AND GitHub took the push. This repository has NO remote at
 * all -- there is no GitHub to wait for, so the landed merge is production.
 * The session must still get its line, and it must not claim a push.
 * (Written by an independent verifier, kept as the regression test.)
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
      'if ($code -ne 0) { Write-Output "KONFLIKT"; exit 20 }',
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

test('ship it in a repository with no remote: the session still gets its short final confirmation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'senka-ship-local-'));
  const dir = join(root, 'repo');
  spawnSync('git', ['init', '-q', '-b', 'main', dir]);
  const g = git(dir);
  g('config', 'user.email', 't@t');
  g('config', 'user.name', 't');
  g('config', 'commit.gpgsign', 'false');
  // No `origin` -- this project is never pushed anywhere.
  await writeFile(join(dir, 'a.txt'), 'one', 'utf8');
  g('add', 'a.txt');
  g('commit', '-qm', 'first');
  g('checkout', '-q', '-b', 'development');
  g('checkout', '-q', '-b', 'feat/x', 'development');
  await writeFile(join(dir, 'x.txt'), 'x', 'utf8');
  g('add', 'x.txt');
  g('commit', '-qm', 'work on feat/x');
  g('checkout', '-q', 'development');
  g('merge', '--no-ff', '-q', 'feat/x', '-m', "Merge branch 'feat/x' into development");
  const wt = join(root, 'session');
  g('worktree', 'add', '-q', '-b', 'wip/s', wt, 'development');

  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-ship-local-state-'));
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

    const r = await post(`/api/session/${sid}/ship-it`, { branches: ['feat/x'] });
    assert.equal(r['ok'], true, JSON.stringify(r));
    const j = await jobDone(base, String((r['jobIds'] as string[])[0]));
    assert.equal(j['state'], 'merged', JSON.stringify(j));
    assert.equal(j['target'], 'main');
    assert.equal(spawnSync('git', ['merge-base', '--is-ancestor', 'development', 'main'], { cwd: dir }).status, 0, 'main holds all of development');

    // The final confirmation must not wait on a push there is no remote for.
    const said = await shipLines(stateRoot, sid, 1);
    assert.equal(said.length, 1, 'a ship with nothing to push still confirms in the session');
    assert.match(said[0] ?? '', /Ship it succeeded -- production is updated/);
    assert.match(said[0] ?? '', /no GitHub remote, so main here is production/);
    assert.doesNotMatch(said[0] ?? '', /pushed to GitHub/, 'and it never claims a push that did not happen');
  } finally {
    await close();
  }
});
