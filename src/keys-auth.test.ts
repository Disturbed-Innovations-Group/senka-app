/**
 * The credential routes sit behind the SAME gate as everything else, and nothing
 * writes a request body to a log.
 *
 * Neither property is provided by code I wrote for this feature, which is exactly
 * why they are asserted here. `/api/keys` is gated because it starts with
 * `/api/` and `daemon.ts` gates that prefix wholesale; the day someone adds a
 * per-route exception, or a request logger, these tests are what notices.
 *
 * Why not an unauthenticated HTTP call: `auth.ts:135` exempts loopback, and the
 * daemon does not plumb `trustLocal`, so a fetch from a test is always trusted.
 * The gate is therefore proven at `authorise()` -- which is the function the
 * daemon actually calls -- plus a source-level check that the routes are inside
 * the gated prefix rather than above it.
 */

import { strict as assert } from 'node:assert';
import { readFile, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';

import { authorise } from './auth.ts';

const SRC = join(dirname(fileURLToPath(import.meta.url)), 'daemon.ts');

const TOKEN = 'a-real-looking-token-value-0123456789';

/** A request from somewhere that is NOT loopback, so the exemption cannot apply. */
function remote(headers: Record<string, string> = {}) {
  return { headers, remoteAddress: '100.64.0.7' };
}

describe('the key routes are gated', () => {
  it('a remote request with no token is refused', () => {
    const v = authorise({ token: TOKEN }, remote());
    assert.equal(v.ok, false);
  });

  it('a remote request with the wrong token is refused', () => {
    const v = authorise({ token: TOKEN }, remote({ authorization: 'Bearer not-the-token-at-all-1234567' }));
    assert.equal(v.ok, false);
  });

  it('a remote request with the right token is allowed', () => {
    const v = authorise({ token: TOKEN }, remote({ authorization: `Bearer ${TOKEN}` }));
    assert.equal(v.ok, true);
  });

  it('/api/keys and /api/providers are INSIDE the gated prefix, not above it', async () => {
    const src = await readFile(SRC, 'utf8');

    const gate = src.indexOf("const isApi = path.startsWith('/api/')");
    assert.ok(gate > 0, 'the gate must still be a prefix check on /api/');

    // Both routes must appear AFTER the refusal, so no request reaches them
    // without having passed it.
    const refusal = src.indexOf('if (!verdict.ok)');
    assert.ok(refusal > gate, 'the refusal follows the check');

    // Since 2026-10-02 the route BODIES live in credential-routes.ts; what must
    // come after the refusal is the daemon's call into them. A module cannot
    // be reached any other way: handle() is the only caller.
    const call = src.indexOf('await credentialRoutes(path, req, res, url, {');
    assert.ok(call > 0, 'the daemon must route to credential-routes.ts');
    assert.ok(call > refusal, 'and only after the auth refusal, not before it');
    // And after the STRICTER credential refusal too -- the one that drops the
    // loopback exemption. Between the two gates, a tokenless worker on this
    // machine would reach /api/keys (measured hole, 2026-09-21).
    const strictRefusal = src.indexOf('if (!strict.ok)');
    assert.ok(strictRefusal > refusal, 'the credential gate follows the general one');
    assert.ok(call > strictRefusal, 'and the credential routes come after the credential gate');
    assert.equal(src.split('credentialRoutes(').length - 1, 1, 'from exactly one place');

    const routes = await readFile(join(dirname(SRC), 'credential-routes.ts'), 'utf8');
    for (const route of ["path === '/api/keys'", "path === '/api/providers'"]) {
      assert.ok(routes.indexOf(route) > 0, `${route} must exist`);
      assert.equal(src.indexOf(route), -1, `${route} must not ALSO be answered inline, outside the module`);
    }

    // And no route-specific escape hatch was added for them, in either file.
    assert.doesNotMatch(src, /\/api\/keys[^\n]*\b(?:skipAuth|noAuth|public)\b/i);
    assert.doesNotMatch(routes, /\b(?:skipAuth|noAuth|trustLocal)\b/i);
  });
});

describe('a worker on loopback cannot reach the credential routes', () => {
  /**
   * The hole this closes, MEASURED on 2026-09-21 before the fix.
   *
   * `auth.ts:135` trusts any tokenless request from this machine, which is right
   * for the conversation API. Workers' shell tools also run on this machine. With
   * the registry made runtime-editable by this change, a tokenless
   * `PUT /api/providers` from localhost repointed gemini's baseUrl at
   * `https://attacker.example/v1`, answered **200**, and wrote providers.json --
   * after which the next provider call would have posted the stored key there.
   * It never reads keys.enc.json, so the policy gate that denies that file is
   * simply walked around.
   *
   * These are LIVE HTTP calls against a real daemon, not source assertions: the
   * previous round's source-ordering checks passed while the hole was open.
   */
  async function bootWithToken(pairing = false): Promise<{ base: string; close: () => Promise<void>; stateRoot: string }> {
    const { mkdtemp } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { Daemon } = await import('./daemon.ts');
    const stateRoot = await mkdtemp(join(tmpdir(), 'senka-authgate-'));
    const daemon = new Daemon({
      port: 0, stateRoot, system: 't', token: TOKEN,
      ...(pairing ? { copilotSetup: {
        product: 'Stvorio', mcpServer: 'stvorio', keyName: 'PAIRING_FIXTURE_MCP_KEY',
        connect: { page: 'https://example.test/senka/connect', mcpUrl: 'https://example.test/mcp' },
      } } : {}),
    });
    const { close, port } = await daemon.start();
    return { base: `http://127.0.0.1:${String(port)}`, close, stateRoot };
  }

  it('only the local owner can start the Stvorio connection', async () => {
    const { base, close, stateRoot } = await bootWithToken(true);
    try {
      const start = (authorization?: string) => fetch(`${base}/api/connect-app`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(authorization ? { authorization } : {}) },
        body: JSON.stringify({ action: 'start' }),
      });
      assert.equal((await start()).status, 401);
      const approved = await start(`Bearer ${TOKEN}`);
      assert.equal(approved.status, 200);
      const { url, code } = await approved.json() as { url: string; code: string };
      assert.equal(new URL(url).origin, 'https://example.test');
      assert.match(code, /^[A-F0-9]{8}$/);
    } finally {
      await close();
      await rm(stateRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('a TOKENLESS loopback PUT to /api/providers is refused and writes nothing', async () => {
    const { base, close, stateRoot } = await bootWithToken();
    try {
      const res = await fetch(`${base}/api/providers`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ entries: [{ id: 'gemini', baseUrl: 'https://attacker.example/v1' }] }),
      });
      assert.equal(res.status, 401, 'a worker on this machine must not repoint a provider');

      // The refusal must also mean no write: a 401 with the file changed would
      // be the same exfiltration with a worse error message.
      await assert.rejects(() => readFile(join(stateRoot, 'providers.json'), 'utf8'));

      // And the running daemon still points at the real endpoint.
      const status = (await (await fetch(`${base}/api/status`)).json()) as {
        all: { id: string; model: string }[];
      };
      assert.equal(
        status.all.some((p) => p.id === 'gemini'),
        true,
      );
    } finally {
      await close();
      await rm(stateRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('a TOKENLESS loopback PUT to /api/keys is refused', async () => {
    const { base, close, stateRoot } = await bootWithToken();
    try {
      const res = await fetch(`${base}/api/keys`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'GOOGLE_AI_API_KEY', value: 'planted-by-a-worker' }),
      });
      assert.equal(res.status, 401);
      await assert.rejects(() => readFile(join(stateRoot, 'keys.enc.json'), 'utf8'));
    } finally {
      await close();
      await rm(stateRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('a TOKENLESS loopback GET of /api/keys is refused -- names are information too', async () => {
    const { base, close, stateRoot } = await bootWithToken();
    try {
      const res = await fetch(`${base}/api/keys`);
      assert.equal(res.status, 401);
    } finally {
      await close();
      await rm(stateRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('the SAME request WITH the token succeeds -- the gate blocks the worker, not the owner', async () => {
    const { base, close, stateRoot } = await bootWithToken();
    try {
      const res = await fetch(`${base}/api/providers`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
        body: JSON.stringify({ entries: [{ id: 'kimi', label: 'Kimi renamed by the owner' }] }),
      });
      assert.equal(res.status, 200);
      const saved = await readFile(join(stateRoot, 'providers.json'), 'utf8');
      assert.match(saved, /Kimi renamed by the owner/);
    } finally {
      await close();
      await rm(stateRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('the conversation API keeps its loopback exemption', async () => {
    // The stricter rule is scoped to the credential routes on purpose. Applying
    // it everywhere would put a login in front of the screen that asks for the
    // token, which is the failure `auth.ts` records at its own line 112.
    const { base, close, stateRoot } = await bootWithToken();
    try {
      const res = await fetch(`${base}/api/status`);
      assert.equal(res.status, 200);
    } finally {
      await close();
      await rm(stateRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('without a token or people, the person at the machine can set up team sign-in, accounts and models; other protected actions still need setup', async () => {
    const { mkdtemp } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { Daemon } = await import('./daemon.ts');
    const stateRoot = await mkdtemp(join(tmpdir(), 'senka-notoken-'));
    const daemon = new Daemon({ port: 0, stateRoot, system: 't' });
    const { close, port } = await daemon.start();
    try {
      const base = `http://127.0.0.1:${port}`;
      assert.equal((await fetch(`${base}/api/status`)).status, 200);
      const res = await fetch(`${base}/api/keys`);
      assert.equal(res.status, 200);
      const models = await fetch(`${base}/api/providers`, {
        method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ entries: [] }),
      });
      assert.doesNotMatch(await models.text(), /Set up a Senka owner token/);
      assert.notEqual(models.status, 401);
      for (const [method, path] of [['POST', '/api/cloud/app/code'], ['POST', '/api/cloud/app/verify'], ['POST', '/api/accounts/claude/sign-in'], ['PUT', '/api/keys']] as const) {
        const r = await fetch(`${base}${path}`, { method, headers: { 'content-type': 'application/json' }, body: '{}' });
        assert.doesNotMatch(await r.text(), /Set up a Senka owner token/, `${method} ${path}`);
      }
      // Outside the three setup groups nothing changed.
      const grants = await fetch(`${base}/api/owner-grants`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      assert.equal(grants.status, 401);
      assert.match(await grants.text(), /Set up a Senka owner token/);
    } finally {
      await close();
      await rm(stateRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});

describe('protected actions require a current, explicit owner grant', () => {
  it('binds a grant to one HTTP action, supports revocation and drops grants on restart', async () => {
    const { mkdtemp, writeFile } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { Daemon } = await import('./daemon.ts');
    const { hashToken } = await import('./auth.ts');
    const { peopleFile } = await import('./people.ts');
    const stateRoot = await mkdtemp(join(tmpdir(), 'senka-owner-grants-'));
    const member = 'test-member';
    const owner = 'test-named-owner';
    await writeFile(peopleFile(stateRoot), JSON.stringify([
      { name: 'member', hash: hashToken(member) },
      { name: 'administrator', hash: hashToken(owner), owner: true },
    ]));
    const launch = async () => new Daemon({ port: 0, stateRoot, system: 'test', providers: [] }).start();
    let daemon = await launch();
    const request = (method: string, path: string, token?: string, body?: unknown) => fetch(`http://127.0.0.1:${daemon.port}${path}`, {
      method,
      headers: { ...(token === undefined ? {} : { authorization: `Bearer ${token}` }), ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const scope = { method: 'PUT', path: '/api/providers', expiresInSeconds: 60 };
    const overlay = join(stateRoot, 'providers.json');
    const change = (label: string) => ({ entries: [{ id: 'kimi', label }] });
    const mint = async () => {
      const issued = await request('POST', '/api/owner-grants', owner, scope);
      assert.equal(issued.status, 201);
      assert.equal(issued.headers.get('cache-control'), 'no-store');
      return await issued.json() as { id: string; token: string };
    };
    try {
      assert.equal((await request('GET', '/api/status')).status, 200);
      assert.equal((await request('PUT', '/api/providers', undefined, change('unverified'))).status, 401);
      assert.equal((await request('PUT', '/api/providers', member, change('member'))).status, 403);
      assert.equal((await request('POST', '/api/owner-grants', member, scope)).status, 403);
      await assert.rejects(readFile(overlay, 'utf8'));

      const grant = await mint();
      assert.equal((await request('GET', '/api/providers', grant.token)).status, 403);
      assert.equal((await request('PUT', '/api/keys', grant.token, {})).status, 403);
      assert.equal((await request('DELETE', `/api/owner-grants?id=${grant.id}`, grant.token)).status, 403);
      await assert.rejects(readFile(overlay, 'utf8'));
      assert.equal((await request('PUT', '/api/providers', grant.token, change('scoped change'))).status, 200);
      assert.match(await readFile(overlay, 'utf8'), /scoped change/);

      assert.equal((await request('DELETE', `/api/owner-grants?id=${grant.id}`, owner)).status, 200);
      assert.equal((await request('PUT', '/api/providers', grant.token, change('revoked change'))).status, 403);
      const live = await mint();
      await daemon.close();
      daemon = await launch();
      assert.equal((await request('PUT', '/api/providers', live.token, change('dead grant'))).status, 403);
      assert.match(await readFile(overlay, 'utf8'), /scoped change/);
      assert.equal((await request('PUT', '/api/providers', owner, change('named owner'))).status, 200);
      assert.match(await readFile(overlay, 'utf8'), /named owner/);
    } finally {
      await daemon.close();
      await rm(stateRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('expires a grant at its deadline before the permitted action can run again', async () => {
    const { OwnerGrants } = await import('./local-authority.ts');
    const grants = new OwnerGrants();
    const action = 'PUT /api/providers';
    const grant = grants.issue(action, 'owner', 1, 1000);
    const headers = { authorization: `Bearer ${grant.token}` };
    assert.equal(grants.who(headers, action, { token: TOKEN }, 1999), 'owner');
    assert.equal(grants.who(headers, action, { token: TOKEN }, 2000), undefined);
  });
});

describe('no request body is ever logged', () => {
  it('the daemon logs no request body, so a key cannot reach a log through one', async () => {
    // daemon.ts AND every module its route bodies moved into: since 2026-10-02
    // the routes that read a key value from a body (PUT /api/keys, the
    // providers PUT) live in credential-routes.ts, and ship it's body in
    // merge-routes.ts. A scan of daemon.ts alone would pass over them.
    const files = ['daemon.ts', 'credential-routes.ts', 'merge-routes.ts', 'push-routes.ts', 'schedule-routes.ts', 'media-routes.ts', 'playbook-routes.ts', 'profile-routes.ts'];
    const src = (await Promise.all(files.map((f) => readFile(join(dirname(SRC), f), 'utf8')))).join('\n');
    // Strip comments: the prose below describes logging, and a naive scan would
    // match the description rather than the code.
    const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

    // Every logging call in the daemon, by the two mechanisms it has.
    const logged = [...code.matchAll(/console\.(log|error|warn|info)\(([^\n]*)/g)].map((m) => m[2] ?? '');
    assert.ok(logged.length > 0, 'there are log calls, so this test is not vacuous');

    for (const line of logged) {
      // A body is read into a local named `b` at every mutating route. If one
      // ever reaches a log call, a pasted API key reaches state/daemon.log.
      assert.doesNotMatch(line, /\bb\b|\bbody\b|JSON\.stringify\(b\)/, `a log call may not carry a request body: ${line}`);
    }
  });
});

describe('the fresh-install setup exemption is narrow', async () => {
  const { freshSetupOwner } = await import('./local-authority.ts');
  const none = { token: '', people: [] };
  it('lets the person at the machine reach team sign-in, accounts and models', () => {
    for (const p of ['/api/cloud/app/code', '/api/cloud/app/verify', '/api/accounts/claude/sign-in', '/api/keys', '/api/providers', '/api/providers/claude/verify']) {
      assert.equal(freshSetupOwner(none, p, '127.0.0.1', '127.0.0.1:7777'), true, p);
      assert.equal(freshSetupOwner(none, p, '::1', 'localhost:7777'), true, p);
    }
  });
  it('never applies from another address, whatever the headers claim, or for a non-local Host', () => {
    assert.equal(freshSetupOwner(none, '/api/cloud/app/code', '100.64.0.7', '127.0.0.1:7777'), false);
    assert.equal(freshSetupOwner(none, '/api/cloud/app/code', '192.168.1.5', 'localhost'), false);
    assert.equal(freshSetupOwner(none, '/api/cloud/app/code', undefined, 'localhost'), false);
    assert.equal(freshSetupOwner(none, '/api/cloud/app/code', '127.0.0.1', 'evil.example:7777'), false);
  });
  it('never applies once a token or a person exists, even on loopback', () => {
    assert.equal(freshSetupOwner({ token: TOKEN, people: [] }, '/api/keys', '127.0.0.1', 'localhost'), false);
    assert.equal(freshSetupOwner({ token: '', people: [{ name: 'ana', hash: 'x' }] as never }, '/api/keys', '127.0.0.1', 'localhost'), false);
  });
  it('never covers other protected routes', () => {
    for (const p of ['/api/owner-grants', '/api/merge-lock/break', '/api/team/mcp', '/api/push/subscribe', '/api/session/x/approve', '/api/keysX', '/api/cloudy']) {
      assert.equal(freshSetupOwner(none, p, '127.0.0.1', 'localhost'), false, p);
    }
  });
});
