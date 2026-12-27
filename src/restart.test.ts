/**
 * Restarting the daemon from the panel.
 *
 * The dangerous case is not the restart working -- it is the restart working
 * on a daemon nothing would start again, leaving the operator with no server
 * and no page to fix it from. Most of what is pinned here is the refusal.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Daemon } from './daemon.ts';
import type { Provider } from './providers.ts';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..', 'web');
const SCRIPTS = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts');

const provider: Provider = {
  id: 'stub',
  label: 'STUB',
  capabilities: ['shell'],
  async send() {
    return { text: 'ok', toolCalls: [], stop: 'end' as const };
  },
};

async function boot(supervised: boolean) {
  const before = process.env['SENKA_SUPERVISED'];
  if (supervised) process.env['SENKA_SUPERVISED'] = 'runner';
  else delete process.env['SENKA_SUPERVISED'];

  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-restart-'));
  const daemon = new Daemon({ port: 0, stateRoot, providers: [provider], system: 'test' });
  const { port, close } = await daemon.start();
  return {
    base: `http://127.0.0.1:${port}`,
    close: async () => {
      await close();
      if (before === undefined) delete process.env['SENKA_SUPERVISED'];
      else process.env['SENKA_SUPERVISED'] = before;
    },
  };
}

test('an unsupervised daemon refuses, and says what is missing', async (t) => {
  const { base, close } = await boot(false);
  t.after(close);

  const r = await fetch(`${base}/api/restart`, { method: 'POST' });
  assert.equal(r.status, 409);
  const body = (await r.json()) as { ok: boolean; error: string };
  assert.equal(body.ok, false);
  // The message must name the launcher, not just say "no": the operator has
  // to know what would have to be true.
  assert.match(body.error, /run-daemon\.ps1/);

  // And it is still running. Refusing must not be a slower way of dying.
  assert.equal((await fetch(`${base}/api/status`)).status, 200);
});

test('an unsupervised daemon does not offer the capability', async (t) => {
  const { base, close } = await boot(false);
  t.after(close);

  const s = (await fetch(`${base}/api/status`).then((x) => x.json())) as {
    restart?: { available: boolean };
  };
  assert.equal(s.restart?.available, false, 'the panel hides the button on this answer');
});

test('a supervised daemon offers it', async (t) => {
  const { base, close } = await boot(true);
  t.after(close);

  const s = (await fetch(`${base}/api/status`).then((x) => x.json())) as {
    restart?: { available: boolean };
  };
  assert.equal(s.restart?.available, true);
});

test('GET is not a restart', async (t) => {
  // Anything that a link, a prefetch or a crawler could trigger must not stop
  // the daemon. Only POST.
  const { base, close } = await boot(true);
  t.after(close);

  const r = await fetch(`${base}/api/restart`);
  assert.notEqual(r.status, 202, 'a GET must not be accepted as a restart');
  assert.equal((await fetch(`${base}/api/status`)).status, 200, 'and it is still alive');
});

/** The daemon the last bootRecording() started, for tests that reach inside it. */
let lastBoot: Daemon | undefined;

/** A supervised daemon whose exit is recorded instead of taken. */
async function bootRecording() {
  const before = process.env['SENKA_SUPERVISED'];
  process.env['SENKA_SUPERVISED'] = 'runner';
  // The scheduler's first tick is a background task: on a busy computer a restart asked for at once met it and waited (200, not 202; TODO -269).
  const scheduler = process.env['SENKA_SCHEDULER'];
  process.env['SENKA_SCHEDULER'] = '0';
  const exits: number[] = [];
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-restart-wait-'));
  const daemon = new Daemon({
    port: 0, stateRoot, providers: [provider], system: 'test',
    restartWhenIdle: true, restartCheckMs: 15, mcpCloseGraceMs: 200, exitForRestart: () => void exits.push(Date.now()),
  });
  lastBoot = daemon;
  const { port, close } = await daemon.start();
  const inside = daemon as unknown as { proposals: Map<string, unknown> };
  return {
    base: `http://127.0.0.1:${port}`,
    exits,
    inside,
    close: async () => {
      await close();
      if (before === undefined) delete process.env['SENKA_SUPERVISED'];
      else process.env['SENKA_SUPERVISED'] = before;
      if (scheduler === undefined) delete process.env['SENKA_SCHEDULER'];
      else process.env['SENKA_SCHEDULER'] = scheduler;
    },
  };
}
const tick = (ms = 120) => new Promise((r) => setTimeout(r, ms));

