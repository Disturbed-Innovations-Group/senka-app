/**
 * Published pages: the store, the Markdown converter, the policy, and the
 * HTTP surface against a real running daemon.
 *
 * The header test asserts LITERAL strings, not the exported constant: a test
 * that compared PAGE_HEADERS with itself would pass the day someone added
 * `allow-same-origin` -- the one change that hands a model-written page the
 * owner's token.
 */

import { strict as assert } from 'node:assert';
import { mkdir, mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';

import { Daemon } from './daemon.ts';
import { decide, type PolicyContext } from './policy.ts';
import { invite, markOwner } from './people.ts';
import { DATA_MAX_BYTES, PAGE_MAX_BYTES, PageStore, answerPageCall, markdownToHtml, pageTools, withClient } from './pages.ts';

const temps: string[] = [];
const closers: (() => Promise<void>)[] = [];

async function temp(): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), 'senka-pages-'));
  temps.push(d);
  return d;
}

afterEach(async () => {
  for (const c of closers.splice(0)) await c();
  for (const d of temps.splice(0)) await rm(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

async function boot(opts: { bind?: string; token?: string } = {}): Promise<{ base: string; stateRoot: string; store: PageStore }> {
  const stateRoot = await temp();
  return bootAt(stateRoot, opts);
}

async function bootAt(stateRoot: string, opts: { bind?: string; token?: string } = {}): Promise<{ base: string; stateRoot: string; store: PageStore }> {
  const d = new Daemon({
    port: 0,
    stateRoot,
    system: 't',
    providers: [],
    ...(opts.bind !== undefined ? { bind: opts.bind } : {}),
    ...(opts.token !== undefined ? { token: opts.token } : {}),
  });
  const up = await d.start();
  closers.push(up.close);
  return { base: `http://${opts.bind ?? '127.0.0.1'}:${String(up.port)}`, stateRoot, store: new PageStore(join(stateRoot, 'pages')) };
}

function lanAddress(): string | undefined {
  return Object.values(networkInterfaces())
    .flat()
    .find((i) => i !== undefined && i.family === 'IPv4' && !i.internal)?.address;
}

const owner = { actor: 'owner', session: 's-1' };

// ------------------------------------------------------------------ markdown

describe('markdownToHtml', () => {
  it('renders headings, emphasis, code, links and escapes HTML', () => {
    const h = markdownToHtml('# Title\n\nSome **bold** and *it* and `a<b>` and [x](https://e.com/?a=1&b=2).\n\n<script>alert(1)</script>');
    assert.match(h, /<h1>Title<\/h1>/);
    assert.match(h, /<strong>bold<\/strong>/);
    assert.match(h, /<em>it<\/em>/);
    assert.match(h, /<code>a&lt;b&gt;<\/code>/);
    assert.match(h, /<a href="https:\/\/e\.com\/\?a=1&amp;b=2">x<\/a>/);
    assert.doesNotMatch(h, /<script>/);
    assert.match(h, /&lt;script&gt;/);
  });

  it('drops javascript: links', () => {
    const h = markdownToHtml('[click](javascript:alert(1))');
    assert.doesNotMatch(h, /href="javascript/i);
  });

  it('renders lists, task lists, nested lists and ordered starts', () => {
    const h = markdownToHtml('- one\n- [x] done\n- [ ] open\n  - nested\n\n3. c\n4. d');
    assert.match(h, /<ul dir="auto">\n<li>one<\/li>/);
    assert.match(h, /<li class="task"><input type="checkbox" disabled checked> done<\/li>/);
    assert.match(h, /<li class="task"><input type="checkbox" disabled> open\n<ul dir="auto">\n<li>nested<\/li>\n<\/ul><\/li>/);
    assert.match(h, /<ol dir="auto" start="3">\n<li>c<\/li>\n<li>d<\/li>\n<\/ol>/);
  });

  it('Arabic passes through letter for letter, and its list takes its side from its own text', () => {
    const h = markdownToHtml('## الخطة\n\n1. افتح الملف `app.js`\n2. **شغّل** الاختبارات');
    assert.equal(h, '<h2>الخطة</h2>\n<ol dir="auto">\n<li>افتح الملف <code>app.js</code></li>\n<li><strong>شغّل</strong> الاختبارات</li>\n</ol>');
  });

  it('renders fenced code verbatim and escaped', () => {
    const h = markdownToHtml('```ts\nconst a = 1 < 2 && **x**;\n```');
    assert.equal(h, '<pre><code class="language-ts">const a = 1 &lt; 2 &amp;&amp; **x**;</code></pre>');
  });

  it('renders tables with alignment', () => {
    const h = markdownToHtml('| Task | Who |\n|:-----|---:|\n| a | Ana |\n| b | Marko |');
    assert.match(h, /<thead><tr><th style="text-align:left">Task<\/th><th style="text-align:right">Who<\/th><\/tr><\/thead>/);
    assert.match(h, /<tr><td style="text-align:left">b<\/td><td style="text-align:right">Marko<\/td><\/tr>/);
  });

  it('renders quotes, rules and paragraphs', () => {
    const h = markdownToHtml('> quoted\n\n---\n\nline one\nline two');
    assert.match(h, /<blockquote>\n<p>quoted<\/p>\n<\/blockquote>/);
    assert.match(h, /<hr>/);
    assert.match(h, /<p>line one\nline two<\/p>/);
  });
});

// --------------------------------------------------------------------- store

describe('PageStore', () => {
  it('publishes, adds versions under the same id, and records who', async () => {
    const store = new PageStore(join(await temp(), 'pages'));
    const a = await store.publish({ title: 'Plan', markdown: '# v1' }, owner);
    assert.equal(a.version.n, 1);
    assert.match(a.meta.id, /^plan-[0-9a-f]{6}$/);
    assert.ok(Buffer.from(a.meta.token, 'base64url').length >= 16, 'share token has at least 128 bits');
    const b = await store.publish({ title: 'Plan 2', html: '<p>v2</p>', id: a.meta.id }, { actor: 'Korisnik', session: 's-2', owner: true });
    assert.equal(b.version.n, 2);
    assert.equal(b.meta.token, a.meta.token, 'the share link survives a new version');
    assert.equal(b.meta.title, 'Plan 2');
    assert.deepEqual(b.meta.createdBy, { actor: 'owner', session: 's-1' });
    assert.equal(b.meta.versions[1]?.by, 'Korisnik');
    assert.match((await store.html(a.meta.id, 1))?.html ?? '', /<h1>v1<\/h1>/);
    assert.equal((await store.html(a.meta.id))?.html, '<p>v2</p>');
    assert.equal(await store.html(a.meta.id, 3), null);
  });

  it("only a page's author adds versions; the owner and Senka may write any page", async () => {
    const store = new PageStore(join(await temp(), 'pages'));
    const mine = await store.publish({ title: 'Owner', html: '<p>1</p>' }, owner);
    await assert.rejects(store.publish({ title: 'Mine now', html: '<p>x</p>', id: mine.meta.id }, { actor: 'Ana' }), (e: Error & { status?: number }) => e.status === 403 && /copy_page/.test(e.message));
    assert.equal((await store.meta(mine.meta.id))?.versions.length, 1, 'nothing was written');
    const ana = await store.publish({ title: 'Ana', html: '<p>1</p>' }, { actor: 'Ana' });
    assert.equal((await store.publish({ title: 'Ana', html: '<p>2</p>', id: ana.meta.id }, { actor: 'Ana' })).version.n, 2);
    await assert.rejects(store.publish({ title: 'B', html: '<p>x</p>', id: ana.meta.id }, { actor: 'Boris' }), /belongs to Ana/);
    assert.equal((await store.publish({ title: 'Ana', html: '<p>3</p>', id: ana.meta.id }, { actor: 'senka' })).version.n, 3);
    assert.equal((await store.publish({ title: 'Ana', html: '<p>4</p>', id: ana.meta.id }, { actor: 'Korisnik', owner: true })).version.n, 4);
  });

  it('a copy is a separate page: new id and token, the copier as author, no history, no online link, no data unless asked', async () => {
    const dir = await temp();
    const work = join(dir, 'work');
    await mkdir(work, { recursive: true });
    await writeFile(join(work, 'model.glb'), 'glb-bytes');
    const store = new PageStore(join(dir, 'pages'));
    const src = await store.publish({ title: 'Poll', html: '<p>v1</p>', data: { votes: 3 } }, owner);
    await store.publish({ title: 'Poll', html: '<p>v2 <a href="senka-file:model.glb">m</a></p>', id: src.meta.id, files: ['model.glb'] }, owner, work);
    await store.setOnline(src.meta.id, { slug: 'poll-x', url: 'https://example.test/poll-x', version: 1, localVersion: 2, at: 'now', live: true });

    const c = await store.copy(src.meta.id, { actor: 'Ana', session: 's-ana' });
    assert.notEqual(c.meta.id, src.meta.id);
    assert.notEqual(c.meta.token, src.meta.token);
    assert.equal(c.meta.title, 'Poll (copy)');
    assert.deepEqual(c.meta.createdBy, { actor: 'Ana', session: 's-ana' });
    assert.equal(c.meta.versions.length, 1);
    assert.equal(c.meta.versions[0]?.by, 'Ana');
    assert.equal(c.meta.online, undefined, 'the original\'s online link is not inherited');
    assert.equal((await store.html(c.meta.id))?.html, (await store.html(src.meta.id))?.html, 'the latest version');
    assert.deepEqual((await store.data(c.meta.id)).data, {}, 'viewers\' data stays behind by default');
    assert.equal(JSON.stringify(c.meta).includes(src.meta.token), false);

    // Changing the copy leaves the original alone; the copier may write the copy.
    await store.publish({ title: 'Poll (copy)', html: '<p>mine</p>', id: c.meta.id }, { actor: 'Ana' });
    await store.change(c.meta.id, { action: 'set', key: 'votes', value: 99 });
    assert.equal((await store.data(src.meta.id)).data['votes'], 3);
    assert.equal((await store.meta(src.meta.id))?.versions.length, 2);

    // Files are the copy's own: still there after the original is deleted.
    await store.remove(src.meta.id);
    const f = await store.file(c.meta.id, 'model.glb');
    assert.equal(await readFile(f?.path ?? '', 'utf8'), 'glb-bytes');

    const withData = await store.publish({ title: 'D', html: '<p>d</p>', data: { a: 1 } }, owner);
    const cd = await store.copy(withData.meta.id, { actor: 'Ana' }, { title: 'Mine', withData: true });
    assert.equal(cd.meta.title, 'Mine');
    assert.deepEqual((await store.data(cd.meta.id)).data, { a: 1 });
    await assert.rejects(store.copy('no-such-page', { actor: 'Ana' }), (e: Error & { status?: number }) => e.status === 404);
  });

  it('two concurrent publishes of one id become two versions, not two v2s', async () => {
    const store = new PageStore(join(await temp(), 'pages'));
    const a = await store.publish({ title: 'X', html: 'a', id: 'x' }, owner);
    const [b, c] = await Promise.all([store.publish({ title: 'X', html: 'b', id: a.meta.id }, owner), store.publish({ title: 'X', html: 'c', id: 'x' }, owner)]);
    assert.deepEqual([b.version.n, c.version.n].sort(), [2, 3]);
  });

  it('reads page metadata in parallel batches', async () => {
    const store = new PageStore(join(await temp(), 'pages'));
    await Promise.all(['a', 'b', 'c'].map((id) => store.publish({ title: id, html: '<p>x</p>', id }, owner)));
    const meta = store.meta.bind(store);
    let started = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let reached!: () => void;
    const threeReads = new Promise<void>((resolve) => { reached = resolve; });
    store.meta = async (id) => {
      started += 1;
      if (started === 3) reached();
      await gate;
      return meta(id);
    };

    const listed = store.list();
    try {
      await Promise.race([
        threeReads,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('page records were read one at a time')), 1000)),
      ]);
    } finally {
      release();
    }
    assert.equal((await listed).pages.length, 3);
  });

  it('refuses bad input loudly', async () => {
    const store = new PageStore(join(await temp(), 'pages'));
    await assert.rejects(store.publish({ title: '', html: 'x' }, owner), /title/);
    await assert.rejects(store.publish({ title: 't', html: 'x', markdown: 'y' }, owner), /exactly one/);
    await assert.rejects(store.publish({ title: 't' }, owner), /exactly one/);
    await assert.rejects(store.publish({ title: 't', html: 'x', id: '../etc' }, owner), /page id/);
    await assert.rejects(store.publish({ title: 't', html: 'x'.repeat(PAGE_MAX_BYTES + 1) }, owner), /limit/);
    await assert.rejects(store.publish({ title: 't', html: 'x', data: [1] }, owner), /JSON object/);
  });

  it('html_file publishes the file as the page (relative to the work folder) and refuses anything else', async () => {
    const dir = await temp();
    const store = new PageStore(join(dir, 'pages'));
    await writeFile(join(dir, 'tpl.html'), '<!doctype html><p>from file</p>', 'utf8');
    const a = await store.publish({ title: 'T', html_file: 'tpl.html', id: 't' }, owner, dir);
    assert.equal(a.version.source, 'html');
    assert.equal((await store.html('t'))?.html, '<!doctype html><p>from file</p>');
    assert.equal((await store.publish({ title: 'T', html_file: join(dir, 'tpl.html'), id: 't2' }, owner)).version.bytes, a.version.bytes, 'an absolute path needs no work folder');
    await assert.rejects(store.publish({ title: 'T', html_file: 'tpl.html' }, owner), /work folder/);
    await assert.rejects(store.publish({ title: 'T', html_file: join(dir, 'nope.html') }, owner), /not found/);
    await assert.rejects(store.publish({ title: 'T', html_file: join(dir, 'x.txt') }, owner), /\.html/);
    await assert.rejects(store.publish({ title: 'T', html_file: join(dir, '.env.html') }, owner), /secret/);
    await assert.rejects(store.publish({ title: 'T', html_file: 'tpl.html', html: 'x' }, owner, dir), /not both/);
  });

  it('shared data: set, merge, size cap, and no __proto__', async () => {
    const store = new PageStore(join(await temp(), 'pages'));
    const { meta } = await store.publish({ title: 'Tracker', html: '<p>t</p>', data: { items: [] } }, owner);
    assert.deepEqual((await store.data(meta.id)).data, { items: [] });
    const s = await store.change(meta.id, { action: 'set', key: 'done', value: ['a'] });
    assert.deepEqual(s.data, { items: [], done: ['a'] });
    const m = await store.change(meta.id, { action: 'merge', value: { votes: { yes: 1 } } });
    assert.deepEqual(m.data, { items: [], done: ['a'], votes: { yes: 1 } });
    assert.ok(m.rev > s.rev);
    await assert.rejects(store.change(meta.id, { action: 'set', key: 'big', value: 'x'.repeat(DATA_MAX_BYTES) }), /limit/);
    await assert.rejects(store.change(meta.id, { action: 'merge', value: JSON.parse('{"__proto__":{"polluted":1}}') }), /__proto__/);
    assert.equal(({} as Record<string, unknown>)['polluted'], undefined);
    assert.deepEqual((await store.data(meta.id)).data, { items: [], done: ['a'], votes: { yes: 1 } }, 'refused writes changed nothing');
    await assert.rejects(store.data('no-such-page'), /no page/);
  });

  it('the served page carries the client, placed inside <head>, with nothing able to close the script', () => {
    const out = withClient('<html><head><title>t</title></head><body></body></html>', 'p-1', 'tok</script>');
    assert.match(out, /^<html><head><script>/);
    assert.match(out, /window\.senkaPage/);
    assert.equal(out.match(/<\/script>/g)?.length, 2, 'client + image viewer; the token cannot close the client script');
    assert.match(out, /sk-lbx/, 'the served page carries the image viewer');
    assert.match(withClient('<p>bare</p>', 'p', 't'), /^<script>[\s\S]*<\/script><p>bare<\/p><style>[\s\S]*$/);
  });

  it('the image viewer sits at the end of <body>, after the page content', () => {
    const out = withClient('<html><head><title>t</title></head><body><p>x</p></body></html>', 'p-1', 'tok');
    assert.ok(out.indexOf('<p>x</p>') < out.indexOf('<style>'), 'viewer after the content');
    assert.ok(out.indexOf('#sk-lbx') < out.indexOf('</body>'), 'viewer inside the body');
  });

  it("the page's own img rules cannot stretch or crop the picture in the viewer", () => {
    const rule = /#sk-lbx img\{([^}]*)\}/.exec(withClient('<style>img{width:100%;height:auto}</style>', 'p-1', 'tok'))?.[1] ?? '';
    for (const d of ['width:auto', 'height:auto', 'aspect-ratio:auto', 'object-fit:contain']) assert.ok(rule.split(';').includes(`${d}!important`), d);
  });
});

// -------------------------------------------------------------------- policy

describe('policy for page tools', () => {
  const ctx: PolicyContext = { workDir: 'C:\\work\\repo', scope: [] };
  const plan: PolicyContext = { ...ctx, planOnly: true };

  it('plan mode refuses publishing and data writes, and lets listing and reading through', () => {
    assert.equal(decide({ tool: 'publish_page', input: { title: 't', html: 'x' } }, plan).kind, 'deny');
    assert.equal(decide({ tool: 'page_data', input: { id: 'x', action: 'set', key: 'k', value: 1 } }, plan).kind, 'deny');
    assert.equal(decide({ tool: 'page_data', input: { id: 'x', action: 'merge', value: {} } }, plan).kind, 'deny');
    assert.equal(decide({ tool: 'list_pages', input: {} }, plan).kind, 'allow');
    assert.equal(decide({ tool: 'page_data', input: { id: 'x', action: 'get' } }, plan).kind, 'allow');
  });

  it('outside plan mode all three are allowed', () => {
    for (const call of [
      { tool: 'publish_page', input: { title: 't', html: 'x' } },
      { tool: 'page_data', input: { id: 'x', action: 'set', key: 'k', value: 1 } },
      { tool: 'list_pages', input: {} },
    ]) {
      assert.equal(decide(call, ctx).kind, 'allow', call.tool);
    }
  });

  it('the loop path goes through the gate: plan mode stops a publish before anything is written', async () => {
    const root = join(await temp(), 'pages');
    const store = new PageStore(root);
    const tools = pageTools(store, owner, () => null);
    const r = await answerPageCall(tools, 'publish_page', { title: 't', html: 'x' }, plan);
    assert.equal(r.ok, false);
    assert.match(r.text, /Refused by policy: plan mode/);
    assert.deepEqual((await store.list()).pages, []);
    const ok = await answerPageCall(tools, 'publish_page', { title: 't', html: 'x' }, ctx);
    assert.equal(ok.ok, true, ok.text);
    const got = JSON.parse(ok.text) as { id: string; version: number; url: string };
    assert.equal(got.version, 1);
    assert.match(got.url, new RegExp(`^/p/${got.id}\\?t=`));
    const none = await answerPageCall(undefined, 'publish_page', { title: 't', html: 'x' }, ctx);
    assert.match(none.text, /not available/);
  });
});

describe('list_pages tool', () => {
  it('keeps a large library readable and supports title and id lookup', async (t) => {
    const store = new PageStore(join(await temp(), 'pages'));
    const pages = Array.from({ length: 1_544 }, (_, index) => ({
      id: `page-${index}`,
      title: `Published page ${index} ${'račun '.repeat(20)}`,
      token: 'fixture',
      createdAt: new Date(1_800_000_000_000 - index * 1000).toISOString(),
      updatedAt: new Date(1_800_000_000_000 - index * 1000).toISOString(),
      createdBy: { actor: 'owner' },
      versions: [{ n: 1, at: '2026-12-23', by: 'owner', bytes: 12, source: 'html' as const }],
    }));
    t.mock.method(store, 'list', async () => ({ pages, problems: [] }));
    const tools = pageTools(store, owner, () => 'https://senka.test');
    const list = async (input: Record<string, unknown>) => {
      const out = await tools.run('list_pages', input);
      assert.equal(out.ok, true);
      assert.ok(Buffer.byteLength(out.text) < 20_000);
      return JSON.parse(out.text) as { pages: { id: string }[]; total: number; matched: number; nextOffset: number | null };
    };

    const first = await list({});
    assert.equal(first.total, 1_544);
    assert.equal(first.matched, 1_544);
    assert.equal(first.nextOffset, 30);
    assert.equal(first.pages[0]?.id, 'page-0');
    assert.equal((await list({ limit: 2, offset: first.nextOffset })).pages[0]?.id, 'page-30');
    assert.deepEqual((await list({ query: 'PUBLISHED PAGE 1543' })).pages.map((page) => page.id), ['page-1543']);
    const byId = await list({ query: 'page-1543' });
    assert.deepEqual(byId.pages.map((page) => page.id), ['page-1543']);
    assert.equal(byId.nextOffset, null);
  });
});

describe('the agent loop', () => {
  it('offers the page tools only when supplied, and a publish from the model lands with its author', async () => {
    const { runAgentLoop } = await import('./agent-loop.ts');
    const workDir = await temp();
    const store = new PageStore(join(await temp(), 'pages'));
    const seen: string[][] = [];
    let step = 0;
    const provider = {
      id: 'fake',
      capabilities: [] as const,
      async send(_m: unknown, tools: readonly { name: string }[]) {
        seen.push(tools.map((t) => t.name));
        step++;
        if (step === 1) return { text: '', stop: 'tools' as const, toolCalls: [{ id: 'c1', name: 'publish_page', input: { title: 'Loop page', markdown: '- [ ] one' } }] };
        return { text: '', stop: 'tools' as const, toolCalls: [{ id: 'c2', name: 'done', input: { report: 'published' } }] };
      },
    };
    const out = await runAgentLoop({
      system: 't',
      task: 'publish',
      ctx: { workDir, scope: [] },
      provider: provider as never,
      pages: pageTools(store, { actor: 'Ana', session: 's-9' }, () => 'http://host:1'),
    });
    assert.equal(out.status, 'done');
    assert.ok(seen[0]?.includes('publish_page') && seen[0]?.includes('list_pages') && seen[0]?.includes('page_data'));
    const { pages } = await store.list();
    assert.equal(pages[0]?.title, 'Loop page');
    assert.equal(pages[0]?.versions[0]?.by, 'Ana');
    assert.equal(pages[0]?.versions[0]?.session, 's-9');

    const bare: string[][] = [];
    await runAgentLoop({
      system: 't',
      task: 'x',
      ctx: { workDir, scope: [] },
      provider: {
        id: 'fake',
        capabilities: [],
        async send(_m: unknown, tools: readonly { name: string }[]) {
          bare.push(tools.map((t) => t.name));
          return { text: '', stop: 'tools' as const, toolCalls: [{ id: 'd', name: 'done', input: { report: 'ok' } }] };
        },
      } as never,
    });
    assert.equal(bare[0]?.includes('publish_page'), false, 'not offered without the option');
  });
});

// ---------------------------------------------------------------------- http

describe('serving pages', () => {
  it('redirects old morning notifications to the panel without forwarding query parameters', async () => {
    const { base } = await boot();
    const url = `${base}/page/morning-brief`;
    for (const suffix of ['', '?other=1']) {
      const response = await fetch(url + suffix, { redirect: 'manual' });
      assert.equal(response.status, 302);
      assert.equal(response.headers.get('location'), '/?page=morning-brief');
    }
    assert.equal((await fetch(url + '/data', { redirect: 'manual' })).status, 404);
  });

  it('serves the latest and a named version with EXACTLY the sandbox headers', async () => {
    const { base, store } = await boot();
    const { meta } = await store.publish({ title: 'Report', markdown: '# First' }, owner);
    await store.publish({ title: 'Report', markdown: '# Second', id: meta.id }, owner);

    for (const [path, marker] of [[`/p/${meta.id}`, 'Second'], [`/p/${meta.id}/v1`, 'First']] as const) {
      const r = await fetch(`${base}${path}`);
      assert.equal(r.status, 200, path);
      assert.equal(r.headers.get('content-security-policy'), "sandbox allow-scripts allow-forms allow-popups allow-downloads; default-src 'self' 'unsafe-inline' data: blob: https:");
      assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(r.headers.get('referrer-policy'), 'no-referrer');
      assert.equal(r.headers.get('content-type'), 'text/html; charset=utf-8');
      const body = await r.text();
      assert.match(body, new RegExp(`<h1>${marker}</h1>`));
      assert.match(body, /window\.senkaPage/);
    }
    assert.equal((await fetch(`${base}/p/${meta.id}/v9`)).status, 404);
    assert.equal((await fetch(`${base}/p/no-such`)).status, 404);

    const mfRes = await fetch(`${base}/p/${meta.id}/manifest.webmanifest?t=${encodeURIComponent(meta.token)}`, { headers: { origin: 'null' } });
    assert.equal(mfRes.status, 200);
    assert.equal(mfRes.headers.get('content-security-policy'), "sandbox; default-src 'none'");
    assert.equal(mfRes.headers.get('content-type'), 'application/manifest+json; charset=utf-8');
    const mf = (await mfRes.json()) as { id: string; name: string; display: string; start_url: string; scope: string };
    assert.equal(mf.id, `/p/${meta.id}`);
    assert.equal(mf.name, 'Report');
    assert.equal(mf.display, 'standalone');
    assert.equal(mf.scope, `/p/${meta.id}`);
    assert.equal(mf.start_url, `/p/${meta.id}?t=${encodeURIComponent(meta.token)}`);
    assert.equal((await fetch(`${base}/p/${meta.id}/manifest.webmanifest?t=wrong`, { headers: { origin: 'null' } })).status, 404);
  });

  it('a page carries files from the work folder: downloaded by its token only, never a path out of the folder', async () => {
    const { base, store } = await boot();
    const work = await temp();
    await mkdir(join(work, 'out'));
    await writeFile(join(work, 'out', 'Kuca Model.blend'), Buffer.from([0, 1, 2, 3, 255]));
    await writeFile(join(work, 'notes.json'), '{"a":1}');
    await writeFile(join(work, 'evil.html'), '<script>1</script>');
    await writeFile(join(work, '.env.json'), '{}');
    const outside = await temp();
    await writeFile(join(outside, 'x.png'), 'x');

    const tools = pageTools(store, owner, () => null, { workDir: () => work });
    const r = await tools.run('publish_page', { title: 'Model', html: '<a href="senka-file:kuca-model.blend">get</a>', files: ['out/Kuca Model.blend', 'notes.json'] });
    assert.equal(r.ok, true, r.text);
    const out = JSON.parse(r.text) as { id: string; url: string; files: { name: string; link: string }[] };
    assert.deepEqual(out.files.map((f) => f.name), ['kuca-model.blend', 'notes.json']);
    const fileUrl = out.files[0]?.link ?? '';

    const got = await fetch(`${base}${fileUrl}`, { headers: { origin: 'null' } });
    assert.equal(got.status, 200);
    assert.equal(got.headers.get('content-disposition'), 'attachment; filename="kuca-model.blend"');
    assert.equal(got.headers.get('content-type'), 'application/octet-stream');
    assert.equal(got.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(got.headers.get('content-security-policy'), "sandbox; default-src 'none'");
    assert.deepEqual([...new Uint8Array(await got.arrayBuffer())], [0, 1, 2, 3, 255]);

    const page = await (await fetch(`${base}${out.url}`)).text();
    assert.ok(page.includes(`href="${fileUrl}"`), 'senka-file: became the working link');

    const noToken = fileUrl.replace(/\?t=.*/, '');
    assert.equal((await fetch(`${base}${noToken}`, { headers: { origin: 'null' } })).status, 404, 'a foreign request without the token');
    assert.equal((await fetch(`${base}/p/${out.id}/f/missing.png?t=x`)).status, 404);
    assert.equal((await fetch(`${base}/p/${out.id}/f/..%2Fmeta.json${fileUrl.slice(fileUrl.indexOf('?'))}`)).status, 404);

    for (const [files, why] of [
      [['evil.html'], /not offered/],
      [['.env.json'], /secret/],
      [[join(outside, 'x.png')], /outside/],
      [['../' + outside.split(/[\\/]/).pop() + '/x.png'], /outside|not found/],
      [['nope.png'], /not found/],
    ] as const) {
      const bad = await tools.run('publish_page', { title: 'Model', id: out.id, html: '<p>x</p>', files });
      assert.equal(bad.ok, false, String(files));
      assert.match(bad.text, why);
    }
    const noFolder = await pageTools(store, owner, () => null).run('publish_page', { title: 'M', html: '<p>x</p>', files: ['notes.json'] });
    assert.match(noFolder.text, /work folder/);
    // A later version without `files` keeps the earlier ones.
    await tools.run('publish_page', { title: 'Model', id: out.id, html: '<p>v2</p>' });
    assert.equal((await fetch(`${base}${fileUrl}`)).status, 200);
  });

  it('the page list names the session of the CURRENT version, so "Open page" follows a republish', async () => {
    const { base, store } = await boot();
    const { meta } = await store.publish({ title: 'Landing', html: '<p>a</p>' }, { actor: 'owner', session: 's-a' });
    const loose = await store.publish({ title: 'Loose', html: '<p>x</p>' }, { actor: 'owner' });
    const list = async (): Promise<{ id: string; session?: string }[]> =>
      ((await (await fetch(`${base}/api/pages`)).json()) as { pages: { id: string; session?: string }[] }).pages;
    assert.equal((await list()).find((p) => p.id === meta.id)?.session, 's-a');
    await store.publish({ title: 'Landing', html: '<p>b</p>', id: meta.id }, { actor: 'owner', session: 's-b' });
    const after = await list();
    assert.equal(after.find((p) => p.id === meta.id)?.session, 's-b', 'the later session owns the page now, not createdBy');
    assert.equal('session' in (after.find((p) => p.id === loose.meta.id) ?? {}), false, 'a page no session wrote names none');
  });

  it('a request from a sandboxed page (Origin: null) is refused on /api even from loopback', async () => {
    const { base } = await boot();
    assert.equal((await fetch(`${base}/api/status`)).status, 200);
    const r = await fetch(`${base}/api/status`, { headers: { origin: 'null' } });
    assert.equal(r.status, 403);
  });

  it('data API: get, set, merge, size cap, CORS for the null origin, and a foreign origin needs the token', async () => {
    const { base, store } = await boot();
    const { meta } = await store.publish({ title: 'List', html: '<p>x</p>', data: { a: 1 } }, owner);
    const other = await store.publish({ title: 'Other', html: '<p>y</p>' }, owner);
    const url = `${base}/p/${meta.id}/data?t=${encodeURIComponent(meta.token)}`;
    const post = (u: string, body: unknown, origin = 'null') =>
      fetch(u, { method: 'POST', headers: { 'content-type': 'text/plain', origin }, body: JSON.stringify(body) });

    const g = await fetch(url, { headers: { origin: 'null' } });
    assert.equal(g.status, 200);
    assert.equal(g.headers.get('access-control-allow-origin'), 'null');
    assert.deepEqual(((await g.json()) as { data: unknown }).data, { a: 1 });

    const s = await post(url, { action: 'set', key: 'b', value: [1, 2] });
    assert.equal(s.status, 200);
    const m = await post(url, { action: 'merge', value: { c: 'x' } });
    const mb = (await m.json()) as { data: unknown; rev: number };
    assert.deepEqual(mb.data, { a: 1, b: [1, 2], c: 'x' });
    assert.deepEqual(JSON.parse(await readFile(join(store.root, meta.id, 'data.json'), 'utf8')).data, { a: 1, b: [1, 2], c: 'x' });

    const big = await post(url, { action: 'set', key: 'big', value: 'x'.repeat(DATA_MAX_BYTES) });
    assert.equal(big.status, 413);
    assert.equal((await post(url, { action: 'drop' })).status, 400);

    // Page A's script, viewed by the owner on loopback, must not reach page B.
    const cross = await post(`${base}/p/${other.meta.id}/data`, { action: 'set', key: 'k', value: 1 });
    assert.equal(cross.status, 404);
    const crossGet = await fetch(`${base}/p/${other.meta.id}`, { headers: { origin: 'null' } });
    assert.equal(crossGet.status, 404);
    const evil = await post(`${base}/p/${other.meta.id}/data`, { action: 'set', key: 'k', value: 1 }, 'https://evil.example');
    assert.equal(evil.status, 404);
    // A wrong token is refused the same way.
    assert.equal((await post(`${base}/p/${other.meta.id}/data?t=${encodeURIComponent(meta.token)}`, { action: 'set', key: 'k', value: 1 })).status, 404);

    const pre = await fetch(url, { method: 'OPTIONS', headers: { origin: 'null', 'access-control-request-method': 'POST' } });
    assert.equal(pre.status, 204);
    assert.equal(pre.headers.get('access-control-allow-origin'), 'null');
  });

  it('POST /api/pages/<id>/copy makes a new page and answers its share link; an unknown page is 404', async () => {
    const { base, store } = await boot();
    const { meta } = await store.publish({ title: 'Src', html: '<p>s</p>' }, owner);
    const r = await fetch(`${base}/api/pages/${meta.id}/copy`, { method: 'POST', body: '{}' });
    assert.equal(r.status, 200);
    const j = (await r.json()) as { id: string; share: string };
    const copy = await store.meta(j.id);
    assert.notEqual(j.id, meta.id);
    assert.equal(j.share, `/p/${j.id}?t=${encodeURIComponent(copy?.token ?? '')}`);
    const served = await (await fetch(`${base}${j.share}`)).text();
    assert.equal(served.includes(meta.token), false, 'the served copy carries only its own token');
    assert.equal((await fetch(`${base}/api/pages/no-such/copy`, { method: 'POST', body: '{}' })).status, 404);
  });

  it('owner deletes from the API; the page and its data are gone', async () => {
    const { base, store } = await boot();
    const { meta } = await store.publish({ title: 'Gone', html: '<p>x</p>' }, owner);
    const list = (await (await fetch(`${base}/api/pages`)).json()) as { pages: { id: string; share: string }[] };
    assert.equal(list.pages[0]?.id, meta.id);
    assert.equal(list.pages[0]?.share, `/p/${meta.id}?t=${encodeURIComponent(meta.token)}`);
    assert.equal((await fetch(`${base}/api/pages/${meta.id}`, { method: 'DELETE' })).status, 200);
    assert.equal(await store.meta(meta.id), null);
    assert.equal((await fetch(`${base}/p/${meta.id}`)).status, 404);
    assert.equal((await fetch(`${base}/api/pages/${meta.id}`, { method: 'DELETE' })).status, 404);
  });

  it('off this machine: anonymous needs the share token, a team member does not, and only the owner deletes', async (t) => {
    const lan = lanAddress();
    if (lan === undefined) {
      t.skip('no non-loopback IPv4 address on this machine');
      return;
    }
    const stateRoot = await temp();
    const mine = await invite(stateRoot, 'Korisnik');
    const colleague = await invite(stateRoot, 'Ana');
    await markOwner(stateRoot, 'Korisnik');
    const { base, store } = await bootAt(stateRoot, { bind: lan, token: 'shared-tok' });
    const { meta } = await store.publish({ title: 'Team', html: '<p>team</p>' }, { actor: 'Ana' });

    assert.equal((await fetch(`${base}/p/${meta.id}`)).status, 404, 'anonymous without the token');
    assert.equal((await fetch(`${base}/p/${meta.id}?t=wrong`)).status, 404, 'anonymous with a wrong token');
    assert.equal((await fetch(`${base}/p/${meta.id}?t=${encodeURIComponent(meta.token)}`)).status, 200, 'anonymous with the share link');
    assert.equal((await fetch(`${base}/p/${meta.id}/data`)).status, 404, 'anonymous data without the token');
    const asAna = { authorization: `Bearer ${colleague}` };
    assert.equal((await fetch(`${base}/p/${meta.id}`, { headers: asAna })).status, 200, 'team member without the token');
    assert.equal((await fetch(`${base}/api/pages`, { headers: asAna })).status, 200, 'team member lists');
    assert.equal((await fetch(`${base}/api/pages`)).status, 401, 'anonymous cannot list');

    const del = await fetch(`${base}/api/pages/${meta.id}`, { method: 'DELETE', headers: asAna });
    assert.equal(del.status, 403, 'a non-owner cannot delete');
    assert.notEqual(await store.meta(meta.id), null);
    const byOwner = await fetch(`${base}/api/pages/${meta.id}`, { method: 'DELETE', headers: { authorization: `Bearer ${mine}` } });
    assert.equal(byOwner.status, 200);
    assert.equal(await store.meta(meta.id), null);
  });
});

// ----------------------------------------------------------- marked-part edit

describe('marked-part edit', () => {
  it('select records the mark (token only), the list shows it, a republish keeps it', async () => {
    const { base, store } = await boot();
    const { meta } = await store.publish({ title: 'Doc', html: '<main><p>first</p><p>second</p></main>' }, { actor: 'owner', session: 's-pub' });
    const selUrl = `${base}/p/${meta.id}/select?t=${encodeURIComponent(meta.token)}`;
    const post = (u: string, body: unknown, origin = 'null') =>
      fetch(u, { method: 'POST', headers: { 'content-type': 'text/plain', origin }, body: JSON.stringify(body) });

    // Only the page's own token writes a mark; a wrong one is a 404, like the data API.
    assert.equal((await post(`${base}/p/${meta.id}/select`, { quote: 'first' })).status, 404);
    assert.equal((await post(`${selUrl}`, { quote: 'first' })).status, 200);
    assert.equal((await post(selUrl, { quote: '' })).status, 400, 'an empty quote is refused');

    const m1 = await store.meta(meta.id);
    assert.equal(m1?.selection?.quote, 'first');
    assert.equal(m1?.selection?.version, null);
    assert.equal(m1?.versions.length, 1, 'a mark changes no version');
    assert.equal(m1?.token, meta.token, 'a mark touches neither token nor versions');

    // The panel's list carries the mark (quoted short) for the badge and the form.
    const list = (await (await fetch(`${base}/api/pages`)).json()) as { pages: { id: string; selection?: { quote: string } }[] };
    assert.equal(list.pages.find((p) => p.id === meta.id)?.selection?.quote, 'first');

    // An unrelated republish keeps the mark waiting for its edit.
    await store.publish({ title: 'Doc', html: '<main><p>first</p><p>second</p><p>third</p></main>', id: meta.id }, { actor: 'owner', session: 's-pub' });
    assert.equal((await store.meta(meta.id))?.selection?.quote, 'first');

    // The edit: session s-pub does not exist in this daemon, so the answer is
    // a clear refusal -- never a silently opened new session -- and the mark stays.
    const r = await fetch(`${base}/api/pages/${meta.id}/edit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ instruction: 'make first bold' }),
    });
    assert.equal(r.status, 409);
    const rb = (await r.json()) as { gone?: boolean; error: string };
    assert.equal(rb.gone, true);
    assert.match(rb.error, /no longer exists/);
    assert.equal((await store.meta(meta.id))?.selection?.quote, 'first', 'a failed delivery keeps the mark');
    assert.equal((await store.meta(meta.id))?.versions.length, 2, 'a failed edit writes no version');
  });

  it('edit without a mark is a 409, without a publishing session too, and non-owner is 403', async (t) => {
    const { base, store } = await boot();
    const loose = await store.publish({ title: 'Loose', html: '<p>x</p>' }, { actor: 'owner' });
    const edit = (id: string, body: unknown, headers: Record<string, string> = {}) =>
      fetch(`${base}/api/pages/${id}/edit`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

    assert.equal((await edit(loose.meta.id, { instruction: 'change it' })).status, 409, 'no mark');
    const selUrl = `${base}/p/${loose.meta.id}/select?t=${encodeURIComponent(loose.meta.token)}`;
    await fetch(selUrl, { method: 'POST', headers: { 'content-type': 'text/plain', origin: 'null' }, body: JSON.stringify({ quote: 'x' }) });
    const noSession = await edit(loose.meta.id, { instruction: 'change it' });
    assert.equal(noSession.status, 409, 'no session published it');
    assert.match(((await noSession.json()) as { error: string }).error, /no session published/);
    const otherMark = await edit(loose.meta.id, { instruction: 'change it', at: '2026-01-01T00:00:00.000Z' });
    assert.match(((await otherMark.json()) as { error: string }).error, /changed since you saw it/, 'a mark reported after the owner looked is not the one he meant');
    assert.equal((await edit(loose.meta.id, { instruction: '' })).status, 400, 'an empty instruction is refused');
    assert.equal((await edit('no-such-page', { instruction: 'x' })).status, 404);

    const lan = lanAddress();
    if (lan === undefined) {
      t.skip('no non-loopback IPv4 address on this machine');
      return;
    }
    // A colleague may open the page but not send its edit: only the owner may.
    const stateRoot = await temp();
    await invite(stateRoot, 'Korisnik');
    const colleague = await invite(stateRoot, 'Ana');
    await markOwner(stateRoot, 'Korisnik');
    const { base: lanBase, store: lanStore } = await bootAt(stateRoot, { bind: lan, token: 'shared-tok' });
    const { meta } = await lanStore.publish({ title: 'Team', html: '<p>team</p>' }, { actor: 'Ana', session: 's-ana' });
    const asAna = { authorization: `Bearer ${colleague}`, 'content-type': 'application/json' };
    const r = await fetch(`${lanBase}/api/pages/${meta.id}/edit`, { method: 'POST', headers: asAna, body: JSON.stringify({ instruction: 'x' }) });
    assert.equal(r.status, 403, 'a non-owner cannot send a marked-part edit');
  });

  it('the served page carries the mark reporter, and a mark never matches script text', async () => {
    const { base, store } = await boot();
    const { meta } = await store.publish({ title: 'Reporter', html: '<p>visible</p>' }, owner);
    const page = await (await fetch(`${base}/p/${meta.id}`)).text();
    assert.ok(page.includes('/select?t='), 'the injected client knows the select endpoint');
    assert.ok(page.includes('getSelection'), 'the injected client reports marks');
    assert.equal(page.includes('senkaPage mark'), true);
    // The stored version is untouched by the injection.
    const stored = await store.html(meta.id);
    assert.ok(!stored?.html.includes('getSelection'));
  });
});
