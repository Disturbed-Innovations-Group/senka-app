/**
 * One-click connectors (src/connectors.ts), against a fake OAuth token server
 * and a fake vault writer. No real provider, no real vault, no browser: the
 * round trip is the thing under test -- a PKCE authorize URL is built, a
 * callback exchanges the code, the refresh token is stored only by NAME
 * through the vault script, and auth headers refresh on demand. The vault itself
 * is never reached from a test: the owner checks it on the first real Connect.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { hashToken } from './auth.ts';
import { ConnectorHub, argGuardViolation, makePkce, readCatalog, sealNames } from './connectors.ts';
import { Daemon } from './daemon.ts';
import { buildOffer, McpRelay } from './hub-mcp.ts';
import type { McpRegistry, McpTool } from './mcp.ts';
import { McpRoster } from './mcp-roster.ts';

test('PKCE: a 43-char base64url verifier and the S256 of it as the challenge', () => {
  const { verifier, challenge } = makePkce();
  assert.match(verifier, /^[A-Za-z0-9_-]{43}$/);
  assert.match(challenge, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(createHash('sha256').update(verifier).digest('base64url'), challenge);
});

test('argGuardViolation: Notion memory parent and is_skill are refused, ordinary creates pass', () => {
  const guards = {
    'notion-create-pages': {
      reject: [{ when: { parent: 'memory' }, reason: 'no writing into the personal memory' }, { when: { pages: [{ is_skill: true }] }, reason: 'only plain pages' }],
    },
  };
  assert.match(argGuardViolation(guards, 'notion-create-pages', { parent: 'memory' }) ?? '', /memory/);
  assert.match(argGuardViolation(guards, 'notion-create-pages', { pages: [{ is_skill: true, title: 'x' }] }) ?? '', /plain pages/);
  assert.equal(argGuardViolation(guards, 'notion-create-pages', { parent: 'teamspace', pages: [{ title: 'x' }] }), null);
  assert.equal(argGuardViolation(guards, 'notion-fetch', { url: 'x' }), null);
  assert.equal(argGuardViolation(undefined, 'x', {}), null);
});

test('readCatalog: a valid catalog keeps allow/deny and argGuards; a broken or missing one is named', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-conn-read-'));
  const good = join(dir, 'good.json');
  await writeFile(
    good,
    JSON.stringify({
      connectors: [
        { id: 'gmail', auth: 'google', url: 'https://x/mcp', scopes: ['s1', 's2'], allowTools: ['a'], denyTools: ['b'], argGuards: { c: { reject: [{ when: { k: 'v' }, reason: 'r' }] } } },
      ],
      auth: { google: { authorizeUrl: 'https://a', tokenUrl: 'https://t', revokeUrl: 'https://r', refreshTokenName: 'R', clientIdName: 'CID', clientSecretName: 'CS', extraParams: { access_type: 'offline' } } },
    }),
  );
  const r = await readCatalog(good);
  assert.equal(r.ok, true);
  if (r.ok) {
    const c = r.catalog.connectors[0];
    assert.equal(c?.id, 'gmail');
    assert.deepEqual(c?.allowTools, ['a']);
    assert.deepEqual(c?.denyTools, ['b']);
    assert.deepEqual(c?.scopes, ['s1', 's2']);
    assert.equal(c?.argGuards?.c?.reject[0]?.when.k, 'v');
    assert.equal(r.catalog.auth.google?.clientIdName, 'CID');
    assert.equal(r.catalog.auth.google?.extraParams?.access_type, 'offline');
  }
  await writeFile(join(dir, 'bad.json'), '{not json');
  assert.equal((await readCatalog(join(dir, 'bad.json'))).ok, false);
  assert.equal((await readCatalog(join(dir, 'missing.json'))).ok, false);
});

/** A fake OAuth token + revoke endpoint. Records what it saw, answers like Google. */
function fakeOauth(): Promise<{ readonly port: number; readonly seen: string[]; readonly refreshedWith: string[]; readonly close: () => Promise<void> }> {
  return new Promise((resolve) => {
    const seen: string[] = [];
    const refreshedWith: string[] = [];
    const srv = createServer((req, res) => {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (c: string) => (body += c));
      req.on('end', () => {
        const params = new URLSearchParams(body);
        seen.push(`${req.url} ${params.get('grant_type') ?? ''} ${params.get('code') ?? ''}`);
        res.setHeader('content-type', 'application/json');
        if (req.url === '/revoke') {
          res.end('{}');
          return;
        }
        if (params.get('grant_type') === 'authorization_code') {
          const id = Buffer.from(JSON.stringify({ email: 'me@example.com' })).toString('base64url');
          res.end(JSON.stringify({ access_token: 'access-first', refresh_token: 'refresh-token-secret-123', expires_in: 3600, id_token: `h.${id}.s` }));
          return;
        }
        if (params.get('grant_type') === 'refresh_token') {
          refreshedWith.push(params.get('refresh_token') ?? '');
          res.end(JSON.stringify({ access_token: 'access-refreshed', expires_in: 3600 }));
          return;
        }
        res.statusCode = 400;
        res.end(JSON.stringify({ error: 'unknown grant' }));
      });
    });
    srv.listen(0, '127.0.0.1', () => {
      const a = srv.address();
      resolve({ port: typeof a === 'object' && a !== null ? a.port : 0, seen, refreshedWith, close: () => new Promise((r) => srv.close(() => r())) });
    });
  });
}

