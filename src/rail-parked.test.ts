/**
 * Park / unpark (owner, 2026-11-02): the Parked rail section and the hover
 * button on each row. The real renderSessions is lifted out of web/app.js and
 * RUN against a minimal fake DOM, like rail-copilot.test.ts.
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

class FakeEl {
  tag: string;
  children: FakeEl[] = [];
  className = '';
  textContent = '';
  title = '';
  hidden = false;
  disabled = false;
  checked = false;
  type = '';
  value = '';
  maxLength = 0;
  placeholder = '';
  innerHTML = '';
  dataset: Record<string, string> = {};
  attrs: Record<string, string> = {};
  isConnected = true;
  onclick: unknown = null;
  classList = {
    add: (c: string) => {
      this.className = `${this.className} ${c}`.trim();
    },
    remove: () => {},
    toggle: (c: string, on: boolean) => {
      const parts = this.className.split(' ').filter((p) => p !== '' && p !== c);
      this.className = (on ? [...parts, c] : parts).join(' ');
    },
  };
  constructor(tag: string) {
    this.tag = tag;
  }
  append(...xs: FakeEl[]) {
    this.children.push(...xs);
  }
  contains(x: unknown) {
    return this.children.includes(x as FakeEl);
  }
  replaceChildren(...xs: FakeEl[]) {
    this.children = [...xs];
  }
  setAttribute(k: string, v: string) {
    this.attrs[k] = v;
  }
}

type Row = { id: string; title: string; at: string };

const SELECTORS = [
  '[data-sessions]',
  '[data-parked-segment]',
  '[data-parked-sessions]',
  '[data-act="parked-toggle"]',
  '[data-parked-count]',
];

async function rail(sessions: Row[], stored: Record<string, string> = {}, extra: { state?: object; env?: object } = {}) {
  const src = await readFile(APP, 'utf8');
  const els = new Map(SELECTORS.map((s) => [s, new FakeEl('div')]));
  const sent: [string, boolean][] = [];
  const env = {
    document: { createElement: (t: string) => new FakeEl(t) },
    $: (sel: string) => els.get(sel) ?? new FakeEl('div'),
    localStorage: {
      getItem: (k: string) => stored[k] ?? null,
      setItem: (k: string, v: string) => {
        stored[k] = v;
      },
    },
    key: (name: string) => `fo:test:${name}`,
    state: {
      sessions,
      status: {},
      sessionId: null,
      running: new Set<string>(),
      selected: new Set<string>(),
      parked: new Set<string>(JSON.parse(stored['fo:test:parked'] ?? '[]')),
      parkedOpen: stored['fo:test:parked-open'] === '1',
      selectMode: false,
      lastPickIndex: null,
      filterWord: '',
      filterRepo: '',
      place: '',
      worker: new Map<string, unknown>(),
      copilotOpen: false,
      ...extra.state,
    },
    renderBatch: () => {},
    renderRepoFilter: () => {},
    openSession: () => {},
    newSession: () => {},
    turn: () => {},
    host: {},
    SESSION_ROWS: 40,
    resumeSession: () => {},
    saveParked: (id: string, on: boolean) => sent.push([id, on]),
    ...extra.env,
  };
  const body =
    `${lift(src, 'shortCount')}\n${lift(src, 'filterSessions')}\n${lift(src, 'stateIcon')}\n${lift(src, 'renderSessions')}\n` +
    'renderSessions(); return renderSessions;';
  // eslint-disable-next-line no-new-func -- the point is to RUN the shipped code
  const run = new Function(...Object.keys(env), body) as (...a: unknown[]) => () => void;
  run(...Object.values(env));
  const get = (sel: string): FakeEl => els.get(sel) as FakeEl;
  return { get, stored, sent };
}

const rows = (box: FakeEl) => box.children.filter((c) => c.className.split(' ').includes('fo-row'));
const nameOf = (r: FakeEl) =>
  r.children.find((c) => c.className === 'fo-row-open')?.children[0]?.children.find((c) => c.tag === 'span' && !c.className.startsWith('fo-row-'))?.textContent;
const names = (box: FakeEl) => rows(box).map(nameOf);
const press = (box: FakeEl, name: string) => {
  const btn = rows(box).find((r) => nameOf(r) === name)?.children.find((c) => c.className === 'fo-row-park');
  assert.ok(btn, `no park button on ${name}`);
  (btn.onclick as (e: unknown) => void)({ stopPropagation() {} });
};

const at = (h: number) => `2026-10-12T${String(h).padStart(2, '0')}:00:00.000Z`;
const S: Row[] = [
  { id: 'aaaaaaaa-1', title: 'one', at: at(9) },
  { id: 'bbbbbbbb-2', title: 'two', at: at(8) },
];

test('the Parked section sits above Shared in the page and stays shown while empty, like Playbooks', async () => {
  const src = await readFile(APP, 'utf8');
  assert.ok(src.indexOf('data-parked-segment') < src.indexOf('data-shared-segment'));
  const { get } = await rail(S, { 'fo:test:parked-open': '1' });
  assert.equal(get('[data-parked-segment]').hidden, false, 'shown with nothing parked (owner, 2026-12-05)');
  assert.equal(get('[data-parked-count]').textContent, '0');
  assert.match(get('[data-parked-sessions]').children.find((c) => c.className === 'fo-hint')?.textContent ?? '', /Nothing parked/);
});

test('park moves a session into Parked with a count; unpark brings it back', async () => {
  const { get, stored, sent } = await rail(S);
  press(get('[data-sessions]'), 'one');
  assert.deepEqual(sent, [['aaaaaaaa-1', true]], 'the daemon is told this row only');
  assert.deepEqual(names(get('[data-sessions]')), ['two']);
  assert.equal(get('[data-parked-segment]').hidden, false);
  assert.equal(get('[data-parked-count]').textContent, '1');
  assert.equal(get('[data-parked-sessions]').hidden, true, 'closed until opened');
  assert.equal(stored['fo:test:parked'], JSON.stringify(['aaaaaaaa-1']));

  (get('[data-act="parked-toggle"]').onclick as () => void)();
  assert.deepEqual(names(get('[data-parked-sessions]')), ['one']);

  press(get('[data-parked-sessions]'), 'one');
  assert.deepEqual(names(get('[data-sessions]')), ['one', 'two']);
  assert.equal(get('[data-parked-segment]').hidden, false, 'empty again, and still shown');
  assert.equal(get('[data-parked-count]').textContent, '0');
  assert.equal(stored['fo:test:parked'], '[]');
  assert.deepEqual(sent.at(-1), ['aaaaaaaa-1', false]);
});

test('a parked session stays parked after a reload (localStorage)', async () => {
  const { get } = await rail(S, { 'fo:test:parked': JSON.stringify(['bbbbbbbb-2']), 'fo:test:parked-open': '1' });
  assert.deepEqual(names(get('[data-sessions]')), ['one']);
  assert.deepEqual(names(get('[data-parked-sessions]')), ['two']);
});

test('every row, parked or not, has the # button right before Park, with the same shape', async () => {
  const { get } = await rail(S);
  press(get('[data-sessions]'), 'one');
  (get('[data-act="parked-toggle"]').onclick as () => void)();
  for (const box of [get('[data-sessions]'), get('[data-parked-sessions]')]) {
    for (const r of rows(box)) {
      const i = r.children.findIndex((c) => c.className === 'fo-row-park');
      assert.equal(r.children[i - 1]?.className, 'fo-row-tagbtn', `# beside Park on ${nameOf(r)}`);
      assert.equal(r.children[i - 1]?.hidden ?? false, false);
    }
  }
  const css = await readFile(APP.replace(/app\.js$/, 'app.css'), 'utf8');
  assert.match(css, /\.fo-row-del, \.fo-row-ren, \.fo-row-park, \.fo-row-tagbtn \{/g, 'shared icon-button style');
  assert.doesNotMatch(css, /\.fo-row-tagbtn \{\s*position:absolute/);
});

/** The real applyRailFromDaemon, run against a stub daemon: what this browser kept before is carried over, merged. */
async function sync(answer: Record<string, unknown>, stored: Record<string, string>, filterWord = '') {
  const src = await readFile(APP, 'utf8');
  const calls: [string, unknown][] = [];
  const state = { parked: new Set<string>(JSON.parse(stored['fo:test:parked'] ?? '[]')), filterWord, filterRepo: '' };
  const painted: boolean[] = [];
  const env = {
    state,
    key: (name: string) => `fo:test:${name}`,
    localStorage: { getItem: (k: string) => stored[k] ?? null, setItem: (k: string, v: string) => { stored[k] = v; } },
    host: {
      api: async (path: string, init: { body: string }) => {
        const body = JSON.parse(init.body) as { sessions: string[] };
        calls.push([path, body]);
        return path === '/api/me/parked' ? { parked: [...(answer['parked'] as string[]), ...body.sessions] } : {};
      },
    },
    $: () => null,
    document: { activeElement: null },
    paintShowDone: (v: boolean) => painted.push(v),
    railWordTimer: 0,
  };
  // eslint-disable-next-line no-new-func -- the point is to RUN the shipped code
  const run = new Function(...Object.keys(env), `async ${lift(src, 'applyRailFromDaemon')}\nreturn applyRailFromDaemon(arguments[${Object.keys(env).length}]);`);
  await run(...Object.values(env), answer);
  return { state, calls, painted, stored };
}

