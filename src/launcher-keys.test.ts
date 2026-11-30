/**
 * Key resolution in the launcher (TODO -260), run VERBATIM from run-daemon.ps1.
 *
 * Measured 2026-10-04: the launcher checked every key with its own secrets.ps1
 * call -- 28 s for 7 keys on a cold scheduled-task start. Now the first launch
 * carries every wanted key; secrets.ps1 checks names before it decrypts or
 * starts anything and throws "Not in vault: A, B." -- the launcher drops those
 * and launches again.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir, homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPTS = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts');
const onWindows = process.platform === 'win32';
const CANONICAL = join(homedir(), '.claude', 'scripts', 'secrets.ps1');

async function runner(): Promise<string> {
  return (await readFile(join(SCRIPTS, 'run-daemon.ps1'), 'utf8')).replace(/\r\n/g, '\n');
}

async function keyBlock(): Promise<string> {
  const m = (await runner()).match(/^# --- key resolution [^\n]*\n([\s\S]*?)\n# --- end key resolution ---$/m);
  assert.ok(m, 'run-daemon.ps1 holds the key-resolution block');
  return m[1]!;
}

async function ps(body: string): Promise<unknown> {
  const dir = await mkdtemp(join(tmpdir(), 'launcher-keys-'));
  try {
    const file = join(dir, 'keys.ps1');
    await writeFile(file, `﻿${(await keyBlock()).replace(/\n/g, '\r\n')}\r\n${body.replace(/\n/g, '\r\n')}\r\n`, 'utf8');
    const r = spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', file], { encoding: 'utf8', windowsHide: true, timeout: 60_000 });
    assert.equal(r.status, 0, `powershell failed: ${r.stderr}`);
    return JSON.parse(r.stdout.trim().split(/\r?\n/).pop() ?? '');
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

test('the names a "Not in vault" throw lists are read back; any other message names nothing', { skip: !onWindows }, async () => {
  const body = [
    "$a = Get-MissingKeyNames -Message 'Not in vault: FAKE_ONE, FAKE_TWO. Run ./scripts/secrets.ps1 list to see what is stored.'",
    "$b = Get-MissingKeyNames -Message 'Not in vault: SENKA_TOKEN. Run ./scripts/secrets.ps1 list to see what is stored.'",
    "$c = Get-MissingKeyNames -Message 'Key not valid for use in specified state.'",
    "[pscustomobject]@{ a = @($a); b = @($b); c = @($c).Count } | ConvertTo-Json -Compress",
  ].join('\n');
  assert.deepEqual(await ps(body), { a: ['FAKE_ONE', 'FAKE_TWO'], b: ['SENKA_TOKEN'], c: 0 });
});

test('the REAL secrets.ps1 throws a message the launcher can read -- before it decrypts or starts anything', { skip: !onWindows || !existsSync(CANONICAL) }, async () => {
  // Names only: both are fake, so nothing is decrypted and the child never runs.
  const body = [
    `try { & '${CANONICAL}' run -Keys @('SENKA_TEST_ABSENT_1','SENKA_TEST_ABSENT_2') -- cmd /d /c exit 0; $m = 'NO THROW' } catch { $m = $_.Exception.Message }`,
    "[pscustomobject]@{ names = @(Get-MissingKeyNames -Message $m) } | ConvertTo-Json -Compress",
  ].join('\n');
  assert.deepEqual(await ps(body), { names: ['SENKA_TEST_ABSENT_1', 'SENKA_TEST_ABSENT_2'] });
});

test('the throw site in the shared tool says the launcher reads it', { skip: !existsSync(CANONICAL) }, async () => {
  const tool = await readFile(CANONICAL, 'utf8');
  assert.match(tool, /run-daemon\.ps1[^\n]*\n[^\n]*throw "Not in vault: /, 'a reword there must not look harmless');
});

test('the slow fallback keeps the keys whose own probe succeeds, and keeps the REASON for each one it drops', { skip: !onWindows }, async () => {
  const body = [
    "$probe = { param($k) if ($k -eq 'THROWS') { throw 'Key not valid for use in specified state.' }; if ($k -eq 'FAILS') { $global:LASTEXITCODE = 1 } else { $global:LASTEXITCODE = 0 } }",
    "$r = Resolve-KeysSlowly -Names @('A','THROWS','B','FAILS') -Probe $probe",
    "[pscustomobject]@{ ok = @($r.Ok); dropped = [pscustomobject]$r.Dropped } | ConvertTo-Json -Compress",
  ].join('\n');
  assert.deepEqual(await ps(body), {
    ok: ['A', 'B'],
    dropped: { THROWS: 'its probe threw: Key not valid for use in specified state.', FAILS: 'its probe exited 1' },
  });
});

test('the decision after a pre-launch throw, branch by branch', { skip: !onWindows }, async () => {
  const notIn = (names: string) => `'Not in vault: ${names}. Run ./scripts/secrets.ps1 list to see what is stored.'`;
  const cases: [string, string, boolean, { Action: string; Gone: string[] }][] = [
    ['some keys missing -> launch again without them', notIn('C'), false, { Action: 'drop', Gone: ['C'] }],
    ['EVERY key missing reads as an empty / mid-rewrite vault -> the loop retries with the full list', notIn('A, B, C'), false, { Action: 'outer', Gone: ['A', 'B', 'C'] }],
    ['... and on the last attempt Senka starts keyless rather than not at all', notIn('A, B, C'), true, { Action: 'keyless', Gone: ['A', 'B', 'C'] }],
    ['an unknown message goes to the loop, not into 28 s of per-key probes', "'Key not valid for use in specified state.'", false, { Action: 'outer', Gone: [] }],
    ['... and only the last attempt pays for the slow per-key check', "'Key not valid for use in specified state.'", true, { Action: 'slow', Gone: [] }],
  ];
  const body = `@(${cases.map(([, m, last]) => `(Get-KeyDecision -Message ${m} -Wanted @('A','B','C') -LastAttempt $${last})`).join(', ')}) | ForEach-Object { [pscustomobject]@{ Action = $_.Action; Gone = @($_.Gone) } } | ConvertTo-Json -Compress -Depth 3`;
  const got = (await ps(body)) as { Action: string; Gone: string[] }[];
  cases.forEach(([name, , , want], i) => assert.deepEqual({ Action: got[i]!.Action, Gone: [...got[i]!.Gone] }, want, name));
});

test('the launch is the probe: no per-key call before it, a fresh list each launch, and a retry only before the child started', async () => {
  const src = await runner();
  assert.doesNotMatch(src.slice(src.indexOf('$wanted = '), src.lastIndexOf('Invoke-DaemonLoop {')), /^foreach \(\$k in \$wanted\)/m, 'no per-key loop before the launch');
  const last = src.slice(src.lastIndexOf('Invoke-DaemonLoop {'));
  assert.match(last, /^Invoke-DaemonLoop \{\n\s*\$script:keyed = @\(\$wanted\)\n\s*try \{/, 'every launch starts from the full list -- one bad vault read is never permanent');
  assert.match(last, /if \(Test-Path -LiteralPath \$script:runLog\) \{ throw \}/, 'a throw after the child started goes to the loop, never into a second launch');
  assert.match(last, /Update-KeyedAfterThrow -Err \$_ -Attempt \$launchFailures -MaxAttempts \$MAX_LAUNCH_FAILURES/, 'the attempt count is passed, not read through scope');
  // The names the launch block passes must still be the loop's own variables.
  const loop = src.slice(src.indexOf('function Invoke-DaemonLoop {'), src.indexOf('# --- key resolution'));
  assert.match(loop, /\$launchFailures = 0/);
  assert.match(src, /^\$MAX_LAUNCH_FAILURES = \d+/m);
  assert.match(src, /if \(\$null -eq \$Attempt -or \$null -eq \$MaxAttempts\) \{[\s\S]*?\$last = \$true/, 'a count that did not arrive fails open -- Senka starts');
  // The runLog guard is only sound because every attempt gets a NEW file name:
  // a previous attempt's log can never make this one look started.
  assert.match(loop, /do \{\n[^\n]*\n\s*\$script:runLog = New-LaunchLog\n/, 'a fresh launch log per attempt, before the launch');
  assert.match(src, /daemon-\$\(Get-Date -Format 'yyyyMMdd-HHmmss-fff'\)\.log/);
});
