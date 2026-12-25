/**
 * The compass's "what this turn did" line (owner, 2026-10-02: "šta si
 * odgovorio? daj mi sažeto u dve rečenice").
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { deriveTurnSummary } from './turn-summary.ts';

test('the worker\'s URAĐENO line is the summary, whatever comes before it', () => {
  const report = [
    'ROUTE: routine -> Sonnet',
    'Pogledao sam fajl i našao grešku.',
    '',
    'URAĐENO: Popravio sam brojač u `scorecard.ts`. Testovi prolaze.',
  ].join('\n');
  assert.deepEqual(deriveTurnSummary(report), { text: 'Popravio sam brojač u scorecard.ts. Testovi prolaze.', source: 'marker' });
});

test('the marker is found in the turn\'s prose when the report handed over through done has none', () => {
  // The shape of a real Claude turn, 2026-10-02: the answer and its URAĐENO
  // line as prose, then `done` with a meta report.
  const said = [
    'git stash privremeno sklanja izmene.\n\nURAĐENO: git stash sklanja nekomitovane izmene; vraćaš ih sa git stash pop.',
    'Odgovoreno u dve rečenice; nijedan fajl nije menjan.',
  ];
  const s = deriveTurnSummary('Odgovoreno u dve rečenice; nijedan fajl nije menjan.', said);
  assert.deepEqual(s, { text: 'git stash sklanja nekomitovane izmene; vraćaš ih sa git stash pop.', source: 'marker' });
  // A marker in the report itself is later than any prose, so it wins.
  assert.equal(deriveTurnSummary('URAĐENO: iz reporta.', said)?.text, 'iz reporta.');
  // No marker anywhere: derived from the report, as before.
  assert.equal(deriveTurnSummary('Popravio sam test. Prolazi.', ['Čitam fajl.'])?.source, 'derived');
});

test('every spelling of the marker is read, bold included', () => {
  for (const m of ['URAĐENO:', 'URADJENO:', 'URADENO:', 'Urađeno:', '**URAĐENO:**', '- URAĐENO :']) {
    assert.equal(deriveTurnSummary(`tekst\n${m} Odgovorio sam na pitanje.`)?.source, 'marker', m);
  }
});

test('the LAST marker wins: an answer quoting an older one still ends on its own', () => {
  const report = 'Ranije je pisalo:\nURAĐENO: staro.\nSada:\nURAĐENO: Novo.';
  assert.equal(deriveTurnSummary(report)?.text, 'Novo.');
});

test('without a marker, the first two sentences of the prose -- not the process around it', () => {
  const report = [
    'ROUTE: complex -> Opus',
    'SUPERVISOR(gate): APPROVED - ide',
    '## Nalaz',
    '',
    'Senka ne pamti model posle restarta. Uzrok je keš koji se ne upisuje. Treća rečenica se ne vidi.',
    '```ts',
    'const x = 1;',
    '```',
    '| a | b |',
    '📍 GDE SI: grana fix/x — kod gotov',
    '➡️ SLEDEĆE: merge',
    '🔓 OTVORENO: ništa',
    '👥 RADILI: Kimi (sve)',
  ].join('\n');
  assert.deepEqual(deriveTurnSummary(report), {
    text: 'Senka ne pamti model posle restarta. Uzrok je keš koji se ne upisuje.',
    source: 'derived',
  });
});

test('an abbreviation or a version number does not end a sentence', () => {
  const s = deriveTurnSummary('Podigao sam verziju na v2.1 jer npr. stara puca. Dalje ide merge. Kraj.');
  assert.equal(s?.text, 'Podigao sam verziju na v2.1 jer npr. stara puca. Dalje ide merge.');
});

test('a bare "Gotovo." does not spend one of the two sentences', () => {
  const s = deriveTurnSummary('Gotovo. Dodao sam dugme za nastavak. Radi na railu i u composeru. Kraj priče.');
  assert.equal(s?.text, 'Dodao sam dugme za nastavak. Radi na railu i u composeru.');
  // ...but a one-sentence answer that IS "Gotovo." is still said.
  assert.equal(deriveTurnSummary('Gotovo.')?.text, 'Gotovo.');
});

test('a question turn\'s ask mark is not part of the summary', () => {
  assert.equal(deriveTurnSummary('<!-- senka:ask -->Koju granu da spojim u main?')?.text, 'Koju granu da spojim u main?');
});

test('bad news is never dropped as a short opener, nor as a WARN line', () => {
  assert.equal(deriveTurnSummary('Testovi padaju. Dodao sam dugme. Radi na railu.')?.text, 'Testovi padaju. Dodao sam dugme.');
  assert.equal(deriveTurnSummary('WARN: proof nije pokrenut. Dodao sam dugme.')?.text, 'WARN: proof nije pokrenut. Dodao sam dugme.');
});

test('a long run of whitespace does not stall the marker search', () => {
  const t0 = Date.now();
  deriveTurnSummary(`${' '.repeat(50_000)}x`);
  assert.ok(Date.now() - t0 < 500);
});

test('Arabic has no capitals: its sentences still end at . and ؟, and the text comes back whole', () => {
  const s = deriveTurnSummary('تم إصلاح الخطأ في الملف app.js. هل تريد دمج التغييرات؟ الجملة الثالثة لا تظهر.');
  assert.equal(s?.text, 'تم إصلاح الخطأ في الملف app.js. هل تريد دمج التغييرات؟');
});

test('a long answer is capped at one glance', () => {
  const s = deriveTurnSummary(`${'reč '.repeat(200)}.`);
  assert.ok(s !== null && s.text.length <= 240 && s.text.endsWith('…'));
});

test('nothing to summarise is null, never an empty string', () => {
  assert.equal(deriveTurnSummary(''), null);
  assert.equal(deriveTurnSummary(undefined), null);
  assert.equal(deriveTurnSummary('ROUTE: x\n📍 GDE SI: y\n```\ncode\n```'), null);
});
