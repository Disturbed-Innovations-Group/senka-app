/**
 * Public read-only links: what leaves (and what never does), and the life of a
 * link against a real daemon -- preview, create, open, update, end, turn off,
 * delete the session -- plus the online half against a fake team cloud.
 */

import { strict as assert } from 'node:assert';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';

import { renderSharedChatHtml } from './chat-share-page.ts';
import { CloudError } from './cloud.ts';
import { Daemon } from './daemon.ts';
import { PageStore, pageTools } from './pages.ts';
import { OnlinePages, type OnlineCloud } from './pages-online.ts';
import { publicLinkRoute, sweepExpired } from './public-link.ts';
import { redactForPublicLink } from './share-redact.ts';
import { Store, type Record_ } from './state.ts';

const temps: string[] = [];
const closers: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const c of closers.splice(0)) await c();
  for (const d of temps.splice(0)) await rm(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

async function temp(): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), 'senka-link-'));
  temps.push(d);
  return d;
}

const at = (n: number): string => `2026-12-01T10:00:${String(n).padStart(2, '0')}.000Z`;
const TITLE = 'Zebrafinch tajni projekat';

/** Two turns, with everything that must stay home between the words that may leave. */
const turns: Record_[] = [
  { t: 'user', at: at(1), text: 'Zašto pada C:\\Users\\Ana\\klijent\\refund.ts? Piši na pera.peric@example.com' },
  { t: 'assistant', at: at(2), provider: 'claude', text: 'NARRATION between tool calls' },
  { t: 'tool', at: at(3), provider: 'claude', name: 'read_file', input: { path: 'TOOLINPUT.ts' }, callId: 'c1' },
  { t: 'result', at: at(4), ok: true, detail: 'TOOLOUTPUT', callId: 'c1' },
  { t: 'plan', at: at(5), provider: 'claude', steps: [{ id: '1', text: 'Pročitaj refund', state: 'done', note: 'PLANNOTE' }] },
  {
    t: 'outcome',
    at: at(6),
    provider: 'claude',
    status: 'done',
    report:
      'Popravljeno <script>alert(1)</script>. Vidi [stranu](/p/abc?t=PAGEKEY), http://127.0.0.1:7777/dl/x?s=SIG, ' +
      'https://primer.rs/a?token=QUERYKEY, https://strane.test/c/abcdefghijklmnopqrstuvwxyz/ strane.test/c/zyxwvutsrqponmlkjihgfedcba i `handlers[name](arg)`. <!-- senka:action {"label":"HIDDEN"} -->',
  },
  { t: 'outcome', at: at(7), provider: 'merge', status: 'merge-landed', report: 'DELIVERYNOTE' },
  { t: 'user', at: at(8), text: 'Commit the work on this branch. Stage each file by name (…)', by: 'auto-commit' },
  { t: 'outcome', at: at(9), provider: 'claude', status: 'done', report: 'COMMITREPORT' },
  { t: 'user', at: at(10), text: 'DRUGOPITANJE' },
  { t: 'outcome', at: at(11), provider: 'claude', status: 'done', report: 'DRUGIODGOVOR' },
];

const NEVER = ['NARRATION', 'TOOLINPUT', 'TOOLOUTPUT', 'PLANNOTE', 'DELIVERYNOTE', 'COMMITREPORT', 'Commit the work', 'PAGEKEY', 'SIG', 'QUERYKEY', 'abcdefghijklmnopqrstuvwxyz', 'zyxwvutsrqponmlkjihgfedcba', '127.0.0.1', 'HIDDEN', 'pera.peric', 'Ana', 'klijent', TITLE, 'Zebrafinch'];

