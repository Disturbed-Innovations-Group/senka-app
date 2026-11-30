/**
 * "Set up cloud worker" against a REAL Supabase (the local stack): the worker
 * account is really created, really enrolled under the owner, and the
 * password that goes to Fly really signs in. flyctl is a recorder -- nothing
 * reaches Fly from a test.
 *
 *   cd cloud && supabase start
 *   SENKA_CLOUD_TEST_URL=http://127.0.0.1:55621
 *   SENKA_CLOUD_TEST_KEY=<anon key printed by supabase start>
 */

import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';

import { Cloud, type SecretBox } from './cloud.ts';
import { setupCloudWorker, type FlyResult, type RunFly } from './cloud-setup.ts';

const res = (code: number, stdout = '', extra: Partial<FlyResult> = {}): FlyResult => ({ code, stdout, said: '', timedOut: false, truncated: false, ...extra });
import { JobBoard } from './job-board.ts';

const URL_ = process.env['SENKA_CLOUD_TEST_URL'] ?? '';
const KEY = process.env['SENKA_CLOUD_TEST_KEY'] ?? '';
const skipLive = URL_ !== '' && KEY !== '' ? false : 'set SENKA_CLOUD_TEST_URL and SENKA_CLOUD_TEST_KEY (a local `supabase start` in cloud/)';

class MemoryBox implements SecretBox {
  readonly map = new Map<string, string>();
  async load(): Promise<void> {}
  get(n: string): string | null {
    return this.map.get(n) ?? null;
  }
  async set(n: string, v: string): Promise<void> {
    this.map.set(n, v);
  }
  async delete(n: string): Promise<boolean> {
    return this.map.delete(n);
  }
  reason(): string | null {
    return null;
  }
}

