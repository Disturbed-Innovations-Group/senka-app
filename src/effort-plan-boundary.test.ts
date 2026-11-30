/**
 * The K2+ boundary of docs/PLAN-effort.md, Faza 1: the plan rung (the standard
 * model at high) is for a plan-shaped brief "kraći od 600 znakova"; K3 starts
 * at 600, hard in full. Written 2026-10-15 by an independent verifier (gpt)
 * against `classify`, which said "over 600" and so gave a plan of exactly 600
 * characters the discount; kept as the regression test for that boundary.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classify, rungFor } from './classify.ts';

test('the plan discount stops at 600 characters, where full hard effort begins', () => {
  // docs/PLAN-effort.md, Faza 1: K2+ requires fewer than 600 characters;
  // K3 includes 600. Existing long-plan coverage does not exercise the boundary.
  for (const length of [599, 600, 601]) {
    const request = 'plan the onboarding screen: '.padEnd(length, 'x');
    assert.equal(request.trim().length, length);
    const result = classify(request);
    assert.equal(result.klass, 'hard', `${length}: planning remains hard`);
    assert.equal(result.planShaped, length < 600 ? true : undefined, `${length}: plan-shaped only under 600 characters`);
    assert.deepEqual(
      rungFor(result.klass, { planShaped: result.planShaped === true }),
      { tier: length < 600 ? 'standard' : 'hard', effort: 'high' },
      `${length}: only a brief strictly shorter than 600 characters qualifies for the cheaper plan rung`,
    );
  }
});
