/**
 * A refused sign-in of a subscription model is SAID: once to the phone per
 * outage (and once a day while it lasts), in the header of every window until
 * a real answer ends it, and as a card in the session whose task another model
 * took over.
 *
 * Measured 2026-11-24/25: 202 refusals in 21 hours across 26 sessions, a green
 * lamp, one grey trace line per handover and not a single notification -- the
 * owner worked a whole day without knowing his main model was out.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Daemon } from './daemon.ts';
import { LOCAL, loginWatch } from './login-watch.ts';
import { ProviderFailure, type Provider, type Turn } from './providers.ts';
import { FAKE_HUB_HOST, GONE_STDOUT, LOGIN_GONE_SAID, onFakeHub } from './test-fixtures/login-gone.ts';

const WHY = 'Claude login expired on this computer; sign in again';
const HOUR = 60 * 60_000;

type Pushed = { title: string; body: string; tag?: string };

async function boot(providers: readonly Provider[]): Promise<{ daemon: Daemon; base: string; pushed: Pushed[]; close: () => Promise<void> }> {
  const daemon = new Daemon({ port: 0, stateRoot: await mkdtemp(join(tmpdir(), 'senka-login-alert-')), providers, system: 't' });
  const pushed: Pushed[] = [];
  (daemon as unknown as { push: { send: (m: Pushed) => Promise<{ sent: number; failed: string[]; removed: number }> } }).push = {
    send: async (m) => {
      pushed.push(m);
      return { sent: 1, failed: [], removed: 0 };
    },
  };
  const { port, close } = await daemon.start();
  return { daemon, base: `http://127.0.0.1:${port}`, pushed, close };
}

const idle: Provider = { id: 'claude', capabilities: ['shell', 'repo', 'write', 'judgement'], send: async (): Promise<Turn> => ({ text: 'OK', toolCalls: [], stop: 'end' }) };
/** Pushes are fired beside the event, not awaited by it. */
const settle = () => new Promise((r) => setTimeout(r, 60));

test('one outage is one push, however many calls are refused; a day later it is said again; a real answer ends it', async () => {
  loginWatch.reset();
  const { daemon, pushed, close } = await boot([idle]);
  try {
    const t0 = Date.parse('2026-11-24T16:30:00Z');
    for (let i = 0; i < 202; i++) loginWatch.refused('claude', LOCAL, WHY, t0 + i * 6 * 60_000 > t0 + 21 * HOUR ? t0 + 21 * HOUR : t0 + i * 6 * 60_000);
    await settle();
    assert.equal(pushed.length, 1, `pushed: ${JSON.stringify(pushed)}`);
    assert.match(pushed[0]?.title ?? '', /Claude.*(sign-in expired|istekla prijava)/);
    assert.match(pushed[0]?.body ?? '', /(on this computer|na ovom računaru)/);
    assert.doesNotMatch(JSON.stringify(pushed[0]), /cannot be renewed|setup-token/, 'the CLI\'s raw words stay off the lock screen');
    assert.deepEqual(daemon.providerStatus().loginAlerts.map((a) => [a.id, a.place, a.since, a.why]), [['claude', LOCAL, t0, WHY]]);

    loginWatch.refused('claude', LOCAL, WHY, t0 + 25 * HOUR);
    await settle();
    assert.equal(pushed.length, 2, 'still out a day later: said again');

    loginWatch.answered('claude', LOCAL, t0 + 26 * HOUR);
    assert.deepEqual(daemon.providerStatus().loginAlerts, [], 'the header alert goes with the real answer');
    loginWatch.refused('claude', LOCAL, WHY, t0 + 27 * HOUR);
    await settle();
    assert.equal(pushed.length, 3, 'a new outage is new news');
  } finally {
    await close();
  }
});

test('a push that reached no device is not "told": the next refusal tries again', async () => {
  loginWatch.reset();
  const { daemon, close } = await boot([idle]);
  let reach = false;
  let sends = 0;
  (daemon as unknown as { push: { send: () => Promise<{ sent: number; failed: string[]; removed: number }> } }).push = {
    send: async () => {
      sends++;
      return reach ? { sent: 1, failed: [], removed: 0 } : { sent: 0, failed: ['fcm: 503'], removed: 0 };
    },
  };
  try {
    const t0 = Date.now();
    loginWatch.refused('claude', LOCAL, WHY, t0);
    await settle();
    loginWatch.refused('claude', LOCAL, WHY, t0 + 30 * 60_000);
    await settle();
    assert.equal(sends, 2, 'not parked for a day behind a send that reached nobody');
    reach = true;
    loginWatch.refused('claude', LOCAL, WHY, t0 + 60 * 60_000);
    await settle();
    loginWatch.refused('claude', LOCAL, WHY, t0 + 90 * 60_000);
    await settle();
    assert.equal(sends, 3, 'once it arrived, it is said once');
  } finally {
    await close();
  }
});

