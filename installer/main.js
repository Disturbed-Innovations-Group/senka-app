/**
 * Senka Setup: one window over the setup scripts colleagues already run.
 *
 * It is a frame, not a second installer. Senka-Setup.cmd (Windows) and
 * Senka-Setup.command (macOS) travel inside the package unchanged and do all
 * the work -- Git, the clone into ~/senka, install.ps1 / install.sh -- so this
 * shows their lines and the step they are on, and nothing else. Senka's data
 * stays where those scripts keep it; this app installs nothing of its own and
 * leaves nothing behind (the Windows build is a portable .exe).
 */
const { app, BrowserWindow, ipcMain, dialog } = require('electron');
const { spawn, spawnSync } = require('node:child_process');
const path = require('node:path');
const { StringDecoder } = require('node:string_decoder');

// A text window needs no GPU; with it the window stayed black on a busy PC (measured 2026-12-15).
app.disableHardwareAcceleration();

let win = null;
let child = null;
/** Every line so far and the exit code, so a reloaded page shows the whole run. */
const lines = [];
let exitCode = null;
let pending = [];

function send(channel, value) {
  if (win !== null && !win.isDestroyed()) win.webContents.send(channel, value);
}

// npm prints thousands of lines; one message per tenth of a second keeps the page responsive.
setInterval(() => {
  if (pending.length === 0) return;
  send('lines', pending);
  pending = [];
}, 100);

function line(text) {
  // Senka-Setup.cmd ends with `pause` for its own console; here the Close button does that.
  if (/^Press any key to continue/.test(text.trim())) return;
  lines.push(text);
  pending.push(text);
}

function end(code) {
  if (exitCode !== null) return;
  exitCode = code;
  send('lines', pending);
  pending = [];
  send('end', code);
  child = null;
}

function run() {
  // Extra arguments go through to install.ps1 / install.sh, e.g. -NoAutoStart.
  const args = process.argv.slice(app.isPackaged ? 1 : 2).filter((a) => !a.startsWith('-psn_'));
  const res = app.isPackaged ? process.resourcesPath : path.join(__dirname, '..');
  const env = { ...process.env };
  // Inherited from a VS Code terminal it would make the Senka window plain Node.
  delete env.ELECTRON_RUN_AS_NODE;
  if (process.platform === 'win32') {
    // .\ with cwd, not a full path: cmd /c mangles a quoted path followed by more
    // quotes, and a bare name is not found when NoDefaultCurrentDirectoryInExePath is set.
    child = spawn('cmd.exe', ['/d', '/c', '.\\Senka-Setup.cmd', ...args], { cwd: res, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  } else {
    // An app opened from Finder gets a bare PATH; Homebrew's Node and Git live here.
    env.PATH = `/opt/homebrew/bin:/usr/local/bin:${env.PATH || '/usr/bin:/bin:/usr/sbin:/sbin'}`;
    child = spawn('/bin/bash', [path.join(res, 'Senka-Setup.command'), ...args], { cwd: res, env, stdio: ['ignore', 'pipe', 'pipe'] });
  }
  const emit = (text) => line(text.replace(/\x1b\[[0-9;]*m/g, ''));
  const capture = (stream) => {
    const decoder = new StringDecoder('utf8');
    let rest = '';
    stream.on('data', (chunk) => {
      const parts = (rest + decoder.write(chunk)).split(/\r?\n/);
      rest = parts.pop();
      for (const text of parts) emit(text);
    });
    return () => {
      const last = rest + decoder.end();
      if (last !== '') emit(last);
    };
  };
  const flushOut = capture(child.stdout);
  const flushErr = capture(child.stderr);
  child.on('error', (e) => { line(`  X could not start the setup: ${e.message}`); end(1); });
  child.on('close', (code) => {
    flushOut();
    flushErr();
    end(code ?? 1);
  });
}

app.whenReady().then(() => {
  win = new BrowserWindow({
    width: 760,
    height: 560,
    title: 'Senka Setup',
    backgroundColor: '#111111',
    autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, 'preload.js') },
  });
  win.loadFile(path.join(__dirname, 'index.html'));
  win.webContents.once('did-finish-load', run);
  // A page that crashed comes back with the whole run so far; the setup itself never stopped.
  win.webContents.on('render-process-gone', () => { if (!win.isDestroyed()) win.reload(); });
  win.webContents.on('did-finish-load', () => {
    if (child === null && exitCode === null) return;
    pending = [];
    send('lines', lines);
    if (exitCode !== null) send('end', exitCode);
  });
  win.on('close', (e) => {
    if (child === null) return;
    const answer = dialog.showMessageBoxSync(win, {
      type: 'warning',
      buttons: ['Keep going', 'Stop setup'],
      defaultId: 0,
      cancelId: 0,
      message: 'Senka setup is still running.',
      detail: 'Stopping now is safe: nothing you had is removed, and running Senka Setup again picks up where it stopped.',
    });
    if (answer === 0) { e.preventDefault(); return; }
    if (process.platform === 'win32') spawnSync('taskkill', ['/T', '/F', '/PID', String(child.pid)], { windowsHide: true });
    else child.kill();
  });
});

ipcMain.on('close', () => { if (win !== null) win.close(); });
app.on('window-all-closed', () => app.quit());
