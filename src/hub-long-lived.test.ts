/**
 * The hub's long-lived Claude sign-in (`claude setup-token`, hub-logins.ts).
 *
 * An ordinary login ended without warning on 2026-11-24 and was not seen for 21
 * hours. This one lasts about a year: it reaches the Claude CLI only, it is
 * proven by a real turn each time the hub starts, its last day is written down
 * the day it is made and said a month and a week ahead -- and the key itself is
 * never in an answer, a log line or a child that is not Claude.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hashToken } from './auth.ts';
import { Daemon, daysLeft } from './daemon.ts';
import { addPerson, startHub, type Hub } from './hub.ts';
import { runOnHub } from './hub-client.ts';
import { CLAUDE_TOKEN_ENV, CLAUDE_TOKEN_EXPIRES_ENV, longLivedClaude } from './hub-logins.ts';
import { loginWatch } from './login-watch.ts';
import { type Provider, type Turn } from './providers.ts';
import { FAKE_HUB_HOST, GONE_STDOUT, LOGIN_GONE_SAID, answeredStdout, onFakeHub } from './test-fixtures/login-gone.ts';

const SECRET = 'sk-' + 'ant-oat01-NOT-A-REAL-TOKEN-0123456789';

test('the token is seen as "set, ends on that day" -- never as its value', () => {
  assert.equal(longLivedClaude({}), null);
  assert.equal(longLivedClaude({ [CLAUDE_TOKEN_ENV]: '' }), null);
  const known = longLivedClaude({ [CLAUDE_TOKEN_ENV]: SECRET, [CLAUDE_TOKEN_EXPIRES_ENV]: '2027-11-25' });
  assert.deepEqual(known, { expiresAt: '2027-11-25T00:00:00.000Z' });
  assert.deepEqual(longLivedClaude({ [CLAUDE_TOKEN_ENV]: SECRET }), { expiresAt: null }, 'no day written down is said, not invented');
  assert.doesNotMatch(JSON.stringify(known), /sk-ant/);
});

interface Seen {
  readonly token: string | null;
  readonly probe: boolean;
  readonly codex: boolean;
}

/** A hub whose every CLI is a stand-in that writes down the sign-in it was given. */
async function hubWith(env: Record<string, string>, opts: { probeOut?: string; home?: string } = {}): Promise<{ hub: Hub; base: string; seen: () => Seen[]; lines: string[] }> {
  const dir = mkdtempSync(join(tmpdir(), 'senka-hub-long-lived-'));
  const log = join(dir, 'seen.jsonl');
  writeFileSync(log, '');
  const fake = join(dir, 'fake.mjs');
  const probeOut = opts.probeOut ?? JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'ok' });
  writeFileSync(
    fake,
    `import { appendFileSync } from 'node:fs';
const probe = process.argv.includes('Reply with the single word: ok');
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ token: process.env.${CLAUDE_TOKEN_ENV} ?? null, probe, codex: process.argv.includes('exec') || process.argv.includes('app-server') }) + '\\n');
// A CLI that prints the sign-in it was given -- the real one has no reason to; should it, the hub must not pass it on.
const token = process.env.${CLAUDE_TOKEN_ENV} ?? 'none';
process.stderr.write('debug: bearer ' + token.slice(0, 9));
await new Promise((resolve) => setTimeout(resolve, 100));
process.stderr.write(token.slice(9) + '\\n');
if (probe) {
  console.log(${JSON.stringify(probeOut)});
  process.exit(${probeOut.includes('"is_error":true') ? 1 : 0});
}
process.stdin.resume();
process.stdin.on('end', () => { console.log(${JSON.stringify(answeredStdout('claude-opus-5-6'))}); process.exit(0); });
`,
  );
  const config = join(dir, 'hub.json');
  addPerson(config, 'korisnik', hashToken('tok-a'), true);
  const lines: string[] = [];
  const hub = await startHub({
    port: 0,
    host: '127.0.0.1',
    configFile: config,
    env: { ...process.env, SENKA_FAKE_CLI_JS: fake, ...(opts.home !== undefined ? { HOME: opts.home } : {}), ...env },
    log: (l) => void lines.push(l),
  });
  return { hub, base: `http://127.0.0.1:${hub.port}`, lines, seen: () => readFileSync(log, 'utf8').split('\n').filter((l) => l !== '').map((l) => JSON.parse(l) as Seen) };
}

