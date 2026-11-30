/**
 * The Accounts screen, proven against the outputs these tools REALLY produce.
 *
 * Every fixture below is a verbatim capture from this machine on 2026-09-21,
 * both branches of each tool, because the two traps here are only visible in
 * real output: claude exits 1 when signed OUT (so the exit code is not the
 * signal), and gemini exits 0 when it FAILS (so it is not the signal there
 * either, from the opposite side).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  readClaudeStatus,
  readCodexStatus,
  geminiState,
  catalogue,
  toRow,
  keyRow,
  readAccounts,
} from './accounts.ts';
import { KNOWN_PROVIDERS } from './providers.ts';

const ran = (
  over: Partial<{ code: number | null; stdout: string; stderr: string; spawnFailed: boolean; timedOut: boolean }> = {},
) => ({
  code: 0,
  stdout: '',
  stderr: '',
  spawnFailed: false,
  timedOut: false,
  ...over,
});

/** Captured verbatim: `claude auth status`, signed in. */
const CLAUDE_IN = JSON.stringify({
  loggedIn: true,
  authMethod: 'claude.ai',
  apiProvider: 'firstParty',
  analyticsDisabled: false,
  projectsDirectory: 'C:\\Users\\Korisnik\\.claude\\projects',
  configDirectory: 'C:\\Users\\Korisnik\\.claude',
  email: 'owner@example.com',
  orgId: 'e2be0ba0-c7cc-4c44-a511-729ca17e3d83',
  orgName: "owner@example.com's Organization",
  subscriptionType: 'max',
});

/** Captured verbatim with CLAUDE_CONFIG_DIR pointed at an empty directory. */
const CLAUDE_OUT = JSON.stringify({
  loggedIn: false,
  authMethod: 'none',
  apiProvider: 'firstParty',
  analyticsDisabled: false,
  projectsDirectory: 'C:\\tmp\\empty\\projects',
  configDirectory: 'C:\\tmp\\empty',
});

test('signed out is read from the ANSWER, not the exit code', () => {
  // MEASURED: signed-out exits 1. Mapping on the code would make every
  // signed-out row say "broken", and the owner would go looking for a fault
  // that is really just him not being signed in.
  const st = readClaudeStatus(ran({ code: 1, stdout: CLAUDE_OUT }));
  assert.equal(st.state, 'signed-out');
});

test('signed in yields exactly the allow-listed fields, and nothing else', () => {
  const st = readClaudeStatus(ran({ code: 0, stdout: CLAUDE_IN }));
  assert.equal(st.state, 'signed-in');
  assert.equal(st.state === 'signed-in' && st.who, 'owner@example.com');
  assert.equal(st.state === 'signed-in' && st.plan, 'Max', 'Anthropic plan names: max -> Max');

  // The org UUID and the local paths are in the tool's output and must NOT be
  // carried over: a row is what the owner needs to read, not a copy of an
  // internal object.
  const s = JSON.stringify(st);
  assert.equal(s.includes('e2be0ba0'), false, 'no org uuid');
  assert.equal(s.includes('configDirectory'), false, 'no local paths');
  assert.equal(s.includes('apiProvider'), false, 'no unrequested fields');
});

test('a token in the output can never reach the row', () => {
  // The guard that matters most. If a future release adds a credential to
  // this JSON, an allow-list ignores it; a copy would publish it.
  const withToken = JSON.stringify({
    loggedIn: true,
    email: 'owner@example.com',
    subscriptionType: 'max',
    accessToken: 'sk-ant-CANARY-0123456789',
    tokens: { id_token: 'eyJhbGciOiJIUzI1NiCANARY' },
  });
  const st = readClaudeStatus(ran({ stdout: withToken }));
  const s = JSON.stringify(st);
  assert.equal(/CANARY/.test(s), false, 'no canary anywhere in the row');
  assert.equal(/eyJ[A-Za-z0-9_-]{10,}/.test(s), false, 'no jwt-shaped string');
});

