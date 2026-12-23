/**
 * An answer given ONLY through `done`, shown twice when the session is reopened.
 *
 * Measured 2026-09-24 on the owner's screen, session 7cdd3c47: GPT went
 * straight to `done` with no prose. Live, the panel showed one outcome box.
 * Reopened, it showed two identical blocks -- "GPT" and "GPT · DONE" -- because
 * the daemon files a `done` call's report as an `assistant` record, and the
 * replay drew that record AND the outcome.
 *
 * The 2026-09-23 fix (`done-echo.test.ts`) flags a report the model had also
 * SPOKEN. Here it spoke nothing, so nothing was flagged.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { toMessages, type SessionSnapshot } from './state.ts';

function snap(records: SessionSnapshot['records']): SessionSnapshot {
  return {
    id: 's1',
    title: 't',
    workDir: '.',
    repos: [],
    scope: [],
    reviewWrites: false,
    autoApprove: true,
    proveBeforeDone: false,
    planOnly: false,
    autoCommit: true,
    autoMerge: false,
    loop: true,
    creative: false,
    done: false,
    records,
    approved: new Set<string>(),
    scratch: new Map(),
    commitLeft: null,
    corrupt: 0,
  };
}

const at = '2026-09-24T00:00:00.000Z';
const REPORT = 'Pokušao sam da krenem na popravke, ali trenutno sam na grani `main`.';

/** The record sequence from the stored session, in order. */
const doneOnly: SessionSnapshot['records'] = [
  { t: 'user', at, text: 'popravi sidebar' },
  { t: 'tool', at, provider: 'gpt', name: 'done', callId: 'c1', input: { report: REPORT } },
  { t: 'result', at, callId: 'c1', ok: true, detail: 'PROOF PASSED' },
  { t: 'assistant', at, provider: 'gpt', text: REPORT },
  { t: 'outcome', at, provider: 'gpt', status: 'done', report: REPORT },
];

test('a done-only answer reaches the model once, not twice', () => {
  // Another provider, so the done call is described rather than structured and
  // only the assistant record and the outcome can carry the words as a turn.
  const out = toMessages(snap(doneOnly), 'claude');
  const turns = out.filter((m) => m.role === 'assistant' && m.content === REPORT);
  assert.equal(turns.length, 1, `the answer is one assistant turn, found ${turns.length}`);
});

test('an outcome with nothing said before it is still replayed', () => {
  // The control: the report is the only copy.
  const out = toMessages(
    snap([
      { t: 'user', at, text: 'q' },
      { t: 'outcome', at, provider: 'gpt', status: 'done', report: REPORT },
    ]),
    'gpt',
  );
  assert.ok(out.some((m) => m.role === 'assistant' && m.content === REPORT));
});

test('words said in an EARLIER turn do not hide this turn\'s outcome', () => {
  // The set is per turn. The same sentence answering two questions is two answers.
  const out = toMessages(
    snap([
      { t: 'user', at, text: 'q1' },
      { t: 'assistant', at, provider: 'gpt', text: REPORT },
      { t: 'user', at, text: 'q2' },
      { t: 'outcome', at, provider: 'gpt', status: 'done', report: REPORT },
    ]),
    'gpt',
  );
  const turns = out.filter((m) => m.role === 'assistant' && m.content === REPORT);
  assert.equal(turns.length, 2);
});

