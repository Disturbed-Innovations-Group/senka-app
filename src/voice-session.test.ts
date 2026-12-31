/**
 * A talk is written into the session open on screen, line by line (owner,
 * 2026-12-31): "priču vezuje za sesiju i stavlja čet u sesiju". With no
 * session open, the first spoken sentence opens one and names it; her greeting
 * alone, an empty sentence, or the voice switched on and off open nothing.
 *
 * Driven with the real pieces: web/voice-flow.js closes the lines, the panel's
 * own senkaVoiceLine and ensureSession (lifted from web/app.js) pick the
 * session, and a real daemon writes and lists them. What stands in is the
 * microphone and createSession's screen work.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Daemon } from './daemon.ts';
import { downloadsDir, downloadsRoot } from './downloads.ts';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..', 'web');
const flow = await import(pathToFileURL(join(WEB, 'voice-flow.js')).href);
type Rec = Record<string, unknown>;
type Line = { talk: string; role: string; turn: number; text: string; part?: number; interrupted?: boolean };

function lift(src: string, name: string): string {
  let head = src.indexOf(`function ${name}(`);
  assert.notEqual(head, -1, `${name}() is no longer in web/app.js`);
  if (src.slice(head - 6, head) === 'async ') head -= 6;
  let depth = 0;
  let started = false;
  for (let i = head; i < src.length; i++) {
    if (src[i] === '{') {
      depth++;
      started = true;
    } else if (src[i] === '}' && --depth === 0 && started) return src.slice(head, i + 1);
  }
  throw new Error(`${name}() has unbalanced braces`);
}

/** The panel's part, from web/app.js as it is: which session a closed line goes to, and the one opened when there is none. */
async function panel(base: string, work: string) {
  const src = (await readFile(join(WEB, 'app.js'), 'utf8')).replaceAll('\r\n', '\n');
  const from = src.indexOf('  let voiceTail = Promise.resolve();');
  const end = '  root.senkaVoiceSettled = () => voiceTail;';
  const to = src.indexOf(end, from);
  assert.ok(from !== -1 && to !== -1, 'senkaVoiceLine is in web/app.js');
  // A talk's session is opened with the default title and no first message, whatever is typed in the composer.
  assert.match(src, /await ensureSession\(''\)/);
  assert.match(src, /async function startSession\(workDir, seedMessage = input\?\.value \?\? ''\) \{/);
  assert.match(src, /\.\.\.\(seedMessage === '' \? \{\} : \{/);
  const state: { sessionId: string | null } = { sessionId: null };
  let created = 0;
  const host = {
    api: async (path: string, init?: RequestInit): Promise<Rec> => {
      const res = await fetch(base + path, { ...init, headers: { 'content-type': 'application/json' } });
      const body = (await res.json()) as Rec;
      if (!res.ok) throw Object.assign(new Error(String(body['error'])), { status: res.status });
      return body;
    },
  };
  const createSession = async (seed: unknown): Promise<string> => {
    assert.equal(seed, '', 'a talk never seeds the session with the composer\'s words');
    created++;
    const r = await host.api('/api/session', { method: 'POST', body: JSON.stringify({ title: 'session', workDir: work, scope: [] }) });
    state.sessionId = String(r['id']);
    return state.sessionId;
  };
  const root: { senkaVoiceLine: (l: Line) => Promise<void>; senkaVoiceSettled: () => Promise<void> } = {} as never;
  /** What this view drew itself, with the session that was on screen: [session, text]. */
  const drawn: [string | null, string][] = [];
  const spokenLine = (l: Line): void => void drawn.push([state.sessionId, l.text]);
  let railReads = 0;
  const refreshStatus = (): void => void railReads++;
  new Function('state', 'host', 'root', 'createSession', 'spokenLine', 'refreshStatus', `let sessionInFlight = null;\n${lift(src, 'ensureSession')}\n${src.slice(from, to + end.length)}`)(state, host, root, createSession, spokenLine, refreshStatus);
  const failed: unknown[] = [];
  /** A talk as voice.js opens one: every closed line goes to the panel. */
  const talk = (id: string) => flow.privateTalks((line: Line) => void root.senkaVoiceLine(line).catch((e: unknown) => failed.push(e)))(id);
  return { state, root, talk, failed, drawn, created: () => created, railReads: () => railReads };
}

async function boot() {
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-voicesession-state-'));
  const work = await mkdtemp(join(tmpdir(), 'senka-voicesession-work-'));
  const daemon = new Daemon({ port: 0, stateRoot, providers: [], system: 'test system' });
  const { port, close } = await daemon.start();
  const base = `http://127.0.0.1:${port}`;
  const rows = async (): Promise<Rec[]> => ((await (await fetch(`${base}/api/status`)).json()) as { sessions: Rec[] }).sessions;
  const session = async (id: string): Promise<Rec & { records: Rec[] }> => (await (await fetch(`${base}/api/session/${id}`)).json()) as Rec & { records: Rec[] };
  const spoken = async (id: string): Promise<unknown[][]> => (await session(id)).records.filter((r) => r['t'] === 'voice').map((r) => [r['role'], r['text']]);
  return { stateRoot, work, base, close, rows, session, spoken };
}

test('with no session open, the first spoken sentence opens one and names it; nothing else does', async () => {
  const d = await boot();
  try {
    const p = await panel(d.base, d.work);

    // Voice on and off without a word: her greeting waits for the owner, and opens nothing.
    const silent = p.talk('talk-0');
    silent.write('assistant', 'Ćao! Šta ti treba?', 0);
    silent.finish();
    silent.write('user', '   ', 1, true);
    silent.close();
    await p.root.senkaVoiceSettled();
    assert.equal(p.created(), 0);
    assert.deepEqual(await d.rows(), [], 'no session, and none called "Glas"');
    assert.deepEqual(await readdir(join(d.stateRoot, 'sessions')).catch(() => []), []);

    // The first sentence: one session, named after it, holding her greeting before it.
    const SAID = 'Kolika je širina ugradnog vodokotlića?';
    const t = p.talk('talk-1');
    t.write('assistant', 'Ćao! Šta ti treba?', 0);
    t.finish();
    t.write('user', 'Kolika je', 1);
    t.write('user', SAID, 1, true);
    t.write('assistant', 'Oko pedeset centimetara.', 1);
    t.finish();
    t.write('user', 'A dubina?', 2, true);
    await p.root.senkaVoiceSettled();
    assert.deepEqual(p.failed, []);
    assert.equal(p.created(), 1, 'one session for the whole talk');
    assert.equal(p.railReads(), 1, 'the rail is read again once, for the name the sentence gave it');
    let listed = await d.rows();
    assert.equal(listed.length, 1);
    const first = String(listed[0]!['id']);
    assert.equal(p.state.sessionId, first, 'and it is the one on screen');
    assert.deepEqual([listed[0]!['title'], listed[0]!['titleDerived'], listed[0]!['voice']], [SAID, true, true], 'named after the sentence, as a guess the owner may keep, marked Voice');
    assert.equal((await d.session(first))['title'], SAID);
    assert.deepEqual(await d.spoken(first), [
      ['assistant', 'Ćao! Šta ti treba?'], ['user', SAID], ['assistant', 'Oko pedeset centimetara.'], ['user', 'A dubina?'],
    ]);
    assert.equal((await d.session(first)).records.some((r) => r['t'] === 'user' || r['t'] === 'outcome'), false, 'a talk is not a task: no message, no turn');
    // The view draws what it wrote without waiting for the stream of the session it has just opened.
    assert.deepEqual(p.drawn, [[first, 'Ćao! Šta ti treba?'], [first, SAID], [first, 'Oko pedeset centimetara.'], [first, 'A dubina?']]);

    // A long sentence: 48 characters and the ellipsis, cut on a word where there is one.
    const open = async (id: string, said: string): Promise<Rec> => {
      p.state.sessionId = null; // New session pressed, nothing typed
      const talk = p.talk(id);
      talk.write('user', said, 1, true);
      talk.close();
      await p.root.senkaVoiceSettled();
      const row = (await d.rows()).find((r) => r['id'] === p.state.sessionId);
      assert.ok(row, `the talk ${id} opened a session`);
      return row;
    };
    const unbroken = 'x'.repeat(300);
    assert.equal((await open('talk-2', unbroken))['title'], `${'x'.repeat(48)}…`);
    const long = `Hoću da vidimo kupatilo u ovoj kući ${'i sve mere u njemu '.repeat(15)}`.trim();
    assert.ok(long.length >= 300);
    const title = String((await open('talk-3', long))['title']);
    assert.ok(title.endsWith('…') && title.length <= 49 && long.startsWith(title.slice(0, -1)), title);

    // Letters and marks a file name cannot hold: the name is kept word for word, and no path is made of it.
    const ODD = 'Šta je sa čćžšđ: kupatilo?';
    const odd = await open('talk-4', ODD);
    assert.equal(odd['title'], ODD);
    const id = String(odd['id']);
    assert.ok((await readdir(join(d.stateRoot, 'sessions'))).includes(`${id}.jsonl`), "the session's file is named by its id");
    const folder = basename(await downloadsDir(downloadsRoot(d.stateRoot), { id, title: String((await d.session(id))['title']) }));
    assert.match(folder, /^[a-z0-9]+(?:-[a-z0-9]+)*$/, `a folder Windows takes (${folder})`);
    assert.ok(folder.startsWith('sta-je-sa-') && folder.endsWith(`-${id.slice(0, 8)}`), folder);

    // Two talks that begin with the same sentence are two sessions.
    const a = await open('talk-5', 'Ista prva rečenica.');
    const b = await open('talk-6', 'Ista prva rečenica.');
    assert.notEqual(a['id'], b['id']);
    assert.deepEqual([a['title'], b['title']], ['Ista prva rečenica.', 'Ista prva rečenica.']);

    listed = await d.rows();
    assert.equal(listed.length, 6, 'one session per talk that had a sentence, none for the silent one');
    assert.equal(p.created(), 6);
    assert.deepEqual(p.failed, []);
  } finally {
    await d.close();
  }
});

test('a line goes to the session open when it closed: before a switch in the first, after it in the second, none in both', async () => {
  const d = await boot();
  try {
    const p = await panel(d.base, d.work);
    const make = async (): Promise<string> => String(((await (await fetch(`${d.base}/api/session`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: 't', workDir: d.work, scope: [] }) })).json()) as Rec)['id']);
    const [one, two] = [await make(), await make()];
    p.state.sessionId = one;
    const t = p.talk('talk-1');
    t.write('user', 'Prva rečenica, u prvoj sesiji.', 1, true);
    t.write('assistant', 'Odgovor na prvu', 1);
    // The owner opens the other session while she is still talking, and speaks there.
    p.state.sessionId = two;
    t.write('assistant', 'Odgovor na prvu, dovršen posle promene.', 1);
    t.write('user', 'Druga rečenica, u drugoj sesiji.', 2, true);
    t.close();
    await p.root.senkaVoiceSettled();
    assert.deepEqual(p.failed, []);
    assert.equal(p.created(), 0, 'a session was open the whole time');
    assert.deepEqual(await d.spoken(one), [['user', 'Prva rečenica, u prvoj sesiji.']]);
    assert.deepEqual(await d.spoken(two), [['assistant', 'Odgovor na prvu, dovršen posle promene.'], ['user', 'Druga rečenica, u drugoj sesiji.']]);
    // A line of the session that is no longer on screen is written there and not drawn here.
    assert.deepEqual(p.drawn, [[two, 'Odgovor na prvu, dovršen posle promene.'], [two, 'Druga rečenica, u drugoj sesiji.']]);

    // A session marked done takes no more: the line is refused and said, not written elsewhere.
    await fetch(`${d.base}/api/session/${two}/done`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ done: true }) });
    const late = p.talk('talk-2');
    late.write('user', 'Posle kraja.', 1, true);
    await p.root.senkaVoiceSettled();
    assert.equal(p.failed.length, 1);
    const refused: unknown = p.failed[0];
    assert.equal((refused as { status?: number }).status, 409);
    assert.equal((await d.spoken(two)).length, 2);
  } finally {
    await d.close();
  }
});
