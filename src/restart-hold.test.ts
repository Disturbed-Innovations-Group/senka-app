/**
 * What holds a waiting restart, and when the owner is told (restart-hold.ts).
 *
 * Measured 2026-11-19: seven merges waited seven and a half hours for a
 * restart that a preview server of a FINISHED session ("Tagovi sesija",
 * `static2`) kept from happening, and nothing told the owner who held it.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rename, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AUTO_COMMIT_BY, Daemon } from './daemon.ts';
import { findBash } from './shell.ts';
import type { Provider, Turn } from './providers.ts';
import type { Record_ } from './state.ts';
import { RESTART_NOTICE_MS, heldNotice, holdLines, lastTurnOutcome, procHold, restartNoticeFrom, turnState, type Holds, type ProcSession } from './restart-hold.ts';

// --- the rule, on its own -------------------------------------------------------

const DELIVERY = new Set(['merge', 'auto-merge', AUTO_COMMIT_BY]);
const at = '2026-11-19T12:00:00.000Z';
const outcome = (status: string, report = 'Gotovo.', provider = 'claude', extra: Record<string, unknown> = {}): Record_ =>
  ({ t: 'outcome', at, provider, status, report, ...extra }) as Record_;
const user = { t: 'user', at, text: 'nastavi' } as Record_;

test('only a turn that ended cleanly done is a finished session; delivery notes after it do not change that', () => {
  assert.equal(turnState([outcome('done')], DELIVERY), 'done');
  // What the merge queue, auto-merge and auto-commit write is about delivery, not about the work.
  for (const [status, by] of [['merge-failed', 'merge'], ['production-unconfirmed', 'merge'], ['merge-landed', 'merge'], ['auto-merge-skipped', 'auto-merge'], ['auto-commit-skipped', AUTO_COMMIT_BY]] as const) {
    assert.equal(turnState([outcome('done'), outcome(status, 'x', by)], DELIVERY), 'done', status);
    assert.equal(turnState([outcome('done', 'Da li da nastavim?'), outcome(status, 'x', by)], DELIVERY), 'question', `${status} does not finish a question`);
  }
  assert.equal(turnState([outcome('done', 'Da li da nastavim?')], DELIVERY), 'question');
  assert.equal(turnState([outcome('done', 'Gotovo.', 'claude', { openSteps: ['faza 2'] })], DELIVERY), 'done-open');
  assert.equal(turnState([outcome('blocked')], DELIVERY), 'attention');
  assert.equal(turnState([outcome('done'), outcome('rejected', 'x', 'supervisor')], DELIVERY), 'attention', "the supervisor's no is about the work");
  assert.equal(turnState([outcome('stopped')], DELIVERY), 'paused');
  assert.equal(turnState([outcome('exhausted')], DELIVERY), 'exhausted');
  // A message after the last outcome: a turn began and has not ended.
  assert.equal(lastTurnOutcome([outcome('done'), user], DELIVERY), null);
  assert.equal(turnState([outcome('done'), user], DELIVERY), 'idle');
  assert.equal(turnState([], DELIVERY), 'idle');
});

test('a background process holds a restart only while someone still waits for it', () => {
  const s = (o: Partial<ProcSession>): ProcSession => ({ title: 'Tagovi sesija', running: false, watched: false, tucked: false, state: 'done', ...o });
  assert.equal(procHold(s({})), null, 'a finished session');
  assert.equal(procHold(s({ state: 'question', tucked: true })), null, 'tucked away by the owner');
  assert.equal(procHold(s({ running: true })), 'its session "Tagovi sesija" is running');
  assert.equal(procHold(s({ running: true, tucked: true })), 'its session "Tagovi sesija" is running', 'a tucked session that works again');
  assert.equal(procHold(s({ watched: true, tucked: true })), 'session "Tagovi sesija" watches it (bg_watch)');
  assert.equal(procHold(s({ state: null, tucked: true })), 'its session "Tagovi sesija" could not be read', 'not knowing is never finished');
  assert.equal(procHold(s({ state: 'question' })), 'its session "Tagovi sesija" is waiting for your answer');
  assert.equal(procHold(s({ state: 'attention' })), 'its session "Tagovi sesija" needs you');
  assert.equal(procHold(s({ state: 'paused' })), 'its session "Tagovi sesija" is paused');
  assert.equal(procHold(s({ state: 'exhausted' })), 'its session "Tagovi sesija" ran out of steps');
  assert.equal(procHold(s({ state: 'done-open' })), 'its session "Tagovi sesija" ended with plan steps open');
  assert.equal(procHold(s({ state: 'idle' })), 'its session "Tagovi sesija" has not finished its turn');
});

const HOLDS: Holds = {
  sessions: ['Pet popravki', 'session 0acfb04a'],
  other: ['1 merge(s) in progress'],
  free: [],
  procs: [
    { id: 'bg-b4851c67', name: 'audit viewer server', pid: 55160, command: 'node .scratch/serve.mjs', why: 'its session "session 0acfb04a" is running' },
    { id: 'bg-10b33c92', name: 'static2', pid: null, command: `node /tmp/sv/s.mjs ${'x'.repeat(200)}`, why: 'its session "Tagovi sesija" is waiting for your answer' },
  ],
};

test('the holds in words: commands for the owner, none on a lock screen, only counts for a colleague', () => {
  assert.deepEqual(holdLines(HOLDS, 'owner'), [
    '2 session(s) running ("Pet popravki", "session 0acfb04a")',
    '1 merge(s) in progress',
    'background process bg-b4851c67 "audit viewer server" (pid 55160: node .scratch/serve.mjs) -- its session "session 0acfb04a" is running',
    `background process bg-10b33c92 "static2" (pid unknown: node /tmp/sv/s.mjs ${'x'.repeat(81)}…) -- its session "Tagovi sesija" is waiting for your answer`,
  ]);
  assert.deepEqual(holdLines(HOLDS, 'counts'), ['2 session(s) running', '1 merge(s) in progress', '2 background process(es) still in use']);
  assert.deepEqual(holdLines({ sessions: [], procs: [], other: [], free: ['bg-1'] }, 'owner'), [], 'nothing holds: a process of a finished session is not a line');
});

test('the notice says how long, which sessions and which processes -- and never a command', () => {
  assert.deepEqual(heldNotice(HOLDS, RESTART_NOTICE_MS), {
    title: 'Senka has waited more than 5 min to restart',
    body:
      'Held by: 2 session(s) running ("Pet popravki", "session 0acfb04a"); 1 merge(s) in progress; ' +
      'process "audit viewer server" (pid 55160) -- its session "session 0acfb04a" is running; ' +
      'process "static2" (pid unknown) -- its session "Tagovi sesija" is waiting for your answer',
  });
  assert.equal(heldNotice(HOLDS, 1_000).title, 'Senka has waited more than 1 s to restart');
  const many = heldNotice({ ...HOLDS, sessions: Array.from({ length: 40 }, (_, i) => `Sesija sa dugim imenom broj ${i}`) }, RESTART_NOTICE_MS);
  assert.equal(many.body.length, 600, 'cut for a push payload');
});

test('SENKA_RESTART_NOTICE_MIN is minutes; nonsense is said and the default kept', (t) => {
  t.mock.method(console, 'error', () => {});
  assert.equal(restartNoticeFrom(undefined), RESTART_NOTICE_MS);
  assert.equal(restartNoticeFrom(' '), RESTART_NOTICE_MS);
  assert.equal(restartNoticeFrom('2'), 120_000);
  assert.equal(restartNoticeFrom('0.5'), 30_000);
  // 1e308 minutes is a number, but no threshold: in milliseconds it is Infinity, never reached.
  for (const bad of ['0', '-3', 'soon', '1e308']) assert.equal(restartNoticeFrom(bad), RESTART_NOTICE_MS, bad);
  assert.equal((console.error as unknown as { mock: { callCount(): number } }).mock.callCount(), 4);
});

// --- through the daemon ---------------------------------------------------------

/** A server that only listens: prints nothing, never exits -- what `static2` was. */
const SERVER = 'node -e "setInterval(()=>{},1000)"';
const NO_BASH = { skip: findBash() === null };

