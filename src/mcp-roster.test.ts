/**
 * The MCP roster against a fake HOME whose files copy the REAL shapes measured
 * on this machine 2026-09-29 (~/.claude.json top level + projects, ~/.claude/.mcp.json,
 * settings.json enabledPlugins, plugins/installed_plugins.json, a plugin's
 * .mcp.json, a repository's .mcp.json). Connections use real stdio children
 * speaking JSON-RPC, like mcp.test.ts -- the failures that matter are hangs and
 * framing, which a mock does not have.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { McpRoster, discover, preflight, repoKey, resolveEntry, rosterResponse, toolAllowed, withStoredKeys, type RosterEntry } from './mcp-roster.ts';
import { Daemon } from './daemon.ts';

const SECRET = 'SECRET-VALUE-do-not-print-7f3a';

async function write(path: string, value: unknown): Promise<void> {
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, typeof value === 'string' ? value : JSON.stringify(value, null, 2), 'utf8');
}

/** A genuine MCP server on stdio. `hang` never answers initialize. */
async function fakeServer(dir: string, name: string, behaviour: 'normal' | 'hang' = 'normal'): Promise<string> {
  const file = join(dir, `${name}.mjs`);
  await writeFile(
    file,
    `
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => {
  buf += c;
  let nl;
  while ((nl = buf.indexOf('\\n')) !== -1) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    ${behaviour === 'hang' ? 'continue;' : ''}
    if (msg.method === 'notifications/initialized') continue;
    if (msg.method === 'initialize') { reply(msg.id, { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: 'fake', version: '1' } }); continue; }
    if (msg.method === 'tools/list') { reply(msg.id, { tools: [
      { name: 'echo', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } },
      { name: 'execute_sql', inputSchema: { type: 'object', properties: { query: { type: 'string' } } } },
      { name: 'create_refund', inputSchema: { type: 'object', properties: {} } }
    ] }); continue; }
    if (msg.method === 'tools/call') { reply(msg.id, { content: [{ type: 'text', text: 'echoed: ' + (msg.params.arguments.text ?? '') }] }); continue; }
  }
});
setInterval(() => {}, 1 << 30);
function reply(id, result) { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n'); }
`,
    'utf8',
  );
  return file;
}

interface Fixture {
  readonly home: string;
  readonly own: string;
  readonly repo: string;
}

/**
 * The real layout, values replaced. Literal secrets appear where the real
 * files hold literal secrets, so a test can prove none of them is printed.
 */
async function fixture(opts: { own?: unknown; approveSupabase?: boolean } = {}): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), 'senka-roster-'));
  const home = join(root, 'home');
  const repo = join(root, 'GitHub', 'stvorio-development');
  await mkdir(repo, { recursive: true });
  const pluginRoot = join(home, '.claude', 'plugins', 'cache', 'context7-marketplace', 'context7', '1.0.0');
  const offRoot = join(home, '.claude', 'plugins', 'cache', 'gsd-plugin', 'gsd', '1.0.0');

  // Keys spelled the way Claude Code writes them: forward slashes, and the
  // same repository twice with a different drive-letter case.
  const fwd = repo.replace(/\\/g, '/');
  const lowerDrive = fwd.replace(/^([A-Za-z]):/, (_m, d: string) => `${d.toLowerCase()}:`);
  const upperDrive = fwd.replace(/^([A-Za-z]):/, (_m, d: string) => `${d.toUpperCase()}:`);
  const projectServers = {
    playwright: { type: 'stdio', command: 'cmd', args: ['/c', 'npx', '@playwright/mcp@latest'], env: {} },
    perplexity: { type: 'stdio', command: 'cmd', args: ['/c', 'npx', '-y', '@perplexity-ai/mcp-server'], env: { PERPLEXITY_API_KEY: SECRET } },
    'stvorio-dev': { type: 'http', url: 'https://eokcptwookfkyklxduzt.supabase.co/functions/v1/mcp-server', headers: { Authorization: `Bearer ${SECRET}` } },
    stvorio: { type: 'http', url: 'https://gkaphrfttecamzkjcxjy.supabase.co/functions/v1/mcp-server', headers: { Authorization: `Bearer ${SECRET}` } },
  };
  await write(join(home, '.claude.json'), {
    numStartups: 3,
    mcpServers: {
      lazyweb: { type: 'http', url: 'https://www.lazyweb.com/mcp', headers: { Authorization: `Bearer ${SECRET}` } },
      perplexity: { type: 'stdio', command: 'cmd', args: ['/c', 'npx', '-y', '@perplexity-ai/mcp-server'], env: { PERPLEXITY_API_KEY: SECRET } },
    },
    projects: {
      [lowerDrive]: {
        allowedTools: [],
        mcpServers: projectServers,
        enabledMcpjsonServers: opts.approveSupabase === true ? ['supabase'] : [],
        disabledMcpjsonServers: [],
      },
      [upperDrive]: { allowedTools: [], mcpServers: projectServers, enabledMcpjsonServers: [], disabledMcpjsonServers: [] },
      'C:/Users/x/Documents/GitHub/HyperMe': { mcpServers: { stvorio: projectServers.stvorio } },
    },
  });
  await write(join(home, '.claude', '.mcp.json'), {
    mcpServers: {
      github: { command: 'C:\\Users\\x\\.claude\\bin\\github-mcp-server.exe', args: ['stdio'], env: { GITHUB_PERSONAL_ACCESS_TOKEN: SECRET } },
      netlify: { command: 'npx', args: ['-y', '@netlify/mcp'], env: { NETLIFY_PERSONAL_ACCESS_TOKEN: SECRET } },
      'perplexity-ask': { command: 'npx', args: ['-y', 'server-perplexity-ask'], env: { PERPLEXITY_API_KEY: SECRET } },
      stripe: { command: 'npx', args: ['-y', '@stripe/mcp', '--tools=all'], env: { STRIPE_SECRET_KEY: SECRET } },
    },
  });
  await write(join(home, '.claude', 'settings.json'), {
    enabledPlugins: { 'context7@context7-marketplace': true, 'gsd@gsd-plugin': false },
  });
  await write(join(home, '.claude', 'plugins', 'installed_plugins.json'), {
    version: 2,
    plugins: {
      'context7@context7-marketplace': [{ scope: 'user', installPath: pluginRoot, version: '1.0.0' }],
      'gsd@gsd-plugin': [{ scope: 'user', installPath: offRoot, version: '1.0.0' }],
    },
  });
  await write(join(pluginRoot, '.mcp.json'), { mcpServers: { context7: { type: 'http', url: 'https://mcp.context7.com/mcp' } } });
  await write(join(offRoot, '.claude-plugin', 'plugin.json'), { name: 'gsd', mcpServers: { gsd: { type: 'stdio', command: 'node', args: ['${CLAUDE_PLUGIN_ROOT}/mcp/server.cjs'] } } });
  await write(join(repo, '.mcp.json'), { mcpServers: { supabase: { type: 'http', url: 'https://mcp.supabase.com/mcp' } } });
  const own = join(root, 'senka', 'config', 'mcp.json');
  await write(
    own,
    opts.own ?? {
      mcpServers: {
        stvorio: {
          type: 'http',
          url: 'https://gkaphrfttecamzkjcxjy.supabase.co/functions/v1/mcp-server',
          headers: { Authorization: 'Bearer ${STVORIO_MCP_KEY_PROD}' },
          ownerOnly: true,
        },
        stripe: { allowTools: ['list_*', 'retrieve_*'] },
        plugin_context7_context7: { shared: true },
      },
    },
  );
  return { home, own, repo };
}