test('connect -> callback -> authHeaders -> disconnect, with the token stored only by name and never logged', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-conn-hub-'));
  const oauth = await fakeOauth();
  try {
    const catalogPath = join(dir, 'connectors.json');
    await writeFile(
      catalogPath,
      JSON.stringify({
        connectors: [
          { id: 'gmail', auth: 'google', url: 'https://gmailmcp.googleapis.com/mcp/v1self', scopes: ['gmail.readonly'], allowTools: ['search_threads'] },
          { id: 'drive', auth: 'google', url: 'https://drivemcp.googleapis.com/mcp/v1self', scopes: ['drive.readonly'], allowTools: ['search_files'] },
        ],
        auth: {
          google: {
            authorizeUrl: `http://127.0.0.1:${oauth.port}/auth`,
            tokenUrl: `http://127.0.0.1:${oauth.port}/token`,
            revokeUrl: `http://127.0.0.1:${oauth.port}/revoke`,
            clientIdName: 'TEST_CLIENT_ID',
            clientSecretName: 'TEST_CLIENT_SECRET',
            refreshTokenName: 'TEST_REFRESH_TOKEN',
            extraParams: { access_type: 'offline', prompt: 'consent' },
          },
        },
      }),
    );
    const stored: [string, string, string | undefined][] = [];
    const logs: string[] = [];
    const hub = new ConnectorHub({
      catalogPath,
      statePath: join(dir, 'state.json'),
      vaultScript: join(dir, 'unused.ps1'),
      env: () => ({ TEST_CLIENT_ID: 'the-client', TEST_CLIENT_SECRET: 'the-secret' }),
      log: (l) => logs.push(l),
      runVault: async (action, name, value) => {
        stored.push([action, name, value]);
        return action === 'store' ? `stored ${name} len ${value?.length ?? 0}` : `removed ${name}`;
      },
    });

    const c = await hub.connect('gmail');
    assert.equal(c.ok, true);
    if (!c.ok) return;
    const u = new URL(c.url);
    assert.equal(u.origin, `http://127.0.0.1:${oauth.port}`);
    assert.equal(u.searchParams.get('client_id'), 'the-client');
    const redirect = u.searchParams.get('redirect_uri') ?? '';
    assert.match(redirect, /^http:\/\/127\.0\.0\.1:\d+\/callback$/);
    assert.equal(u.searchParams.get('response_type'), 'code');
    assert.equal(u.searchParams.get('code_challenge_method'), 'S256');
    assert.ok((u.searchParams.get('code_challenge') ?? '').length >= 43);
    // The whole Google group's scopes, not just Gmail's.
    assert.equal(u.searchParams.get('scope'), 'gmail.readonly drive.readonly');
    assert.equal(u.searchParams.get('access_type'), 'offline');

    // An unknown state is refused and stores nothing.
    assert.equal((await hub.callback('nope', 'c', '')).ok, false);
    assert.equal(stored.length, 0);

    assert.equal((await fetch(`${redirect}?state=nope&code=c`)).status, 404);
    // A request line that is not a URL is answered, not thrown.
    const broken = await new Promise<number>((resolve, reject) => {
      request({ host: '127.0.0.1', port: Number(new URL(redirect).port), path: '//[' }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      }).on('error', reject).end();
    });
    assert.equal(broken, 404);
    // The provider's redirect, over the hub's own loopback listener.
    const link = `${redirect}?state=${u.searchParams.get('state')}&code=the-code`;
    const back = await fetch(link);
    assert.equal(back.status, 200);
    assert.doesNotMatch(await back.text(), /token-secret|access-first/);
    assert.equal((await hub.list()).cards[0]?.account, 'me@example.com');
    // One use: the listener is gone.
    await assert.rejects(fetch(link));
    assert.deepEqual(stored.map(([a, n]) => [a, n]), [['store', 'TEST_REFRESH_TOKEN']]);
    assert.equal(stored[0]?.[2], 'refresh-token-secret-123');

    // The same Google approval enables the second card without a browser.
    const d = await hub.connect('drive');
    assert.deepEqual(d, { ok: true, url: '', alreadyConnected: true });

    const entries = await hub.activeEntries();
    assert.deepEqual([...entries.keys()].sort(), ['drive', 'gmail']);
    assert.deepEqual(await entries.get('gmail')?.authHeaders(), { Authorization: 'Bearer access-first' });
    assert.deepEqual(await entries.get('gmail')?.authHeaders(true), { Authorization: 'Bearer access-refreshed' });
    assert.deepEqual(oauth.refreshedWith, ['refresh-token-secret-123']);

    // Turning one card off keeps the shared token; the last card revokes and removes it.
    assert.equal((await hub.disconnect('gmail')).ok, true);
    assert.equal(stored.length, 1, 'the token is still shared with Drive, so it is not removed yet');
    assert.deepEqual([...(await hub.activeEntries()).keys()], ['drive']);
    assert.equal((await hub.disconnect('drive')).ok, true);
    assert.deepEqual(stored.map(([a]) => a), ['store', 'remove']);
    assert.equal((await hub.activeEntries()).size, 0);
    assert.ok(oauth.seen.some((s) => s.startsWith('/revoke')));

    // No token value ever appears in a log line.
    for (const l of logs) assert.doesNotMatch(l, /refresh-token-secret-123|access-first|access-refreshed|the-secret/);
  } finally {
    await oauth.close();
  }
});

