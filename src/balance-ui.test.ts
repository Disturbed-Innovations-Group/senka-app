/**
 * The splitter's arithmetic, lifted out of web/settings-ui.js by name and RUN.
 * A copy here would stay green through the next edit of the panel.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

const UI = join(process.cwd(), 'web', 'settings-ui.js');

function lift(src: string, name: string): string {
  const head = src.indexOf(`function ${name}(`);
  assert.notEqual(head, -1, `${name}() is no longer in web/settings-ui.js`);
  let depth = 0;
  let started = false;
  for (let i = head; i < src.length; i++) {
    const c = src[i];
    if (c === '{') {
      depth++;
      started = true;
    } else if (c === '}') {
      depth--;
      if (started && depth === 0) return src.slice(head, i + 1);
    }
  }
  throw new Error(`${name}() has unbalanced braces`);
}

type Shares = Record<string, number>;
interface Fns {
  balanceShares(ids: string[], stored: unknown): Shares;
  balanceHandles(ids: string[], shares: Shares): number[];
  balanceDrag(ids: string[], shares: Shares, i: number, pct: number): Shares;
}

async function fns(): Promise<Fns> {
  const src = await readFile(UI, 'utf8');
  const body = ['balanceShares', 'balanceHandles', 'balanceDrag'].map((n) => lift(src, n)).join('\n');
  // eslint-disable-next-line no-new-func -- the point is to RUN the shipped code
  return new Function(`${body}\nreturn { balanceShares, balanceHandles, balanceDrag };`)() as Fns;
}

const IDS = ['claude', 'gpt', 'gemini', 'kimi', 'deepseek'];
const sum = (s: Shares) => Object.values(s).reduce((a, b) => a + b, 0);

test('no stored shares: an even split that adds up to 100', async () => {
  const { balanceShares } = await fns();
  const s = balanceShares(IDS, {});
  assert.deepEqual(s, { claude: 20, gpt: 20, gemini: 20, kimi: 20, deepseek: 20 });
  const three = balanceShares(['a', 'b', 'c'], {});
  assert.equal(sum(three), 100);
  assert.deepEqual(three, { a: 34, b: 33, c: 33 });
});

test('stored shares are used as they are', async () => {
  const { balanceShares } = await fns();
  assert.deepEqual(balanceShares(IDS, { claude: 70, gpt: 10, gemini: 10, kimi: 5, deepseek: 5 }), {
    claude: 70, gpt: 10, gemini: 10, kimi: 5, deepseek: 5,
  });
});

test('a model removed since saving: the rest are scaled to 100 for display', async () => {
  const { balanceShares } = await fns();
  const s = balanceShares(['claude', 'gpt'], { claude: 70, gpt: 10, gemini: 20 });
  assert.equal(sum(s), 100);
  assert.ok(s['claude']! > s['gpt']!);
});

test('handles sit at the running totals', async () => {
  const { balanceHandles } = await fns();
  assert.deepEqual(balanceHandles(IDS, { claude: 70, gpt: 10, gemini: 10, kimi: 5, deepseek: 5 }), [70, 80, 90, 95]);
});

test('dragging a handle moves only its two neighbours, and the total stays 100', async () => {
  const { balanceDrag } = await fns();
  const start = { claude: 20, gpt: 20, gemini: 20, kimi: 20, deepseek: 20 };
  const s = balanceDrag(IDS, start, 0, 70);
  // claude grows to 40, eating all of gpt; the rest untouched.
  assert.deepEqual(s, { claude: 40, gpt: 0, gemini: 20, kimi: 20, deepseek: 20 });
  assert.equal(sum(s), 100);
});

test('a drag is clamped to the two neighbours and rounded to whole percents', async () => {
  const { balanceDrag } = await fns();
  const start = { claude: 50, gpt: 30, gemini: 20 };
  const ids = ['claude', 'gpt', 'gemini'];
  assert.deepEqual(balanceDrag(ids, start, 1, 10), { claude: 50, gpt: 0, gemini: 50 }, 'cannot pass the left neighbour');
  assert.deepEqual(balanceDrag(ids, start, 1, 140), { claude: 50, gpt: 50, gemini: 0 }, 'nor the bar end');
  assert.deepEqual(balanceDrag(ids, start, 0, 33.6), { claude: 34, gpt: 46, gemini: 20 });
  assert.deepEqual(balanceDrag(ids, start, 0, Number.NaN), { claude: 0, gpt: 80, gemini: 20 }, 'NaN is not a share');
});

test('the splitter is in the Spend tab', async () => {
  const src = await readFile(UI, 'utf8');
  assert.match(src, /id: 'spend'[^\n]*extras: \['balance'\]/);
  assert.match(src, /name === 'balance'\) return balanceSection\(host, status\)/);
});
