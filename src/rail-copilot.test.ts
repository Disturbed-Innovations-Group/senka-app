/**
 * The app's Copilot sessions get a folded section of their own under the
 * session list (owner's ask 2026-10-12).
 *
 * Why: a Copilot session works in <state>/copilot-work, inside Senka's own
 * checkout, so the rail filed it under Senka among forty other rows -- and
 * the owner usually ticks it done, which hides it. Measured on the live
 * daemon that day: both Copilot sessions were in /api/status, both `done`.
 *
 * Like rail-row-crash.test.ts, the real functions are lifted out of
 * web/app.js by name and RUN against a minimal fake DOM.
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

type Row = { id: string; title: string; at: string; done?: boolean; copilot?: boolean; copilotPlace?: { event: string | null; folder: string | null; generator: string | null; shared?: boolean } };

const SELECTORS = ['[data-sessions]', '[data-copilot-segment]', '[data-copilot-sessions]', '[data-act="copilot-toggle"]', '[data-copilot-label]', '[data-copilot-count]'];

async function rail(sessions: Row[], stored: Record<string, string> = {}, status: Record<string, unknown> = {}, workspaceMode = 'coding') {
  const src = await readFile(APP, 'utf8');
  const els = new Map(SELECTORS.map((s) => [s, new FakeEl('div')]));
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
      workspaceMode,
      sessions,
      status,
      sessionId: null,
      running: new Set<string>(),
      selected: new Set<string>(),
      parked: new Set<string>(),
      selectMode: false,
      lastPickIndex: null,
      filterWord: '',
      filterRepo: '',
      place: '',
      worker: new Map<string, unknown>(),
      copilotOpen: stored['fo:test:copilot-open'] === '1',
    },
    renderBatch: () => {},
    renderRepoFilter: () => {},
    openSession: () => {},
    newSession: () => {},
    turn: () => {},
    host: {},
    settings: null,
    SESSION_ROWS: 40,
    resumeSession: () => {},
    refreshStatus: async () => {},
  };
  const body =
    `${lift(src, 'shortCount')}\n${lift(src, 'filterSessions')}\n${lift(src, 'stateIcon')}\n${lift(src, 'groupCopilotSessions')}\n` +
    `${lift(src, 'copilotTabOf')}\n${lift(src, 'renderWorkingCopilot')}\n${lift(src, 'renderAppCopilot')}\n${lift(src, 'copilotNewForm')}\n${lift(src, 'appConnectHint')}\n${lift(src, 'renderSessions')}\n` +
    'renderSessions(); return renderSessions;';
  // eslint-disable-next-line no-new-func -- the point is to RUN the shipped code
  const run = new Function(...Object.keys(env), body) as (...a: unknown[]) => () => void;
  const render = run(...Object.values(env));
  const get = (sel: string): FakeEl => els.get(sel) as FakeEl;
  return { get, render, stored, state: env.state };
}

const names = (box: FakeEl) =>
  box.children
    .filter((c) => c.className.split(' ').includes('fo-row'))
    .map((r) => {
      const open = r.children.find((c) => c.className === 'fo-row-open');
      const line1 = open?.children.find((c) => c.className === 'fo-row-line1');
      return line1?.children.find((c) => c.tag === 'span' && !c.className.startsWith('fo-row-'))?.textContent;
    });

/** A fold head's text: caret, name and count are spans of their own. */
/** The caret is a drawing named by data-i; read here as the arrow it shows. */
const CARET: Record<string, string> = { 'chevron-right': '▸', 'chevron-down': '▾' };
const txt = (c: FakeEl): string => (c.children.length > 0 ? c.children.map(txt).join(' ') : c.textContent || (CARET[c.dataset['i'] ?? ''] ?? ''));
/** Event › Folder, the line under each Copilot row's name. */
const places = (box: FakeEl) => box.children
  .filter((c) => c.className.split(' ').includes('fo-row'))
  .map((r) => r.children.find((c) => c.className === 'fo-row-open')?.children.find((c) => c.className === 'fo-row-worker')?.textContent);

const at = (h: number) => `2026-10-12T${String(h).padStart(2, '0')}:00:00.000Z`;
const SESSIONS: Row[] = [
  { id: 'aaaaaaaa-1', title: 'senka work', at: at(9) },
  { id: 'bbbbbbbb-2', title: 'Unbranded / Unbranded 26', at: at(8), done: true, copilot: true },
  { id: 'cccccccc-3', title: 'Nike / Hero', at: at(7), copilot: true },
];

