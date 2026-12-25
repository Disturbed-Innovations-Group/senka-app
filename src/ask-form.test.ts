/**
 * The question window (owner, 2026-10-30): every question Senka asks -- through
 * ask_owner with `questions`, an old ask_owner card, or a model that asked in
 * prose -- becomes the same form. askForm() and answerText() are lifted out of
 * web/app.js and RUN; a copy here would stay green through the next edit.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { runAgentLoop } from './agent-loop.ts';
import { judgeQuestion, ASK_CARD_MARK } from './owner-tools.ts';
import { awaitsOwner } from './session-state.ts';
import { noActionMarks } from './plan-doc.ts';
import type { Provider, Turn, Message } from './providers.ts';

function lift(src: string, name: string): string {
  const head = src.indexOf(`\nfunction ${name}(`);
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

interface Q { id: string; text: string; options: string[]; multiSelect: boolean; allowOther: boolean }
interface Form { questions: Q[]; note?: string }
interface Fns {
  askForm(report: string): Form | null;
  answerText(form: Form, answers: Record<string, { chosen?: string[]; other?: string }>): string;
}

async function fns(): Promise<Fns> {
  const src = await readFile(join(process.cwd(), 'web', 'app.js'), 'utf8');
  // eslint-disable-next-line no-new-func -- the point is to RUN the shipped code
  return new Function(`${lift(src, 'askForm')}\n${lift(src, 'answerText')}\nreturn { askForm, answerText };`)() as Fns;
}

test('ask_owner with questions: the panel reads exactly the questions the model gave', async () => {
  const { askForm } = await fns();
  const v = judgeQuestion(
    {
      problem: 'Two ways to show it.',
      question: 'Which layout, and which extras',
      kind: 'production',
      questions: [
        { text: 'Which layout?', options: ['Modal', 'Side panel'] },
        { text: 'Which extras? <b>-->', options: ['Sound', 'Badge', 'Push'], multiSelect: true },
        { text: 'Anything else?', allowOther: true },
        { text: '' },
      ],
    },
    null,
  );
  assert.equal(v.deliver, true);
  if (!v.deliver) return;
  assert.ok(v.text.startsWith(ASK_CARD_MARK), 'still the question card');
  assert.match(v.text, /\?$/, 'still ends on the question, so the rail reads it as waiting');
  // The form survives a "-->" inside a question (the round trip below proves it).
  const f = askForm(v.text);
  assert.deepEqual(f, {
    questions: [
      { id: 'q1', text: 'Which layout?', options: ['Modal', 'Side panel'], multiSelect: false, allowOther: true },
      { id: 'q2', text: 'Which extras? <b>-->', options: ['Sound', 'Badge', 'Push'], multiSelect: true, allowOther: true },
      { id: 'q3', text: 'Anything else?', options: [], multiSelect: false, allowOther: true },
    ],
  });
});

test('an old ask_owner card (options only) and a question in prose become the same form', async () => {
  const { askForm } = await fns();
  const card = judgeQuestion({ problem: 'p', question: 'Da li brišem kolonu sada', kind: 'delete-data', options: ['Obriši sada', 'Ostavi'] }, null);
  assert.equal(card.deliver, true);
  if (!card.deliver) return;
  assert.deepEqual(askForm(card.text)?.questions[0], {
    id: 'q1', text: 'Da li brišem kolonu sada?', options: ['Obriši sada', 'Ostavi'], multiSelect: false, allowOther: true,
  });

  // A model with no tool call asked in words -- the same window.
  const said = 'Found two fixes.\n\nWhich one should I take?\n1. Patch the parser\n2) Rewrite the reader\n\nAnd where?\n- development\n- a branch';
  assert.deepEqual(askForm(said)?.questions.map((q) => [q.text, q.options]), [
    ['Which one should I take?', ['Patch the parser', 'Rewrite the reader']],
    ['And where?', ['development', 'a branch']],
  ]);
});

test('the five-point report is not a question form, even when it ends on a question', async () => {
  const { askForm } = await fns();
  const report = '1. **Šta se desilo:** x.\n\n2. **Koji je problem:** y.\n\n5. **Šta predlažem dalje:** z. Da li da nastavim?';
  assert.equal(askForm(report), null);
  assert.equal(askForm('Gotovo, sve radi.'), null);
  assert.equal(askForm('Which one?\n1. only one option'), null, 'one item is not a choice');
});

test('a question about publishing carries the Ship it note into the window, where the owner answers (TODO -709)', async () => {
  const { askForm } = await fns();
  const card = judgeQuestion({ problem: 'Spojeno u development.', question: 'Da li da objavim ovu izmenu na produkciju', kind: 'production', options: ['da', 'ne'] }, null);
  assert.equal(card.deliver, true);
  if (!card.deliver) return;
  const f = askForm(card.text)!;
  assert.deepEqual(f.questions[0]?.options, ['da', 'ne']);
  assert.match(f.note ?? '', /publishes nothing.*only by your Ship it/);
  const plain = judgeQuestion({ problem: 'p', question: 'Which layout', kind: 'production', options: ['A', 'B'] }, null);
  assert.ok(plain.deliver && askForm(plain.text)!.note === undefined, 'no note on a question that is not about publishing');
});

test('a plan saved with its questions as numbered text opens the window in its own session', async () => {
  // The Reality Aware plan of 2026-10-31, as stored: no form, only a section.
  const { askForm, answerText } = await fns();
  const plan =
    'Plan je ispod.\n\n# Plan\n\n1. Faza jedan.\n2. Faza dva.\n\n## Pitanja za tebe\n' +
    '1. **Naziv:** Ostajemo na „Reality Aware” ili biramo drugo ime (npr. „Live Direct”)?\n' +
    '2. **Zvuk:** da li se glas iz snimka šalje modelu?\n3. Napomena bez pitanja.';
  const f = askForm(plan)!;
  assert.deepEqual(f.questions.map((q) => [q.text, q.options, q.allowOther]), [
    ['Naziv: Ostajemo na „Reality Aware” ili biramo drugo ime (npr. „Live Direct”)?', [], true],
    ['Zvuk: da li se glas iz snimka šalje modelu?', [], true],
  ]);
  assert.match(answerText(f, { q1: { other: 'Reality Aware' }, q2: { other: 'da' } }), /Answer: Reality Aware/);
  // A numbered list that asks nothing, or questions under no such heading, is not a form.
  assert.equal(askForm('## Pitanja\n1. Sve je jasno.'), null);
  assert.equal(askForm('## Faze\n1. Da li radi?'), null);
});

test('answers go back as words a model reads, and never half-answered', async () => {
  const { askForm, answerText } = await fns();
  const f = askForm('Which?\n1. A\n2. B\n\nExtras?\n1. X\n2. Y')!;
  assert.equal(answerText(f, { q1: { chosen: ['B'] } }), '', 'the second question is still open');
  assert.equal(
    answerText(f, { q1: { chosen: ['B'], other: 'but blue' }, q2: { chosen: ['X', 'Y', 'not an option'] } }),
    'My answers to your questions:\n\n1. Which?\n   Answer: B; Other: but blue\n\n2. Extras?\n   Answer: X; Y',
  );
});

test('a plan that ends with questions (done + questions) opens the same window and waits on the owner', async () => {
  // Measured 2026-10-31: a plan's six questions were numbered text only, so no window opened.
  const provider: Provider = {
    id: 'scripted',
    capabilities: ['shell', 'write'],
    async send(): Promise<Turn> {
      return {
        text: '',
        toolCalls: [{ id: 'd1', name: 'done', input: { report: 'Plan je ispod.', plan: '# Plan', questions: [{ text: 'Naziv?', options: ['Reality Aware', 'Live Direct'] }] } }],
        stop: 'tools',
      };
    },
  };
  const out = await runAgentLoop({ provider, ctx: { workDir: tmpdir(), scope: [] }, system: 's', task: 'x' });
  assert.ok(out.report.startsWith('Plan je ispod.'), 'the words come first, the form after them');
  const { askForm } = await fns();
  assert.deepEqual(askForm(out.report)?.questions[0]?.options, ['Reality Aware', 'Live Direct']);
  assert.equal(awaitsOwner(out.report), true);
  assert.equal(noActionMarks(out.report).trim(), 'Plan je ispod.', 'the pages show only the words');
});

test('the run STOPS on the question and the answer arrives as the next message', async () => {
  // The pause, measured: after ask_owner the model is never called again in
  // that run; the next run starts from the owner's answer.
  const seen: Message[][] = [];
  const turns: Turn[] = [
    { text: '', toolCalls: [{ id: 'q1', name: 'ask_owner', input: { problem: 'p', question: 'Which?', kind: 'production', questions: [{ text: 'Which?', options: ['A', 'B'] }] } }], stop: 'tools' },
    { text: 'SHOULD NEVER RUN', toolCalls: [], stop: 'end' },
  ];
  let i = 0;
  const provider: Provider = {
    id: 'scripted',
    capabilities: ['shell', 'write'],
    async send(messages): Promise<Turn> {
      seen.push([...messages]);
      return turns[Math.min(i++, turns.length - 1)]!;
    },
  };
  const out = await runAgentLoop({ provider, ctx: { workDir: tmpdir(), scope: [] }, system: 's', task: 'x', askOwner: true });
  assert.equal(out.asked, true);
  assert.equal(seen.length, 1, 'the model was not called again before the owner answered');
  const { askForm } = await fns();
  assert.deepEqual(askForm(out.report)?.questions[0]?.options, ['A', 'B']);
});
