/**
 * The window's boot-mode button (app/main.js, owner 2026-11-26): with the
 * daemon down the window shows its own screen, the button appears only once
 * starting the daemon has failed, and a press opens the boot mode
 * (scripts/safe-mode.ps1) in the same window -- once, however often pressed.
 *
 * main.js runs in a vm with stand-ins for electron, http, child_process and fs,
 * so nothing here reaches this machine's real daemon, tasks or safe mode.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import vm from 'node:vm';

const nodeRequire = createRequire(import.meta.url);
const TOKEN = 'ab'.repeat(32);

/** `safeUp`: whether the boot mode's page answers; `taskStatus`: what schtasks exits with. */
async function boot(opts: { safeUp: boolean; taskStatus: number }) {
  const code = await readFile(join(process.cwd(), 'app', 'main.js'), 'utf8');
  const loads: string[] = [];
  const tasks: string[][] = [];
  const respond = (url: string, cb: (res: EventEmitter) => void, req: EventEmitter) => {
    const safe = url.startsWith('http://127.0.0.1:7790/');
    // The daemon never answers: down for the whole test, and a request left open holds no timer.
    if (!safe) return;
    if (!opts.safeUp) return setImmediate(() => req.emit('error', new Error('ECONNREFUSED')));
    const res = Object.assign(new EventEmitter(), { statusCode: 200, setEncoding() {}, resume() {}, socket: {} });
    setImmediate(() => {
      cb(res);
      res.emit('data', '<title>Senka safe mode</title>');
      res.emit('end');
    });
  };
  const shown: any[] = [], windows: EventEmitter[] = [];
  const fakeHttp = {
    get: (url: string, _o: unknown, cb: (res: EventEmitter) => void) => {
      const req = Object.assign(new EventEmitter(), { destroy() {} });
      respond(url, cb, req);
      return req;
    },
  };
  const fakeElectron = {
    Notification: class extends EventEmitter {
      static isSupported() { return true; }
      constructor(options: unknown) { super(); shown.push(options); windows.push(this); }
      show() {}
      close() {}
    },
    app: { commandLine: { appendSwitch: () => {} }, requestSingleInstanceLock: () => true, whenReady: () => new Promise(() => {}), on: () => {}, quit: () => {}, getPath: () => '' },
    ipcMain: { on: () => {} },
    dialog: { showErrorBox: () => {}, showMessageBox: async () => ({ response: 1 }) },
    Menu: { setApplicationMenu: () => {}, buildFromTemplate: () => ({}) },
  };
  const ctx: Record<string, unknown> = {
    require: (m: string) => {
      if (m === 'electron') return fakeElectron;
      if (m === 'node:http' || m === 'node:https') return fakeHttp;
      if (m === 'node:child_process') return { spawn: () => ({ on() {} }), spawnSync: (_c: string, a: string[]) => (tasks.push([...a]), { status: opts.taskStatus }) };
      if (m === 'node:os') return { ...nodeRequire('node:os'), homedir: () => join(process.cwd(), 'no-such-home') };
      if (m === 'node:fs') return { ...nodeRequire('node:fs'), readFileSync: (f: string, e?: string) => (String(f).endsWith('token') ? TOKEN : nodeRequire('node:fs').readFileSync(f, e)) };
      return nodeRequire(m);
    },
    __dirname: join(process.cwd(), 'app'),
    process: { ...process, platform: 'win32', env: { SENKA_PORT: '7777', LOCALAPPDATA: 'C:\\L' } },
    console,
    URL,
    setTimeout,
    setImmediate,
    setInterval,
    clearTimeout,
    clearInterval,
  };
  vm.createContext(ctx);
  // The window's state is `let` in main.js; a getter appended to the same script reads it.
  vm.runInContext(`${code}\n;globalThis.__t = { get showing() { return showing }, setPage(p) { page = p }, setWin(w) { win = w } };`, ctx, { filename: 'app/main.js' });
  const t = ctx['__t'] as { showing: string; setPage(p: unknown): void; setWin(w: unknown): void };
  t.setPage({ webContents: { loadURL: async (u: string) => void loads.push(u) } });
  t.setWin({});
  return { ctx, t, loads, tasks, shown, windows, html: ctx['offlineHtml'] as (s: string, n?: string) => string, startBoot: ctx['startBoot'] as () => Promise<void> };
}

