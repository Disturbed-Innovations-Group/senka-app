/**
 * The lamp of a subscription model follows what its login last really did,
 * on the machine that holds it (login-watch.ts, daemon.ts probeLogin).
 *
 * Measured 2026-11-25: "ready" meant "installed, and a hub is set". Claude Code
 * on the owner's computer was signed in, the hub's own Claude login had been
 * refused for 21 hours, and the panel stayed green the whole time.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cliProvider } from './cli-provider.ts';
import { Daemon } from './daemon.ts';
import { LOCAL, LoginWatch, loginWatch, type LoginEvent } from './login-watch.ts';
import { KNOWN_PROVIDERS, ProviderFailure, type Provider, type Turn } from './providers.ts';
import { FAKE_HUB_HOST, GONE_STDOUT, LOGIN_GONE_SAID, answeredStdout, onFakeHub } from './test-fixtures/login-gone.ts';

const HUB_WHY = "the hub's Claude login expired; sign in to claude on the hub again";
const claude = KNOWN_PROVIDERS.find((p) => p.id === 'claude')!;

test('a place is good after a real answer and bad after a refusal; two places are two facts', () => {
  const w = new LoginWatch();
  const seen: LoginEvent[] = [];
  w.onChange((e) => seen.push(e));
  assert.equal(w.down('claude', 'hub.test'), false, 'never asked is not down');
  w.answered('claude', LOCAL, 1_000);
  w.refused('claude', 'hub.test', HUB_WHY, 2_000);
  w.refused('claude', 'hub.test', HUB_WHY, 3_000);
  assert.equal(w.down('claude', 'hub.test'), true);
  assert.equal(w.down('claude', LOCAL), false, "this computer's login is its own fact");
  const hub = w.get('claude', 'hub.test');
  assert.equal(hub?.since, 2_000, 'the outage is dated from its first refusal');
  assert.equal(hub?.checkedAt, 3_000);
  w.answered('claude', 'hub.test', 4_000);
  assert.deepEqual(w.get('claude', 'hub.test'), { provider: 'claude', place: 'hub.test', ok: true, since: 4_000, checkedAt: 4_000, answeredAt: 4_000 });
  assert.deepEqual(seen.map((e) => e.kind), ['answered', 'refused', 'refused', 'answered']);
  assert.equal(seen[3]?.kind === 'answered' && seen[3].before?.ok, false, 'a listener can tell "came back" from "still fine"');
});

test('a listener that throws never reaches the model step that reported', () => {
  const w = new LoginWatch();
  w.onChange(() => {
    throw new Error('boom');
  });
  assert.doesNotThrow(() => w.refused('claude', LOCAL, 'x'));
  assert.equal(w.down('claude', LOCAL), true);
});

test('a real Claude step records its verdict against the hub it ran on, and nothing against this computer', async (t) => {
  loginWatch.reset();
  let out = GONE_STDOUT;
  await onFakeHub(t, () => out, async () => {
    const provider = cliProvider(claude, 'claude', 'claude-opus-5-5', undefined, 5_000);
    const ask = () => provider.send([{ role: 'user', content: 'hi' }], [], 'test');
    await assert.rejects(ask(), ProviderFailure);
    const refused = loginWatch.get('claude', FAKE_HUB_HOST);
    assert.equal(refused?.ok, false);
    assert.equal(refused?.why, HUB_WHY);
    assert.equal(loginWatch.get('claude', LOCAL), undefined, 'the hub refusing says nothing about this computer');
    out = answeredStdout('claude-opus-5-5');
    assert.equal((await ask()).text, 'OK');
    assert.equal(loginWatch.get('claude', FAKE_HUB_HOST)?.ok, true);
  });
});

test('a fault that is no sign-in problem changes no verdict, it only asks to be looked at again', async (t) => {
  loginWatch.reset();
  const seen: string[] = [];
  const stop = loginWatch.onChange((e) => seen.push(e.kind));
  try {
    await onFakeHub(t, () => JSON.stringify({ type: 'result', is_error: true, result: 'API Error: 500 internal error', subtype: 'success' }), async () => {
      await assert.rejects(cliProvider(claude, 'claude', 'claude-opus-5-5', undefined, 5_000).send([{ role: 'user', content: 'hi' }], [], 'test'), ProviderFailure);
    });
    assert.deepEqual(seen, ['stumbled']);
    assert.equal(loginWatch.get('claude', FAKE_HUB_HOST), undefined);
  } finally {
    stop();
  }
});

/** A daemon with one stand-in Claude whose next answer is `next()`. */
async function daemonWith(next: () => Turn): Promise<{ daemon: Daemon; asked: () => number; close: () => Promise<void> }> {
  // The registry's Claude must be offerable for a probe to be asked: a stand-in CLI path makes it so (it is never run).
  const saved = process.env['SENKA_FAKE_CLI_JS'];
  process.env['SENKA_FAKE_CLI_JS'] = join(dirname(fileURLToPath(import.meta.url)), 'test-fixtures', 'fake-claude-live.mjs');
  let asked = 0;
  const provider: Provider = {
    id: 'claude',
    capabilities: ['shell', 'repo', 'write', 'judgement'],
    async send(): Promise<Turn> {
      asked++;
      return next();
    },
  };
  const daemon = new Daemon({ port: 0, stateRoot: await mkdtemp(join(tmpdir(), 'senka-login-probe-')), providers: [provider], system: 't' });
  const { close } = await daemon.start();
  return {
    daemon,
    asked: () => asked,
    close: async () => {
      await close();
      if (saved === undefined) delete process.env['SENKA_FAKE_CLI_JS'];
      else process.env['SENKA_FAKE_CLI_JS'] = saved;
    },
  };
}