test('sealNames takes the connector secrets out of the environment, also names a broken catalog would miss', () => {
  const env: Record<string, string | undefined> = { A_TOKEN: 'one', GOOGLE_SENKA_REFRESH_TOKEN: 'two', NOTION_MCP_CLIENT_ID: 'three', PATH: 'p' };
  assert.deepEqual(sealNames(['A_TOKEN', 'ABSENT'], env), { A_TOKEN: 'one', GOOGLE_SENKA_REFRESH_TOKEN: 'two', NOTION_MCP_CLIENT_ID: 'three' });
  assert.deepEqual(env, { PATH: 'p' });
});

test('Notion: registers a public client, sends resource, saves every rotated token, one refresh at a time, invalid_grant asks to reconnect', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-conn-notion-'));
  const bodies: URLSearchParams[] = [];
  let registered: { redirect_uris: string[]; token_endpoint_auth_method: string } | undefined;
  let n = 0;
  let dead = false;
  const srv = createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c));
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (req.url === '/register') {
        registered = JSON.parse(body) as typeof registered;
        return res.end(JSON.stringify({ client_id: 'registered-client' }));
      }
      bodies.push(new URLSearchParams(body));
      if (dead) {
        res.statusCode = 400;
        return res.end(JSON.stringify({ error: 'invalid_grant' }));
      }
      n++;
      res.end(JSON.stringify({ access_token: `access-${n}`, refresh_token: `refresh-${n}`, expires_in: 28800 }));
    });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
  try {
    const catalogPath = join(dir, 'connectors.json');
    await writeFile(
      catalogPath,
      JSON.stringify({
        connectors: [{ id: 'notion', auth: 'notion', url: `${base}/mcp`, scopes: [], allowTools: ['notion-fetch'] }],
        auth: { notion: { authorizeUrl: `${base}/authorize`, tokenUrl: `${base}/token`, registrationUrl: `${base}/register`, resource: `${base}/mcp`, clientIdName: 'CID', refreshTokenName: 'RT' } },
      }),
    );
    const stored: string[] = [];
    let changes = 0;
    const hub = new ConnectorHub({
      catalogPath,
      statePath: join(dir, 'state.json'),
      vaultScript: 'unused',
      env: () => ({}),
      log: () => {},
      onChange: () => changes++,
      runVault: async (action, name, value) => {
        stored.push(`${action} ${name} ${value ?? ''}`.trim());
        return action === 'store' ? `stored ${name} len ${value?.length}` : `removed ${name}`;
      },
    });
    const c = await hub.connect('notion');
    assert.ok(c.ok);
    const u = new URL(c.url);
    assert.equal(u.searchParams.get('client_id'), 'registered-client');
    assert.equal(u.searchParams.get('resource'), `${base}/mcp`);
    assert.equal(u.searchParams.has('scope'), false);
    assert.deepEqual(registered?.redirect_uris, [u.searchParams.get('redirect_uri')]);
    assert.equal(registered?.token_endpoint_auth_method, 'none');
    assert.ok((await hub.callback(u.searchParams.get('state') ?? '', 'code', '')).ok);
    assert.equal(bodies[0]?.has('client_secret'), false);
    assert.deepEqual(stored, ['store CID registered-client', 'store RT refresh-1']);
    assert.equal(changes, 1);

    const entry = (await hub.activeEntries()).get('notion');
    assert.ok(entry);
    // Two forced refreshes at once use the old token ONCE.
    await Promise.all([entry.authHeaders(true), entry.authHeaders(true)]);
    assert.equal(bodies.length, 2);
    assert.equal(bodies[1]?.get('refresh_token'), 'refresh-1');
    assert.equal(bodies[1]?.get('resource'), `${base}/mcp`);
    assert.equal(stored.at(-1), 'store RT refresh-2');
    await entry.authHeaders(true);
    assert.equal(bodies[2]?.get('refresh_token'), 'refresh-2', 'the rotated token is the one used next');

    // Disconnect asked while a refresh runs: it waits its turn and wins.
    const before = bodies.length;
    const inFlight = entry.authHeaders(true);
    while (bodies.length === before) await new Promise((r) => setTimeout(r, 2));
    const off = hub.disconnect('notion');
    await inFlight;
    assert.ok((await off).ok);
    assert.equal(stored.at(-1), 'remove RT');
    const second = await hub.connect('notion');
    assert.ok(second.ok);
    assert.ok((await hub.callback(new URL(second.url).searchParams.get('state') ?? '', 'code', '')).ok);

    dead = true;
    await assert.rejects(entry.authHeaders(true), /Reconnect/);
    assert.equal((await hub.list()).cards[0]?.expired, true);
    dead = false;
    const again = await hub.connect('notion');
    assert.ok(again.ok && !again.alreadyConnected, 'an expired login opens the browser again');
    assert.ok((await hub.disconnect('notion')).ok);
    assert.equal(stored.at(-1), 'remove RT');
    await assert.rejects(entry.authHeaders(), /disconnected/, 'a turn already running cannot use it');
  } finally {
    await new Promise((r) => srv.close(r));
  }
});

