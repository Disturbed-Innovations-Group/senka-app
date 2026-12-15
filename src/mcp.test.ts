/**
 * MCP tests use a real child process speaking real JSON-RPC over stdio, not a
 * mocked transport: the thing that breaks in practice is framing, initialisation
 * order and hangs, and a mock reproduces none of those.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { McpClient, connectAll, expandVars, readServerConfig, readServerConfigs, sealReferencedVars, withFolder, withSession, type McpRegistry } from './mcp.ts';
import { loadPeople, invite } from './people.ts';
import { offeredNames, toCalls } from './cli-provider.ts';
import { decide, type PolicyContext } from './policy.ts';
import { AUTO_COMMIT_BY, Daemon, turnPerson } from './daemon.ts';

/** A minimal but genuine MCP server, written to disk and spawned. */
async function fakeServer(behaviour: 'normal' | 'app' | 'hang' | 'error' | 'crash' | 'die-after-connect' | 'stderr-then-die'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'senka-mcp-'));
  const file = join(dir, 'server.mjs');
  await writeFile(
    file,
    `
const BEHAVIOUR = ${JSON.stringify(behaviour)};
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
${behaviour === 'stderr-then-die' ? "process.stderr.write('missing key: DEEPSEEK_API_KEY'); process.exit(2);" : ''}
    if (msg.method === 'notifications/initialized') continue;
    if (msg.method === 'initialize') {
      reply(msg.id, { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: 'fake', version: '1' } });
      continue;
    }
    if (msg.method === 'tools/list') {
      reply(msg.id, { tools: [
        { name: 'echo', description: 'Echo the text back', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] }, ...(BEHAVIOUR === 'app' ? { _meta: { ui: { resourceUri: 'ui://fake/table' } } } : {}) },
        { name: 'execute_sql', description: 'Run SQL', inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } }
      ] });
      continue;
    }
    if (msg.method === 'resources/read') {
      reply(msg.id, { contents: [{ uri: 'ui://fake/table', mimeType: 'text/html;profile=mcp-app', text: '<table><tr><td>first row</td></tr></table>' }] });
      continue;
    }
    if (msg.method === 'tools/call') {
      ${behaviour === 'die-after-connect' ? 'process.exit(3);' : ''}
      ${behaviour === 'crash' ? 'process.exit(1);' : ''}
      ${behaviour === 'hang' ? 'continue;' : ''}
      ${behaviour === 'error'
        ? "reply(msg.id, { content: [{ type: 'text', text: 'the table does not exist' }], isError: true });"
        : behaviour === 'app'
          ? "reply(msg.id, { content: [{ type: 'text', text: 'interactive rows' }], structuredContent: { rows: [{ id: 'a', name: 'First row' }] } });"
          : "reply(msg.id, { content: [{ type: 'text', text: 'echoed: ' + (msg.params.arguments.text ?? msg.params.arguments.query ?? '') }] });"}
      continue;
    }
  }
});
function reply(id, result) { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n'); }
`,
    'utf8',
  );
  return file;
}

const cfg = (file: string, name = 'fake') =>
  ({ name, transport: 'stdio' as const, command: process.execPath, args: [file] });

test('connecting discovers the server tools, prefixed by server name', async () => {
  const client = new McpClient(cfg(await fakeServer('normal')));
  try {
    const tools = await client.connect();
    assert.equal(tools.length, 2);
    // Prefixed so two servers cannot collide on a common name.
    assert.equal(tools[0]?.name, 'mcp__fake__echo');
    assert.equal(tools[0]?.bareName, 'echo');
    assert.equal(tools[0]?.server, 'fake');
    assert.deepEqual(tools[0]?.parameters, {
      type: 'object',
      properties: { text: { type: 'string' } },
      required: ['text'],
    });
  } finally {
    client.close();
  }
});

test('a tool call reaches the other process and returns its text', async () => {
  const client = new McpClient(cfg(await fakeServer('normal')));
  try {
    await client.connect();
    // callTool now returns { text, images } so an image block can be forwarded;
    // a text-only tool answers with empty images.
    assert.deepEqual(await client.callTool('echo', { text: 'hello' }), { text: 'echoed: hello', images: [] });
  } finally {
    client.close();
  }
});

test('an MCP App tool carries its declared resource and structured rows', async () => {
  const client = new McpClient(cfg(await fakeServer('app')));
  try {
    const [tool] = await client.connect();
    assert.equal(tool?.appUri, 'ui://fake/table');
    assert.deepEqual(await client.callTool('echo', { text: 'rows' }), {
      text: 'interactive rows',
      images: [],
      app: {
        uri: 'ui://fake/table',
        html: '<table><tr><td>first row</td></tr></table>',
        data: { rows: [{ id: 'a', name: 'First row' }] },
      },
    });
  } finally {
    client.close();
  }
});

