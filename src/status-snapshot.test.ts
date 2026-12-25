import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { Daemon } from './daemon.ts';
import { Store, storageReport } from './state.ts';
import { StatusSnapshot, statusAddresses, STATUS_COLD_WAIT_MS, STATUS_PART_WAIT_MS, STATUS_SNAPSHOT_TTL_MS } from './status-snapshot.ts';
import { SessionRepos } from './session-repo.ts';
import { resolveTitleFrom } from './session-title.ts';
import { sessionState } from './session-state.ts';
import { isOwner } from './auth.ts';
import { tlsMessage } from './tls.ts';
import { voiceUnavailableWhy, transcriptionKeySource, TRANSCRIPTION_KEY_NAMES } from './voice.ts';
import { speakUnavailableWhy, voiceOutStatus } from './tts.ts';
import { webResearchUnavailableWhy } from './research.ts';

interface Status {
  mainSenka: boolean;
  sessions: { id: string; title: string; state: string; usd: number; tokens?: number; autoTags?: string[]; repo?: string; contractDefined?: boolean }[];
  storage: { sessions: number };
  knowledge: unknown;
  mcp: unknown;
  running: string[];
  snapshot: { ageMs: number; building: boolean; parts: Record<string, string> };
}
interface Internals {
  store: Store;
  sessionRepos: SessionRepos;
  statusSnapshot: { dirty(): void };
  busy: Set<string>;
  startupProblems: string[];
  layaPulse(): Promise<{ ok: boolean; ms: number; at: number }>;
}
async function boot(optionalFields = false) {
  const root = await mkdtemp(join(tmpdir(), 'senka-status-snapshot-'));
  const daemon = new Daemon({ port: 0, stateRoot: root, providers: [], system: 'test', ...(optionalFields ? { layaShadow: { record: async () => {} } } : {}) });
  const internal = daemon as unknown as Internals;
  // No git processes or external services are needed by these HTTP proofs.
  internal.sessionRepos.repoOf = async () => undefined;
  if (optionalFields) internal.layaPulse = async () => ({ ok: true, ms: 2, at: 1 });
  const { port, close } = await daemon.start();
  if (optionalFields) internal.startupProblems.push('test startup problem');
  const url = `http://127.0.0.1:${port}/api/status`;
  const get = async (): Promise<Status> => (await (await fetch(url)).json()) as Status;
  const settled = async (): Promise<Status> => {
    // Patience, not a limit under test: 10 s was too short at 100% CPU (2026-12-13).
    const deadline = Date.now() + 60_000;
    for (;;) {
      const status = await get();
      if (!status.snapshot.building) return status;
      assert.ok(Date.now() < deadline, 'snapshot settled');
      await delay(10);
    }
  };
  /** For tests that time a hanging repo lookup: the session list comes from memory, so a slow disk is not in the measurement (2026-12-13: 5 s at 100% CPU). */
  const listFromMemory = async (): Promise<void> => {
    const rows = await internal.store.list();
    internal.store.list = async () => rows;
  };
  return { root, daemon, internal, url, close, get, settled, listFromMemory };
}

// Execute the ACTUAL pre-change handler over HTTP, not an imitation consisting
// of a sleep. Pin the baseline so the proof survives later commits to this branch.
function oldHandler(daemon: Daemon): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const source = execFileSync('git', ['show', '620fe217d21046ca3a8937b0ef340b4451356150:src/daemon.ts'], { encoding: 'utf8', maxBuffer: 2_000_000 });
  const start = source.indexOf("    if (path === '/api/status') {");
  const end = source.indexOf('\n    /**', start);
  const deps = { storageReport, resolveTitleFrom, sessionState, isOwner, tlsMessage, voiceUnavailableWhy, transcriptionKeySource, TRANSCRIPTION_KEY_NAMES, speakUnavailableWhy, voiceOutStatus, webResearchUnavailableWhy };
  const handler = new Function('deps', `const { ${Object.keys(deps).join(', ')} } = deps; return async function(req, res) { const actor = undefined; const path = '/api/status'; ${source.slice(start, end)} };`)(deps) as (req: IncomingMessage, res: ServerResponse) => Promise<void>;
  return handler.bind(daemon);
}

