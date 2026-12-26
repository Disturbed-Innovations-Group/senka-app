import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkInstallers, reusablePair, setupReleaseBase } from './installer-proof.ts';

test('only matching public bytes for both platforms confirm the snapshot', async () => {
  const base = setupReleaseBase('https://github.com/example/setup-demo.git');
  assert.equal(base, 'https://github.com/example/setup-demo/releases/download/setup/');
  assert.equal(setupReleaseBase('https://github.com.example.invalid/example/setup-demo.git'), null);
  assert.ok(base);
  const commit = 'a'.repeat(40);
  const files = { 'Senka-Setup.exe': 'example exe', 'Senka-Setup.dmg': 'example dmg' };
  const assets = Object.fromEntries(Object.entries(files).map(([name, contents]) => [
    name, { size: Buffer.byteLength(contents), sha256: createHash('sha256').update(contents).digest('hex') },
  ]));
  let manifestCommit = 'b'.repeat(40);
  let mac: string | null = null;
  const called: string[] = [];
  const get: typeof fetch = async (input, init) => {
    assert.equal(init?.headers, undefined, 'assets are available without sign-in');
    const name = String(input).slice(base.length);
    called.push(name);
    if (name === 'Senka-Setup.json') return Response.json({ commit: manifestCommit, assets });
    if (name === 'Senka-Setup.exe') return new Response(files[name]);
    if (name === 'Senka-Setup.dmg' && mac !== null) return new Response(mac);
    return new Response(null, { status: 404 });
  };
  const signal = new AbortController().signal;
  const receipt = { base, commit };
  assert.deepEqual(await checkInstallers(receipt, signal, get), { ok: false, why: 'installer manifest is for a different public commit' });
  assert.deepEqual(called, ['Senka-Setup.json']);
  manifestCommit = commit;
  assert.deepEqual(await checkInstallers(receipt, signal, get), { ok: false, why: 'Senka-Setup.dmg returned HTTP 404' });
  mac = 'damaged dmg';
  assert.match(JSON.stringify(await checkInstallers(receipt, signal, get)), /size or SHA-256/);
  mac = files['Senka-Setup.dmg'];
  assert.deepEqual(await checkInstallers(receipt, signal, get), { ok: true });
});

test('the published pair is reused only while nothing that goes into it changed', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'senka-setup-inputs-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => {
    const r = spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  const commit = (file: string, text: string) => {
    writeFileSync(join(dir, file), text);
    git('add', file);
    git('commit', '-qm', file);
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q');
  mkdirSync(join(dir, 'installer'));
  let published = commit('installer/main.js', 'one');
  let bytes = 'installer';
  const asset = { size: 9, sha256: createHash('sha256').update('installer').digest('hex') };
  const assets = { 'Senka-Setup.exe': asset, 'Senka-Setup.dmg': asset };
  const get: typeof fetch = async (input) => String(input).endsWith('.json') ? Response.json({ commit: published, assets }) : new Response(bytes);
  const ask = () => reusablePair('https://github.com/example/setup-demo/releases/download/setup/', dir, new AbortController().signal, get);

  commit('README.md', 'not in the installers');
  assert.deepEqual(await ask(), { assets });
  bytes = 'half-done';
  assert.match(JSON.stringify(await ask()), /size or SHA-256/, 'a damaged release is built again');
  bytes = 'installer';
  const changed = commit('installer/main.js', 'two');
  assert.match(JSON.stringify(await ask()), /installer files changed/);
  published = changed;
  assert.deepEqual(await ask(), { assets });
  published = 'f'.repeat(40);
  assert.match(JSON.stringify(await ask()), /git could not compare/, 'an unknown commit builds');
});
