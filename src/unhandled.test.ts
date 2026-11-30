import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  unhandledRejectionHandler, appendUnhandled, recentUnhandled, unhandledProblem, dailyPushDue, markDailyPush,
  RESTART_EXIT, EARLY_MS, KEEP_LINES, UNHANDLED_FILE, type UnhandledEntry,
} from './unhandled.ts';

function harness(uptimeMs: number) {
  const lines: string[] = [];
  const codes: number[] = [];
  const handle = unhandledRejectionHandler({ bootedAt: 1_000, now: () => 1_000 + uptimeMs, log: (l) => lines.push(l), exit: (c) => codes.push(c) });
  return { handle, lines, codes };
}

test('a stray rejection after the first minute restarts the daemon (75), which the launcher relaunches', () => {
  const h = harness(EARLY_MS + 1);
  h.handle(new Error('boom'));
  assert.deepEqual(h.codes, [RESTART_EXIT]);
  assert.match(h.lines[0]!, /UNHANDLED REJECTION -- restarting \(exit 75\): Error: boom/);
});

test('within the first minute it is a crash (1), so a startup rejection cannot loop the launcher forever', () => {
  const h = harness(5_000);
  h.handle('plain reason');
  assert.deepEqual(h.codes, [1]);
  assert.match(h.lines[0]!, /exiting 1 \(within a minute of start\): plain reason/);
});

test('the logged reason is redacted -- a key in a URL never reaches the daemon log', () => {
  const h = harness(EARLY_MS + 1);
  h.handle(new Error('fetch https://generativelanguage.googleapis.com/v1/models?key=AIzaSyA1234567890abcdefghijklmnopqrstu failed'));
  assert.doesNotMatch(h.lines[0]!, /AIzaSyA1234567890abcdefghijklmnopqrstu/);
});

test('the rejection is recorded BEFORE exit, so the next process can report it', () => {
  const order: string[] = [];
  const entries: UnhandledEntry[] = [];
  unhandledRejectionHandler({
    bootedAt: 0, now: () => EARLY_MS + 5, log: () => order.push('log'),
    exit: (c) => order.push(`exit ${c}`),
    record: (e) => { order.push('record'); entries.push(e); },
  })(new Error('late boom'));
  assert.deepEqual(order, ['log', 'record', `exit ${RESTART_EXIT}`]);
  assert.equal(entries[0]!.code, RESTART_EXIT);
  assert.match(entries[0]!.detail, /late boom/);
});

test('a record that cannot be written still exits, and says so in the log', () => {
  const lines: string[] = [];
  const codes: number[] = [];
  unhandledRejectionHandler({
    bootedAt: 0, now: () => EARLY_MS + 5, log: (l) => lines.push(l), exit: (c) => codes.push(c),
    record: () => { throw new Error('EACCES'); },
  })(new Error('x'));
  assert.deepEqual(codes, [RESTART_EXIT]);
  assert.match(lines[1]!, /not recorded for the next start: Error: EACCES/);
});