const byName = (entries: readonly RosterEntry[]): Map<string, RosterEntry> => new Map(entries.map((e) => [e.name, e]));

test('global discovery: every non-repo source, strongest first, plugins only when enabled', async () => {
  const f = await fixture();
  const d = await discover({ home: f.home, ownConfigPath: f.own });
  const m = byName(d.entries);
  assert.deepEqual(d.problems, []);
  assert.deepEqual(
    [...m.keys()].sort(),
    ['github', 'lazyweb', 'netlify', 'perplexity', 'perplexity-ask', 'plugin_context7_context7', 'stripe', 'stvorio'].sort(),
  );
  assert.equal(m.get('stvorio')?.source, 'senka');
  assert.equal(m.get('github')?.source, 'home');
  assert.equal(m.get('plugin_context7_context7')?.source, 'plugin');
  assert.equal(m.get('perplexity')?.source, 'user');
  assert.equal(m.get('lazyweb')?.source, 'user');
  // Repo-scoped servers do not exist outside their repository.
  assert.equal(m.has('playwright'), false);
  assert.equal(m.has('supabase'), false);
  // A disabled plugin contributes nothing.
  assert.equal([...m.keys()].some((n) => n.includes('gsd')), false);
});

test('repo discovery: project scope and repo .mcp.json join; precedence senka > repo > project > home > plugin > user', async () => {
  const f = await fixture({ approveSupabase: true });
  const d = await discover({ home: f.home, ownConfigPath: f.own, repo: f.repo });
  const m = byName(d.entries);
  assert.equal(m.get('playwright')?.source, 'project');
  assert.equal(m.get('playwright')?.repo, repoKey(f.repo));
  // The project's perplexity beats the top-level one of the same name.
  assert.equal(m.get('perplexity')?.source, 'project');
  assert.ok(m.get('perplexity')?.shadows.includes('user'));
  // Senka's own stvorio beats the project's (which holds a literal key and no ownerOnly).
  assert.equal(m.get('stvorio')?.source, 'senka');
  assert.ok(m.get('stvorio')?.shadows.includes('project'));
  // Approved in Claude Code -> startable.
  assert.equal(m.get('supabase')?.source, 'repo');
  assert.equal(m.get('supabase')?.skip, undefined);
  // Both drive-letter spellings of the key are the same repository: one entry each.
  assert.equal(d.entries.filter((e) => e.name === 'playwright').length, 1);
});

test('a repository .mcp.json server that Claude Code never approved is not started', async () => {
  // A cloned repo must not run a command just by being opened.
  const f = await fixture();
  const m = byName((await discover({ home: f.home, ownConfigPath: f.own, repo: f.repo })).entries);
  assert.match(m.get('supabase')?.skip ?? '', /not approved/);

  // config/mcp.json can approve it for Senka.
  const g = await fixture({ own: { mcpServers: { supabase: { enabled: true } } } });
  const n = byName((await discover({ home: g.home, ownConfigPath: g.own, repo: g.repo })).entries);
  assert.equal(n.get('supabase')?.skip, undefined);
});

