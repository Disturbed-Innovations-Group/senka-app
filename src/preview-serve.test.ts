/**
 * The preview button starts what is down (preview-serve.ts), per repository.
 *
 * Measured 2026-10-11: pressing preview on a stopped server answered "not
 * answering -- start it first", and the owner had to ask for a start and press
 * again. These tests START real servers (a few lines of node) on free ports and
 * check what the owner would see: it answers, it is the right repository's,
 * and a moved branch is shown after the press, not before the next restart.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync, spawn } from 'node:child_process';
import { createServer } from 'node:net';

import { ensurePreview, loadPreviewSpecs, previewFor, probe, type PreviewSpec } from './preview-serve.ts';
import { Daemon } from './daemon.ts';
import { Store } from './state.ts';

type G = (...args: string[]) => ReturnType<typeof spawnSync>;

async function repo(prefix: string): Promise<{ dir: string; g: G }> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  const g: G = (...args) => spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
  g('init', '-q', '-b', 'main');
  g('config', 'user.email', 't@t');
  g('config', 'user.name', 't');
  g('config', 'commit.gpgsign', 'false');
  // The server the preview runs: answers with the commit it was started on.
  await writeFile(
    join(dir, 'serve.mjs'),
    "import { createServer } from 'node:http';\n" +
      "import { readFileSync } from 'node:fs';\n" +
      "const v = readFileSync('version.txt', 'utf8').trim();\n" +
      "createServer((q, s) => { s.end(v); }).listen(Number(process.env.PREVIEW_TEST_PORT), '127.0.0.1');\n",
    'utf8',
  );
  await writeFile(join(dir, 'version.txt'), 'one', 'utf8');
  g('add', 'serve.mjs', 'version.txt');
  g('commit', '-qm', 'first');
  g('checkout', '-q', '-b', 'development');
  return { dir, g };
}

async function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const s = createServer();
    s.once('error', fail);
    s.listen(0, '127.0.0.1', () => {
      const a = s.address();
      const port = typeof a === 'object' && a !== null ? a.port : 0;
      s.close(() => done(port));
    });
  });
}

function spec(r: { dir: string }, port: number, over: Partial<PreviewSpec> = {}): PreviewSpec {
  return {
    name: 'Test',
    repo: r.dir,
    url: `http://127.0.0.1:${port}/`,
    worktree: join(`${r.dir}-wt`, 'preview'),
    start: [process.execPath, 'serve.mjs'],
    env: { PREVIEW_TEST_PORT: String(port) },
    unsetEnv: [],
    follow: 'development',
    seedState: [],
    startTimeoutMs: 20_000,
    ...over,
  };
}

async function body(url: string): Promise<string> {
  return (await fetch(url)).text();
}

/** Stop whatever this test started, from the record ensurePreview wrote. */
async function stopRecorded(stateDir: string): Promise<void> {
  const { readdir } = await import('node:fs/promises');
  const dir = join(stateDir, 'previews');
  if (!existsSync(dir)) return;
  for (const f of await readdir(dir)) {
    if (!f.endsWith('.json')) continue;
    const rec = JSON.parse(await readFile(join(dir, f), 'utf8')) as { pid: number };
    if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(rec.pid), '/T', '/F']);
    else {
      try {
        process.kill(-rec.pid);
      } catch {
        /* gone */
      }
    }
  }
}