test('an HTTP server that hands out a session gets it back on every later call (Unreal MCP refuses without it)', async () => {
  const { createServer } = await import('node:http');
  const seen: string[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const msg = JSON.parse(body) as { id?: number; method: string };
      const sid = req.headers['mcp-session-id'];
      seen.push(`${msg.method}:${sid ?? '-'}`);
      if (msg.method === 'initialize') {
        res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'abc123' });
        return res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: {} } }));
      }
      if (sid !== 'abc123') { res.writeHead(400); return res.end(); }
      if (msg.id === undefined) { res.writeHead(202); return res.end(); }
      const result = msg.method === 'tools/list'
        ? { tools: [{ name: 'ping', inputSchema: { type: 'object' } }] }
        : { content: [{ type: 'text', text: 'pong' }] };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  const client = new McpClient({ name: 'unreal', transport: 'http', url: `http://127.0.0.1:${port}/mcp` });
  try {
    assert.deepEqual((await client.connect()).map((t) => t.name), ['mcp__unreal__ping']);
    assert.equal((await client.callTool('ping', {})).text, 'pong');
    assert.deepEqual(seen, ['initialize:-', 'notifications/initialized:abc123', 'tools/list:abc123', 'tools/call:abc123']);
  } finally {
    client.close();
    server.close();
  }
});

test('isError from the server is thrown, never returned as content', async () => {
  // "The call returned" must not read as "the tool worked".
  const client = new McpClient(cfg(await fakeServer('error')));
  try {
    await client.connect();
    await assert.rejects(() => client.callTool('execute_sql', { query: 'SELECT 1' }), /table does not exist/);
  } finally {
    client.close();
  }
});

test('a hanging server times out instead of stalling the turn', async () => {
  const client = new McpClient(cfg(await fakeServer('hang')));
  try {
    await client.connect();
    await assert.rejects(() => client.callTool('echo', { text: 'x' }, 800), /timed out/);
  } finally {
    client.close();
  }
});

test('a server that dies mid-call rejects rather than hanging forever', async () => {
  const client = new McpClient(cfg(await fakeServer('crash')));
  try {
    await client.connect();
    await assert.rejects(() => client.callTool('echo', { text: 'x' }, 5000), /exited|timed out/);
  } finally {
    client.close();
  }
});

test('a server that will not start is NAMED, not silently absent', async () => {
  const reg = await connectAll(
    [
      cfg(await fakeServer('normal'), 'good'),
      { name: 'broken', transport: 'stdio', command: process.execPath, args: ['/does/not/exist.mjs'] },
    ],
    3000,
  );
  try {
    assert.deepEqual(reg.connected, ['good']);
    assert.equal(reg.failed.length, 1);
    assert.equal(reg.failed[0]?.name, 'broken');
    // "That tool does not exist" and "that server did not start" look identical
    // to a model; only one deserves the owner's attention.
    assert.ok((reg.failed[0]?.why ?? '').length > 0);
  } finally {
    reg.close();
  }
});

test('a server that failed at start is picked up by retryFailed, the working one untouched', async () => {
  // Measured 2026-09-26: one slow `npx` start kept perplexity red until the
  // daemon restarted. Here the "slow start" is a server file that does not
  // exist yet and appears later.
  const dir = await mkdtemp(join(tmpdir(), 'senka-mcp-late-'));
  const late = join(dir, 'late.mjs');
  const reg = await connectAll(
    [cfg(await fakeServer('normal'), 'good'), { name: 'late', transport: 'stdio', command: process.execPath, args: [late] }],
    3000,
  );
  try {
    assert.deepEqual(reg.failed.map((f) => f.name), ['late']);
    assert.equal(reg.tools.length, 2);

    // Still broken: the retry records the newest reason and never rejects.
    await reg.retryFailed();
    assert.deepEqual(reg.failed.map((f) => f.name), ['late']);
    assert.deepEqual(reg.connected, ['good']);

    await writeFile(late, await readFile(await fakeServer('normal'), 'utf8'), 'utf8');

    // Throttled: too soon after the previous attempt, nothing is started.
    await reg.retryFailed({ minIntervalMs: 60_000 });
    assert.deepEqual(reg.failed.map((f) => f.name), ['late']);

    await reg.retryFailed();
    assert.deepEqual(reg.failed, []);
    assert.deepEqual([...reg.connected].sort(), ['good', 'late']);
    assert.equal(reg.tools.length, 4);
    // The recovered server's tools are callable through the same registry object.
    assert.deepEqual(await reg.call('mcp__late__echo', { text: 'back' }), { text: 'echoed: back', images: [] });
  } finally {
    reg.close();
  }
});

