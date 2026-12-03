/**
 * The live preview: the plan page and the preview server open INSIDE Senka,
 * and the same preview can be detached into its own window and docked back.
 *
 * Owner, 2026-10-11: "da ne moramo da izlazimo iz Senke da bi videli plan"
 * -- and the preview as a window that can move to another monitor and go
 * full screen, then come back into Senka.
 *
 * Pinned on the source, like the other panel tests: the panel has no DOM in
 * this test runner. The browser behaviour was checked by hand on the daemon.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import vm from 'node:vm';

const nodeRequire = createRequire(import.meta.url);

const read = (...p: string[]) => readFile(join(process.cwd(), ...p), 'utf8');

/** The livePreview function's own source, so an assertion cannot pass on a match elsewhere in app.js. */
async function livePreviewSrc(): Promise<string> {
  const src = await read('web', 'app.js');
  const start = src.indexOf('function livePreview(');
  assert.notEqual(start, -1, 'livePreview exists');
  const end = src.indexOf('\nexport function mount(', start);
  assert.ok(end > start, 'and ends before mount');
  return src.slice(start, end);
}

test('Otvori plan opens the plan page inside Senka, a modified click still opens the tab', async () => {
  const src = await read('web', 'app.js');
  const i = src.indexOf('sideDoc.onclick');
  assert.notEqual(i, -1, 'the plan link has its own click handler');
  const handler = src.slice(i, i + 400);
  // The label follows what the page carries: the plan, or (since 2026-10-12)
  // the finished turn's report above it -- see plan-doc.ts REPORT_TITLE_PREFIX.
  // And (fix round, 2026-10-12) a plan-mode proposal waiting for the accept.
  assert.match(handler, /previewHost\.open\(docShare\(\), planDocWord\(\), 'page'\)/);
  // A session with a Plan page of its own (2026-10-16) calls its steps-only page "Steps".
  assert.match(src, /const planDocWord = \(\) => \(promptDoc\(\) \? 'Prompt' : planDocIsProposal \? 'Proposal' : planDocIsReport \? 'Report' : planPageShare !== null \? 'Steps' : 'Plan'\);/);
  assert.match(handler, /e\.ctrlKey/, 'ctrl/middle click keeps the browser tab');
  assert.match(handler, /e\.preventDefault\(\)/);
});

