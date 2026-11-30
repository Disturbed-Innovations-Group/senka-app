/**
 * The shell the daemon runs must be a shell.
 *
 * These pin the failure measured 2026-09-19: `spawn('bash', ...)` on Windows
 * resolved to System32\bash.exe (the WSL launcher) whose only distribution was
 * `docker-desktop`, which has no /bin/bash. Exit 127 arrived with a Linux
 * error about /bin/bash, so it read as the worker's command being wrong rather
 * than the shell being absent -- and the bash tool stayed broken for a whole
 * session while every other tool worked.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findBash, NO_BASH, resetBashCache } from './shell.ts';
import { execute } from './tools.ts';

const WIN = process.platform === 'win32';

test('the resolved shell is never the WSL launcher', { skip: !WIN }, () => {
  resetBashCache();
  const found = findBash();
  assert.notEqual(found, null, 'Git Bash is installed on this machine');
  assert.doesNotMatch(
    found ?? '',
    /system32[\\/]bash\.exe$/i,
    'System32\\bash.exe is the WSL launcher, not a shell',
  );
  assert.match(found ?? '', /bash\.exe$/i, 'an actual bash.exe, by full path');
});

test('resolution never degrades to bare bash on Windows', { skip: !WIN }, () => {
  // A fallback to 'bash' would silently restore the WSL path. Absence must be
  // reported as absence.
  resetBashCache();
  const found = findBash();
  assert.notEqual(found, 'bash', 'a bare name would be resolved through PATH again');
});

test('an explicit override wins over discovery', { skip: !WIN }, () => {
  const before = process.env['SENKA_BASH'];
  try {
    // Any file that exists proves precedence without needing a second shell.
    process.env['SENKA_BASH'] = process.execPath;
    resetBashCache();
    assert.equal(findBash(), process.execPath);
  } finally {
    if (before === undefined) delete process.env['SENKA_BASH'];
    else process.env['SENKA_BASH'] = before;
    resetBashCache();
  }
});

test('the bash tool actually runs a POSIX command', async () => {
  // The end-to-end claim. Before this fix the same call returned
  // `exit 1 ... execvpe(/bin/bash) failed: No such file or directory`.
  resetBashCache();
  const r = await execute(
    { tool: 'bash', input: { command: 'echo senka-proof-$((6*7))' } },
    { workDir: process.cwd(), scope: [], autoApprove: true },
  );
  assert.equal(r.ok, true, `bash tool failed: ${r.ok ? '' : (r as { error?: string }).error}`);
  assert.match((r as { content: string }).content, /senka-proof-42/);
});

test('a worker with no shell is told what is missing, not given a Linux error', () => {
  // The message names the cause and the fix. "execvpe(/bin/bash) failed" names
  // neither, which is why nobody acted on it for a session.
  assert.match(NO_BASH, /WSL/);
  assert.match(NO_BASH, /Git for Windows/);
  assert.match(NO_BASH, /SENKA_BASH/);
});
