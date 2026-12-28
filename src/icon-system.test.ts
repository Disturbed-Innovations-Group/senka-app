/**
 * One icon family in the whole panel (owner, 2026-12-28): Lucide, round outline, stroke 2.5.
 * A name without a drawing shows a filled square, and a character from a font looks different
 * on every computer -- neither fails on its own, so both are looked for here.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..', 'web');
const css = readFileSync(join(WEB, 'app.css'), 'utf8');
const scripts = readdirSync(WEB).filter((n) => n.endsWith('.js')).map((n) => ({ n, s: readFileSync(join(WEB, n), 'utf8') }));

test('every drawing is the same frame: 24 grid, no fill, round ends, stroke 2.5', () => {
  const drawings = [...css.matchAll(/^ {2}(--fo-glyph-[a-z0-9-]+): url\("([^"]+)"\);/gm)];
  assert.ok(drawings.length >= 90, `only ${drawings.length} drawings found`);
  const frame = "viewBox='0 0 24 24' fill='none' stroke='#000' stroke-width='2.5' stroke-linecap='round' stroke-linejoin='round'>";
  const off = drawings.filter((d) => !decodeURIComponent(d[2]!).includes(frame)).map((d) => d[1]);
  assert.deepEqual(off, []);
});

test('every icon name used in the panel has a drawing', () => {
  const drawn = new Set([...css.matchAll(/^\[data-i="([a-z0-9-]+)"\] \{ --i: var\((--fo-glyph-[a-z0-9-]+)\); \}/gm)]
    .filter((m) => css.includes(`  ${m[2]}: url(`)).map((m) => m[1]!));
  const used = new Set<string>();
  for (const { s } of scripts) {
    for (const m of s.matchAll(/data-i="([a-z0-9-]+)"|\bicon: '([a-z0-9-]+)'/g)) used.add((m[1] ?? m[2])!);
    // The values of an assignment, not the words it compares with: `tone === 'ok' ? 'check' : 'x'`.
    for (const m of s.matchAll(/dataset\['i'\] = ([^;]+);/g)) {
      for (const v of m[1]!.matchAll(/(===\s*|\[)?'([a-z0-9-]+)'/g)) if (!v[1]) used.add(v[2]!);
    }
  }
  assert.ok(used.size >= 60, `only ${used.size} names found`);
  assert.deepEqual([...used].filter((n) => !drawn.has(n)), []);
});

test('no control wears a character or a drawing of its own', () => {
  const own: string[] = [];
  for (const { n, s } of scripts) {
    for (const m of s.matchAll(/<svg\b[^>]*>|\.textContent = '[+×✕✎↓↑↻↺▶▸▾›↪⇄⋮✓]+'|>\s*(?:&#\d+;|[+×✕✎↓↑↻↺⋮])\s*<\/button>/g)) own.push(`${n}: ${m[0]}`);
  }
  assert.deepEqual(own, []);
});
