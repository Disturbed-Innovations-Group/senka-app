/**
 * Routing is decided before anyone sees the task and nothing checks its call, so
 * every case here is about the direction the error goes: a hard task filed as
 * light is invisible, a light task filed as hard only costs money.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classify, pickProvider, layaDecide, riskFloor, runsPlan } from './classify.ts';

const ALL = ['claude', 'gpt', 'gemini', 'kimi', 'deepseek'];

test('a plain lookup is light', () => {
  assert.equal(classify('list the files in src').klass, 'light');
  assert.equal(classify('what does the router do?').klass, 'light');
});

test('consequence words make it hard even in a short sentence', () => {
  // These are the cases where a weak model produces something that looks right.
  for (const q of [
    'fix the auth check',
    'add a migration for the new column',
    'why does the refund double-charge',
    'there is a race condition in the queue',
  ]) {
    assert.equal(classify(q).klass, 'hard', q);
  }
});

test('a question that only starts like a question is not light', () => {
  // "explain" opens it, but the subject is a deadlock.
  const c = classify('explain why the migration deadlocks under load');
  assert.equal(c.klass, 'hard');
});

test('length is not a class: a long brief of a simple change stays standard (owner, 2026-10-27)', () => {
  const brief = 'rename the button label. '.repeat(140);
  assert.ok(brief.length > 2500);
  assert.equal(classify(brief).klass, 'standard');
});

test('the risk floor names only real consequences, not "allowed" or "why"', () => {
  assert.equal(riskFloor('run the migration on production')?.klass, 'hard');
  assert.equal(riskFloor('pusti migraciju na produkciju')?.klass, 'hard');
  assert.equal(riskFloor('obriši podatke starih korisnika')?.klass, 'hard');
  assert.equal(riskFloor('ikonica za modele koji su mu dozvoljeni'), null);
  assert.equal(riskFloor('zašto Fable radi na ovom zadatku'), null);
});

test('a request to carry out a plan is told apart from asking for one', () => {
  // Session 6a79f608 (2026-12-15): judged standard, capped at 60 steps, stopped with 10 phases open.
  assert.equal(runsPlan('Izbaci korak sa antivirusom iz plana završne provere i izvedi ostatak plana do kraja.'), true);
  assert.equal(runsPlan('nastavi plan'), true);
  assert.equal(runsPlan('Implement the rest of the plan'), true);
  assert.equal(runsPlan('napravi plan za migraciju'), false);
  assert.equal(runsPlan('predloži plan za novi ekran'), false);
  assert.equal(runsPlan('write a plan for the merge queue'), false);
  assert.equal(runsPlan('izvedi testove za planer'), false);
});

test('no signal lands on standard, not light', () => {
  // The tie-break rule: between two classes, take the higher one.
  assert.equal(classify('add a second column to the table component').klass, 'standard');
});

test('the reason names what triggered it, so a wrong route can be argued with', () => {
  const c = classify('update the billing policy');
  assert.equal(c.klass, 'hard');
  assert.match(c.reason, /billing|policy/);
});

test('hard work goes to the strongest available model', () => {
  const p = pickProvider('fix the auth token refresh', ALL);
  assert.equal(p.klass, 'hard');
  assert.equal(p.provider, 'claude');
});

test('light work goes to Claude too -- lightness is effort, not a cheaper vendor', () => {
  // Before 2026-09-24 light work went to DeepSeek. The owner's rule: Claude
  // first for every class, and a light request thinks less rather than
  // running somewhere cheaper.
  const p = pickProvider('list the open sessions', ALL);
  assert.equal(p.klass, 'light');
  assert.equal(p.provider, 'claude');
});

test('Serbian requests are classified, not filed as "no signal"', () => {
  assert.equal(classify('šta radi ruter?').klass, 'light');
  assert.equal(classify('prikaži mi otvorene sesije').klass, 'light');
  assert.equal(classify('napravi novu migraciju za kredite').klass, 'hard');
  assert.equal(classify('zašto pada login').klass, 'hard');
  assert.equal(classify('proveri dozvole za tim').klass, 'hard');
  assert.equal(classify('promeni boju dugmeta').klass, 'standard');
});

test('whole-system work is frontier, in either language', () => {
  assert.equal(classify('redesign the architecture of the router').klass, 'frontier');
  assert.equal(classify('napravi orkestraciju modela kao u Claude Code-u').klass, 'frontier');
  assert.equal(classify('prepravi ceo sistem od nule').klass, 'frontier');
});

test('Laya decides below hard, never lowers keyword-hard, and its frontier is capped at hard everywhere', () => {
  // Keywords below hard: Laya's class wins, in either direction.
  assert.deepEqual(
    { ...layaDecide('standard', { layaKlass: 'light' }), why: undefined },
    { klass: 'light', raised: false, lowered: true, why: undefined },
  );
  assert.deepEqual(
    { ...layaDecide('light', { layaKlass: 'hard' }), why: undefined },
    { klass: 'hard', raised: true, lowered: false, why: undefined },
  );
  // Its frontier is not trusted to buy the strongest model: capped at hard.
  assert.equal(layaDecide('standard', { layaKlass: 'frontier' }).klass, 'hard');
  // Keywords at hard or above are a floor: billing, migrations, production stay strong.
  assert.equal(layaDecide('hard', { layaKlass: 'light' }).klass, 'hard');
  assert.equal(layaDecide('frontier', { layaKlass: 'standard' }).klass, 'frontier');
  assert.equal(layaDecide('frontier', { layaKlass: 'hard' }).klass, 'frontier');
  // ...and its frontier cannot lift a keyword-hard turn either: the cap holds above the floor too.
  assert.deepEqual(layaDecide('hard', { layaKlass: 'frontier' }), { klass: 'hard', raised: false, lowered: false });
  // Keyword frontier stays frontier (the keywords' own call, not Laya's).
  assert.equal(layaDecide('frontier', { layaKlass: 'light' }).klass, 'frontier');
  // Same class: nothing moved.
  assert.deepEqual(layaDecide('standard', { layaKlass: 'standard' }), { klass: 'standard', raised: false, lowered: false });
  // No answer: keywords stand.
  assert.deepEqual(layaDecide('standard', null), { klass: 'standard', raised: false, lowered: false });
});

test('a Serbian stem inside another word does not fire', () => {
  // "kredit" must not match inside "akreditiv"; the guard is a letter before it.
  assert.notEqual(classify('akreditiv').reason, 'mentions "kredit"');
});

test('an unavailable first choice falls through rather than failing', () => {
  // A provider being down must degrade the answer, never stop it.
  const p = pickProvider('fix the auth token refresh', ['gemini', 'deepseek']);
  assert.equal(p.klass, 'hard', 'the class does not change because a model is down');
  assert.equal(p.provider, 'gemini');
});

test('nothing available returns null instead of naming a model that cannot run', () => {
  const p = pickProvider('list the files', []);
  assert.equal(p.provider, null);
  assert.equal(p.klass, 'light', 'the class is still reported, so the failure reads clearly');
});

test('an unknown provider id in the pool is ignored, not picked', () => {
  // The pool comes from the router; a stray id must not become a route.
  const p = pickProvider('list the files', ['something-else']);
  assert.equal(p.provider, null);
});

test('every class can route with any single provider up', () => {
  // Each preference list must name every provider, or one model being the only
  // one up would produce no route at all.
  for (const only of ALL) {
    for (const q of ['list the files', 'add a column', 'fix the auth check']) {
      assert.equal(pickProvider(q, [only]).provider, only, `${only} / ${q}`);
    }
  }
});
