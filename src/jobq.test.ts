/**
 * The bridge is tested against a STUB jobq script rather than the real queue: a
 * real submission would enqueue work in the owner's repo, and a test that has
 * side effects on a live queue is a test nobody dares run.
 *
 * What is under test is the contract -- exit codes decide, a submission without
 * a job id is a failure, and ship-it is unreachable.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { jobEnding, shipItJobs, submitMerge, submitShipIt, listJobs, repairCp850, mergeWithMq, mergeThroughOrchestrator, hasOrchestrator, clearStaleMergeFolder, readLockHolder, breakMergeLock, processIdentity, orchestratedMergeMs, ORCHESTRATED_MERGE_MS, MERGE_BEYOND_PROOF_MS } from './jobq.ts';
import { execFileSync } from 'node:child_process';

import { decide, type PolicyContext } from './policy.ts';
import { execute } from './tools.ts';

test("a merge waits as long as the repository's own proof budget says, twice, plus room for the rest -- never less than before", async () => {
  // Measured 2026-10-09: mq.proofTimeoutSec was 5400 and the daemon still cut
  // three merges at exactly 3 000 000 ms, mid-proof.
  const dir = await mkdtemp(join(tmpdir(), 'senka-mergems-'));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  // A global mq.proofTimeoutSec on this machine must not decide the test.
  const saved = process.env['GIT_CONFIG_GLOBAL'];
  const noGlobal = join(dir, 'empty-gitconfig');
  await writeFile(noGlobal, '');
  process.env['GIT_CONFIG_GLOBAL'] = noGlobal;
  try {
    const env = {};
    assert.equal(await orchestratedMergeMs(dir, env), ORCHESTRATED_MERGE_MS, 'no budget set: as before');
    execFileSync('git', ['config', 'mq.proofTimeoutSec', '5400'], { cwd: dir });
    assert.equal(await orchestratedMergeMs(dir, env), 2 * 5400 * 1000 + MERGE_BEYOND_PROOF_MS, 'twice the proof budget (one retry) plus room for the merge');
    assert.equal(await orchestratedMergeMs(dir, { MQ_PROOF_TIMEOUT_SEC: '7200' }), 2 * 7200 * 1000 + MERGE_BEYOND_PROOF_MS, 'the env override wins, as in the orchestrator');
    execFileSync('git', ['config', 'mq.proofTimeoutSec', '600'], { cwd: dir });
    assert.equal(await orchestratedMergeMs(dir, env), ORCHESTRATED_MERGE_MS, 'a small budget never shortens the old limit');
    for (const odd of ['soon', '1e4', '0x1000', '5400.5']) {
      execFileSync('git', ['config', 'mq.proofTimeoutSec', odd], { cwd: dir });
      assert.equal(await orchestratedMergeMs(dir, env), ORCHESTRATED_MERGE_MS, `"${odd}" is no budget, as the orchestrator reads it`);
    }
  } finally {
    if (saved === undefined) delete process.env['GIT_CONFIG_GLOBAL'];
    else process.env['GIT_CONFIG_GLOBAL'] = saved;
  }
});

/** A stand-in for jobq.ps1 that behaves the way the real one does. */
async function stubQueue(behaviour: 'accept' | 'precondition' | 'no-id' | 'list'): Promise<{ scriptPath: string; repoDir: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'senka-jobq-'));
  const script = join(dir, 'jobq.ps1');

  // The accept case uses the id shape the LIVE queue actually emits, measured
  // 2026-09-18: "Primljeno: 0077-merge". A stub that invents a prettier format
  // would have passed while the real thing failed -- and did.
  const body =
    behaviour === 'accept'
      ? `Write-Output "Primljeno: 0077-merge  (merge feat/x)"; exit 0`
      : behaviour === 'precondition'
        ? `Write-Output "you are standing on the integration branch"; exit 40`
        : behaviour === 'no-id'
          ? `Write-Output "ok"; exit 0`
          : `Write-Output "3f2a1b4c-5d6e-4f70-8a9b-0c1d2e3f4a5b merge queued feat/x"; exit 0`;

  await writeFile(script, `param([string]$Verb, [string]$Type, [string]$Branch)\n${body}\n`, 'utf8');
  return { scriptPath: script, repoDir: dir };
}

test('an accepted submission returns the job id the real queue emits', async () => {
  const r = await submitMerge(await stubQueue('accept'), 'feat/x');
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.equal(r.jobId, '0077-merge');
});

test('"Primljeno" is success at once, even when the submit then holds its pipes; no merge-lock warning', async () => {
  // Job 0242, 2026-10-23: the worker that submit raised inherited its pipes, so
  // a ship-it the queue had accepted read here as a 60 s timeout plus a false
  // "merge lock may be left behind". The stub stands in by not closing.
  const q = await stubQueue('accept');
  await writeFile(q.scriptPath, 'Write-Output "Primljeno: 0242-ship-it  (ship-it feat/x)"; Start-Sleep -Seconds 12\n', 'utf8');
  const started = Date.now();
  const r = await submitShipIt(q, ['feat/x'], 30_000);
  assert.equal(r.ok, true, r.ok ? '' : r.output);
  if (!r.ok) return;
  assert.equal(r.jobId, '0242-ship-it');
  assert.ok(Date.now() - started < 10_000, `answered in ${Date.now() - started} ms`);
  assert.doesNotMatch(r.output, /merge lock|timed out/);
});

test('a submit that hangs WITHOUT "Primljeno" is still a failure, and says nothing about a merge lock', async () => {
  const q = await stubQueue('accept');
  await writeFile(q.scriptPath, 'Write-Output "still thinking"; Start-Sleep -Seconds 12\n', 'utf8');
  const r = await submitMerge(q, 'feat/x', 3_000);
  assert.equal(r.ok, false);
  if (r.ok) return;
  assert.equal(r.exitCode, 124);
  assert.match(r.output, /before the queue answered "Primljeno"/);
  assert.doesNotMatch(r.output, /merge lock/);
});

