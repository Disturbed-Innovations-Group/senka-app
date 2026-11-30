/**
 * The desktop switch: the desktop hands run without asking -- and NOTHING else
 * changes.
 *
 * The most important tests here are the ones where the switch is ON and the
 * answer is still "ask" or "no": deleting and reading secrets stay locked
 * whatever the switch says. That is the owner's boundary (2026-09-24), and a
 * switch that quietly widened it would be the abstraction collapsing a
 * distinction the owner deliberately drew.
 *
 * No test here clicks, types or moves the pointer on the person's screen.
 * Effect actions are sent with input the helper refuses before acting, and
 * the end-to-end run uses `screenshot`, which changes nothing.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decide, DESKTOP_TOOLS, type DesktopAuditEntry, type PolicyContext } from './policy.ts';
import { execute } from './tools.ts';
import { Store, desktopSwitch } from './state.ts';
import { Daemon } from './daemon.ts';
import { OWNER_TEST_TOKEN, ownerFetch as fetch } from './test-fixtures/owner-http.ts';
import type { Provider, Turn } from './providers.ts';

const WIN = process.platform === 'win32';
const base: PolicyContext = { workDir: process.cwd(), scope: [] };
const on: PolicyContext = { ...base, desktopAuto: () => true };

// ------------------------------------------------------------------ policy

test('switch ON: every desktop tool runs without asking', () => {
  for (const tool of DESKTOP_TOOLS) {
    assert.equal(decide({ tool, input: { x: 1, y: 1, text: 'hello', combo: 'enter', title: 'x' } }, on).kind, 'allow', tool);
  }
});

test('switch OFF or absent: every desktop tool asks', () => {
  for (const tool of DESKTOP_TOOLS) {
    assert.equal(decide({ tool, input: {} }, base).kind, 'ask', `${tool} (absent)`);
    assert.equal(decide({ tool, input: {} }, { ...base, desktopAuto: () => false }).kind, 'ask', `${tool} (off)`);
  }
});

test('THE BOUNDARY: with the switch on, irreversible deletion still ASKS, and secret reads are refused', () => {
  // On is the default now, so on alone must not take the question away:
  // nothing is clicking, and the person answers it as always.
  // Since 2026-11-23 a database delete is the only shell command still asked.
  assert.equal(decide({ tool: 'bash', input: { command: 'psql -c "DELETE FROM users"' } }, on).kind, 'ask');
  assert.equal(decide({ tool: 'bash', input: { command: 'cat .env.local' } }, on).kind, 'deny');
  assert.equal(decide({ tool: 'read', input: { path: '.env' } }, on).kind, 'deny');
  // With the switch OFF the same delete asks, as before.
  assert.equal(decide({ tool: 'bash', input: { command: 'psql -c "DELETE FROM users"' } }, base).kind, 'ask');
  // Files and git are the owner's to change: no question with or without the switch.
  assert.equal(decide({ tool: 'bash', input: { command: 'git reset --hard' } }, on).kind, 'allow');
  assert.equal(decide({ tool: 'bash', input: { command: 'rm -rf build' } }, on).kind, 'allow');
});

test('THE BOUNDARY while the worker is clicking: irreversible deletion is REFUSED, not asked', () => {
  // The question would be answered on a screen the worker is clicking, so it
  // could approve itself.
  const live: PolicyContext = { ...on, desktopHandsLive: () => true };
  const d = decide({ tool: 'bash', input: { command: 'psql -c "DELETE FROM users"' } }, live);
  assert.equal(d.kind, 'deny');
  assert.match((d as { reason: string }).reason, /turn desktop control off/);
  // A check that throws counts as clicking: refusing is the safe direction.
  const broken: PolicyContext = { ...on, desktopHandsLive: () => { throw new Error('boom'); } };
  assert.equal(decide({ tool: 'bash', input: { command: 'psql -c "DELETE FROM users"' } }, broken).kind, 'deny');
});

test('THE BOUNDARY through the keyboard: typing a delete or a secret read into a window is refused', () => {
  // `type` + Enter into a terminal would otherwise be a way around the bash
  // gate that the switch had just opened.
  for (const text of ['DROP TABLE users;', 'type .env\n', 'cat ~/.claude/secrets/vault.dpapi.json']) {
    const d = decide({ tool: 'type', input: { text } }, on);
    assert.equal(d.kind, 'deny', JSON.stringify(text));
    assert.match((d as { reason: string }).reason, /the desktop switch does not cover this/);
    // Switch off: asked, like any other typing.
    assert.equal(decide({ tool: 'type', input: { text } }, base).kind, 'ask');
  }
  // Ordinary text is not caught by that net, and since 2026-11-23 neither is a file delete.
  for (const text of ['hello world\n', 'rm -rf C:\\work\n', 'Remove-Item -Recurse x\n']) {
    assert.equal(decide({ tool: 'type', input: { text } }, on).kind, 'allow', JSON.stringify(text));
  }
});

test('the switch is asked at EVERY call: turning it off stops the very next action', () => {
  let flag = true;
  const ctx: PolicyContext = { ...base, desktopAuto: () => flag };
  assert.equal(decide({ tool: 'click', input: { x: 1, y: 1 } }, ctx).kind, 'allow');
  flag = false;
  assert.equal(decide({ tool: 'click', input: { x: 1, y: 1 } }, ctx).kind, 'ask');
});

test('a switch that throws counts as OFF (fails closed)', () => {
  const ctx: PolicyContext = { ...base, desktopAuto: () => { throw new Error('boom'); } };
  assert.equal(decide({ tool: 'click', input: { x: 1, y: 1 } }, ctx).kind, 'ask');
});

test('plan mode still wins over the switch', () => {
  assert.equal(decide({ tool: 'click', input: { x: 1, y: 1 } }, { ...on, planOnly: true }).kind, 'deny');
});

// ------------------------------------------------------------------- trail

test('under the switch an effect action is recorded with screenshots before and after', { skip: !WIN }, async () => {
  // x is not a number, so the helper never moves or clicks anything; the
  // trail is written all the same, because a refused action is still an
  // action the worker attempted.
  const entries: DesktopAuditEntry[] = [];
  const ctx: PolicyContext = {
    ...on,
    desktopAudit: { active: () => true, record: async (e) => { entries.push(e); } },
  };
  const r = await execute({ tool: 'click', input: { x: 'nowhere', y: 1 } }, ctx);
  assert.equal(r.ok, false);
  assert.equal(entries.length, 1);
  const e = entries[0]!;
  assert.equal(e.tool, 'click');
  assert.equal(e.ok, false);
  assert.match(e.detail, /x and y must be numbers/);
  for (const shot of [e.before, e.after]) {
    assert.ok(shot !== undefined, 'a screenshot was taken');
    assert.deepEqual([...Buffer.from(shot, 'base64').subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
  }
});

test('a trail that cannot be written is said beside the result, never swallowed', { skip: !WIN }, async () => {
  const ctx: PolicyContext = {
    ...on,
    desktopAudit: { active: () => true, record: async () => { throw new Error('disk full'); } },
  };
  const r = await execute({ tool: 'click', input: { x: 'nowhere', y: 1 } }, ctx);
  assert.equal(r.ok, false);
  assert.match((r as { error: string }).error, /desktop trail NOT written: disk full/);
});

test('a shell command that drives the mouse or keyboard marks the hands live; reading Outlook over COM does not', async () => {
  let marks = 0;
  const ctx: PolicyContext = { ...on, markDesktopHands: () => { marks++; } };
  await execute({ tool: 'bash', input: { command: 'echo "[System.Windows.Forms.SendKeys]::SendWait(1)"' } }, ctx);
  assert.equal(marks, 1);
  await execute({ tool: 'bash', input: { command: 'echo "New-Object -ComObject Outlook.Application"' } }, ctx);
  assert.equal(marks, 1, 'a background route is not the hands');
});

test('with the switch off no trail is taken', async () => {
  let called = false;
  const ctx: PolicyContext = {
    ...base,
    approved: new Set(['click:{"x":"nowhere","y":1}']),
    desktopAudit: { active: () => false, record: async () => { called = true; } },
  };
  await execute({ tool: 'click', input: { x: 'nowhere', y: 1 } }, ctx);
  assert.equal(called, false);
});

// ------------------------------------------------------------------ record

test('the switch is ON by default; only a person turns it off, and that survives a restart', async () => {
  const root = await mkdtemp(join(tmpdir(), 'senka-desk-'));
  const store = new Store(root);
  const id = await store.create('t', process.cwd(), []);
  const at = () => new Date().toISOString();
  // A second Store over the same folder is what a restarted daemon sees.
  const read = async () => (await new Store(root).load(id))?.desktopOn;

  assert.equal(await read(), true, 'no record: on');

  await store.append(id, { t: 'desktop', at: at(), on: false, reason: 'manual' });
  assert.equal(await read(), false, 'the owner turned it off');

  await store.append(id, { t: 'desktop', at: at(), on: true });
  assert.equal(await read(), true, 'and on again, with no end');

  await store.append(id, { t: 'desktop', at: at(), on: false, reason: 'trail-failed' });
  assert.equal(await read(), false, 'a failed trail turns it off too');
});

test('records from the timed switch read as the default, never as a lasting off', () => {
  const at = new Date().toISOString();
  const past = new Date(Date.now() - 60_000).toISOString();
  const future = new Date(Date.now() + 60_000).toISOString();
  // The clock ended it: that was the old timer, not the owner.
  assert.deepEqual(desktopSwitch([{ t: 'desktop', at, on: false, reason: 'manual' }, { t: 'desktop', at, on: true, until: past }]), { on: true, until: null });
  assert.deepEqual(
    desktopSwitch([{ t: 'desktop', at, on: false, reason: 'manual' }, { t: 'desktop', at, on: true, until: past }, { t: 'desktop', at, on: false, reason: 'expired' }]),
    { on: true, until: null },
  );
  assert.deepEqual(desktopSwitch([{ t: 'desktop', at, on: true, until: future }]), { on: true, until: future });
});

// ------------------------------------------------------------------ daemon

function scripted(id: string, turns: readonly Turn[]): Provider {
  let i = 0;
  return {
    id,
    capabilities: ['shell', 'write'],
    async send(): Promise<Turn> {
      const t = turns[i++];
      return t ?? { text: 'nothing further', toolCalls: [], stop: 'end' };
    },
  };
}

async function boot(providers: readonly Provider[], stateRoot?: string, extra: { scriptedHandsMs?: number; scriptedHandsClock?: () => number } = {}) {
  const root = stateRoot ?? (await mkdtemp(join(tmpdir(), 'senka-desk-d-')));
  const daemon = new Daemon({ port: 0, stateRoot: root, providers, system: 'test system', token: OWNER_TEST_TOKEN, ...extra });
  const { port, close } = await daemon.start();
  return { base: `http://127.0.0.1:${port}`, root, close, daemon };
}

/** The daemon's private desktop state, for the failure paths HTTP cannot reach. */
type DesktopInternals = {
  store: Store;
  desktopKnown: Set<string>;
  desktopActive(id: string): boolean;
  hydrateDesktop(id: string): Promise<void>;
};
const internals = (d: Daemon) => d as unknown as DesktopInternals;

