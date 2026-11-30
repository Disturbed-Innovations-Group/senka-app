/**
 * Copilot turns as the daemon runs them (Daemon.copilotTurn, which the bridge
 * calls): the session a turn lands in, what its worker is offered, where its
 * memory lives. Driven through that method with a provider that answers at
 * once, so what is measured is the daemon's choice, not a model's.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Daemon } from './daemon.ts';
import { currentSession } from './pages.ts';
import { FRESHNESS_RECHECK_MS } from './context-engine.ts';
import type { Message, Provider, Turn } from './providers.ts';
import type { ToolDefinition } from './tools.ts';
import type { CopilotRunOptions, CopilotTurn } from './copilot-bridge.ts';
import type { Store } from './state.ts';

/** A provider that calls `done` with a fixed report and records what every call was offered and shown. */
function answering(id: string, report = 'ok') {
  const seen: { readonly tools: readonly string[]; readonly messages: readonly Message[]; readonly system: string }[] = [];
  const provider: Provider = {
    id,
    capabilities: ['shell', 'write', 'judgement'],
    async send(messages: readonly Message[], tools: readonly ToolDefinition[], system: string): Promise<Turn> {
      seen.push({ tools: tools.map((t) => t.name), messages, system });
      const last = messages[messages.length - 1];
      if (last?.role === 'tool') return { text: '', toolCalls: [], stop: 'end' };
      return { text: '', toolCalls: [{ id: `d${seen.length}`, name: 'done', input: { report } }], stop: 'tools' };
    },
  };
  return { provider, seen };
}

type CopilotDaemon = {
  copilotTurn(
    turn: CopilotTurn,
    message: (firstInSession: boolean, attached?: { readonly images: readonly string[]; readonly problems: readonly string[] }) => string,
    opts?: CopilotRunOptions,
  ): Promise<string>;
};

async function daemonWith(p: Provider, extra: Record<string, unknown> = {}) {
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-copilot-session-'));
  const daemon = new Daemon({ port: 0, stateRoot, providers: [p], system: 't', judgeWaitMs: 0, ...extra });
  const { port, close } = await daemon.start();
  const store = (daemon as unknown as { store: Store }).store;
  return { daemon: daemon as unknown as CopilotDaemon, stateRoot, store, close, port };
}

/** The panel's send: POST /api/session/<id>/send with a text. */
const sendFromPanel = (port: number, id: string, text: string): Promise<Response> =>
  fetch(`http://127.0.0.1:${port}/api/session/${id}/send`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text }) });

const userTexts = (records: readonly { t: string }[]): string[] =>
  records.filter((r) => r.t === 'user').map((r) => String((r as { text?: unknown }).text ?? ''));

test('a Copilot session reads the product\'s memory folder under projects/, made with its first session; a finding written there reaches its next turn (plan 1.4)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-copilot-memory-'));
  const projects = join(dir, 'projects');
  await writeFile(join(dir, 'CLAUDE.md'), '# rules\n', 'utf8');
  await mkdir(join(dir, 'skills'));
  const r = answering('claude');
  // No bridge configured here, so the product's folder is the plain `copilot`.
  const { daemon, store, close } = await daemonWith(r.provider, {
    claudeProjectsDir: projects,
    knowledge: { rulesFile: join(dir, 'CLAUDE.md'), skillsDir: join(dir, 'skills') },
  });
  try {
    const turn: CopilotTurn = { id: 't-m1', threadId: 'th-mem', generator: 'image', request: { userMessage: 'seedream characters' }, history: [] };
    const brief = (): string => 'Question about seedream characters.';
    await daemon.copilotTurn(turn, brief);
    const memory = join(projects, 'copilot', 'memory');
    assert.equal((await stat(memory)).isDirectory(), true, 'the folder exists once the first session does');
    assert.doesNotMatch(r.seen[r.seen.length - 1]?.system ?? '', /Relevant measured findings/, 'nothing known yet');

    // A finding written there -- by a development session, by the owner.
    await writeFile(
      join(memory, 'seedream-no-characters.md'),
      '---\nname: seedream-no-characters\ndescription: SeedDream takes no characters (elements); references only\n---\n\nMeasured 2026-10-12.\n',
      'utf8',
    );
    // The context worker re-reads a memory folder at most once per FRESHNESS_RECHECK_MS.
    await new Promise((res) => setTimeout(res, FRESHNESS_RECHECK_MS + 500));
    await daemon.copilotTurn({ ...turn, id: 't-m2', history: [{ role: 'user', content: 'seedream characters' }, { role: 'assistant', content: 'ok' }] }, brief);
    assert.equal((await store.list()).length, 1, 'the same session');
    assert.match(r.seen[r.seen.length - 1]?.system ?? '', /\*\*seedream-no-characters\*\* — SeedDream takes no characters/, 'the next turn knows it');

    // Control: an ordinary session in a plain folder is not handed the product's memory.
    const plain = await store.create('plain', dir, [], false, false, false);
    await (daemon as unknown as { send: (id: string, text: string, prefer: string, by: string) => Promise<void> }).send(plain, 'seedream characters', 'claude', 'owner');
    assert.doesNotMatch(r.seen[r.seen.length - 1]?.system ?? '', /seedream-no-characters/);
  } finally {
    await close();
  }
});

