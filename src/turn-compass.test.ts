/**
 * What a single turn reports when it is over.
 *
 * Two defects, both measured on the owner's screen 2026-09-22:
 *
 *   1. A plain answer appeared TWICE -- once as the streaming text and again
 *      inside the green outcome box. On a long report that is two enormous
 *      identical columns.
 *   2. There was no compass under an ordinary answer at all. One existed, but
 *      only for fan-out runs, so a normal conversation never said whether
 *      anything had been written, committed, or what it had cost.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readFile } from 'node:fs/promises';

import { runAgentLoop } from './agent-loop.ts';
import type { Provider, Turn } from './providers.ts';

const app = () => readFile(join(process.cwd(), 'web', 'app.js'), 'utf8');

test('a plain answer is FLAGGED as already streamed, and still carried', async () => {
  /**
   * The text is emitted while the model writes it, and is ALSO returned as the
   * outcome's report -- which the daemon broadcasts and the panel drew a second
   * time.
   *
   * The fix is a flag, not an empty report, and the reason is measured: the
   * first attempt emptied it, which looked right and blanked every fan-out
   * answer card within the hour (`fanout.ts:296` reads `outcome.report`). The
   * text has two readers with different needs, so the FACT travels and each
   * reader decides.
   */
  const answer = 'Here is the very long report you asked for.';
  const emitted: string[] = [];

  const provider: Provider = {
    id: 'plain',
    capabilities: [],
    async send(): Promise<Turn> {
      return { text: answer, toolCalls: [], stop: 'end' };
    },
  };

  const out = await runAgentLoop({
    system: 's',
    task: 'q',
    ctx: { workDir: await mkdtemp(join(tmpdir(), 'senka-once-')), scope: [] },
    provider,
    onEvent: (e) => {
      if (e.type === 'text') emitted.push(e.detail);
    },
  });

  assert.equal(out.status, 'done');
  assert.deepEqual(emitted, [answer], 'emitted once, while it was being written');
  assert.equal(out.report, answer, 'the words are still carried, for readers that need them');
  assert.equal(out.reportWasStreamed, true, 'and flagged as already shown');

  const said = out.messages.filter((m) => m.role === 'assistant').map((m) => m.content);
  assert.ok(said.includes(answer), 'the transcript holds the answer');
});

test('an answer given THROUGH a tool is NOT flagged', async () => {
  // The control, and the reason the flag exists at all. A model that finishes
  // by calling `done` never emitted that text as a `text` event, so nothing
  // showed it yet and the outcome box is the only place it can appear.
  const provider: Provider = {
    id: 'tooler',
    capabilities: [],
    async send(): Promise<Turn> {
      return {
        text: '',
        toolCalls: [{ id: 'c1', name: 'done', input: { report: 'the tool-borne answer' } }],
        stop: 'tools',
      };
    },
  };

  const out = await runAgentLoop({
    system: 's',
    task: 'q',
    ctx: { workDir: await mkdtemp(join(tmpdir(), 'senka-tool-')), scope: [] },
    provider,
  });

  assert.equal(out.status, 'done');
  assert.equal(out.report, 'the tool-borne answer', 'this path keeps its report');
  assert.notEqual(out.reportWasStreamed, true, 'and is NOT flagged -- nothing showed it yet');
});

test('the panel keeps the answer in the done box and takes back its prose copy', async () => {
  // The other half of the flag. A DISPLAY decision -- the daemon and the
  // fan-out both still want the text. Since 2026-09-24 the owner's choice is
  // one green box holding the answer, not grey prose over an empty box.
  const src = await app();
  const fn = src.slice(src.indexOf('function renderOutcome('));
  const body = fn.slice(0, fn.indexOf('\n  /**\n   * Where a single turn'));
  // Since 2026-09-28 through drawAnswer(), shared with the replay.
  // Since 2026-10-16 with the plan the worker handed in apart, under the report.
  assert.match(body, /failureView\([^\n]*, withPlan\(e\.report, e\.plan\), e\.status, e\.brief\)[\s\S]{0,40}drawAnswer\(fv\.label, fv\.report, e\.status, lastProse, e\.reportWasStreamed\)/, 'the box carries the report');
  const draw = src.slice(src.indexOf('function drawAnswer('));
  assert.match(draw, /if \(streamed === true \|\| text\.trim\(\) === ''\) \{[^}]*prose\.remove\(\);/, 'the streamed copy is removed');
  assert.doesNotMatch(body, /e\.reportWasStreamed === true \? '' : e\.report/, 'never an empty box');
});