test('Open page: the session\'s newest design page beside the plan, opened inside Senka (owner, 2026-10-14)', async () => {
  const src = (await read('web', 'app.js')).replace(/\r\n/g, '\n');
  // The button sits in the rail's action row, next to the plan link, hidden until there is a page.
  const row = src.slice(src.indexOf('data-side-actions hidden>'), src.indexOf('data-act="plan-accept"'));
  assert.match(row, /<a class="fo-side-link" data-side-doc target="_blank" rel="noopener" hidden>Open plan<\/a>/);
  assert.match(row, /<a class="fo-side-link" data-side-page target="_blank" rel="noopener" hidden>Open page<\/a>/);

  // Picked from the page list by the session of the CURRENT version, never the
  // session's own plan page; a miss clears it.
  const load = src.slice(src.indexOf('async function loadPlanDoc()'), src.indexOf('function schedulePlanDoc()'));
  const line = /const design = \(r\.pages \?\? \[\]\)\.find\(\(p\) => (.+?)\);/.exec(load);
  assert.ok(line !== null, 'the design page is looked up in the same page list');
  const pick0 = new Function('pages', 'id', 'planDocIdOf', 'planPageIdOf', `return pages.find((p) => ${line[1]});`) as (
    pages: { id: string; session?: string }[],
    id: string,
    planDocIdOf: (s: string) => string,
    planPageIdOf: (s: string) => string,
  ) => { id: string } | undefined;
  const pick = (pages: { id: string; session?: string }[], id: string, planDocIdOf: (s: string) => string) =>
    pick0(pages, id, planDocIdOf, (s) => 'planpage-' + s);
  const planIdOf = (s: string): string => 'plan-' + s;
  // The session's Plan page (2026-10-16) is its own page, never a design page.
  assert.equal(pick([{ id: 'planpage-s9', session: 's9' }], 's9', planIdOf), undefined, 'the Plan page is not a design page');
  const pages = [
    { id: 'plan-s1', session: 's1' },
    { id: 'other-landing', session: 's2' },
    { id: 'landing-new', session: 's1' },
    { id: 'landing-old', session: 's1' },
    { id: 'loose' },
  ];
  assert.equal(pick(pages, 's1', planIdOf)?.id, 'landing-new', 'newest of its own pages (the list is newest first), not the plan page');
  assert.equal(pick(pages, 's2', planIdOf)?.id, 'other-landing');
  assert.equal(pick(pages, 's3', planIdOf), undefined, 'a session that published nothing has no button');
  assert.match(load, /pageDocShare = design === undefined \? null : design\.share;/);
  assert.match(load, /pageDocSession = id;/);

  // Shown only for the session it was looked up for.
  assert.match(src, /const hasPage = pageDocShare !== null && state\.sessionId !== null && pageDocSession === state\.sessionId;/);
  assert.match(src, /sidePage\.hidden = true;/);
  assert.match(src, /sideActions\.hidden = !has && !hasPlan;/);

  // Pages tab (owner, 2026-12-03): newest first with date and time; a new page reopens it.
  // Only pages THIS session published, never its own report/plan pages or another session's.
  const lst = src.slice(src.indexOf('sessionPageList = (r.pages'), src.indexOf('} catch (e) {', src.indexOf('sessionPageList = (r.pages')));
  const flt = /\.filter\(\(p\) => (.+?)\)\n/.exec(lst);
  assert.ok(flt !== null, 'the Pages list is filtered');
  const keep = new Function('pages', 'id', 'planDocIdOf', 'planPageIdOf', `return pages.filter((p) => ${flt[1]}).map((p) => p.id);`) as (
    pages: { id: string; session?: string }[], id: string, a: (s: string) => string, b: (s: string) => string) => string[];
  assert.deepEqual(
    keep([{ id: 'plan-s1', session: 's1' }, { id: 'planpage-s1', session: 's1' }, { id: 'mine', session: 's1' }, { id: 'theirs', session: 's2' }, { id: 'loose' }], 's1', (s) => 'plan-' + s, (s) => 'planpage-' + s),
    ['mine'],
  );
  assert.match(src, /data-plan-tab="pages"/);
  assert.match(src, /String\(b\.updatedAt\)\.localeCompare\(String\(a\.updatedAt\)\)/);
  assert.match(src, /else if \(sorted\.length > pagesSeenCount\) setPlanTab\('pages'\);/);
  assert.match(src, /w\.textContent = pageStamp\(pg\.updatedAt\);/);

  // Opens like the plan: inside Senka, a modified click keeps the tab.
  const i = src.indexOf('sidePage.onclick');
  assert.notEqual(i, -1);
  const handler = src.slice(i, i + 400);
  assert.match(handler, /previewHost\.open\(pageDocShare, pageDocTitle \|\| 'Page', 'page'\)/);
  assert.match(handler, /e\.ctrlKey/);
  assert.match(handler, /e\.preventDefault\(\)/);

  // Any publish_page answer looks the list up again while the session is open
  // -- ok:false too (stored locally, online failed) -- on a timer a new
  // message does not cancel.
  assert.match(src, /if \(e\.toolName === 'publish_page' && e\.callId && !replaying\) pageCalls\.add\(e\.callId\);/);
  assert.match(src, /if \(e\.callId && pageCalls\.delete\(e\.callId\)\) schedulePageDoc\(\);/);
  const forget = src.slice(src.indexOf('function forgetPlanDoc()'), src.indexOf('planAcceptBtn.onclick'));
  assert.doesNotMatch(forget, /pageDocTimer|pageDocShare = null/, 'a new message neither cancels the page lookup nor hides the page');
  assert.equal(src.match(/pageCalls\.clear\(\);/g)?.length, src.match(/doneCalls\.clear\(\);/g)?.length, 'cleared wherever the other call sets are');

  // A failed lookup: never touches another session's links, keeps the last good page.
  const caught = load.slice(load.indexOf('} catch (e) {'));
  assert.match(caught, /if \(state\.sessionId !== id\) return failed;/);
  assert.doesNotMatch(caught, /pageDocShare = null/);

  // inline-flex would beat the hidden attribute.
  const css = await read('web', 'app.css');
  assert.match(css, /\.fo-side-link\[hidden\], \.fo-side-accept\[hidden\] \{ display: none; \}/);
});