test('the column needs the inbox and the same account, and retries a lost login before asking to reconnect', async () => {
  const { ctx, t } = await boot({ safeUp: false, taskStatus: 1 });
  const updates: string[] = [];
  t.setPage({ webContents: { executeJavaScript: async (code: string) => updates.push(code) } });
  const answers: string[] = [];
  const loads: string[] = [];
  const url = 'https://app.example/chat';
  const session = { user: { id: 'me' }, access_token: 'test', refresh_token: 'test', expires_at: 4102444800 };
  const observed = { value: JSON.stringify(session), mounted: true, redirected: false };
  const wc = {
    isLoading: () => false, getURL: () => url, loadURL: async (u: string) => loads.push(u),
    executeJavaScriptInIsolatedWorld: async () => observed,
  };
  const column = { waitingSince: Date.now(), config: { url }, view: { webContents: wc }, login: { id: 'new', userId: 'me', value: observed.value }, open: false, ready: false, inbox: false, retries: 0 };
  Object.assign(ctx, { column, answers });
  vm.runInContext(`
    chat = column;
    getJson = async (_, b) => {
      const state = b.reconnect ? 'reconnect' : b.mounted ? 'ready' : 'checking';
      answers.push(state);
      return { state };
    };
  `, ctx);
  const tick = () => vm.runInContext('syncChat(chat)', ctx);
  await tick();
  column.inbox = true;
  await tick();
  assert.equal(column.ready, true);
  observed.value = JSON.stringify({ ...session, user: { id: 'other' } });
  await tick();
  assert.equal(column.ready, false);
  observed.value = '';
  await tick();
  await tick();
  assert.deepEqual(loads, [url, url]);
  assert.deepEqual(answers, ['checking', 'ready', 'checking', 'checking', 'reconnect']);
  assert.equal(updates.length, 2);
  assert.doesNotMatch(updates.join(''), /access_token|refresh_token|userId/);

  // A renderer stuck between two pages cannot hold the next poll hostage.
  column.retries = 0;
  column.waitingSince = Date.now() - 31_000;
  wc.executeJavaScriptInIsolatedWorld = () => new Promise(() => {});
  wc.loadURL = () => new Promise(() => {});
  ctx['setTimeout'] = (f: () => void) => setImmediate(f);
  await tick();
  assert.equal(column.retries, 1);
  assert.equal(column.ready, false);
});

test('a voice result is silent even with the window focused, and only a shown notice is acknowledged', async () => {
  for (const focused of [true, false]) {
    const { ctx, t, shown, windows } = await boot({ safeUp: false, taskStatus: 1 });
    const sent: any[] = [];
    t.setWin({ isFocused: () => focused, flashFrame: () => assert.fail('silent') });
    ctx['mock'] = { shown, sent, windows };
    await vm.runInContext(`
      getJson = async () => ({ ok: true, notices: [], voice: [{ session: "work", key: "sample" }] });
      http.request = () => ({ on() {}, end(body) { mock.sent.push(JSON.parse(body)); } });
      askDaemon()
    `, ctx);
    assert.equal(shown.length, 1);
    assert.equal(shown[0].silent, true);
    assert.equal(shown[0].body, 'The voice task is finished.');
    assert.equal(sent.length, 0);
    windows[0]!.emit('show');
    await vm.runInContext('askDaemon()', ctx);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].op, 'notified');
    assert.equal(shown.length, 1);
  }
});

async function outageWindow(restarting = false) {
  const { ctx, t } = await boot({ safeUp: true, taskStatus: 0 });
  const dialogs: AbortSignal[] = [];
  let now = 0;
  let click!: (response: number) => void;
  t.setWin({ isVisible: () => true, isFocused: () => true });
  Object.assign(ctx, {
    AbortController,
    clock: () => now,
    prompt: (_win: unknown, { signal }: { signal: AbortSignal }) => new Promise((resolve) => {
      dialogs.push(signal);
      click = (response) => resolve({ response });
      signal.addEventListener('abort', () => click(1), { once: true });
    }),
  });
  await vm.runInContext(`
    Date.now = clock;
    dialog.showMessageBox = prompt;
    findDaemon = async () => null;
    getJson = async () => ({ ok: true, restarting: ${restarting} });
    askDaemon()
  `, ctx);
  return {
    ctx, dialogs, t,
    check(seconds: number) {
      now = seconds * 1000;
      return vm.runInContext('watchOutage()', ctx) as Promise<void>;
    },
    pressBoot: () => click(0),
  };
}

test('a planned 124 s restart recovers without a warning, then the usual 90 s limit applies', async () => {
  const { ctx, check, dialogs } = await outageWindow(true);
  await check(90);
  await check(124);
  assert.equal(dialogs.length, 0);
  await vm.runInContext('getJson = async () => ({ ok: true, restarting: false }); askDaemon()', ctx);
  const warning = check(214);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(dialogs.length, 1);
  await vm.runInContext('askDaemon()', ctx);
  assert.ok(dialogs[0]!.aborted, 'the first answer closes the warning without a click');
  await warning;
});

