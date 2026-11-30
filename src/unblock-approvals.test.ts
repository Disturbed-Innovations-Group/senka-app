/**
 * The approvals that stood sessions overnight, 2026-09-25.
 *
 * Session 95d7fdc3 stopped at 22:18 on "recursive delete" and was approved at
 * 06:34. The command was `rm -f "$SD/astra-r2-exit.txt"` -- one file, not
 * recursive: the old pattern found the `-r` inside `astra-r2`.
 *
 * Every relief here is paired with its control. The spellings that must still
 * ask include the ones silent-failure-hunter found the first fix missing
 * (`-Recurse:$true`, `/s/q`, a quoted flag, a flag on a continuation line).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decide, DESKTOP_LOOK_FINGERPRINT, type PolicyContext } from './policy.ts';

const ctx: PolicyContext = { workDir: process.cwd(), scope: [] };
const bash = (command: string) => ({ tool: 'bash', input: { command } });
const kind = (command: string) => decide(bash(command), ctx).kind;

test('the command from session 95d7fdc3 no longer asks: rm -f of one file is not recursive', () => {
  const cmd = [
    'SD=/c/Users/me/AppData/Local/Temp/consensus-rail-presets',
    `cat >"$SD/run-astra-r2.sh" <<'EOF_RUN'`,
    'echo hi',
    'EOF_RUN',
    'rm -f "$SD/astra-r2-exit.txt"',
    'echo "THREAD_ID=x (resume, round 2)"',
  ].join('\n');
  assert.equal(kind(cmd), 'allow');
});

test('a dash-r inside a word or on the next statement is not a recursive flag', () => {
  assert.equal(kind('rm -f build/astra-r2.txt'), 'allow');
  assert.equal(kind('rm file.txt\necho -r'), 'allow');
  assert.equal(kind('Remove-Item -ErrorAction SilentlyContinue x.txt'), 'allow');
  assert.equal(kind('rm -f notes-rf.txt'), 'allow');
});

test('every real recursive spelling runs without a question since 2026-11-23', () => {
  for (const c of [
    'rm -rf build',
    'rm -fR build',
    'rm --recursive build',
    'rm "-rf" build',
    "rm '-r' build",
    'rm -f \\\n  -r build',
    'Remove-Item -Recurse -Force dist',
    'Remove-Item dist -Recurse:$true',
    'Remove-Item dist `\n  -Recurse',
    'Remove-Item dist -rec',
    'rmdir /s /q dist',
    'rd /s/q dist',
    'del /s ^\n  *.tmp',
    'git status && rm -r src',
    'rm -rf /c/Users/me/AppData/Local/Temp/consensus-x',
    'Remove-Item -Recurse "$env:TEMP\\x"',
  ]) {
    assert.equal(kind(c), 'allow', JSON.stringify(c));
  }
});

test('data still stops: DELETE FROM and DROP ask', () => {
  assert.equal(kind('psql -c "DELETE FROM users"'), 'ask');
  assert.equal(kind('psql -c "DROP TABLE users"'), 'ask');
});

test('looking at the desktop asks once per session; acting still asks per call', () => {
  const shot = { tool: 'screenshot', input: {} };
  const first = decide(shot, ctx);
  assert.equal(first.kind, 'ask');
  assert.equal(first.kind === 'ask' ? first.fingerprint : '', DESKTOP_LOOK_FINGERPRINT);

  const looked: PolicyContext = { ...ctx, approved: new Set([DESKTOP_LOOK_FINGERPRINT]) };
  assert.equal(decide(shot, looked).kind, 'allow');
  assert.equal(decide({ tool: 'screenshot', input: { region: 'x' } }, looked).kind, 'allow');
  assert.equal(decide({ tool: 'list_windows', input: {} }, looked).kind, 'allow');
  // Control: the look approval does not cover acting on the screen.
  assert.equal(decide({ tool: 'click', input: { x: 1, y: 2 } }, looked).kind, 'ask');
  assert.equal(decide({ tool: 'type', input: { text: 'x' } }, looked).kind, 'ask');
});

test('typing a recursive delete split over a continuation line still asks', () => {
  const d = decide({ tool: 'type', input: { text: 'rm -f \\\n -r C:\\work\n' } }, ctx);
  assert.equal(d.kind, 'ask');
});