test('a corrupt state file is said, never read as "nothing connected" and overwritten', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-conn-corrupt-'));
  const statePath = join(dir, 'state.json');
  await writeFile(statePath, '{half');
  const hub = new ConnectorHub({ catalogPath: join(process.cwd(), 'config', 'connectors.json'), statePath, vaultScript: 'unused', env: () => ({}), log: () => {} });
  await assert.rejects(hub.list(), /not valid JSON/);
  await assert.rejects(hub.connect('gmail'), /not valid JSON/);
  assert.equal((await hub.activeEntries()).size, 0);
  assert.equal(await readFile(statePath, 'utf8'), '{half');
});

test('a login that did not reach this run is said on the card, never shown as plainly connected', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-conn-lost-'));
  const statePath = join(dir, 'state.json');
  await writeFile(statePath, JSON.stringify({ accounts: { google: { account: '', connectedAt: '2026-01-01T00:00:00Z' } }, disabled: [] }));
  const cards = async (env: Record<string, string>) =>
    (await new ConnectorHub({ catalogPath: join(process.cwd(), 'config', 'connectors.json'), statePath, vaultScript: 'unused', env: () => env, log: () => {} }).list()).cards;
  assert.match((await cards({}))[0]?.warning ?? '', /did not reach Senka/);
  assert.equal((await cards({ GOOGLE_SENKA_REFRESH_TOKEN: 'x' }))[0]?.warning, '');
});

