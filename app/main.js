/**
 * Senka as its own window.
 *
 * It is a FRAME, not a second system. The daemon already owns the conversation,
 * the policy and the models; this opens a window onto the same page the browser
 * and the editor panel load, from the same file. Nothing here decides anything.
 *
 * That is the whole design. An Electron app that reimplemented any part of the
 * UI would be a third copy to keep in step with the other two, and the first
 * thing to drift.
 *
 * What the window buys over a browser tab:
 *
 *   - The microphone. A browser only exposes getUserMedia on a secure origin,
 *     so dictation is unavailable over plain http from anywhere but localhost.
 *     Electron grants it per-permission, which is why the phone cannot dictate
 *     and this window can.
 *   - It survives. A tab gets closed by accident among thirty others; a window
 *     with its own icon in the taskbar does not.
 *   - It is not a VS Code update away from breaking.
 *   - It stays. Closed, it hides beside the clock and keeps saying what
 *     happens, in the corner of the screen: what the daemon sends to the
 *     owner's phone, and the team chat's messages.
 *   - The team chat (config/chat.json), as a column beside the conversation.
 *     Still a frame: the column is the chat site's own page, not a chat
 *     written here.
 */

/**
 * ELECTRON_RUN_AS_NODE turns this binary into plain Node, and `require('electron')`
 * then returns the path to the executable instead of the API -- so `app` is a
 * string's worth of undefined and the first line of real work throws.
 *
 * Measured 2026-09-19: VS Code sets this variable for its extension host, so a
 * terminal opened inside the editor inherits it, and launching from there fails
 * with `Cannot read properties of undefined (reading 'whenReady')` -- which
 * points at this file rather than at the environment that broke it.
 *
 * Detected and named, not worked around: the variable cannot be unset from
 * inside the process that already started wrong. What this does is replace an
 * error about `whenReady` with one about the actual cause.
 */
if (process.env.ELECTRON_RUN_AS_NODE !== undefined) {
  console.error(
    'Senka: ELECTRON_RUN_AS_NODE is set, so Electron started as plain Node and has no window API.\n' +
      'This usually means the terminal was opened inside VS Code, which sets it for its extension host.\n\n' +
      'Start it from a normal terminal, or clear the variable first:\n' +
      '  PowerShell : Remove-Item Env:\\ELECTRON_RUN_AS_NODE; npm start\n' +
      '  bash       : env -u ELECTRON_RUN_AS_NODE npm start',
  );
  process.exit(1);
}

const { app, BaseWindow, BrowserWindow, WebContentsView, Tray, Notification, Menu, nativeImage, powerMonitor, ipcMain, session, shell, dialog, desktopCapturer } = require('electron');
const { spawn, spawnSync } = require('node:child_process');
const { join } = require('node:path');
const { readFileSync, statSync, writeFileSync } = require('node:fs');
const { homedir } = require('node:os');
const http = require('node:http');
const https = require('node:https');

/**
 * Two Chromium defaults that the chat column cannot live with. Both measured
 * on 2026-11-22 (Electron 33.4.11, Windows 11) before the column was built:
 *
 *   - A hidden window's timers drop to ONE PER MINUTE after about four
 *     minutes. The chat's live connection is kept up by a timer, so a Senka
 *     left in the tray would stop hearing about messages. With the first
 *     switch they kept time for the whole run (7.5 minutes hidden).
 *   - With Chromium's own "is this window covered" tracking on, a page in a
 *     side view reports itself hidden while it is on screen, and paints
 *     nothing. With it off, the page is visible exactly when its view and its
 *     window are -- which is also what tells the chat a closed column is not
 *     being read.
 *
 * Command-line switches, so they must be set before the app is ready.
 */
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');

/**
 * Where the daemon listens. Overridable for a second instance or a test.
 *
 * `||` throughout, never `??` mixed with `||`: that mix is a SyntaxError, and
 * the rename on 2026-09-20 wrote exactly it, so the window would not start at
 * all until 2026-10-05. `||` also treats an empty variable as unset.
 */
const PORT = Number(process.env.SENKA_PORT || process.env.FABLE_PORT || 7777);
/** The LaunchAgent scripts/install.sh registers on a Mac; must match it. */
const MAC_AGENT_LABEL = 'com.senka.daemon';
/** Who Windows says a notification is from; the installer's shortcut carries the same id (package.json build.appId). */
const APP_ID = 'com.disturbedmedia.senka';
const ICON = join(__dirname, 'icon.png');

/**
 * A window for another daemon (SENKA_PORT: the preview, a test) is a second
 * app with its own profile, not a second copy sharing this one's. So the lock
 * taken at the bottom of this file means "one window per daemon": opening
 * Senka again brings back the one hidden in the tray instead of starting a
 * twin, and the other daemon's window is not turned away by it.
 */
if (PORT !== 7777) app.setPath('userData', `${app.getPath('userData')}-${PORT}`);

/**
 * Where the window points, found by asking rather than assumed.
 *
 * It was a constant `http://127.0.0.1:${PORT}`. A daemon with a Tailscale
 * certificate serves HTTPS only, so on such a machine the window found
 * "nothing listening", started a second launcher, and gave up after 25 s while
 * the daemon was answering on the same port -- measured 2026-10-05 on the
 * owner's machine (http: no answer, https: 200). Same fault the editor panel
 * had on 2026-09-22; see daemonUrl() in extension/src/extension.ts.
 */
let origin = `http://127.0.0.1:${PORT}`;

/**
 * The daemon this window starts, when it had to start one.
 *
 * Held so it can be stopped on quit -- but ONLY if this window started it. A
 * daemon that was already running belongs to whoever started it, most likely
 * the scheduled task, and killing it on quit would take down the editor panel
 * and the phone with it.
 */
let spawned = null;
/** The window, and in it the view that shows the daemon's page. */
let win = null;
let page = null;
/**
 * The chat column, when the daemon has one configured (config/chat.json):
 * `{ config, view, open, unread, ... }`. Loaded when the window opens and kept
 * loaded while closed, so a message is heard with the column shut.
 */
let chat = null;
/** The icon beside the clock. While it exists, closing the window hides it there; without it, closing quits as before. */
let tray = null;
/** True once the app is really quitting, so the window's close is let through. */
let quitting = false;
/**
 * The detached live preview, when one is open: a second Senka window, not a
 * browser tab (owner, 2026-10-13: "Detach" must give a Senka window that moves,
 * resizes and goes to another monitor -- it used to open Chrome, whose own
 * storage knew nothing of the preview and said "the preview is back in Senka").
 */
let previewWin = null;
/** Senka's figure in the corner of the screen (web/figure.html), or null. */
let figure = null;

/**
 * What the page view shows: 'senka' (the daemon's page), 'offline' (the
 * window's own screen while the daemon does not answer) or 'safe' (the boot
 * mode's page). Owner, 2026-11-26: the window opens even when the daemon is
 * down, and the way to repair it is a button in it, not a separate app.
 */
let showing = 'senka';
/** A boot-mode start in progress, so a second press starts nothing. */
let booting = false;
/** A loop waiting for the daemon to come back is running. */
let watching = false;
/** When the daemon last answered askDaemon. */
let lastHeard = Date.now();
let restartPending = false;
/** One check and prompt per outage, including after the owner chooses to wait. */
let outage = null;

function daemonAnswered(restarting = false) {
  lastHeard = Date.now();
  restartPending = restarting;
  outage?.abort();
  outage = null;
}

/**
 * The boot mode is scripts/safe-mode.ps1, the service apart from Senka (its
 * own task, port and folder; no node, no daemon). The window only starts its
 * task and shows its page -- every action there goes to that service, never
 * through the daemon, so it works exactly when the daemon does not.
 */
const SAFE_PORT = 7790;
const SAFE_TASK = 'SenkaSafeMode';
const SAFE_TOKEN = join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'senka-safe-mode', 'token');
/** No answer from the daemon this long, with the window open on its page, and the boot mode is offered. */
const OUTAGE_MS = 90_000;
// A planned restart took 124 s on 27 Dec. A stuck start must still offer repair.
const RESTART_MS = 180_000;

/** The web preferences of every Senka window. One object, so the preview window cannot drift to weaker ones. */
const WEB_PREFERENCES = Object.freeze({
  // No preload, no node integration, no remote module. The page is the same
  // one a browser loads and has no business touching this process -- it
  // talks to the daemon over HTTP like every other client.
  nodeIntegration: false,
  contextIsolation: true,
  sandbox: true,
});

/**
 * Whether `url` is Senka's own detached-preview route (web/app.js livePreview:
 * the same page with `?preview=detached`). Only that one URL becomes a Senka
 * window; every other link still opens in the real browser.
 */
function isDetachedPreview(url) {
  if (!url.startsWith(`${origin}/`)) return false;
  try {
    return new URL(url).searchParams.get('preview') === 'detached';
  } catch {
    return false;
  }
}

/**
 * Whether `url` is a published Senka page (`/p/<id>`) opened as a standalone
 * app window (`?app=1`). Runs in its own isolated Electron partition
 * (`page:<id>`) so it shares no cookies, storage or token with the main window.
 */
