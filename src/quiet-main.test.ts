/**
 * The conversation area belongs to the open session. With nothing open and
 * nothing running, the daemon's own news must not appear in it.
 *
 * Owner's rule, 2026-09-24: "if a session is doing something, show it on that
 * session; if nothing is running, why am I looking at this?" The screenshot
 * that prompted it: three "left over from a fan-out" lines under a pulsing
 * "working" header, with no session selected and nothing running.
 *
 * refreshStatus() and turn() are lifted out of web/app.js and RUN against a
 * permissive fake DOM, the same way rail-selection.test.ts does it.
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

/** Anything the code touches exists and does nothing, unless recorded. */
function stub(): any {
  const f = function () {
    return stub();
  };
  return new Proxy(f, {
    get: (_t, k) => (k === Symbol.toPrimitive ? () => '' : k === 'length' ? 0 : stub()),
    set: () => true,
    apply: () => stub(),
  });
}

const STATUS = {
  all: [],
  running: [],
  sessions: [{ id: 'aaaaaaaa-1', title: 'one', at: '2026-09-24T09:00:00Z' }],
  interrupted: ['aaaaaaaa-1'],
  startupProblems: ['could not scan for abandoned worktrees: EACCES'],
  abandoned: [{ dir: 'C:/x/fable-fanout/mu7laak4-claude', branch: 'fanout/mu7laak4/claude', dirtyFiles: 1, commitsAhead: 0 }],
  storage: { bytes: 12_000_000, sessions: 9, largest: [{ title: 'big', bytes: 5_600_000 }] },
};

type Element = {
  dataset: Record<string, string>;
  title: string;
  value?: string;
  textContent: string;
  children: Element[];
  append: (...children: Element[]) => void;
  replaceChildren: (...children: Element[]) => void;
  setAttribute: (name: string, value: string) => void;
};

function element(): Element {
  const node: Element = {
    dataset: {},
    title: '',
    textContent: '',
    children: [],
    append: (...children) => void node.children.push(...children),
    replaceChildren: (...children) => { node.children = children; },
    setAttribute: () => {},
  };
  return node;
}

function evaluate(env: Record<string, unknown>, body: string): unknown {
  // eslint-disable-next-line no-new-func -- run the shipped code against the test DOM
  return new Function(...Object.keys(env), body)(...Object.values(env));
}

async function refresh(status: unknown, stateOverride: Record<string, unknown> | null = null) {
  const src = await readFile(APP, 'utf8');
  const turns: unknown[][] = [];
  const system = element();
  const run = evaluate({
    $: () => system,
    document: { createElement: element },
    renderLink: () => {},
    recoveries: new Map(),
  }, ['providerLogin', 'providerRecovery', 'providerWhy', 'recoveryControls', 'renderSystem', 'sysRow'].map((name) => lift(src, name)).join('\n') + '\nreturn renderSystem;') as (value: unknown) => void;
  await evaluate({
    root: {},
    host: { api: async () => typeof status === 'function' ? status() : status },
    state: stateOverride ?? { sessionId: null, busy: false, sessions: [], running: new Set() },
    turn: (...a: unknown[]) => void turns.push(a),
    working: () => {},
    renderSystem: run,
    drawPlanUsage: () => {},
    labelIconPills: () => {},
    labelMulti: () => {},
    mainSenkaEntry: stub(),
    refreshMainSenka: null,
    tr: (english: string) => english,
    dot: { dataset: {} },
    modelSel: stub(),
    syncPick: () => {},
    labelEmpty: () => {},
    micBtn: {},
    restartBtn: { dataset: {} },
    restartWaitingFor: null,
    restartIdleTitle: () => '',
    $: () => stub(),
    document: { createElement: () => stub() },
    renderSessions: () => {},
    refreshJobs: async () => {},
  }, `return (async ${lift(src, 'refreshStatus')})()`);
  const rows = system.children.map((row) => ({
    name: row.children[1]?.textContent,
    detail: row.children[2]?.textContent,
    tone: row.dataset['tone'],
    title: row.title,
  }));
  return { turns, rows, system };
}

test('an expired Cloud sign-in adds a warning with its own sign-in button', async () => {
  const { system } = await refresh({ ...STATUS, cloudNeedsSignIn: true });
  const cloud = system.children.find((row) => row.children[1]?.textContent === 'Senka Cloud');
  assert.equal(cloud?.dataset['tone'], 'warn');
  assert.equal(cloud?.children[3]?.textContent, 'Sign in to Cloud');
});

