/**
 * The shape of every answer after work (owner, 2026-10-14): five points and
 * nothing else, the proof on the session page, and the turn's summary built
 * by joining points 2 and 5 word for word.
 *
 * It replaced a closing summary block under a free-form report, measured
 * wrong on the Funko answer: sixty lines of ids before the conclusion, the
 * conclusion said three times, no recommendation.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { answerShapeInstruction, doneEvidence, runAgentLoop, withIdentity } from './agent-loop.ts';
import { replyLanguageInstruction } from './reply-lang.ts';
import { ANSWER_POINTS, deriveTurnSummary, missesTodoPoint, pointsSummary } from './turn-summary.ts';
import { planDocHtml, sessionDocFingerprint, sessionDocParts } from './plan-doc.ts';
import { TOOLS } from './tools.ts';
import type { Record_ } from './state.ts';

const P = ANSWER_POINTS.sr;

test('Serbian: the five points, in order, and nothing before point 1', () => {
  const sr = answerShapeInstruction('sr');
  const order = [P.happened, P.problem, P.why, P.solve, P.propose].map((l) => sr.indexOf(`**${l}**`));
  assert.ok(order.every((i) => i >= 0), 'every label is named');
  assert.deepEqual([...order].sort((a, b) => a - b), order, 'in the order the owner gave');
  assert.match(sr, /Nothing comes before point 1/);
  assert.match(sr, /one to three plain sentences/);
  assert.match(sr, /its number and its bold label/, 'the points are numbered');
  assert.match(sr, /explain it in plain words in the same sentence/);
  assert.match(sr, /FEMININE first person/);
});

test('work that changed something: point 4 is what she changed, point 5 what comes next', () => {
  const sr = answerShapeInstruction('sr');
  const change = sr.slice(sr.indexOf('When the work changed something'));
  assert.ok(change.indexOf(`**${P.changed}**`) >= 0 && change.indexOf(`**${P.next}**`) > change.indexOf(`**${P.changed}**`));
});

test('the proof goes to the evidence argument; the chat keeps one line about it', () => {
  const sr = answerShapeInstruction('sr');
  assert.match(sr, /`evidence` argument/);
  assert.match(sr, /never in the chat/);
  assert.ok(sr.includes(`"${P.evidence}"`), 'the one line the chat keeps');
  assert.match(sr, /No tables, no code blocks, no ids, hashes, file paths, line numbers or commands/);
});

test('the old closing block is gone, and the worker writes no summary line of its own', () => {
  const sr = withIdentity('base', 'gpt', 'GPT', undefined, 'sr');
  const en = withIdentity('base', 'gpt', 'GPT', undefined, 'en');
  for (const old of ['U čemu je bio problem', 'Šta sam popravila', 'Šta sam uradila', 'Šta sad radi', 'What I fixed', 'closing summary', '"URAĐENO: "']) {
    assert.ok(!sr.includes(old) && !en.includes(old), `"${old}" is not asked for any more`);
  }
  assert.match(sr, /joining the text of points 2 and 5 word for word/);
});

test('every worker gets the shape, before the language line', () => {
  const sr = withIdentity('base', 'gpt', 'GPT', undefined, 'sr');
  assert.ok(sr.includes(answerShapeInstruction('sr')));
  assert.ok(sr.endsWith(replyLanguageInstruction('sr')), 'the language line stays the last word');
  assert.match(answerShapeInstruction(), /translate the labels/);
  assert.doesNotMatch(answerShapeInstruction('en'), /FEMININE|Šta se/);
});

test('done offers evidence, and only a non-blank string becomes the outcome field', () => {
  const done = TOOLS.find((t) => t.name === 'done')!;
  const props = (done.parameters as { properties: Record<string, unknown> }).properties;
  assert.ok('evidence' in props, 'done takes evidence');
  assert.deepEqual((done.parameters as { required: string[] }).required, ['report'], 'and it stays optional');
  assert.match(done.description, /shown ONLY on the session page/);
  assert.deepEqual(doneEvidence({ report: 'x', evidence: 'git status: 0 lines' }), { evidence: 'git status: 0 lines' });
  assert.deepEqual(doneEvidence({ report: 'x', evidence: '  ' }), {});
  assert.deepEqual(doneEvidence({ report: 'x', evidence: 3 }), {});
});

// ------------------------------------------------- two real answers, end to end

/** A question (the Funko investigation, 2026-10-14) answered in the new shape. */
const QUESTION = [
  `1. **${P.happened}** U projektu Funko svi iz tima vide 13 Nikolinih radnih slika iz editora, kao da su njihove.`,
  '',
  `2. **${P.problem}** Kanvas, zajednička radna površina projekta, svima prikazuje nedovršene fajlove jednog čoveka.`,
  '',
  `3. **${P.why}** Kad Nikola zatvori editor, istaknuto dugme je „zadrži na kanvasu", pa fajl ostaje; od 19. septembra kanvas prikazuje nedovršene fajlove svih članova, ne samo tvoje.`,
  '',
  `4. **${P.solve}** (a) Nedovršene fajlove vidi samo onaj ko ih je napravio, i ništa se ne briše. (b) Istaknuto dugme postane „odbaci", ali samo ubuduće.`,
  '',
  `5. **${P.propose}** Predlažem (a). Treba mi samo tvoje „a" ili „b".`,
  '',
  P.evidence,
].join('\n');
const QUESTION_EVIDENCE = 'PROD read-only: editor_documents project_id=f323a007…, 13 rows, is_saved=false.\nImageGenerator.tsx:3035, editor-document-persistence.ts:284';