function standalonePageId(url) {
  if (!url.startsWith(`${origin}/p/`)) return null;
  try {
    const u = new URL(url);
    if (u.searchParams.get('app') !== '1') return null;
    const m = /^\/p\/([a-z0-9][a-z0-9-]{0,63})(?:\/|$)/.exec(u.pathname);
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

/** Schemes a link may hand to the operating system: never file: or an installed protocol handler. */
const OUTSIDE_SCHEMES = new Set(['http:', 'https:', 'mailto:']);

function openOutside(url) {
  let scheme = '';
  try {
    scheme = new URL(url).protocol;
  } catch {}
  if (OUTSIDE_SCHEMES.has(scheme)) void shell.openExternal(url);
  else console.warn(`Senka: a ${scheme || 'malformed'} link was not opened outside (only http, https and mailto are)`);
}

/**
 * Links and navigation, the same for the main window and the preview window:
 * the detached preview opens as its own Senka window, anything else in the
 * real browser, and no window can be navigated away from the daemon.
 */
function guardContents(wc) {
  wc.setWindowOpenHandler(({ url }) => {
    // The page's chat button opens the chat's address. In a browser that is a
    // new tab; here it is the column, opened or closed.
    if (chat !== null && url === chat.config.url) {
      setChatOpen(!chat.open);
      return { action: 'deny' };
    }
    if (isDetachedPreview(url)) {
      // One preview window: a second Detach brings the open one forward.
      if (previewWin !== null && !previewWin.isDestroyed()) {
        // The page that asked takes the refusal as a blocked popup and docks
        // the preview, which would leave this window empty. Reloaded, the
        // preview route re-claims the preview (web/app.js livePreview), so it
        // ends up in the window just brought forward.
        previewWin.webContents.reload();
        previewWin.focus();
        return { action: 'deny' };
      }
      return {
        action: 'allow',
        // No `parent` and not modal: a window of its own, so it moves to
        // another monitor, maximizes and stays up while the main one is used.
        // Same session as the main window (the default one), so the token,
        // the permission handler and the preview's store are shared.
        overrideBrowserWindowOptions: {
          width: 1280,
          height: 900,
          minWidth: 420,
          minHeight: 320,
          resizable: true,
          movable: true,
          maximizable: true,
          fullscreenable: true,
          backgroundColor: '#1e1e1e',
          title: 'Senka — preview',
          icon: join(__dirname, 'icon.png'),
          autoHideMenuBar: true,
          webPreferences: { ...WEB_PREFERENCES },
        },
      };
    }
    const pageId = standalonePageId(url);
    if (pageId !== null) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          width: 1024,
          height: 760,
          minWidth: 360,
          minHeight: 280,
          resizable: true,
          movable: true,
          maximizable: true,
          fullscreenable: true,
          backgroundColor: '#171512',
          title: `Senka — ${pageId}`,
          icon: join(__dirname, 'icon.png'),
          autoHideMenuBar: true,
          webPreferences: { ...WEB_PREFERENCES, partition: `page:${pageId}` },
        },
      };
    }
    openOutside(url);
    return { action: 'deny' };
  });
  wc.on('did-create-window', (child, details) => {
    if (!isDetachedPreview(details.url)) return;
    previewWin = child;
    guardContents(child.webContents);
    child.on('closed', () => {
      if (previewWin === child) previewWin = null;
    });
    // A preview window that cannot load, or whose page died, is closed and
    // said: closed, the main window sees it go and docks the preview back
    // (web/app.js livePreview); left open, it would hold the preview blank.
    child.webContents.on('did-fail-load', (_e, code, description, url, isMainFrame) => {
      if (!isMainFrame) return;
      dialog.showErrorBox('Senka preview could not load', `The preview window could not open ${url}.\n\n${description} (${code})\n\nThe preview is back in the main Senka window.`);
      if (!child.isDestroyed()) child.close();
    });
    child.webContents.on('render-process-gone', (_e, details) => {
      console.warn(`Senka preview window: page gone (${details?.reason ?? 'unknown'}); closing it so the preview docks back`);
      if (!child.isDestroyed()) child.close();
    });
  });
  wc.on('will-navigate', (e, url) => {
    if (!url.startsWith(`${origin}/`)) {
      e.preventDefault();
      openOutside(url);
    }
  });
}

/**
 * One request to `${base}/api/status`. Resolves to whether it answered and,
 * over HTTPS, the DNS name the certificate is for.
 *
 * The certificate is NOT verified here, and only here: this asks "is a daemon
 * on this port", and a Tailscale certificate never names 127.0.0.1, so a
 * verified request would always say no. The page itself is then loaded under
 * the certificate's own name, with normal verification.
 */
function probe(base) {
  const secure = base.startsWith('https:');
  return new Promise((resolve) => {
    const req = (secure ? https : http).get(
      `${base}/api/status`,
      { timeout: 1500, rejectUnauthorized: false },
      (res) => {
        let certName = '';
        if (secure) {
          const san = res.socket.getPeerCertificate?.()?.subjectaltname ?? '';
          certName = /DNS:([^,\s]+)/.exec(san)?.[1] ?? '';
        }
        res.resume();
        resolve({ up: res.statusCode !== undefined && res.statusCode < 500, certName });
      },
    );
    req.on('error', () => resolve({ up: false, certName: '' }));
    req.on('timeout', () => {
      req.destroy();
      resolve({ up: false, certName: '' });
    });
  });
}

/**
 * The daemon's own description in ~/.senka/daemon.json, when it is for OUR
 * port. Several daemons can run on one machine (the owner's does) and the file
 * holds whichever wrote last -- measured 2026-10-05: a test daemon on 7790
 * while the live one served 7777. So it only lends scheme and host to the port
 * this window was asked to use, and never moves the window to another port.
 */
function readDiscovery() {
  try {
    const o = JSON.parse(readFileSync(join(homedir(), '.senka', 'daemon.json'), 'utf8'));
    return o !== null && typeof o === 'object' && o.port === PORT ? o : null;
  } catch {
    // Missing or half-written during a restart; callers fall back.
    // Not logged: the file holds a token, and a parse error can quote it.
    return null;
  }
}

function discoveredBase() {
  const o = readDiscovery();
  if (o === null) return null;
  const scheme = o.scheme === 'https' ? 'https' : 'http';
  const host = typeof o.host === 'string' && o.host !== '' ? o.host : '127.0.0.1';
  return `${scheme}://${host}:${PORT}`;
}

/**
 * The daemon's token, from the same file, or '' when it runs without one.
 *
 * Asked on every request to the daemon, so it re-reads only when the file
 * changed (a restarted daemon may carry a new token). A read that fails while
 * a token is known -- the file caught half-written during a restart -- keeps
 * the last good one rather than sending a burst of requests without it.
 *
 * Why it failed is said once per change, by error CODE and port only: those
 * never quote the file, which holds the token. Silence here would look exactly
 * like the symptom this exists to fix ("this daemon needs a token").
 */
let tokenCache = { mtimeMs: -1, token: '' };
let lastTokenProblem = '';

function tokenProblem(why) {
  if (why === lastTokenProblem) return;
  lastTokenProblem = why;
  if (why !== '') console.warn(`Senka window: ${why}; requests to the daemon go without a token`);
}

function discoveredToken() {
  const file = join(homedir(), '.senka', 'daemon.json');
  let mtimeMs;
  try {
    mtimeMs = statSync(file).mtimeMs;
  } catch (e) {
    tokenProblem(`${file} is not readable (${e?.code ?? e?.name ?? 'unknown'})`);
    return tokenCache.token;
  }
  if (mtimeMs === tokenCache.mtimeMs) return tokenCache.token;

  let o;
  try {
    o = JSON.parse(readFileSync(file, 'utf8'));
  } catch (e) {
    // Not cached as read: the next request tries again.
    tokenProblem(`${file} could not be read (${e?.code ?? e?.name ?? 'unknown'})`);
    return tokenCache.token;
  }
  if (o === null || typeof o !== 'object' || o.port !== PORT) {
    tokenProblem(`${file} describes port ${o?.port}, this window uses ${PORT}`);
    tokenCache = { mtimeMs, token: '' };
    return '';
  }
  tokenProblem('');
  tokenCache = { mtimeMs, token: typeof o.token === 'string' ? o.token : '' };
  return tokenCache.token;
}

/** The origin a daemon answers at, or null when nothing on PORT answers. */
async function findDaemon() {
  const found = discoveredBase();
  if (found !== null && (await probe(found)).up) return found;

  if ((await probe(`http://127.0.0.1:${PORT}`)).up) return `http://127.0.0.1:${PORT}`;

  const tls = await probe(`https://127.0.0.1:${PORT}`);
  // A wildcard name is not a host. Without a usable name the page is tried at
  // 127.0.0.1, and if the certificate refuses that, did-fail-load says so.
  if (tls.up) return `https://${tls.certName && !tls.certName.startsWith('*') ? tls.certName : '127.0.0.1'}:${PORT}`;
  return null;
}

/** Wait for it to answer, or give up. Returns where it answered, or null. */
async function waitForDaemon(ms = 25_000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const found = await findDaemon();
    if (found !== null) return found;
    await new Promise((r) => setTimeout(r, 400));
  }
  return null;
}