describe('what a public link carries', () => {
  it('only the person\'s messages, the answers and the plan steps', () => {
    const red = redactForPublicLink(turns)!;
    assert.deepEqual(red.records.map((r) => r.t), ['user', 'plan', 'assistant', 'user', 'assistant']);
    const html = renderSharedChatHtml(red.records, { sharedAt: at(20), redactedCount: red.redactedCount });
    for (const gone of NEVER) assert.ok(!html.includes(gone), `${gone} left`);
    for (const kept of ['[email]', 'refund.ts', 'Popravljeno', 'Pročitaj refund', 'https://primer.rs/a', 'DRUGIODGOVOR', 'handlers[name](arg)']) assert.ok(html.includes(kept), `${kept} missing`);
    assert.ok(!html.includes('<script'), 'a message cannot bring its own script');
    assert.match(html, /<meta name="robots" content="noindex, nofollow, noarchive">/);
    assert.match(html, /<title>Conversation from Senka<\/title>/);
    assert.ok(red.redactedCount >= 4, String(red.redactedCount));
  });

  it('up to a message: that turn is the last; an unknown message shares nothing', () => {
    const red = redactForPublicLink(turns, { untilAt: at(1) })!;
    assert.ok(!JSON.stringify(red.records).includes('DRUGOPITANJE'));
    assert.ok(JSON.stringify(red.records).includes('Popravljeno'));
    assert.equal(redactForPublicLink(turns, { untilAt: 'nope' }), null);
  });

  it('the renderer refuses any other kind of record', () => {
    assert.throws(() => renderSharedChatHtml([turns[2]!], { sharedAt: at(1), redactedCount: 0 }), /may not carry/);
  });
});

async function session(stateRoot: string): Promise<string> {
  const store = new Store(stateRoot);
  const created = await store.create(TITLE, stateRoot, []);
  const id = typeof created === 'string' ? created : (created as { id: string }).id;
  for (const r of turns) await store.append(id, r);
  return id;
}

async function boot(): Promise<{ base: string; stateRoot: string; pages: PageStore; id: string }> {
  const stateRoot = await temp();
  const id = await session(stateRoot);
  const up = await new Daemon({ port: 0, stateRoot, system: 't', providers: [] }).start();
  closers.push(up.close);
  return { base: `http://127.0.0.1:${String(up.port)}`, stateRoot, pages: new PageStore(join(stateRoot, 'pages')), id };
}

async function api(base: string, path: string, method = 'GET', body?: unknown): Promise<{ status: number; body: Record<string, any> }> {
  const res = await fetch(base + path, { method, ...(body !== undefined ? { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } } : {}) });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

describe('the life of a public link (local)', () => {
  it('preview writes nothing; create, open, update, turn off', async () => {
    const { base, pages, id } = await boot();
    const route = `/api/session/${id}/public-link`;

    const preview = await api(base, route, 'POST', {});
    assert.equal(preview.status, 200, JSON.stringify(preview.body));
    assert.equal(preview.body['preview'], true);
    assert.equal((await pages.list()).pages.length, 0);
    assert.equal((await api(base, route, 'POST', { confirm: true, digest: 'of something else' })).status, 409);
    assert.equal((await api(base, route, 'POST', { confirm: true, untilAt: at(1), digest: preview.body['digest'] })).status, 409, 'previewed the whole, asked for a part');

    const made = await api(base, route, 'POST', { confirm: true, days: 0, untilAt: at(1) });
    assert.equal(made.status, 200, JSON.stringify(made.body));
    const share = String(made.body['link'].share);
    assert.equal(made.body['link'].expiresAt, null);
    const open = await fetch(base + share);
    assert.equal(open.status, 200);
    assert.match(open.headers.get('x-robots-tag') ?? '', /noindex/);
    assert.match(open.headers.get('content-security-policy') ?? '', /^sandbox allow-popups; default-src 'none'/);
    assert.equal(open.headers.get('cache-control'), 'no-store');
    assert.ok(!(await open.text()).includes('DRUGIODGOVOR'));

    const [path, query] = share.split('?') as [string, string];
    assert.equal((await fetch(`${base}${path}`, { headers: { origin: 'null' } })).status, 404, 'no token');
    assert.equal((await fetch(`${base}${path}?t=wrong`, { headers: { origin: 'null' } })).status, 404);
    assert.equal((await fetch(`${base}${path}/v1?${query}`)).status, 404, 'no old versions');
    assert.equal((await fetch(`${base}${path}/data?${query}`)).status, 404, 'no page data');

    // Neither the page list, the model's list nor the page delete reaches it.
    const meta = (await pages.list()).pages[0]!;
    assert.equal((await api(base, '/api/pages')).body['pages'].length, 0);
    assert.ok(!(await pageTools(pages, { actor: 'claude' }, () => null).run('list_pages', {})).text.includes(meta.id));
    assert.equal((await api(base, `/api/pages/${meta.id}`, 'DELETE')).status, 400);
    await assert.rejects(pages.publish({ id: meta.id, title: 'x', html: '<p>x</p>' }, { actor: 'claude' }), /public conversation link/);
    await assert.rejects(pages.copy(meta.id, { actor: 'owner' }), /no page/, 'a copy would outlive the link');

    const updated = await api(base, route, 'POST', { confirm: true });
    assert.equal(updated.body['link'].share, share, 'same address');
    assert.ok((await (await fetch(base + share)).text()).includes('DRUGIODGOVOR'));
    const listed = (await api(base, '/api/public-links')).body['links'];
    assert.equal(listed.length, 1);
    assert.equal(listed[0].sessionTitle, TITLE);

    // No team: no online link, said before anything is written or sent.
    const online = await api(base, route, 'POST', { confirm: true, online: true });
    assert.equal(online.status, 409, JSON.stringify(online.body));
    assert.equal((await api(base, route)).body['team'], false);

    assert.equal((await api(base, route, 'DELETE')).status, 200);
    assert.equal((await fetch(base + share)).status, 404);
  });

  it('an end date: 404 once past, and the sweep removes it', async () => {
    const { base, stateRoot, pages, id } = await boot();
    const made = await api(base, `/api/session/${id}/public-link`, 'POST', { confirm: true, days: 7 });
    const share = String(made.body['link'].share);
    const end = Date.parse(made.body['link'].expiresAt);
    assert.ok(Math.abs(end - Date.now() - 7 * 86_400_000) < 60_000);
    assert.equal((await fetch(base + share)).status, 200);

    const quiet = new OnlinePages({ status: () => ({}), invoke: async () => assert.fail('no cloud call') } as unknown as OnlineCloud);
    await sweepExpired(pages, quiet, () => {}, end - 1000);
    assert.equal((await pages.list()).pages.length, 1);

    const file = join(stateRoot, 'pages', (await pages.list()).pages[0]!.id, 'meta.json');
    const meta = JSON.parse(await readFile(file, 'utf8'));
    meta.chat.expiresAt = new Date(Date.now() - 1000).toISOString();
    await writeFile(file, JSON.stringify(meta));
    assert.equal((await fetch(base + share)).status, 404);
    await sweepExpired(pages, quiet, () => {});
    assert.equal((await pages.list()).pages.length, 0);
  });

  it('deleting the session turns the link off', async () => {
    const { base, pages, id } = await boot();
    const share = String((await api(base, `/api/session/${id}/public-link`, 'POST', { confirm: true, days: 30 })).body['link'].share);
    assert.equal((await api(base, `/api/session/${id}`, 'DELETE')).status, 200);
    assert.equal((await fetch(base + share)).status, 404);
    assert.equal((await pages.list()).pages.length, 0);
  });
});

