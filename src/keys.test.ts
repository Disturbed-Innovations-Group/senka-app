/**
 * The credential store, proven against the real DPAPI on this machine.
 *
 * Deliberately NOT mocked. The whole value of this store is that an operator's
 * typed key is unreadable to another account and tamper-evident on disk, and a
 * fake codec proves neither -- it proves only that the test's own stub round-trips.
 * If PowerShell or DPAPI is unavailable the tests SKIP with a stated reason
 * rather than pass, because "the store works" and "the store was never exercised"
 * must never look the same.
 */

import { strict as assert } from 'node:assert';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import { KeyStore, KeyStoreUnavailable, sameKey } from './keys.ts';

let root = '';
/** Whether DPAPI answered at all. Decided once, by calling it. */
let dpapiLive = false;

before(async () => {
  root = await mkdtemp(join(tmpdir(), 'senka-keys-'));
  const probe = new KeyStore(root);
  try {
    await probe.set('SENKA_PROBE', 'x');
    dpapiLive = probe.reason() === null;
  } catch {
    dpapiLive = false;
  }
  await rm(join(root, 'keys.enc.json'), { force: true });
});

after(async () => {
  if (root !== '') await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('KeyStore', () => {
  it('a store with no file is EMPTY, not broken', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'senka-keys-none-'));
    const s = new KeyStore(dir);
    await s.load();
    // The state on a fresh machine. Reporting a failure here would tell every
    // new operator the store is broken before they have typed anything.
    assert.equal(s.reason(), null);
    assert.deepEqual(s.list(), []);
    assert.equal(s.get('ANYTHING'), null);
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('round-trips a value through real DPAPI and a fresh process', async (t) => {
    if (!dpapiLive) {
      t.skip('DPAPI/PowerShell not available here -- not asserting the store works');
      return;
    }
    const dir = await mkdtemp(join(tmpdir(), 'senka-keys-rt-'));
    const write = new KeyStore(dir);
    await write.set('OPENAI_API_KEY', 'sk-test-abc123-not-a-real-key');
    assert.equal(write.reason(), null);

    // A SECOND instance, which must decrypt from disk rather than from memory.
    // Reading back through the same object would prove only that the Map works.
    const read = new KeyStore(dir);
    await read.load();
    assert.equal(read.reason(), null);
    assert.equal(read.get('OPENAI_API_KEY'), 'sk-test-abc123-not-a-real-key');
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('never writes a value in the clear', async (t) => {
    if (!dpapiLive) {
      t.skip('DPAPI not available');
      return;
    }
    const dir = await mkdtemp(join(tmpdir(), 'senka-keys-clear-'));
    const s = new KeyStore(dir);
    await s.set('GEMINI_API_KEY', 'AIzaSy-distinctive-marker-value');
    // The raw bytes, not the parsed shape: a value could hide in any field.
    const raw = await readFile(join(dir, 'keys.enc.json'), 'utf8');
    assert.equal(raw.includes('AIzaSy-distinctive-marker-value'), false);
    assert.equal(raw.includes('distinctive-marker'), false);
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('refuses a TAMPERED file instead of reporting an empty store', async (t) => {
    if (!dpapiLive) {
      t.skip('DPAPI not available');
      return;
    }
    const dir = await mkdtemp(join(tmpdir(), 'senka-keys-tamper-'));
    const s = new KeyStore(dir);
    await s.set('KIMI_CODING_API_KEY', 'kimi-value');

    const file = join(dir, 'keys.enc.json');
    const env = JSON.parse(await readFile(file, 'utf8')) as { data: string };
    // Flip one byte of ciphertext. GCM's authentication tag must catch it.
    const bytes = Buffer.from(env.data, 'base64');
    assert.ok(bytes.length > 0, 'the ciphertext must exist before it can be corrupted');
    bytes[0] = (bytes[0] ?? 0) ^ 0xff;
    await writeFile(file, JSON.stringify({ ...env, data: bytes.toString('base64') }), 'utf8');

    const victim = new KeyStore(dir);
    await victim.load();
    // The distinction that matters: an edited file must NOT read as "no keys
    // saved yet", or an operator would simply retype keys into a broken store.
    assert.notEqual(victim.reason(), null);
    assert.equal(victim.get('KIMI_CODING_API_KEY'), null);
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('refuses an unknown envelope version rather than decrypting garbage', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'senka-keys-ver-'));
    await writeFile(
      join(dir, 'keys.enc.json'),
      JSON.stringify({ version: 99, wrappedKey: '', iv: '', tag: '', data: '' }),
      'utf8',
    );
    const s = new KeyStore(dir);
    await s.load();
    assert.match(String(s.reason()), /version 99/);
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('list() reports names and dates, never values', async (t) => {
    if (!dpapiLive) {
      t.skip('DPAPI not available');
      return;
    }
    const dir = await mkdtemp(join(tmpdir(), 'senka-keys-list-'));
    const s = new KeyStore(dir);
    await s.set('B_KEY', 'value-b');
    await s.set('A_KEY', 'value-a');

    const listed = s.list();
    assert.deepEqual(
      listed.map((r) => r.name),
      ['A_KEY', 'B_KEY'],
      'sorted, so the UI does not reorder on every save',
    );
    const asText = JSON.stringify(listed);
    assert.equal(asText.includes('value-a'), false);
    assert.equal(asText.includes('value-b'), false);
    // Every record carries a real timestamp: the UI shows WHEN a key was set,
    // which is the only honest substitute for showing the key itself.
    for (const r of listed) assert.match(r.setAt, /^\d{4}-\d{2}-\d{2}T/);
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('keeps every stored value OUT of process.env', async (t) => {
    if (!dpapiLive) {
      t.skip('DPAPI not available');
      return;
    }
    const dir = await mkdtemp(join(tmpdir(), 'senka-keys-env-'));
    const s = new KeyStore(dir);
    await s.set('ANTHROPIC_API_KEY', 'sk-ant-env-leak-probe');
    await s.load();

    // The property the whole design rests on: mcp.ts spawns every MCP server with
    // {...process.env}, so a key that reaches process.env reaches every worker.
    assert.equal(process.env['ANTHROPIC_API_KEY'], undefined);
    for (const v of Object.values(process.env)) {
      assert.notEqual(v, 'sk-ant-env-leak-probe');
    }
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('a spawned child cannot see a stored key', async (t) => {
    if (!dpapiLive) {
      t.skip('DPAPI not available');
      return;
    }
    const dir = await mkdtemp(join(tmpdir(), 'senka-keys-child-'));
    const s = new KeyStore(dir);
    await s.set('DEEPSEEK_API_KEY', 'child-visibility-probe');

    // Spawned exactly the way src/mcp.ts:189 spawns an MCP server. If the store
    // ever starts writing into process.env, THIS is the test that fails.
    const seen = await new Promise<string>((resolve) => {
      const child = spawn(process.execPath, ['-e', 'process.stdout.write(JSON.stringify(process.env))'], {
        env: { ...process.env },
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      let out = '';
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (c: string) => {
        out += c;
      });
      child.on('close', () => resolve(out));
    });
    assert.equal(seen.includes('child-visibility-probe'), false);
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('deletes a name, and says whether there was one', async (t) => {
    if (!dpapiLive) {
      t.skip('DPAPI not available');
      return;
    }
    const dir = await mkdtemp(join(tmpdir(), 'senka-keys-del-'));
    const s = new KeyStore(dir);
    await s.set('GONE_KEY', 'v');
    assert.equal(await s.delete('GONE_KEY'), true);
    assert.equal(s.get('GONE_KEY'), null);
    // Absent is not an error: the caller wanted it gone and it is gone.
    assert.equal(await s.delete('NEVER_EXISTED'), false);

    const reread = new KeyStore(dir);
    await reread.load();
    assert.equal(reread.get('GONE_KEY'), null, 'the delete reached the disk, not just the Map');
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('refuses a blank value rather than storing one', async (t) => {
    if (!dpapiLive) {
      t.skip('DPAPI not available');
      return;
    }
    const dir = await mkdtemp(join(tmpdir(), 'senka-keys-blank-'));
    const s = new KeyStore(dir);
    // A stored empty string would make resolveKeyName report the provider READY
    // and then fail on first use -- which reads as a revoked key, not a typo.
    await assert.rejects(() => s.set('EMPTY_KEY', ''), /needs a value/);
    await assert.rejects(() => s.set('   ', 'v'), /needs a name/);
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('a broken store REFUSES a save instead of losing it quietly', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'senka-keys-closed-'));
    await writeFile(join(dir, 'keys.enc.json'), JSON.stringify({ version: 42 }), 'utf8');
    const s = new KeyStore(dir);
    await s.load();
    // Fails CLOSED: the operator is told, rather than typing a key into a store
    // that will not hold it.
    await assert.rejects(() => s.set('ANY', 'v'), (e: unknown) => e instanceof KeyStoreUnavailable);
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('RETRIES after a failure instead of latching it for the process lifetime', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'senka-keys-retry-'));
    const file = join(dir, 'keys.enc.json');
    // A store that cannot be opened.
    await writeFile(file, JSON.stringify({ version: 77 }), 'utf8');

    const s = new KeyStore(dir);
    await s.load();
    assert.notEqual(s.reason(), null, 'the broken store is reported');

    // The operator fixes the machine / removes the bad file. An earlier version
    // latched `loaded` on the first call, so this second load was a no-op and
    // typed keys stayed dead until a restart -- with nothing saying why.
    await rm(file, { force: true });
    await s.load();
    assert.equal(s.reason(), null, 'a later load must be able to succeed');
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('picks up a store that APPEARS after the first load', async (t) => {
    if (!dpapiLive) {
      t.skip('DPAPI not available');
      return;
    }
    const dir = await mkdtemp(join(tmpdir(), 'senka-keys-late-'));
    const reader = new KeyStore(dir);
    await reader.load();
    assert.deepEqual(reader.list(), [], 'starts empty, correctly');

    // Another instance writes one -- a restored backup, or the same daemon's
    // other path. A latched loader would never see it, and the provider would
    // stay no-key with no error anywhere.
    const writer = new KeyStore(dir);
    await writer.set('LATE_KEY', 'arrived-after-the-first-load');

    await reader.load();
    assert.equal(reader.get('LATE_KEY'), 'arrived-after-the-first-load');
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('sameKey compares without throwing on a length mismatch', () => {
    assert.equal(sameKey('abc', 'abc'), true);
    assert.equal(sameKey('abc', 'abd'), false);
    // timingSafeEqual THROWS on differing lengths; a wrong-length guess must be
    // a refusal, not a 500.
    assert.equal(sameKey('abc', 'abcdef'), false);
    assert.equal(sameKey('', ''), true);
  });
});
