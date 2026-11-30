// A pasted PR or issue finds the sessions linked to it (docs/PLAN-github-pr-i-issue.md, part 14).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { githubLinkFromOutput, linksOf, parseGithubRef, sessionsForRef } from './github-ref.ts';
import { Store } from './state.ts';
import { git } from './worktree.ts';

test('every shape of a reference, and nothing else', () => {
  assert.deepEqual(parseGithubRef('#123'), { repo: null, number: 123 });
  assert.deepEqual(parseGithubRef('42'), { repo: null, number: 42 });
  assert.deepEqual(parseGithubRef('o/r#7'), { repo: 'o/r', number: 7 });
  assert.deepEqual(parseGithubRef('o/r/pull/7'), { repo: 'o/r', number: 7, kind: 'pr' });
  assert.deepEqual(parseGithubRef('https://github.com/o/r/pull/7/files'), { repo: 'o/r', number: 7, kind: 'pr' });
  assert.deepEqual(parseGithubRef('https://github.com/o/r/issues/9'), { repo: 'o/r', number: 9, kind: 'issue' });
  for (const bad of ['', 'o/r#0', '#-1', '../x#3', 'https://gitlab.com/o/r/pull/7', 'o/r#99999999999', 'hello', '../../etc/pull/1']) {
    assert.equal(parseGithubRef(bad), null, bad);
  }
  assert.deepEqual(githubLinkFromOutput('Creating pull request...\nhttps://github.com/o/r/pull/12\n'), { repo: 'o/r', number: 12 });
  assert.equal(githubLinkFromOutput('see https://github.com/o/r/issues/12'), null, 'only a pull URL');
});

test('links come from the log, an old cloud review by its title, and the ref finds them', () => {
  const recs = [{ t: 'github', at: 'a', repo: 'o/r', number: 3, kind: 'pr', role: 'opened' }, { t: 'github', at: 'b', repo: 'o/r', number: 3, kind: 'pr', role: 'opened' }];
  assert.deepEqual(linksOf(recs, 'anything'), [{ repo: 'o/r', number: 3, kind: 'pr', role: 'opened' }]);
  assert.deepEqual(linksOf([], '☁ Review x/y#5'), [{ repo: 'x/y', number: 5, kind: 'pr', role: 'reviewed' }]);
  const sessions = [{ id: 'a', github: linksOf(recs, '') }, { id: 'b', github: linksOf([], '☁ Review x/y#3') }, { id: 'c' }];
  assert.deepEqual(sessionsForRef(sessions, { repo: 'O/R', number: 3 }).map((s) => s.id), ['a']);
  assert.deepEqual(sessionsForRef(sessions, { repo: null, number: 3 }).map((s) => s.id), ['a', 'b'], 'a bare number matches every repository');
});