/** Tools a Copilot turn must never be offered: the shell, writes, git, delegates, the owner's lists. */
const NEVER_ON_COPILOT = ['bash', 'powershell', 'write', 'edit', 'remove', 'submit_merge', 'delegate', 'adopt', 'create_skill', 'schedule', 'bg_start', 'todo', 'journal', 'diagnostics'];

test('a message typed into a Copilot session from the panel runs LOCALLY as a copilot-kind turn: light, unsupervised, no shell/write/git/delegate tool, with the owner\'s host tools (two-way talk, part 1)', async () => {
  const r = answering('claude');
  const { daemon, stateRoot, store, close, port } = await daemonWith(r.provider);
  try {
    const turn: CopilotTurn = { id: 't-dev', threadId: 'th-dev', generator: 'image', request: { userMessage: 'dodaj element' }, history: [] };
    await daemon.copilotTurn(turn, () => 'the brief');
    const map = JSON.parse(await readFile(join(stateRoot, 'copilot-bridge-sessions.json'), 'utf8')) as Record<string, string>;
    const sid = map['th-dev'];
    assert.ok(sid !== undefined, 'the turn has its session');
    const calls = r.seen.length;

    const taken = await sendFromPanel(port, sid, 'dodaj dugme u generator i commituj');
    assert.equal(taken.status, 200, await taken.text());
    assert.ok(r.seen.length > calls, 'a worker ran the panel message');
    const offered = r.seen[calls]?.tools ?? [];
    for (const t of NEVER_ON_COPILOT) assert.ok(!offered.includes(t), `${t} offered on a Copilot turn: ${offered.join(',')}`);
    for (const t of ['read', 'done', 'put_file', 'senka_list_sessions', 'senka_status']) assert.ok(offered.includes(t), `${t} missing: ${offered.join(',')}`);
    for (const t of ['senka_send', 'senka_start', 'senka_stop', 'senka_fanout', 'senka_wait']) assert.ok(!offered.includes(t), `${t} offered`);
    const recs = (await store.load(sid))?.records ?? [];
    assert.ok(userTexts(recs).includes('dodaj dugme u generator i commituj'), 'the message is in the Copilot session');
    const route = [...recs].reverse().find((x) => x.t === 'route') as Record<string, unknown> | undefined;
    assert.equal(route?.['klass'], 'light', 'the fixed fast class of a Copilot turn');
    assert.equal(route?.['supervised'], false, 'no supervisor');

    // Control: an ordinary session in the same state root still gets the shell.
    const plain = await store.create('plain', stateRoot, [], false, false, false);
    const before = r.seen.length;
    const ok = await sendFromPanel(port, plain, 'hello');
    assert.equal(ok.status, 200, await ok.text());
    const plainTools = r.seen[before]?.tools ?? [];
    assert.ok(plainTools.includes('bash') && plainTools.includes('write'), `an ordinary turn keeps the shell: ${plainTools.join(',')}`);
    assert.ok(!plainTools.includes('put_file'), 'put_file is a Copilot host tool only');
  } finally {
    await close();
  }
});

test('a Copilot turn that CALLS bash / write / delegate anyway is refused by code, not by the brief (two-way talk, part 1)', async () => {
  const results: string[] = [];
  let step = 0;
  const provider: Provider = {
    id: 'claude',
    capabilities: ['shell', 'write', 'judgement'],
    async send(messages: readonly Message[]): Promise<Turn> {
      step++;
      for (const m of messages) if (m.role === 'tool') results.push(m.content);
      if (step === 1) {
        return {
          text: '',
          toolCalls: [
            { id: 'b1', name: 'bash', input: { command: 'git status' } },
            { id: 'w1', name: 'write', input: { path: 'x.txt', content: 'x' } },
            { id: 'g1', name: 'delegate', input: { task: 'commit it' } },
          ],
          stop: 'tools',
        };
      }
      if (step === 2) return { text: '', toolCalls: [{ id: 'd1', name: 'done', input: { report: 'ok' } }], stop: 'tools' };
      return { text: '', toolCalls: [], stop: 'end' };
    },
  };
  const { daemon, stateRoot, close } = await daemonWith(provider);
  try {
    const turn: CopilotTurn = { id: 't-b', threadId: 'th-b', generator: 'image', request: { userMessage: 'run git' }, history: [] };
    await daemon.copilotTurn(turn, () => 'the brief');
    const refused = results.filter((t) => /Refused by policy: (bash|write|delegate) is not offered on a Copilot turn/.test(t));
    assert.equal(refused.length, 3, results.join('\n---\n'));
    const { readdir } = await import('node:fs/promises');
    const all = await readdir(join(stateRoot, 'copilot-work'), { recursive: true });
    assert.ok(!all.some((f) => String(f).endsWith('x.txt')), 'nothing was written');
  } finally {
    await close();
  }
});

