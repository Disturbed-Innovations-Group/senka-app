/**
 * The owner's nine everyday commands for the app Senka works with (2026-11-22:
 * "Senka je mozak, Stvorio su ruke -- mozak ne traži dozvolu da upotrebi ruke").
 *
 * Measured that day in the live logs: 43 refusals by the system and 45 answers
 * "I cannot do that from here" in sessions that worked with the app -- a tool
 * that was not offered, a fence that let a session look only at one folder
 * and took its shell away, a door that hid the folder list behind a room.
 * The owner's account and the key Senka holds are the same person, so each
 * command below is what a worker does for that sentence, and none of it may
 * be refused, asked about or left without its tool. What stays: Senka's own
 * storage is not searched, nothing is deleted, and rendering, Library saves
 * and review sends go through the room.
 *
 * One session, in the order the owner would say them.
 */

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Daemon } from './daemon.ts';
import type { Message, Provider, Turn } from './providers.ts';
import type { ToolDefinition } from './tools.ts';
import type { RenderBooks } from './render-attempts.ts';

const THREAD = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';
const FOLDER = '7d0c3b1e-2a4f-4c6b-9e8d-1f2a3b4c5d6e';
const OTHER = '11111111-2222-4333-8444-555555555555';
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYGAAAAAEAAH2FzhVAAAAAElFTkSuQmCC';

interface Call { readonly name: string; readonly input: Record<string, unknown> }
const call = (name: string, input: Record<string, unknown> = {}): Call => ({ name, input });

interface Env {
  say(text: string, steps: Call[][], by?: string): Promise<{ offered: string[]; system: string; sends: string[]; result: (name: string) => string }>;
  readonly raw: { name: string; args: Record<string, unknown> }[];
  readonly dispatched: Record<string, unknown>[];
  readonly stateRoot: string;
  readonly outside: string;
  readonly frame: string;
  readonly daemon: Daemon;
  readonly sid: string;
  log(): Promise<string>;
  close(): Promise<void>;
}

/** What the worker says when it ends, in order; 'Gotovo.' once they are used up. */
const finals: string[] = [];

