/**
 * The box's MCP door over a REAL HTTP socket: what a box can see, what it can
 * call, what the gate's verdicts turn into, and that the key dies with the run.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { BoxDoors, boxToolAllowed, doorSummary, readBoxTools } from './box-door.ts';
import type { McpRegistry, McpTool } from './mcp.ts';
import type { ToolResult } from './tools.ts';

const tool = (server: string, bare: string): McpTool => ({ name: `mcp__${server}__${bare}`, server, bareName: bare, description: `${bare} on ${server}`, parameters: { type: 'object', properties: {} } });

function registry(tools: McpTool[]): McpRegistry {
  const r: McpRegistry = {
    tools,
    connected: [],
    failed: [],
    call: async () => ({ text: 'x', images: [] }),
    retryFailed: async () => undefined,
    visibleTo: () => r,
    close: async () => undefined,
  };
  return r;
}

async function serve(doors: BoxDoors): Promise<{ url: string; server: Server }> {
  const server = createServer((req, res) => {
    const p = new URL(req.url ?? '/', 'http://x').pathname;
    void doors.serve(req, res, p.slice('/box-door/'.length));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const a = server.address();
  return { url: `http://127.0.0.1:${typeof a === 'object' && a !== null ? a.port : 0}/box-door/`, server };
}

async function rpc(url: string, token: string, method: string, params: Record<string, unknown> = {}): Promise<{ status: number; body: any }> {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const text = await r.text();
  return { status: r.status, body: text === '' ? null : JSON.parse(text) };
}

const POLICY = new Map([['stvorio', ['list_*', 'get_*']], ['docs', ['*']]]);
const TOOLS = [tool('stvorio', 'list_models'), tool('stvorio', 'get_asset'), tool('stvorio', 'generate_image'), tool('docs', 'query'), tool('docs', 'senka_start'), tool('github', 'get_issue')];

test('only boxTools are visible: per server, by pattern; servers without boxTools and senka_* never', () => {
  const seen = TOOLS.filter((t) => boxToolAllowed(POLICY, t)).map((t) => t.name);
  assert.deepEqual(seen, ['mcp__stvorio__list_models', 'mcp__stvorio__get_asset', 'mcp__docs__query']);
});

test('CP3 b/c/d/e: not-open -> 403 before the gate; ask -> needsApproval and the box goes on; senka_* -> 403; key dead after close', async (t) => {
  const doors = new BoxDoors();
  const { url, server } = await serve(doors);
  t.after(() => server.close());
  const gated: string[] = [];
  const logged: string[] = [];
  const door = doors.open({
    registry: registry(TOOLS),
    policy: POLICY,
    call: async (name): Promise<ToolResult> => {
      gated.push(name);
      if (name === 'mcp__stvorio__get_asset') return { ok: false, needsApproval: true, reason: 'reads a private asset', fingerprint: 'f' };
      if (name === 'mcp__docs__query') return { ok: false, error: 'Refused by policy: no' };
      return { ok: true, content: '["seedream"]' };
    },
    log: (s) => logged.push(s),
  });
  const at = url + door.id;

  const init = await rpc(at, door.token, 'initialize', { protocolVersion: '2025-06-18' });
  assert.equal(init.body.result.protocolVersion, '2025-06-18');
  const list = await rpc(at, door.token, 'tools/list');
  assert.deepEqual(list.body.result.tools.map((x: { name: string }) => x.name), ['mcp__stvorio__list_models', 'mcp__stvorio__get_asset', 'mcp__docs__query']);

  const ok = await rpc(at, door.token, 'tools/call', { name: 'mcp__stvorio__list_models', arguments: {} });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.result.isError, false);
  assert.equal(ok.body.result.content[0].text, '["seedream"]');

  // (b) a tool that is not open: refused at the door, the gate never asked.
  const closedTool = await rpc(at, door.token, 'tools/call', { name: 'mcp__stvorio__generate_image', arguments: {} });
  assert.equal(closedTool.status, 403);
  assert.match(closedTool.body.error.message, /not open to the box/);
  // (d) senka_* -- even on a server whose boxTools is "*".
  const senka = await rpc(at, door.token, 'tools/call', { name: 'mcp__docs__senka_start', arguments: {} });
  assert.equal(senka.status, 403);
  const bare = await rpc(at, door.token, 'tools/call', { name: 'senka_start', arguments: {} });
  assert.equal(bare.status, 403);

  // (c) ask: a structured needsApproval, at once.
  const ask = await rpc(at, door.token, 'tools/call', { name: 'mcp__stvorio__get_asset', arguments: { id: 'a' } });
  assert.equal(ask.status, 200);
  assert.equal(ask.body.result.isError, true);
  assert.deepEqual(ask.body.result.structuredContent, { needsApproval: true, tool: 'mcp__stvorio__get_asset', reason: 'reads a private asset' });
  const deny = await rpc(at, door.token, 'tools/call', { name: 'mcp__docs__query', arguments: {} });
  assert.match(deny.body.result.content[0].text, /Refused by policy/);

  assert.deepEqual(gated, ['mcp__stvorio__list_models', 'mcp__stvorio__get_asset', 'mcp__docs__query'], 'only open tools reached the gate');

  // Wrong key and unknown door look the same.
  assert.equal((await rpc(at, 'x'.repeat(64), 'tools/list')).status, 401);
  assert.equal((await rpc(url + 'nope', door.token, 'tools/list')).status, 401);

  // (e) closed: the same key is refused.
  const calls = door.close();
  assert.equal((await rpc(at, door.token, 'tools/list')).status, 401);
  assert.equal(doors.size, 0);
  assert.deepEqual(calls.map((c) => `${c.tool} ${c.outcome}`), [
    'mcp__stvorio__list_models ok',
    'mcp__stvorio__generate_image not-open',
    'mcp__docs__senka_start not-open',
    'senka_start not-open',
    'mcp__stvorio__get_asset needs-approval',
    'mcp__docs__query refused',
  ]);
  assert.equal(logged.length, 6, 'every call logged');
  const s = doorSummary(calls);
  assert.match(s, /box MCP calls \(6\)/);
  assert.match(s, /NOT done -- these need the owner's approval; make them here after adopting: mcp__stvorio__get_asset \(reads a private asset\)/);
  assert.equal(doorSummary([]), '');
  assert.equal(doorSummary([], 2), '\n[box MCP: offered 2 tool(s), 0 calls]', 'offered but unused is said, not silent');
});

test('boxTools come from config/mcp.json; a broken file is an empty policy, said out loud', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-boxtools-'));
  const good = join(dir, 'mcp.json');
  await writeFile(good, JSON.stringify({ mcpServers: { a: { boxTools: ['list_*'] }, b: { allowTools: ['x'] }, c: { boxTools: [] } } }));
  assert.deepEqual([...(await readBoxTools(good)).entries()], [['a', ['list_*']]]);
  const bad = join(dir, 'bad.json');
  await writeFile(bad, '{ not json');
  const said: string[] = [];
  assert.equal((await readBoxTools(bad, (s) => said.push(s))).size, 0);
  assert.match(said[0] ?? '', /not valid JSON/);
  assert.equal((await readBoxTools(join(dir, 'missing.json'), (s) => said.push(s))).size, 0);
  assert.equal(said.length, 1, 'a missing file is simply no policy');
});