test('a Copilot session is never in the main list; the section is shown, closed, with its count', async () => {
  const { get } = await rail(SESSIONS, {}, { copilotProduct: 'Stvorio' });
  assert.deepEqual(names(get('[data-sessions]')), ['senka work'], 'the main list holds only the others');
  assert.equal(get('[data-copilot-segment]').hidden, false, 'the section is there');
  assert.equal(get('[data-copilot-sessions]').hidden, true, 'closed by default');
  assert.deepEqual(names(get('[data-copilot-sessions]')), [], 'nothing drawn while closed');
  assert.equal(get('[data-copilot-label]').textContent, 'Stvorio Copilot');
  assert.equal(get('[data-copilot-count]').textContent, '2');
  assert.equal(get('[data-act="copilot-toggle"]').attrs['aria-expanded'], 'false');
});

test('a click opens it, draws every Copilot session (done ones too) and remembers it; a second click closes it', async () => {
  const { get, stored } = await rail(SESSIONS, {}, { copilotProduct: 'Stvorio' });
  (get('[data-act="copilot-toggle"]').onclick as () => void)();
  assert.equal(stored['fo:test:copilot-open'], '1', 'remembered');
  assert.equal(get('[data-copilot-sessions]').hidden, false);
  assert.deepEqual(names(get('[data-copilot-sessions]')), ['Unbranded / Unbranded 26', 'Nike / Hero']);
  assert.deepEqual(names(get('[data-sessions]')), ['senka work'], 'the main list is unchanged');
  assert.equal(get('[data-act="copilot-toggle"]').attrs['aria-expanded'], 'true');

  (get('[data-act="copilot-toggle"]').onclick as () => void)();
  assert.equal(stored['fo:test:copilot-open'], '0');
  assert.equal(get('[data-copilot-sessions]').hidden, true);
});

test('opened in an earlier visit, it opens again', async () => {
  const { get } = await rail(SESSIONS, { 'fo:test:copilot-open': '1' }, { copilotProduct: 'Stvorio' });
  assert.equal(get('[data-copilot-sessions]').hidden, false);
  assert.equal(names(get('[data-copilot-sessions]')).length, 2);
});

test('no bridge and no Copilot session: the section stays out of the rail', async () => {
  const { get } = await rail([{ id: 'aaaaaaaa-1', title: 'senka work', at: at(9) }]);
  assert.equal(get('[data-copilot-segment]').hidden, true);
  assert.deepEqual(names(get('[data-sessions]')), ['senka work']);
});

test('the app named but its key not set: the section shows, and opened it offers the key first', async () => {
  const setup = { keyName: 'APP_MCP_KEY', mcpServer: 'app', keySource: null, bridge: false };
  const { get } = await rail([{ id: 'aaaaaaaa-1', title: 'senka work', at: at(9) }], { 'fo:test:copilot-open': '1' }, { copilotProduct: 'Stvorio', copilotSetup: setup });
  assert.equal(get('[data-copilot-segment]').hidden, false, 'shown before any key (owner, 2026-12-05)');
  assert.equal(get('[data-copilot-label]').textContent, 'Stvorio Copilot');
  const hint = get('[data-copilot-sessions]').children.find((c) => c.className === 'fo-app-connect');
  assert.ok(hint, 'the way to connect is drawn');
  assert.match(hint!.children[0]!.textContent, /Connect Stvorio/);
});

test('only Copilot sessions: the main list says it has none, the section still shows them', async () => {
  const { get } = await rail(SESSIONS.filter((s) => s.copilot === true), { 'fo:test:copilot-open': '1' });
  assert.equal(get('[data-sessions]').children[0]?.textContent, 'No sessions yet.');
  assert.equal(get('[data-copilot-segment]').hidden, false);
  assert.equal(get('[data-copilot-label]').textContent, 'Copilot', 'no product named without a bridge');
  assert.equal(names(get('[data-copilot-sessions]')).length, 2);
});

