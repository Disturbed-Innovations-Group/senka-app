/** A fold may drop the stall warning without dropping the reads it warned about. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { StallGuard } from './stall-guard.ts';

test('a fold that drops the read nudge does not leave the worker unwarned before the ending', () => {
  const g = new StallGuard(0);
  const kept = new Set<string>();
  let firstNudge: string | undefined;

  for (let i = 0; i < 8; i++) {
    const callId = `read-${i}`;
    kept.add(callId);
    g.onCall([{ path: '/r/daemon.ts', print: '1:1', range: [100, 199], callId }]);
    firstNudge ??= g.tick(0).nudge;
  }
  assert.match(firstNudge ?? '', /STALL CHECK FROM SENKA: you have read \/r\/daemon\.ts 8 times/);

  // The read results survive, so their count must too; the warning itself is
  // an ordinary user message and can be the part the fold dropped. Reaching
  // the limit now must not be the first feedback left in the worker's context.
  g.onFold(kept);
  g.onCall([{ path: '/r/daemon.ts', print: '1:1', range: [100, 199], callId: 'read-8' }]);
  const afterFold = g.tick(0);
  assert.match(afterFold.nudge ?? '', /STALL CHECK FROM SENKA: you have read \/r\/daemon\.ts 9 times/);
  assert.equal(afterFold.fail, undefined);

  for (let i = 9; i < 12; i++) {
    g.onCall([{ path: '/r/daemon.ts', print: '1:1', range: [100, 199], callId: `read-${i}` }]);
  }
  assert.match(g.tick(0).fail ?? '', /daemon\.ts was read 12 times/);
});
