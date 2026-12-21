/**
 * The reviewer's last "no", in five sentences above the three buttons
 * (reject-brief.ts, owner 2026-10-18): read strictly, Serbian in Latin
 * script, never invented, and a plain fallback when no model answers. The
 * page half is run from web/app.js itself.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

import { askBrief, briefPrompt, briefText, fallbackBrief, firstItem, itemCount, readBrief, BRIEF_LINE_MAX, type RejectInput } from './reject-brief.ts';
import type { Provider, Turn } from './providers.ts';
import { attemptsText } from './render-attempts.ts';

const input: RejectInput = {
  task: 'Kad recenzent odbije rad, hoću kratak izveštaj od četiri-pet rečenica.',
  report: '1. **Šta se desilo:** dodala sam rezime.\n2. **Koji je problem:** kartica nije imala rezime.',
  items: 'VERDICT: FIX\n1. web/app.js: rezime se ne prikazuje posle ponovnog otvaranja sesije.\n2. Nema testa za ćirilicu.',
  kind: 'review',
  rounds: 2,
};

const five = [
  'DONE: Radnik je dodao rezime na karticu odbijanja.',
  'PROBLEM: Rezime nestaje kad se sesija ponovo otvori.',
  'WHY: Recenzent traži da se rezime vidi i posle ponovnog otvaranja.',
  'PROPOSAL: Predlažem da se uradi samo ono što recenzent traži.',
  'QUESTION: Da li da popravim prikaz ili prihvatate rad kakav jeste?',
].join('\n');

test('five labelled lines are a brief; anything else is not', () => {
  const r = readBrief(five, 'sr');
  assert.equal(r.ok, true);
  if (r.ok) assert.equal(r.problem, 'Rezime nestaje kad se sesija ponovo otvori.');
  assert.equal(readBrief('**DONE:** a\nPROBLEM: b\nWHY: c\nPROPOSAL: d\nQUESTION: e?', 'sr').ok, true, 'emphasis on a label is tolerated');
  assert.equal(readBrief(five.replace(/^WHY:.*$/m, ''), 'sr').ok, false, 'a missing line is no brief');
  assert.equal(readBrief(`${five}\nPROBLEM: drugi`, 'sr').ok, false, 'two PROBLEM lines are none');
  assert.equal(readBrief(five.replace('QUESTION: Da li da popravim prikaz ili prihvatate rad kakav jeste?', 'QUESTION: <sentence>'), 'sr').ok, false, 'the template is no line');
  const wall = five.replace(/^PROBLEM:.*$/m, `PROBLEM: ${'reč '.repeat(80)}`);
  const w = readBrief(wall, 'sr');
  assert.equal(w.ok, false, 'a wall of text is refused, not cut');
  if (!w.ok) assert.match(w.why, new RegExp(`max ${BRIEF_LINE_MAX}`));
});

test('a Cyrillic answer is turned into latinica for the owner, never kept', () => {
  const r = readBrief(five.replace('PROBLEM: Rezime nestaje kad se sesija ponovo otvori.', 'PROBLEM: Резиме нестаје кад се сесија поново отвори.'), 'sr');
  assert.equal(r.ok, true);
  if (r.ok) assert.equal(r.problem, 'Rezime nestaje kad se sesija ponovo otvori.');
});

test('the prompt carries the real material and forbids inventing a reason', () => {
  const p = briefPrompt(input, 'sr');
  assert.match(p, /rezime se ne prikazuje posle ponovnog otvaranja sesije/);
  assert.match(p, /četiri-pet rečenica/);
  assert.match(p, /dodala sam rezime/);
  assert.match(p, /no concrete reason was given -- never invent one/);
  assert.match(p, /use only what is written above/);
  assert.match(p, /Serbian latinica/);
  assert.match(p, /CORE/);
});

test('the fallback is built from the reviewer\'s own first item', () => {
  assert.equal(firstItem(input.items), 'web/app.js: rezime se ne prikazuje posle ponovnog otvaranja sesije.');
  assert.equal(itemCount(input.items), 2);
  const b = fallbackBrief(input, 'sr');
  assert.equal(b.source, 'fallback');
  assert.equal(b.problem, 'Glavna primedba: web/app.js: rezime se ne prikazuje posle ponovnog otvaranja sesije.');
  assert.match(b.why, /2 izmene/);
  assert.match(b.question, /prihvatamo rad/);
  const sentences = briefText(b).split('\n');
  assert.equal(sentences.length, 5, 'five sentences, no more');
  assert.ok(sentences.every((s) => s.length <= BRIEF_LINE_MAX + 40));
  assert.equal(fallbackBrief({ ...input, items: '' }, 'sr').problem, 'Recenzent nije naveo konkretan problem.', 'no item, no invented one');
  const long = fallbackBrief({ ...input, items: `1. ${'veoma dugačka primedba '.repeat(30)}` }, 'sr');
  assert.ok(long.problem.length < 240, 'a long item is cut to one sentence');
});

const vendor = (id: string, reply: string | Error): { provider: Provider; calls: { n: number } } => {
  const calls = { n: 0 };
  return {
    calls,
    provider: {
      id,
      capabilities: [],
      async send(): Promise<Turn> {
        calls.n++;
        if (reply instanceof Error) throw reply;
        return { text: reply, toolCalls: [], stop: 'end', model: `${id}-m` };
      },
    },
  };
};

test('askBrief: the first vendor that answers in the format wins; a broken one yields; none gives the fallback', async () => {
  const down = vendor('gpt', new Error('HTTP 503'));
  const prose = vendor('gemini', 'Recenzent je odbio jer nema testa.');
  const good = vendor('kimi', five);
  const a = await askBrief([down, good].map((v) => ({ provider: v.provider, tuning: { model: v.provider.id } })), input, { lang: 'sr' });
  assert.equal(a.brief.source, 'model');
  assert.equal(a.brief.by, 'kimi/kimi-m');
  assert.match(a.tried, /gpt: HTTP 503/);
  const b = await askBrief([prose, down, good].map((v) => ({ provider: v.provider, tuning: { model: v.provider.id } })), input, { lang: 'sr' });
  assert.equal(b.brief.source, 'fallback', 'two vendors at most: the buttons do not wait for a third');
  assert.match(b.tried, /gemini: 0 DONE lines/);
  assert.equal(good.calls.n, 1, 'the third vendor was not asked');

  const none = await askBrief([], input, { lang: 'sr' });
  assert.equal(none.brief.source, 'fallback');
  const off = await askBrief([{ provider: good.provider, tuning: { model: 'k' } }], input, { lang: 'sr', env: { SENKA_REJECT_BRIEF: '0' } });
  assert.equal(off.brief.source, 'fallback');
  assert.equal(good.calls.n, 1, 'switched off, nobody is asked');


  const slow: Provider = { id: 'slow', capabilities: [], send: () => new Promise<Turn>(() => {}) };
  const late = await askBrief([{ provider: slow, tuning: { model: 's' } }], input, { lang: 'sr', timeoutMs: 50 });
  assert.equal(late.brief.source, 'fallback');
  assert.match(late.tried, /no answer within 50 ms/);
});

test('the page draws the brief as five points above the details and the three buttons', async () => {
  const source = (await readFile(new URL('../web/app.js', import.meta.url), 'utf8')).replace(/\r\n/g, '\n');
  const fn = (name: string): string => {
    const start = source.indexOf(`  function ${name}(`);
    assert.notEqual(start, -1, `${name} exists`);
    const end = source.indexOf('\n  }', start);
    return source.slice(start, end + '\n  }'.length);
  };
  const words = /const FAILURE_WORDS = \{[\s\S]*?\n {2}\};/.exec(source)?.[0];
  assert.ok(words !== undefined);
  const goesOnLine = /const REJECTED_GOES_ON = [^\n]*/.exec(source)?.[0];
  assert.ok(goesOnLine !== undefined);
  const raw = `The supervisor still does not accept this after 2 fix rounds. What it wants:\n${input.items}`;
  const brief = { ...fallbackBrief(input, 'sr'), problem: 'Rezime nestaje kad se sesija ponovo otvori.' };
  const target = { name: 'soba', kind: 'image' as const, must: [], removes: false, ownModel: false, round: 1, attempts: [{ n: 1, at: '2026-12-20', round: 1, status: 'made' as const, change: 'x', estimate: 21, wrong: [] }] };
  const standing = { sr: attemptsText([target], true), en: attemptsText([target], false) };
  const out = vm.runInNewContext(
    `const ASK_MARK = '[question]';
    const state = { autoMerge: false, lang: 'sr' };
    ${goesOnLine}
    ${words}
    ${fn('lang')}
    ${fn('tr')}
    ${fn('rejectionGoesOn')}
    ${fn('failureView')}
    ${fn('rejectBriefText')}
    const r = {
      withBrief: failureView('supervisor · rejected', raw, 'rejected', brief),
      old: failureView('supervisor · rejected', raw, 'rejected', undefined),
      broken: failureView('supervisor · rejected', raw, 'rejected', { done: 'x' }),
      failed: failureView('gpt · failed', 'boom', 'failed', brief),
    };
    r.made = failureView('gpt · failed', made.sr, 'failed', undefined);
    r.madeEn = failureView('gpt · failed', made.en, 'failed', undefined);
    state.autoMerge = true;
    r.goesOn = failureView('supervisor · rejected', raw, 'rejected', brief);
    state.lang = 'en';
    r.goesOnEn = failureView('supervisor · rejected', raw, 'rejected', brief);
    state.autoMerge = false;
    r.failedEn = failureView('gpt · failed', 'boom', 'failed', brief);
    r`,
    { raw, brief, made: { sr: `boom\n\n${standing.sr}`, en: `boom\n\n${standing.en}` } },
  ) as Record<string, { label: string; report: string; detail: string }>;
  const w = out['withBrief']!;
  assert.equal(w.label, '✕ Nije uspelo · supervisor');
  assert.match(w.report, /^1\. \*\*Šta je urađeno:\*\* Radnik je završio posao/);
  assert.match(w.report, /\n\n2\. \*\*Koji je problem:\*\* Rezime nestaje kad se sesija ponovo otvori\./);
  assert.match(w.report, /\n\n3\. \*\*Zašto je odbijeno:\*\* /);
  assert.match(w.report, /\n\n4\. \*\*Predlog:\*\* /);
  assert.match(w.report, /\n\n5\. \*\*Kako nastavljamo:\*\* Da li prihvatamo rad/);
  assert.equal(w.detail, raw, 'the reviewer\'s whole answer stays folded under "Prikaži detalje"');
  assert.equal(out['old']!.report, 'Recenzent je odbio rad. Ispod su tri načina da nastavite.', 'an older record draws as before');
  assert.equal(out['broken']!.report, 'Recenzent je odbio rad. Ispod su tri načina da nastavite.', 'a brief missing a line is not drawn half');
  assert.equal(out['failed']!.report, 'Model nije uspeo da završi zadatak. Fix ispod šalje isti zadatak iznova.', 'only a rejection takes a brief');

  // To-do 664: what was made before the stop is read at once; only the technical words stay folded.
  assert.equal(out['made']!.report, `Model nije uspeo da završi zadatak. Fix ispod šalje isti zadatak iznova.\n\n${standing.sr}`);
  assert.equal(out['made']!.detail, 'boom');
  assert.ok(out['madeEn']!.report.endsWith(standing.en), 'in English too');
  assert.equal(out['madeEn']!.detail, 'boom');

  // Owner 2026-10-23: with auto-merge on, a rejection is one sentence, the review folded, no decision asked.
  const g = out['goesOn']!;
  assert.equal(g.label, 'Supervizor nije prihvatio · supervisor');
  assert.match(g.report, /^Supervizor nije prihvatio rad, a rad ipak ide u development/);
  assert.equal(g.detail, raw);
  // Settings -> Profile "English": the panel's own words follow it.
  assert.equal(out['goesOnEn']!.label, 'Supervisor did not accept · supervisor');
  assert.match(out['goesOnEn']!.report, /^The supervisor did not accept the work/);
  assert.equal(out['failedEn']!.label, '✕ Failed · gpt');
  assert.equal(out['failedEn']!.report, 'The model could not finish the task. Fix below sends the same task again.');
  assert.match(source, /r\.status === 'rejected' && r === lastOutcome && !rejectionGoesOn\(\)\) box\.append\(rejectedActions/);
  assert.match(source, /if \(!rejectionGoesOn\(\)\) el\.append\(rejectedActions\(e\.report\)\)/);

  // The three buttons are untouched and still read the RAW report.
  assert.match(source, /rejectedActions\(r\.report\)/);
  assert.match(source, /rejectedActions\(e\.report\)/);
  for (const label of ['Accept as it is', 'Do what it asks', 'Implement it']) assert.ok(source.includes(`button('${label}'`), label);
  assert.match(source, /failureView\([^\n]*, r\.status, r\.brief\)/, 'the replay passes the brief');
  assert.match(source, /failureView\([^\n]*, e\.status, e\.brief\)/, 'and so does the live answer');
});
