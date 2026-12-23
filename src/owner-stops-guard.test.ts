/**
 * Guard (owner, 2026-11-16: "ne smeš da me uznemiriš"): every place the merge
 * queue stops a job for the owner is named here. A new one fails this test --
 * it must get its own automatic fix instead, or be added here on purpose.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const ALLOWED = [
  // the author session cannot be reached: the code stop has nobody else to go to
  "else await end(j, 'needs-owner', { ...extra, reason: why });",
  // the supervisor said no to this work
  "await end(job, 'needs-owner', { reason: why });",
  // the merge was refused by policy
  "await end(job, 'needs-owner', { reason: r.output });",
  // a lock left behind by a dead process (not yet cleared automatically)
  "await end(job, 'needs-owner', { reason: `the merge lock was left behind",
  // mq reported a merge it cannot prove and keeps the lock
  "await end(job, 'needs-owner', { reason: `mq reported the merge but could not prove it landed",
];

test('the merge queue stops for the owner only at the named places', async () => {
  const src = await readFile(new URL('./merge-jobs.ts', import.meta.url), 'utf8');
  const sites = src.split(/\r?\n/).map((l) => l.trim()).filter((l) => /end\(\w+, 'needs-owner'/.test(l));
  for (const s of sites) assert.ok(ALLOWED.some((a) => s.startsWith(a)), `a new stop for the owner: ${s}`);
  assert.equal(sites.length, ALLOWED.length, sites.join('\n'));
});

test('a conflicting promotion and red code go to the author session, not straight to the owner', async () => {
  const src = await readFile(new URL('./merge-jobs.ts', import.meta.url), 'utf8');
  assert.match(src, /await toAuthor\(job, `\$\{job\.branch\} conflicts with \$\{job\.target\}/);
  assert.match(src, /await toAuthor\(job, `the merged code fails its/);
  assert.match(src, /if \(!r\.infra\) return toAuthor\(j, r\.why, extra\);/);
});