test('config: entries load with ~ expanded and the default preview folder; a bad entry is named, the good one still loads', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-pv-cfg-'));
  const file = join(dir, 'previews.json');
  await writeFile(
    file,
    JSON.stringify({
      previews: [
        { name: 'Good', repo: '~/somewhere/proj', url: 'http://127.0.0.1:7788/', start: ['node', 'x.js'], follow: 'development' },
        { name: 'Broken', repo: '~/x', url: 'not a url', start: ['node'] },
        { name: 'NoStart', repo: '~/y', url: 'http://127.0.0.1:1/' },
        { name: 'BadUnset', repo: '~/z', url: 'http://127.0.0.1:2/', start: ['node'], unsetEnv: 'SENKA_TOKEN' },
      ],
    }),
    'utf8',
  );
  const home = join(dir, 'home');
  const r = await loadPreviewSpecs(file, home);
  assert.equal(r.specs.length, 1);
  const s = r.specs[0] as PreviewSpec;
  assert.equal(s.repo, join(home, 'somewhere', 'proj'));
  assert.equal(s.worktree, join(home, 'somewhere', 'proj-wt', 'preview'), 'the preview folder is <repo>-wt/preview');
  assert.equal(s.follow, 'development');
  assert.match(String(r.problem), /Broken: "not a url" is not a URL/);
  assert.match(String(r.problem), /NoStart: needs/);
  assert.match(String(r.problem), /BadUnset: "unsetEnv" must be a list/, 'a malformed unsetEnv refuses the entry, never reads as []');

  const none = await loadPreviewSpecs(join(dir, 'absent.json'), home);
  assert.deepEqual(none, { specs: [], problem: null }, 'no file is no preview, not a problem');
});

test('the shipped config names a start command for every preview, Senka on its own port', async () => {
  const r = await loadPreviewSpecs(join(process.cwd(), 'config', 'previews.json'), 'H:\\home');
  assert.equal(r.problem, null, String(r.problem));
  const senka = r.specs.find((s) => s.name === 'Senka');
  assert.ok(senka !== undefined, 'Senka has a preview');
  assert.notEqual(new URL(senka.url).port, '7777', 'never the live daemon\'s port');
  assert.equal(senka.follow, 'development', 'it shows development');
  for (const k of ['SENKA_REAL_CLI', 'SENKA_TOKEN', 'SENKA_SUPERVISED']) {
    assert.ok(senka.unsetEnv.includes(k), `the preview does not inherit ${k} from the live daemon`);
  }
  for (const s of r.specs) assert.ok(s.start.length > 0, `${s.name} can be started`);
});

test('an entry matches every folder of its repository, and no other repository', async () => {
  const a = await repo('senka-pv-a-');
  const b = await repo('senka-pv-b-');
  const wt = join(await mkdtemp(join(tmpdir(), 'senka-pv-wt-')), 'x');
  a.g('worktree', 'add', '-q', '-b', 'feat/x', wt);
  const specs = [spec(a, 1)];
  const inWorktree = await previewFor(specs, wt);
  assert.ok(inWorktree !== null && !('error' in inWorktree), 'a worktree of A gets A\'s preview');
  assert.equal(await previewFor(specs, b.dir), null, 'B gets none');
  assert.equal(await previewFor(specs, await mkdtemp(join(tmpdir(), 'senka-pv-plain-'))), null, 'a plain folder gets none');
});

test('a press on a stopped preview STARTS it, makes its folder, and opens it; a second press only opens it', async () => {
  const a = await repo('senka-pv-start-');
  const port = await freePort();
  const stateDir = await mkdtemp(join(tmpdir(), 'senka-pv-state-'));
  const s = spec(a, port);
  try {
    assert.equal(await probe(s.url), false, 'nothing answers before the press');
    const first = await ensurePreview(s, { stateDir, env: process.env });
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.ok(first.ok && first.started, 'this press started it');
    assert.ok(existsSync(s.worktree), 'its folder was made');
    assert.equal(await body(s.url), 'one');

    const second = await ensurePreview(s, { stateDir, env: process.env });
    assert.ok(second.ok && !second.started, 'already up: opened, not started again');
  } finally {
    await stopRecorded(stateDir);
  }
});

