/**
 * The three fixes of 2026-11-21 (session cf5a3257: a worker grepped Senka's
 * whole state folder for 10 minutes on its own, the command was killed, and
 * the owner was told nothing):
 *
 *   1. a session that works with the Stvorio Copilot reads only its own places
 *      (policy.ts readFence), and `copilot_log` reads its folder's Copilot
 *      session -- that one and no other;
 *   2. a command still stops at its limit, a background job does not;
 *   3. a timeout, an error, a restart and a Stop each leave a visible line in
 *      the session (interruption.ts), naming how long the command had run.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Daemon } from './daemon.ts';
import { Store } from './state.ts';
import { decide, type PolicyContext } from './policy.ts';
import { execute } from './tools.ts';
import { BackgroundProcs, type WatchEvent } from './background.ts';
import { commandTimeoutMs, interruptionText } from './interruption.ts';
import { copilotRequest, copilotRoomOf, namedFolders, ownerNamedLookup } from './copilot-scope.ts';
import { bashToNative } from './path-key.ts';
import type { Message, Provider, Turn } from './providers.ts';
import type { ToolDefinition } from './tools.ts';

const repo = process.cwd();
const outsideFile = join(repo, 'package.json');
const namedFile = join(repo, 'README.md');

function ctx(workDir: string, extra: Partial<PolicyContext> = {}): PolicyContext {
  return { workDir, scope: [], commitGate: false, ...extra, ...(extra.readFence ? { readFence: { server: 'stvorio', ...extra.readFence } } : {}) };
}

async function until<T>(read: () => Promise<T>, ok: (v: T) => boolean, ms = 90_000): Promise<T> {
  const end = Date.now() + ms;
  let v = await read();
  while (!ok(v) && Date.now() < end) {
    await new Promise((r) => setTimeout(r, 50));
    v = await read();
  }
  return v;
}

const logOf = (stateRoot: string, id: string): Promise<string> => readFile(join(stateRoot, 'sessions', `${id}.jsonl`), 'utf8').catch(() => '');
const notices = (raw: string): string[] =>
  raw.split('\n').filter((l) => l.includes('"source":"interruption"')).map((l) => (JSON.parse(l) as { detail: string }).detail);

/** A provider that makes the calls it is given in one step, records what it was told, then finishes. */
function scripted(calls: { name: string; input: Record<string, unknown> }[]): Provider & { offered: string[]; results: string[] } {
  const offered: string[] = [];
  const results: string[] = [];
  let step = 0;
  return {
    id: 'scripted',
    capabilities: [] as readonly string[],
    offered,
    results,
    async send(messages: readonly Message[], tools: readonly ToolDefinition[]): Promise<Turn> {
      offered.length = 0;
      offered.push(...tools.map((t) => t.name));
      for (const m of messages) if (m.role === 'tool') results.push(m.content);
      if (step++ === 0) return { text: '', toolCalls: calls.map((c, i) => ({ id: `c${i}`, ...c })), stop: 'tools' };
      return { text: 'finished', toolCalls: [], stop: 'end' };
    },
  } as Provider & { offered: string[]; results: string[] };
}

async function boot(stateRoot: string, provider: Provider, product?: string): Promise<{ daemon: Daemon; base: string; close: () => Promise<void> }> {
  const daemon = new Daemon({
    port: 0, stateRoot, providers: [provider], system: 'test system',
    ...(product === undefined ? {} : {
      copilotBridge: { url: 'https://bridge.invalid/fn', headers: {}, label: 'test', names: { product, mcpServer: 'app' } },
      copilotPost: async () => ({ ok: true, turn: null }),
    }),
  });
  const { port, close } = await daemon.start();
  return { daemon, base: `http://127.0.0.1:${port}`, close };
}

async function say(base: string, id: string, text: string): Promise<void> {
  const res = await fetch(`${base}/api/session/${id}/send`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text }) });
  assert.equal(res.status, 200);
}

// --- 1. scope ----------------------------------------------------------------

