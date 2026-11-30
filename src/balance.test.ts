import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BalanceStore, checkShares, pickBalanced, WINDOW_DAYS } from './balance.ts';
import { pickProvider, VENDOR_ORDER } from './classify.ts';

const ALL = ['claude', 'gpt', 'gemini', 'kimi', 'deepseek'];
const OWNER = { claude: 70, gpt: 10, gemini: 10, kimi: 5, deepseek: 5 };

test('with no history the largest share wins', () => {
  assert.equal(pickBalanced(ALL, OWNER, {}, VENDOR_ORDER), 'claude');
});

test('the provider furthest below its share is picked', () => {
  // Claude has had 90% of the tokens against a 70% target; gpt has none.
  const used = { claude: 900, gpt: 0, gemini: 50, kimi: 25, deepseek: 25 };
  assert.equal(pickBalanced(ALL, OWNER, used, VENDOR_ORDER), 'gpt');
});

test('an equal deficit goes to the earlier vendor', () => {
  assert.equal(pickBalanced(ALL, { claude: 50, gpt: 50 }, { claude: 10, gpt: 10 }, VENDOR_ORDER), 'claude');
  assert.equal(pickBalanced(['gpt', 'gemini'], { gpt: 50, gemini: 50 }, {}, VENDOR_ORDER), 'gpt');
});

test('a share of 0 is never picked while a provider with a share is up', () => {
  const used = { claude: 1_000_000 };
  assert.equal(pickBalanced(ALL, { claude: 100, gpt: 0 }, used, VENDOR_ORDER), 'claude');
});

test('tokens a share-0 provider used do not distort the others', () => {
  // gpt (share 0) did a huge fanout; claude and kimi are exactly on target.
  const used = { gpt: 10_000_000, claude: 700, kimi: 300 };
  assert.equal(pickBalanced(ALL, { claude: 70, kimi: 30 }, used, VENDOR_ORDER), 'claude');
});

test('a provider that is down is skipped, even when it is furthest behind', () => {
  const used = { claude: 900, gpt: 0 };
  assert.equal(pickBalanced(['claude', 'gemini'], OWNER, used, VENDOR_ORDER), 'gemini');
});

test('every provider with a share down -> null, and pickProvider falls back to the order', () => {
  assert.equal(pickBalanced(['deepseek'], { claude: 100 }, {}, VENDOR_ORDER), null);
  assert.equal(pickProvider('fix the typo', ['deepseek'], { shares: { claude: 100 }, used: {} }).provider, 'deepseek');
});

test('no shares set: pickProvider behaves exactly as before', () => {
  assert.equal(pickProvider('fix the typo', ALL, { shares: {}, used: { claude: 1e9 } }).provider, 'claude');
  assert.equal(pickProvider('fix the typo', ALL).provider, 'claude');
});

test('pickProvider follows the balance', () => {
  const r = pickProvider('fix the typo', ALL, { shares: OWNER, used: { claude: 900 } });
  assert.equal(r.provider, 'gpt');
  assert.equal(typeof r.klass, 'string', 'the class is still decided');
});

test('shares are refused unless they are whole percents summing to 100', () => {
  assert.deepEqual(checkShares({}), {}, 'empty switches balancing off');
  assert.deepEqual(checkShares({ claude: 70, gpt: 30 }), { claude: 70, gpt: 30 });
  assert.throws(() => checkShares({ claude: 70, gpt: 20 }), /add up to 100/);
  assert.throws(() => checkShares({ claude: 70.5, gpt: 29.5 }), /whole number/);
  assert.throws(() => checkShares({ claude: 110, gpt: -10 }), /whole number/);
  assert.throws(() => checkShares([70, 30]), /object/);
  assert.throws(() => checkShares(null), /object/);
});

async function tmp(): Promise<string> {
  return join(await mkdtemp(join(tmpdir(), 'senka-balance-')), 'balance.json');
}

test('usage and shares survive a restart', async () => {
  const file = await tmp();
  const a = new BalanceStore(file);
  await a.setShares({ claude: 70, gpt: 30 });
  await a.record('claude', 1000);
  await a.record('claude', 500);
  await a.record('gpt', 200);
  await a.flushed();

  const b = new BalanceStore(file);
  assert.deepEqual(b.getShares(), { claude: 70, gpt: 30 });
  assert.deepEqual(b.used(), { claude: 1500, gpt: 200 });
});

test('usage older than the window drops out', async () => {
  const file = await tmp();
  let now = new Date('2026-10-01T12:00:00Z');
  const s = new BalanceStore(file, () => now);
  await s.record('claude', 1000);
  now = new Date(now.getTime() + (WINDOW_DAYS - 1) * 86_400_000);
  await s.record('gpt', 10);
  assert.deepEqual(s.used(), { claude: 1000, gpt: 10 }, 'still inside the window');
  now = new Date(now.getTime() + 86_400_000);
  assert.deepEqual(s.used(), { gpt: 10 }, 'the first day has aged out');
  await s.record('gpt', 5);
  const disk = JSON.parse(await readFile(file, 'utf8')) as { buckets: { day: string }[] };
  assert.equal(disk.buckets.some((b) => b.day === '2026-10-01'), false, 'and is pruned from the file');
});