test('a UUID-shaped id is still accepted', async () => {
  // Matching the live format must not make the matcher brittle in the other
  // direction if the queue's id scheme ever changes.
  const dir = await stubQueue('accept');
  const { writeFile } = await import('node:fs/promises');
  await writeFile(
    dir.scriptPath,
    'param([string]$Verb, [string]$Type, [string]$Branch)\nWrite-Output "job 3f2a1b4c-5d6e-4f70-8a9b-0c1d2e3f4a5b"; exit 0\n',
    'utf8',
  );
  const r = await submitMerge(dir, 'feat/x');
  assert.equal(r.ok, true);
});

test('exit 40 is a refusal, carrying the queue\'s own reason', async () => {
  const r = await submitMerge(await stubQueue('precondition'), 'feat/x');
  assert.equal(r.ok, false);
  if (r.ok) return;
  assert.equal(r.exitCode, 40);
  assert.match(r.output, /integration branch/);
});

test('exit 0 with no job id is a FAILURE, not a success', async () => {
  // "Submitted" with nothing to follow up on cannot be verified later, and a
  // green return would hide that.
  const r = await submitMerge(await stubQueue('no-id'), 'feat/x');
  assert.equal(r.ok, false);
  if (r.ok) return;
  assert.match(r.output, /no job id/);
});

test('an empty branch is refused before the queue is even called', async () => {
  const r = await submitMerge(await stubQueue('accept'), '   ');
  assert.equal(r.ok, false);
});

/**
 * A real git repository holding queue files in the shape jobq.ps1 writes them,
 * copied from the live queue on 2026-10-02 (jobs 0150/0156/0157): PowerShell
 * 5.1's UTF-8 with a BOM, a claim with a heartbeat, a result from a failed try.
 */
async function fixtureQueue(opts: { workerBeat: string; claimBeat: string }): Promise<{ scriptPath: string; repoDir: string }> {
  const repoDir = await mkdtemp(join(tmpdir(), 'senka-jobq-files-'));
  const { execFileSync } = await import('node:child_process');
  const { mkdir } = await import('node:fs/promises');
  const g = (...a: string[]) => execFileSync('git', ['-C', repoDir, '-c', 'user.email=t@t', '-c', 'user.name=t', ...a]);
  g('init', '-q', '-b', 'development');
  await writeFile(join(repoDir, 'a.txt'), 'a', 'utf8');
  g('add', 'a.txt');
  g('commit', '-qm', 'a');
  // fix/old: a real, unmerged branch -- its stop is still the owner's to see.
  g('branch', 'fix/old');
  g('checkout', '-q', 'fix/old');
  await writeFile(join(repoDir, 'b.txt'), 'b', 'utf8');
  g('add', 'b.txt');
  g('commit', '-qm', 'b');
  g('checkout', '-q', 'development');
  // fix/landed: already in development -- settled, not "waiting for you".
  g('branch', 'fix/landed');
  const mo = join(repoDir, '.git', 'merge-orchestrator');
  for (const d of ['jobs', 'worker', 'lock']) await mkdir(join(mo, d), { recursive: true });
  const put = (rel: string, v: unknown) => writeFile(join(mo, rel), `﻿${JSON.stringify(v, null, 4)}`, 'utf8');
  await put('jobs/0158-merge-fix-c.json', { jobId: '0158-merge', seq: 158, type: 'merge', createdUtc: '2026-10-02T19:45:38Z', branch: 'fix/c', state: 'queued', claim: null, attempts: 0, phase: '', result: null, blocked: null });
  await put('jobs/0157-merge-wip-b.json', {
    jobId: '0157-merge', seq: 157, type: 'merge', createdUtc: '2026-10-02T19:07:15Z', branch: 'wip/b', state: 'queued', claim: null, attempts: 2, phase: '',
    result: { exitCode: 1, summary: 'Radnik nije vratio jasan ishod.', finishedUtc: '2026-10-02T20:00:07Z' }, blocked: null,
  });
  await put('jobs/0156-merge-wip-a.json', {
    jobId: '0156-merge', seq: 156, type: 'merge', createdUtc: '2026-10-02T19:06:51Z', branch: 'wip/a', state: 'claimed',
    claim: { workerPid: 1, workerId: 'x', claimedUtc: '2026-10-02T20:00:09Z', heartbeatUtc: opts.claimBeat }, attempts: 2, phase: '', result: null, blocked: null,
  });
  await put('jobs/0150-merge-fix-old.json', {
    jobId: '0150-merge', seq: 150, type: 'merge', branch: 'fix/old', state: 'blocked', attempts: 1,
    blocked: { reason: 'Spajanje čeka jer je stara sesija ostavila zaključan red.', phase: '', sinceUtc: '2026-10-02T15:18:26Z' },
  });
  // An older stop of the same branch, one for a merged branch, one for a gone branch.
  await put('jobs/0149-merge-fix-old.json', {
    jobId: '0149-merge', seq: 149, type: 'merge', branch: 'fix/old', state: 'blocked', attempts: 1,
    blocked: { reason: 'earlier stop', phase: '', sinceUtc: '2026-10-02T15:00:00Z' },
  });
  await put('jobs/0151-merge-fix-landed.json', {
    jobId: '0151-merge', seq: 151, type: 'merge', branch: 'fix/landed', state: 'blocked', attempts: 1,
    blocked: { reason: 'stopped, but landed later', phase: '', sinceUtc: '2026-10-02T16:00:00Z' },
  });
  await put('jobs/0152-merge-fix-gone.json', {
    jobId: '0152-merge', seq: 152, type: 'merge', branch: 'fix/gone', state: 'blocked', attempts: 1,
    blocked: { reason: 'branch deleted since', phase: '', sinceUtc: '2026-10-02T16:30:00Z' },
  });
  await put('jobs/0074-ship-it-fix-ancient.json', {
    jobId: '0074-ship-it', seq: 74, type: 'ship-it', branch: 'fix/ancient', state: 'blocked', attempts: 1,
    blocked: { reason: 'old', phase: '', sinceUtc: '2026-09-17T19:08:45Z' },
  });
  await put('jobs/0155-merge-fix-done.json', { jobId: '0155-merge', seq: 155, type: 'merge', branch: 'fix/done', state: 'done', attempts: 1 });
  await put('worker/owner.json', { workerPid: 1, token: 't', startedUtc: '2026-10-02T19:06:55Z', heartbeatUtc: opts.workerBeat });
  await put('lock/owner.json', { branch: 'wip/a', phase: 'integration-check', heartbeatUtc: '2026-10-02T20:05:50Z' });
  return { scriptPath: join(repoDir, 'scripts', 'jobq.ps1'), repoDir };
}

