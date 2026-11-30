/**
 * The shared client is inlined into the editor panel, so its module syntax has
 * to survive that. A dynamic `import()` of the daemon's URL was the first
 * attempt and cannot work: a webview document's origin is `vscode-webview://`,
 * so a remote ES module is refused whatever the CSP says, and the panel showed
 * "cannot reach the daemon" while the daemon was up.
 *
 * These tests pin the properties the inlining depends on. They read the real
 * file rather than a fixture, because the thing that breaks is someone adding an
 * import to app.js six months from now.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..', 'web');

test('the client has exactly one export and no imports', async () => {
  const src = await readFile(join(WEB, 'app.js'), 'utf8');

  const exports = src.match(/^export\s/gm) ?? [];
  assert.equal(exports.length, 1, `inlining strips ONE export; found ${exports.length}`);
  assert.match(src, /^export function mount\b/m, 'the export is the mount function');

  const imports = src.match(/^import\s/gm) ?? [];
  assert.equal(imports.length, 0, 'an import cannot be inlined -- it would need a module graph');
});

test('stripping the export leaves valid, runnable code', async () => {
  const src = await readFile(join(WEB, 'app.js'), 'utf8');
  const inlined = src.replace(/^export function mount\b/m, 'function mount');

  assert.ok(!/^export\s/m.test(inlined), 'no export survives');
  // Parsed as a module, the way the webview loads it. A syntax error here is
  // exactly the failure this guards against.
  await assert.doesNotReject(
    () => import(`data:text/javascript;base64,${Buffer.from(`${inlined}\nglobalThis.__mount = mount;`).toString('base64')}`),
    'the inlined client must parse and evaluate',
  );
});

test('every client file is code a browser will actually load', async () => {
  // The test above covers app.js only, and settings-ui.js was shipped for a
  // while with `const host` declared twice in one function -- a plain
  // redeclaration. Node's test runner never imports that file, so 750 tests
  // stayed green while the browser refused the module outright and the whole
  // panel rendered as an empty page. Measured 2026-09-21.
  //
  // PARSED, not run. A redeclaration is raised while the engine compiles the
  // module, so parsing catches it -- while running the file would also demand
  // a DOM, the imports it re-exports, and a daemon, none of which say
  // anything about whether the browser would accept the code.
  //
  // `new Function` compiles its body without executing it, and it reports the
  // same SyntaxError the browser would.
  for (const file of CLIENT_FILES) {
    const src = await readFile(join(WEB, file), 'utf8');
    // Module syntax cannot appear in a Function body; the grammar of
    // everything else is what is under test.
    const body = src.replace(/^import[\s\S]*?;$/gm, '').replace(/^export\s+/gm, '');

    assert.doesNotThrow(
      () => new Function(body),
      `web/${file} is not valid code -- the browser will refuse the module`,
    );
  }
});

/**
 * Every client file, not just the first one.
 *
 * This list is the point. The rule was written for `app.js` and checked only
 * `app.js`, so when `settings-ui.js` arrived as a SECOND client file it was
 * never looked at -- and it was written with NINE bare fetches (measured
 * 2026-09-21). The profile name and role could not be saved at all, and the
 * keys and providers sections answered 401, because a bare fetch carries no
 * token and, in the editor webview, does not even reach the daemon.
 */
const CLIENT_FILES = ['app.js', 'settings-ui.js'];

/**
 * The file with its comments removed.
 *
 * Both rules below are about CALLS, and a comment is prose. Without this,
 * settings-ui.js failed its own rule on a comment that says the words
 * `fetch('/api/...')` while explaining why not to write one -- a test that
 * forbids describing the bug it prevents.
 *
 * Block comments first, then line comments, so a `//` inside a `/* *\/` block
 * is gone before the second pass looks for it.
 */
const code = (src: string): string =>
  src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