test('owner-only by default outside config/mcp.json; shared lifts it; sticky by URL; a broken own config shares nothing', async () => {
  const f = await fixture();
  const m = byName((await discover({ home: f.home, ownConfigPath: f.own, repo: f.repo })).entries);
  for (const n of ['github', 'stripe', 'netlify', 'lazyweb', 'perplexity', 'playwright', 'stvorio-dev']) {
    assert.equal(m.get(n)?.ownerOnly, true, `${n} holds the owner's account`);
  }
  assert.equal(m.get('stvorio')?.ownerOnly, true);
  assert.equal(m.get('plugin_context7_context7')?.ownerOnly, false, 'shared: true in config/mcp.json');

  // shared: true on a name whose URL is the owner-only PROD server stays owner-only.
  const g = await fixture({
    own: {
      mcpServers: {
        stvorio: { type: 'http', url: 'https://gkaphrfttecamzkjcxjy.supabase.co/functions/v1/mcp-server', ownerOnly: true },
        'stvorio-prod-alias': { shared: true },
      },
    },
  });
  await write(join(g.home, '.claude', '.mcp.json'), {
    mcpServers: { 'stvorio-prod-alias': { type: 'http', url: 'https://GKAPHRFTTECAMZKJCXJY.supabase.co/functions/v1/mcp-server/' } },
  });
  const n = byName((await discover({ home: g.home, ownConfigPath: g.own })).entries);
  assert.equal(n.get('stvorio-prod-alias')?.ownerOnly, true);

  // Own config broken: the file that lifts owner-only cannot be trusted.
  const h = await fixture({ own: '{ "mcpServers": { "plugin_context7_context7": { "shared": true, } }' });
  const d = await discover({ home: h.home, ownConfigPath: h.own });
  assert.equal(byName(d.entries).get('plugin_context7_context7')?.ownerOnly, true);
  assert.equal(d.problems.length, 1);
  assert.match(d.problems[0] ?? '', /not valid JSON/);
});

test('${VAR} and ${VAR:-default} expand from env at connect time; a missing var skips by NAME', async () => {
  const entry = (raw: Record<string, unknown>): RosterEntry => ({
    name: 'x', source: 'home', origin: 'o', raw, transport: 'http', ownerOnly: true, shadows: [],
  });
  const e = entry({ type: 'http', url: 'https://${HOST:-example.com}/mcp', headers: { Authorization: 'Bearer ${NEEDED_KEY}' } });
  const pf = preflight(e, {});
  assert.ok('skip' in pf);
  assert.equal('skip' in pf ? pf.skip : '', 'needs NEEDED_KEY');
  assert.deepEqual('skip' in pf ? pf.missing : [], ['NEEDED_KEY']);

  const r = resolveEntry(e, { NEEDED_KEY: SECRET });
  assert.ok(!('skip' in r));
  if (!('skip' in r)) {
    assert.equal(r.url, 'https://example.com/mcp');
    assert.equal(r.headers?.['Authorization'], `Bearer ${SECRET}`);
    assert.equal(r.ownerOnly, true);
  }

  // A plugin's own root is a variable Claude Code provides; so does Senka.
  const p = resolveEntry({ ...entry({ command: 'node', args: ['${CLAUDE_PLUGIN_ROOT}/s.cjs'] }), transport: 'stdio', pluginRoot: 'C:\\p' }, {}, 'linux');
  assert.ok(!('skip' in p) && p.args?.[0] === 'C:\\p/s.cjs');
});

test('on Windows a bare non-exe command goes through cmd.exe with shell:false', () => {
  const e: RosterEntry = { name: 'n', source: 'home', origin: 'o', raw: { command: 'npx', args: ['-y', '@netlify/mcp'] }, transport: 'stdio', ownerOnly: true, shadows: [] };
  const r = resolveEntry(e, {}, 'win32');
  assert.ok(!('skip' in r));
  if (!('skip' in r)) {
    assert.equal(r.command, 'cmd.exe');
    assert.deepEqual(r.args, ['/d', '/c', 'npx', '-y', '@netlify/mcp']);
  }
  const exe = resolveEntry({ ...e, raw: { command: 'C:\\bin\\github-mcp-server.exe', args: ['stdio'] } }, {}, 'win32');
  assert.ok(!('skip' in exe) && exe.command === 'C:\\bin\\github-mcp-server.exe');
});

test('allow/deny: glob patterns, deny wins', () => {
  assert.equal(toolAllowed('list_customers', { allowTools: ['list_*', 'retrieve_*'] }), true);
  assert.equal(toolAllowed('create_refund', { allowTools: ['list_*', 'retrieve_*'] }), false);
  assert.equal(toolAllowed('execute_sql', { denyTools: ['execute_*'] }), false);
  assert.equal(toolAllowed('list_x', { allowTools: ['list_*'], denyTools: ['list_x'] }), false);
  assert.equal(toolAllowed('a.b', { allowTools: ['a*b'] }), true);
  assert.equal(toolAllowed('anything', {}), true);
});

