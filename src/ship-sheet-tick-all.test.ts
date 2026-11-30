/**
 * The ship sheet's Tick all: runs the shipped openShipSheet against a tiny fake
 * DOM and checks what Ship resolves with -- the branches that get promoted.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

class El {
  children: El[] = [];
  listeners: Record<string, (() => void)[]> = {};
  onclick: (() => void) | null = null;
  className = '';
  textContent = '';
  type = '';
  value = '';
  checked = false;
  disabled = false;
  hidden = false;
  tag: string;
  constructor(tag: string) { this.tag = tag; }
  append(...k: El[]) { this.children.push(...k); }
  insertBefore(n: El, ref: El) { this.children.splice(this.children.indexOf(ref), 0, n); }
  setAttribute() {}
  addEventListener(t: string, f: () => void) { (this.listeners[t] ??= []).push(f); }
  focus() {}
  remove() {}
  querySelector() { return null; }
  all(): El[] { return [this, ...this.children.flatMap((c) => c.all())]; }
  tick() { this.checked = !this.checked; this.listeners.change?.forEach((f) => f()); }
}

async function openSheet(waiting: object[]) {
  const src = (await readFile(join(process.cwd(), 'web', 'app.js'), 'utf8')).replace(/\r\n/g, '\n');
  const start = src.indexOf('  function openShipSheet(w) {');
  const fn = src.slice(start, src.indexOf('\n  }\n', start) + 4);
  const root = new El('root');
  const document = { createElement: (t: string) => new El(t), addEventListener() {}, removeEventListener() {} };
  const open = new Function('root', 'document', 'agoSuffix', 'requestSessionMerge', `${fn}; return openShipSheet;`)(root, document, () => '', async () => ({})) as (w: object) => Promise<string[] | null>;
  const result = open({ production: 'main', integration: 'development', waiting });
  const els = root.all();
  const find = (text: string) => els.find((e) => e.textContent === text)!;
  return { result, boxes: els.filter((e) => e.tag === 'input'), find };
}
const row = (branch: string, origin: string) => ({ branch, origin, subject: branch });

test('Tick all makes Ship send both branches; one ticked sends only that one', async () => {
  const a = await openSheet([row('a', 'current'), row('b', 'other')]);
  assert.deepEqual(a.boxes.map((b) => b.checked), [true, false], 'only this session is pre-ticked');
  a.find('Tick all').onclick!();
  assert.deepEqual(a.boxes.map((b) => b.checked), [true, true]);
  a.find('Ship 2 branches').onclick!();
  assert.deepEqual(await a.result, ['a', 'b']);

  const b = await openSheet([row('a', 'current'), row('b', 'other')]);
  b.find('Ship 1 branch').onclick!();
  assert.deepEqual(await b.result, ['a']);

  const c = await openSheet([row('a', 'other'), row('b', 'other')]);
  c.boxes[1]!.tick();
  c.find('Ship 1 branch').onclick!();
  assert.deepEqual(await c.result, ['b']);
});
