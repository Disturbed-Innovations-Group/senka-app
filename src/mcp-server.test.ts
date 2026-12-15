/**
 * Senka as an MCP server, through the real daemon.
 *
 * Every test boots a throwaway Daemon (temp state dir, stub provider, port 0 --
 * so the discovery file is never touched) and talks to `/mcp` either over the
 * socket or, where a non-loopback caller has to be simulated, through the
 * daemon's own request handler with a remote address set. Nothing under test
 * is mocked: the auth, the routes and the turn are the daemon's.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Daemon } from './daemon.ts';
import { Store } from './state.ts';
import { invite } from './people.ts';
import { routeInProcess, originAllowed, mcpState, LATEST_PROTOCOL_VERSION } from './mcp-server.ts';
import type { Provider, Turn } from './providers.ts';

const HERE = dirname(fileURLToPath(import.meta.url));

/**
 * How long a test lets senka_wait hold for a turn that is EXPECTED to finish.
 * The stub answers at once, but the daemon's turn prep (git probes, branch,
 * hydrate) is real work: measured 2026-10-10 under load at 15 177 ms for one
 * turn ("git-before 5379 ms, branch 6232 ms"), so a 20 s wait came back
 * `running`/timedOut and the test failed on the machine, not on Senka. The cap
 * is 120 s; a passing run returns as soon as the turn ends, so this costs
 * nothing when the machine is quiet.
 */
const TURN_WAIT_SEC = 110;

/** Finishes every turn at once with a fixed report. */
function answering(says: string): Provider {
  return {
    id: 'stub',
    capabilities: [],
    async send(): Promise<Turn> {
      return { text: '', toolCalls: [{ id: 'c1', name: 'done', input: { report: says } }], stop: 'tools' };
    },
  };
}

/** Holds every turn until `release()` -- or until Stop aborts it. */
function holding(): { provider: Provider; release: () => void } {
  let release = (): void => {};
  const gate = new Promise<void>((r) => {
    release = r;
  });
  return {
    release: () => release(),
    provider: {
      id: 'stub',
      capabilities: [],
      async send(_m, _t, _s, signal): Promise<Turn> {
        await Promise.race([gate, new Promise<void>((r) => signal?.addEventListener('abort', () => r(), { once: true }))]);
        return { text: '', toolCalls: [{ id: 'c1', name: 'done', input: { report: 'released' } }], stop: 'tools' };
      },
    },
  };
}

async function boot(provider: Provider, opts: { token?: string } = {}) {
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-mcps-'));
  const work = await mkdtemp(join(tmpdir(), 'senka-mcpw-'));
  const colleagueToken = opts.token !== undefined ? await invite(stateRoot, 'alice') : '';
  const daemon = new Daemon({
    port: 0,
    stateRoot,
    providers: [provider],
    system: 'test system',
    ...(opts.token !== undefined ? { token: opts.token } : {}),
  });
  const { port, close } = await daemon.start();
  return { daemon, base: `http://127.0.0.1:${port}`, work, stateRoot, colleagueToken, close };
}

let nextId = 1;
async function rpc(base: string, method: string, params?: unknown, headers: Record<string, string> = {}) {
  const r = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: nextId++, method, ...(params !== undefined ? { params } : {}) }),
  });
  return { status: r.status, body: (await r.json()) as Record<string, any> };
}

async function call(base: string, name: string, args: Record<string, unknown>) {
  const r = await rpc(base, 'tools/call', { name, arguments: args });
  assert.equal(r.status, 200);
  return r.body['result'] as { isError: boolean; structuredContent?: Record<string, any>; content: { text: string }[] };
}

/** A request arriving from ANOTHER machine, fed to the daemon's own handler. */
function fromElsewhere(daemon: Daemon, headers: Record<string, string>) {
  const handle = (daemon as unknown as { handle: (q: IncomingMessage, s: ServerResponse) => Promise<void> }).handle.bind(daemon);
  const original = { headers, socket: { remoteAddress: '100.64.0.7' } } as unknown as IncomingMessage;
  return (body: unknown) => routeInProcess(handle, original, 'POST', '/mcp', body);
}