/** A roster over a fake home whose only servers are the given stdio ones. */
async function rosterWith(
  servers: { global?: Record<string, unknown>; project?: Record<string, unknown>; own?: Record<string, unknown> },
  extra: Partial<ConstructorParameters<typeof McpRoster>[0]> = {},
): Promise<{ roster: McpRoster; repo: string; other: string; logs: string[] }> {
  const root = await mkdtemp(join(tmpdir(), 'senka-roster-conn-'));
  const home = join(root, 'home');
  const repo = join(root, 'repoA');
  const other = join(root, 'repoB');
  await mkdir(repo, { recursive: true });
  await mkdir(other, { recursive: true });
  await write(join(home, '.claude.json'), {
    mcpServers: servers.global ?? {},
    projects: { [repo.replace(/\\/g, '/')]: { mcpServers: servers.project ?? {} } },
  });
  const own = join(root, 'mcp.json');
  await write(own, { mcpServers: servers.own ?? {} });
  const logs: string[] = [];
  const roster = new McpRoster({ home, ownConfigPath: own, env: () => ({ ...process.env }), log: (l) => logs.push(l), ...extra });
  return { roster, repo, other, logs };
}

/**
 * How long a test lets its stdio servers make their FIRST start. registryFor
 * returns as soon as every first start settles, so this costs nothing on a
 * quiet machine; it only has to cover spawning node + the handshake on a
 * loaded one (46 files at concurrency 6), where 5 s was measured too short.
 */
const FIRST_START_WAIT_MS = 15_000;

/** Polls; the limit only costs time when the condition never comes. */
async function until(cond: () => boolean, ms = 30_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 25));
  }
}

test('a hanging server does not delay the others, and fails with its reason', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-roster-srv-'));
  const good = await fakeServer(dir, 'good');
  const hang = await fakeServer(dir, 'hang', 'hang');
  // One connect timeout covers BOTH servers: the good one must finish its
  // handshake inside it and the hung one must exceed it. At 2 s a loaded
  // runner (46 files, concurrency 6) sometimes could not spawn node and finish
  // the good handshake in time, so the good one timed out too. The ordering
  // below is proven by state, not by wall-clock bounds.
  const CONNECT_TIMEOUT_MS = 10_000;
  const { roster, logs } = await rosterWith(
    { global: { good: { command: process.execPath, args: [good] }, hang: { command: process.execPath, args: [hang] } } },
    { connectTimeoutMs: CONNECT_TIMEOUT_MS },
  );
  try {
    const reg = await roster.registryFor(undefined, { waitMs: 0 });
    // Returned before anything connected: no I/O can run between the kick and
    // this line, so this is exact rather than a timing bound.
    assert.equal(reg.connected.length, 0, 'registryFor returns before anything connects');
    assert.equal(reg.failed.length, 0, 'and before the hung one could time out');

    await until(() => reg.connected.includes('good'), CONNECT_TIMEOUT_MS * 2);
    // The good one did not wait for the hung one: at the moment it is
    // connected, the hung one has not yet timed out.
    assert.equal(reg.failed.some((f) => f.name === 'hang'), false, 'good connected before the hung one timed out');
    assert.deepEqual(reg.tools.map((t) => t.name).sort(), ['mcp__good__create_refund', 'mcp__good__echo', 'mcp__good__execute_sql']);
    const rows = (await roster.roster()).rows;
    assert.equal(rows.find((r) => r.name === 'hang')?.status, 'connecting');

    await until(() => reg.failed.some((f) => f.name === 'hang'), CONNECT_TIMEOUT_MS * 2);
    assert.match(reg.failed.find((f) => f.name === 'hang')?.why ?? '', /timed out/);
    assert.ok(logs.some((l) => /hang failed .*next try in/.test(l)));
    const r = await reg.call('mcp__good__echo', { text: 'hi' });
    assert.equal(r.text, 'echoed: hi');
  } finally {
    await roster.close();
  }
});

test('MCP card: x stops a server and keeps it stopped (also for a new roster); + starts it again', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-roster-park-'));
  const good = await fakeServer(dir, 'good');
  const parkedPath = join(dir, 'mcp-stopped.json');
  const servers = { global: { good: { command: process.execPath, args: [good] } } };
  const { roster } = await rosterWith(servers, { parkedPath });
  try {
    const reg = await roster.registryFor(undefined, { waitMs: FIRST_START_WAIT_MS });
    await until(() => reg.connected.includes('good'));
    const stopped = await roster.setRunning('good', false);
    assert.equal(stopped.status, 'skipped');
    assert.equal(stopped.reason, 'stopped from the panel');
    assert.equal(reg.tools.length, 0, 'its tools are gone at once');
    await assert.rejects(roster.setRunning('nope', true), /no such MCP server/);
  } finally {
    await roster.close();
  }
  const again = await rosterWith(servers, { parkedPath });
  try {
    const reg = await again.roster.registryFor(undefined, { waitMs: 0 });
    assert.equal(reg.connected.length, 0, 'still stopped after a restart');
    const row = await again.roster.setRunning('good', true);
    assert.equal(row.status, 'connected');
    assert.ok(reg.tools.length > 0);
  } finally {
    await again.roster.close();
  }
});

