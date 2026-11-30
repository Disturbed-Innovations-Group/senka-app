/**
 * The owner's MCP servers for team members, through the team hub (hub-mcp.ts):
 * the real hub over HTTP, the owner's computer (TeamMcpOffer) with a stand-in
 * registry, and a member's computer (TeamMcpClient) -- all in this process.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hashToken } from './auth.ts';
import { addPerson, startHub } from './hub.ts';
import { McpRelay, TeamMcpClient, TeamMcpOffer, TeamMcpSettings, buildOffer, readOffer, withTeamTools } from './hub-mcp.ts';
import type { McpRegistry, McpTool } from './mcp.ts';

const tool = (server: string, bare: string): McpTool => ({ name: `mcp__${server}__${bare}`, bareName: bare, server, description: `${bare} on ${server}`, parameters: { type: 'object', properties: {} } });

/** The owner's registry: two servers, each call recorded. */
function ownerRegistry(calls: string[]): McpRegistry {
  const tools = [tool('stvorio', 'list_assets'), tool('github', 'get_me')];
  const reg: McpRegistry = {
    tools,
    connected: ['stvorio', 'github'],
    failed: [],
    call: async (name, args) => {
      calls.push(`${name} ${JSON.stringify(args)}`);
      return { text: `ran ${name}`, images: [] };
    },
    retryFailed: () => Promise.resolve(),
    visibleTo: () => reg,
    close: () => Promise.resolve(),
  };
  return reg;
}

async function until<T>(read: () => Promise<T>, ok: (v: T) => boolean): Promise<T> {
  for (let i = 0; i < 100; i++) {
    const v = await read();
    if (ok(v)) return v;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('timed out waiting');
}

test('a member sees and calls only the servers the owner ticked; an unticked one is refused at the hub and at the owner', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'senka-hub-mcp-'));
  const config = join(dir, 'hub.json');
  addPerson(config, 'korisnik', hashToken('tok-owner'), true);
  addPerson(config, 'aleksija', hashToken('tok-member'), false);
  const hub = await startHub({ port: 0, host: '127.0.0.1', configFile: config, log: () => undefined });
  const url = `http://127.0.0.1:${hub.port}`;
  const ran: string[] = [];
  const shared = new Set(['stvorio']);
  const offer = new TeamMcpOffer({ target: () => ({ url, token: 'tok-owner' }), registry: async () => ownerRegistry(ran), shared: () => shared, log: () => undefined, idleMs: 50 });
  const member = new TeamMcpClient({ target: () => ({ url, token: 'tok-member' }), ttlMs: 0 });
  const raw = (path: string, token: string, body?: unknown) =>
    fetch(`${url}${path}`, { method: body === undefined ? 'GET' : 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  try {
    // Before the owner's computer is there: nothing, and a call is refused.
    await member.load();
    assert.deepEqual(member.tools(), []);
    assert.equal((await raw('/hub/mcp/call', 'tok-member', { server: 'stvorio', tool: 'list_assets', args: {} })).status, 503);

    void offer.start();
    await until(async () => (await member.load(), member.tools()), (t) => t.length > 0);
    assert.deepEqual(member.tools().map((t) => t.name), ['mcp__stvorio__list_assets'], 'the ticked server only');

    const r = await member.call('stvorio', 'list_assets', { folder: 'x' });
    assert.equal(r.text, 'ran mcp__stvorio__list_assets');
    assert.deepEqual(ran, ['mcp__stvorio__list_assets {"folder":"x"}']);

    // A guessed name of the unticked server: refused by the hub, never run.
    const guessed = await raw('/hub/mcp/call', 'tok-member', { server: 'github', tool: 'get_me', args: {} });
    assert.equal(guessed.status, 403);
    await assert.rejects(member.call('github', 'get_me', {}), /not shared/);
    assert.equal(ran.length, 1);

    // A member cannot offer, nor pick up the owner's calls.
    assert.equal((await raw('/hub/mcp/offer', 'tok-member', { servers: [] })).status, 403);
    assert.equal((await raw('/hub/mcp/next', 'tok-member')).status, 403);

    // Unticked: gone from the list at once, and the owner refuses it even if a hub still asked.
    shared.delete('stvorio');
    offer.poke();
    await until(async () => (await member.load(), member.tools()), (t) => t.length === 0);
    assert.equal((await raw('/hub/mcp/call', 'tok-member', { server: 'stvorio', tool: 'list_assets', args: {} })).status, 403);
    const late = await offer.run({ id: 'x', server: 'stvorio', tool: 'list_assets', args: {}, who: 'aleksija' });
    assert.equal(late.isError, true);
    assert.match(late.text, /not shared/);
    assert.equal(ran.length, 1, 'nothing ran after the untick');
  } finally {
    offer.stop();
    await hub.close();
  }
});

