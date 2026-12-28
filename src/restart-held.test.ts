/**
 * A message sent while Senka waits to restart is kept and runs after it, once.
 *
 * Measured 2026-11-22: a drain refused every new turn BEFORE its message was
 * stored, while the panel had already drawn the bubble -- none of the owner's
 * messages in nine drains was kept, and a reopened session did not have them.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Daemon } from './daemon.ts';
import { Store } from './state.ts';
import { HELD_FILE, heldTurns, parseHeld } from './restart-hold.ts';
import type { Provider } from './providers.ts';

const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));
const exists = (p: string) => stat(p).then(() => true, () => false);

function counting(): { provider: Provider; calls: () => number } {
  let n = 0;
  return {
    calls: () => n,
    provider: {
      id: 'stub', label: 'STUB', capabilities: ['shell'],
      async send() {
        n++;
        return { text: 'ok', toolCalls: [], stop: 'end' as const };
      },
    },
  };
}

async function boot(stateRoot: string, provider: Provider) {
  const before = process.env['SENKA_SUPERVISED'];
  process.env['SENKA_SUPERVISED'] = 'runner';
  const daemon = new Daemon({
    port: 0, stateRoot, providers: [provider], system: 'test',
    restartWhenIdle: true, restartCheckMs: 15, restartDeadlineMs: 60_000, mcpCloseGraceMs: 50,
    exitForRestart: () => undefined,
  });
  const { port, close } = await daemon.start();
  return {
    base: `http://127.0.0.1:${port}`,
    busy: (daemon as unknown as { busy: Set<string> }).busy,
    close: async () => {
      await close();
      if (before === undefined) delete process.env['SENKA_SUPERVISED'];
      else process.env['SENKA_SUPERVISED'] = before;
    },
  };
}

const users = async (s: Store, id: string) => (await s.load(id))!.records.filter((r) => r.t === 'user').map((r) => (r.t === 'user' ? r.text : ''));

test('held while Senka waits to restart: on disk, then run by the next start exactly once', async () => {
  const root = await mkdtemp(join(tmpdir(), 'senka-held-'));
  const s = new Store(root);
  const working = await s.create('working', process.cwd(), []);
  const idle = await s.create('idle', process.cwd(), []);

  const first = counting();
  const d = await boot(root, first.provider);
  d.busy.add(working); // holds the restart, so it drains
  assert.equal(((await (await fetch(`${d.base}/api/restart`, { method: 'POST' })).json()) as { deferred?: boolean }).deferred, true);

  const r = await fetch(`${d.base}/api/session/${idle}/send`, { method: 'POST', body: JSON.stringify({ text: 'HELD-ONE', detach: true }) });
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { ok: true, held: true });
  await fetch(`${d.base}/api/session/${idle}/send`, { method: 'POST', body: JSON.stringify({ text: 'HELD-TWO', detach: true }) });

  const saved = parseHeld(await readFile(join(root, HELD_FILE), 'utf8'));
  assert.deepEqual(saved.map((m) => [m.session, m.text]), [[idle, 'HELD-ONE'], [idle, 'HELD-TWO']], 'both are on disk before the restart');
  assert.deepEqual(await users(s, idle), [], 'no turn started during the drain');
  assert.equal(first.calls(), 0);
  d.busy.delete(working);
  await d.close();

  // The next start: the held messages run as one turn, the file is taken.
  const second = counting();
  const d2 = await boot(root, second.provider);
  // Up to 30 s: under a loaded machine a turn's preparation alone measured ~10 s (git-before, shell-noise).
  for (let i = 0; i < 600 && second.calls() === 0; i++) await tick(50);
  await tick(200);
  await d2.close();
  assert.equal(second.calls(), 1, 'one turn ran');
  assert.deepEqual(await users(s, idle), ['HELD-ONE\n\nHELD-TWO'], 'its words are in the session log once');
  assert.equal(await exists(join(root, HELD_FILE)), false, 'the file was taken');

  // A third start over the same state runs nothing again.
  const third = counting();
  const d3 = await boot(root, third.provider);
  await tick(300);
  await d3.close();
  assert.equal(third.calls(), 0, 'no second run');
  assert.equal((await users(s, idle)).length, 1);
});

test('heldTurns joins one session\'s messages in order and keeps sessions apart', () => {
  const t = heldTurns([
    { session: 'a', at: '1', text: 'x' },
    { session: 'b', at: '2', text: 'y', by: 'Marko' },
    { session: 'a', at: '3', text: 'z', images: [{ id: 'i', mime: 'image/png', bytes: 1 }] },
  ]);
  assert.deepEqual(t.map((m) => [m.session, m.at, m.text, m.by ?? null, m.images?.length ?? 0]), [['a', '1', 'x\n\nz', null, 1], ['b', '2', 'y', 'Marko', 0]]);
  assert.deepEqual(parseHeld('{"messages":[{"session":"","at":"1","text":"x"},{"at":"1","text":"x"},7]}'), [], 'nothing malformed is run');
});

// ------------------------------------------------------------------ panel

const APP = join(dirname(fileURLToPath(import.meta.url)), '..', 'web', 'app.js');

function lift(src: string, name: string): string {
  let head = src.indexOf(`function ${name}(`);
  assert.notEqual(head, -1, `${name}() is no longer in web/app.js`);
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

/** web/app.js send(), run against a stub page: what it drew, what it removed, what the box holds. */
async function runSend(fail: unknown, typedMeanwhile = '') {
  const body = lift(await readFile(APP, 'utf8'), 'send');
  const any: any = new Proxy(function () {}, { get: () => any, apply: () => any, set: () => true });
  const log: { kind: string; text: string; removed: boolean }[] = [];
  const input = { value: 'please fix the header' };
  const attached: unknown[] = [];
  const state = { sessionId: 's1', busy: false, sending: 0, sendingTo: null, sessionTaskStored: 'x' };
  const known: Record<string, unknown> = {
    input, attached, state, sendSeq: 0, uploading: new Set(),
    host: {
      api: async () => {
        input.value = typedMeanwhile;
        if (fail !== null) throw fail;
        return { ok: true };
      },
    },
    turn: (kind: string, _who: string, text: string) => {
      const el = { kind, text, removed: false, remove() { el.removed = true; } };
      log.push(el);
      return el;
    },
    ensureSession: async () => 's1',
    clearAttachments: () => undefined,
  };
  const scope = new Proxy(known, {
    has: (_t, k) => typeof k === 'string' && !(k in globalThis),
    get: (t, k) => (typeof k !== 'string' ? undefined : k in t ? t[k] : any),
    set: (t, k, v) => ((t as Record<string, unknown>)[k as string] = v, true),
  });
  const fn = new Function('scope', `with (scope) { ${body}\nreturn send; }`)(scope) as () => Promise<boolean>;
  const ok = await fn();
  return { ok, log, box: input.value };
}

