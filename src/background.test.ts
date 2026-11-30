/**
 * Background processes (background.ts), with REAL child processes: a node
 * script that prints lines, a tree with a grandchild, the real Git Bash the
 * bash tool uses. Nothing under test is mocked; only the shell is swapped for
 * `node -e` where the test is about the bookkeeping rather than the shell.
 */

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, stat, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BackgroundProcs, runBgTool, redirectedOutput, type WatchEvent, type BgBinding } from './background.ts';
import { decide, type PolicyContext } from './policy.ts';
import { findBash } from './shell.ts';
import { Daemon } from './daemon.ts';
import { clearKnownSecrets, useKnownSecrets, type Provider, type Turn } from './providers.ts';

/** Every instance made here, shut down at the end: a failed assertion must not leave a child holding the runner open. */
const made: BackgroundProcs[] = [];
function make(o: ConstructorParameters<typeof BackgroundProcs>[0]): BackgroundProcs {
  const p = new BackgroundProcs(o);
  made.push(p);
  return p;
}
after(async () => {
  for (const p of made) await p.shutdown().catch(() => undefined);
});

const nodeShell = { file: process.execPath, args: (c: string) => ['-e', c] };

async function dir(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'senka-bg-'));
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function until(cond: () => boolean, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 50));
  }
}

const TICKER = "let i=0; setInterval(()=>console.log('tick '+(i++)),50); setTimeout(()=>console.log('READY now'),600); setTimeout(()=>console.error('warn on stderr'),300);";

function ctx(workDir: string, extra: Partial<PolicyContext> = {}): PolicyContext {
  return { workDir, scope: [], commitGate: false, ...extra };
}

