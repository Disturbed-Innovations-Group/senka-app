/**
 * The Windows half of worker-priority: a fan-out worker's shell command, and
 * the process THAT starts, really run below normal.
 *
 * Only the direct child is lowered (worker-priority.ts); the grandchild -- the
 * tsc or node --test under the shell -- is BelowNormal because Windows gives a
 * child of a BelowNormal process the same class. That inheritance is what this
 * file measures, so it runs on the PC (scripts/windows-only-tests.txt).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { constants, getPriority } from 'node:os';
import { asBackgroundWorker } from './worker-priority.ts';
import { runProcess } from './proc.ts';
import { findBash } from './shell.ts';

test('worker-priority: a real shell command a worker runs, and the process IT starts, run below normal', { skip: process.platform !== 'win32' && 'priority inheritance is the Windows mechanism measured here' }, async () => {
  // node prints its own priority: the grandchild of runProcess, through bash.
  const probe = `"${process.execPath.replace(/\\/g, '/')}" -e "process.stdout.write(String(require('os').getPriority()))"`;
  const bash = findBash();
  assert.ok(bash !== null, 'bash is needed for this measurement');
  const inWorker = await asBackgroundWorker(() => runProcess(bash, ['-c', probe], { timeoutMs: 30_000 }));
  const outside = await runProcess(bash, ['-c', probe], { timeoutMs: 30_000 });
  assert.equal(inWorker.code, 0, inWorker.text);
  assert.equal(Number(inWorker.text.trim()), constants.priority.PRIORITY_BELOW_NORMAL, `grandchild in a worker: ${inWorker.text}`);
  assert.equal(Number(outside.text.trim()), getPriority(), `grandchild outside a worker keeps the daemon's priority: ${outside.text}`);
});