test('retryFailed after close starts nothing', async () => {
  const reg = await connectAll(
    [{ name: 'broken', transport: 'stdio', command: process.execPath, args: ['/does/not/exist.mjs'] }],
    3000,
  );
  reg.close();
  await reg.retryFailed();
  assert.deepEqual(reg.connected, []);
  assert.equal(reg.failed.length, 1);
});

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test('a timed-out server started through cmd /c leaves no process behind', { skip: process.platform !== 'win32' }, async () => {
  // Measured 2026-09-26: kill() on `cmd /c ...` ends cmd.exe only; the server
  // under it survived every timed-out attempt. It writes its pid and never answers.
  //
  // The timeout must trip AFTER the server is up, or there is nothing to leave
  // behind and the test proves nothing. Under load (2026-10-06) node took longer
  // than 1.5 s just to start, the pid file was never written (ENOENT). So the
  // budget grows within the run until the server has really started; each try
  // has its own folder, so a late start of an earlier try cannot be mistaken
  // for this one. Never starting at all is a failure, not a pass.
  let pid = 0;
  let reg: Awaited<ReturnType<typeof connectAll>> | undefined;
  for (const budget of [1500, 4000, 10_000]) {
    const dir = await mkdtemp(join(tmpdir(), 'senka-mcp-tree-'));
    const pidFile = join(dir, 'pid');
    const hang = join(dir, 'hang.mjs');
    await writeFile(
      hang,
      `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(pidFile)}, String(process.pid));\nprocess.stdin.resume();\nsetInterval(() => {}, 1000);\n`,
      'utf8',
    );
    reg = await connectAll([{ name: 'hang', transport: 'stdio', command: 'cmd', args: ['/c', process.execPath, hang] }], budget);
    assert.match(reg.failed[0]?.why ?? '', /timed out/);
    const written = await readFile(pidFile, 'utf8').catch(() => '');
    if (written !== '') {
      pid = Number(written);
      break;
    }
    reg.close();
    reg = undefined;
  }
  assert.ok(pid > 0 && reg !== undefined, 'the server never started within 10 s, so this run could not test the cleanup');
  const until = Date.now() + 5000;
  while (alive(pid) && Date.now() < until) await new Promise((r) => setTimeout(r, 100));
  assert.equal(alive(pid), false, `server process ${pid} survived close()`);
  reg!.close();
});

test('a command that does not exist is a named failure, not a crashed daemon', async () => {
  const reg = await connectAll([{ name: 'ghost', transport: 'stdio', command: 'definitely-not-a-command-xyz', args: [] }], 3000);
  try {
    assert.deepEqual(reg.connected, []);
    assert.match(reg.failed[0]?.why ?? '', /ENOENT/);
    // And again through the retry path, which now runs once a minute.
    await reg.retryFailed();
    assert.match(reg.failed[0]?.why ?? '', /ENOENT/);
  } finally {
    reg.close();
  }
});

test('two callers racing the daemon\'s first connect spawn each server ONCE', async () => {
  // Measured 2026-09-26: a turn and the status poll arrived together, each ran
  // connectAll, and perplexity was spawned twice in the same second; the losing
  // registry was overwritten and its processes never closed.
  const dir = await mkdtemp(join(tmpdir(), 'senka-mcp-race-'));
  const spawns = join(dir, 'spawns.log');
  const server = join(dir, 'server.mjs');
  await writeFile(
    server,
    `import { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(spawns)}, 'x\\n');\n` +
      (await readFile(await fakeServer('normal'), 'utf8')),
    'utf8',
  );
  const config = join(dir, 'claude.json');
  await writeFile(config, JSON.stringify({ mcpServers: { fake: { command: process.execPath, args: [server] } } }), 'utf8');

  const daemon = new Daemon({ port: 0, stateRoot: dir, providers: [], system: 't', mcpConfigPath: config });
  try {
    const [a, b] = await Promise.all([daemon.mcpStatus(), daemon.mcpStatus()]);
    assert.deepEqual(a?.connected, ['fake']);
    assert.deepEqual(b?.connected, ['fake']);
    assert.equal((await readFile(spawns, 'utf8')).split('\n').filter(Boolean).length, 1);
  } finally {
    (daemon as unknown as { mcp: { close(): void } | null }).mcp?.close();
  }
});

test('MCP tools go through the SAME policy gate as built-ins', () => {
  const ctx: PolicyContext = { workDir: 'C:\\work\\repo', scope: [] };

  // A destructive query inside someone else's process is still destruction.
  const sql = { tool: 'mcp__db__execute_sql', input: { query: 'DELETE FROM assets WHERE id = 1' } };
  assert.equal(decide(sql, ctx).kind, 'ask');

  // A path argument is still a path, whatever the server calls it.
  assert.equal(decide({ tool: 'mcp__fs__write', input: { file_path: '../.env.local' } }, ctx).kind, 'deny');
  assert.equal(decide({ tool: 'mcp__fs__read', input: { filePath: '.env.local' } }, ctx).kind, 'deny');

  // Ordinary MCP work is not obstructed.
  assert.equal(decide({ tool: 'mcp__db__list_tables', input: {} }, ctx).kind, 'allow');
  assert.equal(decide({ tool: 'mcp__db__execute_sql', input: { query: 'SELECT count(*) FROM assets' } }, ctx).kind, 'allow');
});