test('a refused message: its words back in the box, its bubble gone', async () => {
  const refused = Object.assign(new Error('Senka is restarting to load new code'), { status: 500 });
  const r = await runSend(refused);
  assert.equal(r.ok, false);
  assert.equal(r.box, 'please fix the header', 'the words are back');
  const bubble = r.log.find((e) => e.kind === 'user')!;
  assert.equal(bubble.removed, true, 'the bubble is taken back with them');
  assert.ok(r.log.some((e) => e.kind === 'trace' && /back in the box/.test(e.text)), 'and that is said');
});

test('refused while something new was typed: the new text stays, and so does the bubble', async () => {
  const refused = Object.assign(new Error('no'), { status: 500 });
  const r = await runSend(refused, 'something new');
  assert.equal(r.box, 'something new', 'never typed over');
  assert.equal(r.log.find((e) => e.kind === 'user')!.removed, false, 'the words are not back, so the bubble stays');
});

test('a broken connection is not a refusal: nothing is given back to send twice', async () => {
  const r = await runSend(new TypeError('Failed to fetch'));
  assert.equal(r.box, '');
  assert.equal(r.log.find((e) => e.kind === 'user')!.removed, false);
});

test('the restart pill beside Senka follows the daemon status', async () => {
  const body = lift(await readFile(APP, 'utf8'), 'refreshStatus');
  const any: any = new Proxy(function () {}, { get: () => any, apply: () => any, set: () => true });
  const line = { hidden: true, textContent: '', title: '' };
  let status: unknown = { lang: 'sr', restart: { available: true, pending: { since: 'x', waitingFor: ['1 session(s) running'] } } };
  const known: Record<string, unknown> = {
    host: { api: async () => status },
    state: { sessions: [], running: new Set(), lang: 'sr' },
    $: (sel: string) => (sel === '[data-restart-wait]' ? line : any),
    tr: (_en: string, sr: string) => sr,
  };
  const scope = new Proxy(known, {
    has: (_t, k) => typeof k === 'string' && !(k in globalThis),
    get: (t, k) => (typeof k !== 'string' ? undefined : k in t ? t[k] : any),
    set: (t, k, v) => ((t as Record<string, unknown>)[k as string] = v, true),
  });
  const fn = new Function('scope', `with (scope) { ${body}\nreturn refreshStatus; }`)(scope) as () => Promise<void>;
  await fn();
  assert.equal(line.hidden, false, 'shown while a restart waits');
  assert.equal(line.textContent, 'Čeka restart');
  assert.match(line.title, /sačuvana/);
  status = { lang: 'sr', restart: { available: true, pending: null } };
  await fn();
  assert.equal(line.hidden, true, 'gone once Senka is back');
});
