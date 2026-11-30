/**
 * The Repair pill is gone (plan "Isporuka bez pitanja", faza 4): a stop in the
 * merge queue is repaired by Senka on its own, so no button waits for a click.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

test('the branch bar has no Repair pill and nothing wires one', async () => {
  const src = (await readFile(join(process.cwd(), 'web', 'app.js'), 'utf8')).replace(/\r\n/g, '\n');
  const css = await readFile(join(process.cwd(), 'web', 'app.css'), 'utf8');
  assert.doesNotMatch(src, /pill-repair|pillRepair|setRepair|shipRepairQuestion/);
  assert.doesNotMatch(css, /\.fo-pill-repair/);
});
