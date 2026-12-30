/**
 * "Popravi ga" (fix-it.ts): when a fix may run, who continues, and the limit.
 *
 * The first case is the one that asked for the button: Gemini ended by the
 * stall check after reading web/app.css twelve times (2026-10-02).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import type { Record_ } from './state.ts';
import { approvedPlanFor, chatApproval, chatDirective, chatReply, FIX_LIMIT, FIX_MARK, failureSignature, fixAttemptsInARow, fixClass, fixKind, lastTurnOutcome, needsPermanentFix, permanentFixBrief, pickFixer, planFix } from './fix-it.ts';

const at = '2026-10-02T12:00:00.000Z';
const STALL =
  'Ended by the stall check: c:/users/korisnik/senka-wt/session-38b312ca/web/app.css was read 12 times without changing in between, after being told at 8.';

const REPEAT =
  'The model asked for the same thing 5 times in a row (bg_wait), with the same arguments, after already being given the results. The run was ended rather than repeating it further.';

const user = (text: string): Record_ => ({ t: 'user', at, text });
const outcome = (status: string, provider: string, report = '', extra: object = {}): Record_ =>
  ({ t: 'outcome', at, provider, status, report, ...extra }) as Record_;

test('Chat routes direct orders and keeps questions, quotations and negatives in the conversation', () => {
  for (const text of ['promeni', 'Primeni!', 'Hajde uradi', 'Ajde, promeni naslov', 'ukloni tu rečenicu', 'dodaj dugme']) assert.equal(chatDirective(text), 'work', text);
  for (const text of ['Hajde napravi mi plan', 'Napiši mi detaljan plan za sutra']) assert.equal(chatDirective(text), 'plan', text);
  for (const text of ['Kako bi ovo primenio?', 'Uradi to?', 'Ne primeni ovo', 'On kaže „uradi“', 'Samo pričamo', 'Ako kažem primeni', 'Možda da krenemo', 'Uradi to ako se složimo', 'Primeni ili odustani', 'Hajde, nemoj još']) assert.equal(chatDirective(text), null, text);
});

test('Chat routes direct orders in English too, and keeps English questions and talk', () => {
  for (const text of ['Build it', 'Open a work session', 'Open a new session.', 'Do it now', 'Fix the header', 'Yes, build it', 'Please add a button', "Let's build it"]) assert.equal(chatDirective(text), 'work', text);
  for (const text of ['Make a plan', 'Write me a detailed plan']) assert.equal(chatDirective(text), 'plan', text);
  for (const text of ['How would you build it?', 'How would you build it', 'Build it?', "Don't build it", 'Do not fix the header', 'Fix the header if we agree', 'Maybe build it', 'Change of topic', 'Do you like it', 'I would build it differently']) assert.equal(chatDirective(text), null, text);
  const phrase = /“([^”]+)”/.exec(chatReply('Got it.', false))?.[1] ?? '';
  assert.equal(chatDirective(phrase), 'work', 'the phrase Chat tells an English reader to send is one it recognizes');
});

test('chat approval binds only explicit execution to the newest proposal, even after a chat reply', () => {
  const history = [user('plan'), outcome('done', 'gpt', '', { plan: 'old' }), user('ispravka'),
    outcome('done', 'gpt', '', { plan: 'phone only' }), user('zašto?'), outcome('done', 'gpt', 'zato', { chat: true })];
  for (const s of ['kreni', 'prebaci na Multiplan i kreni', 'My answers to your questions:', 'ne sprovedi plan', 'napravi plan']) assert.equal(chatApproval(history, s), null);
  for (const s of ['sprovedi plan', 'Pokreni plan. Izvedi ga ceo, fazu po fazu, do kraja.', 'Plan approved. Carry it out to the end.']) assert.equal(chatApproval(history, s)?.brief, 'phone only');
  assert.equal(chatApproval([user('hi')], 'sprovedi plan'), null);
});

test('Chat recognizes spoken confirmations but a bare go-ahead needs an offer', () => {
  const offer = [user('Treba mi tabela.'), outcome('done', 'gpt', 'Mogu da ti napravim tabelu.', { chat: true })];
  for (const text of ['hajde da napravi', 'Hajde napravi', 'Hajde da to napraviš.', 'Ajde da uradimo', 'Hajde da krenemo', 'Otvori radnu sesiju', 'Prebaci ovo u sesiju', 'Može, odradi to', 'Hajde!'])
    assert.equal(chatDirective(text, offer), 'work', text);
  for (const text of ['Važi', 'Hajde?', 'Hajde da pričamo', 'Hajde da ne pokrećemo', 'Da li da napravim?', 'Hajde da napraviš ako može', 'Hajde napravi, ali nemoj još'])
    assert.equal(chatDirective(text, offer), null, text);
  assert.equal(chatDirective('Hajde'), null);
  assert.equal(chatDirective('Hajde', [outcome('done', 'gpt', 'Koju boju želiš?', { chat: true })]), null);
  assert.equal(chatDirective('Hajde da mi napraviš plan'), 'plan');
});

const UP = ['claude', 'gpt', 'gemini', 'kimi', 'deepseek'];

test('a stall goes to a different vendor, with the reason and the task in the brief', () => {
  const recs = [
    user('Na mobilu dugmići u četu su preširoki'),
    outcome('failed', 'gemini', STALL, { model: 'gemini-3.7-flash-high', branch: 'wip/session-38b312ca', work: { files: 0, added: 0, removed: 0, committed: 0, uncommitted: false, names: [] } }),
  ];
  const p = planFix(recs, UP);
  assert.equal(p.ok, true);
  if (!p.ok) return;
  assert.equal(p.prefer, 'claude');
  assert.equal(p.failed, 'gemini');
  assert.equal(p.kind, 'stall');
  assert.equal(p.attempt, 1);
  assert.ok(p.text.startsWith(`${FIX_MARK} · attempt 1/${FIX_LIMIT}]`));
  assert.match(p.text, /read 12 times/);
  assert.match(p.text, /Do NOT re-read/);
  assert.match(p.text, /Na mobilu dugmići/);
  assert.match(p.text, /branch wip\/session-38b312ca/);
  assert.match(p.text, /git status --short/);
  assert.match(p.text, /Never delete, reset, stash or revert/);
});

test('Claude is the house fixer whenever it is up, even after Claude failed', () => {
  assert.equal(pickFixer('claude', 'other', UP), 'claude');
  assert.equal(pickFixer('claude', 'repeat', UP), 'claude');
  assert.equal(pickFixer('gpt', 'stall', UP), 'claude');
});

test('with Claude down, the vendor that failed is never picked when another is up', () => {
  assert.equal(pickFixer('gpt', 'other', ['gpt', 'gemini']), 'gemini');
  assert.equal(pickFixer('gemini', 'stall', ['gemini', 'kimi']), 'kimi');
  assert.equal(pickFixer('gemini', 'repeat', ['gemini']), null);
});

test('the same vendor continuing runs one class higher', () => {
  assert.equal(fixClass('standard', true), 'hard');
  assert.equal(fixClass('frontier', true), 'frontier');
  assert.equal(fixClass(null, true), 'standard');
  assert.equal(fixClass('standard', false), 'standard');
  assert.equal(fixClass('bogus', false), null);
  const route = { t: 'route', at, klass: 'standard', provider: 'claude', reason: '' } as unknown as Record_;
  const p = planFix([user('x'), route, outcome('failed', 'claude', REPEAT, { model: 'claude-sonnet-5-5' })], UP);
  assert.ok(p.ok);
  if (p.ok) {
    assert.equal(p.prefer, 'claude');
    assert.equal(p.kind, 'repeat');
    assert.equal(p.klass, 'hard');
    assert.match(p.text, /bg_wait/);
  }
});

test('Senka-side failures get a permanent fix; outages and task failures do not', () => {
  for (const k of ['stall', 'repeat', 'tool', 'steps'] as const) assert.equal(needsPermanentFix(k), true, k);
  for (const k of ['provider', 'other'] as const) assert.equal(needsPermanentFix(k), false, k);
});

test('a repeated bash grep whose answer arrived: the fix brief names that the answer is already in the conversation', () => {
  /**
   * Measured 2026-10-24, session e86d39be (kimi-for-coding): the worker asked
   * the IDENTICAL `grep -n ... src/daemon.ts | head -20` five turns in a row,
   * every time with the full answer already in its context, and was rightly
   * ended as "asked for the same thing". The guard did its job; what the NEXT
   * worker is told did not. The steer for a repeat only spoke about bg_wait
   * ("if it was waiting on a long run..."), so a worker told to "act on the
   * answer you already have" -- but not shown WHERE that answer lives -- can
   * walk straight back into the same grep. This pins the steer that was
   * actually needed that day.
   */
  const REPEAT_BASH =
    'The model asked for the same thing 5 times in a row (bash), with the same arguments, after already being given the results. The run was ended rather than repeating it further.';
  const p = planFix([user('x'), outcome('failed', 'kimi', REPEAT_BASH, { model: 'kimi-for-coding', branch: 'wip/session-e86d39be' })], UP);
  assert.ok(p.ok);
  if (!p.ok) return;
  assert.equal(p.kind, 'repeat');
  assert.equal(p.failed, 'kimi');
  assert.match(p.text, /the last few tool results are already in this conversation/i);
  assert.match(p.text, /read them there instead of running the same command again/i);
});

