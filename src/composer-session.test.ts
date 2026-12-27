/**
 * The composer holds ONE session, and every image it sends is in that session.
 *
 * Two failures measured 2026-09-25 on the owner's machine, both from the
 * composer losing track of which session it is working for:
 *
 *   - Four pasted images: each paste called ensureSession() at the same
 *     instant, each saw "no session yet" and created one -- five sessions in a
 *     minute, three of them 3 ms apart. Each image went into a different
 *     session's folder, the message was sent on one of them, and the daemon
 *     dropped the three it could not find without a word.
 *   - "Only one session can work at a time": New session kept the previous
 *     session's `busy` flag, so Send stayed disabled and Enter dead until the
 *     other session's turn ended.
 *
 * Client functions are lifted out of web/app.js and RUN, the way
 * quiet-main.test.ts does it; the daemon side runs a real daemon.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { Daemon } from './daemon.ts';
import { Store } from './state.ts';
import type { Provider } from './providers.ts';

const APP = join(dirname(fileURLToPath(import.meta.url)), '..', 'web', 'app.js');

function lift(src: string, name: string): string {
  let head = src.indexOf(`function ${name}(`);
  assert.notEqual(head, -1, `${name}() is no longer in web/app.js`);
  // Keep `async`: without it an `await` inside is a syntax error.
  if (src.slice(head - 6, head) === 'async ') head -= 6;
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

test('four images pasted at once share ONE session', async () => {
  const src = await readFile(APP, 'utf8');
  const body = lift(src, 'ensureSession');
  let created = 0;
  const state: { sessionId: string | null } = { sessionId: null };
  // createSession stands in for the round trip: slow, and it sets the id
  // only when it lands -- exactly the window the pastes used to race through.
  const createSession = async () => {
    created++;
    await new Promise((r) => setTimeout(r, 30));
    state.sessionId = `s-${created}`;
    return state.sessionId;
  };
  const ensureSession = new Function(
    'state',
    'createSession',
    `let sessionInFlight = null;\n${body}\nreturn ensureSession;`,
  )(state, createSession) as () => Promise<string>;

  const ids = await Promise.all([ensureSession(), ensureSession(), ensureSession(), ensureSession()]);
  assert.equal(created, 1, 'one session created, not four');
  assert.deepEqual(ids, ['s-1', 's-1', 's-1', 's-1'], 'every paste got the same id');
  assert.equal(await ensureSession(), 's-1', 'and later callers reuse it');
});

test('a failed creation is not remembered: the next call tries again', async () => {
  const body = lift(await readFile(APP, 'utf8'), 'ensureSession');
  let calls = 0;
  const state: { sessionId: string | null } = { sessionId: null };
  const createSession = async () => {
    calls++;
    if (calls === 1) throw new Error('no folder at C:\\typo');
    state.sessionId = 'ok';
    return 'ok';
  };
  const ensureSession = new Function('state', 'createSession', `let sessionInFlight = null;\n${body}\nreturn ensureSession;`)(
    state,
    createSession,
  ) as () => Promise<string>;
  await assert.rejects(ensureSession(), /typo/);
  assert.equal(await ensureSession(), 'ok');
});

test('an empty composer creates an attachment-ready session without inventing a goal', async () => {
  const body = lift(await readFile(APP, 'utf8'), 'startSession');
  let request: { path: string; init: { method: string; body: string } } | undefined;
  const startSession = new Function(
    'host',
    'input',
    'state',
    'prefs',
    `${body}\nreturn startSession;`,
  )(
    { api: async (path: string, init: { method: string; body: string }) => { request = { path, init }; return { id: 's-1' }; } },
    { value: '' },
    { autoApprove: true, proveBeforeDone: true },
    {},
  ) as (workDir: string) => Promise<{ id: string }>;

  await startSession('C:/repo');
  assert.equal(request?.path, '/api/session');
  const sent = JSON.parse(request?.init.body ?? '{}') as Record<string, unknown>;
  assert.equal(sent['seedMessage'], undefined);
  assert.equal(sent['goal'], undefined);
  assert.equal(sent['doneWhen'], undefined);
  assert.equal(sent['workDir'], 'C:/repo');
});

test('New session is not working, and a view with no session is freed by the status poll', async () => {
  const src = await readFile(APP, 'utf8');
  const fresh = lift(src, 'newSession');
  const at = fresh.indexOf('state.sessionId = null;');
  assert.ok(at !== -1 && fresh.indexOf('working(false)', at) !== -1, 'newSession() turns working off');

  // RUN the poll's release rule: busy, no session on screen, nothing sending here.
  const poll = lift(src, 'refreshStatus');
  let freed = 0;
  const any: any = new Proxy(function () {}, { get: () => any, apply: () => any, set: () => true });
  const state = { sessionId: null, busy: true, sending: 1, sendingTo: 'other-session', sessions: [], running: new Set() };
  // Every page identifier the function touches resolves to a do-nothing stub,
  // except the three under test; real globals (Set, String, Promise) pass through.
  const known: Record<string, unknown> = {
    host: { api: async () => ({ all: [], running: ['other-session'], sessions: [] }) },
    state,
    working: (on: boolean) => { if (!on) freed++; },
  };
  const scope = new Proxy(known, {
    has: (_t, k) => typeof k === 'string' && !(k in globalThis),
    // Symbols (Symbol.unscopables above all) answer undefined, or `with`
    // would treat every name as excluded from the scope.
    get: (t, k) => (typeof k !== 'string' ? undefined : k in t ? t[k] : any),
  });
  const fn = new Function('scope', `with (scope) { ${poll}\nreturn refreshStatus; }`)(scope) as () => Promise<void>;
  const failed = await fn().then(() => null, (e: unknown) => e);
  assert.equal(failed, null, `refreshStatus ran to the end: ${String(failed)}`);
  assert.ok(freed >= 1, 'the other session sending does not keep THIS empty view locked');
});

// b23a4d89 asked for the Media list before the session's key had arrived, and never again:
// the Media button stayed hidden in every session (owner, 2026-12-26).
test('Media is asked for with the key of the session on screen, on open and on create', async () => {
  // lift() counts braces, so the `{}` default is taken off the signature.
  const src = (await readFile(APP, 'utf8')).replace('showSession(id, seq, opts = {})', 'showSession(id, seq, opts)');
  const any: any = new Proxy(function () {}, { get: () => any, apply: () => any, set: () => true });
  const asked: string[] = [];
  const state: Record<string, unknown> = { sessionId: null, mediaKey: null, sessions: [] };
  const known: Record<string, unknown> = {
    state,
    openSeq: 1,
    OPEN_TIMEOUT_MS: 5000,
    mediaRailItems: [],
    mediaRailBtn: { hidden: true },
    mediaRailCount: { textContent: '' },
    mediaList: (x: unknown) => x,
    mediaRailOpen: () => false,
    startSession: async () => ({ id: 'new', mediaKey: 'key-new' }),
    host: {
      listen: () => any,
      api: async (path: string) => {
        if (!path.startsWith('/api/media-rail')) return { mediaKey: 'key-a', records: [] };
        asked.push(path);
        return { items: [{ url: 'https://h/1.png', kind: 'image' }] };
      },
    },
  };
  const scope = new Proxy(known, {
    has: (_t, k) => typeof k === 'string' && !(k in globalThis),
    get: (t, k) => (typeof k !== 'string' ? undefined : k in t ? t[k] : any),
  });
  const names = ['refreshMediaRail', 'showSession', 'createSession'];
  const fns = new Function('scope', `with (scope) { ${names.map((n) => lift(src, n)).join(';')}; return { ${names.join(', ')} }; }`)(scope) as Record<string, (...a: unknown[]) => Promise<unknown>>;

  // The replay after the key is not under test: only stubs draw it here.
  await fns['showSession']!('a', 1, {}).catch(() => {});
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(asked, ['/api/media-rail?session=a&key=key-a']);
  assert.equal((known['mediaRailBtn'] as { hidden: boolean }).hidden, false, 'the button shows');

  await fns['createSession']!();
  await fns['refreshMediaRail']!();
  assert.equal(asked.at(-1), '/api/media-rail?session=new&key=key-new', 'a session made here has its own key');
});

test('images are uploaded again into the session the message goes to', async () => {
  const src = await readFile(APP, 'utf8');
  const attach = lift(src, 'attach');
  assert.match(attach, /session: id,/, 'each chip records its session');
  assert.match(attach, /\bfile,/, 'and keeps the bytes to upload again');
  const send = lift(src, 'send');
  assert.match(send, /if \(a\.session === id\) continue;[\s\S]{0,80}r = await uploadImage\(id, a\.file\);/, 'a foreign chip is uploaded again');
  assert.match(send, /could not move \$\{a\.name\} into this session/, 'and a failed move names the image');
  assert.match(send, /const giveBack = .*\/nothing was sent\/\.test\(why\)/, 'a refusal can restore the draft');
  assert.match(send, /if \(giveBack\) \{\s*input\.value = kept\.text;\s*attached\.push\(\.\.\.kept\.chips\);/, 'a refused message gets its pictures back');
  assert.match(send, /const chips = fromComposer \? attached : \[\];/, 'the draft pictures belong only to the composer');
  const upload = send.indexOf('uploadImage(id, a.file)');
  const collect = send.indexOf('const images = chips.map');
  assert.ok(upload >= 0 && upload < collect, 'foreign pictures are uploaded before the IDs are collected');
});

// ------------------------------------------------------------------- daemon

const silent: Provider = {
  id: 'silent',
  capabilities: [],
  async send() {
    return { text: 'ok', toolCalls: [], stop: 'end' as const };
  },
};

// A 1x1 PNG.
const PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a4a80000000049454e44ae426082',
  'hex',
);

test('a message naming an image from ANOTHER session is refused whole, and nothing runs', async () => {
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-imgs-'));
  const daemon = new Daemon({ port: 0, stateRoot, providers: [silent], system: 'test system' });
  const { port, close } = await daemon.start();
  const base = `http://127.0.0.1:${port}`;
  try {
    const store = new Store(stateRoot);
    const a = await store.create('a', process.cwd(), []);
    const b = await store.create('b', process.cwd(), []);
    const up = async (sid: string) =>
      (await (await fetch(`${base}/api/image?session=${sid}&name=x.png`, {
        method: 'POST', headers: { 'content-type': 'image/png' }, body: PNG,
      })).json()) as { id: string; mime: string; bytes: number };
    const inA = await up(a);
    const inB = await up(b);

    const send = (sid: string, images: { id: string }[]) =>
      fetch(`${base}/api/session/${sid}/send`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'look', images: images.map((i) => ({ ...i, mime: 'image/png', bytes: PNG.length })) }),
      });

    const foreign = await send(b, [inB, inA]);
    assert.equal(foreign.status, 400);
    const said = (await foreign.json()) as { ok: boolean; error: string };
    assert.equal(said.ok, false);
    assert.match(said.error, /1 of 2 image\(s\) are not in this session/);
    assert.match(said.error, new RegExp(inA.id));
    const snapB = await store.load(b);
    assert.equal((snapB?.records ?? []).filter((r) => (r as { t: string }).t === 'user').length, 0, 'no turn was recorded');

    const own = await send(b, [inB]);
    assert.equal(own.status, 200, 'its own image is accepted');
  } finally {
    await close();
  }
});
