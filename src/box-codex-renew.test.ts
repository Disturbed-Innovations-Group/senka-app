/**
 * The Codex login renewal through its REAL path: a real child process (a
 * stand-in codex.js on SENKA_CODEX_JS), the real login file under CODEX_HOME,
 * the real re-read, retry, tree kill and single-flight. Only the vendor is a
 * stand-in -- what it does to the login file is what the real Codex does when
 * it renews (rewrites auth.json with a later exp).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { codexCredential, renewCodexLoginIfDue } from './box-runner.ts';

function jwt(expSeconds: number): string {
  const b = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${b({ alg: 'none' })}.${b({ exp: expSeconds, sub: 'u' })}.sig-${'x'.repeat(40)}`;
}
const auth = (expSeconds: number) =>
  JSON.stringify({ auth_mode: 'chatgpt', OPENAI_API_KEY: null, tokens: { id_token: jwt(expSeconds), access_token: jwt(expSeconds), refresh_token: 'REFRESH-x', account_id: 'a' }, last_refresh: '2026-10-01T00:00:00Z' });

/** The stand-in Codex: what it does is chosen by STUB_MODE; every run is counted in STUB_DIR/count. */
const STUB = String.raw`
const fs = require('fs'), path = require('path'), cp = require('child_process');
const dir = process.env.STUB_DIR, home = process.env.CODEX_HOME, file = path.join(home, 'auth.json');
const n = (fs.existsSync(path.join(dir, 'count')) ? Number(fs.readFileSync(path.join(dir, 'count'), 'utf8')) : 0) + 1;
fs.writeFileSync(path.join(dir, 'count'), String(n));
const later = JSON.parse(process.env.STUB_RENEWED);
const mode = process.env.STUB_MODE;
if (mode === 'renew') { setTimeout(() => { fs.writeFileSync(file, later); process.exit(0); }, 300); }
else if (mode === 'truncate') {
  // Exit only once the writer is RUNNING: its 400 ms then count from our exit,
  // inside the caller's one 1 s retry. Exiting before it had started let a
  // loaded machine spend the whole second just starting node.
  fs.writeFileSync(file, later.slice(0, 40));
  const w = cp.spawn(process.execPath, ['-e', 'process.send("ready"); setTimeout(()=>require("fs").writeFileSync(process.argv[1], process.argv[2]), 400)', file, later], { detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  w.on('message', () => { w.disconnect(); w.unref(); process.exit(0); });
}
else if (mode === 'hang') {
  const g = cp.spawn(process.execPath, ['-e', 'setInterval(()=>{}, 1000)'], { stdio: 'ignore' });
  fs.writeFileSync(path.join(dir, 'grandchild.pid'), String(g.pid));
  setInterval(() => {}, 1000);
}
else if (mode === 'norenew') { process.exit(0); }
`;

