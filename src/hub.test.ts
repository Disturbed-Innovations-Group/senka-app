/**
 * The hub half of "model on the hub, tools on the computer" (hub.ts).
 *
 * The CLI is the live stand-in (fake-claude-live.mjs), which starts the MCP
 * server named in --mcp-config and talks MCP to it like the real one -- so a
 * tool call really travels CLI -> live MCP server -> hub -> this test (in the
 * computer's place) and the answer really travels back.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hashToken } from './auth.ts';
import { addPerson, keepLine, startHub, type Hub } from './hub.ts';
import { HUB_WHY_LOGIN, readSpec, type HubEvent } from './hub-protocol.ts';
import { HubError } from './hub-client.ts';
import { hubFailure } from './cli-provider.ts';

const FAKE = join(dirname(fileURLToPath(import.meta.url)), 'test-fixtures', 'fake-claude-live.mjs');
const TOOLS = [{ name: 'read', description: 'Read a file', inputSchema: { type: 'object', properties: { path: { type: 'string' } } } }];

interface Setup {
  hub: Hub;
  base: string;
  log: string;
  config: string;
}

async function setup(plans: unknown[], opts: { idleMs?: number; people?: boolean; home?: string } = {}): Promise<Setup> {
  const dir = mkdtempSync(join(tmpdir(), 'senka-hub-test-'));
  const log = join(dir, 'log.jsonl');
  const plansFile = join(dir, 'plans.json');
  writeFileSync(log, '');
  writeFileSync(plansFile, JSON.stringify(plans));
  const config = join(dir, 'hub.json');
  if (opts.people !== false) {
    addPerson(config, 'korisnik', hashToken('tok-a'), true);
    addPerson(config, 'kolega', hashToken('tok-b'), false);
  }
  const hub = await startHub({
    port: 0,
    host: '127.0.0.1',
    configFile: config,
    ...(opts.idleMs !== undefined ? { idleMs: opts.idleMs } : {}),
    env: { ...process.env, SENKA_FAKE_CLI_JS: FAKE, FAKE_LIVE_LOG: log, FAKE_LIVE_PLANS: plansFile, ...(opts.home !== undefined ? { HOME: opts.home } : {}) },
    log: () => undefined,
  });
  return { hub, base: `http://127.0.0.1:${hub.port}`, log, config };
}

async function call(base: string, path: string, token: string | null, body?: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(`${base}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { ...(token !== null ? { authorization: `Bearer ${token}` } : {}), 'content-type': 'application/json' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

/** Every event of a run until it exits, answering each tool call with `answer(name, args)`. */
async function follow(base: string, id: string, token: string, answer: (name: string, args: Record<string, unknown>) => string): Promise<HubEvent[]> {
  const all: HubEvent[] = [];
  let after = 0;
  for (let i = 0; i < 200; i++) {
    const r = await call(base, `/hub/run/${id}/events?after=${after}&wait=5000`, token);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const events = r.json['events'] as HubEvent[];
    for (const e of events) {
      all.push(e);
      after = e.seq;
      if (e.type === 'call') {
        const a = await call(base, `/hub/run/${id}/answer`, token, { call: e.call, answer: { text: answer(e.name, e.args) } });
        assert.equal(a.status, 200, JSON.stringify(a.json));
      }
      if (e.type === 'exit') return all;
    }
  }
  throw new Error('the run never exited');
}

