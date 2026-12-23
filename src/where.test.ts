/**
 * Where a session is: which branch, and what it has cost.
 *
 * Ten sessions open and the provider chips are identical in all of them. The
 * part that differs -- the name, the branch, the price of this conversation --
 * was not shown anywhere, so "which of these is the one on fix/topaz-refund"
 * could only be answered by reading the transcript.
 *
 * The failure worth guarding against is a header that is confidently wrong:
 * a branch read once and cached while the worktree moved, or a price that is
 * the daemon's total presented as this session's. Both read as fact.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { BranchWatcher } from './branch-watch.ts';
import { revParse } from './merge-resolve.ts';
import { currentBranch, git as ask, headFromFiles } from './worktree.ts';
import { Daemon } from './daemon.ts';
import { Store } from './state.ts';
import type { Provider, Turn } from './providers.ts';

const root = () => mkdtemp(join(tmpdir(), 'senka-where-'));

function git(args: readonly string[], cwd: string): Promise<number> {
  return new Promise((resolve) => {
    const c = spawn('git', [...args], { cwd, windowsHide: true });
    c.on('error', () => resolve(-1));
    c.on('close', (code) => resolve(code ?? -1));
  });
}

/** A real repository with one commit, so the branch is a real branch. */
async function repo(): Promise<string> {
  const dir = await root();
  await git(['init', '-q', '-b', 'main'], dir);
  await git(['config', 'user.email', 'test@example.com'], dir);
  await git(['config', 'user.name', 'Test'], dir);
  await writeFile(join(dir, 'a.txt'), 'x', 'utf8');
  await git(['add', 'a.txt'], dir);
  await git(['commit', '-qm', 'first'], dir);
  return dir;
}

test('the branch of a real repository is read', async () => {
  const dir = await repo();
  assert.equal(await currentBranch(dir), 'main');

  await git(['checkout', '-q', '-b', 'fix/topaz-refund'], dir);
  assert.equal(await currentBranch(dir), 'fix/topaz-refund');
});

test('a detached HEAD says "detached", not a branch name', async () => {
  // The preview worktree lives detached on purpose, so this is not an error --
  // but "detached" and "main" must not read the same. Knowing where the next
  // commit lands is the whole reason to show a branch.
  const dir = await repo();
  await git(['checkout', '-q', '--detach', 'HEAD'], dir);
  assert.equal(await currentBranch(dir), 'detached');
});

test('a directory that is not a repository is null, not a crash', async () => {
  // A header that cannot render because git said no is worse than a header
  // with one field missing.
  assert.equal(await currentBranch(await root()), null);
  assert.equal(await currentBranch(join(await root(), 'does-not-exist')), null);
});

test('HEAD read from files says what git says, in every kind of checkout, and gives way where files do not settle it', async () => {
  const dir = await repo();
  const same = async (where: string): Promise<void> => {
    const head = await headFromFiles(where);
    assert.ok(head !== null, `${where} is settled by its files`);
    const says = (await ask(['rev-parse', '--abbrev-ref', 'HEAD'], where)).text;
    assert.equal('branch' in head ? head.branch : 'HEAD', says);
    if ('commit' in head) assert.equal(await revParse(where, 'HEAD'), (await ask(['rev-parse', 'HEAD'], where)).text);
  };
  await same(dir);
  await mkdir(join(dir, 'sub', 'deep'), { recursive: true });
  await same(join(dir, 'sub', 'deep'));
  await git(['worktree', 'add', '-q', '-b', 'fix/in-tree', join(dir, 'wt')], dir);
  await same(join(dir, 'wt'));
  await git(['pack-refs', '--all'], dir);
  await same(join(dir, 'wt'));
  await git(['checkout', '-q', '--detach'], join(dir, 'wt'));
  await same(join(dir, 'wt'));
  const common = async (where: string): Promise<string> => realpathSync.native((await headFromFiles(where))!.common);
  assert.equal(await common(join(dir, 'wt')), await common(dir), 'a worktree shares its repository');
  assert.equal(await headFromFiles(join(dir, 'gone')), null, 'a deleted folder is not on the branch of its parent');
  const unborn = await root();
  await git(['init', '-q', '-b', 'main'], unborn);
  assert.equal(await headFromFiles(unborn), null, 'git answers for a branch without a commit');
});

test('the branch watch reads a repository once, however many worktrees its sessions are in', async () => {
  const dir = await repo();
  for (const b of ['a', 'b', 'c']) await git(['worktree', 'add', '-q', '-b', b, join(dir, `wt-${b}`)], dir);
  const watcher = new BranchWatcher();
  let reads = 0;
  const read = watcher.readRefs.bind(watcher);
  watcher.readRefs = (repoDir, refs) => (reads++, read(repoDir, refs));
  const sessions = ['a', 'b', 'c'].map((b) => ({ id: b, repoDir: join(dir, `wt-${b}`), branch: b, target: 'main', production: null }));
  assert.deepEqual([...(await watcher.tick(sessions))], []);
  assert.equal(reads, 1);
  await writeFile(join(dir, 'wt-b', 'n.txt'), 'n', 'utf8');
  await git(['add', 'n.txt'], join(dir, 'wt-b'));
  await git(['commit', '-qm', 'moved'], join(dir, 'wt-b'));
  assert.deepEqual([...(await watcher.tick(sessions))], ['b'], 'only the session whose branch moved');
});

