/**
 * An answer the supervisor has not read yet is not drawn as the final answer.
 *
 * Measured on the owner's screen 2026-10-14, session 07b06f58 ("Chat preview
 * fajlova"): the worker said "done" three times -- 12:40, 12:55, 13:21 -- and
 * each time the panel drew a green final box. The supervisor sent the first
 * two back (FIX, rounds 1 and 2), so the green "obe stvari sam proverila uživo
 * i rade" stood over half an hour of fix-round work running under it. The
 * owner: "kako može da mi da odgovor ako i dalje radi?"
 *
 * reviewPlan() is the one decision the daemon makes for both the outcome's
 * `reviewDue` mark and the review itself. holdForReview(), settleReview() and
 * questionAnswers() are lifted out of web/app.js and RUN against a small fake
 * DOM, the same way one-work-card.test.ts does it.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { reviewPlan } from './session-state.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

const base = { supervised: true, status: 'done', asked: false, ownFiles: 3, callsMayHaveWritten: true, inFix: false, foreignFiles: 0, report: 'Gotovo.' };

test('reviewPlan: a supervised done turn that changed files is reviewed', () => {
  assert.equal(reviewPlan(base), 'review');
});

test('reviewPlan: a fix round is always reviewed, even with no file grown', () => {
  assert.equal(reviewPlan({ ...base, ownFiles: 0, inFix: true }), 'review');
});

test('reviewPlan: no supervisor word follows an unsupervised, unfinished or asking turn', () => {
  assert.equal(reviewPlan({ ...base, supervised: false }), null);
  assert.equal(reviewPlan({ ...base, status: 'failed' }), null);
  assert.equal(reviewPlan({ ...base, asked: true }), null);
  assert.equal(reviewPlan({ ...base, ownFiles: 0 }), null, 'nothing changed, nothing foreign: no record at all');
});

test('reviewPlan: the said skips each still end in a supervisor record', () => {
  assert.equal(reviewPlan({ ...base, ownFiles: null }), 'skip-unmeasured');
  // Unmeasured folder, but no call of the turn wrote (a branch made and pushed): grey, not red.
  assert.equal(reviewPlan({ ...base, ownFiles: null, callsMayHaveWritten: false }), 'skip-no-changes');
  // A fix round with nothing measured is still not passed off as "no changes".
  assert.equal(reviewPlan({ ...base, ownFiles: null, callsMayHaveWritten: false, inFix: true }), 'skip-unmeasured');
  assert.equal(reviewPlan({ ...base, ownFiles: 0, report: 'Da li da nastavim?' }), 'skip-owner');
  assert.equal(reviewPlan({ ...base, ownFiles: 0, foreignFiles: 2 }), 'skip-foreign');
  // A trailing question does not excuse a fix round from its review.
  assert.equal(reviewPlan({ ...base, ownFiles: 0, inFix: true, report: 'Da pokrenem još X?' }), 'review');
});

test('the daemon marks the outcome and runs the review from the SAME decision', async () => {
  const src = await readFile(join(ROOT, 'src', 'daemon.ts'), 'utf8');
  assert.match(src, /const review = reviewPlan\(/);
  assert.match(src, /\{ reviewDue: true \}/, 'the stored record carries it, so a replay draws the same');
  assert.match(src, /reviewDue: review !== null,/, 'and so does the live broadcast');
  assert.match(src, /if \(review !== null\) \{/, 'the review runs from it');
  for (const kind of ['skip-unmeasured', 'skip-no-changes', 'skip-owner', 'skip-foreign']) {
    assert.ok(src.includes(`review === '${kind}'`), `${kind} is a branch of the review`);
  }
  assert.match(src, /callsMayHaveWritten: touched\.size > 0 \|\| startedBackground,/, 'a probed write, a blind call (*) or a background process keeps it unmeasured');
  assert.match(src, /review === 'skip-no-changes'\) \{[\s\S]{0,300}verdict: 'NO CHANGES'/, 'its own verdict, never SKIPPED');
  assert.ok(!/awaitsOwner\(result\.outcome\.report\)/.test(src), 'no second copy of the decision is left behind');
});

// ------------------------------------------------------------------ panel

function lift(src: string, name: string): string {
  const head = src.indexOf(`function ${name}(`);
  assert.notEqual(head, -1, `${name}() is no longer in web/app.js`);
  let depth = 0;
  let started = false;
  for (let i = head; i < src.length; i++) {
    const c = src[i];
    if (c === '{') {
      depth++;
      started = true;
    } else if (c === '}') {
      depth--;
      if (started && depth === 0) return src.slice(head, i + 1);
    }
  }
  throw new Error(`${name}() has unbalanced braces`);
}

class El {
  className = '';
  textContent = '';
  dataset: Record<string, string> = {};
  children: El[] = [];
  parent: El | null = null;
  classList = {
    contains: (c: string) => this.className.split(' ').includes(c),
    add: (c: string) => void (this.className = `${this.className} ${c}`.trim()),
    remove: (...cs: string[]) => void (this.className = this.className.split(' ').filter((x) => !cs.includes(x)).join(' ')),
    replace: (a: string, b: string) => {
      if (!this.classList.contains(a)) return false;
      this.className = this.className.split(' ').map((x) => (x === a ? b : x)).join(' ');
      return true;
    },
  };
  constructor(className = '', text = '') {
    this.className = className;
    this.textContent = text;
  }
  append(...xs: El[]) {
    for (const x of xs) {
      x.parent = this;
      this.children.push(x);
    }
  }
  get lastElementChild(): El | null {
    return this.children.at(-1) ?? null;
  }
  get previousElementSibling(): El | null {
    const s = this.parent?.children ?? [];
    const i = s.indexOf(this);
    return i > 0 ? s[i - 1]! : null;
  }
  /** `:scope > .x` only -- all the lifted code asks for. */
  querySelector(sel: string): El | null {
    const m = /^:scope > \.(.+)$/.exec(sel);
    if (m === null) throw new Error(`fake DOM: unsupported selector ${sel}`);
    return this.children.find((c) => c.classList.contains(m[1]!)) ?? null;
  }
}