test('a live run: the CLI runs on the hub, its tool call comes to the computer, and the answer goes back into the same process', async () => {
  const s = await setup([{ messages: [[{ name: 'read', input: { path: 'notes.txt' } }]], text: 'finished' }]);
  try {
    const started = await call(s.base, '/hub/run', 'tok-a', { mode: 'live', model: 'claude-opus-5-6', effort: 'high', system: 'SYSTEM-ON-THE-HUB', tools: TOOLS });
    assert.equal(started.status, 200, JSON.stringify(started.json));
    const id = String(started.json['id']);
    const fed = await call(s.base, `/hub/run/${id}/stdin`, 'tok-a', { data: '{"type":"user"}\n', end: true });
    assert.equal(fed.status, 200);
    const asked: string[] = [];
    const events = await follow(s.base, id, 'tok-a', (name, args) => {
      asked.push(`${name} ${JSON.stringify(args)}`);
      return 'THE-NOTE-SAYS-SEVEN (read on the computer)';
    });
    assert.deepEqual(asked, ['read {"path":"notes.txt"}'], 'the call reached the computer, with its arguments');
    const out = events.filter((e) => e.type === 'stdout').map((e) => (e as { data: string }).data).join('');
    assert.match(out, /"subtype":"init"/);
    assert.match(out, /"type":"result"/);
    assert.match(out, /"message_delta"/, 'the per-message usage still crosses');
    assert.doesNotMatch(out, /content_block_delta/, 'token-by-token stream events are dropped on the hub');
    const exit = events.at(-1) as Extract<HubEvent, { type: 'exit' }>;
    assert.equal(exit.code, 0);
    const lines = readFileSync(s.log, 'utf8').split('\n').filter((l) => l.trim() !== '').map((l) => JSON.parse(l) as Record<string, unknown>);
    assert.equal(lines.find((l) => l['result'] !== undefined)?.['result'], 'THE-NOTE-SAYS-SEVEN (read on the computer)', 'the CLI got the computer\'s answer');
    assert.equal(lines.find((l) => l['fed'] !== undefined)?.['system'], 'SYSTEM-ON-THE-HUB', 'the instructions the computer sent');
    assert.equal(s.hub.running(), 0);
  } finally {
    await s.hub.close();
  }
});