/**
 * Start the daemon the way THIS machine starts it.
 *
 * First choice is the machine's own `Senka` scheduled task. The owner's task
 * runs run-daemon.ps1 with the vault keys and the bind address it was set up
 * with; a colleague's, made by install.ps1, runs run-local.ps1. Whichever it
 * is, it is the launcher that machine was configured for -- this window does
 * not need to know which. A daemon started that way belongs to the task, so
 * there is no child to hold and it is never stopped on quit.
 *
 * With no task, the colleague launcher. It used to be run-daemon.ps1, which
 * reaches for the owner's secrets helper by an absolute path and, on any
 * other machine, started a daemon with whatever happened to be in the
 * environment. run-local.ps1 is the one written for a machine whose keys live
 * in Senka's own Settings.
 *
 * Never `node src/daemon.ts` directly: a launcher is what sets the subscription
 * CLIs on and restarts after an update.
 */
function startDaemon({ useTask }) {
  const mac = process.platform === 'darwin';
  if (useTask) {
    // Exit 0 means the task was STARTED, not that Senka came up -- the caller
    // waits, and falls back to run-local.ps1 when it does not. On a Mac the
    // same job is the LaunchAgent install.sh registers (MAC_AGENT_LABEL).
    const task = mac
      ? spawnSync('/bin/launchctl', ['kickstart', `gui/${process.getuid()}/${MAC_AGENT_LABEL}`], { stdio: 'ignore' })
      : spawnSync('schtasks', ['/Run', '/TN', 'Senka'], { windowsHide: true, stdio: 'ignore' });
    if (task.status === 0) return { child: null, viaTask: true };
  }

  const repo = join(__dirname, '..');
  const child = mac
    ? spawn('/bin/bash', [join(repo, 'scripts', 'run-local.sh'), '--port', String(PORT)], { cwd: repo, detached: false, stdio: 'ignore' })
    : spawn(
    'powershell',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(repo, 'scripts', 'run-local.ps1'), '-Port', String(PORT)],
    { cwd: repo, windowsHide: true, detached: false, stdio: 'ignore' },
  );
  child.on('error', () => {
    /* reported by the wait below, which is the thing that actually matters */
  });
  return { child, viaTask: false };
}

function createWindow(offline = false) {
  // A window that HOLDS views rather than one that is a page: the chat column
  // sits beside the page, so the page is really that much narrower and lays
  // itself out as in a smaller window -- nothing is drawn over its right edge.
  win = new BaseWindow({
    width: 1100,
    height: 780,
    minWidth: 520,
    minHeight: 420,
    // Matches the page's own background, so the window does not flash white
    // before the first paint.
    backgroundColor: '#1e1e1e',
    title: 'Senka',
    icon: ICON,
    autoHideMenuBar: true,
  });
  page = new WebContentsView({ webPreferences: { ...WEB_PREFERENCES } });
  page.setBackgroundColor('#1e1e1e');
  win.contentView.addChildView(page);
  const wc = page.webContents;

  // The microphone, which is the concrete reason this window exists. Granted
  // only to this origin, and only for media: an approval that covered every
  // permission would be a worse default than the browser's.
  wc.session.setPermissionRequestHandler((asking, permission, callback) => {
    const fromUs = asking.getURL().startsWith(`${origin}/`);
    // 'fullscreen' too: without it a video's own full-screen button did nothing (owner, 2026-11-24).
    callback(fromUs && (permission === 'media' || permission === 'audioCapture' || permission === 'fullscreen'));
  });

  // Meeting recording (web/meeting.js) asks getDisplayMedia for the computer's
  // own sound -- the other people in an online call. Without a handler Electron
  // refuses every such request. Our origin only; the screen is offered because
  // the API needs a video source, and meeting.js stops that track at once.
  // 'loopback' is the Windows system mix; where it is not offered, meeting.js
  // finds no audio track and says it records the microphone only.
  wc.session.setDisplayMediaRequestHandler((request, callback) => {
    const url = request.frame?.url ?? request.securityOrigin ?? '';
    if (!url.startsWith(`${origin}/`) && url !== origin) {
      callback({});
      return;
    }
    desktopCapturer
      .getSources({ types: ['screen'] })
      .then((sources) => callback(sources.length > 0 ? { video: sources[0], audio: 'loopback' } : {}))
      .catch((e) => {
        console.error(`display media: no screen source: ${String(e)}`);
        callback({});
      });
  });

  followFullScreen(page);

  // The token, for requests to OUR daemon only. Credential routes (keys,
  // accounts) refuse an untokened request even from this machine, because a
  // worker's shell runs here too (src/discovery.ts). The editor panel reads the
  // token from ~/.senka/daemon.json, which only this Windows account can read;
  // the window now does the same. Measured 2026-10-10 on the owner's machine:
  // without it, Settings -> Accounts said "this daemon needs a token" while the
  // panel, on the same daemon, showed the keys.
  wc.session.webRequest.onBeforeSendHeaders((details, callback) => {
    const headers = details.requestHeaders;
    if (details.url.startsWith(`${origin}/`) && !Object.keys(headers).some((k) => k.toLowerCase() === 'authorization')) {
      const token = discoveredToken();
      if (token !== '') headers['Authorization'] = `Bearer ${token}`;
    }
    callback({ requestHeaders: headers });
  });

  // A link to somewhere else opens in the real browser rather than turning this
  // window into one, and the shell is never navigated away from the daemon.
  // The one exception is the detached live preview, which becomes a second
  // Senka window (guardContents).
  guardContents(wc);

  // A daemon that answered the probe can still refuse the page: a certificate
  // that does not name the host loaded, a name MagicDNS cannot resolve. Without
  // this the window stays blank and nothing anywhere says why.
  wc.on('did-fail-load', (_e, code, description, url, isMainFrame) => {
    if (!isMainFrame) return;
    if (showing !== 'senka') {
      // -3 is a load replaced by the next one. The boot page's address carries its key, so it is not shown.
      if (code !== -3 && showing === 'safe') showOffline('down', `The boot mode page could not be opened: ${description} (${code}).`);
      return;
    }
    dialog.showErrorBox(
      'Senka could not load',
      `Senka is running, but the window could not open ${url}.\n\n${description} (${code})\n\n` +
        'Try it in a browser at the same address to see the full error.',
    );
  });

  // The page is told about the chat column again after every load of its own.
  wc.on('did-finish-load', pageLoaded);

  // The title is ours: "Senka · <version> · <date>" -- the version is the one
  // thing a colleague is asked for. A window of views takes no title from a
  // page, so there is nothing to refuse.
  void showVersion();
  // Re-read now and then: an update restarts the daemon under an open window.
  const titleTimer = setInterval(() => void showVersion(), 5 * 60_000);

  // The offline screen's button retitles its page: the page has no other door into this process
  // (a #hash does not move on a data: page -- measured 2026-11-26).
  wc.on('page-title-updated', (_e, title) => {
    if (showing === 'offline' && title === 'senka-boot') void startBoot();
  });

  if (offline) showOffline('starting');
  else
    wc.loadURL(origin).catch(() => {
      /* reported by did-fail-load above, with the reason */
    });

  // Views do not follow their window, so every change of its inside is laid
  // out here: a resize, maximize, full screen, the menu bar shown with Alt.
  win.contentView.on('bounds-changed', layout);
  layout();
  // Keys go to a view, and a new window has given them to none.
  wc.focus();
  for (const ev of ['focus', 'blur', 'show', 'hide', 'minimize', 'restore']) win.on(ev, attention);

  // With the icon beside the clock, closing only hides the window there: the
  // chat keeps listening and notifications keep coming. Quit is in that
  // icon's menu and in the window's own (both set `quitting` on the way).
  win.on('close', (e) => {
    if (quitting || tray === null) return;
    e.preventDefault();
    win.hide();
  });
  win.on('closed', () => {
    clearInterval(titleTimer);
    // The pages a closed window held do not close with it; left open they
    // would run on with nothing to show them.
    wc.close();
    chat?.view.webContents.close();
    win = null;
    page = null;
    chat = null;
    // Closing Senka closes its preview too: the preview window alone would
    // keep the app running with nothing to dock back into.
    if (previewWin !== null && !previewWin.isDestroyed()) previewWin.close();
    // Without the page nothing would speak through the figure, and it would keep the app alive.
    if (figure !== null && !figure.isDestroyed()) figure.close();
  });
  if (figure === null && cornerPrefs().hidden !== true) createFigure();
}

// ---------------------------------------------------------------- the figure in the corner

/** The character's height in each size the menu offers, from the tiniest up; 'small' is the one she starts in. The page zooms her to the window (web/figure.js fit). */
const CORNER_SIZES = { tiny: ['Tiny', 72], xsmall: ['Extra small', 108], small: ['Small', 144], normal: ['Normal', 180], large: ['Large', 234], xlarge: ['Extra large', 288] };
/** The characters (web/figure.js LOOKS, web/figure-<id>-*.png). A look saved before them opens as Senka. */
const CORNER_LOOKS = { senka: 'Senka', iskra: 'Iskra', kap: 'Kap', oblacko: 'Oblačko' };
const HOTKEYS = ['Control+Shift+Space', 'Control+Alt+Space'];
/** Where the owner put it (its bottom-right corner), the look he picked, and whether he hid it for good. */
const cornerFile = () => join(app.getPath('userData'), 'corner.json');
let corner = null;
let cornerDrag = null;
let hotkey = null;

