/**
 * A repository's own CLAUDE.md reaches the worker, after the global rules.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadProjectRules, buildContext, type KnowledgeSet } from './knowledge.ts';

const base: KnowledgeSet = { rules: 'GLOBAL RULES', memories: [], skills: [], skipped: [] };

test('all three files Claude Code reads are loaded, in its order', async () => {
  const root = await mkdtemp(join(tmpdir(), 'senka-rules-'));
  await mkdir(join(root, '.claude'));
  await writeFile(join(root, 'CLAUDE.md'), 'VITE_IMAGEKIT_ID must stay UNSET', 'utf8');
  await writeFile(join(root, '.claude', 'CLAUDE.md'), 'dot-claude rules', 'utf8');
  await writeFile(join(root, 'CLAUDE.local.md'), 'local rules', 'utf8');

  const { rules, skipped } = await loadProjectRules(root);
  assert.deepEqual(rules.map((r) => r.text), ['VITE_IMAGEKIT_ID must stay UNSET', 'dot-claude rules', 'local rules']);
  assert.deepEqual(skipped, []);
});

test('a repository with no rules files is normal, not a warning', async () => {
  const root = await mkdtemp(join(tmpdir(), 'senka-rules-'));
  assert.deepEqual(await loadProjectRules(root), { rules: [], skipped: [] });
});

test('the global rules file is never loaded twice', async () => {
  // A session working inside ~/.claude would otherwise read the same file as
  // both "standing" and "project" rules.
  const root = await mkdtemp(join(tmpdir(), 'senka-rules-'));
  await writeFile(join(root, 'CLAUDE.md'), 'GLOBAL', 'utf8');
  const { rules } = await loadProjectRules(root, [join(root, 'CLAUDE.md')]);
  assert.equal(rules.length, 0);
});

test('the pack carries project rules whole, after the standing rules', () => {
  const pack = buildContext(
    { ...base, projectRules: [{ path: 'C:/repo/CLAUDE.md', text: 'PROD ref gkaphrfttecamzkjcxjy' }] },
    'deploy',
    'BASE',
  );
  const g = pack.system.indexOf('GLOBAL RULES');
  const p = pack.system.indexOf('PROD ref gkaphrfttecamzkjcxjy');
  assert.ok(g > 0 && p > g, 'project rules present and after the global ones');
  assert.match(pack.system, /# Project rules \(C:\/repo\/CLAUDE\.md\)/);
});

test('without project rules the pack is exactly what it was', () => {
  assert.equal(buildContext(base, 'x', 'BASE').system, buildContext({ ...base, projectRules: [] }, 'x', 'BASE').system);
});
