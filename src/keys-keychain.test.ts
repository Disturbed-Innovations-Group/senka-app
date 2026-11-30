/**
 * The macOS Keychain codec, driven through a stand-in for /usr/bin/security.
 *
 * keys.test.ts proves the store against the REAL OS codec and skips where there
 * is none; on a Mac it exercises the real keychain. This file proves what can
 * be proven without a Mac: the protocol this module speaks to `security` --
 * that the secret never travels in argv, that the key read back is the one
 * used, that a missing item / a Windows store / a refused read each report
 * their own reason, and that two first saves at once do not each mint a key.
 *
 * The stand-in follows `security`'s measured contract: `find-generic-password
 * -w` prints the value and exits 44 when absent; `-i` reads commands from
 * stdin; `add-generic-password` without `-U` refuses an existing item.
 */

import { strict as assert } from 'node:assert';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';

import { KEYCHAIN_PREFIX, KeyStore, KeyStoreUnavailable, keychainWrapper, wrapperFor, type HelperRunner } from './keys.ts';

const dirs: string[] = [];
async function tempDir(): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), 'senka-keychain-'));
  dirs.push(d);
  return d;
}
after(async () => {
  for (const d of dirs) await rm(d, { recursive: true, force: true });
});

/** An in-memory login keychain behind a fake `security`, recording every argv. */
function fakeSecurity(opts: { readCode?: number } = {}) {
  const items = new Map<string, string>();
  const argvs: string[][] = [];
  const run: HelperRunner = async (cmd, args, stdin) => {
    assert.equal(cmd, '/usr/bin/security', 'always the absolute path, never whatever "security" PATH finds');
    argvs.push([...args]);
    if (args[0] === 'find-generic-password') {
      if (opts.readCode !== undefined) return { code: opts.readCode, out: '', err: 'security: SecKeychainSearchCopyNext: denied' };
      const id = `${args[args.indexOf('-s') + 1]}/${args[args.indexOf('-a') + 1]}`;
      const v = items.get(id);
      return v === undefined ? { code: 44, out: '', err: 'The specified item could not be found in the keychain.' } : { code: 0, out: `${v}\n`, err: '' };
    }
    if (args[0] === '-i') {
      for (const line of stdin.split('\n').filter((l) => l.trim() !== '')) {
        const t = line.trim().split(/\s+/);
        assert.equal(t[0], 'add-generic-password');
        assert.ok(!t.includes('-U'), 'never -U: an existing item must win, not be replaced');
        const id = `${t[t.indexOf('-s') + 1]}/${t[t.indexOf('-a') + 1]}`;
        if (!items.has(id)) items.set(id, t[t.indexOf('-w') + 1] ?? '');
      }
      return { code: 0, out: 'security> ', err: '' };
    }
    return { code: 1, out: '', err: `unexpected ${args.join(' ')}` };
  };
  return { run, items, argvs };
}

describe('Keychain codec (macOS)', () => {
  it('round-trips a key through the keychain and a fresh process', async () => {
    const kc = fakeSecurity();
    const dir = await tempDir();
    const w = new KeyStore(dir, 'keys.enc.json', keychainWrapper(kc.run));
    await w.set('KIMI_API_KEY', 'sk-test-value-123');

    // A new wrapper has an empty cache: it must go back to the keychain.
    const r = new KeyStore(dir, 'keys.enc.json', keychainWrapper(kc.run));
    await r.load();
    assert.equal(r.reason(), null);
    assert.equal(r.get('KIMI_API_KEY'), 'sk-test-value-123');

    const env = JSON.parse(await readFile(join(dir, 'keys.enc.json'), 'utf8')) as { wrappedKey: string };
    assert.ok(env.wrappedKey.startsWith(KEYCHAIN_PREFIX));
  });

  it('never puts the wrapping key or a typed value in argv', async () => {
    const kc = fakeSecurity();
    const dir = await tempDir();
    const s = new KeyStore(dir, 'keys.enc.json', keychainWrapper(kc.run));
    await s.set('A', 'super-secret-value');
    const wrapping = [...kc.items.values()][0];
    assert.ok(wrapping !== undefined && wrapping.length > 0);
    const flat = kc.argvs.flat().join(' ');
    assert.ok(!flat.includes(wrapping), 'the wrapping key travelled in argv');
    assert.ok(!flat.includes('super-secret-value'));
  });

  it('a missing keychain item is reported by name, not as an empty store', async () => {
    const kc = fakeSecurity();
    const dir = await tempDir();
    await new KeyStore(dir, 'keys.enc.json', keychainWrapper(kc.run)).set('A', 'v');
    kc.items.clear();
    const r = new KeyStore(dir, 'keys.enc.json', keychainWrapper(kc.run));
    await r.load();
    assert.match(r.reason() ?? '', /missing from the login keychain/);
    assert.equal(r.get('A'), null);
    await assert.rejects(r.set('B', 'x'), KeyStoreUnavailable);
  });

  it('a store written on Windows says so instead of reading as tampered', async () => {
    const dir = await tempDir();
    // A DPAPI envelope: wrappedKey is bare base64, no prefix.
    await writeFile(join(dir, 'keys.enc.json'), JSON.stringify({ version: 1, wrappedKey: 'AQAAANCMnd8BFdER', iv: 'AAAA', tag: 'AAAA', data: 'AAAA' }));
    const r = new KeyStore(dir, 'keys.enc.json', keychainWrapper(fakeSecurity().run));
    await r.load();
    assert.match(r.reason() ?? '', /written on Windows/);
  });

  it('a refused keychain read fails closed with its reason', async () => {
    const dir = await tempDir();
    const s = new KeyStore(dir, 'keys.enc.json', keychainWrapper(fakeSecurity({ readCode: 51 }).run));
    await assert.rejects(s.set('A', 'v'), (e: unknown) => e instanceof KeyStoreUnavailable && /exited 51/.test(e.message));
    assert.equal((await readFile(join(dir, 'keys.enc.json'), 'utf8').catch(() => 'absent')), 'absent', 'nothing written without a key');
  });

  it('two stores saving for the first time at once share ONE keychain key', async () => {
    const kc = fakeSecurity();
    const dir = await tempDir();
    // Separate wrappers = separate caches, the closest thing to two processes.
    const a = new KeyStore(dir, 'keys.enc.json', keychainWrapper(kc.run));
    const b = new KeyStore(dir, 'keys-cloud.enc.json', keychainWrapper(kc.run));
    await Promise.all([a.set('A', '1'), b.set('B', '2')]);
    assert.equal(kc.items.size, 1);

    const ra = new KeyStore(dir, 'keys.enc.json', keychainWrapper(kc.run));
    const rb = new KeyStore(dir, 'keys-cloud.enc.json', keychainWrapper(kc.run));
    await ra.load();
    await rb.load();
    assert.equal(ra.get('A'), '1');
    assert.equal(rb.get('B'), '2');
  });

  it('a keychain item of the wrong size is refused, not used', async () => {
    const kc = fakeSecurity();
    kc.items.set('Senka/credential-store', Buffer.alloc(8).toString('base64'));
    const s = new KeyStore(await tempDir(), 'keys.enc.json', keychainWrapper(kc.run));
    await assert.rejects(s.set('A', 'v'), /not a 32-byte key/);
  });

  it('a system with no OS store refuses to save, by name', async () => {
    const s = new KeyStore(await tempDir(), 'keys.enc.json', wrapperFor('linux', {}));
    await assert.rejects(s.set('A', 'v'), (e: unknown) => e instanceof KeyStoreUnavailable && /no credential store on linux/.test(e.message));
  });
});