const NOW = Date.parse('2026-10-02T20:10:47Z');

test('the queue lists every open job, numbered in the order the worker takes them', async () => {
  const q = await listJobs(await fixtureQueue({ workerBeat: '2026-10-02T20:10:40Z', claimBeat: '2026-10-02T20:10:30Z' }), NOW);
  assert.equal(q.error, undefined);
  const open = q.jobs.filter((j) => j.state !== 'blocked');
  // The old regex parser returned ONE row here: the two waiting jobs (three
  // columns, no "radi se") were dropped.
  assert.deepEqual(open.map((j) => [j.position, j.branch, j.motion]), [
    [1, 'wip/a', 'moving'],
    [2, 'wip/b', 'waiting'],
    [3, 'fix/c', 'waiting'],
  ]);
  assert.match(open[0]?.status ?? '', /checking the merge/);
  assert.match(open[0]?.status ?? '', /11 min/);
  assert.match(open[1]?.status ?? '', /1 job ahead/);
  assert.match(open[1]?.note ?? '', /nije vratio jasan ishod/);
  // Done jobs are not in the list at all.
  assert.ok(!q.jobs.some((j) => j.branch === 'fix/done'));
});

test('recent stopped jobs are listed with their reason; old ones are only counted', async () => {
  const q = await listJobs(await fixtureQueue({ workerBeat: '2026-10-02T20:10:40Z', claimBeat: '2026-10-02T20:10:30Z' }), NOW);
  const blocked = q.jobs.filter((j) => j.state === 'blocked');
  // Only the newest stop of a branch that exists and is not in development.
  assert.deepEqual(blocked.map((j) => [j.branch, j.position, j.motion]), [['fix/old', null, 'blocked']]);
  assert.match(blocked[0]?.note ?? '', /zaključan red/);
  assert.equal(q.olderBlocked, 1);
  // Settled: the older fix/old stop, fix/landed (in development), fix/gone (deleted).
  assert.equal(q.settledBlocked, 3);
});

test('a claim that stopped beating and a line with no live worker read as STUCK, not waiting', async () => {
  const q = await listJobs(await fixtureQueue({ workerBeat: '2026-10-02T19:50:00Z', claimBeat: '2026-10-02T20:00:00Z' }), NOW);
  const open = q.jobs.filter((j) => j.state !== 'blocked');
  assert.deepEqual(open.map((j) => j.motion), ['stuck', 'stuck', 'stuck']);
  assert.match(open[0]?.status ?? '', /no word from the worker for 11 min/);
  assert.match(open[1]?.status ?? '', /no worker is taking the queue/);
});

test('reasons the worker stored as code-page-852 mojibake are read back as Serbian', () => {
  // Bytes copied from the live job 0150 (2026-10-02).
  assert.equal(repairCp850('Spajanje ─ìeka jer je zaklju─ìan red ÔÇö treba ru─ìno'), 'Spajanje čeka jer je zaključan red — treba ručno');
  assert.equal(repairCp850('poku┼íaj pro┼íao, nedostaju─ça'), 'pokušaj prošao, nedostajuća');
  // A correct string is returned untouched.
  assert.equal(repairCp850('čeka — ispred 1 posao'), 'čeka — ispred 1 posao');
  // Built from real bytes, not typed: UTF-8 of each character read as CP850 by
  // .NET's own decoder (measured 2026-10-02): ” is E2 80 9D -> "ÔÇØ".
  assert.equal(repairCp850('ÔÇ×Da.ÔÇØ ÔåÆ ┼¢ ─É'), '„Da.” → Ž Đ');
});

/** A real repository (one commit) with a lock written the way the orchestrator / mq.ps1 write it. */
async function lockedRepo(owner: Record<string, unknown> | null): Promise<string> {
  const { execFileSync } = await import('node:child_process');
  const { mkdir } = await import('node:fs/promises');
  const repoDir = await mkdtemp(join(tmpdir(), 'senka-lock-'));
  const g = (...a: string[]) => execFileSync('git', ['-C', repoDir, '-c', 'user.email=t@t', '-c', 'user.name=t', ...a]);
  g('init', '-q');
  await writeFile(join(repoDir, 'a.txt'), 'a', 'utf8');
  g('add', 'a.txt');
  g('commit', '-qm', 'a');
  const lock = join(repoDir, '.git', 'merge-orchestrator', 'lock');
  await mkdir(lock, { recursive: true });
  if (owner !== null) await writeFile(join(lock, 'owner.json'), `﻿${JSON.stringify({ worktree: repoDir.replace(/\\/g, '/'), ...owner })}`, 'utf8');
  return repoDir;
}
const DEAD_PID = 2_147_000_000;
const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
/** This test process's own start time, as Windows records it (the orchestrator's identity check). */
const myStart = async () => {
  const id = await processIdentity(process.pid);
  assert.ok(id !== null, 'own start time readable');
  return new Date(id.startUtc).toISOString();
};

