/**
 * Selecting skills and memories when the request is spelled without
 * diacritics.
 *
 * The owner dictates in Serbian. Speech-to-text returns "resenja" as often as
 * "rešenja", and a phone keyboard gives whichever layout is loaded, so the
 * same sentence reaches the daemon spelled two ways.
 *
 * Measured 2026-09-20 against the real skill set: `daj mi dva rešenja` fired
 * `consensus` and `daj mi dva resenja` fired nothing; `drugo mišljenje` fired
 * it and `drugo misljenje` did not. The failure is invisible -- there is
 * nothing to see except an answer that did not follow the workflow the person
 * expected, which reads as the model ignoring them rather than as a letter
 * that did not match.
 *
 * Unlike knowledge.test.ts next door, these run on synthetic docs and never
 * skip: the behaviour is a property of the matcher, and a test that skips on
 * another machine is a test that quietly stops guarding anything.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fold, parseFrontmatter, selectSkills, selectMemories, type Doc } from './knowledge.ts';

const doc = (name: string, description: string): Doc => ({
  name,
  description,
  body: `# ${name}\n\nbody`,
  path: `/fake/${name}/SKILL.md`,
  bytes: 64,
});

const SKILLS: readonly Doc[] = [
  doc(
    'consensus',
    'Second opinion. Use when the user says "drugo mišljenje", "daj mi dva rešenja" or "uporedi pristupe".',
  ),
  doc('crta', 'Publish what the owner checked. Use when the user says "ship it".'),
  doc('preview', 'Bring up the preview server. Use when the user says "digni preview" or "osveži preview".'),
  // A name whose diacritic is a DIGRAPH when folded: `đ` becomes `d`, so
  // "naruđba" folds to "narudba" -- one letter shorter than the original.
  //
  // `šišanje` was the first choice and proved nothing: the matcher replaces
  // every non-ASCII character with `.` when building its regex, and `.i.anje`
  // happily matches `sisanje` whether the name was folded or not. Measured by
  // mutation -- removing the name fold left that test green.
  doc('naruđba', 'A skill whose NAME carries a diacritic, to prove the name side is folded too.'),
];

test('the fold strips every Serbian diacritic, not most of them', () => {
  // A fold that handles four letters out of five is one that fails on exactly
  // the word nobody tested. `đ` in particular is not a decomposable form of
  // `d`, so a table is needed rather than a normalise call.
  assert.equal(fold('ČĆŽŠĐ čćžšđ'), 'cczsd cczsd');
  assert.equal(fold('Rešenja'), 'resenja');
  assert.equal(fold('MIŠLJENJE'), 'misljenje');
  assert.equal(fold('Đorđe'), 'dorde');
  // Plain text is untouched apart from case.
  assert.equal(fold('Ship It'), 'ship it');
});

test('a trigger written with diacritics fires on a request typed without them', () => {
  for (const request of ['daj mi dva rešenja', 'daj mi dva resenja', 'drugo mišljenje', 'drugo misljenje']) {
    const picked = selectSkills(SKILLS, request);
    assert.equal(picked[0]?.name, 'consensus', `"${request}" reached the skill`);
  }
});

test('a request WITH diacritics still fires a trigger written without them', () => {
  // The fold has to run on both sides. Folding only the request would swap
  // which spelling is broken rather than fix anything.
  const skills = [doc('osvezi', 'Use when the user says "osvezi preview".')];
  assert.equal(selectSkills(skills, 'osveži preview')[0]?.name, 'osvezi');
});

test('a skill whose NAME carries a diacritic is reached without one', () => {
  // This pins the BEHAVIOUR, and it is honest about not isolating the name
  // fold. Four attempts to make it fail with that fold removed all stayed
  // green, every time for the same reason: the bare-name branch builds its
  // regex by replacing each non-ASCII character with `.`, and a slash is a
  // non-word character, so `\bnaru.ba\b` matches inside `/narudba` as well.
  // The wildcard covers the diacritic whether the name was folded or not.
  //
  // Labelled rather than deleted or dressed up as a guard it is not: it still
  // stops someone removing BOTH mechanisms at once, and an unproven test
  // presented as proven is worse than a weak one that says so.
  assert.equal(selectSkills(SKILLS, '/narudba')[0]?.name, 'naruđba', 'a slash command without diacritics');
  assert.equal(selectSkills(SKILLS, 'napravi narudba danas')[0]?.name, 'naruđba', 'a bare mention without diacritics');
});

test('an unrelated request still loads nothing', () => {
  // The fold widens what matches, so the thing to check is that it did not
  // widen it to everything -- a matcher that fires on every request is the
  // same as no matcher, and it would quietly fill the context budget.
  assert.deepEqual(selectSkills(SKILLS, 'popravi bug u ImageEditorOverlay'), []);
  assert.deepEqual(selectSkills(SKILLS, 'napiši mi test za pending slot'), []);
});

test('an explicit slash command still outranks a phrase match', () => {
  // Folding must not flatten the scores. The owner typing /crta means that
  // skill, whatever else the sentence mentions.
  const picked = selectSkills(SKILLS, '/crta a onda digni preview');
  assert.equal(picked[0]?.name, 'crta', 'the slash command is first');
});

test('memories are found whichever way the request is spelled', () => {
  const memories: readonly Doc[] = [
    doc('greska-u-ledgeru', 'Greška u ledgeru: refund se ne upisuje kad naplata padne pre upisa.'),
    doc('preview-zastareva', 'Preview worktree je u detached HEAD-u i ne pomera se sam.'),
  ];

  for (const request of ['gde je bila greška u ledgeru', 'gde je bila greska u ledgeru']) {
    const picked = selectMemories(memories, request);
    assert.equal(picked[0]?.name, 'greska-u-ledgeru', `"${request}" found the memory`);
  }
});

test('a memory written WITH diacritics is found by a request without them, and back', () => {
  const memories = [doc('zastareli-preview', 'Preview server zastareva jer je u detached HEAD-u.')];
  assert.equal(selectMemories(memories, 'zašto preview zastareva').length, 1);
  assert.equal(selectMemories(memories, 'zasto preview zastareva').length, 1);
});

test('a YAML block scalar description is read, not reported as "|"', () => {
  // Measured 2026-09-20 on the real skills directory: `description: |` with
  // the text indented underneath came back as the single character "|". The
  // command list showed "| Lazyweb is..." -- and far worse, the skill could
  // never be selected by a trigger phrase, because there was nothing to match
  // against. A skill that silently cannot fire looks identical to one nobody
  // asked for.
  const { description } = parseFrontmatter(
    '---\nname: lazyweb\ndescription: |\n  Design evidence for agents. Use it before you design.\n  Say "lazyweb" to reach it.\n---\n\nBody.',
  );

  assert.ok(!description.startsWith('|'), `the indicator is gone: ${description}`);
  assert.match(description, /Design evidence for agents/);
  assert.match(description, /Say "lazyweb" to reach it/, 'and every continuation line is kept');

  // `>` and the chomping indicators are the same shape.
  for (const marker of ['>', '|-', '|+', '>-']) {
    const d = parseFrontmatter(`---\nname: x\ndescription: ${marker}\n  Real text here.\n---\n\nBody.`).description;
    assert.equal(d, 'Real text here.', `handled "${marker}"`);
  }
});

test('a description that legitimately starts with a pipe is not mistaken for a scalar', () => {
  // `|` alone is an indicator; `| something` is text. Stripping both would
  // lose the first word of a description someone wrote deliberately.
  const { description } = parseFrontmatter(
    '---\nname: x\ndescription: | a table row | of sorts\n---\n\nBody.',
  );
  assert.equal(description, '| a table row | of sorts');
});

test('short words still do not select memories', () => {
  // The word filter runs after the fold now. If the fold had lengthened or
  // shortened anything, this threshold would have moved silently.
  const memories = [doc('x', 'ovo je neki opis sa duzim recima')];
  assert.deepEqual(selectMemories(memories, 'a je li to'), []);
});