test('fence: a Stvorio session may not read or grep outside its places; a place the owner named opens', async () => {
  const work = await mkdtemp(join(tmpdir(), 'senka-fence-'));
  const fenced = ctx(work, { readFence: { named: [] } });
  // The measured incident, word for word in shape.
  assert.equal(decide({ tool: 'bash', input: { command: `cd ${repo} && grep -rl "3628cf0b" state` } }, fenced).kind, 'deny');
  assert.equal(decide({ tool: 'read', input: { path: outsideFile } }, fenced).kind, 'deny');
  assert.equal(decide({ tool: 'grep', input: { pattern: 'x', path: repo } }, fenced).kind, 'deny');
  assert.equal(decide({ tool: 'read_many', input: { paths: ['a.txt', outsideFile] } }, fenced).kind, 'deny');
  const r = decide({ tool: 'read', input: { path: outsideFile } }, fenced);
  assert.match(r.kind === 'deny' ? r.reason : '', /copilot_log.*owner names/s);

  // Its own places stay free.
  assert.equal(decide({ tool: 'read', input: { path: join(work, 'a.txt') } }, fenced).kind, 'allow');
  assert.equal(decide({ tool: 'grep', input: { pattern: 'x', path: '.' } }, fenced).kind, 'allow');
  assert.equal(decide({ tool: 'bash', input: { command: 'grep -rn x . && ls' } }, fenced).kind, 'deny');
  assert.equal(decide({ tool: 'read', input: { path: join(tmpdir(), 'scratch.ts') } }, fenced).kind, 'deny');

  // Named by the owner: that place opens, and only it.
  const named = ctx(work, { readFence: { named: [namedFile] } });
  assert.equal(decide({ tool: 'read', input: { path: namedFile } }, named).kind, 'allow');
  assert.equal(decide({ tool: 'grep', input: { pattern: 'name', path: namedFile } }, named).kind, 'allow');
  assert.equal(decide({ tool: 'read', input: { path: outsideFile } }, named).kind, 'deny');
  assert.equal(decide({ tool: 'mcp__stvorio__run_in_copilot', input: { local_files: [outsideFile] } }, named).kind, 'deny');
  assert.equal(decide({ tool: 'mcp__stvorio__run_in_copilot', input: { local_files: [namedFile] } }, named).kind, 'allow');
  const bound = ctx(work, { readFence: { named: [], canSelectProject: (id) => id === 'current-folder' } });
  assert.equal(decide({ tool: 'mcp__stvorio__run_in_copilot', input: { project_id: 'other-folder' } }, bound).kind, 'deny');
  assert.equal(decide({ tool: 'mcp__stvorio__run_in_copilot', input: { project_id: 'current-folder' } }, bound).kind, 'allow');
  assert.equal(decide({ tool: 'read', input: { path: join(work, 'state', 'sessions', 'other.jsonl') } }, ctx(work, { readFence: { named: [], stateRoot: join(work, 'state') } })).kind, 'deny');
  assert.equal(decide({ tool: 'mcp__stvorio__list_assets', input: {} }, fenced).kind, 'deny');
  assert.equal(decide({ tool: 'mcp__stvorio__get_copilot_session', input: { session_id: 'another-room' } }, fenced).kind, 'deny');
  assert.equal(decide({ tool: 'mcp__stvorio__list_senka_reports', input: {} }, fenced).kind, 'deny');
  assert.equal(decide({ tool: 'mcp__stvorio__list_moodboards', input: {} }, fenced).kind, 'deny');
  assert.equal(decide({ tool: 'mcp__stvorio__check_job', input: {} }, fenced).kind, 'deny');
  const room = ctx(work, { readFence: { named: [], roomProject: 'current-folder', canLookUp: (target) => target === 'reference folder' } });
  assert.equal(decide({ tool: 'mcp__stvorio__list_canvas', input: {} }, room).kind, 'allow');
  assert.equal(decide({ tool: 'mcp__stvorio__list_assets', input: { folder: 'reference folder' } }, room).kind, 'allow');
  const url = 'https://example.invalid/reference.png';
  assert.equal(decide({ tool: 'view_media', input: { url } }, fenced).kind, 'deny');
  assert.equal(decide({ tool: 'view_media', input: { url } }, ctx(work, { readFence: { named: [], urls: new Set([url]) } })).kind, 'allow');

  // No fence (every other session): reading anywhere is free, as before.
  assert.equal(decide({ tool: 'read', input: { path: outsideFile } }, ctx(work)).kind, 'allow');
  assert.equal(decide({ tool: 'bash', input: { command: `cd ${repo} && grep -rl x state` } }, ctx(work)).kind, 'allow');
});