test('Store.list carries the links after a rename', async () => {
  const root = await mkdtemp(join(tmpdir(), 'senka-ghref-'));
  try {
    await mkdir(join(root, 'sessions'), { recursive: true });
    const lines = [
      { t: 'session', at: '2026-11-28T10:00:00.000Z', id: 'a', title: 'T', workDir: root, scope: [] },
      { t: 'github', at: '2026-11-28T10:00:01.000Z', repo: 'o/r', number: 8, kind: 'pr', role: 'opened' },
      { t: 'rename', at: '2026-11-28T10:00:02.000Z', title: 'Something else' },
    ];
    await writeFile(join(root, 'sessions', 'a.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
    const row = (await new Store(root).list()).find((r) => r.id === 'a');
    assert.deepEqual(row?.github, [{ repo: 'o/r', number: 8, kind: 'pr', role: 'opened' }]);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('the local route finds the linked repo and number after a rename', async () => {
  const { Daemon } = await import('./daemon.ts');
  const root = await mkdtemp(join(tmpdir(), 'senka-ghroute-'));
  const daemon = new Daemon({ port: 0, stateRoot: root, providers: [], system: 'test system' });
  const { port, close } = await daemon.start();
  try {
    const store = new Store(root);
    const id = await store.create('Review', root, []);
    const at = new Date().toISOString();
    await store.append(id, { t: 'github', at, repo: 'o/r', number: 8, kind: 'pr', role: 'reviewed' });
    await store.append(id, { t: 'rename', at, title: 'Renamed' });
    await store.create('☁ Review o/r#8', root, []);
    const search = (ref: string) => fetch(`http://127.0.0.1:${port}/api/sessions/github?ref=${encodeURIComponent(ref)}`);
    for (const ref of ['o/r#8', '#8']) {
      const result = await search(ref);
      assert.equal(result.status, 200);
      assert.deepEqual(await result.json(), {
        ref: parseGithubRef(ref),
        sessions: [{ id, title: 'Renamed', role: 'reviewed' }],
      });
    }
    assert.deepEqual(await (await search('x/r#8')).json(), { ref: parseGithubRef('x/r#8'), sessions: [] });
    assert.equal((await search('o/r#0')).status, 400);

    const cloud = Reflect.get(daemon, 'cloud') as { invoke: (route: string, body: unknown) => Promise<unknown> };
    cloud.invoke = async (route, body) => {
      assert.equal(route, 'github-gateway/pr-ref');
      assert.deepEqual(body, { repo: 'o/r', number: 8 });
      return { head: { repo: 'fork/r', branch: 'feature' } };
    };
    async function makeRepo(name: string, remote: string) {
      const dir = join(root, name);
      await mkdir(dir);
      for (const args of [['init', '-b', 'feature'], ['remote', 'add', 'origin', remote]]) {
        const result = await git(args, dir);
        assert.equal(result.code, 0, result.text);
      }
      return store.create(name, dir, []);
    }
    const fork = await makeRepo('Fork', 'git@github.com:fork/r.git');
    await makeRepo('Base', 'https://github.com/o/r.git');
    const match = await search('o/r/pull/8');
    assert.deepEqual(await match.json(), {
      ref: parseGithubRef('o/r/pull/8'),
      sessions: [{ id, title: 'Renamed', role: 'reviewed' }, { id: fork, title: 'Fork', role: 'branch' }],
    });
    cloud.invoke = async () => { throw new Error('gateway unavailable'); };
    assert.deepEqual(await (await search('o/r/pull/8')).json(), {
      ref: parseGithubRef('o/r/pull/8'),
      sessions: [{ id, title: 'Renamed', role: 'reviewed' }],
      branchError: 'the pull request branch could not be checked: gateway unavailable',
    });
  } finally {
    await close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('an echoed URL and the text gh pr create do not link the session', async () => {
  const { execute } = await import('./tools.ts');
  const work = await mkdtemp(join(tmpdir(), 'senka-ghpr-'));
  try {
    const got: { repo: string; number: number }[] = [];
    const ctx = {
      workDir: work,
      scope: [],
      githubLink: (link: { repo: string; number: number }) => { got.push(link); },
    };
    const skipped = await execute({ tool: 'bash', input: { command: 'echo https://github.com/o/r/pull/12 || gh pr create' } }, ctx);
    assert.equal(skipped.ok, true);
    assert.deepEqual(got, [], 'a skipped gh command does not create a link');
    const failed = await execute({ tool: 'bash', input: { command: 'echo https://github.com/o/r/pull/13; exit 3 # gh pr create' } }, ctx);
    assert.equal(failed.ok, false);
    assert.deepEqual(got, [], 'a failed shell command does not create a link');
  } finally {
    await rm(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('the rail filters by a pasted PR and opens a single hit', async () => {
  const app = await readFile(new URL('../web/app.js', import.meta.url), 'utf8');
  assert.match(app, /const linked = githubLinked\(sessions, ref\)/);
  assert.match(app, /\/api\/sessions\/github\?ref=/);
  assert.match(app, /if \(linked\.length === 1 && linked\[0\]\.id !== state\.sessionId\) void openSession\(linked\[0\]\.id\)/);
  assert.match(app, /Nijedna sesija nije vezana za/);
});