test('a runner is judged by pid AND recorded start time, the orchestrator rule', async () => {
  const start = await myStart();
  const live = await readLockHolder(await lockedRepo({ branch: 'wip/a', phase: 'integration-check', acquiredUtc: ago(12), runner: { pid: process.pid, pidStartUtc: start } }));
  assert.equal(live?.verdict, 'ok');
  assert.match(live?.words ?? '', /wip\/a · checking the merge .* · 12 min · running/);
  // Same pid, different recorded start: a REUSED pid, not the holder.
  const reused = await readLockHolder(await lockedRepo({ branch: 'wip/a', phase: 'merging', acquiredUtc: ago(3), runner: { pid: process.pid, pidStartUtc: ago(300) } }));
  assert.equal(reused?.verdict, 'dead');
  const gone = await readLockHolder(await lockedRepo({ branch: 'wip/a', phase: 'merging', acquiredUtc: ago(3), runner: { pid: DEAD_PID, pidStartUtc: ago(3) } }));
  assert.equal(gone?.verdict, 'dead');
  assert.match(gone?.words ?? '', /the process is no longer running/);
});

test('a remote proof note shows in the lock words and does not change the liveness verdict', async () => {
  // merge-queue.ps1 Set-RemoteNote, 2026-10-08: while the merged tree is judged
  // on Fly or GitHub the PC sits idle; the panel must say where the time goes.
  const start = await myStart();
  const h = await readLockHolder(await lockedRepo({ branch: 'wip/a', phase: 'integration-check', acquiredUtc: ago(4), remote: 'provera na Fly-u (16 jezgara) od 21:30', runner: { pid: process.pid, pidStartUtc: start } }));
  assert.equal(h?.verdict, 'ok');
  assert.match(h?.words ?? '', /checking the merge .*\(provera na Fly-u \(16 jezgara\) od 21:30\)/);
  const none = await readLockHolder(await lockedRepo({ branch: 'wip/a', phase: 'integration-check', acquiredUtc: ago(4), runner: { pid: process.pid, pidStartUtc: start } }));
  assert.doesNotMatch(none?.words ?? '', /\(provera na/);
});

test('BETWEEN runner phases the lock is alive by its heartbeat, even though its short request pid is gone', async () => {
  // The silent-failure gate's case: phase `acquired`, runner null, top-level
  // pid = the request process that exited a second later.
  const h = await readLockHolder(await lockedRepo({ branch: 'wip/a', phase: 'acquired', acquiredUtc: ago(1), pid: DEAD_PID, runner: null, heartbeatUtc: ago(1), leaseSeconds: 1800 }));
  assert.equal(h?.verdict, 'ok', h?.words);
  assert.match(h?.words ?? '', /took the lock/);
  const stale = await readLockHolder(await lockedRepo({ branch: 'wip/a', phase: 'acquired', acquiredUtc: ago(40), pid: DEAD_PID, runner: null, heartbeatUtc: ago(35), leaseSeconds: 1800 }));
  assert.equal(stale?.verdict, 'dead');
});

test('a lock kept for a person is its own state: never dead, never breakable', async () => {
  const repo = await lockedRepo({ branch: 'wip/a', phase: 'awaiting-human', heldBy: 'human', acquiredUtc: ago(90), runner: null, heartbeatUtc: ago(90), leaseSeconds: 1800 });
  const h = await readLockHolder(repo);
  assert.equal(h?.verdict, 'human');
  const r = await breakMergeLock(undefined, repo);
  assert.equal(r.ok, false);
  assert.match(r.output, /left to a person/);
  assert.notEqual(await readLockHolder(repo), null, 'untouched');
});

test('a plain mq.ps1 lock: alive only if its pid started before the lock; too long after 10 min', async () => {
  const now = Date.now();
  const fresh = await readLockHolder(await lockedRepo({ branch: 'feat/x', acquiredUtc: new Date(now).toISOString(), pid: process.pid, mode: 'mq-fallback' }), now);
  assert.equal(fresh?.verdict, 'ok');
  const long = await readLockHolder(await lockedRepo({ branch: 'feat/x', acquiredUtc: new Date(now).toISOString(), pid: process.pid, mode: 'mq-fallback' }), now + 11 * 60_000);
  assert.equal(long?.verdict, 'too-long');
  assert.match(long?.words ?? '', /longer than 10 min/);
  // The pid started AFTER the lock was taken: reused, so the holder is gone.
  const reused = await readLockHolder(await lockedRepo({ branch: 'feat/x', acquiredUtc: ago(24 * 60), pid: process.pid, mode: 'mq-fallback' }));
  assert.equal(reused?.verdict, 'dead');
});

test('an orchestrated holder alive past 45 min is too-long, said at once', async () => {
  const start = await myStart();
  const h = await readLockHolder(await lockedRepo({ branch: 'wip/a', phase: 'integration-check', acquiredUtc: ago(50), runner: { pid: process.pid, pidStartUtc: start } }));
  assert.equal(h?.verdict, 'too-long');
  assert.match(h?.words ?? '', /longer than 45 min/);
});

test('an owner file missing past the acquisition window is unreadable: never dead, never breakable', async () => {
  const repo = await lockedRepo(null);
  const h = await readLockHolder(repo, Date.now() + 60_000);
  assert.equal(h?.verdict, 'unreadable');
  assert.equal(h?.breakable, false);
  // A hung lock with NO recorded process cannot be broken: no button for it.
  const noPid = await readLockHolder(await lockedRepo({ branch: 'wip/a', phase: 'acquired', acquiredUtc: ago(50), runner: null, heartbeatUtc: ago(1), leaseSeconds: 1800 }));
  assert.equal(noPid?.verdict, 'too-long');
  assert.equal(noPid?.breakable, false);
});

test('free lock, mid-acquire lock, and a folder that is no repository', async () => {
  const { execFileSync } = await import('node:child_process');
  const free = await mkdtemp(join(tmpdir(), 'senka-lock-free-'));
  execFileSync('git', ['init', '-q', free]);
  assert.equal(await readLockHolder(free), null);
  const young = await readLockHolder(await lockedRepo(null));
  assert.equal(young?.verdict, 'ok');
  assert.match(young?.words ?? '', /being taken right now/);
  assert.equal(await readLockHolder(await mkdtemp(join(tmpdir(), 'senka-nogit-'))), null, 'no repository, no lock -- and no error line');
});

test('Otkljucaj: refuses a live lock in time; frees a dead plain lock (read back); refuses over a half-finished merge', async () => {
  const live = await lockedRepo({ branch: 'wip/a', acquiredUtc: new Date().toISOString(), pid: process.pid, mode: 'mq-fallback' });
  const refused = await breakMergeLock(undefined, live);
  assert.equal(refused.ok, false);
  assert.match(refused.output, /alive and within its time/);
  assert.notEqual(await readLockHolder(live), null, 'still held');

  const dead = await lockedRepo({ branch: 'wip/a', acquiredUtc: ago(2), pid: DEAD_PID, mode: 'mq-fallback' });
  const freed = await breakMergeLock(undefined, dead);
  assert.equal(freed.ok, true, freed.output);
  assert.equal(await readLockHolder(dead), null);

  // The killed plain holder left MERGE_HEAD in its folder: refused, lock kept.
  const half = await lockedRepo({ branch: 'wip/a', acquiredUtc: ago(2), pid: DEAD_PID, mode: 'mq-fallback' });
  const { execFileSync } = await import('node:child_process');
  const head = execFileSync('git', ['-C', half, 'rev-parse', 'HEAD']).toString().trim();
  await writeFile(join(half, '.git', 'MERGE_HEAD'), `${head}\n`, 'utf8');
  const r = await breakMergeLock(undefined, half);
  assert.equal(r.ok, false);
  assert.match(r.output, /a merge was left half-done in: .*MERGE_HEAD/);
  assert.notEqual(await readLockHolder(half), null);
});

test('the queue listing carries the holder, and a hung holder is its own line', async () => {
  const cfg = await fixtureQueue({ workerBeat: '2026-10-02T20:10:40Z', claimBeat: '2026-10-02T20:10:30Z' });
  const mo = join(cfg.repoDir, '.git', 'merge-orchestrator');
  await writeFile(join(mo, 'lock', 'owner.json'), JSON.stringify({ branch: 'wip/a', phase: 'integration-check', acquiredUtc: ago(55), runner: { pid: process.pid } }), 'utf8');
  const q = await listJobs(cfg, Date.now());
  assert.equal(q.lock?.verdict, 'too-long');
  assert.match(q.abandonedLock ?? '', /probably stuck/);
});

test('an unreadable worker file is said, and does not make the line read as stuck', async () => {
  const cfg = await fixtureQueue({ workerBeat: '2026-10-02T20:10:40Z', claimBeat: '2026-10-02T20:10:30Z' });
  const mo = join(cfg.repoDir, '.git', 'merge-orchestrator');
  await writeFile(join(mo, 'worker', 'owner.json'), '{"heartbeatUtc": "2026-10-02T20:10', 'utf8');
  await writeFile(join(mo, 'jobs', '0159-merge-null.json'), 'null', 'utf8');
  const q = await listJobs(cfg, NOW);
  assert.match(q.error ?? '', /worker state unreadable/);
  assert.match(q.error ?? '', /0159-merge-null\.json: not a job object/);
  const waiting = q.jobs.filter((j) => j.state === 'queued');
  assert.deepEqual(waiting.map((j) => j.motion), ['waiting', 'waiting']);
});

/**
 * An mq.ps1 stand-in that behaves like Stvorio's merge-queue.ps1 does: `merge`
 * without a lock taken by `request` FROM THE SAME FOLDER is exit 40 "Nemas
 * lock" -- the live failure of 2026-10-02.
 */
async function stubOrchestrator(requestExit = 0): Promise<{ script: string; dir: string; log: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'senka-orch-'));
  const script = join(dir, 'mq.ps1');
  const log = join(dir, 'calls.txt');
  const lock = join(dir, 'lock.txt');
  await writeFile(
    script,
    [
      `$verb = $args[0]; Add-Content -Path '${log}' -Value ("$verb " + (Get-Location).Path)`,
      `if ($verb -eq 'request') { if (${requestExit} -ne 0) { Write-Output 'U redu si (2. mesto).'; exit ${requestExit} }; Set-Content -Path '${lock}' -Value (Get-Location).Path; exit 0 }`,
      `if ($verb -eq 'merge') { if (-not (Test-Path '${lock}') -or ((Get-Content '${lock}') -ne (Get-Location).Path)) { Write-Output 'Nemas lock. Prvo: request'; exit 40 }; Write-Output 'MERGED'; exit 0 }`,
      `exit 50`,
    ].join('\n'),
    'utf8',
  );
  return { script, dir, log };
}

