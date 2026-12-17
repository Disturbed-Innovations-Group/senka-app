import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sweepScreenPictures } from './screen-retention.ts';

const id = (n: number) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;
const now = Date.parse('2026-12-17T12:00:00Z');
const ago = (days: number) => new Date(now - days * 86_400_000).toISOString();

test('desktop screenshots older than 7 days go; everything else and the records stay', async () => {
  const root = await mkdtemp(join(tmpdir(), 'senka-retention-'));
  try {
    const dir = join(root, 'images', 's1');
    const tool = join(dir, 'tool');
    await mkdir(tool, { recursive: true });
    await mkdir(join(root, 'sessions'), { recursive: true });
    const put = async (d: string, n: number) => {
      await writeFile(join(d, id(n)), 'x'.repeat(10));
      await writeFile(join(d, `${id(n)}.type`), 'image/png');
    };
    for (const n of [1, 2, 3, 9]) await put(dir, n); // 9 = a pasted image
    for (const n of [4, 5, 6, 7]) await put(tool, n);
    await writeFile(join(dir, 'foreign.txt'), 'mine');
    const shot = (n: number, name: string, days: number) => [
      { t: 'tool', at: ago(days), name, callId: `c${n}` },
      { t: 'result', at: ago(days), ok: true, detail: '', callId: `c${n}`, toolImageIds: [id(n)] },
    ];
    const records = [
      { t: 'user', at: ago(20), text: 'hi', imageIds: [id(9)] },
      { t: 'desktop-action', at: ago(8), tool: 'click', before: id(1), after: id(2) },
      { t: 'desktop-action', at: ago(6), tool: 'click', before: id(3) },
      ...shot(4, 'screenshot', 8),
      ...shot(5, 'mcp__senka__screenshot', 8),
      ...shot(6, 'screenshot', 6),
      ...shot(7, 'browser_screenshot', 8),
    ];
    await writeFile(join(root, 'sessions', 's1.jsonl'), records.map((r) => JSON.stringify(r)).join('\n') + '\n');

    const dry = await sweepScreenPictures(root, { now, dryRun: true });
    assert.equal(dry.files, 4);
    assert.ok(existsSync(join(dir, id(1))), 'a dry run deletes nothing');

    const real = await sweepScreenPictures(root, { now });
    assert.deepEqual([real.files, real.failed], [4, 0]);
    for (const [d, n] of [[dir, 1], [dir, 2], [tool, 4], [tool, 5]] as const) {
      assert.ok(!existsSync(join(d, id(n))) && !existsSync(join(d, `${id(n)}.type`)), `${n} should be gone`);
    }
    for (const [d, n] of [[dir, 3], [dir, 9], [tool, 6], [tool, 7]] as const) assert.ok(existsSync(join(d, id(n))), `${n} should stay`);
    assert.ok(existsSync(join(dir, 'foreign.txt')));
    assert.ok(existsSync(join(root, 'sessions', 's1.jsonl')));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a session folder that is a link is left alone', async () => {
  const root = await mkdtemp(join(tmpdir(), 'senka-retention-'));
  try {
    const elsewhere = join(root, 'elsewhere');
    await mkdir(elsewhere, { recursive: true });
    await writeFile(join(elsewhere, id(1)), 'x');
    await mkdir(join(root, 'images'), { recursive: true });
    await mkdir(join(root, 'sessions'), { recursive: true });
    await symlink(elsewhere, join(root, 'images', 's1'), 'junction');
    await writeFile(join(root, 'sessions', 's1.jsonl'), JSON.stringify({ t: 'desktop-action', at: ago(30), before: id(1) }) + '\n');
    assert.equal((await sweepScreenPictures(root, { now })).files, 0);
    assert.ok(existsSync(join(elsewhere, id(1))));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
