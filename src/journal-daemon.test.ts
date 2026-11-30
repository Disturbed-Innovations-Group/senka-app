/**
 * End to end through the daemon: a turn of real work lands in the owner's
 * Obsidian day and TODO list -- written by the daemon, in the vault's shape,
 * with the measured facts -- and a conversation leaves nothing.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { existsSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { Daemon } from './daemon.ts';
import type { Provider, Turn } from './providers.ts';

const call = (name: string, input: Record<string, unknown>): Turn => ({
  text: '',
  toolCalls: [{ id: `c${Math.random().toString(36).slice(2, 8)}`, name, input }],
  stop: 'tools',
});
const prose = (text: string): Turn => ({ text, toolCalls: [], stop: 'end' });

function scripted(turns: readonly Turn[], offered: string[][] = []): Provider {
  let i = 0;
  return {
    id: 'scripted',
    capabilities: ['shell', 'write'],
    async send(_m, tools): Promise<Turn> {
      offered.push(tools.map((t) => t.name));
      return turns[Math.min(i++, turns.length - 1)]!;
    },
  };
}

const post = async <T>(url: string, body: unknown): Promise<T> =>
  (await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json())) as T;

async function repo(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'senka-jrepo-'));
  const git = (...a: string[]): void => void execFileSync('git', a, { cwd: dir, stdio: 'ignore' });
  git('init', '-q');
  git('config', 'user.email', 't@t');
  git('config', 'user.name', 't');
  await writeFile(join(dir, 'a.txt'), 'x', 'utf8');
  git('add', 'a.txt');
  git('commit', '-q', '-m', 'init');
  return dir;
}

async function run(turns: readonly Turn[], opts: { vault?: string | null; todo?: string | null; scratchDir?: string } = {}, offered: string[][] = []) {
  const work = await repo();
  const vault = opts.vault === undefined ? await mkdtemp(join(tmpdir(), 'senka-jvault-')) : opts.vault;
  const todo = opts.todo === undefined ? join(await mkdtemp(join(tmpdir(), 'senka-jtodo-')), 'TODO.md') : opts.todo;
  if (todo !== null && !existsSync(todo)) await writeFile(todo, '# TODO\n\n## Otvoreno\n\n## Zatvoreno\n', 'utf8');
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-jstate-'));
  // The test repository lives in the temp folder, which is scratch by default;
  // pointing scratch elsewhere lets it stand in for a real repository.
  const scratchDir = opts.scratchDir ?? join(stateRoot, 'no-scratch-here');
  const daemon = new Daemon({ port: 0, stateRoot, providers: [scripted(turns, offered)], system: 'test', vaultDir: vault, todoFile: todo, scratchDir });
  const { port, close } = await daemon.start();
  const base = `http://127.0.0.1:${port}`;
  try {
    const { id } = await post<{ id: string }>(`${base}/api/session`, { title: 'Dnevnik test', workDir: work, scope: [] });
    await post(`${base}/api/session/${id}/send`, { text: 'uradi posao' });
  } finally {
    await close();
  }
  const days = vault === null ? [] : await readdir(join(vault, 'Daily')).catch(() => [] as string[]);
  const day = days[0] === undefined || vault === null ? '' : await readFile(join(vault, 'Daily', days[0]), 'utf8');
  return { day, days, todo: todo === null ? '' : await readFile(todo, 'utf8'), vault, work };
}

test('real work is logged in the vault\'s shape, with the model\'s words and the measured line', async () => {
  const r = await run([
    call('write', { path: 'b.txt', content: 'novo' }),
    call('journal', { title: 'Dnevnik preko Senke', points: ['Uzrok: politika je odbijala upis', 'Popravka: piše daemon'] }),
    call('todo', { op: 'add', title: 'Senka: test', repo: 'senka', where: 'x.ts:1', what: 'izmereno', why: 'van opsega', next: 'korak', proof: 'test' }),
    call('done', { report: 'gotovo' }),
  ]);
  assert.equal(r.days.length, 1);
  // A repository the vault has no map for gets one, and the entry links it.
  assert.match(r.day, /^# \d{4}-\d{2}-\d{2}\n\n## Urađeno\n\n- \*\*\[\[Senka-jrepo-\w+\]\] Dnevnik preko Senke\*\* \(`(master|main|wip\/session-[\w-]+)` `[0-9a-f]+`\) %% senka:[\w-]+ %%\n/);
  const name = /\[\[(Senka-jrepo-\w+)\]\]/.exec(r.day)?.[1] ?? '';
  const map = await readFile(join(r.vault as string, 'Projects', name, `${name}.md`), 'utf8');
  const repoLine = /^repo: (.+)$/m.exec(map)?.[1] ?? '';
  // repoRoot gives git's spelling of the folder; the same folder either way.
  assert.equal(realpathSync.native(repoLine).toLowerCase(), realpathSync.native(r.work).toLowerCase());
  // The temp repo has no proof command: an HTTP-created session proves before
  // done, and "unavailable" is said -- never dressed up as a pass.
  assert.match(r.day, /  - Uzrok: politika je odbijala upis\n  - Popravka: piše daemon\n  - Senka: scripted · proof unavailable · 1 fajl %% t:[\w-]+ %%\n$/);
  assert.match(r.todo, /## Otvoreno\n\n### -1\. Senka: test \(\d{4}-\d{2}-\d{2}\)\n- \*\*REPO:\*\* senka/);
});

test('a turn that changed files and then asked the owner, without words, is still logged with its status', async () => {
  const r = await run([
    call('write', { path: 'b.txt', content: 'novo' }),
    call('ask_owner', { question: 'Brišem PROD redove', kind: 'delete-data' }),
  ]);
  assert.match(r.day, /- \*\*\[\[Senka-jrepo-\w+\]\] Dnevnik test\*\*/);
  assert.match(r.day, /status: pitanje vlasniku/);
  assert.match(r.day, /1 fajl/);
});