test("the link card's green tick needs the link AND the person whose sign-in left it; else the one Connect button (owner, 2026-12-29)", async () => {
  const src = await readFile(APP, 'utf8');
  const draw = (status: Record<string, unknown>) => {
    const list = new FakeEl('div');
    const env = {
      document: { createElement: (t: string) => new FakeEl(t) },
      $: (sel: string) => (sel === '[data-link-list]' ? list : new FakeEl('div')),
      settings: { connectForm: () => new FakeEl('form'), connectedMark: () => Object.assign(new FakeEl('div'), { textContent: 'TICK' }) },
      host: {}, refreshStatus: () => {}, restartBtn: null, openSettingsPanel: () => {},
    };
    new Function(...Object.keys(env), 's', `${lift(src, 'sysRow')}\n${lift(src, 'renderLink')}\nrenderLink(s);`)(...Object.values(env), status);
    return list.children.map((c) => c.textContent || c.children.map((v) => v.textContent).filter(Boolean).join(' '));
  };
  const app = { id: 'app', label: 'Stvorio' };
  const at = (keySource: string | null, mine: boolean, link?: string, chat?: string) =>
    draw({ copilotProduct: 'Stvorio', copilotSetup: { keySource, mine, chat, bridge: link !== undefined, signInApp: app }, ...(link === undefined ? {} : { copilotLink: { state: link, why: '' } }) });
  assert.deepEqual(at('store', true, 'up'), ['TICK'], 'no chat configured');
  assert.deepEqual(at('store', true, 'up', 'checking'), ['Stvorio']);
  assert.deepEqual(at('store', true, 'up', 'reopen'), ['Stvorio Quit and reopen Senka']);
  assert.deepEqual(at('store', true, 'up', 'timeout'), ['Stvorio Chat timed out. Retrying…']);
  assert.deepEqual(at('store', true, 'up', 'ready'), ['TICK']);
  assert.deepEqual(at('store', true, 'up', 'reconnect'), ['Reconnect Stvorio']);
  assert.notDeepEqual(at('store', false, 'up', 'ready'), ['TICK']);
  assert.deepEqual(at('store', false, 'up'), ['Connect Stvorio'], 'a working key nobody signed in for');
  assert.deepEqual(at(null, false), ['Connect Stvorio'], 'signed out');
  assert.notDeepEqual(at('store', true, 'down'), ['TICK'], 'signed in, the app does not answer');
});

async function group(rows: Row[]) {
  const src = await readFile(APP, 'utf8');
  return new Function(`${lift(src, 'groupCopilotSessions')}; return groupCopilotSessions;`)()(rows);
}
const placed = (id: string, event: string | null, folder: string | null, generator: string | null = null, shared = false): Row =>
  ({ id, title: id, at: at(8), copilot: true, copilotPlace: { event, folder, generator, shared } });

test('groups events and folders in first appearance order, retaining row order', async () => {
  const rows = [placed('a', 'B', 'Y'), placed('b', 'A', 'X'), placed('c', 'B', 'Z'), placed('d', 'B', 'Y'), placed('e', null, 'X')];
  assert.deepEqual(await group(rows), [
    { event: 'B', folders: [{ folder: 'Y', rows: [{ row: rows[0], badge: '' }, { row: rows[3], badge: '' }] }, { folder: 'Z', rows: [{ row: rows[2], badge: '' }] }] },
    { event: 'A', folders: [{ folder: 'X', rows: [{ row: rows[1], badge: '' }] }] },
    { event: null, folders: [{ folder: 'X', rows: [{ row: rows[4], badge: '' }] }] },
  ]);
});

test('generator badges include 3D and Shared overrides the generator', async () => {
  const rows = ['image', 'video', 'model', 'storyboard', 'audio', null].map((g, i) => placed(String(i), 'E', 'F', g));
  rows.push(placed('shared', 'E', 'F', 'video', true));
  const groups = await group(rows);
  assert.deepEqual(groups[0].folders[0].rows.map((r: { badge: string }) => r.badge), ['Image', 'Video', '3D', 'Storyboard', 'Audio', '', 'Shared']);
});

test('legacy titles split only at the first separator and are shared', async () => {
  const rows = [{ ...SESSIONS[1]!, title: 'Event / Folder / Child' }, { ...SESSIONS[2]!, title: 'Loose' }];
  assert.deepEqual(await group(rows), [
    { event: 'Event', folders: [{ folder: 'Folder / Child', rows: [{ row: rows[0], badge: 'Shared' }] }] },
    { event: null, folders: [{ folder: 'Loose', rows: [{ row: rows[1], badge: 'Shared' }] }] },
  ]);
});

