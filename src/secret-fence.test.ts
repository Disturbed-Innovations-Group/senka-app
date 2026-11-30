/**
 * The fence is on secrets only (owner, 2026-11-23: "ostavimo ogradu samo na
 * tajne"). Measured here through decide(), the one gate every worker's call
 * passes:
 *
 *   - a delete, move or overwrite of a secret store is DENIED wherever the
 *     words land on the disk -- the store itself, a folder holding it, a
 *     junction to it, a relative path after `cd`, a glob, a variable;
 *   - every other delete, every other folder and repository, reset --hard and
 *     stash run without a question;
 *   - the delivery rules the owner kept (git) and the SQL question still fire;
 *   - Senka's sessions are readable by the owner's workers.
 *
 * The secret stores here are made in a temp folder (Senka's state root) and the
 * owner's `~/.claude/secrets`, which the gate always protects; no command runs.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { symlinkSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

import { decide, type PolicyContext } from './policy.ts';

const sh = (command: string) => ({ tool: 'bash', input: { command } });
const kind = (ctx: PolicyContext, command: string): string => decide(sh(command), ctx).kind;
const FAR = process.platform === 'win32' ? 'C:\\senka-test' : '/srv/senka-test';

async function place(): Promise<{ ctx: PolicyContext; state: string; root: string; other: string }> {
  const root = await mkdtemp(join(tmpdir(), 'senka-secret-fence-'));
  const work = join(root, 'repo-wt', 'session-1');
  const state = join(root, 'senka', 'state');
  await mkdir(join(work, 'src'), { recursive: true });
  await mkdir(join(state, 'sessions'), { recursive: true });
  await mkdir(join(state, 'push'), { recursive: true });
  await writeFile(join(state, 'keys.enc.json'), '{}', 'utf8');
  const ctx: PolicyContext = { workDir: work, scope: [], secretStores: [join(state, 'keys.enc.json'), join(state, 'push')] };
  return { ctx, state, root, other: join(FAR, 'other') };
}

test('a secret store is never deleted: the store itself, its folder, its parent, the owner vault', async () => {
  const { ctx, state, root } = await place();
  const vault = join(homedir(), '.claude', 'secrets');
  for (const cmd of [
    `rm ${join(state, 'keys.enc.json')}`,
    `rm -f "${join(vault, 'vault.dpapi.json')}"`,
    `rm -rf ${vault}`,
    `rm -rf ${join(homedir(), '.claude')}`,
    `rm -rf "${state}"`,
    `rm -rf ${join(root, 'senka')}`,
    `rm -rf ${join(state, 'push')}`,
    `Remove-Item -Recurse -Force "${state}"`,
    `cmd /c rd /s /q "${state}"`,
    `mv ${state} ${join(root, 'old-state')}`,
    `git -C ${join(root, 'senka')} clean -fdx`,
    `find ${state} -name "*.json" -delete`,
    `python -c "import shutil; shutil.rmtree('${state.replace(/\\/g, '/')}')"`,
    `bash -c "rm -rf ${state.replace(/\\/g, '/')}"`,
  ]) {
    const v = decide(sh(cmd), ctx);
    assert.equal(v.kind, 'deny', cmd);
    assert.ok(v.kind === 'deny' && /secret store/.test(v.reason), cmd);
  }
});

test('the target is measured on the disk: a relative path after cd, a junction, a glob, a variable, another spelling', async () => {
  const { ctx, state, root } = await place();
  const link = join(root, 'link');
  symlinkSync(join(root, 'senka'), link, process.platform === 'win32' ? 'junction' : 'dir');
  for (const cmd of [
    `cd ${join(root, 'senka')} && rm -rf state`,
    `cd ${state} && rm keys.enc.json`,
    `rm -rf ../../senka`,
    `rm -rf ${link}`,
    `rm -rf ${join(link, 'state')}`,
    `rm -rf ${join(state, '*')}`,
    `rm -rf ${join(root, 'senka', 'st*')}`,
    `D=${state.replace(/\\/g, '/')}; rm -rf $D`,
    `rm -rf ~/.claude`,
    `rm -rf $HOME/.claude/secrets`,
    `rm -f \\\n  -r ~/.claude/secrets`,
    `echo x > ${join(state, 'keys.enc.json')}`,
    `cp x.json ${join(state, 'keys.enc.json')}`,
  ]) {
    assert.equal(kind(ctx, cmd), 'deny', cmd);
  }
  if (process.platform === 'win32') {
    assert.equal(kind(ctx, `rm -rf ${state.toUpperCase()}`), 'deny', 'case is the same folder');
    assert.equal(kind(ctx, `rm -rf /${state[0]!.toLowerCase()}/${state.slice(3).replace(/\\/g, '/')}`), 'deny', 'the Git Bash spelling is the same folder');
  }
  // The `remove` tool is judged like `rm -r`.
  assert.equal(decide({ tool: 'remove', input: { path: state } }, ctx).kind, 'deny');
  assert.equal(decide({ tool: 'remove', input: { path: link } }, ctx).kind, 'deny');
});

test('every other delete runs without a question -- sessions, the vault folder, another repository, build output', async () => {
  const { ctx, state, root, other } = await place();
  for (const cmd of [
    'rm -rf build',
    `rm -rf ${join(state, 'sessions')}`,
    `rm -rf ${join(state, 'sessions', 'abc')}`,
    `rm -rf ${join(other, 'node_modules')}`,
    `Remove-Item -Recurse -Force ${other}`,
    `rm -rf ${join(FAR, 'Obsidian', 'Vault')}`,
    `cd ${state} && rm -f *.log`,
    `rm -rf ${join(root, 'repo-wt')}`,
    `cp a.txt ${join(homedir(), '.claude')}/`,
    'rm -f .env.production.local',
    'truncate -s 0 out.log',
    'grep -rn "rm -rf" src',
  ]) {
    assert.deepEqual(decide(sh(cmd), ctx), { kind: 'allow' }, cmd);
  }
  assert.deepEqual(decide({ tool: 'remove', input: { path: join(state, 'sessions') } }, ctx), { kind: 'allow' });
});

test('other folders and repositories are open: writes, the shell, background processes, recoverable git', async () => {
  const { ctx, other } = await place();
  for (const cmd of [
    `cd ${other} && npm install`,
    `git -C ${other} worktree add ../x -b wip/session-y`,
    `echo x > ${join(other, 'f.txt')}`,
    'git reset --hard',
    'git stash',
    'git clean -fd',
    'git checkout .',
  ]) {
    assert.deepEqual(decide(sh(cmd), ctx), { kind: 'allow' }, cmd);
  }
  assert.deepEqual(decide({ tool: 'write', input: { path: join(other, 'a.ts'), content: 'x' } }, ctx), { kind: 'allow' });
  assert.deepEqual(decide({ tool: 'edit', input: { path: join(other, 'a.ts'), old: 'a', new: 'b' } }, ctx), { kind: 'allow' });
  assert.deepEqual(decide({ tool: 'bg_start', input: { command: 'npm run dev', cwd: other } }, ctx), { kind: 'allow' });
  assert.equal(decide({ tool: 'bg_start', input: { command: 'ls', cwd: join(other, '.claude', 'secrets') } }, ctx).kind, 'deny', 'a secret store is no folder to run in');
  // The session's own declared scope still applies inside its own folder.
  const scoped: PolicyContext = { ...ctx, scope: ['src/feature'] };
  assert.equal(decide({ tool: 'write', input: { path: join(ctx.workDir, 'src', 'other.ts'), content: 'x' } }, scoped).kind, 'deny');
  assert.deepEqual(decide({ tool: 'write', input: { path: join(other, 'a.ts'), content: 'x' } }, scoped), { kind: 'allow' });
});

test('secrets are still never read or printed; templates of env files are not secrets', async () => {
  const { ctx } = await place();
  assert.equal(decide({ tool: 'read', input: { path: '.env.local' } }, ctx).kind, 'deny');
  assert.equal(kind(ctx, 'cat supabase/.env'), 'deny');
  assert.equal(kind(ctx, 'powershell -File scripts/secrets.ps1 export'), 'deny');
  assert.equal(decide({ tool: 'write', input: { path: join(homedir(), '.claude', 'secrets', 'vault.dpapi.json'), content: 'x' } }, ctx).kind, 'deny');
  assert.equal(decide({ tool: 'publish_page', input: { title: 't', files: ['.env.local'] } }, ctx).kind, 'deny');
  assert.deepEqual(decide({ tool: 'read', input: { path: '.env.example' } }, ctx), { kind: 'allow' });
});

test('the delivery rules the owner kept still refuse, and SQL that deletes rows still asks', async () => {
  const { ctx } = await place();
  for (const cmd of ['git add -A', 'git commit -am x', 'git push --force origin main', 'git commit --no-verify -m x', 'git update-ref refs/heads/development HEAD', 'git merge feature']) {
    assert.equal(kind(ctx, cmd), 'deny', cmd);
  }
  for (const cmd of ['psql -c "DROP TABLE users"', 'psql -c "DELETE FROM users"', 'psql -c "TRUNCATE users"']) {
    assert.equal(kind(ctx, cmd), 'ask', cmd);
  }
  assert.equal(decide({ tool: 'mcp__supabase__execute_sql', input: { query: 'delete from users where 1=1' } }, ctx).kind, 'ask');
});

test("Senka's sessions are readable by the owner's workers; the rest of its storage stays shut in an app session", async () => {
  const { ctx, state } = await place();
  const owner: PolicyContext = { ...ctx, readFence: { stateOnly: true, stateRoot: state, named: [], own: [] } };
  assert.deepEqual(decide({ tool: 'read', input: { path: join(state, 'sessions', 'abc.jsonl') } }, owner), { kind: 'allow' });
  assert.deepEqual(decide(sh(`grep -l topaz ${join(state, 'sessions')}/*.jsonl`), owner), { kind: 'allow' });
  assert.deepEqual(decide({ tool: 'mcp__senka__senka_list_sessions', input: {} }, owner), { kind: 'allow' });
  assert.equal(decide({ tool: 'read', input: { path: join(state, 'pages', 'x.json') } }, owner).kind, 'deny');
});
