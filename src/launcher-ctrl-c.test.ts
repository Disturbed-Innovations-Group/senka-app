/**
 * The launcher survives a Ctrl+C broadcast on its console.
 *
 * Measured 2026-09-30: twice in one day, 12-20 s after a relaunch, the launch's
 * log ended in `^C`, run-daemon.ps1 wrote nothing more and the scheduled task
 * went to Ready with 0xC000013A -- Senka down until started by hand. Whatever
 * sent it, a CTRL_C_EVENT to process group 0 reaches every process on that
 * console. run-daemon.ps1 now sets the "ignore Ctrl+C" flag before its first
 * child, and Windows copies the flag into every process created after.
 *
 * This runs the guard block taken VERBATIM from run-daemon.ps1 -- not a copy
 * of it -- in the launcher's own shape (powershell -> cmd /d /c node), on a
 * fresh console, with a node child that broadcasts CTRL_C_EVENT. The same
 * chain without the block is the control: it must die OF CTRL+C, or the
 * harness cannot kill anything and the guarded pass proves nothing.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPTS = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts');
const onWindows = process.platform === 'win32';

async function runner(): Promise<string> {
  return (await readFile(join(SCRIPTS, 'run-daemon.ps1'), 'utf8')).replace(/\r\n/g, '\n');
}

async function guardBlock(): Promise<string> {
  // From the state line to the close of the `if (-not $ownProcess) {...} else {...}` that sets it.
  const m = (await runner()).match(/^\$ctrlCGuard = 'on[\s\S]*?\n    \} catch \{\n[\s\S]*?\n    \}\n\}\n/m);
  assert.ok(m, 'run-daemon.ps1 holds the Ctrl+C guard block');
  return m[0];
}

const RESET =
  'Add-Type -Namespace SenkaTest -Name Reset -MemberDefinition \'[DllImport("kernel32.dll")] public static extern bool SetConsoleCtrlHandler(System.IntPtr h, bool add);\'\r\n' +
  '[void][SenkaTest.Reset]::SetConsoleCtrlHandler([IntPtr]::Zero, $false)';

function run(args: string[], live: Set<ChildProcess>): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolve, reject) => {
    // windowsHide: a console of its own, so the broadcast cannot reach this
    // test process -- and the chain, like the scheduled task's, has no window.
    const p = spawn('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', ...args], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    live.add(p);
    let stderr = '';
    p.stderr?.on('data', (d: Buffer) => (stderr += d.toString()));
    p.on('error', reject);
    p.on('exit', (c) => {
      live.delete(p);
      resolve({ code: c, stderr });
    });
  });
}

/**
 * One launch of the chain in a folder of its own. Returns the launcher's exit
 * code and what the launcher, its daemon stand-in and the sender wrote.
 */
async function runChain(root: string, guard: string | null, live: Set<ChildProcess>) {
  const dir = join(root, guard === null ? 'bare' : 'guarded');
  await mkdir(dir, { recursive: true });
  const out = join(dir, 'launcher.txt');
  const nodeOut = join(dir, 'node.txt');
  const sentOut = join(dir, 'sender.txt');
  const stub = join(dir, 'daemon-stub.cjs');
  const sender = join(dir, 'send-ctrl-c.ps1');

  // The stand-in daemon: a child ON THE SAME CONSOLE (no windowsHide -- that
  // gives the child a console of its own) broadcasts Ctrl+C. "survived" is
  // said only AFTER the sender has finished, so a slow sender cannot let the
  // stub exit before the broadcast and pass by timing.
  await writeFile(
    stub,
    [
      "const { spawn } = require('node:child_process');",
      "console.log('stub up');",
      `const s = spawn('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ${JSON.stringify(sender)}], { stdio: 'ignore' });`,
      "s.on('exit', () => setTimeout(() => { console.log('stub survived'); process.exit(75); }, 1500));",
      "setTimeout(() => { console.log('sender never finished'); process.exit(3); }, 40000);",
    ].join('\n'),
  );
  // "sending" is written BEFORE the send, and the result inside the same
  // native call right after it. On an unguarded console the sender is itself a
  // target, and under a full suite's load it can die before the second line
  // (measured) -- so the control asks for "sending", the guarded chain, whose
  // sender inherits the flag and lives, for "sent: True".
  await writeFile(
    sender,
    [
      "Add-Type -TypeDefinition @'",
      'using System; using System.IO; using System.Runtime.InteropServices;',
      'public static class SenkaTestSender {',
      '  [DllImport("kernel32.dll")] static extern bool GenerateConsoleCtrlEvent(uint ev, uint group);',
      '  public static void Send(string path) { File.AppendAllText(path, "sending\\n"); bool ok = GenerateConsoleCtrlEvent(0, 0); File.AppendAllText(path, "sent: " + ok + "\\n"); }',
      '}',
      "'@",
      `[SenkaTestSender]::Send('${sentOut}')`,
    ].join('\r\n'),
  );

  // Named run-daemon.ps1 on purpose: the guard turns itself on only in a
  // process started for a file of that name.
  const launcher = join(dir, 'run-daemon.ps1');
  await writeFile(
    launcher,
    [
      "$ErrorActionPreference = 'Continue'",
      // Start from what a Task Scheduler launch has: Ctrl+C NOT ignored. The
      // test runner may itself have inherited the flag from its own parent,
      // which would make the control pass for the wrong reason.
      RESET,
      guard ?? '',
      guard === null ? '' : `"guard: $ctrlCGuard" | Add-Content -LiteralPath '${out}' -Encoding utf8`,
      `& cmd /d /c "node \`"${stub}\`" >> \`"${nodeOut}\`" 2>&1"`,
      `"launcher read exit $LASTEXITCODE" | Add-Content -LiteralPath '${out}' -Encoding utf8`,
      'exit 7',
    ].join('\r\n'),
  );

  const { code, stderr } = await run(['-File', launcher], live);
  const read = (f: string) => readFile(f, 'utf8').catch(() => '');
  // A bare launcher dies the instant the broadcast lands, while the sender may
  // still be writing: give it a moment rather than read too early.
  let sent = '';
  for (let i = 0; i < 20 && !/sent: /.test(sent); i++) {
    sent = await read(sentOut);
    if (!/sent: /.test(sent)) await new Promise((r) => setTimeout(r, 250));
  }
  return { code, stderr, launcher: await read(out), node: await read(nodeOut), sent };
}

