/**
 * A worker's `secrets.ps1 run` teaches the redactor the injected values before
 * the command runs, and a key it cannot learn stops the command (TODO -405).
 *
 * Paths are built per platform: the remote proof runs this suite on Linux.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { learnRunSecrets, runRequest, runRequests, type LearnExec } from './secret-learn.ts';
import { clearKnownSecrets, redactKnown } from './providers.ts';

const CWD = mkdtempSync(join(tmpdir(), 'secret-learn-'));
mkdirSync(join(CWD, 'scripts'));
const SCRIPT = join(CWD, 'scripts', 'secrets.ps1');
writeFileSync(SCRIPT, '# stand-in: the exec is faked, nothing runs this\n');
const OWNER_SCRIPT = join(homedir(), '.claude', 'scripts', 'secrets.ps1');

test('the measured command and common spellings are read as run + keys', () => {
  const measured = String.raw`TOKEN=$(powershell.exe -NoProfile -Command "& 'C:/Users/A/.claude/scripts/secrets.ps1' run -Keys SENKA_SUPABASE_ACCESS_TOKEN -Command 'cmd /c echo %SENKA_SUPABASE_ACCESS_TOKEN%'")`;
  assert.deepEqual(runRequest(measured, CWD)?.keys, ['SENKA_SUPABASE_ACCESS_TOKEN']);
  assert.match(runRequest(measured, CWD)?.script ?? '', /secrets\.ps1$/);
  assert.deepEqual(runRequest('./scripts/secrets.ps1 run -Keys A,B -- node x.mjs --Keys C', CWD)?.keys, ['A', 'B']);
  assert.deepEqual(runRequest('secrets.ps1 run -Keys "A", "B" -- node x.mjs', CWD)?.keys, ['A', 'B']);
  assert.equal(runRequest('./scripts/secrets.ps1 run -Keys A -- x', CWD)?.script, SCRIPT);
  assert.equal(runRequest('~/.claude/scripts/secrets.ps1 run -Keys A -- x', CWD)?.script, OWNER_SCRIPT);
  // Not a literal path: the owner's script, where the vault is.
  assert.equal(runRequest('& (gci ~/.claude/scripts/secr*.ps1) run -Keys A -- x', CWD)?.script, OWNER_SCRIPT);
  // Not a run, or a run the script itself refuses: nothing to learn.
  assert.equal(runRequest('secrets.ps1 list', CWD), null);
  assert.equal(runRequest('secrets.ps1 run -- node x.mjs', CWD), null);
  assert.equal(runRequest('git status', CWD), null);
});

test('the spellings the silent-failure review measured as missed are all read', () => {
  const keysOf = (cmd: string): unknown => {
    const r = runRequests(cmd, CWD);
    return 'refuse' in r ? 'REFUSE' : r.flatMap((q) => q.keys);
  };
  // Every run in one command, not only the first.
  assert.deepEqual(keysOf('secrets.ps1 run -Keys A -- a; secrets.ps1 run -Keys B -- node b.js'), ['A', 'B']);
  assert.deepEqual(keysOf('secrets.ps1 run -Keys A node a.js && secrets.ps1 run -Keys B node b.js'), ['A', 'B']);
  assert.deepEqual(keysOf('secrets.ps1 run -Keys:A -- x'), ['A']);
  assert.deepEqual(keysOf(`secrets.ps1 run -Keys @('A','B') -- x`), ['A', 'B']);
  // -Keys before the verb: PowerShell still binds run positionally.
  assert.deepEqual(keysOf('secrets.ps1 -Keys A run -- node x.js'), ['A']);
  // Script in a variable, a renamed copy, a backtick continuation.
  assert.deepEqual(keysOf('$s="$HOME/.claude/scripts/secrets.ps1"; & $s run -Keys A -- x'), ['A']);
  assert.deepEqual(keysOf('cp a/secrets.ps1 v.ps1 && ./v.ps1 run -Keys A -- x'), ['A']);
  assert.deepEqual(keysOf('secrets.ps1 `\n run -Keys A -- x'), ['A']);
  // The outer -Command of `powershell -Command "& ... run"` does not hide the run.
  assert.deepEqual(keysOf(`powershell -NoProfile -Command "& '${SCRIPT}' run -Keys A -Command 'node x.js'"`), ['A']);
  // Keys that are not literal names: refused, never "nothing to learn".
  assert.equal(keysOf('secrets.ps1 run -Keys $k -- x'), 'REFUSE');
  assert.equal(keysOf('secrets.ps1 run -Keys -- x'), 'REFUSE');
  // Not a script run at all.
  assert.deepEqual(keysOf('npm run build -- --Keys x'), []);
});

test('a value too short to redact, a throwing exec and Stop all refuse the command', async () => {
  const run = './scripts/secrets.ps1 run -Keys A -- node x.mjs';
  assert.match((await learnRunSecrets(run, CWD, async () => ({ code: 0, stdout: '"abc"' }))) ?? '', /too short/);
  assert.match((await learnRunSecrets(run, CWD, async () => { throw new Error('spawn EINVAL'); })) ?? '', /was not run/);
  const stop = new AbortController();
  stop.abort();
  assert.match((await learnRunSecrets(run, CWD, async () => ({ code: 0, stdout: '"x"' }), stop.signal)) ?? '', /Stopped/);
});

test('a learned value comes out REDACTED from anything the command prints afterwards', async () => {
  clearKnownSecrets();
  const value = 'sbp_' + 'f'.repeat(36);
  const asked: string[] = [];
  const exec: LearnExec = async (script, key) => {
    asked.push(`${script}|${key}`);
    return { code: 0, stdout: `Running with 1 secret(s) injected: ${key}\r\n${JSON.stringify(value)}\r\n` };
  };
  const why = await learnRunSecrets('./scripts/secrets.ps1 run -Keys SENKA_SUPABASE_ACCESS_TOKEN -- node -e "print it somehow"', CWD, exec);
  assert.equal(why, null);
  assert.deepEqual(asked, [`${SCRIPT}|SENKA_SUPABASE_ACCESS_TOKEN`]);
  // Whatever new spelling printed it, the result text no longer carries it.
  assert.equal(redactKnown(`token=${value}`), 'token=REDACTED');
  clearKnownSecrets();
});

test('a key that cannot be learned stops the command and names only the key', async () => {
  clearKnownSecrets();
  for (const exec of [
    (async () => ({ code: 1, stdout: 'Not in vault: NOPE.' })) as LearnExec,
    (async () => ({ code: 0, stdout: 'null' })) as LearnExec,
    (async () => ({ code: null, stdout: '' })) as LearnExec, // timed out or could not start
    (async () => ({ code: 0, stdout: 'not json' })) as LearnExec,
  ]) {
    const why = await learnRunSecrets('./scripts/secrets.ps1 run -Keys NOPE -- node x.mjs', CWD, exec);
    assert.match(why ?? '', /could not learn NOPE/);
    assert.match(why ?? '', /was not run/);
  }
  clearKnownSecrets();
});

test('a run of a script that does not exist is refused without spawning, and says where it looked', async () => {
  let spawned = 0;
  const exec: LearnExec = async () => {
    spawned++;
    return { code: 0, stdout: '"x"' };
  };
  const why = await learnRunSecrets('./no-such-dir/secrets.ps1 run -Keys A -- node x.mjs', CWD, exec);
  assert.match(why ?? '', /secrets\.ps1 is not at/);
  assert.equal(spawned, 0);
});

test('a command with no secrets.ps1 run never spawns anything', async () => {
  let spawned = 0;
  const exec: LearnExec = async () => {
    spawned++;
    return { code: 0, stdout: '"x"' };
  };
  assert.equal(await learnRunSecrets('npm test', CWD, exec), null);
  assert.equal(spawned, 0);
});