test('journal `project` updates the repository\'s map through the daemon', async () => {
  const r = await run([
    call('write', { path: 'b.txt', content: 'novo' }),
    call('journal', { title: 'Korpa', points: ['Dokaz: y'], project: { state: 'Korpa radi', open: ['Webhook ne stiže'] } }),
    call('done', { report: 'gotovo' }),
  ]);
  const name = /\[\[(Senka-jrepo-\w+)\]\]/.exec(r.day)?.[1] ?? '';
  const map = await readFile(join(r.vault as string, 'Projects', name, `${name}.md`), 'utf8');
  assert.match(map, /## Trenutno stanje\n\n- \d{4}-\d{2}-\d{2}: Korpa radi\n/);
  assert.match(map, /- \[ \] Webhook ne stiže \(\d{4}-\d{2}-\d{2}\)\n/);
});

test('a repository in the scratch folder is logged, but gets no project map in the vault', async () => {
  const r = await run([call('write', { path: 'b.txt', content: 'novo' }), call('done', { report: 'gotovo' })], { scratchDir: tmpdir() });
  assert.match(r.day, /- \*\*Senka-jrepo-\w+ — Dnevnik test\*\*/);
  assert.equal(existsSync(join(r.vault as string, 'Projects')), false);
});

test('work without the model\'s words is still logged -- the rule is to log without being asked', async () => {
  const r = await run([call('write', { path: 'b.txt', content: 'novo' }), call('done', { report: 'Dodat b.txt.\nDetalji...' })]);
  assert.match(r.day, /- \*\*\[\[Senka-jrepo-\w+\]\] Dnevnik test\*\*/);
  assert.match(r.day, /  - Šta: Dodat b\.txt\./);
});

test('words the model gave are written even when the turn did not finish, with its status', async () => {
  const r = await run([
    call('journal', { title: 'Započeto', points: ['Uzrok: x'] }),
    call('ask_owner', { question: 'Brišem PROD redove', kind: 'delete-data' }),
  ]);
  assert.match(r.day, /- \*\*\[\[Senka-jrepo-\w+\]\] Započeto\*\*/);
  assert.match(r.day, /Senka: scripted · status: pitanje vlasniku/);
});

test('a conversation leaves nothing in the vault', async () => {
  const r = await run([prose('Stanje je čisto.')]);
  assert.deepEqual(r.days, []);
});

test('a daemon given no vault offers neither tool and writes nothing', async () => {
  const offered: string[][] = [];
  const r = await run([call('write', { path: 'b.txt', content: 'novo' }), call('done', { report: 'ok' })], { vault: null, todo: null }, offered);
  assert.deepEqual(r.days, []);
  assert.equal(offered[0]?.includes('journal'), false);
  assert.equal(offered[0]?.includes('todo'), false);
});
