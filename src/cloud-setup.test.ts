/**
 * "Set up cloud worker" without a network: the pure helpers, every refusal
 * BEFORE anything is created, and the flyctl runner's own guarantees. The
 * full path (a real account, a real enrolment, a password that really signs
 * in, the failures AFTER the account exists) is in cloud-setup.live.test.ts.
 */

import { strict as assert } from 'node:assert';
import { mkdir, writeFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';

import type { Cloud } from './cloud.ts';
import {
  appListed,
  flyctlRunner,
  loadWorkerConfig,
  parseWorkerConfig,
  previousWorkerWarnings,
  setupCloudWorker,
  sshRunner,
  validApp,
  validRemotePath,
  validSshHost,
  workerEmailFor,
  type FlyResult,
  type RunFly,
} from './cloud-setup.ts';

const res = (code: number, stdout = '', extra: Partial<FlyResult> = {}): FlyResult => ({ code, stdout, said: '', timedOut: false, truncated: false, ...extra });

function fakeOwner(status: Record<string, unknown>, key: string | null = 'sb_publishable_x'): Cloud {
  return { status: () => status, publicKey: () => key, rpc: async () => 'code' } as unknown as Cloud;
}
const signedIn = { signedIn: true, email: 'owner@example.com', url: 'https://x.supabase.co' };
const noFly: RunFly = async () => {
  throw new Error('flyctl must not be called');
};

describe('helpers', () => {
  it('workerEmailFor keeps mail going to the owner and drops an existing +tag', () => {
    assert.equal(workerEmailFor('a.b@x.com', 'ab12'), 'a.b+senka-worker-ab12@x.com');
    assert.equal(workerEmailFor('a+old@x.com', 'ab12'), 'a+senka-worker-ab12@x.com');
    assert.throws(() => workerEmailFor('nobody', 'x'), /no @/);
  });
  it('validApp follows Fly naming', () => {
    assert.equal(validApp('senka-worker'), true);
    assert.equal(validApp('Senka'), false);
    assert.equal(validApp('a'), false);
    assert.equal(validApp('bad_name'), false);
  });
  it('appListed reads Name, and refuses output it cannot read instead of answering "not there"', () => {
    assert.equal(appListed(res(0, '[{"Name":"senka-worker"}]'), 'senka-worker'), true);
    assert.equal(appListed(res(0, '[{"Name":"other"}]'), 'senka-worker'), false);
    assert.throws(() => appListed(res(0, 'Update available!\n[{"Name":"senka-worker"}]'), 'senka-worker'), /could not read/);
    assert.throws(() => appListed(res(0, '[{"Name":"sen', { truncated: true }), 'senka-worker'), /too long/);
  });
});

describe('setupCloudWorker refuses before creating anything', () => {
  it('when the owner is not signed in', async () => {
    await assert.rejects(setupCloudWorker({ owner: fakeOwner({ signedIn: false }), app: 'senka-worker', runFly: noFly, lookupKey: () => 'k' }), /sign in to Senka Cloud first/);
  });

  it('when the app name is not valid', async () => {
    await assert.rejects(setupCloudWorker({ owner: fakeOwner(signedIn), app: 'Bad App', runFly: noFly, lookupKey: () => 'k' }), /not a valid Fly app name/);
  });

  it('when no model key is on this PC -- before flyctl or any account', async () => {
    await assert.rejects(setupCloudWorker({ owner: fakeOwner(signedIn), app: 'senka-worker', runFly: noFly, lookupKey: () => null }), /no model key is available/);
  });

  it('when a key holds a line break -- before anything', async () => {
    await assert.rejects(setupCloudWorker({ owner: fakeOwner(signedIn), app: 'senka-worker', runFly: noFly, lookupKey: () => 'a\nb' }), /line break/);
  });

  it('when flyctl cannot list apps -- and says what flyctl said', async () => {
    const calls: string[][] = [];
    const fly: RunFly = async (args) => {
      calls.push([...args]);
      return res(1, '', { said: 'Error: no access token available' });
    };
    await assert.rejects(
      setupCloudWorker({ owner: fakeOwner(signedIn), app: 'senka-worker', runFly: fly, lookupKey: () => 'k' }),
      /flyctl said: Error: no access token available.*flyctl auth login/,
    );
    assert.deepEqual(calls, [['apps', 'list', '--json']], 'nothing after the failed list');
  });

  it('when the app cannot be created -- with flyctl\'s reason, not a guess', async () => {
    const fly: RunFly = async (args) => (args[1] === 'list' ? res(0, '[]') : res(1, '', { said: 'Name has already been taken' }));
    await assert.rejects(setupCloudWorker({ owner: fakeOwner(signedIn), app: 'senka-worker', runFly: fly, lookupKey: () => 'k' }), /already been taken/);
  });
});

describe('flyctlRunner', () => {
  const dirs: string[] = [];
  after(async () => {
    for (const d of dirs) await rm(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('removes every stdin value from what flyctl said, and keeps only a short tail', async () => {
    // node stands in for flyctl: it echoes its stdin to stderr and fails.
    const dir = await mkdtemp(join(tmpdir(), 'fly-fake-'));
    dirs.push(dir);
    const script = join(dir, 'echo.mjs');
    await writeFile(script, "let s='';process.stdin.on('data',d=>s+=d);process.stdin.on('end',()=>{process.stderr.write('bad line: '+s);process.exit(3)});");
    const run = (args: readonly string[], stdin?: string): Promise<FlyResult> =>
      flyctlRunner(process.execPath)([script, ...args], stdin);
    const r = await run([], 'SENKA_WORKER_PASSWORD=supersecretvalue123\nKIMI_CODING_API_KEY=sk-kimi-abcdef');
    assert.equal(r.code, 3);
    assert.ok(!r.said.includes('supersecretvalue123'), r.said);
    assert.ok(!r.said.includes('sk-kimi-abcdef'), r.said);
    assert.match(r.said, /\[value\]/);
  });

  it('a timeout is reported as a timeout', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'fly-fake-'));
    dirs.push(dir);
    const script = join(dir, 'hang.mjs');
    await writeFile(script, 'setInterval(()=>{}, 1000);');
    const r = await flyctlRunner(process.execPath, 300)([script]);
    assert.equal(r.timedOut, true);
    assert.notEqual(r.code, 0);
  });

  it('a flyctl that is not installed is a failure with a reason', async () => {
    const r = await flyctlRunner(join(tmpdir(), 'no-such-flyctl.exe'))(['version']);
    assert.equal(r.code, 127);
    assert.match(r.said, /could not start flyctl/);
  });
});

describe('worker target (cloud-worker.json)', () => {
  const ssh = { kind: 'ssh', host: 'ovh-heavy', envPath: '/etc/senka-worker.env', restartCmd: '/usr/local/sbin/run-senka-worker' };

  it('reads a Fly target, an ssh target and the phone page', () => {
    assert.deepEqual(parseWorkerConfig({ target: { kind: 'fly', app: 'senka-worker' } }), { target: { kind: 'fly', app: 'senka-worker' }, phonePageUrl: null });
    assert.deepEqual(parseWorkerConfig({ target: ssh, phonePageUrl: 'https://team.example/p/ask' }), { target: ssh, phonePageUrl: 'https://team.example/p/ask' });
    assert.deepEqual(parseWorkerConfig({}), { target: null, phonePageUrl: null });
  });

  it('refuses every value that could change the remote command line', () => {
    // A host starting with '-' is an ssh OPTION (-oProxyCommand=... runs a program).
    // '-N', '-v', '-oBatchMode' pass the character set: only the leading-dash rule stops them.
    for (const host of ['-oProxyCommand=calc', '-N', '-v', '-oBatchMode', 'a b', 'h;rm', 'h$(x)', '', 'h`x`']) assert.equal(validSshHost(host), false, host);
    for (const host of ['ovh-heavy', 'ubuntu@203.0.113.7', 'korisnik@100.64.0.20', 'ns1.ip-1-2-3.eu']) assert.equal(validSshHost(host), true, host);
    for (const p of ['relative/x', '/a b', '/a;b', '/a&&b', '/x/../etc/shadow', "/a'b", '/a$HOME', '/run --flag']) assert.equal(validRemotePath(p), false, p);
    assert.throws(() => parseWorkerConfig({ target: { ...ssh, restartCmd: '/usr/local/sbin/run-senka-worker; reboot' } }), /restartCmd/);
    assert.throws(() => parseWorkerConfig({ target: { ...ssh, host: '-oProxyCommand=calc' } }), /host/);
    assert.throws(() => parseWorkerConfig({ target: { kind: 'docker' } }), /kind/);
    assert.throws(() => parseWorkerConfig({ phonePageUrl: 'http://plain.example' }), /https/);
    assert.throws(() => parseWorkerConfig([]), /JSON object/);
  });

  it('loadWorkerConfig: no file is "not set", a broken file is a named problem, never a throw', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cw-cfg-'));
    try {
      const none = loadWorkerConfig(dir);
      assert.equal(none.target, null);
      assert.equal(none.problem, null);
      await writeFile(join(dir, 'cloud-worker.json'), '{"target": {"kind": "ssh", "host": "-oX"');
      assert.match(loadWorkerConfig(dir).problem ?? '', /JSON|Unexpected|Expected/);
      await writeFile(join(dir, 'cloud-worker.json'), `﻿${JSON.stringify({ target: ssh })}`);
      assert.deepEqual(loadWorkerConfig(dir).target, ssh, 'a BOM (Notepad, PowerShell) does not break it');
      const sub = join(dir, 'as-dir');
      await mkdir(join(sub, 'cloud-worker.json'), { recursive: true });
      assert.match(loadWorkerConfig(sub).problem ?? '', /could not read/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('previousWorkerWarnings', () => {
  it('names every OTHER cloud worker, never the new one, never a desktop', () => {
    const before = [
      { id: '3ed6411e-8898-43de-9b22-0ce75f9fc183', kind: 'cloud' },
      { id: 'new-id', kind: 'cloud' },
      { id: 'pc-id', kind: 'desktop' },
    ];
    const w = previousWorkerWarnings(before, 'new-id', 'ovh-heavy');
    assert.equal(w.length, 1);
    assert.match(w[0]!, /3ed6411e-8898-43de-9b22-0ce75f9fc183/);
    // Which server ran it is not known (its label says how it was ENROLLED): "may", never "remove it".
    assert.match(w[0]!, /if it ran on ovh-heavy it is no longer served there/);
    assert.ok(!/remove it from the board/.test(w[0]!));
    assert.deepEqual(previousWorkerWarnings([], 'new-id', 'h'), []);
  });
});

describe('setupCloudWorker over ssh, after the account exists (no network: a fake board)', () => {
  // The board is only ever reached through cloud.rpc: a fake one enrols "w-new".
  const fakeBoardOwner = (): Cloud =>
    ({ status: () => signedIn, publicKey: () => 'sb_publishable_x', rpc: async () => 'enrol-code' }) as unknown as Cloud;
  const fakeWorkerCloud = async () => ({
    cloud: { signUp: async () => ({ confirmEmail: false }), rpc: async () => 'w-new', stop: () => {} } as unknown as Cloud,
    cleanup: async () => {},
  });
  const KEY = 'sk-kimi-secret-value-xyz';
  type Call = { args: string[]; stdin: string | undefined };
  const go = (putCode: number, extra: { timedOut?: boolean; seen?: string | null } = {}) => {
    const calls: Call[] = [];
    const run: RunFly = async (args, stdin) => {
      calls.push({ args: [...args], stdin });
      if (stdin === undefined) return res(0); // the probe
      return res(putCode, '', { said: `step failed with ${KEY.slice(0, 3)}`, timedOut: extra.timedOut === true });
    };
    const p = setupCloudWorker({
      owner: fakeBoardOwner(), app: 'x', runFly: noFly, lookupKey: (n) => (n === 'KIMI_CODING_API_KEY' ? KEY : null), makeWorkerCloud: fakeWorkerCloud,
      ssh: { host: 'ovh-heavy', envPath: '/etc/senka-worker.env', restartCmd: '/usr/local/sbin/run-senka-worker', run, seen: async () => (extra.seen === undefined ? null : extra.seen) },
    });
    return { p, calls };
  };

  it('success: one write+check+restart command, values only on stdin, the hash names the stdin, and "applied" once seen', async () => {
    const { p, calls } = go(0);
    const r = await p;
    assert.equal(r.applied, true);
    assert.equal(r.workerId, 'w-new');
    const put = calls[1]!;
    const sent = put.stdin ?? '';
    const { createHash } = await import('node:crypto');
    const sha = createHash('sha256').update(sent, 'utf8').digest('hex');
    assert.equal(
      put.args[5],
      `sudo -n install -m 600 -o root -g root /dev/stdin /etc/senka-worker.env || exit 41; echo "${sha}  /etc/senka-worker.env" | sudo -n sha256sum -c --status || exit 43; sudo -n /usr/local/sbin/run-senka-worker || exit 42`,
    );
    assert.ok(sent.includes(`KIMI_CODING_API_KEY=${KEY}`) && sent.endsWith('\n'));
    for (const c of calls) assert.ok(!c.args.some((a) => a.includes(KEY) || a.includes('SENKA_WORKER_PASSWORD=')), `a value in argv: ${c.args.join(' ')}`);
  });

  it('restarted but never heard from: applied false, and the reason is a warning -- not "running"', async () => {
    const r = await go(0, { seen: 'it did not report to the board within 60 s' }).p;
    assert.equal(r.applied, false);
    assert.match(r.warnings.join(' '), /written and restarted, but it did not report to the board within 60 s; check its logs there/);
  });

  it('each failing step is named, and the new worker with it', async () => {
    const named = /Worker srv-[0-9a-f]{8} \(.*\+senka-worker-.*, id w-new\) exists and is enrolled/;
    await assert.rejects(go(41).p, (e: unknown) => /could not write/.test((e as Error).message) && /keeps its old account/.test((e as Error).message) && named.test((e as Error).message));
    await assert.rejects(go(43).p, (e: unknown) => /does not match what was sent/.test((e as Error).message) && /NOT restarted/.test((e as Error).message) && named.test((e as Error).message));
    await assert.rejects(go(42).p, (e: unknown) => /restarting it failed/.test((e as Error).message) && /OLD account/.test((e as Error).message) && named.test((e as Error).message));
  });

  it('a dropped connection (255) or a timeout claims nothing about which step ran', async () => {
    for (const r of [go(255), go(124, { timedOut: true })]) {
      await assert.rejects(r.p, (e: unknown) => /may or may not be replaced, and the worker may or may not have restarted/.test((e as Error).message) && !/keeps its old account/.test((e as Error).message));
    }
  });
});

describe('setupCloudWorker over ssh refuses before creating anything', () => {
  const sshDelivery = (run: RunFly) => ({ host: 'ovh-heavy', envPath: '/etc/senka-worker.env', restartCmd: '/usr/local/sbin/run-senka-worker', run });

  it('when the server does not answer (or sudo would prompt) -- and Fly is never touched', async () => {
    const calls: { args: string[]; stdin: string | undefined }[] = [];
    const run: RunFly = async (args, stdin) => {
      calls.push({ args: [...args], stdin });
      return res(255, '', { said: 'ssh: connect to host ovh-heavy port 22: Connection timed out' });
    };
    await assert.rejects(
      setupCloudWorker({
        owner: fakeOwner(signedIn), app: 'ignored', runFly: noFly, ssh: sshDelivery(run), lookupKey: () => 'k',
        makeWorkerCloud: async () => { throw new Error('no account may be created when the server is unusable'); },
      }),
      /cannot use ovh-heavy over ssh \(ssh said: .*Connection timed out\).*passwordless sudo/,
    );
    assert.equal(calls.length, 1, 'only the probe');
    assert.deepEqual(calls[0]!.args.slice(0, 4), ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10'], 'never a prompt, never a hang');
    assert.equal(calls[0]!.args[4], 'ovh-heavy');
    assert.equal(calls[0]!.stdin, undefined, 'nothing secret on the probe');
  });

  it('a bad host or path is refused before ssh runs', async () => {
    const noSsh: RunFly = async () => { throw new Error('ssh must not be called'); };
    await assert.rejects(
      setupCloudWorker({ owner: fakeOwner(signedIn), app: 'x', runFly: noFly, ssh: { ...sshDelivery(noSsh), host: '-oProxyCommand=calc' }, lookupKey: () => 'k' }),
      /not a usable ssh host/,
    );
    await assert.rejects(
      setupCloudWorker({ owner: fakeOwner(signedIn), app: 'x', runFly: noFly, ssh: { ...sshDelivery(noSsh), restartCmd: '/x; reboot' }, lookupKey: () => 'k' }),
      /plain absolute paths/,
    );
  });
});

describe('sshRunner', () => {
  it('is the same runner as flyctl: values scrubbed, a missing ssh says "could not start ssh"', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ssh-fake-'));
    try {
      const script = join(dir, 'echo.mjs');
      await writeFile(script, "let s='';process.stdin.on('data',d=>s+=d);process.stdin.on('end',()=>{process.stderr.write('remote: '+s);process.exit(41)});");
      const r = await sshRunner(process.execPath)([script], 'SENKA_WORKER_PASSWORD=supersecretvalue123\n');
      assert.equal(r.code, 41);
      assert.ok(!r.said.includes('supersecretvalue123'), r.said);
      const none = await sshRunner(join(tmpdir(), 'no-such-ssh.exe'))(['-V']);
      assert.equal(none.code, 127);
      assert.match(none.said, /could not start ssh/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