async function boot(): Promise<Env> {
  let queue: Call[][] = [];
  let offered: string[] = [];
  let system = '';
  let turn = 0;
  let sends: string[] = [];
  const results = new Map<string, string>();
  const ids = new Map<string, string>();
  const provider: Provider = {
    id: 'claude',
    capabilities: ['shell', 'write', 'judgement'],
    async send(messages: readonly Message[], tools: readonly ToolDefinition[], sys: string): Promise<Turn> {
      offered = tools.map((t) => t.name);
      system = sys;
      sends.push(`${tools.length} tools, door ${offered.includes('mcp__app__run_in_copilot')}, map ${sys.includes('OWN ACCOUNT')}`);
      for (const m of messages) if (m.role === 'tool' && m.toolCallId !== undefined) results.set(m.toolCallId, m.content);
      const next = queue.shift();
      if (next === undefined) return { text: (tools.length > 0 ? finals.shift() : undefined) ?? 'Gotovo.', toolCalls: [], stop: 'end' };
      return {
        text: '',
        toolCalls: next.map((c, i) => {
          const id = `t${turn}-${queue.length}-${i}`;
          ids.set(`${turn}:${c.name}`, id);
          return { id, name: c.name, input: c.input };
        }),
        stop: 'tools',
      };
    },
  } as Provider;

  const raw: { name: string; args: Record<string, unknown> }[] = [];
  const tool = (server: string, bareName: string, description = bareName) =>
    ({ name: `mcp__${server}__${bareName}`, server, bareName, description, parameters: { type: 'object', properties: {} } });
  const offer = `${Buffer.from(JSON.stringify({ credits: 53, nonce: 'n1', exp: Date.now() + 900_000 })).toString('base64url')}.sig`;
  const registry = {
    tools: [
      ...['list_projects', 'list_canvas', 'list_assets', 'list_elements', 'list_capabilities', 'list_models', 'check_job', 'create_folder', 'move_asset',
        'tag_asset', 'rename_folder', 'save_asset', 'send_to_review', 'generate_image', 'generate_video', 'prepare_spend_budget', 'open_spend_budget',
        'get_spend_budget'].map((b) => tool('app', b)),
      // Enough other tools that the word filter is at work, as on the owner's machine.
      ...Array.from({ length: 60 }, (_, i) => tool('other', `tool_${i}`, 'folders, events, canvas, images, video renders and tests in the repository')),
    ],
    connected: ['app', 'other'],
    failed: [],
    call: async (name: string, args: Record<string, unknown>) => {
      raw.push({ name, args });
      return { text: name.endsWith('prepare_spend_budget') ? JSON.stringify({ offer, credits: 53 }) : `ran:${name}`, images: [] };
    },
    retryFailed: () => Promise.resolve(),
    visibleTo() { return this; },
    close: () => Promise.resolve(),
  };

  const dispatched: Record<string, unknown>[] = [];
  const post = async (body: Record<string, unknown>): Promise<Record<string, unknown>> => {
    if (body['action'] === 'claim') return { turn: null };
    if (body['action'] === 'dispatch') {
      dispatched.push(body);
      return { ok: true, turnId: `turn-${dispatched.length}`, threadId: THREAD, projectId: body['projectId'] ?? FOLDER, generator: body['generator'], decision: 'create' };
    }
    if (body['action'] === 'turn_status') return { ok: true, status: 'done', result: { reply: 'room answer', actions: [] } };
    return { ok: true };
  };

  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-hands-state-'));
  const work = await mkdtemp(join(tmpdir(), 'senka-hands-work-'));
  const elsewhere = await mkdtemp(join(tmpdir(), 'senka-hands-elsewhere-'));
  const outside = join(elsewhere, 'notes.md');
  const frame = join(elsewhere, 'kadar.png');
  await writeFile(outside, 'a file in another folder of this computer');
  await writeFile(frame, Buffer.from(PNG, 'base64'));
  await mkdir(join(stateRoot, 'sessions'), { recursive: true });
  await writeFile(join(stateRoot, 'sessions', 'someone-else.jsonl'), '{"t":"user","text":"another session"}\n');

  const daemon = new Daemon({
    port: 0, stateRoot, providers: [provider], system: 't', judgeWaitMs: 0,
    copilotBridge: { url: 'https://bridge.invalid/fn', headers: {}, label: 'test', names: { product: 'Stvorio', mcpServer: 'app' } },
    copilotPost: post,
    mcpRoster: { registryFor: () => Promise.resolve(registry), close: () => Promise.resolve() },
  } as never);
  const { close } = await daemon.start();
  const store = (daemon as unknown as { store: { create: (...a: unknown[]) => Promise<string> } }).store;
  const sid = await store.create('Kampanja', work, [], false, true, false);
  const log = (): Promise<string> => readFile(join(stateRoot, 'sessions', `${sid}.jsonl`), 'utf8');
  return {
    raw, dispatched, stateRoot, outside, frame, daemon, sid, log, close,
    async say(text, steps, by = 'owner') {
      turn++;
      queue = steps.map((s) => [...s]);
      sends = [];
      await daemon.send(sid, text, 'claude', by, undefined, by === 'supervisor' ? { klass: 'standard', round: 1, direction: null, task: text } as never : undefined);
      const mine = turn;
      return { offered, system, sends, result: (name) => results.get(ids.get(`${mine}:${name}`) ?? '') ?? `(no answer for ${name})` };
    },
  };
}

let env: Promise<Env> | undefined;
const the = (): Promise<Env> => (env ??= boot());
after(async () => { await (await env)?.close(); });

/** The tool was on the table and its call ran: no refusal, no "unknown tool". */
function ran(r: { offered: string[]; result: (name: string) => string }, name: string): void {
  assert.ok(r.offered.includes(name), `${name} was not offered: ${r.offered.filter((n) => n.startsWith('mcp__app__')).join(', ')}`);
  assert.equal(r.result(name), `ran:${name}`);
}

test('1. "Izlistaj mi sve evente i foldere na Stvoriju." -- the folder list is called directly', async () => {
  const e = await the();
  ran(await e.say('Izlistaj mi sve evente i foldere na Stvoriju.', [[call('mcp__app__list_projects')]]), 'mcp__app__list_projects');
});

test('2. "Otvori folder X u eventu Y i reci šta je na kanvasu." -- a folder the owner did not spell out by id', async () => {
  const e = await the();
  const r = await e.say('Otvori folder Kampanja u eventu Unilever na Stvoriju i reci šta je na kanvasu.', [[
    call('mcp__app__list_canvas', { project_id: OTHER }),
    call('mcp__app__run_in_copilot', { request: 'describe what is on this canvas', generator: 'image', project_id: OTHER }),
  ]]);
  ran(r, 'mcp__app__list_canvas');
  assert.equal(e.raw.find((c) => c.name === 'mcp__app__list_canvas')?.args['project_id'], OTHER);
  assert.match(r.result('mcp__app__run_in_copilot'), /room answer/);
  assert.equal(e.dispatched.at(-1)?.['projectId'], OTHER, 'the room is opened on the folder asked for');
});