function cornerPrefs() {
  if (corner !== null) return corner;
  try {
    corner = JSON.parse(readFileSync(cornerFile(), 'utf8'));
  } catch {
    corner = {}; // first run
  }
  return corner;
}

function saveCorner(change) {
  corner = { ...cornerPrefs(), ...change };
  try {
    writeFileSync(cornerFile(), JSON.stringify(corner));
  } catch (e) {
    console.warn(`Senka icon: its place and look were not saved (${e.message})`);
  }
}

const look = () => (Object.hasOwn(CORNER_LOOKS, cornerPrefs().look) ? cornerPrefs().look : 'senka');
const size = () => (Object.hasOwn(CORNER_SIZES, cornerPrefs().size) ? cornerPrefs().size : 'small');

/** The corner window: the character's square on the right, 160 px for its line of text to the left. */
function cornerSize() {
  const height = CORNER_SIZES[size()][1];
  return { width: 160 + height, height };
}

/** Say a line beside the icon. */
function cornerNote(text) {
  if (figure === null || figure.isDestroyed()) return;
  figure.webContents.executeJavaScript(`window.senkaNote?.(${JSON.stringify(text)})`).catch(() => {});
}

/** Start or stop talking: the page does it, as if its own button was pressed. */
function talk() {
  if (win === null || page === null || showing !== 'senka') {
    showWindow();
    return;
  }
  page.webContents.setBackgroundThrottling(false); // it talks while the window is hidden
  page.webContents.executeJavaScript("window.dispatchEvent(new Event('senka-talk'))", true).catch(() => cornerNote('Senka does not answer yet.'));
}

function typeToSenka() {
  showWindow();
  page?.webContents.focus();
  page?.webContents.executeJavaScript("document.querySelector('[data-input]')?.focus()").catch(() => {});
}

function cornerMenu() {
  Menu.buildFromTemplate([
    { label: 'Talk', accelerator: hotkey ?? undefined, registerAccelerator: false, click: talk },
    { label: 'Type to Senka', click: typeToSenka },
    { type: 'separator' },
    {
      label: 'Character',
      submenu: Object.entries(CORNER_LOOKS).map(([id, label]) => ({
        label,
        type: 'radio',
        checked: look() === id,
        click: () => {
          saveCorner({ look: id });
          figure?.webContents.executeJavaScript(`window.senkaLook?.(${JSON.stringify(id)})`).catch(() => {});
        },
      })),
    },
    {
      label: 'Size',
      submenu: Object.entries(CORNER_SIZES).map(([id, [label]]) => ({
        label,
        type: 'radio',
        checked: size() === id,
        // It grows from the corner it stands in: placeFigure keeps its bottom right where it was.
        click: () => (saveCorner({ size: id }), placeFigure()),
      })),
    },
    // Forgetting the dragged place is the snap: she goes back beside the chat field and follows it.
    { label: 'Snap next to the chat field', click: () => (saveCorner({ right: undefined, bottom: undefined }), placeFigure(), followComposer()) },
    {
      label: 'Move to the bottom right corner',
      click: () => {
        const { workArea: a } = require('electron').screen.getPrimaryDisplay();
        saveCorner({ right: a.x + a.width - 8, bottom: a.y + a.height - 6 });
        placeFigure();
      },
    },
    { label: 'Hide the icon until the next start', click: () => figure?.hide() },
    // Only with the icon beside the clock: it is the way back.
    ...(tray === null ? [] : [{ label: 'Hide the icon for good', click: () => (saveCorner({ hidden: true }), figure?.close()) }]),
  ]).popup({ window: figure });
}

/** A press on the icon is a click unless the pointer travels: then the window follows it. */
function cornerPress() {
  if (figure === null || cornerDrag !== null) return;
  const { screen } = require('electron');
  const from = screen.getCursorScreenPoint();
  const [x, y] = figure.getPosition();
  const drag = { moved: false, timer: null };
  drag.timer = setInterval(() => {
    const at = screen.getCursorScreenPoint();
    if (!drag.moved && Math.hypot(at.x - from.x, at.y - from.y) < 5) return;
    drag.moved = true;
    figure?.setBounds({ x: x + at.x - from.x, y: y + at.y - from.y, ...cornerSize() });
  }, 16);
  cornerDrag = drag;
}

function cornerRelease() {
  if (cornerDrag === null) return;
  clearInterval(cornerDrag.timer);
  const { moved } = cornerDrag;
  cornerDrag = null;
  if (!moved) return talk();
  if (figure === null) return;
  const b = figure.getBounds();
  saveCorner({ right: b.x + b.width, bottom: b.y + b.height });
  placeFigure();
}

/** Only the corner window may ask for these. */
const fromCorner = (fn) => (e, ...args) => {
  if (figure !== null && !figure.isDestroyed() && e.sender === figure.webContents) fn(...args);
};
ipcMain.on('senka-corner:press', fromCorner(cornerPress));
ipcMain.on('senka-corner:release', fromCorner(cornerRelease));
ipcMain.on('senka-corner:menu', fromCorner(cornerMenu));
// Clicks pass through everywhere but over the icon itself.
ipcMain.on('senka-corner:hover', fromCorner((over) => figure.setIgnoreMouseEvents(over !== true, { forward: true })));

/** The key that calls Senka from any program. Said beside the icon when another program holds it. */
function claimHotkey() {
  // A second daemon's window (preview, a test) must not take the key from the real one.
  if (PORT !== 7777) return;
  const { globalShortcut } = require('electron');
  hotkey = HOTKEYS.find((k) => globalShortcut.register(k, talk)) ?? null;
  app.on('will-quit', () => globalShortcut.unregisterAll());
  if (hotkey === HOTKEYS[0]) return;
  const say = hotkey === null ? 'Ctrl+Shift+Space is taken. Click the icon to call me.' : 'Ctrl+Shift+Space is taken. I use Ctrl+Alt+Space.';
  console.warn(`Senka icon: ${say}`);
  figure?.webContents.once('did-finish-load', () => cornerNote(say));
}

/**
 * Senka's figure, always on screen in the bottom-right corner (owner,
 * 2026-12-17). It never takes focus (`focusable: false`), and lets clicks
 * through everywhere but on the icon: a click starts the talk, dragging moves
 * it, the right button picks a character. The page (the daemon's figure.html) hears
 * the main page over a BroadcastChannel; corner-preload.js carries the mouse.
 */
function createFigure() {
  figure = new BrowserWindow({
    ...cornerSize(),
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    focusable: false,
    alwaysOnTop: true,
    title: 'Senka figure',
    webPreferences: { ...WEB_PREFERENCES, preload: join(__dirname, 'corner-preload.js') },
  });
  figure.setIgnoreMouseEvents(true, { forward: true });
  figure.setAlwaysOnTop(true, 'screen-saver'); // above full-screen programs too
  placeFigure();
  figure.once('ready-to-show', () => figure?.showInactive());
  figure.on('closed', () => {
    figure = null;
  });
  // A daemon that was not answering yet, or a restart under the window: try again,
  // so the figure does not stay empty until the next outage happens to reload it.
  figure.webContents.on('did-fail-load', (_e, code, why) => {
    if (code === -3) return; // aborted by the next load, not a failure
    console.warn(`Senka figure: ${origin}/figure.html did not load (${why}); trying again in 5 s`);
    setTimeout(loadFigure, 5000);
  });
  loadFigure();
}

/** The place beside the chat field as last measured; kept while Senka's window is away, so she does not jump. */
let docked = null;

/** Until she is dragged she stands right of the chat field, their bottoms level (owner, 2027-01-01). */
async function followComposer() {
  const snapped = () => figure !== null && !figure.isDestroyed() && cornerDrag === null && typeof cornerPrefs().right !== 'number';
  if (!snapped() || win === null || page === null || showing !== 'senka' || !win.isVisible() || win.isMinimized()) return;
  const box = await page.webContents
    .executeJavaScript("(() => { const r = document.querySelector('[data-composer]')?.getBoundingClientRect(); return r && r.width > 0 ? { right: r.right, bottom: r.bottom } : null; })()")
    .catch(() => null); // a page that is loading: asked again on the next tick
  if (box === null || !snapped() || win === null || page === null) return;
  const { screen } = require('electron');
  const at = win.getContentBounds();
  const zoom = page.webContents.getZoomFactor();
  const x = Math.round(at.x + box.right * zoom);
  const y = Math.round(at.y + box.bottom * zoom);
  const { workArea: a } = screen.getDisplayNearestPoint({ x, y });
  // Her square starts at the field's right edge; never past the screen.
  const next = { right: Math.min(x + CORNER_SIZES[size()][1], a.x + a.width), bottom: Math.min(y, a.y + a.height) };
  if (next.right === docked?.right && next.bottom === docked?.bottom) return;
  docked = next;
  placeFigure();
}

/**
 * Where the owner dragged it; else beside the chat field; else the bottom-right
 * of the main screen's work area (never on the taskbar). A place on a screen
 * that is gone falls back there too.
 */