const roots: string[] = [];
const clouds: Cloud[] = [];
after(async () => {
  for (const c of clouds) c.stop();
  for (const r of roots) await rm(r, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

async function cloud(): Promise<Cloud> {
  const root = await mkdtemp(join(tmpdir(), 'senka-setup-live-'));
  roots.push(root);
  const c = new Cloud({ stateRoot: root, secrets: new MemoryBox(), env: {} });
  clouds.push(c);
  await c.load();
  await c.setConfig(URL_, KEY);
  return c;
}

it('live cloud reachable (cloud setup)', { skip: skipLive }, () => {});

describe('set up cloud worker, against a real Supabase', { skip: skipLive }, () => {
  it('creates the worker account, enrols it under the owner, and stages a password that signs in', async () => {
    const owner = await cloud();
    await owner.signUp(`owner-${randomUUID().slice(0, 8)}@senka.test`, 'correct horse battery staple 9');
    await new JobBoard(owner).registerDesktop('pc');

    const calls: { args: string[]; stdin: string }[] = [];
    const fly: RunFly = async (args, stdin) => {
      calls.push({ args: [...args], stdin: stdin ?? '' });
      if (args[0] === 'apps' && args[1] === 'list') return res(0, '[{"Name":"senka-worker"}]');
      if (args[0] === 'secrets' && args[1] === 'list') return res(0, '[{"Name":"SENKA_WORKER_ENROL_CODE"}]');
      return res(0);
    };

    const r = await setupCloudWorker({
      owner,
      app: 'senka-worker',
      runFly: fly,
      lookupKey: (n) => (n === 'KIMI_CODING_API_KEY' ? 'sk-kimi-test' : null),
      makeWorkerCloud: async () => ({ cloud: await cloud(), cleanup: async () => {} }),
    });

    assert.equal(r.createdApp, false);
    assert.deepEqual(r.missing, ['DEEPSEEK_API_KEY'], 'a missing key is named, not hidden');
    assert.deepEqual(r.staged, ['SENKA_CLOUD_URL', 'SENKA_CLOUD_KEY', 'SENKA_WORKER_EMAIL', 'SENKA_WORKER_PASSWORD', 'SENKA_WORKER_ID', 'KIMI_CODING_API_KEY']);
    assert.match(r.workerEmail, /^owner-[0-9a-f]{8}\+senka-worker-[0-9a-f]{8}@senka\.test$/);

    // The owner sees the new cloud worker on their board.
    const ws = await new JobBoard(owner).workers();
    assert.ok(ws.some((w) => w.id === r.workerId && w.kind === 'cloud' && w.label === r.workerLabel && /^fly-[0-9a-f]{8}$/.test(w.label)));

    // What went to Fly: on stdin, never in argv, and it WORKS.
    const imp = calls.find((c) => c.args[0] === 'secrets' && c.args[1] === 'import');
    assert.ok(imp && imp.args.includes('--stage'));
    for (const c of calls) assert.ok(!c.args.some((a) => a.includes('=')), `a value in argv: ${c.args.join(' ')}`);
    const env = Object.fromEntries(imp.stdin.split('\n').map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
    assert.equal(env['SENKA_WORKER_ID'], r.workerId);
    assert.equal(env['KIMI_CODING_API_KEY'], 'sk-kimi-test');
    const worker = await cloud();
    await worker.signIn(env['SENKA_WORKER_EMAIL']!, env['SENKA_WORKER_PASSWORD']!);
    assert.ok(await new JobBoard(worker).heartbeat(r.workerId), 'the staged account really is that worker');

    // A stale enrol code beside the new id is removed.
    assert.ok(calls.some((c) => c.args.join(' ') === 'secrets unset SENKA_WORKER_ENROL_CODE --app senka-worker --stage'));
  });

  it('a missing app is created first', async () => {
    const owner = await cloud();
    await owner.signUp(`owner-${randomUUID().slice(0, 8)}@senka.test`, 'correct horse battery staple 9');
    const calls: string[] = [];
    const fly: RunFly = async (args) => {
      calls.push(args.join(' '));
      if (args[1] === 'list') return res(0, '[]');
      return res(0);
    };
    const r = await setupCloudWorker({
      owner, app: 'senka-worker', runFly: fly, lookupKey: () => 'k',
      makeWorkerCloud: async () => ({ cloud: await cloud(), cleanup: async () => {} }),
    });
    assert.equal(r.createdApp, true);
    assert.equal(calls[1], 'apps create senka-worker --org personal');
  });

  it('a Fly import that fails AFTER the worker exists names the worker and says pressing again makes a new one', async () => {
    const owner = await cloud();
    await owner.signUp(`owner-${randomUUID().slice(0, 8)}@senka.test`, 'correct horse battery staple 9');
    const fly: RunFly = async (args) => {
      if (args[1] === 'list') return res(0, '[{"Name":"senka-worker"}]');
      if (args[1] === 'import') return res(1, '', { said: 'Error: app not found' });
      return res(0);
    };
    await assert.rejects(
      setupCloudWorker({ owner, app: 'senka-worker', runFly: fly, lookupKey: () => 'k', makeWorkerCloud: async () => ({ cloud: await cloud(), cleanup: async () => {} }) }),
      (e: unknown) =>
        /flyctl said: Error: app not found/.test((e as Error).message) &&
        /Worker fly-[0-9a-f]{8} \(.*\+senka-worker-.*, id [0-9a-f-]{36}\) exists and is enrolled/.test((e as Error).message) &&
        /creates a NEW worker account/.test((e as Error).message),
    );
  });

  it('a stale enrol code that cannot be removed is a warning on the result, not a silent success', async () => {
    const owner = await cloud();
    await owner.signUp(`owner-${randomUUID().slice(0, 8)}@senka.test`, 'correct horse battery staple 9');
    const fly: RunFly = async (args) => {
      if (args[0] === 'apps') return res(0, '[{"Name":"senka-worker"}]');
      if (args[1] === 'list') return res(0, '[{"Name":"SENKA_WORKER_ENROL_CODE"}]');
      if (args[1] === 'unset') return res(1, '', { said: 'rate limited' });
      return res(0);
    };
    const r = await setupCloudWorker({ owner, app: 'senka-worker', runFly: fly, lookupKey: () => 'k', makeWorkerCloud: async () => ({ cloud: await cloud(), cleanup: async () => {} }) });
    assert.equal(r.warnings.length, 1);
    assert.match(r.warnings[0]!, /stale SENKA_WORKER_ENROL_CODE is still set.*rate limited/);
  });
});

describe('set up cloud worker on a server over ssh, against a real Supabase', { skip: skipLive }, () => {
  const noFly: RunFly = async () => {
    throw new Error('flyctl must not be called for an ssh target');
  };
  // `seen`: nothing restarts a real worker here, so "heard from" is answered by the test.
  const target = { host: 'ovh-heavy', envPath: '/etc/senka-worker.env', restartCmd: '/usr/local/sbin/run-senka-worker', seen: async () => null };
  const owned = async (): Promise<Cloud> => {
    const owner = await cloud();
    await owner.signUp(`owner-${randomUUID().slice(0, 8)}@senka.test`, 'correct horse battery staple 9');
    return owner;
  };

  it('writes the env on stdin (never argv), restarts, and the written account really is the worker', async () => {
    const owner = await owned();
    const calls: { args: string[]; stdin: string }[] = [];
    const run: RunFly = async (args, stdin) => {
      calls.push({ args: [...args], stdin: stdin ?? '' });
      return res(0);
    };
    const r = await setupCloudWorker({
      owner, app: 'ignored', runFly: noFly, ssh: { ...target, run }, lookupKey: (n) => (n === 'KIMI_CODING_API_KEY' ? 'sk-kimi-test' : null),
      makeWorkerCloud: async () => ({ cloud: await cloud(), cleanup: async () => {} }),
    });
    assert.equal(r.target, 'ssh');
    assert.equal(r.applied, true, 'running at once, not waiting for a deploy');
    assert.equal(r.app, 'ovh-heavy');
    assert.match(r.workerLabel, /^srv-[0-9a-f]{8}$/);
    assert.equal(calls.length, 2, 'probe, then write+restart');
    const put = calls[1]!;
    assert.equal(put.args[4], 'ovh-heavy');
    assert.match(put.args[5]!, /^sudo -n install -m 600 -o root -g root \/dev\/stdin \/etc\/senka-worker\.env \|\| exit 41; echo "[0-9a-f]{64}  \/etc\/senka-worker\.env" \| sudo -n sha256sum -c --status \|\| exit 43; sudo -n \/usr\/local\/sbin\/run-senka-worker \|\| exit 42$/);
    for (const c of calls) assert.ok(!c.args.some((a) => /sk-kimi-test|SENKA_WORKER_PASSWORD=/.test(a)), `a value in argv: ${c.args.join(' ')}`);
    const env = Object.fromEntries(put.stdin.trim().split('\n').map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
    assert.equal(env['SENKA_WORKER_ID'], r.workerId);
    const worker = await cloud();
    await worker.signIn(env['SENKA_WORKER_EMAIL']!, env['SENKA_WORKER_PASSWORD']!);
    assert.ok(await new JobBoard(worker).heartbeat(r.workerId), 'the written account really is that worker');
  });

  it('a failed write (41) names the new worker and says the running one keeps its old account', async () => {
    const owner = await owned();
    const run: RunFly = async (args) => (args.length > 5 && /install/.test(args[5]!) ? res(41, '', { said: 'sudo: a password is required' }) : res(0));
    await assert.rejects(
      setupCloudWorker({ owner, app: 'x', runFly: noFly, ssh: { ...target, run }, lookupKey: () => 'k', makeWorkerCloud: async () => ({ cloud: await cloud(), cleanup: async () => {} }) }),
      (e: unknown) =>
        /could not write \/etc\/senka-worker\.env on ovh-heavy \(ssh said: sudo: a password is required\)/.test((e as Error).message) &&
        /Worker srv-[0-9a-f]{8} \(.*, id [0-9a-f-]{36}\) exists and is enrolled/.test((e as Error).message) &&
        /keeps its old account/.test((e as Error).message) &&
        /creates a NEW worker account/.test((e as Error).message),
    );
  });

  it('a failed restart (42) says the file holds the new worker but the OLD account still runs', async () => {
    const owner = await owned();
    const run: RunFly = async (args) => (args.length > 5 && /install/.test(args[5]!) ? res(42, '', { said: 'docker: daemon not running' }) : res(0));
    await assert.rejects(
      setupCloudWorker({ owner, app: 'x', runFly: noFly, ssh: { ...target, run }, lookupKey: () => 'k', makeWorkerCloud: async () => ({ cloud: await cloud(), cleanup: async () => {} }) }),
      /now holds the new worker, but restarting it failed \(ssh said: docker: daemon not running\): the running worker still uses its OLD account/,
    );
  });
});
