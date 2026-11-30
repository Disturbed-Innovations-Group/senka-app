/**
 * Auto-commit: when a turn ends with this session's work loose, the daemon
 * has the worker commit it -- by default, until the owner switches the session
 * to manual.
 *
 * Asked for 2026-09-26: the owner pressed the commit button after every piece
 * of work, and work never committed is never merged. The claims under test are
 * about WHEN a commit turn is started, so every test counts commit turns in
 * the session's own log, on a real git repository.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

import { Daemon, COMMIT_INSTRUCTION, AUTO_COMMIT_BY } from './daemon.ts';
import type { Message, Provider, Turn } from './providers.ts';

type Rec = { t: string; text?: string; by?: string };

function git(dir: string, ...args: string[]) {
  return spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
}

/** A repository with `main` and `development`, checked out on `branch`. */
async function repo(branch: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'senka-ac-'));
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 't@t');
  git(dir, 'config', 'user.name', 't');
  git(dir, 'config', 'commit.gpgsign', 'false');
  await writeFile(join(dir, 'README.md'), 'x\n', 'utf8');
  git(dir, 'add', 'README.md');
  git(dir, 'commit', '-qm', 'init');
  git(dir, 'branch', 'development');
  if (branch !== 'main') git(dir, 'checkout', '-q', '-B', branch);
  return dir;
}

/**
 * A worker that writes one file per ordinary turn and never commits -- so the
 * work stays loose after the commit turn too, which is exactly when a guard on
 * the dirty count would loop.
 */
function worker(): { provider: Provider; commitTurnsSeen: () => number } {
  let n = 0;
  let commits = 0;
  const provider: Provider = {
    id: 'claude',
    capabilities: ['shell', 'repo', 'write', 'judgement'],
    async send(messages: readonly Message[], _tools, system): Promise<Turn> {
      if (system.startsWith('You are the supervisor')) {
        return { text: 'VERDICT: PASS', toolCalls: [], stop: 'end' };
      }
      const last = messages[messages.length - 1];
      if (last?.role === 'tool') {
        return { text: '', toolCalls: [{ id: `d${n}`, name: 'done', input: { report: 'done' } }], stop: 'tools' };
      }
      const asked = [...messages].reverse().find((m) => m.role === 'user')?.content ?? '';
      if (String(asked).includes('Commit the work on this branch')) {
        commits++;
        return { text: '', toolCalls: [{ id: `c${commits}`, name: 'done', input: { report: 'left it loose on purpose' } }], stop: 'tools' };
      }
      n++;
      return { text: '', toolCalls: [{ id: `w${n}`, name: 'write', input: { path: `out${n}.txt`, content: `v${n}\n` } }], stop: 'tools' };
    },
  };
  return { provider, commitTurnsSeen: () => commits };
}

