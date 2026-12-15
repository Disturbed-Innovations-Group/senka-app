/**
 * The pages gateway (cloud/supabase/functions/pages-gateway/core.ts) without
 * a network: a fake Netlify behind `fetch` that keeps files by hash the way
 * the real one does, and a fake database with the same generation and lease
 * rules as the SQL. The SQL itself (membership, who may change a page) is
 * proven against the real database in pages-online.live.test.ts.
 */

import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { describe, it } from 'node:test';

import {
  DbError,
  drive,
  handle,
  HEADERS_FILE,
  Netlify,
  newSlug,
  sha1,
  SLUG,
  type PagesDb,
  type PagesDeps,
  type Published,
  type Site,
} from '../cloud/supabase/functions/pages-gateway/core.ts';

const SITE = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
const OTHER_SITE = 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb';
const TEAM = '11111111-1111-4111-8111-111111111111';
const ALICE = '22222222-2222-4222-8222-222222222222';
const BOB = '33333333-3333-4333-8333-333333333333';
const BASE = 'https://pages.test';

const h1 = (s: string): string => createHash('sha1').update(s, 'utf8').digest('hex');

class FakeDb implements PagesDb {
  pages = new Map<string, { team: string; title: string; creator: string; version: number; sha1: string; chat?: { expiresAt: string | null } }>();
  clock = 0;
  html_ = new Map<string, string>();
  wanted = 0;
  deployedGen = 0;
  lease: { holder: string; until: number } | null = null;
  lastError: string | null = null;
  members = new Map<string, string>([[ALICE, 'owner'], [BOB, 'member']]);
  released = 0;

  async userOf(bearer: string): Promise<string | null> {
    if (bearer === 'tok-alice') return ALICE;
    if (bearer === 'tok-bob') return BOB;
    if (bearer === 'tok-down') throw new Error('auth answered 502');
    return null;
  }
  async role(user: string, team: string): Promise<string | null> {
    return team === TEAM ? (this.members.get(user) ?? null) : null;
  }
  async publish(a: Parameters<PagesDb["publish"]>[0]): Promise<Published> {
    if ((await this.role(a.user, a.team)) === null) throw new DbError('not a member of this team', '42501');
    let p = this.pages.get(a.slug);
    if (a.isNew) {
      if (p !== undefined) throw new DbError('duplicate key', '23505');
      p = { team: a.team, title: a.title, creator: a.user, version: 0, sha1: '' };
      this.pages.set(a.slug, p);
    } else if (p === undefined || p.team !== a.team) throw new DbError('no such page', 'P0002');
    p.version++;
    if (a.chat !== undefined) p.chat = a.chat;
    p.sha1 = a.sha1;
    p.title = a.title;
    this.html_.set(a.sha1, a.html);
    this.wanted++;
    return { pageId: a.slug, slug: a.slug, version: p.version, gen: this.wanted };
  }
  async expire(): Promise<number> {
    const gone = [...this.pages].filter(([, p]) => typeof p.chat?.expiresAt === 'string' && Date.parse(p.chat.expiresAt) <= this.clock);
    for (const [slug] of gone) this.pages.delete(slug);
    if (gone.length > 0) this.wanted++;
    return gone.length;
  }
  async list(user: string, team: string): Promise<unknown[]> {
    if ((await this.role(user, team)) === null) throw new DbError('not a member of this team', '42501');
    return [...this.pages].filter(([, p]) => p.team === team).map(([slug, p]) => ({ slug, title: p.title, version: p.version }));
  }
  async unpublish(user: string, team: string, slug: string): Promise<number> {
    if ((await this.role(user, team)) === null) throw new DbError('not a member of this team', '42501');
    if (!this.pages.delete(slug)) throw new DbError('no such page', 'P0002');
    return ++this.wanted;
  }
  async manifest(): Promise<{ gen: number; pages: { slug: string; sha1: string }[] }> {
    return { gen: this.wanted, pages: [...this.pages].map(([slug, p]) => ({ slug, sha1: p.sha1 })) };
  }
  async html(sha: string): Promise<string | null> {
    return this.html_.get(sha) ?? null;
  }
  async claim(holder: string): Promise<boolean> {
    if (this.lease !== null && this.lease.holder !== holder && this.lease.until > Date.now()) return false;
    this.lease = { holder, until: Date.now() + 120_000 };
    return true;
  }
  async deployed(holder: string, gen: number): Promise<void> {
    if (this.lease?.holder !== holder) throw new DbError('this run does not hold the deploy lease', '42501');
    this.deployedGen = Math.max(this.deployedGen, gen);
    this.lastError = null;
  }
  async release(holder: string, error: string | null): Promise<boolean> {
    if (error !== null) this.lastError = error;
    if (this.lease?.holder !== holder) return false;
    this.lease = null;
    this.released++;
    return true;
  }
  async site(): Promise<Site> {
    return { wantedGen: this.wanted, deployedGen: this.deployedGen, deploying: this.lease !== null, deployedAt: null, lastError: this.lastError };
  }
}

