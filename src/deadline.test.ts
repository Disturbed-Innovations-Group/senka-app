import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { withDeadline, withDeadlineAbort } from './deadline.ts';
import { countLines, mapLimited, git } from './worktree.ts';

test('a late git call is KILLED, not left running', async () => {
  // `hash-object --stdin` waits on stdin forever: the only way it ends is
  // being killed. Without the abort this test hangs until the runner's timeout.
  let child: Promise<{ code: number; text: string }> | undefined;
  const started = Date.now();
  const r = await withDeadlineAbort((signal) => {
    child = git(['hash-object', '--stdin'], HERE, signal);
    return child;
  }, 100);
  assert.deepEqual(r, { ok: false, afterMs: 100 });
  const ended = await child;
  assert.equal(ended?.code, -1, 'the child answered as aborted');
  assert.ok(Date.now() - started < 5_000, 'and it ended at once');
});

test('an aborted signal starts no git at all', async () => {
  const ctl = new AbortController();
  ctl.abort();
  assert.deepEqual(await git(['status'], HERE, ctl.signal), { code: -1, text: 'aborted before start' });
});

test('late project rules serve the last good copy, not nothing', () => {
  const src = readFileSync(join(HERE, 'context-engine.ts'), 'utf8');
  assert.match(src, /r\.ok \? this\.rememberRules\(topDir, r\.value\) : this\.lastRulesOrNone\(topDir, r\.afterMs\)/);
  // Only a complete read is remembered.
  assert.match(src, /if \(rules\.skipped\.length === 0\) this\.lastRules\.set/);
});

const HERE = dirname(fileURLToPath(import.meta.url));

test('withDeadline: an answer in time is passed through', async () => {
  assert.deepEqual(await withDeadline(Promise.resolve(7), 1000), { ok: true, value: 7 });
});

test('withDeadline: a late answer loses to the clock and says how long it waited', async () => {
  const slow = new Promise<number>((done) => setTimeout(() => done(1), 300));
  assert.deepEqual(await withDeadline(slow, 20), { ok: false, afterMs: 20 });
});

test('withDeadline: a failure IN TIME still rejects -- late and failed are said differently', async () => {
  await assert.rejects(withDeadline(Promise.reject(new Error('git broke')), 1000), /git broke/);
});

test('withDeadline: a failure AFTER the deadline is swallowed, never an unhandled rejection', async () => {
  let unhandled = false;
  const onUnhandled = (): void => {
    unhandled = true;
  };
  process.on('unhandledRejection', onUnhandled);
  try {
    const lateFail = new Promise<number>((_, fail) => setTimeout(() => fail(new Error('late')), 40));
    assert.deepEqual(await withDeadline(lateFail, 5), { ok: false, afterMs: 5 });
    await new Promise((done) => setTimeout(done, 100));
    assert.equal(unhandled, false);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('countLines counts the way text.split("\\n").length did', () => {
  for (const s of ['', 'a', 'a\n', 'a\nb', 'a\r\nb\r\n', 'č\nš\nž — ⓒ\n']) {
    assert.equal(countLines(Buffer.from(s, 'utf8')), s.split('\n').length, JSON.stringify(s));
  }
});

test('mapLimited keeps input order and never runs more than the limit at once', async () => {
  let inFlight = 0;
  let peak = 0;
  const out = await mapLimited([5, 1, 4, 2, 3, 0], 2, async (n) => {
    inFlight++;
    peak = Math.max(peak, inFlight);
    await new Promise((done) => setTimeout(done, n * 3));
    inFlight--;
    return n * 10;
  });
  assert.deepEqual(out, [50, 10, 40, 20, 30, 0]);
  assert.equal(peak, 2);
  assert.deepEqual(await mapLimited([], 4, async (n: number) => n), []);
});

test('every turn-prep step that runs git or reads the disk is raced against a deadline', () => {
  const src = readFileSync(join(HERE, 'daemon.ts'), 'utf8') + readFileSync(join(HERE, 'context-engine.ts'), 'utf8');
  for (const step of ['gitBefore', 'projectRules', 'vault', 'scope', 'playbook', 'mergeRoute']) {
    assert.match(src, new RegExp(`PREP_DEADLINE_MS\\.${step}\\b`), step);
  }
  // Late git-before must switch the compass OFF, never measure against an empty "before".
  // (`measuredBefore` is null on a Copilot turn, which reads no git at all: the same OFF.)
  assert.match(src, /const before = measuredBefore\?\.ok === true \? measuredBefore\.value\.files : null;/);
});

test('the launcher widens the file-work pool before node starts', () => {
  const ps = readFileSync(join(HERE, '..', 'scripts', 'run-daemon.ps1'), 'utf8');
  const pool = ps.indexOf("$env:UV_THREADPOOL_SIZE = '16'");
  assert.ok(pool > 0, 'UV_THREADPOOL_SIZE is set');
  const firstLaunch = ps.search(/^[ \t]*Invoke-DaemonLoop \{/m);
  assert.ok(firstLaunch > 0 && pool < firstLaunch, 'before the first launch');
});

test('git reads run without optional locks, with the environment as it is NOW', () => {
  const src = readFileSync(join(HERE, 'worktree.ts'), 'utf8');
  assert.match(src, /function gitEnv\(\)[^{]*\{\s*return \{ \.\.\.process\.env, GIT_OPTIONAL_LOCKS: '0' \};/);
  assert.match(src, /env: gitEnv\(\)/);
  // No module-level copy: sealed keys must not survive into git children.
  assert.doesNotMatch(src, /^const \w+\s*(:[^=]+)?=\s*\{\s*\.\.\.process\.env/m);
});

test('a missing "before" file list turns the compass off even when the base resolved', () => {
  const src = readFileSync(join(HERE, 'daemon.ts'), 'utf8');
  assert.match(src, /const turnBase = before === null \? null : measuredBefore\?\.ok === true \? measuredBefore\.value\.base : null;/);
});
