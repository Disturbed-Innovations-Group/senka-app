/**
 * The built-in browser, against a REAL headless Chrome/Edge when this machine
 * has one, plus pure tests for formatting, keys, discovery and policy.
 *
 * The browser tests serve their own pages from a local http server, so they
 * need no network and prove the path a worker takes: open, snapshot, click by
 * ref, read the change, console capture, screenshot bytes, and the request
 * guard (private network for non-owners, the daemon's own port for everyone).
 */

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BrowserInstance,
  BrowserManager,
  BROWSER_TOOLS,
  findBrowser,
  formatSnapshot,
  parseKey,
  runBrowserTool,
  CLOSE_BUDGET_MS,
  describeScroll,
  type SnapshotData,
} from './browser.ts';
import { withLightbox } from './page-lightbox.ts';
import { decide, type PolicyContext } from './policy.ts';
import { browserUrlVerdict, decideBrowser, BROWSER_TOOL_NAMES, BROWSER_READ_TOOLS } from './browser-policy.ts';

// ------------------------------------------------------------------ pure

test('findBrowser: Chrome first, then Edge; SENKA_BROWSER wins and is never silently replaced', () => {
  const env = { ProgramFiles: 'C:\\PF', 'ProgramFiles(x86)': 'C:\\PF86', LOCALAPPDATA: 'C:\\LA' };
  const chrome = join('C:\\PF86', 'Google', 'Chrome', 'Application', 'chrome.exe');
  const edge = join('C:\\PF86', 'Microsoft', 'Edge', 'Application', 'msedge.exe');
  assert.deepEqual(findBrowser(env, (p) => p === chrome || p === edge), { exe: chrome });
  assert.deepEqual(findBrowser(env, (p) => p === edge), { exe: edge });
  const none = findBrowser(env, () => false);
  assert.ok('why' in none && /no Chrome or Edge/.test(none.why) && none.why.includes('SENKA_BROWSER'));
  assert.deepEqual(findBrowser({ ...env, SENKA_BROWSER: 'D:\\b.exe' }, (p) => p === 'D:\\b.exe' || p === chrome), { exe: 'D:\\b.exe' });
  const wrong = findBrowser({ ...env, SENKA_BROWSER: 'D:\\missing.exe' }, (p) => p === chrome);
  assert.ok('why' in wrong && wrong.why.includes('D:\\missing.exe'), 'a wrong override is reported, not replaced by Chrome');
});

test('findBrowser: standard Linux paths after SENKA_BROWSER', (t) => {
  t.mock.property(process, 'platform', 'linux');
  const paths = ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome'];
  for (const exe of paths) {
    assert.deepEqual(findBrowser({}, (p) => p === exe), { exe });
  }
  assert.deepEqual(findBrowser({}, (p) => paths.includes(p)), { exe: '/usr/bin/chromium' });
  assert.deepEqual(findBrowser({ SENKA_BROWSER: '/custom/chrome' }, () => true), { exe: '/custom/chrome' });
});