test('the failure signature is the class, not the instance', () => {  const other = STALL.replace('session-38b312ca', 'session-99999999').replace('12 times', '9 times');
  assert.equal(failureSignature('stall', STALL), failureSignature('stall', other));
  assert.notEqual(failureSignature('stall', STALL), failureSignature('repeat', STALL));
  assert.notEqual(failureSignature('repeat', REPEAT), failureSignature('repeat', REPEAT.replace('bg_wait', 'read')));
  assert.match(failureSignature('repeat', REPEAT), /^repeat-[0-9a-f]{8}$/);
});

test('the permanent-fix brief carries the report and says to check for an existing fix first', () => {
  const t = permanentFixBrief({ kind: 'repeat', signature: 'repeat-0000abcd', report: REPEAT, failed: 'claude', model: 'claude-sonnet-5-5', originSession: 's1', originBranch: 'feat/plan-card' });
  assert.ok(t.startsWith('[permanent fix · repeat-0000abcd]'));
  assert.match(t, /bg_wait/);
  assert.match(t, /feat\/plan-card/);
  assert.match(t, /already fixed/);
  assert.match(t, /Never delete, reset, stash or revert/);
});

test('alone, the failed vendor retries a provider failure but never a stall', () => {
  assert.equal(pickFixer('gemini', 'provider', ['gemini']), 'gemini');
  assert.equal(pickFixer('gemini', 'stall', ['gemini']), null);
  const p = planFix([user('x'), outcome('failed', 'gemini', STALL)], ['gemini']);
  assert.equal(p.ok, false);
});

