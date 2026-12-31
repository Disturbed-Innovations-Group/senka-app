/**
 * What is spoken in voice mode is written into the session open on screen
 * (owner, 2026-12-31), and a worker reads it only when asked: the line is in
 * the session's file and comes back through `history`, and it is in none of
 * the messages a model is sent -- a work step, a Chat answer, a side question.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Daemon } from './daemon.ts';
import type { Provider, Turn } from './providers.ts';
import { toMessages, type Record_, type SessionSnapshot } from './state.ts';
import { historyText } from './history-tool.ts';
import { voiceKey, voiceLineFrom } from './voice-lines.ts';
import { parseQuery, searchRecords } from './session-search.ts';
import { sessionsFound } from './voice-find.ts';
import { termsOf } from './voice-vault.ts';
import { SHAREABLE, redactForPublicLink, redactForShare } from './share-redact.ts';
import { planAppMirror } from './app-mirror.ts';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..', 'web');
const { recentLines } = await import(pathToFileURL(join(WEB, 'voice-flow.js')).href);

const say = (text: string): Turn => ({ text, toolCalls: [], stop: 'end' });
const post = (url: string, body: unknown): Promise<Response> =>
  fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
type Rec = Record<string, unknown>;

/** Said aloud, with a word nothing else in the test holds. */
const SPOKEN = 'Kolika je širina ugradnog vodokotlića žirafa-17?';
const ANSWERED = 'Oko pedeset centimetara, žirafa-17.';