/** A signed-in member's cloud, as far as OnlinePages uses it. */
function fakeCloud() {
  const state = { calls: [] as string[], sent: [] as Record<string, any>[], live: new Map<string, string>(), supports: true, down: false, team: '11111111-1111-4111-8111-111111111111', loseAnswer: false, slowSite: false };
  const cloud = {
    status: () => ({ configured: true, signedIn: true, teamId: state.team }),
    invoke: async (route: string, body: Record<string, any>) => {
      const op = route.split('/')[1]!;
      state.calls.push(op);
      if (state.down) throw new Error('offline');
      if (op === 'status') return state.supports ? { chatShare: true } : {};
      if (op === 'sync') return { current: !state.slowSite };
      if (op === 'publish') {
        state.sent.push(body);
        const slug = String(body['slug'] ?? 'abcdefghijklmnopqrstuvwxyz');
        state.live.set(slug, String(body['localId']));
        if (state.loseAnswer) throw new Error('timed out');
        return { slug, url: `https://pages.test/c/${slug}/`, version: state.sent.length, live: true };
      }
      if (op === 'list') return { pages: [...state.live].map(([slug, local_id]) => ({ slug, local_id })) };
      if (op === 'unpublish') {
        if (!state.live.delete(String(body['slug']))) throw new CloudError('no such page', 404);
        return { offline: !state.slowSite };
      }
      throw new Error(`no fake ${op}`);
    },
  } as unknown as OnlineCloud;
  return { state, online: new OnlinePages(cloud) };
}

async function direct() {
  const stateRoot = await temp();
  const id = await session(stateRoot);
  const pages = new PageStore(join(stateRoot, 'pages'));
  const sessions = new Store(stateRoot);
  const cloud = fakeCloud();
  const call = (method: string, body: Record<string, unknown> = {}) =>
    publicLinkRoute(method, `/api/session/${id}/public-link`, async () => body, { pages, online: cloud.online, sessions });
  return { pages, call, id, ...cloud };
}