test('the local fallback has its own alert while the hub is signed out', async (t) => {
  loginWatch.reset();
  await onFakeHub(t, () => GONE_STDOUT, async () => {
    const { daemon, pushed, close } = await boot([idle]);
    try {
      const alerts = () => daemon.providerStatus().loginAlerts.map((a) => a.place);
      loginWatch.refused('claude', FAKE_HUB_HOST, "the hub's Claude login expired; sign in on the hub again");
      loginWatch.refused('claude', LOCAL, WHY);
      await settle();
      assert.deepEqual(alerts(), [FAKE_HUB_HOST, LOCAL]);
      assert.equal(pushed.length, 2);
      loginWatch.answered('claude', LOCAL);
      assert.deepEqual(alerts(), [FAKE_HUB_HOST], 'a local answer leaves the hub outage alone');
    } finally {
      await close();
    }
  });
});

test('a refusal on a machine the model does not run on is not the outage', async () => {
  loginWatch.reset();
  const { daemon, pushed, close } = await boot([idle]);
  try {
    // No hub is set here, so Claude runs on this computer: an old hub's verdict is nobody's news.
    loginWatch.refused('claude', 'hub.gone.test', "the hub's Claude login expired; sign in to claude on the hub again");
    await settle();
    assert.equal(pushed.length, 0);
    assert.deepEqual(daemon.providerStatus().loginAlerts, []);
  } finally {
    await close();
  }
});

test('the session whose task another model took over is told why, as a notice of its own', async () => {
  loginWatch.reset();
  const work = await mkdtemp(join(tmpdir(), 'senka-login-alert-work-'));
  const hubWhy = "the hub's Claude login expired; sign in to claude on the hub again";
  const dead: Provider = {
    id: 'claude',
    capabilities: ['shell', 'repo', 'write', 'judgement'],
    async send(): Promise<Turn> {
      throw new ProviderFailure({ kind: 'auth', cooldownMs: 5 * 60_000, reason: hubWhy }, `claude CLI: ${LOGIN_GONE_SAID}`);
    },
  };
  let n = 0;
  const backup: Provider = {
    id: 'gpt',
    capabilities: ['shell', 'repo', 'write', 'judgement'],
    async send(_m, tools): Promise<Turn> {
      if (tools.length === 0) return { text: 'VERDICT: PASS', toolCalls: [], stop: 'end' };
      return n++ === 0 ? { text: '', toolCalls: [{ id: 'c1', name: 'done', input: { report: 'finished by the backup' } }], stop: 'tools' } : { text: 'done', toolCalls: [], stop: 'end' };
    },
  };
  const { base, close } = await boot([dead, backup]);
  const post = async (u: string, b: unknown) =>
    (await (await fetch(`${base}${u}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) })).json()) as Record<string, unknown>;
  try {
    const { id } = (await post('/api/session', { title: 'handed over', workDir: work, scope: [], proveBeforeDone: false })) as { id: string };
    await post(`/api/session/${id}/send`, { text: 'say hello' });
    let records: { t: string; source?: string; detail?: string; event?: string }[] = [];
    for (let i = 0; i < 100; i++) {
      records = ((await (await fetch(`${base}/api/session/${id}`)).json()) as { records: typeof records }).records;
      if (records.some((r) => r.t === 'outcome') && records.some((r) => r.t === 'notice')) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(records.some((r) => r.t === 'provider' && r.event === 'handoff'), 'the handover itself is still recorded');
    const notice = records.find((r) => r.t === 'notice' && r.source === 'interruption');
    assert.ok(notice, `no notice among ${JSON.stringify(records.map((r) => r.t))}`);
    assert.match(notice.detail ?? '', /(on the team server|na timskom serveru)/);
    assert.match(notice.detail ?? '', /(took over|preuzeo)/);
  } finally {
    await close();
  }
});

test('the header alert names the model and the machine, in the panel\'s language', async () => {
  const src = await readFile(join(dirname(fileURLToPath(import.meta.url)), '..', 'web', 'app.js'), 'utf8');
  const head = src.indexOf('function loginAlertText(');
  assert.notEqual(head, -1, 'loginAlertText() is gone');
  let depth = 0;
  let end = head;
  for (let i = head; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) {
      end = i + 1;
      break;
    }
  }
  const words = new Function(`${src.slice(head, end)}; return loginAlertText;`)() as (a: Record<string, unknown>, tr: (en: string, sr: string) => string) => { short: string; long: string };
  const alert = { id: 'claude', label: 'Claude (subscription)', place: 'hub.test', since: Date.parse('2026-11-24T16:30:00Z'), why: "the hub's Claude login expired; sign in to claude on the hub again" };
  assert.equal(words(alert, (en) => en).short, 'Claude (subscription) is down — sign-in expired on the server');
  assert.equal(words({ ...alert, place: 'local' }, (_en, sr) => sr).short, 'Claude (subscription) ne radi — istekla prijava na računaru');
  assert.match(words(alert, (en) => en).long, /stays until Claude \(subscription\) really answers/);
  // Wired: drawn from every status poll, and hidden only when the daemon lists no outage.
  assert.match(src, /if \(typeof renderLoginAlert === 'function'\) renderLoginAlert\(s\);/);
  assert.match(src, /loginAlertBtn\.hidden = !a;/);
});