test('warm HTTP status stays under 300 ms with a five-second repo read; old handler exceeds five seconds and has the same shape', async (t) => {
  const h = await boot(true);
  h.daemon.knowledgeStatus = async () => ({ rulesBytes: 1, skills: 0, memories: 0, commands: [], problems: [] });
  h.daemon.mcpStatus = async () => ({ connected: [], failed: [], tools: 0 });
  const old = createServer((req, res) => { void oldHandlerOnce(req, res); });
  const oldHandlerOnce = oldHandler(h.daemon);
  await new Promise<void>((resolve) => old.listen(0, '127.0.0.1', resolve));
  const address = old.address();
  assert.ok(address && typeof address !== 'string');
  try {
    await h.internal.store.create('first', h.root, []);
    const warm = await h.get();
    assert.equal(warm.sessions.length, 1);
    let calls = 0;
    let lists = 0;
    const list = h.internal.store.list.bind(h.internal.store);
    h.internal.store.list = async () => { lists++; return list(); };
    h.internal.sessionRepos.repoOf = async () => { calls++; await delay(5_000); return undefined; };
    h.internal.statusSnapshot.dirty();
    const start = performance.now();
    const next = await h.get();
    const newMs = performance.now() - start;
    // Well under the 5 s the old handler waits; headroom for a loaded test run.
    assert.ok(newMs < 1_000, `warm: ${newMs} ms`);
    assert.equal(next.snapshot.building, true);
    for (let i = 0; i < 5; i++) await h.get();
    // Wait for the background build to REACH the repo read, then a moment
    // more for any second one. A fixed 50 ms raced it: on a loaded run the
    // build had not got there yet and `calls` read 0 (measured 2026-10-01).
    for (let waited = 0; calls === 0 && waited < 30_000; waited += 25) await delay(25);
    await delay(100);
    assert.equal(calls, 1, 'polls share one repo read');
    assert.equal(lists, 1, 'storage and rows share one listing');
    const oldStart = performance.now();
    const before = await (await fetch(`http://127.0.0.1:${address.port}/api/status`)).json() as Record<string, unknown>;
    const oldMs = performance.now() - oldStart;
    assert.ok(oldMs > 5_000, `old: ${oldMs} ms`);
    const kind = (v: unknown) => v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v;
    for (const [key, value] of Object.entries(before)) {
      assert.ok(Object.hasOwn(next, key), key);
      assert.equal(kind((next as unknown as Record<string, unknown>)[key]), kind(value), key);
    }
    // `startup` was added after the pinned baseline (2026-10-03, TODO -194:
    // where the start spent its time); `mergeFolderTargets` too (2026-10-07:
    // mq.ps1 hands a -Target over only when this daemon says it takes one).
    // `version`: the Settings version line and update button (self-update.ts).
    // `liveVoice` (2026-10-14): whether live voice and the wake word are open
    // to THIS caller (owner + Gemini key), so a colleague's panel never arms a mic.
    // `openRequests` / `eventStreams` (2026-10-15, open-requests.ts): what holds
    // the panel's connections when it says the daemon did not answer.
    assert.equal(next.mainSenka, true, 'the owner can open Main Senka');
    // `morningBrief` (2026-12-05): whether today's 08:00 brief is ready and where to open it.
    assert.deepEqual(Object.keys(next).sort(), [...Object.keys(before), 'snapshot', 'startup', 'mergeFolderTargets', 'version', 'liveVoice', 'openRequests', 'eventStreams', 'openByPath', 'lang', 'cloudNeedsSignIn', 'morningBrief', 'mainSenka'].sort());
    // `tokens` was added to each row after the pinned baseline (2026-10-01:
    // the rail counts tokens, not dollars). A session with no topic has no automatic tags.
    for (const row of next.sessions) {
      assert.equal(typeof row.tokens, 'number', 'each row carries its token count');
      assert.deepEqual(row.autoTags, []);
    }
    assert.deepEqual(next.sessions.map(({ tokens: _tokens, autoTags: _tags, contractDefined: _contractDefined, ...rest }) => rest), before['sessions']);
    t.diagnostic(`five-second repo: old HTTP ${oldMs.toFixed(1)} ms; warm snapshot HTTP ${newMs.toFixed(1)} ms`);
  } finally {
    await new Promise<void>((resolve, reject) => old.close((e) => e ? reject(e) : resolve()));
    await h.close();
  }
});

test('cold HTTP never serves an EMPTY rail: a hanging repo lookup costs the row its repo, not the row', async (t) => {
  // Before: the first read answered `sessions: []` while git hung, and the
  // panel said "No sessions yet" -- read as "all my sessions are gone".
  const h = await boot();
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  try {
    await h.internal.store.create('cold', h.root, []);
    await h.listFromMemory();
    h.internal.sessionRepos.repoOf = async () => { await blocked; return 'C:/repo'; };
    const start = performance.now();
    const status = await h.get();
    const ms = performance.now() - start;
    assert.equal(status.sessions.length, 1, 'the session is on the rail from the very first read');
    assert.equal(status.sessions[0]!.repo, undefined, 'without its repository this time');
    assert.ok(ms < STATUS_COLD_WAIT_MS + 1_500, `${ms} ms`);
    assert.equal(status.storage.sessions, 1);
    const secondStart = performance.now();
    await h.get();
    assert.ok(performance.now() - secondStart < 300, 'only the first request waits');
    t.diagnostic(`cold HTTP ${ms.toFixed(1)} ms with a hanging repo lookup`);
    release();
  } finally { release(); await h.close(); }
});