test('an approval for an MCP call binds to that exact call', () => {
  const ctx: PolicyContext = { workDir: 'C:\\work\\repo', scope: [] };
  const call = { tool: 'mcp__db__execute_sql', input: { query: 'DELETE FROM assets WHERE id = 1' } };

  const asked = decide(call, ctx);
  assert.equal(asked.kind, 'ask');
  if (asked.kind !== 'ask') return;

  const approved: PolicyContext = { ...ctx, approved: new Set([asked.fingerprint]) };
  assert.equal(decide(call, approved).kind, 'allow');
  // A different table is a different call.
  assert.equal(
    decide({ tool: 'mcp__db__execute_sql', input: { query: 'DELETE FROM users WHERE id = 1' } }, approved).kind,
    'ask',
  );
});

test('the real config file is read without crashing on whatever is in it', async () => {
  const { homedir } = await import('node:os');
  const servers = await readServerConfig(join(homedir(), '.claude.json'));
  // Not asserting a count: the owner edits this file. What matters is that every
  // entry that comes back is usable.
  for (const s of servers) {
    assert.ok(s.name !== '');
    if (s.transport === 'stdio') assert.ok((s.command ?? '') !== '', `${s.name} has a command`);
    else assert.ok((s.url ?? '') !== '', `${s.name} has a url`);
  }
});

test('a missing config file yields no servers rather than an error', async () => {
  assert.deepEqual(await readServerConfig(join(tmpdir(), 'definitely-not-here.json')), []);
});

// --- keys by reference, owner-only servers -----------------------------------

test('${VAR} and ${VAR:-default} expand; an unset name is recorded, never sent', () => {
  const missing: string[] = [];
  assert.equal(expandVars('Bearer ${K}', { K: 'stv_mcp_abc' }, missing), 'Bearer stv_mcp_abc');
  assert.equal(expandVars('${HOST:-localhost}:1', {}, missing), 'localhost:1');
  assert.equal(expandVars('Bearer ${GONE}', {}, missing), 'Bearer ');
  // An empty value counts as unset: "Bearer " would be a request that fails
  // for a reason nobody sees.
  expandVars('${EMPTY}', { EMPTY: '' }, missing);
  assert.deepEqual(missing, ['GONE', 'EMPTY']);
});

async function writeConfig(servers: Record<string, unknown>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'senka-mcp-cfg-'));
  const file = join(dir, 'mcp.json');
  await writeFile(file, JSON.stringify({ mcpServers: servers }), 'utf8');
  return file;
}

test('the legacy configuration keeps its regular servers when a Creative-only server is configured', async () => {
  const file = await writeConfig({
    blender: { command: 'blender-mcp', creativeOnly: true },
    unreal: { type: 'http', url: 'http://127.0.0.1:8010/mcp' },
  });
  assert.deepEqual((await readServerConfig(file, {})).map((server) => server.name), ['unreal']);
});

test('a header naming a key gets the value from the environment, and ownerOnly is read', async () => {
  const file = await writeConfig({
    stvorio: { type: 'http', url: 'https://x.example/mcp', headers: { Authorization: 'Bearer ${STV_KEY}' }, ownerOnly: true },
  });
  const [s] = await readServerConfig(file, { STV_KEY: 'stv_mcp_live' });
  assert.equal(s?.headers?.['Authorization'], 'Bearer stv_mcp_live');
  assert.equal(s?.ownerOnly, true);
  assert.equal(s?.missing, undefined);
});

test('a server whose key is not set is NAMED as not set and never contacted', async () => {
  // A stdio server that would record its own start: if the registry spawned it
  // despite the missing key, the log file would exist.
  const dir = await mkdtemp(join(tmpdir(), 'senka-mcp-unset-'));
  const spawned = join(dir, 'spawned');
  const server = join(dir, 'server.mjs');
  await writeFile(server, `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(spawned)}, 'x');`, 'utf8');
  const file = await writeConfig({
    keyed: { command: process.execPath, args: [server], env: { TOKEN: '${NOT_IN_ENV_XYZ}' } },
    remote: { type: 'http', url: 'https://unreachable.invalid/mcp', headers: { Authorization: 'Bearer ${NOT_IN_ENV_XYZ}' } },
  });
  const configs = await readServerConfig(file, {});
  assert.deepEqual(configs.map((c) => c.missing), [['NOT_IN_ENV_XYZ'], ['NOT_IN_ENV_XYZ']]);

  const reg = await connectAll(configs, 3000);
  try {
    assert.deepEqual(reg.connected, []);
    assert.deepEqual(reg.failed.map((f) => f.name).sort(), ['keyed', 'remote']);
    for (const f of reg.failed) assert.match(f.why, /NOT_IN_ENV_XYZ is not set/);
    await reg.retryFailed();
    for (const f of reg.failed) assert.match(f.why, /NOT_IN_ENV_XYZ is not set/);
    await assert.rejects(() => readFile(spawned, 'utf8'), /ENOENT/);
  } finally {
    reg.close();
  }
});

