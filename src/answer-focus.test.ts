import { test } from 'node:test';
import assert from 'node:assert/strict';
import { askedText, askedWithProposal } from './daemon.ts';
import { answerShapeInstruction } from './agent-loop.ts';
import { briefPrompt } from './reject-brief.ts';

test('after an Approve nudge the request is the owner\'s last real message', () => {
  const recs = [{ t: 'user', text: 'fix the bug' }, { t: 'user', text: 'Approved: x. Send it again' }];
  assert.equal(askedText('Approved: x. Send it again', recs), 'fix the bug');
  assert.equal(askedText('do more', recs), 'do more');
  assert.equal(askedText('Approved: x', [{ t: 'user', text: 'Approved: x' }]), 'Approved: x');
});

test('the five points are about the person\'s request; the rest goes to evidence', () => {
  assert.match(answerShapeInstruction('sr'), /Every point is about the person's own request[\s\S]*evidence/);
  assert.match(briefPrompt({ task: 't', report: 'r', items: 'show commits', kind: 'review', rounds: 2 }, 'sr'), /not a problem with the TASK/);
});

test('a short owner reply carries the proposal it answers; a long request stands alone', () => {
  const recs = [{ t: 'user', text: 'why?' }, { t: 'outcome', report: 'I propose way one.' }, { t: 'user', text: 'moze prvi nacin' }, { t: 'outcome', report: 'later' }];
  assert.match(askedWithProposal('moze prvi nacin', recs), /moze prvi nacin[\s\S]*I propose way one\./);
  assert.doesNotMatch(askedWithProposal('moze prvi nacin', recs), /later/);
  assert.equal(askedWithProposal('x'.repeat(200), [{ t: 'outcome', report: 'r' }]), 'x'.repeat(200));
});

test('approval resumes the real request with its previous frontier floor', async () => {
  const { resumeRoute } = await import('./daemon.ts');
  const r = resumeRoute('Approved: grep. Send it again', [
    { t: 'user', text: 'Build the complete 3D house model' },
    { t: 'route', klass: 'frontier' },
    { t: 'outcome', status: 'blocked', klass: 'frontier' },
  ]);
  assert.equal(r.text, 'Build the complete 3D house model');
  assert.equal(r.floor, 'frontier');
  assert.match(r.reason!, /approval resume/);
  assert.deepEqual(resumeRoute('Approved: grep', []), { text: 'Approved: grep' });
});

test('a restart resume keeps the class and the request of the turn it cut off', async () => {
  const { resumeRoute } = await import('./daemon.ts');
  const { RESUME_TEXT } = await import('./restart-hold.ts');
  const { stepCapFor } = await import('./classify.ts');
  // Session 11f5e731 (2026-11-22): a hard turn, cut off by a restart, came back standard and stopped at 60 steps.
  const records = [
    { t: 'user', text: 'Rearrange the rail, the header and the right panel' },
    { t: 'route', klass: 'hard' },
    { t: 'outcome', status: 'interrupted' },
  ];
  const r = resumeRoute(RESUME_TEXT, records);
  assert.equal(r.floor, 'hard');
  assert.equal(stepCapFor(r.floor!), undefined);
  assert.equal(r.text, 'Rearrange the rail, the header and the right panel');
  assert.equal(r.continuing, true);
  assert.match(r.reason!, /restart resume/);
  // A second restart in a row: the resumed turn's own route carries the floor, and the request is still the owner's.
  const again = resumeRoute(RESUME_TEXT, [...records, { t: 'user', text: RESUME_TEXT }, { t: 'route', klass: 'hard' }, { t: 'outcome', status: 'interrupted' }]);
  assert.equal(again.floor, 'hard');
  assert.equal(again.text, 'Rearrange the rail, the header and the right panel');
});

test('answers from the question window keep the class of the turn that asked them', async () => {
  const { resumeRoute } = await import('./daemon.ts');
  const { stepCapFor } = await import('./classify.ts');
  // Session 1da75dcb (2026-12-15): a hard turn asked "start phase 1 (install Visual Studio, build the Unreal probe)?";
  // the answer "Da, ... kreni" was judged standard on its own words and the build ended at 60 steps.
  const answers = 'My answers to your questions:\n\n1. Koji lik?\n   Answer: B\n\n2. Da krenem sa fazom 1?\n   Answer: Da, instaliraj Visual Studio i kreni';
  const records = [
    { t: 'user', text: 'Napravi Senki MetaHuman lik u Unrealu' },
    { t: 'route', klass: 'hard' },
    { t: 'outcome', status: 'done' },
  ];
  const r = resumeRoute(answers, records);
  assert.equal(r.floor, 'hard');
  assert.equal(stepCapFor(r.floor!), undefined);
  assert.equal(r.text, answers);
  assert.match(r.reason!, /answers resume/);
  assert.equal(resumeRoute(answers.replace('questions', 'question'), records).floor, 'hard');
  // Answers typed after a newer message are not replies to that turn; ordinary words inherit nothing.
  assert.equal(resumeRoute(answers, [...records, { t: 'user', text: 'something else' }]).floor, undefined);
  assert.deepEqual(resumeRoute('Da, kreni', records), { text: 'Da, kreni' });
});

test('Nastavi escalates only the exhausted turn; a new request inherits no floor', async () => {
  const { resumeRoute } = await import('./daemon.ts');
  const { stepCapFor } = await import('./classify.ts');
  const records = [{ t: 'outcome', status: 'exhausted', klass: 'light' as const }];
  const r = resumeRoute('nastavi', records);
  assert.equal(r.floor, 'standard');
  assert.equal(r.continuing, true);
  assert.equal(stepCapFor(r.floor!), 60);
  assert.deepEqual(resumeRoute('read README', records), { text: 'read README' });
  assert.deepEqual(resumeRoute('nastavi', [...records, { t: 'user', text: 'new task' }]), { text: 'nastavi' });
  assert.equal(resumeRoute('nastavi', [{ t: 'outcome', status: 'done', klass: 'frontier' }]).floor, undefined);
  assert.equal(resumeRoute('nastavi', [{ t: 'outcome', status: 'exhausted', klass: 'standard' }]).floor, 'hard');
  assert.equal(stepCapFor('light'), 20);
  assert.equal(stepCapFor('hard'), undefined);
  assert.equal(stepCapFor('frontier'), undefined);
});