test('a spoken line is written into its session once, starts no turn, reaches no model, and history reads it back', async () => {
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-voiceline-state-'));
  const work = await mkdtemp(join(tmpdir(), 'senka-voiceline-work-'));
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  let called!: () => void;
  const started = new Promise<void>((r) => (called = r));
  /** Everything every model call was sent, by the kind of call. */
  const sent: { kind: string; text: string }[] = [];
  let calls = 0;
  const provider: Provider = {
    id: 'alpha',
    capabilities: ['shell', 'write'],
    async send(messages, _tools, system): Promise<Turn> {
      calls++;
      const text = `${system}\n${messages.map((m) => String(m.content)).join('\n')}`;
      if (calls === 1) {
        sent.push({ kind: 'work step', text });
        called();
        await held;
        return say('the task is done');
      }
      sent.push({ kind: /CHAT MODE/.test(system) ? 'chat answer' : 'side question', text });
      return say('Zdravo.');
    },
  };
  const daemon = new Daemon({ port: 0, stateRoot, providers: [provider], system: 'test system' });
  const { port, close } = await daemon.start();
  const base = `http://127.0.0.1:${port}`;
  try {
    const { id } = (await (await post(`${base}/api/session`, { title: 't', workDir: work, scope: [] })).json()) as { id: string };
    const records = async (): Promise<Rec[]> => ((await (await fetch(`${base}/api/session/${id}`)).json()) as { records: Rec[] }).records;
    const voice = `${base}/api/session/${id}/voice`;

    assert.equal((await post(voice, { talk: 't1', turn: 1, role: 'user', text: SPOKEN })).status, 200);
    assert.equal((await post(voice, { talk: 't1', turn: 1, role: 'assistant', text: ANSWERED, interrupted: true })).status, 200);
    // The same line again, twice at once and with other words: one line is written once.
    const again = await Promise.all([1, 2].map(() => post(voice, { talk: 't1', turn: 1, role: 'user', text: 'a late packet' })));
    assert.deepEqual(await Promise.all(again.map(async (r) => [r.status, ((await r.json()) as Rec)['existing']])), [[200, true], [200, true]]);
    // Two requests for one new line at once: still one.
    await Promise.all([1, 2].map(() => post(voice, { talk: 't1', turn: 2, role: 'user', text: 'Druga rečenica.' })));
    assert.equal((await post(voice, { talk: 't1', turn: 1, role: 'system', text: 'x' })).status, 400);
    assert.equal((await post(voice, { talk: 't1', turn: 1, role: 'user', text: '   ' })).status, 400, 'an empty line is not a line');
    assert.equal((await post(`${base}/api/session/nobody-here/voice`, { talk: 't1', turn: 1, role: 'user', text: 'x' })).status, 404);

    let spoken = (await records()).filter((r) => r['t'] === 'voice');
    assert.deepEqual(spoken.map((r) => [r['role'], r['text'], r['turn'], r['interrupted']]), [
      ['user', SPOKEN, 1, undefined], ['assistant', ANSWERED, 1, true], ['user', 'Druga rečenica.', 2, undefined],
    ]);
    assert.match(await readFile(join(stateRoot, 'sessions', `${id}.jsonl`), 'utf8'), /"t":"voice"[^\n]*žirafa-17/, "it is in the session's own file");
    const got = (await (await fetch(voice)).json()) as { rows: Rec[] };
    assert.equal(got.rows.length, 3, 'the panel reads the spoken lines back from the session');
    assert.equal((await records()).some((r) => r['t'] === 'user' || r['t'] === 'outcome'), false, 'speaking started no turn');

    // A work step, with a side question and a Chat answer while it runs.
    assert.equal((await post(`${base}/api/session/${id}/send`, { text: 'start the task', detach: true })).status, 200);
    await started;
    assert.equal((await post(voice, { talk: 't1', turn: 3, role: 'user', text: 'Rečeno dok radnik radi, žirafa-17.' })).status, 200, 'taken while a turn runs');
    assert.equal((await post(`${base}/api/session/${id}/btw`, { text: 'zašto?' })).status, 200);
    assert.equal((await post(`${base}/api/session/${id}/btw`, { text: 'a u četu?', chat: true })).status, 200);
    release();
    for (let i = 0; i < 200 && !(await records()).some((r) => r['t'] === 'outcome'); i++) await new Promise((r) => setTimeout(r, 50));

    assert.deepEqual(sent.map((s) => s.kind).sort(), ['chat answer', 'side question', 'work step']);
    for (const s of sent) {
      assert.ok(s.text.includes('start the task'), `the ${s.kind} was sent the session`);
      assert.ok(!s.text.includes('žirafa-17') && !s.text.includes('Druga rečenica'), `the ${s.kind} was not sent what was spoken`);
    }
    const all = await records();
    assert.equal(all.filter((r) => r['t'] === 'user').length, 1, 'the only message is the typed one');
    assert.equal(all.filter((r) => r['t'] === 'outcome').length, 1);

    // The worker reads it when asked: the same log, through `history`.
    const read = historyText(all as unknown as Record_[], { pattern: 'žirafa-17' });
    assert.equal(read.ok, true);
    assert.match(read.text, /spoken in voice mode \(the person\): Kolika je širina ugradnog vodokotlića žirafa-17\?/);
    assert.match(read.text, /spoken in voice mode \(Senka, interrupted\): Oko pedeset centimetara, žirafa-17\./);

    // After a restart the lines are still one each: the names are read from the log.
    spoken = all.filter((r) => r['t'] === 'voice');
    assert.equal(spoken.length, 4);

    // The rail's find box finds the session by a word that was only ever spoken in it.
    type Found = { sessions?: { id: string; top: { kind: string; snippet: string }[] }[] };
    let found: Found = {};
    for (let i = 0; i < 100 && found.sessions === undefined; i++) {
      const res = await fetch(`${base}/api/sessions/search?${new URLSearchParams({ q: 'vodokotlića' })}`);
      if (res.status === 200) found = (await res.json()) as Found;
      else await new Promise((r) => setTimeout(r, 50));
    }
    assert.deepEqual(found.sessions?.map((s) => s.id), [id]);
    assert.match(found.sessions?.[0]?.top[0]?.snippet ?? '', /vodokotlića/);

    // A session marked done takes no more of the talk.
    assert.equal((await post(`${base}/api/session/${id}/done`, { done: true })).status, 200);
    const refused = await post(voice, { talk: 't1', turn: 4, role: 'user', text: 'posle kraja' });
    assert.equal(refused.status, 409);
    assert.equal(((await refused.json()) as Rec)['done'], true);
  } finally {
    release();
    await close();
  }

  // A new daemon on the same state: a line it already holds is not written a second time.
  const second = new Daemon({ port: 0, stateRoot, providers: [provider], system: 'test system' });
  const next = await second.start();
  try {
    const b = `http://127.0.0.1:${next.port}`;
    const row = ((await (await fetch(`${b}/api/status`)).json()) as { sessions: Rec[] }).sessions[0]!;
    const id = String(row['id']);
    assert.equal((await post(`${b}/api/session/${id}/done`, { done: false })).status, 200);
    const r = await post(`${b}/api/session/${id}/voice`, { talk: 't1', turn: 1, role: 'user', text: SPOKEN });
    assert.equal(((await r.json()) as Rec)['existing'], true);
    const rows = ((await (await fetch(`${b}/api/session/${id}/voice`)).json()) as { rows: Rec[] }).rows;
    assert.equal(rows.length, 4);
    // "Ponovi šta smo pričali" after the restart: the voice reads the session's own lines (web/voice.js recallHere).
    assert.deepEqual(recentLines(rows, 'vodokotlića').map((l: Rec) => [l['role'], l['text'], l['interrupted']]), [['user', SPOKEN, undefined], ['assistant', ANSWERED, true]]);
    assert.equal(recentLines(rows).length, 4, 'with no topic: the last exchanges, oldest first');
    const voiceJs = await readFile(join(WEB, 'voice.js'), 'utf8');
    assert.ok(voiceJs.includes('const lines = recentLines(await spokenHere(), query);'), 'recall_private answers from the session');
    assert.ok(voiceJs.includes('fetch(`/api/session/${encodeURIComponent(sourceSession)}/voice`'), 'and reads its own lines');
  } finally {
    await next.close();
  }
});