function placeFigure() {
  if (figure === null || figure.isDestroyed()) return;
  // Read here, not at the top: the screen module is usable only once the app is ready.
  const { screen } = require('electron');
  let { right, bottom } = typeof cornerPrefs().right === 'number' ? cornerPrefs() : (docked ?? {});
  const onScreen = typeof right === 'number' && typeof bottom === 'number' && screen.getAllDisplays().some(({ workArea: a }) => right > a.x + 96 && right <= a.x + a.width + 20 && bottom > a.y + 40 && bottom <= a.y + a.height + 20);
  if (!onScreen) {
    const a = screen.getPrimaryDisplay().workArea;
    right = a.x + a.width - 8;
    bottom = a.y + a.height - 6;
  }
  const { width, height } = cornerSize();
  figure.setBounds({ x: right - width, y: bottom - height, width, height });
}

/** (Re)load the figure from the daemon -- also after the daemon came back on another port. */
function loadFigure() {
  if (figure === null || figure.isDestroyed()) return;
  figure.webContents.loadURL(`${origin}/figure.html?look=${look()}`).catch(() => {
    /* said and retried by the did-fail-load handler in createFigure */
  });
}

// ---------------------------------------------------------------- daemon down: the boot mode

const escapeHtml = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

/**
 * The window's own screen for a daemon that does not answer. 'starting' has no
 * button on purpose: a slow start is not an outage. 'down' has the button,
 * 'booting' says the boot mode is on its way.
 */
function offlineHtml(state, note = '') {
  const text = {
    starting: ['Senka is starting…', 'The daemon (the part of Senka that runs in the background) does not answer yet. Waiting up to 50 seconds.'],
    down: ['Senka does not answer', `The daemon does not answer on port ${PORT}, and starting it did not help. Boot mode is a service of its own, apart from Senka: it shows her state, and lets you restart her or start an agent that repairs her.`],
    booting: ['Starting boot mode…', 'Waiting for boot mode to answer.'],
  }[state];
  const logs = join(__dirname, '..', 'state');
  return `<!doctype html><meta charset="utf-8"><title>Senka</title>
<style>body{font:15px "Segoe UI",sans-serif;background:#1e1e1e;color:#eee;max-width:640px;margin:15vh auto;padding:0 24px}
h1{font-size:22px;font-weight:600}p{color:#bbb;line-height:1.5}.note{color:#f3c98b}small{color:#888}
button{font:inherit;padding:10px 18px;border-radius:6px;border:1px solid #555;background:#2a2622;color:#f3e6cf;cursor:pointer}button:disabled{opacity:.5;cursor:default}</style>
<h1>${escapeHtml(text[0])}</h1><p>${escapeHtml(text[1])}</p>${note ? `<p class="note">${escapeHtml(note)}</p>` : ''}
${state === 'down' ? `<button id="boot" onclick="this.disabled=true;document.title='senka-boot'">Start boot mode</button>
<p><small>Logs: ${escapeHtml(join(logs, 'daemon.log'))} and ${escapeHtml(join(logs, 'run-local.log'))}. The installer, which starts Senka at sign-in: ${process.platform === 'darwin' ? 'Senka-Setup.command' : 'scripts\\install.ps1'}. When Senka works again, this window goes back to her by itself.</small></p>` : ''}`;
}

function showOffline(state, note = '') {
  if (page === null) return;
  showing = 'offline';
  page.webContents.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(offlineHtml(state, note))}`).catch(() => {});
}

/** Whether the boot mode's page answers -- its own page, not merely something on its port. */
function safeAnswers() {
  return new Promise((resolve) => {
    const req = http.get(`http://127.0.0.1:${SAFE_PORT}/`, { timeout: 1500 }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve(res.statusCode === 200 && body.includes('<title>Senka safe mode</title>')));
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
  });
}

/** The button: start the boot mode's task when it is not up, and show its page in this window. */
async function startBoot() {
  if (booting || page === null) return;
  booting = true;
  try {
    if (process.platform !== 'win32') return showOffline('down', 'Boot mode exists only on Windows.');
    showOffline('booting');
    if (!(await safeAnswers())) {
      const run = spawnSync('schtasks', ['/Run', '/TN', SAFE_TASK], { windowsHide: true, stdio: 'ignore' });
      if (run.status !== 0) return showOffline('down', 'Boot mode is not set up on this computer. It is set up once: scripts\\safe-mode.ps1 -Install');
      const deadline = Date.now() + 20_000;
      while (!(await safeAnswers())) {
        if (Date.now() > deadline) return showOffline('down', `Boot mode was started, but after 20 s it still does not answer on port ${SAFE_PORT}.`);
        await new Promise((r) => setTimeout(r, 500));
      }
    }
    let token = '';
    try {
      token = readFileSync(SAFE_TOKEN, 'utf8').trim();
    } catch {
      /* said just below */
    }
    if (!/^[0-9a-f]{32,}$/.test(token)) return showOffline('down', 'Boot mode runs, but its key was not found; set it up again: scripts\\safe-mode.ps1 -Install');
    showing = 'safe';
    // The key rides in the #fragment, which is never sent over the wire (scripts/safe-mode.ps1).
    page.webContents.loadURL(`http://127.0.0.1:${SAFE_PORT}/#${token}`).catch(() => {});
  } finally {
    booting = false;
    void waitUntilBack();
  }
}

/** Back to the daemon's page. Out of the boot mode only when the owner says so: an agent may still be at work there. */
async function backToSenka(ask) {
  if (win === null || page === null || showing === 'senka') return;
  if (showing === 'safe' && ask) {
    const { response } = await dialog.showMessageBox(win, {
      type: 'info',
      title: 'Senka',
      buttons: ['Back to Senka', 'Stay in boot mode'],
      defaultId: 0,
      cancelId: 1,
      message: 'Senka works again.',
      detail: 'You can also go back later, from the menu Senka > Back to Senka.',
    });
    if (response !== 0 || showing !== 'safe') return;
  }
  showing = 'senka';
  page.webContents.loadURL(origin).catch(() => {});
  loadFigure();
}

/** Wait, as long as it takes, for the daemon to answer again, then go back to it. One loop at a time. */
async function waitUntilBack() {
  if (watching) return;
  watching = true;
  try {
    let found = await findDaemon();
    while (found === null) {
      await new Promise((r) => setTimeout(r, 3000));
      found = await findDaemon();
    }
    origin = found;
    daemonAnswered();
    await backToSenka(true);
  } finally {
    watching = false;
  }
}

/** No daemon when the window opened: start it as before, and only when that fails say it is down. */
async function bringUp() {
  let started = startDaemon({ useTask: true });
  spawned = started.child;
  let found = await waitForDaemon();
  // The task ran but nothing came up (moved folder, broken action, a hung
  // run): one try with this clone's own launcher before giving up.
  if (found === null && started.viaTask) {
    started = startDaemon({ useTask: false });
    spawned = started.child;
    found = await waitForDaemon();
  }
  if (found === null && showing === 'offline') showOffline('down');
  await waitUntilBack();
}

/** Ask before leaving the page so nothing typed is lost. A reply cancels even an in-flight check. */
async function watchOutage() {
  const limit = restartPending ? RESTART_MS : OUTAGE_MS;
  if (showing !== 'senka' || outage || watching || win === null || !win.isVisible() || Date.now() - lastHeard < limit) return;
  outage = new AbortController();
  const { signal } = outage;
  const found = await findDaemon();
  if (signal.aborted) return;
  if (found !== null) return daemonAnswered();
  if (showing !== 'senka' || win === null || !win.isVisible()) {
    outage = null;
    return;
  }
  const { response } = await dialog.showMessageBox(win, {
    signal,
    type: 'warning',
    title: 'Senka',
    buttons: ['Open boot mode', 'Wait'],
    defaultId: 0,
    cancelId: 1,
    message: 'Senka does not answer.',
    detail: `The daemon has not answered for more than ${limit / 1000} s. Boot mode is a service of its own that lets you restart Senka or start an agent that repairs her.`,
  });
  if (response !== 0 || signal.aborted || showing !== 'senka') return;
  const back = await findDaemon();
  if (signal.aborted || showing !== 'senka' || win === null) return;
  if (back !== null) return daemonAnswered();
  showOffline('down');
  void startBoot();
}