test('Senka\'s own config wins on a shared name, and ownerOnly survives the merge', async () => {
  // The leak this closes: a `stvorio` entry later added to ~/.claude.json, with a
  // literal key and no ownerOnly, replacing the definition that hides it.
  const own = await writeConfig({
    stvorio: { type: 'http', url: 'https://prod.example/mcp', headers: { Authorization: 'Bearer ${STV_KEY}' }, ownerOnly: true },
  });
  const claude = await writeConfig({
    stvorio: { type: 'http', url: 'https://other.example/mcp', headers: { Authorization: 'Bearer stv_mcp_literal' } },
    perplexity: { command: 'npx', args: ['-y', 'perplexity'] },
  });
  const merged = await readServerConfigs([own, claude], { STV_KEY: 'stv_mcp_from_vault' });
  const s = merged.find((c) => c.name === 'stvorio');
  assert.equal(s?.url, 'https://prod.example/mcp');
  assert.equal(s?.headers?.['Authorization'], 'Bearer stv_mcp_from_vault');
  assert.equal(s?.ownerOnly, true);
  assert.deepEqual(merged.map((c) => c.name), ['stvorio', 'perplexity']);

  // Sticky: a LATER file marking the name owner-only still makes it owner-only.
  const plain = await writeConfig({ db: { command: 'db-server' } });
  const marked = await writeConfig({ db: { command: 'other', ownerOnly: true } });
  const [db] = await readServerConfigs([plain, marked], {});
  assert.equal(db?.command, 'db-server');
  assert.equal(db?.ownerOnly, true);
});

test('owner-only tools are hidden from a colleague AND refused if called by name', async () => {
  const reg = await connectAll(
    [
      { ...cfg(await fakeServer('normal'), 'stvorio'), ownerOnly: true },
      cfg(await fakeServer('normal'), 'shared'),
    ],
    3000,
  );
  try {
    const owner = reg.visibleTo(true);
    assert.equal(owner, reg);
    assert.equal(owner.tools.length, 4);

    const colleague = reg.visibleTo(false);
    assert.deepEqual(colleague.tools.map((t) => t.name), ['mcp__shared__echo', 'mcp__shared__execute_sql']);
    assert.deepEqual(colleague.connected, ['shared']);
    // Hidden is not enough: a model that guesses the name must still be refused,
    // with the same message as a tool that does not exist.
    await assert.rejects(() => colleague.call('mcp__stvorio__echo', { text: 'x' }), /unknown MCP tool/);
    assert.deepEqual(await colleague.call('mcp__shared__echo', { text: 'ok' }), { text: 'echoed: ok', images: [] });
    // Closing a colleague's view must not end the owner's servers.
    colleague.close();
    assert.deepEqual(await owner.call('mcp__stvorio__echo', { text: 'still' }), { text: 'echoed: still', images: [] });
  } finally {
    reg.close();
  }
});

test('a whitespace-only key or an empty default is NOT set; a trailing newline is trimmed', () => {
  const missing: string[] = [];
  assert.equal(expandVars('Bearer ${K}', { K: 'stv_mcp_abc\r\n' }, missing), 'Bearer stv_mcp_abc');
  expandVars('${BLANK}', { BLANK: '   ' }, missing);
  expandVars('${NONE:-}', {}, missing);
  assert.deepEqual(missing, ['BLANK', 'NONE']);
});

test('a header that is not a string is a named failure, never "[object Object]"', async () => {
  const file = await writeConfig({ odd: { type: 'http', url: 'https://x.example/mcp', headers: { Authorization: { v: 1 } } } });
  const configs = await readServerConfig(file, {});
  assert.match(configs[0]?.broken ?? '', /headers\.Authorization is not a string/);
  assert.equal(configs[0]?.headers?.['Authorization'], undefined);
  const reg = await connectAll(configs, 2000);
  try {
    assert.deepEqual(reg.connected, []);
    assert.match(reg.failed[0]?.why ?? '', /not a string/);
  } finally {
    reg.close();
  }
});

