/**
 * Creative or work report (owner, 2026-12-22): a turn whose whole result is made
 * media gets the short creative report; a work turn, and a MIXED turn (media and
 * code), the six points. A creative turn never gets the work report, nor the reverse.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ReportFacts, reportMode, turnFacts } from './report-mode.ts';
import type { Message } from './providers.ts';

const DL = 'C:/Users/me/senka/downloads/2026-12-22/s1';
const call = (name: string, input: Record<string, unknown>): Message => ({ role: 'assistant', content: '', toolCalls: [{ id: name, name, input }] });

test('a fold before publication keeps a committed change in the six-point report', () => {
  const facts = new ReportFacts();
  for (const message of [
    call('edit', { path: 'src/a.ts' }),
    call('bash', { command: 'git commit -m change -- src/a.ts' }),
    call('submit_merge', {}),
  ]) facts.observe(message.toolCalls ?? []);

  // Only the publication is still in context. The working tree is clean.
  facts.observe(call('publish_page', { gallery: { items: [{ now: [`${DL}/result.png`] }] } }).toolCalls ?? []);
  const result = facts.summary([`${DL}/result.png`], DL, false);
  assert.equal(result.madeMedia, 1);
  assert.equal(reportMode(result), 'work');
  assert.equal(reportMode(new ReportFacts().summary([`${DL}/result.png`], DL, false)), 'creative');
});

test('creative: a render through the Copilot room and nothing changed in the repository', () => {
  const f = turnFacts([call('mcp__stvorio__run_in_copilot', { renders: true, request: 'slika' }), call('view_media', { path: `${DL}/a.png` })], [], DL, false);
  assert.equal(reportMode(f), 'creative');
});

test('creative: a Blender render saved in downloads, written by a script that lives there too', () => {
  const f = turnFacts([call('write', { path: `${DL}/scene.py` }), call('bash', { command: 'blender -b -P scene.py' })], [`${DL}/render.png`], DL, false);
  assert.equal(reportMode(f), 'creative');
});

test('work: code changed, no media', () => {
  assert.equal(reportMode(turnFacts([call('edit', { path: 'src/a.ts', old: 'a', new: 'b' })], [], DL, false)), 'work');
});

test('work: an investigation that made nothing', () => {
  assert.equal(reportMode(turnFacts([call('read', { path: 'src/a.ts' })], [], DL, false)), 'work');
});

test('mixed: media AND code is work, never creative', () => {
  const f = turnFacts([call('mcp__stvorio__run_in_copilot', { renders: true }), call('bash', { command: 'git add src/a.ts && git commit -m x' })], [`${DL}/a.png`], DL, false);
  assert.equal(f.changedCode, true);
  assert.equal(reportMode(f), 'work');
});

test('a screenshot kept as proof is not made media', () => {
  const f = turnFacts([call('browser_screenshot', { save: 'rail.png' })], [`${DL}/rail.png`], DL, false);
  assert.equal(f.madeMedia, 0);
  assert.equal(reportMode(f), 'work');
});

test('a plan is never creative', () => {
  assert.equal(reportMode(turnFacts([call('mcp__stvorio__run_in_copilot', { renders: true })], [], DL, true)), 'work');
});
