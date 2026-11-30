/**
 * A new session never inherits the open session's name, and the compass's
 * OTVORENO row answers "is anything open?" with its first word.
 *
 * Measured 2026-10-02: a storyboard fix opened after "Profil na tabove" was
 * created under that same name -- startSession sent host.sessionTitle, which
 * every rename of the OPEN session overwrites, and a name that is not a default
 * counts as chosen, so the first message never derived a better one. The same
 * morning "1 komit, ništa nije ostalo nekomitovano" was read as "nothing was
 * committed", and a turn that wrote nothing had no OTVORENO row at all.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { resolveTitleFrom } from './session-title.ts';

const APP = join(dirname(fileURLToPath(import.meta.url)), '..', 'web', 'app.js');

test('startSession sends the default name, never the open session name', async () => {
  // Same rule the Playbook path already follows (playbook-click.test.ts).
  const src = await readFile(APP, 'utf8');
  const head = src.indexOf('async function startSession(');
  const start = src.slice(head, src.indexOf('});', head));
  assert.match(start, /title: 'session',/);
  assert.doesNotMatch(start.replace(/\/\/.*$/gm, ''), /host\.sessionTitle/, 'not in code (the comment may name it)');
});

test('the default it falls back to lets the first message name the session', () => {
  // Why sending the default matters: an inherited name short-circuits this.
  assert.deepEqual(resolveTitleFrom('session', 'ajde da na storyboard directoru scene'), {
    title: 'ajde da na storyboard directoru scene',
    derived: true,
  });
  assert.equal(resolveTitleFrom('Profil na tabove', 'ajde da na storyboard directoru scene').title, 'Profil na tabove');
});

test('OTVORENO is always there, and is about the branch (compass-branch-state.test.ts)', async () => {
  // Since 2026-10-02 the row is a live slot filled from branchVerdict: the
  // turn-only "ništa — ovaj potez nije menjao fajlove" read as "all closed".
  const src = await readFile(APP, 'utf8');
  const fn = src.slice(src.indexOf('function turnCompass('), src.indexOf('async function reviewDiff('));
  assert.match(fn, /say\('OPEN', ''\);\s*const openRow = box\.lastElementChild;\s*openRow\.dataset\['compassOpen'\] = '';/);
  assert.doesNotMatch(fn, /ništa nije ostalo nekomitovano/);
});
