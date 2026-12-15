import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { PageModelQuota } from './page-model-quota.ts';

async function quotaFile(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'senka-page-model-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return join(dir, 'reservations.json');
}

test('page model quota atomically reserves one call per page or member', async (t) => {
  const file = await quotaFile(t);
  const quota = new PageModelQuota(file);
  const [first, byPage, byMember] = await Promise.all([
    quota.reserve('page1', 'member1', 'request1'),
    quota.reserve('page1', 'member2', 'request2'),
    quota.reserve('page2', 'member1', 'request3'),
  ]);
  assert.ok(first.ok);
  assert.equal(byPage.ok, false);
  assert.equal(byMember.ok, false);
  await first.finish();
  const restarted = new PageModelQuota(file);
  assert.equal((await restarted.reserve('page2', 'member1', 'request1')).ok, false);
  assert.equal((await restarted.reserve('page1', 'member2', 'request2')).ok, true);
});

test('page model quota preserves both daily limits across a restart and expires them', async (t) => {
  const file = await quotaFile(t);
  let now = Date.now();
  const quota = new PageModelQuota(file, () => now);
  // One call short of both limits, written as the quota saves it: 200 flushed writes took over 10 minutes on a busy disk.
  const saved = Array.from({ length: 99 }, (_, i) => ({
    page: `page${Math.floor((i + 1) / 20)}`, member: 'member1', request: `request${i + 1}`, at: now, active: false,
  }));
  await writeFile(file, JSON.stringify(saved));
  const last = await quota.reserve('page0', 'member1', 'request0-0');
  assert.ok(last.ok);
  await last.finish();
  const restarted = new PageModelQuota(file, () => now);
  assert.equal((await restarted.reserve('page0', 'member2', 'new')).ok, false);
  assert.equal((await restarted.reserve('new', 'member1', 'new')).ok, false);
  now += 24 * 60 * 60_000;
  assert.equal((await restarted.reserve('page0', 'member1', 'request0-0')).ok, true);
});

test('page model quota refuses to spend when saved reservations cannot be read', async (t) => {
  const file = await quotaFile(t);
  await writeFile(file, '[null]');
  await assert.rejects(new PageModelQuota(file).reserve('page1', 'member1', 'request1'), /quota file is not valid/);
});
