/**
 * The rail must draw every session, including the ones that have cost money.
 *
 * Measured 2026-09-24: `renderSessions()` called `fin(usd)` on any row that
 * had spent at least half a cent, and `fin` only existed inside
 * `refreshStatus()`. The ReferenceError aborted the render after the box had
 * already been emptied, so that row and every row below it vanished -- on every
 * 15-second poll. Restarting the daemon "fixed" it only because the per-session
 * cost is counted from daemon start, so every row read $0 until work resumed.
 *
 * The same commit read `state.key(...)`, which does not exist: the error was
 * swallowed by a try/catch, so "mark as done" silently did nothing.
 *
 * Like rail-selection.test.ts, the real functions are lifted out of
 * web/app.js by name and RUN against a minimal fake DOM. A copy here would stay
 * green through the next edit of app.js.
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

/** Just enough of an element for the rail to build rows into. */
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
  onmouseleave: unknown = null;
  classList = {
    add: (c: string) => {
      this.className = `${this.className} ${c}`.trim();
    },
    remove: () => {},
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

type Row = { id: string; title: string; at: string; usd?: number; tokens?: number; workDir?: string; state?: string; why?: string; done?: boolean };

async function render(sessions: Row[], stored: Record<string, string> = {}): Promise<FakeEl> {
  const src = await readFile(APP, 'utf8');
  const box = new FakeEl('div');
  // Backed by the caller's object, so a test can read what a click stored.
  const env = {
    document: { createElement: (t: string) => new FakeEl(t) },
    $: (sel: string) => (sel === '[data-sessions]' ? box : new FakeEl('div')),
    localStorage: {
      getItem: (k: string) => stored[k] ?? null,
      setItem: (k: string, v: string) => {
        stored[k] = v;
      },
    },
    key: (name: string) => `fo:test:${name}`,
    // Deliberately no `key` on state: the client's own `key` is the one to use.
    state: {
      sessions,
      sessionId: null,
      running: new Set<string>(),
      selected: new Set<string>(),
      parked: new Set<string>(),
      selectMode: false,
      lastPickIndex: null,
      filterWord: '',
      filterRepo: '',
      worker: new Map<string, unknown>(),
    },
    renderBatch: () => {},
    renderRepoFilter: () => {},
    openSession: () => {},
    newSession: () => {},
    turn: () => {},
    host: {},
    SESSION_ROWS: 40,
    // The rail's resume icon and the composer resume button share one
    // function; the rail test doubles it to record the click instead of
    // POSTing "nastavi".
    resumeSession: () => {},
    resumeBtn: new FakeEl('button'),
  };
  const body =
    `${lift(src, 'shortCount')}\n${lift(src, 'filterSessions')}\n${lift(src, 'stateIcon')}\n${lift(src, 'renderSessions')}\n` +
    'renderSessions(); return $("[data-sessions]");';
  // eslint-disable-next-line no-new-func -- the point is to RUN the shipped code
  const run = new Function(...Object.keys(env), body) as (...a: unknown[]) => FakeEl;
  return run(...Object.values(env));
}

const rows = (box: FakeEl) => box.children.filter((c) => c.className.split(' ').includes('fo-row'));

const at = (h: number) => `2026-09-24T${String(h).padStart(2, '0')}:00:00.000Z`;

test('a session that has used tokens is drawn, and so is everything below it', async () => {
  const box = await render([
    { id: 'aaaaaaaa-1', title: 'spent', at: at(9), usd: 0.0738, tokens: 4_200 },
    { id: 'bbbbbbbb-2', title: 'free', at: at(8), usd: 0, tokens: 0 },
    { id: 'cccccccc-3', title: 'expensive', at: at(7), usd: 12.5, tokens: 1_300_000 },
  ]);
  assert.equal(rows(box).length, 3, 'every session reaches the rail');
});

test('the token count stays beside the session title, rounded the way the rail rounds it', async () => {
  const box = await render([
    { id: 'aaaaaaaa-1', title: 'thousands', at: at(9), usd: 0, tokens: 4_200 },
    { id: 'bbbbbbbb-2', title: 'millions', at: at(8), usd: 12.5, tokens: 1_300_000 },
    { id: 'cccccccc-3', title: 'tiny', at: at(7), usd: 0, tokens: 12 },
  ]);
  const costs = rows(box).map((r) => {
    const open = r.children.find((c) => c.className === 'fo-row-open');
    const line1 = open?.children.find((c) => c.className === 'fo-row-line1');
    return line1?.children.find((c) => c.className === 'fo-row-tokens')?.textContent;
  });
  assert.deepEqual(costs, ['4.2k', '1.3M', undefined], 'under 1k shows nothing');
});

test('a session marked done is hidden while "show done" is off', async () => {
  // The flag is a fact about the SESSION and rides the daemon's payload
  // (`done: true`), not a per-browser localStorage list -- TODO -167.
  const box = await render([
    { id: 'aaaaaaaa-1', title: 'open', at: at(9) },
    { id: 'bbbbbbbb-2', title: 'finished', at: at(8), done: true },
  ]);
  assert.equal(rows(box).length, 1);
});

test('a session marked done comes back when "show done" is on', async () => {
  const box = await render(
    [
      { id: 'aaaaaaaa-1', title: 'open', at: at(9) },
      { id: 'bbbbbbbb-2', title: 'finished', at: at(8), done: true },
    ],
    { 'fo:test:show-done': '1' },
  );
  assert.equal(rows(box).length, 2);
});

test('one row that cannot be drawn does not take the rest of the rail with it', async () => {
  // A date that throws on formatting stands in for whatever the next bad
  // field is. The rail empties itself before drawing, so an uncaught throw
  // mid-loop reads as sessions deleted.
  const poison = {
    id: 'dddddddd-4',
    title: 'bad',
    usd: 0,
    at: {
      toString() {
        throw new Error('unformattable');
      },
      [Symbol.toPrimitive]() {
        throw new Error('unformattable');
      },
    },
  } as unknown as Row;
  const box = await render([
    { id: 'aaaaaaaa-1', title: 'before', at: at(9) },
    poison,
    { id: 'cccccccc-3', title: 'after', at: at(7) },
  ]);
  assert.equal(rows(box).length, 3, 'the bad row is still listed, and the one after it survives');
  const broken = rows(box).filter((r) => r.className.split(' ').includes('fo-row-broken'));
  assert.equal(broken.length, 1, 'and it is marked broken, not passed off as a normal row');
  assert.match(broken[0]?.children[0]?.textContent ?? '', /row failed/);
});

test('every row carries the state icon the daemon reported, in front of the name', async () => {
  const box = await render([
    { id: 'aaaaaaaa-1', title: 'asks', at: at(9), state: 'question' },
    { id: 'bbbbbbbb-2', title: 'broke', at: at(8), state: 'attention', why: 'failed' },
    { id: 'cccccccc-3', title: 'old daemon', at: at(7) },
    { id: 'dddddddd-4', title: 'unknown word', at: at(6), state: 'sleeping' },
  ]);
  const icons = rows(box).map((r) => {
    const open = r.children.find((c) => c.className === 'fo-row-open');
    const line1 = open?.children.find((c) => c.className === 'fo-row-line1');
    return line1?.children[0]?.className;
  });
  assert.deepEqual(icons, [
    'fo-state fo-state-question',
    'fo-state fo-state-attention fo-state-bad',
    'fo-state fo-state-idle',
    'fo-state fo-state-idle',
  ]);
});

test('clicking the done mark hides the row only after the daemon confirms', async () => {
  // The click waits for the daemon's answer instead of hiding the row at once
  // (2026-11-22: hiding it optimistically let an in-flight poll bring it back,
  // and a failed save said nothing). While the save is in flight the row must
  // still be on the list; only the confirmation takes it off.
  const finished = { id: 'bbbbbbbb-2', title: 'finish me', at: at(8) };
  const env = defaultEnv();
  const posts: Array<{ path: string; init: unknown }> = [];
  let resolve!: (v: { ok: boolean; done: boolean }) => void;
  (env.host as { api: unknown }).api = (path: string, init: unknown) => {
    posts.push({ path, init });
    return new Promise((res) => {
      resolve = res;
    });
  };
  const box = await renderWith([{ id: 'aaaaaaaa-1', title: 'open', at: at(9) }, finished], env);
  const mark = rows(box)[1]?.children.find((c) => c.className.startsWith('fo-row-done'));
  assert.ok(mark, 'the done mark is on the row');
  const click = (mark.onclick as (ev: unknown) => Promise<void>)({ preventDefault() {}, stopPropagation() {} });
  assert.equal(rows(box).length, 2, 'the row stays while the save is in flight');
  const current = { ...finished, title: 'updated by a poll' };
  (env.state as { sessions: Row[] }).sessions[1] = current;
  const redrawn = await renderWith((env.state as { sessions: Row[] }).sessions, env);
  const saving = rows(redrawn)[1]?.children.find((c) => c.className.startsWith('fo-row-done'));
  assert.ok(saving?.disabled, 'a redraw keeps the pending toggle disabled');
  assert.equal((finished as Row).done, undefined, 'the flag stays clear before confirmation');
  resolve({ ok: true, done: true });
  await click;
  assert.equal((current as Row).done, true, 'confirmation updates the session from the latest poll');
  assert.equal(rows(box).length, 1, 'the redraw after the confirmation hides it');
  assert.equal(posts.length, 1, 'one save was posted');
  assert.equal(posts[0]?.path, '/api/session/bbbbbbbb-2/done');
});

test('declining the private transcript warning keeps the parent and child open', async () => {
  const env = defaultEnv();
  const child = { id: 'voice-child', title: 'Blender', at: at(7), parent: 'main' };
  env.root = { senkaHasTalk: (id: string) => id === child.id, senkaForgetTalk: () => assert.fail('discarded') };
  let warning = '';
  let posted = false;
  env.host = { confirm: (s: string) => { warning = s; return false; }, api: () => { posted = true; } };
  const box = await renderWith([{ id: 'main', title: 'Kuća', at: at(9) }, child], env);
  const mark = rows(box)[0]?.children.find(c => c.className.startsWith('fo-row-done'));
  assert.ok(mark);
  await (mark.onclick as (ev: unknown) => Promise<void>)({ preventDefault() {}, stopPropagation() {} });
  assert.match(warning, /Kuća\nBlender/);
  assert.equal(posted, false);
});

test('a save the daemon refuses keeps the row and says so on the button', async () => {
  const finished = { id: 'bbbbbbbb-2', title: 'finish me', at: at(8) };
  const env = defaultEnv();
  (env.host as { api: unknown }).api = async () => {
    throw new Error('no such session');
  };
  const box = await renderWith([{ id: 'aaaaaaaa-1', title: 'open', at: at(9) }, finished], env);
  const mark = rows(box)[1]?.children.find((c) => c.className.startsWith('fo-row-done'));
  assert.ok(mark, 'the done mark is on the row');
  await (mark.onclick as (ev: unknown) => Promise<void>)({ preventDefault() {}, stopPropagation() {} });
  assert.equal((finished as { done?: boolean }).done, undefined, 'the flag is not flipped on a failed save');
  assert.equal(rows(box).length, 2, 'the row stays on the list');
  const failed = rows(box)[1]?.children.find((c) => c.className.startsWith('fo-row-done'));
  assert.ok(failed, 'the done mark is on the row after failure');
  assert.ok(failed.className.includes('fo-save-err'), 'the button visibly marks the failure');
  assert.match(failed.title, /Could not save.*no such session.*try again/, 'the button explains the failure');
  assert.equal(failed.disabled, false, 'the save can be retried');
});

test('a paused session is resumed by clicking its state icon, without opening the session', async () => {
  // The icon IS the resume button in the same spot: one press sends "nastavi"
  // and the click must not fall through to the row and open the session too.
  const opened: string[] = [];
  const resumed: string[] = [];
  const env2 = {
    ...defaultEnv(),
    openSession: (id: string) => opened.push(id),
    resumeSession: (id: string) => resumed.push(id),
  };
  const box = await renderWith(
    [{ id: 'aaaaaaaa-1', title: 'stopped', at: at(9), state: 'paused' }],
    env2,
  );
  const icon = rows(box)[0]?.children
    .find((c) => c.className === 'fo-row-open')
    ?.children.find((c) => c.className === 'fo-row-line1')?.children[0];
  assert.ok(icon, 'the state icon is on the row');
  assert.match(icon.className, /fo-resume/, 'a paused icon is the resume button');
  let stopped = false;
  (icon.onclick as (ev: unknown) => void)({
    preventDefault() {},
    stopPropagation: () => {
      stopped = true;
    },
  });
  assert.equal(stopped, true, 'the click is swallowed, not passed to the row');
  assert.deepEqual(resumed, ['aaaaaaaa-1'], 'the click resumes that session');
  assert.deepEqual(opened, [], 'the session is not opened underneath');
});

test('a running session is not resumable from its icon', async () => {
  // The live running set wins over a stale polled state: a row whose payload
  // still says "paused" while the turn runs must not offer a resume click.
  const env2 = defaultEnv();
  (env2.state as { running: Set<string> }).running = new Set(['aaaaaaaa-1']);
  const box = await renderWith([{ id: 'aaaaaaaa-1', title: 'working', at: at(9), state: 'paused' }], env2);
  const icon = rows(box)[0]?.children
    .find((c) => c.className === 'fo-row-open')
    ?.children.find((c) => c.className === 'fo-row-line1')?.children[0];
  assert.ok(icon, 'the state icon is on the row');
  assert.doesNotMatch(icon.className, /fo-resume/, 'running wins over a stale paused payload');
});

test('a session that never paused keeps its plain icon', async () => {
  const box = await render([{ id: 'aaaaaaaa-1', title: 'fresh', at: at(9), state: 'idle' }]);
  const icon = rows(box)[0]?.children
    .find((c) => c.className === 'fo-row-open')
    ?.children.find((c) => c.className === 'fo-row-line1')?.children[0];
  assert.ok(icon, 'the state icon is on the row');
  assert.doesNotMatch(icon.className, /fo-resume/, 'only paused and exhausted resume');
});

/**
 * The env the shipped renderSessions() needs, shared so a test can override
 * the pieces it asserts on (openSession, resumeSession, the running set).
 */
function defaultEnv() {
  const env: Record<string, unknown> = {
    root: {},
    tr: (en: string) => en,
    document: { createElement: (t: string) => new FakeEl(t) },
    localStorage: { getItem: () => null, setItem: () => {} },
    key: (name: string) => `fo:test:${name}`,
    state: {
      sessions: [] as Row[],
      sessionId: null,
      running: new Set<string>(),
      selected: new Set<string>(),
      parked: new Set<string>(),
      selectMode: false,
      lastPickIndex: null,
      filterWord: '',
      filterRepo: '',
      worker: new Map<string, unknown>(),
    },
    renderBatch: () => {},
    renderRepoFilter: () => {},
    openSession: (_id: string) => {},
    newSession: () => {},
    turn: () => {},
    host: {},
    SESSION_ROWS: 40,
    resumeSession: (_id: string) => {},
    resumeBtn: new FakeEl('button'),
  };
  // renderSessions() reaches the box through $; renderWith swaps this for
  // the real box, the original render() builds its env the same way.
  env.$ = (_sel: string) => new FakeEl('div');
  return env;
}

/** render() with an env the caller built: same lifting, own doubles. */
async function renderWith(sessions: Row[], env: ReturnType<typeof defaultEnv>): Promise<FakeEl> {
  const src = await readFile(APP, 'utf8');
  const box = new FakeEl('div');
  (env.state as { sessions: Row[] }).sessions = sessions;
  const body =
    `${lift(src, 'shortCount')}
${lift(src, 'filterSessions')}
${lift(src, 'stateIcon')}
async ${lift(src, 'confirmTalkEnd')}
${lift(src, 'renderSessions')}
` +
    'renderSessions(); return $("[data-sessions]");';
  // eslint-disable-next-line no-new-func -- the point is to RUN the shipped code
  const run = new Function(...Object.keys(env), body) as (...a: unknown[]) => FakeEl;
  env.$ = (sel: string) => (sel === '[data-sessions]' ? box : new FakeEl('div'));
  return run(...Object.values(env));
}