test('a Chat session answers without what was spoken in it', async () => {
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-voicechat-state-'));
  const work = await mkdtemp(join(tmpdir(), 'senka-voicechat-work-'));
  const sent: string[] = [];
  const provider: Provider = {
    id: 'alpha',
    capabilities: ['shell', 'write'],
    async send(messages, _tools, system): Promise<Turn> {
      sent.push(`${system}\n${messages.map((m) => String(m.content)).join('\n')}`);
      return say('Zdravo.');
    },
  };
  const daemon = new Daemon({ port: 0, stateRoot, providers: [provider], system: 'test system' });
  const { port, close } = await daemon.start();
  const base = `http://127.0.0.1:${port}`;
  try {
    const { id } = (await (await post(`${base}/api/session`, { title: 'session', workDir: work, scope: [], chatSession: true })).json()) as { id: string };
    assert.equal((await post(`${base}/api/session/${id}/voice`, { talk: 't1', turn: 1, role: 'user', text: SPOKEN })).status, 200);
    const r = await post(`${base}/api/session/${id}/send`, { text: 'napisano pitanje', detach: true });
    assert.equal(r.status, 202, 'a Chat answer, not a work turn');
    const records = async (): Promise<Rec[]> => ((await (await fetch(`${base}/api/session/${id}`)).json()) as { records: Rec[] }).records;
    for (let i = 0; i < 200 && !(await records()).some((x) => x['t'] === 'outcome'); i++) await new Promise((res) => setTimeout(res, 50));
    assert.ok(sent.length > 0 && sent.every((s) => /CHAT MODE/.test(s)), 'the Chat model was asked');
    assert.ok(sent.some((s) => s.includes('napisano pitanje')));
    assert.ok(!sent.some((s) => s.includes('žirafa-17')), 'the Chat answer was not sent what was spoken');
  } finally {
    await close();
  }
});

test('toMessages never replays a spoken line', () => {
  const snap = {
    records: [
      { t: 'user', at: 'u1', text: 'go' },
      { t: 'voice', at: 'v1', role: 'user', text: SPOKEN, talk: 't1', turn: 1 },
      { t: 'voice', at: 'v2', role: 'assistant', text: ANSWERED, talk: 't1', turn: 1 },
    ] as unknown as Record_[],
  } as unknown as SessionSnapshot;
  for (const forProvider of [undefined, 'alpha']) {
    const text = toMessages(snap, forProvider).map((m) => String(m.content)).join('\n');
    assert.ok(text.includes('go'));
    assert.ok(!text.includes('žirafa-17'));
  }
});