test('every start tops up sessions and FINISHED merge records only; a queued job is never copied', async () => {
  const a = await repo('senka-pv-seed-');
  const port = await freePort();
  const stateDir = await mkdtemp(join(tmpdir(), 'senka-pv-state-'));
  const s = { ...spec(a, port), seedState: ['sessions', 'merges'] };
  try {
    await mkdir(join(stateDir, 'sessions'), { recursive: true });
    await mkdir(join(stateDir, 'merges'), { recursive: true });
    await writeFile(join(stateDir, 'sessions', 'old.jsonl'), 'x', 'utf8');
    await writeFile(join(stateDir, 'merges', 'done.json'), JSON.stringify({ state: 'merged' }), 'utf8');
    await writeFile(join(stateDir, 'merges', 'wait.json'), JSON.stringify({ state: 'queued' }), 'utf8');
    const first = await ensurePreview(s, { stateDir, env: process.env });
    assert.ok(first.ok, JSON.stringify(first));
    assert.ok(existsSync(join(s.worktree, 'state', 'merges', 'done.json')), 'finished record copied');
    assert.ok(!existsSync(join(s.worktree, 'state', 'merges', 'wait.json')), 'queued job NOT copied');
    await writeFile(join(stateDir, 'sessions', 'new.jsonl'), 'y', 'utf8');
    await writeFile(join(a.dir, 'version.txt'), 'two', 'utf8');
    a.g('commit', '-qam', 'second');
    const again = await ensurePreview(s, { stateDir, env: process.env });
    assert.ok(again.ok && again.started, JSON.stringify(again));
    assert.ok(existsSync(join(s.worktree, 'state', 'sessions', 'new.jsonl')), 'a session made since the first start arrives');
  } finally {
    await stopRecorded(stateDir);
  }
});

test('after the branch moved, a press moves the folder and RESTARTS the server it started -- the new code shows', async () => {
  const a = await repo('senka-pv-follow-');
  const port = await freePort();
  const stateDir = await mkdtemp(join(tmpdir(), 'senka-pv-state-'));
  const s = spec(a, port);
  try {
    const first = await ensurePreview(s, { stateDir, env: process.env });
    assert.ok(first.ok, JSON.stringify(first));
    assert.equal(await body(s.url), 'one');

    await writeFile(join(a.dir, 'version.txt'), 'two', 'utf8');
    a.g('commit', '-qam', 'second');
    const again = await ensurePreview(s, { stateDir, env: process.env });
    assert.ok(again.ok, JSON.stringify(again));
    assert.ok(again.ok && again.started, 'restarted');
    assert.match(String(again.ok ? again.moved : ''), /moved to the newest development .*1 commit/);
    assert.equal(await body(s.url), 'two', 'the press shows the newest development');
  } finally {
    await stopRecorded(stateDir);
  }
});

test('TODO -471: a folder moved by another hand, with the server still on the old commit, is RESTARTED by the next press', async () => {
  const a = await repo('senka-pv-stale-');
  const port = await freePort();
  const stateDir = await mkdtemp(join(tmpdir(), 'senka-pv-state-'));
  const s = spec(a, port);
  try {
    const first = await ensurePreview(s, { stateDir, env: process.env });
    assert.ok(first.ok, JSON.stringify(first));
    await writeFile(join(a.dir, 'version.txt'), 'two', 'utf8');
    a.g('commit', '-qam', 'second');
    // What the CLI run from another state folder did: the folder is on the tip, the server was not restarted.
    spawnSync('git', ['checkout', '-q', '--detach', 'development'], { cwd: s.worktree });
    assert.equal(await body(s.url), 'one', 'the server still serves the old code');

    const again = await ensurePreview(s, { stateDir, env: process.env });
    assert.ok(again.ok && again.started, JSON.stringify(again));
    assert.equal(await body(s.url), 'two', 'the press shows what the folder holds');
    const third = await ensurePreview(s, { stateDir, env: process.env });
    assert.ok(third.ok && !third.started, 'a server on the folder\'s commit is left alone');
  } finally {
    await stopRecorded(stateDir);
  }
});

