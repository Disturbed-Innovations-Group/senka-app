/**
 * The app's MCP key save (web/settings-ui.js appKeySection) shows its steps and
 * restarts Senka only on the owner's press (owner, 2026-12-06): "done" is said
 * only once /api/status answers from a new process (restart.bootedAt).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

const read = (...p: string[]) => readFile(join(process.cwd(), ...p), 'utf8');
const slice = (s: string, from: string, to: string): string => {
  const a = s.indexOf(from);
  assert.ok(a >= 0, `missing ${from}`);
  const b = s.indexOf(to, a + from.length);
  assert.ok(b > a, `missing ${to}`);
  return s.slice(a, b);
};

test('saving the app key shows steps, offers Restart now, and never restarts by itself', async () => {
  const sec = slice(await read('web', 'settings-ui.js'), 'function appKeySection(', 'function removeButton(');
  assert.match(sec, /el\('ol', 'fo-set-steps'\)/);
  const connect = slice(sec, 'const connect = async () => {', 'const offerRestart = ');
  assert.doesNotMatch(connect, /\/api\/restart/, 'connecting must not restart Senka');
  assert.match(connect, /act\('Try again', connect\)/);
  assert.match(sec, /act\('Restart now', \(\) => restart\(li, go, false\)\)/);
  assert.match(sec, /'Restart now anyway'/);
  assert.match(sec, /`\/api\/restart\$\{now \? '\?now=1' : ''\}`/);
  assert.match(sec, /Restart waits for: /);
  // Done only from a new process.
  assert.match(slice(sec, 'const waitForBoot = ', '};\n'), /at !== before/);
  assert.match(sec, /Only the owner of this computer sees the connection state\./);
});

test('/api/status carries when this daemon process started', async () => {
  const d = await read('src', 'daemon.ts');
  assert.match(d, /const PROCESS_BOOTED_AT = Date\.now\(\);/);
  assert.match(slice(d, 'restart: {', 'pending:'), /bootedAt: PROCESS_BOOTED_AT,/);
});
