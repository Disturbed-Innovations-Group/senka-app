/**
 * A worker that cannot finish is reported for what actually happened.
 *
 * TODO -245 (2026-10-02, session 48c28c4a): the Claude CLI answered "API Error:
 * 400 Claude Code 2.1.269 does not support this model; version 2.1.280 or newer
 * is required". The 400 made it `fatal`: no cooldown, so every next task tried
 * Claude again, and the owner was told nothing they could act on.
 *
 * TODO -216 (2026-09-30): "every provider is unavailable" was said when a
 * healthy worker only had one answer refused -- a failure, not a cooldown.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AvailabilityService } from './availability-service.ts';
import { OUTDATED_CLI_COOLDOWN_MS, cliProvider, outdatedCli } from './cli-provider.ts';
import { KNOWN_PROVIDERS, ProviderFailure } from './providers.ts';
import { Router, whyNoneFinished, type Attempt } from './router.ts';

const MEASURED = 'API Error: 400 Claude Code 2.1.269 does not support this model; version 2.1.280 or newer is required';

test('the measured message names both versions and the command that fixes it', () => {
  const why = outdatedCli('claude', MEASURED);
  assert.ok(why !== null);
  assert.match(why, /2\.1\.269/);
  assert.match(why, /2\.1\.280 or newer/);
  assert.match(why, /npm i -g @anthropic-ai\/claude-code@latest/);
});

test('an ordinary 400 is not taken for an outdated CLI', () => {
  assert.equal(outdatedCli('claude', 'API Error: 400 invalid_request_error: tools.0.input_schema'), null);
  assert.equal(outdatedCli('claude', 'not logged in'), null);
});

test('a version gate that is not the CLI refusing the model is not taken for one', () => {
  // What a build run by a tool prints -- it reaches failureFrom in tool error text.
  assert.equal(outdatedCli('agy', "Senka's tool run_command ended FAILED: Node.js version 20.0.0 or newer is required"), null);
  assert.equal(outdatedCli('claude', 'git version 2.40.0 or newer is required'), null);
});

test('a pre-release version is still read', () => {
  const why = outdatedCli('claude', 'Claude Code 2.1.269 does not support this model; version 2.1.280-beta.1 or newer is required');
  assert.match(why ?? '', /needs 2\.1\.280-beta\.1 or newer/);
});

test('a real refusal keeps its cause when stderr mentions an outdated CLI', async () => {
  // The answer is refused (no tool_calls) and the process exits 1 with the
  // phrase on stderr: the refusal is the cause, not the stray line.
  const e = await claudeStepFailure(`
process.stdin.resume();
process.stdin.on('end', () => {
  process.stderr.write(${JSON.stringify(MEASURED)});
  console.log(JSON.stringify({ type: 'result', is_error: true, result: 'API Error: 400 invalid_request_error', subtype: 'success' }));
  process.exit(1);
});
`);
  assert.equal(e.detail.kind, 'fatal');
  assert.doesNotMatch(e.message, /too old/);
});

/** Runs one claude step against a stand-in CLI and returns what it threw. */
async function claudeStepFailure(script: string): Promise<ProviderFailure> {
  const dir = await mkdtemp(join(tmpdir(), 'senka-outdated-'));
  const fake = join(dir, 'fake.mjs');
  await writeFile(fake, script);
  const saved = process.env['SENKA_FAKE_CLI_JS'];
  process.env['SENKA_FAKE_CLI_JS'] = fake;
  const service = new AvailabilityService();
  try {
    const cfg = KNOWN_PROVIDERS.find((p) => p.id === 'claude')!;
    const provider = cliProvider(cfg, 'claude', cfg.model, undefined, 20_000, service);
    const e = await provider.send([{ role: 'user', content: 'hi' }], [], 'test').then(
      () => assert.fail('the step should have failed'),
      (err: unknown) => err,
    );
    assert.ok(e instanceof ProviderFailure, `a ProviderFailure, got ${String(e)}`);
    return e;
  } finally {
    await service.close();
    if (saved === undefined) delete process.env['SENKA_FAKE_CLI_JS']; else process.env['SENKA_FAKE_CLI_JS'] = saved;
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

test('an outdated Claude CLI in its result event rests the worker and says how to fix it', async () => {
  const e = await claudeStepFailure(`
process.stdin.resume();
process.stdin.on('end', () => {
  console.log(JSON.stringify({ type: 'result', is_error: true, result: ${JSON.stringify(MEASURED)}, subtype: 'success' }));
  process.exit(1);
});
`);
  assert.equal(e.detail.kind, 'auth', 'rested until the owner updates it, not fatal');
  assert.ok(e.detail.kind === 'auth' && e.detail.cooldownMs === OUTDATED_CLI_COOLDOWN_MS);
  assert.ok(e.detail.kind === 'auth' && e.detail.reason === 'CLI too old');
  assert.match(e.message, /npm i -g @anthropic-ai\/claude-code@latest/);
  assert.match(e.message, /it said: .*does not support this model/, 'the original message is kept');
});

test('an outdated Claude CLI that only prints to stderr is read the same way', async () => {
  const e = await claudeStepFailure(`
process.stdin.resume();
process.stdin.on('end', () => {
  process.stderr.write(${JSON.stringify(MEASURED)});
  process.exit(1);
});
`);
  assert.equal(e.detail.kind, 'auth');
  assert.match(e.message, /too old for this model/);
});

test('the rested worker shows "CLI too old" on its lamp, and a later pick of it is reported as auth', async () => {
  const outdated = {
    id: 'claude',
    capabilities: [],
    send: async () => {
      throw new ProviderFailure({ kind: 'auth', cooldownMs: OUTDATED_CLI_COOLDOWN_MS, reason: 'CLI too old' }, `claude CLI: ${outdatedCli('claude', MEASURED)}`);
    },
  };
  const router = new Router([outdated], () => 1_000);
  const ctx = { workDir: tmpdir(), scope: [], planOnly: false } as never;
  await router.run({ task: 't', ctx, system: 's' });
  const [cd] = router.status();
  assert.equal(cd?.why, 'CLI too old');
  assert.equal(cd?.result, 'auth');
  const again = await router.run({ task: 't', ctx, system: 's', prefer: 'claude', pin: true });
  assert.equal(again.kind, 'all_unavailable');
  assert.equal(again.attempts[0]?.result, 'auth');
  assert.match(again.attempts[0]?.detail ?? '', /CLI too old/);
});

test('a refused answer is reported as a failure, not as "unavailable"', () => {
  const attempts: Attempt[] = [
    { provider: 'gemini', result: 'fatal', detail: 'the answer has no "tool_calls" list' },
    { provider: 'claude', result: 'transient', detail: 'HTTP 500' },
  ];
  const why = whyNoneFinished(attempts);
  assert.match(why, /^no worker finished the task: /);
  assert.match(why, /gemini failed: the answer has no "tool_calls" list/);
  assert.match(why, /claude is unavailable \(temporary error\): HTTP 500/);
  assert.doesNotMatch(why, /every/);
});

test('only cooldowns are reported as every worker unavailable', () => {
  const why = whyNoneFinished([
    { provider: 'gemini', result: 'rate_limit', detail: 'quota' },
    { provider: 'claude', result: 'auth', detail: 'claude CLI: too old' },
  ]);
  assert.match(why, /^every worker is unavailable: /);
  assert.match(why, /claude is unavailable \(cannot sign in or cannot run\): claude CLI: too old/);
});

test('with nothing tried, the resting workers are named instead of an empty list', () => {
  const why = whyNoneFinished([], [{ providerId: 'claude', until: 2, why: 'CLI too old' }]);
  assert.match(why, /claude is resting: CLI too old/);
  assert.notEqual(whyNoneFinished([]), 'every worker is unavailable: ');
});