/** Bring the window back: from the tray, the taskbar, or a second start of Senka. */
function showWindow() {
  if (win === null) {
    createWindow();
    return;
  }
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

/** The chat column's width; narrower only in a window too small to give it that. */
const CHAT_WIDTH = 420;

/** The view in HTML full screen (a video's own button), or null: it gets the whole window. */
let fullView = null;

/**
 * A view does not grow with its window on its own: in HTML full screen the
 * view that asked takes the whole screen and the other steps aside until it
 * ends. Both the Senka page and the chat column (owner 2026-11-24: the chat
 * column's video button did nothing -- its view stayed 420 px wide).
 */
function followFullScreen(view) {
  let wasFull = false;
  view.webContents.on('enter-html-full-screen', () => {
    fullView = view;
    wasFull = win?.isFullScreen() ?? false;
    win?.setFullScreen(true);
    layout();
  });
  view.webContents.on('leave-html-full-screen', () => {
    if (fullView !== view) return;
    fullView = null;
    if (!wasFull) win?.setFullScreen(false);
    layout();
  });
}

/** Place the page and, beside it, the chat column. */
function layout() {
  if (win === null || page === null) return;
  const { width, height } = win.contentView.getBounds();
  if (chat?.open && (fullView === chat.view || (fullView === null && chat.viewerOpen))) {
    page.setVisible(false);
    chat.view.setVisible(true);
    chat.view.setBounds({ x: 0, y: 0, width, height });
    return;
  }
  page.setVisible(true);
  const column = chat !== null && chat.open && fullView === null ? Math.round(Math.min(CHAT_WIDTH, width / 2)) : 0;
  chat?.view.setVisible(fullView === null);
  page.setBounds({ x: 0, y: 0, width: width - column, height });
  // One pixel of the window's own colour stays between the two as the divider.
  if (column > 0) chat.view.setBounds({ x: width - column + 1, y: 0, width: column - 1, height });
}

function pageLoaded() {
  tellPage();
  if (showing === 'senka') loadFigure();
}

/**
 * Tell the page what it cannot see: whether the chat column is open and how
 * many messages are unread. One way only -- the page still has no door into
 * this process; it asks for the column by opening the chat's address
 * (guardContents), exactly as it would in a browser.
 */
function tellPage() {
  if (page === null) return;
  const state = JSON.stringify({ chat: chat === null ? null : { open: chat.open, unread: chat.unread, ready: chat.ready } });
  page.webContents
    .executeJavaScript(`window.senkaWindow=${state};window.dispatchEvent(new CustomEvent('senka-window',{detail:window.senkaWindow}))`)
    .catch(() => {
      /* between two loads there is no page to tell; did-finish-load tells the next one */
    });
}

/** Have the page open what a notification was about (a session's address); '/' means only "come forward". */
function openInPage(url) {
  if (page === null || typeof url !== 'string' || !url.startsWith('/') || url === '/') return;
  page.webContents.executeJavaScript(`window.dispatchEvent(new CustomEvent('senka-open',{detail:${JSON.stringify(url)}}))`).catch(() => {});
}

// ---------------------------------------------------------------- the chat column

/** Only standalone chats use a persistent browser profile. Linked accounts get a fresh in-memory partition per sign-in. */
const CHAT_PARTITION = 'persist:chat';
/** No keyboard or mouse for this long means nobody is reading, whatever is on screen. */
const AWAY_SECONDS = 120;

/** Whether the chat column is on screen in the window in front. */
function chatInFront() {
  return win !== null && chat !== null && chat.open && win.isVisible() && !win.isMinimized() && win.isFocused();
}

/** Whether a person is looking at the chat column now: it is in front, and someone is at the machine. */
function looking() {
  return chatInFront() && powerMonitor.getSystemIdleTime() < AWAY_SECONDS;
}

/** The window came forward, went away, or the person did: stop the taskbar flashing, and tell the chat page. */
function attention() {
  if (win !== null && win.isFocused()) win.flashFrame(false);
  if (chat === null) return;
  const now = looking();
  if (now === chat.looking) return;
  chat.looking = now;
  chat.view.webContents.send('senka-chat:looking', now);
}

/**
 * The chat's own page, in a column of its own (config/chat.json, handed over
 * by the daemon). It is the site's page, signed in to here once -- nothing of
 * the chat is copied or re-made in Senka.
 */
function createChat(config, login = null) {
  const partition = login ? `chat-${login.id}` : CHAT_PARTITION;
  const ses = session.fromPartition(partition);
  // Copying text is all the chat page is granted. It does not show
  // notifications itself: it hands them to this window (chat-preload.js),
  // which knows whether anyone is looking and what a click should open.
  // And full screen, for a video's own button (owner 2026-11-24: it did nothing).
  const granted = (permission) => permission === 'clipboard-sanitized-write' || permission === 'fullscreen';
  ses.setPermissionRequestHandler((_wc, permission, callback) => callback(granted(permission)));
  ses.setPermissionCheckHandler((_wc, permission) => granted(permission));
  // The page marks a conversation read whenever one is open in it -- also in
  // a column nobody is looking at -- and a message marked read is one the
  // phone is never told about. So the requests that mark read (the config
  // names them) pass only while a person IS looking; the page's own retry, or
  // its next look, marks them then.
  ses.webRequest.onBeforeRequest((details, callback) => {
    let path = '';
    try {
      path = new URL(details.url).pathname;
    } catch {}
    callback({ cancel: config.readRequests.some((p) => path.includes(p)) && !looking() });
  });

  const view = new WebContentsView({
    webPreferences: { ...WEB_PREFERENCES, partition, preload: join(__dirname, 'chat-preload.js') },
  });
  view.setBackgroundColor('#1e1e1e');
  // Not put in the window until the column is opened (setChatOpen). A page
  // that loads takes the keys of the window it is in, seen or not -- measured
  // 2026-11-22: the closed column's page loaded and typing in Senka went
  // nowhere. Outside the window it loads and listens just the same, and has
  // no keys to take.
  chat = { config, view, login, seed: !!login, ready: !login, retries: 0, waitingSince: Date.now(), open: false, viewerOpen: false, unread: 0, looking: false };
  const wc = view.webContents;
  if (login) {
    // The panel mounts even when its conversation list fails. Observe its own
    // request, without inspecting a single message or marking anything read.
    const inboxResult = (r) => {
      if (chat?.view !== view || r.webContentsId !== wc.id || r.method !== 'POST' || r.url.split('?')[0] !== login.inbox) return;
      chat.inbox = r.statusCode >= 200 && r.statusCode < 300;
      if (!chat.inbox) chatReady(false);
    };
    ses.webRequest.onCompleted(inboxResult);
    ses.webRequest.onErrorOccurred(inboxResult);
  }
  followFullScreen(view);

  // A link leaves for the real browser; the column never leaves the chat's site.
  const site = `${new URL(config.url).origin}/`;
  wc.setWindowOpenHandler(({ url }) => {
    openOutside(url);
    return { action: 'deny' };
  });
  const keepChatOnSite = (e, url) => {
    if (url.startsWith(site)) return;
    e.preventDefault();
    openOutside(url);
  };
  wc.on('will-navigate', keepChatOnSite);
  wc.on('will-redirect', (e, url, _inPlace, isMainFrame) => {
    if (isMainFrame) keepChatOnSite(e, url);
  });
  // "(3) Title": the chat's own count of unread messages, the one its tab shows.
  wc.on('page-title-updated', (_e, title) => {
    if (chat?.view === view) setUnread(Number(/^\((\d+)\+?\)/.exec(title)?.[1] ?? 0));
  });
  wc.on('did-finish-load', () => {
    if (chat === null) return;
    chat.looking = looking();
    wc.send('senka-chat:looking', chat.looking);
  });
  // No network when Senka started, or a page that died: tried again, because
  // a chat that never loaded is a chat that says nothing -- silently.
  const again = () =>
    setTimeout(() => {
      if (chat !== null && chat.view === view) wc.loadURL(config.url).catch(() => {});
    }, 30_000);
  wc.on('did-fail-load', (_e, code, _description, _url, isMainFrame) => {
    // -3 is a load this code replaced with another one, not a failure.
    if (isMainFrame && code !== -3) again();
  });
  const resetViewer = () => {
    if (chat?.view !== view || !chat.viewerOpen) return;
    chat.viewerOpen = false;
    layout();
  };
  wc.on('did-start-navigation', (_e, next, inPlace, isMainFrame) => {
    if (isMainFrame && !inPlace) resetViewer();
    if (login && isMainFrame && chat?.view === view && (!inPlace || next.split(/[?#]/)[0] !== config.url.split(/[?#]/)[0])) {
      chat.inbox = false;
      chat.waitingSince = Date.now();
      chatReady(false);
    }
  });
  wc.on('render-process-gone', () => {
    if (login && chat?.view === view) chatReady(false);
    resetViewer();
    again();
  });
  wc.loadURL(config.url).catch(() => {
    /* did-fail-load above tries again */
  });

  layout();
  tellPage();
  trayMenu();
}

/** Open or close the column. Closed, the chat stays loaded and listening. */
function setChatOpen(open) {
  if (chat === null || win === null || chat.open === open || (open && !chat.ready)) return;
  chat.open = open;
  if (open) win.contentView.addChildView(chat.view);
  else win.contentView.removeChildView(chat.view);
  layout();
  (open ? chat.view : page).webContents.focus();
  tellPage();
  attention();
}

/** The dot on the taskbar button while messages are unread. Drawn here: a file would be one more thing to ship. */
let unreadDot = null;
function dot() {
  if (unreadDot !== null) return unreadDot;
  const size = 16;
  const bitmap = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (Math.hypot(x - 7.5, y - 7.5) > 7) continue;
      // BGRA: the red the page uses for "needs you".
      bitmap.set([0x4a, 0x55, 0xe5, 0xff], (y * size + x) * 4);
    }
  }
  unreadDot = nativeImage.createFromBitmap(bitmap, { width: size, height: size });
  return unreadDot;
}

/** The chat's unread count changed (its page title says so). */
function setUnread(count) {
  if (chat === null || count === chat.unread) return;
  chat.unread = count;
  tellPage();
  if (process.platform === 'win32' && win !== null) win.setOverlayIcon(count > 0 ? dot() : null, count > 0 ? `${count} unread` : '');
  tray?.setToolTip(count > 0 ? `Senka — ${count} unread in ${chat.config.label} chat` : 'Senka');
}

// ---------------------------------------------------------------- notifications in the corner

/**
 * Notifications on screen or in the system's list, by tag. Held on purpose:
 * one that is garbage-collected loses its click. A newer one with the same
 * tag replaces the older, so a busy conversation is one card, not ten.
 */
const notices = new Map();

function notify({ tag, title, body, silent = false, onClick, onShown }) {
  if (!Notification.isSupported()) return;
  notices.get(tag)?.close();
  notices.delete(tag);
  const n = new Notification({ title, body, silent, icon: ICON });
  notices.set(tag, n);
  if (notices.size > 40) notices.delete(notices.keys().next().value);
  n.on('failed', (_event, reason) => {
    if (notices.get(tag) === n) notices.delete(tag);
    console.warn(`Senka window: Windows or the desktop rejected a notification: ${reason}`);
  });
  n.on('click', () => {
    notices.delete(tag);
    onClick();
  });
  if (onShown) n.once('show', onShown);
  n.show();
  if (!silent && win !== null && !win.isFocused()) win.flashFrame(true);
}

/** Ids of the chat's notifications already shown: one row of its ledger is one notification, however often it is handed over. */
const told = new Set();

/**
 * The chat page hands over a notification (chat-preload.js): the same row its
 * site sends to the phone, with the same words. The chat page knows which
 * conversation the person is reading and hands us only the others.
 */
function fromChat(e) {
  if (chat === null) return false;
  const wc = chat.view.webContents;
  return e.sender === wc && e.senderFrame === wc.mainFrame &&
    e.senderFrame.url.startsWith(`${new URL(chat.config.url).origin}/`);
}

ipcMain.on('senka-chat:notify', (e, n) => {
  if (!fromChat(e) || !chat.ready || n === null || typeof n !== 'object') return;
  const text = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');
  const title = text(n.title, 120);
  if (title === '') return;
  const id = text(n.id, 80);
  if (id !== '') {
    if (told.has(id)) return;
    told.add(id);
    if (told.size > 500) told.delete(told.values().next().value);
  }
  const path = text(n.url, 600);
  if (!/^\/(?!\/)/.test(path)) return;
  const chatUrl = new URL(chat.config.url);
  const address = new URL(path, chatUrl);
  if (address.origin !== chatUrl.origin) return;
  const inChat = address.pathname === chatUrl.pathname;
  notify({
    tag: text(n.tag, 80) || `chat-${id}`,
    title,
    body: text(n.body, 300),
    silent: n.silent === true,
    onClick: () => {
      if (chat === null) return;
      // News about the rest of the site opens there, in the real browser.
      if (!inChat) {
        openOutside(address.href);
        return;
      }
      showWindow();
      setChatOpen(true);
      chat.view.webContents.send('senka-chat:open', address.pathname + address.search + address.hash);
    },
  });
});

ipcMain.on('senka-chat:media-viewer', (e, open) => {
  if (!fromChat(e) || !chat.open || typeof open !== 'boolean') return;
  chat.viewerOpen = open;
  layout();
});

/** The chat page's own close button. */
ipcMain.on('senka-chat:close', (e) => {
  if (fromChat(e)) setChatOpen(false);
});

/** This machine's own address of the daemon: `origin` may be its tailnet name, which the daemon treats as a remote caller. */
function loopback() {
  return origin.startsWith('https:') ? `https://127.0.0.1:${PORT}` : `http://127.0.0.1:${PORT}`;
}

ipcMain.on('senka-chat:seed', (e) => {
  const seed = fromChat(e) && chat.seed && e.senderFrame.url === chat.config.url;
  if (seed) chat.seed = false;
  e.returnValue = seed ? chat.login : null;
});

function chatReady(ready) {
  if (!chat || chat.ready === ready) return;
  chat.ready = ready;
  if (!ready) setChatOpen(false);
  tellPage();
}

function discardChat() {
  if (!chat) return;
  setChatOpen(false);
  setUnread(0);
  const wc = chat.view.webContents;
  chat = null;
  wc.close();
  tellPage();
  trayMenu();
}

/** Read from an isolated world, so the remote page cannot supply a fake storage getter. */
async function syncChat(column) {
  const { login, config, view } = column;
  const wc = view.webContents;
  const url = new URL(config.url);
  let observed = null;
  if (!wc.isLoading() && wc.getURL().startsWith(url.origin + '/')) {
    const read = wc.executeJavaScriptInIsolatedWorld(1001, [{ code: `location.origin === ${JSON.stringify(url.origin)} && ({
      value: localStorage.getItem(${JSON.stringify(login.name)}),
      mounted: location.pathname === ${JSON.stringify(url.pathname)} && !!document.querySelector('[data-comms-panel]'),
      redirected: location.pathname !== ${JSON.stringify(url.pathname)}
    })` }]).catch(() => null);
    // Navigation can suspend the isolated world. Never leave the polling loop locked.
    let timer;
    observed = await Promise.race([read, new Promise(resolve => { timer = setTimeout(() => resolve(null), 5000); })])
      .finally(() => clearTimeout(timer));
  }
  if (column !== chat) return;
  let session;
  try {
    session = JSON.parse(observed?.value ?? 'null');
  } catch {
    session = null;
  }
  const same = session?.user?.id === login.userId && !!session.access_token && !!session.refresh_token;
  const mounted = same && observed.mounted && column.inbox === true && session.expires_at * 1000 > Date.now();
  if (!mounted) chatReady(false);
  const lost = observed && (!same || observed.redirected);
  const stalled = !mounted && Date.now() - column.waitingSince > 30_000;
  const retry = lost || stalled;
  const reconnect = retry && column.retries >= 2;
  const changed = mounted && observed.value !== login.value;
  const answer = await getJson(`${loopback()}/api/desktop`, {
    id: login.id, mounted, reconnect, ...(changed ? { value: observed.value } : {}),
  });
  if (column !== chat) return;
  if (answer?.state === 'off') return discardChat();
  if (answer?.state === 'ready' && mounted && column.inbox && !wc.isLoading() && wc.getURL().split(/[?#]/)[0] === config.url.split(/[?#]/)[0]) {
    if (changed) login.value = observed.value;
    column.retries = 0;
    column.waitingSince = Date.now();
    chatReady(true);
  } else {
    chatReady(false);
    if ((retry && !reconnect) || (stalled && answer?.state === 'checking')) {
      column.retries++;
      column.waitingSince = Date.now();
      if (lost) column.seed = true;
      void wc.loadURL(config.url).catch(() => {}); // did-fail-load schedules another try.
    }
  }
}

/** The stamp of the newest daemon message seen; null until the daemon has answered once. */
let noticeMark = null;

/**
 * Ask the daemon what it sent to the owner's phone since last time -- "Senka
 * needs your approval", a finished turn, a landed merge -- and show it in the
 * corner. The same messages, from the same place (src/push.ts), so the phone
 * and this machine cannot disagree about what is news. Not while Senka is
 * the window in front: there the page says it itself.
 *
 * The same answer carries the chat column's config, which is how a window
 * learns it has one.
 */
async function askDaemon() {
  const api = `${loopback()}/api/desktop`;
  const r = await getJson(api + (noticeMark === null ? '' : `?since=${noticeMark}`));
  if (r?.ok !== true) {
    if (chat?.login) chatReady(false);
    return;
  }
  daemonAnswered(r.restarting === true);
  if (win === null) return;
  if (chat && (chat.config.url !== r.chat?.url || chat.login?.id !== r.chatId)) discardChat();
  if (chat === null && typeof r.chat?.url === 'string' && Array.isArray(r.chat.readRequests)) {
    if (!r.chat.signInApp) createChat(r.chat);
    else if (r.chatId) {
      const answer = await getJson(api, { id: r.chatId, restore: true });
      if (win && answer?.login?.id === r.chatId) createChat(r.chat, answer.login);
    }
  }
  if (chat?.login && !chat.syncing) {
    const column = chat;
    column.syncing = true;
    void syncChat(column).catch(() => {
      if (column === chat) chatReady(false);
    }).finally(() => { column.syncing = false; });
  }
  noticeMark = Number(r.mark) || 0;
  for (const item of r.voice ?? []) {
    const tag = 'voice-' + item.key;
    if (notices.has(tag)) continue;
    notify({
      tag, title: 'Senka', silent: true, body: 'The voice task is finished.',
      onClick: () => { showWindow(); openInPage('/?session=' + encodeURIComponent(item.session)); },
      onShown: () => {
        const url = loopback() + '/api/voice/jobs';
        const req = (url.startsWith('https:') ? https : http).request(url, {
          method: 'POST', rejectUnauthorized: false, headers: { 'content-type': 'application/json' },
        }, res => {
          res.resume();
          if (res.statusCode !== 200) console.warn('Senka: voice notification not confirmed');
        });
        req.on('error', () => console.warn('Senka: voice notification not confirmed'));
        req.end(JSON.stringify({ op: 'notified', key: item.key }));
      },
    });
  }
  if (!Array.isArray(r.notices) || win.isFocused()) return;
  for (const n of r.notices) {
    if (typeof n?.title !== 'string') continue;
    notify({
      tag: typeof n.tag === 'string' && n.tag !== '' ? n.tag : `senka-${n.at}`,
      title: n.title,
      body: typeof n.body === 'string' ? n.body : '',
      onClick: () => {
        showWindow();
        openInPage(n.url);
      },
    });
  }
}

// ---------------------------------------------------------------- the icon beside the clock

/** Bring the figure back through the app: a window shown from outside takes no clicks. */
function showFigure() {
  saveCorner({ hidden: undefined });
  if (figure === null || figure.isDestroyed()) {
    figure = null;
    createFigure();
    return;
  }
  // Hide first: the app may think it is hidden while it is on screen, or the reverse.
  figure.hide();
  placeFigure();
  figure.setIgnoreMouseEvents(true, { forward: true });
  figure.showInactive();
}

function trayMenu() {
  if (tray === null) return;
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: 'Open Senka', click: showWindow },
      { label: 'Show the icon', click: showFigure },
      ...(chat === null
        ? []
        : [
            {
              label: `${chat.config.label} chat`,
              click: () => {
                showWindow();
                setChatOpen(true);
              },
            },
          ]),
      { type: 'separator' },
      { label: 'Quit Senka', click: () => app.quit() },
    ]),
  );
}