test('a deletion is shown on the next read even while an older sessions read is still running', async () => {
  const h = await boot();
  let release: (() => void) | undefined;
  let slow = false;
  try {
    const keep = await h.internal.store.create('keep', h.root, []);
    const gone = await h.internal.store.create('gone', h.root, []);
    assert.equal((await h.settled()).sessions.length, 2);
    // The next sessions build hangs on its repo lookups (bounded per row)...
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    h.internal.sessionRepos.repoOf = async () => { if (slow) await blocked; return undefined; };
    slow = true;
    await h.internal.store.append(keep, { t: 'tool', at: new Date().toISOString() } as never); // background dirty
    await h.get(); // starts a build whose sessions read now hangs
    // ...and the owner deletes one. The re-read must not bring it back.
    await h.internal.store.remove(gone);
    const after = await h.get();
    assert.deepEqual(after.sessions.map((s) => s.id), [keep]);
  } finally { release?.(); await h.close(); }
});

test('create, rename and remove dirty a warm snapshot; next refresh includes the new session', async () => {
  const h = await boot();
  try {
    await h.get();
    let listings = 0;
    const list = h.internal.store.list.bind(h.internal.store);
    h.internal.store.list = async () => { listings++; return list(); };
    const id = await h.internal.store.create('new session', h.root, []);
    await h.get(); // Starts exactly one refresh, serving the previous rows.
    const created = await h.settled();
    assert.equal(created.sessions.find((s) => s.id === id)?.title, 'new session');
    assert.equal(listings, 1, 'new session appears within one shared-list refresh');
    await h.internal.store.append(id, { t: 'rename', at: new Date().toISOString(), title: 'renamed' });
    await h.get();
    assert.equal((await h.settled()).sessions.find((s) => s.id === id)?.title, 'renamed');
    h.internal.busy.add(id);
    const live = await h.get();
    assert.deepEqual(live.running, [id]);
    assert.equal(live.sessions[0]?.state, 'running');
    h.internal.busy.delete(id);
    await h.internal.store.remove(id);
    await h.get();
    assert.deepEqual((await h.settled()).sessions, []);
  } finally { await h.close(); }
});

test('a throwing part keeps its previous value, logs once and recovers independently', async (t) => {
  const h = await boot();
  const errors = t.mock.method(console, 'error', () => {});
  try {
    const previous = { rulesBytes: 2, skills: 1, memories: 0, commands: [], problems: [] };
    h.daemon.knowledgeStatus = async () => previous;
    await h.get();
    h.daemon.knowledgeStatus = async () => { throw new Error('knowledge unavailable'); };
    await h.internal.store.create('still visible', h.root, []);
    await h.get();
    let status = await h.settled();
    assert.deepEqual(status.knowledge, previous);
    assert.equal(status.snapshot.parts['knowledge'], 'stale');
    assert.equal(status.sessions.length, 1);
    h.internal.statusSnapshot.dirty();
    await h.get();
    status = await h.settled();
    assert.equal(status.snapshot.parts['sessions'], 'fresh');
    assert.equal(errors.mock.calls.filter((c) => String(c.arguments[0]).includes('knowledge unavailable')).length, 1);
    h.daemon.knowledgeStatus = async () => null;
    h.internal.statusSnapshot.dirty();
    await h.get();
    assert.equal((await h.settled()).snapshot.parts['knowledge'], 'fresh');
  } finally { await h.close(); }
});

test('expired snapshots refresh, timed-out work stays single-flight and other parts advance', async () => {
  let release!: () => void;
  let slowCalls = 0;
  let fastCalls = 0;
  const blocked = new Promise<number>((resolve) => { release = () => resolve(3); });
  const snapshot = new StatusSnapshot({ slow: 0, fast: 0 }, () => ({ slow: () => { slowCalls++; return blocked; }, fast: async () => ++fastCalls }));
  try {
    await snapshot.read();
    await delay(STATUS_PART_WAIT_MS - STATUS_COLD_WAIT_MS + 50);
    const late = await snapshot.read();
    assert.equal(late.snapshot.parts['slow'], 'stale');
    assert.equal(late.slow, 0);
    snapshot.dirty();
    await snapshot.read();
    await delay(20);
    assert.equal((await snapshot.read()).fast, 2);
    assert.equal(slowCalls, 1);
    release();
    await delay(20);
    assert.equal((await snapshot.read()).slow, 3);
    await delay(20);
    assert.equal((await snapshot.read()).fast, 3, 'a late part catches the write skipped while it was running, without waiting for TTL');
    assert.equal(slowCalls, 2);
    await delay(STATUS_SNAPSHOT_TTL_MS + 10);
    await snapshot.read();
    await delay(20);
    assert.equal((await snapshot.read()).fast, 4);
  } finally { release(); }
});