test('the panel draws a compass under an ordinary answer', async () => {
  // It existed only for fan-out. `renderOutcome` -- which draws every normal
  // turn -- never called one, which is why the owner never saw it.
  const src = await app();
  const fn = src.slice(src.indexOf('function renderOutcome('));
  const body = fn.slice(0, fn.indexOf('\n  /**\n   * Where a single turn'));
  assert.match(body, /answerCompass\(el, e\)/, 'renderOutcome appends the turn compass (answerCompass wraps turnCompass)');
  assert.match(src, /function turnCompass\(/, 'and it exists');
});

test('the compass never turns an absent measurement into a zero', async () => {
  /**
   * The property that keeps it honest. "0 files changed" is a measurement;
   * "the folder is not a repository" is the absence of one, and rendering the
   * second as the first would be a claim nobody made.
   */
  const src = await app();
  const fn = src.slice(src.indexOf('function turnCompass('));
  const body = fn.slice(0, fn.indexOf('\n  async function reviewDiff'));

  assert.match(body, /w === null/, 'it distinguishes a missing measurement');
  assert.match(body, /not measured|not a git repository/, 'and says so in words');
  // Tokens are shown on every stop (owner, 2026-10-01), and a missing count
  // is said as missing -- never drawn as 0.
  assert.doesNotMatch(body, /tokens >= 1000/, 'no threshold hides the token row');
  assert.match(body, /say\('TOKENS', Number\.isFinite\(e\.tokens\) \? [^:]+: 'not measured'\)/, 'an absent count reads "not measured"');
});

test('every stop says why it stopped and who worked (owner, 2026-10-01)', async () => {
  const src = await app();
  const fn = src.slice(src.indexOf('function turnCompass('));
  const body = fn.slice(0, fn.indexOf('\n  async function reviewDiff'));
  assert.match(body, /say\('STOPPED', stopReason\(e\)/, 'a STOPPED row on every compass');
  assert.match(body, /say\('WHO', who\)/, 'a WHO row on every compass');

  // Each of the six statuses has words, and an unknown one shows its raw
  // name -- a new status must never render as a blank reason.
  const reason = src.slice(src.indexOf('function stopReason('), src.indexOf('function turnCompass('));
  for (const s of ['done', 'failed', 'exhausted', 'stopped', 'blocked', 'review']) {
    assert.match(reason, new RegExp(`case '${s}'`), `status ${s} has a reason`);
  }
  assert.match(reason, /default: return [^\n]*String\(e\.status \?\? 'unknown'\)/, 'an unknown status is named, not hidden');
  for (const s of ['rejected', 'accepted', 'interrupted', 'fix-skipped', 'no_eligible_worker', 'all_unavailable']) {
    assert.match(reason, new RegExp(`case '${s}'`), `daemon status ${s} has words`);
  }
  // No worker ran: the folder was never looked at, so it is not "not a repo".
  assert.match(body, /if \(e\.provider === '-'\) \{[\s\S]*?changes not measured/, 'a no-worker stop says nothing was measured');
});

test('the compass is drawn under the answer even when the worker wrote its own', async () => {
  // Until 2026-10-01 a 📍 block in the report suppressed the measured compass,
  // so the model's claim replaced the measurement.
  const src = await app();
  const fn = src.slice(src.indexOf('function answerCompass('));
  const body = fn.slice(0, fn.indexOf('\n  }\n'));
  assert.doesNotMatch(body, /GDE SI|📍\|/, 'no report text can suppress it');
});

test('a replayed outcome with tokens but no work still gets its compass', async () => {
  // A turn no worker finished records no `work`; it is still a stop.
  const src = await app();
  // Every replayed outcome gets one -- keyed on the stop, not its fields.
  assert.match(src, /old\.remove\(\);\r?\n\s+answerCompass\(box, pending === null \? r : \{ \.\.\.r, pending \}\);/);
  // And a record with no measurement says "not recorded", never "not a repo".
  assert.match(src, /else if \(e\.work === undefined\) \{[\s\S]*?no changes recorded/);
  // An auto-commit with no answer box to hang it under still draws one.
  const commit = src.slice(src.indexOf('function commitOutcome('), src.indexOf('function answerCompass('));
  assert.match(commit, /if \(answer === null \|\| e\.work !== undefined\) answerCompass\(answer, e\);/, 'the commit stop still gets its compass (behind the bar mark)');
  const daemon = await readFile(join(process.cwd(), 'src', 'daemon.ts'), 'utf8');
  assert.match(daemon, /provider: '-',\r?\n\s+tokens: spentNone,/, 'the no-worker record carries tokens');
  // A ledger with nothing for the session is "not measured", never a 0.
  assert.match(daemon, /return n > 0 \? n : null;/, 'zero tokens travel as null');
});

test('the compass reads MEASURED work, never the model\'s description of it', async () => {
  // A run that says "I updated the config" and wrote nothing must not read the
  // same as one that did. Everything in the compass comes from `e.work`, which
  // the daemon fills from git, not from `e.report`.
  const src = await app();
  const fn = src.slice(src.indexOf('function turnCompass('));
  const body = fn.slice(0, fn.indexOf('\n  async function reviewDiff'));

  assert.equal(/e\.report/.test(body), false, 'the compass never reads the report text');
  assert.match(body, /e\.work/, 'it reads the measurement');
});

test('OVAJ POTEZ says what the turn did, quoted, above the measured files (owner, 2026-10-02)', async () => {
  // "samo je odgovorio — nijedan fajl nije menjan" told the owner nothing
  // about WHAT was answered. The summary is the worker's words, in its own
  // field filled by the daemon -- never the report read in the panel.
  const src = await app();
  const fn = src.slice(src.indexOf('function turnCompass('));
  const body = fn.slice(0, fn.indexOf('\n  async function reviewDiff'));
  assert.match(body, /e\.summary/, "the worker's summary comes from its own field");
  assert.match(body, /`“\$\{e\.summary\}”/, 'drawn as a quote, so it cannot pass for a measurement');
  assert.match(body, /said === null \? measured : \[said, /, 'a record without a summary draws the row as before');
  assert.equal(/say\('TURN'/.test(body.replace(/const turnRow = [^\n]+/, '')), false, 'every TURN row goes through turnRow, none skips the summary');

  const daemon = await readFile(join(process.cwd(), 'src', 'daemon.ts'), 'utf8');
  assert.match(daemon, /if \(result\.outcome\.status === 'done'\) \{\s*\/\/[^\n]*\n\s*try \{\s*summary = deriveTurnSummary\(result\.outcome\.report, saidThisTurn\);/, 'only a finished answer gets one, read from the report AND the turn\'s prose, and it cannot fail the turn');
  assert.match(daemon, /if \(r\.provider !== result\.provider\) break;/, 'only the finishing worker\'s prose counts');
  assert.match(daemon, /summary: summary\?\.text \?\? null,/, 'and it is broadcast to the live panel');
  const loop = await readFile(join(process.cwd(), 'src', 'agent-loop.ts'), 'utf8');
  assert.match(loop, /joining the text of points 2 and 5 word for word/, 'the summary is points 2 and 5 of the answer (answer-shape.test.ts)');
});

test('the daemon measures the turn against where the repo started', async () => {
  // Without a base taken BEFORE the turn, a diff would be measured against the
  // turn's own last commit and would report nothing for work that was
  // committed -- exactly the work most worth reporting.
  const src = await readFile(join(process.cwd(), 'src', 'daemon.ts'), 'utf8');
  // Taken inside the git-before deadline (deadline.ts): a busy machine costs
  // the turn its compass, never its start.
  const base = src.indexOf("const base = await resolveBase(startDir, 'HEAD', signal)");
  // Measured where the session WORKS (its worktree after a move), at both ends.
  const used = src.indexOf('await inspect(endDir, movedBase ?? turnBase)');
  assert.notEqual(base, -1, 'a base is taken');
  assert.notEqual(used, -1, 'and the measurement uses it');
  assert.ok(base < used, 'the base is taken BEFORE the run, not after');

  // And neither may take the turn down: both are courtesies.
  assert.match(src, /resolveBase\(startDir, 'HEAD', signal\)\.catch\(\(\) => null\)/, 'base failure is survivable');
  assert.match(src, /inspect\(startDir, base, signal\)\.catch\(\(\) => null\)/, 'the starting measurement failure is survivable');
  assert.match(src, /inspect\(endDir, movedBase \?\? turnBase\)\.catch\(\(\) => null\)/, 'measurement failure is survivable');
});
