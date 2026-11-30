import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pickForClass, heavyWorkSkip } from './classify.ts';

const shares = { claude: 40, kimi: 40, gpt: 10, gemini: 10 };
const ALL = ['claude', 'kimi', 'gpt', 'gemini'];

test('hard work goes only to main models; light goes to helpers first', () => {
  const bal = { shares, used: {} };
  assert.ok(['claude', 'kimi'].includes(pickForClass('hard', ALL, bal)!));
  assert.ok(['gpt', 'gemini'].includes(pickForClass('light', ALL, bal)!));
});

test('a helper at its share or 80% of its window gets no more; hard falls to a helper only when mains are down', () => {
  const full = { shares, used: { claude: 40, kimi: 40, gpt: 10, gemini: 10 } };
  assert.ok(['claude', 'kimi'].includes(pickForClass('light', ALL, full, { gpt: 85, gemini: 85 })!), 'window brake');
  assert.ok(['claude', 'kimi'].includes(pickForClass('light', ALL, { shares, used: { gpt: 50, gemini: 50, claude: 1, kimi: 1 } })!), 'share cap');
  assert.equal(pickForClass('hard', ['gpt', 'gemini'], { shares, used: {} }), 'gpt', 'mains down');
});

test('a failed helper turn sends the next one to a main; no shares means no say', () => {
  assert.ok(['claude', 'kimi'].includes(pickForClass('light', ALL, { shares, used: {} }, {}, true)!));
  assert.equal(pickForClass('hard', ALL, { shares: {}, used: {} }), null);
});

test('the heavy-work cap skips hard and frontier for a sub-main share, at the exact boundary and not past it', () => {
  // Owner's rule (2026-10-31, generalized 2026-11-01): a model whose share is
  // below MAIN_SHARE does fewer and lighter jobs. The cap binds hard and
  // frontier only; light and standard always pass.
  assert.match(heavyWorkSkip('hard', shares, 'gpt') ?? '', /keeps hard work on the main models/);
  assert.match(heavyWorkSkip('frontier', shares, 'gemini') ?? '', /keeps frontier work on the main models/);
  for (const [share, capped] of [[0, true], [1, true], [24, true], [25, false], [50, false], [100, false]] as const) {
    assert.equal(heavyWorkSkip('hard', { claude: 100 - share, gpt: share }, 'gpt') !== undefined, capped, `share ${share}%`);
  }
  assert.equal(heavyWorkSkip('light', shares, 'gpt'), undefined, 'light work always reaches a small-share model');
  assert.equal(heavyWorkSkip('standard', shares, 'gpt'), undefined, 'standard work always reaches it');
  assert.equal(heavyWorkSkip(undefined, shares, 'gpt'), undefined, 'no class, no cap');
  // A model with no share entry while others have one counts as share 0 --
  // the same treatment pickForClass gives it.
  assert.match(heavyWorkSkip('hard', { claude: 100 }, 'gpt') ?? '', /has 0%/);
});

test('no shares configured means no cap: the rule has no basis, the plain order stands', () => {
  // Saved settings from before the shares feature (or an owner who never
  // split the work) change nothing: pickForClass answers the same.
  assert.equal(heavyWorkSkip('hard', {}, 'gpt'), undefined);
  assert.equal(heavyWorkSkip('frontier', {}, 'gpt'), undefined);
});
