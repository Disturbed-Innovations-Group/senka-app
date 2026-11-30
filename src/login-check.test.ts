/**
 * The subscription CLIs' sign-in checks.
 *
 * Measured 2026-09-28: `codex login status` and `agy models` ran as
 * spawnSync with 30 s and 60 s timeouts. While one ran the whole daemon stood
 * still, and a timeout was then reported -- and for Codex cached until the
 * next restart -- as "not signed in".
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
// The cache, single-flight and "maybe signed out" hint that loginCache held are
// tested where they now live: availability-service.test.ts.
import { agyVerdict, codexVerdict, runQuiet, LOGIN_REFUSAL_TTL_MS } from './cli-provider.ts';

const run = (o: Partial<{ stdout: string; stderr: string; timedOut: boolean; code: number | null; error: string }>) => ({
  stdout: '', stderr: '', timedOut: false, code: 0 as number | null, ...o,
});

test('a slow check does not stop the event loop', async () => {
  let ticks = 0;
  const beat = setInterval(() => ticks++, 20);
  const t0 = Date.now();
  const r = await runQuiet(process.execPath, ['-e', 'setTimeout(() => {}, 8000)'], process.env, 600);
  clearInterval(beat);
  assert.equal(r.timedOut, true, 'the check was cut at its timeout');
  assert.ok(Date.now() - t0 < 5000, 'and did not run to its own end');
  // spawnSync would leave this at 0: nothing else runs while it waits.
  assert.ok(ticks >= 10, `the daemon kept working while it waited (${ticks} ticks)`);
});

test('a check that answers is read, with its exit code', async () => {
  const r = await runQuiet(process.execPath, ['-e', 'console.log("Logged in using ChatGPT"); process.exit(3)'], process.env, 10_000);
  assert.equal(r.timedOut, false);
  assert.match(r.stdout, /ChatGPT/);
  assert.equal(r.code, 3);
});

test('a grandchild holding the pipes open does not keep the check from settling', async () => {
  // `node codex.js` starts a native codex; if that one keeps stdout, 'close'
  // never fires. The check must still end, a grace after the child exited.
  const script = `require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000)'], { stdio: 'inherit' }).unref(); console.log('parent done');`;
  const t0 = Date.now();
  const r = await runQuiet(process.execPath, ['-e', script], process.env, 20_000);
  assert.ok(Date.now() - t0 < 10_000, `settled after ${Date.now() - t0} ms, not when the grandchild ended`);
  assert.match(r.stdout, /parent done/);
  assert.equal(r.timedOut, false);
});


test('codex: a timeout, or a crash that says nothing about the sign-in, is transient', () => {
  const t = codexVerdict(run({ timedOut: true }));
  assert.ok(!t.ok && t.transient === true);
  const crash = codexVerdict(run({ code: 1, stderr: 'Error: failed to read config.toml' }));
  assert.ok(!crash.ok && crash.transient === true, 'a config error is not "run codex login"');
  assert.match(!crash.ok ? crash.why : '', /exit 1/);
});

test('codex: the subscription passes; an API-key or signed-out answer is a real refusal', () => {
  assert.deepEqual(codexVerdict(run({ stdout: 'Logged in using ChatGPT' })), { ok: true });
  const key = codexVerdict(run({ stdout: 'Logged in using an API key - sk-...' }));
  assert.ok(!key.ok && key.transient === undefined, 'key mode is refused and remembered -- it bills per token');
  const out = codexVerdict(run({ code: 1, stderr: 'Not logged in' }));
  assert.ok(!out.ok && out.transient === undefined);
});

test('agy: crash is transient, a sign-in message is a refusal', () => {
  assert.deepEqual(agyVerdict(run({ stdout: 'gemini-3.1-pro-high\n' })), { ok: true });
  // The real list of 2026-10-16: no 3.1 Pro any more, still signed in.
  const now = 'Fetching available models...\r\ngemini-4-argon-medium\tGemini 4 Argon (Medium)\r\ngemini-3.8-flash-high\tGemini 3.8 Flash (High)\r\nclaude-opus-5-5-high\tClaude Opus 5.5 (High)\r\n';
  assert.deepEqual(agyVerdict(run({ stdout: now })), { ok: true });
  // A line that only MENTIONS gemini- is not a model list.
  const mention = agyVerdict(run({ code: 1, stdout: 'Error: model gemini-4-argon-high needs sign in\n' }));
  assert.ok(!mention.ok && mention.transient === undefined, 'an error naming a model is not a sign-in');
  // A list with no Gemini model at all is not the AI Pro answer.
  const none = agyVerdict(run({ stdout: 'Fetching available models...\nclaude-opus-5-5-high\tClaude Opus 5.5 (High)\n' }));
  assert.ok(!none.ok);
  assert.match(!none.ok ? none.why : '', /lists no Gemini model/);
  const crash = agyVerdict(run({ code: 2, stderr: 'EBUSY: resource busy or locked' }));
  assert.ok(!crash.ok && crash.transient === true);
  const out = agyVerdict(run({ code: 1, stderr: 'Please sign in with your Google account' }));
  assert.ok(!out.ok && out.transient === undefined);
});

test('a refused sign-in rests the provider as long as the refusal is believed, not an hour', async () => {
  const src = await readFile(join(dirname(fileURLToPath(import.meta.url)), 'cli-provider.ts'), 'utf8');
  assert.match(src, /\{ kind: 'auth', cooldownMs: LOGIN_REFUSAL_TTL_MS \}/);
  const router = await readFile(join(dirname(fileURLToPath(import.meta.url)), 'router.ts'), 'utf8');
  assert.match(router, /d\.cooldownMs \?\? 60 \* 60 \* 1000/, 'the router honours it');
  assert.ok(LOGIN_REFUSAL_TTL_MS <= 5 * 60_000);
});

test('no sign-in check blocks: neither is spawnSync', async () => {
  const src = await readFile(join(dirname(fileURLToPath(import.meta.url)), 'cli-provider.ts'), 'utf8');
  assert.doesNotMatch(src, /spawnSync\(bin\.cmd, \[\.\.\.bin\.pre, 'login', 'status'\]/);
  assert.doesNotMatch(src, /spawnSync\(bin\.cmd, \[\.\.\.bin\.pre, 'models'\]/);
  // step(), stepAgy() and liveStep() (cli-live.ts): every spawn of a CLI.
  assert.equal((src.match(/await checkedCommand\(/g) ?? []).length, 3, 'every call site goes through the snapshot billing guard');
});
