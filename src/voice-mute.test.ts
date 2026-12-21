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
  define('fetch', async (url: string, init?: { body?: string }) => {
    const json = (body: object) => ({ ok: true, status: 200, json: async () => body });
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
  const root = { querySelector: (sel: string) => (sel.startsWith('[data-approval]') ? null : part(sel)) };
  part('[data-act="stop"]').hidden = true;
  mount(root, { token: 'auth' });

  const muteBtn = byId('mute');
  const corner = byId('corner');
  const pressed = (on: boolean) => until(`the icon to show muted=${on}`, () => muteBtn.attrs['aria-pressed'] === String(on) && corner.dataset.muted === String(on));
  const voiceBtn = part('[data-act="voice-mode"]');

  // ---- the ChatGPT voice (WebRTC)
  voiceBtn.click();
  await until('the talk to open', () => corner.dataset.state === 'listening');
  muteBtn.click();
  await pressed(true);
  assert.equal(tracks[0]!.enabled, false, 'the microphone is closed');
  assert.equal(speakers[0]!.muted, true, 'she is not heard');
  assert.equal(tracks[0]!.stopped, false);
  assert.equal(peers[0]!.closed, false, 'the talk stays open');
  assert.equal(sockets[0]!.closed, false);
  muteBtn.click();
  await pressed(false);
  assert.equal(tracks[0]!.enabled, true);
  assert.equal(speakers[0]!.muted, false);

  // ---- the Google voice (PCM over a socket): muted when the talk ends, not muted when the next one starts
  muteBtn.click();
  await pressed(true);
  part('[data-act="voice-end"]').click();
  await until('asleep', () => corner.dataset.state === 'idle');
  engine = 'google';
  voiceBtn.click();
  await until('the second talk', () => corner.dataset.state === 'listening' && mics.length === 1);
  await pressed(false);
  const ws = sockets[1]!;
  /** A loud room: a disabled track hands the graph silence (the MediaStreamTrack contract). */
  const speak = (): Uint8Array => {
    const from = ws.sent.length;
    mics[0]!.port.onmessage!({ data: new Float32Array(3200).fill(tracks[1]!.enabled ? 0.5 : 0) });
    const sent = ws.sent.slice(from).map((m) => m.realtimeInput?.audio?.data).filter(Boolean);
    assert.equal(sent.length, 1, 'one block of sound went out');
    return Buffer.from(sent[0], 'base64');
  };
  assert.ok(speak().some((b) => b !== 0), 'unmuted, the room is heard');
  muteBtn.click();
  await pressed(true);
  assert.equal(tracks[1]!.enabled, false);
  assert.ok(speak().every((b) => b === 0), 'muted, the model gets silence and nothing of the room');
  const out = gains[0]!;
  assert.equal(out.gain.value, 0, 'she is not heard');
  gemini[1]!({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm', data: Buffer.alloc(480, 1).toString('base64') } }] } } });
  await until('her sound to be queued', () => played.length === 1);
  assert.equal(played[0]![0], out, 'her sound goes through the closed gain, never straight to the speakers');
  assert.equal(played[0]!.some((to: any) => to?.speakers === true), false);
  assert.equal(ws.closed, false, 'the talk stays open');
  muteBtn.click();
  await pressed(false);
  assert.equal(out.gain.value, 1);
  assert.ok(speak().some((b) => b !== 0));
  part('[data-act="voice-end"]').click();
});
