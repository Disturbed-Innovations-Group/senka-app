/**
 * A schedule that fires on a change (schedule-watch.ts), through the REAL
 * Schedules store (schedules.json in a temp folder) and REAL snapshots: a
 * file on disk, a local HTTP server, and a git command in a temp repository.
 * `fire` stands in for daemon.ts fireSchedule and counts the sessions opened.
 */

import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { AddressInfo } from 'node:net';

import { runWatch, watchTargetError, type WatchDeps } from './schedule-watch.ts';
import { Schedules, validateNew, type Schedule, type ScheduleWatch } from './schedule.ts';

async function setup(watch: (dir: string) => ScheduleWatch): Promise<{ schedules: Schedules; dir: string; id: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'sched-watch-'));
  const schedules = new Schedules(dir);
  const s = await schedules.add({ name: 'Watch', spec: 'every 5m', prompt: 'Tell me what changed.', repo: dir, createdBy: 'owner', watch: watch(dir) });
  return { schedules, dir, id: s.id };
}

/** One tick, reading the record from disk first like the daemon's tick does; the fake fire opens one session each time. */
async function tick(dir: string, id: string, sessions: string[], snapshot?: WatchDeps['snapshot']): Promise<string> {
  // A NEW store each tick: what survives is what is on disk, as after a restart.
  const fresh = new Schedules(dir);
  const s = (await fresh.get(id)) as Schedule;
  return runWatch(s, {
    schedules: fresh,
    fire: async (_s, prompt, opened) => {
      sessions.push(prompt);
      await opened(`session-${sessions.length}`);
    },
    ...(snapshot !== undefined ? { snapshot } : {}),
  });
}

async function threeTicks(schedules: Schedules, dir: string, id: string, change: () => Promise<void>, before: string, after: string): Promise<void> {
  const sessions: string[] = [];
  assert.equal(await tick(dir, id, sessions), 'baseline');
  assert.equal(sessions.length, 0, 'the first tick only writes the baseline');
  assert.ok((await schedules.get(id))?.baseline?.sample.includes(before), 'and the baseline is on disk');

  assert.equal(await tick(dir, id, sessions), 'unchanged');
  assert.equal(sessions.length, 0, 'no change wakes nobody');

  await change();
  assert.equal(await tick(dir, id, sessions), 'changed');
  assert.equal(sessions.length, 1, 'a change opens exactly one session');
  assert.ok(sessions[0]!.startsWith('Tell me what changed.'));
  assert.ok(sessions[0]!.includes(before) && sessions[0]!.includes(after), 'its prompt carries the previous and the new snapshot');
  const after1 = await schedules.get(id);
  assert.ok(after1?.baseline?.sample.includes(after), 'the new snapshot became the baseline');
  assert.equal(after1?.lastSessionId, 'session-1', 'recorded when the session opened, so a busy turn is skipped');

  assert.equal(await tick(dir, id, sessions), 'unchanged');
  assert.equal(sessions.length, 1, 'the same change is not reported twice');
}

