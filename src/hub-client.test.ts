/**
 * The computer half of "model on the hub, tools on the computer" (hub-client.ts).
 *
 * The whole road, in one process: the real Router and agent loop on the
 * "computer", the real hub (hub.ts) on a loopback port, and the CLI stand-in
 * (fake-claude-live.mjs) started BY THE HUB, which talks MCP to the hub's live
 * server like the real CLI. The computer has no CLI at all here (no
 * SENKA_FAKE_CLI_JS, no SENKA_REAL_CLI in its environment), so a step that
 * answers can only have run on the hub; and the file the model reads exists
 * only in the computer's work folder.
 */

import { test } from 'node:test';
import { once } from 'node:events';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hashToken } from './auth.ts';
import { addPerson, startHub, type Hub } from './hub.ts';
import { HubError, hubTarget, runOnHub, startHubRun } from './hub-client.ts';
import { readHubTarget } from './hub-protocol.ts';
import { KNOWN_PROVIDERS, availability, createProvider } from './providers.ts';
import { Router } from './router.ts';
import { parkedCount } from './cli-live.ts';
import { BackgroundProcs } from './background.ts';

const FAKE = join(dirname(fileURLToPath(import.meta.url)), 'test-fixtures', 'fake-claude-live.mjs');
const claude = KNOWN_PROVIDERS.find((p) => p.id === 'claude')!;
const TOOLS = [{ name: 'read', description: 'Read a file', inputSchema: { type: 'object' } }];

interface Setup {
  hub: Hub;
  base: string;
  log: string;
  hubLog: string[];
}

async function setup(plans: unknown[]): Promise<Setup> {
  const dir = mkdtempSync(join(tmpdir(), 'senka-hub-client-'));
  const log = join(dir, 'log.jsonl');
  const plansFile = join(dir, 'plans.json');
  writeFileSync(log, '');
  writeFileSync(plansFile, JSON.stringify(plans));
  const config = join(dir, 'hub.json');
  addPerson(config, 'korisnik', hashToken('tok-a'), true);
  const hubLog: string[] = [];
  // The stand-in CLI is the HUB's: only the hub's environment names it.
  const hub = await startHub({
    port: 0,
    host: '127.0.0.1',
    configFile: config,
    env: { ...process.env, SENKA_FAKE_CLI_JS: FAKE, FAKE_LIVE_LOG: log, FAKE_LIVE_PLANS: plansFile },
    log: (l) => hubLog.push(l),
  });
  return { hub, base: `http://127.0.0.1:${hub.port}`, log, hubLog };
}

/** Run `fn` as a computer pointed at the hub with `token`, and without any CLI of its own. */
async function asComputer(base: string, token: string, fn: () => Promise<void>): Promise<void> {
  const names = ['SENKA_HUB_URL', 'SENKA_HUB_TOKEN', 'SENKA_FAKE_CLI_JS', 'SENKA_REAL_CLI'] as const;
  const saved = Object.fromEntries(names.map((n) => [n, process.env[n]]));
  process.env['SENKA_HUB_URL'] = base;
  process.env['SENKA_HUB_TOKEN'] = token;
  delete process.env['SENKA_FAKE_CLI_JS'];
  delete process.env['SENKA_REAL_CLI'];
  try {
    await fn();
  } finally {
    for (const n of names) {
      if (saved[n] === undefined) delete process.env[n];
      else process.env[n] = saved[n];
    }
  }
}

function fakeLog(file: string): Record<string, unknown>[] {
  return readFileSync(file, 'utf8').split('\n').filter((l) => l.trim() !== '').map((l) => JSON.parse(l) as Record<string, unknown>);
}

async function until(cond: () => boolean, ms: number, what: string): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

test('a whole turn from a computer with no CLI: the model runs on the hub, the file is read on the computer, one process for the turn', async () => {
  const s = await setup([
    {
      messages: [[{ name: 'read', input: { path: 'notes.txt' } }], [{ name: 'done', input: { report: 'it says seven' } }]],
      text: 'finished',
    },
  ]);
  const w = await mkdtemp(join(tmpdir(), 'senka-hub-client-work-'));
  await writeFile(join(w, 'notes.txt'), 'THE-NOTE-SAYS-SEVEN (only on the computer)\n');
  try {
    let r: Awaited<ReturnType<Router['run']>> | undefined;
    await asComputer(s.base, 'tok-a', async () => {
      assert.deepEqual(availability(claude), { ok: true }, 'Claude is offered although this computer has no CLI');
      const router = new Router([createProvider(claude)]);
      r = await router.run({ task: 'what do the notes say?', ctx: { workDir: w, scope: [] } as never, system: 's', prefer: 'claude' });
    });
    assert.equal(r?.kind, 'completed', JSON.stringify(r));
    if (r?.kind === 'completed') assert.equal(r.outcome.status, 'done', JSON.stringify(r.outcome.report));
    const lines = fakeLog(s.log);
    assert.equal(lines.filter((l) => l['start'] !== undefined).length, 1, 'ONE process on the hub for the whole turn');
    assert.match(String(lines.find((l) => l['result'] !== undefined)?.['result']), /THE-NOTE-SAYS-SEVEN \(only on the computer\)/, 'the computer read the file and the answer reached the CLI on the hub');
    assert.ok(s.hubLog.some((l) => /run .* \(claude, live, .*\) started for korisnik/.test(l)), s.hubLog.join('\n'));
    await until(() => s.hub.running() === 0, 15_000, 'the hub run to end');
    assert.equal(parkedCount(), 0);
  } finally {
    await s.hub.close();
  }
});