test('no client file calls fetch or EventSource directly', async () => {
  // If a client calls fetch directly, the editor panel silently loses the
  // ability to point at a daemon on another machine -- the webview document's
  // origin is `vscode-webview://`, so a relative path goes nowhere -- and the
  // request carries no bearer token on either surface.
  //
  // The `host.api` wrapper itself lives in index.html and extension.ts, which
  // are NOT in this list, so a legitimate `fetch(` never appears in a client.
  for (const file of CLIENT_FILES) {
    const src = code(await readFile(join(WEB, file), 'utf8'));

    const fetches = src.match(/\bfetch\s*\(/g) ?? [];
    assert.equal(fetches.length, 0, `${file} calls fetch() directly ${fetches.length} time(s); use host.api`);

    assert.ok(!/\bnew\s+EventSource\s*\(/.test(src), `${file} must not open its own stream`);
  }
});

test('every daemon path in a client file goes through host.api', async () => {
  // The assertion above is satisfied by a file with no network code at all.
  // This one is not: it counts the '/api/ paths a file names and requires at
  // least as many host.api calls to carry them. A file that mentions host.api
  // once and reaches the daemon eight other ways fails here.
  for (const file of CLIENT_FILES) {
    // Comments stripped: a path named in prose is not a call, and counting it
    // demands a host.api that has nothing to carry.
    const src = code(await readFile(join(WEB, file), 'utf8'));

    // Images count too, carried by host.blob. They used to be exempt -- the
    // host had no way to fetch bytes -- and that exemption is exactly how a
    // pasted image ended up blank in the editor panel and 401 off this machine
    // (measured 2026-09-25).
    const paths = (src.match(/['"`]\/api\//g) ?? []).length;
    const calls = (src.match(/host\.(api|blob)\s*\(/g) ?? []).length;

    assert.ok(
      calls >= paths,
      `${file} names ${paths} daemon path(s) but makes only ${calls} host.api/host.blob call(s)`,
    );
  }
});

test('no image is pointed straight at a daemon path', async () => {
  // A bare src sends no token and, in the webview, resolves against
  // vscode-webview:// -- the image shows only in a browser on this machine.
  for (const file of CLIENT_FILES) {
    const src = code(await readFile(join(WEB, file), 'utf8'));
    assert.ok(!/\.src\s*=\s*[`'"]\/api\//.test(src), `${file} sets an image src to a daemon path; use host.blob`);
  }
});

test('both hosts supply blob(), and the panel lets blob: images through its CSP', async () => {
  const html = await readFile(join(WEB, 'index.html'), 'utf8');
  assert.match(html, /async blob\(path\)/, 'the browser host fetches image bytes with the token');
  const ext = await readFile(join(WEB, '..', 'extension', 'src', 'extension.ts'), 'utf8');
  assert.match(ext, /async blob\(path\)/, 'the panel host fetches image bytes from the daemon');
  assert.match(ext, /`img-src [^`]*\bblob:/, 'the panel CSP admits blob: images');
});

test('sent images and composer thumbnails open the viewer, which lives inside the shell', async () => {
  // Proven live in a browser 2026-09-25 (click, wheel zoom around the pointer,
  // pan, fit, Escape, Enter, backdrop click). These pin the wiring, and the
  // one placement bug that live proof caught: outside .fo-shell the viewer has
  // none of the --fo-* colours.
  const src = code(await readFile(join(WEB, 'app.js'), 'utf8'));
  assert.match(src, /viewable\(a, \(\) => openViewer\(/, 'a sent image opens the viewer');
  assert.match(src, /viewable\(thumb, open\)/, 'a pasted thumbnail opens the viewer');
  assert.match(src, /\(root\.querySelector\('\.fo-shell'\) \?\? root\)\.append\(wrap\)/, 'the viewer is mounted inside .fo-shell');
  const css = await readFile(join(WEB, 'app.css'), 'utf8');
  assert.match(css, /\.fo-viewer \{[^}]*position: fixed/, 'the viewer covers the window');
});

test('the client still uses the host for the event stream', async () => {
  const src = await readFile(join(WEB, 'app.js'), 'utf8');
  assert.ok(src.includes('host.listen('), 'host.listen( is the host\'s job');
});

test('the stylesheet themes through variables the editor can override', async () => {
  const css = await readFile(join(WEB, 'app.css'), 'utf8');
  // The panel wears the editor's colours by redefining these; a hard-coded hex
  // outside the variable block would show through as a foreign colour.
  for (const v of ['--fo-bg', '--fo-ink', '--fo-accent', '--fo-line', '--fo-mono']) {
    assert.ok(css.includes(`${v}:`), `${v} is declared`);
  }
  assert.ok(css.includes('.fo-shell'), 'everything is scoped under .fo-shell');
});