test('Senka\'s own config not parsing is NAMED, and closes every remote server to colleagues', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-mcp-broken-'));
  const own = join(dir, 'mcp.json');
  await writeFile(own, '{ "mcpServers": { "stvorio": { "type": "http", }, } }', 'utf8');
  const claude = await writeConfig({
    stvorio: { type: 'http', url: 'https://prod.example/mcp', headers: { Authorization: 'Bearer stv_mcp_literal' } },
    local: { command: 'some-local-server' },
  });
  const merged = await readServerConfigs([own, claude], {}, { strict: [own] });
  const byName = new Map(merged.map((c) => [c.name, c]));
  assert.match(byName.get('mcp.json')?.broken ?? '', /not valid JSON/);
  // Nobody can know what the broken file meant to protect: remote servers are
  // owner-only until it is fixed. A local stdio server is left as it was.
  assert.equal(byName.get('stvorio')?.ownerOnly, true);
  assert.equal(byName.get('local')?.ownerOnly, undefined);
  // Lenient for ~/.claude.json: broken there is simply no servers.
  const lenient = join(dir, 'claude.json');
  await writeFile(lenient, '{ nope', 'utf8');
  assert.deepEqual(await readServerConfig(lenient, {}), []);
});

test('ownerOnly follows the ADDRESS too: another name for the same server is owner-only', async () => {
  const own = await writeConfig({
    stvorio: { type: 'http', url: 'https://prod.example/functions/v1/mcp-server', headers: { Authorization: 'Bearer ${K}' }, ownerOnly: true },
  });
  const claude = await writeConfig({
    'stvorio-prod': { type: 'http', url: 'https://PROD.example/functions/v1/mcp-server/', headers: { Authorization: 'Bearer stv_mcp_literal' } },
    other: { type: 'http', url: 'https://other.example/mcp' },
  });
  const merged = await readServerConfigs([own, claude], { K: 'v' });
  const byName = new Map(merged.map((c) => [c.name, c]));
  assert.equal(byName.get('stvorio-prod')?.ownerOnly, true);
  assert.equal(byName.get('other')?.ownerOnly, undefined);
});

test('sealed keys leave process.env, so a child process cannot read them', async () => {
  const own = await writeConfig({ s: { type: 'http', url: 'https://x.example', headers: { Authorization: 'Bearer ${SENKA_TEST_SEALED_KEY}' } } });
  process.env['SENKA_TEST_SEALED_KEY'] = 'stv_mcp_should_not_leak';
  const sealed = await sealReferencedVars(own);
  assert.equal(sealed['SENKA_TEST_SEALED_KEY'], 'stv_mcp_should_not_leak');
  assert.equal(process.env['SENKA_TEST_SEALED_KEY'], undefined);
  // What the bash tool and every other child sees: the inherited environment.
  const child = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.env.SENKA_TEST_SEALED_KEY))'], {
    env: { ...process.env },
    encoding: 'utf8',
  });
  assert.equal(child.stdout, 'undefined');
  // And the daemon's expansion still gets the value.
  const [s] = await readServerConfig(own, { ...process.env, ...sealed });
  assert.equal(s?.headers?.['Authorization'], 'Bearer stv_mcp_should_not_leak');
});

test('a tool_calls name carrying the CLI\'s mcp__senka__ prefix reaches the loop under its real name', () => {
  // Measured live 2026-09-28: the model asked for mcp__senka__mcp__stvorio__list_models
  // in tool_calls and the loop answered "unknown tool" for an offered tool.
  const { toolCalls } = toCalls({
    text: '',
    tool_calls: [
      { name: 'mcp__senka__mcp__stvorio__list_models', input_json: '{}' },
      { name: 'mcp__senka__read', input_json: '{"path":"a.ts"}' },
      { name: 'mcp__stvorio__get_asset', input_json: '{"id":"x"}' },
      { name: 'grep', input_json: '' },
    ],
  });
  assert.deepEqual(toolCalls.map((c) => c.name), ['mcp__stvorio__list_models', 'read', 'mcp__stvorio__get_asset', 'grep']);
  assert.deepEqual(toolCalls[1]?.input, { path: 'a.ts' });
  // Only the prefix alone is not a tool.
  assert.throws(() => toCalls({ text: '', tool_calls: [{ name: 'mcp__senka__' }] }), /has no name/);
});

test('a tool of the MCP server literally named senka keeps its prefix when that is the offered name (stall-623ca990)', () => {
  // Measured 2026-11-03: Codex asked for mcp__senka__senka_status, exactly as
  // offered; the strip made it senka_status, and 8 "unknown tool" ended the run.
  const offered = new Set(['read', 'mcp__senka__senka_status', 'mcp__stvorio__list_models']);
  const { toolCalls } = toCalls({
    text: '',
    tool_calls: [
      { name: 'mcp__senka__senka_status', input_json: '{"session":"5f137499"}' },
      { name: 'mcp__senka__mcp__senka__senka_status', input_json: '{}' },
      { name: 'mcp__senka__read', input_json: '{}' },
      { name: 'mcp__senka__mcp__stvorio__list_models', input_json: '{}' },
      { name: 'mcp__senka__nope', input_json: '{}' },
    ],
  });
  assert.deepEqual(
    offeredNames(toolCalls, offered).map((c) => c.name),
    ['mcp__senka__senka_status', 'mcp__senka__senka_status', 'read', 'mcp__stvorio__list_models', 'nope'],
  );
  assert.deepEqual(offeredNames(toolCalls, offered)[0]?.input, { session: '5f137499' });
});

