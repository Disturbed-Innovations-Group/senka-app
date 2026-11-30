/**
 * The worker is TOLD the folder the person picked, in words.
 *
 * Owner complaint, 2026-09-25: the Senka repo was picked in the chat's repo
 * field, the worker was asked to re-centre a Senka screen, and it answered
 * "looking for where the Senka client source lives" and ran `find` across the
 * whole home directory. Every command already ran in the right folder -- the
 * instructions just never said which folder that was.
 *
 * These CALL the daemon and read the instructions the provider actually
 * received; nothing here inspects the prompt text in the source.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { execFileSync } from 'node:child_process';
import { Daemon } from './daemon.ts';
import { runAgentLoop } from './agent-loop.ts';
import type { Provider, Turn } from './providers.ts';

async function repo(): Promise<string> {
  const parent = await realpath(await mkdtemp(join(tmpdir(), 'senka-folder-')));
  const origin = join(parent, 'picked-repo');
  await mkdir(origin);
  const git = (...a: string[]): void => {
    execFileSync('git', ['-C', origin, ...a], { stdio: 'ignore' });
  };
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 't@t');
  git('config', 'user.name', 't');
  await writeFile(join(origin, 'README.md'), 'x\n', 'utf8');
  git('add', 'README.md');
  git('commit', '-q', '--no-verify', '-m', 'init');
  return origin;
}

/** Replays `turns` and records the instructions each call was given. */
function recording(turns: readonly Turn[], seen: string[]): Provider {
  let i = 0;
  return {
    id: 'a',
    capabilities: ['shell', 'write'],
    async send(_m, _t, system): Promise<Turn> {
      seen.push(system);
      return turns[i++] ?? { text: 'nothing further', toolCalls: [], stop: 'end' };
    },
  };
}

const call = (id: string, name: string, input: Record<string, unknown>): Turn => ({
  text: '',
  toolCalls: [{ id, name, input }],
  stop: 'tools',
});

async function run(origin: string, turns: readonly Turn[]): Promise<string[]> {
  const seen: string[] = [];
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-folder-state-'));
  const daemon = new Daemon({ port: 0, stateRoot, providers: [recording(turns, seen)], system: 'BASE' });
  const { port, close } = await daemon.start();
  const base = `http://127.0.0.1:${port}`;
  const post = async (u: string, b: unknown) =>
    (await fetch(u, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) })).json() as Promise<Record<string, unknown>>;
  try {
    const { id } = (await post(`${base}/api/session`, { title: 't', seedMessage: 'centre the empty screen again', goal: 'Centre the empty screen', doneWhen: 'The screen is centred and checked', workDir: origin, scope: [] })) as { id: string };
    await post(`${base}/api/session/${id}/send`, { text: 'centre the empty screen again' });
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      const snap = (await (await fetch(`${base}/api/session/${id}`)).json()) as Record<string, unknown>;
      if ((snap['records'] as { t: string }[]).some((r) => r.t === 'outcome')) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    return seen;
  } finally {
    await close();
  }
}

const norm = (p: string): string => p.replace(/\\/g, '/').toLowerCase();

test('the first call names the picked folder, and still carries the base instructions', async () => {
  const origin = await repo();
  const seen = await run(origin, [call('c1', 'done', { report: 'x' })]);
  assert.ok(seen.length > 0, 'the provider was called');
  const first = seen[0]!;
  assert.ok(first.startsWith('BASE'), 'the daemon instructions come first, unchanged');
  assert.ok(norm(first).includes(norm(origin)), `the picked folder is named: ${first}`);
  assert.match(first, /never search the machine/);
  assert.match(first, /Git Bash/);
});

test('a folder the resolver cannot confirm is never named -- the model is told it is unknown, and the person sees why', async () => {
  const origin = await repo();
  const seen: string[] = [];
  const errors: string[] = [];
  await runAgentLoop({
    provider: recording([call('d', 'done', { report: 'x' })], seen),
    system: 'BASE',
    task: 't',
    maxSteps: 2,
    ctx: { workDir: origin, scope: [], workRoot: () => { throw new Error('lost'); } },
    onEvent: (e) => { if (e.type === 'error') errors.push(e.detail); },
  });
  assert.ok(seen.length > 0, 'the provider was called');
  assert.doesNotMatch(seen[0]!, /This session's folder:/, 'the origin is not presented as the folder');
  assert.match(seen[0]!, /could not be determined/);
  assert.ok(errors.some((e) => /lost/.test(e)), `the failure is shown: ${JSON.stringify(errors)}`);
});

test('before a manual worktree add, the session moves itself and the next call names that own folder', async () => {
  const origin = await repo();
  const wt = join(dirname(origin), 'picked-repo-wt', 'feat');
  const seen = await run(origin, [
    call('c1', 'bash', { command: 'git worktree add ../picked-repo-wt/feat -b t/feat' }),
    call('c2', 'done', { report: 'x' }),
  ]);
  assert.ok(seen.length >= 2, `two calls were made, saw ${seen.length}`);
  const folderLine = (s: string): string => norm(s.split('\n').find((l) => l.startsWith("This session's folder:")) ?? '');
  assert.ok(folderLine(seen[0]!).endsWith(norm(origin)), `before: ${folderLine(seen[0]!)}`);
  assert.notEqual(folderLine(seen[1]!), folderLine(seen[0]!), `the session moved: ${folderLine(seen[1]!)}`);
  assert.match(folderLine(seen[1]!), /picked-repo-wt\/session-[0-9a-f]+$/, `after: ${folderLine(seen[1]!)}`);
});