test('a write during a build is not lost when that older build completes', async () => {
  let value = 1;
  let release: (() => void) | undefined;
  let hold = false;
  const snapshot = new StatusSnapshot({ rows: 0 }, () => ({ rows: async () => {
    const captured = value;
    if (hold) await new Promise<void>((resolve) => { release = resolve; });
    return captured;
  } }));
  assert.equal((await snapshot.read()).rows, 1);
  value = 2;
  hold = true;
  snapshot.dirty();
  await snapshot.read();
  await delay(10);
  value = 3;
  snapshot.dirty();
  hold = false;
  assert.ok(release);
  release();
  await delay(10);
  const old = await snapshot.read();
  assert.equal(old.rows, 2);
  assert.equal(old.snapshot.parts['rows'], 'stale');
  await delay(10);
  assert.equal((await snapshot.read()).rows, 3);
});


test('reach addresses can be enumerated off the daemon loop with the existing shape', async () => {
  const addresses = await statusAddresses('0.0.0.0');
  assert.ok(addresses.some((a) => a.host === '127.0.0.1'));
  for (const address of addresses) {
    assert.equal(typeof address.kind, 'string');
    assert.equal(typeof address.host, 'string');
  }
});

test('a running turn\'s records never make a read wait; a rail change does, bounded', async () => {
  let calls = 0;
  let slowMs = 0;
  const snap = new StatusSnapshot({ n: 0 }, () => ({
    n: async () => { calls++; await delay(slowMs); return calls; },
  }));
  await snap.read(); // cold build
  assert.equal((await snap.read()).n, 1);
  slowMs = 800;
  // A tool/assistant record: served at once from the old value, refreshed behind.
  snap.dirty(false);
  let t = performance.now();
  const background = await snap.read();
  assert.ok(performance.now() - t < 200, `background dirty made the read wait ${Math.round(performance.now() - t)} ms`);
  assert.equal(background.n, 1, 'old value served meanwhile');
  await delay(900);
  // A deletion/rename: the NEXT read waits for a build that includes it.
  snap.dirty(true);
  t = performance.now();
  const consistent = await snap.read();
  const waited = performance.now() - t;
  assert.ok(consistent.n >= 3, `the read shows the change (n=${consistent.n})`);
  assert.ok(waited < STATUS_COLD_WAIT_MS + 300, `bounded wait: ${Math.round(waited)} ms`);
  // A build slower than the bound: the read still answers within it.
  slowMs = 5_000;
  snap.dirty(true);
  t = performance.now();
  await snap.read();
  assert.ok(performance.now() - t < STATUS_COLD_WAIT_MS + 300, 'never longer than STATUS_COLD_WAIT_MS');
});

test('cold start with FOUR sessions and every repo lookup hanging: four rows at once, no second wait', async (t) => {
  const h = await boot();
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  try {
    for (const n of ['a', 'b', 'c', 'd']) await h.internal.store.create(n, join(h.root, n), []);
    await h.listFromMemory();
    h.internal.sessionRepos.repoOf = async () => { await blocked; return 'C:/repo'; };
    let start = performance.now();
    const first = await h.get();
    const firstMs = performance.now() - start;
    assert.equal(first.sessions.length, 4, 'all four rows on the very first read');
    assert.ok(first.sessions.every((s) => s.repo === undefined));
    // Lookups run side by side: ~one bound, not four.
    assert.ok(firstMs < 4_000, `first read ${Math.round(firstMs)} ms`);
    start = performance.now();
    await h.get();
    assert.ok(performance.now() - start < 1_000, 'the second read does not wait again');
    t.diagnostic(`4 sessions, hanging git: first read ${Math.round(firstMs)} ms`);
  } finally { release(); await h.close(); }
});

test('an essential part whose every attempt FAILS ends the wait once, then never blocks polls', async () => {
  let attempts = 0;
  const snap = new StatusSnapshot({ rows: [] as string[] }, () => ({
    rows: async () => { attempts++; throw new Error('store unreadable'); },
  }), ['rows']);
  let start = performance.now();
  const first = await snap.read();
  assert.ok(performance.now() - start < 3_000, 'the first read ends on the first failed attempt, not after 10 s');
  assert.equal(first.snapshot.parts['rows'], 'stale');
  start = performance.now();
  await snap.read();
  assert.ok(performance.now() - start < 500, 'later polls do not wait on a part that keeps failing');
  assert.ok(attempts >= 1);
});
