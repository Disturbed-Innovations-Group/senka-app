/**
 * Pages online end to end against REAL services: the pages gateway served by
 * the Supabase Edge runtime, the real database (membership and who may change
 * what are SQL here, not a fake), and a REAL Netlify site -- the page is
 * fetched back from its public URL.
 *
 * Setup (the function's env must exist before it starts):
 *   cd cloud && supabase start, the pages migration applied
 *   an env file for the function: NETLIFY_PAGES_TOKEN, NETLIFY_PAGES_SITE_ID,
 *     PAGES_PUBLIC_URL (a throwaway site: every run REPLACES its contents)
 *   supabase functions serve --env-file <file> --no-verify-jwt
 *
 *   SENKA_CLOUD_TEST_URL, SENKA_CLOUD_TEST_KEY   the local stack
 *   SENKA_PAGES_TEST_PUBLIC_URL                  the same site address
 */

import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';

import { Cloud, type SecretBox } from './cloud.ts';
import { OnlineError, OnlinePages } from './pages-online.ts';
import { PageStore, publishOnline } from './pages.ts';

const env = (n: string): string => process.env[n] ?? '';
const URL_ = env('SENKA_CLOUD_TEST_URL');
const KEY = env('SENKA_CLOUD_TEST_KEY');
const SITE = env('SENKA_PAGES_TEST_PUBLIC_URL').replace(/\/+$/, '');
const need = ['SENKA_CLOUD_TEST_URL', 'SENKA_CLOUD_TEST_KEY', 'SENKA_PAGES_TEST_PUBLIC_URL'];
const missing = need.filter((n) => env(n) === '');
const skipLive = missing.length === 0 ? false : `set ${missing.join(', ')} (see the header of this file)`;

class MemoryBox implements SecretBox {
  readonly map = new Map<string, string>();
  async load(): Promise<void> {}
  get(n: string): string | null {
    return this.map.get(n) ?? null;
  }
  async set(n: string, v: string): Promise<void> {
    this.map.set(n, v);
  }
  async delete(n: string): Promise<boolean> {
    return this.map.delete(n);
  }
  reason(): string | null {
    return null;
  }
}