test('an idle daemon restarts at once', async (t) => {
  const { base, exits, close } = await bootRecording();
  t.after(close);
  const r = await fetch(`${base}/api/restart`, { method: 'POST' });
  assert.equal(r.status, 202);
  assert.deepEqual(await r.json(), { ok: true, deferred: false });
  await tick();
  assert.equal(exits.length, 1, 'nothing was running, so nothing to wait for');
});

test('a restart asked for while work runs WAITS for it, and then happens by itself', async (t) => {
  // Measured 2026-09-28: 13 launches in a day, most through this route, and
  // each one cut off every turn in flight. The merge restart already waited.
  const { base, exits, inside, close } = await bootRecording();
  t.after(close);
  inside.proposals.set('held', { sessionId: 's' });
  const desktop = async () => (await (await fetch(`${base}/api/desktop`)).json()) as { restarting: boolean };
  assert.equal((await desktop()).restarting, false);

  const r = await fetch(`${base}/api/restart`, { method: 'POST' });
  // 200, not 202: a curl caller reading only the status must not take a
  // restart that waits for one that is happening.
  assert.equal(r.status, 200);
  const body = (await r.json()) as { ok: boolean; deferred: boolean; waitingFor: string[]; message: string };
  assert.equal(body.deferred, true);
  assert.match(body.message, /NOT restarted yet/);
  assert.match(body.waitingFor.join(' '), /waiting for your review/, 'it says what it waits for');
  await tick();
  assert.equal(exits.length, 0, 'not while work is held');

  // The panel learns about the wait from /api/status, as it does for a merge.
  const s = (await fetch(`${base}/api/status`).then((x) => x.json())) as { restart: { pending: { waitingFor: string[] } | null } };
  assert.ok(s.restart.pending !== null, 'status reports the waiting restart');
  assert.equal((await desktop()).restarting, true, 'the open window knows to allow time for startup');

  // A second press does not plan a second restart.
  await fetch(`${base}/api/restart`, { method: 'POST' });
  inside.proposals.delete('held');
  await tick();
  assert.equal(exits.length, 1, 'restarted exactly once, after the work ended');
});

test('the exit waits for the MCP servers to be killed -- and not forever', async (t) => {
  // mcp.close() used to be fire-and-forget right before process.exit, so the
  // taskkill it spawned could die with its parent and leave the servers.
  const { base, exits, close } = await bootRecording();
  t.after(close);
  let closedAt = 0;
  // 100 ms to close, inside the 200 ms grace bootRecording sets.
  const slow = { close: () => new Promise<void>((r) => setTimeout(() => ((closedAt = Date.now()), r()), 100)) };
  (lastBoot as unknown as { mcp: unknown }).mcp = slow;
  const t0 = Date.now();
  await fetch(`${base}/api/restart`, { method: 'POST' });
  await tick(400);
  assert.equal(exits.length, 1);
  assert.ok(closedAt > 0 && (exits[0] ?? 0) >= closedAt, 'exited only after the servers were closed');
  assert.ok((exits[0] ?? 0) - t0 >= 100);
});

test('a hung MCP close does not keep Senka from restarting', async (t) => {
  const { base, exits, close } = await bootRecording();
  t.after(close);
  (lastBoot as unknown as { mcp: unknown }).mcp = { close: () => new Promise<void>(() => {}) };
  await fetch(`${base}/api/restart`, { method: 'POST' });
  await tick(500);
  assert.equal(exits.length, 1, 'exited after the grace (shortened to 200 ms here)');
});

