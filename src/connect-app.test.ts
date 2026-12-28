import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { ConnectApp } from './connect-app.ts';
import { freshSetupOwner, ownerAction } from './local-authority.ts';

test('an owner connects a desktop key only after the app accepts it', async () => {
  const mcp = 'https://api.example/functions/v1/mcp-server';
  let time = 0;
  let approved = false;
  let fingerprint = '';
  let attempts = 0;
  const connect = new ConnectApp(() => time, async (url, options) => {
    attempts++;
    assert.equal(url, mcp);
    assert.equal(options?.redirect, 'error');
    const key = new Headers(options?.headers).get('Authorization')?.slice(7) ?? '';
    assert.match(key, /^stv_mcp_[A-Za-z0-9_-]{43}$/);
    assert.equal(createHash('sha256').update(key).digest('hex'), fingerprint);
    return Response.json(approved ? { result: {} } : { error: {} }, { status: approved ? 200 : 401 });
  });
  const page = 'https://example.com/senka/connect';
  const started = connect.start(page);
  const url = new URL(started.url);
  fingerprint = url.searchParams.get('fingerprint')!;
  assert.match(fingerprint, /^[0-9a-f]{64}$/);
  assert.equal(started.code, fingerprint.slice(0, 8).toUpperCase());
  assert.deepEqual(connect.start(page), started);
  const saved: string[] = [];
  const store = async (key: string) => { saved.push(key); };
  assert.equal(await connect.poll(mcp, store), 'pending');
  assert.equal(await connect.poll(mcp, store), 'pending');
  assert.equal(attempts, 1);
  assert.equal(saved.length, 0);
  approved = true;
  time += 3000;
  const pending = connect.poll(mcp, store);
  assert.equal(connect.poll(mcp, store), pending);
  assert.equal(await pending, 'connected');
  assert.equal(saved.length, 1);
  assert.equal(await connect.poll(mcp, store), 'expired');
  assert.equal(attempts, 2);
  assert.notEqual(connect.start(page).url, started.url);
  time += 300_001;
  assert.equal(await connect.poll(mcp, store), 'expired');
  assert.equal(attempts, 2);
});

test('a person signed in at the app gets a key with no page to approve, saved only once the app accepts it', async () => {
  const mcp = 'https://api.example/functions/v1/mcp-server';
  const registered: string[] = [];
  const connect = new ConnectApp(Date.now, async (_url, options) => {
    const key = new Headers(options?.headers).get('Authorization')?.slice(7) ?? '';
    const known = registered.includes(createHash('sha256').update(key).digest('hex'));
    return Response.json(known ? { result: {} } : { error: {} }, { status: known ? 200 : 401 });
  });
  const saved: string[] = [];
  await connect.withSession(async (hash, prefix) => {
    assert.match(hash, /^[0-9a-f]{64}$/);
    assert.match(prefix, /^stv_mcp_[A-Za-z0-9_-]{4}$/);
    registered.push(hash);
  }, mcp, async (key) => { saved.push(key); });
  assert.equal(saved.length, 1);
  assert.equal(createHash('sha256').update(saved[0]!).digest('hex'), registered[0], 'the key itself never left; the app got its hash');

  // The app refused the registration: nothing is tried and nothing is saved.
  await assert.rejects(connect.withSession(async () => { throw new Error('HTTP 403'); }, mcp, async (key) => { saved.push(key); }), /HTTP 403/);
  assert.equal(saved.length, 1);
});

test('connection start and polling use the owner credential boundary', () => {
  const url = new URL('http://localhost/api/connect-app');
  assert.equal(ownerAction('POST', url, false), 'POST /api/connect-app');
  assert.equal(freshSetupOwner({ token: '', people: [] }, url.pathname, '127.0.0.1', 'localhost'), true);
  assert.equal(freshSetupOwner({ token: '', people: [] }, url.pathname, '10.0.0.1', 'localhost'), false);
});
