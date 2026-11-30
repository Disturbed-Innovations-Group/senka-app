/**
 * Merging the work done in a second repository goes through the SAME merge
 * queue as every merge -- no shortcut, and no mix-up between two repositories
 * whose session branches share one name. No approval names the repository
 * first (owner, 2026-11-23: the fence is only on secrets).
 *
 * The road (tools.ts submit_merge -> daemon.ts mqRouteInRepo -> mqRouteFor
 * -> enqueueMerge -> MergeQueue): submit_merge names the repository in `repo`;
 * the daemon builds that repository's route the way it builds the session's
 * own, from the named folder -- the declared integration branch is read THERE
 * -- and enqueueMerge reads the repository's identity, root and tip from the
 * folder that holds the branch. Measured here on a real daemon: the job
 * carries B's identity, B's worktree, B's integration branch and the
 * session's branch at the commit made there -- while B's integration branch
 * itself, a repository without that branch, and the same call without `repo`
 * put nothing of B's in the queue.
 *
 * The mq.ps1 path is a fake, as in held-submit-merge.test.ts: what is measured
 * is the job the queue was handed, not its landing (merge-e2e.test.ts).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';

import { Daemon } from './daemon.ts';
import { pathKey } from './path-key.ts';
import { repoIdentity } from './worktree.ts';
import type { Message, Provider, Turn } from './providers.ts';

type Call = { name: string; input: Record<string, unknown> };
type Rec = { t: string; status?: string; provider?: string };
type Job = { id: string; repo: string; root: string; where: string; sessionId: string; branch: string; tip: string; target: string; state: string };

function git(dir: string, ...args: string[]): string {
  const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8', env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } });
  return `${r.stdout ?? ''}${r.stderr ?? ''}`.trim();
}

/**
 * A repository with one commit on `main`, in its own parent (so `<repo>-wt`
 * lands beside it). `development` makes it the session's own shape; `origin`
 * gives it a bare origin whose HEAD declares `main` -- the shape in which a
 * repository without `development` declares its integration branch.
 */
async function repo(prefix: string, name: string, shape: { development?: boolean; origin?: boolean }): Promise<string> {
  const parent = await mkdtemp(join(tmpdir(), prefix));
  const dir = join(parent, name);
  await mkdir(dir);
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 't@t');
  git(dir, 'config', 'user.name', 't');
  git(dir, 'config', 'commit.gpgsign', 'false');
  git(dir, 'config', 'core.autocrlf', 'false');
  await writeFile(join(dir, 'README.md'), `${name}\n`, 'utf8');
  git(dir, 'add', 'README.md');
  git(dir, 'commit', '-qm', 'init');
  if (shape.origin === true) {
    const bare = join(await mkdtemp(join(tmpdir(), `${prefix}origin-`)), 'origin.git');
    spawnSync('git', ['clone', '-q', '--bare', dir, bare]);
    git(dir, 'remote', 'add', 'origin', bare);
    git(dir, 'fetch', '-q', 'origin');
    git(dir, 'remote', 'set-head', 'origin', 'main');
  }
  if (shape.development === true) git(dir, 'checkout', '-q', '-b', 'development');
  return dir;
}

/**
 * On a user message: the four submit_merge calls. After a tool answer: the
 * next call, or done. Every tool answer is kept in `heard`.
 */
function worker(c: string, wt: () => string, branch: () => string, heard: string[]): Provider {
  let n = 0;
  let merges: Call[] | null = null;
  const finish: Call = { name: 'done', input: { report: 'finished' } };
  return {
    id: 'claude',
    capabilities: ['shell', 'repo', 'write', 'judgement'],
    async send(messages: readonly Message[]): Promise<Turn> {
      const last = messages[messages.length - 1];
      n++;
      const one = (call: Call): Turn => ({ text: '', toolCalls: [{ id: `c${n}`, name: call.name, input: call.input }], stop: 'tools' });
      if (last?.role === 'tool') {
        heard.push(String(last.content ?? ''));
        return one(merges === null ? finish : (merges.shift() ?? finish));
      }
      merges = [
        // 1. the other repository, named by its worktree
        { name: 'submit_merge', input: { branch: branch(), repo: wt() } },
        // 2. its integration branch itself
        { name: 'submit_merge', input: { branch: 'main', repo: wt() } },
        // 3. a repository that has no such branch
        { name: 'submit_merge', input: { branch: branch(), repo: c } },
        // 4. no `repo`: the session's own repository
        { name: 'submit_merge', input: { branch: branch() } },
      ];
      return one(merges.shift()!);
    },
  };
}