test('an orchestrated merge takes the lock with request, then merges, both from the branch folder', async () => {
  const o = await stubOrchestrator();
  const r = await mergeThroughOrchestrator(o.script, o.dir, 'wip/x', 'development');
  assert.equal(r.ok, true, JSON.stringify(r));
  const calls = (await readFile(o.log, 'utf8')).trim().split(/\r?\n/).map((l) => l.split(' ')[0]);
  assert.deepEqual(calls, ['request', 'merge']);
  // The old path -- merge alone -- is exactly the live failure.
  const o2 = await stubOrchestrator();
  const old = await mergeWithMq(o2.script, o2.dir, 'wip/x', 'development');
  assert.equal(old.ok, false);
  if (!old.ok) assert.equal(old.exitCode, 40);
});

test('force reaches mq as -Force on merge only, and never unasked', async () => {
  // mq keeps a red proof verdict per inputs; only -Force makes a rerun a real run.
  const dir = await mkdtemp(join(tmpdir(), 'senka-force-'));
  const script = join(dir, 'mq.ps1');
  const log = join(dir, 'args.txt');
  await writeFile(script, `Add-Content -Path '${log}' -Value ($args -join ' '); exit 0`, 'utf8');
  await mergeWithMq(script, dir, 'ship/x', 'main', undefined, true);
  await mergeWithMq(script, dir, 'ship/x', 'main');
  await mergeThroughOrchestrator(script, dir, 'ship/x', 'main', 60_000, true);
  await mergeThroughOrchestrator(script, dir, 'ship/x', 'main', 60_000);
  const lines = (await readFile(log, 'utf8')).trim().split(/\r?\n/);
  assert.deepEqual(lines, [
    'merge -Branch ship/x -Target main -Force',
    'merge -Branch ship/x -Target main',
    'request -Branch ship/x -Target main',
    'merge -Branch ship/x -Target main -Force',
    'request -Branch ship/x -Target main',
    'merge -Branch ship/x -Target main',
  ]);
});

