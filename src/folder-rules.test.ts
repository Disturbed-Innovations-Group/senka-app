// A subfolder's own rules, attached when a tool first touches it (docs/PLAN-pravila-po-folderu-i-lsp.md, part 11).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, symlink, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FOLDER_RULES_BUDGET, folderRulesFor, newFolderRulesState } from './folder-rules.ts';
import { loadProjectRules } from './knowledge.ts';
import { execute } from './tools.ts';
import { git } from './worktree.ts';

async function saveRules(root: string, paths: string[]) {
  assert.equal((await git(['init', '--quiet', '-b', 'work'], root)).code, 0);
  assert.equal((await git(['add', '--', ...paths], root)).code, 0);
  assert.equal((await git(['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--quiet', '-m', 'Rules'], root)).code, 0);
}

async function tree() {
  const root = await mkdtemp(join(tmpdir(), 'senka-frules-'));
  await mkdir(join(root, 'a', 'b', '.claude'), { recursive: true });
  await writeFile(join(root, 'CLAUDE.md'), 'ROOT RULE');
  await writeFile(join(root, 'a', 'CLAUDE.md'), 'A RULE');
  await writeFile(join(root, 'a', 'AGENTS.md'), 'A AGENTS');
  await writeFile(join(root, 'a', 'GEMINI.md'), 'A RULE');
  await writeFile(join(root, 'a', 'b', '.claude', 'CLAUDE.md'), 'B DOT RULE');
  await writeFile(join(root, 'a', 'b', 'c.ts'), 'export {};');
  await saveRules(root, ['CLAUDE.md', 'a']);
  assert.equal((await git(['branch', 'development'], root)).code, 0);
  return root;
}

test('each folder down to the file attaches once, root first is never repeated, same text goes once', async () => {
  const root = await tree();
  try {
    const st = newFolderRulesState();
    const first = await folderRulesFor(root, join('a', 'b', 'c.ts'), st);
    assert.ok(!first.includes('ROOT RULE'), 'the root is prepare()\'s, never here');
    assert.ok(first.indexOf('A RULE') < first.indexOf('A AGENTS') && first.indexOf('A AGENTS') < first.indexOf('B DOT RULE'), 'shallow before deep, root order then AGENTS, GEMINI');
    assert.match(first, /GEMINI\.md has the same rules as one already attached/);
    assert.equal(await folderRulesFor(root, join('a', 'b', 'c.ts'), st), '', 'nothing twice');
    await writeFile(join(root, 'a', 'CLAUDE.md'), 'A RULE v2');
    const later = new Date(Date.now() + 5_000);
    await utimes(join(root, 'a', 'CLAUDE.md'), later, later);
    const changed = await folderRulesFor(root, 'a', st);
    assert.match(changed, /NOT ATTACHED.*saved project version/);
    assert.doesNotMatch(changed, /A RULE v2/);
    await saveRules(root, ['a']);
    assert.doesNotMatch(await folderRulesFor(root, 'a', newFolderRulesState()), /A RULE v2/, 'a worker commit stays off the integration branch');
    assert.equal((await git(['branch', '--force', 'development', 'HEAD'], root)).code, 0);
    assert.match(await folderRulesFor(root, 'a', newFolderRulesState()), /A RULE v2/);
    assert.equal(await folderRulesFor(root, join('..', 'elsewhere'), st), '', 'never outside the session folder');
    assert.deepEqual((await loadProjectRules(root)).rules.map((r) => r.text), ['ROOT RULE'], 'the root loader is unchanged');
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('a linked rules folder cannot load instructions outside the checkout', async () => {
  const root = await tree();
  const outside = await mkdtemp(join(tmpdir(), 'senka-frules-outside-'));
  try {
    await writeFile(join(outside, 'CLAUDE.md'), 'OUTSIDE RULE');
    await symlink(outside, join(root, 'a', 'linked'), 'junction');
    const section = await folderRulesFor(root, join('a', 'linked'), newFolderRulesState());
    assert.match(section, /A RULE/);
    assert.match(section, /FOLDER RULES NOT ATTACHED.*allowed project files/);
    assert.doesNotMatch(section, /OUTSIDE RULE/);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    await rm(outside, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('past the session budget a folder file is named, not cut quietly', async () => {
  const root = await mkdtemp(join(tmpdir(), 'senka-frules-'));
  try {
    await mkdir(join(root, 'x'), { recursive: true });
    await mkdir(join(root, 'y'), { recursive: true });
    await writeFile(join(root, 'x', 'CLAUDE.md'), 'x'.repeat(FOLDER_RULES_BUDGET - 100));
    await writeFile(join(root, 'y', 'CLAUDE.md'), 'y'.repeat(500));
    await saveRules(root, ['x', 'y']);
    assert.equal((await git(['branch', 'development'], root)).code, 0);
    const st = newFolderRulesState();
    await folderRulesFor(root, 'x', st);
    assert.match(await folderRulesFor(root, 'y', st), /FOLDER RULES NOT ATTACHED: y[\\/]CLAUDE\.md \(the session's 8192-byte budget/);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('a read in a subfolder carries its rules on top of the result, once', async () => {
  const root = await tree();
  try {
    const ctx = { workDir: root, scope: [] };
    const call = { tool: 'read', input: { path: join('a', 'b', 'c.ts') } };
    const read = (state: ReturnType<typeof newFolderRulesState>) => execute(call, ctx, undefined, undefined, undefined, undefined, state);
    const state = newFolderRulesState();
    const one = await read(state);
    assert.ok(one.ok && one.content.startsWith('FOLDER RULES (a'));
    assert.ok(one.ok && one.content.includes('export {};'));
    const two = await read(state);
    assert.ok(two.ok && !two.content.includes('FOLDER RULES'));
    const folded = await read(newFolderRulesState(state.base));
    assert.ok(folded.ok && folded.content.includes('B DOT RULE'));
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