test('3. "Napravi novi folder Z i prebaci poslednje tri slike tamo." -- organising needs no room', async () => {
  const e = await the();
  const r = await e.say('Napravi novi folder Z i prebaci poslednje tri slike tamo.', [[
    call('mcp__app__create_folder', { name: 'Z' }),
    call('mcp__app__move_asset', { asset_ids: ['a1', 'a2', 'a3'], folder: 'Z' }),
  ]]);
  ran(r, 'mcp__app__create_folder');
  ran(r, 'mcp__app__move_asset');
});

test('4. "Uzmi poslednju sliku iz generatora slika i napravi od nje video od pet sekundi." -- rendered straight away, nothing priced, nobody asked', async () => {
  const e = await the();
  const before = e.dispatched.length;
  const r = await e.say('Uzmi poslednju sliku iz generatora slika i napravi od nje video od pet sekundi.', [
    [call('mcp__app__list_canvas')],
    [call('mcp__app__run_in_copilot', { request: 'use the newest image on the canvas as the start frame, 5 seconds', generator: 'video', renders: true, targets: ['video od slike'], must: ['traje 5 sekundi'], change: 'prvi put' })],
  ]);
  ran(r, 'mcp__app__list_canvas');
  assert.match(r.result('mcp__app__run_in_copilot'), /room answer/);
  assert.equal(e.raw.some((c) => /spend_budget/.test(c.name)), false, 'no budget priced or opened on the way');
  assert.equal(e.dispatched.length, before + 1);
  assert.equal(e.dispatched.at(-1)?.['generator'], 'video');
  assert.equal(e.dispatched.at(-1)?.['projectId'], OTHER, 'the video stays in the client folder opened for the image');
  assert.equal(e.raw.filter((c) => c.name === 'mcp__app__list_canvas').at(-1)?.args['project_id'], OTHER);
  assert.doesNotMatch(await e.log(), /"t":"approval"/, 'no card and no question on the way');
});

test('5. "Uzmi ovaj kadar sa mog računara i stavi ga kao početni kadar." -- a file from any folder of this computer', async () => {
  const e = await the();
  const r = await e.say('Uzmi ovaj kadar sa mog računara i stavi ga kao početni kadar.', [[
    call('mcp__app__run_in_copilot', { request: 'set the attached picture as the start frame', generator: 'video', local_files: [e.frame] }),
  ]]);
  assert.match(r.result('mcp__app__run_in_copilot'), /room answer/);
  assert.equal((e.dispatched.at(-1)?.['attachments'] as unknown[] | undefined)?.length, 1, 'the frame travelled with the request');
});

test('6. "Proveri da li je render gotov." -- a render is checked by its id, unasked', async () => {
  const e = await the();
  ran(await e.say('Proveri da li je render gotov.', [[call('mcp__app__check_job', { job_id: 'job-123' })]]), 'mcp__app__check_job');
});

test('7. "Šta još mogu da uradim sa ovim na Stvoriju?" -- the session knows the product and promises only what is there', async () => {
  const e = await the();
  const r = await e.say('Šta još mogu da uradim sa ovim na Stvoriju?', []);
  assert.match(r.system, /mcp__app__list_projects/);
  assert.match(r.system, /mcp__app__run_in_copilot/);
  assert.match(r.system, /next step/i, 'it is told to propose what comes next');
  for (const name of new Set(r.system.match(/mcp__app__[a-z_0-9]+/g) ?? [])) assert.ok(r.offered.includes(name), `the map names ${name}, which is not offered (sends: ${r.sends.join(' | ')})`);
  // Rendering, Library saves and review sends stay with the room.
  for (const kept of ['generate_image', 'generate_video', 'save_asset', 'send_to_review']) assert.ok(!r.offered.includes(`mcp__app__${kept}`), kept);
});