async function harness(t: { after: (f: () => unknown) => void }, mode: string, expiresInSec: number) {
  const dir = await mkdtemp(join(tmpdir(), 'senka-renew-'));
  const home = join(dir, 'home');
  await writeFile(join(dir, 'codex.js'), STUB);
  await import('node:fs/promises').then((f) => f.mkdir(home));
  const now = Math.floor(Date.now() / 1000);
  await writeFile(join(home, 'auth.json'), auth(now + expiresInSec));
  const saved = { js: process.env['SENKA_CODEX_JS'], home: process.env['CODEX_HOME'], mode: process.env['STUB_MODE'], dir: process.env['STUB_DIR'], ren: process.env['STUB_RENEWED'] };
  process.env['SENKA_CODEX_JS'] = join(dir, 'codex.js');
  process.env['CODEX_HOME'] = home;
  process.env['STUB_MODE'] = mode;
  process.env['STUB_DIR'] = dir;
  process.env['STUB_RENEWED'] = JSON.stringify(auth(now + 240 * 3600));
  t.after(async () => {
    for (const [k, v] of [['SENKA_CODEX_JS', saved.js], ['CODEX_HOME', saved.home], ['STUB_MODE', saved.mode], ['STUB_DIR', saved.dir], ['STUB_RENEWED', saved.ren]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => undefined);
  });
  const cred = codexCredential();
  assert.ok(cred !== null, 'the stand-in login reads');
  const count = async () => (existsSync(join(dir, 'count')) ? Number(await readFile(join(dir, 'count'), 'utf8')) : 0);
  return { dir, cred, now, count };
}

test('(a) due: the host Codex rewrites the login, and the NEW copy is used (refresh token still stripped)', async (t) => {
  const h = await harness(t, 'renew', 120);
  const r = await renewCodexLoginIfDue(h.cred);
  assert.equal(await h.count(), 1);
  assert.ok(r.cred !== null, r.cred === null ? r.why : '');
  assert.equal(r.cred.expiresAt, (h.now + 240 * 3600) * 1000);
  assert.ok(!(r.cred.login ?? '').includes('REFRESH-x'), 'the renewed copy carries no refresh token');
  assert.match(String(r.note), /renewed it/);
});

test('(b) Codex mid-rewrite when re-read: the one retry reads the finished file', async (t) => {
  const h = await harness(t, 'truncate', 120);
  const r = await renewCodexLoginIfDue(h.cred);
  assert.ok(r.cred !== null, r.cred === null ? r.why : '');
  assert.equal(r.cred.expiresAt, (h.now + 240 * 3600) * 1000);
});

test('(c) a request that never ends: killed with its whole tree, and said', async (t) => {
  const h = await harness(t, 'hang', 120);
  // The limit must outlast the stand-in's own startup: only once it has
  // started its child is there a TREE to kill. At 2.5 s a loaded runner (46
  // files, concurrency 6) sometimes had not even started the stand-in, so the
  // kill came before the child existed and nothing about the tree was proven.
  const r = await renewCodexLoginIfDue(h.cred, { pingTimeoutMs: 15_000 });
  assert.equal(r.cred, null);
  assert.match(r.cred === null ? r.why : '', /did not finish within 15 s/);
  const pidFile = join(h.dir, 'grandchild.pid');
  assert.ok(existsSync(pidFile), 'the stand-in started its child before the limit (otherwise there was no tree to kill)');
  const gc = Number(await readFile(pidFile, 'utf8'));
  let alive = true;
  for (let i = 0; i < 20 && alive; i++) {
    try {
      process.kill(gc, 0);
      await new Promise((res) => setTimeout(res, 150));
    } catch {
      alive = false;
    }
  }
  assert.equal(alive, false, `the stand-in's own child (pid ${gc}) was killed with it`);
});

test('(d) two boxes due at once: ONE host request; the waiter returns what it got', async (t) => {
  const h = await harness(t, 'renew', 120);
  const [a, b] = await Promise.all([renewCodexLoginIfDue(h.cred), renewCodexLoginIfDue(h.cred)]);
  assert.equal(await h.count(), 1, 'never two refreshes on one refresh token');
  assert.equal(a.cred?.expiresAt, (h.now + 240 * 3600) * 1000);
  assert.equal(b.cred?.expiresAt, (h.now + 240 * 3600) * 1000);
});

test('not renewed by the host: null with the reason; not due: no request at all', async (t) => {
  const h = await harness(t, 'norenew', 120);
  const r = await renewCodexLoginIfDue(h.cred);
  assert.match(r.cred === null ? r.why : '', /did not renew it \(request exit 0\); run "codex login"/);
  const far = await harness(t, 'renew', 3600);
  const before = await far.count();
  const r2 = await renewCodexLoginIfDue(far.cred);
  assert.equal(r2.cred?.expiresAt, far.cred.expiresAt);
  assert.equal(await far.count(), before, 'outside the window nothing is started');
});