describe('runWatch', () => {
  it('file: baseline, unchanged, one session on a change with both snapshots', async () => {
    const { schedules, dir, id } = await setup(() => ({ kind: 'file', target: 'status.txt' }));
    await writeFile(join(dir, 'status.txt'), 'build: red\r\n');
    await threeTicks(schedules, dir, id, () => writeFile(join(dir, 'status.txt'), 'build: green\n'), 'build: red', 'build: green');
  });

  it('url: baseline, unchanged, one session on a change; markup and scripts are not compared', async () => {
    let body = '<html><script>var n=1</script><p>Price: 10</p></html>';
    const server = createServer((_q, r) => {
      r.writeHead(200, { 'content-type': 'text/html' });
      r.end(body);
    });
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
      const { schedules, dir, id } = await setup(() => ({ kind: 'url', target: url }));
      const sessions: string[] = [];
      assert.equal(await tick(dir, id, sessions), 'baseline');
      body = '<html><script>var n=2</script><p>Price: 10</p></html>';
      assert.equal(await tick(dir, id, sessions), 'unchanged', 'a script that differs on every load is not a change');
      body = '<html><script>var n=3</script><p>Price: 12</p></html>';
      assert.equal(await tick(dir, id, sessions), 'changed');
      assert.equal(sessions.length, 1);
      assert.ok(sessions[0]!.includes('Price: 10') && sessions[0]!.includes('Price: 12'));
    } finally {
      server.close();
    }
  });

  it('command: baseline, unchanged, one session when git log moves', async () => {
    const { schedules, dir, id } = await setup(() => ({ kind: 'command', target: 'git log --format=%s -1' }));
    const git = (...a: string[]): void => void execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd: dir, stdio: 'ignore' });
    git('init', '-q');
    git('commit', '-q', '--allow-empty', '-m', 'first-commit');
    await threeTicks(schedules, dir, id, async () => git('commit', '-q', '--allow-empty', '-m', 'second-commit'), 'first-commit', 'second-commit');
  });

  it('a failed snapshot wakes nobody and leaves the baseline alone; the next good one compares with it', async () => {
    const { schedules, dir, id } = await setup(() => ({ kind: 'url', target: 'https://example.invalid/' }));
    const sessions: string[] = [];
    assert.equal(await tick(dir, id, sessions, async () => ({ ok: true, text: 'v1' })), 'baseline');
    const base = (await schedules.get(id))?.baseline;
    const due = (await schedules.get(id))!.nextRunAt;
    assert.equal(await tick(dir, id, sessions, async () => ({ ok: false, error: 'HTTP 503' })), 'failed');
    assert.equal(sessions.length, 0);
    const after = await schedules.get(id);
    assert.deepEqual(after?.baseline, base, 'an error is not a change and not a new baseline');
    assert.match(after?.lastOutcome?.kind === 'skipped' ? after.lastOutcome.why : '', /watch check failed: HTTP 503/);
    assert.ok(after!.nextRunAt >= due, 'it waits for its next slot');
    assert.equal(await tick(dir, id, sessions, async () => ({ ok: true, text: 'v1' })), 'unchanged');
  });

  it('a failed command (bad revision) and an unreadable file are failures, not changes', async () => {
    const { schedules, dir, id } = await setup(() => ({ kind: 'command', target: 'git rev-parse no-such-ref' }));
    execFileSync('git', ['init', '-q'], { cwd: dir });
    assert.equal(await tick(dir, id, []), 'failed');
    assert.equal((await schedules.get(id))?.baseline, undefined);
    const f = await setup(() => ({ kind: 'file', target: 'missing.txt' }));
    assert.equal(await tick(f.dir, f.id, []), 'failed');
  });

  it('opening the session failed: the baseline does not move, so the next tick tries again', async () => {
    const { schedules, dir, id } = await setup(() => ({ kind: 'url', target: 'https://example.invalid/' }));
    await tick(dir, id, [], async () => ({ ok: true, text: 'v1' }));
    const s = (await schedules.get(id))!;
    await assert.rejects(runWatch(s, { schedules, fire: async () => Promise.reject(new Error('no session')), snapshot: async () => ({ ok: true, text: 'v2' }) }));
    assert.equal((await schedules.get(id))?.baseline?.sample, 'v1');
  });
});

describe('what a watch may be', () => {
  for (const cmd of ['git rev-parse origin/main', 'git log --oneline -5', 'gh pr view 42 --json state', 'gh run list --limit 3']) {
    it(`allowed: ${cmd}`, () => assert.equal(watchTargetError({ kind: 'command', target: cmd }), null));
  }
  for (const cmd of [
    'rm -rf .',
    'git push origin main',
    'git reset --hard',
    'git log; rm -rf .',
    'git log | sh',
    'git diff --output=x.txt',
    'git ls-remote -u evil origin',
    'gh api -X POST repos/x/y',
    'gh pr merge 42',
    'cat .env.local',
    'git show HEAD:.env',
  ]) {
    it(`refused: ${cmd}`, () => assert.notEqual(watchTargetError({ kind: 'command', target: cmd }), null));
  }
  it('an address with a password, a non-http address and a secret file are refused', () => {
    assert.notEqual(watchTargetError({ kind: 'url', target: 'https://u:p@example.com/' }), null);
    assert.notEqual(watchTargetError({ kind: 'url', target: 'file:///etc/passwd' }), null);
    assert.notEqual(watchTargetError({ kind: 'file', target: '.env.local' }), null);
  });
  it('validateNew: a watch needs a repeating spec of 2 minutes or more', () => {
    const base = { name: 'w', prompt: 'p', repo: tmpdir(), watch: { kind: 'file', target: 'a.txt' } };
    assert.equal(validateNew({ ...base, spec: 'every 5m' }).ok, true);
    assert.equal(validateNew({ ...base, spec: 'every 1m' }).ok, false);
    assert.equal(validateNew({ ...base, spec: '* * * * *' }).ok, false);
    assert.equal(validateNew({ ...base, spec: '59,0 * * * *' }).ok, false);
    assert.equal(validateNew({ ...base, spec: '*/2 * * * *' }).ok, true);
    assert.equal(validateNew({ ...base, spec: 'in 10m' }).ok, false);
    assert.equal(validateNew({ ...base, spec: 'every 5m', watch: { kind: 'ftp', target: 'x' } }).ok, false);
  });
});