// ------------------------------------------------------------ through HTTP

const post = async <T>(url: string, body: unknown): Promise<T> => {
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return (await r.json()) as T;
};

const get = async <T>(url: string): Promise<T> => (await fetch(url).then((r) => r.json())) as T;

interface SessionJson {
  readonly title: string;
  readonly branch: string | null;
  readonly cost: { readonly usd: number; readonly input: number; readonly output: number };
}

const quiet: Provider = {
  id: 'alpha',
  capabilities: [],
  async send(): Promise<Turn> {
    return { text: '', toolCalls: [{ id: 'c1', name: 'done', input: { report: 'ok' } }], stop: 'tools' };
  },
};

test('a session reports its branch, read fresh rather than remembered', async () => {
  // Stored at creation, a branch would name where work landed a week ago. A
  // worktree can be switched under a long-running session, and the header is
  // for knowing where the NEXT commit goes.
  const work = await repo();
  const stateRoot = await root();
  const daemon = new Daemon({ port: 0, stateRoot, providers: [quiet], system: 's' });
  const { port, close } = await daemon.start();
  const base = `http://127.0.0.1:${port}`;

  try {
    const { id } = await post<{ id: string }>(`${base}/api/session`, { title: 't', workDir: work, scope: [] });
    assert.equal((await get<SessionJson>(`${base}/api/session/${id}`)).branch, 'main');

    // Move the worktree under the session.
    await git(['checkout', '-q', '-b', 'feat/something'], work);
    assert.equal(
      (await get<SessionJson>(`${base}/api/session/${id}`)).branch,
      'feat/something',
      'the second read sees the new branch',
    );
  } finally {
    await close();
  }
});

test('an unchanged session branch has no work to publish, including after main moves', async () => {
  const work = await repo();
  assert.equal(await git(['switch', '-c', 'development'], work), 0);
  await writeFile(join(work, 'a.txt'), 'integration work', 'utf8');
  assert.equal(await git(['commit', '-qam', 'integration work'], work), 0);
  const stateRoot = await root();
  const daemon = new Daemon({ port: 0, stateRoot, providers: [], system: 's', mqScriptPath: join(stateRoot, 'mq.ps1') });
  const { port, close } = await daemon.start();
  const base = `http://127.0.0.1:${port}`;
  const watch = () => (Reflect.get(daemon, 'branchWatchTick') as () => Promise<void>).call(daemon);
  try {
    const { id } = await post<{ id: string }>(`${base}/api/session`, { title: 'read-only session', workDir: work, scope: [] });
    assert.equal(await git(['switch', '-c', `wip/session-${id.slice(0, 8)}`], work), 0);
    await watch();
    const rail = async () => {
      const status = await get<{ sessions: { id: string; delivery?: { state: string; text: string } }[] }>(`${base}/api/status`);
      return status.sessions.find((session) => session.id === id)?.delivery;
    };
    assert.equal((await rail())?.state, 'no-work');
    assert.match((await rail())?.text ?? '', /no changes to publish|nema izmena za objavu/i);
    assert.equal(await git(['switch', 'main'], work), 0);
    assert.equal(await git(['commit', '--allow-empty', '-qm', 'unrelated production update'], work), 0);
    assert.equal(await git(['switch', '-'], work), 0);
    await watch();
    const measured = await rail();
    assert.equal(measured?.state, 'no-work');
    assert.match(measured?.text ?? '', /1 commits behind|1 commitova iza/);

    await writeFile(join(work, 'a.txt'), 'session work', 'utf8');
    assert.equal(await git(['commit', '-qam', 'session work'], work), 0);
    assert.equal((await get<{ state: string }>(`${base}/api/session/${id}/branch`)).state, 'committed');
  } finally {
    await close();
  }
});

