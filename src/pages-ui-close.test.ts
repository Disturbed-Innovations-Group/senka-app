/**
 * The Pages dialog (web/pages-ui.js) listens for Escape on the document. Every
 * way of closing it -- Close, the backdrop, Escape -- must take that listener
 * with it, or each reopen leaves one more behind (bug hunt 2026-11-14, finding 5).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

class FakeEl {
  [k: string]: unknown;
  style = { cssText: '' };
  dataset: Record<string, string> = {};
  children: FakeEl[] = [];
  append(...c: FakeEl[]): void { this.children.push(...c); }
  replaceChildren(...c: FakeEl[]): void { this.children = c; }
  remove(): void { body.children = body.children.filter((x) => x !== this); }
  setAttribute(): void {}
  querySelector(): null { return null; }
  insertBefore(c: FakeEl): void { this.children.push(c); }
}
const body = new FakeEl();
const foot = new FakeEl();
const keydown = new Set<(e: { key: string }) => void>();
Object.assign(globalThis, {
  document: {
    body,
    createElement: () => new FakeEl(),
    querySelector: (s: string) => (s === '.fo-rail-foot' ? foot : null),
    addEventListener: (t: string, f: (e: { key: string }) => void) => { if (t === 'keydown') keydown.add(f); },
    removeEventListener: (t: string, f: (e: { key: string }) => void) => { if (t === 'keydown') keydown.delete(f); },
  },
  // The lists never load here: only opening and closing is under test.
  fetch: () => new Promise(() => {}),
});
const { setupPages } = (await import('../web/pages-ui.js' as string)) as { setupPages: (token: string) => void };
setupPages('');
const pagesButton = foot.children[0] as FakeEl & { onclick: () => void };

function open(): { scrim: FakeEl & { onclick: (e: { target: unknown }) => void }; close: FakeEl & { onclick: () => void } } {
  pagesButton.onclick();
  const scrim = body.children.at(-1) as FakeEl & { onclick: (e: { target: unknown }) => void };
  const head = (scrim.children[0] as FakeEl).children[0] as FakeEl;
  return { scrim, close: head.children[1] as FakeEl & { onclick: () => void } };
}

test('every way of closing the Pages dialog removes its Escape listener', () => {
  const ways: Record<string, () => void> = {
    Close: () => open().close.onclick(),
    backdrop: () => { const { scrim } = open(); scrim.onclick({ target: scrim }); },
    Escape: () => { open(); for (const f of [...keydown]) f({ key: 'Escape' }); },
  };
  for (const [way, close] of Object.entries(ways)) {
    close();
    assert.equal(body.children.length, 0, `${way}: the dialog is gone`);
    assert.equal(keydown.size, 0, `${way}: no keydown listener is left on the document`);
  }
});
