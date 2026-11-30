/**
 * `read` on a file longer than one answer must say it is a window: which lines
 * were shown, of how many, and where to continue. A cut that reads like the
 * whole file makes a model believe it has seen everything and act on a part.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execute } from './tools.ts';

test('read over a file larger than MAX_OUTPUT names the window, the total and the next offset', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-readwin-'));
  const total = 2000;
  // 2000 lines x ~51 chars = ~102 KB, past the 60 000-character answer ceiling.
  const text = `${Array.from({ length: total }, (_, i) => `line ${String(i + 1).padStart(5, '0')} ${'x'.repeat(40)}`).join('\n')}\n`;
  assert.ok(text.length > 60_000);
  await writeFile(join(dir, 'big.txt'), text, 'utf8');
  const ctx = { workDir: dir, scope: [] };

  const first = await execute({ tool: 'read', input: { path: 'big.txt' } }, ctx);
  assert.equal(first.ok, true);
  const body = first.ok ? first.content : '';
  const m = body.match(/\[lines 1-(\d+) of 2000; read again with offset (\d+) to continue\]$/);
  assert.ok(m, `window footer missing: ${body.slice(-200)}`);
  const last = Number(m[1]);
  assert.ok(last < total, 'a window, not the whole file');
  assert.equal(Number(m[2]), last + 1, 'next offset follows the last line shown');
  assert.ok(body.includes(`line ${String(last).padStart(5, '0')}`) && !body.includes(`line ${String(last + 1).padStart(5, '0')}`));

  // Paging on from the named offset reaches the end, and the end says so.
  let offset = last + 1;
  let tail = '';
  for (let i = 0; i < 20 && offset <= total; i++) {
    const r = await execute({ tool: 'read', input: { path: 'big.txt', offset } }, ctx);
    assert.equal(r.ok, true);
    tail = r.ok ? r.content : '';
    const f = tail.match(/\[lines (\d+)-(\d+) of 2000(?:; read again with offset (\d+) to continue)?\]$/);
    assert.ok(f, `footer on every window: ${tail.slice(-200)}`);
    assert.equal(Number(f[1]), offset);
    offset = Number(f[2]) + 1;
  }
  assert.equal(offset, total + 1, 'paged to the last line');
  assert.match(tail, /\[lines \d+-2000 of 2000\]$/, 'the last window has no "continue"');
});