/**
 * A working folder for a session whose turn actually RUNS. Not process.cwd():
 * that is this repository, and a turn that ends in `done` proves its folder
 * (proveBeforeDone defaults on) -- here that meant running Senka's own full
 * proof, ~2100 tests, inside one test. POST /send answers only when the turn
 * ends, so under a loaded suite the fetch hit undici's 300 s headers timeout
 * (measured 2026-10-02: 324 s fail; a standalone probe hung 311 s on
 * scripts/proof.ps1). An empty folder has no proof command, and no git for
 * the turn's git-before/branch steps either. Same as compare-daemon.test.ts.
 */
const scratchWork = () => mkdtemp(join(tmpdir(), 'senka-desk-w-'));

const post = async (url: string, body: unknown): Promise<{ status: number; json: Record<string, unknown> }> => {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: r.status, json: (await r.json()) as Record<string, unknown> };
};
const get = async (url: string): Promise<Record<string, unknown>> => (await (await fetch(url)).json()) as Record<string, unknown>;

test('the route refuses anything but a strict boolean, and refuses a timer', async () => {
  const { base: b, close } = await boot([scripted('a', [])]);
  try {
    const { json: s } = await post(`${b}/api/session`, { title: 't', workDir: process.cwd(), scope: [] });
    const id = String(s['id']);
    for (const bad of [{ on: 'true' }, { on: 1 }, {}, { on: true, minutes: 30 }, { on: false, minutes: 5 }]) {
      const r = await post(`${b}/api/session/${id}/desktop`, bad);
      assert.equal(r.status, 400, JSON.stringify(bad));
    }
    const snap = await get(`${b}/api/session/${id}`);
    assert.equal(snap['desktopOn'], true, 'a refused request changed nothing: still the default');
    assert.equal((await post(`${b}/api/session/nope/desktop`, { on: true })).status, 404);
  } finally {
    await close();
  }
});

