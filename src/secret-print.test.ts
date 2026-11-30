/**
 * No worker prints a key value, and a value that slips through is scrubbed.
 *
 * The commands are the ones measured on 2026-10-24 in session 22f0984f, where
 * Kimi's `secrets.ps1 export` put four vault keys into the transcript.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decide, printsSecretValue, type PolicyContext } from './policy.ts';
import { clearKnownSecrets, envSecretValues, redactKnown, useKnownSecrets } from './providers.ts';

const ctx: PolicyContext = { workDir: 'C:\\work\\repo', scope: [] };
const auto: PolicyContext = { ...ctx, autoApprove: true, approved: new Set(['*']) };
const sh = (command: string) => ({ tool: 'bash', input: { command } });

const MEASURED_EXPORT = String.raw`SENKA_SUPABASE_ACCESS_TOKEN=$(powershell -NoProfile -Command "& ~/.claude/scripts/secrets.ps1 export -Keys SENKA_SUPABASE_ACCESS_TOKEN 2>&1 | Select-String -Pattern 'X='")`;
const MEASURED_ECHO = String.raw`TOKEN=$(powershell.exe -NoProfile -Command "& 'C:/Users/A/.claude/scripts/secrets.ps1' run -Keys SENKA_SUPABASE_ACCESS_TOKEN -Command 'cmd /c echo %SENKA_SUPABASE_ACCESS_TOKEN%'")`;

test('the measured export and echo commands are denied, even with auto-approve', () => {
  for (const cmd of [MEASURED_EXPORT, MEASURED_ECHO, './scripts/secrets.ps1 export -Keys KIMI_CODING_API_KEY']) {
    for (const tool of ['bash', 'powershell', 'bg_start']) {
      const v = decide({ tool, input: { command: cmd } }, auto);
      assert.equal(v.kind, 'deny', `${tool}: ${cmd}`);
    }
  }
  assert.notEqual(printsSecretValue('secrets.ps1 run -Keys X -- bash -c "printenv"'), null);
  assert.notEqual(printsSecretValue('secrets.ps1 run -Keys X -- powershell -c "Write-Output $env:X"'), null);
  assert.notEqual(printsSecretValue('secrets.ps1 run -Keys X -- powershell -c "gci env:"'), null);
});

test('the bypasses measured by the silent-failure review are denied', () => {
  for (const cmd of [
    'secrets.ps1 -Force export -Name K',
    'secrets.ps1 -Name K -Force export',
    'secrets.ps1 -Verb export -Name K -Force',
    'secrets.ps1 -Verb:export -Name K',
    '$s="./scripts/secrets.ps1"; & $s export -Name K -Force',
    '& (gci ~/.claude/scripts/secr*.ps1) export -Name K',
    '. ~/.claude/scripts/secrets-core.ps1; Read-VaultFile | % { Unprotect-VaultValue $_ }',
    'secrets.ps1 run -Keys K -- node -e "console.log(process.env.K)"',
    `secrets.ps1 run -Keys K -- python -c "print(os.environ['K'])"`,
    'secrets.ps1 run -Keys K -- cmd /c set K',
    'secrets.ps1 run -Keys K -- powershell -c "$env:K"',
    `secrets.ps1 run -Keys K -- powershell -c "[Environment]::GetEnvironmentVariable('K')"`,
    'secrets.ps1 run -Keys K -- bash -c env',
    'secrets.ps1 run -- bash -c "echo $ANYTHING"',
  ]) {
    assert.equal(decide(sh(cmd), auto).kind, 'deny', cmd);
  }
});

test('an MCP tool carrying a command is held to the same deny', () => {
  for (const key of ['command', 'script', 'query']) {
    const v = decide({ tool: 'mcp__desktop__run_command', input: { [key]: './scripts/secrets.ps1 export -Keys X' } }, auto);
    assert.equal(v.kind, 'deny', key);
    assert.match(v.kind === 'deny' ? v.reason : '', /via mcp__desktop__run_command/);
  }
  assert.equal(decide({ tool: 'mcp__desktop__run_command', input: { command: 'git status' } }, auto).kind, 'allow');
});

test('by-reference use stays allowed', () => {
  for (const cmd of [
    './scripts/secrets.ps1 run -Keys KIMI_CODING_API_KEY -- node -e "fetch(u,{headers:{a:process.env.KIMI_CODING_API_KEY}})"',
    String.raw`powershell -File secrets.ps1 run -Keys X -Command "node -e \"console.log(process.env.X?.length||0)\""`,
    './scripts/secrets.ps1 run -Keys X -- node scripts/set-env-thing.mjs',
    'secrets.ps1 run -Keys K -- node build.mjs; echo $LASTEXITCODE',
    `secrets.ps1 run -Keys K -- bash -c 'export FOO=1 && node x.mjs'`,
    'echo hello && git status',
  ]) {
    assert.equal(printsSecretValue(cmd), null, cmd);
    assert.notEqual(decide(sh(cmd), ctx).kind, 'deny', cmd);
  }
});

test('a known key value is scrubbed from text; shape-alike fixtures are left alone', () => {
  clearKnownSecrets();
  const value = 'ark-c0ffee00-1111-2222-3333-444455556666';
  useKnownSecrets(envSecretValues({ DEEPSEEK_API_KEY: value, PATH: 'C:\\Windows\\system32;C:\\tools', HOME_DIR: 'C:\\Users\\someone-long' }));
  assert.equal(redactKnown(`DEEPSEEK_API_KEY=${value}\nok`), 'DEEPSEEK_API_KEY=REDACTED\nok');
  // Not a registered value: a test's fake key must survive for the next edit.
  assert.equal(redactKnown('const k = "sk-test-0123456789abcdef0123";'), 'const k = "sk-test-0123456789abcdef0123";');
  assert.equal(redactKnown('C:\\Windows\\system32'), 'C:\\Windows\\system32');
  clearKnownSecrets();
});

test('envSecretValues takes credential-named variables only', () => {
  const got = envSecretValues({
    KIMI_CODING_API_KEY: 'k'.repeat(30),
    FABLE_TOKEN: 't'.repeat(30),
    GOOGLE_AI_API_KEY: 'g'.repeat(30),
    SHORT_TOKEN: 'abc',
    PATH: 'p'.repeat(40),
    SENKA_STATE_ROOT: 'r'.repeat(40),
  });
  assert.deepEqual(got.sort(), ['g'.repeat(30), 'k'.repeat(30), 't'.repeat(30)]);
});
