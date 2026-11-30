/**
 * The merge list's ✕, "Clear all" and hover card (owner's ask 2026-09-29):
 * a finished merge can be taken off the list -- the record stays on disk, a
 * running one is refused -- and each one-line row shows its whole story on
 * hover, the detail the rail dropped when it went to one line per merge.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { listedJobs, MergeJobStore, MergeQueue, type MergeDeps, type MergeJob } from './merge-jobs.ts';

const REQ = { repo: 'r', root: 'C:\\repo', where: 'C:\\w', sessionId: 's1', title: 'Rail', branch: 'feat/x', tip: 'abc', target: 'main' };

function deps(opts: { ancestor: boolean; hang?: boolean }): MergeDeps {
  let t = 0;
  return {
    branchTip: async () => 'abc',
    isAncestor: async () => (opts.hang === true ? new Promise<boolean>(() => undefined) : opts.ancestor),
    preCheck: async () => ({ clean: true }),
    land: async () => ({ code: 0, output: '' }),
    resolve: async () => ({ ok: false, why: 'x', infra: true, cleanup: async () => null }),
    cleanupLeftovers: async () => null,
    after: async () => null,
    sleep: async () => undefined,
    // Each call a second later, so two jobs never share an `at`.
    now: () => new Date(Date.parse('2026-09-29T10:00:00Z') + 1000 * t++),
  };
}

async function queue(opts: { ancestor: boolean; hang?: boolean }, deadlineMs = 30_000) {
  const dir = await mkdtemp(join(tmpdir(), 'senka-dismiss-'));
  const store = new MergeJobStore(dir);
  // The deadline is short ONLY where it is what the test is about. At 300 ms
  // everywhere, a loaded disk let it trip before an instant job had even
  // finished writing its states, and "already-merged" came back "failed"
  // (measured 2026-10-01). A finished job clears its timer, so a long one
  // costs nothing.
  return { q: new MergeQueue(store, deps(opts), undefined, deadlineMs), store };
}

test('a finished merge is marked dismissed, and the record stays on disk', async () => {
  const { q, store } = await queue({ ancestor: true });
  const job = await q.enqueue(REQ);
  await q.idle('r');
  assert.equal(q.get(job.id)?.state, 'already-merged');

  const r = await q.dismiss(job.id);
  assert.deepEqual(r, { ok: true, count: 1 });
  assert.ok(q.get(job.id)?.dismissed, 'marked in memory');
  const onDisk = (await store.all()).jobs.find((j) => j.id === job.id);
  assert.ok(onDisk?.dismissed, 'and on disk -- a restart does not bring it back');
});

test('older finished jobs of the same branch go too, so the list does not fall back to one of them', async () => {
  const { q } = await queue({ ancestor: true });
  const first = await q.enqueue(REQ);
  await q.idle('r');
  const second = await q.enqueue(REQ);
  await q.idle('r');
  const other = await q.enqueue({ ...REQ, branch: 'feat/y' });
  await q.idle('r');
  assert.notEqual(first.id, second.id);

  const r = await q.dismiss(second.id);
  assert.deepEqual(r, { ok: true, count: 2 });
  assert.ok(q.get(first.id)?.dismissed);
  assert.equal(q.get(other.id)?.dismissed, undefined, 'another branch is left alone');
});

test('a merge still running is refused, and an unknown id says so', async () => {
  // Long enough that the job is still RUNNING when it is dismissed, short
  // enough that the hung job's timer does not hold the test process for long.
  const { q } = await queue({ ancestor: false, hang: true }, 5_000);
  const job = await q.enqueue(REQ);
  const r = await q.dismiss(job.id);
  assert.equal(r.ok, false);
  assert.match(!r.ok ? r.error : '', /once it finishes/);
  assert.equal(!r.ok && r.busy, true, 'busy -- the route answers 409, not a failure');
  assert.equal(q.get(job.id)?.dismissed, undefined);
  assert.deepEqual(await q.dismiss('nope'), { ok: false, error: 'unknown merge job' });
});

test('a merge cut off at its deadline can still be removed -- the ✕ does not answer "removed" and leave it', async () => {
  // The deadline IS the subject here, so it stays short.
  const { q, store } = await queue({ ancestor: false, hang: true }, 300);
  const job = await q.enqueue(REQ);
  await q.idle('r');
  assert.equal(q.get(job.id)?.state, 'failed', 'the deadline stopped it');
  assert.deepEqual(await q.dismiss(job.id), { ok: true, count: 1 });
  assert.ok(q.get(job.id)?.dismissed);
  assert.ok((await store.all()).jobs.find((j) => j.id === job.id)?.dismissed, 'written, not skipped');
});

test('two dismisses at once are one after the other, and the second finds nothing left', async () => {
  const { q } = await queue({ ancestor: true });
  const job = await q.enqueue(REQ);
  await q.idle('r');
  const [a, b] = await Promise.all([q.dismiss(job.id), q.dismiss(job.id)]);
  assert.deepEqual(a, { ok: true, count: 1 });
  assert.deepEqual(b, { ok: true, count: 0 });
});

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..', 'web');
const read = async (f: string) => (await readFile(join(WEB, f), 'utf8')).replace(/\r\n/g, '\n');

test('the list skips dismissed jobs, and the daemon has a route to dismiss one', async () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const src = await readFile(join(here, 'daemon.ts'), 'utf8');
  // The dismiss route lives in merge-routes.ts since 2026-10-02, on the
  // daemon's own merge queue handed in as `merges`.
  const routes = await readFile(join(here, 'merge-routes.ts'), 'utf8');
  assert.match(src, /listedJobs\(this\.merges\.list\(\), Date\.now\(\)\)/, 'the list goes through listedJobs');
  assert.match(routes, /path\.endsWith\('\/dismiss'\) && req\.method === 'POST'/);
  assert.match(routes, /d\.merges\.dismiss\(/);
  assert.match(src, /merges: this\.merges,/, 'the daemon hands in its own queue');
});

function rec(id: string, state: MergeJob['state'], at: string, extra: Partial<MergeJob> = {}): MergeJob {
  return { ...REQ, id, state, words: state, at, updatedAt: at, attempt: 0, ...extra };
}

test('a day-old "already merged" does not hand the list the failure it replaced', () => {
  // The 2026-10-02 shape: exit 40 at 17:48, already merged at 18:50, read two days later.
  const jobs = [rec('old', 'failed', '2026-10-02T17:48:00Z'), rec('new', 'already-merged', '2026-10-02T18:50:00Z')];
  assert.deepEqual(listedJobs(jobs, Date.parse('2026-10-04T10:00:00Z')), []);
  assert.deepEqual(listedJobs(jobs, Date.parse('2026-10-02T19:00:00Z')).map((j) => j.id), ['new'], 'within the day: the landing, once');
});

test('a stopped job stays until something newer for its branch replaces it', () => {
  const later = Date.parse('2026-10-09T10:00:00Z');
  assert.deepEqual(listedJobs([rec('f', 'failed', '2026-10-02T17:48:00Z')], later).map((j) => j.id), ['f']);
  const retry = [rec('f', 'failed', '2026-10-02T17:48:00Z'), rec('q', 'queued', '2026-10-02T18:00:00Z')];
  assert.deepEqual(listedJobs(retry, later).map((j) => j.id), ['q']);
});

test('a dismissed newest job hides its branch; other branches and targets stay apart', () => {
  const now = Date.parse('2026-10-02T19:00:00Z');
  const jobs = [
    rec('a-old', 'failed', '2026-10-02T10:00:00Z'),
    rec('a-new', 'failed', '2026-10-02T11:00:00Z', { dismissed: '2026-10-02T12:00:00Z' }),
    rec('b', 'failed', '2026-10-02T10:30:00Z', { branch: 'feat/y' }),
    rec('a-dev', 'needs-owner', '2026-10-02T09:00:00Z', { target: 'development' }),
  ];
  assert.deepEqual(listedJobs(jobs, now).map((j) => j.id), ['b', 'a-dev']);
});

test('the repository pill and the "all" tick sit left of the heading, and "all" only drops the session from the read', async () => {
  const src = await read('app.js');
  assert.match(src, /data-queue-repo[\s\S]*?data-queue-all[\s\S]*?<span>Merge queue<\/span>/, 'both pills, left of the heading');
  assert.match(src, /\$\{everyRepo \? '&all=1' : ''\}/, 'ticked: /api/jobs is asked with all=1, which lists every repository');
  const daemon = await readFile(new URL('./daemon.ts', import.meta.url), 'utf8');
  assert.match(daemon, /merges\(everyRepo \? null : repo\)/, 'all=1 drops only the repository filter');
  assert.match(src, /\[data-queue-all\]'\)\?\.addEventListener\('change', \(\) => void refreshJobs\(\)\)/, 'the tick only re-reads the list');
});

test('the heading carries "Clear all" on its right, which removes only landed merges', async () => {
  const src = await read('app.js');
  assert.match(src, /<span>Merge queue<\/span>\s*<span class="fo-queue-count" data-queue-count[^>]*><\/span>\s*<\/span>\s*<span class="fo-queue-actions">\s*<button type="button" class="fo-rail-clear" data-act="queue-clear" hidden/);
  const body = src.slice(src.indexOf('function showMergeRows('), src.indexOf('async function dismissMergeJobs('));
  assert.match(body, /j\.state === 'merged' \|\| j\.state === 'already-merged'/, 'a failed merge is not bulk-hidden');
  assert.match(body, /dismissMergeJobs\(landed\.map/);
  const sheet = await read('app.css');
  assert.match(sheet, /\.fo-rail-section-row \{[^}]*justify-content: space-between;/);
});

test('a finished row gets a ✕ on hover; a running one does not', async () => {
  const src = await read('app.js');
  const row = src.slice(src.indexOf('function mergeJobRow('), src.indexOf('function showMergeRows('));
  assert.match(row, /if \(MERGE_DONE\.has\(j\.state\)\) \{\s*const x = document\.createElement\('button'\);/);
  assert.match(row, /x\.className = 'fo-job-x';/);
  assert.match(row, /dismissMergeJobs\(\[j\.id\]\)/);
  const sheet = await read('app.css');
  assert.match(sheet, /\.fo-job:hover \.fo-job-x, \.fo-job:focus-within \.fo-job-x \{ opacity: 1; \}/);
});

test('hover opens a card with the whole merge, not the native title', async () => {
  const src = await read('app.js');
  const row = src.slice(src.indexOf('function mergeJobRow('), src.indexOf('function showMergeRows('));
  assert.ok(!/row\.title =/.test(row), 'the one-line native tooltip is gone');
  assert.match(row, /addEventListener\('mouseenter', \(\) => jobPopShow\(row, j\)\)/);
  assert.match(row, /addEventListener\('mouseleave', \(\) => jobPopHide\(j\.id\)\)/);
  const pop = src.slice(src.indexOf('function jobPopShow('), src.indexOf('function jobPopHide('));
  for (const field of ['j.status', 'j.branch} → ${j.target', 'j.reason', 'j.live', 'j.leftover', 'j.files', 'j.landedAs']) {
    assert.ok(pop.includes(field), `the card shows ${field}`);
  }
  assert.match(pop, /document\.querySelector\('\.fo-shell'\) \?\? document\.body\)\.append\(pop\)/, 'in the shell (its tokens), outside the rail (its scroll)');
  const sheet = await read('app.css');
  assert.match(sheet, /\.fo-job-pop \{[^}]*position: fixed;/);
  assert.match(sheet, /\.fo-job-pop\[hidden\] \{ display: none; \}/);
});
