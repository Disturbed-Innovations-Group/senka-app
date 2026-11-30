/**
 * New memories are indexed in MEMORY.md by the daemon, not left to the model.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { memoryFiles, memorySnapshot, changedSince, indexNewMemories, frontmatter } from './memory-index.ts';
import { decide } from './policy.ts';

const mem = (name: string, description: string): string => `---\nname: ${name}\ndescription: ${description}\n---\n\nbody\n`;

test('a new memory gets exactly one index line, and the owner\'s lines are kept', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-mem-'));
  await writeFile(join(dir, 'MEMORY.md'), '# Memory Index\n\n- [Old](old.md) — hand-written\n', 'utf8');
  await writeFile(join(dir, 'old.md'), mem('old', 'x'), 'utf8');
  const before = await memoryFiles(dir);

  await writeFile(join(dir, 'proof-on-prose.md'), mem('proof-on-prose', 'Prose ending after edits runs the proof'), 'utf8');
  const r = await indexNewMemories(dir, before);

  assert.deepEqual(r.added, ['- [proof-on-prose](proof-on-prose.md) — Prose ending after edits runs the proof']);
  assert.deepEqual(r.failed, []);
  const index = await readFile(join(dir, 'MEMORY.md'), 'utf8');
  assert.match(index, /hand-written/, 'the existing line survives');
  assert.equal(index.split('(proof-on-prose.md)').length - 1, 1);

  // A rerun over the same "before" never duplicates.
  assert.deepEqual((await indexNewMemories(dir, before)).added, []);
});

test('a folder with no MEMORY.md gets one, headed', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-mem-'));
  const before = await memoryFiles(dir);
  await writeFile(join(dir, 'a.md'), mem('a', 'first'), 'utf8');
  await indexNewMemories(dir, before);
  assert.equal(await readFile(join(dir, 'MEMORY.md'), 'utf8'), '# Memory Index\n\n- [a](a.md) — first\n');
});

test('one unreadable new file does not cost the others their lines', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-mem-'));
  const before = await memoryFiles(dir);
  await writeFile(join(dir, 'good.md'), mem('good', 'fine'), 'utf8');
  // A DIRECTORY named like a memory: readdir lists it, readFile cannot read it.
  await mkdir(join(dir, 'weird.md'));
  const r = await indexNewMemories(dir, before);
  assert.deepEqual(r.added, ['- [good](good.md) — fine']);
});

test('a writer that rewrites the index or an existing memory is named', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-mem-'));
  await writeFile(join(dir, 'MEMORY.md'), '# Memory Index\n\n- [Old](old.md)\n', 'utf8');
  await writeFile(join(dir, 'old.md'), mem('old', 'x'), 'utf8');
  const snap = await memorySnapshot(dir);

  await writeFile(join(dir, 'new.md'), mem('new', 'y'), 'utf8');
  assert.deepEqual(await changedSince(dir, snap), [], 'adding a file changes nothing that existed');

  await writeFile(join(dir, 'MEMORY.md'), 'overwritten', 'utf8');
  assert.deepEqual(await changedSince(dir, snap), ['MEMORY.md']);
});

test('the memory folder is writable from the work folder and from its own context', async () => {
  // The bug this pinned: the writer inherited the session's folder, so policy
  // refused the memory path and the model wrote into the repository instead.
  // Since 2026-11-23 writes reach any folder, so both contexts allow it.
  const repo = await mkdtemp(join(tmpdir(), 'senka-repo-'));
  const memDir = await mkdtemp(join(tmpdir(), 'senka-memdir-'));
  const call = { tool: 'write', input: { path: join(memDir, 'lesson.md') } };
  assert.equal(decide(call, { workDir: repo, scope: [], autoApprove: true }).kind, 'allow', 'the old context no longer refuses it');
  assert.equal(decide(call, { workDir: memDir, scope: [], autoApprove: true }).kind, 'allow', 'the new one allows it');
});

test('a missing folder reads as empty, not as an error', async () => {
  assert.equal((await memoryFiles(join(tmpdir(), 'senka-no-such-dir-xyz'))).size, 0);
});

test('frontmatter tolerates CRLF, a BOM and quotes; a file without it still indexes by name', async () => {
  assert.deepEqual(frontmatter('﻿---\r\nname: "x"\r\ndescription: y\r\n---\r\n'), { name: 'x', description: 'y' });
  const dir = await mkdtemp(join(tmpdir(), 'senka-mem-'));
  const before = await memoryFiles(dir);
  await writeFile(join(dir, 'bare.md'), 'no frontmatter', 'utf8');
  assert.deepEqual((await indexNewMemories(dir, before)).added, ['- [bare](bare.md)']);
});