test('the first daemon answer aborts the open warning without boot mode, then the next outage warns once', async () => {
  const { ctx, check, dialogs, t } = await outageWindow();
  const warning = check(90);
  await check(93);
  assert.equal(dialogs.length, 1);
  assert.equal(dialogs[0]!.aborted, false);

  await vm.runInContext('askDaemon()', ctx);
  assert.equal(dialogs[0]!.aborted, true);
  await warning;
  assert.equal(t.showing, 'senka');

  const nextWarning = check(183);
  await check(186);
  assert.equal(dialogs.length, 2);
  assert.equal(dialogs[1]!.aborted, false);
  await vm.runInContext('askDaemon()', ctx);
  await nextWarning;
});

test('even a planned restart offers repair once at three minutes, and checks again on click', async () => {
  const { ctx, check, dialogs, pressBoot, t } = await outageWindow(true);
  await check(179);
  assert.equal(dialogs.length, 0);
  const warning = check(180);
  await check(183);
  assert.equal(dialogs.length, 1);
  vm.runInContext("findDaemon = async () => 'http://127.0.0.1:7777'", ctx);
  pressBoot();
  await warning;
  assert.equal(t.showing, 'senka');
});

test('a continuing outage keeps boot mode available and ignores repeat checks', async () => {
  const { ctx, check, dialogs, pressBoot, t } = await outageWindow();
  vm.runInContext('waitUntilBack = async () => {}', ctx);
  const warning = check(90);
  await check(93);
  assert.equal(dialogs.length, 1);
  pressBoot();
  await warning;
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(t.showing, 'safe');
});

test('a late failed probe cannot warn after recovery or overlap another probe', async () => {
  const { ctx, check, dialogs } = await outageWindow();
  vm.runInContext('let finish; findDaemon = () => new Promise(resolve => { finish = resolve })', ctx);
  const probe = check(90);
  await check(93);
  await vm.runInContext('askDaemon()', ctx);
  vm.runInContext('finish(null)', ctx);
  await probe;
  assert.equal(dialogs.length, 0);
});

test('a panel reload also loads the corner from the same daemon, except during recovery', async () => {
  const { ctx, loads } = await boot({ safeUp: false, taskStatus: 1 });
  vm.runInContext(`
    page.webContents.executeJavaScript = async () => {};
    figure = { isDestroyed: () => false, webContents: page.webContents };
    pageLoaded();
    showing = 'offline';
    pageLoaded();
    showing = 'senka';
    origin = 'http://127.0.0.1:7788';
    pageLoaded();
  `, ctx);
  assert.deepEqual(loads.map(url => new URL(url).origin + new URL(url).pathname), [
    'http://127.0.0.1:7777/figure.html', 'http://127.0.0.1:7788/figure.html',
  ]);
});

test('the offline screen offers the boot mode only once the daemon is really down', async () => {
  const { html } = await boot({ safeUp: true, taskStatus: 0 });
  assert.doesNotMatch(html('starting'), /id="boot"/, 'a slow start shows no button');
  assert.doesNotMatch(html('booting'), /id="boot"/);
  assert.match(html('down'), /<button id="boot"[^>]*document\.title='senka-boot'/, 'down: the button, which only retitles its page');
  assert.match(html('down', '<b>x</b>'), /&lt;b&gt;x&lt;\/b&gt;/, 'a note is escaped');
});

test('a press opens the boot mode in the same window, once, however often pressed', async () => {
  const { t, loads, tasks, startBoot } = await boot({ safeUp: true, taskStatus: 0 });
  await Promise.all([startBoot(), startBoot()]);
  const safe = loads.filter((u) => u.startsWith('http://127.0.0.1:7790/'));
  assert.deepEqual(safe, [`http://127.0.0.1:7790/#${TOKEN}`], 'one load of the boot page, key in the #fragment');
  assert.equal(t.showing, 'safe');
  assert.deepEqual(tasks, [], 'already up: its task is not started again');
});

test('a boot mode that is down is started by its own task; one never installed is said', async () => {
  const missing = await boot({ safeUp: false, taskStatus: 1 });
  await missing.startBoot();
  assert.deepEqual(missing.tasks, [['/Run', '/TN', 'SenkaSafeMode']]);
  assert.equal(missing.t.showing, 'offline');
  const last = decodeURIComponent(missing.loads.filter((u) => u.startsWith('data:')).at(-1)!);
  assert.match(last, /is not set up on this computer/);
  assert.match(last, /id="boot"/, 'the button is there again, to try once more');
});