test('a hub tool receives the output and exit code of a background process', { timeout: 550_000 }, async () => {
  const w = await mkdtemp(join(tmpdir(), 'senka-hub-wait-'));
  const procs = new BackgroundProcs({
    dir: w,
    shell: { file: process.execPath, args: (command) => ['-e', command] },
    log: () => {},
  });
  const sessionId = 'hub-test';
  const delay = process.env['SENKA_LONG_HUB_TEST'] === '1' ? 480_000 : 3_000;
  const command = `const pulse = setInterval(() => console.log('still running'), 30000); setTimeout(() => { clearInterval(pulse); console.log('hub wait finished'); }, ${delay});`;
  const processResult = procs.start({ sessionId, command, cwd: w });
  assert.ok(processResult.ok);
  try {
    const s = await setup([{
      messages: [[{ name: 'bg_wait', input: { id: processResult.rec.id, timeoutSec: 600 } }], [{ name: 'done', input: { report: 'finished' } }]],
      text: 'finished',
    }]);
    try {
      await asComputer(s.base, 'tok-a', async () => {
        const result = await new Router([createProvider(claude)]).run({
          task: 'Wait for the background process.',
          ctx: { workDir: w, scope: [] },
          system: 's',
          prefer: 'claude',
          background: { sessionId, procs },
        });
        assert.equal(result.kind, 'completed');
      });
      const answer = String(fakeLog(s.log).find((line) => line['result'] !== undefined)?.['result']);
      assert.match(answer, /exited with code 0/);
      assert.match(answer, /hub wait finished/);
    } finally {
      await s.hub.close();
    }
  } finally {
    await procs.shutdown();
  }
});

test('calls that ran live on the hub are on record when the answer arrives, before the hub process exits', async () => {
  // Measured 2026-10-25 (session 7d22f9e1): two bash calls ran live, the
  // `result` line came while the CLI still lingered, and the record -- sent by
  // the hub only with the exit -- was still empty: "recorded [] but the model
  // called [bash, bash]", and a correct commit turn was refused.
  const s = await setup([{ messages: [[{ name: 'read', input: { path: 'notes.txt' } }], [{ name: 'read', input: { path: 'notes.txt' } }]], text: 'finished', lingerMs: 4000 }]);
  const w = await mkdtemp(join(tmpdir(), 'senka-hub-client-work-'));
  await writeFile(join(w, 'notes.txt'), 'seven\n');
  try {
    let r: Awaited<ReturnType<Router['run']>> | undefined;
    await asComputer(s.base, 'tok-a', async () => {
      r = await new Router([createProvider(claude)]).run({ task: 'read it twice', ctx: { workDir: w, scope: [] } as never, system: 's', prefer: 'claude' });
    });
    assert.doesNotMatch(JSON.stringify(r), /went unrecorded/);
    assert.equal(r?.kind, 'completed', JSON.stringify(r));
    assert.equal(fakeLog(s.log).filter((l) => l['result'] !== undefined).length, 2, 'both calls ran, once each');
    await until(() => s.hub.running() === 0, 15_000, 'the hub run to end');
  } finally {
    await s.hub.close();
  }
});

test('a token the hub does not know is refused with its status, and the router reads it as a sign-in problem', async () => {
  const s = await setup([]);
  try {
    await assert.rejects(
      runOnHub({ url: s.base, token: 'not-a-member' }, { mode: 'live', model: 'claude-opus-5-6', system: 's', tools: TOOLS }, 'x', 10_000),
      (e: unknown) => e instanceof HubError && e.status === 403,
    );
    let r: Awaited<ReturnType<Router['run']>> | undefined;
    await asComputer(s.base, 'not-a-member', async () => {
      const w = await mkdtemp(join(tmpdir(), 'senka-hub-client-work-'));
      r = await new Router([createProvider(claude)]).run({ task: 'hi', ctx: { workDir: w, scope: [] } as never, system: 's', prefer: 'claude' });
    });
    assert.notEqual(r?.kind, 'completed', 'nothing answered');
    assert.match(JSON.stringify(r), /SENKA_HUB_TOKEN|403|does not know/);
    assert.equal(s.hub.running(), 0, 'no process was started for a stranger');
  } finally {
    await s.hub.close();
  }
});