/** Netlify's deploy API as far as the gateway uses it: files by hash, `required` = hashes it has never seen. */
class FakeNetlify {
  known = new Set<string>();
  deploys: { id: string; files: Record<string, string>; uploaded: string[]; site: string }[] = [];
  answerSite = SITE;
  /** States a deploy walks through after its uploads; the last one sticks. */
  states: string[] = ['ready'];
  calls: string[] = [];

  fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const u = new URL(String(input));
    const method = init?.method ?? 'GET';
    this.calls.push(`${method} ${u.pathname}`);
    const json = (status: number, v: unknown): Response => new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json' } });
    if (init?.headers === undefined || (init.headers as Record<string, string>)['authorization'] !== 'Bearer nf-token') return json(401, { message: 'no' });
    let m = /^\/api\/v1\/sites\/([^/]+)\/deploys$/.exec(u.pathname);
    if (m !== null && method === 'POST') {
      const files = (JSON.parse(String(init.body)) as { files: Record<string, string> }).files;
      const id = (this.deploys.length + 1).toString(16).padStart(24, '0');
      const required = [...new Set(Object.values(files))].filter((h) => !this.known.has(h));
      this.deploys.push({ id, files, uploaded: [], site: m[1]! });
      return json(200, { id, site_id: this.answerSite, state: required.length > 0 ? 'uploading' : 'prepared', required });
    }
    m = /^\/api\/v1\/deploys\/([0-9a-f]{24})\/files(\/.+)$/.exec(u.pathname);
    if (m !== null && method === 'PUT') {
      const d = this.deploys.find((x) => x.id === m![1]);
      const body = new TextDecoder().decode(init.body as Uint8Array);
      const path = decodeURIComponent(m[2]!);
      if (d === undefined || d.files[path] !== h1(body)) return json(422, { message: 'hash mismatch' });
      this.known.add(h1(body));
      d.uploaded.push(path);
      return json(200, {});
    }
    m = /^\/api\/v1\/deploys\/([0-9a-f]{24})$/.exec(u.pathname);
    if (m !== null && method === 'GET') {
      const d = this.deploys.find((x) => x.id === m![1]);
      if (d === undefined) return json(404, {});
      const state = this.states.length > 1 ? this.states.shift()! : this.states[0]!;
      return json(200, { id: d.id, site_id: this.answerSite, state, error_message: state === 'error' ? 'build exploded' : '' });
    }
    return json(404, { message: `fake Netlify has no ${method} ${u.pathname}` });
  };
}

function rig(): { db: FakeDb; nf: FakeNetlify; deps: PagesDeps; logs: string[] } {
  const db = new FakeDb();
  const nf = new FakeNetlify();
  const logs: string[] = [];
  let t = 1_000_000;
  const deps: PagesDeps = {
    db,
    netlify: new Netlify({ token: 'nf-token', siteId: SITE, api: 'https://nf.test/api/v1', fetch: nf.fetch as typeof fetch }),
    publicUrl: BASE,
    log: (l) => logs.push(l),
    now: () => t,
    sleep: async (ms) => {
      t += ms;
    },
  };
  return { db, nf, deps, logs };
}