test('namedFolders takes absolute paths out of the owner\'s words; copilotRoomOf names only the bound thread\'s room', () => {
  const got = namedFolders(['pogledaj C:\\Users\\A\\senka\\state. i ~/notes/x.md, pa /c/dev/repo:'], 'C:\\Users\\A');
  assert.deepEqual(got, ['C:\\Users\\A\\senka\\state', 'C:\\Users\\A/notes/x.md', bashToNative('/c/dev/repo')]);
  assert.deepEqual(namedFolders(['look at /home/a/file.png and https://example.invalid/reference.png'], '/home/a'), ['/home/a/file.png']);
  assert.deepEqual(namedFolders(['nema putanje ovde, samo reči'], '/home/a'), []);
  assert.deepEqual(namedFolders(['pogledaj "C:/Users/A/My Work/room.png"'], 'C:/Users/A'), ['C:/Users/A/My Work/room.png']);
  assert.equal(copilotRequest('Generiši sliku u Stvoriju', 'Stvorio'), true);
  assert.equal(copilotRequest('Generate an image in another app', 'Another App'), true);
  assert.equal(copilotRequest('Ispravi ponašanje Stvorio dodatka u kodu', 'Stvorio'), false);
  assert.equal(ownerNamedLookup(['Pogledaj „Svetlo (verzija 2)”'], 'svetlo (verzija 2)'), true);
  assert.equal(ownerNamedLookup(['Pogledaj drugačiji naslov'], 'nas'), false);
  const map = { t1: 'room-one', t2: 'room-two', 'folder:f': 'x' };
  assert.equal(copilotRoomOf(map, 't1'), 'room-one');
  assert.equal(copilotRoomOf({ 'thread:t9': 'old' }, 't9'), 'old');
  assert.equal(copilotRoomOf(map, 't3'), null);
});