function createTray() {
  const image = nativeImage.createFromPath(ICON);
  if (image.isEmpty()) {
    // make-icon.mjs failed or was never run. Without the icon there is nowhere
    // to hide the window to, so closing it quits, as it always did.
    console.warn(`Senka window: ${ICON} is missing, so there is no icon beside the clock and closing the window quits Senka`);
    return;
  }
  const side = process.platform === 'darwin' ? 18 : 32;
  tray = new Tray(image.resize({ width: side, height: side }));
  tray.setToolTip('Senka');
  tray.on('click', showWindow);
  trayMenu();
}

/**
 * Windows names a notification after the Start Menu shortcut that carries the
 * app's id. Measured 2026-11-22: with no id the heading read
 * "electron.app.Electron"; with an id and no such shortcut, the id itself;
 * with both, the shortcut's name. scripts/install.ps1 makes Senka's shortcuts
 * without an id, so it is put on them here -- only on shortcuts that start
 * THIS copy, and only when it is missing. The same id also keeps a pinned
 * shortcut and the running window one taskbar button instead of two.
 */
function claimAppId() {
  if (process.platform !== 'win32') return;
  // Another daemon's window (SENKA_PORT) is another app: it must not share a taskbar button, or notifications' name, with this one.
  const id = PORT === 7777 ? APP_ID : `${APP_ID}.${PORT}`;
  app.setAppUserModelId(id);
  if (app.isPackaged || PORT !== 7777) return;
  const roaming = app.getPath('appData');
  for (const lnk of [
    join(roaming, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Senka.lnk'),
    join(app.getPath('desktop'), 'Senka.lnk'),
    join(roaming, 'Microsoft', 'Internet Explorer', 'Quick Launch', 'User Pinned', 'TaskBar', 'Senka.lnk'),
  ]) {
    try {
      const s = shell.readShortcutLink(lnk);
      const ours = s.target.toLowerCase() === process.execPath.toLowerCase() && s.args.toLowerCase().includes(__dirname.toLowerCase());
      if (ours && s.appUserModelId !== id) shell.writeShortcutLink(lnk, 'update', { appUserModelId: id });
    } catch {
      /* no such shortcut on this machine: nothing to put the id on */
    }
  }
}

/**
 * Put the running daemon's version in the window title.
 *
 * Asked over loopback (127.0.0.1), not through `origin`: on a machine with a
 * Tailscale certificate `origin` is the tailnet name, which the daemon treats
 * as a remote caller needing a token. Loopback is this machine's own window.
 * On any failure the title just stays "Senka" -- a missing version must never
 * cost the window.
 */
async function showVersion() {
  const v = await getJson(`${loopback()}/api/version`);
  if (win === null) return;
  const r = v?.running;
  if (!r || typeof r.sha !== 'string') {
    win.setTitle('Senka');
    return;
  }
  const d = new Date(r.date);
  const when = Number.isNaN(d.getTime()) ? '' : ` · ${d.toLocaleDateString()}`;
  const newer = v.update?.state === 'available' ? ' · update available' : '';
  win.setTitle(`Senka · ${r.sha}${when}${newer}`);
}

/** JSON over loopback only (see probe). Chat credentials never go into an address. */
function getJson(url, post) {
  const secure = url.startsWith('https:');
  return new Promise((resolve) => {
    const client = secure ? https : http;
    const options = post ? { method: 'POST', headers: { 'content-type': 'application/json' }, timeout: 12_000 } : { timeout: 3000 };
    const req = client.request(url, { ...options, rejectUnauthorized: false }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        return resolve(null);
      }
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => (body += c));
      res.on('end', () => {
        try {
          resolve(JSON.parse(body));
        } catch {
          resolve(null);
        }
      });
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => {
      req.destroy();
      resolve(null);
    });
    req.end(post ? JSON.stringify(post) : undefined);
  });
}

