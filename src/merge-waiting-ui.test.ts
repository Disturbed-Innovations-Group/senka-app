/**
 * The panel's Merge button exists in two places since 2026-10-16 -- the pill in
 * a session's bar and a row of the ship sheet's "Not in <integration> yet"
 * list -- and both must be ONE request with ONE reading of the answer
 * (requestSessionMerge in web/app.js). Asserted against the panel's source, the
 * idiom this repository uses for UI (repo-picker-ui.test.ts), and by running
 * the shipped requestSessionMerge against the daemon's three kinds of answer.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

const WEB = join(process.cwd(), 'web');
const app = async () => (await readFile(join(WEB, 'app.js'), 'utf8')).replace(/\r\n/g, '\n');

/** The source of one function of mount(), two-space indented, by its signature line. */
function lift(src: string, signature: string): string {
  const start = src.indexOf(`  ${signature}`);
  assert.notEqual(start, -1, `${signature} is in web/app.js`);
  return src.slice(start, src.indexOf('\n  }', start) + 4);
}

test('the pill and the sheet rows merge through the same request and the same reading of the answer', async () => {
  const src = await app();
  const posts = src.match(/\/api\/session\/\$\{[^}]+\}\/merge`/g) ?? [];
  assert.equal(posts.length, 1, 'exactly one place in the panel asks the daemon to merge a session');
  const request = lift(src, 'async function requestSessionMerge(sid) {');
  assert.match(request, /host\.api\(`\/api\/session\/\$\{sid\}\/merge`, \{ method: 'POST' \}\)/);

  const pill = lift(src, 'async function pillMerge() {');
  assert.match(pill, /await requestSessionMerge\(state\.sessionId\)/, 'the pill goes through it');
  assert.doesNotMatch(pill, /host\.api\(/, 'and has no request of its own any more');

  const sheet = lift(src, 'function shipMergeWaiting(w, make) {');
  assert.match(sheet, /await requestSessionMerge\(String\(row\.sessionId\)\)/, 'so does a sheet row');
  assert.doesNotMatch(sheet, /host\.api\(/);
  assert.match(sheet, /`Not in \$\{w\.integration\} yet`/, 'the section is named after the measured integration branch');
  assert.doesNotMatch(sheet, /innerHTML/, 'titles and branch names from git are drawn with textContent only');
  assert.match(await readFile(join(WEB, 'app.css'), 'utf8'), /\.fo-merge-waiting-row/);
});

test('a sheet row disables its button before asking and gives it back only on an error', async () => {
  const sheet = lift(await app(), 'function shipMergeWaiting(w, make) {');
  const start = sheet.indexOf('merge.onclick = async () => {');
  assert.notEqual(start, -1, 'the row has a Merge handler');
  const handler = sheet.slice(start, sheet.indexOf('\n      };', start));
  let last = -1;
  for (const step of ['if (merge.disabled) return;', 'merge.disabled = true;', 'await requestSessionMerge(', "if (result.kind === 'error') {", 'merge.disabled = false;']) {
    const i = handler.indexOf(step);
    assert.ok(i > last, `${step} comes next in the handler`);
    last = i;
  }
  assert.equal(handler.split('merge.disabled = false').length, 2, 'the button comes back in exactly one place');
  const errorBranch = handler.indexOf("if (result.kind === 'error') {");
  const elseAt = handler.indexOf('} else {', errorBranch);
  const back = handler.indexOf('merge.disabled = false');
  assert.ok(errorBranch < back && back < elseAt, 'and that place is the error branch: queued and merged stay disabled');
});

type Answer = { kind: string; words: string; inline: string; notes: { text: string; error: boolean }[] };

/** The shipped requestSessionMerge, run with a daemon that answers `answer`. */
async function requester(answer: () => Promise<unknown>, sessionId = 'S'): Promise<{ run: (sid: string) => Promise<Answer>; calls: string[] }> {
  const src = await app();
  const calls: string[] = [];
  const env = {
    host: {
      api: async (url: string, init?: { method?: string }) => {
        calls.push(`${init?.method ?? 'GET'} ${url}`);
        return answer();
      },
    },
    refreshJobs: async () => {
      calls.push('refreshJobs');
    },
    refreshBranch: async () => {
      calls.push('refreshBranch');
    },
    state: { sessionId },
    agoSuffix: () => ' — a minute ago',
  };
  const body = `${lift(src, 'async function requestSessionMerge(sid) {')}\nreturn requestSessionMerge;`;
  // eslint-disable-next-line no-new-func -- the point is to RUN the shipped code
  const run = new Function(...Object.keys(env), body)(...Object.values(env)) as (sid: string) => Promise<Answer>;
  return { run, calls };
}

test('queued: one POST, the Merge list refreshed, the bar re-read only for the open session', async () => {
  const mine = await requester(async () => ({ ok: true, branch: 'feat/x', target: 'development', jobId: 'j1', state: 'queued', queued: true }));
  const a = await mine.run('S');
  assert.equal(a.kind, 'queued');
  assert.match(a.words, /merging feat\/x into development .*follow it in the Merge list/);
  assert.equal(a.inline, 'queued into development — follow it in the Merge list');
  assert.deepEqual(a.notes, []);
  assert.deepEqual(mine.calls, ['POST /api/session/S/merge', 'refreshJobs', 'refreshBranch']);

  const other = await requester(async () => ({ ok: true, branch: 'feat/y', target: 'development', jobId: 'j2', live: 'live folder NOT moved: detached on purpose' }));
  const b = await other.run('OTHER');
  assert.equal(b.kind, 'queued', 'a job id is a queued merge even without the flag');
  assert.match(b.words, /job j2/);
  assert.deepEqual(b.notes, [{ text: 'live folder NOT moved: detached on purpose', error: true }], 'a refused live move is a warning');
  assert.deepEqual(other.calls, ['POST /api/session/OTHER/merge', 'refreshJobs'], 'another session\'s row does not re-read this session\'s bar');
});

test('already merged is finished work, not an error; a refusal and an unreachable daemon are errors', async () => {
  const merged = await requester(async () => ({
    ok: false, branch: 'feat/x', target: 'development', merged: { branch: 'feat/x', into: 'development', at: null }, settled: 'merge status corrected', error: 'nothing to merge',
  }));
  const m = await merged.run('S');
  assert.equal(m.kind, 'merged');
  assert.equal(m.words, 'feat/x is already in development — a minute ago.');
  assert.equal(m.inline, 'already in development');
  assert.deepEqual(m.notes, [{ text: 'merge status corrected', error: false }]);

  const refused = await requester(async () => ({ ok: false, error: 'not queued: the supervisor rejected this work' }));
  const r = await refused.run('S');
  assert.equal(r.kind, 'error');
  assert.equal(r.words, 'not queued: the supervisor rejected this work');
  assert.equal(r.inline, r.words, 'the daemon\'s own sentence, in the row as in the log');
  assert.ok(!refused.calls.includes('refreshJobs'), 'nothing was queued, nothing to refresh');

  const down = await requester(async () => {
    throw new Error('ECONNREFUSED');
  });
  const d = await down.run('S');
  assert.equal(d.kind, 'error');
  assert.match(d.words, /could not reach the daemon to queue a merge: .*ECONNREFUSED/);
});
