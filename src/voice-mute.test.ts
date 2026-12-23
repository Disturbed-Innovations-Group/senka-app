/**
 * The mute button, end to end: the shipped figure.js (the icon) and voice.js
 * (the panel) are both loaded and talk over a real BroadcastChannel, on each of
 * the two live voices. A press on the icon must reach the microphone and the
 * speakers; only the browser's audio, sockets and elements are faked.
 */

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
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
    port = { onmessage: null };
    constructor() { mics.push(this); }
    connect(): void {}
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
  define('fetch', async (url: string, init?: { body?: string }) => {
    bodies.push(init?.body ?? '');
    const json = (body: object) => ({ ok: true, status: 200, json: async () => body });
    if (url === '/api/voice/jobs') {
      const r = JSON.parse(init!.body!);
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
  const root = { senkaSessionId: 'source', senkaVoiceSession: async (id: string) => ({ id }), querySelector: (sel: string) => (sel.startsWith('[data-approval]') ? null : part(sel)) };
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
  assert.equal(part('[data-act="voice-mute"]').textContent, 'mic active');
  capture(meeting, false);
  await until('microphone released', () => byId('nap').textContent === 'asleep · jobs 0');

  // ---- the ChatGPT voice (WebRTC)
  voiceBtn.click();
  await until('the talk to open', () => corner.dataset.state === 'listening');
  // A late transcript from the first proposal must not approve its replacement.
  const proposal = (id: string, task: string, direct: boolean) =>
    gemini[0]!({ toolCall: { functionCalls: [{ id, name: 'propose_task', args: { task, direct } }] } });
  proposal('one', 'Proveri DeepSeek', true);
  proposal('two', 'Drugi nalog', false);
  gemini[0]!({ transcript: { role: 'user', text: 'Proveri DeepSeek' } });
  await until('old proposal answered', () => sockets[0]!.sent.some(m => m.toolResponse?.functionResponses[0]?.id === 'one'));
  assert.match(part('[data-voice-pending-text]').textContent, /Drugi nalog/);
  assert.deepEqual(orders, []);
  root.senkaSessionId = 'elsewhere';
  part('[data-act="voice-send"]').click();
  await until('approved order sent to its source', () => orders.length === 1);
  assert.deepEqual(orders, [{ name: 'voice', arguments: { session: 'source', text: 'Drugi nalog' } }]);
  muteBtn.click();
  await pressed(true);
  assert.equal(part('[data-act="voice-mute"]').textContent, 'microphone off');
  assert.match(byId('nap').textContent, /microphone off · jobs 0/);
  assert.equal(tracks[0]!.enabled, false, 'the microphone is closed');
  assert.equal(speakers[0]!.muted, true, 'she is not heard');
  assert.equal(tracks[0]!.stopped, true);
  assert.equal(peers[0]!.closed, true);
  assert.equal(sockets[0]!.closed, true);
  assert.equal(corner.dataset.state, 'idle');
  voiceBtn.click();
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(tracks.length, 1, 'opening a talk cannot undo a mute');
  assert.equal(storage.get('senka.voice.off'), '1');
  muteBtn.click();
  await pressed(false);
  assert.equal(storage.get('senka.voice.off'), '0');

  // The Google path must release the device too, even if its worklet is still sending samples.
  engine = 'google';
  voiceBtn.click();
  await until('the second talk', () => corner.dataset.state === 'listening' && mics.length === 1);
  const ws = sockets[1]!;
  gemini[1]!({ serverContent: { inputTranscription: { text: 'Privatna rečenica' }, outputTranscription: { text: 'Privatan odgovor' }, turnComplete: true } });
  gemini[1]!({ toolCall: { functionCalls: [{ id: 'read', name: 'recall_private', args: {} }] } });
  await until('private reply', () => ws.sent.some(m => m.toolResponse?.functionResponses[0]?.id === 'read'));
  assert.match(part('[data-voice-detail]').textContent, /Privatna rečenica.+Privatan odgovor/);
  assert.doesNotMatch(JSON.stringify([ws.sent, bodies, [...storage]]), /Privatna rečenica|Privatan odgovor/);
  const speak = () => mics[0]!.port.onmessage?.({ data: new Float32Array(3200).fill(0.5) });
  speak();
  assert.ok(ws.sent.some((m) => m.realtimeInput?.audio?.data));
  part('[data-act="voice-mute"]').click();
  await pressed(true);
  assert.equal(tracks[1]!.stopped, true);
  assert.equal(ws.closed, true);
  const sent = ws.sent.length;
  speak();
  gemini[1]!({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm', data: Buffer.alloc(480, 1).toString('base64') } }] } } });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(played.length, 0);
  assert.equal(ws.sent.length, sent);
  assert.equal(corner.dataset.state, 'idle');
  muteBtn.click();
  await pressed(false);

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
  await until('late microphone released', () => tracks[2]?.stopped === true);
  assert.equal(corner.dataset.state, 'idle');
  assert.equal(sockets.length, 2);

  // Powering the panel back on does not grant microphone access.
  g.navigator.mediaDevices.getUserMedia = open;
  mount(root, { token: 'auth' });
  assert.equal(part('[data-act="voice-mute"]').attrs['aria-pressed'], 'true');
  assert.equal((root as any).senkaMicrophone().aborted, true);
  voiceBtn.click();
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(tracks.length, 3);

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
  await until('opening wake microphone', () => tracks.length === 4);
  wake.disarm(true);
  assert.ok(tracks[3]!.stopped && terminated, 'release before the browser finishes opening audio');
  release();
  await opening;
  assert.equal(wake.armed, false);
});
