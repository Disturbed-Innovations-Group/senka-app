import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PONYTAIL_NOTE, ponytailMark, withPonytail } from './ponytail.ts';

function withSwitch(value: string | undefined, f: () => void): void {
  const saved = process.env['SENKA_PONYTAIL'];
  if (value === undefined) delete process.env['SENKA_PONYTAIL'];
  else process.env['SENKA_PONYTAIL'] = value;
  try {
    f();
  } finally {
    if (saved === undefined) delete process.env['SENKA_PONYTAIL'];
    else process.env['SENKA_PONYTAIL'] = saved;
  }
}

test('Ponytail is on by default: appended after the system prompt, and the Claude row says on', () => {
  withSwitch(undefined, () => {
    assert.equal(withPonytail('rules'), `rules\n\n${PONYTAIL_NOTE}`);
    assert.deepEqual(ponytailMark('claude'), { ponytail: 'on' });
  });
});

test('SENKA_PONYTAIL=0 leaves the prompt exactly as before, and the Claude row says off', () => {
  withSwitch('0', () => {
    assert.equal(withPonytail('rules'), 'rules');
    assert.deepEqual(ponytailMark('claude'), { ponytail: 'off' });
  });
});

test('another vendor\'s row carries no Ponytail mark -- it never gets the rules', () => {
  withSwitch(undefined, () => assert.deepEqual(ponytailMark('kimi'), {}));
});

test('the note bends Ponytail\'s trailing line into done\'s evidence, under Senka\'s rules', () => {
  assert.match(PONYTAIL_NOTE, /the rules above win/);
  assert.match(PONYTAIL_NOTE, /`done`'s evidence/);
  assert.doesNotMatch(PONYTAIL_NOTE, /End your reply with/);
});