async function session(work: string, provider: Provider, opts: { supervise?: boolean } = {}) {
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-ac-state-'));
  const daemon = new Daemon({
    port: 0,
    stateRoot,
    providers: [provider],
    ...(opts.supervise === true ? { supervisors: [provider] } : {}),
    system: 't',
  });
  const { port, close } = await daemon.start();
  const base = `http://127.0.0.1:${port}`;
  const post = async (u: string, b: unknown) =>
    (await (await fetch(`${base}${u}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) })).json()) as Record<string, unknown>;
  // proveBeforeDone off: these repositories have nothing to build, and the
  // proof gate is not what is under test.
  const { id } = (await post('/api/session', { title: 't', seedMessage: 'do the test work', goal: 'Do the test work', doneWhen: 'The requested file state is verified', workDir: work, scope: [], proveBeforeDone: false })) as { id: string };
  const snapshot = async () => (await (await fetch(`${base}/api/session/${id}`)).json()) as { records: Rec[]; workDir: string; movedTo?: { dir: string } };
  const records = async () => (await snapshot()).records;
  const workDir = async () => (await snapshot()).movedTo?.dir ?? work;
  return { id, post, records, workDir, close };
}

const commitTurns = (rs: readonly Rec[]) => rs.filter((r) => r.t === 'user' && r.text === COMMIT_INSTRUCTION);

test('a turn that leaves work loose is followed by exactly one commit turn, and that one starts no other', async () => {
  const work = await repo('feat/x');
  const w = worker();
  const s = await session(work, w.provider);
  try {
    await s.post(`/api/session/${s.id}/send`, { text: 'write the file' });
    const commits = commitTurns(await s.records());
    assert.equal(commits.length, 1, 'one commit turn');
    assert.equal(commits[0]?.by, AUTO_COMMIT_BY, 'and the transcript says it was automatic');
    assert.equal(w.commitTurnsSeen(), 1, 'the worker was asked once');
    // The work is still loose (the worker declined), and still nothing loops.
    assert.ok(String(git(await s.workDir(), 'status', '--porcelain').stdout).trim() !== '', 'still loose in the session worktree');
  } finally {
    await s.close();
  }
});

/**
 * The 2026-10-01 incident, small: a worker writes its file, then circles on
 * reading one unchanged file until the stall guard ends the run. That run did
 * not finish the work, so no commit turn may follow -- and the loose file is
 * NAMED instead of silently left (or committed under an "auto-commit" line).
 */
test('a run the stall guard ended starts no commit turn, and names the file it left loose', async () => {
  const work = await repo('feat/x');
  let commits = 0;
  let reads = 0;
  const provider: Provider = {
    id: 'claude',
    capabilities: ['shell', 'repo', 'write', 'judgement'],
    async send(messages: readonly Message[]): Promise<Turn> {
      const asked = [...messages].reverse().find((m) => m.role === 'user')?.content ?? '';
      if (String(asked).includes('Commit the work on this branch')) {
        commits++;
        return { text: '', toolCalls: [{ id: `c${commits}`, name: 'done', input: { report: 'committed' } }], stop: 'tools' };
      }
      const wrote = messages.some((m) => m.role === 'tool' && JSON.stringify(m).includes('half.txt'));
      if (!wrote) {
        return { text: '', toolCalls: [{ id: 'w1', name: 'write', input: { path: 'half.txt', content: 'half\n' } }], stop: 'tools' };
      }
      reads++;
      return { text: '', toolCalls: [{ id: `r${reads}`, name: 'read', input: { path: 'README.md' } }], stop: 'tools' };
    },
  };
  const s = await session(work, provider);
  try {
    await s.post(`/api/session/${s.id}/send`, { text: 'write the file' });
    const rs = (await s.records()) as (Rec & { status?: string; report?: string; provider?: string })[];
    const last = rs.filter((r) => r.t === 'outcome' && r.provider === 'claude').at(-1);
    assert.equal(last?.status, 'failed', `the run ended by the stall guard (outcomes: ${JSON.stringify(rs.filter((r) => r.t === 'outcome'))})`);
    assert.equal(commitTurns(rs).length, 0, 'no commit turn after a run that did not finish');
    assert.equal(commits, 0, 'the worker was never asked to commit');
    const note = rs.find((r) => r.t === 'outcome' && r.status === 'auto-commit-skipped');
    assert.ok(note !== undefined, 'the skip is said, not silent');
    assert.match(String(note?.report), /half\.txt/, 'and names the file left loose');
    assert.match(String(note?.report), /not done/, 'and says the request is not done');
    assert.match(String(git(await s.workDir(), 'status', '--porcelain').stdout), /half\.txt/, 'the file is still in the session worktree, uncommitted');
  } finally {
    await s.close();
  }
});

test('a rule-matched scratch artefact starts no empty commit turn', async () => {
  const work = await repo('feat/x');
  let writes = 0;
  const provider: Provider = {
    id: 'claude', capabilities: ['shell', 'repo', 'write', 'judgement'],
    async send(messages): Promise<Turn> {
      if (messages.at(-1)?.role === 'tool') return { text: '', toolCalls: [{ id: 'd1', name: 'done', input: { report: 'done' } }], stop: 'tools' };
      writes++;
      return { text: '', toolCalls: [{ id: 'w1', name: 'write', input: { path: 'tmp-frames/frame.png', content: 'preview' } }], stop: 'tools' };
    },
  };
  const s = await session(work, provider);
  try {
    await s.post(`/api/session/${s.id}/send`, { text: 'make a preview' });
    const rs = await s.records();
    assert.equal(commitTurns(rs).length, 0);
    assert.equal(writes, 1);
    assert.match(String(git(await s.workDir(), 'status', '--porcelain', '--untracked-files=all').stdout), /tmp-frames\/frame\.png/);
  } finally { await s.close(); }
});

test('switched to manual: no commit turn', async () => {
  const work = await repo('feat/x');
  const w = worker();
  const s = await session(work, w.provider);
  try {
    const m = await s.post(`/api/session/${s.id}/mode`, { autoCommit: false });
    assert.equal(m['autoCommit'], false);
    assert.equal(m['planOnly'], false, 'the other switch is reported, untouched');
    await s.post(`/api/session/${s.id}/send`, { text: 'write the file' });
    assert.equal(commitTurns(await s.records()).length, 0);
  } finally {
    await s.close();
  }
});

test('switching auto-commit never moves plan mode, and the reverse', async () => {
  const work = await repo('feat/x');
  const s = await session(work, worker().provider);
  try {
    await s.post(`/api/session/${s.id}/mode`, { planOnly: true });
    const a = await s.post(`/api/session/${s.id}/mode`, { autoCommit: false });
    assert.deepEqual([a['planOnly'], a['autoCommit']], [true, false]);
    const b = await s.post(`/api/session/${s.id}/mode`, { planOnly: false });
    assert.deepEqual([b['planOnly'], b['autoCommit']], [false, false], 'turning plan mode off kept manual');
    const bad = await s.post(`/api/session/${s.id}/mode`, { autoCommit: 'false' });
    assert.equal(bad['ok'], false, 'a string is refused, not read as truthy');
  } finally {
    await s.close();
  }
});

test('a session started on the integration branch moves to its own branch before auto-commit', async () => {
  const work = await repo('development');
  const w = worker();
  const s = await session(work, w.provider);
  try {
    await s.post(`/api/session/${s.id}/send`, { text: 'write the file' });
    assert.equal(commitTurns(await s.records()).length, 1, 'the session worktree is on its own feature branch');
    assert.notEqual(await s.workDir(), work, 'the integration checkout stays untouched');
  } finally {
    await s.close();
  }
});

test('a session started on the default branch moves to its own branch before auto-commit', async () => {
  const src = await repo('main');
  const clone = await mkdtemp(join(tmpdir(), 'senka-ac-clone-'));
  git(clone, 'clone', '-q', src, '.');
  git(clone, 'config', 'user.email', 't@t');
  git(clone, 'config', 'user.name', 't');
  git(clone, 'branch', 'development', 'origin/development');
  assert.equal(String(git(clone, 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD').stdout).trim(), 'origin/main');
  const w = worker();
  const s = await session(clone, w.provider);
  try {
    await s.post(`/api/session/${s.id}/send`, { text: 'write the file' });
    assert.equal(commitTurns(await s.records()).length, 1, 'the session worktree is on its own feature branch');
    assert.notEqual(await s.workDir(), clone, 'the default-branch checkout stays untouched');
  } finally {
    await s.close();
  }
});

test('a supervisor fix round comes first; the commit follows it, once', async () => {
  const work = await repo('feat/x');
  let review = 0;
  const base = worker().provider;
  const provider: Provider = {
    ...base,
    async send(messages, tools, system) {
      if (system.startsWith('You are the supervisor')) {
        const prompt = String(messages[0]?.content ?? '');
        if (prompt.includes('Give the agent its DIRECTION')) {
          return { text: 'VERDICT: PROCEED\nDIRECTION: start with src/a.ts\nRISKS: auth\nPROOF: a test', toolCalls: [], stop: 'end' };
        }
        review++;
        return { text: review === 1 ? 'VERDICT: FIX\n1. add a test for the auth check' : 'VERDICT: PASS', toolCalls: [], stop: 'end' };
      }
      return base.send(messages, tools, system);
    },
  };
  const s = await session(work, provider, { supervise: true });
  try {
    await s.post(`/api/session/${s.id}/send`, { text: 'fix the auth check in src/a.ts' });
    const users = (await s.records()).filter((r) => r.t === 'user');
    assert.ok(review >= 1, 'the work was reviewed');
    const fixAt = users.findIndex((r) => r.by === 'supervisor');
    const commitAt = users.findIndex((r) => r.text === COMMIT_INSTRUCTION);
    assert.ok(fixAt > 0, 'a fix round ran');
    assert.ok(commitAt > fixAt, `the commit came after the fix round (fix ${fixAt}, commit ${commitAt})`);
    assert.equal(commitTurns(users).length, 1, 'once, not once per round');
  } finally {
    await s.close();
  }
});
