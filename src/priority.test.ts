import { test } from 'node:test';
import assert from 'node:assert/strict';
import { constants } from 'node:os';
import { raiseToNormal } from './priority.ts';

const P = constants.priority;

function ops(start: number, failSet = false) {
  let now = start;
  const sets: number[] = [];
  return {
    sets,
    now: () => now,
    get: () => now,
    set: (p: number) => {
      if (failSet) throw new Error('EACCES');
      sets.push(p);
      now = p;
    },
  };
}

test('a daemon started below normal (the scheduled task) is raised to normal, and says so', () => {
  const o = ops(P.PRIORITY_BELOW_NORMAL);
  assert.match(raiseToNormal(o), /raised from below normal to normal/);
  assert.deepEqual(o.sets, [P.PRIORITY_NORMAL]);
});

test('normal or higher is never lowered', () => {
  for (const start of [P.PRIORITY_NORMAL, P.PRIORITY_ABOVE_NORMAL, P.PRIORITY_HIGH]) {
    const o = ops(start);
    assert.match(raiseToNormal(o), /left as it is/);
    assert.deepEqual(o.sets, []);
  }
});

test('a refused raise is said, never thrown', () => {
  const o = ops(P.PRIORITY_LOW, true);
  assert.match(raiseToNormal(o), /could NOT be raised.*EACCES.*expect stalls/);
});

test('the real process: after the call it is at normal or higher', () => {
  const line = raiseToNormal();
  assert.match(line, /process priority/);
  assert.ok(!/could NOT/.test(line), line);
});
