/**
 * While the hub waits for a Claude sign-in, Claude answers from this computer
 * (owner's decision, 2026-11-25: Claude is the main model; a day of work went
 * to other models because the hub's login had ended and this computer's own,
 * working sign-in was never asked).
 *
 * The rules kept here:
 *   - the step the hub refused runs ONCE more, on this computer -- a refused
 *     sign-in never reached a model, so nothing is done twice;
 *   - any other failure is never repeated here;
 *   - new steps start here without asking the hub again;
 *   - only a real answer from the hub (a probe) turns steps back to it.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AvailabilityService } from './availability-service.ts';
import { claudeRunsOn, cliProvider } from './cli-provider.ts';
import { Daemon } from './daemon.ts';
import { LOCAL, loginWatch } from './login-watch.ts';
import { KNOWN_PROVIDERS, ProviderFailure, type Provider, type Turn } from './providers.ts';
import { FAKE_HUB_HOST, GONE_STDOUT, LOGIN_GONE_SAID, answeredStdout, onFakeHub } from './test-fixtures/login-gone.ts';

const claude = KNOWN_PROVIDERS.find((p) => p.id === 'claude')!;
const MODEL = 'claude-opus-5-5';
const HUB_WHY = "the hub's Claude login expired; sign in to claude on the hub again";
const ask = (p: Provider): Promise<Turn> => p.send([{ role: 'user', content: 'hi' }], [], 'test');

/** This computer's own Claude: a stand-in CLI that prints `stdout` and counts its runs. */
async function localClaude(stdout: string | null): Promise<{ runs: () => Promise<number>; service: AvailabilityService; close: () => Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), 'senka-login-fallback-'));
  const log = join(dir, 'runs.log');
  await writeFile(log, '');
  const saved = process.env['SENKA_FAKE_CLI_JS'];
  if (stdout === null) delete process.env['SENKA_FAKE_CLI_JS'];
  else {
    const fake = join(dir, 'fake.mjs');
    await writeFile(
      fake,
      `import { appendFileSync } from 'node:fs';
process.stdin.resume();
process.stdin.on('end', () => {
  appendFileSync(${JSON.stringify(log)}, 'run\\n');
  console.log(${JSON.stringify(stdout)});
  process.exit(${stdout.includes('"is_error":true') ? 1 : 0});
});
`,
    );
    process.env['SENKA_FAKE_CLI_JS'] = fake;
  }
  const service = new AvailabilityService();
  return {
    service,
    runs: async () => (await readFile(log, 'utf8')).split('\n').filter((l) => l !== '').length,
    close: async () => {
      await service.close();
      if (saved === undefined) delete process.env['SENKA_FAKE_CLI_JS'];
      else process.env['SENKA_FAKE_CLI_JS'] = saved;
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    },
  };
}

test('the step the hub refused runs once on this computer, later steps start here, and only a real hub answer turns them back', async (t) => {
  loginWatch.reset();
  const local = await localClaude(answeredStdout(MODEL, 'from this computer'));
  let hubSays = GONE_STDOUT;
  try {
    await onFakeHub(t, () => hubSays, async (hub) => {
      const provider = cliProvider(claude, 'claude', MODEL, undefined, 20_000, local.service);

      // 1. The hub refuses its sign-in: the same step answers from this computer, exactly once.
      assert.equal((await ask(provider)).text, 'from this computer');
      assert.equal(hub.runs(), 1);
      assert.equal(await local.runs(), 1, 'one run here, not two');
      assert.equal(loginWatch.down('claude', FAKE_HUB_HOST), true, 'the hub stays marked refused: the fallback hides nothing');
      assert.equal(loginWatch.get('claude', LOCAL)?.ok, true);
      assert.equal(claudeRunsOn('claude', local.service), LOCAL);

      // 2. The next step does not ask the hub again.
      assert.equal((await ask(provider)).text, 'from this computer');
      assert.equal(hub.runs(), 1);
      assert.equal(await local.runs(), 2);

      // 3. A probe asks the hub, never this computer -- and a refusal there changes nothing.
      const probe = provider.at!({ model: MODEL, effort: 'low', probe: true });
      await assert.rejects(ask(probe), (e: unknown) => e instanceof ProviderFailure && e.detail.kind === 'auth' && e.detail.reason === HUB_WHY);
      assert.equal(hub.runs(), 2);
      assert.equal(await local.runs(), 2, 'a probe answered from this computer would "confirm" a hub that is still out');
      assert.equal(claudeRunsOn('claude', local.service), LOCAL);

      // 4. The hub is signed in again: the probe's real answer is the proof, and work returns to it.
      hubSays = answeredStdout(MODEL, 'from the hub');
      assert.equal((await ask(probe)).text, 'from the hub');
      assert.equal(claudeRunsOn('claude', local.service), FAKE_HUB_HOST);
      assert.equal((await ask(provider)).text, 'from the hub');
      assert.equal(await local.runs(), 2);
    });
  } finally {
    await local.close();
  }
});

test('a failure that is not a refused sign-in is never run again on this computer', async (t) => {
  loginWatch.reset();
  const local = await localClaude(answeredStdout(MODEL, 'from this computer'));
  try {
    await onFakeHub(t, () => JSON.stringify({ type: 'result', is_error: true, result: 'API Error: 500 internal error', subtype: 'success' }), async (hub) => {
      await assert.rejects(ask(cliProvider(claude, 'claude', MODEL, undefined, 20_000, local.service)), (e: unknown) => e instanceof ProviderFailure && e.detail.kind === 'transient');
      assert.equal(hub.runs(), 1);
      assert.equal(await local.runs(), 0);
    });
  } finally {
    await local.close();
  }
});