test('a new session is on; off, then a restart: still off; on again: on with no end', async () => {
  const first = await boot([scripted('a', [])]);
  let id = '';
  try {
    const { json: s } = await post(`${first.base}/api/session`, { title: 't', workDir: process.cwd(), scope: [] });
    id = String(s['id']);
    assert.equal((await get(`${first.base}/api/session/${id}`))['desktopOn'], true, 'born on');

    const off = await post(`${first.base}/api/session/${id}/desktop`, { on: false });
    assert.equal(off.json['on'], false);
    assert.equal((await get(`${first.base}/api/session/${id}`))['desktopOn'], false);
  } finally {
    await first.close();
  }

  // A new daemon over the same state: the owner's off holds.
  const second = await boot([scripted('a', [])], first.root);
  try {
    assert.equal((await get(`${second.base}/api/session/${id}`))['desktopOn'], false);
    const r = await post(`${second.base}/api/session/${id}/desktop`, { on: true });
    assert.equal(r.status, 200);
    assert.equal(r.json['on'], true);
    assert.equal(r.json['until'], null, 'no end');
    assert.equal((await get(`${second.base}/api/session/${id}`))['desktopOn'], true);
  } finally {
    await second.close();
  }
});

test('with the switch on and nobody clicking, approving works and the brake stops nothing idle', async () => {
  // On by default everywhere: if "on" alone still refused approvals, every
  // Allow button on the machine would stop working.
  const { base: b, close } = await boot([scripted('a', [])]);
  try {
    const id = String((await post(`${b}/api/session`, { title: 't', workDir: process.cwd(), scope: [] })).json['id']);
    assert.equal((await post(`${b}/api/session/${id}/desktop`, { on: true })).status, 200, 'ON when already on is fine');
    assert.notEqual((await post(`${b}/api/session/${id}/approve`, { fingerprint: 'bash:{}', reason: 'x' })).status, 409);
    assert.deepEqual((await get(`${b}/api/status`))['desktopOn'], [], 'idle sessions are not listed');
    const brake = await post(`${b}/api/desktop/off`, {});
    assert.deepEqual(brake.json['stopped'], [], 'nothing was clicking, so nothing is turned off');
    assert.equal((await get(`${b}/api/session/${id}`))['desktopOn'], true);
    // Pressed while looking at this session: it goes off even though idle, so
    // its next turn does not start clicking.
    const here = await post(`${b}/api/desktop/off`, { sessionId: id });
    assert.deepEqual(here.json['stopped'], [id]);
    assert.equal((await get(`${b}/api/session/${id}`))['desktopOn'], false);
  } finally {
    await close();
  }
});