const lamp = (d: Daemon): { state: string; why: string } => {
  const row = d.providerStatus().all.find((p) => p.id === 'claude');
  assert.ok(row, 'the status lists Claude');
  return { state: row.state, why: row.why };
};

test('the probe turns the lamp red on a refused sign-in and green again only on a real answer', async () => {
  let gone = true;
  const { daemon, asked, close } = await daemonWith(() => {
    if (gone) throw new ProviderFailure({ kind: 'auth', cooldownMs: 5 * 60_000, reason: HUB_WHY }, `claude CLI: ${LOGIN_GONE_SAID}`);
    return { text: 'OK', toolCalls: [], stop: 'end' };
  });
  try {
    assert.equal(lamp(daemon).state, 'ready', 'nothing asked yet: the old "installed" green');
    await daemon.probeLogin();
    assert.deepEqual(lamp(daemon), { state: 'cooling', why: HUB_WHY });
    // Still refused: asked again, still red.
    await daemon.probeLogin();
    assert.equal(asked(), 2);
    assert.equal(lamp(daemon).state, 'cooling');
    gone = false;
    await daemon.probeLogin();
    assert.equal(lamp(daemon).state, 'ready');
  } finally {
    await close();
  }
});

test('a probe that gets no verdict leaves the lamp as it was, and a usage-limit rest is not probed', async () => {
  let mode: 'timeout' | 'limit' = 'timeout';
  const { daemon, asked, close } = await daemonWith(() => {
    if (mode === 'timeout') throw new ProviderFailure({ kind: 'transient', status: 504 }, 'claude CLI step timed out');
    throw new ProviderFailure({ kind: 'rate_limit', retryAfterMs: 60_000 }, 'usage limit');
  });
  try {
    await daemon.probeLogin();
    assert.equal(lamp(daemon).state, 'ready', 'a timeout is not a refused sign-in');
    (daemon as unknown as { router: { cooldown: (id: string, ms: number, why: string) => void } }).router.cooldown('claude', 60_000, 'rate limited');
    mode = 'limit';
    const before = asked();
    await daemon.probeLogin();
    assert.equal(asked(), before, 'asking a rested model for its sign-in would only repeat the limit');
    assert.deepEqual(lamp(daemon), { state: 'cooling', why: 'rate limited' });
  } finally {
    await close();
  }
});

test('watching asks once at start and again on the timer, and stops with the daemon', async () => {
  const { daemon, asked, close } = await daemonWith(() => ({ text: 'OK', toolCalls: [], stop: 'end' }));
  try {
    daemon.watchLogins(40);
    for (let i = 0; i < 100 && asked() < 2; i++) await new Promise((r) => setTimeout(r, 20));
    assert.ok(asked() >= 2, `asked ${asked()} time(s)`);
  } finally {
    await close();
  }
  const after = asked();
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(asked(), after, 'no probe after close');
});