function post(route: string, body: unknown, token = 'tok-alice') {
  return { method: 'POST', route, header: (n: string) => (n === 'authorization' ? `Bearer ${token}` : null), body: JSON.stringify(body) };
}

describe('pages gateway', () => {
  it('a conversation link: opaque slug under /c/, no title words, and neither kind overwrites the other', async () => {
    const { nf, deps } = rig();
    const r = await handle(post('publish', { team: TEAM, title: 'Zebrafinch secret', html: '<p>chat</p>', kind: 'chat-share', expiresAt: null }), deps);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const slug = String(r.body['slug']);
    assert.match(slug, /^[a-z2-7]{26}$/);
    assert.equal(r.body['url'], `${BASE}/c/${slug}/`);
    assert.ok(nf.deploys[0]!.files[`/c/${slug}/index.html`] !== undefined);
    assert.match(HEADERS_FILE, /\/c\/\*\n  Content-Security-Policy: sandbox allow-popups; default-src 'none'; style-src 'unsafe-inline'\n  Cache-Control: no-store/);
    assert.equal((await handle(post('publish', { team: TEAM, title: 't', html: '<p>x</p>', slug }), deps)).status, 400);
    assert.equal((await handle(post('publish', { team: TEAM, title: 't', html: '<p>x</p>', slug: newSlug('t'), kind: 'chat-share' }), deps)).status, 400);
    assert.equal((await handle(post('publish', { team: TEAM, title: 't', html: '<p>x</p>', kind: 'chat-share', expiresAt: '2000-01-01' }), { ...deps, now: Date.now })).status, 400);
    assert.equal((await handle(post('status', { team: TEAM }), deps)).body['chatShare'], true);
    assert.equal((await handle(post('unpublish', { team: TEAM, slug }), deps)).body['offline'], true);
  });

  it('/expire: only with the database clock key; takes down what ran out and redeploys', async () => {
    const { db, nf, deps } = rig();
    const end = '2026-12-08T00:00:00.000Z';
    const made = await handle(post('publish', { team: TEAM, title: 't', html: '<p>c</p>', kind: 'chat-share', expiresAt: end }), deps);
    const path = `/c/${String(made.body['slug'])}/index.html`;
    const expire = (key: string) => ({ method: 'POST', route: 'expire', header: (n: string) => (n === 'x-pages-cron' ? key : null), body: '{}' });
    db.clock = Date.parse(end) + 1;
    assert.equal((await handle(expire(''), deps)).status, 401, 'closed without a key set');
    assert.equal((await handle(expire('wrong'), { ...deps, cronKey: 'k' })).status, 401);
    assert.equal(db.pages.size, 1);
    const r = await handle(expire('k'), { ...deps, cronKey: 'k' });
    assert.equal(r.body['removed'], 1, JSON.stringify(r.body));
    assert.equal(nf.deploys.at(-1)!.files[path], undefined);
  });

  it('slugs: title words plus 16 random base32 characters, always a valid slug', () => {
    const a = newSlug('Five Premium Treatments');
    assert.match(a, /^five-premium-treatments-[a-z2-7]{16}$/);
    assert.notEqual(a, newSlug('Five Premium Treatments'));
    assert.match(newSlug('Šta je đak č?'), /^sta-je-djak-c-[a-z2-7]{16}$/);
    assert.match(newSlug('!!!'), /^page-[a-z2-7]{16}$/);
    for (const s of [a, newSlug('x'), newSlug('!!!')]) assert.ok(SLUG.test(s), s);
  });

  it('publish: the page is stored, deployed with the fixed files, and answered live with its link', async () => {
    const { db, nf, deps } = rig();
    const html = '<!doctype html><title>R</title><p>report</p>';
    const r = await handle(post('publish', { team: TEAM, title: 'Weekly report', html, model: 'claude', byName: 'Korisnik' }), deps);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body['live'], true);
    const slug = String(r.body['slug']);
    assert.match(slug, /^weekly-report-[a-z2-7]{16}$/);
    assert.equal(r.body['url'], `${BASE}/p/${slug}/`);
    assert.equal(r.body['version'], 1);

    const d = nf.deploys[0]!;
    assert.equal(d.site, SITE);
    assert.equal(d.files[`/p/${slug}/index.html`], h1(html));
    assert.equal(d.files['/_headers'], h1(HEADERS_FILE));
    assert.ok(d.files['/robots.txt'] !== undefined && d.files['/index.html'] !== undefined);
    assert.deepEqual(d.uploaded.sort(), ['/_headers', '/index.html', `/p/${slug}/index.html`, '/robots.txt'].sort());
    assert.equal(db.deployedGen, 1);
    assert.equal(db.lease, null, 'the lease is released');
  });

  it('a second publish uploads only the new page: Netlify already has the rest by hash', async () => {
    const { nf, deps } = rig();
    await handle(post('publish', { team: TEAM, title: 'One', html: '<p>one</p>' }), deps);
    const r = await handle(post('publish', { team: TEAM, title: 'Two', html: '<p>two</p>' }), deps);
    assert.equal(r.body['live'], true);
    const d = nf.deploys[1]!;
    assert.deepEqual(d.uploaded, [`/p/${String(r.body['slug'])}/index.html`]);
    assert.equal(Object.keys(d.files).length, 5, 'both pages and the three fixed files');
  });

  it('a new version keeps the slug and replaces the file', async () => {
    const { nf, deps } = rig();
    const a = await handle(post('publish', { team: TEAM, title: 'Doc', html: '<p>v1</p>' }), deps);
    const slug = String(a.body['slug']);
    const b = await handle(post('publish', { team: TEAM, title: 'Doc', html: '<p>v2</p>', slug }), deps);
    assert.equal(b.status, 200);
    assert.equal(b.body['slug'], slug);
    assert.equal(b.body['version'], 2);
    assert.equal(nf.deploys[1]!.files[`/p/${slug}/index.html`], h1('<p>v2</p>'));
  });

  it('REFUSES a deploy Netlify answers for any other site, before uploading anything', async () => {
    const { db, nf, deps } = rig();
    nf.answerSite = OTHER_SITE;
    const r = await handle(post('publish', { team: TEAM, title: 'X', html: '<p>x</p>' }), deps);
    assert.equal(r.status, 200, 'the page is stored');
    assert.equal(r.body['live'], false);
    assert.match(String(r.body['deployError']), /not the pages site -- refused/);
    assert.equal(nf.calls.filter((c) => c.startsWith('PUT')).length, 0, 'nothing uploaded');
    assert.equal(db.deployedGen, 0);
    assert.equal(db.lease, null);
    assert.match(String(db.lastError), /refused/);
  });

  it('a failed Netlify deploy is reported, never called live, and the lease is let go', async () => {
    const { db, nf, deps } = rig();
    nf.states = ['processing', 'error'];
    const r = await handle(post('publish', { team: TEAM, title: 'X', html: '<p>x</p>' }), deps);
    assert.equal(r.body['live'], false);
    assert.match(String(r.body['deployError']), /build exploded/);
    assert.equal(db.lease, null);
    assert.equal(db.deployedGen, 0);
  });

  it('a deploy still processing at the deadline: not live, says how to finish, sync finishes it', async () => {
    const { db, nf, deps } = rig();
    nf.states = ['processing'];
    const r = await handle(post('publish', { team: TEAM, title: 'X', html: '<p>x</p>' }), deps);
    assert.equal(r.body['live'], false);
    assert.match(String(r.body['deployError']), /ran out of time; \/sync redeploys it/);
    assert.equal(db.deployedGen, 0, 'never marked deployed on a guess');
    assert.equal(db.lease, null);
    nf.states = ['ready'];
    const s = await handle(post('sync', { team: TEAM }), deps);
    assert.equal(s.status, 200);
    assert.equal(s.body['current'], true);
    assert.equal(db.deployedGen, db.wanted);
  });

  it('another run holding the lease past the wait: stored, NOT live, and the answer SAYS it is queued', async () => {
    const { db, nf, deps } = rig();
    db.lease = { holder: 'someone-else', until: Date.now() + 600_000 };
    const r = await handle(post('publish', { team: TEAM, title: 'X', html: '<p>x</p>' }), deps);
    assert.equal(r.status, 200);
    assert.equal(r.body['live'], false);
    assert.match(String(r.body['deployError']), /queued behind another deploy run.*generation 0 of 1.*\/sync/);
    assert.equal(nf.deploys.length, 0, 'no second concurrent deploy');
    assert.equal(db.lease?.holder, 'someone-else', 'the other run keeps its lease');
    db.lease = null;
    assert.equal(await drive(deps, 5_000), null);
    assert.equal(db.deployedGen, 1);
  });

  it('a holder that finishes WITHOUT seeing this publish: the waiting run takes over and deploys it (no page left behind)', async () => {
    const { db, nf, deps } = rig();
    db.lease = { holder: 'finishing-run', until: Date.now() + 600_000 };
    // The other run lets go after the waiter's first poll -- having deployed nothing of ours.
    const realSleep = deps.sleep!;
    let polls = 0;
    (deps as { sleep: (ms: number) => Promise<void> }).sleep = async (ms) => {
      if (++polls === 2) db.lease = null;
      await realSleep(ms);
    };
    const r = await handle(post('publish', { team: TEAM, title: 'Late', html: '<p>late</p>' }), deps);
    assert.equal(r.body['live'], true, JSON.stringify(r.body));
    assert.equal(nf.deploys.length, 1);
    assert.equal(db.deployedGen, 1);
  });

  it('a run that loses its lease mid-deploy stops, never marks the site, and records why', async () => {
    const { db, nf, deps } = rig();
    nf.states = ['processing', 'processing', 'ready'];
    const realGet = nf.fetch;
    nf.fetch = async (input, init) => {
      // Someone else's run takes the (expired) lease while ours polls Netlify.
      if ((init?.method ?? 'GET') === 'GET') db.lease = { holder: 'thief', until: Date.now() + 600_000 };
      return realGet(input, init);
    };
    (deps as { netlify: Netlify }).netlify = new Netlify({ token: 'nf-token', siteId: SITE, api: 'https://nf.test/api/v1', fetch: nf.fetch as typeof fetch });
    const r = await handle(post('publish', { team: TEAM, title: 'X', html: '<p>x</p>' }), deps);
    assert.equal(r.body['live'], false);
    assert.match(String(r.body['deployError']), /lost the deploy lease/);
    assert.equal(db.deployedGen, 0);
    assert.match(String(db.lastError), /lost the deploy lease/, 'recorded although the lease was gone');
  });

  it('once the page is committed the answer is 200 with its link, even when the site state cannot be read', async () => {
    const { db, deps } = rig();
    let calls = 0;
    const site = db.site.bind(db);
    db.site = async () => {
      if (++calls >= 1) throw new DbError('pages_site: could not reach the database', null);
      return site();
    };
    const r = await handle(post('publish', { team: TEAM, title: 'Kept', html: '<p>k</p>' }), deps);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.match(String(r.body['url']), /\/p\/kept-[a-z2-7]{16}\/$/);
    assert.equal(r.body['live'], false);
    assert.match(String(r.body['deployError']), /could not reach the database/);
  });

  it('status hides an old error once the site is current', async () => {
    const { db, deps } = rig();
    db.lastError = 'an old failure';
    const s = await handle(post('status', { team: TEAM }), deps);
    assert.equal(s.body['current'], true);
    assert.equal(s.body['lastError'], null);
  });

  it('the holder picks up a publish that landed during its deploy (a later round)', async () => {
    const { db, nf, deps } = rig();
    await db.publish({ user: ALICE, team: TEAM, slug: 'first-aaaaaaaaaaaaaaaa', isNew: true, title: 'A', html: '<p>a</p>', sha1: h1('<p>a</p>'), byName: '', model: '', localId: '' });
    const realGet = nf.fetch;
    let injected = false;
    nf.fetch = async (input, init) => {
      if (!injected && (init?.method ?? 'GET') === 'GET') {
        injected = true;
        await db.publish({ user: BOB, team: TEAM, slug: 'second-bbbbbbbbbbbbbbbb', isNew: true, title: 'B', html: '<p>b</p>', sha1: h1('<p>b</p>'), byName: '', model: '', localId: '' });
      }
      return realGet(input, init);
    };
    nf.states = ['processing', 'ready'];
    (deps as { netlify: Netlify }).netlify = new Netlify({ token: 'nf-token', siteId: SITE, api: 'https://nf.test/api/v1', fetch: nf.fetch as typeof fetch });
    assert.equal(await drive(deps, 30_000), null);
    assert.equal(db.deployedGen, 2);
    assert.ok(nf.deploys.at(-1)!.files['/p/second-bbbbbbbbbbbbbbbb/index.html'] !== undefined);
  });

  it('unpublish takes the page out of the next deploy', async () => {
    const { nf, deps } = rig();
    const a = await handle(post('publish', { team: TEAM, title: 'Gone soon', html: '<p>g</p>' }), deps);
    const slug = String(a.body['slug']);
    const u = await handle(post('unpublish', { team: TEAM, slug }), deps);
    assert.equal(u.status, 200, JSON.stringify(u.body));
    assert.equal(u.body['offline'], true);
    assert.equal(nf.deploys.at(-1)!.files[`/p/${slug}/index.html`], undefined);
  });

  it('a page whose HTML is missing from the cloud fails the deploy loudly', async () => {
    const { db, deps } = rig();
    await db.publish({ user: ALICE, team: TEAM, slug: 'lost-aaaaaaaaaaaaaaaa', isNew: true, title: 'L', html: '<p>l</p>', sha1: h1('<p>l</p>'), byName: '', model: '', localId: '' });
    db.html_.clear();
    const err = await drive(deps, 5_000);
    assert.match(String(err), /is not in the cloud/);
    assert.equal(db.deployedGen, 0);
  });

  it('refusals: no token 401, refused token 401, auth down 503, bad team 400, non-member 403, bad body 400, big page 413', async () => {
    const { deps } = rig();
    const noTok = await handle({ method: 'POST', route: 'list', header: () => null, body: '{}' }, deps);
    assert.equal(noTok.status, 401);
    assert.equal((await handle(post('list', { team: TEAM }, 'tok-nobody'), deps)).status, 401);
    assert.equal((await handle(post('list', { team: TEAM }, 'tok-down'), deps)).status, 503);
    assert.equal((await handle(post('list', { team: 'nope' }), deps)).status, 400);
    assert.equal((await handle(post('list', { team: 'cccccccc-3333-4333-8333-cccccccccccc' }), deps)).status, 403);
    assert.equal((await handle({ ...post('list', {}), body: '[1]' }, deps)).status, 400);
    assert.equal((await handle(post('publish', { team: TEAM, title: '', html: '<p>x</p>' }), deps)).status, 400);
    assert.equal((await handle(post('publish', { team: TEAM, title: 'x', html: '   ' }), deps)).status, 400);
    assert.equal((await handle(post('publish', { team: TEAM, title: 'x', html: 'a'.repeat(2 * 1024 * 1024 + 1) }), deps)).status, 413);
    assert.equal((await handle(post('publish', { team: TEAM, title: 'x', html: '<p>x</p>', slug: '../etc' }), deps)).status, 400);
    assert.equal((await handle({ ...post('list', { team: TEAM }), method: 'GET' }, deps)).status, 405);
  });

  it('list carries each page link', async () => {
    const { deps } = rig();
    const a = await handle(post('publish', { team: TEAM, title: 'Listed', html: '<p>l</p>' }), deps);
    const l = await handle(post('list', { team: TEAM }), deps);
    const rows = l.body['pages'] as { slug: string; url: string }[];
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.url, `${BASE}/p/${String(a.body['slug'])}/`);
  });

  it('sha1 matches Node for non-ASCII content (the hash Netlify checks the upload against)', async () => {
    const s = '<p>Šđč — ✓ 😀</p>';
    assert.equal(await sha1(s), h1(s));
  });

  it('the Netlify client refuses to be built for a value that is not a site id', () => {
    assert.throws(() => new Netlify({ token: 't', siteId: '../accounts' }), /not a site id/);
    assert.throws(() => new Netlify({ token: '', siteId: SITE }), /empty/);
  });
});
