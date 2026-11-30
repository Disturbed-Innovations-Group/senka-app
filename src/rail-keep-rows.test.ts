/**
 * The rail keeps the rows that did not change (owner, 2026-11-20: "lista
 * secka, gasi i pali"). Every status poll rebuilt all session rows, and each
 * new .fo-row replays its entrance animation, so the whole list blinked.
 * keepUnchanged is lifted out of web/app.js and run against a small fake DOM.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const APP = join(dirname(fileURLToPath(import.meta.url)), '..', 'web', 'app.js');

function lift(src: string, name: string): string {
  const head = src.indexOf(`function ${name}(`);
  assert.notEqual(head, -1, `${name}() is no longer in web/app.js`);
  let depth = 0;
  for (let i = head; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) return src.slice(head, i + 1);
  }
  throw new Error(`${name}() has unbalanced braces`);
}

class El {
  parent: El | null = null;
  childNodes: El[] = [];
  finished = 0;
  html: string;
  _s: { id: string } | undefined;
  constructor(html: string, s?: { id: string }) {
    this.html = html;
    this._s = s;
  }
  get children() { return this.childNodes; }
  get outerHTML() { return this.html; }
  get firstChild(): El | null { return this.childNodes[0] ?? null; }
  get nextSibling(): El | null { const p = this.parent; return p ? p.childNodes[p.childNodes.indexOf(this) + 1] ?? null : null; }
  querySelectorAll() { return []; }
  getAnimations() { return [{ animationName: 'fo-rise', finish: () => { this.finished++; } }]; }
  _key: string | undefined;
  _box: boolean | undefined;
  cloneNode() { return { outerHTML: this.html }; }
  remove() { if (this.parent) this.parent.childNodes.splice(this.parent.childNodes.indexOf(this), 1); this.parent = null; }
  append(...xs: El[]) { for (const x of xs) { x.remove(); x.parent = this; this.childNodes.push(x); } }
  insertBefore(x: El, at: El | null) {
    x.remove();
    x.parent = this;
    this.childNodes.splice(at === null ? this.childNodes.length : this.childNodes.indexOf(at), 0, x);
  }
}

test('an unchanged row keeps its node; a changed, new or gone row is swapped, without a replayed entrance', async () => {
  const keepUnchanged = new Function(`${lift(await readFile(APP, 'utf8'), 'keepUnchanged')}\nreturn keepUnchanged;`)() as (a: El, b: El) => void;
  const a = { id: 'a' }, b = { id: 'b' }, c = { id: 'c' }, d = { id: 'd' };
  const live = new El('box');
  const oldA = new El('<a>', a), oldB = new El('<b>', b), oldC = new El('<c>', c), oldHint = new El('<hint>');
  live.append(oldA, oldB, oldC, oldHint);

  const fresh = new El('box');
  // d is new; a is the same; b changed its look; c is gone; the hint is drawn again.
  const newD = new El('<d>', d), newA = new El('<a>', a), newB = new El('<b changed>', b), newHint = new El('<hint>');
  fresh.append(newD, newA, newB, newHint);
  keepUnchanged(live, fresh);

  assert.deepEqual(live.childNodes, [newD, oldA, newB, newHint]);
  assert.equal(oldA.parent, live, 'the unchanged row is the very node that was there');
  assert.equal(newB.finished, 1, 'a changed row does not rise in again');
  assert.equal(newD.finished, 0, 'a session new to the list still rises in');
  assert.equal(oldC.parent, null, 'a session gone from the list is gone from the rail');
});

test('a keyed box (the Copilot folds) is kept as it is, and the rows inside it are matched in turn', async () => {
  const keepUnchanged = new Function(`${lift(await readFile(APP, 'utf8'), 'keepUnchanged')}\nreturn keepUnchanged;`)() as (a: El, b: El) => void;
  const item = { id: 'ignored' };
  const box = (into: El, rowHtml: string) => {
    const b = new El('<div class="fo-copilot-folds">');
    b._key = 'copilot-folds';
    b._box = true;
    const row = new El(rowHtml, item);
    row._key = 'c:t-1';
    b.append(row);
    into.append(b);
    return { b, row };
  };
  const live = new El('box');
  const was = box(live, '<row t-1>');
  const fresh = new El('box');
  box(fresh, '<row t-1>');
  keepUnchanged(live, fresh);
  assert.equal(live.childNodes[0], was.b, 'the box node stays, so its scroll stays');
  assert.equal(was.b.childNodes[0], was.row, 'the unchanged Copilot row inside it stays');
});

test('the same look drawn from a different session object is redrawn, so no handler holds stale data', async () => {
  const keepUnchanged = new Function(`${lift(await readFile(APP, 'utf8'), 'keepUnchanged')}\nreturn keepUnchanged;`)() as (a: El, b: El) => void;
  const live = new El('box');
  const old = new El('<a>', { id: 'a' });
  live.append(old);
  const fresh = new El('box');
  const again = new El('<a>', { id: 'a' });
  fresh.append(again);
  keepUnchanged(live, fresh);
  assert.deepEqual(live.childNodes, [again]);
});
