/**
 * The Ship it window: runs the shipped openShipFrame and openShipSheet against a
 * tiny fake DOM and checks what is on screen while it waits, what More adds, and
 * what Ship resolves with -- the branches that get promoted.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

class El {
  children: El[] = [];
  parent: El | null = null;
  listeners: Record<string, (() => void)[]> = {};
  onclick: (() => unknown) | null = null;
  dataset: Record<string, string> = {};
  className = '';
  textContent = '';
  type = '';
  value = '';
  checked = false;
  disabled = false;
  hidden = false;
  tag: string;
  constructor(tag: string) { this.tag = tag; }
  append(...k: El[]) { for (const c of k) { c.parent = this; this.children.push(c); } }
  replaceChildren(...k: El[]) { this.children = []; this.append(...k); }
  setAttribute() {}
  addEventListener(t: string, f: () => void) { (this.listeners[t] ??= []).push(f); }
  focus() {}
  remove() { if (this.parent) this.parent.children = this.parent.children.filter((c) => c !== this); }
  querySelector() { return null; }
  all(): El[] { return [this, ...this.children.flatMap((c) => c.all())]; }
  tick() { this.checked = !this.checked; this.listeners.change?.forEach((f) => f()); }
}

interface Sheet { closed: boolean; go: El; more: El; close(): void }

async function openSheet(waiting: object[], more?: { others: number; load: () => Promise<object> }) {
  const src = (await readFile(join(process.cwd(), 'web', 'app.js'), 'utf8')).replace(/\r\n/g, '\n');
  const lift = (sig: string) => {
    const start = src.indexOf(`  function ${sig}`);
    assert.notEqual(start, -1, `${sig} is in web/app.js`);
    return src.slice(start, src.indexOf('\n  }\n', start) + 4);
  };
  const root = new El('root');
  const document = { createElement: (t: string) => new El(t), addEventListener() {}, removeEventListener() {} };
  const { frame, open } = new Function('root', 'document', 'agoSuffix', 'requestSessionMerge',
    `${lift('openShipFrame(')}\n${lift('shipMergeWaiting(')}\n${lift('openShipSheet(')}\nreturn { frame: openShipFrame, open: openShipSheet };`,
  )(root, document, () => '', async () => ({})) as {
    frame: () => Sheet; open: (w: object, more: (() => Promise<object>) | null, sheet: Sheet) => Promise<string[] | null>;
  };
  const sheet = frame();
  const loading = { text: sheet.go.textContent, disabled: sheet.go.disabled, busy: sheet.go.dataset['busy'] };
  const result = open({ production: 'main', integration: 'development', waiting, ...(more ? { others: more.others } : {}) }, more?.load ?? null, sheet);
  return {
    sheet, loading, result, root,
    boxes: () => root.all().filter((e) => e.tag === 'input'),
    find: (text: string) => root.all().find((e) => e.textContent === text)!,
  };
}
const row = (branch: string, origin: string, carries: string[] = []) => ({ branch, origin, subject: branch, carries });

test('Tick all makes Ship send both branches; one ticked sends only that one', async () => {
  const a = await openSheet([row('a', 'current'), row('b', 'other')]);
  assert.deepEqual(a.boxes().map((b) => b.checked), [true, false], 'only this session is pre-ticked');
  a.find('Tick all').onclick!();
  assert.deepEqual(a.boxes().map((b) => b.checked), [true, true]);
  a.find('Ship 2 branches').onclick!();
  assert.deepEqual(await a.result, ['a', 'b']);

  const b = await openSheet([row('a', 'current'), row('b', 'other')]);
  b.sheet.go.onclick!();
  assert.deepEqual(await b.result, ['a']);

  const c = await openSheet([row('a', 'other'), row('b', 'other')]);
  assert.equal(c.sheet.go.disabled, true, 'nothing of this session: nothing is ticked for the owner');
  c.boxes()[1]!.tick();
  c.sheet.go.onclick!();
  assert.deepEqual(await c.result, ['b']);
});

test('the window says Loading before the answer, offers this session only, and More brings the rest unticked', async () => {
  let answer: (w: object) => void = () => {};
  const a = await openSheet([row('mine', 'current')], { others: 2, load: () => new Promise((r) => { answer = r; }) });
  assert.deepEqual(a.loading, { text: 'Loading…', disabled: true, busy: 'yes' });
  assert.deepEqual(a.boxes().map((b) => b.value), ['mine']);
  assert.equal(a.sheet.go.textContent, 'Ship it');
  assert.equal(a.sheet.more.textContent, 'More (2)');

  const loading = a.sheet.more.onclick!() as Promise<void>;
  assert.equal(a.sheet.more.textContent, 'Loading…');
  assert.equal(a.sheet.more.disabled, true);
  assert.equal(a.sheet.go.disabled, false, 'this session can still be shipped meanwhile');
  // The daemon's order is kept for what is sent, whatever is drawn first.
  answer({ production: 'main', integration: 'development', waiting: [row('x', 'other'), row('mine', 'current'), row('y', 'other')] });
  await loading;
  assert.deepEqual(a.boxes().map((b) => [b.value, b.checked]), [['mine', true], ['x', false], ['y', false]]);
  assert.equal(a.sheet.more.hidden, true);
  a.boxes()[1]!.tick();
  a.sheet.go.onclick!();
  assert.deepEqual(await a.result, ['x', 'mine']);
  assert.equal(a.sheet.go.textContent, 'Shipping…', 'the press is seen at once');
  assert.equal(a.sheet.closed, false, 'and the window stays until the daemon answered');
});

test('More that fails can be pressed again; closing ships nothing; what goes along is shown and locked', async () => {
  const a = await openSheet([row('mine', 'current', ['base']), row('base', 'other')], { others: 0, load: async () => { throw new Error('down'); } });
  assert.deepEqual(a.boxes().map((b) => [b.value, b.checked, b.disabled]), [['mine', true, false], ['base', true, true]]);
  assert.equal(a.sheet.go.textContent, 'Ship 2 branches');
  await a.sheet.more.onclick!();
  assert.equal(a.sheet.more.textContent, 'Try again');
  assert.equal(a.sheet.more.disabled, false);
  assert.ok(a.find('The other branches could not be read: down'));
  a.sheet.close();
  assert.equal(await a.result, null);
  assert.equal(a.root.children.length, 0);
});