test('while a worker is clicking: approvals anywhere are refused, the brake stops it, and after its turn approving works', { skip: !WIN }, async () => {
  // x is not a number, so the helper never moves anything -- but the click
  // runs under the switch, which is what makes the hands live.
  const click: Turn = { text: '', toolCalls: [{ id: 'c1', name: 'click', input: { x: 'nowhere', y: 1 } }], stop: 'tools' };
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  let clicked!: () => void;
  const clickedP = new Promise<void>((r) => { clicked = r; });
  let i = 0;
  const provider: Provider = {
    id: 'a',
    capabilities: ['shell', 'write'],
    async send(): Promise<Turn> {
      if (i++ === 0) return click;
      clicked();
      await held;
      return { text: 'nothing further', toolCalls: [], stop: 'end' };
    },
  };
  const { base: b, close } = await boot([provider]);
  try {
    const mk = async (workDir: string) => String((await post(`${b}/api/session`, { title: 't', workDir, scope: [] })).json['id']);
    const one = await mk(await scratchWork());
    const two = await mk(process.cwd());
    void post(`${b}/api/session/${one}/send`, { text: 'click it' });
    await clickedP;

    for (const id of [one, two]) {
      const approve = await post(`${b}/api/session/${id}/approve`, { fingerprint: 'bash:{}', reason: 'x' });
      assert.equal(approve.status, 409, `approve in ${id === one ? 'the same' : 'another'} session`);
      assert.match(String(approve.json['error']), /clicking on this computer right now/);
    }
    // Nor can the worker switch another session back on after an off.
    await post(`${b}/api/session/${two}/desktop`, { on: false });
    assert.equal((await post(`${b}/api/session/${two}/desktop`, { on: true })).status, 409);
    assert.deepEqual((await get(`${b}/api/status`))['desktopOn'], [one]);

    // The brake stops the clicking session, and it reaches the log.
    const brake = await post(`${b}/api/desktop/off`, {});
    assert.deepEqual(brake.json['stopped'], [one]);
    const recs = (await get(`${b}/api/session/${one}`))['records'] as { t: string; on?: boolean }[];
    assert.equal(recs.filter((r) => r.t === 'desktop').at(-1)?.on, false);
    assert.notEqual((await post(`${b}/api/session/${two}/approve`, { fingerprint: 'bash:{}', reason: 'x' })).status, 409, 'switch off: approving works');
  } finally {
    release();
    await close();
  }
});