test('the panel replay skips the done echo and honours the streamed flag', async () => {
  /**
   * Pinned in source: the replay lives in the browser script, which these tests
   * cannot run. Two properties, each of which on its own leaves a duplicate.
   */
  const src = await readFile(join(process.cwd(), 'web', 'app.js'), 'utf8');

  // 1. The echo is recognised by the `done` call that PRECEDES it.
  assert.match(src, /r\.t === 'tool' && r\.name === 'done'\) \{\s*doneEcho = /, 'a done call arms the skip');
  assert.match(
    src,
    /r\.t === 'assistant' && doneEcho !== null[^\n]*r\.text\.trim\(\) === doneEcho\) \{\s*doneEcho = null;\s*continue;/,
    'the matching assistant record is passed over once',
  );

  // 2. The replayed outcome holds the answer, and the prose copy above it is
  // taken back -- the same single green box the live panel draws. Since
  // 2026-09-28 both paths go through drawAnswer(), which takes the prose back
  // when the report was streamed.
  assert.match(src, /if \(streamed === true \|\| text\.trim\(\) === ''\) \{[^}]*prose\.remove\(\);/, 'prose copy removed');
  assert.match(
    src,
    /const fv = failureView\(`\$\{r\.provider\} · \$\{r\.status\}\$\{proven\}\$\{openStepsLabel\(r\.openSteps\)\}`, withPlan\(r\.report, r\.plan\), r\.status, r\.brief\);[\s\S]{0,40}const box = drawAnswer\(fv\.label, fv\.report, r\.status, replayProse, r\.reportWasStreamed, r\);[\s\S]{0,160}appendOpenSteps\(box, r\.openSteps\);/,
    'the replayed box carries the report, and says which plan steps were left open',
  );
});

test('the outcome record carries the compass, and the replay draws it', async () => {
  // Until 2026-09-24 only the live broadcast carried `work`, so a reopened
  // session showed every answer without its compass.
  const daemon = (await readFile(join(process.cwd(), 'src', 'daemon.ts'), 'utf8')).replace(/\r\n/g, '\n');
  const at = daemon.indexOf("t: 'outcome',\n          at,\n          provider: result.provider,");
  assert.notEqual(at, -1, 'the completed-turn outcome record exists');
  const rec = daemon.slice(at, at + 600);
  assert.match(rec, /branch,\s*work: compassWork,/, 'the record stores branch and work');

  const src = await readFile(join(process.cwd(), 'web', 'app.js'), 'utf8');
  // 2026-09-25: the compass's home moved from under the answer (box.append)
  // to the flag mark's hold in the branch bar (turnCompass ends in
  // placeCompass) -- the replay still draws it, only its place changed.
  // 2026-09-28: and again under the answer (answerCompass does both).
  // 2026-10-01: on EVERY replayed outcome; an unmeasured one says so in words.
  assert.match(src, /\n\s+answerCompass\(box, pending === null \? r : \{ \.\.\.r, pending \}\);/, 'the replay draws it');
  assert.match(src, /function answerCompass\(el, e\) \{\s*const box = turnCompass\(e\);/, 'answerCompass keeps the bar mark');
});

test('a reopened blocked turn still shows its Approve button', async () => {
  // Measured 2026-09-25: "GPT · BLOCKED", "Stopped for approval: desktop: take
  // a screenshot", and no button -- with NEXT saying "send another message",
  // which only a turn WITHOUT a pending approval says. The replay drew the box
  // from the outcome record and ignored the approval record beside it.
  const daemon = (await readFile(join(process.cwd(), 'src', 'daemon.ts'), 'utf8')).replace(/\r\n/g, '\n');
  const outcomeAt = daemon.indexOf("t: 'outcome',\n          at,\n          provider: result.provider,");
  const approvalAt = daemon.indexOf("t: 'approval',\n            at,\n            fingerprint: result.outcome.pending.fingerprint,");
  assert.ok(outcomeAt !== -1 && approvalAt !== -1, 'both records are written');
  assert.ok(approvalAt > outcomeAt, 'the approval is written AFTER the outcome -- so the replay must look ahead');

  const src = (await readFile(join(process.cwd(), 'web', 'app.js'), 'utf8')).replace(/\r\n/g, '\n');
  assert.match(src, /else if \(r\.t === 'approval' && lastOutcome\?\.status === 'blocked'\) \{\s*pendingOf\.set\(lastOutcome,/, 'the look-ahead pairs the approval with its outcome');
  assert.match(src, /r\.t === 'approval' && r\.granted === true\) granted\.add\(r\.fingerprint\)/, 'an approval already granted gets no button');
  assert.match(src, /if \(pending !== null\) box\.append\(approvalActions\(pending\)\);/, 'the replayed box gets the button');
  assert.match(src, /if \(e\.pending\) el\.append\(approvalActions\(e\.pending\)\);/, 'the live box uses the same button');
});