test('a turn waiting for first starts is bounded by waitMs even when one server hangs', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-roster-srv-'));
  const good = await fakeServer(dir, 'good');
  const hang = await fakeServer(dir, 'hang', 'hang');
  const { roster } = await rosterWith(
    { global: { good: { command: process.execPath, args: [good] }, hang: { command: process.execPath, args: [hang] } } },
    { connectTimeoutMs: 120_000 },
  );
  try {
    const t0 = Date.now();
    // The hung server never settles, so registryFor returns only because
    // waitMs ran out; the proof is that it returned long before the hung
    // one's 120 s connect timeout, with the hung one still connecting. The
    // wait itself must be long enough for a loaded runner (46 files at
    // concurrency 6) to spawn node and finish the good handshake: at 1.5 s,
    // 2.5 s and 5 s the good one sometimes had not connected yet.
    const reg = await roster.registryFor(undefined, { waitMs: FIRST_START_WAIT_MS });
    const took = Date.now() - t0;
    assert.ok(took < 60_000, `waited ${took}ms -- bounded by waitMs, not by the hung server's 120 s timeout`);
    assert.equal(reg.failed.some((f) => f.name === 'hang'), false, 'returned while the hung one was still connecting');
    assert.ok(reg.connected.includes('good'), 'the fast one made it inside the wait');
  } finally {
    await roster.close();
  }
});

test('config/mcp.json denyTools / allowTools hide tools from the list AND from call', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-roster-srv-'));
  const s = await fakeServer(dir, 'db');
  const { roster } = await rosterWith({
    global: { db: { command: process.execPath, args: [s] }, pay: { command: process.execPath, args: [s] } },
    own: { db: { denyTools: ['execute_*'] }, pay: { allowTools: ['echo'] } },
  });
  try {
    const reg = await roster.registryFor(undefined, { waitMs: FIRST_START_WAIT_MS });
    assert.deepEqual(reg.tools.map((t) => t.name).sort(), ['mcp__db__create_refund', 'mcp__db__echo', 'mcp__pay__echo']);
    await assert.rejects(reg.call('mcp__db__execute_sql', { query: 'DELETE FROM x' }), /unknown MCP tool/);
    await assert.rejects(reg.call('mcp__pay__create_refund', {}), /unknown MCP tool/);
    const rows = (await roster.roster()).rows;
    assert.equal(rows.find((r) => r.name === 'db')?.hiddenTools, 1);
    assert.equal(rows.find((r) => r.name === 'pay')?.hiddenTools, 2);
  } finally {
    await roster.close();
  }
});

test('serial: true runs calls one at a time; callTimeoutMs bounds each call', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-roster-srv-'));
  // Answers each call after 300 ms with the most calls it ever had in flight at once.
  const slow = join(dir, 'slow.mjs');
  await writeFile(
    slow,
    `let buf = '', now = 0, peak = 0;
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => {
  buf += c;
  let nl;
  while ((nl = buf.indexOf('\\n')) !== -1) {
    const msg = JSON.parse(buf.slice(0, nl)); buf = buf.slice(nl + 1);
    if (msg.method === 'initialize') reply(msg.id, { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: 's', version: '1' } });
    if (msg.method === 'tools/list') reply(msg.id, { tools: [{ name: 'ask', inputSchema: { type: 'object' } }] });
    if (msg.method === 'tools/call') { now++; peak = Math.max(peak, now); setTimeout(() => { now--; reply(msg.id, { content: [{ type: 'text', text: 'peak ' + peak }] }); }, 300); }
  }
});
setInterval(() => {}, 1 << 30);
function reply(id, result) { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n'); }
`,
    'utf8',
  );
  const { roster } = await rosterWith({
    own: {
      one: { command: process.execPath, args: [slow], serial: true },
      many: { command: process.execPath, args: [slow] },
      tight: { command: process.execPath, args: [slow], callTimeoutMs: 50 },
    },
  });
  try {
    const reg = await roster.registryFor(undefined, { waitMs: FIRST_START_WAIT_MS });
    const one = await Promise.all([1, 2, 3].map(() => reg.call('mcp__one__ask', {})));
    assert.deepEqual(one.map((r) => r.text), ['peak 1', 'peak 1', 'peak 1']);
    const many = await Promise.all([1, 2, 3].map(() => reg.call('mcp__many__ask', {})));
    assert.equal(many.at(-1)?.text, 'peak 3');
    await assert.rejects(reg.call('mcp__tight__ask', {}), /timed out after 50ms/);
    // A failed call does not jam the queue behind it.
    assert.equal((await reg.call('mcp__one__ask', {})).text, 'peak 1');
  } finally {
    await roster.close();
  }
});

test('a project-scoped server reaches sessions in THAT repository only', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-roster-srv-'));
  const s = await fakeServer(dir, 'proj');
  const { roster, repo, other } = await rosterWith({ project: { local: { command: process.execPath, args: [s] } } });
  try {
    const a = await roster.registryFor(repo, { waitMs: FIRST_START_WAIT_MS });
    assert.ok(a.tools.some((t) => t.name === 'mcp__local__echo'));
    const b = await roster.registryFor(other, { waitMs: FIRST_START_WAIT_MS });
    const g = await roster.registryFor(undefined, { waitMs: FIRST_START_WAIT_MS });
    assert.equal(b.tools.some((t) => t.server === 'local'), false);
    assert.equal(g.tools.some((t) => t.server === 'local'), false);
    await assert.rejects(b.call('mcp__local__echo', { text: 'x' }), /unknown MCP tool/);
    assert.deepEqual(roster.repos(), [repo, other]);
  } finally {
    await roster.close();
  }
});

