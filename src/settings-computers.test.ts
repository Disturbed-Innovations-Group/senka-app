import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const src = readFileSync(new URL('../web/settings-ui.js', import.meta.url), 'utf8');
const start = src.indexOf('function computersSection(host)');
const end = src.indexOf('\n  return box;\n}', start) + '\n  return box;\n}'.length;
// A tiny DOM records the rendered controls and lets their real handlers run.
class Element {
  children: any[] = [];
  [key: string]: any;
  style = {};
  value = '';
  constructor(tag: string, className = '', textContent = '') {
    this.tag = tag; this.className = className; this.textContent = textContent;
  }
  append(...items: any[]) { this.children.push(...items); }
  replaceChildren(...items: any[]) { this.children = items; }
  setAttribute(key: string, value: string) { this[key] = value; }
  reportValidity() { return true; }
  addEventListener(type: string, fn: () => Promise<void>) { this[type] = fn; }
  focus() {}
  get selectedOptions() { return this.children.filter(c => c.value === this.value); }
}
const el = (tag: string, cls?: string, text?: string) => new Element(tag, cls, text);
// The computers are folds of the shared accordion (owner, 2026-11-26), so its helper comes along.
const foldAt = src.indexOf('function accordionFold(');
const fold = src.slice(foldAt, src.indexOf('\n}\n', foldAt) + 2);
const build = new Function('el', `${fold}\n${src.slice(start, end)}; return computersSection;`)(el);
const all = (e: Element): Element[] => [e, ...e.children.filter(c => c instanceof Element).flatMap(all)];

test('Memory keeps both delayed save errors across three projects in either order', async () => {
  const from = src.indexOf('function memorySection(');
  const memory = new Function('el', src.slice(from, src.indexOf('\n}', from) + 2) + '; return memorySection;')(el);
  for (const order of [[0, 1], [1, 0]]) {
    const reject: ((err: Error) => void)[] = [];
    const entry = { id: 'note', name: 'Note', description: '', body: '', editable: true };
    const box = memory({ api: async (url: string, init?: unknown) => {
      if (init) return new Promise((_, fail) => reject.push(fail));
      if (url.includes('/note?')) return { entry };
      if (url.includes('scope=')) return { entries: [entry] };
      return { scopes: ['Alpha', 'Beta', 'Gamma'].map(id => ({ id, label: id })), preferred: 'Alpha' };
    } });
    await box['fo-show-memory']();
    const project = all(box).find(e => e.tag === 'select')!;
    const tick = () => new Promise<void>(resolve => setImmediate(resolve));
    for (const next of ['Beta', 'Gamma']) {
      all(box).find(e => e.className === 'fo-memory-entry')!.onclick();
      await tick();
      all(box).find(e => e.textContent === 'Save')!.onclick();
      project.value = next;
      project.onchange();
      await tick();
    }
    for (const i of order) {
      reject[i]!(new Error('reason ' + i));
      await tick();
    }
    const alert = all(box).find(e => e.role === 'alert')!;
    assert.deepEqual(alert.children.map(c => c.textContent).sort(), [
      'The change to “Note” in Alpha could not be saved. reason 0',
      'The change to “Note” in Beta could not be saved. reason 1',
    ]);
  }
});

test('server concurrency and Linux memory render and save through the existing API', async () => {
  const payloads: any[] = [];
  let rejectSave = false;
  const data = {
    ok: true,
    self: { name: 'Here', holders: [], waiting: [], node: '24' },
    computers: [{ id: 'server', name: 'Server', kind: 'server', maxChecks: 3, maxChecksLimit: 8, enabled: true }],
    linuxBox: { installed: false, totalGb: 24, reserveGb: 8, offeredGb: 16, memoryGb: null, pending: true, note: 'Restart later' },
  };
  const box = build({ api: async (_path: string, init?: { body: string }) => {
    if (init) payloads.push(JSON.parse(init.body));
    if (init && rejectSave) return { ok: false, error: 'Memory exceeds the offered limit' };
    return data;
  } });
  await new Promise(resolve => setImmediate(resolve));
  let nodes = all(box);
  const checks = nodes.find(e => e.tag === 'input' && e.max === '8')!;
  assert.equal(checks.min, '1');
  assert.equal(checks.value, '3');
  checks.value = '4';
  const saves = nodes.filter(e => e.tag === 'button' && e.textContent === 'Save');
  await saves[1]!.onclick();
  assert.equal(payloads[0].action, 'worker');
  assert.equal(payloads[0].maxChecks, 4);
  nodes = all(box);
  const memory = nodes.find(e => e.placeholder === 'not set')!;
  assert.equal(memory.min, '2');
  assert.equal(memory.max, '16');
  assert.equal(memory.value, '');
  assert.ok(nodes.some(e => e.textContent.includes('Windows needs a reserve of 8 GB')));
  memory.value = '12';
  nodes.filter(e => e.tag === 'button' && e.textContent === 'Save')[2]!.onclick();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(payloads[1], { action: 'linuxBox', memoryGb: 12 });
  assert.ok(nodes.some(e => e.textContent.includes('wsl --shutdown')));
  assert.ok(nodes.some(e => e.textContent.includes('install-linux-box.ps1')));
  rejectSave = true;
  all(box).filter(e => e.tag === 'button' && e.textContent === 'Save')[2]!.onclick();
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(all(box).some(e => e.textContent === 'Not saved: Memory exceeds the offered limit' && e.className.includes('fo-err')));
});
