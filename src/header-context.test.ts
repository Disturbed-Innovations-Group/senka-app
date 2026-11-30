/**
 * The header's centre: the session's name, and beside it WHAT the work is.
 *
 * Two rules, both measured on the owner's screen:
 *
 *   1. The name appears ONCE. It used to be in the left "where" line and in
 *      the centred block at the same time -- two copies of one fact, reading
 *      as if they were different facts.
 *
 *   2. The line beside the name is a DESCRIPTION, not a string slice. The
 *      worker names the session through `rename_session`, and the same call
 *      carries a one-line task ("kako uključiti glas u oba smera") written by
 *      something that actually read the request. The mechanical first-line
 *      cut stays as the fallback for sessions that were never named.
 *
 * These assert the wiring, the way client.test.ts does for the shell: the
 * client is one inline-able file with no module graph, so its render
 * functions cannot be imported -- but the decisions they encode can be read
 * off the source, and a regression that removes one fails here rather than
 * on the owner's screen.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..', 'web');
const read = async (f: string) => (await readFile(join(WEB, f), 'utf8')).replace(/\r\n/g, '\n');

/** One top-level function of app.js, from its signature to the next one. */
async function fn(signature: string): Promise<string> {
  const app = await read('app.js');
  const start = app.indexOf(signature);
  assert.notEqual(start, -1, `${signature} is still in app.js`);
  const rest = app.slice(start + signature.length);
  const next = rest.search(/\n  function /);
  return next === -1 ? rest : rest.slice(0, next);
}

test('the left header line shows tokens used only, never the session name or branch', async () => {
  const renderWhere = await fn('function renderWhere()');

  assert.doesNotMatch(
    renderWhere,
    /bits\.push\(state\.sessionTitle\)/,
    'the session name is back in the left line -- it belongs to the centre only',
  );
  // Measured on the owner's own screen 2026-10-01: the left line showed
  // "feat/route-mark" while the centred badge showed "fix/centered-session-
  // heading" for the SAME session -- two copies of one fact, out of sync.
  // The branch now lives only in the centred badge.
  assert.doesNotMatch(
    renderWhere,
    /bits\.push\(state\.branch\)/,
    'the branch is back in the left line -- it belongs to the centred badge only',
  );
  // Tokens, not dollars (owner, 2026-10-01).
  assert.match(renderWhere, /bits\.push\(`\$\{shortCount\(spent\)\} tok`\)/, 'the token count stays on the left');
  assert.doesNotMatch(renderWhere, /toFixed/, 'no dollar figure on the left');
});

test('the centred block prefers the stored task line over the mechanical cut', async () => {
  const renderContext = await fn('function renderContext()');

  assert.match(
    renderContext,
    /state\.sessionTaskStored \?\? state\.sessionTask/,
    'the stored description must win over the first-line cut',
  );
});

test('a rename event that carries a task line stores it; one without keeps it', async () => {
  const app = await read('app.js');
  const block = app.slice(app.indexOf("case 'renamed':"));

  assert.match(
    block,
    /typeof e\.task === 'string' && e\.task\.trim\(\) !== ''/,
    'a rename carrying a task line is ignored',
  );
  // Guarded by the typeof check above: a pencil rename has no `task`, and an
  // unconditional assignment would erase the stored line with undefined.
  const assignment = block.match(/^(\s*)(?:if \(typeof e\.task === 'string'[^\n]*\)\s+)?state\.sessionTaskStored = e\.task;/m);
  assert.ok(assignment, 'the task line is never adopted from a rename event');
  assert.match(
    assignment[0],
    /^\s*if \(typeof e\.task === 'string'/,
    'the copy must be guarded -- an unconditional one erases the stored line on a pencil rename',
  );
});

test('new messages update the header only while nothing better is stored', async () => {
  const app = await read('app.js');
  const cuts = app.match(/state\.sessionTask = shortTask\(/g) ?? [];

  // One on snapshot load (no stored line exists yet at open time), and the
  // live ones -- each guarded, or a stored description would flicker off the
  // header with every new message.
  assert.ok(cuts.length >= 3, 'the fallback cut is gone entirely');
  const guarded = app.match(/if \(state\.sessionTaskStored === null\) \{\n\s+state\.sessionTask = shortTask\(/g) ?? [];
  assert.ok(
    guarded.length >= cuts.length - 1,
    `only ${guarded.length} of ${cuts.length} live cuts are guarded by "nothing stored yet"`,
  );
});

test('the daemon carries the stored task in the snapshot and the rename broadcast', async () => {
  const daemon = (await readFile(join(WEB, '..', 'src', 'daemon.ts'), 'utf8')).replace(/\r\n/g, '\n');

  assert.match(daemon, /\.\.\.\(snap\.task !== undefined \? \{ task: snap\.task \} : \{\}\)/, 'the snapshot route dropped the task line');
  assert.match(daemon, /type: 'renamed',\n\s+title,\n\s+\.\.\.\(task !== undefined \? \{ task \} : \{\}\)/, 'the rename broadcast dropped the task line');
});
