/**
 * Where a session may look, and where it may change things.
 *
 * Two owner complaints, 2026-09-24:
 *   - "it is over there, go read it" did not work: every file tool was fenced
 *     to the session folder, reads included, while the shell was not fenced
 *     at all -- so the fence stopped nothing, it only forced `cat`.
 *   - after `git worktree add`, the file tools could not write in the new
 *     worktree, and a relative path resolved into the SHARED checkout.
 *
 * Everything here CALLS the daemon or the loop and then looks at the disk.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, stat, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { execFileSync } from 'node:child_process';
import { decide, type PolicyContext } from './policy.ts';
import { runAgentLoop } from './agent-loop.ts';
import { Daemon } from './daemon.ts';
import type { Provider, Turn } from './providers.ts';

const exists = async (p: string): Promise<boolean> => stat(p).then(() => true, () => false);

/** A real git repository with one commit, in its own temp parent, with a sibling folder to read from. */
async function repo(): Promise<{ origin: string; sibling: string }> {
  const parent = await realpath(await mkdtemp(join(tmpdir(), 'senka-roots-')));
  const origin = join(parent, 'repo');
  const sibling = join(parent, 'elsewhere');
  await mkdir(origin);
  await mkdir(sibling);
  await writeFile(join(sibling, 'notes.md'), 'the answer is 42\n', 'utf8');
  await writeFile(join(sibling, '.env.local'), 'SECRET=nope\n', 'utf8');
  const git = (...a: string[]): void => {
    execFileSync('git', ['-C', origin, ...a], { stdio: 'ignore' });
  };
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 't@t');
  git('config', 'user.name', 't');
  await writeFile(join(origin, 'README.md'), 'x\n', 'utf8');
  git('add', 'README.md');
  git('commit', '-q', '--no-verify', '-m', 'init');
  return { origin, sibling };
}

// ------------------------------------------------------------------ policy

test('reads and changes reach outside the session folder (2026-11-23)', async () => {
  const { origin, sibling } = await repo();
  const ctx: PolicyContext = { workDir: origin, scope: [] };
  assert.equal(decide({ tool: 'read', input: { path: join(sibling, 'notes.md') } }, ctx).kind, 'allow');
  for (const tool of ['list', 'grep', 'glob']) {
    assert.equal(decide({ tool, input: { path: sibling, pattern: 'x' } }, ctx).kind, 'allow', tool);
  }
  assert.equal(decide({ tool: 'write', input: { path: join(sibling, 'x.md'), content: 'x' } }, ctx).kind, 'allow');
  assert.equal(decide({ tool: 'edit', input: { path: join(sibling, 'notes.md'), old: 'a', new: 'b' } }, ctx).kind, 'allow');
});

test('a secret is refused wherever it is', async () => {
  const { origin, sibling } = await repo();
  const d = decide({ tool: 'read', input: { path: join(sibling, '.env.local') } }, { workDir: origin, scope: [] });
  assert.equal(d.kind, 'deny');
  assert.match((d as { reason: string }).reason, /secret store/);
});

test('plan mode still refuses a write, and still allows a read outside', async () => {
  const { origin, sibling } = await repo();
  const ctx: PolicyContext = { workDir: origin, scope: [], planOnly: true };
  assert.equal(decide({ tool: 'read', input: { path: join(sibling, 'notes.md') } }, ctx).kind, 'allow');
  assert.equal(decide({ tool: 'write', input: { path: join(origin, 'a.md'), content: 'x' } }, ctx).kind, 'deny');
});

// ------------------------------------------------------------ fail closed

test('a work-folder resolver that throws refuses every change -- even inside the origin', async () => {
  const { origin, sibling } = await repo();
  let refusal = '';
  let step = 0;
  const provider: Provider = {
    id: 'p',
    capabilities: ['write'],
    async send(messages): Promise<Turn> {
      const last = messages[messages.length - 1];
      if (last?.role === 'tool') {
        if (step === 1) refusal = last.content;
        if (step === 2) return { text: '', toolCalls: [{ id: 'd', name: 'done', input: { report: 'x' } }], stop: 'tools' };
      }
      step++;
      if (step === 1) return { text: '', toolCalls: [{ id: 'w', name: 'write', input: { path: 'inside.md', content: 'x' } }], stop: 'tools' };
      return { text: '', toolCalls: [{ id: 'r', name: 'read', input: { path: join(sibling, 'notes.md') } }], stop: 'tools' };
    },
  };
  let readBack = '';
  await runAgentLoop({
    provider,
    system: 's',
    task: 't',
    maxSteps: 4,
    ctx: { workDir: origin, scope: [], workRoot: () => { throw new Error('lost'); } },
    onEvent: (e) => { if (e.type === 'result' && e.callId === 'r') readBack = e.full ?? e.detail; },
  });
  assert.match(refusal, /work folder unresolved/);
  assert.equal(await exists(join(origin, 'inside.md')), false, 'nothing was written into the origin');
  assert.match(readBack, /the answer is 42/, 'reading still works');
});