test('a spoken line is cleaned, and named by its talk, turn, speaker and part', () => {
  assert.equal(voiceLineFrom({}), null);
  assert.equal(voiceLineFrom({ talk: '../x', turn: 1, role: 'user', text: 'a' }), null, 'a talk id is letters, digits, dash and underscore');
  assert.equal(voiceLineFrom({ talk: 't', turn: 1.5, role: 'user', text: 'a' }), null);
  assert.equal(voiceLineFrom({ talk: 't', turn: 1, role: 'user', text: 'a', part: 1 }), null, 'a part is the second or later');
  const line = voiceLineFrom({ talk: 't', turn: 2, role: 'assistant', text: `  ${'x'.repeat(5000)}  `, part: 2, interrupted: true, at: 'ignored', t: 'user' })!;
  assert.deepEqual({ ...line, text: line.text.length }, { role: 'assistant', text: 4000, talk: 't', turn: 2, part: 2, interrupted: true });
  assert.equal(voiceKey(line), 't:2:assistant:2');
  assert.equal(voiceKey({ talk: 't', turn: 2, role: 'assistant' }), 't:2:assistant:1');
  assert.notEqual(voiceKey({ talk: 't', turn: 2, role: 'user' }), voiceKey({ talk: 'u', turn: 2, role: 'user' }));
});

test('what was spoken is found by search, and travels in neither a share nor the app mirror', async () => {
  const at = (n: number): string => `2026-12-31T08:00:${String(n).padStart(2, '0')}.000Z`;
  const records = [
    { t: 'user', at: at(1), text: 'napravi video kupatila' },
    { t: 'tool', at: at(2), provider: 'claude', name: 'mcp__stvorio__generate_video', input: { prompt: 'kupatilo u zoru', model: 'seedance-2.0-pro' }, callId: 'c1' },
    { t: 'result', at: at(3), ok: true, detail: '{"ok": true, "jobId": "j1", "folder": "Kupatilo"}', callId: 'c1' },
    { t: 'voice', at: at(4), role: 'user', text: SPOKEN, talk: 't1', turn: 1 },
    { t: 'voice', at: at(5), role: 'assistant', text: ANSWERED, talk: 't1', turn: 1, interrupted: true },
    { t: 'outcome', at: at(6), provider: 'claude', status: 'done', report: 'Video je poslat na izradu.' },
  ] as unknown as Record_[];
  const holds = (v: unknown): boolean => /žirafa-17|vodokotlić|"voice"/.test(JSON.stringify(v));

  // Search: the rail's and the Chat's (session-search.ts), and the voice's own "nađi" (voice-find.ts).
  assert.deepEqual(searchRecords('s', records, parseQuery('žirafa-17')!)?.top.map((h) => h.kind).sort(), ['assistant', 'user'], "under the speaker's kind");
  const heard = await sessionsFound({ sessions: async () => [{ id: 's', title: 'Kupatilo' }], conversation: async () => records }, termsOf('vodokotlić'));
  assert.match(heard, /^SESSIONS: 1 of 1 hold the words/);

  // A share to a teammate and a public link carry only the kinds they know: a spoken line is not one.
  assert.equal(SHAREABLE.has('voice'), false);
  const share = redactForShare(records);
  assert.deepEqual(share.records.map((r) => r.t), ['user', 'tool', 'result', 'outcome']);
  assert.equal(holds(share.records), false);
  const link = redactForPublicLink(records);
  assert.ok(link !== null && link.records.length === 2);
  assert.equal(holds(link.records), false);

  // The app's copy of the conversation (app-mirror.ts): the typed message and the request, nothing spoken.
  const mirror = planAppMirror(records, 'sess-1', { server: 'stvorio', product: 'Stvorio' });
  assert.deepEqual(mirror?.messages.map((m) => m.role), ['user', 'assistant']);
  assert.equal(holds(mirror), false);
});
