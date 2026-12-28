/**
 * A raw web address in any message is drawn as a short "click here" link,
 * with the full address as the tooltip, and opens in the browser.
 *
 * Owner's report, 2026-12-28: the chat pasted a long URL as plain text. The fix
 * is in renderText (web/app.js), shared by chat, sessions and tool traces, so a
 * URL anywhere becomes the same small link. The anchor keeps a real
 * href/target; the browser's native title shows the whole address on
 * hover, and the desktop shell already opens target=_blank links externally.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..', 'web');

// renderText's source holds braces inside regex literals ({1,6}, a } in a
// character class), so a naive brace count cannot find its end. Its section is
// delimited by the doc comment of the next one instead.
function lift(src: string, name: string): string {
  const head = src.indexOf(`function ${name}(`);
  assert.notEqual(head, -1, `${name}() is no longer in web/app.js`);
  const end = src.indexOf('/**\n   * How much of one tool result', head);
  assert.notEqual(end, -1, 'the comment after renderText moved; fix this test');
  return src.slice(head, end);
}

type El = { text?: string; className?: string; href?: string; target?: string; rel?: string; textContent?: string; title?: string; attrs: Record<string, string>; onclick: unknown; setAttribute?: (k: string, v: string) => void };

async function render(text: string, host: Record<string, unknown> = {}) {
  const app = await readFile(join(WEB, 'app.js'), 'utf8');
  const made: El[] = [];
  const document = {
    createElement: () => {
      const el: El = { attrs: {}, onclick: null, setAttribute: (k: string, v: string) => void (el.attrs[k] = v) };
      made.push(el);
      return el;
    },
    createTextNode: (t: string) => ({ text: t }),
  };
  const node = { children: [] as El[], append: (c: El) => void node.children.push(c) };
  const fn = new Function('document', 'host', 'tr', `${lift(app, 'renderText')}\nreturn renderText;`)(document, host, (_en: string, sr: string) => sr);
  fn(node, text);
  return { children: node.children, made };
}

const link = (children: El[]) => children.find((c) => c.className === 'fo-link') as El;
const fileRef = (children: El[]) => children.find((c) => c.className === 'fo-ref') as El;
const plain = (children: El[]) => children.filter((c) => typeof c.text === 'string').map((c) => c.text).join('');

test('a raw URL becomes a small link with the full address as its tooltip', async () => {
  const { children } = await render('see https://example.com/a/b?q=1 now');
  const a = link(children);
  assert.ok(a, 'the URL is a link, not plain text');
  assert.equal(a.href, 'https://example.com/a/b?q=1');
  assert.equal(a.target, '_blank');
  assert.equal(a.rel, 'noopener noreferrer');
  assert.equal(a.textContent, 'klikni ovde', 'small, and says it is a link');
  assert.equal(a.title, 'https://example.com/a/b?q=1', 'the whole address is on hover');
});

test('sentence punctuation after the URL stays in the text', async () => {
  const { children } = await render('open https://example.com. Done');
  const a = link(children);
  assert.equal(a.href, 'https://example.com');
  assert.equal(plain(children), 'open . Done', 'the full stop after the address is kept');
});

test('path:line mentions still open the file when the host can, and a URL never does', async () => {
  const opened: string[] = [];
  const host = { openFile: (p: string, l: number) => void opened.push(`${p}:${l}`) };
  const { children } = await render('see src/daemon.ts:42 and https://example.com', host);

  const file = fileRef(children);
  assert.ok(file, 'the path:line mention is still a file reference');
  assert.equal(file.textContent, 'src/daemon.ts:42');
  (file.onclick as () => void)();
  assert.deepEqual(opened, ['src/daemon.ts:42']);

  const a = link(children);
  assert.ok(a, 'the URL is a web link, not a file reference');
  assert.equal(a.href, 'https://example.com');
});

test('a named markdown link keeps its name; brackets inside an address stay', async () => {
  const named = await render('see [Izveštaj](https://example.com/x?y=1).');
  assert.equal(link(named.children).textContent, 'Izveštaj');
  assert.equal(link(named.children).href, 'https://example.com/x?y=1');
  assert.equal(plain(named.children), 'see .', 'no markdown brackets left');

  const wiki = await render('(https://en.wikipedia.org/wiki/A_(b))');
  assert.equal(link(wiki.children).href, 'https://en.wikipedia.org/wiki/A_(b)');
  assert.equal(plain(wiki.children), '()');
});
