import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { seal, open, gather, apply, preview, generatePassphrase, TransferError, type KeyLike } from './transfer.ts';

function fakeStore(init: Record<string, string> = {}): KeyLike & { m: Map<string, string> } {
  const m = new Map(Object.entries(init));
  return {
    m,
    list: () => [...m.keys()].map((name) => ({ name, setAt: '2026-01-01T00:00:00Z' })),
    get: (n) => m.get(n) ?? null,
    set: async (n, v) => void m.set(n, v),
  };
}

test('round trip keeps keys and files; file shows no key name or value', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tr-'));
  await writeFile(join(dir, 'providers.json'), '{"a":1}');
  const src = fakeStore({ KIMI_KEY: 'sk-secret-value' });
  const p = await gather(dir, src, { keys: true, config: true, typedRepos: false });
  const pass = generatePassphrase();
  const file = await seal(p, pass);
  assert.ok(!file.includes('KIMI_KEY') && !file.includes('sk-secret-value'));
  const back = await open(file, pass);
  assert.equal(back.keys['KIMI_KEY']?.value, 'sk-secret-value');
  assert.equal(back.files['providers.json'], '{"a":1}');
});

test('wrong passphrase, tampered header and unknown version are refused', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tr-'));
  const p = await gather(dir, fakeStore({ A: 'b' }), { keys: true, config: false, typedRepos: false });
  const file = await seal(p, 'correct horse battery');
  await assert.rejects(open(file, 'wrong passphrase!!'), TransferError);
  const lines = file.split('\n');
  lines[1] = lines[1]!.replace('"createdAt"', '"createdAT"');
  await assert.rejects(open(lines.join('\n'), 'correct horse battery'), TransferError);
  lines[1] = lines[1]!.replace('"v":1', '"v":2');
  await assert.rejects(open(lines.join('\n'), 'correct horse battery'), /version 2/);
  await assert.rejects(open('hello', 'x'), /not a Senka export/);
});

test('short passphrase is refused', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tr-'));
  const p = await gather(dir, fakeStore(), { keys: true, config: false, typedRepos: false });
  await assert.rejects(seal(p, 'short'), TransferError);
});

test('apply adds, keeps local on conflict unless replace, backs up and never deletes', async () => {
  const from = await mkdtemp(join(tmpdir(), 'tr-'));
  await writeFile(join(from, 'providers.json'), '{"new":true}');
  const p = await gather(from, fakeStore({ A: 'new', B: 'bnew' }), { keys: true, config: true, typedRepos: false });
  const to = await mkdtemp(join(tmpdir(), 'tr-'));
  await writeFile(join(to, 'providers.json'), '{"old":true}');
  const dst = fakeStore({ A: 'old', C: 'keep' });
  const pv = preview(p, dst, (n) => n === 'providers.json');
  assert.deepEqual(pv.keys, [{ name: 'A', exists: true }, { name: 'B', exists: false }]);

  let r = await apply(p, to, dst, { keys: ['A', 'B'], files: ['providers.json'], replace: false });
  assert.equal(dst.m.get('A'), 'old');
  assert.equal(dst.m.get('B'), 'bnew');
  assert.equal(r.files, 0);

  r = await apply(p, to, dst, { keys: ['A'], files: ['providers.json', '../evil.json'], replace: true });
  assert.equal(dst.m.get('A'), 'new');
  assert.equal(dst.m.get('C'), 'keep');
  assert.equal(await readFile(join(to, 'providers.json'), 'utf8'), '{"new":true}');
  assert.ok(r.backup !== null);
  assert.equal(await readFile(join(r.backup!, 'providers.json'), 'utf8'), '{"old":true}');
  assert.ok(!(await readdir(to)).includes('evil.json'));
});
