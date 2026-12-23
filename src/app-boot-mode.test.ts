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
  const fakeHttp = {
    get: (url: string, _o: unknown, cb: (res: EventEmitter) => void) => {
      const req = Object.assign(new EventEmitter(), { destroy() {} });
      respond(url, cb, req);
      return req;
    },
  };
  const fakeElectron = {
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
    clearInterval,
  };
  vm.createContext(ctx);
  // The window's state is `let` in main.js; a getter appended to the same script reads it.
  vm.runInContext(`${code}\n;globalThis.__t = { get showing() { return showing }, setPage(p) { page = p }, setWin(w) { win = w } };`, ctx, { filename: 'app/main.js' });
  const t = ctx['__t'] as { showing: string; setPage(p: unknown): void; setWin(w: unknown): void };
  t.setPage({ webContents: { loadURL: async (u: string) => void loads.push(u) } });
  t.setWin({});
  return { ctx, t, loads, tasks, html: ctx['offlineHtml'] as (s: string, n?: string) => string, startBoot: ctx['startBoot'] as () => Promise<void> };
}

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
  assert.match(last, /nije postavljen/);
  assert.match(last, /id="boot"/, 'the button is there again, to try once more');
});