test('a live primary repo cannot hide a blocked ship in a second repo with landed work', async () => {
  const main = await repo();
  const secondary = await repo();
  const setup = async (dir: string, deployed: boolean) => {
    assert.equal(await git(['branch', 'development'], dir), 0);
    assert.equal(await git(['switch', '-c', 'session-work'], dir), 0);
    await writeFile(join(dir, 'a.txt'), 'session work', 'utf8');
    assert.equal(await git(['commit', '-qam', 'session work'], dir), 0);
    assert.equal(await git(['branch', '-f', 'development', 'HEAD'], dir), 0);
    if (deployed) assert.equal(await git(['branch', '-f', 'main', 'HEAD'], dir), 0);
  };
  await Promise.all([setup(main, true), setup(secondary, false)]);
  const queue = { repoDir: secondary, scriptPath: join(secondary, 'jobq.ps1') };
  const jobs = join(secondary, '.git', 'merge-orchestrator', 'jobs');
  await mkdir(jobs, { recursive: true });
  await writeFile(join(jobs, '0417-ship-it.json'), JSON.stringify({
    jobId: '0417-ship-it', type: 'ship-it', state: 'blocked', branch: 'session-work',
  }), 'utf8');
  const stateRoot = await root();
  const store = new Store(stateRoot);
  const id = await store.create('two repositories', main, []);
  await store.append(id, { t: 'repo', at: new Date().toISOString(), repo: secondary, dir: secondary, branch: 'session-work' });
  const daemon = new Daemon({ port: 0, stateRoot, providers: [], system: 's', jobq: queue, mqScriptPath: join(stateRoot, 'mq.ps1') });
  const { port, close } = await daemon.start();
  const base = `http://127.0.0.1:${port}`;
  const watch = () => (Reflect.get(daemon, 'branchWatchTick') as () => Promise<void>).call(daemon);
  try {
    const bar = () => get<{ state: string; partial: boolean; line: { text: string } }>(`${base}/api/session/${id}/branch`);
    const before = await bar();
    assert.equal(before.state, 'merge-stuck');
    assert.equal(before.partial, true);
    assert.match(before.line.text, /Ship it (to main|ka main-u) (stopped|je stao)/);
    assert.match(before.line.text, /Live in production|Živo u produkciji/);
    const railAfterWatch = async (expected: string) => {
      const deadline = Date.now() + 30_000;
      let delivery: { state: string; partial: boolean } | undefined;
      do {
        await watch();
        const status = await get<{ sessions: { id: string; delivery?: typeof delivery }[] }>(`${base}/api/status`);
        delivery = status.sessions.find((session) => session.id === id)?.delivery;
        if (delivery?.state === expected) return delivery;
        await new Promise((resolve) => setTimeout(resolve, 150));
      } while (Date.now() < deadline);
      assert.fail(`the rail did not reach ${expected}: ${JSON.stringify(delivery)}`);
    };
    assert.equal((await railAfterWatch('merge-stuck')).partial, true);
    assert.equal(await git(['branch', '-f', 'main', 'HEAD'], secondary), 0);
    assert.equal((await railAfterWatch('live')).partial, false);
  } finally {
    await close();
  }
});

test('a session outside a repository reports null rather than failing', async () => {
  const work = await root();
  const stateRoot = await root();
  const daemon = new Daemon({ port: 0, stateRoot, providers: [quiet], system: 's' });
  const { port, close } = await daemon.start();

  try {
    const { id } = await post<{ id: string }>(`http://127.0.0.1:${port}/api/session`, {
      title: 't',
      workDir: work,
      scope: [],
    });
    const snap = await get<SessionJson>(`http://127.0.0.1:${port}/api/session/${id}`);
    assert.equal(snap.branch, null);
    assert.equal(snap.title, 't', 'and the rest of the session still loads');
  } finally {
    await close();
  }
});

test('the cost reported is THIS session, not the daemon total', async () => {
  // The daemon-wide figure already exists in /api/status and is the wrong
  // number to act on: "this conversation has cost $2" is invisible inside a
  // total that includes every other session since the process started.
  //
  // Measured by spending in ONE session and reading both. Two zeros would
  // have proved nothing -- the shape would look right whether the ledger was
  // per session or global.
  const work = await root();
  const stateRoot = await root();

  const spender: Provider = {
    id: 'spender',
    capabilities: [],
    async send(): Promise<Turn> {
      return {
        text: '',
        toolCalls: [{ id: 'c1', name: 'done', input: { report: 'ok' } }],
        stop: 'tools',
        // `model` sits on the Turn, not inside `usage` -- it is what the
        // pricing table is looked up by, and a usage figure with no model
        // attached is counted as unpriced rather than as free.
        usage: { inputTokens: 100_000, outputTokens: 50_000, cachedTokens: 0 },
        model: 'claude-opus-5',
      };
    },
  };

  const daemon = new Daemon({ port: 0, stateRoot, providers: [spender], system: 's' });
  const { port, close } = await daemon.start();
  const base = `http://127.0.0.1:${port}`;

  try {
    const a = await post<{ id: string }>(`${base}/api/session`, { title: 'a', workDir: work, scope: [] });
    const b = await post<{ id: string }>(`${base}/api/session`, { title: 'b', workDir: work, scope: [] });

    await post(`${base}/api/session/${a.id}/send`, { text: 'spend something' });

    const one = await get<SessionJson>(`${base}/api/session/${a.id}`);
    const two = await get<SessionJson>(`${base}/api/session/${b.id}`);

    assert.ok(one.cost.usd > 0, `the session that spent has a cost (got ${one.cost.usd})`);
    assert.equal(two.cost.usd, 0, 'and the one that did not is still zero');
    assert.ok(one.cost.input >= 100_000, 'the tokens are the session\'s own');
  } finally {
    await close();
  }
});
