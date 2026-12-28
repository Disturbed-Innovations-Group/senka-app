/**
 * The brake: a shell command always ends.
 *
 * Before this, `bash` was `spawn` plus `on('close')` with no other way out. A
 * command waiting on stdin, or a server started in the foreground, hung the
 * worker forever, and Stop only took effect between steps.
 *
 * Every test here CALLS the tool and then checks the machine -- whether the
 * process is still alive, by pid -- rather than reading the source for a
 * timeout.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execute } from './tools.ts';
import { resetBashCache } from './shell.ts';
import type { PolicyContext } from './policy.ts';

const ctx = (bashTimeoutMs?: number): PolicyContext => ({
  workDir: process.cwd(),
  scope: [],
  autoApprove: true,
  ...(bashTimeoutMs !== undefined ? { bashTimeoutMs } : {}),
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (e) {
    // EPERM means it exists and we may not signal it: still alive.
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
  // A ZOMBIE has exited; only its parent has not reaped it yet, and
  // `kill(pid, 0)` still succeeds on it. A killed orphan is reparented to
  // PID 1, and on the LAN heavy worker (2026-10-14) PID 1 is the worker's own
  // node, which never reaps: every orphan this suite killed stayed `Z` and
  // read as "outlived the kill" (bash-timeout:90 and :103 red there, green on
  // Windows; measured on ovh-heavy: state Z, parent 1). Dead is dead.
  if (process.platform === 'linux') {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      // "pid (comm) S ..." -- comm may hold spaces or parens, so the state is
      // the first field after the LAST ')'.
      const state = stat.slice(stat.lastIndexOf(')') + 1).trim()[0];
      return state !== 'Z' && state !== 'X';
    } catch {
      return false; // reaped between the two reads
    }
  }
  return true;
}

async function waitDead(pid: number, ms = 3_000): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (!alive(pid)) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return !alive(pid);
}

/**
 * The kill is proven by the pid being gone, not by the wording. On a machine
 * at 100% CPU the tree lookup (WMI through powershell.exe) can miss its 30 s
 * budget, and the tool then honestly says "kill not confirmed" -- measured
 * 2026-10-03, two of these tests failed on that sentence alone while the
 * process was dead. So: "killed" is accepted as said; "not confirmed" is
 * accepted only once this test has measured the process dead itself. A
 * "KILL FAILED" never passes.
 */
async function assertKilled(message: string, pid: number | null): Promise<void> {
  assert.doesNotMatch(message, /KILL FAILED/);
  assert.match(message, /process tree (killed|kill not confirmed)|a process outside the kill still holds the output/);
  if (/process tree killed/.test(message) && pid === null) return;
  assert.ok(pid !== null, `an unconfirmed kill needs the pid to measure: ${message}`);
  assert.equal(await waitDead(pid, 15_000), true, `pid ${pid} is still running: ${message}`);
}

/** A node process that prints its REAL pid and then waits (30 s by default). */
const nodeSleeper = (ms = 30_000): string => {
  const node = process.execPath.replace(/\\/g, '/');
  return `"${node}" -e "console.log('PID=' + process.pid); setTimeout(() => {}, ${ms})"`;
};

test('TODO -876: a long bash command runs to its last line or is refused before starting', async () => {
  for (const length of [10_000, 20_000]) {
    const last = '\nprintf FINISH';
    const command = '#'.padEnd(length - last.length, 'x') + last;
    const result = await execute({ tool: 'bash', input: { command } }, ctx());
    if (process.platform === 'win32') {
      assert.ok(!result.ok && 'error' in result);
      assert.match(result.error, /command too long.*Nothing ran/);
    } else {
      assert.ok(result.ok);
      assert.match(result.content, /FINISH/);
    }
  }
});

test('a command that outlives its timeout is killed and reported, quickly', async () => {
  resetBashCache();
  const started = Date.now();
  const r = await execute({ tool: 'bash', input: { command: 'sleep 60' } }, ctx(200));
  const took = Date.now() - started;

  assert.equal(r.ok, false);
  assert.match((r as { error: string }).error, /timed out after 200 ms; process tree killed/);
  // Under the 60 s the command asked for. The kill itself looks up the tree
  // (WMI + msys), up to proc.ts LOOKUP_TIMEOUT_MS (30 s) on a loaded machine.
  assert.ok(took < 45_000, `took ${took} ms`);
});

test('the process itself is gone afterwards, checked by pid', async () => {
  resetBashCache();
  const r = await execute({ tool: 'bash', input: { command: nodeSleeper() } }, ctx(2_500));
  assert.equal(r.ok, false);
  const m = /PID=(\d+)/.exec((r as { error: string }).error);
  assert.ok(m !== null, `the sleeper printed its pid: ${(r as { error: string }).error}`);
  assert.equal(await waitDead(Number(m[1])), true, 'the killed process is still running');
});

