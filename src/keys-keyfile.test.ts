/**
 * The Linux key file (keys.ts `keyFileWrapper`): a server or container has no
 * login keychain and no DPAPI, so the operator names a 0600 file in
 * SENKA_KEY_FILE and the data key is sealed with it. Real files in a temp
 * folder; the permission checks run where permission bits mean something.
 */

import { strict as assert } from 'node:assert';
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';

import { KEYCHAIN_PREFIX, KEYFILE_PREFIX, KeyStore, KeyStoreUnavailable, keyFileWrapper, wrapperFor } from './keys.ts';

const dirs: string[] = [];
async function tempDir(): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), 'senka-keyfile-'));
  dirs.push(d);
  return d;
}
after(async () => {
  for (const d of dirs) await rm(d, { recursive: true, force: true });
});

const posix = process.platform !== 'win32';

describe('key file codec (Linux, SENKA_KEY_FILE)', () => {
  it('round-trips a key through the key file and a fresh process', async () => {
    const state = await tempDir();
    const keyFile = join(await tempDir(), 'senka', 'wrap.key');
    await new KeyStore(state, 'keys.enc.json', keyFileWrapper(keyFile)).set('KIMI_API_KEY', 'sk-test-value-123');

    // A new wrapper has an empty cache: it must go back to the file.
    const r = new KeyStore(state, 'keys.enc.json', keyFileWrapper(keyFile));
    await r.load();
    assert.equal(r.reason(), null);
    assert.equal(r.get('KIMI_API_KEY'), 'sk-test-value-123');

    const env = JSON.parse(await readFile(join(state, 'keys.enc.json'), 'utf8')) as { wrappedKey: string };
    assert.ok(env.wrappedKey.startsWith(KEYFILE_PREFIX));
    const onDisk = await readFile(join(state, 'keys.enc.json'), 'utf8');
    assert.ok(!onDisk.includes('sk-test-value-123'), 'no value in the clear');
    assert.ok(!onDisk.includes((await readFile(keyFile, 'utf8')).trim()), 'the wrapping key is not in the store');
  });

  it('is turned on only by SENKA_KEY_FILE; without it Linux still refuses', async () => {
    const keyFile = join(await tempDir(), 'wrap.key');
    const on = new KeyStore(await tempDir(), 'keys.enc.json', wrapperFor('linux', { SENKA_KEY_FILE: keyFile }));
    await on.set('A', 'v');
    const off = new KeyStore(await tempDir(), 'keys.enc.json', wrapperFor('linux', { SENKA_KEY_FILE: '  ' }));
    await assert.rejects(off.set('A', 'v'), (e: unknown) => e instanceof KeyStoreUnavailable && /no credential store on linux/.test(e.message));
  });

  it('a relative SENKA_KEY_FILE is refused, never minted beside the working folder', async () => {
    const s = new KeyStore(await tempDir(), 'keys.enc.json', keyFileWrapper('wrap.key'));
    await assert.rejects(s.set('A', 'v'), /must be an absolute path/);
  });

  it('creates the key file readable by its owner only', { skip: !posix && 'permission bits are not meaningful on Windows' }, async () => {
    const keyFile = join(await tempDir(), 'wrap.key');
    await new KeyStore(await tempDir(), 'keys.enc.json', keyFileWrapper(keyFile)).set('A', 'v');
    assert.equal((await stat(keyFile)).mode & 0o777, 0o600);
  });

  it('a key file other users can read is refused with the fix', { skip: !posix && 'permission bits are not meaningful on Windows' }, async () => {
    const state = await tempDir();
    const keyFile = join(await tempDir(), 'wrap.key');
    await new KeyStore(state, 'keys.enc.json', keyFileWrapper(keyFile)).set('A', 'v');
    await chmod(keyFile, 0o644);
    const r = new KeyStore(state, 'keys.enc.json', keyFileWrapper(keyFile));
    await r.load();
    assert.match(r.reason() ?? '', /chmod 600/);
    assert.equal(r.get('A'), null);
  });

  it('a missing key file is reported by name, not as an empty store', async () => {
    const state = await tempDir();
    const keyFile = join(await tempDir(), 'wrap.key');
    await new KeyStore(state, 'keys.enc.json', keyFileWrapper(keyFile)).set('A', 'v');
    await rm(keyFile);
    const r = new KeyStore(state, 'keys.enc.json', keyFileWrapper(keyFile));
    await r.load();
    assert.match(r.reason() ?? '', /is missing/);
    assert.equal(r.get('A'), null);
    await assert.rejects(r.set('B', 'x'), KeyStoreUnavailable);
    await assert.rejects(readFile(keyFile), 'a missing key is not silently re-created over a store it cannot open');
  });

  it('a replaced key file does not open the store, and says so', async () => {
    const state = await tempDir();
    const keyFile = join(await tempDir(), 'wrap.key');
    await new KeyStore(state, 'keys.enc.json', keyFileWrapper(keyFile)).set('A', 'v');
    await writeFile(keyFile, Buffer.alloc(32, 7).toString('base64'), { mode: 0o600 });
    const r = new KeyStore(state, 'keys.enc.json', keyFileWrapper(keyFile));
    await r.load();
    assert.match(r.reason() ?? '', /cannot open the credential store/);
  });

  it('a key file of the wrong size is refused, not used', async () => {
    const keyFile = join(await tempDir(), 'wrap.key');
    await writeFile(keyFile, Buffer.alloc(8).toString('base64'), { mode: 0o600 });
    const s = new KeyStore(await tempDir(), 'keys.enc.json', keyFileWrapper(keyFile));
    await assert.rejects(s.set('A', 'v'), /not a 32-byte key/);
  });

  it('a store written on a Mac or on Windows says so instead of reading as tampered', async () => {
    const keyFile = join(await tempDir(), 'wrap.key');
    for (const [wrappedKey, from] of [[`${KEYCHAIN_PREFIX}AAAA`, /written on a Mac/], ['AQAAANCMnd8BFdER', /written on Windows/]] as const) {
      const state = await tempDir();
      await writeFile(join(state, 'keys.enc.json'), JSON.stringify({ version: 1, wrappedKey, iv: 'AAAA', tag: 'AAAA', data: 'AAAA' }));
      const r = new KeyStore(state, 'keys.enc.json', keyFileWrapper(keyFile));
      await r.load();
      assert.match(r.reason() ?? '', from);
    }
  });

  it('two stores saving for the first time at once share ONE key file', async () => {
    const state = await tempDir();
    const keyFile = join(await tempDir(), 'wrap.key');
    // Separate wrappers = separate caches, the closest thing to two processes.
    const a = new KeyStore(state, 'keys.enc.json', keyFileWrapper(keyFile));
    const b = new KeyStore(state, 'keys-cloud.enc.json', keyFileWrapper(keyFile));
    await Promise.all([a.set('A', '1'), b.set('B', '2')]);

    const ra = new KeyStore(state, 'keys.enc.json', keyFileWrapper(keyFile));
    const rb = new KeyStore(state, 'keys-cloud.enc.json', keyFileWrapper(keyFile));
    await ra.load();
    await rb.load();
    assert.equal(ra.get('A'), '1');
    assert.equal(rb.get('B'), '2');
  });
});
