/**
 * The owner's files are changed only when they are safe to change.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { updateOwnerFile } from './owner-file.ts';

const file = async (bytes: Buffer | string): Promise<string> => {
  const f = join(await mkdtemp(join(tmpdir(), 'senka-owner-')), 'n.md');
  await writeFile(f, bytes);
  return f;
};

test('a file that is not UTF-8 (ANSI) is refused and left byte-for-byte', async () => {
  const ansi = Buffer.from([0x63, 0x9a, 0x61, 0x0a]); // "c", Windows-1250 "š", "a"
  const f = await file(ansi);
  await assert.rejects(updateOwnerFile(f, (t) => ({ text: `${t}x`, value: 1 })), /not valid UTF-8/);
  assert.deepEqual(await readFile(f), ansi);
});

test('a UTF-16 file is refused', async () => {
  const f = await file(Buffer.from([0xff, 0xfe, 0x61, 0x00]));
  await assert.rejects(updateOwnerFile(f, (t) => ({ text: t, value: 1 })), /UTF-16/);
});

test('one stray CRLF does not convert an LF file', async () => {
  const f = await file('a\nb\r\nc\nd\n');
  await updateOwnerFile(f, (t) => ({ text: `${t}e\n`, value: 1 }));
  const out = await readFile(f, 'utf8');
  assert.equal((out.match(/\r\n/g) ?? []).length, 0);
  assert.ok(out.endsWith('d\ne\n'));
});

test('a read-back that fails is reported as such, not as "another writer"', async () => {
  const f = await file('a\n');
  const r = await updateOwnerFile(f, (t) => ({ text: `${t}b\n`, value: 1 }), () => false);
  assert.ok('error' in r && /gone on read-back/.test(r.error));
});