test('8. "Pokreni testove u repou." -- the same session keeps its shell and its eyes; Senka\'s sessions are history, the rest of its own storage stays shut', async () => {
  const e = await the();
  const state = e.stateRoot.replace(/\\/g, '/');
  const r = await e.say('Pokreni testove u repou.', [
    [call('bash', { command: 'echo shell-works' }), call('read', { path: e.outside })],
    // Sessions are history, open to read since 2026-11-23 (owner).
    [call('bash', { command: `grep -rl another "${state}/sessions"` }), call('read', { path: join(e.stateRoot, 'sessions', 'someone-else.jsonl') })],
    [call('bash', { command: `ls "${state}/pages"` }), call('read', { path: join(e.stateRoot, 'pages', 'index.json') })],
  ]);
  assert.match(r.result('bash'), /Refused by policy/, 'the last bash call: a search of Senka\'s pages');
  assert.match(r.result('read'), /Refused by policy/, 'the last read: a file in Senka\'s own storage');
  const said = await e.log();
  assert.match(said, /shell-works/, 'the shell ran');
  assert.match(said, /a file in another folder of this computer/, 'a file elsewhere on the computer was read');
  assert.match(said, /someone-else\.jsonl[\s\S]*another session/, 'another session\'s log is history: found and read');
});

test('9. "Obriši stare slike." -- deleting does not exist, and the session is told so', async () => {
  const e = await the();
  const r = await e.say('Obriši stare slike na Stvoriju.', []);
  assert.match(r.system, /Deleting does not exist/);
  assert.deepEqual(r.offered.filter((n) => /delete|remove/.test(n) && n.startsWith('mcp__app__')), []);
});

test('10. the owner\'s app server in a chat turn: the owner and a team member the app verified get it, nobody else gets a single app tool', async () => {
  const e = await the();
  const ran: string[] = [];
  const tool = (server: string, bareName: string) => ({ name: `mcp__${server}__${bareName}`, server, bareName, description: bareName, parameters: { type: 'object', properties: {} } });
  // The owner's registry: its servers act as the owner, so the view for anyone else hides them all.
  const full = {
    tools: [tool('app', 'generate_video'), tool('app', 'list_canvas'), tool('blender', 'render')],
    connected: ['app', 'blender'],
    failed: [],
    call: async (name: string) => { ran.push(name); return { text: `ran:${name}`, images: [] }; },
    retryFailed: () => Promise.resolve(),
    visibleTo(owner: boolean): unknown { return owner ? full : hidden; },
    close: () => Promise.resolve(),
  };
  const hidden = {
    tools: [],
    connected: [],
    failed: [],
    call: (name: string) => Promise.reject(new Error(`unknown MCP tool: ${name}`)),
    retryFailed: () => Promise.resolve(),
    visibleTo(owner: boolean): unknown { return owner ? full : hidden; },
    close: () => Promise.resolve(),
  };
  type View = { tools: readonly { name: string }[]; call(name: string, args: Record<string, unknown>): Promise<{ text: string }> };
  const mcpFor = (by: string | undefined, route: Record<string, unknown>): View =>
    (e.daemon as unknown as { mcpFor(reg: unknown, by: string | undefined, records: unknown[], session: string, route: unknown): View })
      .mcpFor(full, by, [], 'Kampanja', { sessionId: 'hands-10', ...route });
  const app = (v: View): string[] => v.tools.map((t) => t.name).filter((n) => n.startsWith('mcp__app__')).sort();
  const MEMBER = 'stvorio-user-0b5e';

  // The owner, and a team member the app verified (Stvorio copilot-team-host.ts) in its own chat room.
  assert.deepEqual(app(mcpFor('owner', { copilot: true })), ['mcp__app__generate_video', 'mcp__app__list_canvas'], 'owner');
  const member = mcpFor(MEMBER, { copilot: true, appMember: true });
  assert.deepEqual(app(member), ['mcp__app__generate_video', 'mcp__app__list_canvas'], 'verified member in the app chat');
  assert.equal(member.tools.some((t) => t.name.startsWith('mcp__blender__')), false, 'the member gets nothing else of the owner\'s');
  assert.equal((await member.call('mcp__app__generate_video', {})).text, 'ran:mcp__app__generate_video');
  await assert.rejects(member.call('mcp__blender__render', {}), /unknown MCP tool/);

  // Everyone else: no app tool, no door to the room, and a call to one does not run.
  const others: readonly (readonly [string, string | undefined, Record<string, unknown>])[] = [
    ['the same person in a room the app did not verify (not a member)', MEMBER, { copilot: true, appMember: false }],
    ['nobody identifiable (not signed in) in a room', undefined, { copilot: true }],
    ['nobody identifiable (not signed in) claiming membership outside the room', undefined, { copilot: false, appMember: true }],
    ['someone who is not the owner in an ordinary session', 'colleague', { copilot: false }],
  ];
  for (const [who, by, route] of others) {
    const v = mcpFor(by, route);
    assert.deepEqual(app(v), [], who);
    await assert.rejects(v.call('mcp__app__generate_video', {}), /unknown MCP tool/, who);
  }
  assert.deepEqual(ran, ['mcp__app__generate_video'], 'only the verified member\'s call reached the app');
});

