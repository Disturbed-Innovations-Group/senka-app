/**
 * End to end through the daemon: a session working in a repository -- or in
 * one of its worktrees -- hands the model that repository's Obsidian project
 * notes in the system prompt of the turn.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { Daemon } from './daemon.ts';
import type { Provider, Turn } from './providers.ts';

const post = async <T>(url: string, body: unknown): Promise<T> =>
  (await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json())) as T;

function capturing(systems: string[]): Provider {
  return {
    id: 'scripted',
    capabilities: ['shell', 'write'],
    async send(_m, _t, system): Promise<Turn> {
      systems.push(system);
      return { text: 'gotovo', toolCalls: [], stop: 'end' };
    },
  };
}

async function fixture(): Promise<{ repo: string; worktree: string; vault: string; knowledge: { rulesFile: string; skillsDir: string } }> {
  // The long form: tmpdir() can be an 8.3 short name (KORISN~1) while git
  // reports the long one, and a map's `repo:` is compared as written.
  const base = realpathSync.native(await mkdtemp(join(tmpdir(), 'senka-vn-')));
  const repo = join(base, 'hyperme');
  await mkdir(repo);
  const git = (cwd: string, ...a: string[]): void => void execFileSync('git', a, { cwd, stdio: 'ignore' });
  git(repo, 'init', '-q');
  git(repo, 'config', 'user.email', 't@t');
  git(repo, 'config', 'user.name', 't');
  await writeFile(join(repo, 'a.txt'), 'x', 'utf8');
  git(repo, 'add', 'a.txt');
  git(repo, 'commit', '-q', '-m', 'init');
  const worktree = join(base, 'hyperme-wt');
  git(repo, 'worktree', 'add', '-q', worktree, '-b', 'feat/x');

  const vault = join(base, 'Vault');
  const project = join(vault, 'Projects', 'HyperMe');
  await mkdir(join(project, 'Decisions'), { recursive: true });
  await writeFile(join(project, 'HyperMe.md'), `---\ntip: projekat\nrepo: ${repo}\n---\n\n# HyperMe\n\nMARKER-MAPE\n`, 'utf8');
  await writeFile(join(project, 'Decisions', 'Dva prolaza za sliku.md'), 'b', 'utf8');

  const rulesFile = join(base, 'CLAUDE.md');
  await writeFile(rulesFile, '# rules\n', 'utf8');
  const skillsDir = join(base, 'skills');
  await mkdir(skillsDir);
  return { repo, worktree, vault, knowledge: { rulesFile, skillsDir } };
}

async function turnSystem(workDir: string, f: Awaited<ReturnType<typeof fixture>>): Promise<string> {
  const systems: string[] = [];
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-vn-state-'));
  const daemon = new Daemon({
    port: 0,
    stateRoot,
    providers: [capturing(systems)],
    system: 'test',
    vaultDir: f.vault,
    todoFile: null,
    knowledge: f.knowledge,
  });
  const { port, close } = await daemon.start();
  try {
    const base = `http://127.0.0.1:${port}`;
    const { id } = await post<{ id: string }>(`${base}/api/session`, { title: 'vault notes', workDir, scope: [] });
    // The overview names only titles that match the request (the rest via recall "?").
    await post(`${base}/api/session/${id}/send`, { text: 'koje odluke postoje o dva prolaza za sliku' });
  } finally {
    await close();
  }
  return systems[0] ?? '';
}

test('a turn in the repository gets its project notes', async () => {
  const f = await fixture();
  const system = await turnSystem(f.repo, f);
  assert.match(system, /# Obsidian project notes \(project: HyperMe\)/);
  assert.match(system, /## Decisions\n- Dva prolaza za sliku/);
  assert.match(system, /MARKER-MAPE/);
});

test('a turn in one of its worktrees gets the same notes', async () => {
  const f = await fixture();
  const system = await turnSystem(f.worktree, f);
  assert.match(system, /# Obsidian project notes \(project: HyperMe\)/);
  assert.match(system, /Dva prolaza za sliku/);
});
