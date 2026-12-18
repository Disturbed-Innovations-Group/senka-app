import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { checkInstallers, setupReleaseBase } from './installer-proof.ts';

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