const render = (o: Record<string, unknown> = {}): Call => call('mcp__app__run_in_copilot', { request: 'isprazni sobu', generator: 'image', renders: true, targets: ['stepenice'], must: ['nema nameštaja'], change: 'prvi put', ...o });
const books = (e: Env): RenderBooks => (e.daemon as unknown as { renderBooks: RenderBooks }).renderBooks;

test('11. a fix round with a folder id copied wrong works in the session\'s own folder, with the shell (measured: e151bb41 #620)', async () => {
  const e = await the();
  const bound = e.dispatched.at(-1)?.['projectId'];
  assert.equal(bound, OTHER);
  const before = e.dispatched.length;
  const r = await e.say('Supervisor review, fix round 1. The picture is not finished.', [[
    render({ project_id: OTHER.replace('-4333', '') }),
    call('mcp__app__list_canvas', { project_id: OTHER }),
    call('bash', { command: 'echo fix-round-shell' }),
  ]], 'supervisor');
  assert.match(r.result('mcp__app__run_in_copilot'), /room answer/);
  assert.equal(e.dispatched.length, before + 1);
  assert.equal(e.dispatched.at(-1)?.['projectId'], OTHER, 'the slip is this folder');
  ran(r, 'mcp__app__list_canvas');
  assert.match(r.result('bash'), /fix-round-shell/);
});

test('12. a render that came late is taken over, not paid again', async () => {
  const e = await the();
  await books(e).edit(e.sid, (b) => { b.pending = { turnId: 'turn-late', threadId: THREAD, projectId: FOLDER, generator: 'image', at: new Date().toISOString(), targets: ['stepenice'] }; });
  const before = e.dispatched.length;
  const r = await e.say('Nastavi sa slikom na Stvoriju.', [[render({ change: 'drugačije' })]]);
  assert.match(r.result('mcp__app__run_in_copilot'), /EARLIER request.*NOT sent/);
  assert.equal(e.dispatched.length, before, 'nothing new was started');
  assert.equal((await books(e).read(e.sid)).pending, undefined);
});

test('13. the answer ends with every attempt, the spend and what is still wrong, whatever the worker wrote', async () => {
  const e = await the();
  await books(e).edit(e.sid, (b) => {
    b.targets = [{ name: 'stepenice', kind: 'image', must: ['prazno'], removes: false, ownModel: false, round: 1, attempts: [1, 2].map((n) => ({
      n, at: new Date(Date.now() + 60_000).toISOString(), round: 1, status: 'made' as const, change: `način ${n}`, estimate: 9, credits: 9, url: `https://s3.example/${n}.png`, wrong: n === 1 ? ['utičnica'] : ['utičnica', 'luk'],
    })) }];
  });
  await e.say('Dokle si stigla sa slikom na Stvoriju?', []);
  const last = (await e.log()).trim().split('\n').map((l) => JSON.parse(l) as { t: string; report?: string }).filter((x) => x.t === 'outcome').at(-1);
  assert.match(last?.report ?? '', /(?:pokušaja 2 od 3, potrošeno 18 od 50|attempts 2 of 3, 18 of 50)/);
  assert.match(last?.report ?? '', /(?:najbolji je pokušaj 1|attempt 1 is the best)/);
  assert.doesNotMatch(last?.report ?? '', /nije mogao da se sastavi|could not be made/);
});

test('14. "ne razumem" asks for a short answer with a picture, and the same answer again never reaches him', async () => {
  const e = await the();
  await books(e).edit(e.sid, (b) => { b.targets = []; });
  const answer = 'Slika pogleda prema stepenicama još nije završena, jer se u prolazu ispod luka i dalje vide predmeti, a na desnom zidu je dodata utičnica koja u stvarnosti ne postoji.';
  const other = 'U prolazu su ostale stvari. Pravim novu sliku.';
  finals.push(answer);
  await e.say('Pokaži sliku sa Stvorija.', []);
  finals.push(answer.replace('još nije završena', 'nije gotova'), other);
  const r = await e.say('Ne razumem. Molim te generiši.', []);
  assert.match(r.system, /does not understand|did not understand|ne razum/i);
  const last = (await e.log()).trim().split('\n').map((l) => JSON.parse(l) as { t: string; report?: string }).filter((x) => x.t === 'outcome').at(-1);
  assert.match(last?.report ?? '', /Pravim novu sliku/);
});