test('a server this module did not start is never killed: it is opened as it is, and that is said', async () => {
  const a = await repo('senka-pv-foreign-');
  const port = await freePort();
  const stateDir = await mkdtemp(join(tmpdir(), 'senka-pv-state-'));
  const s = spec(a, port);
  // The folder exists on the first commit; development then moves on.
  a.g('worktree', 'add', '-q', '--detach', s.worktree, 'development');
  await writeFile(join(a.dir, 'version.txt'), 'two', 'utf8');
  a.g('commit', '-qam', 'second');
  const theirs = spawn(process.execPath, ['serve.mjs'], { cwd: s.worktree, env: { ...process.env, PREVIEW_TEST_PORT: String(port) } });
  try {
    for (let i = 0; i < 100 && !(await probe(s.url)); i++) await new Promise((r) => setTimeout(r, 100));
    const r = await ensurePreview(s, { stateDir, env: process.env });
    assert.ok(r.ok && !r.started, JSON.stringify(r));
    assert.match(r.ok ? r.notes.join(' ') : '', /not started by Senka, so it was not restarted/);
    assert.equal(theirs.exitCode, null, 'their server still runs');
  } finally {
    theirs.kill();
  }
});

test('a server that dies on start is reported with its own words, never as "not answering"', async () => {
  const a = await repo('senka-pv-dies-');
  const port = await freePort();
  const stateDir = await mkdtemp(join(tmpdir(), 'senka-pv-state-'));
  const s = spec(a, port, { start: [process.execPath, '-e', "console.error('boom: no config'); process.exit(3)"] });
  const r = await ensurePreview(s, { stateDir, env: process.env });
  assert.equal(r.ok, false);
  assert.match(r.ok ? '' : r.error, /exited \(code 3\) before answering: boom: no config/);
});

test('the daemon: POST /api/preview/open starts the session\'s repository preview; GET only probes it', async () => {
  const a = await repo('senka-pv-daemon-');
  const port = await freePort();
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-pv-dstate-'));
  const s = spec(a, port);
  const daemon = new Daemon({ port: 0, stateRoot, providers: [], system: 'test', previews: [s] });
  const { port: dport, close } = await daemon.start();
  const base = `http://127.0.0.1:${dport}`;
  try {
    const sid = await new Store(stateRoot).create('pv', a.dir, []);
    const before = (await (await fetch(`${base}/api/preview?session=${sid}`)).json()) as Record<string, unknown>;
    assert.equal(before['url'], s.url, 'the repository\'s own address');
    assert.equal(before['up'], false, 'GET does not start anything');

    const opened = (await (await fetch(`${base}/api/preview/open?session=${sid}`, { method: 'POST', body: '{}' })).json()) as Record<string, unknown>;
    assert.equal(opened['up'], true, JSON.stringify(opened));
    assert.equal(opened['started'], true);
    assert.equal(await body(s.url), 'one');
  } finally {
    await close();
    await stopRecorded(stateRoot);
  }
});

test('the daemon: a repository with no entry gets "no preview is configured", never the fallback address', async () => {
  const a = await repo('senka-pv-own-');
  const other = await repo('senka-pv-other-');
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-pv-dstate-'));
  const fallback = 'https://localhost:9/';
  // previews lists only `a`; the session lives in `other`; previewUrl is the fixed fallback.
  const daemon = new Daemon({ port: 0, stateRoot, providers: [], system: 'test', previews: [spec(a, await freePort())], previewUrl: fallback, previewWorktree: 'preview' });
  const { port: dport, close } = await daemon.start();
  const base = `http://127.0.0.1:${dport}`;
  try {
    const sid = await new Store(stateRoot).create('pv', other.dir, []);
    const get = (await (await fetch(`${base}/api/preview?session=${sid}`)).json()) as Record<string, unknown>;
    const post = (await (await fetch(`${base}/api/preview/open?session=${sid}`, { method: 'POST', body: '{}' })).json()) as Record<string, unknown>;
    for (const r of [get, post]) {
      assert.equal(r['url'], null, JSON.stringify(r));
      assert.match(String(r['error']), /no preview is configured for this repository/);
      assert.ok(!JSON.stringify(r).includes(fallback));
    }
  } finally {
    await close();
  }
});