test('unreadable output produces a FIXED reason, never the parse error', () => {
  // JSON.parse QUOTES the input around the fault:
  //   Unexpected token '}', ..."ig", "x": }" is not valid JSON
  // With `why: e.message`, a half-written credential file puts part of a token
  // into the response and into every log that records it. That is the measured
  // leak class this guard exists for.
  //
  // MEASURED 2026-09-21, in two passes, each correcting this test rather than
  // the code:
  //   1. My first fixture put the canary at the END, where the error is
  //      "Unterminated string in JSON at position 36" and quotes NOTHING. The
  //      test passed against a deliberately leaking mutant -- green for the
  //      wrong reason.
  //   2. The second put a long canary before the fault, but Node quotes only
  //      ~10 characters around it: `..."ARY","x": }"`. Only the tail leaked.
  // So the canary is SHORT and sits immediately before the fault, and a
  // control below proves the fixture still provokes a quoting error at all.
  const LEAKY = '{"loggedIn":true,"t":"eyJhZ9X","x": }';
  const quoting = readClaudeStatus(ran({ stdout: LEAKY }));
  assert.equal(quoting.state, 'broken');
  assert.equal(
    quoting.state === 'broken' && /Z9X|eyJ|Unexpected|position/.test(quoting.why),
    false,
    'the reason quotes no part of the input, and is not the parser wording',
  );
  assert.equal(quoting.state === 'broken' && quoting.why.length > 0, true, 'but it still says something');

  // The control. Without it this test can go quiet again the day Node changes
  // its message: a fixture that stops provoking a quoting error would make the
  // assertion above pass for the wrong reason a third time.
  let quoted = '';
  try {
    JSON.parse(LEAKY);
  } catch (e) {
    quoted = e instanceof Error ? e.message : '';
  }
  assert.match(quoted, /Z9X/, 'the fixture really does make the parser quote the input');

  // And the truncated form, which quotes nothing, is still handled.
  const truncated = readClaudeStatus(ran({ stdout: '{"loggedIn":true,"t":"eyJhbGciCANARY' }));
  assert.equal(truncated.state, 'broken');
});

test('"Not logged in" is not read as "logged in"', () => {
  // It contains "logged in" as a substring, so the obvious order of checks
  // reports a signed-out tool as signed in -- confidently, with no error
  // anywhere.
  assert.equal(readCodexStatus(ran({ code: 1, stdout: 'Not logged in' })).state, 'signed-out');
  assert.equal(readCodexStatus(ran({ code: 0, stdout: 'Logged in using ChatGPT' })).state, 'signed-in');
});

test('codex reports HOW it is signed in, never as whom', () => {
  // The email exists only inside `id_token`. Decoding a JWT payload is still
  // reading a token, so the row stays blank on identity by design.
  const st = readCodexStatus(ran({ stdout: 'Logged in using ChatGPT' }));
  assert.equal(st.state === 'signed-in' && st.who, undefined, 'no identity claimed');
  assert.equal(st.state === 'signed-in' && st.plan, 'ChatGPT');
});

test('a tool that cannot be started is broken, not signed out', () => {
  // Three different situations the owner fixes three different ways.
  assert.equal(readClaudeStatus(ran({ spawnFailed: true })).state, 'broken');
  assert.equal(readCodexStatus(ran({ spawnFailed: true })).state, 'broken');
  assert.equal(readClaudeStatus(ran({ timedOut: true })).state, 'broken');
});