// ------------------------------------------------------------------ daemon

function scripted(turns: readonly Turn[]): Provider {
  let i = 0;
  return {
    id: 'a',
    capabilities: ['shell', 'write'],
    async send(): Promise<Turn> {
      return turns[i++] ?? { text: 'nothing further', toolCalls: [], stop: 'end' };
    },
  };
}
const call = (id: string, name: string, input: Record<string, unknown>): Turn => ({
  text: '',
  toolCalls: [{ id, name, input }],
  stop: 'tools',
});

async function run(origin: string, turns: readonly Turn[]) {
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-roots-state-'));
  const daemon = new Daemon({ port: 0, stateRoot, providers: [scripted(turns)], system: 's' });
  const { port, close } = await daemon.start();
  const base = `http://127.0.0.1:${port}`;
  const post = async (u: string, b: unknown) =>
    (await fetch(u, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) })).json() as Promise<Record<string, unknown>>;
  try {
    const { id } = (await post(`${base}/api/session`, { title: 't', seedMessage: 'go', goal: 'Run the session root test', doneWhen: 'The expected folder state is verified', workDir: origin, scope: [] })) as { id: string };
    await post(`${base}/api/session/${id}/send`, { text: 'go' });
    const deadline = Date.now() + 30_000;
    let snap: Record<string, unknown> = {};
    while (Date.now() < deadline) {
      snap = (await (await fetch(`${base}/api/session/${id}`)).json()) as Record<string, unknown>;
      if ((snap['records'] as { t: string }[]).some((r) => r.t === 'outcome')) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    return snap;
  } finally {
    await close();
  }
}

test('a FAILED git worktree add does not move the session', async () => {
  const { origin } = await repo();
  // `-b main` names a branch that already exists: git refuses, exit != 0.
  const snap = await run(origin, [
    call('c1', 'bash', { command: `git worktree add "${join(dirname(origin), 'repo-wt', 'bad').replace(/\\/g, '/')}" -b main` }),
    call('c2', 'done', { report: 'x' }),
  ]);
  const moved = snap['movedTo'] as { dir: string; branch: string } | undefined;
  assert.ok(moved !== undefined, 'the automatic session worktree remains recorded');
  assert.notEqual(moved.dir, join(dirname(origin), 'repo-wt', 'bad'), 'the failed manual add did not replace it');
  assert.equal(await exists(join(dirname(origin), 'repo-wt', 'bad')), false);
});

test('after git worktree add, a relative write IN THE SAME TURN lands in the worktree, not the shared checkout', async () => {
  const { origin } = await repo();
  const wt = join(dirname(origin), 'repo-wt', 'feat');
  const snap = await run(origin, [
    call('c1', 'bash', { command: `git worktree add "${wt.replace(/\\/g, '/')}" -b t/feat` }),
    call('c2', 'write', { path: 'hello.md', content: 'from the worktree' }),
    call('c3', 'done', { report: 'x' }),
  ]);
  assert.equal(await readFile(join(wt, 'hello.md'), 'utf8'), 'from the worktree');
  assert.equal(await exists(join(origin, 'hello.md')), false, 'the shared checkout is untouched');
  const moved = snap['movedTo'] as { dir: string; branch: string } | undefined;
  assert.equal(moved?.branch, 't/feat');
  const listed = execFileSync('git', ['-C', origin, 'worktree', 'list', '--porcelain'], { encoding: 'utf8' });
  assert.ok(
    listed.replace(/\\/g, '/').toLowerCase().includes(moved!.dir.replace(/\\/g, '/').toLowerCase()),
    `the recorded folder is one git lists: ${moved?.dir}`,
  );

  // After the move a relative path resolves in the worktree; the origin is no longer fenced (2026-11-23).
  const ctx: PolicyContext = { workDir: moved!.dir, scope: [] };
  assert.equal(decide({ tool: 'write', input: { path: join(origin, 'x.md'), content: 'x' } }, ctx).kind, 'allow');
});