function killAll(live: Set<ChildProcess>) {
  for (const p of live) if (p.pid !== undefined) spawnSync('taskkill', ['/pid', String(p.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
}

test('the guard runs before the launcher starts any child, and says how it went', async () => {
  const src = await runner();
  const block = await guardBlock();
  const at = src.indexOf(block);
  for (const child of ['$tailscale = @(', '& $secrets run', 'Invoke-DaemonLoop {']) {
    const first = src.indexOf(child);
    assert.ok(first > 0, `the runner still has ${child}`);
    assert.ok(at < first, `the guard must be set before ${child}, or that child starts without it`);
  }
  assert.match(src, /starting on .*ignore Ctrl\+C: \$ctrlCGuard/, 'every launch says what the guard did');
  assert.match(src, /ALARM: Ctrl\+C guard \$ctrlCGuard/, 'a failed guard is an ALARM line, not a word inside a routine one');
});

test('a Ctrl+C broadcast on the console does not end the launcher or the daemon', { skip: !onWindows && 'Windows console semantics', timeout: 90_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'senka-ctrl-c-'));
  const live = new Set<ChildProcess>();
  t.after(async () => {
    killAll(live);
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const guard = await guardBlock();

  const [bare, guarded] = await Promise.all([runChain(root, null, live), runChain(root, guard, live)]);
  const show = (r: typeof bare) => `code ${r.code}\nlauncher:\n${r.launcher}\nnode:\n${r.node}\nsender:\n${r.sent}\nstderr:\n${r.stderr}`;

  // Control: the chain RAN, the broadcast WAS sent, and the launcher died of
  // it -- never reaching the line after node, exactly the 2026-09-30 log.
  assert.match(bare.node, /stub up/, `the bare chain must have started:\n${show(bare)}`);
  assert.match(bare.sent, /sending/, `the bare chain's broadcast must have been sent:\n${show(bare)}`);
  assert.doesNotMatch(bare.sent, /sent: False/, `and not refused:\n${show(bare)}`);
  assert.doesNotMatch(bare.launcher, /launcher read exit/, `the bare launcher must die of the broadcast:\n${show(bare)}`);
  // Died of Ctrl+C, not of something else: the same `^C` the incident logs
  // end in. Not the exit code -- measured here, powershell -File ends 0 on a
  // Ctrl+C when started from node, while the scheduled task recorded
  // 0xC000013A; the code depends on who started it, the `^C` does not.
  assert.match(bare.node, /\^C\s*$/, `and die of Ctrl+C, not of something else:\n${show(bare)}`);
  assert.notEqual(bare.code, 7, 'the bare launcher never reached its own exit');

  // Guarded: the same broadcast was sent, node lived past it and exited 75,
  // and the launcher read the 75 -- so it would relaunch.
  assert.match(guarded.launcher, /guard: on/, `the guard reports itself set:\n${show(guarded)}`);
  assert.match(guarded.sent, /sent: True/, `the guarded chain's broadcast must have been sent:\n${show(guarded)}`);
  assert.match(guarded.node, /stub survived/, `the daemon stand-in must outlive the broadcast:\n${show(guarded)}`);
  assert.match(guarded.launcher, /launcher read exit 75/, 'the launcher reads the restart code');
  assert.equal(guarded.code, 7);
});

test('run inside an existing shell, the guard leaves that shell alone', { skip: !onWindows && 'Windows console semantics', timeout: 60_000 }, async (t) => {
  // `./scripts/run-daemon.ps1` in the owner's own window runs in that
  // window's process; the flag would outlive the script there.
  const root = await mkdtemp(join(tmpdir(), 'senka-ctrl-c-shell-'));
  const live = new Set<ChildProcess>();
  t.after(async () => {
    killAll(live);
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const out = join(root, 'said.txt');
  const script = join(root, 'run-daemon.ps1');
  await writeFile(script, [await guardBlock(), `"guard: $ctrlCGuard" | Add-Content -LiteralPath '${out}' -Encoding utf8`].join('\r\n'));
  const { code, stderr } = await run(['-Command', `& '${script}'; exit 0`], live);
  const said = await readFile(out, 'utf8').catch(() => '');
  assert.equal(code, 0, stderr);
  assert.match(said, /guard: skipped/, `inside a shell the guard must stand down:\n${said}\n${stderr}`);
});