const logins = async (base: string): Promise<Record<string, unknown>> => (await (await fetch(`${base}/hub/logins`, { headers: { authorization: 'Bearer tok-a' } })).json()) as Record<string, unknown>;

async function startProbeOf(base: string): Promise<{ ok: boolean; why?: string; at: string }> {
  for (let i = 0; i < 200; i++) {
    const p = ((await logins(base))['claudeLongLived'] as { startProbe?: { ok: boolean; why?: string; at: string } | null } | undefined)?.startProbe;
    if (p) return p;
    await new Promise((r) => setTimeout(r, 25));
  }
  return assert.fail('the hub never reported its start check');
}

test('set: proven by a real turn at start, given to Claude only, and an expired login file beside it refuses nothing', async () => {
  // The ordinary login file as it was on 2026-11-24: past its expiry, nothing to renew it with.
  const home = mkdtempSync(join(tmpdir(), 'senka-hub-home-'));
  mkdirSync(join(home, '.claude'), { recursive: true });
  writeFileSync(join(home, '.claude', '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'x', expiresAt: Date.now() - 60_000 } }));
  const s = await hubWith({ [CLAUDE_TOKEN_ENV]: SECRET, [CLAUDE_TOKEN_EXPIRES_ENV]: '2027-11-25' }, { home });
  try {
    const probe = await startProbeOf(s.base);
    assert.equal(probe.ok, true);
    const target = { url: s.base, token: 'tok-a' };
    const claude = await runOnHub(target, { mode: 'plain', model: 'claude-opus-5-6', system: 's' }, 'hi', 20_000);
    assert.equal(claude.code, 0, claude.stderr);
    assert.match(claude.stderr, /debug: bearer \[sign-in\]/, 'what the run sends back to a computer has the key cut out');
    assert.doesNotMatch(`${claude.stdout}${claude.stderr}`, /sk-ant|NOT-A-REAL-TOKEN/);
    // The hub names its running process, so a sign-in over ssh can check it reached this hub (hub-signin.ts sameHub).
    assert.match(String(((await (await fetch(`${s.base}/health`)).json()) as { instance?: unknown }).instance), /^[0-9a-f-]{36}$/);
    await runOnHub(target, { cli: 'codex', mode: 'plain', model: 'gpt-5.6-sol', system: 's' }, 'hi', 20_000, undefined, 'codex');
    const seen = s.seen();
    assert.deepEqual(seen.filter((x) => !x.codex).map((x) => x.token), [SECRET, SECRET], 'the start check and the Claude run both had it');
    // The run, and sometimes the limits read beside it (`codex app-server`), which was counted as Claude's here.
    assert.deepEqual([...new Set(seen.filter((x) => x.codex).map((x) => x.token))], [null], 'Codex is never handed Claude\'s sign-in');

    const told = await logins(s.base);
    assert.deepEqual((told['claudeLongLived'] as { expiresAt: string }).expiresAt, '2027-11-25T00:00:00.000Z');
    assert.doesNotMatch(JSON.stringify(told), /sk-ant/, 'the answer names the day, never the key');
    assert.doesNotMatch(s.lines.join('\n'), /sk-ant/, 'nor does the hub\'s log');
    assert.match(s.lines.join('\n'), /long-lived Claude sign-in answered a real turn at start \(ends 2027-11-25/);
  } finally {
    await s.hub.close();
  }
});

test('set but refused: the start check says so, in the CLI\'s words and without the key', async () => {
  const refused = JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: `Invalid bearer token ${SECRET}. ${LOGIN_GONE_SAID}` });
  const s = await hubWith({ [CLAUDE_TOKEN_ENV]: SECRET }, { probeOut: refused });
  try {
    const probe = await startProbeOf(s.base);
    assert.equal(probe.ok, false);
    assert.match(probe.why ?? '', /cannot be renewed/);
    assert.doesNotMatch(JSON.stringify(await logins(s.base)), /sk-ant/, 'a key the CLI echoes is cut out');
    assert.match(s.lines.join('\n'), /long-lived Claude sign-in FAILED its start check/);
    assert.doesNotMatch(s.lines.join('\n'), /sk-ant/);
  } finally {
    await s.hub.close();
  }
});

test('not set: nothing is asked at start and nothing is claimed', async () => {
  const s = await hubWith({});
  try {
    await new Promise((r) => setTimeout(r, 150));
    assert.deepEqual(s.seen(), [], 'no turn is spent on a sign-in that is not there');
    assert.equal((await logins(s.base))['claudeLongLived'], undefined);
  } finally {
    await s.hub.close();
  }
});

test('its last day is said a month and a week ahead, once each, and kept in the header until renewed', async (t) => {
  loginWatch.reset();
  assert.equal(daysLeft('2026-12-25T00:00:00Z', Date.parse('2026-11-25T00:00:00Z')), 30);
  assert.equal(daysLeft(null), null);
  const saved = process.env['SENKA_FAKE_CLI_JS'];
  // Offerable, so a probe is asked (the stand-in below answers it; this file is never run).
  process.env['SENKA_FAKE_CLI_JS'] = join(tmpdir(), 'never-run.mjs');
  const provider: Provider = { id: 'claude', capabilities: ['shell', 'repo', 'write', 'judgement'], send: async (): Promise<Turn> => ({ text: 'OK', toolCalls: [], stop: 'end' }) };
  const day = 24 * 60 * 60_000;
  let endsIn = 200;
  let revision = 'first';
  try {
    await onFakeHub(
      t,
      () => GONE_STDOUT,
      async () => {
        const daemon = new Daemon({ port: 0, stateRoot: await mkdtemp(join(tmpdir(), 'senka-long-lived-')), providers: [provider], system: 't' });
        const pushed: { title: string; body: string }[] = [];
        let deliveryFails = false;
        (daemon as unknown as { push: { send: (m: { title: string; body: string }) => Promise<{ sent: number; failed: string[]; removed: number }> } }).push = {
          send: async (m) => {
            pushed.push(m);
            return deliveryFails ? { sent: 0, failed: ['unreachable'], removed: 0 } : { sent: 1, failed: [], removed: 0 };
          },
        };
        const { close } = await daemon.start();
        const ends = () => daemon.providerStatus().loginAlerts.map((a) => [a.id, a.place, a.expiresInDays]);
        try {
          await daemon.probeLogin();
          assert.deepEqual(ends(), [], 'far from its end: nothing is said');
          assert.equal(pushed.length, 0);
          assert.equal(daemon.providerStatus().all.find((p) => p.id === 'claude')?.hubSignIn?.startProbe?.ok, true);

          endsIn = 20;
          await daemon.probeLogin();
          await daemon.probeLogin();
          assert.deepEqual(ends(), [['claude', FAKE_HUB_HOST, 20]]);
          assert.equal(pushed.length, 1, `a month ahead, once: ${JSON.stringify(pushed)}`);
          assert.match(pushed[0]?.body ?? '', /20/);

          endsIn = 5;
          await daemon.probeLogin();
          await daemon.probeLogin();
          assert.equal(pushed.length, 2, 'and again a week ahead');
          assert.deepEqual(ends(), [['claude', FAKE_HUB_HOST, 5]]);
          revision = 'replacement';
          deliveryFails = true;
          await daemon.probeLogin();
          assert.equal(pushed.length, 3, 'a replacement at the same threshold is warned');
          deliveryFails = false;
          await daemon.probeLogin();
          await daemon.probeLogin();
          assert.equal(pushed.length, 4, 'delivery is retried and stops after success');
        } finally {
          await close();
        }
      },
      () => ({ claudeLongLived: { revision, expiresAt: new Date(Date.now() + endsIn * day - 60_000).toISOString(), startProbe: { at: new Date().toISOString(), ok: true } } }),
    );
  } finally {
    if (saved === undefined) delete process.env['SENKA_FAKE_CLI_JS'];
    else process.env['SENKA_FAKE_CLI_JS'] = saved;
  }
});