test('event and folder buttons remember folds across renders and visits', async () => {
  const rows = [placed('a', null, 'Loose', 'model'), placed('b', 'Event', 'Folder', 'video')];
  const { get, stored } = await rail(rows, { 'fo:test:copilot-open': '1' });
  const box = () => get('[data-copilot-sessions]');
  const header = (label: string) => box().children.find((c) => c.tag === 'button' && c.textContent === label)!;
  assert.equal(header('No event').attrs['aria-expanded'], 'true');
  const firstRow = box().children.find((c) => c.className.includes('fo-row'))!;
  assert.equal(firstRow.children.find((c) => c.className === 'fo-row-open')?.children[0]?.children.find((c) => c.className === 'fo-row-generator')?.textContent, '3D');
  (header('Folder').onclick as () => void)();
  assert.equal(header('Folder').attrs['aria-expanded'], 'false');
  assert.deepEqual(names(box()), ['a']);
  assert.deepEqual(JSON.parse(stored['fo:test:copilot-group-closed']!), ['f:Event/Folder']);
  (header('Event').onclick as () => void)();
  assert.equal(header('Event').attrs['aria-expanded'], 'false');
  assert.deepEqual(JSON.parse(stored['fo:test:copilot-group-closed']!), ['f:Event/Folder', 'e:Event']);
  const revisit = await rail(rows, stored);
  assert.deepEqual(names(revisit.get('[data-copilot-sessions]')), ['a']);
  (header('Event').onclick as () => void)();
  (header('Folder').onclick as () => void)();
  assert.deepEqual(names(box()), ['a', 'b']);
});

test('the cap is forty total across groups; malformed fold storage is harmless', async () => {
  const rows = Array.from({ length: 45 }, (_, i) => placed(String(i), `Event ${i % 3}`, `Folder ${i}`));
  for (const saved of ['bad json', '{}', 'null', '[12]']) {
    const { get } = await rail(rows, { 'fo:test:copilot-open': '1', 'fo:test:copilot-group-closed': saved });
    const drawn = names(get('[data-copilot-sessions]'));
    assert.equal(drawn.length, 40);
    assert.ok(drawn.every((name) => Number(name) < 40));
    assert.equal(get('[data-copilot-count]').textContent, '45');
  }
});

