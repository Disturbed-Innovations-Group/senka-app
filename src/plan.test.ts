/**
 * The step list a worker keeps during a turn.
 *
 * What this has to catch is not a crash. It is a turn that does four of five
 * things and reports success -- which reads exactly like a turn that did all
 * five. Every test here is about the list telling the truth: no step silently
 * dropped, no two steps claiming to be in progress, and a malformed plan
 * refused loudly rather than accepted short.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parse, progress, remaining, PlanError, MAX_STEPS, MAX_TEXT } from './plan.ts';

const steps = (...texts: string[]) => texts.map((text) => ({ text }));

test('a plan keeps every step, in order', async () => {
  const p = parse(steps('read the migration', 'run it on dev', 'check the column exists'));
  assert.equal(p.steps.length, 3);
  assert.deepEqual(p.steps.map((s) => s.text), [
    'read the migration',
    'run it on dev',
    'check the column exists',
  ]);
});

test('a step with no state given is pending, not done', async () => {
  // The dangerous default is the other one: a list that starts complete is a
  // list that never shows anything outstanding.
  const p = parse(steps('one', 'two'));
  assert.ok(p.steps.every((s) => s.state === 'pending'));
});

test('a malformed step is REFUSED, never dropped', async () => {
  // Dropping it leaves a list shorter than the work, and the missing step
  // reads as one that was never asked for -- the exact failure this whole
  // mechanism exists to make visible.
  for (const bad of [
    [{ text: 'fine' }, { text: '' }],
    [{ text: 'fine' }, { text: '   ' }],
    [{ text: 'fine' }, { nope: 'no text at all' }],
    [{ text: 'fine' }, 'not an object'],
    [{ text: 'fine' }, null],
  ]) {
    assert.throws(() => parse(bad), PlanError, `refused: ${JSON.stringify(bad)}`);
  }
});

test('a step containing a line break is refused', async () => {
  // One step is one line. A newline turns one row into two in every renderer
  // that joins them, so the count stops matching the list.
  assert.throws(() => parse([{ text: 'first half\nsecond half' }]), PlanError);
});

test('an empty plan is refused', async () => {
  assert.throws(() => parse([]), PlanError);
  assert.throws(() => parse('not a list'), PlanError);
  assert.throws(() => parse(null), PlanError);
});

test('only one step may be running at a time', async () => {
  // Two at once and the list can no longer answer "where are we", which is
  // the only question it is for.
  assert.throws(
    () =>
      parse([
        { text: 'one', state: 'running' },
        { text: 'two', state: 'running' },
      ]),
    PlanError,
  );

  // One running among many is the normal case and must pass.
  const ok = parse([
    { text: 'one', state: 'done' },
    { text: 'two', state: 'running' },
    { text: 'three' },
  ]);
  assert.equal(progress(ok).current, 'two');
});

test('an unknown state is refused rather than coerced to pending', async () => {
  // Coercing it would silently reclassify work: a step the model called
  // "blocked" would appear as not-yet-started, and nobody would go looking
  // for what blocked it.
  assert.throws(() => parse([{ text: 'one', state: 'blocked' }]), PlanError);
  assert.throws(() => parse([{ text: 'one', state: 'skipped' }]), PlanError);
});

test('the limits are enforced at the boundary, in both directions', async () => {
  // Off-by-one here rejects a plan the interface says is allowed, which reads
  // as the feature being broken rather than as a limit being reached.
  assert.equal(parse(steps(...Array(MAX_STEPS).fill('x'))).steps.length, MAX_STEPS);
  assert.throws(() => parse(steps(...Array(MAX_STEPS + 1).fill('x'))), PlanError);

  assert.equal(parse([{ text: 'y'.repeat(MAX_TEXT) }]).steps[0]?.text.length, MAX_TEXT);
  assert.throws(() => parse([{ text: 'y'.repeat(MAX_TEXT + 1) }]), PlanError);
});

test('ids are kept when given, and two steps may not share one', async () => {
  // The id is how a step keeps its identity across updates. Two steps sharing
  // one means an update to either moves the wrong row.
  const p = parse([
    { id: 'migrate', text: 'run the migration' },
    { id: 'verify', text: 'query the column' },
  ]);
  assert.deepEqual(p.steps.map((s) => s.id), ['migrate', 'verify']);

  assert.throws(
    () => parse([{ id: 'same', text: 'one' }, { id: 'same', text: 'two' }]),
    PlanError,
  );
});

test('a plan resent without ids keeps the same ids, so it is the same plan', async () => {
  // Renumbering on every update would make each resend look like the work
  // restarting from scratch.
  const first = parse(steps('one', 'two', 'three'));
  const again = parse([
    { text: 'one', state: 'done' },
    { text: 'two', state: 'running' },
    { text: 'three' },
  ]);
  assert.deepEqual(first.steps.map((s) => s.id), again.steps.map((s) => s.id));
});

test('progress counts what is done, not what is listed', async () => {
  const p = parse([
    { text: 'one', state: 'done' },
    { text: 'two', state: 'done' },
    { text: 'three', state: 'running' },
    { text: 'four' },
  ]);
  assert.deepEqual(progress(p), { done: 2, total: 4, current: 'three' });
});

test('what is left is shown back to the model, with the reason a step is stuck', async () => {
  // The common failure is a model that writes a plan and forgets a step it
  // wrote itself twelve calls earlier. A list it is shown again is a list it
  // finishes.
  const p = parse([
    { text: 'run the migration', state: 'done' },
    { text: 'deploy the function', state: 'running', note: 'waiting on the build' },
    { text: 'tell the team' },
  ]);

  const left = remaining(p);
  assert.ok(left.includes('2 steps left'), left);
  assert.ok(left.includes('deploy the function'), left);
  assert.ok(left.includes('waiting on the build'), 'the note is carried, not dropped');
  assert.ok(left.includes('tell the team'), left);
  assert.ok(!left.includes('run the migration'), 'a finished step is not still asked for');
});

test('a finished plan says so plainly', async () => {
  const p = parse([{ text: 'one', state: 'done' }, { text: 'two', state: 'done' }]);
  assert.equal(remaining(p), 'Every step is done.');
  assert.deepEqual(progress(p), { done: 2, total: 2, current: null });
});

test('a note is carried, and blank notes do not become empty parentheses', async () => {
  const p = parse([
    { text: 'one', note: '  found it in the ledger  ' },
    { text: 'two', note: '   ' },
  ]);
  assert.equal(p.steps[0]?.note, 'found it in the ledger');
  assert.equal(p.steps[1]?.note, undefined);
  assert.ok(!remaining(p).includes('()'), remaining(p));
});