test('daemon: a bound session gets copilot_log for ITS folder only; the owner\'s turn keeps its shell and its eyes, and only Senka\'s own storage stays shut', async () => {
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-scope-'));
  const work = await mkdtemp(join(tmpdir(), 'senka-scope-work-'));
  const store = new Store(stateRoot);
  const id = await store.create('Potvrda cene', work, []);
  const roomOne = await store.create('room one', work, []);
  const roomTwo = await store.create('room two', work, []);
  await store.append(roomOne, { t: 'user', at: new Date().toISOString(), text: 'generate_image seedream ROOM-ONE-REQUEST' });
  await store.append(roomTwo, { t: 'user', at: new Date().toISOString(), text: 'generate_image ROOM-TWO-REQUEST' });
  await writeFile(join(stateRoot, 'copilot-dispatch-bindings.json'), JSON.stringify({ [id]: { threadId: 't1', projectId: 'p', generator: 'image' } }));
  await writeFile(join(stateRoot, 'copilot-bridge-sessions.json'), JSON.stringify({ t1: roomOne, t2: roomTwo }));

  const ownMedia = 'http://media.example/own.png';
  const otherMedia = 'http://media.example/other.png';
  const at = new Date().toISOString();
  await store.append(id, { t: 'tool', at, provider: 'test', name: 'copilot_log', input: {}, callId: 'old-room' });
  await store.append(id, { t: 'result', at, ok: true, detail: ownMedia, callId: 'old-room' });
  await store.append(id, { t: 'tool', at, provider: 'test', name: 'bash', input: {}, callId: 'old-shell' });
  await store.append(id, { t: 'result', at, ok: true, detail: otherMedia, callId: 'old-shell' });

  const p = scripted([
    { name: 'copilot_log', input: { pattern: 'generate_image' } },
    { name: 'read', input: { path: outsideFile } },
    { name: 'bash', input: { command: 'echo shell-is-kept' } },
    { name: 'read', input: { path: namedFile } },
    { name: 'senka_list_sessions', input: {} },
    { name: 'view_media', input: { url: ownMedia } },
    { name: 'view_media', input: { url: otherMedia } },
    { name: 'read', input: { path: join(stateRoot, 'sessions', `${roomTwo}.jsonl`) } },
    { name: 'read', input: { path: join(stateRoot, 'pages', 'index.json') } },
  ]);
  const { base, close } = await boot(stateRoot, p);
  try {
    await say(base, id, `zašto je raspored pogrešan? pogledaj ${namedFile}`);
    await until(() => logOf(stateRoot, id), (raw) => raw.includes('"t":"outcome"'));
    assert.ok(p.offered.includes('copilot_log'), `copilot_log not offered; results: ${p.results.join(' | ').slice(0, 1500)}`);
    const [log, read, shell, namedRead, otherSessions, savedMedia, foreignMedia, otherLog, pagesRead] = p.results.slice(-9);
    // Sessions are history, open to read since 2026-11-23 (owner).
    assert.doesNotMatch(otherSessions ?? '', /Refused by policy/);
    assert.match(savedMedia ?? '', /only https is allowed/, 'the URL reaches media validation without a network request');
    assert.match(foreignMedia ?? '', /only https is allowed/, 'any address is the owner\'s to look at (owner, 2026-11-22)');
    assert.match(log ?? '', /ROOM-ONE-REQUEST/);
    assert.doesNotMatch(log ?? '', /ROOM-TWO-REQUEST/, 'another folder\'s Copilot session was read');
    assert.doesNotMatch(read ?? '', /Refused/, 'another folder of this computer is the owner\'s to read');
    assert.match(shell ?? '', /shell-is-kept/);
    assert.doesNotMatch(namedRead ?? '', /Refused/, 'the place the owner named stays readable');
    assert.match(otherLog ?? '', /ROOM-TWO-REQUEST/, 'another session\'s log is history, open to read');
    assert.match(pagesRead ?? '', /Refused by policy: Senka's own storage/, 'the rest of Senka\'s storage stays shut');
  } finally {
    await close();
  }
});