test('with no Claude on this computer the hub\'s refusal is the answer', async (t) => {
  loginWatch.reset();
  const local = await localClaude(null);
  try {
    await onFakeHub(t, () => GONE_STDOUT, async () => {
      const provider = cliProvider(claude, 'claude', MODEL, undefined, 20_000, local.service);
      await assert.rejects(ask(provider), (e: unknown) => e instanceof ProviderFailure && e.detail.kind === 'auth' && e.detail.reason === HUB_WHY);
      assert.equal(claudeRunsOn('claude', local.service), FAKE_HUB_HOST, 'nowhere else to run');
    });
  } finally {
    await local.close();
  }
});

test('both sign-ins refused: said as this computer\'s, then as the hub\'s -- never a loop between them', async (t) => {
  loginWatch.reset();
  const local = await localClaude(GONE_STDOUT);
  try {
    await onFakeHub(t, () => GONE_STDOUT, async (hub) => {
      const provider = cliProvider(claude, 'claude', MODEL, undefined, 20_000, local.service);
      await assert.rejects(ask(provider), (e: unknown) => e instanceof ProviderFailure && e.detail.kind === 'auth' && /on this computer/.test(String(e.detail.kind === 'auth' ? e.detail.reason : '')));
      assert.equal(hub.runs(), 1);
      assert.equal(await local.runs(), 1);
      // Both known refused: the hub is where the work is meant to run, so it is asked, once.
      await assert.rejects(ask(provider), (e: unknown) => e instanceof ProviderFailure && e.detail.kind === 'auth' && e.detail.reason === HUB_WHY);
      assert.equal(hub.runs(), 2);
      assert.equal(await local.runs(), 1);
      // Not forever: the person may have signed in here since, and nothing else would ask this computer again.
      loginWatch.refused('claude', LOCAL, 'Claude login expired on this computer; sign in again', Date.now() - 6 * 60_000);
      assert.equal(claudeRunsOn('claude', local.service), LOCAL, 'after a while this computer is tried again');
    });
  } finally {
    await local.close();
  }
});

test('the daemon keeps Claude on offer while this computer does its work, and says so in the status and in the session', async (t) => {
  loginWatch.reset();
  const local = await localClaude(answeredStdout(MODEL));
  const work = await mkdtemp(join(tmpdir(), 'senka-login-fallback-work-'));
  let n = 0;
  // A stand-in for the daemon's Claude: its probe is refused (the hub), its work answers (this computer).
  const standIn: Provider = {
    id: 'claude',
    capabilities: ['shell', 'repo', 'write', 'judgement'],
    at(tuning) {
      return tuning.probe === true
        ? { ...standIn, send: async () => Promise.reject(new ProviderFailure({ kind: 'auth', cooldownMs: 5 * 60_000, reason: HUB_WHY }, `claude CLI: ${LOGIN_GONE_SAID}`)) }
        : standIn;
    },
    async send(_m, tools): Promise<Turn> {
      if (tools.length === 0) return { text: 'VERDICT: PASS', toolCalls: [], stop: 'end' };
      return n++ === 0 ? { text: '', toolCalls: [{ id: 'c1', name: 'done', input: { report: 'finished here' } }], stop: 'tools' } : { text: 'done', toolCalls: [], stop: 'end' };
    },
  };
  try {
    await onFakeHub(t, () => GONE_STDOUT, async () => {
      const daemon = new Daemon({ port: 0, stateRoot: await mkdtemp(join(tmpdir(), 'senka-login-fallback-state-')), providers: [standIn], system: 't' });
      const { port, close } = await daemon.start();
      const base = `http://127.0.0.1:${port}`;
      const post = async (u: string, b: unknown) =>
        (await (await fetch(`${base}${u}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) })).json()) as Record<string, unknown>;
      try {
        loginWatch.refused('claude', FAKE_HUB_HOST, HUB_WHY);
        await daemon.probeLogin();
        const status = daemon.providerStatus();
        const row = status.all.find((p) => p.id === 'claude');
        assert.equal(row?.state, 'ready', 'a refused probe must not rest the model whose work this computer is doing');
        assert.equal(row?.runsOn, LOCAL);
        assert.equal(row?.recoveryPlace, FAKE_HUB_HOST, 'the recovery still points at the hub');
        assert.deepEqual(status.loginAlerts.map((a) => [a.id, a.place, a.fallback]), [['claude', FAKE_HUB_HOST, true]], 'the header alert stays: the hub is still out');

        const { id } = (await post('/api/session', { title: 'goes on', workDir: work, scope: [], proveBeforeDone: false })) as { id: string };
        await post(`/api/session/${id}/send`, { text: 'say hello' });
        let records: { t: string; source?: string; detail?: string }[] = [];
        for (let i = 0; i < 100; i++) {
          records = ((await (await fetch(`${base}/api/session/${id}`)).json()) as { records: typeof records }).records;
          if (records.some((r) => r.t === 'outcome') && records.some((r) => r.t === 'notice')) break;
          await new Promise((r) => setTimeout(r, 50));
        }
        const notices = records.filter((r) => r.t === 'notice' && /(from this computer|sa ovog računara)/.test(r.detail ?? ''));
        assert.equal(notices.length, 1, `said once in the session: ${JSON.stringify(records.filter((r) => r.t === 'notice'))}`);
      } finally {
        await close();
      }
    });
  } finally {
    await local.close();
  }
});
