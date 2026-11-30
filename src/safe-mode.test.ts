/**
 * Senka safe mode (scripts/safe-mode.ps1): the door that stays open when Senka
 * does not -- owner's request 2026-11-26, after Senka was down 4 h 39 min.
 *
 * The block between the `# --- safe-mode core` markers is taken from the
 * script itself and run in a real powershell; the service is also started for
 * real, on a free port, against a task that does not exist.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { request } from 'node:http';
import { createServer } from 'node:net';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'safe-mode.ps1');
const onWindows = process.platform === 'win32';

async function source(): Promise<string> {
  return (await readFile(SCRIPT, 'utf8')).replace(/\r\n/g, '\n');
}

async function core(): Promise<string> {
  const m = (await source()).match(/^# --- safe-mode core [^\n]*\n([\s\S]*?)\n# --- end safe-mode core ---$/m);
  assert.ok(m, 'safe-mode.ps1 holds the core block');
  return m[1]!;
}

/** Runs the core block plus `body` in powershell; `body` writes one JSON line. */
async function ps(body: string): Promise<unknown> {
  const dir = await mkdtemp(join(tmpdir(), 'safe-mode-'));
  try {
    const file = join(dir, 'core.ps1');
    // BOM: PowerShell 5.1 reads a BOM-less script in the ANSI code page.
    await writeFile(file, `\uFEFF${(await core()).replace(/\n/g, '\r\n')}\r\n${body.replace(/\n/g, '\r\n')}\r\n`, 'utf8');
    const r = spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', file], { encoding: 'utf8', windowsHide: true, timeout: 60_000 });
    assert.equal(r.status, 0, `powershell failed: ${r.stderr}`);
    return JSON.parse(r.stdout.trim().split(/\r?\n/).pop() ?? '');
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

test('only loopback, and only with the token -- the page alone needs none', { skip: !onWindows }, async () => {
  const cases: [string, string, boolean, number][] = [
    // host, given token, needs token, status
    ['127.0.0.1:7790', 'k'.repeat(64), true, 200],
    ['localhost:7790', 'k'.repeat(64), true, 200],
    ['evil.example:7790', 'k'.repeat(64), true, 403], // DNS rebinding: a page's own name
    ['127.0.0.1:7777', 'k'.repeat(64), true, 403], // another port's name
    ['127.0.0.1:7790', '', true, 401],
    ['127.0.0.1:7790', 'K'.repeat(64), true, 401], // case-sensitive
    ['127.0.0.1:7790', '', false, 200], // the page carries no data
    ['evil.example:7790', '', false, 403],
  ];
  const body = `$out = @(${cases.map(([h, g, n]) => `(Test-SafeRequest -HostHeader '${h}' -Token '${'k'.repeat(64)}' -Given '${g}' -Port 7790 -NeedsToken $${n}).Status`).join(', ')})\n` +
    `$out += (Test-SafeRequest -HostHeader '127.0.0.1:7790' -Token '' -Given '' -Port 7790 -NeedsToken $true).Status\n$out | ConvertTo-Json -Compress`;
  // The last one: a service with no token of its own lets nobody in.
  assert.deepEqual(await ps(body), [...cases.map((c) => c[3]), 401]);
});

test('a restart waits out its cooldown, and the agent never gets the text on a command line', { skip: !onWindows }, async () => {
  const body = [
    '$w = @((Get-RestartWait -SinceLast -1 -Cooldown 60), (Get-RestartWait -SinceLast 10 -Cooldown 60), (Get-RestartWait -SinceLast 59.2 -Cooldown 60), (Get-RestartWait -SinceLast 60 -Cooldown 60))',
    "$c = Get-AgentCommand -Agent 'claude' -Exe 'C:\\npm\\claude.cmd' -PromptFile 'C:\\r\\p.txt' -OutFile 'C:\\r\\o.log'",
    "$x = Get-AgentCommand -Agent 'codex' -Exe 'C:\\npm\\codex.cmd' -PromptFile 'C:\\r\\p.txt' -OutFile 'C:\\r\\o.log'",
    "$n = Get-AgentCommand -Agent 'rm' -Exe 'x' -PromptFile 'x' -OutFile 'x'",
    "$p = Get-RepairPrompt -Request 'it is down & | > \"x\"' -Folder 'C:\\live' -LogDir 'C:\\live\\state' -TaskName 'Senka' -TargetPort 7777 -Head 'abc' -HeadRef 'refs/safe-mode/1-head' -WipRef 'refs/safe-mode/1-wip'",
    '[pscustomobject]@{ w = $w; c = $c; x = $x; n = ($null -eq $n); p = $p } | ConvertTo-Json -Compress',
  ].join('\n');
  const r = (await ps(body)) as { w: number[]; c: string; x: string; n: boolean; p: string };
  assert.deepEqual(r.w, [0, 50, 1, 0]);
  assert.equal(r.c, '/d /s /c ""C:\\npm\\claude.cmd" -p --dangerously-skip-permissions < "C:\\r\\p.txt" > "C:\\r\\o.log" 2>&1"');
  assert.equal(r.x, '/d /s /c ""C:\\npm\\codex.cmd" exec --dangerously-bypass-approvals-and-sandbox - < "C:\\r\\p.txt" > "C:\\r\\o.log" 2>&1"');
  assert.ok(r.n, 'an agent it does not know gets no command');
  // The owner's words, shell characters and all, ride in the prompt file only.
  assert.ok(r.p.endsWith('it is down & | > "x"'));
  assert.match(r.p, /refs\/safe-mode\/1-head/);
  assert.match(r.p, /git stash apply refs\/safe-mode\/1-wip/);
  assert.match(r.p, /Never delete data/);
  assert.match(r.p, /Do not push and do not merge/);
});

test('the snapshot keeps HEAD and the uncommitted changes, touches nothing, and refuses a folder that is not git', { skip: !onWindows }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'safe-mode-git-'));
  try {
    const repo = join(dir, 'repo');
    const clean = join(dir, 'clean');
    const plain = join(dir, 'plain');
    for (const d of [repo, clean, plain]) await mkdir(d);
    for (const d of [repo, clean]) {
      const g = (...a: string[]) => assert.equal(spawnSync('git', ['-C', d, ...a], { windowsHide: true }).status, 0, `git ${a.join(' ')}`);
      g('init', '-q');
      await writeFile(join(d, 'a.txt'), 'one\n');
      g('add', 'a.txt');
      g('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'one');
    }
    await writeFile(join(repo, 'a.txt'), 'edited, not committed\n');
    const body = [
      `$s = New-Snapshot -Folder '${repo}'`,
      `$c = New-Snapshot -Folder '${clean}'`,
      `$e = try { New-Snapshot -Folder '${plain}'; 'no throw' } catch { $_.Exception.Message }`,
      `$wip = (git -C '${repo}' show "$($s.wipRef):a.txt" | Out-String).Trim()`,
      `$head = (git -C '${repo}' rev-parse $s.headRef | Out-String).Trim()`,
      `[pscustomobject]@{ s = $s; cleanWip = $c.wipRef; e = $e; wip = $wip; headOk = ($head -eq $s.head) } | ConvertTo-Json -Compress`,
    ].join('\n');
    const r = (await ps(body)) as { s: { headRef: string; wipRef: string }; cleanWip: null; e: string; wip: string; headOk: boolean };
    assert.match(r.s.headRef, /^refs\/safe-mode\/\d{8}-\d{6}-head$/);
    assert.ok(r.headOk, 'the head ref is HEAD');
    assert.equal(r.wip, 'edited, not committed', 'the uncommitted edit is kept');
    assert.equal(await readFile(join(repo, 'a.txt'), 'utf8'), 'edited, not committed\n', 'and still in the working tree');
    assert.equal(r.cleanWip, null, 'nothing uncommitted: no wip ref');
    assert.match(r.e, /is not a git folder/, 'no snapshot, so no agent');
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

function freePort(): Promise<number> {
  return new Promise((res, rej) => {
    const s = createServer();
    s.once('error', rej);
    s.listen(0, '127.0.0.1', () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => res(p));
    });
  });
}

function call(port: number, method: string, path: string, headers: Record<string, string> = {}, body?: string): Promise<{ status: number; text: string; ms: number }> {
  const t0 = Date.now();
  return new Promise((res, rej) => {
    const r = request({ host: '127.0.0.1', port, method, path, headers: { ...headers, ...(body ? { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) } : {}) }, timeout: 60_000 }, (m) => {
      let text = '';
      m.setEncoding('utf8');
      m.on('data', (d) => (text += d));
      m.on('end', () => res({ status: m.statusCode ?? 0, text, ms: Date.now() - t0 }));
    });
    r.on('error', rej);
    r.on('timeout', () => r.destroy(new Error('timed out')));
    r.end(body);
  });
}