test('a turn that did not fail offers nothing to fix', () => {
  for (const status of ['done', 'blocked', 'review', 'stopped']) {
    const p = planFix([user('x'), outcome(status, 'claude')], UP);
    assert.equal(p.ok, false, status);
  }
  assert.equal(planFix([], UP).ok, false);
  // A new message is already under way: the old ending is not the present.
  assert.equal(planFix([user('a'), outcome('failed', 'gemini', STALL), user('b')], UP).ok, false);
});

test('housekeeping rows after a failure do not hide it', () => {
  const recs = [user('x'), outcome('failed', 'gemini', STALL), outcome('auto-commit-skipped', 'auto-commit', 'failed turn')];
  assert.equal(lastTurnOutcome(recs)?.status, 'failed');
  assert.equal(planFix(recs, UP).ok, true);
});

test('two fixes in a row is the limit; the owner writing resets it', () => {
  const first = planFix([user('task'), outcome('failed', 'gemini', STALL)], UP);
  assert.ok(first.ok);
  if (!first.ok) return;
  const second = planFix([user('task'), outcome('failed', 'gemini', STALL), user(first.text), outcome('failed', 'claude', 'boom')], UP);
  assert.ok(second.ok);
  if (!second.ok) return;
  assert.equal(second.attempt, 2);
  assert.equal(second.prefer, 'claude');
  // The brief carries the OWNER's task, not the previous brief.
  assert.match(second.text, /The original task:\ntask$/);

  const third = [user('task'), outcome('failed', 'gemini', STALL), user(first.text), outcome('failed', 'claude', 'x'), user(second.text), outcome('failed', 'gpt', 'y')];
  assert.equal(fixAttemptsInARow(third), 2);
  // A session on disk may still hold a brief with the mark used before 2026-12-28.
  assert.equal(fixAttemptsInARow(third.map((r) => (r.t === 'user' ? { ...r, text: r.text.replace(FIX_MARK, '[popravi ga') } : r))), 2);
  const p = planFix(third, UP);
  assert.equal(p.ok, false);
  if (!p.ok) assert.match(p.why, /needs your decision/);

  // The owner writes something himself: the count starts over.
  assert.equal(fixAttemptsInARow([...third, user('pokušaj ovako')]), 0);
});