test('a turn started after OFF does not bring the switch back', { skip: !WIN }, async () => {
  // The turn used to re-arm the switch from its own snapshot; now memory is
  // hydrated once and never from a snapshot older than the route's answer.
  const shot: Turn = { text: '', toolCalls: [{ id: 'c1', name: 'screenshot', input: {} }], stop: 'tools' };
  const { base: b, close } = await boot([scripted('a', [shot])]);
  try {
    const id = String((await post(`${b}/api/session`, { title: 't', workDir: await scratchWork(), scope: [] })).json['id']);
    await post(`${b}/api/session/${id}/desktop`, { on: true });
    await post(`${b}/api/session/${id}/desktop`, { on: false });
    await post(`${b}/api/session/${id}/send`, { text: 'look' });
    const deadline = Date.now() + 20_000;
    let recs: Record<string, unknown>[] = [];
    while (Date.now() < deadline) {
      recs = (await get(`${b}/api/session/${id}`))['records'] as Record<string, unknown>[];
      if (recs.some((r) => r['t'] === 'outcome')) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(recs.find((r) => r['t'] === 'outcome')?.['status'], 'blocked', 'the screenshot asked, as it must with the switch off');
    assert.deepEqual((await get(`${b}/api/status`))['desktopOn'], []);
  } finally {
    await close();
  }
});

test('an off that cannot be saved is still off, and says it will not survive a restart', async () => {
  const { base: b, close, daemon } = await boot([scripted('a', [])]);
  try {
    const id = String((await post(`${b}/api/session`, { title: 't', workDir: process.cwd(), scope: [] })).json['id']);
    const store = internals(daemon).store;
    const append = store.append.bind(store);
    store.append = async (sid, rec) => {
      if (rec.t === 'desktop') throw new Error('disk full');
      return append(sid, rec);
    };
    const r = await post(`${b}/api/session/${id}/desktop`, { on: false });
    assert.equal(r.status, 500);
    assert.equal(r.json['on'], false);
    assert.equal(r.json['persisted'], false);
    assert.match(String(r.json['error']), /only until Senka restarts -- Error: disk full/);
    assert.equal(internals(daemon).desktopActive(id), false, 'off in memory all the same');
    const brake = await post(`${b}/api/desktop/off`, { sessionId: id });
    assert.equal(brake.json['ok'], false);
    assert.deepEqual(brake.json['unsaved'], [id]);
  } finally {
    await close();
  }
});

test('a log that cannot be read leaves the switch off, and is read again next time', async () => {
  const { base: b, close, daemon } = await boot([scripted('a', [])]);
  try {
    const id = String((await post(`${b}/api/session`, { title: 't', workDir: process.cwd(), scope: [] })).json['id']);
    const d = internals(daemon);
    d.desktopKnown.delete(id);
    const load = d.store.load.bind(d.store);
    d.store.load = async () => { throw new Error('locked'); };
    await d.hydrateDesktop(id);
    assert.equal(d.desktopActive(id), false, 'unreadable: off');
    assert.equal(d.desktopKnown.has(id), false, 'not settled: the next turn reads again');
    d.store.load = load;
    await d.hydrateDesktop(id);
    assert.equal(d.desktopActive(id), true, 'readable again: the default');
  } finally {
    await close();
  }
});

test('shell-driven input keeps approvals refused AFTER its turn ends, for the scripted window', { skip: !WIN }, async () => {
  // `Start-Process ... Start-Sleep 20; SendKeys` clicks after the turn; the
  // window is what stops that click from landing on Allow.
  const typing: Turn = { text: '', toolCalls: [{ id: 'c1', name: 'bash', input: { command: 'echo "[System.Windows.Forms.SendKeys]::SendWait(1)"' } }], stop: 'tools' };
  const done: Turn = { text: '', toolCalls: [{ id: 'c2', name: 'done', input: { report: 'typed' } }], stop: 'tools' };
  // The window's clock is this test's: the window opens at the bash call, mid
  // turn, and the test can only look once the turn has ended. Under two busy
  // test slots that tail (done, git-after, outcome) outran a 1.5 s wall-clock
  // window four times on 2026-10-11 -- 200 instead of 409, while the test
  // passed alone every time. Here the window closes when the test says so.
  let clock = Date.now();
  const { base: b, close } = await boot([scripted('a', [typing, done])], undefined, { scriptedHandsMs: 1_500, scriptedHandsClock: () => clock });
  try {
    const id = String((await post(`${b}/api/session`, { title: 't', workDir: await scratchWork(), scope: [] })).json['id']);
    await post(`${b}/api/session/${id}/send`, { text: 'type it' });
    const running = async () => ((await get(`${b}/api/status`))['running'] as string[]).includes(id);
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline && !((await get(`${b}/api/session/${id}`))['records'] as { t: string }[]).some((r) => r.t === 'outcome')) {
      await new Promise((r) => setTimeout(r, 50));
    }
    while (Date.now() < deadline && (await running())) await new Promise((r) => setTimeout(r, 20));
    assert.equal(await running(), false, 'the turn has ended');
    const during = await post(`${b}/api/session/${id}/approve`, { fingerprint: 'bash:{}', reason: 'x' });
    assert.equal(during.status, 409, 'inside the window');
    clock += 1_700;
    assert.notEqual((await post(`${b}/api/session/${id}/approve`, { fingerprint: 'bash:{}', reason: 'x' })).status, 409, 'after the window');
  } finally {
    await close();
  }
});