test('a tool that HUNG after printing is broken, not believed', () => {
  // MEASURED 2026-09-21, live, both directions. `child.kill()` fires after any
  // output has already arrived, so a timed-out run carries `code: null` AND a
  // non-empty stdout. The timeout used to be inferred as
  // `code === null && stdout === ''`, which that combination never satisfies:
  //
  //   claude, hung after printing a stale {"loggedIn":false}  -> "signed-out"
  //   codex,  hung after printing "Logged in using ChatGPT"   -> "signed-in"
  //
  // Both are FALSE states. A hung tool is fixed by killing it; being signed
  // out, by signing in. The flag is now carried as a fact, so neither the
  // words nor the exit code can talk over it.
  const claude = readClaudeStatus(ran({ code: null, timedOut: true, stdout: '{"loggedIn":false,"authMethod":"none"}' }));
  assert.equal(claude.state, 'broken', 'a hung claude is not a signed-out claude');

  const codex = readCodexStatus(ran({ code: null, timedOut: true, stdout: 'Logged in using ChatGPT' }));
  assert.equal(codex.state, 'broken', 'a hung codex is not a signed-in codex');

  // Even a hung tool that printed a COMPLETE, correct-looking answer.
  const full = readClaudeStatus(ran({ code: null, timedOut: true, stdout: CLAUDE_IN }));
  assert.equal(full.state, 'broken', 'a complete stale answer is still stale');
});

test('codex answers on STDERR, and that is its normal shape', () => {
  // MEASURED 2026-09-21 by running the exact argv the daemon uses:
  //   code: 0, stdout empty, stderr "Logged in using ChatGPT"
  // Every fixture in this file had put those words on stdout, so the suite was
  // green while the live daemon reported a correctly signed-in Codex as
  // `broken`. A review finding said "match stdout only"; following it without
  // measuring the real stream broke the working case.
  const real = readCodexStatus(ran({ code: 0, stdout: '', stderr: 'Logged in using ChatGPT\n' }));
  assert.equal(real.state, 'signed-in', 'the tool speaking on stderr is not a fault');
});

test('a nag on stderr cannot promote itself to signed-in', () => {
  // The other half of the same problem: an update notice or deprecation
  // warning reading "you must be logged in to ..." must not be read as a
  // statement about this tool's state. The exit code is what separates them --
  // a status command that failed does not report success.
  const noise = readCodexStatus({
    code: 1,
    stdout: '',
    stderr: 'warn: you must be logged in to use this feature',
    spawnFailed: false,
    timedOut: false,
  });
  assert.equal(noise.state, 'broken', 'words alone do not decide this');
  assert.notEqual(noise.state, 'signed-in');
});

test('the words and the exit code must agree, or it is broken', () => {
  // Measured: signed in exits 0, signed out exits 1. Where they disagree,
  // something is wrong that neither signal alone describes -- and a guess
  // between them is the answer that would be acted on silently.
  assert.equal(readCodexStatus(ran({ code: 7, stdout: 'Logged in using ChatGPT' })).state, 'broken');
  assert.equal(readCodexStatus(ran({ code: 0, stdout: 'Logged in using ChatGPT' })).state, 'signed-in');
  assert.equal(readCodexStatus(ran({ code: 1, stdout: 'Not logged in' })).state, 'signed-out');
});

test('Gemini uses Antigravity’s live answer and never treats a timeout or unreadable list as a login', () => {
  assert.equal(geminiState(ran({ stdout: 'gemini-4-argon-high\tGemini' })).state, 'signed-in');
  assert.equal(geminiState(ran({ stdout: 'gemini-4-argon-high', timedOut: true })).state, 'broken');
  assert.equal(geminiState(ran({ code: 1, stderr: 'not authenticated' })).state, 'signed-out');
  assert.deepEqual(geminiState(ran({ code: 1, stderr: 'unexpected CANARY' })).state, 'broken');
});

test('gemini offers no sign-out button, and says why', () => {
  // MEASURED: gemini has no logout subcommand. The only way out is deleting
  // the owner's credential file, which Senka does not do. An absent button
  // with no explanation reads as a bug.
  const spec = catalogue('C:\\home').find((s) => s.id === 'gemini');
  assert.ok(spec);
  assert.equal(spec.canSignOut, false);
  assert.equal(spec.signInCommand, 'agy', 'the sign-in button starts the Antigravity CLI Senka actually uses');
  assert.match(String(spec.bin), /agy/i, 'the installed check follows Antigravity, not the retired Gemini CLI');
  const row = toRow(spec, { state: 'signed-in' });
  assert.equal(row.canSignOut, false);
  assert.match(String(row.note), /sign-out/i, 'the row explains the missing control');
});