test('?now=1 cuts through a wait -- for the owner', async (t) => {
  // Loopback is the owner (auth.ts), which is how this reaches the forced path.
  const { base, exits, inside, close } = await bootRecording();
  t.after(close);
  inside.proposals.set('held', { sessionId: 's' });
  const r = await fetch(`${base}/api/restart?now=1`, { method: 'POST' });
  assert.equal(r.status, 202);
  assert.equal(((await r.json()) as { deferred: boolean }).deferred, false);
  await tick();
  assert.equal(exits.length, 1);
});

test('over the network, ?now=1 is refused to a colleague and a stranger, and taken from the owner', async (t) => {
  // On loopback every caller is the owner (auth.ts), so this runs over a
  // NON-loopback address of this machine, the way a phone arrives.
  const { networkInterfaces } = await import('node:os');
  const lan = Object.values(networkInterfaces())
    .flat()
    .find((i) => i !== undefined && i.family === 'IPv4' && !i.internal)?.address;
  if (lan === undefined) {
    t.skip('no non-loopback IPv4 address on this machine');
    return;
  }
  const { invite, markOwner } = await import('./people.ts');
  const before = process.env['SENKA_SUPERVISED'];
  process.env['SENKA_SUPERVISED'] = 'runner';
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-restart-owner-'));
  const mine = await invite(stateRoot, 'Korisnik');
  const colleague = await invite(stateRoot, 'Ana');
  await markOwner(stateRoot, 'Korisnik');
  const exits: number[] = [];
  const daemon = new Daemon({
    port: 0, bind: lan, token: 'shared-tok', stateRoot, providers: [provider], system: 't',
    restartWhenIdle: true, restartCheckMs: 15, mcpCloseGraceMs: 50, exitForRestart: () => void exits.push(Date.now()),
  });
  const up = await daemon.start();
  t.after(async () => {
    await up.close();
    if (before === undefined) delete process.env['SENKA_SUPERVISED'];
    else process.env['SENKA_SUPERVISED'] = before;
  });
  const force = (tok: string | null) =>
    fetch(`http://${lan}:${up.port}/api/restart?now=1`, { method: 'POST', headers: tok === null ? {} : { authorization: `Bearer ${tok}` } });

  const c = await force(colleague);
  assert.equal(c.status, 403, 'a colleague cannot force it');
  assert.match(((await c.json()) as { error: string }).error, /only the owner/);
  assert.notEqual((await force(null)).status, 202, 'nor can a caller with no token');
  await tick();
  assert.equal(exits.length, 0, 'and nothing exited');

  assert.equal((await force(mine)).status, 202, 'the owner, on a personal token, can');
  await tick();
  assert.equal(exits.length, 1);
});

