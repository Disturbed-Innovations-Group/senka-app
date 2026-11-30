/**
 * Reopening a long session must not measure the log once per record.
 *
 * `atBottom` reads `scrollHeight`, which forces a layout of the whole log. The
 * replay in `openSession` appends one record at a time through `turn`, so a
 * measurement per record is a full layout per record -- quadratic in the
 * transcript. Measured 2026-09-24 in a real browser: 937 records froze the tab
 * for 9.4 s and 1121 records for 9.6 s, 6 s of it inside `atBottom`. The click
 * on the session row looked like it did nothing, and every other session in
 * the panel was unreachable until it finished.
 *
 * These read the source because the property is WHERE the measurement may
 * run, and the live proof (a CPU profile of the reopen) needs a browser.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..', 'web');
const read = (f: string) => readFile(join(WEB, f), 'utf8');

/** The body of a top-level function in app.js, up to the next one. */
function body(app: string, signature: string): string {
  const start = app.indexOf(signature);
  assert.notEqual(start, -1, `${signature} is still in app.js`);
  const rest = app.slice(start + signature.length);
  const next = rest.search(/\n {2}(async )?function \w+/);
  return next === -1 ? rest : rest.slice(0, next);
}

test('the paths a replay goes through do not measure the log while replaying', async () => {
  const app = await read('app.js');

  // Every call a replayed record can reach. `working()` is left out on
  // purpose: openSession calls it once, before the loop, with the log empty.
  for (const fn of ['function turn(', 'function openRun(']) {
    const src = body(app, fn);
    const calls = src.match(/[^\n]*atBottom\(\)[^\n]*/g) ?? [];
    assert.ok(calls.length > 0, `${fn} still decides whether to follow the tail`);
    for (const line of calls) {
      assert.match(line, /!replaying && atBottom\(\)/, `${fn} measures only outside a replay: ${line.trim()}`);
    }
  }

  const plan = body(app, 'function renderPlan(');
  assert.match(plan, /if \(!replaying\) box\.scrollIntoView/, 'a replayed plan does not scroll itself into view');
});

test('a work card does not measure itself while replaying', async () => {
  // The same freeze under another name. `atBottom` was guarded, but the work
  // card's own `atTail` read `body.scrollHeight` before every append, so each
  // trace record still forced a full layout. Measured 2026-09-26 in a real
  // browser: 74 s frozen reopening a 1009-record session, 2.1 s once guarded.
  // Checked as a class -- any geometry read in `turn` -- not as that one name.
  const app = await read('app.js');
  const src = body(app, 'function turn(');
  const reads = src.match(/[^\n]*\.(scrollHeight|clientHeight|offsetHeight) -[^\n]*/g) ?? [];
  // Since 2026-10-01 the card follows by the reader's flag, with no read at
  // all (open-card-tail.test.ts); this keeps the test from passing because
  // the decision vanished rather than because it stopped measuring.
  assert.match(src, /dataset\['follow'\] !== 'no'/, 'turn still decides whether a card follows its tail');
  for (const line of reads) {
    assert.match(line, /!replaying &&/, `turn measures only outside a replay: ${line.trim()}`);
  }
});

test('a trace line draws a long tool result short, with the rest on request', async () => {
  // The second half of the freeze: one reopened session held 5 MB of trace
  // text, and a single layout of it took 5.3 s with the per-record
  // measurement already gone.
  const app = await read('app.js');

  const trace = body(app, 'function turn(');
  const branch = trace.slice(trace.indexOf("if (kind === 'trace')"), trace.indexOf('} else {'));
  assert.match(branch, /renderTrace\(b, text\)/, 'the trace branch draws through renderTrace');
  assert.doesNotMatch(branch, /renderText\(b, text\)/, 'and never draws the whole result directly');

  const shown = Number(app.match(/const TRACE_SHOWN = (\d+);/)?.[1]);
  assert.ok(shown > 0 && shown <= 10_000, `a bounded share of the text is drawn up front (${shown})`);

  const render = body(app, 'function renderTrace(');
  assert.match(render, /text\.slice\(0, TRACE_SHOWN\)/, 'the head is drawn');
  assert.match(render, /onclick[\s\S]*renderText\(node, text\)/, 'and the full text, uncut, on click');
});