test('start, wait for a pattern, read the tail and grep, then stop', async () => {
  const procs = make({ dir: await dir(), shell: nodeShell, log: () => {} });
  const r = procs.start({ sessionId: 's1', command: TICKER, cwd: tmpdir(), name: 'ticker' });
  assert.ok(r.ok);
  const w = await procs.wait(r.rec.id, { pattern: 'READY', timeoutMs: 10_000 });
  assert.ok(w.ok);
  assert.equal(w.why, 'match');
  assert.equal(w.lines.length, 1);
  assert.match(w.lines[0]!, /^\d\d:\d\d:\d\d\.\d{3}   READY now$/);

  const tail = procs.output(r.rec.id, { tail: 3 });
  assert.ok(tail.ok);
  assert.match(tail.text, /running \(pid \d+\); 3 of \d+ line\(s\)/);
  const grep = procs.output(r.rec.id, { grep: 'stderr' });
  assert.ok(grep.ok);
  // stderr is interleaved and marked with `!`.
  assert.match(grep.text, / ! warn on stderr/);

  const s = await procs.stop(r.rec.id);
  // "NOT confirmed" is the honest answer when the process lookup itself timed
  // out on a loaded machine -- and then a failure, not ok. The pid is
  // measured directly either way.
  if (s.ok) assert.match(s.text, /stopped; process tree killed/);
  else assert.match(s.error, /process tree kill NOT confirmed/);
  assert.equal(procs.get(r.rec.id)?.state, 'stopped');
  assert.equal(alive(r.rec.pid!), false);

  // The log on disk has the same timestamped lines.
  await procs.flushed(r.rec.id);
  const log = await readFile(procs.logFile(r.rec.id), 'utf8');
  assert.match(log, /^# \S+ bg-[0-9a-f]+ started in /);
  assert.match(log, /\d\d:\d\d:\d\d\.\d{3}   READY now\n/);
  assert.match(log, /# \S+ stopped/);
});

test('a wait sees only NEW output, and times out with the lines it did see', async () => {
  const procs = make({ dir: await dir(), shell: nodeShell, log: () => {} });
  const r = procs.start({ sessionId: 's1', command: "console.log('early ready'); setInterval(()=>console.log('tick'),50)", cwd: tmpdir(), name: 'early' });
  assert.ok(r.ok);
  await until(() => (procs.output(r.rec.id).ok && /early ready/.test((procs.output(r.rec.id) as { text: string }).text)));
  const w = await procs.wait(r.rec.id, { pattern: 'ready', timeoutMs: 500 });
  assert.ok(w.ok);
  assert.equal(w.why, 'timeout');
  assert.ok(w.lines.every((l) => /tick/.test(l)));
  await procs.stop(r.rec.id);
});

test('a wait returns when the process exits, with its code', async () => {
  const procs = make({ dir: await dir(), shell: nodeShell, log: () => {} });
  const r = procs.start({ sessionId: 's1', command: "setTimeout(()=>{console.log('bye'); process.exit(3)},300)", cwd: tmpdir() });
  assert.ok(r.ok);
  const w = await procs.wait(r.rec.id, { pattern: 'never', timeoutMs: 10_000 });
  assert.ok(w.ok);
  assert.equal(w.why, 'exit');
  assert.equal(w.rec.exitCode, 3);
  assert.equal(w.rec.state, 'exited');
  assert.ok(w.lines.some((l) => /bye/.test(l)));
});

test('stop kills the whole tree through the real bash, grandchild included', { skip: process.platform !== 'win32' || findBash() === null }, async () => {
  const work = await dir();
  // bash -> node (child) -> node (grandchild). Each prints its own pid.
  await writeFile(
    join(work, 'parent.js'),
    "const {spawn}=require('child_process');" +
      "const g=spawn(process.execPath,['-e','console.log(\"GRAND \"+process.pid); setInterval(()=>{},1000)'],{stdio:['ignore','inherit','inherit']});" +
      "console.log('CHILD '+process.pid); setInterval(()=>{},1000);",
    'utf8',
  );
  const procs = make({ dir: await dir(), log: () => {} });
  const r = procs.start({ sessionId: 's1', command: 'node parent.js', cwd: work });
  assert.ok(r.ok);
  await until(() => {
    const o = procs.output(r.rec.id);
    return o.ok && /CHILD \d+/.test(o.text) && /GRAND \d+/.test(o.text);
  }, 30_000);
  const text = (procs.output(r.rec.id) as { text: string }).text;
  const child = Number(/CHILD (\d+)/.exec(text)![1]);
  const grand = Number(/GRAND (\d+)/.exec(text)![1]);
  assert.ok(alive(child) && alive(grand));

  const s = await procs.stop(r.rec.id);
  assert.ok(s.ok, 'error' in s ? s.error : '');
  await until(() => !alive(child) && !alive(grand) && !alive(r.rec.pid!), 5_000);
});

test('a watch fires on the pattern once, and on a non-zero exit; a stop fires nothing', async () => {
  const events: WatchEvent[] = [];
  const procs = make({ dir: await dir(), shell: nodeShell, log: () => {}, onWatch: (e) => void events.push(e) });

  const a = procs.start({ sessionId: 's1', command: TICKER, cwd: tmpdir(), name: 'ticker' });
  assert.ok(a.ok);
  const w = procs.addWatch(a.rec.id, { pattern: 'READY', message: 'dev server up', by: 'owner' });
  assert.ok(w.ok);
  await until(() => events.length === 1);
  assert.equal(events[0]!.kind, 'match');
  assert.equal(events[0]!.message, 'dev server up');
  assert.equal(events[0]!.by, 'owner');
  assert.ok(events[0]!.lines.some((l) => /READY/.test(l)));
  await procs.stop(a.rec.id);

  const b = procs.start({ sessionId: 's1', command: "setTimeout(()=>{console.error('boom'); process.exit(2)},200)", cwd: tmpdir(), name: 'build' });
  assert.ok(b.ok);
  procs.addWatch(b.rec.id, { pattern: 'done' });
  await until(() => events.length === 2);
  assert.equal(events[1]!.kind, 'exit');
  assert.equal(events[1]!.exitCode, 2);

  const c = procs.start({ sessionId: 's1', command: 'setInterval(()=>{},1000)', cwd: tmpdir() });
  assert.ok(c.ok);
  procs.addWatch(c.rec.id, { pattern: 'never' });
  await procs.stop(c.rec.id);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(events.length, 2, 'a stop the worker asked for is not news');
});

test('resume: a follow-up is sent only when the session is idle, and only once', async () => {
  let idle = false;
  const sent: { sid: string; text: string; by?: string }[] = [];
  const procs = make({
    dir: await dir(),
    shell: nodeShell,
    log: () => {},
    resume: {
      isIdle: () => idle,
      send: async (sid, text, by) => void sent.push({ sid, text, ...(by !== undefined ? { by } : {}) }),
    },
  });
  const r = procs.start({ sessionId: 's9', command: TICKER, cwd: tmpdir() });
  assert.ok(r.ok);
  procs.addWatch(r.rec.id, { pattern: 'READY', resume: true, by: 'ana' });
  await until(() => procs.pendingResumes() === 1);
  await new Promise((res) => setTimeout(res, 300));
  assert.equal(sent.length, 0, 'busy session: queued, not sent');
  idle = true;
  await until(() => sent.length === 1, 10_000);
  assert.equal(sent[0]!.sid, 's9');
  assert.equal(sent[0]!.by, 'ana');
  assert.match(sent[0]!.text, /matching \/READY\//);
  assert.match(sent[0]!.text, /READY now/);
  await new Promise((res) => setTimeout(res, 3_500));
  assert.equal(sent.length, 1);
  await procs.shutdown();
});

test('limits: per session and in total, refused with the reason', async () => {
  const procs = make({ dir: await dir(), shell: nodeShell, log: () => {}, maxPerSession: 2, maxTotal: 3 });
  const cmd = 'setInterval(()=>{},1000)';
  assert.ok(procs.start({ sessionId: 'a', command: cmd, cwd: tmpdir() }).ok);
  assert.ok(procs.start({ sessionId: 'a', command: cmd, cwd: tmpdir() }).ok);
  const third = procs.start({ sessionId: 'a', command: cmd, cwd: tmpdir() });
  assert.equal(third.ok, false);
  assert.match((third as { error: string }).error, /already runs 2 background processes/);
  assert.ok(procs.start({ sessionId: 'b', command: cmd, cwd: tmpdir() }).ok);
  const over = procs.start({ sessionId: 'c', command: cmd, cwd: tmpdir() });
  assert.equal(over.ok, false);
  assert.match((over as { error: string }).error, /3 background processes are running across all sessions/);
  assert.equal(procs.summary().running, 3);
  const killed = await procs.killSession('a');
  assert.equal(killed.length, 2);
  assert.equal(procs.runningCount('a'), 0);
  assert.equal(procs.runningCount(), 1);
  await procs.shutdown();
  assert.equal(procs.runningCount(), 0);
  assert.equal(procs.start({ sessionId: 'b', command: cmd, cwd: tmpdir() }).ok, false, 'nothing starts during shutdown');
});

test('the log rotates past its cap', async () => {
  const procs = make({ dir: await dir(), shell: nodeShell, log: () => {}, logCapBytes: 4_000 });
  const r = procs.start({ sessionId: 's', command: "for (let i=0;i<400;i++) console.log('line '+i+' '+'x'.repeat(40))", cwd: tmpdir() });
  assert.ok(r.ok);
  await procs.wait(r.rec.id, { timeoutMs: 10_000 });
  await procs.flushed(r.rec.id);
  const cur = await stat(procs.logFile(r.rec.id));
  const old = await stat(`${procs.logFile(r.rec.id)}.1`);
  assert.ok(old.size > 0);
  assert.ok(cur.size <= 4_000 + 70 * 1024, `current log ${cur.size} bytes`);
  // The ring still has the last lines whatever the file did.
  const o = procs.output(r.rec.id, { tail: 1 });
  assert.ok(o.ok);
  assert.match(o.text, /line 399/);
});

test('boot marks records left running by the previous process as lost, never running', async () => {
  const d = await dir();
  await writeFile(
    join(d, 'records.json'),
    JSON.stringify([
      { id: 'bg-00000001', sessionId: 's', name: 'dev', command: 'npm run dev', cwd: 'C:\\x', pid: 4242, startedAt: '2026-09-29T08:00:00.000Z', state: 'running', exitCode: null, endedAt: null },
      { id: 'bg-00000002', sessionId: 's', name: 'b', command: 'x', cwd: 'C:\\x', pid: 1, startedAt: '2026-09-29T08:00:00.000Z', state: 'exited', exitCode: 0, endedAt: '2026-09-29T08:01:00.000Z' },
    ]),
    'utf8',
  );
  const procs = make({ dir: d, shell: nodeShell, log: () => {} });
  const b = await procs.init();
  assert.deepEqual(b.lost, ['bg-00000001']);
  const rec = procs.get('bg-00000001');
  assert.equal(rec?.state, 'lost');
  assert.match(rec?.note ?? '', /lost at restart.*pid 4242 was not killed/);
  assert.equal(procs.get('bg-00000002')?.state, 'exited');
  assert.equal(procs.runningCount(), 0);
  const o = procs.output('bg-00000001');
  assert.equal(o.ok, false);
  assert.match((o as { error: string }).error, /before the last restart/);
  const s = await procs.stop('bg-00000001');
  assert.equal(s.ok, false);
  // Written back, so the next boot does not count it again.
  const saved = JSON.parse(await readFile(join(d, 'records.json'), 'utf8')) as { id: string; state: string }[];
  assert.equal(saved.find((x) => x.id === 'bg-00000001')?.state, 'lost');
  // An unreadable index is said, not treated as empty-and-fine.
  await writeFile(join(d, 'records.json'), '{nope', 'utf8');
  const again = await new BackgroundProcs({ dir: d, log: () => {} }).init();
  assert.match(again.problem ?? '', /not JSON/);
});

// --- policy parity -----------------------------------------------------------

test('policy: bg_start is judged exactly like bash', () => {
  const work = tmpdir();
  const commands = [
    'git push --force origin main',
    'git merge feature',
    'git update-ref refs/heads/development HEAD',
    'git add -A',
    'git commit -am x',
    'rm -rf build',
    'git reset --hard',
    'psql -c "DELETE FROM users"',
    'cat .env.local',
    'npm run dev',
    '',
  ];
  for (const autoApprove of [false, true]) {
    for (const command of commands) {
      const c = ctx(work, { autoApprove });
      const viaBash = decide({ tool: 'bash', input: { command } }, c);
      const viaBg = decide({ tool: 'bg_start', input: { command } }, c);
      assert.equal(viaBg.kind, viaBash.kind, `${command} (autoApprove ${autoApprove})`);
      if (viaBash.kind !== 'allow' && viaBg.kind !== 'allow') assert.equal(viaBg.reason, viaBash.reason, command);
    }
  }
  assert.equal(decide({ tool: 'bg_start', input: { command: 'git push --force' } }, ctx(work)).kind, 'deny');
  assert.equal(decide({ tool: 'bg_start', input: { command: 'psql -c "DELETE FROM assets"' } }, ctx(work)).kind, 'ask');
  // A yes for bash is not a yes for bg_start: the fingerprint names the tool.
  const ask = decide({ tool: 'bash', input: { command: 'psql -c "DELETE FROM assets"' } }, ctx(work));
  assert.equal(ask.kind, 'ask');
  const approved = new Set([(ask as { fingerprint: string }).fingerprint]);
  assert.equal(decide({ tool: 'bg_start', input: { command: 'psql -c "DELETE FROM assets"' } }, ctx(work, { approved })).kind, 'ask');
});

test('policy: plan mode refuses start/stop/watch and lets output/list/wait through; cwd may be any folder but a secret store', () => {
  const work = tmpdir();
  const plan = ctx(work, { planOnly: true });
  for (const t of ['bg_start', 'bg_stop', 'bg_watch']) assert.equal(decide({ tool: t, input: { command: 'npm run dev', id: 'bg-1', pattern: 'x' } }, plan).kind, 'deny', t);
  for (const t of ['bg_output', 'bg_list', 'bg_wait']) assert.equal(decide({ tool: t, input: { id: 'bg-1' } }, plan).kind, 'allow', t);
  assert.equal(decide({ tool: 'bg_start', input: { command: 'npm run dev', cwd: 'sub' } }, ctx(work)).kind, 'allow');
  assert.equal(decide({ tool: 'bg_start', input: { command: 'npm run dev', cwd: '..' } }, ctx(join(work, 'inner'))).kind, 'allow');
  const out = decide({ tool: 'bg_start', input: { command: 'ls', cwd: join(work, '.claude', 'secrets') } }, ctx(work));
  assert.equal(out.kind, 'deny');
  assert.match((out as { reason: string }).reason, /secret store/);
  assert.equal(decide({ tool: 'bg_stop', input: { id: 'bg-1' } }, ctx(work)).kind, 'allow');
  assert.equal(decide({ tool: 'bg_watch', input: { id: 'bg-1', pattern: 'x' } }, ctx(work)).kind, 'allow');
});

// --- the tool runner ---------------------------------------------------------

test('runBgTool: gated like bash, scoped to its own session, early death said at once', async () => {
  const work = await dir();
  const procs = make({ dir: await dir(), shell: nodeShell, log: () => {}, startGraceMs: 8_000 });
  const mine: BgBinding = { procs, sessionId: 'mine' };
  const theirs: BgBinding = { procs, sessionId: 'theirs' };

  const denied = await runBgTool({ tool: 'bg_start', input: { command: 'git push --force' } }, ctx(work), mine);
  assert.equal(denied.ok, false);
  assert.match((denied as { error: string }).error, /Refused by policy: force push/);

  const asked = await runBgTool({ tool: 'bg_start', input: { command: 'psql -c "DELETE FROM assets"' } }, ctx(work), mine);
  assert.equal('needsApproval' in asked && asked.needsApproval, true);
  assert.equal(procs.list().length, 0, 'nothing started before the approval');

  const plan = await runBgTool({ tool: 'bg_start', input: { command: 'setInterval(()=>{},1000)' } }, ctx(work, { planOnly: true }), mine);
  assert.equal(plan.ok, false);

  const dies = await runBgTool({ tool: 'bg_start', input: { command: "console.error('missing module'); process.exit(1)" } }, ctx(work), mine);
  assert.equal(dies.ok, false);
  assert.match((dies as { error: string }).error, /exited at once with code 1[\s\S]*missing module/);

  const ok = await runBgTool({ tool: 'bg_start', input: { command: TICKER, name: 'ticker' } }, ctx(work), mine);
  assert.ok(ok.ok, 'error' in ok ? ok.error : '');
  const id = /started (bg-[0-9a-f]+)/.exec((ok as { content: string }).content)![1]!;

  // READY was printed during the start grace; a wait counts only NEW output.
  const wait = await runBgTool({ tool: 'bg_wait', input: { id, pattern: 'tick \\d+', timeoutSec: 10 } }, ctx(work), mine);
  assert.ok(wait.ok);
  assert.match((wait as { content: string }).content, /matched \/tick \\d\+\/; still running \(pid \d+\)\n.*tick \d+/);

  // Another session cannot see, wait on or stop it.
  for (const tool of ['bg_output', 'bg_wait', 'bg_stop', 'bg_watch']) {
    const r = await runBgTool({ tool, input: { id, pattern: 'x', timeoutSec: 1 } }, ctx(work), theirs);
    assert.equal(r.ok, false, tool);
    assert.match((r as { error: string }).error, /no background process .* in this session/);
  }
  const list = await runBgTool({ tool: 'bg_list', input: {} }, ctx(work), theirs);
  assert.match((list as { content: string }).content, /no background processes/);
  const myList = await runBgTool({ tool: 'bg_list', input: {} }, ctx(work), mine);
  assert.match((myList as { content: string }).content, new RegExp(`${id}  running \\(pid \\d+\\)  age \\d+s  "ticker"`));

  const stopped = await runBgTool({ tool: 'bg_stop', input: { id } }, ctx(work), mine);
  assert.ok(stopped.ok || /kill NOT confirmed/.test((stopped as { error: string }).error), JSON.stringify(stopped));
  await procs.shutdown();
});

test('bg_output heads a run that ENDED red in bg_wait\'s words; a green run gets no head (TODO -312)', async () => {
  // A red proof followed with bg_output instead of bg_wait was never counted
  // as failed (stall-guard failedRunKey reads this head).
  const work = await dir();
  const procs = make({ dir: await dir(), shell: nodeShell, log: () => {}, startGraceMs: 300 });
  const mine: BgBinding = { procs, sessionId: 'mine' };
  const run = async (code: number, word: string) => {
    const s = await runBgTool({ tool: 'bg_start', input: { command: `console.log('${word}'); setTimeout(() => process.exit(${code}), 2500)` } }, ctx(work), mine);
    assert.ok(s.ok, 'error' in s ? s.error : '');
    const id = /started (bg-[0-9a-f]+)/.exec((s as { content: string }).content)![1]!;
    await runBgTool({ tool: 'bg_wait', input: { id, pattern: 'never-printed', timeoutSec: 30 } }, ctx(work), mine);
    // That wait ends at once on the FAIL line when the child prints it only
    // after the wait began (a slow start under load: 431 ms, 2026-10-11) --
    // with the process still running, which rightly has no "ended" head yet.
    // The head is asserted on a run that ENDED, so wait for the end itself.
    const ended = Date.now() + 30_000;
    while (procs.get(id)?.state === 'running' && Date.now() < ended) await new Promise((r) => setTimeout(r, 50));
    assert.notEqual(procs.get(id)?.state, 'running', 'the run has ended');
    const out = await runBgTool({ tool: 'bg_output', input: { id } }, ctx(work), mine);
    assert.ok(out.ok);
    return { id, text: (out as { content: string }).content };
  };
  const red = await run(2, 'PROOF FAIL');
  assert.match(red.text, new RegExp(`^${red.id}: the process ended: exited with code 2\\n[\\s\\S]*PROOF FAIL`));
  const green = await run(0, 'PROOF GREEN');
  assert.doesNotMatch(green.text, /the process ended/, 'a green run gets no failure head');
  await procs.shutdown();
});

test('bg_stop whose kill could not be confirmed is a failure, never ok', async () => {
  const procs = make({
    dir: await dir(),
    shell: nodeShell,
    log: () => {},
    // The process lookup "failed": the tree is killed for real (so nothing
    // leaks) but the answer is the undefined a failed lookup gives.
    killTree: async (child) => {
      child.kill();
      return undefined;
    },
  });
  const r = procs.start({ sessionId: 's1', command: 'setInterval(()=>{},1000)', cwd: tmpdir() });
  assert.ok(r.ok);
  const s = await procs.stop(r.rec.id);
  assert.equal(s.ok, false);
  assert.match((s as { error: string }).error, /kill NOT confirmed/);
});

test('bg_start of a command that finishes at once with code 0 says it exited, not that it keeps running', async () => {
  const work = await dir();
  const procs = make({ dir: await dir(), shell: nodeShell, log: () => {}, startGraceMs: 8_000 });
  const r = await runBgTool({ tool: 'bg_start', input: { command: "console.log('all done')" } }, ctx(work), { procs, sessionId: 'mine' });
  assert.ok(r.ok, JSON.stringify(r));
  const text = (r as { content: string }).content;
  assert.match(text, /exited at once with code 0/);
  assert.doesNotMatch(text, /keeps running/);
});

test('bg_start of a command that writes its output to a file says bg_wait will not show it, and that bash looks cost steps', async () => {
  // Measured 2026-11-29, session 944a6769: a render sent its output to a log,
  // bg_wait answered "(no new output)", and the worker polled the log with
  // bash -- one charged step each -- until the 60-step turn ended mid-render.
  const work = await dir();
  const procs = make({ dir: await dir(), shell: nodeShell, log: () => {}, startGraceMs: 50 });
  const r = await runBgTool({ tool: 'bg_start', input: { command: 'setInterval(()=>{},1000) // > .scratch/render.log 2>&1' } }, ctx(work), { procs, sessionId: 'mine' });
  assert.ok(r.ok, JSON.stringify(r));
  const text = (r as { content: string }).content;
  assert.match(text, /output goes to \.scratch\/render\.log/);
  assert.match(text, /bg_wait.*not charged/);
  const plain = await runBgTool({ tool: 'bg_start', input: { command: 'setInterval(()=>{},1000)' } }, ctx(work), { procs, sessionId: 'mine' });
  assert.doesNotMatch((plain as { content: string }).content, /output goes to/);
});

test('redirectedOutput names the file a command writes its own output to', () => {
  assert.equal(redirectedOutput("blender -b a.blend --python r.py > .scratch/zavrsni.log 2>&1; tail -9 .scratch/zavrsni.log"), '.scratch/zavrsni.log');
  assert.equal(redirectedOutput('npm test >> out.txt'), 'out.txt');
  assert.equal(redirectedOutput('make &> build.log'), 'build.log');
  assert.equal(redirectedOutput('npm test 2>&1 | tee out.log'), null, 'tee keeps the output visible');
  assert.equal(redirectedOutput('npm run dev > /dev/null 2>&1'), null);
  assert.equal(redirectedOutput('npm run dev 2> err.log'), null, 'stderr alone still leaves progress on stdout');
});

// --- through the daemon --------------------------------------------------------

const call = (name: string, input: Record<string, unknown>): Turn => ({
  text: '',
  toolCalls: [{ id: `c${Math.random().toString(36).slice(2, 8)}`, name, input }],
  stop: 'tools',
});

test("daemon: bg tools are offered, counted in /api/status, no hold on a restart once their session finished, and killed with their session", { skip: findBash() === null }, async () => {
  const offered: string[][] = [];
  const turns = [call('bg_start', { command: 'node -e "setInterval(()=>console.log(1),500)"', name: 'probe' }), call('done', { report: 'ok' })];
  let i = 0;
  const provider: Provider = {
    id: 'scripted',
    capabilities: ['shell', 'write'],
    async send(_m, tools): Promise<Turn> {
      offered.push(tools.map((t) => t.name));
      return turns[Math.min(i++, turns.length - 1)]!;
    },
  };
  const stateRoot = await dir();
  const work = await dir();
  const daemon = new Daemon({ port: 0, stateRoot, providers: [provider], system: 'test', vaultDir: null, todoFile: null });
  const { port, close } = await daemon.start();
  const base = `http://127.0.0.1:${port}`;
  const post = async (u: string, b: unknown): Promise<Record<string, unknown>> =>
    (await fetch(u, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) }).then((r) => r.json())) as Record<string, unknown>;
  try {
    const { id } = (await post(`${base}/api/session`, { title: 'bg', workDir: work, scope: [] })) as { id: string };
    await post(`${base}/api/session/${id}/send`, { text: 'start it' });
    assert.ok(offered[0]?.includes('bg_start') && offered[0]?.includes('bg_watch'));

    const status = (await fetch(`${base}/api/status`).then((r) => r.json())) as { background: { running: number; bySession: Record<string, number> } };
    assert.equal(status.background.running, 1);
    assert.equal(status.background.bySession[id], 1);
    // Its session finished ('ok'), so it no longer holds a restart (restart-hold.test.ts has the sessions that do).
    const holds = (): Promise<{ procs: unknown[] }> => (daemon as unknown as { restartHolds(): Promise<{ procs: unknown[] }> }).restartHolds();
    assert.equal((await holds()).procs.length, 0);

    const list = (await fetch(`${base}/api/bg`).then((r) => r.json())) as { processes: { id: string; pid: number; state: string }[] };
    assert.equal(list.processes.length, 1);
    const pid = list.processes[0]!.pid;
    assert.ok(alive(pid));

    const del = await fetch(`${base}/api/session/${id}`, { method: 'DELETE' });
    assert.equal(del.status, 200);
    const after = (await fetch(`${base}/api/status`).then((r) => r.json())) as { background: { running: number } };
    assert.equal(after.background.running, 0);
    await until(() => !alive(pid), 5_000);
    assert.equal((await holds()).procs.length, 0);
  } finally {
    // close() removes the discovery file under the user's home -- the LIVE
    // daemon's. Pointed at a throwaway home for the duration.
    const home = process.env['USERPROFILE'];
    process.env['USERPROFILE'] = await dir();
    try {
      await close();
    } finally {
      process.env['USERPROFILE'] = home;
    }
  }
  // The index says what happened.
  const files = await readdir(join(stateRoot, 'bg'));
  assert.ok(files.includes('records.json'));
});

test('a known secret a process prints never reaches the ring or the log file (TODO -406)', async () => {
  const secret = 'sk-test-0123456789abcdef';
  useKnownSecrets([secret]);
  try {
    const procs = make({ dir: await dir(), shell: nodeShell, log: () => {} });
    const r = procs.start({ sessionId: 's1', command: `console.log('key=${secret}')`, cwd: tmpdir(), name: 'leak' });
    assert.ok(r.ok);
    await procs.wait(r.rec.id, { timeoutMs: 10_000 });
    await procs.flushed(r.rec.id);
    const log = await readFile(procs.logFile(r.rec.id), 'utf8');
    assert.ok(!log.includes(secret));
    assert.match(log, /key=REDACTED/);
  } finally {
    clearKnownSecrets();
  }
});
