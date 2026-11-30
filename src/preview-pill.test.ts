/**
 * Two messages and one more shortcut, all about telling the truth.
 *
 *   - "already merged" is FINISHED work, not a refusal. Measured 2026-09-23:
 *     the owner's session merged its own branch at 08:45:25 -- which is why the
 *     folder was left on development -- and pressing merge answered "there is
 *     nothing to merge from" in the error colour. The work was safely in; the
 *     message read as the button failing.
 *   - the preview pill opens a server that is already current: the merge queue
 *     moves it after every green development merge (`merge-queue.ps1:1702`),
 *     measured the same day with the preview worktree and development on the
 *     same commit. What was missing was reaching it without a port in anyone's
 *     head.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

import { lastMerge } from './worktree.ts';

const read = (...p: string[]) => readFile(join(process.cwd(), ...p), 'utf8');

/** A throwaway repo with one merge in it, made by git rather than described. */
async function repoWithMerge(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'senka-merge-'));
  const g = (...args: string[]) => spawnSync('git', args, { cwd: dir, encoding: 'utf8' });

  g('init', '-q', '-b', 'development');
  g('config', 'user.email', 't@t');
  g('config', 'user.name', 't');
  await writeFile(join(dir, 'a.txt'), 'one', 'utf8');
  g('add', '.');
  g('commit', '-qm', 'first');

  g('checkout', '-q', '-b', 'feat/thing');
  await writeFile(join(dir, 'b.txt'), 'two', 'utf8');
  g('add', '.');
  g('commit', '-qm', 'work');

  g('checkout', '-q', 'development');
  g('merge', '--no-ff', '-q', 'feat/thing', '-m', "Merge branch 'feat/thing' into development");
  return dir;
}

test('the last merge is read from git, naming the branch that came in', async () => {
  const dir = await repoWithMerge();
  const r = await lastMerge(dir);

  assert.ok(r !== null, 'a merge is found');
  assert.equal(r.branch, 'feat/thing', 'and it names what was merged');
  assert.ok(Number.isFinite(Date.parse(r.at)), 'with a readable timestamp');
});

test('a repository with no merges answers null, never a guess', async () => {
  // Saying nothing is the honest answer. A wrong branch name here would be
  // presented to the owner as fact.
  const dir = await mkdtemp(join(tmpdir(), 'senka-nomerge-'));
  const g = (...args: string[]) => spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
  g('init', '-q', '-b', 'development');
  g('config', 'user.email', 't@t');
  g('config', 'user.name', 't');
  await writeFile(join(dir, 'a.txt'), 'one', 'utf8');
  g('add', '.');
  g('commit', '-qm', 'first');

  assert.equal(await lastMerge(dir), null);
});

test('a folder that is not a repository answers null rather than throwing', async () => {
  assert.equal(await lastMerge(await mkdtemp(join(tmpdir(), 'senka-plain-'))), null);
});

test('a hand-written merge subject is not parsed into a claim', async () => {
  // Only git's own wording is trusted. A subject someone rewrote could name
  // anything, and this message is shown to the owner as fact.
  const dir = await repoWithMerge();
  const g = (...args: string[]) => spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
  g('commit', '--amend', '-qm', 'tidied up the admin tabs');

  assert.equal(await lastMerge(dir), null, 'no claim from a subject git did not write');
});

