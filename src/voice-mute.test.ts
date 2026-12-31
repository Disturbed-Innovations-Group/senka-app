/**
 * The mute button, end to end: the shipped figure.js (the icon) and voice.js
 * (the panel) are both loaded and talk over a real BroadcastChannel, on each of
 * the two live voices. A press on the icon must reach the microphone and the
 * speakers; only the browser's audio, sockets and elements are faked.
 */

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..', 'web');
const g = globalThis as Record<string, any>;

async function until(what: string, cond: () => boolean): Promise<void> {
  const end = Date.now() + 8000;
  while (!cond()) {
    if (Date.now() > end) assert.fail(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

class El {
  dataset: Record<string, string> = {};
  attrs: Record<string, string> = {};
  hidden = false;
  textContent = '';
  style = { setProperty() {}, removeProperty() {} };
  classList = { add() {}, remove() {}, toggle() {} };
  on: Record<string, ((e: object) => unknown)[]> = {};
  addEventListener(type: string, f: (e: object) => unknown): void { (this.on[type] ??= []).push(f); }
  click(): void { for (const f of this.on.click ?? []) f({ stopPropagation() {}, preventDefault() {} }); }
  setAttribute(k: string, v: string): void { this.attrs[k] = v; }
  querySelectorAll(): never[] { return []; }
  contains(): boolean { return false; }
}

const saved = new Map<string, PropertyDescriptor | undefined>();
function define(k: string, value: unknown): void {
  if (!saved.has(k)) saved.set(k, Object.getOwnPropertyDescriptor(g, k));
  Object.defineProperty(g, k, { value, configurable: true, writable: true });
}
// Both pages keep intervals and channels open for good: collected, so the test run can end.
const timers: NodeJS.Timeout[] = [];
const channels: { close(): void }[] = [];
after(() => {
  for (const t of timers) clearInterval(t);
  for (const c of channels) c.close();
  for (const [k, d] of saved) {
    if (d === undefined) delete g[k];
    else Object.defineProperty(g, k, d);
  }
});

test('a press on the icon mutes and unmutes the running talk, on the ChatGPT voice and on the Google one', async () => {
  let engine: 'chatgpt' | 'google' = 'chatgpt';
  const tracks: { enabled: boolean; stopped: boolean; stop(): void; onended: null }[] = [];
  const speakers: { muted: boolean }[] = [];
  const peers: { closed: boolean }[] = [];
  const sockets: { closed: boolean; sent: any[] }[] = [];
  const gains: { gain: { value: number }; to: unknown[] }[] = [];
  const played: unknown[][] = [];
  const mics: { port: { onmessage: ((e: { data: Float32Array }) => void) | null } }[] = [];
  const gemini: ((m: object) => void)[] = [];

  const realSetInterval = g.setInterval as typeof setInterval;
  define('setInterval', (f: () => void, ms: number) => {
    const t = realSetInterval(f, ms);
    timers.push(t);
    return t;
  });
  // The icon's blink re-arms itself for ever.
  const realSetTimeout = g.setTimeout as typeof setTimeout;
  define('setTimeout', (f: (...a: unknown[]) => void, ms: number, ...a: unknown[]) => {
    const t = realSetTimeout(f, ms, ...a);
    timers.push(t);
    return t;
  });
  const Channel = g.BroadcastChannel as typeof BroadcastChannel;
  define('BroadcastChannel', class extends Channel {
    constructor(name: string) {
      super(name);
      channels.push(this);
    }
  });
  const storage = new Map<string, string>();
  define('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
  define('window', g);
  define('MutationObserver', class { observe(): void {} });
  define('addEventListener', () => {});
  define('matchMedia', () => ({ matches: true }));
  define('location', { origin: 'http://127.0.0.1:1', search: '' });
  const ids = new Map<string, El>();
  const byId = (id: string): El => ids.get(id) ?? ids.set(id, new El()).get(id)!;
  define('document', { getElementById: byId, addEventListener() {}, querySelector: () => null });
  define('navigator', {
    mediaDevices: {
      getUserMedia: async () => {
        const track = { enabled: true, stopped: false, stop() { this.stopped = true; }, onended: null };
        tracks.push(track);
        return { getTracks: () => [track], getAudioTracks: () => [track] };
      },
    },
  });
  define('AudioContext', class {
    state = 'running';
    sampleRate = 16_000;
    currentTime = 0;
    destination = { speakers: true };
    audioWorklet = { addModule: async () => {} };
    async resume(): Promise<void> {}
    async close(): Promise<void> {}
    createAnalyser(): object { return { fftSize: 0, getFloatTimeDomainData: (b: Float32Array) => void b.fill(0) }; }
    createMediaStreamSource(): object { return { connect() {} }; }
    createMediaStreamDestination(): object { return { stream: { getTracks: () => [], getAudioTracks: () => [{}] } }; }
    createGain(): object {
      const node = { gain: { value: 1 }, to: [] as unknown[], connect(x: unknown) { this.to.push(x); } };
      gains.push(node);
      return node;
    }
    createBuffer(_c: number, length: number, rate: number): object { return { duration: length / rate, copyToChannel() {} }; }
    createBufferSource(): object {
      const to: unknown[] = [];
      played.push(to);
      return { connect: (x: unknown) => void to.push(x), start() {}, stop() {}, onended: null };
    }
  });
  define('AudioWorkletNode', class {
    port = { onmessage: null as any, postMessage: (message: string) => { if (message === 'pcm') mics.push(this); } };
    connect(): void { this.port.onmessage({ data: 'first' }); }
  });
  define('Audio', class {
    srcObject: unknown = null;
    muted = false;
    constructor() { speakers.push(this); }
    async play(): Promise<void> {}
    pause(): void {}
  });
  define('RTCPeerConnection', class {
    iceGatheringState = 'complete';
    connectionState = 'new';
    localDescription: unknown = null;
    closed = false;
    constructor() { peers.push(this); }
    addTrack(): void {}
    createDataChannel(): object { return {}; }
    async createOffer(): Promise<object> { return { type: 'offer', sdp: 'OFFER' }; }
    async setLocalDescription(d: unknown): Promise<void> { this.localDescription = d; }
    async setRemoteDescription(): Promise<void> { this.connectionState = 'connected'; }
    addEventListener(): void {}
    close(): void { this.closed = true; }
  });
  define('WebSocket', class {
    readyState = 1;
    closed = false;
    sent: any[] = [];
    binaryType = '';
    onopen: (() => void) | null = null;
    onmessage: ((e: { data: string }) => void) | null = null;
    onerror: unknown = null;
    onclose: unknown = null;
    constructor() {
      sockets.push(this);
      gemini.push((m) => this.onmessage?.({ data: JSON.stringify(m) }));
      setTimeout(() => this.onopen?.(), 5);
    }
    send(text: string): void {
      const m = JSON.parse(text);
      this.sent.push(m);
      if (m.setup) setTimeout(() => this.onmessage?.({ data: JSON.stringify({ setupComplete: {} }) }), 5);
    }
    close(): void { this.closed = true; this.readyState = 3; }
  });
  const bodies: string[] = [];
  const orders: { name: string; arguments: { session: string; text: string } }[] = [];
  /** The spoken lines the panel wrote, each with the session it named. */
  const written: { session: string; role: string; text: string; talk: string; turn: number }[] = [];
  const saidIn = (id: string) => written.filter((l) => l.session === id).map((l) => l.text);
  define('fetch', async (url: string, init?: { body?: string; method?: string }) => {
    const json = (body: object) => ({ ok: true, status: 200, json: async () => body });
    // The voice reads a session's spoken lines back from the session itself (GET /api/session/:id/voice).
    if (url.startsWith('/api/session/') && url.endsWith('/voice')) {
      const id = decodeURIComponent(url.slice('/api/session/'.length, -'/voice'.length));
      return json({ rows: written.filter((l) => l.session === id) });
    }
    bodies.push(init?.body ?? '');
    if (url === '/api/voice/jobs') {
      const r = JSON.parse(init!.body!);
      // What the daemon answers while it waits to restart (voice-jobs.ts Refused).
      if (r.op === 'submit' && r.task.includes('RESTART')) {
        return { ok: false, status: 409, json: async () => ({ error: 'x', reason: 'Senka is waiting to restart, so new work cannot start right now.', reasonSr: 'Senka čeka restart.' }) };
      }
      if (r.op === 'submit') orders.push({ name: 'voice', arguments: { session: r.target, text: r.task } });
      return json({ ok: true, session: 'source', jobs: [] });
    }
    if (url === '/mcp') {
      orders.push(JSON.parse(init!.body!).params);
      return json({ result: { structuredContent: { session: 'source' } } });
    }
    if (url === '/api/status') return json({ liveVoice: { available: true, engine }, sessions: [] });
    if (url !== '/api/voice/live') return { ok: false, status: 404, json: async () => ({}) };
    if (engine === 'google') return json({ token: 'g', url: '/api/voice/live/google', setup: {} });
    return json(JSON.parse(init!.body!).sdp ? { engine, sdp: 'ANSWER', token: 'tk', url: '/api/voice/live/socket', hands: 'h' } : { engine });
  });

  // The icon's page and the panel's page, as shipped.
  await import(pathToFileURL(join(WEB, 'figure.js')).href);
  const { mount } = await import(pathToFileURL(join(WEB, 'voice.js')).href);
  const parts = new Map<string, El>();
  const part = (sel: string): El => parts.get(sel) ?? parts.set(sel, new El()).get(sel)!;
  const root = { senkaSessionId: 'source' as string | null, querySelector: (sel: string) => (sel.startsWith('[data-approval]') ? null : part(sel)) };
  // The panel's own part, from web/app.js as it is: a closed line is written into the session open on screen.
  const app = await readFile(join(WEB, 'app.js'), 'utf8');
  const endMark = '  root.senkaVoiceSettled = () => voiceTail;';
  const startLines = app.indexOf('  let voiceTail = Promise.resolve();');
  const endLines = app.indexOf(endMark, startLines);
  assert.ok(startLines >= 0 && endLines > startLines);
  /** The sessions a talk opened because none was on screen. */
  let opened = 0;
  const panelApi = async (url: string, init: { body: string }) => {
    if (!url.startsWith('/api/session/') || !url.endsWith('/voice')) return assert.fail('unexpected request: ' + url);
    written.push({ session: url.slice('/api/session/'.length, -'/voice'.length), ...JSON.parse(init.body) });
    return { ok: true };
  };
  const ensureSession = async () => {
    opened++;
    return (root.senkaSessionId = 'opened-' + opened);
  };
  new Function('root', 'host', 'state', 'ensureSession', 'spokenLine', 'refreshStatus', app.slice(startLines, endLines + endMark.length))(
    root, { api: panelApi }, { get sessionId() { return root.senkaSessionId; } }, ensureSession, () => {}, () => {});
  part('[data-act="stop"]').hidden = true;
  mount(root, { token: 'auth' });

  const muteBtn = byId('mute');
  const corner = byId('corner');
  const pressed = (on: boolean) => until(`the icon to show muted=${on}`, () => muteBtn.attrs['aria-pressed'] === String(on) && corner.dataset.muted === String(on));
  const voiceBtn = part('[data-act="voice-mode"]');

  // An open meeting still has the microphone after dictation stops.
  const capture = (root as any).senkaCapture;
  const meeting = {}, dictation = {};
  capture(meeting, true);
  capture(dictation, true);
  capture(dictation, false);
  await until('microphone in use', () => byId('nap').textContent === 'mic active · jobs 0');
  capture(meeting, false);
  await until('microphone released', () => byId('nap').textContent === 'asleep · jobs 0');

  // ---- the ChatGPT voice (WebRTC)
  voiceBtn.click();
  await until('the talk to open', () => corner.dataset.state === 'listening' && sockets.length === 1);
  // A late transcript from the first proposal must not approve its replacement.
  const proposal = (id: string, task: string, direct: boolean) =>
    gemini[0]!({ toolCall: { functionCalls: [{ id, name: 'propose_task', args: { task, direct } }] } });
  proposal('one', 'Proveri DeepSeek', true);
  proposal('two', 'Drugi nalog', false);
  gemini[0]!({ transcript: { role: 'user', text: 'Proveri DeepSeek' } });
  await until('old proposal answered', () => sockets[0]!.sent.some(m => m.toolResponse?.functionResponses[0]?.id === 'one'));
  assert.match(part('[data-voice-pending-text]').textContent, /Drugi nalog/);
  assert.deepEqual(orders.slice(), []);
  root.senkaSessionId = 'elsewhere';
  part('[data-act="voice-send"]').click();
  await until('approved order sent to its source', () => orders.length === 1);
  assert.deepEqual(orders, [{ name: 'voice', arguments: { session: 'source', text: 'Drugi nalog' } }]);
  // Drive the real voice panel with recorded turns and a fake job endpoint.
  const say = (role: string, text: string) => gemini[0]!({ transcript: { role, text } });
  const send = (id: string) => gemini[0]!({ toolCall: { functionCalls: [{ id, name: 'send_to_senka', args: {} }] } });
  const answered = (id: string) => until(id, () => sockets[0]!.sent.some(m => m.toolResponse?.functionResponses[0]?.id === id));
  const choices = [{ label: 'Mark', task: 'Pošalji Marku poziv' }, { label: 'Ana', task: 'Pošalji Ani poziv' }];
  gemini[0]!({ toolCall: { functionCalls: [{ id: 'options', name: 'propose_task', args: { task: 'Poziv', choices } }] } });
  say('assistant', 'Kome šaljem poziv, Mark ili Ana?');
  say('user', 'Može Mark, čekaj, nemoj.');
  send('cancelled');
  await answered('cancelled');
  assert.equal(orders.length, 1);
  say('assistant', 'Mark ili Ana, koga biraš?');
  say('user', 'Ajde uradi to');
  send('ambiguous');
  await answered('ambiguous');
  assert.equal(orders.length, 1);
  say('assistant', 'Mark ili Ana?');
  say('user', 'Može Mark.');
  send('chosen');
  send('duplicate');
  await answered('chosen');
  await answered('duplicate');
  // The talk follows the screen once no proposal waits (owner, 2026-12-31): this one was made on the second
  // session and is its own, while the one made on the first went to the first after the screen had moved.
  assert.deepEqual(orders.slice(1), [{ name: 'voice', arguments: { session: 'elsewhere', text: choices[0]!.task } }]);
  // The transcript follows it line by line: said before the switch in the first session, after it in the second, none in both.
  await (root as any).senkaVoiceSettled();
  assert.deepEqual(saidIn('source'), ['Proveri DeepSeek']);
  assert.deepEqual(saidIn('elsewhere').slice(0, 2), ['Kome šaljem poziv, Mark ili Ana?', 'Može Mark, čekaj, nemoj.']);
  assert.ok(saidIn('elsewhere').includes('Može Mark.') && !saidIn('elsewhere').includes('Proveri DeepSeek'));
  assert.deepEqual([...new Set(written.map((l) => l.session))], ['source', 'elsewhere'], 'and nowhere else');
  // Owner, 2026-12-30: six verbs confirm a proposed task, each on its own, in the first reply.
  for (const reply of ['Otvori', 'Napravi.', 'Unesi', 'Pokreni to', 'Da, dodaj', 'Pošalji']) {
    proposal(reply, 'Proveri raspored', false);
    say('assistant', 'Da proverim raspored?');
    say('user', reply);
    const count: number = orders.length;
    send(reply);
    await answered(reply);
    assert.equal(orders.length, count + 1, reply);
    assert.equal(orders.at(-1)!.arguments.text, 'Proveri raspored');
  }
  // Agreeing, the older go words, a refusal, a question and a sentence that went on send nothing.
  for (const reply of ['Da', 'Može', 'Važi', 'Kreni', 'Ajde uradi to', 'Hajde, završi to', 'Nemoj', 'Otvori?', 'Otvori i još nešto']) {
    proposal('no ' + reply, 'Proveri raspored', false);
    say('assistant', 'Da proverim raspored?');
    say('user', reply);
    const count: number = orders.length;
    send('no-send ' + reply);
    await answered('no-send ' + reply);
    assert.equal(orders.length, count, reply);
  }
  proposal('old', 'Proveri stari zadatak', false);
  say('assistant', 'Da proverim?');
  say('user', 'Koliko je sati?');
  say('assistant', 'Podne je.');
  say('user', 'Pošalji.');
  send('stale');
  await answered('stale');
  assert.equal(orders.length, 8, 'a different topic cannot authorize an old task');
  orders.splice(1);

  // "Otvori mi sesiju sa time" (owner, 2026-12-30): the task is the voice's own summary of the talk,
  // and it goes to a NEW session at once -- one order, with what was agreed.
  const answerOf = (id: string) => JSON.stringify(sockets[0]!.sent.find(m => m.toolResponse?.functionResponses[0]?.id === id));
  const direct = (id: string, task: string, session: string) =>
    gemini[0]!({ toolCall: { functionCalls: [{ id, name: 'propose_task', args: { task, session, direct: true } }] } });
  const summary = 'Pregled se ne osvežava posle spajanja jer keš čuva stari odgovor; isprazni keš pri spajanju';
  say('assistant', 'Kvar je u kešu pregleda.');
  say('user', 'Otvori mi sesiju sa time.');
  direct('open-it', summary, 'new');
  direct('open-it-again', summary, 'new');
  await answered('open-it');
  await answered('open-it-again');
  assert.deepEqual(orders.slice(1), [{ name: 'voice', arguments: { session: 'new', text: summary } }]);
  assert.match(answerOf('open-it'), /ACCEPTED by session/);
  // A question, a refusal, a quote and another topic start nothing.
  for (const [i, words] of ['Da li da otvorim sesiju sa tim?', 'Nemoj da otvaraš sesiju sa tim.', 'Rekao je otvori sesiju sa tim.', 'Koliko je sati?'].entries()) {
    say('assistant', 'Dobro.');
    say('user', words);
    direct('not-' + i, 'Isprazni keš pregleda ' + i, 'new');
    await answered('not-' + i);
    assert.match(answerOf('not-' + i), /NOTHING was sent/, words);
  }
  // The same words never send the voice's own text to a session that already exists.
  say('assistant', 'Dobro.');
  say('user', 'Otvori sesiju sa tim!');
  direct('existing', 'Isprazni keš pregleda', 'current');
  await answered('existing');
  assert.match(answerOf('existing'), /NOTHING was sent/);
  assert.equal(orders.length, 2);
  // An order that did not start is answered with its reason, and the reason is shown beside the icon.
  say('assistant', 'Dobro.');
  say('user', 'Otvori novu sesiju i proveri RESTART poruku');
  direct('refused', 'Proveri RESTART poruku', 'new');
  await answered('refused');
  assert.match(answerOf('refused'), /failed: NOT started, nothing was opened or sent\. The reason: Senka is waiting to restart/);
  assert.match(part('[data-voice-detail]').textContent, /Not started: Senka is waiting to restart/);
  assert.equal(orders.length, 2);

  // The spoken "odobri" (owner, 2026-12-30): the panel is asked only for the bare, whole word, once per utterance.
  let verdict: object = { ok: true, title: 'Deploy', reason: 'git push' };
  let approvals = 0;
  (root as any).senkaApproveShown = async () => { approvals++; return verdict; };
  const told = () => JSON.stringify(sockets.map(s => s.sent));
  const quiet = () => new Promise((resolve) => setTimeout(resolve, 60));
  for (const words of ['Ne odobri.', 'Odobri to sve.', 'Da, odobri.', 'Odobri?', 'Šta čeka odobrenje?']) say('user', words);
  // A sentence still being heard, which then goes on.
  gemini[0]!({ transcript: { role: 'user', delta: 'Odobri' } });
  await quiet();
  gemini[0]!({ transcript: { role: 'user', delta: ' ovo kasnije.' } });
  gemini[0]!({ transcript: { role: 'user', text: 'Odobri ovo kasnije.' } });
  await quiet();
  assert.equal(approvals, 0);
  say('user', 'Odobri.');
  await until('the one waiting request approved', () => approvals === 1 && /The panel approved the one waiting request, once, in the session/.test(told()));
  assert.match(part('[data-voice-detail]').textContent, /Approved: git push/);
  // Said again, the panel is asked again and finds nothing: nothing is approved twice.
  verdict = { ok: false, en: 'no request is waiting for approval' };
  say('user', 'Odobri');
  await until('the second word answered', () => approvals === 2 && /NOTHING was approved: no request is waiting for approval/.test(told()));
  assert.match(part('[data-voice-detail]').textContent, /Not approved: no request is waiting/);
  // Her own voice saying the word is not the owner: the panel is not even asked.
  say('assistant', 'Čeka jedan zahtev. Reci odobri.');
  say('user', 'Odobri!');
  await until('her own voice refused', () => /may have been her own voice/.test(told()));
  assert.equal(approvals, 2);
  say('user', 'Odobri.');
  await until('the owner saying it again', () => approvals === 3);
  orders.splice(1);
  // Owner, 2026-12-23: the button closes only her ear -- she stays in the talk and still speaks, press after press.
  for (let round = 0; round < 3; round++) {
    muteBtn.click();
    await pressed(true);
    assert.match(byId('nap').textContent, /microphone off · jobs 0/);
    assert.equal(tracks[0]!.enabled, false, 'the microphone is closed');
    assert.equal(speakers[0]!.muted, false, 'she is still heard');
    assert.equal(tracks[0]!.stopped, false, 'the talk keeps its device');
    assert.equal(peers[0]!.closed, false, 'the talk is not ended');
    assert.equal(sockets[0]!.closed, false);
    assert.equal(corner.dataset.state, 'listening', 'she is not asleep');
    assert.equal(storage.get('senka.voice.off'), '1');
    muteBtn.click();
    await pressed(false);
    assert.equal(tracks[0]!.enabled, true, 'the second press opens her ear again');
    assert.equal(corner.dataset.state, 'listening');
    assert.equal(storage.get('senka.voice.off'), '0');
  }
  assert.equal(tracks.length, 1, 'no second microphone was opened');
  assert.equal(peers.length, 1, 'no second talk was opened');
  voiceBtn.click();
  await until('the talk to end', () => corner.dataset.state === 'idle' && peers[0]!.closed);

  // The Google path must release the device too, even if its worklet is still sending samples.
  engine = 'google';
  voiceBtn.click();
  await until('the second talk', () => corner.dataset.state === 'listening' && mics.length === 1);
  const ws = sockets[1]!;
  gemini[1]!({ serverContent: { inputTranscription: { text: 'Privatna rečenica' }, outputTranscription: { text: 'Privatan odgovor' }, turnComplete: true } });
  gemini[1]!({ toolCall: { functionCalls: [{ id: 'read', name: 'recall_private', args: {} }] } });
  await until('private reply', () => ws.sent.some(m => m.toolResponse?.functionResponses[0]?.id === 'read'));
  assert.match(part('[data-voice-detail]').textContent, /Privatna rečenica.+Privatan odgovor/);
  // Kept only by the daemon on this computer: never sent to Google, never put in the browser's storage.
  assert.doesNotMatch(JSON.stringify([ws.sent, bodies, [...storage]]), /Privatna rečenica|Privatan odgovor/);
  await until('the talk written into the session on screen', () => /Privatna rečenica.+Privatan odgovor/.test(JSON.stringify(saidIn('elsewhere'))));
  assert.equal(storage.get('senka.voice.home'), undefined, 'a talk on an open session does not move the voice home');
  // Google's transcript grows word by word with no sign of its end: "odobri" counts only when nothing follows it.
  const asked = approvals;
  gemini[1]!({ serverContent: { inputTranscription: { text: 'Odobri' } } });
  gemini[1]!({ serverContent: { inputTranscription: { text: ' ovo kasnije' } } });
  await new Promise((resolve) => setTimeout(resolve, 1400));
  assert.equal(approvals, asked, 'a sentence that went on approves nothing');
  gemini[1]!({ serverContent: { outputTranscription: { text: 'Dobro.' }, turnComplete: true } });
  gemini[1]!({ serverContent: { inputTranscription: { text: 'Odobri' } } });
  assert.equal(approvals, asked, 'not before the rest of the sentence could have come');
  await until('the bare word on the Google voice', () => approvals === asked + 1);
  const speak = () => mics[0]!.port.onmessage?.({ data: new Float32Array(3200).fill(0.5) });
  speak();
  assert.ok(ws.sent.some((m) => m.realtimeInput?.audio?.data));
  for (let round = 0; round < 2; round++) {
    muteBtn.click();
    await pressed(true);
    assert.equal(tracks[1]!.stopped, false);
    assert.equal(tracks[1]!.enabled, false);
    assert.equal(ws.closed, false, 'the Google talk stays open');
    const sent = ws.sent.filter((m) => m.realtimeInput?.audio).length;
    const heard = played.length;
    speak();
    gemini[1]!({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm', data: Buffer.alloc(480, 1).toString('base64') } }] } } });
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(ws.sent.filter((m) => m.realtimeInput?.audio).length, sent, 'nothing of the room is sent while the microphone is off');
    assert.equal(played.length, heard + 1, 'she still speaks');
    assert.notEqual(corner.dataset.state, 'idle');
    muteBtn.click();
    await pressed(false);
    speak();
    assert.ok(ws.sent.filter((m) => m.realtimeInput?.audio).length > sent, 'the second press lets her hear again');
  }
  voiceBtn.click();
  await until('the Google talk to end', () => corner.dataset.state === 'idle' && ws.closed);

  let release!: () => void;
  const open = g.navigator.mediaDevices.getUserMedia;
  g.navigator.mediaDevices.getUserMedia = async () => {
    const stream = await open();
    await new Promise<void>(resolve => { release = resolve; });
    return stream;
  };
  voiceBtn.click();
  await until('permission prompt', () => !!release);
  muteBtn.click();
  await pressed(true);
  release();
  // Pressed while the talk was still opening: it opens with her ear already closed.
  await until('late microphone opened closed', () => tracks[2] !== undefined && mics.length === 2 && corner.dataset.state === 'listening');
  await until('the late microphone muted', () => tracks[2]!.enabled === false);
  assert.equal(tracks[2]!.stopped, false);
  voiceBtn.click();
  await until('late microphone released', () => tracks[2]?.stopped === true && corner.dataset.state === 'idle');

  g.navigator.mediaDevices.getUserMedia = open;
  // The talk opens on whatever is on screen: it asks the rail nothing, so a stale rail cannot end it.
  muteBtn.click();
  await pressed(false);
  voiceBtn.click();
  await until('voice in a session absent from the cached rail', () => mics.length === 3 || corner.dataset.state === 'error');
  assert.equal(corner.dataset.state, 'listening');
  assert.equal(JSON.parse(bodies.findLast(b => b.includes('sessionId'))!).sessionId, 'elsewhere');
  voiceBtn.click();
  await until('the selected call to end', () => corner.dataset.state === 'idle');

  root.senkaSessionId = null;
  for (let i = 0; i < 3; i++) {
    voiceBtn.click();
    await until('unassigned conversation', () => corner.dataset.state === 'listening' && mics.length === 4 + i);
    assert.equal(root.senkaSessionId, null);
    assert.equal(opened, 0, 'a talk with no sentence of the owner opens no session');
    if (i === 2) {
      gemini.at(-1)!({ toolCall: { functionCalls: [{ id: 'unassigned', name: 'propose_task', args: { task: 'Proveri mikrofon' } }] } });
      await until('unassigned task displayed', () => part('[data-voice-pending-text]').textContent.includes('Proveri mikrofon'));
      assert.equal(orders.length, 1, 'proposing work creates nothing');
      part('[data-act="voice-send"]').click();
      await until('unassigned task explicitly submitted', () => orders.length === 2);
      assert.deepEqual(orders.at(-1), { name: 'voice', arguments: { session: 'new', text: 'Proveri mikrofon' } });
    }
    voiceBtn.click();
    await until('the unassigned call to end', () => corner.dataset.state === 'idle');
  }

  // Remounting with the microphone off respects the saved setting.
  muteBtn.click();
  await pressed(true);
  const previousTracks = tracks.length;
  mount(root, { token: 'auth' });
  assert.equal(muteBtn.attrs['aria-pressed'], 'true');
  assert.equal((root as any).senkaMicrophone().aborted, true);
  voiceBtn.click();
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(tracks.length, previousTracks);

  const { createWake } = await import(pathToFileURL(join(WEB, 'wake.js')).href);
  let terminated = false;
  define('Worker', class {
    postMessage(): void {}
    terminate(): void { terminated = true; }
  });
  define('AudioContext', class {
    state = 'running';
    async resume(): Promise<void> { await new Promise<void>(resolve => { release = resolve; }); }
    async close(): Promise<void> {}
  });
  const wake = createWake({ status() {}, wake() { assert.fail('a muted wake'); } });
  const opening = wake.arm();
  await until('opening wake microphone', () => tracks.length === previousTracks + 1);
  wake.disarm(true);
  assert.ok(tracks.at(-1)!.stopped && terminated, 'release before the browser finishes opening audio');
  release();
  await opening;
  assert.equal(wake.armed, false);
});