/** Tools each app must never offer; the fake server below offers them anyway. */
const FORBIDDEN: Record<string, string[]> = {
  gmail: ['send_message', 'reply', 'forward', 'trash_thread', 'mark_thread_spam', 'create_filter', 'label_thread', 'create_label'],
  drive: ['update_file', 'upload_file_revision', 'trash_file', 'copy_file', 'request_access'],
  calendar: ['create_event', 'update_event', 'delete_event', 'respond_to_event'],
  notion: [
    'notion-update-page', 'notion-delete-pages', 'notion-move-pages', 'notion-duplicate-page', 'notion-update-data-source',
    'notion-create-database', 'notion-create-comment', 'notion-restore-version', 'notion-memory-search', 'notion-ai-search',
  ],
};

test('the shipped catalog: only the allowlist is visible and callable, Notion arguments are guarded, a team member gets nothing', async () => {
  const shipped = await readCatalog(join(process.cwd(), 'config', 'connectors.json'));
  assert.ok(shipped.ok);
  const { connectors, auth } = shipped.catalog;
  assert.deepEqual(connectors.map((c) => c.id), ['gmail', 'drive', 'calendar', 'notion']);
  assert.ok(connectors.find((c) => c.id === 'calendar')?.scopes.every((x) => x.endsWith('.readonly')));
  assert.equal(connectors.find((c) => c.id === 'notion')?.allowTools.length, 14);
  assert.equal(auth['notion']?.tokenUrl, 'https://mcp.notion.com/token');

  const called: string[] = [];
  const srv = createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c));
    req.on('end', () => {
      const m = JSON.parse(body) as { id?: number; method: string; params?: { name?: string } };
      const app = (req.url ?? '').slice(1);
      res.setHeader('content-type', 'application/json');
      if (m.id === undefined) {
        res.statusCode = 202;
        return res.end();
      }
      const names = [...(connectors.find((c) => c.id === app)?.allowTools ?? []), ...(FORBIDDEN[app] ?? [])];
      if (m.method === 'tools/call') called.push(`${app} ${m.params?.name}`);
      const result =
        m.method === 'initialize' ? { protocolVersion: '2024-11-05', capabilities: {} }
        : m.method === 'tools/list' ? { tools: names.map((name) => ({ name, inputSchema: { type: 'object' } })) }
        : { content: [{ type: 'text', text: 'ok' }] };
      res.end(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }));
    });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
  const home = await mkdtemp(join(tmpdir(), 'senka-conn-home-'));
  const catalogPath = join(home, 'connectors.json');
  await writeFile(catalogPath, JSON.stringify({ connectors: connectors.map((c) => ({ ...c, url: `${base}/${c.id}` })), auth }));
  await writeFile(join(home, 'mcp.json'), '{"mcpServers":{}}');
  let active = new Map(connectors.map((c) => [c.id, { authHeaders: async () => ({ Authorization: 'Bearer test' }) }]));
  const roster = new McpRoster({ home, ownConfigPath: join(home, 'mcp.json'), env: () => ({}), log: () => {}, connectorsPath: catalogPath, connectorEntries: async () => active });
  try {
    const reg = await roster.registryFor(undefined, { waitMs: 20_000 });
    assert.deepEqual(
      reg.tools.map((x) => x.name).sort(),
      connectors.flatMap((c) => c.allowTools.map((a) => `mcp__${c.id}__${a}`)).sort(),
    );
    for (const [app, names] of Object.entries(FORBIDDEN)) {
      for (const name of names) await assert.rejects(reg.call(`mcp__${app}__${name}`, {}), /unknown MCP tool/);
    }
    const create = 'mcp__notion__notion-create-pages';
    assert.match(reg.tools.find((x) => x.name === create)?.description ?? '', /^Senka rule: .*private draft/);
    for (const args of [{ parent: 'memory' }, { pages: [{ parent: 'memory' }] }, { is_skill: true }, { pages: [{ is_skill: true }] }]) {
      await assert.rejects(reg.call(create, args), /not allowed/);
    }
    assert.deepEqual(called, [], 'nothing refused ever reached the server');
    await reg.call(create, { creation_mode: 'draft', pages: [{ properties: { title: 'x' } }] });
    await reg.call(create, { parent: { page_id: 'abc' }, pages: [{ properties: { title: 'y' } }] });
    assert.equal(called.length, 2);

    const member = reg.visibleTo(false);
    assert.deepEqual(member.tools, []);
    for (const c of connectors) await assert.rejects(member.call(`mcp__${c.id}__${c.allowTools[0]}`, {}), /unknown MCP tool/);
    // Even a tick on every app's name offers the team nothing.
    assert.deepEqual(buildOffer(reg, new Set(connectors.map((c) => c.id))), []);

    // Disconnect: after the roster reads its list again, the tools are gone.
    active = new Map();
    await roster.rediscover();
    assert.deepEqual((await roster.registryFor(undefined)).tools, []);
  } finally {
    await roster.close();
    srv.closeAllConnections();
    await new Promise((r) => srv.close(r));
  }
});