test('the daemon reports an already-merged branch as MERGED, not as an error', async () => {
  // The merge route lives in merge-routes.ts since 2026-10-02 (the daemon
  // routes to it); the case it pins is unchanged.
  const src = await read('src', 'merge-routes.ts');
  assert.match(await read('src', 'daemon.ts'), /await mergeRoute\(path, req, res, \{/, 'the daemon routes merges there');
  // Since 2026-09-23 the integration branch is READ from the repository rather
  // than named, because Senka's own repo has no `development`. So this looks
  // for the comparison, not for the list of names it used to be.
  const at = src.indexOf('if (branch === target)');
  assert.notEqual(at, -1, 'the integration-branch case exists');
  const block = src.slice(at, at + 1400);

  assert.match(block, /await lastMerge\(where\)/, 'it looks up what landed, in the folder the work is in');
  assert.match(block, /merged: \{ branch: last\.branch/, 'and says so as its own field');
  assert.match(block, /already merged into/, 'in words the owner can read');
});

test('the panel draws already-merged plainly, never in the error colour', async () => {
  const app = await read('web', 'app.js');
  const fn = app.slice(app.indexOf('async function pillMerge('));
  const body = fn.slice(0, fn.indexOf('\n  /**\n   * Ship it'));

  const merged = body.slice(body.indexOf('} else if (r.merged) {'));
  const branch = merged.slice(0, merged.indexOf('} else {'));
  assert.match(branch, /already in/, 'it says the work is in');
  assert.match(branch, /agoSuffix/, 'and when');
  assert.equal(/'fo-err'/.test(branch), false, 'and NOT in the error colour');
});

test('the preview pill asks the daemon for the address, never assumes one', async () => {
  // A port typed into the panel is a port that goes stale silently.
  const app = await read('web', 'app.js');
  const fn = app.slice(app.indexOf('async function pillPreview('));
  const body = fn.slice(0, fn.indexOf('\n  $(\'[data-act="pill-preview"]\']') + 1 || 2400);

  // Asked FOR THIS SESSION since 2026-09-24, so the daemon can refuse a
  // repository the preview does not belong to.
  // Since 2026-10-11 a press asks the daemon to OPEN it -- starting it when it
  // is down -- rather than only where it is.
  assert.match(body, /host\.api\(previewOpenPath\(\), \{ method: 'POST'/, 'it asks');
  assert.match(app, /previewPath\(\)\.replace\(\/preview\(\?=\\\?\|\$\)\/, 'preview\/open'\)/, 'naming the session, as the probe does');
  const open = (p: string) => p.replace(/preview(?=\?|$)/, 'preview/open');
  assert.equal(open('/api/preview?session=abc'), '/api/preview/open?session=abc');
  assert.equal(open('/api/preview'), '/api/preview/open');
  assert.match(app, /\/api\/preview\?session=\$\{encodeURIComponent\(sid\)\}/, 'and the dot still only probes');
  assert.equal(/8080/.test(body), false, 'and hard-codes no port');
  assert.equal(/start it first/.test(body), false, 'and never sends the owner off to start it himself');
});

test('the preview pill refuses to open a tab onto a dead server', async () => {
  // A browser error page reads as the button being broken rather than as the
  // server being down.
  const app = await read('web', 'app.js');
  const fn = app.slice(app.indexOf('async function pillPreview('));
  const body = fn.slice(0, fn.indexOf('\n  $(\'[data-act="pill-preview"]\']') + 1 || 2400);

  assert.match(body, /r\.up !== true/, 'it checks whether the server answered');
  assert.match(body, /not answering/, 'and says so');

  const daemon = await read('src', 'daemon.ts');
  const at = daemon.indexOf("path === '/api/preview'");
  assert.notEqual(at, -1, 'the route exists');
  const block = daemon.slice(at, at + 3200);
  assert.match(block, /method: 'HEAD'/, 'the daemon probes rather than trusting configuration');
  assert.match(block, /rejectUnauthorized: false/, 'accepting the self-signed loopback certificate');
  // A repository with its own entry is probed the same way (preview-serve.ts).
  assert.match(block, /probePreview\(own\.url\)/, 'its own entry is probed too');
  const serve = await read('src', 'preview-serve.ts');
  const probeFn = serve.slice(serve.indexOf('export function probe('), serve.indexOf('export function probe(') + 900);
  assert.match(probeFn, /method: 'HEAD', rejectUnauthorized: false/, 'with HEAD, accepting the loopback certificate');
});

test('a machine with no preview says so instead of inventing a URL', async () => {
  const daemon = await read('src', 'daemon.ts');
  assert.match(daemon, /no preview server configured/, 'it is reported');
  assert.match(daemon, /readonly previewUrl\?: string/, 'and the option is optional');
});
