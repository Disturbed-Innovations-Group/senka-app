/**
 * Since 2026-10-23 (owner): with auto-merge on, work the supervisor rejected
 * lands without an Accept; TODO -348's hold applies only with auto-merge off.
 * Before, through a real daemon and the real mq.ps1: auto-merge held work
 * the supervisor sent back, says why, and lands it once the owner accepts.
 * Windows-only like auto-merge.test.ts (scripts/windows-only-tests.txt): it
 * needs ~/.claude/bin/mq.ps1. The rule itself is tested in review-gate.test.ts.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

import { Daemon } from './daemon.ts';
import { Store, type Record_ } from './state.ts';

const at = (s: number): string => new Date(Date.UTC(2026, 9, 13, 20, 0, s)).toISOString();
const review = (s: number, verdict: string): Record_ => ({ t: 'supervisor', at: at(s), stage: 'review', verdict, text: verdict });

const REAL_MQ = join(homedir(), '.claude', 'bin', 'mq.ps1');
const skip = !existsSync(REAL_MQ) && 'no ~/.claude/bin/mq.ps1';
for (const k of Object.keys(process.env)) if (/^MQ_/i.test(k)) delete process.env[k];

/** main + a committed branch feat/x in its own worktree (auto-merge.test.ts's shape). */
async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'senka-rg-'));
  const g = (...args: string[]) => spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
  g('init', '-q', '-b', 'main');
  g('config', 'user.email', 't@t');
  g('config', 'user.name', 't');
  g('config', 'commit.gpgsign', 'false');
  g('config', 'mq.proofRemote', 'off');
  await writeFile(join(dir, 'a.txt'), 'base\n', 'utf8');
  g('add', 'a.txt');
  g('commit', '-qm', 'base');
  g('branch', 'feat/x');
  const bare = join(await mkdtemp(join(tmpdir(), 'senka-rg-origin-')), 'origin.git');
  spawnSync('git', ['clone', '-q', '--bare', dir, bare]);
  g('remote', 'add', 'origin', bare);
  g('fetch', '-q', 'origin');
  g('remote', 'set-head', 'origin', 'main');
  const live = join(await mkdtemp(join(tmpdir(), 'senka-rg-live-')), 'live');
  g('checkout', '-q', '--detach');
  g('worktree', 'add', '-q', '--detach', live, 'main');
  const work = join(await mkdtemp(join(tmpdir(), 'senka-rg-wt-')), 'x');
  g('worktree', 'add', '-q', work, 'feat/x');
  await writeFile(join(work, 'a.txt'), 'from the branch\n', 'utf8');
  spawnSync('git', ['commit', '-qam', 'feat: x'], { cwd: work });
  return { g, work, live };
}

test('auto-merge on lands work the supervisor rejected without waiting for Accept; off, it is held', { skip }, async () => {
  const f = await fixture();
  const tip = String(spawnSync('git', ['rev-parse', 'HEAD'], { cwd: f.work, encoding: 'utf8' }).stdout).trim();
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-rg-state-'));
  const daemon = new Daemon({ port: 0, stateRoot, providers: [], system: 't', mqScriptPath: REAL_MQ, ownDir: f.live });
  const { port, close } = await daemon.start();
  const base = `http://127.0.0.1:${port}`;
  const post = (p: string, b: unknown) => fetch(`${base}${p}`, { method: 'POST', headers: { 'content-type': 'application/json', connection: 'close' }, body: JSON.stringify(b) });
  const merge = async (sid: string) =>
    ((await (await fetch(`${base}/api/status`, { headers: { connection: 'close' } })).json()) as { sessions: { id: string; merge?: { state: string } }[] }).sessions.find((s) => s.id === sid)?.merge;
  try {
    const store = new Store(stateRoot);
    const sid = await store.create('x', f.work, []);
    await post(`/api/session/${sid}/mode`, { autoMerge: false });
    await store.append(sid, review(1, 'FIX'));
    await store.append(sid, { t: 'outcome', at: new Date().toISOString(), provider: 'supervisor', status: 'rejected', report: 'still not accepted' });
    assert.equal(await merge(sid), undefined, 'switch off: nothing queued');

    // On: the owner's standing yes (2026-10-23) -- no Accept asked, it lands.
    // (Off still holds: mergeHold in review-gate.test.ts.)
    await post(`/api/session/${sid}/mode`, { autoMerge: true });
    let m: { state: string } | undefined;
    for (const t0 = Date.now(); Date.now() - t0 < 600_000; ) {
      m = await merge(sid);
      if (m !== undefined && ['merged', 'already-merged', 'needs-owner', 'failed'].includes(m.state)) break;
      await new Promise((r) => setTimeout(r, 250));
    }
    assert.equal(m?.state, 'merged', JSON.stringify(m));
    assert.equal(f.g('merge-base', '--is-ancestor', tip, 'main').status, 0, 'the tip is in main');
    const notes = (await store.load(sid))!.records.filter((r) => r.t === 'outcome' && r.status === 'auto-merge-skipped');
    assert.deepEqual(notes, [], 'no "press merge" note asked of the owner');
  } finally {
    await close();
  }
});