test("the app's list: Opened is the browser's one session; Active, History, Shared, Team are folds at the bottom, all closed", async () => {
  const s = (threadId: string, extra: Record<string, unknown>) => ({
    threadId, title: `T ${threadId}`, generator: 'image', status: 'active', access: 'mine', owner: 'Ana', sharedBy: null,
    folder: { id: 'f1', title: 'Hero' }, event: { id: 'e1', title: 'Nike' }, updatedAt: at(9), sessionId: null, ...extra,
  });
  const list = [
    s('a', { generator: 'storyboard' }),
    s('b', { status: 'history' }),
    s('c', { access: 'shared', sharedBy: 'Mia' }),
    s('d', { access: 'team', owner: 'Luka' }),
    s('e', { generator: 'video', folder: { id: 'f2', title: 'Teaser' }, live: true }),
  ];
  const { get, render, stored } = await rail(SESSIONS, { 'fo:test:copilot-open': '1' }, { copilotProduct: 'Stvorio', copilotSessions: list });
  const part = (cls: string) => get('[data-copilot-sessions]').children.find((c) => c.className.split(' ').includes(cls))!;
  const box = get('[data-copilot-sessions]');
  assert.equal(box.className.includes('fo-copilot-app'), true, 'laid out as a column with the folds pinned');
  assert.equal(get('[data-copilot-count]').textContent, '2', 'the count is the active ones of mine');
  const opened = part('fo-copilot-opened');
  assert.equal(box.children[0], opened, 'no line of its own for the buttons');
  assert.deepEqual(opened.children.length, 1, 'one line: the session');
  assert.deepEqual(opened.children[0]!.children.filter((c) => /fo-row-(reload|new)/.test(c.className)).map((c) => c.dataset['i']), ['refresh-cw', 'plus'], 'refresh and + sit among the buttons of the row');
  assert.deepEqual(names(opened), ['T e'], 'only the session open in the browser');
  assert.equal(opened.children.find((c) => c.className.includes('fo-row'))!.className.includes('fo-copilot-live'), true, 'drawn blue');
  const heads = () => part('fo-copilot-folds').children.filter((c) => c.className.includes('fo-copilot-fold') && !c.className.includes('fo-copilot-fold-body'));
  assert.deepEqual(heads().map(txt), ['▸ Active 2', '▸ History 1', '▸ Shared 1', '▸ Team 1'], 'every fold closed by default');
  const body = () => part('fo-copilot-folds').children.find((c) => c.className === 'fo-copilot-fold-body');
  assert.equal(body(), undefined);

  const fold = (id: string) => heads().find((c) => txt(c).includes(id))!;
  (fold('Active').onclick as () => void)();
  assert.equal(stored['fo:test:copilot-fold'], 'active');
  render();
  assert.deepEqual(names(body()!), ['T a', 'T e'], 'Active holds every active one');
  assert.deepEqual(places(body()!), ['Nike › Hero', 'Nike › Teaser · open in your browser'], 'Event › Folder under each name, never a heading above the row');
  assert.equal(body()!.children.some((c) => c.className.includes('fo-copilot-folder')), false);

  (fold('History').onclick as () => void)();
  render();
  const hist = body()!.children.filter((c) => c.className.includes('fo-row'));
  assert.equal(hist.length, 1, 'one fold open at a time');
  assert.equal(hist[0]!.children.find((c) => c.className.includes('fo-row-back'))?.title.startsWith('Back to active'), true, 'a history row can come back');

  (fold('Team').onclick as () => void)();
  render();
  const team = body()!.children.filter((c) => c.className.includes('fo-row'));
  assert.equal(team[0]!.children.find((c) => c.className === 'fo-row-open')!.disabled, true, "a member's session is read only here");
  assert.equal(team[0]!.children.some((c) => /fo-row-(back|ren|working)/.test(c.className)), false, 'and cannot be brought back or renamed');

  (fold('Team').onclick as () => void)();
  render();
  assert.equal(body(), undefined, 'a second click closes it');
});

test('Creative shows the open session as Active, then My Projects, History, Shared, Team; Coding keeps its list', async () => {
  const active = (threadId: string, live = false) => ({ threadId, title: threadId, status: 'active', access: 'mine', generator: 'image', live });
  const { get, render, state, stored } = await rail(
    SESSIONS,
    { 'fo:test:copilot-open': '1', 'fo:test:copilot-fold': 'active' },
    { copilotProduct: 'Stvorio', copilotSessions: [active('Image A', true), active('Image B')] },
    'creative',
  );
  const box = get('[data-sessions]');
  assert.equal(box.children[0]?.children[0]?.textContent, 'Active');
  const opened = box.children.find((c) => c.className.includes('fo-copilot-opened'));
  assert.deepEqual(names(opened!), ['Image A'], 'Active is the one open now');
  const folds = box.children.find((c) => c.className === 'fo-copilot-folds');
  assert.deepEqual(folds?.children.map(txt), ['▸ My Projects 2', '▸ History 0', '▸ Shared 0', '▸ Team 0'], 'My Projects above History');
  // Creative: each fold is a segment of its own, its head inside it.
  assert.equal(folds?.children.every((c) => c.className.startsWith('fo-rail-copilot')), true, 'folds are segments like Coding\'s');
  (folds?.children[1]?.children[0]?.onclick as () => void)();
  assert.equal(stored['fo:test:creative-copilot-fold'], 'history');
  assert.equal(stored['fo:test:copilot-fold'], 'active');
  state.workspaceMode = 'coding';
  render();
  assert.deepEqual(names(box), ['senka work']);
  assert.equal(get('[data-copilot-sessions]').children[0]?.className, 'fo-copilot-opened', 'Coding has no "Opened" label and no button line');
});

test("the app's list: nothing open in the browser says so at the top", async () => {
  const one = { threadId: 'x', title: 'T x', generator: 'image', status: 'active', access: 'mine', owner: null, sharedBy: null, folder: null, event: null, updatedAt: at(9), sessionId: null, live: false };
  const { get } = await rail(SESSIONS, { 'fo:test:copilot-open': '1' }, { copilotProduct: 'Stvorio', copilotSessions: [one] });
  const opened = get('[data-copilot-sessions]').children.find((c) => c.className === 'fo-copilot-opened')!;
  assert.equal(opened.children[0]!.textContent.startsWith('Nothing open in the browser'), true);
  assert.deepEqual(opened.children.slice(1).map((c) => c.dataset['i']), ['refresh-cw', 'plus'], 'refresh and + on the same line');
});