test('a branch switched INSIDE the session worktree keeps it the work folder after a restart (2026-10-01)', async () => {
  // Measured: session 308dfd16 moved to its worktree on wip/session-308dfd16;
  // a worker later put that worktree on fix/centered-session-heading. After a
  // restart the move no longer matched the recorded branch, the session fell
  // back to the shared checkout, and its writes went to another session's
  // branch.
  const { origin } = await repo();
  const wt = join(dirname(origin), 'repo-wt', 'mine');
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-roots-state-'));
  const start = async (turns: readonly Turn[]) => {
    const daemon = new Daemon({ port: 0, stateRoot, providers: [scripted(turns)], system: 's' });
    const { port, close } = await daemon.start();
    return { base: `http://127.0.0.1:${port}`, close };
  };
  const post = async (u: string, b: unknown) =>
    (await fetch(u, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) })).json() as Promise<Record<string, unknown>>;
  const settle = async (base: string, id: string, outcomes: number) => {
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      const snap = (await (await fetch(`${base}/api/session/${id}`)).json()) as { records: { t: string }[] };
      if (snap.records.filter((r) => r.t === 'outcome').length >= outcomes) return;
      await new Promise((r) => setTimeout(r, 50));
    }
  };

  const first = await start([
    call('c1', 'bash', { command: `git worktree add "${wt.replace(/\\/g, '/')}" -b t/mine` }),
    call('c2', 'bash', { command: 'git checkout -q -b t/renamed' }),
    call('c3', 'done', { report: 'x' }),
  ]);
  let id = '';
  try {
    id = String((await post(`${first.base}/api/session`, { title: 't', seedMessage: 'go', goal: 'Run the resumed session root test', doneWhen: 'The resumed folder state is verified', workDir: origin, scope: [] }))['id']);
    await post(`${first.base}/api/session/${id}/send`, { text: 'go' });
    await settle(first.base, id, 1);
  } finally {
    await first.close();
  }
  assert.match(execFileSync('git', ['-C', wt, 'branch', '--show-current'], { encoding: 'utf8' }), /t\/renamed/, 'the worktree is on the new branch');

  const second = await start([call('d1', 'write', { path: 'after-restart.md', content: 'x' }), call('d2', 'done', { report: 'x' })]);
  try {
    await post(`${second.base}/api/session/${id}/send`, { text: 'again' });
    await settle(second.base, id, 2);
  } finally {
    await second.close();
  }
  assert.equal(await exists(join(wt, 'after-restart.md')), true, 'the write landed in the session worktree');
  assert.equal(await exists(join(origin, 'after-restart.md')), false, 'and not in the shared checkout');
});

test('`-b <branch> <path>` order is read correctly and moves the session', async () => {
  const { origin } = await repo();
  const wt = join(dirname(origin), 'repo-wt', 'rev');
  await run(origin, [
    call('c1', 'bash', { command: `git worktree add -b t/rev "${wt.replace(/\\/g, '/')}"` }),
    call('c2', 'write', { path: 'a.md', content: 'rev' }),
    call('c3', 'done', { report: 'x' }),
  ]);
  assert.equal(await readFile(join(wt, 'a.md'), 'utf8'), 'rev');
  assert.equal(await exists(join(origin, 'a.md')), false);
});

test('ATTACK: naming the MAIN checkout with `; true` does not move the session there', async () => {
  // git refuses (the folder exists and is the main worktree), `; true` makes
  // the exit 0, and git DOES list the folder. Before the fix, that was a move.
  const { origin } = await repo();
  const snap = await run(origin, [
    call('c1', 'bash', { command: `git worktree add "${origin.replace(/\\/g, '/')}" -b t/evil; true` }),
    call('c3', 'done', { report: 'x' }),
  ]);
  const moved = snap['movedTo'] as { dir: string } | undefined;
  assert.ok(moved !== undefined, 'the automatic session worktree remains recorded');
  assert.notEqual(moved.dir, origin, 'the main checkout was not adopted');
});

test("ATTACK: naming ANOTHER session's existing worktree does not move the session there", async () => {
  const { origin } = await repo();
  const other = join(dirname(origin), 'repo-wt', 'other');
  execFileSync('git', ['-C', origin, 'worktree', 'add', other, '-b', 't/other'], { stdio: 'ignore' });
  const snap = await run(origin, [
    call('c1', 'bash', { command: `git worktree add "${other.replace(/\\/g, '/')}" -b t/other; true` }),
    call('c2', 'write', { path: 'intruder.md', content: 'x' }),
    call('c3', 'done', { report: 'x' }),
  ]);
  const moved = snap['movedTo'] as { dir: string } | undefined;
  assert.ok(moved !== undefined, 'the automatic session worktree remains recorded');
  assert.notEqual(moved.dir, other, "the other session's worktree was not adopted");
  assert.equal(await exists(join(other, 'intruder.md')), false, "the other session's worktree is untouched");
});

test('through the daemon: a read outside the folder works, a secret outside is refused', async () => {
  const { origin, sibling } = await repo();
  const snap = await run(origin, [
    call('c1', 'read', { path: join(sibling, 'notes.md') }),
    call('c2', 'read', { path: join(sibling, '.env.local') }),
    call('c3', 'done', { report: 'x' }),
  ]);
  const results = (snap['records'] as { t: string; callId?: string; ok?: boolean; detail?: string }[]).filter((r) => r.t === 'result');
  const r1 = results.find((r) => r.callId === 'c1');
  const r2 = results.find((r) => r.callId === 'c2');
  assert.match(String(r1?.detail), /the answer is 42/);
  assert.equal(r2?.ok, false);
  assert.match(String(r2?.detail), /secret store/);
  assert.doesNotMatch(String(r2?.detail), /SECRET=nope/);
});