test('owner-only servers are invisible and uncallable for a colleague; shared ones are not', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-roster-srv-'));
  const s = await fakeServer(dir, 'x');
  const { roster } = await rosterWith({
    global: { mine: { command: process.execPath, args: [s] }, ours: { command: process.execPath, args: [s] } },
    own: { ours: { shared: true } },
  });
  try {
    const reg = await roster.registryFor(undefined, { waitMs: FIRST_START_WAIT_MS });
    assert.ok(reg.tools.some((t) => t.server === 'mine'));
    const colleague = reg.visibleTo(false);
    assert.equal(colleague.tools.some((t) => t.server === 'mine'), false);
    assert.ok(colleague.tools.some((t) => t.server === 'ours'));
    assert.equal(colleague.connected.includes('mine'), false);
    await assert.rejects(colleague.call('mcp__mine__echo', { text: 'x' }), /unknown MCP tool/);
    assert.equal((await colleague.call('mcp__ours__echo', { text: 'ok' })).text, 'echoed: ok');
    // One process per distinct definition: the two views share it.
    assert.equal(colleague.visibleTo(true).tools.length <= reg.tools.length, true);
  } finally {
    await roster.close();
  }
});

test('a missing var is reported by name, never started, and the roster holds no values', async () => {
  const { roster } = await rosterWith({
    global: {
      remote: { type: 'http', url: 'https://example.invalid/mcp', headers: { Authorization: 'Bearer ${ROSTER_TEST_MISSING}' } },
      literal: { command: 'no-such-binary-xyz', args: [], env: { TOKEN: SECRET } },
    },
  });
  try {
    const reg = await roster.registryFor(undefined, { waitMs: 3_000 });
    assert.deepEqual(reg.failed.find((f) => f.name === 'remote'), { name: 'remote', why: 'skipped -- needs ROSTER_TEST_MISSING' });
    const body = await rosterResponse(roster, true, null);
    const text = JSON.stringify(body);
    assert.equal(text.includes(SECRET), false, 'no value in the roster');
    const row = (body.body as { scopes: { rows: { name: string; status: string; missing?: string[] }[] }[] }).scopes[0]?.rows.find((r) => r.name === 'remote');
    assert.equal(row?.status, 'skipped');
    assert.deepEqual(row?.missing, ['ROSTER_TEST_MISSING']);
  } finally {
    await roster.close();
  }
});

test('a failed server is retried with backoff, not on every call', async () => {
  const { roster, logs } = await rosterWith(
    { global: { gone: { command: join(tmpdir(), 'definitely-not-here-roster.exe'), args: [] } } },
    { minBackoffMs: 400, maxBackoffMs: 400 },
  );
  try {
    const reg = await roster.registryFor(undefined, { waitMs: 3_000 });
    await until(() => reg.failed.some((f) => f.name === 'gone'));
    const fails = (): number => logs.filter((l) => l.startsWith('mcp roster: gone failed')).length;
    assert.equal(fails(), 1);
    // Inside the backoff: asking again starts nothing.
    await roster.registryFor(undefined);
    await reg.retryFailed();
    assert.equal(fails(), 1);
    await new Promise((r) => setTimeout(r, 450));
    await reg.retryFailed();
    await until(() => fails() === 2);
  } finally {
    await roster.close();
  }
});

test('a skipped server is re-evaluated: setting the missing key lets it start, no restart needed', async () => {
  const env: Record<string, string | undefined> = { ...process.env };
  delete env['ROSTER_TEST_LATER'];
  const dir = await mkdtemp(join(tmpdir(), 'senka-roster-srv-'));
  const s = await fakeServer(dir, 'later');
  const { roster } = await rosterWith(
    { global: { later: { command: process.execPath, args: [s], env: { K: '${ROSTER_TEST_LATER}' } } } },
    { env: () => env },
  );
  try {
    const reg = await roster.registryFor(undefined, { waitMs: 1_000 });
    assert.deepEqual(reg.failed.find((f) => f.name === 'later'), { name: 'later', why: 'skipped -- needs ROSTER_TEST_LATER' });
    // Unchanged reason: still skipped, nothing started.
    await roster.registryFor(undefined);
    assert.equal(reg.connected.includes('later'), false);

    env['ROSTER_TEST_LATER'] = 'now-set';
    const again = await roster.registryFor(undefined, { waitMs: FIRST_START_WAIT_MS });
    await until(() => again.connected.includes('later'));
    assert.equal(again.failed.some((f) => f.name === 'later'), false, 'the old "needs" reason is gone');
  } finally {
    await roster.close();
  }
});

test('a plugin whose plugin.json is broken is reported as a problem, not silently dropped', async () => {
  const f = await fixture();
  const pluginRoot = join(f.home, '.claude', 'plugins', 'cache', 'context7-marketplace', 'context7', '1.0.0');
  await write(join(pluginRoot, '.claude-plugin', 'plugin.json'), '{ "mcpServers": { broken');
  const d = await discover({ home: f.home, ownConfigPath: f.own });
  assert.ok(d.problems.some((p) => /plugin\.json: not valid JSON/.test(p)), d.problems.join('\n'));
});