/**
 * A menu with the three things a window like this needs, and nothing else.
 *
 * Reload matters more than it looks: the page is served by a daemon that gets
 * restarted during development, and without it the only way to pick up a change
 * is to quit and reopen.
 */
function buildMenu() {
  // Written out rather than taken as roles: a role acts on "the window's
  // page", and this window has two -- so each acts on the one with the keys.
  const target = () => (chat !== null && chat.open && chat.view.webContents.isFocused() ? chat.view.webContents : (page?.webContents ?? null));
  const zoom = (step) => {
    const wc = target();
    if (wc !== null) wc.setZoomLevel(step === 0 ? 0 : wc.getZoomLevel() + step);
  };
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      {
        label: 'Senka',
        submenu: [
          { label: 'Reload', accelerator: 'CmdOrCtrl+R', click: () => target()?.reload() },
          {
            // Out of the boot mode (or the offline screen) once the daemon answers again.
            label: 'Back to Senka',
            click: async () => {
              const found = await findDaemon();
              if (found === null) return;
              origin = found;
              void backToSenka(false);
            },
          },
          {
            label: 'Toggle Developer Tools',
            accelerator: process.platform === 'darwin' ? 'Alt+Command+I' : 'Ctrl+Shift+I',
            click: () => {
              const wc = target();
              if (wc === null) return;
              // Detached: a view has no frame of its own for the tools to dock into.
              if (wc.isDevToolsOpened()) wc.closeDevTools();
              else wc.openDevTools({ mode: 'detach' });
            },
          },
          { type: 'separator' },
          { label: 'Actual Size', accelerator: 'CmdOrCtrl+0', click: () => zoom(0) },
          { label: 'Zoom In', accelerator: 'CmdOrCtrl+Plus', click: () => zoom(0.5) },
          { label: 'Zoom Out', accelerator: 'CmdOrCtrl+-', click: () => zoom(-0.5) },
          { type: 'separator' },
          { role: 'quit' },
        ],
      },
      { label: 'Edit', submenu: [{ role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' }] },
    ]),
  );
}

/**
 * One window per daemon. With the window able to hide beside the clock, a
 * second start of Senka must bring that one back, not open a twin whose chat
 * column would announce every message a second time.
 */
const first = app.requestSingleInstanceLock();
if (first) {
  // Before the window exists there is nothing to bring back: it is about to open anyway.
  app.on('second-instance', () => {
    if (win !== null) showWindow();
  });
} else {
  app.quit();
}

app.whenReady().then(async () => {
  if (!first) return;
  claimAppId();
  buildMenu();

  const found = await findDaemon();
  if (found !== null) origin = found;

  createTray();
  // The window opens whether or not the daemon answers: it used to wait up to
  // 50 s with nothing on screen and then quit, which left no way to repair it.
  createWindow(found === null);
  if (found === null) void bringUp();
  claimHotkey();

  // The daemon's messages for the corner of the screen, and the chat column's
  // config. Asked rather than streamed: a daemon is restarted under an open
  // window many times a day, and a question every few seconds needs no
  // reconnecting. The first answer may still be on its way when the next is
  // asked; `noticeMark` moves only forward within one daemon, so nothing is
  // shown twice.
  let asking = false;
  const ask = async () => {
    if (asking) return;
    asking = true;
    try {
      await askDaemon();
    } finally {
      asking = false;
    }
  };
  void ask();
  setInterval(() => {
    void ask();
    void watchOutage();
  }, 3000);
  // Someone walking away, or coming back, moves nothing in the window: asked on a clock.
  setInterval(attention, 10_000);
  // The chat field moves with its window and its panels, and says nothing when it does.
  setInterval(() => void followComposer(), 500);

  app.on('activate', showWindow);
  // A screen added, removed or rescaled: back into the corner of the work area.
  for (const ev of ['display-added', 'display-removed', 'display-metrics-changed']) require('electron').screen.on(ev, placeFigure);
});

app.on('window-all-closed', () => {
  // Windows and Linux: a window that is really closed (Quit, or no icon to
  // hide beside) means quitting. macOS keeps the app alive by convention, and
  // that convention is not worth breaking.
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', () => {
  // From here the window's close is a real one (see its 'close' handler).
  quitting = true;
  // Only a daemon THIS window started. One that was already running serves the
  // editor panel and the phone too, and taking it down on quit would be a
  // window closing someone else's session.
  if (spawned !== null && spawned.exitCode === null) {
    try {
      spawned.kill();
    } catch {
      /* already gone */
    }
  }
});