test('bad counts are ignored rather than poisoning the total', async () => {
  const s = new BalanceStore(await tmp());
  await s.record('claude', Number.NaN);
  await s.record('claude', -5);
  await s.record('claude', 0);
  await s.record('claude', 7);
  assert.deepEqual(s.used(), { claude: 7 });
});

test('invalid shares change nothing', async () => {
  const s = new BalanceStore(await tmp());
  await s.setShares({ claude: 100 });
  assert.throws(() => s.setShares({ claude: 50 }), /add up to 100/);
  assert.deepEqual(s.getShares(), { claude: 100 });
});

test('a damaged file turns balancing off and says why', async () => {
  const file = await tmp();
  await writeFile(file, '{ not json', 'utf8');
  const s = new BalanceStore(file);
  assert.deepEqual(s.getShares(), {});
  assert.match(s.snapshot().problem ?? '', /damaged/);
  await s.setShares({ claude: 100 });
  assert.equal(s.snapshot().problem, null, 'a good save clears it');
  assert.deepEqual(new BalanceStore(file).getShares(), { claude: 100 });
});

test('a turn never overwrites a file that could not be used; saving shares sets it aside first', async () => {
  // The hunter's case: a hand edit sums to 101. Before the fix, the first turn
  // after a restart wrote {shares:{}} over it and cleared the warning.
  const file = await tmp();
  const original = JSON.stringify({ shares: { claude: 70, gpt: 31 }, buckets: [{ day: new Date().toISOString().slice(0, 10), tokens: { claude: 500 } }] });
  await writeFile(file, original, 'utf8');
  const s = new BalanceStore(file);
  assert.equal(s.snapshot().problemKind, 'load');
  assert.deepEqual(s.used(), { claude: 500 }, 'the usage survives bad shares');

  await s.record('claude', 100);
  await s.flushed();
  assert.equal(await readFile(file, 'utf8'), original, 'the file is untouched by counting');
  assert.equal(s.snapshot().problemKind, 'load', 'and the warning is still there');
  assert.deepEqual(s.used(), { claude: 600 }, 'counting goes on in memory');

  await s.setShares({ claude: 70, gpt: 30 });
  assert.equal(s.snapshot().problem, null);
  const dir = join(file, '..');
  const aside = (await readdir(dir)).filter((n) => n.startsWith('balance.json.damaged-'));
  assert.equal(aside.length, 1, 'the unusable file was copied aside');
  assert.equal(await readFile(join(dir, aside[0]!), 'utf8'), original);
  assert.deepEqual(new BalanceStore(file).used(), { claude: 600 });
});

test('a failed write is reported, logged once, leaves no temp file, and the next save still runs', async () => {
  // A directory where the file should be: every rename fails the same way.
  const dir = await mkdtemp(join(tmpdir(), 'senka-balance-'));
  const file = join(dir, 'balance.json');
  await mkdir(file);
  const errors: string[] = [];
  const orig = console.error;
  console.error = (m: unknown) => void errors.push(String(m));
  try {
    const s = new BalanceStore(file);
    for (let i = 0; i < 5; i++) await s.record('claude', 10);
    await s.setShares({ claude: 100 });
    assert.equal(s.snapshot().problemKind, 'write');
    assert.match(s.snapshot().problem ?? '', /could not save/);
    assert.equal(errors.filter((e) => e.includes('could not save')).length, 1, 'said once, not every turn');
    assert.deepEqual((await readdir(dir)).filter((n) => n.endsWith('.tmp')), [], 'no temp files left behind');
    assert.deepEqual(s.used(), { claude: 50 }, 'counting went on in memory');
  } finally {
    console.error = orig;
  }
});

test('a token count stored as a string is dropped, not concatenated', async () => {
  const file = await tmp();
  await writeFile(file, JSON.stringify({ shares: {}, buckets: [{ day: new Date().toISOString().slice(0, 10), tokens: { claude: '5' } }] }), 'utf8');
  const s = new BalanceStore(file);
  await s.record('claude', 100);
  assert.deepEqual(s.used(), { claude: 100 });
});

test('pickProvider says when balancing is on but had to fall back', () => {
  const r = pickProvider('fix the typo', ['deepseek'], { shares: { claude: 100 }, used: {} });
  assert.match(r.reason, /balance: no model with a share is up/);
  assert.doesNotMatch(pickProvider('fix the typo', ['claude']).reason, /balance/);
});

test('parallel records are all kept', async () => {
  const file = await tmp();
  const s = new BalanceStore(file);
  await Promise.all(Array.from({ length: 20 }, () => s.record('kimi', 1)));
  await s.flushed();
  assert.deepEqual(new BalanceStore(file).used(), { kimi: 20 });
});
