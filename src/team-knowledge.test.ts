import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseFrontmatter } from './knowledge.ts';
import { asSkillRow, recordName, refusedForTeam, splitRules } from './team-knowledge.ts';

test('the owner\'s rules split into one record per top-level heading, with kebab names', () => {
  const rules = splitRules('intro line\n# Odgovor počinje zaključkom\nPrvo zaključak.\n## detalj\nx\n# Druga stvar\ny\n');
  assert.deepEqual(rules.map((r) => [r.name, r.title]), [['odgovor-pocinje-zakljuckom', 'Odgovor počinje zaključkom'], ['druga-stvar', 'Druga stvar']]);
  assert.equal(rules[0]!.body, '# Odgovor počinje zaključkom\nPrvo zaključak.\n## detalj\nx');
  assert.ok(recordName('x'.repeat(80)).length <= 48);
  assert.equal(recordName('!!!'), 'zapis');
});

test('a record with a secret or a personal detail never leaves this computer', () => {
  assert.equal(refusedForTeam({ kind: 'rule', name: 'ok', title: 'Ok', body: 'Prvo zaključak.' }), null);
  assert.match(refusedForTeam({ kind: 'finding', name: 'k', title: 'Ključ', body: 'token sk-ant-api03-' + 'a'.repeat(90) })!, /secret/);
  assert.match(refusedForTeam({ kind: 'incident', name: 'p', title: 'Put', body: 'u C:' + '\\Users\\' + 'marko\\senka' })!, /personal/);
});

test('a given record reaches a member as a team skill the index reads', () => {
  const row = asSkillRow({ kind: 'decision', name: 'naplata-ide-pre-posla', title: 'Naplata ide PRE posla', body: 'Telo odluke.', published_by: null, updated_at: '2026-12-22' });
  assert.equal(row.name, 'tim-decision-naplata-ide-pre-posla');
  const fm = parseFrontmatter(row.body);
  assert.equal(fm.name, row.name);
  assert.equal(fm.description, 'Decision: Naplata ide PRE posla');
  assert.match(fm.body, /Telo odluke\./);
});