test("the app's list: a row linked to a Senka session that is not a Copilot one carries MCP; a Copilot one does not", async () => {
  const s = (threadId: string, extra: Record<string, unknown>) => ({
    threadId, title: `T ${threadId}`, generator: 'video', status: 'active', access: 'mine', owner: null, sharedBy: null,
    folder: { id: 'f1', title: 'Bird of Prey' }, event: { id: 'e1', title: 'MCP Stvorio' }, updatedAt: at(9), sessionId: null, live: false, ...extra,
  });
  const list = [s('mcp', { sessionId: 'aaaaaaaa-1', live: true }), s('cop', { sessionId: 'cccccccc-3' }), s('none', {})];
  const { get } = await rail(SESSIONS, { 'fo:test:copilot-open': '1', 'fo:test:copilot-fold': 'active' }, { copilotProduct: 'Stvorio', copilotSessions: list });
  const box = get('[data-copilot-sessions]');
  const rows = (el: FakeEl): FakeEl[] => el.children.flatMap((c) => (c.className.split(' ').includes('fo-row') ? [c] : rows(c)));
  const pills = (r: FakeEl) => r.children.find((c) => c.className === 'fo-row-open')!.children.find((c) => c.className === 'fo-row-line1')!.children.filter((c) => c.className.includes('fo-row-generator')).map((c) => c.textContent);
  const opened = box.children.find((c) => c.className.includes('fo-copilot-opened'))!;
  assert.deepEqual(rows(opened).map(pills), [['Video', 'MCP']], 'the MCP session open in the browser shows under Opened, marked');
  const active = box.children.find((c) => c.className.includes('fo-copilot-folds'))!;
  assert.deepEqual(rows(active).map(pills), [['Video', 'MCP'], ['Video'], ['Video']], 'a Copilot session and an unlinked one carry no MCP mark');
});

test("a mine Copilot session moves into the shared top block before every unpinned group and returns", async () => {
  const s = (threadId: string, extra: Record<string, unknown> = {}) => ({
    threadId, title: `T ${threadId}`, generator: 'image', status: 'active', access: 'mine', owner: null, sharedBy: null,
    folder: null, event: null, updatedAt: at(9), sessionId: null, live: false, ...extra,
  });
  const app = [s('work'), s('stay'), s('old', { status: 'history' }), s('shared', { access: 'shared', sharedBy: 'Mia' }), s('team', { access: 'team', owner: 'Luka' })];
  const { get, stored } = await rail(SESSIONS, { 'fo:test:copilot-open': '1', 'fo:test:copilot-fold': 'active' }, { copilotProduct: 'Stvorio', copilotSessions: app });
  const folds = () => get('[data-copilot-sessions]').children.find((c) => c.className.includes('fo-copilot-folds'))!;
  const body = folds().children.find((c) => c.className === 'fo-copilot-fold-body')!;
  const find = (el: FakeEl, className: string): FakeEl | undefined =>
    el.className.includes(className) ? el : el.children.flatMap((child) => [find(child, className)]).find(Boolean);
  const rows = (el: FakeEl): FakeEl[] => el.children.flatMap((child) => (child.className.split(' ').includes('fo-row') ? [child] : rows(child)));
  const rowNames = (el: FakeEl) => rows(el).map((row) => {
    const open = row.children.find((child) => child.className === 'fo-row-open');
    const line = open?.children.find((child) => child.className === 'fo-row-line1');
    return line?.children.find((child) => child.tag === 'span' && !child.className.startsWith('fo-row-'))?.textContent;
  });
  const work = find(body, 'fo-row-working')!;
  (work.onclick as (e: { stopPropagation(): void }) => void)({ stopPropagation() {} });

  assert.deepEqual(names(get('[data-sessions]')), ['T work', 'senka work'], 'the shared top block leads the whole rail');
  assert.equal(stored['fo:test:copilot-working'], JSON.stringify(['work']));
  assert.equal(rowNames(get('[data-copilot-sessions]')).includes('T work'), false, 'the lifted session is not duplicated in Copilot');
  assert.deepEqual(rowNames(get('[data-copilot-sessions]')), ['T stay'], 'every unpinned Copilot group remains below the shared top block');
  assert.deepEqual(folds().children.filter((c) => c.className.includes('fo-copilot-fold') && !c.className.includes('fo-copilot-fold-body')).map(txt), ['▾ Active 1', '▸ History 1', '▸ Shared 1', '▸ Team 1'], 'all unpinned groups remain after the shared top block');

  const moved = find(get('[data-sessions]'), 'fo-row-working')!;
  (moved.onclick as (e: { stopPropagation(): void }) => void)({ stopPropagation() {} });
  assert.deepEqual(names(get('[data-sessions]')), ['senka work'], 'removing the mark restores the ordinary Senka block');
  assert.deepEqual(rowNames(get('[data-copilot-sessions]')), ['T work', 'T stay'], 'removing the mark returns the session to its Copilot group');
  assert.equal(stored['fo:test:copilot-working'], '[]');
});