test('a run on a dead hub login (expired, no refresh token) is refused before any process starts, named as the hub\'s login', async () => {
  const home = mkdtempSync(join(tmpdir(), 'senka-hub-home-'));
  mkdirSync(join(home, '.claude'), { recursive: true });
  writeFileSync(join(home, '.claude', '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'x', expiresAt: Date.now() - 60_000 } }));
  const s = await setup([{ messages: [], text: 'never' }], { home });
  try {
    const started = await call(s.base, '/hub/run', 'tok-a', { mode: 'live', model: 'claude-opus-5-6', system: 's', tools: TOOLS });
    assert.equal(started.status, 503);
    assert.equal(started.json['why'], HUB_WHY_LOGIN);
    assert.match(String(started.json['error']), /Claude login expired/);
    assert.equal(s.hub.running(), 0, 'no run was started');
    assert.equal(readFileSync(s.log, 'utf8'), '', 'the CLI never ran');
    // What the computer makes of it: a sign-in problem on the hub, not its own token, not a retry.
    const f = hubFailure(new HubError(503, `the hub refused (503): ${String(started.json['error'])}`, HUB_WHY_LOGIN));
    assert.equal(f.detail.kind, 'auth');
    assert.match(String((f.detail as { reason?: string }).reason), /^the hub's Claude login expired/);
  } finally {
    await s.hub.close();
  }
});

test('a run belongs to the person who started it: another person is told it does not exist', async () => {
  const s = await setup([{ messages: [], text: 'x', hangAfterFeed: true }]);
  try {
    const started = await call(s.base, '/hub/run', 'tok-a', { mode: 'live', model: 'claude-opus-5-6', system: 's', tools: TOOLS });
    const id = String(started.json['id']);
    for (const what of ['events?wait=0', 'stdin', 'answer', 'kill']) {
      const r = what.startsWith('events') ? await call(s.base, `/hub/run/${id}/${what}`, 'tok-b') : await call(s.base, `/hub/run/${id}/${what}`, 'tok-b', {});
      assert.equal(r.status, 404, `${what} by another person`);
    }
    assert.equal(s.hub.running(), 1, 'nothing the other person sent touched the run');
    const own = await call(s.base, `/hub/run/${id}/kill`, 'tok-a', {});
    assert.equal(own.status, 200);
  } finally {
    await s.hub.close();
  }
});

test('no token, a wrong token, and a hub with nobody set up are all refused', async () => {
  const s = await setup([], { people: false });
  try {
    const empty = await call(s.base, '/hub/run', 'anything', { mode: 'plain', model: 'm', system: 's' });
    assert.equal(empty.status, 503, 'a hub with no people is not an open hub');
    const health = await call(s.base, '/health', null);
    assert.equal(health.json['ready'], false);
    addPerson(s.config, 'korisnik', hashToken('tok-a'), true);
    assert.equal((await call(s.base, '/hub/run', null, { mode: 'plain', model: 'm', system: 's' })).status, 401);
    assert.equal((await call(s.base, '/hub/run', 'wrong', { mode: 'plain', model: 'm', system: 's' })).status, 403);
    assert.equal((await call(s.base, '/health', null)).json['ready'], true, 'a person added to the file counts without a restart');
  } finally {
    await s.hub.close();
  }
});

test('a computer that stops asking: the hub ends its run instead of keeping the subscription busy', async () => {
  const s = await setup([{ messages: [], text: 'x', hangAfterFeed: true }], { idleMs: 400 });
  try {
    const started = await call(s.base, '/hub/run', 'tok-a', { mode: 'live', model: 'claude-opus-5-6', system: 's', tools: TOOLS });
    const id = String(started.json['id']);
    await call(s.base, `/hub/run/${id}/stdin`, 'tok-a', { data: 'x', end: true });
    const until = Date.now() + 15_000;
    while (s.hub.running() > 0 && Date.now() < until) await new Promise((r) => setTimeout(r, 100));
    assert.equal(s.hub.running(), 0, 'the run was ended');
    const r = await call(s.base, `/hub/run/${id}/events?wait=0`, 'tok-a');
    const exit = (r.json['events'] as HubEvent[]).find((e) => e.type === 'exit') as Extract<HubEvent, { type: 'exit' }> | undefined;
    assert.match(String(exit?.why), /stopped asking/);
  } finally {
    await s.hub.close();
  }
});

test('the computer cannot choose the command line: only a checked spec is accepted', () => {
  assert.equal(typeof readSpec({ mode: 'live', model: 'claude-opus-5-6', system: 's' }), 'string', 'live needs tools');
  assert.equal(typeof readSpec({ mode: 'plain', model: '--dangerously-skip-permissions', system: 's' }), 'string', 'a flag is not a model');
  assert.equal(typeof readSpec({ mode: 'plain', model: 'claude-opus-5-6', system: 's', effort: 'turbo' }), 'string');
  assert.equal(typeof readSpec({ mode: 'shell', model: 'claude-opus-5-6', system: 's' }), 'string');
  const ok = readSpec({ mode: 'live', model: 'claude-opus-5-6', system: 's', tools: TOOLS, args: ['--tools', 'Bash'] });
  assert.equal(typeof ok, 'object');
  assert.equal((ok as unknown as Record<string, unknown>)['args'], undefined, 'anything else in the spec is dropped');
});

test('only the stream events cli-live reads cross the network', () => {
  assert.equal(keepLine('{"type":"assistant"}'), true);
  assert.equal(keepLine('{"type":"stream_event","event":{"type":"message_start"}}'), true);
  assert.equal(keepLine('{"type":"stream_event","event":{"type":"message_delta"}}'), true);
  assert.equal(keepLine('{"type":"stream_event","event":{"type":"content_block_delta"}}'), false);
});

test('a Chat run also gets the answer pieces, but not the thinking', () => {
  const ev = (event: object) => JSON.stringify({ type: 'stream_event', event });
  const start = ev({ type: 'content_block_start', index: 0, content_block: { type: 'text' } });
  const text = ev({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'a' } });
  const json = ev({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{' } });
  for (const line of [start, text, json]) {
    assert.equal(keepLine(line, true), true, line);
    assert.equal(keepLine(line), false, line);
  }
  assert.equal(keepLine(ev({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'x' } }), true), false);
  assert.equal((readSpec({ mode: 'plain', model: 'm', system: 's', stream: true }) as { stream?: boolean }).stream, true);
  assert.equal((readSpec({ mode: 'plain', model: 'm', system: 's', stream: 'yes' }) as { stream?: boolean }).stream, undefined);
});
