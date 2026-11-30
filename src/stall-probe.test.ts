import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { StallProbe, StepClock } from './stall-probe.ts';

const HERE_FILE = fileURLToPath(import.meta.url);

test('StepClock: each step is measured from the previous one, and the total adds up', () => {
  let t = 1000;
  const c = new StepClock(() => t);
  t += 5;
  c.mark('load');
  t += 60_000;
  c.mark('route');
  t += 12;
  c.mark('queue');
  assert.equal(c.line(), 'load 5 ms, route 60000 ms, queue 12 ms = 60017 ms');
});

test('StallProbe: a late timer is logged and kept; each caller reads its OWN window', async () => {
  let t = 0;
  const logs: string[] = [];
  const p = new StallProbe({ file: HERE_FILE, warnMs: 2_000, log: (l) => logs.push(l), now: () => t });
  const turnA = p.time();
  // Fired 5 s after it was due: the loop was blocked.
  t = 6_000;
  await p.sample(1_000);
  assert.equal(logs.length, 1);
  assert.match(logs[0] ?? '', /event loop 5000 ms late/);
  // A second turn starting later does not see it -- and does not clear it for A.
  t = 7_000;
  const turnB = p.time();
  assert.equal(p.worstSince(turnB).loopLateMs, 0);
  assert.equal(p.worstSince(turnA).loopLateMs, 5_000);
});

test('StallProbe: a stat that has not returned counts at its age, flagged pending', async () => {
  let t = 0;
  const p = new StallProbe({ file: HERE_FILE, log: () => undefined, now: () => t });
  const since = p.time();
  // Simulate a stat in flight since t=1000 without awaiting it.
  (p as unknown as { pendingSince: number | null }).pendingSince = 1_000;
  t = 91_000;
  const w = p.worstSince(since);
  assert.equal(w.fsMs, 90_000);
  assert.equal(w.fsPending, true);
  // Control: nothing pending -> not flagged.
  (p as unknown as { pendingSince: number | null }).pendingSince = null;
  assert.equal(p.worstSince(since).fsPending, false);
});

test('StallProbe: an on-time sample on a real file logs nothing (control)', async () => {
  const logs: string[] = [];
  const p = new StallProbe({ file: HERE_FILE, warnMs: 2_000, log: (l) => logs.push(l) });
  const since = p.time();
  await p.sample(performance.now());
  assert.deepEqual(logs, []);
  assert.ok(p.worstSince(since).fsMs < 2_000);
});

test('StallProbe: a missing file still measures, and says the stat failed only when slow', async () => {
  let t = 0;
  const logs: string[] = [];
  const p = new StallProbe({ file: `${HERE_FILE}.does-not-exist`, warnMs: 2_000, log: (l) => logs.push(l), now: () => t });
  t = 10_000;
  await p.sample(0);
  assert.match(logs[0] ?? '', /stat failed/);
});

test('StallProbe: start/stop leaves no timer keeping the process alive', () => {
  const p = new StallProbe({ file: HERE_FILE, everyMs: 50, log: () => undefined });
  p.start();
  p.stop();
  // Reaching the end of the test without a hang is the assertion; stop twice is harmless.
  p.stop();
});
