/**
 * Choosing which model runs at each rung, from Settings.
 *
 * Before this the ladder was compiled in: the owner could see "strongest:
 * gpt-6-astra" and had no way to change it short of a code change. The rungs
 * are now an overlay field, merged rung by rung, and these tests pin the three
 * things that make that safe: a partial choice keeps the other built-ins, a
 * small model is refused rather than silently skipped, and clearing a rung
 * removes it from disk instead of storing an empty id.
 */

import { strict as assert } from 'node:assert';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { KNOWN_PROVIDERS, modelFor } from './providers.ts';
import { Registry, mergeRegistry, validateOverlay } from './registry.ts';
import { readAccounts } from './accounts.ts';

describe('the Models rows', () => {
  it('a switched-off provider keeps its row, marked off, so it can come back on', async () => {
    const { providers, retired } = mergeRegistry(KNOWN_PROVIDERS, [
      { id: 'kimi', enabled: false },
      { id: 'gpt', enabled: false },
    ]);
    const rows = await readAccounts({ home: join(tmpdir(), 'no-such-home'), providers, retired, keyNames: [] });
    const kimi = rows.find((r) => r.id === 'kimi');
    assert.equal(kimi?.enabled, false);
    assert.deepEqual(kimi?.keyNames, ['KIMI_CODING_API_KEY']);
    const codex = rows.find((r) => r.id === 'codex');
    assert.equal(codex?.providerId, 'gpt');
    assert.equal(codex?.enabled, false);
  });

  it('a live row names its provider and, for a key row, the key names and source', async () => {
    const rows = await readAccounts({
      home: join(tmpdir(), 'no-such-home'),
      providers: KNOWN_PROVIDERS,
      keyNames: ['DEEPSEEK_API_KEY'],
    });
    const ds = rows.find((r) => r.id === 'deepseek');
    assert.equal(ds?.providerId, 'deepseek');
    assert.equal(ds?.keySource, 'store');
    assert.equal(rows.find((r) => r.id === 'claude-code')?.providerId, 'claude');
    assert.equal(rows.find((r) => r.id === 'codex')?.enabled, undefined);
    // A level with no model of its own says what it climbs to.
    assert.equal(ds?.runs?.standard, 'deepseek-v4-pro');
    assert.equal(ds?.runs?.frontier, 'deepseek-v4-pro');
    assert.equal(rows.find((r) => r.id === 'gemini')?.runs?.frontier, 'gemini-4-carbon-high');
  });
});

const gptBuiltin = KNOWN_PROVIDERS.find((p) => p.id === 'gpt')!;

describe('tiers in the overlay', () => {
  it('accepts a partial ladder and trims ids', () => {
    const v = validateOverlay({ id: 'gpt', tiers: { frontier: ' gpt-6-astra ' } }, 0);
    assert.equal('why' in v, false);
    assert.deepEqual((v as { tiers?: unknown }).tiers, { frontier: 'gpt-6-astra' });
  });

  it('refuses a rung that does not exist, naming the ones that do', () => {
    const v = validateOverlay({ id: 'gpt', tiers: { quick: 'gpt-5.6-sol' } }, 0);
    assert.match((v as { why: string }).why, /"quick" is not a rung -- use standard, hard, frontier/);
  });

  it('refuses a small model instead of letting modelFor skip it silently', () => {
    const v = validateOverlay({ id: 'gemini', tiers: { standard: 'gemini-3.8-flash-lite' } }, 0);
    assert.match((v as { why: string }).why, /small model/);
  });

  it('refuses an empty or non-string id', () => {
    assert.match((validateOverlay({ id: 'gpt', tiers: { hard: '' } }, 0) as { why: string }).why, /non-empty/);
    assert.match((validateOverlay({ id: 'gpt', tiers: { hard: 5 } }, 0) as { why: string }).why, /non-empty/);
  });

  it('merges rung by rung: choosing "strongest" keeps the built-in everyday and heavy', () => {
    const { providers } = mergeRegistry(KNOWN_PROVIDERS, [{ id: 'gpt', tiers: { frontier: 'gpt-5.6-terra' } }]);
    const gpt = providers.find((p) => p.id === 'gpt')!;
    assert.equal(gpt.tiers?.frontier, 'gpt-5.6-terra');
    assert.equal(gpt.tiers?.standard, gptBuiltin.tiers?.standard);
    assert.equal(gpt.tiers?.hard, gptBuiltin.tiers?.hard);
    // And routing reads it: a frontier turn now runs the chosen model.
    assert.equal(modelFor(gpt, 'frontier'), 'gpt-5.6-terra');
  });

  it('adds a rung a vendor did not have', () => {
    const { providers } = mergeRegistry(KNOWN_PROVIDERS, [{ id: 'gemini', tiers: { frontier: 'gemini-3.1-pro-high' } }]);
    assert.equal(providers.find((p) => p.id === 'gemini')!.tiers?.frontier, 'gemini-3.1-pro-high');
  });
});