test('what reaches a member is names, descriptions and schemas -- never a command, env, URL or key', () => {
  const sent = {
    servers: [
      {
        name: 'stvorio',
        command: 'npx',
        args: ['-y', 'server'],
        env: { STVORIO_MCP_KEY_PROD: 'sk-secret' },
        url: 'https://example.test/mcp',
        headers: { Authorization: 'Bearer sk-secret' },
        tools: [{ name: 'list_assets', description: 'List', inputSchema: { type: 'object' }, env: { K: 'sk-secret' }, sessionArg: true }],
      },
    ],
  };
  const read = readOffer(sent);
  assert.ok(typeof read !== 'string');
  const text = JSON.stringify(read);
  for (const word of ['sk-secret', 'command', 'npx', 'env', 'headers', 'example.test', 'Authorization']) assert.equal(text.includes(word), false, `${word} must not reach a member`);
  assert.deepEqual(read, [{ name: 'stvorio', tools: [{ name: 'list_assets', description: 'List', inputSchema: { type: 'object' }, sessionArg: true }] }]);
  // The owner's side builds it from tool definitions only, ticked servers only.
  const built = buildOffer(ownerRegistry([]), new Set(['github']));
  assert.deepEqual(built, [{ name: 'github', tools: [{ name: 'get_me', description: 'get_me on github', inputSchema: { type: 'object', properties: {} } }] }]);
});

test('the relay refuses a member past four calls at a time, and a call nobody answers ends with an error', async () => {
  let now = 0;
  const relay = new McpRelay({ now: () => now, callMs: 50 });
  relay.setOffer([{ name: 's', tools: [{ name: 't', description: '', inputSchema: {} }] }]);
  void relay.next(0);
  const four = [1, 2, 3, 4].map(() => relay.call('m', 's', 't', {}));
  const fifth = await relay.call('m', 's', 't', {});
  assert.deepEqual(fifth.ok ? null : fifth.status, 429);
  const answers = await Promise.all(four);
  for (const a of answers) assert.ok(a.ok && a.answer.isError === true && /did not answer/.test(a.answer.text));
  const gone = new AbortController();
  gone.abort();
  const cancelled = await relay.call('m2', 's', 't', {}, gone.signal);
  assert.equal(cancelled.ok ? 0 : cancelled.status, 499, 'a caller already gone is not queued');
  // The owner's computer gone quiet: offline, nothing listed, calls refused.
  now += 120_000;
  assert.deepEqual(relay.list(), { servers: [], online: false });
  const off = await relay.call('m', 's', 't', {});
  assert.equal(off.ok ? 0 : off.status, 503);
});

test("the owner's computer answers every call with an error rather than leaving the member waiting", async () => {
  const broken = new TeamMcpOffer({ target: () => null, registry: () => Promise.reject(new Error('roster down')), shared: () => new Set(['s']), log: () => undefined });
  const a = await broken.run({ id: '1', server: 's', tool: 't', args: {}, who: 'm' });
  assert.deepEqual([a.isError, a.text], [true, 'roster down']);
  const b = await broken.run(null as unknown as Parameters<TeamMcpOffer['run']>[0]);
  assert.deepEqual([b.isError, b.text], [true, 'malformed call']);
});

test("a member's own server wins on a shared name, and team tools are not lent to a colleague", async () => {
  const own = ownerRegistry([]);
  const team = new TeamMcpClient({ target: () => null });
  // Stand in for a list read from the hub.
  (team as unknown as { cache: unknown }).cache = { at: Date.now(), servers: [{ name: 'stvorio', tools: [{ name: 'list_assets', description: '', inputSchema: {} }, { name: 'make', description: '', inputSchema: {} }] }] };
  const reg = withTeamTools(own, team);
  assert.deepEqual(reg.tools.map((t) => t.name), ['mcp__stvorio__list_assets', 'mcp__github__get_me', 'mcp__stvorio__make']);
  assert.equal((await reg.call('mcp__stvorio__list_assets', {})).text, 'ran mcp__stvorio__list_assets', 'the own server ran it');
  assert.ok(reg.connected.includes('stvorio (team)'));
  assert.equal(reg.visibleTo(false).tools.some((t) => t.name === 'mcp__stvorio__make'), false);
});

test('the ticks survive a restart, and an unreadable file shares nothing and says so', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'senka-team-mcp-'));
  const file = join(dir, 'team-mcp.json');
  const a = new TeamMcpSettings(file);
  assert.equal(await a.load(), null);
  assert.equal(a.shared().size, 0, 'nothing shared until the owner ticks it');
  await a.set('stvorio', true);
  const b = new TeamMcpSettings(file);
  assert.equal(await b.load(), null);
  assert.deepEqual([...b.shared()], ['stvorio']);
  await assert.rejects(b.set('../x', true), /not a server name/);
  writeFileSync(file, '{ not json');
  const c = new TeamMcpSettings(file);
  assert.match((await c.load()) ?? '', /nothing is shared/);
  assert.equal(c.shared().size, 0);
});
