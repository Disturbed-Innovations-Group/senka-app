import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseChain, nextStep, handoffTask, approvalCard, HANDOFF_REPORT_MAX } from './handoff.ts';

const steps = [
  { role: 'autor', instruction: 'Napiši nacrt.' },
  { role: 'proveravač', instruction: 'Nađi greške.' },
  { role: 'dorađivač', instruction: 'Ispravi.' },
];

test('handoff chain: 2-4 steps, each with a role and an instruction', () => {
  assert.equal(parseChain({ goal: 'g', steps }).ok, true);
  assert.equal(parseChain({ goal: 'g', steps: steps.slice(0, 1) }).ok, false);
  assert.equal(parseChain({ goal: 'g', steps: [...steps, ...steps] }).ok, false);
  assert.equal(parseChain({ goal: '', steps }).ok, false);
  assert.equal(parseChain({ goal: 'g', steps: [steps[0], { role: 'x', instruction: ' ' }] }).ok, false);
});

test('handoff chain: order, report carried forward and cut, final card with three choices', () => {
  const r = parseChain({ goal: 'Ponuda za klijenta', steps });
  assert.ok(r.ok);
  const chain = r.chain;
  assert.equal(nextStep(chain, -1), 0);
  assert.equal(nextStep(chain, 1), 2);
  assert.equal(nextStep(chain, 2), null);
  assert.doesNotMatch(handoffTask(chain, 0), /Report handed/);
  const second = handoffTask(chain, 1, 'nacrt gotov');
  assert.match(second, /Ponuda za klijenta/);
  assert.match(second, /nacrt gotov/);
  assert.match(second, /Do not add steps/);
  const long = handoffTask(chain, 2, 'x'.repeat(HANDOFF_REPORT_MAX + 5));
  assert.match(long, /cut at 8000 characters/);
  assert.match(long, /last step/);
  const card = approvalCard(chain, ['A', 'B', 'C']);
  for (const w of ['A', 'B', 'C', 'Approve', 'Send back for changes', 'Reject', 'senka:form']) assert.ok(card.includes(w), w);
});