const one = (name: string, input: Record<string, unknown>): Turn => ({
  text: '',
  toolCalls: [{ id: `c${Math.random().toString(36).slice(2, 8)}`, name, input }],
  stop: 'tools',
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function until(cond: () => boolean, ms = 20_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 25));
  }
}
const tick = (ms = 200) => new Promise((r) => setTimeout(r, ms));
/** The end of a turn may still be writing (its page, its news): a restart asked before that waits for it, not for what the test is about. */
const settled = (d: Daemon) => until(() => (d as unknown as { background: number }).background === 0);

/** A supervised daemon whose exit and pushes are recorded, with one session whose worker follows `script`. */
async function boot(script: (n: number) => Turn | Promise<Turn>, noticeMs = 60_000) {
  const before = process.env['SENKA_SUPERVISED'];
  process.env['SENKA_SUPERVISED'] = 'runner';
  let n = 0;
  const provider: Provider = { id: 'scripted', capabilities: ['shell', 'write'], send: async () => script(++n) };
  const exits: number[] = [];
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-restart-hold-'));
  const work = await mkdtemp(join(tmpdir(), 'senka-restart-hold-work-'));
  const daemon = new Daemon({
    port: 0, stateRoot, providers: [provider], system: 'test', vaultDir: null, todoFile: null,
    restartWhenIdle: true, restartCheckMs: 15, restartNoticeMs: noticeMs, mcpCloseGraceMs: 50, exitForRestart: () => void exits.push(Date.now()),
  });
  const pushed: { title: string; body: string }[] = [];
  /** Whether a push reaches the owner's phone; a test turns it off to see the notice tried again. */
  const reach = { ok: true };
  (daemon as unknown as { push: unknown }).push = {
    send: async (m: { title: string; body: string }) => {
      pushed.push({ title: m.title, body: m.body });
      return reach.ok ? { sent: 1, removed: 0, failed: [] } : { sent: 0, removed: 0, failed: ['phone: 503'] };
    },
    // No "the work is done" news: only what the restart says is counted here.
    prefs: async () => ({ done: false, landed: false, shipped: false }),
  };
  const { port, close } = await daemon.start();
  const base = `http://127.0.0.1:${port}`;
  const post = async (u: string, b: unknown = {}) => {
    const r = await fetch(`${base}${u}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
    return { status: r.status, body: (await r.json()) as Record<string, unknown> };
  };
  const { id } = (await post('/api/session', { title: 'Tagovi sesija', workDir: work, scope: [], proveBeforeDone: false })).body as { id: string };
  const procs = async () =>
    ((await fetch(`${base}/api/bg`).then((r) => r.json())) as { processes: { id: string; pid: number; state: string; name: string; sessionId: string }[] }).processes;
  /** What the restart was told it waits for, as one string. */
  const restart = async () => {
    const r = await post('/api/restart');
    return { status: r.status, waitingFor: ((r.body['waitingFor'] as string[] | undefined) ?? []).join(' | ') };
  };
  return {
    id, exits, pushed, reach, post, procs, restart, daemon, stateRoot, work,
    close: async () => {
      // close() removes the discovery file under the user's home -- the LIVE daemon's (background.test.ts).
      const home = process.env['USERPROFILE'];
      process.env['USERPROFILE'] = await mkdtemp(join(tmpdir(), 'senka-restart-hold-home-'));
      try {
        await close();
      } finally {
        process.env['USERPROFILE'] = home;
        if (before === undefined) delete process.env['SENKA_SUPERVISED'];
        else process.env['SENKA_SUPERVISED'] = before;
      }
    },
  };
}

test("a FINISHED session's background process does not hold the restart, and the restart stops it", NO_BASH, async (t) => {
  const b = await boot((n) => (n === 1 ? one('bg_start', { command: SERVER, name: 'static2' }) : one('done', { report: 'Gotovo.' })));
  t.after(b.close);
  await b.post(`/api/session/${b.id}/send`, { text: 'pokreni pregled' });
  const [proc] = await b.procs();
  assert.equal(proc?.state, 'running', 'the server outlived its turn');

  // What the exit itself still has to kill: a tree killed there keeps Senka accepting turns it then cuts off.
  const bg = (b.daemon as unknown as { bg: { shutdown(): Promise<string[]>; runningCount(): number } }).bg;
  const shutdown = bg.shutdown.bind(bg);
  let leftForTheExit = -1;
  bg.shutdown = () => {
    leftForTheExit = bg.runningCount();
    return shutdown();
  };

  const r = await b.restart();
  assert.doesNotMatch(r.waitingFor, /background process/, "a finished session's server is not a reason to wait");
  await until(() => b.exits.length === 1);
  assert.equal(leftForTheExit, 0, 'stopped BEFORE Senka left, not while leaving');
  await until(() => !alive(proc!.pid));
});

test("a turn accepted while a finished session's process is being stopped holds the restart", NO_BASH, async (t) => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let inNext = false;
  const b = await boot(async (n) => {
    if (n === 1) return one('bg_start', { command: SERVER, name: 'static2' });
    if (n === 2) return one('done', { report: 'Gotovo.' });
    inNext = true;
    await gate;
    return one('done', { report: 'Gotovo i ovo.' });
  });
  t.after(async () => {
    release();
    await b.close();
  });
  await b.post(`/api/session/${b.id}/send`, { text: 'pokreni pregled' });
  await settled(b.daemon);
  // The owner's next message lands exactly while the tree is being killed.
  const bg = (b.daemon as unknown as { bg: { stop(id: string): Promise<unknown> } }).bg;
  const stop = bg.stop.bind(bg);
  let sending: Promise<unknown> | undefined;
  bg.stop = async (id) => {
    const r = await stop(id);
    sending ??= b.post(`/api/session/${b.id}/send`, { text: 'još nešto' });
    await until(() => inNext);
    return r;
  };

  const r = await b.restart();
  assert.equal(r.status, 200, 'the new turn holds it');
  assert.match(r.waitingFor, /1 session\(s\) running \("Tagovi sesija"\)/);
  await tick();
  assert.equal(b.exits.length, 0, 'the turn was not cut off');

  release();
  await sending;
  await until(() => b.exits.length === 1);
});

test('a session still at work keeps its process -- and the restart -- waiting; the restart then happens by itself', NO_BASH, async (t) => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let inSecond = false;
  const b = await boot(async (n) => {
    if (n === 1) return one('bg_start', { command: SERVER, name: 'dev server' });
    inSecond = true;
    await gate;
    return one('done', { report: 'Gotovo.' });
  });
  // The gate first: a turn left waiting would keep close() from ever returning.
  t.after(async () => {
    release();
    await b.close();
  });
  const sending = b.post(`/api/session/${b.id}/send`, { text: 'radi' });
  await until(() => inSecond);
  const [proc] = await b.procs();

  const r = await b.restart();
  assert.equal(r.status, 200, 'deferred');
  assert.match(r.waitingFor, /1 session\(s\) running \("Tagovi sesija"\)/);
  assert.ok(
    r.waitingFor.includes(`background process ${proc!.id} "dev server" (pid ${proc!.pid}: ${SERVER}) -- its session "Tagovi sesija" is running`),
    r.waitingFor,
  );
  await tick();
  assert.equal(b.exits.length, 0, 'not while the session works');
  assert.ok(alive(proc!.pid), 'and its process was left alone');

  release();
  await sending;
  await until(() => b.exits.length === 1);
  await until(() => !alive(proc!.pid));
});

test("a session waiting for the owner's answer keeps its process; tucking it away as done lets it go", NO_BASH, async (t) => {
  const b = await boot((n) => (n === 1 ? one('bg_start', { command: SERVER, name: 'preview' }) : one('done', { report: 'Pregled radi. Da li da nastavim?' })));
  t.after(b.close);
  await b.post(`/api/session/${b.id}/send`, { text: 'pokreni pregled' });
  const [proc] = await b.procs();

  const r = await b.restart();
  assert.equal(r.status, 200, 'a question is not a finished session');
  assert.ok(r.waitingFor.includes(`"preview" (pid ${proc!.pid}: ${SERVER}) -- its session "Tagovi sesija" is waiting for your answer`), r.waitingFor);
  await tick();
  assert.equal(b.exits.length, 0);
  assert.ok(alive(proc!.pid));

  assert.equal((await b.post(`/api/session/${b.id}/done`, { done: true })).status, 200);
  await until(() => b.exits.length === 1);
});

test('planned restart waits for the proof exit, even after green tests and a finished turn', NO_BASH, async (t) => {
  const command = 'powershell -NoProfile -ExecutionPolicy Bypass -File scripts/proof.ps1';
  if (process.platform !== 'win32') {
    // The Linux worker has no PowerShell: an exported bash function named `powershell` does what proof.ps1 below does.
    // A PATH shim would not do: `bash -lc` reads /etc/profile, which resets PATH.
    const fn = 'BASH_FUNC_powershell%%';
    const before = process.env[fn];
    process.env[fn] = '() { echo "129 passed"; : > ready; for i in $(seq 200); do [ -e release ] && exit 7; sleep 0.1; done; exit 8; }';
    t.after(() => {
      if (before === undefined) delete process.env[fn];
      else process.env[fn] = before;
    });
  }
  const b = await boot((n) => n === 1 ? one('bg_start', { command, name: 'proof' }) : one('done', { report: 'Gotovo.' }));
  t.after(b.close);
  await mkdir(join(b.work, 'scripts'));
  await writeFile(join(b.work, 'scripts', 'proof.ps1'), `
    Write-Output "129 passed"
    New-Item -ItemType File -Path ready
    for ($i = 0; $i -lt 200; $i++) {
      if (Test-Path release) { exit 7 }
      Start-Sleep -Milliseconds 100
    }
    exit 8
  `);
  await b.post(`/api/session/${b.id}/send`, { text: 'provera' });
  await until(() => existsSync(join(b.work, 'ready')));
  await settled(b.daemon);
  const [proc] = await b.procs();
  assert.equal(proc?.state, 'running');
  assert.match((await b.restart()).waitingFor, /waiting for the proof exit code/);
  await writeFile(join(b.work, 'release'), '');
  await until(() => b.exits.length === 1);
  const bg = (b.daemon as unknown as { bg: { list(): { id: string; state: string; exitCode: number | null }[] } }).bg;
  const result = bg.list().find(p => p.id === proc!.id);
  assert.equal(result?.state, 'exited');
  assert.equal(result.exitCode, 7);
});

test('a process someone watches holds the restart even after its session finished', NO_BASH, async (t) => {
  const b = await boot((n) => (n === 1 ? one('bg_start', { command: SERVER, name: 'render' }) : one('done', { report: 'Gotovo.' })));
  t.after(b.close);
  await b.post(`/api/session/${b.id}/send`, { text: 'renderuj' });
  const [proc] = await b.procs();
  const bg = (b.daemon as unknown as { bg: { addWatch(id: string, o: { pattern: string }): { ok: boolean }; stop(id: string): Promise<{ ok: boolean }> } }).bg;
  assert.equal(bg.addWatch(proc!.id, { pattern: 'RENDER DONE' }).ok, true);

  const r = await b.restart();
  assert.equal(r.status, 200, 'someone waits for what it prints');
  assert.ok(r.waitingFor.includes(`"render" (pid ${proc!.pid}: ${SERVER}) -- session "Tagovi sesija" watches it (bg_watch)`), r.waitingFor);
  await tick();
  assert.equal(b.exits.length, 0);

  assert.equal((await bg.stop(proc!.id)).ok, true);
  await until(() => b.exits.length === 1);
});

test('a restart held past the threshold tells the owner ONCE: which session, which process', NO_BASH, async (t) => {
  const b = await boot((n) => (n === 1 ? one('bg_start', { command: SERVER, name: 'preview' }) : one('done', { report: 'Pregled radi. Da li da nastavim?' })), 1_000);
  t.after(b.close);
  await b.post(`/api/session/${b.id}/send`, { text: 'pokreni pregled' });
  const [proc] = await b.procs();
  assert.equal((await b.restart()).status, 200);

  const told = () => b.pushed.filter((p) => / to restart$/.test(p.title));
  await until(() => told().length > 0);
  // Some thirty more looks at the wait: said once, not on every one.
  await tick(500);
  assert.equal(told().length, 1, JSON.stringify(b.pushed));
  assert.equal(told()[0]!.title, 'Senka has waited more than 1 s to restart');
  // The end of a turn may still be writing its page when the threshold passes; that is said too.
  assert.match(
    told()[0]!.body,
    new RegExp(`^Held by: (?:\\d+ background task\\(s\\); )?process "preview" \\(pid ${proc!.pid}\\) -- its session "Tagovi sesija" is waiting for your answer$`),
  );
  assert.equal(b.exits.length, 0, 'telling is not restarting');
});

test('restart NOW waits on no disk read: it goes even when what is running cannot be read', async (t) => {
  const b = await boot(() => one('done', { report: 'Gotovo.' }));
  t.after(b.close);
  // A disk that never answers: the look at what holds the restart would wait forever.
  (b.daemon as unknown as { restartHolds(): Promise<never> }).restartHolds = () => new Promise<never>(() => {});
  assert.equal((await b.post('/api/restart?now=1')).status, 202);
  await until(() => b.exits.length === 1);
});

test('a notice that reached no device is tried again after the same wait, and the owner is still told once', NO_BASH, async (t) => {
  const errors: string[] = [];
  t.mock.method(console, 'error', (m: unknown) => void errors.push(String(m)));
  const b = await boot((n) => (n === 1 ? one('bg_start', { command: SERVER, name: 'preview' }) : one('done', { report: 'Pregled radi. Da li da nastavim?' })), 1_000);
  t.after(b.close);
  await b.post(`/api/session/${b.id}/send`, { text: 'pokreni pregled' });
  b.reach.ok = false;
  assert.equal((await b.restart()).status, 200);

  const tries = () => b.pushed.filter((p) => / to restart$/.test(p.title)).length;
  await until(() => tries() === 1);
  assert.ok(errors.some((e) => /push: 1 device\(s\) not reached: phone: 503/.test(e)), `the failure is said: ${errors.join(' | ')}`);
  b.reach.ok = true;
  await until(() => tries() === 2);
  // Longer than the threshold once more: it reached the phone, so it is not said a third time.
  await tick(1_500);
  assert.equal(tries(), 2, JSON.stringify(b.pushed));
  assert.equal(b.exits.length, 0);
});

test("two finished sessions: one starts working while the other's process is stopped -- it keeps its own process", NO_BASH, async (t) => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let inNext = false;
  const b = await boot(async (n) => {
    if (n === 1 || n === 3) return one('bg_start', { command: SERVER, name: n === 1 ? 'static A' : 'static B' });
    if (n === 2 || n === 4) return one('done', { report: 'Gotovo.' });
    inNext = true;
    await gate;
    return one('done', { report: 'Gotovo i ovo.' });
  });
  t.after(async () => {
    release();
    await b.close();
  });
  const work = await mkdtemp(join(tmpdir(), 'senka-restart-hold-work-'));
  const { id: second } = (await b.post('/api/session', { title: 'Druga sesija', workDir: work, scope: [], proveBeforeDone: false })).body as { id: string };
  await b.post(`/api/session/${b.id}/send`, { text: 'pokreni pregled' });
  await b.post(`/api/session/${second}/send`, { text: 'pokreni pregled' });
  await settled(b.daemon);
  const procs = await b.procs();
  assert.deepEqual(procs.map((p) => p.state), ['running', 'running']);

  // While the first tree is being killed, the owner writes to the OTHER session.
  const bg = (b.daemon as unknown as { bg: { stop(id: string): Promise<unknown> } }).bg;
  const stop = bg.stop.bind(bg);
  let sending: Promise<unknown> | undefined;
  let kept: (typeof procs)[number] | undefined;
  bg.stop = async (id) => {
    const r = await stop(id);
    if (kept === undefined) {
      kept = procs.find((p) => p.id !== id)!;
      sending = b.post(`/api/session/${kept.sessionId}/send`, { text: 'još nešto' });
      await until(() => inNext);
    }
    return r;
  };

  const r = await b.restart();
  assert.equal(r.status, 200, 'the session that works again holds it');
  assert.ok(kept !== undefined, 'one process was stopped');
  const title = kept.sessionId === b.id ? 'Tagovi sesija' : 'Druga sesija';
  assert.ok(r.waitingFor.includes(`"${kept.name}" (pid ${kept.pid}: ${SERVER}) -- its session "${title}" is running`), r.waitingFor);
  await tick();
  assert.equal(b.exits.length, 0, 'the turn was not cut off');
  assert.ok(alive(kept.pid), 'its own server was not taken from it');
  const gone = procs.find((p) => p.id !== kept!.id)!;
  await until(() => !alive(gone.pid));

  release();
  await sending;
  await until(() => b.exits.length === 1);
  await until(() => !alive(kept!.pid));
});

test('a session whose log cannot be read keeps its process: not knowing is never finished', NO_BASH, async (t) => {
  const b = await boot((n) => (n === 1 ? one('bg_start', { command: SERVER, name: 'static2' }) : one('done', { report: 'Gotovo.' })));
  t.after(b.close);
  await b.post(`/api/session/${b.id}/send`, { text: 'pokreni pregled' });
  await settled(b.daemon);
  const [proc] = await b.procs();
  // The log is out of reach for a while (moved away, like a disk that does not answer).
  const log = join(b.stateRoot, 'sessions', `${b.id}.jsonl`);
  await rename(log, `${log}.away`);

  const r = await b.restart();
  assert.equal(r.status, 200, 'unknown holds');
  assert.ok(r.waitingFor.includes(`"static2" (pid ${proc!.pid}: ${SERVER}) -- its session "session ${b.id.slice(0, 8)}" could not be read`), r.waitingFor);
  await tick();
  assert.equal(b.exits.length, 0);
  assert.ok(alive(proc!.pid), 'left alone');

  await rename(`${log}.away`, log);
  await until(() => b.exits.length === 1);
  await until(() => !alive(proc!.pid));
});