test('round trip: a rejection written by one process shows in the next one\'s status line', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'unhandled-'));
  try {
    const file = join(dir, 'state', UNHANDLED_FILE);
    const now = Date.parse('2026-10-03T12:00:00Z');
    const record = appendUnhandled(file);
    record({ at: '2026-10-01T12:00:00Z', code: 75, detail: 'too old' });
    unhandledRejectionHandler({ bootedAt: now - EARLY_MS - 5_000, now: () => now - 1000, log: () => {}, exit: () => {}, record })(new Error('repeats every minute'));
    const r = await recentUnhandled(file, now);
    assert.equal(r.entries.length, 1, 'only the last 24 h count');
    const line = unhandledProblem(r);
    assert.match(line ?? '', /^1 unhandled rejection restarted or stopped the daemon in the last 24 h \(last 2026-10-03T11:59:59\.000Z, exit 75\): Error: repeats every minute$/);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('no file is no problem; a damaged line is counted, not fatal', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'unhandled-'));
  try {
    const file = join(dir, UNHANDLED_FILE);
    assert.equal(unhandledProblem(await recentUnhandled(file, Date.now())), null);
    await writeFile(file, 'not json\n', 'utf8');
    assert.equal(unhandledProblem(await recentUnhandled(file, Date.now())), '1 unreadable line(s) in unhandled.jsonl');
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('the record keeps the 24 h window: old lines go, a full day of the worst loop stays exact', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'unhandled-'));
  try {
    const file = join(dir, UNHANDLED_FILE);
    const now = Date.parse('2026-10-03T12:00:00Z');
    const line = (ms: number) => JSON.stringify({ at: new Date(ms).toISOString(), code: 75, detail: 'd' });
    // 300 from two days ago, then one every 64 s for the last day (~1350).
    const old = Array.from({ length: 300 }, (_, i) => line(now - 48 * 3600_000 + i));
    const day = Array.from({ length: 1350 }, (_, i) => line(now - 1350 * 64_000 + i * 64_000));
    await writeFile(file, [...old, ...day].join('\n') + '\n', 'utf8');
    const r = await recentUnhandled(file, now);
    assert.equal(r.entries.length, 1350);
    assert.equal(r.capped, false);
    assert.match(unhandledProblem(r) ?? '', /^1350 unhandled rejections/);
    const kept = (await readFile(file, 'utf8')).split('\n').filter((l) => l !== '');
    assert.equal(kept.length, 1350, 'the old lines are dropped from disk');
    // And the next start reads the same number -- the trim did not eat the window.
    assert.equal((await recentUnhandled(file, now)).entries.length, 1350);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('past the cap the record stays bounded and the count says "at least"', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'unhandled-'));
  try {
    const file = join(dir, UNHANDLED_FILE);
    const now = Date.now();
    const at = new Date(now).toISOString();
    await writeFile(file, Array.from({ length: KEEP_LINES + 100 }, () => JSON.stringify({ at, code: 75, detail: 'd' })).join('\n') + '\n', 'utf8');
    const r = await recentUnhandled(file, now);
    assert.equal(r.capped, true);
    assert.match(unhandledProblem(r) ?? '', /^at least \d+ unhandled rejections/);
    const kept = (await readFile(file, 'utf8')).split('\n').filter((l) => l !== '');
    assert.equal(kept.length, KEEP_LINES);
    assert.match(unhandledProblem(await recentUnhandled(file, now)) ?? '', /^at least /, 'a later start still knows it is a floor');
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('an entry dated far in the future (a clock change) does not stay "recent" forever', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'unhandled-'));
  try {
    const file = join(dir, UNHANDLED_FILE);
    const now = Date.parse('2026-10-03T12:00:00Z');
    await writeFile(file, JSON.stringify({ at: '2027-01-01T00:00:00Z', code: 75, detail: 'd' }) + '\n', 'utf8');
    assert.equal((await recentUnhandled(file, now)).entries.length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('one push per day, and the day is used only by a delivered push', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'unhandled-'));
  try {
    const marker = join(dir, 'pushed.txt');
    const day1 = Date.parse('2026-10-03T08:00:00Z');
    assert.equal(await dailyPushDue(marker, day1), true);
    // A send that failed marks nothing: the next start is still due.
    assert.equal(await dailyPushDue(marker, day1 + 64_000), true);
    await markDailyPush(marker, day1 + 64_000);
    assert.equal(await dailyPushDue(marker, day1 + 128_000), false, 'a restart loop does not become a push a minute');
    assert.equal(await dailyPushDue(marker, day1 + 24 * 3600_000), true);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('a throwing log stream cannot stop the record or the exit', () => {
  const codes: number[] = [];
  const entries: UnhandledEntry[] = [];
  unhandledRejectionHandler({
    bootedAt: 0, now: () => EARLY_MS + 5,
    log: () => { throw new Error('EPIPE'); },
    exit: (c) => codes.push(c),
    record: (e) => entries.push(e),
  })(new Error('x'));
  assert.equal(entries.length, 1);
  assert.deepEqual(codes, [RESTART_EXIT]);
});

test('the daemon wires the record and reads it at startup', async () => {
  const src = await readFile(join(process.cwd(), 'src', 'daemon.ts'), 'utf8');
  assert.match(src, /record: appendUnhandled\(join\(HERE, '\.\.', 'state', UNHANDLED_FILE\)\)/);
  assert.match(src, /recentUnhandled\(join\(this\.opts\.stateRoot, UNHANDLED_FILE\)/);
  assert.match(src, /this\.startupProblems\.push\(problem\)/);
});

test('75 is the code run-daemon.ps1 relaunches on', async () => {
  // Bound to the launcher's own constant, so a renumbering there cannot leave
  // this handler exiting with a code that now means "stay down".
  const ps1 = await readFile(join(process.cwd(), 'scripts', 'run-daemon.ps1'), 'utf8');
  assert.match(ps1, new RegExp(`\\$RESTART_REQUESTED = ${RESTART_EXIT}\\b`));
});