test('Creative: the top controls work on the list, and a row with or without a Senka session has the same columns', async () => {
  const row = (threadId: string, updatedAt: string, extra: Record<string, unknown> = {}) => ({
    threadId, title: threadId, generator: 'image', status: 'active', access: 'mine', live: false,
    event: { title: 'MCP Stvorio' }, folder: { title: threadId }, updatedAt, ...extra,
  });
  // The owner's picture (2026-11-22): an old session without a Senka one, and a newer one with it.
  const list = [
    row('Kuhinja i kupatilo', at(8)),
    row('Popravka AR', at(9), { sessionId: 'bbbbbbbb-2' }),
    row('Logo', at(7)),
  ];
  const { get, render, state } = await rail(SESSIONS, { 'fo:test:creative-copilot-fold': 'active', 'fo:test:show-done': '1' }, { copilotProduct: 'Stvorio', copilotSessions: list }, 'creative');
  const body = () => get('[data-sessions]').children.find((c) => c.className === 'fo-copilot-folds')!.children[0]!.children[1]!;
  assert.deepEqual(names(body()), ['Unbranded / Unbranded 26', 'Kuhinja i kupatilo', 'Logo'], 'newest first (a linked row carries the name of its Senka session)');
  const rows = body().children.filter((c) => c.className.split(' ').includes('fo-row'));
  const columns = (r: FakeEl) => r.children.slice(0, 3).map((c) => c.className.split(' ').find((k) => /^fo-row-(done|pick|open)$/.test(k)));
  assert.deepEqual(columns(rows[0]!), ['fo-row-done', 'fo-row-pick', 'fo-row-open'], 'the linked row');
  assert.deepEqual(columns(rows[1]!), ['fo-row-done', 'fo-row-pick', 'fo-row-open'], 'the unlinked row, in the same places');
  const line1 = (r: FakeEl) => r.children.find((c) => c.className === 'fo-row-open')!.children[0]!;
  const end = line1(rows[1]!).children.at(-1)!;
  assert.equal(end.className, 'fo-row-end', 'its date at the far right too');
  assert.equal(end.children.at(-1)!.className, 'fo-row-meta');

  state.filterWord = 'kuhinja';
  render();
  assert.deepEqual(names(body()), ['Kuhinja i kupatilo'], 'the find box narrows it');
  state.filterWord = '';
  (state as Record<string, unknown>).sortBy = 'name';
  render();
  assert.deepEqual(names(body()), ['Kuhinja i kupatilo', 'Logo', 'Unbranded / Unbranded 26'], 'and the order follows Order');
});

test('Creative: the eye hides a Copilot session whose Senka session is done, like Coding does', async () => {
  const list = [{ threadId: 'Popravka AR', title: 'Popravka AR', generator: 'image', status: 'active', access: 'mine', sessionId: 'bbbbbbbb-2', updatedAt: at(9) }];
  const { get } = await rail(SESSIONS, { 'fo:test:creative-copilot-fold': 'active' }, { copilotProduct: 'Stvorio', copilotSessions: list }, 'creative');
  const folds = get('[data-sessions]').children.find((c) => c.className === 'fo-copilot-folds')!;
  assert.equal(txt(folds.children[0]!.children[0]!), '▸ My Projects 0');
});