test('supervisor and commit turns neither reset the limit nor stand in for the task', () => {
  const COMMIT = 'Commit the work on this branch.';
  const sup = (text: string): Record_ => ({ t: 'user', at, text, by: 'supervisor' });
  const first = planFix([user('the real task'), outcome('failed', 'gemini', STALL)], UP);
  assert.ok(first.ok);
  if (!first.ok) return;
  const recs = [
    user('the real task'),
    outcome('failed', 'gemini', STALL),
    user(first.text),
    outcome('done', 'claude', 'ok'),
    sup('Do what the supervisor asked'),
    outcome('failed', 'claude', 'boom'),
    user(COMMIT),
    outcome('failed', 'gpt', 'boom'),
  ];
  assert.equal(fixAttemptsInARow(recs, { systemTexts: [COMMIT] }), 1, 'the system turns are passed over, not counted as the owner writing');
  const p = planFix(recs, UP, { systemTexts: [COMMIT] });
  assert.ok(p.ok);
  if (p.ok) {
    assert.equal(p.attempt, 2);
    assert.match(p.text, /The original task:\nthe real task$/);
  }
});

test('an outcome with no worker ("-") takes the failed vendor from its route line', () => {
  const route = { t: 'route', at, klass: 'standard', provider: 'gemini', reason: '' } as unknown as Record_;
  const p = planFix([user('x'), route, outcome('interrupted', '-', '')], UP);
  assert.ok(p.ok);
  if (p.ok) {
    assert.equal(p.failed, 'gemini');
    assert.equal(p.prefer, 'claude');
    assert.match(p.text, /by gemini/);
  }
  // No route either: nobody is claimed, nobody is avoided.
  const q = planFix([user('x'), outcome('interrupted', '-', '')], UP);
  assert.ok(q.ok);
  if (q.ok) {
    assert.equal(q.failed, null);
    assert.match(q.text, /an unrecorded worker/);
  }
});

test('a rejected turn is not fixed here: it has its own choices in the panel', () => {
  assert.equal(planFix([user('x'), outcome('rejected', 'claude', 'no')], UP).ok, false);
});

test('the panel and the daemon agree on the mark and on what is fixable', async () => {
  const app = await readFile(new URL('../web/app.js', import.meta.url), 'utf8');
  assert.match(app, new RegExp(`const FIX_MARK_TEXT = '${FIX_MARK.replace('[', '\\[')}';`), 'web/app.js FIX_MARK_TEXT = fix-it.ts FIX_MARK');
  const panel = /const FIXABLE = new Set\((\[[^\]]*\])\);/.exec(app)?.[1];
  assert.ok(panel !== undefined, 'web/app.js still declares FIXABLE');
  const set = JSON.parse(panel.replace(/'/g, '"')) as string[];
  for (const s of set) assert.equal(planFix([user('x'), outcome(s, 'gemini', 'x')], UP).ok, true, `${s}: the panel offers it, the daemon must fix it`);
  for (const s of ['rejected', 'done', 'blocked']) assert.ok(!set.includes(s), `${s} is not offered`);
});

test('failure kinds are read from the outcome', () => {
  assert.equal(fixKind({ status: 'failed', report: STALL }), 'stall');
  assert.equal(fixKind({ status: 'exhausted', report: '' }), 'steps');
  assert.equal(fixKind({ status: 'failed', report: 'HTTP 429 rate limit' }), 'provider');
  assert.equal(fixKind({ status: 'all_unavailable', report: '' }), 'provider');
  assert.equal(fixKind({ status: 'failed', report: 'ERROR: steps must be a list of {text, state} objects; got no `steps` field' }), 'tool');
  assert.equal(fixKind({ status: 'failed', report: 'something else' }), 'other');
  assert.equal(fixKind({ status: 'failed', report: REPEAT }), 'repeat');
});

test('TODO -798: the Run plan button under the answer and the approval in the panel start the same proposal, once', () => {
  const below = 'Pokreni plan. Izvedi ga ceo, fazu po fazu, do kraja.';
  const history = [user('napravi plan'), outcome('done', 'gpt', 'Plan je ispod.', { plan: 'phone only' })];
  const started = approvedPlanFor(history, below, false);
  assert.equal(started?.brief, 'phone only', 'the button under the plan carries the plan itself');
  assert.equal(started?.at, at);
  assert.deepEqual(approvedPlanFor(history, 'Plan approved. Carry it out to the end.', false), started, 'the same as the approval in the panel');
  assert.equal(approvedPlanFor(history, 'kreni', false), null, 'an ordinary message is not that approval');
  // Carried out: the same words on the finished work start no second run of it.
  const ran = [...history, { ...user(below), approvedPlanAt: at } as Record_, outcome('done', 'gpt', 'Sve faze su gotove.')];
  assert.equal(approvedPlanFor(ran, below, false), null);
});