test('the first read carries this browser\'s parked sessions and list setup to the daemon, merged, never replaced', async () => {
  const stored: Record<string, string> = { 'fo:test:parked': JSON.stringify(['old-1', 'both']), 'fo:test:show-done': '1' };
  const r = await sync({ parked: ['both', 'phone-1'], rail: null }, stored, 'topaz');
  assert.deepEqual([...r.state.parked].sort(), ['both', 'old-1', 'phone-1'], 'nothing set aside comes back into the list');
  assert.deepEqual(r.calls[0], ['/api/me/parked', { sessions: ['old-1'], parked: true }], 'only what the daemon lacks');
  assert.deepEqual(r.calls[1], ['/api/me/rail', { showDone: true, repo: '', word: 'topaz' }], 'the rail setup seeded from this device');
  assert.equal(stored['fo:test:parked-moved'], '1');

  // Once moved, the daemon is the truth: a row unparked on another device stays unparked here.
  const again = await sync({ parked: ['phone-1'], rail: { showDone: false, repo: 'C:/x', word: 'w' } }, stored);
  assert.deepEqual([...again.state.parked], ['phone-1']);
  assert.equal(again.calls.length, 0);
  assert.equal(stored['fo:test:show-done'], '0');
  assert.deepEqual(again.painted, [false]);
  assert.equal(again.state.filterWord, 'w');
  assert.equal(again.state.filterRepo, 'C:/x');
});