test('daemon: a plain session has no fence, and an explicit Stvorio request shuts Senka\'s own storage -- and nothing else -- from its first turn', async () => {
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-scope-free-'));
  const work = await mkdtemp(join(tmpdir(), 'senka-scope-free-work-'));
  const id = await new Store(stateRoot).create('plain', work, []);
  const p = scripted([{ name: 'read', input: { path: outsideFile } }]);
  const { base, close } = await boot(stateRoot, p);
  try {
    await say(base, id, 'pročitaj');
    await until(() => logOf(stateRoot, id), (raw) => raw.includes('"t":"outcome"'));
    assert.equal(p.offered.includes('copilot_log'), false);
    assert.doesNotMatch(p.results[0] ?? '', /Refused/);
  } finally {
    await close();
  }
  const first = await new Store(stateRoot).create('new Stvorio request', work, []);
  const scoped = scripted([{ name: 'read', input: { path: outsideFile } }, { name: 'read', input: { path: join(stateRoot, 'pages', 'index.json') } }]);
  const next = await boot(stateRoot, scoped, 'Stvorio');
  try {
    await say(next.base, first, 'Generiši sliku u Stvoriju');
    assert.doesNotMatch(scoped.results[0] ?? '', /Refused/);
    assert.match(scoped.results[1] ?? '', /Refused by policy: Senka's own storage/);
  } finally {
    await next.close();
  }
});

test('daemon: a dispatched Copilot room uses the owner’s words as permission', async () => {
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-room-scope-'));
  const work = await mkdtemp(join(tmpdir(), 'senka-room-work-'));
  const id = await new Store(stateRoot).create('room', work, []);
  const provider = scripted([
    { name: 'read', input: { path: namedFile } },
    { name: 'read', input: { path: outsideFile } },
  ]);
  const { daemon, close } = await boot(stateRoot, provider);
  try {
    const shown = `look at ${outsideFile}`;
    await daemon.send(id, shown, 'scripted', 'owner', undefined, undefined, 'copilot', undefined, undefined, {
      shown,
      ownerTexts: [`look at ${namedFile}`],
    });
    assert.doesNotMatch(provider.results[0] ?? '', /Refused/);
    assert.match(provider.results[1] ?? '', /Refused by policy: outside this session's scope/);
  } finally {
    await close();
  }
});

// --- 2. a command's limit, a background job's none ------------------------------

test('a command stops at its limit; the same work in the background outlives it', async () => {
  const work = await mkdtemp(join(tmpdir(), 'senka-limit-'));
  const limitMs = 1_500;
  const r = await execute({ tool: 'bash', input: { command: 'sleep 30; echo finished' } }, ctx(work, { bashTimeoutMs: limitMs }));
  assert.equal(r.ok, false);
  const said = 'error' in r ? String(r.error) : '';
  assert.equal(commandTimeoutMs(said), limitMs, said);
  assert.doesNotMatch(said, /finished/, 'killed at the limit, not run to the end');

  const procs = new BackgroundProcs({ dir: await mkdtemp(join(tmpdir(), 'senka-limit-bg-')), log: () => {} });
  try {
    const s = procs.start({ sessionId: 's', command: 'sleep 3; echo finished', cwd: work, name: 'long job' });
    assert.ok(s.ok);
    const rec = await until(async () => procs.get(s.rec.id)!, (x) => x.state !== 'running', 20_000);
    assert.equal(rec.exitCode, 0, 'the background job ran past the command limit and finished');
    assert.ok(Date.parse(rec.endedAt!) - Date.parse(rec.startedAt) > limitMs);
  } finally {
    await procs.shutdown();
  }
});

test('unwatched background failures and explicit stops leave separate notifications', async () => {
  const events: WatchEvent[] = [];
  const stops: string[] = [];
  const shell = { file: process.execPath, args: (c: string) => ['-e', c] };
  const procs = new BackgroundProcs({ dir: await mkdtemp(join(tmpdir(), 'senka-bg-fail-')), shell, log: () => {}, onWatch: (e) => void events.push(e), onStop: (p, reason) => void stops.push(`${p.id}:${reason}`) });
  try {
    const a = procs.start({ sessionId: 's', command: "setTimeout(()=>{console.error('boom'); process.exit(3)},100)", cwd: tmpdir(), name: 'build' });
    assert.ok(a.ok);
    await until(async () => events.length, (n) => n > 0);
    assert.equal(events[0]!.kind, 'exit');
    assert.equal(events[0]!.unwatched, true);
    assert.equal(events[0]!.exitCode, 3);
    const b = procs.start({ sessionId: 's', command: 'setInterval(()=>{},1000)', cwd: tmpdir() });
    assert.ok(b.ok);
    await procs.stop(b.rec.id);
    assert.deepEqual(stops, [`${b.rec.id}:stop`]);
    const c = procs.start({ sessionId: 's', command: 'process.exit(0)', cwd: tmpdir() });
    assert.ok(c.ok);
    await until(async () => procs.get(c.rec.id)!.state, (st) => st !== 'running');
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(events.length, 1, 'a stop and a clean exit are not news');
  } finally {
    await procs.shutdown();
  }
});

// --- 3. every interruption is said --------------------------------------------

test('interruption notices name what stopped and how long the command had run', () => {
  const at = (s: number): string => new Date(Date.parse('2026-11-21T19:00:00Z') + s * 1000).toISOString();
  const now = Date.parse(at(700));
  const open = [
    { t: 'user' as const, at: at(0), text: 'go' },
    { t: 'tool' as const, at: at(100), provider: 'p', name: 'bash', input: {}, callId: 'c1' },
  ];
  const answered = [...open, { t: 'result' as const, at: at(400), ok: false, detail: 'x', callId: 'c1' }];
  assert.match(interruptionText('timeout', answered, now, { limitMs: 600_000 }), /ran 10 min 0 s, hit its time limit/);
  assert.equal(commandTimeoutMs('ERROR: stvorio: timed out after 120000ms'), 120_000);
  assert.match(interruptionText('remote-timeout', [], now, { limitMs: 120_000, detail: 'Stvorio' }), /Stopped waiting for Stvorio after 2 min 0 s.*remote service may still be working/);
  assert.match(interruptionText('restart', open, now), /Senka restarted .*after 11 min 40 s of work.*\(bash\) had been going 10 min 0 s/);
  assert.match(interruptionText('stop', answered, now), /Stopped by you after 11 min 40 s of work\. The last command \(bash\) ran 5 min 0 s/);
  assert.match(interruptionText('error', answered, now, { detail: 'provider down' }), /stopped on an error after 11 min 40 s of work: provider down/);
  assert.match(interruptionText('step-limit', answered, now), /stopped at its step limit after 11 min 40 s of work/);
});

test('daemon: a restart that cut a turn leaves a line, written at the next start from the log', async () => {
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-restart-note-'));
  const store = new Store(stateRoot);
  const id = await store.create('cut', await mkdtemp(join(tmpdir(), 'senka-restart-work-')), []);
  const t = Date.now() - 90_000;
  await store.append(id, { t: 'user', at: new Date(t).toISOString(), text: 'go' });
  await store.append(id, { t: 'tool', at: new Date(t + 30_000).toISOString(), provider: 'p', name: 'bash', input: { command: 'grep -r x /' }, callId: 'c1' });
  const { close } = await boot(stateRoot, scripted([]));
  try {
    const lines = notices(await until(() => logOf(stateRoot, id), (raw) => notices(raw).length > 0));
    assert.equal(lines.length, 1);
    assert.match(lines[0]!, /Senka restarted while this work was running.*\(bash\) had been going 1 min/s);
  } finally {
    await close();
  }
});

test('daemon: a turn that ends on an error leaves a line', async () => {
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-error-note-'));
  const id = await new Store(stateRoot).create('err', await mkdtemp(join(tmpdir(), 'senka-error-work-')), []);
  const broken: Provider = { id: 'broken', capabilities: [], async send(): Promise<Turn> { throw new Error('vendor is down'); } };
  const { base, close } = await boot(stateRoot, broken);
  try {
    await say(base, id, 'go');
    const lines = notices(await until(() => logOf(stateRoot, id), (raw) => notices(raw).length > 0));
    assert.equal(lines.length, 1, 'one line, not one per retry');
    assert.match(lines[0]!, /This work stopped on an error/);
  } finally {
    await close();
  }
});

test('daemon: Stop during a running command leaves a line naming the command and how long it ran', async () => {
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-stop-note-'));
  const id = await new Store(stateRoot).create('stop', await mkdtemp(join(tmpdir(), 'senka-stop-work-')), []);
  const { base, close } = await boot(stateRoot, scripted([{ name: 'bash', input: { command: 'sleep 20' } }]));
  try {
    // /send answers when the turn ends: not awaited, or Stop would come after the command.
    const turn = say(base, id, 'go');
    await until(() => logOf(stateRoot, id), (raw) => raw.includes('"name":"bash"'));
    await new Promise((r) => setTimeout(r, 1_200));
    const res = await fetch(`${base}/api/session/${id}/stop`, { method: 'POST' });
    assert.equal(res.status, 200);
    const raw = await until(() => logOf(stateRoot, id), (r) => notices(r).length > 0);
    const lines = notices(raw);
    assert.equal(lines.length, 1, raw.split('\n').slice(-6).join('\n').slice(0, 2500));
    assert.match(lines[0]!, /Stopped by you after \d+ (min \d+ )?s of work\. The (last )?command (running then )?\(bash\) (ran|had been going) \d+ s/);
    await turn;
  } finally {
    await close();
  }
});