test('a GRANDCHILD started in the background dies too -- the tree, not just bash', async () => {
  // `child.kill()` ends bash.exe and leaves this node alive, holding the pipe.
  // Only a tree kill (taskkill /T, or the process group) reaches it.
  resetBashCache();
  const r = await execute({ tool: 'bash', input: { command: `${nodeSleeper()} & wait` } }, ctx(2_500));
  assert.equal(r.ok, false);
  const err = (r as { error: string }).error;
  assert.match(err, /timed out/);
  const m = /PID=(\d+)/.exec(err);
  assert.ok(m !== null, `the grandchild printed its pid: ${err}`);
  assert.equal(await waitDead(Number(m[1])), true, 'the grandchild outlived the kill');
});

test('a background process left holding the output (no wait) is found and killed', async () => {
  // `server &` without redirection: bash exits at once, the grandchild keeps
  // the pipe, and a tree kill from the (now dead) bash pid finds nothing.
  // Found by parent pid instead, and the worker is told what happened.
  resetBashCache();
  // 90 s: outlives the 60 s timeout, so only the orphan kill can end it.
  const r = await execute({ tool: 'bash', input: { command: `${nodeSleeper(90_000)} &` } }, ctx(60_000));
  // The command itself exited 0, so it is a success -- with the kill named.
  assert.equal(r.ok, true, JSON.stringify(r));
  const err = (r as { content: string }).content;
  // "left a background process" is only ever said for the orphan kill; a run
  // that waited for the 60 s timeout says "timed out" instead. That wording,
  // not a stopwatch, is what proves the orphan was noticed before the timeout.
  assert.match(err, /left a background process holding its output;/);
  assert.doesNotMatch(err, /timed out/);
  const m = /PID=(\d+)/.exec(err);
  assert.ok(m !== null, `the orphan printed its pid: ${err}`);
  await assertKilled(err, Number(m[1]));
});

test('a background process whose output is redirected is left alone', async () => {
  // The legitimate spelling of "start this and let it run" must still work.
  resetBashCache();
  const r = await execute(
    // Short-lived, so the test leaves nothing running behind it.
    { tool: 'bash', input: { command: `${nodeSleeper(3_000)} > /dev/null 2>&1 & echo started-$!` } },
    ctx(20_000),
  );
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.match((r as { content: string }).content, /started-\d+/);
});

test('an aborted signal (the Stop button) kills a running command', async () => {
  resetBashCache();
  const ac = new AbortController();
  // Late enough that the sleeper has printed its pid even on a loaded machine,
  // so the kill can be measured by pid; still far inside the 60 s timeout.
  setTimeout(() => ac.abort(), 8_000);
  const started = Date.now();
  // 600 s: far past every window below, so a kill that failed can never pass
  // as one because the sleeper ended on its own meanwhile.
  const r = await execute({ tool: 'bash', input: { command: nodeSleeper(600_000) } }, ctx(60_000), undefined, ac.signal);
  assert.equal(r.ok, false);
  const err = (r as { error: string }).error;
  assert.match(err, /^stopped by you; /);
  assert.ok(Date.now() - started < 75_000, 'not waited out: stopped long before the 60 s timeout would have');
  const m = /PID=(\d+)/.exec(err);
  await assertKilled(err, m === null ? null : Number(m[1]));
});

test('a command waiting on stdin gets EOF instead of hanging', async () => {
  resetBashCache();
  const r = await execute({ tool: 'bash', input: { command: 'cat; echo after-eof' } }, ctx(10_000));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.match((r as { content: string }).content, /after-eof/);
});

test('a fast command is unchanged: output and exit code as before', async () => {
  resetBashCache();
  const ok = await execute({ tool: 'bash', input: { command: 'echo fine-$((2+3))' } }, ctx(10_000));
  assert.equal(ok.ok, true);
  assert.match((ok as { content: string }).content, /fine-5/);

  const bad = await execute({ tool: 'bash', input: { command: 'echo nope; exit 3' } }, ctx(10_000));
  assert.equal(bad.ok, false);
  assert.match((bad as { error: string }).error, /^exit 3\n[\s\S]*nope/);
});

test('the default applies when the daemon names no timeout', async () => {
  resetBashCache();
  // No bashTimeoutMs: a normal command still completes; the default is a
  // ceiling, not a delay.
  const r = await execute({ tool: 'bash', input: { command: 'echo default-ok' } }, ctx());
  assert.equal(r.ok, true);
});