test('on a touch screen the hidden row buttons take no tap until they are shown (the first tap opens the row)', async () => {
  const css = await readFile(APP.replace(/app\.js$/, 'app.css'), 'utf8');
  const block = css.slice(css.search(/@media \(hover: none\) \{\r?\n  \.fo-row-del/)).replace(/\r/g, '');
  assert.match(block, /^@media \(hover: none\) \{\n  \.fo-row-del, \.fo-row-ren, \.fo-row-park, \.fo-row-tagbtn \{ visibility: hidden; \}/);
  assert.match(block.slice(0, 700), /visibility: visible;\n\s+transition: [^;]*visibility 0s linear \.25s;/, 'shown a moment after the tap, never during it');
});

test('only a filed session has the folder box beside its colour, and a press picks that folder', async () => {
  const picked: string[] = [];
  const { get } = await rail(S, {}, {
    state: { personal: { folders: [{ id: 'house', name: 'Kuća' }], folderBySession: {} } },
    env: {
      folderFor: (s: Row) => (s.id === S[0]!.id ? 'house' : ''),
      selectFolder: (id: string) => picked.push(id),
      tr: (en: string) => en,
    },
  });
  const boxes = rows(get('[data-sessions]')).map((r) => {
    const line = r.children.find((c) => c.className === 'fo-row-open')!.children[0]!;
    return line.children[line.children.findIndex((c) => c.className === 'fo-row-color') + 1]!;
  });
  assert.equal(boxes[0]!.className, 'fo-row-infolder');
  assert.equal(boxes[0]!.title, 'In folder: Kuća');
  assert.notEqual(boxes[1]!.className, 'fo-row-infolder');
  (boxes[0]!.onclick as (e: unknown) => void)({ preventDefault() {}, stopPropagation() {} });
  assert.deepEqual(picked, ['house']);
});