test('a missing tool still gets a row, and cannot be signed into', () => {
  // A catalogue built from discovery cannot render this state at all: the
  // tool would simply be absent, which looks identical to "everything fine".
  const spec = catalogue('C:\\home').find((s) => s.id === 'claude-code');
  assert.ok(spec);
  const row = toRow(spec, { state: 'not-installed' });
  assert.equal(row.state, 'not-installed');
  assert.equal(row.canSignIn, false, 'nothing to sign into');
  assert.equal(row.canSignOut, false);
});

test('sign-out is offered only while actually signed in', () => {
  const spec = catalogue('C:\\home').find((s) => s.id === 'codex');
  assert.ok(spec);
  assert.equal(toRow(spec, { state: 'signed-in', plan: 'ChatGPT' }).canSignOut, true);
  assert.equal(toRow(spec, { state: 'signed-out' }).canSignOut, false);
  assert.equal(toRow(spec, { state: 'broken', why: 'x' }).canSignOut, false);
});

test('every row carries the command, so a button is never the only way', () => {
  // The owner's decision: a button, with the exact command as the fallback
  // when no window appears. The command must therefore be on the row always,
  // not produced only when something fails.
  for (const spec of catalogue('C:\\home')) {
    const row = toRow(spec, { state: 'signed-out' });
    assert.equal(typeof row.signInCommand, 'string', `${spec.id} has a sign-in command`);
    assert.notEqual(row.signInCommand, '', `${spec.id}'s command is not empty`);
  }
});

test('a prepaid key is not a metered key, and neither is a login', () => {
  // Kimi For Coding is paid up front; DeepSeek bills per token. One "API key"
  // state for both would misreport what the owner pays for -- and he asked
  // specifically to see his subscriptions.
  const kimi = keyRow('kimi', 'Kimi', 'prepaid-key', 'store');
  assert.equal(kimi.funding, 'prepaid-key');
  assert.equal(kimi.state, 'key-present');
  assert.equal(kimi.canSignIn, false, 'there is nothing to sign in to');
  assert.equal(kimi.canSignOut, false);

  assert.equal(keyRow('deepseek', 'DeepSeek', 'metered-key', 'store').funding, 'metered-key');
  assert.equal(keyRow('kimi', 'Kimi', 'prepaid-key', null).state, 'signed-out');
});

test('a key from the ENVIRONMENT counts as present, and says so', async () => {
  // Senka accepts a key from its own store OR from the environment
  // (providers.ts resolveKeySource). MEASURED 2026-09-21: Senka's store is
  // empty on this machine while the owner's Kimi subscription key lives in a
  // separate DPAPI vault and reaches the daemon through
  // `secrets.ps1 run -Keys ...`. A store-only row reported "no key" for a
  // provider that works -- the same false-negative class as a wrong
  // "not signed in".
  const home = await mkdtemp(join(tmpdir(), 'senka-acc-'));
  const viaEnv = await readAccounts({
    home,
    keyNames: [],
    inEnv: (n) => n === 'KIMI_CODING_API_KEY',
    // Key-backed rows come FROM the registry now, rather than one being
    // written out by hand -- which is why DeepSeek never appeared on the
    // screen at all until this changed.
    providers: KNOWN_PROVIDERS,
  });
  const kimi = viaEnv.find((r) => r.id === 'kimi');
  assert.equal(kimi?.state, 'key-present', 'the environment answered');
  assert.match(String(kimi?.plan), /environment/, 'and the row says which source did');

  // Neither source: honestly absent.
  const neither = await readAccounts({ home, keyNames: [], inEnv: () => false , providers: KNOWN_PROVIDERS });
  assert.equal(neither.find((r) => r.id === 'kimi')?.state, 'signed-out');
});