test('openSession raises the flag around the replay and scrolls once after it', async () => {
  const app = await read('app.js');
  const open = body(app, 'async function showSession(');

  const snap = open.indexOf('host.api(`/api/session/${id}?slim=1`)');
  assert.notEqual(snap, -1, 'openSession still fetches the snapshot the way this test reads it');
  const raised = open.indexOf('replaying = true;');
  const loop = open.indexOf('for (const [j, r] of drawn.entries()) {', open.indexOf('let replayProse'));
  const lowered = open.lastIndexOf('replaying = false;');
  // The LAST finish: a kept view that is still current finishes early, before
  // any replay. Live events are attached there (finishOpen).
  const listen = open.lastIndexOf('finishOpen(id);');
  assert.match(body(app, 'function finishOpen('), /state\.stream = host\.listen\(/, 'finishing an open attaches the live stream');
  const after = open.slice(lowered, listen);

  assert.ok(open.indexOf('replaying = false;') < snap, 'a replay that threw earlier cannot leave the flag set for this one');
  assert.ok(snap < raised && raised < loop, 'raised after the snapshot arrives and before the drawing loop');
  assert.ok(loop < lowered && lowered < listen, 'lowered before live events can arrive');
  assert.match(after, /catchUpScroll\(/, 'and the one skipped scroll happens after the last record');

  // The catch-up scroll itself must not interleave: a scrollTop write dirties
  // layout, so a later scrollHeight read pays a full layout. Measured: reading
  // and writing per card in one loop cost 6.3 s on its own.
  const catchUp = body(app, 'function catchUpScroll(');
  // The synchronous part, before the frames that hold the end in place.
  const held = catchUp.indexOf('const target = anchor');
  const sync = held === -1 ? catchUp : catchUp.slice(0, held);
  const lastRead = sync.lastIndexOf('scrollHeight');
  const firstWrite = sync.search(/scrollTop = /);
  assert.ok(lastRead !== -1 && firstWrite !== -1, 'the catch-up both measures and scrolls');
  assert.ok(lastRead < firstWrite, 'every height is read before any scroll is written');
  // And it jumps: the log scrolls smoothly for the reader, and a smooth scroll
  // here animated through the whole transcript on every open.
  assert.match(sync, /log\.style\.scrollBehavior = 'auto';[\s\S]*log\.scrollTop = /, 'the jump is not animated');
});

test('an open draws the tail, starting on a user message, with the rest one click away', async () => {
  const app = await read('app.js');
  const open = body(app, 'async function showSession(');
  const tail = body(app, 'function tailStart(');
  assert.match(tail, /records\[i\]\?\.t === 'user'\) return \{ start: i, clean: true \}/, 'a user message is the first choice, where replay state resets');
  assert.match(tail, /t === 'assistant' && !open\[i\]/, 'failing that, a prose answer outside a multi-worker run');
  assert.match(open, /dataset\['earlier'\]/, 'the rest is offered');
  assert.match(open, /openSession\(id, \{ all: true, fromBottom, anchor \}\)/, 'and fetched whole, keeping the reader in place');
});

test('a kept view is used only while it is current', async () => {
  const app = await read('app.js');
  const open = body(app, 'async function showSession(');
  assert.match(open, /viewCount === records\.length/, 'compared with the daemon\'s record count before it is trusted');
  const stash = body(app, 'function stashView(');
  assert.match(stash, /if \(!viewDone \|\| prev === null\) return;/, 'only a finished view is kept');
  // Taken out before the view being left is put in: the put can push the
  // oldest out, and walking down the list the oldest is the one being opened.
  const take = open.indexOf('viewCache.get(id)');
  const put = open.indexOf('stashView();');
  assert.ok(take !== -1 && put !== -1 && take < put, 'the kept view is taken before the one being left is stashed');
});