test('an HTTP 401 is a login Senka cannot do: listed with its own label, so the model is told', async () => {
  const srv = createServer((_req, res) => {
    res.statusCode = 401;
    res.end('{}');
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const addr = srv.address();
  const port = typeof addr === 'object' && addr !== null ? addr.port : 0;
  const { roster } = await rosterWith({ global: { oauth: { type: 'http', url: `http://127.0.0.1:${port}/mcp` } } });
  try {
    const reg = await roster.registryFor(undefined, { waitMs: 3_000 });
    await until(() => roster['conns'].size > 0 && [...roster['conns'].values()].every((c) => c.state !== 'connecting' && c.state !== 'idle'));
    assert.equal(reg.failed.length, 1);
    assert.match(reg.failed[0]?.why ?? '', /^skipped -- needs a login Senka cannot perform .*401/);
    const row = (await roster.roster()).rows.find((r) => r.name === 'oauth');
    assert.equal(row?.status, 'skipped');
    assert.match(row?.reason ?? '', /needs a login/);
  } finally {
    await roster.close();
    srv.close();
  }
});

test('a local HTTP server nothing listens at is "not running", labelled apart from a crash', async () => {
  const srv = createServer();
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const addr = srv.address();
  const port = typeof addr === 'object' && addr !== null ? addr.port : 0;
  await new Promise<void>((r) => srv.close(() => r()));
  const { roster } = await rosterWith({ global: { unreal: { type: 'http', url: `http://127.0.0.1:${port}/mcp` } } });
  try {
    const reg = await roster.registryFor(undefined, { waitMs: 3_000 });
    await until(() => roster['conns'].size > 0 && [...roster['conns'].values()].every((c) => c.state !== 'connecting' && c.state !== 'idle'));
    assert.match(reg.failed[0]?.why ?? '', /^skipped -- not running/);
  } finally {
    await roster.close();
  }
});

test('Creative requests start the chosen servers in the background and retry an unavailable local app', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-creative-roster-'));
  const script = await fakeServer(dir, 'creative');
  const stdio = { command: process.execPath, args: [script] };
  const local = createServer();
  await new Promise<void>((r) => local.listen(0, '127.0.0.1', r));
  const address = local.address();
  assert.ok(address && typeof address !== 'string');
  const url = `http://127.0.0.1:${address.port}/mcp`;
  await new Promise<void>((r) => local.close(() => r()));
  const { roster, logs } = await rosterWith({
    own: {
      blender: { ...stdio, creative: true, creativeOnly: true, ownerOnly: true },
      stvorio: { ...stdio, creative: true },
      'stvorio-dev': stdio,
      unreal: { type: 'http', url, creative: true },
      coding: stdio,
    },
  }, { maxBackoffMs: 100 });
  const daemon = new Daemon({ port: 0, stateRoot: dir, providers: [], system: 't', mcpRoster: roster });
  const { port, close } = await daemon.start();
  const route = `http://127.0.0.1:${port}/api/mcp`;
  const snapshot = async () => new Map((await roster.roster()).rows.map((row) => [row.name, row.status]));
  const unrealFailures = () => logs.filter((line) => line.startsWith('mcp roster: unreal not running')).length;
  try {
    assert.equal((await fetch(route)).status, 200);
    assert.equal((await snapshot()).get('blender'), 'idle');
    const response = await fetch(`${route}/creative`, { method: 'POST', body: '{}' });
    assert.equal(response.status, 200);
    const first = (await response.json()) as { scopes: { rows: { name: string; status: string }[] }[] };
    const started = new Map(first.scopes[0]?.rows.map((row) => [row.name, row.status]));
    for (const name of ['blender', 'stvorio']) {
      assert.ok(['connecting', 'connected'].includes(started.get(name) ?? ''), `${name} starts in Creative`);
    }
    assert.equal(started.get('stvorio-dev'), 'idle');
    assert.equal(started.get('coding'), 'idle');
    await until(() => unrealFailures() === 1);
    await new Promise((r) => setTimeout(r, 125));
    assert.equal((await fetch(`${route}/creative`, { method: 'POST', body: '{}' })).status, 200);
    await until(() => unrealFailures() === 2);

    const coding = await roster.registryFor(undefined, { waitMs: FIRST_START_WAIT_MS });
    await until(() => coding.connected.includes('blender'));
    assert.ok(coding.connected.includes('stvorio'));
    assert.ok(coding.connected.includes('coding'));
  } finally {
    await close();
    await roster.close();
  }
});

test('GET /api/mcp: owner gets the roster over HTTP; a non-owner is refused', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-roster-srv-'));
  const s = await fakeServer(dir, 'x');
  const { roster } = await rosterWith({ global: { x: { command: process.execPath, args: [s] } } });
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-roster-daemon-'));
  const daemon = new Daemon({ port: 0, stateRoot, providers: [], system: 't', mcpRoster: roster });
  const { port, close } = await daemon.start();
  try {
    await roster.registryFor(undefined, { waitMs: FIRST_START_WAIT_MS });
    const r = await fetch(`http://127.0.0.1:${port}/api/mcp`);
    assert.equal(r.status, 200);
    const body = (await r.json()) as { enabled: boolean; scopes: { rows: { name: string; source: string; status: string; tools: number; ownerOnly: boolean; transport: string }[] }[] };
    assert.equal(body.enabled, true);
    const row = body.scopes[0]?.rows.find((x) => x.name === 'x');
    assert.deepEqual(
      { source: row?.source, status: row?.status, tools: row?.tools, ownerOnly: row?.ownerOnly, transport: row?.transport },
      { source: 'user', status: 'connected', tools: 3, ownerOnly: true, transport: 'stdio' },
    );
    // A fetch from a test is always loopback, i.e. the owner; the non-owner
    // branch is proven at the function the route calls.
    assert.equal((await rosterResponse(roster, false, null)).status, 403);
    // /api/status still reports MCP through the same roster.
    const st = (await (await fetch(`http://127.0.0.1:${port}/api/status`)).json()) as { mcp: { connected: string[] } | null };
    assert.deepEqual(st.mcp?.connected, ['x']);
  } finally {
    await close();
    await roster.close();
  }
});