test('Stop on the computer ends the process on the hub, not only the wait here', async () => {
  const s = await setup([{ messages: [], text: 'x', hangAfterFeed: true }]);
  try {
    const stop = new AbortController();
    const running = runOnHub({ url: s.base, token: 'tok-a' }, { mode: 'live', model: 'claude-opus-5-6', system: 's', tools: TOOLS }, '{"type":"user"}\n', 60_000, stop.signal);
    await until(() => s.hub.running() === 1, 10_000, 'the run to start on the hub');
    stop.abort();
    await assert.rejects(running, /stopped by you/);
    await until(() => s.hub.running() === 0, 10_000, 'the hub to end the run');
    assert.ok(s.hubLog.some((l) => /its computer ended it: stopped by the person/.test(l)), s.hubLog.join('\n'));
  } finally {
    await s.hub.close();
  }
});

test('a prompt refused after close reports the reason without writing to the ended stream', async (t) => {
  let refuse!: () => void;
  const server = createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/hub/run') res.end(JSON.stringify({ id: '00000000-0000-0000-0000-000000000001' }));
    else if (req.url?.endsWith('/stdin')) {
      req.resume();
      refuse = () => {
        res.statusCode = 409;
        res.end(JSON.stringify({ error: 'already finished' }));
      };
    } else res.end(JSON.stringify({ events: [{ type: 'exit', seq: 1, code: 0 }] }));
  }).listen(0, '127.0.0.1');
  t.after(() => { server.close(); server.closeAllConnections(); });
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const errors = t.mock.method(console, 'error', () => {});
  const child = await startHubRun({ url: `http://127.0.0.1:${address.port}`, token: 'test' },
    { mode: 'live', model: 'claude-opus-5-6', system: 's', tools: TOOLS });
  child.stdout.resume();
  child.stderr.resume();
  const closed = once(child, 'close');
  child.stdin.end('question');
  assert.equal((await closed)[0], 0);
  await until(() => !!refuse, 5000, 'the delayed prompt');
  refuse();
  await until(() => errors.mock.calls.some(c => /409.*already finished/.test(String(c.arguments[0]))), 5000, 'the late refusal');
  assert.equal(child.stderr.errored, null);
});

test('stopping the hub run closes a pending local tool request', async () => {
  const s = await setup([{ messages: [[{ name: 'read', input: { path: 'notes.txt' } }]] }]);
  let asked = false;
  let disconnected = false;
  const local = createServer((_req, res) => {
    asked = true;
    res.once('close', () => { disconnected = true; });
  }).listen(0, '127.0.0.1');
  try {
    await once(local, 'listening');
    const address = local.address();
    assert.ok(address !== null && typeof address === 'object');
    const child = await startHubRun({ url: s.base, token: 'tok-a' },
      { mode: 'live', model: 'claude-opus-5-6', system: 's', tools: TOOLS },
      { url: `http://127.0.0.1:${address.port}`, token: 'local-test' });
    child.stdin.end('{"type":"user"}\n');
    await until(() => asked, 10_000, 'the local request to arrive');
    await child.stop();
    await until(() => disconnected, 10_000, 'the local request to disconnect');
  } finally {
    local.closeAllConnections();
    await new Promise<void>((resolve) => local.close(() => resolve()));
    await s.hub.close();
  }
});

test('the hub is used only when both its address and a token are set, and the address is a web address', () => {
  const from = (m: Record<string, string>) => (n: string) => m[n] ?? null;
  assert.equal(readHubTarget(from({})), null);
  assert.equal(readHubTarget(from({ SENKA_HUB_URL: 'http://127.0.0.1:7790' })), null, 'no token: this computer uses its own CLI');
  assert.equal(readHubTarget(from({ SENKA_HUB_TOKEN: 't' })), null);
  assert.equal(readHubTarget(from({ SENKA_HUB_URL: 'ftp://hub', SENKA_HUB_TOKEN: 't' })), null);
  assert.deepEqual(readHubTarget(from({ SENKA_HUB_URL: 'https://hub.example.com/', SENKA_HUB_TOKEN: ' t ' })), { url: 'https://hub.example.com', token: 't' });
  assert.deepEqual(hubTarget(from({ SENKA_HUB_URL: 'http://127.0.0.1:7790', SENKA_HUB_TOKEN: 'abc' })), { url: 'http://127.0.0.1:7790', token: 'abc' });
});
