import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { pageModelRoute } from './page-model-route.ts';
import { PageModelVisits, pageModelKey } from './page-model.ts';
import { PageStore } from './pages.ts';
import { OnlinePages, onlineHtml } from './pages-online.ts';

test('a published model page uses its original quota key from a member device and expires when its version changes', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-test-hosted-model-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let version = 1;
  let modelEnabled = true;
  const key = 'shared-page-abc';
  const quota = pageModelKey('hosted-test-page');
  const slug = 'shared-online-def';
  const remote = new OnlinePages({
    status: () => ({ configured: true, signedIn: true, teamId: 'team' }),
    invoke: async <T>() => ({ pages: [{ slug, title: 'Hosted page', local_id: key, version, live: true, url: 'https://pages.test/p/' + slug + '/' }] }) as T,
  }, async () => new Response(onlineHtml('<p>Page</p>', {}, modelEnabled ? { id: key, quota } : undefined)));
  const received: unknown[] = [];
  const hub = await serve(t, createServer(async (req, res) => {
    let raw = '';
    for await (const part of req) raw += part.toString();
    received.push(JSON.parse(raw));
    res.end(JSON.stringify({ text: 'Hosted answer' }));
  }));
  const store = new PageStore(dir);
  const visits = new PageModelVisits();
  const app = await serve(t, createServer((req, res) => {
    void pageModelRoute(req, res, req.url ?? '', { store, visits, online: remote, actor: 'reader', owner: false,
      account: async () => ({ id: 'team-reader', target: { url: hub, token: 'fake-reader-token' } }),
    }).catch((error: unknown) => { res.writeHead(500).end(String(error)); });
  }));
  const post = (action: string, data: object) => fetch(`${app}/api/pages/online/${slug}/model/${action}`, {
    method: 'POST', headers: { 'content-type': 'application/json', origin: app, 'sec-fetch-site': 'same-origin' }, body: JSON.stringify(data),
  });
  const opened = await post('content', {});
  assert.equal(opened.status, 200);
  const content = await opened.json() as { page: string; version: number; html: string };
  assert.equal(content.page, key);
  assert.match(content.html, /senka\.page\.ask-model\.v1/);
  const permission = await post('grant', { version });
  assert.equal(permission.status, 200);
  const { grant } = await permission.json() as { grant: string };
  const call = { grant, version, request: 'hosted-request-abc', text: 'Question' };
  assert.equal((await post('ask', call)).status, 200);
  assert.deepEqual(received, [{ page: quota, request: call.request, text: 'Question' }]);
  version++;
  assert.equal((await post('ask', call)).status, 409);
  modelEnabled = false;
  assert.equal((await post('content', {})).status, 409);
});

async function serve(t: TestContext, server: Server): Promise<string> {
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => new Promise<void>((done, fail) => server.close((error) => error ? fail(error) : done())));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return `http://127.0.0.1:${address.port}`;
}

test('page model uses the verified member on an enabled view, and old approvals expire on disable or edit', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-test-page-model-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new PageStore(dir);
  const { meta } = await store.publish({ title: 'Page', html: '<p>A page</p>' }, { actor: 'publisher' });
  const requests: { authorization: string | undefined; data: unknown }[] = [];
  const hub = await serve(t, createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk.toString();
    requests.push({ authorization: req.headers.authorization, data: JSON.parse(raw) });
    res.end(JSON.stringify({ text: '<b>Plain answer</b>' }));
  }));
  let viewer = 'publisher';
  let signedIn = true;
  const visits = new PageModelVisits();
  const app = await serve(t, createServer((req, res) => {
    void pageModelRoute(req, res, req.url ?? '', {
      store, actor: viewer, owner: false, visits,
      account: async () => signedIn ? { id: viewer, target: { url: hub, token: 'device-test-account' } } : null,
    }).catch((error: unknown) => {
      res.writeHead(500).end(String(error));
    });
  }));
  const post = (action: string, data: object, origin = app) => fetch(`${app}/api/pages/${meta.id}/model/${action}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin, 'sec-fetch-site': 'same-origin' },
    body: JSON.stringify({ version: 1, ...data }),
  });
  assert.equal((await post('grant', {})).status, 409);
  assert.equal((await post('enable', { enabled: true }, 'null')).status, 403);
  viewer = 'reader';
  assert.equal((await post('enable', { enabled: true })).status, 403);
  viewer = 'publisher';
  assert.equal((await post('enable', { enabled: true })).status, 200);
  viewer = 'reader';
  signedIn = false;
  assert.equal((await post('grant', {})).status, 403);
  signedIn = true;
  const approved = await post('grant', {});
  assert.equal(approved.status, 200);
  const { grant } = await approved.json() as { grant: string };
  const data = { grant, request: 'a-distinct-request', text: 'Show test' };
  viewer = 'someone-else';
  assert.equal((await post('ask', data)).status, 403);
  viewer = 'reader';
  assert.equal((await post('ask', { ...data, tools: [] })).status, 400);
  const answer = await post('ask', data);
  assert.equal(answer.status, 200);
  assert.deepEqual(await answer.json(), { text: '<b>Plain answer</b>' });
  assert.deepEqual(requests, [{
    authorization: 'Bearer device-test-account',
    data: { page: pageModelKey(meta.token), request: data.request, text: 'Show test' },
  }]);
  viewer = 'publisher';
  assert.equal((await post('enable', { enabled: false })).status, 200);
  assert.equal((await post('enable', { enabled: true })).status, 200);
  viewer = 'reader';
  assert.equal((await post('ask', data)).status, 403);
  await store.publish({ title: 'Page', id: meta.id, html: '<p>A new version</p>' }, { actor: 'publisher' });
  assert.equal((await post('ask', data)).status, 409);
  assert.equal(requests.length, 1);
});