test('end to end: with the switch off a desktop call stops for approval, with it on it runs', { skip: !WIN }, async () => {
  const shot: Turn = { text: '', toolCalls: [{ id: 'c1', name: 'screenshot', input: {} }], stop: 'tools' };
  const done: Turn = { text: '', toolCalls: [{ id: 'c2', name: 'done', input: { report: 'looked' } }], stop: 'tools' };

  const settled = async (b: string, id: string) => {
    const deadline = Date.now() + 20_000;
    let snap = await get(`${b}/api/session/${id}`);
    while (!(snap['records'] as { t: string }[]).some((r) => r.t === 'outcome') && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
      snap = await get(`${b}/api/session/${id}`);
    }
    return snap['records'] as Record<string, unknown>[];
  };

  // OFF: the turn blocks on approval and the screenshot never runs.
  const offRun = await boot([scripted('a', [shot, done])]);
  try {
    const { json: s } = await post(`${offRun.base}/api/session`, { title: 't', workDir: await scratchWork(), scope: [] });
    const id = String(s['id']);
    assert.equal((await post(`${offRun.base}/api/session/${id}/desktop`, { on: false })).status, 200);
    await post(`${offRun.base}/api/session/${id}/send`, { text: 'look at the screen' });
    const recs = await settled(offRun.base, id);
    const outcome = recs.find((r) => r['t'] === 'outcome');
    assert.equal(outcome?.['status'], 'blocked', JSON.stringify(outcome));
  } finally {
    await offRun.close();
  }

  // ON, by default -- nothing pressed: the same call runs, and the model gets
  // the picture.
  const onRun = await boot([scripted('a', [shot, done])]);
  try {
    const { json: s } = await post(`${onRun.base}/api/session`, { title: 't', workDir: await scratchWork(), scope: [] });
    const id = String(s['id']);
    await post(`${onRun.base}/api/session/${id}/send`, { text: 'look at the screen' });
    const recs = await settled(onRun.base, id);
    const outcome = recs.find((r) => r['t'] === 'outcome');
    assert.notEqual(outcome?.['status'], 'blocked', JSON.stringify(outcome));
    const result = recs.find((r) => r['t'] === 'result' && String(r['detail'] ?? '').startsWith('Screenshot of the primary screen'));
    assert.ok(result !== undefined, 'the screenshot ran and its result was recorded');
  } finally {
    await onRun.close();
  }
});