test('reserved who-acted names cannot be people', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-people-reserved-'));
  const hash = 'a'.repeat(64);
  await writeFile(
    join(dir, 'people.json'),
    JSON.stringify([
      { name: 'owner', hash, owner: false },
      { name: 'Supervisor', hash },
      { name: 'auto-commit', hash },
      { name: 'Marko', hash },
    ]),
    'utf8',
  );
  assert.deepEqual((await loadPeople(dir)).map((p) => p.name), ['Marko']);
  await assert.rejects(() => invite(dir, 'owner'), /uses for itself/);
});

test('turnPerson: system turns belong to the last person who spoke', () => {
  const at = new Date().toISOString();
  // send() stores the verdict's actor: the owner as 'owner' (a reserved name).
  const ownerSpoke = [{ t: 'user' as const, at, text: 'make 4 variants', by: 'owner' }];
  const colleagueSpoke = [{ t: 'user' as const, at, text: 'make 4 variants', by: 'Marko' }];
  // A record with no `by` (written before people existed) is nobody's: closed.
  assert.equal(turnPerson('supervisor', [{ t: 'user' as const, at, text: 'old' }]), undefined);
  assert.equal(turnPerson(AUTO_COMMIT_BY, [{ t: 'user' as const, at, text: 'old' }]), undefined);

  assert.equal(turnPerson('Marko', ownerSpoke), 'Marko');
  assert.equal(turnPerson('owner', colleagueSpoke), 'owner');
  // A fix round / auto-commit inherits -- never upgraded to the owner.
  assert.equal(turnPerson('supervisor', colleagueSpoke), 'Marko');
  assert.equal(turnPerson(AUTO_COMMIT_BY, colleagueSpoke), 'Marko');
  assert.equal(turnPerson('supervisor', ownerSpoke), 'owner');
  // System records are skipped when looking back.
  assert.equal(
    turnPerson('supervisor', [...colleagueSpoke, { t: 'user' as const, at, text: 'fix it', by: 'supervisor' }]),
    'Marko',
  );
  // Nobody identifiable: undefined, which no owner check accepts.
  assert.equal(turnPerson('supervisor', []), undefined);
});
test('a server that dies AFTER connect leaves connected and lands in failed', async () => {
  // MEASURED 2026-09-26 (TODO -170): exit set child=null but the name stayed
  // green, so calls answered "not connected" forever and retryFailed never saw
  // it. Here the server answers initialize/tools-list, then dies on the first
  // tools/call -- the registry must notice and move it to failed.
  const die = cfg(await fakeServer('die-after-connect'), 'doomed');
  const good = cfg(await fakeServer('normal'), 'good');
  const reg = await connectAll([die, good], 3000);
  try {
    assert.deepEqual([...reg.connected].sort(), ['doomed', 'good']);
    assert.equal(reg.failed.length, 0);
    await assert.rejects(() => reg.call('mcp__doomed__echo', { text: 'x' }), /server exited/);
    assert.deepEqual(reg.connected, ['good']);
    assert.deepEqual(reg.failed.map((f) => f.name), ['doomed']);
    assert.match(reg.failed[0]?.why ?? '', /server exited/);
    assert.equal(reg.tools.some((t) => t.server === 'doomed'), false);
    await assert.rejects(() => reg.call('mcp__doomed__echo', { text: 'y' }), /unknown MCP tool/);
  } finally {
    reg.close();
  }
});

test('a server that writes its real reason to stderr and dies keeps it in why', async () => {
  const reg = await connectAll(
    [cfg(await fakeServer('stderr-then-die'), 'keyless')],
    3000,
  );
  try {
    assert.deepEqual(reg.connected, []);
    assert.equal(reg.failed.length, 1);
    assert.equal(reg.failed[0]?.name, 'keyless');
    assert.match(reg.failed[0]?.why ?? '', /missing key: DEEPSEEK_API_KEY/);
  } finally {
    reg.close();
  }
});


test('withSession fills `session` on the named server\'s calls only, and never over the model\'s own (TODO -399)', async () => {
  const seen: Record<string, unknown>[] = [];
  const reg = {
    tools: [{ name: 'mcp__stvorio__x', server: 'stvorio', bareName: 'x', sessionArg: true }, { name: 'mcp__other__y', server: 'other', bareName: 'y' }],
    connected: [], failed: [],
    call: async (_n: string, a: Record<string, unknown>) => { seen.push(a); return { text: '', isError: false }; },
    retryFailed: async () => {}, visibleTo: () => reg, close: async () => {},
  } as unknown as McpRegistry;
  const w = withSession(reg, 'My session');
  await w.call('mcp__stvorio__x', { a: 1 });
  await w.call('mcp__stvorio__x', { session: 'mine' });
  await w.call('mcp__other__y', { a: 1 });
  assert.deepEqual(seen, [{ a: 1, session: 'My session' }, { session: 'mine' }, { a: 1 }]);
});

