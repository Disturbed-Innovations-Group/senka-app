/**
 * Every file the page loads is on the daemon's STATIC allow-list.
 *
 * The allow-list is deliberate (daemon.ts: a general static handler over a
 * directory is how path traversal gets into a server that runs shell
 * commands), so each new web module needs a line there -- and forgetting it
 * fails silently: the dynamic import 404s and a feature is simply absent.
 * Measured 2026-09-29: two independently written features shipped web/voice.js
 * + web/vad.js and web/schedule-ui.js without that line; settings-ui.js imports
 * schedule-ui.js statically, so the 404 would have taken the WHOLE settings
 * panel down. Caught by reading, not by a test. This is that test.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB = join(HERE, '..', 'web');

/** The keys of `const STATIC: Record<...> = { ... }` in daemon.ts. */
function staticKeys(): Set<string> {
  const src = readFileSync(join(HERE, 'daemon.ts'), 'utf8');
  const start = src.indexOf('const STATIC: Record<');
  assert.ok(start >= 0, 'daemon.ts no longer declares `const STATIC: Record<` -- update this test with it');
  const end = src.indexOf('\n    };', start);
  assert.ok(end > start, 'the end of the STATIC object was not found');
  const body = src.slice(start, end);
  const keys = new Set([...body.matchAll(/^\s*'(\/[^']*)'\s*:/gm)].map((m) => m[1] as string));
  // A parser that silently read nothing would make every check below pass.
  assert.ok(keys.size >= 10 && keys.has('/app.js') && keys.has('/'), `STATIC read as ${keys.size} entries: ${[...keys].join(', ')}`);
  return keys;
}

/** Root-relative paths a page or module references: imports, script src, link href. */
function referencesIn(file: string, text: string): string[] {
  const out: string[] = [];
  const add = (p: string): void => {
    if (/^(?:https?:|data:|blob:|#)/.test(p)) return; // not ours to serve
    out.push(p.startsWith('./') ? `/${p.slice(2)}` : p);
  };
  for (const m of text.matchAll(/\bimport\(\s*['"]([^'"]+)['"]\s*\)/g)) add(m[1] as string);
  for (const m of text.matchAll(/\bfrom\s+['"]([^'"]+)['"]/g)) add(m[1] as string);
  for (const m of text.matchAll(/^\s*import\s+['"]([^'"]+)['"]/gm)) add(m[1] as string);
  if (file.endsWith('.html')) {
    for (const m of text.matchAll(/<(?:script|link|img)\b[^>]*\b(?:src|href)=['"]([^'"]+)['"]/g)) add(m[1] as string);
  }
  return out.filter((p) => p.startsWith('/'));
}

test('every page and module reference resolves to a STATIC entry', () => {
  const keys = staticKeys();
  const missing: string[] = [];
  let seen = 0;
  for (const name of readdirSync(WEB)) {
    if (!/\.(?:js|html)$/.test(name)) continue;
    const text = readFileSync(join(WEB, name), 'utf8');
    for (const ref of referencesIn(name, text)) {
      seen++;
      if (!keys.has(ref)) missing.push(`web/${name} -> ${ref}`);
    }
  }
  // Same guard as above: finding no references at all means the scan broke.
  assert.ok(seen >= 5, `only ${seen} references found in web/ -- the scan is not reading what it should`);
  assert.deepEqual(missing, [], `referenced but not served (add them to STATIC in daemon.ts):\n${missing.join('\n')}`);
});

test('every file in web/ is served', () => {
  const keys = staticKeys();
  const unserved = readdirSync(WEB)
    .filter((n) => !n.startsWith('.'))
    .filter((n) => !keys.has(`/${n}`));
  assert.deepEqual(unserved, [], `in web/ but not on the STATIC allow-list: ${unserved.join(', ')}`);
});