async function panel() {
  const src = await readFile(join(ROOT, 'web', 'app.js'), 'utf8');
  const log = new El('fo-log');
  const make = new Function(
    'log',
    `let reviewWait = null;
     let reviewSubject = null;
     ${lift(src, 'questionAnswers')}
     ${lift(src, 'reviewWord')}
     ${lift(src, 'recolour')}
     ${lift(src, 'onScreen')}
     ${lift(src, 'holdForReview')}
     ${lift(src, 'settleReview')}
     ${lift(src, 'settleSentBack')}
     ${lift(src, 'closeSentBack')}
     ${lift(src, 'abandonReview')}
     return { holdForReview, settleReview, closeSentBack, abandonReview, held: () => reviewWait };`,
  );
  const fns = make(log) as {
    holdForReview(el: El): void;
    settleReview(e: Record<string, unknown>): void;
    closeSentBack(): void;
    abandonReview(): void;
    held(): El | null;
  };
  /** An answer box as turn('outcome', label, text, status) draws it. */
  const answer = (label: string, status = 'done') => {
    const el = new El(`fo-turn fo-outcome ${status}`);
    el.append(new El('fo-who', label), new El('fo-bubble'));
    log.append(el);
    return el;
  };
  const tone = (el: El) => (el.classList.contains('done') ? 'green' : el.classList.contains('review') ? 'amber' : el.className);
  const label = (el: El) => el.querySelector(':scope > .fo-who')!.textContent;
  log.append(new El('fo-turn fo-user'));
  const ask = () => log.append(new El('fo-turn fo-user'));
  return { ...fns, answer, tone, label, ask };
}

