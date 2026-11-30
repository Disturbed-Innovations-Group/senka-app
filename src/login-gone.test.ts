/**
 * A subscription login the vendor will not renew is a SIGN-IN problem, named by
 * the machine that holds it.
 *
 * Measured 2026-11-24/25: the hub's Claude login ended with the message below.
 * It was classified `transient`, so Claude rested 60 s and read "ready" again
 * for 21 hours while every turn was quietly taken by another model -- and the
 * sign-in recovery added the day before never showed, because it reacts to
 * `auth` only.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AvailabilityService, LOGIN_REFUSAL_TTL_MS } from './availability-service.ts';
import { classifyMessage, cliProvider } from './cli-provider.ts';
import { KNOWN_PROVIDERS, ProviderFailure } from './providers.ts';
import { Router } from './router.ts';
import { GONE_STDOUT, LOGIN_GONE_SAID, onFakeHub } from './test-fixtures/login-gone.ts';

const claude = KNOWN_PROVIDERS.find((p) => p.id === 'claude')!;

async function failure(run: () => Promise<unknown>): Promise<ProviderFailure> {
  const e = await run().then(
    () => assert.fail('the step should have failed'),
    (err: unknown) => err,
  );
  assert.ok(e instanceof ProviderFailure, `a ProviderFailure, got ${String(e)}`);
  return e;
}

test('the measured message is a sign-in problem, never a passing fault or a usage limit', () => {
  assert.equal(classifyMessage(LOGIN_GONE_SAID), 'auth');
  // The neighbours keep their own verdicts.
  assert.equal(classifyMessage('You have hit your usage limit'), 'rate_limit');
  assert.equal(classifyMessage('API Error: 500 internal error'), 'transient');
  assert.equal(classifyMessage('not logged in'), 'auth');
});

test('on the hub it is named as the HUB\'s login, and rests like any sign-in', async (t) => {
  const e = await onFakeHub(t, () => GONE_STDOUT, () => failure(() => cliProvider(claude, 'claude', 'claude-opus-5-5', undefined, 5_000).send([{ role: 'user', content: 'hi' }], [], 'test')));
  assert.equal(e.detail.kind, 'auth');
  assert.ok(e.detail.kind === 'auth' && e.detail.reason === "the hub's Claude login expired; sign in to claude on the hub again");
  assert.ok(e.detail.kind === 'auth' && e.detail.cooldownMs === LOGIN_REFUSAL_TTL_MS);
  assert.match(e.message, /cannot be renewed/, 'the CLI\'s own words are kept');
});

test('a CLI that says nobody is signed in is named the same way -- a hub that never had a login is not an unnamed "auth failed"', async (t) => {
  const said = JSON.stringify({ type: 'result', is_error: true, result: 'Not logged in · Please run /login', subtype: 'success' });
  const e = await onFakeHub(t, () => said, () => failure(() => cliProvider(claude, 'claude', 'claude-opus-5-5', undefined, 5_000).send([{ role: 'user', content: 'hi' }], [], 'test')));
  assert.ok(e.detail.kind === 'auth' && e.detail.reason === "the hub's Claude is not signed in; sign in to claude on the hub again");
});

test('on this computer it is named as this computer\'s login', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-login-gone-'));
  const fake = join(dir, 'fake.mjs');
  await writeFile(fake, `process.stdin.resume();process.stdin.on('end', () => { console.log(${JSON.stringify(GONE_STDOUT)}); process.exit(1); });`);
  const saved = process.env['SENKA_FAKE_CLI_JS'];
  process.env['SENKA_FAKE_CLI_JS'] = fake;
  const service = new AvailabilityService();
  try {
    const e = await failure(() => cliProvider(claude, 'claude', claude.model, undefined, 20_000, service).send([{ role: 'user', content: 'hi' }], [], 'test'));
    assert.ok(e.detail.kind === 'auth' && e.detail.reason === 'Claude login expired on this computer; sign in again');
  } finally {
    await service.close();
    if (saved === undefined) delete process.env['SENKA_FAKE_CLI_JS'];
    else process.env['SENKA_FAKE_CLI_JS'] = saved;
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('the lamp stays red until a real answer, and the panel offers the recovery of the right machine', async () => {
  const hubWhy = "the hub's Claude login expired; sign in to claude on the hub again";
  const dead = {
    id: 'claude',
    capabilities: [],
    send: async () => {
      throw new ProviderFailure({ kind: 'auth', cooldownMs: LOGIN_REFUSAL_TTL_MS, reason: hubWhy }, `claude CLI: ${LOGIN_GONE_SAID}`);
    },
  };
  let now = 1_000;
  const router = new Router([dead], () => now);
  await router.run({ task: 't', ctx: { workDir: tmpdir(), scope: [], planOnly: false } as never, system: 's', providerPlace: () => 'hub.test' });
  assert.equal(router.status()[0]?.why, hubWhy);
  // The rest ends; the refusal does not -- only a successful call proves access.
  now += LOGIN_REFUSAL_TTL_MS + 1;
  assert.equal(router.status().length, 0);
  assert.equal(router.rejectedAccess.get('claude')?.why, hubWhy);
  assert.equal(router.rejectedAccess.get('claude')?.place, 'hub.test');

  const src = await readFile(join(dirname(fileURLToPath(import.meta.url)), '..', 'web', 'app.js'), 'utf8');
  const head = src.indexOf('function providerRecovery(');
  let depth = 0;
  let end = head;
  for (let i = head; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) { end = i + 1; break; }
  }
  const recover = new Function(`${src.slice(head, end)}; return providerRecovery;`)() as (p: Record<string, unknown>) => { account: string; label: string } | null;
  assert.equal(recover({ id: 'claude', state: 'cooling', why: hubWhy, recoveryPlace: 'hub.test' })?.account, 'hub');
  // This computer's Claude, doing the hub's work, refused: recovered HERE even if the row still names the hub.
  assert.equal(recover({ id: 'claude', state: 'cooling', why: 'Claude login expired on this computer; sign in again', recoveryPlace: 'hub.test' })?.account, 'claude-code');
  assert.equal(recover({ id: 'claude', state: 'cooling', why: "the hub's Claude is not signed in; sign in to claude on the hub again", recoveryPlace: 'hub.test' })?.account, 'hub');
  assert.equal(recover({ id: 'claude', state: 'cooling', why: 'Claude login expired on this computer; sign in again', recoveryPlace: 'local' })?.account, 'claude-code');
});