const roots: string[] = [];
const clouds: Cloud[] = [];
after(async () => {
  for (const c of clouds) c.stop();
  for (const r of roots) await rm(r, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

async function person(tag: string): Promise<Cloud> {
  const root = await mkdtemp(join(tmpdir(), 'senka-pages-live-'));
  roots.push(root);
  const c = new Cloud({ stateRoot: root, secrets: new MemoryBox(), env: {} });
  clouds.push(c);
  await c.load();
  await c.setConfig(URL_, KEY);
  await c.signUp(`pages-${tag}-${randomUUID().slice(0, 8)}@senka.test`, 'correct horse battery staple 9');
  return c;
}

async function fetchLive(url: string, want: number, marker?: string): Promise<Response> {
  // An atomic deploy is live when Netlify says "ready"; a short retry covers the edge cache.
  let last: Response | null = null;
  for (let i = 0; i < 10; i++) {
    last = await fetch(url, { headers: { 'cache-control': 'no-cache' } });
    const text = await last.clone().text();
    if (last.status === want && (marker === undefined || text.includes(marker))) return last;
    await new Promise((r) => setTimeout(r, 1500));
  }
  return last as Response;
}

describe('pages online, live', { skip: skipLive }, () => {
  it('owner and member publish; the SQL enforces who may change what; the page is served from the real site; offline removes it', async () => {
    const owner = await person('owner');
    await owner.createTeam('Pages live team', 'Owner');
    const member = await person('member');
    await member.joinTeam(await owner.invite('member'), 'Member');
    const outsider = await person('outsider');
    await outsider.createTeam('Elsewhere', 'Out');

    const ownerPages = new OnlinePages(owner);
    const memberPages = new OnlinePages(member);
    const outsiderPages = new OnlinePages(outsider);

    // The owner's page, through the same path the panel uses.
    const root = await mkdtemp(join(tmpdir(), 'senka-pages-live-store-'));
    roots.push(root);
    const store = new PageStore(join(root, 'pages'));
    const marker = `marker-${randomUUID()}`;
    const { meta } = await store.publish({ title: 'Live check', html: `<!doctype html><html><head><title>Live</title></head><body><p>${marker}</p></body></html>`, data: { n: 1 } }, { actor: 'owner' });
    const a = await publishOnline(store, ownerPages, meta.id, { byName: 'Owner', model: 'live-test' });
    assert.equal(a.live, true, `not live: ${a.deployError ?? ''}`);
    assert.ok(a.url.startsWith(`${SITE}/p/`), a.url);

    const r = await fetchLive(a.url, 200, marker);
    assert.equal(r.status, 200);
    const body = await r.text();
    assert.ok(body.includes(marker), 'the live page carries the marker');
    assert.match(body, /window\.senkaPage/, 'with the read-only client');
    assert.match(String(r.headers.get('content-security-policy')), /^sandbox allow-scripts/);
    assert.match(String(r.headers.get('x-robots-tag')), /noindex/);

    // The member may NOT publish a version of the owner's page (SQL: creator or owner/admin).
    await assert.rejects(memberPages.publish({ title: 'Hijack', html: '<p>no</p>', slug: a.slug }), (e: unknown) => e instanceof OnlineError && e.status === 403);
    // The member publishes their own.
    const b = await memberPages.publish({ title: 'Member page', html: `<p>member ${marker}</p>`, byName: 'Member' });
    assert.equal(b.live, true, `not live: ${b.deployError ?? ''}`);

    // The outsider sees nothing of this team and cannot touch its pages.
    const theirs = await outsiderPages.list();
    assert.equal(theirs.filter((p) => p['slug'] === a.slug || p['slug'] === b.slug).length, 0);
    await assert.rejects(outsiderPages.unpublish(a.slug), (e: unknown) => e instanceof OnlineError && (e.status === 404 || e.status === 403));

    // The team list: both, and who may remove what.
    const list = await ownerPages.list();
    const mine = list.find((p) => p['slug'] === a.slug);
    const hers = list.find((p) => p['slug'] === b.slug);
    assert.equal(mine?.['can_remove'], true);
    assert.equal(hers?.['can_remove'], true, 'the owner may take a member page offline');
    assert.equal((await memberPages.list()).find((p) => p['slug'] === a.slug)?.['can_remove'], false);
    await assert.rejects(memberPages.unpublish(a.slug), (e: unknown) => e instanceof OnlineError && e.status === 403);

    // A new version keeps the link.
    await store.publish({ title: 'Live check', html: `<p>${marker}-v2</p>`, id: meta.id }, { actor: 'owner' });
    const a2 = await publishOnline(store, ownerPages, meta.id);
    assert.equal(a2.slug, a.slug);
    assert.equal(a2.version, 2);
    assert.equal((await fetchLive(a.url, 200, `${marker}-v2`)).status, 200);

    // A resend whose first answer was lost (no slug, same local page id) is a
    // new VERSION of the same page in SQL, never a second copy online.
    const resend = await ownerPages.publish({ title: 'Live check', html: `<p>${marker}-v3</p>`, localId: meta.id });
    assert.equal(resend.slug, a.slug);
    assert.equal(resend.version, 3);
    assert.equal((await ownerPages.list()).filter((p) => p['local_id'] === meta.id).length, 1);

    // Offline: the owner removes the member's page; its URL stops answering.
    const off = await ownerPages.unpublish(b.slug);
    assert.equal(off.offline, true, off.deployError);
    assert.equal((await fetchLive(b.url, 404)).status, 404);
    assert.equal((await fetchLive(a.url, 200, `${marker}-v3`)).status, 200, 'the other page stays');

    const st = await ownerPages.status();
    assert.equal(st['current'], true);
  });
});