test("submit_merge with `repo` hands another repository's branch to Senka's merge queue under THAT repository; nothing else puts B in the queue", async () => {
  const a = await repo('senka-rrm-a-', 'mine', { development: true });
  const b = await repo('senka-rrm-b-', 'other', { origin: true });
  const c = await repo('senka-rrm-c-', 'third', { origin: true });
  let sid = '';
  const wt = () => join(dirname(b), `${basename(b)}-wt`, `session-${sid.slice(0, 8)}`);
  const branch = () => `wip/session-${sid.slice(0, 8)}`;
  const heard: string[] = [];

  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-rrm-state-'));
  const daemon = new Daemon({ port: 0, stateRoot, providers: [worker(c, wt, branch, heard)], system: 't', mqScriptPath: join(stateRoot, 'no-mq.ps1') });
  const { port, close } = await daemon.start();
  const base = `http://127.0.0.1:${port}`;
  const post = async (u: string, body: unknown) =>
    (await (await fetch(`${base}${u}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).json()) as Record<string, unknown>;
  const get = async <T>(u: string) => (await (await fetch(`${base}${u}`)).json()) as T;
  try {
    sid = ((await post('/api/session', { title: 'queue fix', workDir: a, scope: [], proveBeforeDone: false })) as { id: string }).id;
    // No commit or merge turn of the daemon's own after `done`: only the
    // worker's four calls may put anything in the queue.
    await post(`/api/session/${sid}/mode`, { autoCommit: false, autoMerge: false });

    // The session's own worktree in B and the work committed there (by hand here, to keep the fixture short).
    git(b, 'worktree', 'add', '-q', wt(), '-b', branch(), 'main');
    assert.ok(existsSync(wt()), 'the worktree in B exists');
    await writeFile(join(wt(), 'fix.txt'), 'the fix\n', 'utf8');
    git(wt(), 'add', 'fix.txt');
    git(wt(), 'commit', '-qm', 'fix: the queue');
    const tip = git(wt(), 'rev-parse', 'HEAD');
    const bMain = git(b, 'rev-parse', 'main');
    assert.notEqual(tip, bMain, 'the branch is ahead of main');

    // The turn: the four submit_merge calls.
    await post(`/api/session/${sid}/send`, { text: 'merge it' });
    const recs = await get<{ records: Rec[] }>(`/api/session/${sid}`);
    // The turn's OWN ending. The queued job stops on the fake mq.ps1 path --
    // at once where PowerShell is missing -- and the daemon then writes a
    // `merge-failed` outcome (provider 'merge') into the session, after the
    // turn's own; measured 2026-10-19 on the Linux worker under load, where
    // it was the last outcome and this read as the turn not finishing.
    assert.equal(recs.records.filter((r) => r.t === 'outcome' && r.provider !== 'merge').pop()?.status, 'done');
    assert.equal(heard.length, 4, 'four merge answers');
    const [viaRepo, integration, otherRepo, noRepo] = heard as [string, string, string, string];

    // 1. Named by its worktree: queued, into B's declared integration branch.
    const m = /queued the merge of (\S+) into (\S+) as job ([0-9a-f-]+)/.exec(viaRepo);
    assert.ok(m !== null, viaRepo);
    assert.equal(m[1], branch());
    assert.equal(m[2], 'main');
    const job = await get<Job>(`/api/merge-jobs/${m[3]}`);
    const idB = await repoIdentity(b);
    const idA = await repoIdentity(a);
    assert.ok('repo' in idB && 'repo' in idA);
    assert.notEqual(idA.repo, idB.repo, 'two repositories');
    assert.equal(job.repo, idB.repo, "the job is B's, by identity");
    assert.equal(job.branch, branch());
    assert.equal(job.target, 'main', "B's integration branch, read in B -- not A's development");
    assert.equal(pathKey(job.where, a), pathKey(wt(), a), 'merged from the worktree, which holds the branch');
    assert.equal(job.tip, tip, 'at the commit made there');
    assert.equal(job.sessionId, sid);

    // 2. B's integration branch itself: refused, as the panel's route refuses it.
    assert.match(integration, /main is the integration branch itself/);

    // 3. C, which has no such branch: nothing queued -- and not merged in the
    // session's own repository by mistake.
    assert.doesNotMatch(otherRepo, /as job/, otherRepo);

    // 4. Without `repo`: the session's own repository (A, into development),
    // where no such branch exists -- B is never reached.
    assert.doesNotMatch(noRepo, /into main/);
    assert.doesNotMatch(noRepo, /as job/, noRepo);

    // Of everything the queue was handed, exactly one job is B's.
    const ids = heard.flatMap((h) => [...h.matchAll(/as job ([0-9a-f-]+)/g)].map((x) => x[1]!));
    assert.deepEqual(ids, [job.id]);

    // Queueing merged nothing by itself: B's main checkout is as it was.
    assert.equal(git(b, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main');
    assert.equal(git(b, 'rev-parse', 'main'), bMain);
  } finally {
    await close();
  }
});