test('session 07b06f58, replayed: no green box until the supervisor accepts', async () => {
  const p = await panel();

  // 12:40 -- "Uradila sam obe stvari", review follows.
  const first = p.answer('claude · done');
  p.holdForReview(first);
  assert.equal(p.tone(first), 'amber', 'a done the supervisor has not read is not green');
  assert.match(p.label(first), /waiting for the supervisor's review/);

  // 12:40 -- FIX, fix round 1.
  p.settleReview({ stage: 'review', verdict: 'FIX', round: 0 });
  assert.equal(p.tone(first), 'amber', 'sent back: still not green');
  assert.match(p.label(first), /sent back by the supervisor/);
  assert.ok(!p.label(first).includes('waiting'), 'the wait is over, the label says what happened instead');

  // 12:55 -- "Obe stvari sam proverila uživo i rade", review follows; FIX round 2.
  const second = p.answer('claude · done');
  p.holdForReview(second);
  assert.equal(p.tone(second), 'amber');
  p.settleReview({ stage: 'review', verdict: 'FIX', round: 1 });
  assert.equal(p.tone(second), 'amber');

  // 13:21 -- the third answer; PASS.
  const third = p.answer('claude · done · proven');
  p.holdForReview(third);
  p.settleReview({ stage: 'review', verdict: 'PASS', round: 2 });
  assert.equal(p.tone(third), 'green', 'accepted: now it is the final answer');
  assert.equal(p.label(third), 'claude · done · proven · accepted by the supervisor');
  assert.equal(p.tone(second), 'amber', 'the sent-back answers stay sent back');
});


test('a PASS still to be verified stays held; the test decides the colour', async () => {
  // silent-failure-hunter #1: PASS turned the box green while verifyAfterPass
  // (a delegate of up to 30 steps) was still running. The daemon now marks
  // that PASS `verifying`.
  const p = await panel();
  const a = p.answer('claude · done');
  p.holdForReview(a);
  p.settleReview({ stage: 'review', verdict: 'PASS', verifying: true });
  assert.equal(p.tone(a), 'amber', 'accepted, but the independent test has not spoken');
  assert.match(p.label(a), /an independent test is running$/);
  assert.equal(p.held(), a, 'still held for the test');
  p.settleReview({ stage: 'review', verdict: 'VERIFY FAILED' });
  assert.equal(p.tone(a), 'amber');
  assert.equal(p.label(a), 'claude · done · an independent test failed — not accepted, the work goes on');
  assert.equal(p.held(), null);

  const b = p.answer('claude · done');
  p.holdForReview(b);
  p.settleReview({ stage: 'review', verdict: 'PASS', verifying: true });
  p.settleReview({ stage: 'review', verdict: 'VERIFIED' });
  assert.equal(p.tone(b), 'green');
  assert.match(p.label(b), /verified by an independent test$/);
});

test('a fault after a PASS takes the green back', async () => {
  // silent-failure-hunter #2: PASS, then the catch says UNAVAILABLE "NOT
  // accepted" -- the box used to stay green "accepted".
  const p = await panel();
  const a = p.answer('claude · done');
  p.holdForReview(a);
  p.settleReview({ stage: 'review', verdict: 'PASS' });
  assert.equal(p.tone(a), 'green');
  p.settleReview({ stage: 'review', verdict: 'UNAVAILABLE' });
  assert.equal(p.tone(a), 'amber');
  assert.match(p.label(a), /could not review it — not accepted$/);
});

test('a skipped or failed review says so; only a skip stays green', async () => {
  const p = await panel();
  const a = p.answer('claude · done');
  p.holdForReview(a);
  p.settleReview({ stage: 'review', verdict: 'SKIPPED' });
  assert.equal(p.tone(a), 'green');
  assert.match(p.label(a), /not reviewed$/);

  const b = p.answer('claude · done');
  p.holdForReview(b);
  p.settleReview({ stage: 'review', verdict: 'UNAVAILABLE' });
  assert.equal(p.tone(b), 'amber');
  assert.match(p.label(b), /could not review it/);
});

test('NO CHANGES is a quiet accepting word; SKIPPED keeps its red trace', async () => {
  const p = await panel();
  const a = p.answer('claude · done');
  p.holdForReview(a);
  p.settleReview({ stage: 'review', verdict: 'NO CHANGES' });
  assert.equal(p.tone(a), 'green');
  assert.match(p.label(a), /changed no files — nothing to review$/);
  // On an answer not held (an older record) it changes nothing.
  const old = p.answer('claude · done');
  p.settleReview({ stage: 'review', verdict: 'NO CHANGES' });
  assert.equal(p.label(old), 'claude · done');

  const src = await readFile(join(ROOT, 'web', 'app.js'), 'utf8');
  const traceBad = /case 'supervisor': \{[\s\S]*?const bad = ([^;]+);/.exec(src)?.[1] ?? '';
  assert.match(traceBad, /e\.verdict === 'SKIPPED'/, 'a real skip is still drawn red');
  assert.ok(!traceBad.includes('NO CHANGES'), 'no changes is not');
});

test('an older record with no reviewDue: a FIX still takes the green off', async () => {
  const p = await panel();
  const old = p.answer('claude · done');
  // drawn green, as before the mark existed
  assert.equal(p.tone(old), 'green');
  p.settleReview({ stage: 'review', verdict: 'FIX', round: 0 });
  assert.equal(p.tone(old), 'amber');
  // ... while a PASS or SKIPPED on it changes nothing, and a gate verdict never recolours.
  const ok = p.answer('claude · done');
  p.settleReview({ stage: 'review', verdict: 'PASS' });
  p.settleReview({ stage: 'review', verdict: 'SKIPPED' });
  p.settleReview({ stage: 'gate', verdict: 'FIX' });
  assert.equal(p.tone(ok), 'green');
  assert.equal(p.label(ok), 'claude · done');
});

test('a review that never came is not left "waiting" for ever -- on a dead session or on the next turn', async () => {
  // Supervisor FIX 1 and silent-failure-hunter #4: the daemon stops between
  // the reviewDue outcome and the verdict.
  const p = await panel();
  const a = p.answer('claude · done');
  p.holdForReview(a);
  // The next question is already on screen before the turn's start is heard:
  // the held box is outside questionAnswers() and must still be settled.
  p.ask();
  p.abandonReview();
  assert.equal(p.tone(a), 'amber');
  assert.equal(p.label(a), "claude · done · the supervisor's review never came — not accepted");
  assert.equal(p.held(), null);
  p.abandonReview();
  assert.equal(p.label(a), "claude · done · the supervisor's review never came — not accepted", 'twice is once');

  const src = await readFile(join(ROOT, 'web', 'app.js'), 'utf8');
  assert.match(lift(src, 'phaseCheck'), /abandonReview\(\);\s*phaseFinish\('unknown'/, 'where a dead live head is ended');
  assert.match(src, /case 'queued-turn':[\s\S]{0,300}abandonReview\(\);/, 'a queued turn begins');
  assert.match(src, /settleRejectedChoice\(\);\s*\/\/[^\n]*\n[^\n]*\n\s*abandonReview\(\);/, 'a live turn begins');
  assert.match(
    src,
    /if \(\(r\.t === 'user' && !SYSTEM_BY\.has\(r\.by\) && r\.midTurn !== true\) \|\| r\.t === 'flush'\) abandonReview\(\);/,
    'a replayed turn begins -- never on a fix round or a message taken in mid-turn',
  );
});

test('a message sent while the supervisor reads does not cut the verdict off its answer', async () => {
  // silent-failure-hunter, second pass F1: the joining message draws a new
  // .fo-user between the held answer and the verdict; a lookup bounded by
  // questionAnswers() found nothing and the answer stayed "waiting" for good.
  for (const [verdict, tone] of [['PASS', 'green'], ['FIX', 'amber']] as const) {
    const p = await panel();
    const a = p.answer('claude · done');
    p.holdForReview(a);
    p.ask(); // "a jel gotovo?" -- typed during the review
    p.settleReview({ stage: 'review', verdict });
    assert.equal(p.tone(a), tone, `${verdict} still reaches the answer`);
    assert.ok(!p.label(a).includes('waiting'), `${verdict}: the wait is over`);
  }
  // ... and the independent test's word after a PASS, across the same boundary.
  const p = await panel();
  const a = p.answer('claude · done');
  p.holdForReview(a);
  p.settleReview({ stage: 'review', verdict: 'PASS', verifying: true });
  p.ask();
  p.settleReview({ stage: 'review', verdict: 'VERIFIED' });
  assert.equal(p.tone(a), 'green');
});

test('a sent-back answer stops promising a fix round when none follows', async () => {
  // silent-failure-hunter, second pass F3: after FIX the box says "the work
  // goes on"; a SKIPPED (Stop, a newer message), an escalated record, or the
  // last-round `rejected` outcome must say it does not.
  const after = async (word: () => void, p: Awaited<ReturnType<typeof panel>>, a: El) => {
    word();
    assert.equal(p.tone(a), 'amber');
    assert.ok(!p.label(a).includes('the work goes on'), p.label(a));
  };
  {
    const p = await panel();
    const a = p.answer('claude · done');
    p.holdForReview(a);
    p.settleReview({ stage: 'review', verdict: 'FIX' });
    await after(() => p.settleReview({ stage: 'review', verdict: 'SKIPPED' }), p, a);
    assert.match(p.label(a), /the fix round did not run/);
  }
  {
    const p = await panel();
    const a = p.answer('claude · done');
    p.holdForReview(a);
    p.settleReview({ stage: 'review', verdict: 'FIX' });
    await after(() => p.settleReview({ stage: 'escalated', verdict: 'NONE' }), p, a);
  }
  {
    const p = await panel();
    const a = p.answer('claude · done');
    p.holdForReview(a);
    p.settleReview({ stage: 'review', verdict: 'FIX', round: 2 });
    await after(() => p.closeSentBack(), p, a);
    assert.match(p.label(a), /no fix rounds left/);
  }
  // A SKIPPED with nothing sent back still changes nothing.
  const p = await panel();
  const ok = p.answer('claude · done');
  p.settleReview({ stage: 'review', verdict: 'SKIPPED' });
  p.closeSentBack();
  assert.equal(p.label(ok), 'claude · done');
});

test('only a done answer is held; a failure keeps its own colour', async () => {
  const p = await panel();
  const failed = p.answer('claude · failed', 'failed');
  p.holdForReview(failed);
  assert.equal(p.tone(failed), 'fo-turn fo-outcome failed');
  assert.equal(p.held(), null);
});

// ------------------------------------------------------------------ head

type Phase = Record<string, unknown>;

async function head(start: Phase, after: { end: Phase; planned: boolean } | null, steps: unknown = null) {
  const src = await readFile(join(ROOT, 'web', 'app.js'), 'utf8');
  const box = { phase: start as Phase, reviewAfter: after as unknown, cards: 0 };
  const make = new Function(
    'box',
    'lastPlanSteps',
    `const drawPlanCard = () => { box.cards++; };
     const phaseNow = () => 1;
     const setPhase = (next) => { box.phase = { kind: 'idle', since: null, who: null, sentBack: undefined, verifying: undefined, fromReview: undefined, ...next }; };
     const phaseSet = (f) => { box.phase = { ...box.phase, ...f }; };
     let phase;
     let reviewAfter;
     ${lift(src, 'reviewWord')}
     ${lift(src, 'phaseReviewing')}
     ${lift(src, 'phaseReviewed')}
     return (e) => { phase = box.phase; reviewAfter = box.reviewAfter; phaseReviewed(e); box.reviewAfter = reviewAfter; };`,
  );
  const say = make(box, steps) as (e: Record<string, unknown>) => void;
  return { box, say };
}

const REVIEWING: Phase = { kind: 'system', by: 'review', who: 'Claude' };

test('head: PASS to be verified stays REVIEW; the test word ends it', async () => {
  const h = await head(REVIEWING, { end: { kind: 'ended', tone: 'ok', why: 'answered in full', who: 'Claude', by: null }, planned: false });
  h.say({ stage: 'review', verdict: 'PASS', verifying: true });
  assert.equal(h.box.phase['kind'], 'system');
  assert.equal(h.box.phase['verifying'], true);
  h.say({ stage: 'review', verdict: 'VERIFIED' });
  assert.equal(h.box.phase['kind'], 'ended');
  assert.equal(h.box.phase['tone'], 'ok');
});

test('head: a plan-mode answer gets its plan card and its wait once accepted', async () => {
  // silent-failure-hunter #3: the early return skipped drawPlanCard and the
  // "waiting for your decision" end.
  const plan = { kind: 'ended', tone: 'wait', why: 'the plan is ready — waiting for your decision (plan mode is on)', who: 'Claude', by: null };
  const h = await head(REVIEWING, { end: plan, planned: true }, ['step 1']);
  h.say({ stage: 'review', verdict: 'SKIPPED' });
  assert.equal(h.box.cards, 1, 'the plan card is drawn');
  assert.equal(h.box.phase['tone'], 'wait');
  assert.equal(h.box.phase['why'], plan.why);
  assert.equal(h.box.reviewAfter, null);
});

test('head: open plan steps keep their amber end after a PASS', async () => {
  const open = { kind: 'ended', tone: 'warn', why: 'said it was done, but still open: 2 plan steps', who: 'Claude', by: null };
  const h = await head(REVIEWING, { end: open, planned: false });
  h.say({ stage: 'review', verdict: 'PASS' });
  assert.equal(h.box.phase['tone'], 'warn');
  assert.match(String(h.box.phase['why']), /^accepted by the supervisor — said it was done, but still open/);
});

test('head: a SKIPPED after a FIX is not DONE', async () => {
  // silent-failure-hunter #5: Stop during the review, or a newer message
  // taking over, said "done, not reviewed" over rejected work.
  const h = await head(REVIEWING, { end: { kind: 'ended', tone: 'ok', why: 'x', who: 'Claude', by: null }, planned: false });
  h.say({ stage: 'review', verdict: 'FIX' });
  assert.equal(h.box.phase['kind'], 'system');
  assert.equal(h.box.phase['sentBack'], true);
  h.say({ stage: 'review', verdict: 'SKIPPED' });
  assert.equal(h.box.phase['kind'], 'ended');
  assert.equal(h.box.phase['tone'], 'warn');
  assert.match(String(h.box.phase['why']), /fix round did not run/);
});

test('head: a fault after an accepting end takes DONE back', async () => {
  const h = await head(REVIEWING, { end: { kind: 'ended', tone: 'ok', why: 'x', who: 'Claude', by: null }, planned: false });
  h.say({ stage: 'review', verdict: 'PASS' });
  assert.equal(h.box.phase['tone'], 'ok');
  assert.equal(h.box.phase['fromReview'], true);
  h.say({ stage: 'review', verdict: 'UNAVAILABLE' });
  assert.equal(h.box.phase['tone'], 'warn');
});

test('head: an escalated end after a FIX is not DONE', async () => {
  const h = await head(REVIEWING, { end: { kind: 'ended', tone: 'ok', why: 'x', who: 'Claude', by: null }, planned: false });
  h.say({ stage: 'review', verdict: 'FIX' });
  h.say({ stage: 'escalated', verdict: 'NONE' });
  assert.equal(h.box.phase['kind'], 'ended');
  assert.equal(h.box.phase['tone'], 'warn');
  assert.match(String(h.box.phase['why']), /fix round did not run/);
});

test('head: a joining message keeps REVIEW; a review that never came ends it', async () => {
  // Second pass F2: turn('user') reset the head to "analysing" during the
  // review, and the verdict then moved nothing. F4: a queued turn after a
  // review that never came ran under "the supervisor is reading".
  const src = await readFile(join(ROOT, 'web', 'app.js'), 'utf8');
  assert.match(
    lift(src, 'turn'),
    /phaseStart\(typeof phaseReviewing === 'function' && phaseReviewing\(\)\)/,
    'a message during the review starts no new phase (soft)',
  );
  assert.match(
    lift(src, 'abandonReview'),
    /if \(typeof phaseReviewing === 'function' && phaseReviewing\(\)\) phaseFinish\('warn', never\.said\);/,
    'abandoning the review ends its head too',
  );
  assert.match(src, /if \(e\.status === 'rejected'\) \{\s*closeSentBack\(\);/, 'live rejected outcome closes the sent-back answer');
  assert.match(src, /if \(r\.status === 'rejected'\) closeSentBack\(\);/, 'and on replay');
});

test('head: a word with no review running moves nothing', async () => {
  const idle = { kind: 'ended', tone: 'ok', why: 'answered', who: 'Claude' };
  const h = await head(idle, null);
  h.say({ stage: 'review', verdict: 'UNAVAILABLE' });
  assert.deepEqual(h.box.phase, idle);
});

test('the daemon marks a PASS that a test still has to confirm, and never loses the review to a log write', async () => {
  const src = await readFile(join(ROOT, 'src', 'daemon.ts'), 'utf8');
  // Hard and frontier only: level A also reviews light work, which gets no written test.
  assert.match(src, /const verifying = v === 'PASS' && worker !== undefined && input\.klass === 'frontier' && changedCode && this\.verifyEnabled\(\);/);
  assert.match(src, /\.\.\.\(verifying \? \{ verifying: true \} : \{\}\),/, 'said on the PASS record');
  assert.match(src, /if \(verifying && worker !== undefined\) \{\s*return this\.verifyAfterPass\(/, 'and the same flag runs the test');
  assert.match(src, /event: 'failed', detail: `\$\{a\.result\}: \$\{a\.detail\}` \}\)\s*\.catch\(/, 'a failed attempt line cannot skip the review');
  assert.ok(!src.includes('the work is NOT accepted as reviewed and verified` }).catch(() => {});'), 'the review fault is not swallowed');
});

test('the independent test runs INSIDE the turn, so a next turn never cuts a held PASS short', async () => {
  // Supervisor (Fable), round 2: abandonReview() at the next turn's start is
  // safe only while verifyAfterPass is awaited within the same turn. If a
  // refactor ever started it in the background, the next message would
  // settle a "PASS, test running" answer as "review never came".
  const src = await readFile(join(ROOT, 'src', 'daemon.ts'), 'utf8');
  assert.match(src, /const next = await this\.review\(sessionId, \{/, 'the turn awaits the review');
  assert.match(src, /return this\.verifyAfterPass\(sessionId, input, worker, reviewers\.picks(?:, replyLang)?\);/, 'and the review returns the test, not a promise left running');
  assert.ok(!/void this\.(?:track\(\(\) => this\.)?verifyAfterPass/.test(src), 'never started in the background');
});

test('the panel draws the hold on BOTH paths and recolours on the verdict', async () => {
  const src = await readFile(join(ROOT, 'web', 'app.js'), 'utf8');
  assert.match(src, /if \(e\.reviewDue === true\) holdForReview\(el\);/, 'live outcome');
  assert.match(src, /if \(r\.reviewDue === true\) holdForReview\(box\);/, 'replayed outcome');
  assert.match(src, /settleReview\(e\);\s*phaseReviewed\(e\);/, 'the supervisor event moves box and head');
  assert.match(src, /phase\.by === 'review' \? 'REVIEW'/, 'the head says the review is running, not DONE');
  assert.match(lift(src, 'phaseEnd'), /reviewAfter = \{ end, planned \};/, 'the end is worked out once and deferred');
});
