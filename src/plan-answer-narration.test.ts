/**
 * Independent verification by gpt: a short plan must not pull earlier
 * diagnostic narration back into the final answer. The existing plan tests
 * check that report and plan are joined, but not what drawAnswer does next.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

test('a short requested plan stays the final answer without earlier diagnostic narration', async () => {
  const source = (await readFile(new URL('../web/app.js', import.meta.url), 'utf8')).replace(/\r\n/g, '\n');
  // Execute the actual browser functions, with only their UI surroundings
  // replaced. A source match for withPlan alone misses the later prose merge.
  const functionSource = (name: string): string => {
    const start = source.indexOf(`  function ${name}(`);
    assert.notEqual(start, -1, `${name} exists`);
    const end = source.indexOf('\n  }', start);
    assert.ok(end > start, `${name} has its closing brace`);
    return source.slice(start, end + '\n  }'.length);
  };

  const report = 'Evo plana; dostupan je i na stranici Plan.';
  const plan = 'Cilj: lakše čitanje.\n\n1. Izdvojiti plan na posebnu stranicu.\n2. Prikazati ceo plan u razgovoru.';
  const narration = [
    'Proveravam zašto je plan teško pronaći u postojećoj sesiji.',
    'Trenutno se objašnjenje problema i predlog rada prikazuju zajedno, pa korisnik mora da traži ono što je zapravo zatražio.',
    'Pregledaću tok prikaza i način na koji se završni odgovor sastavlja pre nego što pripremim plan.',
  ].join(' ');
  const expected = `${report}\n\n${plan}`;
  assert.ok(expected.length < 200 && narration.length > expected.length, 'a brief complete plan follows longer work narration');

  const rendered = vm.runInNewContext(`
    const prose = { remove() {} };
    const proseText = new Map([[prose, narration]]);
    let lastProse = prose;
    const systemTurn = null;
    const ASK_MARK = '[question]';
    const log = {};
    const FIXABLE = new Set();
    const taskCard = () => null;
    const addRedoButton = () => {};
    let answer;
    const turn = (kind, label, text, status) => {
      answer = { kind, label, text, status };
      return answer;
    };
    const failureView = (label, report) => ({ label, report });
    const openStepsLabel = () => '';
    const appendFailureDetail = () => {};
    const appendOpenSteps = () => {};
    const appendApps = () => {};
    const appendMedia = () => {};
    const appendSessionPages = () => {};
    const answerCompass = () => {};
    const paintChip = () => {};
    const takeEarly = () => null;
    const drawCheck = () => {};
    ${functionSource('withPlan')}
    ${functionSource('drawAnswer')}
    ${functionSource('isProductionOutcome')}
    ${functionSource('renderOutcome')}
    renderOutcome({ provider: 'gpt', status: 'done', report, plan });
    answer;
  `, { report, plan, narration }, { timeout: 1000 }) as { text: string };

  assert.equal(rendered.text, expected, 'the final plan answer must not inherit the earlier diagnosis through the short-answer prose fallback');
});