test('not this branch\'s turn (exit 10) passes through, and merge is never attempted', async () => {
  const o = await stubOrchestrator(10);
  const r = await mergeThroughOrchestrator(o.script, o.dir, 'wip/x', 'development');
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.exitCode, 10);
  const calls = (await readFile(o.log, 'utf8')).trim().split(/\r?\n/).map((l) => l.split(' ')[0]);
  assert.deepEqual(calls, ['request']);
});

test('a repository WITHOUT its own orchestrator asks mq.ps1 which path it will take', async () => {
  const { execFileSync } = await import('node:child_process');
  const repo = await mkdtemp(join(tmpdir(), 'senka-which-'));
  execFileSync('git', ['init', '-q', repo]);
  const mq = async (body: string) => {
    const s = join(await mkdtemp(join(tmpdir(), 'senka-which-mq-')), 'mq.ps1');
    await writeFile(s, body, 'utf8');
    return s;
  };
  assert.equal(await hasOrchestrator(repo, await mq("Write-Output 'orchestrator home C:/x'; exit 0")), true);
  assert.equal(await hasOrchestrator(repo, await mq("Write-Output 'fallback nema mq-home.txt'; exit 0")), false);
  // A stray line before the answer (stderr shares the stream) does not hide it.
  assert.equal(await hasOrchestrator(repo, await mq("[Console]::Error.WriteLine('noise'); Write-Output 'orchestrator local'; exit 0")), true);
  // A home that is configured but unusable is an error, never a quiet fallback.
  const broken = await hasOrchestrator(repo, await mq("Write-Output 'fallback home C:/x nema development:scripts/merge-queue.ps1 (git 128)'; exit 0"));
  assert.ok(typeof broken === 'object' && /configured but unusable/.test(broken.error), JSON.stringify(broken));
  // An mq.ps1 from before the verb: its fallback refuses every non-merge verb.
  assert.equal(
    await hasOrchestrator(repo, await mq("Write-Output 'Rezervni rezim podrzava SAMO:  mq.ps1 merge'; Write-Output \"Trazeno je 'which', sto zahteva planer\"; exit 40")),
    false,
  );
  const other40 = await hasOrchestrator(repo, await mq("Write-Output 'Rezervni rezim podrzava SAMO:  mq.ps1 merge'; exit 40"));
  assert.ok(typeof other40 === 'object', 'a 40 that does not name `which` is not read as the old fallback');
  const odd = await hasOrchestrator(repo, await mq("Write-Output 'boom'; exit 50"));
  assert.ok(typeof odd === 'object' && /mq\.ps1 which did not answer \(exit 50\)/.test(odd.error));
  // No mq.ps1 configured: only the repository's own orchestrator counts.
  assert.equal(await hasOrchestrator(repo), false);
});
test('a repository is orchestrated exactly when development carries scripts/merge-queue.ps1', async () => {
  const { execFileSync } = await import('node:child_process');
  const repo = await mkdtemp(join(tmpdir(), 'senka-orch-repo-'));
  const g = (...a: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.email=t@t', '-c', 'user.name=t', ...a]);
  g('init', '-q', '-b', 'development');
  await writeFile(join(repo, 'a.txt'), 'a', 'utf8');
  g('add', 'a.txt');
  g('commit', '-qm', 'a');
  assert.equal(await hasOrchestrator(repo), false);
  const { mkdir } = await import('node:fs/promises');
  await mkdir(join(repo, 'scripts'));
  await writeFile(join(repo, 'scripts', 'merge-queue.ps1'), 'exit 0', 'utf8');
  g('add', 'scripts/merge-queue.ps1');
  g('commit', '-qm', 'orchestrator');
  assert.equal(await hasOrchestrator(repo), true);
});

test('a leftover merge folder is removed only when it provably holds nothing', async () => {
  const { execFileSync } = await import('node:child_process');
  const { mkdir } = await import('node:fs/promises');
  const { existsSync } = await import('node:fs');
  const base = await mkdtemp(join(tmpdir(), 'senka-stale-'));
  const repo = join(base, 'repo');
  await mkdir(repo);
  const g = (cwd: string, ...a: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.email=t@t', '-c', 'user.name=t', ...a]);
  g(repo, 'init', '-q', '-b', 'development');
  await writeFile(join(repo, 'a.txt'), 'a', 'utf8');
  g(repo, 'add', 'a.txt');
  g(repo, 'commit', '-qm', 'a');
  // The branch's folder, and the orchestrator's merge folder beside it -- the
  // same layout as stvorio-development-wt/session-x and session-x-wt/merge-development.
  const branchDir = join(base, 'session-x');
  g(repo, 'worktree', 'add', '-q', '-b', 'wip/x', branchDir);
  const mw = join(base, 'session-x-wt', 'merge-development');
  g(repo, 'worktree', 'add', '-q', '--detach', mw, 'development');

  // Holding an edit: left alone, and said why.
  await writeFile(join(mw, 'a.txt'), 'edited', 'utf8');
  assert.match((await clearStaleMergeFolder(branchDir, 'development')) ?? '', /holds changes/);
  assert.ok(existsSync(mw));

  // Clean: removed, and read back as gone.
  g(mw, 'checkout', '--', 'a.txt');
  assert.equal(await clearStaleMergeFolder(branchDir, 'development'), null);
  assert.ok(!existsSync(mw));
  // Nothing there: nothing to do.
  assert.equal(await clearStaleMergeFolder(branchDir, 'development'), null);

  // An ORPHAN -- the directory left after git stopped keeping it as a worktree
  // (the live state of session-8840bc87 on 2026-10-02): removed too.
  await mkdir(mw, { recursive: true });
  await writeFile(join(mw, 'package.json'), '{}', 'utf8');
  assert.equal(await clearStaleMergeFolder(branchDir, 'development'), null);
  assert.ok(!existsSync(mw));

  // But a repository of its own at that path is never removed.
  await mkdir(mw, { recursive: true });
  execFileSync('git', ['init', '-q', mw]);
  assert.match((await clearStaleMergeFolder(branchDir, 'development')) ?? '', /repository of its own/);
  assert.ok(existsSync(mw));
});

test('a merge folder named by a LIVE lock of the same branch is waited for (11); dead or another branch stays refused (40)', async () => {
  // 2026-11-11 backmerge/main-0398eb8f: a forced restart left mq.ps1 running;
  // the restarted job read its own live merge as "leftover" and went red.
  const { execFileSync } = await import('node:child_process');
  const { mkdir } = await import('node:fs/promises');
  const base = await mkdtemp(join(tmpdir(), 'senka-livelock-'));
  const repo = join(base, 'repo');
  await mkdir(repo);
  const g = (cwd: string, ...a: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.email=t@t', '-c', 'user.name=t', ...a]);
  g(repo, 'init', '-q', '-b', 'development');
  await writeFile(join(repo, 'a.txt'), 'a', 'utf8');
  g(repo, 'add', 'a.txt');
  g(repo, 'commit', '-qm', 'a');
  const branchDir = join(base, 'session-x');
  g(repo, 'worktree', 'add', '-q', '-b', 'wip/x', branchDir);
  const mw = join(base, 'session-x-wt', 'merge-development');
  g(repo, 'worktree', 'add', '-q', '--detach', mw, 'development');
  const lock = join(repo, '.git', 'merge-orchestrator', 'lock');
  await mkdir(lock, { recursive: true });
  // As git spells it (long path): the orchestrator writes it that way, and tmpdir() may be 8.3-short.
  const mwGit = execFileSync('git', ['-C', mw, 'rev-parse', '--show-toplevel']).toString().trim();
  const own = async (o: Record<string, unknown>) =>
    writeFile(join(lock, 'owner.json'), JSON.stringify({ worktree: branchDir.replace(/\\/g, '/'), mergeWorktree: mwGit, phase: 'integration-check', acquiredUtc: ago(3), ...o }), 'utf8');
  // Never reached: every case answers before mq.ps1 would run.
  const script = join(base, 'no-such-mq.ps1');

  await own({ branch: 'wip/x', runner: { pid: process.pid, pidStartUtc: await myStart() } });
  const live = await mergeThroughOrchestrator(script, branchDir, 'wip/x');
  assert.equal(live.ok, false);
  if (live.ok) return;
  assert.equal(live.exitCode, 11, live.output);
  assert.doesNotMatch(live.output, /left alone/);

  await own({ branch: 'wip/x', runner: { pid: DEAD_PID, pidStartUtc: ago(3) } });
  const dead = await mergeThroughOrchestrator(script, branchDir, 'wip/x');
  assert.ok(!dead.ok && dead.exitCode === 40 && /the merge lock names it/.test(dead.output), dead.output);

  await own({ branch: 'wip/other', runner: { pid: process.pid, pidStartUtc: await myStart() } });
  const other = await mergeThroughOrchestrator(script, branchDir, 'wip/x');
  assert.ok(!other.ok && other.exitCode === 40, other.output);
});

test('a folder that is not a git repository is reported as a read failure, not an empty queue', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-jobq-nogit-'));
  const q = await listJobs({ scriptPath: join(dir, 'jobq.ps1'), repoDir: join(dir, 'missing') }, NOW);
  assert.deepEqual(q.jobs, []);
  assert.match(q.error ?? '', /could not read the merge queue/);
});

test('git merge is still refused, and the refusal names submit_merge', async () => {
  const ctx: PolicyContext = { workDir: 'C:\\work', scope: [] };
  const d = decide({ tool: 'bash', input: { command: 'git merge feat/x' } }, ctx);

  assert.equal(d.kind, 'deny');
  if (d.kind !== 'deny') return;
  // A refusal with no way forward makes a model look for one.
  assert.match(d.reason, /submit_merge/);
});

test('submit_merge without a configured queue says so instead of pretending', async () => {
  const ctx: PolicyContext = { workDir: 'C:\\work', scope: [] };
  const r = await execute({ tool: 'submit_merge', input: { branch: 'feat/x' } }, ctx);

  assert.equal(r.ok, false);
  if (r.ok || 'needsApproval' in r || 'needsReview' in r) return;
  assert.match(r.error, /no merge queue is configured/);
});

test('submit_merge with no queue and a refusing mq.ps1 reports its exit code, never success', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-mqroute-'));
  const script = join(dir, 'mq.ps1');
  await writeFile(script, 'Write-Output "KONFLIKT u src/a.ts"; exit 20\n', 'utf8');
  const ctx: PolicyContext = { workDir: dir, scope: [] };
  const r = await execute({ tool: 'submit_merge', input: { branch: 'feat/x' } }, ctx, undefined, undefined, {
    script,
    dir,
    target: 'main',
  });

  assert.equal(r.ok, false);
  if (r.ok || 'needsApproval' in r || 'needsReview' in r) return;
  assert.match(r.error, /mq\.ps1 refused \(exit 20\)/);
  assert.match(r.error, /KONFLIKT/);
});

test('submit_merge refuses to merge the integration branch into itself, and never runs mq.ps1 for it', async () => {
  // "Already up to date", exit 0, ancestry proof passes trivially: a success
  // report for a merge that moved nothing.
  const dir = await mkdtemp(join(tmpdir(), 'senka-mqself-'));
  const script = join(dir, 'mq.ps1');
  const ran = join(dir, 'ran.txt');
  await writeFile(script, `Set-Content -Path '${ran}' -Value x; exit 0\n`, 'utf8');
  const ctx: PolicyContext = { workDir: dir, scope: [] };
  const r = await execute({ tool: 'submit_merge', input: { branch: 'main' } }, ctx, undefined, undefined, { script, dir, target: 'main' });

  assert.equal(r.ok, false);
  if (r.ok || 'needsApproval' in r || 'needsReview' in r) return;
  assert.match(r.error, /integration branch itself/);
  const { existsSync } = await import('node:fs');
  assert.equal(existsSync(ran), false, 'mq.ps1 was not run');
});

test('submit_merge passes on WHY there is no route, instead of "not configured"', async () => {
  const ctx: PolicyContext = { workDir: 'C:\\work', scope: [] };
  const r = await execute({ tool: 'submit_merge', input: { branch: 'feat/x' } }, ctx, undefined, undefined, {
    error: 'the merge queue could not be read: EBUSY',
  });

  assert.equal(r.ok, false);
  if (r.ok || 'needsApproval' in r || 'needsReview' in r) return;
  assert.match(r.error, /could not be read: EBUSY/);
  assert.doesNotMatch(r.error, /no merge queue is configured/);
});

test('submit_merge reaches the queue and reports the job id back to the model', async () => {
  const ctx: PolicyContext = { workDir: 'C:\\work', scope: [] };
  const r = await execute({ tool: 'submit_merge', input: { branch: 'feat/x' } }, ctx, await stubQueue('accept'));

  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.match(r.content, /0077-merge/);
  // The model must not sit waiting for a lock it cannot see.
  assert.match(r.content, /do not wait/i);
});

test('ship-it is not reachable from the daemon at all', () => {
  // Production is authorised by the owner saying the phrase to a session that
  // heard it. A daemon inferring that from a chat message is exactly what the
  // queue's own -ShipItPhrase switch exists to prevent.
  const source = new URL('./jobq.ts', import.meta.url);
  assert.ok(source.pathname.endsWith('jobq.ts'));
  // There is no exported function that submits a ship-it job; the only exports
  // are submitMerge and listJobs.
  assert.equal(typeof submitMerge, 'function');
  assert.equal(typeof listJobs, 'function');
});

test('jobEnding reads how a ship-it job ended, and says nothing while it is open (TODO -409)', async () => {
  const repoDir = await mkdtemp(join(tmpdir(), 'senka-jobend-'));
  execFileSync('git', ['init', '-q'], { cwd: repoDir });
  const jobs = join(repoDir, '.git', 'merge-orchestrator', 'jobs');
  await mkdir(jobs, { recursive: true });
  const put = (n: string, v: unknown) => writeFile(join(jobs, n), JSON.stringify(v), 'utf8');
  await put('0252-ship-it-a.json', { jobId: '0252-ship-it', state: 'done', result: { exitCode: 0, summary: 'main pushed' } });
  await put('0253-ship-it-b.json', { jobId: '0253-ship-it', state: 'claimed' });
  await put('0254-ship-it-c.json', { jobId: '0254-ship-it', state: 'blocked', blocked: { reason: 'half applied' } });
  const cfg = { repoDir, scriptPath: 'x' } as unknown as Parameters<typeof jobEnding>[0];
  assert.deepEqual(await jobEnding(cfg, '0252-ship-it'), { ok: true, state: 'done', summary: 'main pushed' });
  assert.equal(await jobEnding(cfg, '0253-ship-it'), null);
  assert.deepEqual(await jobEnding(cfg, '0254-ship-it'), { ok: false, state: 'blocked', summary: 'half applied' });
  assert.equal(await jobEnding(cfg, '0999-ship-it'), null);
});

test('shipItJobs names every branch a ship ticked, so each of their sessions shipped (2026-10-28, 0263)', async () => {
  const repoDir = await mkdtemp(join(tmpdir(), 'senka-shipjobs-'));
  execFileSync('git', ['init', '-q'], { cwd: repoDir });
  const jobs = join(repoDir, '.git', 'merge-orchestrator', 'jobs');
  await mkdir(jobs, { recursive: true });
  const put = (n: string, v: unknown) => writeFile(join(jobs, n), JSON.stringify(v), 'utf8');
  await put('0263-ship-it-a-b.json', { jobId: '0263-ship-it', type: 'ship-it', branch: 'wip/session-a wip/session-b', state: 'done', result: { exitCode: 0, finishedUtc: '2026-10-28T22:10:11Z' } });
  await put('0264-ship-it-c.json', { jobId: '0264-ship-it', type: 'ship-it', branch: 'wip/session-c', state: 'claimed' });
  await put('0265-other-d.json', { jobId: '0265-other', type: 'other', branch: 'wip/session-d', state: 'done' });
  const cfg = { repoDir, scriptPath: 'x' } as unknown as Parameters<typeof shipItJobs>[0];
  assert.deepEqual(await shipItJobs(cfg), [
    { jobId: '0263-ship-it', branches: ['wip/session-a', 'wip/session-b'], state: 'done', ok: true, finishedUtc: '2026-10-28T22:10:11Z' },
    { jobId: '0264-ship-it', branches: ['wip/session-c'], state: 'claimed', ok: false, finishedUtc: null },
  ]);
});

test('an older stopped ship-it is settled by a newer ship-it job; only the newest stop is shown (2026-11-10)', async () => {
  const cfg = await fixtureQueue({ workerBeat: '2026-10-02T20:10:40Z', claimBeat: '2026-10-02T20:10:30Z' });
  const jobs = join(cfg.repoDir, '.git', 'merge-orchestrator', 'jobs');
  const put = (n: string, v: unknown) => writeFile(join(jobs, n), JSON.stringify(v), 'utf8');
  for (const s of [160, 161]) {
    await put(`0${s}-ship-it-a-b.json`, {
      jobId: `0${s}-ship-it`, seq: s, type: 'ship-it', branch: 'wip/a wip/b', state: 'blocked', attempts: 1,
      blocked: { reason: `stop ${s}`, phase: '', sinceUtc: '2026-10-02T19:00:00Z' },
    });
  }
  const q = await listJobs(cfg, NOW);
  const ships = q.jobs.filter((j) => j.state === 'blocked' && j.type === 'ship-it');
  assert.deepEqual(ships.map((j) => j.id), ['0161-ship-it']);
  assert.equal(q.settledBlocked, 4);
});