test('a forced restart is refused to anyone but the owner, before anything else is decided', async () => {
  // Not reachable from a loopback test (every loopback caller is the owner),
  // so the order is pinned in the source: the owner check comes before the
  // exit path is ever chosen.
  const src = await readFile(join(dirname(fileURLToPath(import.meta.url)), 'daemon.ts'), 'utf8');
  const route = src.slice(src.indexOf("path === '/api/restart'"), src.indexOf("path === '/api/desktop/off'"));
  const owner = route.indexOf('if (now && !isOwner(actor, this.people))');
  assert.ok(owner > 0, 'the forced path checks the owner');
  assert.ok(owner < route.indexOf('void this.exitForRestart()'), 'before it can exit');
  assert.doesNotMatch(route, /process\.exit\(/, 'every exit goes through exitForRestart, which closes MCP first');
});

test('the panel forces only a restart it has been told is waiting, and says what it cuts off', async () => {
  const app = await readFile(join(WEB, 'app.js'), 'utf8');
  assert.match(app, /restartWaitingFor = s\.restart\?\.pending\?\.waitingFor \?\? null/, 'the wait comes from status');
  assert.match(app, /`\/api\/restart\$\{forcing \? '\?now=1' : ''\}`/, 'now=1 only when forcing');
  assert.match(app, /Click again to restart NOW and cut off: \$\{restartWaitingFor\.join/, 'the armed button names what dies');
  assert.match(app, /if \(r\?\.deferred === true\)/, 'a deferred answer is not waited on as a restart');
  // The choice is made when the button ARMS, and the acting click reads it
  // back: recomputing it there would let a status that arrived in between
  // force a restart the armed title never offered.
  assert.match(app, /restartBtn\.dataset\['force'\] = forcing \? '1' : '0'/, 'decided when armed');
  assert.match(app, /const forcing = restartBtn\.dataset\['force'\] === '1'/, 'read back when acting');
});

test('the exit code is non-zero, and the launcher loops on that same number', async () => {
  // Zero would read as a deliberate stop to BOTH the launcher and the
  // scheduled task, and nothing would revive the daemon.
  const src = await readFile(join(dirname(fileURLToPath(import.meta.url)), 'daemon.ts'), 'utf8');
  const decl = src.match(/const RESTART_EXIT_CODE = (\d+);/);
  assert.ok(decl, 'the daemon declares its restart code');
  const code = Number(decl[1]);
  assert.ok(code > 0, `the restart code must be non-zero, got ${code}`);

  const runner = await readFile(join(SCRIPTS, 'run-daemon.ps1'), 'utf8');
  const loop = runner.match(/\$RESTART_REQUESTED = (\d+)/);
  assert.ok(loop, 'the runner declares the code it loops on');
  assert.equal(
    Number(loop[1]),
    code,
    'the two halves of the contract must be the same number, or a restart is a stop',
  );
});

test('every launch path in the runner loops, not just the lucky one', async () => {
  // The runner starts the daemon two ways: no secrets helper, and the keyed
  // path -- which since 2026-10-04 (TODO -260) also covers "no key resolved"
  // (it launches without secrets.ps1 when the vault holds none of them). A
  // restart that worked only on one would be a button that does nothing on
  // exactly the machines whose vault is empty.
  const runner = await readFile(join(SCRIPTS, 'run-daemon.ps1'), 'utf8');
  // CALL sites only -- `function Invoke-DaemonLoop {` matches the same words
  // and would make four look like success.
  // Called as a STATEMENT, the code carried in $script:DaemonExit (see the
  // grandchild test below for why never `exit (Invoke-DaemonLoop {...})`).
  const loops = runner.match(/^\s*Invoke-DaemonLoop \{[\s\S]*?\n\s*\}\s*\n\s*exit \$script:DaemonExit/gm) ?? [];
  assert.equal(loops.length, 2, `expected 2 wrapped launches, found ${loops.length}`);
  assert.match(runner, /^function Invoke-DaemonLoop \{/m, 'and one definition they share');

  // No bare `exit $LASTEXITCODE` may remain: that is the shape that ends the
  // process instead of restarting it.
  const bare = runner.match(/^\s*exit \$LASTEXITCODE\s*$/gm) ?? [];
  assert.equal(bare.length, 0, 'every exit goes through the loop');

  assert.match(runner, /SENKA_SUPERVISED = 'runner'/, 'the runner claims supervision');
});

test('no launch pipes the daemon into Add-Content -- a grandchild holding the pipe would stop the relaunch', async () => {
  // Measured 2026-09-28: after /api/restart node exited 75, but a process the
  // daemon had spawned kept the pipe's write end, the pipeline never ended,
  // and the launcher never started the daemon again (port empty, log locked).
  // Reproduced the same day through this very launcher (a preloaded
  // grandchild that inherits stdio and lives 10 min): the old shape never came
  // back; see run-daemon.ps1 Invoke-DaemonLoop for the measurements.
  const runner = (await readFile(join(SCRIPTS, 'run-daemon.ps1'), 'utf8')).replace(/\r\n/g, '\n');
  assert.doesNotMatch(runner, /^\s*exit \(Invoke-DaemonLoop/m, 'the loop is never inside a captured expression');
  const launches = [...runner.matchAll(/^\s*Invoke-DaemonLoop \{\n([\s\S]*?)\n\s*\}\n/gm)].map((m) => m[1] ?? '');
  assert.equal(launches.length, 2);
  for (const l of launches) {
    assert.doesNotMatch(l, /\|/, `a launch line still pipes:\n${l}`);
    assert.match(l, /cmd \/d \/c "node --experimental-strip-types `"\$entry`" >> `"\$script:runLog`" 2>&1"/, `cmd must write the launch's own log:\n${l}`);
  }
  assert.match(runner, /\$script:runLog = New-LaunchLog/, 'each launch gets its own file');
  assert.doesNotMatch(runner, /^\s*return \$code/m, 'the loop returns nothing through the pipeline');
  assert.match(runner, /^\s*\$script:DaemonExit = \$code\s*$/m, 'the loop hands its code to the exit that reads it');
  assert.match(runner, /^\s*\$script:DaemonExit = 1\s*$/m, 'and starts from failure, so no path exits 0 by accident');
  // 14:29 the same day: a relaunch threw inside secrets.ps1, the launcher
  // exited, the task stayed "Ready" and Senka was down 70 min. A throw is now
  // logged and retried; a host error while the daemon already serves waits.
  assert.match(runner, /\$MAX_LAUNCH_FAILURES = \d+/, 'a bounded number of retries');
  assert.match(runner, /catch \{[\s\S]*?\$launchFailures\+\+[\s\S]*?\$code = \$RESTART_REQUESTED\s*\n\s*continue/, 'a thrown launch is retried, not the end of Senka');
  assert.match(runner, /Wait-Process -Id \$fresh/, 'a daemon already serving is waited for, never doubled');
  assert.match(runner, /GAVE UP after \$launchFailures failed launches/, 'giving up is said, loudly');
});

test('the button is hidden until the daemon says it would come back', async () => {
  const app = await readFile(join(WEB, 'app.js'), 'utf8');

  const btn = app.match(/<button[^>]*data-act="restart"[^>]*>/);
  assert.ok(btn, 'the button exists');
  assert.match(btn[0], /\bhidden\b/, 'it starts hidden, before any status arrives');
  assert.match(btn[0], /aria-label="Restart the daemon"/, 'it has an accessible name');

  assert.match(
    app,
    /restartBtn\.hidden = s\.restart\?\.available !== true/,
    'and it is only revealed by the capability, never by anything else',
  );
});

test('it takes two clicks, and moving away disarms it', async () => {
  // The same shape as deleting a session. Every turn in flight dies with the
  // process, so one stray click is expensive.
  const app = await readFile(join(WEB, 'app.js'), 'utf8');
  assert.match(app, /restartBtn\.dataset\['armed'\] !== '1'/, 'the first click arms');
  assert.match(app, /restartBtn\.onmouseleave/, 'leaving disarms');

  const css = await readFile(join(WEB, 'app.css'), 'utf8');
  assert.match(css, /\.fo-restart\[data-armed="1"\]/, 'armed looks different');
  // A `display` on the button would beat the hidden attribute, as it once did
  // on the identity chip.
  assert.match(css, /\.fo-restart\[hidden\] \{ display: none/, 'hidden really hides');
});

test('the page reloads only after the daemon has actually gone', async () => {
  // A success that never followed a failure is the OLD daemon answering the
  // request it was already holding. Reloading then would look like a restart
  // that did nothing.
  const app = await readFile(join(WEB, 'app.js'), 'utf8');
  assert.match(app, /let wentDown = false/, 'the gap is tracked');
  assert.match(app, /if \(wentDown\) return location\.reload\(\)/, 'reload needs the gap first');
  assert.match(app, /90_000/, 'and it gives up rather than spinning forever');

  // The first check must not wait. The process is already gone when the 202
  // lands, so a daemon that comes back in under a second would otherwise be
  // missed and the loop would wait out 90s claiming it never returned.
  assert.match(app, /if \(!first\) await new Promise/, 'the first poll is immediate');
});