test('/api/connectors: the owner reads the cards, a team member is refused on every route', async () => {
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-conn-daemon-'));
  await writeFile(join(stateRoot, 'people.json'), JSON.stringify([{ name: 'ana', hash: hashToken('ana-token') }]));
  const hub = new ConnectorHub({ catalogPath: join(process.cwd(), 'config', 'connectors.json'), statePath: join(stateRoot, 'connectors.json'), vaultScript: 'unused', env: () => ({}), log: () => {} });
  const daemon = new Daemon({ port: 0, stateRoot, providers: [], system: 't', connectors: hub });
  const { port, close } = await daemon.start();
  // A Host that is not local is not trusted as the owner: the token decides who asks.
  const asMember = (method: string, path: string): Promise<number> =>
    new Promise((resolve, reject) => {
      request({ host: '127.0.0.1', port, method, path, headers: { host: 'senka.example', authorization: 'Bearer ana-token' } }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      }).on('error', reject).end();
    });
  try {
    const mine = await fetch(`http://127.0.0.1:${port}/api/connectors`);
    assert.equal(mine.status, 200);
    assert.equal(((await mine.json()) as { cards: unknown[] }).cards.length, 4);
    assert.equal(await asMember('GET', '/api/connectors'), 403);
    for (const id of ['gmail', 'drive', 'calendar', 'notion']) {
      assert.equal(await asMember('POST', `/api/connectors/${id}/connect`), 403);
      assert.equal(await asMember('POST', `/api/connectors/${id}/disconnect`), 403);
    }
  } finally {
    await close();
  }
});

test('a worker calling a connector tool straight through the relay gets 403: a tick cannot share it', async () => {
  // The owner's registry holds a connector tool (owner-only by construction).
  const connector: McpTool = { name: 'mcp__gmail__search_threads', bareName: 'search_threads', server: 'gmail', description: 'find mail', parameters: {}, connector: true };
  const reg: McpRegistry = {
    tools: [connector],
    connected: ['gmail'],
    failed: [],
    call: async (name) => ({ text: `ran ${name}`, images: [] }),
    retryFailed: () => Promise.resolve(),
    visibleTo: () => reg,
    close: () => Promise.resolve(),
  };
  // A tick on the app's name does not put the connector tool in the offer ...
  const offer = buildOffer(reg, new Set(['gmail']));
  assert.deepEqual(offer, []);
  // ... so a member who guesses the tool name is refused by the relay, not just left off a list.
  const relay = new McpRelay({ now: () => 0 });
  relay.setOffer(offer);
  const r = await relay.call('member', 'gmail', 'search_threads', {});
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.status, 403);
});