test('the preview pill frames the server in Senka first, and only falls back to a tab', async () => {
  const src = await read('web', 'app.js');
  const fn = src.slice(src.indexOf('async function pillPreview()'), src.indexOf("$('[data-act=\"pill-preview\"]').onclick"));
  const inSenka = fn.indexOf("previewHost.open(r.url, 'Preview server', 'server')");
  const external = fn.indexOf('host.openExternal(r.url)');
  assert.ok(inSenka !== -1 && external !== -1, 'both ways are there');
  assert.ok(inSenka < external, 'Senka is tried first');
  // The dead-server refusal stays ahead of both.
  assert.ok(fn.indexOf("r.up !== true") < inSenka);
});

test('one preview store; detaching opens the same Senka page as a separate, resizable window', async () => {
  const src = await livePreviewSrc();
  assert.match(src, /searchParams\.set\('preview', 'detached'\)/);
  assert.match(src, /window\.open\(here\.toString\(\), 'senka-live-preview', 'popup,[^']*resizable=yes/);
  assert.match(src, /new BroadcastChannel\(/, 'both windows follow one state');
  assert.match(src, /addEventListener\('storage'/, 'with the storage event as the fallback');
  // A blocked popup must not leave the preview claimed by a window that never opened.
  assert.match(src, /if \(detachedWindow === null\) \{\s*write\(\{ mode: 'docked' \}\)/);
});

test('closing the detached window gives the preview back to Senka, never loses it', async () => {
  const src = await livePreviewSrc();
  // The detached window's own X: its pagehide docks the preview.
  assert.match(src, /addEventListener\('pagehide', \(\) => \{\s*if \(state\.open && state\.mode === 'detached'\) write\(\{ mode: 'docked' \}\)/);
  // And the opener watches the window too, for a browser that skips pagehide.
  assert.match(src, /detachedWindow\.closed/);
  // Dock back is a mode change, not a close.
  assert.match(src, /live-preview-dock"\]'\)\.onclick = \(\) => \{\s*write\(\{ mode: 'docked' \}\)/);
});

test('only the host that shows the preview keeps a live frame', async () => {
  const src = await livePreviewSrc();
  assert.match(src, /swapFrame\(frame0, ''\)/);
  assert.match(src, /frame\.src = url === '' \? 'about:blank' : url;/);
});

test('every open gets a NEW frame: a page that refuses to be left cannot keep the report out (2026-10-29)', async () => {
  const src = await livePreviewSrc();
  assert.match(src, /if \(frame\.dataset\['url'\] !== wanted\) swapFrame\(frame, wanted\);/);
  assert.match(src, /old\.replaceWith\(frame\)/);
  // The only frame.src write is the new frame's; Reload now replaces that
  // frame too, so a sandboxed page cannot keep the old document alive.
  assert.equal((src.match(/\.src = /g) ?? []).length, 1);
});

test('the preview browser accepts only web addresses and remembers at most fifty opened pages', async () => {
  const src = await livePreviewSrc();
  assert.match(src, /\^https\?:\$/);
  assert.match(src, /before\.slice\(-50\)/);
  assert.match(src, /data-act="live-preview-back"/);
  assert.match(src, /data-act="live-preview-forward"/);
  assert.match(src, /data-live-preview-bookmark/);
});

test('the editor panel, which cannot frame a page, keeps opening links its own way', async () => {
  const src = await livePreviewSrc();
  assert.match(src, /const framable = \(\) => [^;]*\/\^https\?:\$\/\.test\(location\.protocol\)/);
  assert.match(src, /open\(url, label, source\) \{\s*if \(!framable\(\)\) return false;/);
});

test('the shell holds the docked surface and mounts it', async () => {
  const src = await read('web', 'app.js');
  assert.match(src, /<section class="fo-live-preview" data-live-preview hidden/);
  assert.match(src, /previewHost\.mount\(\$\('\[data-live-preview\]'\)\)/);
  const css = await read('web', 'app.css');
  assert.match(css, /\.fo-live-preview\[hidden\] \{ display: none; \}/);
  // The shell's own `.fo-shell select` width sits later in the file; only a
  // more specific rule keeps the bar's two selects their natural width.
  assert.match(css, /\.fo-shell \.fo-live-preview-bar select \{ width: auto;/);
});

test('the detached window loads none of the main page bars', async () => {
  const html = await read('web', 'index.html');
  const flag = html.indexOf("searchParams.get('preview') === 'detached'");
  assert.notEqual(flag, -1);
  const guard = html.indexOf('if (!detachedPreview) {', flag);
  assert.ok(guard !== -1 && guard < html.indexOf("import('/push.js')"), 'push and the rest sit behind the guard');
  assert.ok(html.indexOf("import('/procs.js')") > guard);
});

// ---------------------------------------------------------------- 2026-10-13
// Owner: "Odvoji" must be English like the rest of Senka, and must give a
// Senka window (moves, resizes, goes to another monitor) -- not Chrome, which
// had its own storage and said "the preview is back in Senka".

test('the preview toolbar and the detached window speak English', async () => {
  const src = await livePreviewSrc();
  assert.match(src, /data-act="live-preview-detach"[^>]*>Detach<\/button>/);
  assert.match(src, /data-act="live-preview-dock"[^>]*>Dock<\/button>/);
  const app = await read('web', 'app.js');
  const shell = app.slice(app.indexOf('if (previewHost.detachedRoute) {'), app.indexOf("document.title = 'Senka — preview'"));
  assert.match(shell, /The preview is back in the main Senka window/);
  for (const part of [src, shell]) {
    assert.doesNotMatch(part, /Odvoji|Vrati u Senku|vraćen|možeš/);
    // No Serbian letters left in what this code puts on screen.
    const strings = part.split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
    assert.doesNotMatch(strings, /[čćšžđČĆŠŽĐ]/);
  }
});

test('every way into the plan opens the same Pages page inside Senka', async () => {
  const src = await read('web', 'app.js');
  const i = src.indexOf('async function openPlanDoc(quiet)');
  assert.notEqual(i, -1, 'one opener');
  const fn = src.slice(i, src.indexOf('\n  }\n', i));
  // A page not looked up yet is asked for once more before giving up.
  assert.ok(fn.includes('const failed = docShare() === null ? await loadPlanDoc() : null;'));
  assert.match(fn, /previewHost\.open\(docShare\(\), planDocWord\(\), 'page'\)/);
  // The steps in the side panel open it; links and buttons keep their own click.
  assert.match(src, /sideScroll\.addEventListener\('click', \(e\) => \{[\s\S]{0,300}closest\('a, button, input, select, textarea'\)[\s\S]{0,400}void openPlanDoc\(true\);/);
  // The plan card in the log uses the same opener.
  const card = src.slice(src.indexOf('function drawPlanCard(steps)'), src.indexOf('function drawPlanCard(steps)') + 3000);
  assert.match(card, /open\.onclick = \(\) => void openPlanDoc\(false\);/);
  const css = await read('web', 'app.css');
  assert.match(css, /\.fo-side-scroll\[data-doc="yes"\] \.fo-side-card \{ cursor: pointer; \}/);
});

/**
 * app/main.js run in a vm with a stand-in `electron`, so the window-open
 * handler is CALLED, not pattern-matched: Electron itself is not installed in
 * this test runner.
 */
async function electronMain() {

  const code = await read('app', 'main.js');
  const opened: string[] = [];
  const fakeElectron = {
    app: {
      commandLine: { appendSwitch: () => {} },
      requestSingleInstanceLock: () => true,
      whenReady: () => new Promise(() => {}),
      on: () => {},
      quit: () => {},
    },
    ipcMain: { on: () => {} },
    shell: { openExternal: async (u: string) => { opened.push(u); } },
    dialog: { showErrorBox: () => {} },
    Menu: { setApplicationMenu: () => {}, buildFromTemplate: () => ({}) },
  };
  const ctx: Record<string, unknown> = {
    require: (m: string) => (m === 'electron' ? fakeElectron : nodeRequire(m)),
    __dirname: join(process.cwd(), 'app'),
    process: { ...process, env: { ...process.env, ELECTRON_RUN_AS_NODE: undefined, SENKA_PORT: '7777' } },
    console,
    URL,
    setTimeout,
    setInterval,
    clearInterval,
  };
  // The env copy must not carry the key at all (main.js checks presence).
  delete (ctx['process'] as { env: Record<string, unknown> }).env['ELECTRON_RUN_AS_NODE'];
  vm.createContext(ctx);
  vm.runInContext(code, ctx, { filename: 'app/main.js' });
  /** A webContents stand-in that records what main.js hangs on it. */
  const fakeContents = () => {
    const on: Record<string, (...a: unknown[]) => void> = {};
    let handler: ((d: { url: string }) => { action: string; overrideBrowserWindowOptions?: Record<string, unknown> }) | null = null;
    return {
      reloads: 0,
      reload() { this.reloads++; },
      setWindowOpenHandler: (h: typeof handler) => { handler = h; },
      on: (ev: string, f: (...a: unknown[]) => void) => { on[ev] = f; },
      get handler() { return handler; },
      get events() { return on; },
    };
  };
  return { guard: ctx['guardContents'] as (wc: unknown) => void, opened, fakeContents };
}


test('Detach opens a separate Senka window, any other link the real browser', async () => {
  const { guard, opened, fakeContents } = await electronMain();
  assert.equal(typeof guard, 'function', 'main.js has one guard for every window');
  const wc = fakeContents();
  guard(wc);
  const detached = wc.handler!({ url: 'http://127.0.0.1:7777/?session=abc&preview=detached' });
  assert.equal(detached.action, 'allow', 'the preview becomes a window of this app');
  const o = detached.overrideBrowserWindowOptions!;
  assert.equal(o['parent'], undefined, 'no parent: it moves to another monitor on its own');
  assert.equal(o['modal'], undefined);
  assert.equal(o['resizable'], true);
  assert.deepEqual(JSON.parse(JSON.stringify(o['webPreferences'])), { nodeIntegration: false, contextIsolation: true, sandbox: true }, 'the main window\'s own security settings');
  assert.deepEqual(opened, [], 'nothing went to Chrome');

  const other = wc.handler!({ url: 'https://example.com/' });
  assert.equal(other.action, 'deny');
  assert.deepEqual(opened, ['https://example.com/'], 'an outside link still opens in the browser');
  // Another host with the same query is not Senka's preview.
  assert.equal(wc.handler!({ url: 'https://evil.example/?preview=detached' }).action, 'deny');

  // The new window gets the same guard, and a second Detach focuses it instead of opening another.
  let focused = 0;
  let closed = 0;
  const childWc = fakeContents();
  const child = { webContents: childWc, isDestroyed: () => false, focus: () => { focused++; }, close: () => { closed++; }, on: () => {} };
  wc.events['did-create-window']!(child, { url: 'http://127.0.0.1:7777/?preview=detached' });
  assert.equal(typeof childWc.handler, 'function', 'the preview window is guarded too');
  assert.equal(wc.handler!({ url: 'http://127.0.0.1:7777/?preview=detached' }).action, 'deny');
  assert.equal(focused, 1);
  // ...and reloads it, so the page re-claims the preview the opener just docked.
  assert.equal(childWc.reloads, 1);
  // A preview window that cannot load is closed (so the opener docks back), not left blank.
  assert.equal(typeof childWc.events['did-fail-load'], 'function');
  assert.equal(typeof childWc.events['render-process-gone'], 'function');
  childWc.events['render-process-gone']!({}, { reason: 'crashed' });
  assert.equal(closed, 1);
});

test('only web and mail links go to the operating system; file: and custom protocols never', async () => {
  const { guard, opened, fakeContents } = await electronMain();
  const wc = fakeContents();
  guard(wc);
  for (const url of ['file:///C:/Windows/win.ini', 'custom-handler://run', 'ms-settings:privacy', 'not a url']) {
    assert.equal(wc.handler!({ url }).action, 'deny', url);
    let prevented = false;
    wc.events['will-navigate']!({ preventDefault: () => { prevented = true; } }, url);
    assert.equal(prevented, true, `${url}: the window does not navigate there either`);
  }
  assert.deepEqual(opened, [], 'nothing but http, https and mailto reaches shell.openExternal');
  wc.handler!({ url: 'mailto:someone@example.com' });
  wc.events['will-navigate']!({ preventDefault: () => {} }, 'http://example.com/');
  assert.deepEqual(opened, ['mailto:someone@example.com', 'http://example.com/']);
});

test('a preview no detached window answers for comes back into Senka', async () => {
  const src = await livePreviewSrc();
  assert.ok(src.includes("channel.postMessage({ ask: 'holder' })"), 'Senka asks who holds the preview');
  assert.ok(src.includes("if (detachedRoute && state.open && state.mode === 'detached') channel.postMessage({ ask: 'held' })"), 'a live detached window answers');
  assert.ok(src.includes("if (!held && state.open && state.mode === 'detached') write({ mode: 'docked' })"), 'nobody answered: docked back');
});

test('a failed page lookup is said as such, not as "not written yet"', async () => {
  const src = await read('web', 'app.js');
  const fn = src.slice(src.indexOf('async function openPlanDoc(quiet)'), src.indexOf('async function loadPlanDoc()'));
  assert.ok(fn.includes("'could not look up the plan page: ' + failed"));
  assert.ok(fn.includes('if (host.openExternal) await host.openExternal('), 'the editor panel opens it its own way');
  const load = src.slice(src.indexOf('async function loadPlanDoc()'), src.indexOf('function schedulePlanDoc()'));
  assert.ok(load.includes('failed = String(e?.message ?? e);'));
  assert.ok(load.includes('return failed;'));
});

test('the plan card in the log is drawn: the side panel plan is what it shows', async () => {
  const src = await read('web', 'app.js');
  const fn = src.slice(src.indexOf('function renderPlan(steps, into)'), src.indexOf('function renderPlan(steps, into)') + 1500);
  // Every plan is drawn into planHost's card, never with `into` null; the old
  // `into === null` guard left lastPlanSteps null and the card never appeared
  // (measured in a real Electron window, 2026-10-13).
  assert.ok(fn.includes("if (into === null || into === undefined || into === sideSlots.get('')) lastPlanSteps = list;"));
  assert.ok(!/if \(into === null\) lastPlanSteps = list;/.test(fn));
});

test('a session with a prompt page opens THAT as its document, not the five-point report (owner, 2026-11-10)', async () => {
  const src = await readFile(new URL('../web/app.js', import.meta.url), 'utf8');
  assert.match(src, /const promptDoc = \(\) => pageDocId\.startsWith\('prompt-'\)/);
  assert.match(src, /sideDoc\.hidden = !has && !prompt;\s*sideDoc\.dataset\['report'\] = planDocIsReport && !prompt \? 'yes' : 'no';\s*\n\s*sidePage\.hidden = true;/);
});
