/**
 * The Mac install is three files that must agree, and none of them can run
 * here: scripts/install.sh (registers the sign-in job, takes the update's
 * flags), app/main.js (starts that job by its label) and daemon.ts (runs
 * install.sh for an update). A rename in one of them is silent until a
 * colleague's Mac does nothing -- so the agreement is read from the files.
 */
import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

const root = join(import.meta.dirname, '..');
const read = (p: string) => readFileSync(join(root, p), 'utf8');

test('the window starts the LaunchAgent install.sh registers', () => {
  const sh = /^AGENT_LABEL='([^']+)'/m.exec(read('scripts/install.sh'))?.[1];
  const js = /const MAC_AGENT_LABEL = '([^']+)'/.exec(read('app/main.js'))?.[1];
  assert.ok(sh !== undefined && js !== undefined, 'both labels are found');
  assert.equal(js, sh);
});

test('every flag the update passes is one install.sh parses', () => {
  const daemon = read('src/daemon.ts');
  const line = /\[script, ('--dir'[^\]]*)\]/.exec(daemon)?.[1];
  assert.ok(line !== undefined, 'the posix update argv is found in daemon.ts');
  const flags = [...line.matchAll(/'(--[a-z-]+)'/g)].map((m) => m[1]);
  assert.ok(flags.length >= 4, flags.join(' '));
  const sh = read('scripts/install.sh');
  for (const f of flags) assert.match(sh, new RegExp(`^\\s+${f}\\)`, 'm'), `install.sh has no case for ${f}`);
});

test('the shell entry points are executable in the repository (mode 100755)', () => {
  // Written on Windows, a new file lands in the index as 100644 and a Mac's
  // double-click on Senka-Setup.command then fails with "Permission denied".
  const r = spawnSync('git', ['ls-files', '-s', '--', 'Senka-Setup.command', 'scripts/install.sh', 'scripts/run-local.sh'], { cwd: root, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const lines = r.stdout.trim().split('\n');
  assert.equal(lines.length, 3, `all three are tracked: ${r.stdout}`);
  for (const l of lines) assert.match(l, /^100755 /, l);
});

test('the shell scripts carry LF endings in the repository', () => {
  for (const p of ['scripts/install.sh', 'scripts/run-local.sh', 'Senka-Setup.command']) {
    assert.equal(read(p).includes('\r'), false, `${p} has CR: bash on a Mac would read "then\\r"`);
  }
});