test('handshake: initialize negotiates the version, initialized is accepted, tools/list and ping answer', async () => {
  const d = await boot(answering('hi'));
  try {
    const init = await rpc(d.base, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
    assert.equal(init.status, 200);
    assert.equal(init.body['result']['protocolVersion'], '2025-06-18', 'a supported version is echoed');
    assert.deepEqual(init.body['result']['capabilities'], { tools: { listChanged: false } });
    assert.equal(init.body['result']['serverInfo']['name'], 'senka');

    const old = await rpc(d.base, 'initialize', { protocolVersion: '2025-03-26' });
    assert.equal(old.body['result']['protocolVersion'], '2025-03-26');
    const unknown = await rpc(d.base, 'initialize', { protocolVersion: '1999-01-01' });
    assert.equal(unknown.body['result']['protocolVersion'], LATEST_PROTOCOL_VERSION, 'an unknown version gets our latest');

    const note = await fetch(`${d.base}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    });
    assert.equal(note.status, 202, 'a notification is accepted with no body');
    assert.equal(await note.text(), '');

    const list = await rpc(d.base, 'tools/list', {}, { 'mcp-protocol-version': '2025-06-18' });
    const names = (list.body['result']['tools'] as { name: string }[]).map((t) => t.name).sort();
    assert.deepEqual(names, ['senka_fanout', 'senka_handoff', 'senka_list_sessions', 'senka_send', 'senka_start', 'senka_status', 'senka_stop', 'senka_subtasks', 'senka_wait']);
    assert.ok(!names.some((n) => /approv/.test(n)), 'no approval tool is offered');

    const ping = await rpc(d.base, 'ping');
    assert.deepEqual(ping.body['result'], {});
    const nope = await rpc(d.base, 'no/such/method');
    assert.equal(nope.body['error']['code'], -32601);
  } finally {
    await d.close();
  }
});

test('GitHub links find only matching sessions through the API and MCP', async () => {
  const d = await boot(answering('ok'));
  try {
    const store = new Store(d.stateRoot);
    const first = await store.create('Linked', d.work, []);
    const second = await store.create('Also linked', d.work, []);
    await store.create('Unlinked', d.work, []);
    await store.append(first, { t: 'github', at: new Date().toISOString(), repo: 'org/repo', number: 17, kind: 'pr', role: 'opened' });
    await store.append(second, { t: 'github', at: new Date().toISOString(), repo: 'org/other', number: 17, kind: 'pr', role: 'reviewed' });

    const route = (ref: string) => fetch(`${d.base}/api/sessions/github?ref=${encodeURIComponent(ref)}`);
    const exact = await route('https://github.com/org/repo/pull/17');
    assert.equal(exact.status, 200);
    const sessions = async (response: Response) => ((await response.json()) as { sessions: unknown[] }).sessions;
    assert.deepEqual(await sessions(exact), [{ id: first, title: 'Linked', role: 'opened' }]);
    assert.equal((await sessions(await route('#17'))).length, 2);
    assert.deepEqual(await sessions(await route('#18')), []);
    assert.equal((await route('https://example.com/org/repo/pull/17')).status, 400);

    const listed = await call(d.base, 'senka_list_sessions', { limit: 5, pr: 'org/repo#17' });
    assert.equal(listed.isError, false, listed.content[0]?.text);
    assert.deepEqual((listed.structuredContent?.['sessions'] as { id: string }[]).map((s) => s.id), [first]);
  } finally {
    await d.close();
  }
});

test('tools/call round trip: start returns at once, wait sees it finish, status carries the answer and the owner as by', async () => {
  const d = await boot(answering('The answer is 42.'));
  try {
    const started = await call(d.base, 'senka_start', { prompt: 'what is the answer?', repo: d.work });
    assert.equal(started.isError, false, started.content[0]?.text);
    const id = started.structuredContent?.['session'] as string;
    assert.match(id, /^[0-9a-f-]{36}$/);

    const waited = await call(d.base, 'senka_wait', { session: id, timeoutSec: TURN_WAIT_SEC });
    assert.equal(waited.isError, false, waited.content[0]?.text);
    assert.equal(waited.structuredContent?.['timedOut'], false);
    assert.equal(waited.structuredContent?.['state'], 'done');
    assert.match(String(waited.structuredContent?.['finalAnswer']), /42/);

    const status = await call(d.base, 'senka_status', { session: id });
    assert.equal(status.structuredContent?.['state'], 'done');
    assert.ok((status.structuredContent?.['log'] as string[]).some((l) => /user \(owner\): what is the answer/.test(l)));

    const listed = await call(d.base, 'senka_list_sessions', { limit: 5 });
    assert.ok((listed.structuredContent?.['sessions'] as { id: string }[]).some((s) => s.id === id));

    // A follow-up in the same session.
    const sent = await call(d.base, 'senka_send', { session: id, text: 'again' });
    assert.equal(sent.isError, false, sent.content[0]?.text);
    await call(d.base, 'senka_wait', { session: id, timeoutSec: TURN_WAIT_SEC });

    const bad = await call(d.base, 'senka_status', { session: '../../etc' });
    assert.equal(bad.isError, true, 'a non-id never reaches a route path');
    const missing = await call(d.base, 'senka_status', { session: 'aaaaaaaa-0000-0000-0000-000000000000' });
    assert.equal(missing.isError, true);
    assert.match(missing.content[0]?.text ?? '', /no such session/);
  } finally {
    await d.close();
  }
});

test('a turn that ends by asking is needs-input, with the question -- not done', async () => {
  const d = await boot(answering('I found two configs. Which one should I change?'));
  try {
    const started = await call(d.base, 'senka_start', { prompt: 'fix the config', repo: d.work });
    const id = started.structuredContent?.['session'] as string;
    const waited = await call(d.base, 'senka_wait', { session: id, timeoutSec: TURN_WAIT_SEC });
    assert.equal(waited.structuredContent?.['state'], 'needs-input');
    assert.match(String(waited.structuredContent?.['question']), /Which one should I change\?/);
    assert.equal(waited.structuredContent?.['finalAnswer'], undefined, 'a question is not a final answer');
  } finally {
    await d.close();
  }
});

test('a turn whose send() throws is recorded as failed on the session -- never left reading as idle', async () => {
  const d = await boot(answering('unused'));
  try {
    (d.daemon as unknown as { send: () => Promise<void> }).send = async () => {
      throw new Error('boom: the worker could not be reached');
    };
    const started = await call(d.base, 'senka_start', { prompt: 'anything', repo: d.work });
    assert.equal(started.isError, false, started.content[0]?.text);
    const id = started.structuredContent?.['session'] as string;
    // The failure is written after send() rejects, on a later tick: poll for it.
    // Polled until the session leaves idle AND running -- a status read while the
    // turn is still being torn down says `running`, which is not the answer. The
    // deadline only turns a hang into a failure: 5 s was the machine's speed
    // under load (one fs op ~870 ms, 2026-10-10), not Senka's. A session that
    // stays idle still fails the assertion below.
    let status: Record<string, any> | undefined;
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      status = (await call(d.base, 'senka_status', { session: id })).structuredContent;
      if (status?.['state'] !== 'idle' && status?.['state'] !== 'running') break;
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(status?.['state'], 'failed');
    assert.match(String(status?.['failure']), /boom: the worker could not be reached/);
  } finally {
    await d.close();
  }
});

test('senka_wait returns on timeout while the turn is still running; senka_stop ends it', async () => {
  const h = holding();
  const d = await boot(h.provider);
  try {
    const started = await call(d.base, 'senka_start', { prompt: 'hold', repo: d.work });
    const id = started.structuredContent?.['session'] as string;

    // What the bounds must tell apart: a wait that honoured timeoutSec: 1, one
    // that ignored it and used the default (60 s), and one that ignored timeouts
    // altogether (never returns: the turn is held). A bound tied to the machine's
    // speed measured the machine instead -- a fixed 5 s failed at 8-9 s
    // (2026-10-06), and "control * 4 + 3 s" failed at 8558 ms with a 213 ms
    // control call (2026-10-10: the load swings by seconds between two calls).
    // Under 30 s still rules out the 60 s default; "timedOut while running"
    // rules out the rest; >= 900 ms proves it actually waited.
    const c0 = Date.now();
    await call(d.base, 'senka_status', { session: id });
    const control = Date.now() - c0;
    const t0 = Date.now();
    const waited = await call(d.base, 'senka_wait', { session: id, timeoutSec: 1 });
    const took = Date.now() - t0;
    assert.equal(waited.structuredContent?.['timedOut'], true);
    assert.equal(waited.structuredContent?.['state'], 'running');
    assert.ok(took >= 900 && took < 30_000, `waited ${took} ms for a 1 s timeout (a plain call took ${control} ms)`);

    const busy = await call(d.base, 'senka_send', { session: id, text: 'second' });
    assert.equal(busy.isError, true, 'a send into a running turn is refused, loudly');
    assert.match(busy.content[0]?.text ?? '', /already running/);

    const over = await call(d.base, 'senka_wait', { session: id, timeoutSec: 121 });
    assert.equal(over.isError, true, 'a wait above the cap is refused, not silently clamped');

    const stopped = await call(d.base, 'senka_stop', { session: id });
    assert.equal(stopped.structuredContent?.['wasRunning'], true);
    const after = await call(d.base, 'senka_wait', { session: id, timeoutSec: TURN_WAIT_SEC });
    assert.equal(after.structuredContent?.['timedOut'], false);
    assert.notEqual(after.structuredContent?.['state'], 'running');
  } finally {
    h.release();
    await d.close();
  }
});

test('auth: /mcp from another machine without a token is 401; a personal token is that person, attributed as by', async () => {
  const d = await boot(answering('done for alice'), { token: 'shared-secret-for-test' });
  try {
    const init = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } };

    const anon = await fromElsewhere(d.daemon, {})(init);
    assert.equal(anon.status, 401, 'no token, not loopback');

    const wrong = await fromElsewhere(d.daemon, { authorization: 'Bearer nope' })(init);
    assert.equal(wrong.status, 403);

    const alice = fromElsewhere(d.daemon, { authorization: `Bearer ${d.colleagueToken}` });
    const ok = await alice(init);
    assert.equal(ok.status, 200);

    const started = await alice({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'senka_start', arguments: { prompt: 'from alice', repo: d.work } },
    });
    const result = (started.body as { result: { isError: boolean; structuredContent: { session: string; by: string } } }).result;
    assert.equal(result.isError, false);
    assert.equal(result.structuredContent.by, 'alice');

    // Read back from the log, over loopback (owner): the turn is hers.
    const id = result.structuredContent.session;
    await call(d.base, 'senka_wait', { session: id, timeoutSec: TURN_WAIT_SEC });
    const snap = (await (await fetch(`${d.base}/api/session/${id}`)).json()) as { records: { t: string; by?: string; text?: string }[] };
    const user = snap.records.find((r) => r.t === 'user');
    assert.equal(user?.by, 'alice', 'attributed to the token holder, not to the daemon or the owner');
  } finally {
    await d.close();
  }
});

test('transport guards: cross-origin, non-JSON content type, GET and bad JSON are refused', async () => {
  const d = await boot(answering('x'));
  try {
    const evil = await fetch(`${d.base}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://evil.example' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    assert.equal(evil.status, 403);

    const plain = await fetch(`${d.base}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    assert.equal(plain.status, 415, 'a browser "simple" POST cannot drive a loopback-trusted shell');

    assert.equal((await fetch(`${d.base}/mcp`)).status, 405);

    const junk = await fetch(`${d.base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{nope' });
    assert.equal(junk.status, 400);
    assert.equal(((await junk.json()) as { error: { code: number } }).error.code, -32700);

    const pv = await rpc(d.base, 'ping', undefined, { 'mcp-protocol-version': '2000-01-01' });
    assert.equal(pv.status, 400);
  } finally {
    await d.close();
  }
  assert.equal(originAllowed('http://localhost:3000', 'x'), true);
  assert.equal(originAllowed('https://a.ts.net:7777', 'a.ts.net:7777'), true);
  assert.equal(originAllowed('https://evil.example', '127.0.0.1:7777'), false);
  assert.equal(mcpState('attention', 'approval'), 'needs-approval');
  assert.equal(mcpState('attention', 'failed'), 'failed');
  assert.equal(mcpState('question'), 'needs-input', 'a turn that ended by asking is waiting, not finished');
  assert.equal(mcpState('done'), 'done');
});

test('the stdio bridge answers every id with an error when a 2xx body is not JSON-RPC -- the client never hangs', async () => {
  const { createServer } = await import('node:http');
  const srv = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<html>captive portal</html>');
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const addr = srv.address();
  const port = typeof addr === 'object' && addr !== null ? addr.port : 0;
  const child = spawn(process.execPath, [join(HERE, '..', 'scripts', 'senka-mcp-stdio.mjs')], {
    shell: false,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, SENKA_MCP_URL: `http://127.0.0.1:${port}`, SENKA_TOKEN: '' },
  });
  try {
    let out = '';
    let stderr = '';
    child.stdout.on('data', (c) => (out += String(c)));
    child.stderr.on('data', (c) => (stderr += String(c)));
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'ping' })}\n`);
    // Polls for the line; the deadline only turns a hang into a failure (a node
    // child's start alone took seconds under load, 2026-10-10).
    const deadline = Date.now() + 60_000;
    while (!out.includes('\n') && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
    const reply = JSON.parse(out.split('\n')[0] ?? '{}') as Record<string, any>;
    assert.equal(reply['id'], 7);
    assert.match(String(reply['error']?.['message']), /not JSON-RPC/);
    assert.match(stderr, /not JSON-RPC/);
  } finally {
    child.stdin.end();
    await new Promise((r) => child.once('exit', r));
    srv.close();
  }
});

test('the stdio bridge forwards JSON-RPC end to end, as a real child process', async () => {
  const d = await boot(answering('bridged answer'));
  const child = spawn(process.execPath, [join(HERE, '..', 'scripts', 'senka-mcp-stdio.mjs')], {
    shell: false,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, SENKA_MCP_URL: d.base, SENKA_TOKEN: '' },
  });
  try {
    const replies = new Map<number, Record<string, any>>();
    let buf = '';
    let stderr = '';
    child.stderr.on('data', (c) => (stderr += String(c)));
    child.stdout.on('data', (c) => {
      buf += String(c);
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (line.trim() === '') continue;
        const m = JSON.parse(line) as Record<string, any>;
        replies.set(Number(m['id']), m);
      }
    });
    // Longer than the senka_wait it forwards: with both at 20 s the test gave up
    // on reply 4 in the same instant the daemon's wait ended, and a turn whose
    // prep took 15 s under load read as "no reply" (2026-10-10). A late reply
    // still has to say done -- asserted below. The bridge's own cut is 180 s.
    const wait = async (id: number) => {
      const deadline = Date.now() + TURN_WAIT_SEC * 1000 + 30_000;
      while (!replies.has(id)) {
        if (Date.now() > deadline) throw new Error(`no reply ${id}; stderr: ${stderr}`);
        await new Promise((r) => setTimeout(r, 20));
      }
      return replies.get(id) as Record<string, any>;
    };
    const w = (m: unknown) => child.stdin.write(`${JSON.stringify(m)}\n`);

    w({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'b', version: '1' } } });
    assert.equal((await wait(1))['result']['protocolVersion'], '2025-06-18');
    w({ jsonrpc: '2.0', method: 'notifications/initialized' });
    w({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    assert.equal(((await wait(2))['result']['tools'] as unknown[]).length, 9);
    w({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'senka_start', arguments: { prompt: 'via stdio', repo: d.work } } });
    const id = (await wait(3))['result']['structuredContent']['session'] as string;
    w({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'senka_wait', arguments: { session: id, timeoutSec: TURN_WAIT_SEC } } });
    const done = (await wait(4))['result']['structuredContent'];
    assert.equal(done['state'], 'done');
    assert.match(String(done['finalAnswer']), /bridged answer/);
    assert.equal(replies.size, 4, 'the notification got no reply line');
  } finally {
    child.stdin.end();
    await new Promise((r) => child.once('exit', r));
    await d.close();
  }
});

test('senka_status: a turn that ends between the log read and the running check is never reported idle (-294)', async () => {
  const { callTool } = await import('./mcp-server.ts');
  const at = '2026-10-11T10:00:00.000Z';
  const noOutcome = [{ t: 'user', at, text: 'q' }];
  const withOutcome = [...noOutcome, { t: 'outcome', at, provider: 'stub', status: 'done', report: 'Which one do you want?' }];
  let reads = 0;
  let running = true;
  const backend = {
    actor: 'test',
    pollMs: 5,
    async route() {
      reads++;
      // The first read happens while the turn runs: no outcome yet. The turn
      // then finishes (outcome written, flag cleared) before the flag is read.
      const records = reads === 1 ? noOutcome : withOutcome;
      if (reads === 1) setImmediate(() => { running = false; });
      return { status: 200, body: { title: 't', records } };
    },
    isRunning: () => running,
    hasHeldProposal: () => false,
    startTurn: () => null,
  };
  // Make the flag clear exactly between the read and the check.
  const original = backend.route;
  backend.route = async () => {
    const a = await original();
    if (reads === 1) running = false;
    return a;
  };
  const out = await callTool(backend as never, 'senka_status', { session: 's1' });
  assert.equal(out['state'], 'needs-input');
  assert.equal(out['question'], 'Which one do you want?');
});

test('senka_status: a note written after a blocked turn does not hide the approval it waits for', async () => {
  // The same rule as the rail (session-state.ts isTurnNote): until 2026-11-19 the
  // newest outcome record won, and `auto-commit-skipped` read as "idle".
  const { callTool } = await import('./mcp-server.ts');
  const at = '2026-11-19T10:00:00.000Z';
  const records = [
    { t: 'user', at, text: 'q' },
    { t: 'outcome', at, provider: 'stub', status: 'blocked', report: 'Stopped for approval: deleting a folder' },
    { t: 'approval', at, fingerprint: 'f', reason: 'deleting a folder', granted: false },
    { t: 'outcome', at, provider: 'auto-commit', status: 'auto-commit-skipped', report: 'auto-commit skipped: stub ended blocked' },
  ];
  const backend = {
    actor: 'test',
    pollMs: 5,
    route: async () => ({ status: 200, body: { title: 't', records } }),
    isRunning: () => false,
    hasHeldProposal: () => false,
    startTurn: () => null,
  };
  const out = await callTool(backend as never, 'senka_status', { session: 's1' });
  assert.equal(out['state'], 'needs-approval');
});
