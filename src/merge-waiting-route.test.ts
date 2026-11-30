/**
 * The ship sheet's "Not in <integration> yet" rows (owner, 2026-10-16).
 *
 * Measured that day in a Stvorio session: the work was finished and proven,
 * the supervisor had rejected it, and so neither auto-merge nor submit_merge
 * made a merge job -- the Merge list had no card for it, and the only button
 * was the pill inside that one session. The sheet now offers such work with a
 * Merge button that goes through the owner's existing session merge route.
 *
 * Through the real daemon: a session in its own worktree with work the
 * integration branch lacks and a supervisor 'rejected' outcome is offered with
 * why 'rejected'; a session whose branch already landed and a session with no
 * worktree of its own are not; the owner's merge route lands it, and the next
 * look at the sheet no longer offers it -- the branch has moved to the ship
 * list instead. Windows-only (scripts/windows-only-tests.txt): the merge lands
 * through a PowerShell stand-in for mq.ps1, as in ship-origin.test.ts.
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

/** mq.ps1's stand-in: merges the branch into the target in a worktree of its own, like the real one. */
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

type Row = { sessionId: string; title: string; branch: string; why: string; words?: string };

test('held work is offered from the sheet, lands through the session merge route, and is not offered again', async () => {
  const root = await mkdtemp(join(tmpdir(), 'senka-merge-waiting-'));
  const dir = join(root, 'repo');
  spawnSync('git', ['init', '-q', '-b', 'main', dir]);
  const g = git(dir);
  g('config', 'user.email', 't@t');
  g('config', 'user.name', 't');
  g('config', 'commit.gpgsign', 'false');
  await writeFile(join(dir, 'a.txt'), 'one', 'utf8');
  g('add', 'a.txt');
  g('commit', '-qm', 'first');
  g('checkout', '-q', '-b', 'development');
  // feat/landed: already merged into development -- the ship list's business,
  // not this one's.
  g('checkout', '-q', '-b', 'feat/landed', 'development');
  await writeFile(join(dir, 'l.txt'), 'landed', 'utf8');
  g('add', 'l.txt');
  g('commit', '-qm', 'work on feat/landed');
  g('checkout', '-q', 'development');
  g('merge', '--no-ff', '-q', 'feat/landed', '-m', "Merge branch 'feat/landed' into development");
  // feat/held: finished work development does not have, and nobody merged.
  g('checkout', '-q', '-b', 'feat/held', 'development');
  await writeFile(join(dir, 'h.txt'), 'held', 'utf8');
  g('add', 'h.txt');
  g('commit', '-qm', 'work on feat/held');
  // No folder holds development, like the owner's detached main checkout; the
  // stand-in merges into a worktree it makes for the one merge.
  g('checkout', '-q', '--detach', 'development');
  const heldWt = join(root, 'wt-held');
  g('worktree', 'add', '-q', heldWt, 'feat/held');
  const landedWt = join(root, 'wt-landed');
  g('worktree', 'add', '-q', landedWt, 'feat/landed');
  const heldTip = out(g('rev-parse', 'feat/held'));
  assert.equal(g('merge-base', '--is-ancestor', heldTip, 'development').status, 1, 'the held work is NOT in development yet');

  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-merge-waiting-state-'));
  const daemon = new Daemon({ port: 0, stateRoot, providers: [], system: 'test', mqScriptPath: await merging(root) });
  const { port, close } = await daemon.start();
  const base = `http://127.0.0.1:${port}`;
  const get = async (p: string) => (await (await fetch(`${base}${p}`)).json()) as Record<string, unknown>;
  const post = async (p: string) => (await (await fetch(`${base}${p}`, { method: 'POST' })).json()) as Record<string, unknown>;
  try {
    const store = new Store(stateRoot);
    const now = () => new Date().toISOString();
    // Opened on the main checkout and moved into its own worktree, as Senka
    // does; then the supervisor's last word left the work not accepted.
    const held = await store.create('held work', dir, []);
    await store.append(held, { t: 'moved', at: now(), workDir: heldWt, branch: 'feat/held' });
    // Auto-merge off: with it on, a rejection no longer holds (review-gate.ts mergeHold).
    await store.append(held, { t: 'mode', at: now(), autoMerge: false });
    await store.append(held, { t: 'supervisor', at: now(), stage: 'review', verdict: 'FIX', text: 'FIX' });
    await store.append(held, { t: 'outcome', at: now(), provider: 'supervisor', status: 'rejected', report: 'the supervisor rejected this work' });
    // Its branch is already in development: nothing to offer.
    const landed = await store.create('landed work', dir, []);
    await store.append(landed, { t: 'moved', at: now(), workDir: landedWt, branch: 'feat/landed' });
    // Works in the shared checkout: whatever branch is there is anybody's.
    const shared = await store.create('shared checkout', dir, []);

    const w = await get(`/api/session/${shared}/ship-it/waiting`);
    assert.equal(w['ok'], true, JSON.stringify(w));
    assert.deepEqual(
      w['mergeWaiting'],
      [{ sessionId: held, title: 'held work', branch: 'feat/held', why: 'rejected' }] satisfies Row[],
      'exactly the held session: not the landed one, not the shared checkout',
    );
    assert.deepEqual(
      (w['waiting'] as { branch: string }[]).map((r) => r.branch),
      ['feat/landed'],
      'the ship list names what IS in development, and the two lists do not overlap',
    );

    // The sheet's Merge button: the owner's existing route for that session.
    const r = await post(`/api/session/${held}/merge`);
    assert.equal(r['ok'], true, JSON.stringify(r));
    assert.equal(r['queued'], true);
    assert.equal(r['target'], 'development');
    const j = await jobDone(base, String(r['jobId']));
    assert.equal(j['state'], 'merged', JSON.stringify(j));
    assert.equal(g('merge-base', '--is-ancestor', heldTip, 'development').status, 0, 'the held work is in development now');

    const again = await get(`/api/session/${shared}/ship-it/waiting`);
    assert.equal(again['ok'], true, JSON.stringify(again));
    assert.deepEqual(again['mergeWaiting'], [], 'landed work is not offered again');
    assert.deepEqual(
      (again['waiting'] as { branch: string }[]).map((r) => r.branch).sort(),
      ['feat/held', 'feat/landed'],
      'it moved to the ship list',
    );
  } finally {
    await close();
  }
});