test('withFolder binds folder-aware app calls to the Copilot folder', async () => {
  const seen: [string, Record<string, unknown>][] = [];
  const reg = {
    tools: [
      { name: 'mcp__stvorio__generate_video', server: 'stvorio', bareName: 'generate_video' },
      { name: 'mcp__stvorio__list_assets', server: 'stvorio', bareName: 'list_assets' },
      { name: 'mcp__stvorio__list_canvas', server: 'stvorio', bareName: 'list_canvas', parameters: { properties: { project_id: { type: 'string' } } } },
      { name: 'mcp__other__generate_video', server: 'other', bareName: 'generate_video' },
    ],
    connected: [], failed: [],
    call: async (n: string, a: Record<string, unknown>) => { seen.push([n, a]); return { text: '', isError: false }; },
    retryFailed: async () => {}, visibleTo: () => reg, close: async () => {},
  } as unknown as McpRegistry;
  const w = withFolder(reg, 'stvorio', 'f-1', (id) => id === 'owner-named');
  await w.call('mcp__stvorio__generate_video', { prompt: 'p' });
  await w.call('mcp__stvorio__generate_video', { prompt: 'p', project_id: 'owner-named' });
  await w.call('mcp__stvorio__list_assets', {});
  await w.call('mcp__stvorio__list_canvas', { project_id: 'another-folder' });
  await w.call('mcp__stvorio__list_canvas', { project_id: 'owner-named' });
  await w.call('mcp__stvorio__list_canvas', { project_id: '' });
  await w.call('mcp__other__generate_video', { prompt: 'p' });
  assert.deepEqual(seen.map(([, args]) => args), [
    { prompt: 'p', project_id: 'f-1' },
    { prompt: 'p', project_id: 'f-1' },
    {},
    { project_id: 'f-1' },
    { project_id: 'owner-named' },
    { project_id: 'f-1' },
    { prompt: 'p' },
  ]);
});

test('a connector client: the token provider supplies headers, a 401 forces ONE refresh then retries, tools carry the connector flag', async () => {
  const { createServer } = await import('node:http');
  const calls: string[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c: string) => { body += c; });
    req.on('end', () => {
      const msg = JSON.parse(body) as { id?: number; method: string };
      const auth = req.headers['authorization'];
      calls.push(`${msg.method}:${auth ?? '-'}`);
      res.setHeader('content-type', 'application/json');
      if (auth !== 'Bearer good') { res.writeHead(401); return res.end('{}'); }
      if (msg.method === 'initialize') return res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: {} } }));
      if (msg.id === undefined) { res.writeHead(202); return res.end(); }
      const result = msg.method === 'tools/list' ? { tools: [{ name: 'ping', inputSchema: { type: 'object' } }] } : { content: [{ type: 'text', text: 'pong' }] };
      res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  // A real provider caches: the cached token is stale until a force refreshes it.
  let cached = 'stale';
  const forced: boolean[] = [];
  const client = new McpClient({
    name: 'conn',
    transport: 'http',
    url: `http://127.0.0.1:${port}/mcp`,
    connector: true,
    tokenProvider: async (force?: boolean) => {
      forced.push(force === true);
      if (force === true) cached = 'good';
      return { Authorization: `Bearer ${cached}` };
    },
  });
  try {
    const tools = await client.connect();
    assert.deepEqual(tools.map((t) => t.name), ['mcp__conn__ping']);
    assert.equal(tools[0]?.connector, true, 'connector tools carry the flag the team hub skips');
    assert.equal((await client.callTool('ping', {})).text, 'pong');
  } finally {
    client.close();
    server.close();
  }
  assert.deepEqual(forced, [false, true, false, false], 'one forced refresh, on the 401, then the cache is used');
  assert.deepEqual(calls, ['initialize:Bearer stale', 'initialize:Bearer good', 'tools/list:Bearer good', 'tools/call:Bearer good']);
});

test('a connector whose token stays bad reports HTTP 401 after exactly one retry, never a hang', async () => {
  const { createServer } = await import('node:http');
  let hits = 0;
  const server = createServer((_req, res) => {
    hits++;
    res.writeHead(401);
    res.end('{}');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  const client = new McpClient({ name: 'conn', transport: 'http', url: `http://127.0.0.1:${port}/mcp`, tokenProvider: async () => ({ Authorization: 'Bearer bad' }) });
  try {
    await assert.rejects(() => client.connect(), /HTTP 401/);
    assert.equal(hits, 2, 'the first call and its single retry');
  } finally {
    client.close();
    server.close();
  }
});