test('persistent browser profile clears stale locks before launch and survives close', async () => {
  const root = await mkdtemp(join(tmpdir(), 'senka-browser-profile-test-'));
  const profile = join(root, 'saved');
  const browser = new BrowserInstance({
    exe: join(root, 'missing-chromium'),
    root,
    persistentProfileDir: profile,
    privateNetwork: () => false,
    blockedPorts: () => [],
  });
  try {
    await mkdir(profile);
    const files = ['SingletonLock', 'SingletonCookie', 'SingletonSocket', 'DevToolsActivePort', 'Preferences'];
    await Promise.all(files.map((file) => writeFile(join(profile, file), 'saved')));
    await assert.rejects(browser.launch(), /could not start/);
    assert.deepEqual(await readdir(profile), ['Preferences']);
    assert.deepEqual(await readdir(root), ['saved']);
    await browser.close();
    assert.equal(await readFile(join(profile, 'Preferences'), 'utf8'), 'saved');
  } finally {
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('formatSnapshot: numbered elements with role, label, value, state and href', () => {
  const d: SnapshotData = {
    title: 'Form',
    url: 'http://x/',
    text: 'Hello\n\n\n  world  \n',
    total: 3,
    elements: [
      { ref: 1, tag: 'button', role: 'button', label: '', text: 'Save' },
      { ref: 2, tag: 'input', role: 'textbox', label: 'Email', text: '', type: 'email', value: 'a@b.c' },
      { ref: 3, tag: 'a', role: 'link', label: '', text: 'Home', href: '/home', disabled: true },
    ],
  };
  const s = formatSnapshot(d);
  assert.match(s, /^Page: Form\nURL: http:\/\/x\//);
  assert.match(s, /Hello\n\nworld/);
  assert.match(s, /\[1\] button "Save"/);
  assert.match(s, /\[2\] textbox "Email" \(input type=email\) value="a@b.c"/);
  assert.match(s, /\[3\] link "Home" disabled -> \/home/);
  assert.doesNotMatch(s, /TRUNCATED/);
});

test('formatSnapshot: a large page is capped, the cut is SAID, and elements survive before text', () => {
  const elements = Array.from({ length: 400 }, (_, i) => ({ ref: i + 1, tag: 'button', role: 'button', label: '', text: `Button number ${i + 1}` }));
  const d: SnapshotData = { title: 't', url: 'u', text: 'x'.repeat(50_000), elements: elements.slice(0, 300), total: 400 };
  const s = formatSnapshot(d, 12_000);
  assert.ok(s.length <= 12_000 + 400, `capped (${s.length})`);
  assert.match(s, /\[TRUNCATED: page text cut: \d+ of 50000 characters shown/);
  assert.match(s, /elements cut: \d+ of 300/);
  assert.match(s, /100 more interactive elements were not numbered/);
  assert.match(s, /\[1\] button "Button number 1"/, 'the first elements are kept');
});

test('parseKey: named keys, characters, combos, and a clear refusal for nonsense', () => {
  assert.deepEqual(parseKey('Enter'), { key: 'Enter', code: 'Enter', vk: 13, text: '\r', modifiers: 0 });
  assert.deepEqual(parseKey('Control+a'), { key: 'a', code: 'KeyA', vk: 65, modifiers: 2 });
  assert.deepEqual(parseKey('Shift+Tab'), { key: 'Tab', code: 'Tab', vk: 9, modifiers: 8 });
  assert.equal((parseKey('F5') as { vk: number }).vk, 116);
  assert.equal((parseKey('x') as { text?: string }).text, 'x');
  assert.ok('error' in parseKey('Hyper+q'));
  assert.ok('error' in parseKey('NotAKey'));
});

// ---------------------------------------------------------------- policy

const ctx = (extra: Partial<PolicyContext> = {}): PolicyContext => ({ workDir: tmpdir(), scope: [], ...extra });

test('policy: every browser tool has an explicit decision in normal mode', () => {
  for (const t of BROWSER_TOOLS) {
    assert.ok(BROWSER_TOOL_NAMES.has(t.name), `${t.name} is a known browser tool`);
    const input = t.name === 'browser_open' ? { url: 'https://example.com' } : {};
    assert.equal(decide({ tool: t.name, input }, ctx()).kind, 'allow', `${t.name} runs without asking (fresh profile)`);
  }
  assert.equal(decide({ tool: 'browser_teleport', input: {} }, ctx()).kind, 'deny', 'an unknown browser_ name is refused');
});

test('policy: cloud persistent mode refuses eval and private URLs even for the owner', () => {
  assert.equal(decideBrowser('browser_eval', { js: '1' }, true).kind, 'allow');
  assert.equal(decideBrowser('browser_eval', { js: '1' }, true, 'cloud_persistent').kind, 'deny');
  const input = { url: 'http://127.0.0.1/' };
  assert.equal(decideBrowser('browser_open', input, true).kind, 'allow');
  assert.equal(decideBrowser('browser_open', input, true, 'cloud_persistent').kind, 'deny');
  assert.equal(decideBrowser('browser_open', { url: 'https://example.com/' }, true, 'cloud_persistent').kind, 'allow');
});

test('policy: plan mode allows only open/snapshot/screenshot/console', () => {
  const plan = ctx({ planOnly: true });
  for (const t of BROWSER_TOOLS) {
    const input = t.name === 'browser_open' ? { url: 'https://example.com' } : { ref: 1, text: 'x', key: 'Enter', dy: 10, js: '1' };
    const d = decide({ tool: t.name, input }, plan);
    if (BROWSER_READ_TOOLS.has(t.name)) assert.equal(d.kind, 'allow', `${t.name} looks, so plan mode allows it`);
    else assert.equal(d.kind, 'deny', `${t.name} acts, so plan mode refuses it`);
  }
  assert.deepEqual([...BROWSER_READ_TOOLS].sort(), ['browser_console', 'browser_open', 'browser_screenshot', 'browser_snapshot']);
});

test('policy: file:, javascript: and browser-internal URLs are refused for everyone', () => {
  for (const url of ['file:///C:/Windows/win.ini', 'FILE:///etc/passwd', 'javascript:alert(1)', 'chrome://settings', 'view-source:https://x', 'about:config', 'not a url']) {
    assert.equal(decide({ tool: 'browser_open', input: { url } }, ctx({ browserPrivateNetwork: true })).kind, 'deny', url);
  }
  for (const url of ['https://example.com', 'http://example.com/x', 'data:text/html,<p>hi</p>', 'about:blank']) {
    assert.equal(decide({ tool: 'browser_open', input: { url } }, ctx()).kind, 'allow', url);
  }
  assert.equal(decide({ tool: 'browser_open', input: {} }, ctx()).kind, 'deny', 'no url');
});

test('policy: loopback and LAN URLs are owner-only (absent flag = not the owner)', () => {
  const priv = ['https://localhost:8080/', 'http://127.0.0.1:7777/api/status', 'http://192.168.1.1/', 'http://10.0.0.5/', 'http://[::1]:3000/', 'http://app.localhost/'];
  for (const url of priv) {
    assert.equal(decide({ tool: 'browser_open', input: { url } }, ctx()).kind, 'deny', `${url} refused to a non-owner`);
    assert.equal(decide({ tool: 'browser_open', input: { url } }, ctx({ browserPrivateNetwork: false })).kind, 'deny', url);
    assert.equal(decide({ tool: 'browser_open', input: { url } }, ctx({ browserPrivateNetwork: true })).kind, 'allow', `${url} allowed to the owner`);
  }
  const v = browserUrlVerdict('http://192.168.0.2/', false);
  assert.ok(!v.ok && /only the owner/.test(v.reason));
});

test('policy: the browser tools are not desktop tools and never ask', () => {
  for (const t of BROWSER_TOOLS) {
    const d = decide({ tool: t.name, input: t.name === 'browser_open' ? { url: 'https://x.y' } : { text: 'rm -rf / \n' } }, ctx());
    assert.notEqual(d.kind, 'ask', t.name);
  }
});

// ------------------------------------------------------- real browser

const found = findBrowser();
const skip = 'why' in found ? `NO BROWSER ON THIS MACHINE -- real-browser tests skipped: ${found.why}` : false;
if (skip !== false) console.error(skip);

let server: Server | undefined;
let base = '';
let forbidden: Server | undefined;
let forbiddenPort = 0;
let forbiddenHits = 0;
const roots: string[] = [];
const managers: BrowserManager[] = [];

const PAGE = `<!doctype html><html><head><title>Senka test page</title></head><body>
<h1>Hello from the test</h1>
<p id="out">not clicked</p>
<button id="b" onclick="document.getElementById('out').textContent='clicked!'; console.log('button was clicked', 42)">Press me</button>
<label for="name">Your name</label><input id="name" type="text" value="old">
<select id="c"><option value="rs">Serbia</option><option value="de">Germany</option></select>
<a href="/second">Go to second</a>
<button id="boom" onclick="setTimeout(() => { throw new Error('kaboom from page') })">Throw</button>
<button id="pop" onclick="window.open('/second')">Popup</button>
<form action="/second" method="get"><input name="q" id="q"></form>
<img src="/missing.png">
</body></html>`;

async function listen(s: Server): Promise<number> {
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  const a = s.address();
  return typeof a === 'object' && a !== null ? a.port : 0;
}

async function setup(): Promise<void> {
  if (server !== undefined) return;
  server = createServer((req, res) => {
    if (req.url === '/' || req.url?.startsWith('/?')) {
      res.writeHead(200, { 'content-type': 'text/html' }).end(PAGE);
    } else if (req.url?.startsWith('/second')) {
      res.writeHead(200, { 'content-type': 'text/html' }).end(`<title>Second</title><p>second page ${req.url}</p>`);
    } else {
      res.writeHead(404).end('nope');
    }
  });
  base = `http://127.0.0.1:${await listen(server)}`;
  // Stands in for the daemon's own port: no page may reach it.
  forbidden = createServer((_req, res) => {
    forbiddenHits++;
    res.writeHead(200, { 'access-control-allow-origin': '*' }).end('daemon api');
  });
  forbiddenPort = await listen(forbidden);
}

async function manager(): Promise<BrowserManager> {
  await setup();
  const root = await mkdtemp(join(tmpdir(), 'senka-browser-test-'));
  roots.push(root);
  const m = new BrowserManager({ root, blockedPorts: () => [forbiddenPort] });
  managers.push(m);
  return m;
}

after(async () => {
  await Promise.all(managers.map((m) => m.closeAll()));
  server?.close();
  forbidden?.close();
});

test('real browser: open, snapshot, click by ref, read the change, type, select, console, screenshot', { skip, timeout: 120_000 }, async () => {
  const m = await manager();
  const h = m.handle('s1', { privateNetwork: true });
  assert.ok(h !== undefined);

  const open = await h.call('browser_open', { url: `${base}/` });
  assert.ok(open.ok, JSON.stringify(open));
  assert.match(open.content, /status: 200/);
  assert.match(open.content, /title: Senka test page/);

  const snap = await h.call('browser_snapshot', {});
  assert.ok(snap.ok);
  assert.match(snap.content, /Hello from the test/);
  assert.match(snap.content, /not clicked/);
  const btn = /\[(\d+)\] button "Press me"/.exec(snap.content);
  assert.ok(btn !== null, snap.content);
  assert.match(snap.content, /\[\d+\] textbox "Your name" \(input type=text\) value="old"/);
  assert.match(snap.content, /\[\d+\] combobox \(select\) value="Serbia" options: Serbia \| Germany/);
  assert.match(snap.content, /\[\d+\] link "Go to second" -> \/second/);

  const click = await h.call('browser_click', { ref: Number(btn[1]) });
  assert.ok(click.ok, JSON.stringify(click));
  const after1 = await h.call('browser_snapshot', {});
  assert.ok(after1.ok);
  assert.match(after1.content, /clicked!/, 'the click really reached the page');

  const typed = await h.call('browser_type', { selector: '#name', text: 'Korisnik' });
  assert.ok(typed.ok, JSON.stringify(typed));
  assert.match(typed.content, /value now: "Korisnik"/, 'type replaces, not appends');

  const sel = await h.call('browser_type', { selector: '#c', text: 'Germany' });
  assert.ok(sel.ok, JSON.stringify(sel));
  const v = await h.call('browser_eval', { js: 'document.getElementById("c").value' });
  assert.ok(v.ok);
  assert.equal(v.content, '"de"');

  await h.call('browser_click', { selector: '#boom' });
  await new Promise((r) => setTimeout(r, 300));
  const con = await h.call('browser_console', {});
  assert.ok(con.ok);
  assert.match(con.content, /\[console\.log\] button was clicked 42/);
  assert.match(con.content, /\[exception\].*kaboom from page/);
  assert.match(con.content, /missing\.png|404/, 'a failed subresource is reported');
  const empty = await h.call('browser_console', {});
  assert.ok(empty.ok);
  assert.match(empty.content, /no console messages/, 'drained since the last call');

  const shot = await h.call('browser_screenshot', {});
  assert.ok(shot.ok && shot.images !== undefined && shot.images.length === 1);
  const bytes = Buffer.from(shot.images[0]!.base64, 'base64');
  assert.equal(shot.images[0]!.mime, 'image/png');
  assert.deepEqual([...bytes.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 'PNG signature');
  assert.ok(bytes.length > 1000, `a real image (${bytes.length} bytes)`);
  const full = await h.call('browser_screenshot', { fullPage: true });
  assert.ok(full.ok && /full page/.test(full.content));

  const sub = await h.call('browser_type', { selector: '#q', text: 'hello', submit: true });
  assert.ok(sub.ok, JSON.stringify(sub));
  const where = await h.call('browser_eval', { js: 'location.pathname + location.search' });
  assert.ok(where.ok);
  assert.equal(where.content, '"/second?q=hello"', 'Enter submitted the form');

  const pressed = await h.call('browser_press', { key: 'Control+a' });
  assert.ok(pressed.ok);
  const scrolled = await h.call('browser_scroll', { dy: 300 });
  assert.ok(scrolled.ok);

  const bad = await h.call('browser_eval', { js: 'throw new Error("nope")' });
  assert.ok(!bad.ok && 'error' in bad && /the page threw.*nope/.test(bad.error));
});

test('real browser: browser_press answers with the focused value, so stepping a slider reads as moving', { skip, timeout: 60_000 }, async () => {
  // Session 7a67b828: five PageUp presses on a slider all answered "pressed PageUp" and the run was ended as a repeat.
  const m = await manager();
  const h = m.handle('s-press', { privateNetwork: true });
  assert.ok(h !== undefined);
  assert.ok((await h.call('browser_open', { url: 'data:text/html,<input id=r type=range min=0 max=100 step=10 value=0 aria-label=rot>' })).ok);
  assert.ok((await h.call('browser_eval', { js: 'document.getElementById("r").focus()' })).ok);
  const a = await h.call('browser_press', { key: 'ArrowRight' });
  const b = await h.call('browser_press', { key: 'ArrowRight' });
  assert.ok(a.ok && b.ok);
  assert.match(a.content, /^pressed ArrowRight\nfocus: input "rot" value="10"/);
  assert.match(b.content, /value="20"/);
  assert.notEqual(a.content, b.content, 'the same key, a different answer');
});

test('real browser: data: page, popups are closed, the daemon port is unreachable even for the owner', { skip, timeout: 60_000 }, async () => {
  const m = await manager();
  const h = m.handle('s2', { privateNetwork: true });
  assert.ok(h !== undefined);
  const r = await h.call('browser_open', { url: 'data:text/html,<title>D</title><button onclick="window.open(\'about:blank\')">p</button>' });
  assert.ok(r.ok, JSON.stringify(r));
  assert.match(r.content, /title: D/);

  await h.call('browser_click', { selector: 'button' });
  await new Promise((res) => setTimeout(res, 500));
  const con = await h.call('browser_console', {});
  assert.ok(con.ok);
  assert.match(con.content, /\[popup closed\]/);

  forbiddenHits = 0;
  const f = await h.call('browser_eval', {
    js: `fetch('http://127.0.0.1:${forbiddenPort}/api/x', { method: 'POST', body: 'x' }).then(() => 'reached', (e) => 'refused: ' + e.message)`,
  });
  assert.ok(f.ok, JSON.stringify(f));
  assert.match(f.content, /refused/);
  // A worker and an iframe are other targets; the guard must see them too.
  assert.ok((await h.call('browser_open', { url: `${base}/` })).ok);
  const w = await h.call('browser_eval', {
    js: `new Promise((res) => { const w = new Worker(URL.createObjectURL(new Blob(["fetch('http://127.0.0.1:${forbiddenPort}/w').then(() => postMessage('reached'), () => postMessage('refused'))"]))); w.onmessage = (e) => res(e.data); setTimeout(() => res('no answer'), 8000); })`,
  });
  assert.ok(w.ok, JSON.stringify(w));
  assert.equal(w.content, '"refused"', 'a worker cannot reach the protected port');
  await h.call('browser_eval', {
    js: `new Promise((res) => { const f = document.createElement('iframe'); f.src = 'http://localhost:${forbiddenPort}/frame'; f.onload = res; f.onerror = res; document.body.appendChild(f); setTimeout(res, 3000); }).then(() => 1)`,
  });
  const nav = await h.call('browser_open', { url: `http://127.0.0.1:${forbiddenPort}/` });
  assert.ok(!nav.ok && 'error' in nav && /refused by the browser guard/.test(nav.error), JSON.stringify(nav));
  assert.equal(forbiddenHits, 0, 'not one request reached the protected port');
  const con2 = await h.call('browser_console', {});
  assert.ok(con2.ok);
  assert.match(con2.content, new RegExp(`\\[blocked\\].*:${forbiddenPort}.*Senka's own`));
});

test('real browser: a non-owner page cannot reach loopback, by click, redirect or fetch', { skip, timeout: 120_000 }, async () => {
  const m = await manager();
  const h = m.handle('s3', { privateNetwork: false });
  assert.ok(h !== undefined);
  // Straight to the handle, past policy: the guard INSIDE the browser is what is proven here.
  const direct = await h.call('browser_open', { url: `${base}/` });
  assert.ok(!direct.ok && 'error' in direct && /only the owner/.test(direct.error));
  // Every result carries its own error into the assertion: on 2026-10-03 this
  // test failed once under a fully loaded machine on a bare `assert.ok(f.ok)`
  // and the cause was lost.
  const opened = await h.call('browser_open', { url: `data:text/html,<a id="l" href="${base}/second">x</a>` });
  assert.ok(opened.ok, JSON.stringify(opened));
  const f = await h.call('browser_eval', { js: `fetch('${base}/second').then(() => 'reached', () => 'refused')` });
  assert.ok(f.ok, JSON.stringify(f));
  assert.equal(f.content, '"refused"');
  await h.call('browser_click', { selector: '#l' });
  const at = await h.call('browser_eval', { js: 'location.href' });
  assert.ok(at.ok, JSON.stringify(at));
  assert.doesNotMatch(at.content, /127\.0\.0\.1/, 'the click did not land on loopback');
});

test('real browser: a turn with less reach never sees the page the owner left open', { skip, timeout: 60_000 }, async () => {
  const m = await manager();
  const owner = m.handle('s6', { privateNetwork: true });
  const colleague = m.handle('s6', { privateNetwork: false });
  assert.ok(owner !== undefined && colleague !== undefined);
  assert.ok((await owner.call('browser_open', { url: `${base}/` })).ok);
  const at = await colleague.call('browser_eval', { js: 'location.href' });
  assert.ok(at.ok, JSON.stringify(at));
  assert.match(at.content, /page the previous turn had open was closed/);
  assert.match(at.content, /"about:blank"/);
});

test('real browser: through the policy gate, plan mode refuses a click and allows a snapshot', { skip, timeout: 60_000 }, async () => {
  const m = await manager();
  const h = m.handle('s4', { privateNetwork: true });
  assert.ok(h !== undefined);
  const plan: PolicyContext = { workDir: tmpdir(), scope: [], planOnly: true, browserPrivateNetwork: true };
  const o = await runBrowserTool(h, 'browser_open', { url: `${base}/` }, plan);
  assert.ok(o.ok, JSON.stringify(o));
  const c = await runBrowserTool(h, 'browser_click', { selector: '#b' }, plan);
  assert.ok(!c.ok && 'error' in c && /plan mode/.test(c.error));
  const s = await runBrowserTool(h, 'browser_snapshot', {}, plan);
  assert.ok(s.ok && /not clicked/.test(s.content), 'the refused click never reached the page');
  const nonOwner: PolicyContext = { workDir: tmpdir(), scope: [] };
  const n = await runBrowserTool(h, 'browser_open', { url: `${base}/` }, nonOwner);
  assert.ok(!n.ok && 'error' in n && /Refused by policy/.test(n.error));
});

// Slow by nature on a loaded machine: measured at 100% CPU, Windows took ~50 s
// between taskkill's "terminated" and the process actually exiting.
test('real browser: read-only handle, session close kills the browser and removes its profile, idle close', { skip, timeout: 480_000 }, async () => {
  const m = await manager();
  const ro = m.handle('s5', { privateNetwork: true, readOnly: true });
  assert.ok(ro !== undefined);
  assert.deepEqual(ro.tools.map((t) => t.name).sort(), ['browser_console', 'browser_open', 'browser_screenshot', 'browser_snapshot']);
  const refused = await ro.call('browser_click', { selector: 'x' });
  assert.ok(!refused.ok);
  assert.ok((await ro.call('browser_open', { url: 'about:blank' })).ok);
  const root = roots.at(-1) as string;
  assert.equal((await readdir(root)).length, 1, 'one temp profile while running');
  await m.closeSession('s5');
  assert.equal((await readdir(root)).length, 0, 'profile removed on close');
  assert.equal(m.status().available, true);

  // Idle: a tiny idle window closes it on its own.
  const idleRoot = await mkdtemp(join(tmpdir(), 'senka-browser-idle-'));
  const im = new BrowserManager({ root: idleRoot, idleMs: 300 });
  managers.push(im);
  const ih = im.handle('s6', { privateNetwork: true });
  assert.ok(ih !== undefined && (await ih.call('browser_open', { url: 'about:blank' })).ok);
  assert.equal((await readdir(idleRoot)).length, 1);
  // The idle close runs close() on its own; wait that close's full budget.
  const deadline = Date.now() + CLOSE_BUDGET_MS;
  while ((await readdir(idleRoot)).length > 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
  assert.equal((await readdir(idleRoot)).length, 0, 'closed after the idle window');
});

// Here, not in pages.test.ts: that file runs on the Linux worker, which has no browser.
test('a fitted portrait clears the toolbar and 1:1 restores its pixel width on desktop and mobile', { skip }, async () => {
  if ('why' in found) return;
  const browser = new BrowserInstance({ exe: found.exe, root: tmpdir(), privateNetwork: () => false, blockedPorts: () => [] });
  const html = withLightbox('<!doctype html><style>img{width:100%}</style><img id="original">');
  try {
    await browser.launch();
    for (const [width, height] of [[1280, 800], [390, 780]]) {
      const measured = await browser.eval(`(async () => {
        const frame = document.createElement('iframe');
        frame.width = ${width};
        frame.height = ${height};
        frame.srcdoc = ${JSON.stringify(html)};
        await new Promise(resolve => { frame.onload = resolve; document.body.replaceChildren(frame); });
        const doc = frame.contentDocument;
        const canvas = doc.createElement('canvas');
        canvas.width = 600;
        canvas.height = 1350;
        const original = doc.querySelector('#original');
        original.src = canvas.toDataURL();
        await original.decode();
        original.click();
        const img = doc.querySelector('#sk-lbx img');
        await img.decode();
        const bottom = img.getBoundingClientRect().bottom;
        const top = doc.querySelector('.sk-bar').getBoundingClientRect().top;
        doc.querySelector('[data-sk="reset"]').click();
        return { clear: bottom < top, actual: img.getBoundingClientRect().width, natural: img.naturalWidth };
      })()`);
      const result = JSON.parse(measured);
      assert.ok(result.clear, `toolbar covers portrait at ${width}x${height}`);
      assert.equal(result.natural, 600);
      assert.ok(Math.abs(result.actual - result.natural) < 0.01, measured);
    }
  } finally {
    await browser.close();
  }
});

test('no browser: tools not offered, status says why', () => {
  const m = new BrowserManager({ root: tmpdir(), found: { why: 'no Chrome or Edge found' } });
  assert.equal(m.handle('x', { privateNetwork: true }), undefined);
  assert.deepEqual(m.status(), { available: false, why: 'no Chrome or Edge found' });
});

/**
 * Measured 2026-10-14, session b801d0f5: the app's log scrolls inside a div, so
 * every wheel answered "page scroll position 0 of 0" while the log moved
 * 35959 -> 26559. Five honest scrolls read as five identical answers and the
 * run was ended as a repeat. The answer must show what moved.
 */
test('browser_scroll answer: the scroller under the pointer, how far it moved, and the end in words', () => {
  const page = { y: 0, max: 0 };
  const at = (y: number) => ({ page, boxes: [{ desc: 'div.fo-log', y, max: 36056 }] });
  const one = describeScroll(-200, at(26559), at(26359));
  const two = describeScroll(-200, at(26359), at(26159));
  assert.match(one, /div\.fo-log: 26359 of 36056 \(moved 200 px up\)/);
  assert.notEqual(one, two, 'each step of a moving scroll answers differently');
  assert.doesNotMatch(one, /Nothing moved/);

  const top = describeScroll(-200, at(0), at(0));
  assert.match(top, /did not move: already at the top/);
  assert.match(top, /Nothing moved/);
  assert.match(top, /will not change this/, 'the worker is told not to repeat it');

  const plain = describeScroll(300, { page: { y: 0, max: 900 }, boxes: [] }, { page: { y: 300, max: 900 }, boxes: [] });
  assert.match(plain, /page 300 of 900 \(moved 300 px down\)/);
  assert.doesNotMatch(plain, /Nothing moved/);
});

/**
 * Found 2026-10-14 by an independent test (another vendor's model): the inner
 * scroller is at its top, so the wheel CHAINS to the scroller around it and
 * that one moves. Reading only the nearest box answered "Nothing moved ... will
 * not change this" to a wheel that worked -- and five such answers would be the
 * same false repeat this whole fix is about.
 */
test('browser_scroll answer: a wheel chained to an outer scroller is movement, not the end', () => {
  const page = { y: 0, max: 0 };
  const chain = (inner: number, outer: number) => ({
    page,
    boxes: [
      { desc: 'div#inner', y: inner, max: 705 },
      { desc: 'div#outer', y: outer, max: 3000 },
    ],
  });
  const chained = describeScroll(-120, chain(0, 1600), chain(0, 1480));
  assert.match(chained, /div#inner: 0 of 705 \(did not move: already at the top\)/);
  assert.match(chained, /outer scroller div#outer took the wheel: 1480 of 3000 \(moved 120 px up\)/);
  assert.doesNotMatch(chained, /Nothing moved/);
  assert.notEqual(chained, describeScroll(-120, chain(0, 1480), chain(0, 1360)), 'each chained step answers differently');

  // Inner at its top, outer NOT at its top, nothing moved: not "the end".
  const notTaken = describeScroll(-120, chain(0, 1600), chain(0, 1600));
  assert.match(notTaken, /Nothing moved, though the top is not reached/);
  assert.doesNotMatch(notTaken, /the top is reached here/);

  // Every scroller in the chain and the page at the top: the real end.
  assert.match(describeScroll(-120, chain(0, 0), chain(0, 0)), /Nothing moved: the top is reached here/);
});

test('real browser: a wheel chained from an exhausted inner scroller reports the parent movement', { skip, timeout: 60_000 }, async () => {
  const m = await manager();
  const h = m.handle('s8', { privateNetwork: true });
  assert.ok(h !== undefined);
  const html =
    '<!doctype html><style>html,body{margin:0;height:100%;overflow:hidden}#outer{height:100vh;overflow-y:auto}.sp{height:200vh}' +
    '#inner{height:100vh;overflow-y:auto}#content{height:200vh}</style>' +
    '<div id="outer"><div class="sp"></div><div id="inner"><div id="content">nested log</div></div><div class="sp"></div></div>';
  assert.ok((await h.call('browser_open', { url: `data:text/html,${encodeURIComponent(html)}` })).ok);
  assert.ok((await h.call('browser_eval', { js: "document.getElementById('outer').scrollTop = 2 * innerHeight; document.getElementById('inner').scrollTop = 0; true" })).ok);
  const outerTop = async (): Promise<number> => {
    const r = await h.call('browser_eval', { js: "document.getElementById('outer').scrollTop" });
    assert.ok(r.ok);
    return Number(r.content);
  };
  const was = await outerTop();
  const wheel = await h.call('browser_scroll', { dy: -120 });
  assert.ok(wheel.ok, JSON.stringify(wheel));
  assert.ok((await outerTop()) < was, 'the wheel really moved the parent');
  assert.doesNotMatch(wheel.content, /Nothing moved/, wheel.content);
  assert.match(wheel.content, /div#outer took the wheel: \d+ of \d+ \(moved [1-9]\d* px up\)/, wheel.content);
});

test('real browser: a wheel over an inner scroller reports that scroller moving', { skip, timeout: 60_000 }, async () => {
  const m = await manager();
  const h = m.handle('s7', { privateNetwork: true });
  assert.ok(h !== undefined);
  const html = '<body style="margin:0;height:100vh;overflow:hidden"><div id="log" style="height:100vh;overflow-y:auto"><div style="height:5000px">x</div></div></body>';
  assert.ok((await h.call('browser_open', { url: `data:text/html,${encodeURIComponent(html)}` })).ok);
  const a = await h.call('browser_scroll', { dy: 400 });
  const b = await h.call('browser_scroll', { dy: 400 });
  assert.ok(a.ok && b.ok);
  assert.match(a.content, /div#log: \d+ of \d+ \(moved \d+ px down\)/, a.content);
  assert.notEqual(a.content, b.content, 'the second wheel reads further on');
  const up = await h.call('browser_scroll', { dy: -20000 });
  const again = await h.call('browser_scroll', { dy: -400 });
  assert.ok(up.ok && again.ok);
  assert.match(again.content, /Nothing moved: the top is reached/, again.content);
});

/**
 * Found 2026-10-14 by an independent test (fix round 2): with an overflow of
 * its own on <html>, the BODY is an independent scroller. The probe stopped
 * at the body, so successive wheels that moved it all answered "page 0 of 0
 * ... Nothing moved" -- identical answers, the false repeat once more.
 */
test('real browser: an independently scrolling body reports progress on successive wheels', { skip, timeout: 60_000 }, async () => {
  const m = await manager();
  const h = m.handle('s9', { privateNetwork: true });
  assert.ok(h !== undefined);
  const html =
    '<!doctype html><html><head><style>html{height:100%;overflow:hidden}body{margin:0;height:100%;overflow-y:auto}#c{height:10000px}</style></head>' +
    '<body><div id="c">body scroll</div></body></html>';
  assert.ok((await h.call('browser_open', { url: `data:text/html,${encodeURIComponent(html)}` })).ok);
  const first = await h.call('browser_scroll', { dy: 400 });
  const second = await h.call('browser_scroll', { dy: 400 });
  assert.ok(first.ok && second.ok);
  assert.match(first.content, /body: \d+ of \d+ \(moved [1-9]\d* px down\)/, first.content);
  assert.match(second.content, /body: \d+ of \d+ \(moved [1-9]\d* px down\)/, second.content);
  assert.notEqual(first.content, second.content, 'progress reads differently each time');

  // The ordinary page, where the body's overflow IS the viewport's: still the page, not a box.
  assert.ok((await h.call('browser_open', { url: `data:text/html,${encodeURIComponent('<!doctype html><body style="margin:0"><div style="height:5000px">x</div></body>')}` })).ok);
  const plain = await h.call('browser_scroll', { dy: 400 });
  assert.ok(plain.ok);
  assert.match(plain.content, /page \d+ of \d+ \(moved [1-9]\d* px down\)/, plain.content);
  assert.doesNotMatch(plain.content, /scroller under the pointer/, plain.content);
});