test('a corrective retry runs in the SAME session as the first attempt -- planned afresh, an empty history reads as "clear chat" (plan 0.3)', async () => {
  const r = answering('claude', 'Nema bloka.');
  const { daemon, stateRoot, store, close } = await daemonWith(r.provider);
  try {
    // The chat's FIRST message: no history. After the first attempt the session
    // has a user turn, so planCopilotSession would call a second run a clear.
    const turn: CopilotTurn = { id: 't1', threadId: 'th1', generator: 'image', request: { userMessage: 'dodaj element' }, history: [] };
    const run = (t: CopilotTurn, opts?: CopilotRunOptions) =>
      daemon.copilotTurn(t, (first) => (opts?.retry === true ? 'End with the json block.' : `the brief (first=${first})`), opts);

    await run(turn);
    const map = JSON.parse(await readFile(join(stateRoot, 'copilot-bridge-sessions.json'), 'utf8')) as Record<string, string>;
    const sid = map['th1'];
    assert.ok(sid !== undefined, 'the thread has its session');
    assert.equal((await store.list()).length, 1);

    await run(turn, { retry: true });
    assert.equal((await store.list()).length, 1, 'the retry opened no session');
    const texts = userTexts((await store.load(sid))?.records ?? []);
    assert.equal(texts.length, 2, 'both attempts are turns of the one session');
    // The worker reads the brief; the log draws only what the person typed (record field `shown`).
    const shown = ((await store.load(sid))?.records ?? []).filter((x) => x.t === 'user').map((x) => (x as { shown?: unknown }).shown);
    assert.deepEqual(shown, ['dodaj element', 'dodaj element']);
    assert.match(texts[1] ?? '', /^End with the json block\./);
    assert.doesNotMatch(texts[1] ?? '', /cleared this image generator's chat/, 'not read as a cleared chat');
    // The worker answering the retry saw the first attempt in front of it.
    const retryCall = r.seen.find((c) => c.messages.some((m) => m.role === 'user' && /End with the json block/.test(m.content)));
    assert.ok(retryCall !== undefined);
    assert.ok(retryCall.messages.some((m) => m.role === 'user' && /the brief \(first=true\)/.test(m.content)), 'the first attempt is in the retry\'s history');

    // Control: the same turn planned afresh IS a cleared chat -> a new session.
    await run(turn);
    assert.equal((await store.list()).length, 2);
    // A retry for a turn whose first attempt did not run in this process is refused, not planned.
    await assert.rejects(run({ ...turn, id: 't-other' }, { retry: true }), /no session to retry turn t-other/);
    assert.equal((await store.list()).length, 2);
  } finally {
    await close();
  }
});

test('/api/status flags a Copilot session `copilot: true` for the rail\'s own section; an ordinary session is not flagged (2026-10-12)', async () => {
  // Measured 2026-10-12: Copilot sessions work in <state>/copilot-work, which
  // sits inside Senka's checkout, so the rail filed them under Senka -- and,
  // usually ticked done, hid them. The flag is what lets the panel give them
  // a section of their own.
  const r = answering('claude');
  const { daemon, stateRoot, store, close, port } = await daemonWith(r.provider);
  try {
    await daemon.copilotTurn({ id: 't-rail', threadId: 'th-rail', generator: 'image', request: { userMessage: 'hi' }, history: [] }, () => 'the brief');
    const map = JSON.parse(await readFile(join(stateRoot, 'copilot-bridge-sessions.json'), 'utf8')) as Record<string, string>;
    const copilotId = map['th-rail'];
    assert.ok(copilotId !== undefined);
    const plainId = await store.create('plain', tmpdir(), [], false, false, false);

    const res = await fetch(`http://127.0.0.1:${port}/api/status`);
    assert.equal(res.status, 200);
    const s = (await res.json()) as { sessions: { id: string; copilot?: boolean }[]; copilotProduct?: string };
    assert.equal(s.sessions.find((x) => x.id === copilotId)?.copilot, true, 'the Copilot session is flagged');
    const plain = s.sessions.find((x) => x.id === plainId);
    assert.ok(plain !== undefined, 'the ordinary session is listed');
    assert.equal(plain.copilot, undefined, 'and not flagged');
    assert.equal(s.copilotProduct, undefined, 'no bridge configured, no product named');
  } finally {
    await close();
  }
});

test('an image and a video session of one folder are two Senka sessions, each filed with its event, folder and generator (owner, 2026-11-08)', async () => {
  // Measured 2026-11-08: one Senka session per folder held the folder's image AND
  // video chat, so a video answer read as the image generator's. Now one per app session.
  const r = answering('claude');
  const { daemon, stateRoot, close, port } = await daemonWith(r.provider);
  try {
    const place = { eventId: 'aaaaaaaa-0000-4000-8000-000000000001', eventTitle: 'UK 2026', folderId: 'bbbbbbbb-0000-4000-8000-000000000002', folderTitle: 'Harbour' };
    await daemon.copilotTurn({ id: 't-i', threadId: 'th-image', generator: 'image', request: { userMessage: 'a poster' }, history: [], place }, () => 'the brief');
    await daemon.copilotTurn({ id: 't-v', threadId: 'th-video', generator: 'video', request: { userMessage: 'a dolly shot' }, history: [], place }, () => 'the brief');
    const map = JSON.parse(await readFile(join(stateRoot, 'copilot-bridge-sessions.json'), 'utf8')) as Record<string, string>;
    assert.ok(map['th-image'] !== undefined && map['th-video'] !== undefined);
    assert.notEqual(map['th-image'], map['th-video'], 'two sessions');
    assert.equal(Object.keys(map).some((k) => k.startsWith('folder:') || k.startsWith('thread:')), false, 'no folder session, no thread marks');
    const places = JSON.parse(await readFile(join(stateRoot, 'copilot-bridge-places.json'), 'utf8')) as Record<string, unknown>;
    assert.deepEqual(places[map['th-video']!], { event: 'UK 2026', folder: 'Harbour', generator: 'video', threadId: 'th-video', folderId: 'bbbbbbbb-0000-4000-8000-000000000002' });

    const s = (await (await fetch(`http://127.0.0.1:${port}/api/status`)).json()) as { sessions: { id: string; title: string; copilotPlace?: { generator: string } }[] };
    const video = s.sessions.find((x) => x.id === map['th-video']);
    assert.equal(video?.copilotPlace?.generator, 'video', 'the rail is told where it sits');
    assert.equal(video?.title, 'Video · a dolly shot');
  } finally {
    await close();
  }
});

test('a Copilot turn makes its folder\'s prompt page once, and takes it back from another session without touching its content', async () => {
  const r = answering('claude');
  const { daemon, stateRoot, close } = await daemonWith(r.provider);
  const pages = (daemon as unknown as { pages: { meta(id: string): Promise<{ versions: unknown[] } | null>; data(id: string): Promise<{ data: Record<string, unknown> }>; change(id: string, c: unknown): Promise<unknown> } }).pages;
  try {
    const folderId = 'cccccccc-0000-4000-8000-000000000003';
    const id = `prompt-${folderId}`;
    const place = { eventId: 'aaaaaaaa-0000-4000-8000-000000000001', eventTitle: 'UK 2026', folderId, folderTitle: 'Harbour' };
    const turn = (n: string) => ({ id: `t-${n}`, threadId: `th-${n}`, generator: 'image' as const, request: { userMessage: 'a poster' }, history: [], place });
    const sessions = async () => JSON.parse(await readFile(join(stateRoot, 'copilot-bridge-sessions.json'), 'utf8')) as Record<string, string>;
    const owner = async (): Promise<string | undefined> => {
      const m = (await pages.meta(id)) as unknown as Parameters<typeof currentSession>[0] | null;
      return m === null ? undefined : currentSession(m);
    };

    assert.equal(await pages.meta(id), null, 'no page before the first turn');
    await daemon.copilotTurn(turn('a'), () => 'the brief');
    const a = (await sessions())['th-a'];
    assert.equal(await owner(), a, 'the first turn made the page and its session holds it');
    await pages.change(id, { action: 'merge', value: { note: 'mine' } });

    const versions = (await pages.meta(id))!.versions.length;
    await daemon.copilotTurn(turn('a2'), () => 'the brief');
    const a2 = (await sessions())['th-a2'];
    assert.equal(await owner(), a2, 'a later session of the folder gets the page');
    assert.equal((await pages.data(id)).data.note, 'mine', 'the content is untouched');
    const after = (await pages.meta(id))!.versions.length;
    assert.equal(after, versions + 1, 'one republish, not a new page');

    await daemon.copilotTurn({ ...turn('a2'), id: 't-a2b' }, () => 'the brief');
    assert.equal(await owner(), (await sessions())['th-a2'], 'a second turn of the holder keeps the page, one page per folder');
    assert.equal((await pages.data(id)).data.note, 'mine');
  } finally {
    await close();
  }
});