describe('Registry.setTiers', () => {
  async function withRegistry(fn: (r: Registry, file: string) => Promise<void>): Promise<void> {
    const dir = await mkdtemp(join(tmpdir(), 'senka-tiers-'));
    try {
      const r = new Registry(dir);
      await r.load();
      await fn(r, join(dir, 'providers.json'));
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }

  it('writes one rung and keeps the rest of the entry', () =>
    withRegistry(async (r, file) => {
      assert.deepEqual(await r.replace([{ id: 'gpt', enabled: true, label: 'GPT mine' }]), []);
      assert.deepEqual(await r.setTiers('gpt', { frontier: 'gpt-5.6-terra' }), []);
      const disk = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>[];
      assert.deepEqual(disk, [{ id: 'gpt', label: 'GPT mine', enabled: true, tiers: { frontier: 'gpt-5.6-terra' } }]);
    }));

  it('an empty choice deletes the rung from disk instead of storing ""', () =>
    withRegistry(async (r, file) => {
      await r.setTiers('gpt', { frontier: 'gpt-5.6-terra', hard: 'gpt-5.5' });
      await r.setTiers('gpt', { frontier: '' });
      const disk = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>[];
      assert.deepEqual(disk, [{ id: 'gpt', tiers: { hard: 'gpt-5.5' } }]);
    }));

  it('drops an entry left holding nothing but its id', () =>
    withRegistry(async (r, file) => {
      await r.setTiers('gpt', { frontier: 'gpt-5.6-terra' });
      await r.setTiers('gpt', { frontier: '' });
      assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), []);
    }));

  it('REFUSES to change a file that failed to load, and leaves it untouched', () =>
    withRegistry(async (r, file) => {
      // A trailing comma: load() reads it as an empty overlay. "Empty plus one
      // change" written back would erase the operator's entries and answer ok.
      const broken = '[{"id":"gpt","label":"mine"},]\n';
      await writeFile(file, broken, 'utf8');
      await r.load();
      const problems = await r.setTiers('gpt', { frontier: 'gpt-5.6-terra' });
      assert.equal(problems.length, 1);
      assert.match(problems[0]!.why, /fix the file before changing models here/);
      assert.equal(await readFile(file, 'utf8'), broken);
      assert.equal((await r.setEnabled('kimi', false)).length, 1);
      assert.equal(await readFile(file, 'utf8'), broken);
    }));

  it('two changes in flight are BOTH kept', () =>
    withRegistry(async (r, file) => {
      const [a, b, c] = await Promise.all([
        r.setTiers('gpt', { standard: 'gpt-5.5' }),
        r.setTiers('gpt', { hard: 'gpt-5.6-terra' }),
        r.setEnabled('kimi', false),
      ]);
      assert.deepEqual([a, b, c], [[], [], []]);
      const disk = JSON.parse(await readFile(file, 'utf8')) as { id: string; tiers?: unknown; enabled?: boolean }[];
      assert.deepEqual(disk.find((e) => e.id === 'gpt')?.tiers, { standard: 'gpt-5.5', hard: 'gpt-5.6-terra' });
      assert.equal(disk.find((e) => e.id === 'kimi')?.enabled, false);
    }));

  it('a hand edit made while the daemon runs is merged, not overwritten', () =>
    withRegistry(async (r, file) => {
      await writeFile(file, '[{"id":"deepseek","label":"DS by hand"}]\n', 'utf8');
      // No load() in between: the in-memory copy is still empty.
      assert.deepEqual(await r.setTiers('gpt', { frontier: 'gpt-5.6-terra' }), []);
      const disk = JSON.parse(await readFile(file, 'utf8')) as { id: string; label?: string }[];
      assert.equal(disk.find((e) => e.id === 'deepseek')?.label, 'DS by hand');
    }));

  it('an unknown rung is refused even with an empty choice', () =>
    withRegistry(async (r) => {
      const problems = await r.setTiers('gpt', { quick: '' });
      assert.match(problems[0]!.why, /not a rung/);
    }));

  it('refuses a small model and writes nothing', () =>
    withRegistry(async (r) => {
      const problems = await r.setTiers('gemini', { standard: 'gemini-3.5-flash' });
      assert.equal(problems.length, 1);
      assert.match(problems[0]!.why, /small model/);
      assert.deepEqual(r.entries(), []);
    }));
});
