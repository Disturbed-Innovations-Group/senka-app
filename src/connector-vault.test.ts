/**
 * scripts/connector-vault.ps1 against a temporary fake vault file. The real
 * vault is never read or written from a test: the one thing this suite must
 * prove is that a first Connect cannot overwrite a vault that has content but
 * reads back empty -- the shape a corrupted read returns -- and that a normal
 * store and remove still work. The value travels only through stdin.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SCRIPT = join(process.cwd(), 'scripts', 'connector-vault.ps1');

/** One store/remove through the real script, over an explicit -VaultPath. */
function runVault(vaultPath: string, action: 'store' | 'remove', name: string, value?: string): Promise<{ code: number; out: string; err: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT, '-Action', action, '-Name', name, '-VaultPath', vaultPath],
      { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, timeout: 60_000 },
    );
    let out = '';
    let err = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d: string) => (out += d));
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d: string) => (err += d));
    child.on('error', reject);
    child.stdin.on('error', () => {});
    child.on('close', (code) => resolve({ code: code ?? -1, out: out.trim(), err: err.trim() }));
    child.stdin.end(value !== undefined ? `${value}\n` : '');
  });
}

test('a vault with content that reads back empty but is not an empty object is refused, not overwritten', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-conn-vault-'));
  const vault = join(dir, 'vault.json');
  // `null` is real content, but it is not an empty JSON object and reads as
  // empty -- the shape a corrupted read returns.
  await writeFile(vault, 'null', 'utf8');
  try {
    const r = await runVault(vault, 'store', 'TEST_REFRESH', 'the-secret-value');
    assert.equal(r.code, 1, r.err);
    assert.match(r.err, /reads as empty|refusing/);
    assert.equal(await readFile(vault, 'utf8'), 'null', 'the file is left exactly as it was');
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('a correctly empty JSON object is a valid vault and is written into', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-conn-vault-'));
  const vault = join(dir, 'vault.json');
  await writeFile(vault, '{}', 'utf8');
  try {
    const r = await runVault(vault, 'store', 'TEST_REFRESH', 'the-secret-value');
    assert.equal(r.code, 0, r.err);
    assert.match(await readFile(vault, 'utf8'), /TEST_REFRESH/);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('after removing the last key the vault is empty again and a new key stores', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-conn-vault-'));
  const vault = join(dir, 'vault.json');
  try {
    const first = await runVault(vault, 'store', 'K1', 'value-1');
    assert.equal(first.code, 0, first.err);
    assert.match(await readFile(vault, 'utf8'), /K1/);

    const remove = await runVault(vault, 'remove', 'K1');
    assert.equal(remove.code, 0, remove.err);
    const emptied = await readFile(vault, 'utf8');
    assert.doesNotMatch(emptied, /K1/);

    const second = await runVault(vault, 'store', 'K2', 'value-2');
    assert.equal(second.code, 0, second.err);
    assert.match(second.out, /^stored K2 /);
    assert.match(await readFile(vault, 'utf8'), /K2/, 'K2 is written after the last key was removed');
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('a normal store and remove over a temp vault work and never touch an existing key', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-conn-vault-'));
  const vault = join(dir, 'vault.json');
  await writeFile(vault, JSON.stringify({ OLD_K: { sealed: 'abc', note: 'older', updated: '2026-01-01' } }), 'utf8');
  try {
    const store = await runVault(vault, 'store', 'NEW_K', 'new-value');
    assert.equal(store.code, 0, store.err);
    const after = await readFile(vault, 'utf8');
    assert.match(after, /OLD_K/);
    assert.match(after, /NEW_K/);
    assert.match(after, /abc/, 'the earlier key keeps its value');

    const remove = await runVault(vault, 'remove', 'NEW_K');
    assert.equal(remove.code, 0, remove.err);
    assert.match(remove.out, /^removed NEW_K$/);
    const last = await readFile(vault, 'utf8');
    assert.match(last, /OLD_K/);
    assert.doesNotMatch(last, /NEW_K/);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