/** Work that changed something, in the change variant. */
const CHANGE = [
  `1. **${P.happened}** Tražio si da Senka posle rada odgovara kratko i jasno.`,
  '',
  `2. **${P.problem}** Odgovori su bili dugi, tehnički i bez preporuke.`,
  '',
  `3. **${P.why}** Pravila su tražila ceo izveštaj sa dokazima, a sažetak tek na kraju.`,
  '',
  `4. **${P.changed}** Svaki odgovor je sada pet tačaka, a dokazi idu na stranicu sesije; testovi prolaze.`,
  '',
  `5. **${P.next}** Čeka spajanje u development i restart Senke.`,
  '',
  P.evidence,
].join('\n');

test('a question: the chat is the five points and the evidence line, the proof is on the page only', () => {
  const lines = QUESTION.split('\n').filter((l) => l.trim() !== '');
  assert.equal(lines.length, 6, 'five points and one line');
  assert.ok(lines[0]!.startsWith(`1. **${P.happened}**`), 'nothing before point 1');
  lines.slice(0, 5).forEach((l, i) => assert.ok(l.startsWith(`${i + 1}. **`), `point ${i + 1} is numbered`));
  // One to three sentences per point.
  for (const l of lines.slice(0, 5)) {
    const body = l.replace(/^\d\. \*\*[^*]+\*\*\s*/, '');
    const n = body.split(/(?<=[.!?…])\s+(?=["„“(\p{Lu}\d])/u).length;
    assert.ok(n >= 1 && n <= 3, `1-3 sentences: ${body}`);
  }
  assert.equal(lines[5], P.evidence);
  assert.doesNotMatch(QUESTION, /f323a007|\.tsx:|URAĐENO|U čemu je bio problem/, 'no ids, no paths, no old block in the chat');

  const at = '2026-10-14T20:00:00.000Z';
  const records = [
    { t: 'user', at, text: 'fanko', by: 'owner' },
    { t: 'outcome', at, provider: 'claude', status: 'done', report: QUESTION, evidence: QUESTION_EVIDENCE },
  ] as Record_[];
  const parts = sessionDocParts(records);
  assert.equal(parts.evidence, QUESTION_EVIDENCE);
  const html = planDocHtml({ sessionId: 's', title: 'Funko', planOnly: false, at, steps: [], lang: 'sr', report: parts.report!, evidence: parts.evidence! });
  assert.match(html, /<h2 class="evidence">Evidence<\/h2>/);
  assert.match(html, /f323a007/, 'the ids are on the page');
  assert.match(html, /\.report ol\{list-style:decimal/, 'the numbers of the five points are drawn (the plan list hides its own)');
  assert.ok(html.indexOf('Koji je problem') < html.indexOf('class="evidence"'), 'the answer first, the proof under it');
});

test('a later report without evidence does not keep an earlier report\'s proof', () => {
  const at = '2026-10-14T20:00:00.000Z';
  const parts = sessionDocParts([
    { t: 'user', at, text: 'a', by: 'owner' },
    { t: 'outcome', at, provider: 'claude', status: 'done', report: QUESTION, evidence: QUESTION_EVIDENCE },
    { t: 'user', at, text: 'b', by: 'owner' },
    { t: 'outcome', at, provider: 'claude', status: 'done', report: CHANGE },
  ] as Record_[]);
  assert.equal(parts.report, CHANGE);
  assert.equal(parts.evidence, null);
});

test('a page with no evidence keeps the fingerprint it had before evidence existed', () => {
  const base = { sessionId: 's', title: 'T', planOnly: false, steps: [], report: 'r' };
  assert.equal(sessionDocFingerprint(base), sessionDocFingerprint({ ...base, evidence: '' }));
  assert.notEqual(sessionDocFingerprint(base), sessionDocFingerprint({ ...base, evidence: 'proof' }));
});

test('URAĐENO is points 2 and 5, word for word -- for a question and for a change', () => {
  assert.equal(
    pointsSummary(QUESTION),
    'Kanvas, zajednička radna površina projekta, svima prikazuje nedovršene fajlove jednog čoveka. Predlažem (a). Treba mi samo tvoje „a" ili „b".',
  );
  assert.equal(pointsSummary(CHANGE), 'Odgovori su bili dugi, tehnički i bez preporuke. Čeka spajanje u development i restart Senke.');
  assert.deepEqual(deriveTurnSummary(QUESTION), { text: pointsSummary(QUESTION)!, source: 'points' });
  // The points win over an old-style marker line the worker might still write.
  assert.equal(deriveTurnSummary(`${CHANGE}\n\nURAĐENO: nešto drugo`)?.source, 'points');
});

test('points written on their own lines, numbered, still join; a missing point 5 falls back', () => {
  const numbered = `1. **${P.happened}**\nNešto.\n\n2. **${P.problem}**\nPrvi red.\nDrugi red.\n\n5. **${P.propose}**\nUradi \`a\`.`;
  assert.equal(pointsSummary(numbered), 'Prvi red. Drugi red. Uradi a.');
  assert.equal(pointsSummary(`**${P.problem}** Samo problem.`), null);
  // The evidence line may be a link to the page; it still ends point 5.
  assert.equal(pointsSummary(CHANGE.replace(P.evidence, `[${P.evidence}](/p/x)`)), pointsSummary(CHANGE));
  assert.equal(deriveTurnSummary('URAĐENO: stari oblik.')?.source, 'marker', 'old answers read as before');
});

test('text to look at goes on a published page, whose button is offered every time (owner, 2026-11-29)', () => {
  const instruction = answerShapeInstruction('sr');
  assert.match(instruction, /variants, scenarios, proposals, a draft, a preview\) goes on a page you publish with `publish_page`/);
  assert.match(instruction, /\[its title\]\(its link\)/);
  assert.doesNotMatch(instruction, /is only for text, tables, plans and downloads/);
});

test('the answer instruction shows images and videos as media cards, never only as a link', () => {
  const instruction = answerShapeInstruction('sr');
  assert.match(instruction, /media cards with thumbnails/);
  assert.match(instruction, /never hand them over only as a link/);
  assert.match(instruction, /Do not repeat a web address in the chat/);
});

// ------------------------------------------------- point 6 (owner, 2026-12-18)

const WITH_TODO = CHANGE.replace(P.evidence, `6. **${P.todo}** Cena klipa zna da izostane, na listi je pod brojem 572.

${P.evidence}`);

test('point 6 is asked for, and stays out of the summary', () => {
  const sr = answerShapeInstruction('sr');
  assert.ok(sr.includes(`Point 6 is always "**${P.todo}**"`));
  assert.ok(missesTodoPoint(CHANGE) && missesTodoPoint(QUESTION));
  assert.equal(missesTodoPoint(WITH_TODO), false);
  assert.equal(missesTodoPoint('Zdravo, tu sam.'), false, 'a greeting owes no point 6');
  assert.equal(pointsSummary(WITH_TODO), pointsSummary(CHANGE));
});

for (const ending of ['done', 'prose'] as const) {
  test(`an answer without point 6 is sent back once, then taken (${ending})`, async () => {
    const run = async (answers: string[], todo: boolean) => {
      let n = 0;
      const out = await runAgentLoop({
        system: 's',
        task: 'q',
        replyLang: 'sr',
        ctx: { workDir: await mkdtemp(join(tmpdir(), 'senka-todo-point-')), scope: [] },
        provider: {
          id: 'gpt',
          capabilities: [],
          async send() {
            const text = answers[Math.min(n++, answers.length - 1)]!;
            return ending === 'prose' ? { text, toolCalls: [], stop: 'end' as const } : { text: '', toolCalls: [{ id: `c${n}`, name: 'done', input: { report: text } }], stop: 'tools' as const };
          },
        },
        ...(todo ? { todo: async () => ({ ok: true as const, text: '' }) } : {}),
      });
      return { n, report: out.report, status: out.status };
    };
    assert.deepEqual(await run([CHANGE, WITH_TODO], true), { n: 2, report: WITH_TODO, status: 'done' });
    assert.equal((await run([CHANGE], true)).n, 2, 'never spun');
    assert.equal((await run([WITH_TODO], true)).n, 1);
    assert.equal((await run([CHANGE], false)).n, 1, 'no list to write to, nothing to send back');
  });
}