test('the key row is built from a NAME, and no value is in reach', () => {
  const rows = [keyRow('kimi', 'Kimi', 'prepaid-key', 'store')];
  const s = JSON.stringify(rows);
  assert.equal(s.includes('sk-'), false, 'no key-shaped string');
  assert.equal(s.includes('KIMI_CODING_API_KEY'), false, 'not even the name is published');
});

test('one tool failing does not empty the whole screen', async () => {
  // MEASURED 2026-09-21: with a runner that rejects, readAccounts propagated
  // and the route answered 500 -- so a signed-in Claude and Codex rendered as
  // "Senka is not answering" because a third tool misbehaved. The owner cannot
  // tell a broken tool from a broken daemon, and the two are fixed differently.
  const home = await mkdtemp(join(tmpdir(), 'senka-acc-'));
  // Binaries that exist, so the runner is actually reached.
  for (const p of [
    ['AppData', 'Roaming', 'npm', 'node_modules', '@anthropic-ai', 'claude-code', 'bin'],
    ['AppData', 'Roaming', 'npm', 'node_modules', '@openai', 'codex', 'bin'],
  ]) {
    await mkdir(join(home, ...p), { recursive: true });
  }
  await writeFile(join(home, ...['AppData', 'Roaming', 'npm', 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe']), '', 'utf8');
  await writeFile(join(home, ...['AppData', 'Roaming', 'npm', 'node_modules', '@openai', 'codex', 'bin', 'codex.js']), '', 'utf8');

  let n = 0;
  const flaky = async () => {
    n++;
    if (n === 1) throw new Error('eyJhbGciCANARY exploded');
    return ran({ stdout: 'Logged in using ChatGPT' });
  };

  // The binaries above are laid out the Windows way (AppData\Roaming\npm), so
  // the catalogue is read the Windows way on every system that runs this.
  const rows = await readAccounts({ home, run: flaky, keyNames: [], providers: KNOWN_PROVIDERS, platform: 'win32' });
  assert.equal(rows.length, 5, 'every row is still present');
  assert.equal(rows.find((r) => r.id === 'claude-code')?.state, 'broken', 'the one that failed says so');
  assert.equal(rows.find((r) => r.id === 'codex')?.state, 'signed-in', 'and the next one still answered');
  // The thrown message is discarded, never carried into the row: it can quote
  // whatever a credential tool printed.
  assert.equal(/CANARY|eyJ/.test(JSON.stringify(rows)), false, 'nothing from the error reaches a row');
});

test('the whole screen reads without a cache, and lists a missing tool', async () => {
  // An empty home: nothing is installed, so every account row must say so
  // rather than vanish.
  const home = await mkdtemp(join(tmpdir(), 'senka-acc-'));
  let calls = 0;
  const run = async () => {
    calls++;
    return ran({ stdout: CLAUDE_IN });
  };

  const rows = await readAccounts({ home, run, keyNames: ['KIMI_CODING_API_KEY'] , providers: KNOWN_PROVIDERS });
  // Five, not four: three account tools plus BOTH key-backed providers. It was
  // four while kimi was written out by hand here and deepseek -- which has a
  // key on this machine and answers -- never reached the screen at all.
  assert.equal(rows.length, 5, 'three account tools plus both key-backed providers');
  assert.equal(calls, 0, 'a missing binary is never spawned');
  for (const id of ['claude-code', 'codex', 'gemini']) {
    assert.equal(rows.find((r) => r.id === id)?.state, 'not-installed', `${id} says it is missing`);
  }
  assert.equal(rows.find((r) => r.id === 'kimi')?.state, 'key-present', 'the key is seen by name');

  // Read twice: the second must do the work again, because the owner signs in
  // and out in his own terminal while the daemon is running.
  const again = await readAccounts({ home, run, keyNames: [] , providers: KNOWN_PROVIDERS });
  assert.equal(again.find((r) => r.id === 'kimi')?.state, 'signed-out', 'the second read saw the change');
});
