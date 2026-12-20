import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { addServer, readServerList, removeServer, SERVER_LIST_FILE } from './server-list.ts';

test('a server started once stays listed, once, until it is deleted', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'srv-list-'));
  assert.deepEqual(await readServerList(dir), [], 'no file is an empty list');
  await addServer(dir, 'Stvorio');
  await addServer(dir, 'Senka');
  await addServer(dir, 'Stvorio');
  assert.deepEqual(await readServerList(dir), ['Stvorio', 'Senka']);
  await removeServer(dir, 'Stvorio');
  assert.deepEqual(await readServerList(dir), ['Senka']);
});

test('overlapping adds and removes all reach the list in order', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'srv-list-'));
  await Promise.all([
    addServer(dir, 'first'),
    addServer(dir, 'second'),
    removeServer(dir, 'first'),
    addServer(dir, 'third'),
  ]);
  assert.deepEqual(await readServerList(dir), ['second', 'third']);
});

test('an unreadable list is said, never taken for an empty one', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'srv-list-'));
  await writeFile(join(dir, SERVER_LIST_FILE), '{broken', 'utf8');
  await assert.rejects(readServerList(dir));
  await assert.rejects(addServer(dir, 'Senka'), 'and it is not written over');
});
