import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { git } from './worktree.ts';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StartupClock } from './startup-clock.ts';
import { Store } from './state.ts';
import { Daemon } from './daemon.ts';
import type { Provider } from './providers.ts';

test('every phase line carries a time, its own duration and the total since process start', () => {
  const lines: string[] = [];
  let t = Date.parse('2026-10-03T12:00:00Z');
  // The process had already lived 2 s (module loading) when the clock was made.
  const clock = new StartupClock((l) => lines.push(l), () => t, 2_000);
  t += 100; clock.mark('people loaded');
  t += 6_000; clock.mark('desktop switches restored (900 sessions)');
  t += 50; clock.mark('listening');
  assert.equal(lines[0], 'startup 2026-10-03T12:00:00.100Z +2100ms (2100ms since process start): people loaded');
  assert.equal(lines[1], 'startup 2026-10-03T12:00:06.100Z +6000ms (8100ms since process start): desktop switches restored (900 sessions) -- SLOW');
  assert.doesNotMatch(lines[2]!, /SLOW/);
  const r = clock.report();
  assert.equal(r.totalMs, 8150);
  assert.deepEqual(r.slowest, { phase: 'desktop switches restored (900 sessions)', ms: 6000 });
  assert.equal(r.phases.length, 3);
});

test('a real start reports its phases in /api/status, ending at "listening"', async (t) => {
  const provider: Provider = { id: 'stub', label: 'STUB', capabilities: ['shell'], async send() { return { text: 'ok', toolCalls: [], stop: 'end' as const }; } };
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-startup-'));
  t.after(() => rm(stateRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const daemon = new Daemon({ port: 0, stateRoot, providers: [provider], system: 'test' });
  const { port, close } = await daemon.start();
  t.after(close);
  const s = (await fetch(`http://127.0.0.1:${port}/api/status`).then((r) => r.json())) as { startup: { totalMs: number; phases: { phase: string; ms: number }[] } };
  const names = s.startup.phases.map((p) => p.phase);
  assert.equal(names[0], 'start() entered');
  assert.equal(names.at(-1), 'listening');
  for (const want of ['people loaded', 'providers refreshed', 'merge jobs recovered', 'tls loaded']) assert.ok(names.includes(want), `missing phase ${want}: ${names.join(' | ')}`);
  assert.ok(names.some((n) => /^desktop switches restored \(\d+ sessions\)$/.test(n)));
  assert.ok(s.startup.totalMs > 0);
  assert.ok(!names.some((n) => n.startsWith('abandoned')), 'the abandoned-worktree scan is not on the path to listen');

  // The scan runs after listen; status says when its answer is real.
  type Scan = { state: string; ms?: number };
  let scan: Scan = { state: 'pending' };
  for (const until = Date.now() + 30_000; scan.state === 'pending' && Date.now() < until;) {
    scan = ((await fetch(`http://127.0.0.1:${port}/api/status`).then((r) => r.json())) as { startup: { abandonedScan: Scan } }).startup.abandonedScan;
    if (scan.state === 'pending') await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(scan.state, 'done');
  assert.equal(typeof scan.ms, 'number');
});

test('a repository the scan cannot read is NAMED in status; a deleted folder or a plain one is not an error', async (t) => {
  const provider: Provider = { id: 'stub', label: 'STUB', capabilities: ['shell'], async send() { return { text: 'ok', toolCalls: [], stop: 'end' as const }; } };
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-startup-scan-'));
  // A repository git refuses to read: its config is broken.
  const broken = await mkdtemp(join(tmpdir(), 'senka-broken-repo-'));
  await git(['init', '-q'], broken);
  await writeFile(join(broken, '.git', 'config'), '[core\nnot = valid', 'utf8');
  const plain = await mkdtemp(join(tmpdir(), 'senka-plain-folder-'));
  const gone = await mkdtemp(join(tmpdir(), 'senka-gone-'));
  t.after(() => Promise.all([stateRoot, broken, plain].map((d) => rm(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))));
  // Sessions in both folders, written by a first daemon.
  const first = new Daemon({ port: 0, stateRoot, providers: [provider], system: 'test' });
  const a = await first.start();
  const dirs: string[] = [];
  try {
    for (const workDir of [broken, plain, gone]) {
      const r = await fetch(`http://127.0.0.1:${a.port}/api/session`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: 't', workDir, scope: [] }) });
      assert.ok(r.ok, `session opened: ${r.status}`);
      dirs.push(String(((await r.json()) as { workDir: string }).workDir));
    }
  } finally {
    await a.close();
  }
  await rm(gone, { recursive: true, force: true });

  const daemon = new Daemon({ port: 0, stateRoot, providers: [provider], system: 'test' });
  const { port, close } = await daemon.start();
  t.after(close);
  type Scan = { state: string; unreadable?: { repo: string; error: string }[] };
  let s: { startup: { abandonedScan: Scan }; startupProblems?: string[] } = { startup: { abandonedScan: { state: 'pending' } } };
  for (const until = Date.now() + 30_000; s.startup.abandonedScan.state === 'pending' && Date.now() < until;) {
    s = (await fetch(`http://127.0.0.1:${port}/api/status`).then((r) => r.json())) as typeof s;
    if (s.startup.abandonedScan.state === 'pending') await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(s.startup.abandonedScan.state, 'done');
  assert.deepEqual(s.startup.abandonedScan.unreadable?.map((u) => u.repo), [dirs[0]], 'the broken repository is named; the plain and the deleted folder are not');
  assert.match(s.startup.abandonedScan.unreadable![0]!.error, /git worktree list failed/);
  assert.ok(s.startupProblems?.some((p) => p.includes(dirs[0]!)), `said as a startup problem: ${JSON.stringify(s.startupProblems)}`);
});

test('status names a worktree with an unreadable index and still reports its healthy sibling', async (t) => {
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-startup-index-'));
  t.after(() => rm(stateRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const repo = join(stateRoot, 'repo');
  const broken = join(stateRoot, 'broken');
  const healthy = join(stateRoot, 'healthy');
  for (const args of [
    ['init', '-q', repo],
    ['-C', repo, '-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'init', '--allow-empty'],
    ['-C', repo, 'worktree', 'add', '-b', 'fanout/broken', broken],
    ['-C', repo, 'worktree', 'add', '-b', 'fanout/healthy', healthy],
  ]) {
    const r = await git(args, stateRoot);
    assert.equal(r.code, 0, r.text);
  }
  const index = await git(['rev-parse', '--path-format=absolute', '--git-path', 'index'], broken);
  assert.equal(index.code, 0, index.text);
  await writeFile(index.text.trim(), 'broken index', 'utf8');
  await writeFile(join(healthy, 'draft.txt'), 'unsaved work', 'utf8');
  const session = await new Store(stateRoot).create('test', repo, []);
  const daemon = new Daemon({ port: 0, stateRoot, providers: [], system: 'test' });
  const { port, close } = await daemon.start();
  try {
    for (const until = Date.now() + 30_000; Date.now() < until;) {
      const body = await fetch(`http://127.0.0.1:${port}/api/status`).then((r) => r.json()) as {
        startup: { abandonedScan: { state: string; unreadable?: { error: string }[] } };
        abandoned: { branch: string; dirtyFiles: number }[];
      };
      if (body.startup.abandonedScan.state === 'pending') {
        await new Promise((r) => setTimeout(r, 50));
        continue;
      }
      assert.equal(body.startup.abandonedScan.state, 'done');
      assert.match(body.startup.abandonedScan.unreadable?.[0]?.error ?? '', /git status failed.*broken/i);
      assert.deepEqual(body.abandoned.map((w) => [w.branch, w.dirtyFiles]), [['fanout/healthy', 1]]);
      const work = async (branch: string) => {
        const response = await fetch(`http://127.0.0.1:${port}/api/work?session=${session}&branch=${branch}`);
        return await response.json() as { ok: boolean; error?: string };
      };
      const readable = await work('fanout/healthy');
      assert.equal(readable.ok, true, JSON.stringify(readable));
      const failed = await work('fanout/broken');
      assert.equal(failed.ok, false);
      assert.match(failed.error ?? '', /git status failed/);
      return;
    }
    assert.fail('abandoned worktree scan did not finish');
  } finally {
    await close();
  }
});

test('the scan is not tracked work (never a restart blocker), is bounded, and close() aborts it', async () => {
  const src = (await readFile(join(process.cwd(), 'src', 'daemon.ts'), 'utf8')).replace(/\r\n/g, '\n');
  const block = src.slice(src.indexOf("clock.mark('listening');"), src.indexOf('const addr = server.address();'));
  assert.doesNotMatch(block, /this\.track\(/);
  assert.match(block, /setTimeout\(\(\) => abort\.abort\(/);
  assert.match(src, /close: async \(\) => \{\n\s*\/\/[^\n]*\n\s*this\.abandonedAbort\?\.abort\(/);
});

test('no await between the last two marks and the listen -- "listening" means the port is open', async () => {
  const src = (await readFile(join(process.cwd(), 'src', 'daemon.ts'), 'utf8')).replace(/\r\n/g, '\n');
  assert.match(src, /server\.listen\(this\.opts\.port, bind, resolve\)\);\n\s*clock\.mark\('listening'\);/);
});