test('a key pasted in Settings answers a ${VAR} by name, wins over the environment, and is never copied by a spread', () => {
  const store: Record<string, string> = { APP_KEY: 'from-store' };
  const env = withStoredKeys({ APP_KEY: 'from-env', OTHER: 'o' }, (n) => store[n] ?? null);
  assert.equal(env['APP_KEY'], 'from-store');
  assert.equal(env['OTHER'], 'o');
  const entry: RosterEntry = { name: 'app', source: 'senka', origin: 'test', transport: 'http', ownerOnly: true, shadows: [], raw: { type: 'http', url: 'https://x.example/mcp', headers: { Authorization: 'Bearer ${ONLY_STORED}' } } };
  assert.deepEqual(preflight(entry, withStoredKeys({}, () => null)), { skip: 'needs ONLY_STORED', missing: ['ONLY_STORED'] });
  store['ONLY_STORED'] = 'k';
  assert.deepEqual(preflight(entry, withStoredKeys({}, (n) => store[n] ?? null)), { start: true });
  // A stdio child's environment is built by spreading: stored values must not ride along.
  assert.equal({ ...withStoredKeys({}, (n) => store[n] ?? null) }['ONLY_STORED'], undefined);
});

test('connectors: a connected app is a senka-source owner-only entry with its allowlist; an unconnected one is absent', async () => {
  const f = await fixture();
  const root = await mkdtemp(join(tmpdir(), 'senka-conn-entries-'));
  const catalogPath = join(root, 'connectors.json');
  await write(catalogPath, {
    connectors: [
      { id: 'gmail', auth: 'google', url: 'https://gmailmcp.googleapis.com/mcp/v1self', scopes: ['gmail.readonly'], allowTools: ['search_threads', 'get_thread'], denyTools: ['*send*'] },
      {
        id: 'notion',
        auth: 'notion',
        url: 'https://mcp.notion.com/mcp',
        scopes: [],
        allowTools: ['notion-fetch'],
        argGuards: { 'notion-create-pages': { reject: [{ when: { parent: 'memory' } }] } },
      },
    ],
    auth: {},
  });
  const headers = async () => ({ Authorization: 'Bearer TEST' });
  const connectors = new Map([
    ['gmail', { authHeaders: headers }],
    ['notion', { authHeaders: headers }],
  ]);
  const d = await discover({ home: f.home, ownConfigPath: f.own, connectorsPath: catalogPath, connectors });
  const m = byName(d.entries);
  assert.equal(m.get('gmail')?.source, 'senka');
  assert.equal(m.get('gmail')?.ownerOnly, true);
  assert.equal(m.get('gmail')?.transport, 'http');
  assert.deepEqual(m.get('gmail')?.allowTools, ['search_threads', 'get_thread']);
  assert.deepEqual(m.get('gmail')?.denyTools, ['*send*']);
  assert.ok(m.get('gmail')?.connector !== undefined);
  // The arg guard flows from the catalog onto the entry, in memory.
  assert.deepEqual(m.get('notion')?.connector?.argGuards?.['notion-create-pages']?.reject[0]?.when, { parent: 'memory' });
  // resolveEntry hands the token provider to the client and marks the tools.
  const cfg = resolveEntry(m.get('gmail')!, {});
  assert.ok(!('skip' in cfg));
  assert.equal(typeof cfg.tokenProvider, 'function');
  assert.equal(cfg.connector, true);
});

test('connectors: an unconnected app is absent; an explicit server with the same name wins and the connector is named in the problems', async () => {
  const f = await fixture();
  const root = await mkdtemp(join(tmpdir(), 'senka-conn-shadow-'));
  const catalogPath = join(root, 'connectors.json');
  await write(catalogPath, {
    connectors: [
      { id: 'stvorio', auth: 'google', url: 'https://example.com/mcp', scopes: [], allowTools: ['a'] },
      { id: 'gmail', auth: 'google', url: 'https://example.com/mcp', scopes: [], allowTools: ['a'] },
    ],
    auth: {},
  });
  const connectors = new Map([['stvorio', { authHeaders: async () => ({}) }]]);
  const d = await discover({ home: f.home, ownConfigPath: f.own, connectorsPath: catalogPath, connectors });
  const m = byName(d.entries);
  // config/mcp.json already defines `stvorio`; the connector must not shadow it.
  assert.equal(m.get('stvorio')?.source, 'senka');
  assert.equal(m.get('stvorio')?.connector, undefined, 'the explicit config/mcp.json definition wins');
  assert.ok(d.problems.some((p) => p.includes('stvorio') && p.includes('connector')));
  // `gmail` is in the catalog but not connected, so it is not there at all.
  assert.equal(m.has('gmail'), false);
});
