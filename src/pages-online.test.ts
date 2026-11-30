/**
 * Pages online (pages-online.ts and the online parts of pages.ts) against a
 * fake cloud that answers like the pages gateway. The gateway itself is
 * pages-gateway.test.ts; the whole chain against the real database, Edge
 * runtime and Netlify is pages-online.live.test.ts.
 */

import { strict as assert } from 'node:assert';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';

import { CloudError } from './cloud.ts';
import { OnlinePages, onlineHtml, type OnlineCloud } from './pages-online.ts';
import { PageStore, pageDesignBrief, pagesApiRoute, pageTools, publishOnline, refreshOnline } from './pages.ts';

const temps: string[] = [];
const servers: Server[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await new Promise<void>((r) => s.close(() => r()));
  for (const d of temps.splice(0)) await rm(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

async function store(): Promise<PageStore> {
  const d = await mkdtemp(join(tmpdir(), 'senka-pages-online-'));
  temps.push(d);
  return new PageStore(join(d, 'pages'));
}

/** Answers like the gateway: slugs by title, versions per slug, 404 for an unknown slug. */
class FakeCloud implements OnlineCloud {
  calls: { fn: string; body: Record<string, unknown>; timeoutMs: number | undefined }[] = [];
  pages = new Map<string, { title: string; version: number; html: string }>();
  live = true;
  state: Record<string, unknown> = { configured: true, signedIn: true, teamId: '11111111-1111-4111-8111-111111111111' };
  fail: CloudError | null = null;
  n = 0;

  status(): Record<string, unknown> {
    return this.state;
  }
  async invoke<T>(fn: string, body: Record<string, unknown>, timeoutMs?: number): Promise<T> {
    this.calls.push({ fn, body, timeoutMs });
    if (this.fail !== null) throw this.fail;
    const route = fn.split('/').pop();
    if (route === 'publish') {
      let slug = typeof body['slug'] === 'string' ? body['slug'] : undefined;
      if (slug !== undefined && !this.pages.has(slug)) throw new CloudError('no such page', 404);
      slug ??= `${String(body['title']).toLowerCase().replace(/\W+/g, '-')}-${'a'.repeat(15)}${++this.n}`;
      const p = this.pages.get(slug) ?? { title: '', version: 0, html: '' };
      p.version++;
      p.title = String(body['title']);
      p.html = String(body['html']);
      this.pages.set(slug, p);
      return { ok: true, slug, url: `https://pages.test/p/${slug}/`, version: p.version, live: this.live, ...(this.live ? {} : { deployError: 'still processing' }) } as T;
    }
    if (route === 'list') return { ok: true, pages: [...this.pages].map(([slug, p]) => ({ slug, title: p.title, url: `https://pages.test/p/${slug}/`, live: this.live })) } as T;
    if (route === 'unpublish') {
      if (!this.pages.delete(String(body['slug']))) throw new CloudError('no such page', 404);
      return { ok: true, offline: true } as T;
    }
    return { ok: true, current: this.live, ...(this.live ? {} : { lastError: 'deploy still processing' }) } as T;
  }
}

const owner = { actor: 'owner', session: 's-1' };

describe('online copy of a page', () => {
  it('carries a READ-ONLY senkaPage with the data snapshot, first in <head>, unable to close its script', () => {
    const h = onlineHtml('<!doctype html><html><head><title>T</title></head><body></body></html>', { n: 3, evil: '</script><script>alert(1)' });
    assert.ok(h.indexOf('window.senkaPage') < h.indexOf('<title>'));
    assert.match(h, /"n":3/);
    assert.match(h, /read-only here/);
    assert.equal((h.match(/<\/script>/g) ?? []).length, 2, 'client + image viewer; the data cannot end the client script');
    assert.match(h, /sk-lbx/, 'the online copy carries the image viewer too');
    assert.match(onlineHtml('<p>bare</p>', {}), /^<script>[\s\S]*<\/script><p>bare<\/p><style>[\s\S]*$/);
  });

  it('publishOnline sends the latest version with its data, records the link, and keeps it across versions', async () => {
    const s = await store();
    const cloud = new FakeCloud();
    const online = new OnlinePages(cloud);
    const { meta } = await s.publish({ title: 'Report', html: '<html><head></head><p>v1</p></html>', data: { done: 2 } }, owner);
    const a = await publishOnline(s, online, meta.id, { byName: 'owner', model: 'claude' });
    assert.equal(a.version, 1);
    assert.equal(a.live, true);
    const sent = cloud.calls[0]!;
    assert.equal(sent.fn, 'pages-gateway/publish');
    assert.equal(sent.body['team'], cloud.state['teamId']);
    assert.equal(sent.body['localId'], meta.id);
    assert.equal(sent.body['model'], 'claude');
    assert.equal(sent.body['slug'], undefined, 'a first publish asks for a new link');
    assert.match(String(sent.body['html']), /"done":2/);
    assert.ok((sent.timeoutMs ?? 0) >= 30_000, 'the request outlasts the gateway wait');

    // A new local version keeps the online record, and the next publish reuses the slug.
    await s.publish({ title: 'Report', html: '<p>v2</p>', id: meta.id }, owner);
    assert.equal((await s.meta(meta.id))?.online?.slug, a.slug);
    const b = await publishOnline(s, online, meta.id);
    assert.equal(cloud.calls[1]!.body['slug'], a.slug);
    assert.equal(b.slug, a.slug);
    assert.equal(b.version, 2);
    assert.equal((await s.meta(meta.id))?.online?.localVersion, 2);
  });

  it('a link someone took offline is replaced by a new one, and says so', async () => {
    const s = await store();
    const cloud = new FakeCloud();
    const online = new OnlinePages(cloud);
    const { meta } = await s.publish({ title: 'Doc', html: '<p>x</p>' }, owner);
    const a = await publishOnline(s, online, meta.id);
    cloud.pages.delete(a.slug);
    const b = await publishOnline(s, online, meta.id);
    assert.equal(b.relinked, true);
    assert.notEqual(b.slug, a.slug);
    assert.equal((await s.meta(meta.id))?.online?.slug, b.slug);
  });

  it('online but the link cannot be saved here: reported NEXT TO the link, never as "not online"', async () => {
    const s = await store();
    const cloud = new FakeCloud();
    const { meta } = await s.publish({ title: 'Doc', html: '<p>x</p>' }, owner);
    s.setOnline = async () => {
      throw new Error('EPERM: disk says no');
    };
    const r = await pageTools(s, owner, () => 'http://h', { online: new OnlinePages(cloud) }).run('publish_page', { title: 'Doc', html: '<p>y</p>', id: meta.id, online: true });
    assert.equal(r.ok, true, r.text);
    const j = JSON.parse(r.text);
    assert.match(j.onlineUrl, /^https:\/\/pages\.test\//);
    assert.match(j.onlineNote, /online at https:\/\/pages\.test\/.* but the link could not be saved on this Senka: EPERM/);
  });

  it('refreshOnline: a page that went live is marked live; a link taken offline elsewhere is forgotten; another team\'s link is left alone', async () => {
    const s = await store();
    const cloud = new FakeCloud();
    const online = new OnlinePages(cloud);
    cloud.live = false;
    const a = (await s.publish({ title: 'A', html: '<p>a</p>' }, owner)).meta;
    const b = (await s.publish({ title: 'B', html: '<p>b</p>' }, owner)).meta;
    const oa = await publishOnline(s, online, a.id);
    const ob = await publishOnline(s, online, b.id);
    assert.equal((await s.meta(a.id))?.online?.live, false);
    const c = (await s.publish({ title: 'C', html: '<p>c</p>' }, owner)).meta;
    await s.setOnline(c.id, { slug: 'elsewhere-aaaaaaaaaaaaaaaa', url: 'https://pages.test/p/elsewhere/', version: 1, localVersion: 1, team: 'another-team', at: '', live: true });

    cloud.live = true;
    cloud.pages.delete(ob.slug); // a colleague took B offline
    await refreshOnline(s, online);
    assert.equal((await s.meta(a.id))?.online?.live, true);
    assert.equal((await s.meta(b.id))?.online, undefined);
    assert.equal((await s.meta(c.id))?.online?.slug, 'elsewhere-aaaaaaaaaaaaaaaa', 'another team: untouched');
    assert.equal(oa.slug.length > 0, true);
  });

  it('a gateway that is not deployed is 503, and never makes a NEW link (no relink on it)', async () => {
    const s = await store();
    const cloud = new FakeCloud();
    const online = new OnlinePages(cloud);
    const { meta } = await s.publish({ title: 'Doc', html: '<p>x</p>' }, owner);
    await publishOnline(s, online, meta.id);
    cloud.fail = new CloudError('Requested function was not found', 404);
    await assert.rejects(publishOnline(s, online, meta.id), (e: unknown) => e instanceof Error && (e as { status?: number }).status === 503);
    assert.equal(cloud.calls.length, 2, 'one call, no second "new link" attempt');
  });

  it('no team, not signed in, gateway missing: each refused with its reason, nothing recorded', async () => {
    const s = await store();
    const cloud = new FakeCloud();
    const online = new OnlinePages(cloud);
    const { meta } = await s.publish({ title: 'Doc', html: '<p>x</p>' }, owner);
    cloud.state = { configured: true, signedIn: true, teamId: null };
    await assert.rejects(publishOnline(s, online, meta.id), /pick a team/);
    cloud.state = { configured: true, signedIn: false };
    await assert.rejects(publishOnline(s, online, meta.id), /sign in/);
    cloud.state = { configured: true, signedIn: true, teamId: '11111111-1111-4111-8111-111111111111' };
    cloud.fail = new CloudError('Requested function was not found', 404);
    await assert.rejects(publishOnline(s, online, meta.id), /gateway is not deployed/);
    assert.equal((await s.meta(meta.id))?.online, undefined);
    assert.equal(cloud.calls.length, 1, 'no call without a team or a sign-in');
  });

  it('publish_page online:true -- link on success; a FAILED call (with the local link) when online is not allowed or fails', async () => {
    const s = await store();
    const cloud = new FakeCloud();
    const ok = pageTools(s, owner, () => 'http://h', { online: new OnlinePages(cloud) });
    const r = await ok.run('publish_page', { title: 'Go', html: '<p>go</p>', online: true });
    assert.equal(r.ok, true, r.text);
    assert.match(JSON.parse(r.text).onlineUrl, /^https:\/\/pages\.test\/p\//);

    const colleague = pageTools(s, { actor: 'Ana' }, () => 'http://h', { onlineRefusal: "only the owner's turns publish online" });
    const r2 = await colleague.run('publish_page', { title: 'Mine', html: '<p>m</p>', online: true });
    assert.equal(r2.ok, false);
    assert.match(r2.text, /^Published locally \(http:\/\/h\/p\/mine-[0-9a-f]{6}\?t=.+\) but NOT online: only the owner's turns/);

    cloud.fail = new CloudError('the cloud answered 500', 500);
    const r3 = await ok.run('publish_page', { title: 'Broken', html: '<p>b</p>', online: true });
    assert.equal(r3.ok, false);
    assert.match(r3.text, /NOT online: the cloud answered 500/);

    cloud.fail = null;
    cloud.live = false;
    const r4 = await ok.run('publish_page', { title: 'Slow', html: '<p>s</p>', online: true });
    assert.equal(r4.ok, true);
    assert.equal(JSON.parse(r4.text).onlineLive, false);
    assert.match(JSON.parse(r4.text).onlineNote, /not picked it up yet \(still processing\)/);

    // Without online: no cloud call at all.
    const before = cloud.calls.length;
    await ok.run('publish_page', { title: 'Local', html: '<p>l</p>' });
    assert.equal(cloud.calls.length, before);
  });

  it('page_design returns the house brief from docs/page-design.md', async () => {
    const s = await store();
    const r = await pageTools(s, owner, () => null, { design: pageDesignBrief }).run('page_design', {});
    assert.equal(r.ok, true);
    assert.match(r.text, /^# Page design brief/);
    assert.match(r.text, /prefers-color-scheme: dark/);
    assert.equal((await pageTools(s, owner, () => null).run('page_design', {})).ok, false);
  });
});

describe('page API, online routes', () => {
  async function serve(owner: boolean): Promise<{ base: string; s: PageStore; cloud: FakeCloud }> {
    const s = await store();
    const cloud = new FakeCloud();
    const online = new OnlinePages(cloud);
    const srv = createServer((req, res) => {
      const path = new URL(req.url ?? '/', 'http://x').pathname;
      void pagesApiRoute(req, res, path, owner, { store: s, online }).then((handled) => {
        if (!handled) {
          res.writeHead(404);
          res.end();
        }
      });
    });
    servers.push(srv);
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    const a = srv.address();
    return { base: `http://127.0.0.1:${typeof a === 'object' && a !== null ? a.port : 0}`, s, cloud };
  }
  const json = (method: string, body?: unknown): RequestInit => ({
    method,
    headers: { 'content-type': 'application/json' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });

  it('import stores the page and, with online, returns the link; publish/update/list/offline round-trip', async () => {
    const { base, s, cloud } = await serve(true);
    const imp = await fetch(`${base}/api/pages/import`, json('POST', { title: 'Five Treatments', html: '<!doctype html><p>art</p>', online: true, model: 'claude-artifact' }));
    assert.equal(imp.status, 200);
    const ij = (await imp.json()) as { id: string; online: { url: string; slug: string } };
    assert.match(ij.online.url, /^https:\/\/pages\.test\/p\//);
    assert.equal(cloud.calls[0]!.body['model'], 'claude-artifact');
    assert.equal((await s.meta(ij.id))?.online?.slug, ij.online.slug);

    const local = (await (await fetch(`${base}/api/pages`)).json()) as { pages: { online?: { url: string } }[] };
    assert.equal(local.pages[0]?.online?.url, ij.online.url);

    const up = await fetch(`${base}/api/pages/${ij.id}/online`, json('POST', {}));
    assert.equal(up.status, 200);
    assert.equal(((await up.json()) as { version: number }).version, 2);

    const list = (await (await fetch(`${base}/api/pages/online`)).json()) as { pages: { slug: string }[] };
    assert.equal(list.pages.length, 1);

    const off = await fetch(`${base}/api/pages/online/${ij.online.slug}`, { method: 'DELETE' });
    assert.equal(off.status, 200);
    assert.equal((await s.meta(ij.id))?.online, undefined, 'the local page forgets the link');
    assert.notEqual(await s.meta(ij.id), null, 'the local page itself stays');
  });

  it('taking offline a page someone already removed still clears the local link; sync that leaves the site behind is 502', async () => {
    const { base, s, cloud } = await serve(true);
    const imp = (await (await fetch(`${base}/api/pages/import`, json('POST', { title: 'Gone', html: '<p>g</p>', online: true }))).json()) as { id: string; online: { slug: string } };
    cloud.pages.delete(imp.online.slug);
    const off = await fetch(`${base}/api/pages/online/${imp.online.slug}`, { method: 'DELETE' });
    assert.equal(off.status, 200);
    assert.equal((await s.meta(imp.id))?.online, undefined);

    cloud.live = false;
    const sync = await fetch(`${base}/api/pages/online/sync`, json('POST', {}));
    assert.equal(sync.status, 502);
    const sj = (await sync.json()) as { ok: boolean; error: string };
    assert.equal(sj.ok, false);
    assert.match(sj.error, /still behind: deploy still processing/);

    const list = (await (await fetch(`${base}/api/pages/online`)).json()) as { site: { current: boolean } };
    assert.equal(list.site.current, false, 'the panel gets the site state with the list');
  });

  it('import that fails online: 502, says stored locally, the page exists here', async () => {
    const { base, s, cloud } = await serve(true);
    cloud.state = { configured: true, signedIn: false };
    const r = await fetch(`${base}/api/pages/import`, json('POST', { title: 'X', html: '<p>x</p>', online: true }));
    assert.equal(r.status, 502);
    const j = (await r.json()) as { ok: boolean; id: string; error: string };
    assert.equal(j.ok, false);
    assert.match(j.error, /stored locally, NOT online: sign in/);
    assert.notEqual(await s.meta(j.id), null);
  });

  it('every online route and import are the owner\'s: 403 for anyone else, nothing sent', async () => {
    const { base, s, cloud } = await serve(false);
    const { meta } = await s.publish({ title: 'P', html: '<p>p</p>' }, owner);
    for (const [path, init] of [
      ['/api/pages/import', json('POST', { title: 'X', html: '<p>x</p>' })],
      [`/api/pages/${meta.id}/online`, json('POST', {})],
      ['/api/pages/online', { method: 'GET' }],
      ['/api/pages/online/abc-defghijklmnop', { method: 'DELETE' }],
      ['/api/pages/online/sync', json('POST', {})],
    ] as const) {
      const r = await fetch(`${base}${path}`, init);
      assert.equal(r.status, 403, path);
    }
    assert.equal(cloud.calls.length, 0);
    assert.equal((await fetch(`${base}/api/pages`)).status, 200, 'listing local pages is still open to the team');
  });

  it('bad input: not JSON 400, no title 400, unknown local page 404', async () => {
    const { base } = await serve(true);
    assert.equal((await fetch(`${base}/api/pages/import`, { method: 'POST', body: '{nope' })).status, 400);
    assert.equal((await fetch(`${base}/api/pages/import`, json('POST', { html: '<p>x</p>' }))).status, 400);
    assert.equal((await fetch(`${base}/api/pages/no-such-page/online`, json('POST', {}))).status, 404);
  });
});