describe('the online half', () => {
  it('goes up as a conversation link, an update follows it, turning off takes it down', async () => {
    const { pages, call, state } = await direct();
    assert.equal((await call('POST', {})).status, 200);
    assert.deepEqual(state.calls, [], 'a preview sends nothing');

    const made = await call('POST', { confirm: true, online: true, days: 7 });
    assert.equal(made.status, 200, JSON.stringify(made.body));
    assert.equal(state.sent[0]!['kind'], 'chat-share');
    assert.equal(state.sent[0]!['title'], 'Conversation from Senka');
    assert.ok(Date.parse(state.sent[0]!['expiresAt']) > Date.now());
    for (const gone of NEVER) assert.ok(!JSON.stringify(state.sent[0]).includes(gone), `${gone} sent`);

    await call('POST', { confirm: true });
    assert.equal(state.sent.length, 2, 'the online copy is updated without being asked again');

    // Taken offline from the Pages panel: the next update stays local.
    const id = (await pages.list()).pages[0]!.id;
    await pages.setOnline(id, null);
    state.live.clear();
    await call('POST', { confirm: true });
    assert.equal(state.sent.length, 2, 'not put back online by itself');
    assert.equal((await call('POST', { confirm: true, online: true })).status, 200);

    assert.equal((await call('DELETE')).status, 200);
    assert.equal(state.live.size, 0);
    assert.equal((await pages.list()).pages.length, 0);
  });

  it('a site that has not dropped the copy yet: the record stays until it has', async () => {
    const { pages, call, state, online } = await direct();
    await call('POST', { confirm: true, online: true });
    state.slowSite = true;
    const off = await call('DELETE');
    assert.equal(off.body['offline'], false);
    const left = (await pages.list()).pages[0]!;
    assert.equal(left.chat!.off, true);
    assert.equal((await call('POST', { confirm: true, days: 7 })).status, 409, 'not revived by an update');
    await sweepExpired(pages, online, () => {});
    assert.equal((await pages.list()).pages.length, 1, 'the cloud row is gone but the site is behind');
    state.slowSite = false;
    await sweepExpired(pages, online, () => {});
    assert.equal((await pages.list()).pages.length, 0);
  });

  it('another team, or a site that is behind, is never proof that the copy is down', async () => {
    const { pages, call, state } = await direct();
    state.loseAnswer = true;
    await call('POST', { confirm: true, online: true });
    const mine = state.team;
    state.team = '22222222-2222-4222-8222-222222222222';
    const elsewhere = await call('DELETE');
    assert.equal(elsewhere.status, 409);
    assert.match(String(elsewhere.body['error']), /another team/);
    assert.equal(state.live.size, 1);
    assert.equal((await pages.list()).pages[0]!.chat!.off, true, 'closed here at once, and still listed');

    // Back on its team, the cloud already dropped the row (past its end) but the site was not redeployed.
    state.team = mine;
    state.live.clear();
    state.slowSite = true;
    assert.equal((await call('DELETE')).body['offline'], false);
    assert.equal((await pages.list()).pages.length, 1);
    state.slowSite = false;
    assert.equal((await call('DELETE')).body['offline'], true);
    assert.equal((await pages.list()).pages.length, 0);
  });

  it('a link still being written cannot be turned off under its feet', async () => {
    const { call } = await direct();
    const first = call('POST', { confirm: true, online: true });
    assert.equal((await call('DELETE')).status, 409);
    assert.equal((await first).status, 200);
  });

  it('a gateway that does not know conversation links gets nothing', async () => {
    const { pages, call, state } = await direct();
    state.supports = false;
    const r = await call('POST', { confirm: true, online: true });
    assert.equal(r.status, 503);
    assert.equal(state.sent.length, 0);
    assert.equal((await pages.list()).pages.length, 0, 'nothing written, so nothing to turn off later');
  });

  it('a lost publish answer is still taken down, and a failed take-down keeps the record', async () => {
    const { pages, call, state } = await direct();
    state.loseAnswer = true;
    assert.equal((await call('POST', { confirm: true, online: true })).status, 502);
    assert.equal(state.live.size, 1);
    state.down = true;
    await assert.rejects(call('DELETE'), /offline/);
    assert.equal((await pages.list()).pages.length, 1, 'still listed, so it can be turned off later');
    state.down = false;
    assert.equal((await call('DELETE')).status, 200);
    assert.equal(state.live.size, 0);
  });
});