test('the service answers on its own port: the guards, a quick status of plain lines, and refusals that start nothing', { skip: !onWindows, timeout: 120_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'safe-mode-svc-'));
  const port = await freePort();
  const target = await freePort();
  const live = join(dir, 'live');
  const data = join(dir, 'data');
  await mkdir(join(live, 'state'), { recursive: true });
  // ONE line: the case that came back from Get-Content as a string carrying PSPath.
  await writeFile(join(live, 'state', 'daemon.log'), 'daemon exited 1 after 56143s\n');
  const svc = spawn('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT, '-Port', String(port),
    '-TaskName', 'SenkaSafeModeTestNoSuchTask', '-TargetPort', String(target), '-Live', live, '-LogDir', join(live, 'state'), '-DataDir', data],
  { windowsHide: true, stdio: 'ignore' });
  try {
    let up = false;
    for (let i = 0; i < 90 && !up; i++) {
      up = await call(port, 'GET', '/').then((r) => r.status === 200, () => false);
      if (!up) await new Promise((r) => setTimeout(r, 500));
    }
    assert.ok(up, 'the service started');
    const token = (await readFile(join(data, 'token'), 'utf8')).trim();
    assert.match(token, /^[0-9a-f]{64}$/);
    const ok = { 'x-safe-token': token };
    assert.equal((await call(port, 'GET', '/status')).status, 401);
    assert.equal((await call(port, 'GET', '/status', { ...ok, host: `evil.example:${port}` })).status, 403);
    assert.equal((await call(port, 'OPTIONS', '/status', { origin: 'https://evil.example' })).status, 401, 'a cross-site preflight gets no CORS answer');
    const st = await call(port, 'GET', '/status', ok);
    assert.equal(st.status, 200);
    assert.ok(st.ms < 20_000, `status took ${st.ms} ms`);
    assert.doesNotMatch(st.text, /PSPath|PSProvider/, 'plain lines, not PowerShell objects');
    const j = JSON.parse(st.text);
    assert.equal(j.senka.up, false);
    assert.equal(j.senka.task, 'no task named SenkaSafeModeTestNoSuchTask');
    assert.deepEqual(j.senka.listening, []);
    assert.deepEqual(j.daemonLog, ['daemon exited 1 after 56143s']);
    assert.deepEqual(j.launchLog.lines, []);
    assert.equal((await call(port, 'POST', '/repair', ok, '{"prompt":"  "}')).status, 400);
    assert.equal((await call(port, 'POST', '/repair', ok, '{"prompt":"x","agent":"nobody"}')).status, 503);
    assert.equal((await call(port, 'GET', '/nothing', ok)).status, 404);
    const log = await readFile(join(data, 'safe-mode.log'), 'utf8');
    assert.match(log, /GET \/status -> 401/);
    assert.ok(!log.includes(token), 'the token never reaches the log');
  } finally {
    if (svc.pid) spawnSync('taskkill', ['/pid', String(svc.pid), '/T', '/F'], { windowsHide: true });
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test('safe mode shares nothing with Senka: loopback only, its own copy, no node, no Senka environment', async () => {
  const ps1 = await source();
  const service = ps1.slice(ps1.indexOf('# ---------------------------------------------------------------- the service'));
  assert.match(service, /New-Object Net\.Sockets\.TcpListener\(\[Net\.IPAddress\]::Loopback, \$Port\)/);
  assert.doesNotMatch(ps1, /IPAddress\]::Any|0\.0\.0\.0/, 'never bound beyond loopback');
  assert.doesNotMatch(ps1, /Access-Control-Allow/i, 'no CORS: a web page cannot call it');
  assert.doesNotMatch(ps1, /\$PSScriptRoot|\bnode(\.exe)?\s|\bnpm\s|daemon\.ts/, "nothing of Senka's folder or runtime is run");
  assert.match(service, /Where-Object \{ \$_\.Name -like 'SENKA_\*' \} \| ForEach-Object \{ Remove-Item/);
  assert.match(ps1, /Copy-Item -LiteralPath \$PSCommandPath -Destination \$copy/, 'the task runs a copy, out of reach of a bad merge');
  assert.match(ps1, /New-ScheduledTaskTrigger -AtLogOn/);
  assert.match(ps1, /try \{ \$snap = New-Snapshot -Folder \$Live \} catch \{[\s\S]*?no snapshot, so no agent was started/, 'no agent without a snapshot');
  assert.match(ps1, /\$Port -eq \$TargetPort/, "it never takes Senka's own port");
});