test('a confirmed done flag survives stale and out-of-order status replies', async () => {
  const row = { id: 'aaaaaaaa-1', title: 'one', at: '2026-09-24T09:00:00Z', done: true };
  const state = {
    sessionId: null,
    busy: false,
    sessions: [row],
    running: new Set<string>(),
    railPoll: 0,
    doneConfirmed: new Map<string, { poll: number; done: boolean }>(),
  };
  const stale = { ...STATUS, sessions: [{ ...row, done: false }] };
  const pending = () => {
    let resolve!: (status: unknown) => void;
    const response = new Promise<unknown>((reply) => { resolve = reply; });
    let signalStarted!: () => void;
    const started = new Promise<void>((signal) => { signalStarted = signal; });
    const finished = refresh(() => {
      signalStarted();
      return response;
    }, state);
    return { started, resolve, finished };
  };
  const oldest = pending();
  await oldest.started;
  const old = pending();
  await old.started;
  state.doneConfirmed.set(row.id, { poll: state.railPoll, done: true });
  old.resolve(stale);
  await old.finished;
  assert.equal(state.sessions[0]?.done, true, 'a poll started before confirmation cannot restore the row');
  await refresh({ ...stale, snapshot: { parts: { sessions: 'stale' } } }, state);
  assert.equal(state.sessions[0]?.done, true, 'a later poll can still carry a stale cached list');
  await refresh({ ...STATUS, sessions: [row], snapshot: { parts: { sessions: 'fresh' } } }, state);
  assert.equal(state.doneConfirmed.size, 0, 'a fresh list settles the local confirmation');
  oldest.resolve(stale);
  await oldest.finished;
  assert.equal(state.sessions[0]?.done, true, 'an older reply arriving last cannot restore the row');
});

test('a dead Laya is visible as a red System row with the error', async () => {
  const { rows } = await refresh({ ...STATUS, startupProblems: [], laya: { ok: false, ms: 3, at: 0, error: 'ECONNREFUSED' } });
  assert.deepEqual(rows.find((row) => row.name === 'Laya'), {
    name: 'Laya', detail: 'down', tone: 'bad', title: 'ECONNREFUSED',
  });
});

test('a live Laya is green with its time; a daemon without Laya has no Laya row', async () => {
  const up = await refresh({ ...STATUS, laya: { ok: true, ms: 12, at: 0 } });
  assert.deepEqual(up.rows.find((row) => row.name === 'Laya'), {
    name: 'Laya', detail: '12 ms', tone: 'ok', title: '',
  });
  const none = await refresh(STATUS);
  assert.equal(none.rows.some((row) => row.name === 'Laya'), false);
});

test('with nothing open, daemon news never reaches the conversation area', async () => {
  const { turns } = await refresh(STATUS);
  assert.deepEqual(turns, [], 'no fan-out leftovers, storage size, interruptions or startup notes in the log');
});

test('startup problems appear on the Daemon row with details on hover', async () => {
  const { rows } = await refresh(STATUS);
  const daemon = rows.find((row) => row.name === 'Daemon');
  assert.equal(daemon?.tone, 'warn');
  assert.equal(daemon?.detail, '1 startup problem');
  assert.match(daemon?.title ?? '', /EACCES/);
});

test('a healthy daemon shows that it is running', async () => {
  const { rows } = await refresh({ ...STATUS, startupProblems: [] });
  assert.deepEqual(rows.find((row) => row.name === 'Daemon'), {
    name: 'Daemon', detail: 'running', tone: 'ok', title: '',
  });
});

test('MCP shows active servers and keeps idle servers available to start', async () => {
  const src = await readFile(APP, 'utf8');
  const controls = new Map(['data-mcp', 'data-mcp-list', 'data-mcp-count', 'data-mcp-off', 'data-mcp-add']
    .map((key) => [`[${key}]`, element()]));
  await evaluate({
    $: (selector: string) => controls.get(selector),
    document: { createElement: element },
    state: { status: {} },
    host: { api: async () => ({ enabled: true, scopes: [{ rows: [
      { name: 'ready', status: 'connected', tools: 5 },
      { name: 'unreal', status: 'idle', reason: 'not running' },
      { name: 'failed', status: 'failed', reason: 'timed out' },
    ] }] }) },
  }, `return (async ${lift(src, 'renderMcp')})()`);
  assert.equal(controls.get('[data-mcp-count]')?.textContent, '1 active');
  const rows = controls.get('[data-mcp-list]')?.children ?? [];
  assert.deepEqual(rows.map((row) => [row.children[1]?.textContent, row.dataset['tone']]), [
    ['ready', 'ok'], ['failed', 'bad'],
  ]);
  assert.match(rows[1]?.title ?? '', /timed out/);
  assert.deepEqual(controls.get('[data-mcp-off]')?.children.map((option) => option.value), ['unreal']);
});
