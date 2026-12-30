/**
 * The corner voice over the ChatGPT subscription (src/voice-chatgpt.ts,
 * web/voice-rtc.js).
 *
 * What a test can hold: the switch between the two voices, the tools as Codex
 * takes them, the whole talk against a stand-in app-server (who pays, what the
 * mind is given, a tool call there and back, a message that waits its turn, the
 * stop), every way the subscription's limit ends a talk, and the panel's side
 * with a stand-in microphone, peer connection and socket (heard, said, the
 * states read from her sound, a tap that cuts her off, the limit's sentence).
 * What it cannot hold is a real voice: that was measured live on 2026-12-19
 * (the talk opens in 1.2-1.6 s, the first tool call 2.8-4.0 s after the owner
 * stops) and is proven again by talking.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { LIVE_TOOLS } from './live-voice.ts';
import { SCREEN_TOOLS } from './voice-screen.ts';
import { REPLY_LANGS, replyLanguageName } from './reply-lang.ts';
import { ChatgptVoiceUnavailable, chatgptUsage, dynamicTools, limitMessage, liveVoiceProvider, MIND_MODEL, openChatgptTalk, openingItems, planWindow, takeChatgptTalk, voicePrompt, warmChatgptTalk } from './voice-chatgpt.ts';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..', 'web');

async function until(what: string, cond: () => boolean | Promise<boolean>, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

test('ChatGPT is the live voice unless Google is named, and the environment wins over the file', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-voice-cfg-'));
  const google = join(dir, 'google.json');
  const broken = join(dir, 'broken.json');
  await writeFile(google, '{"live":"google"}');
  await writeFile(broken, '{"live":');
  assert.equal(liveVoiceProvider({}, join(dir, 'none.json')), 'chatgpt');
  assert.equal(liveVoiceProvider({}, google), 'google');
  assert.equal(liveVoiceProvider({ SENKA_LIVE_VOICE: 'chatgpt' }, google), 'chatgpt');
  assert.equal(liveVoiceProvider({ SENKA_LIVE_VOICE: 'google' }, join(dir, 'none.json')), 'google');
  assert.equal(liveVoiceProvider({}, broken), 'chatgpt', 'a file that cannot be read never moves the voice to Google');
  assert.equal(liveVoiceProvider({}), 'chatgpt', 'the shipped config/voice.json');
});

test('the mind gets the voice\'s own tools, as JSON Schema; the speech model is told to hand work on and the language follows the person', () => {
  const live = LIVE_TOOLS[0].functionDeclarations.map((f) => f.name);
  const screen = SCREEN_TOOLS.functionDeclarations.map((f) => f.name);
  assert.deepEqual(dynamicTools('linux').map((t) => t.name), live);
  assert.deepEqual(dynamicTools('win32').map((t) => t.name), [...live, ...screen]);
  assert.doesNotMatch(JSON.stringify(dynamicTools('win32')), /"type":"[A-Z]+"/, 'Gemini\'s OBJECT/STRING are lower-cased');
  assert.match(JSON.stringify(dynamicTools('linux')), /"type":"object"/);

  assert.match(voicePrompt(), /Speak the language the owner speaks\./);
  assert.doesNotMatch(voicePrompt(), /chose/);
  assert.match(voicePrompt('German'), /chose German as their language in Settings: speak it/);
  assert.match(voicePrompt(), /You have no tools and no memory of your own\./);
  assert.match(voicePrompt(), /a new question is handed on again, never answered from what you remember/);
  // The talk starts with a line in the chosen language, so the first sentence is not heard as English; nobody's choice, no line.
  assert.deepEqual(openingItems(''), []);
  assert.deepEqual(openingItems(replyLanguageName('sr')), [{ role: 'assistant', text: 'Zdravo! Tu sam, lepo te čujem. Razumela sam te, reci šta ti treba.' }]);
  for (const id of REPLY_LANGS) assert.equal(openingItems(replyLanguageName(id)).length, 1, `${id} has its opening line`);
  assert.match(voicePrompt(), /Never say that something was done, found, opened, sent or stopped unless your mind has just told you so\./);
});

test('the fullest window of the subscription decides, and a spent one is said in the owner\'s sentence', () => {
  assert.equal(planWindow(null), null);
  assert.equal(planWindow({ rateLimits: { primary: null, secondary: null } }), null);
  const w = planWindow({ rateLimits: { primary: { usedPercent: 40, windowDurationMins: 300, resetsAt: 1 }, secondary: { usedPercent: 72, windowDurationMins: 10080, resetsAt: 1798000000 } } });
  assert.deepEqual(w, { usedPercent: 72, resetsAt: 1798000000, weekly: true, reached: false });
  assert.equal(planWindow({ rateLimits: { primary: { usedPercent: 100, windowDurationMins: 300 }, secondary: null } })?.reached, true);
  assert.equal(planWindow({ rateLimits: { primary: { usedPercent: 12, windowDurationMins: 300 }, rateLimitReachedType: 'workspace_owner_usage_limit_reached' } })?.reached, true);
  assert.match(limitMessage(w), /^The weekly ChatGPT limit is used up \(it renews on [^)]+\)\. Voice stops until it renews; writing with Senka goes on\.$/);
  assert.match(limitMessage({ resetsAt: null, weekly: false }), /^The ChatGPT subscription limit is used up\. Voice stops/);
});

/** A stand-in for `codex app-server`: answers the calls a talk makes and writes down everything it was sent. */
const FAKE_SERVER = `
import { appendFileSync } from 'node:fs';
const log = (o) => appendFileSync(process.env.FAKE_LOG, JSON.stringify(o) + '\\n');
const mode = process.env.FAKE_MODE;
log({ argv: process.argv.slice(2), apiKey: process.env.OPENAI_API_KEY ?? null });
const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
let calls = 0;
function handle(m) {
  if (m.method === undefined) {
    // Senka answered the tool call: the mind says what it found and its turn ends.
    out({ method: 'thread/realtime/transcript/delta', params: { role: 'assistant', delta: 'Našla ' } });
    out({ method: 'thread/realtime/transcript/done', params: { role: 'assistant', text: 'Našla sam.' } });
    return out({ method: 'turn/completed', params: { turn: { status: 'completed' } } });
  }
  switch (m.method) {
    case 'initialize': return out({ id: m.id, result: {} });
    case 'account/read': return out({ id: m.id, result: { account: mode === 'apikey' ? { type: 'apiKey' } : { type: 'chatgpt', planType: 'pro' } } });
    case 'account/rateLimits/read':
      return out({ id: m.id, result: { rateLimits: { primary: { usedPercent: mode === 'spent' ? 100 : 12, windowDurationMins: 10080, resetsAt: 1798000000 }, secondary: { usedPercent: 3, windowDurationMins: 300, resetsAt: 1797000000 } } } });
    case 'thread/start': return out({ id: m.id, result: { thread: { id: 't1' } } });
    case 'thread/realtime/start':
      out({ id: m.id, result: {} });
      return out({ method: 'thread/realtime/sdp', params: { sdp: 'ANSWER' } });
    case 'turn/start':
      out({ id: m.id, result: {} });
      if (m.params.input[0].text.includes('CLOSED')) return out({ method: 'thread/realtime/closed', params: { reason: 'usage limit reached' } });
      if (m.params.input[0].text.includes('LIMIT')) return out({ method: 'thread/realtime/error', params: { message: 'You have hit your usage limit.' } });
      if (m.params.input[0].text.includes('PRIVATE_FAILURE')) {
        out({ method: 'error', params: { error: { message: 'Probna privatna rečenica' } } });
        return out({ method: 'thread/realtime/error', params: { message: 'Probna privatna rečenica' } });
      }
      if (m.params.input[0].text.includes('BROKEN')) {
        // Codex says one failure twice: the owner is told once.
        out({ method: 'turn/started', params: {} });
        out({ method: 'error', params: { willRetry: false, error: { message: 'the model is overloaded' } } });
        return out({ method: 'turn/completed', params: { turn: { status: 'failed', error: { message: 'the model is overloaded' } } } });
      }
      out({ method: 'turn/started', params: {} });
      out({ method: 'thread/realtime/transcript/done', params: { role: 'user', text: 'Nađi kuću' } });
      return out({ id: 900 + ++calls, method: 'item/tool/call', params: { callId: 'c' + calls, tool: 'find', arguments: { query: 'kuća' } } });
    case 'thread/realtime/stop': return out({ id: m.id, result: {} });
    default:
  }
}
let buf = '';
process.stdin.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\\n')) >= 0) {
    const m = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    log({ got: m });
    handle(m);
  }
});
`;

async function fakeCodex(mode: string): Promise<{ options: Pick<Parameters<typeof openChatgptTalk>[0], 'command' | 'env' | 'timeoutMs'>; got: () => Promise<any[]>; first: () => Promise<any> }> {
  const dir = await mkdtemp(join(tmpdir(), 'senka-voice-codex-'));
  const script = join(dir, 'app-server.mjs');
  const log = join(dir, 'log.jsonl');
  await writeFile(script, FAKE_SERVER);
  await writeFile(log, '');
  const lines = async (): Promise<any[]> => (await readFile(log, 'utf8')).split('\n').filter((l) => l !== '').map((l) => JSON.parse(l));
  return {
    // A paid key in Senka's own environment must never reach the process that opens the talk.
    options: { command: () => ({ cmd: process.execPath, pre: [script] }), env: { ...process.env, FAKE_LOG: log, FAKE_MODE: mode, OPENAI_API_KEY: 'sk-never-passed-on' }, timeoutMs: 15_000 },
    got: async () => (await lines()).filter((l) => l.got !== undefined).map((l) => l.got),
    first: async () => (await lines())[0],
  };
}

const talkOf = (fake: Awaited<ReturnType<typeof fakeCodex>>, language = replyLanguageName('sr')) => openChatgptTalk({ offer: 'OFFER', context: '', current: null, language, ...fake.options });

test('a talk on the subscription: who pays, what the mind is given, a tool call there and back, a message that waits its turn, the stop', async () => {
  const fake = await fakeCodex('ok');
  const talk = await talkOf(fake);
  assert.equal(talk.sdp, 'ANSWER');
  assert.equal(talk.usedPercent, 12, 'the fullest window, read before the talk');

  const events: any[] = [];
  const ends: [number, string][] = [];
  const session = talk.attach({ send: (t) => void events.push(JSON.parse(t)), end: (code, reason) => void ends.push([code, reason]) });
  const toolCalls = () => events.filter((e) => e.toolCall !== undefined).map((e) => e.toolCall.functionCalls[0]);
  session.fromClient(JSON.stringify({ tell: '[WAKE]' }));
  session.fromClient(JSON.stringify({ tell: '[SENKA] the worker finished' }));
  await until('the first tool call', () => toolCalls().length === 1);
  assert.deepEqual(toolCalls()[0], { id: 'c1', name: 'find', args: { query: 'kuća' } });
  assert.deepEqual((await fake.got()).filter((m) => m.method === 'turn/start').map((m) => m.params.input[0].text), ['[WAKE]'], 'the second message waits for the mind\'s turn to end');

  // The panel answers with words and a picture of the screen: both reach the mind.
  session.fromClient(JSON.stringify({ toolResponse: { functionResponses: [{ id: 'c1', name: 'find', response: { result: 'FILES: kuca.jpg' }, image: { mime: 'image/jpeg', base64: 'QUJD' } }] } }));
  await until('the second tool call', () => toolCalls().length === 2);
  session.fromClient(JSON.stringify({ toolResponse: { functionResponses: [{ id: 'c2', name: 'find', response: { result: 'failed: nothing was found' } }] } }));
  await until('the second turn to end', () => events.filter((e) => e.brain === 'ended').length === 2);

  assert.deepEqual(events.filter((e) => e.transcript?.role === 'user')[0].transcript, { role: 'user', text: 'Nađi kuću' });
  assert.deepEqual(events.filter((e) => e.transcript?.role === 'assistant').slice(0, 2).map((e) => e.transcript), [{ role: 'assistant', delta: 'Našla ' }, { role: 'assistant', text: 'Našla sam.' }]);
  assert.equal(events.filter((e) => e.brain === 'started').length, 2);

  session.stop();
  await until('the stop to reach Codex', () => ends.length === 1);
  assert.deepEqual(ends[0], [1000, 'closed']);
  let got: any[] = [];
  await until('the stop to be written down', async () => (got = await fake.got()).some((m) => m.method === 'thread/realtime/stop'));

  const first = await fake.first();
  assert.equal(first.apiKey, null, 'no API key reaches the process: only the ChatGPT sign-in can pay');
  assert.deepEqual(first.argv.slice(0, 3), ['app-server', '--disable', 'shell_tool'], 'Codex\'s own hands stay off');
  const start = got.find((m) => m.method === 'thread/start').params;
  assert.equal(start.ephemeral, true);
  assert.equal(start.model, MIND_MODEL);
  assert.equal(start.approvalPolicy, 'never');
  assert.equal(start.sandbox, 'read-only');
  assert.deepEqual(start.dynamicTools.map((t: { name: string }) => t.name), dynamicTools().map((t) => t.name));
  assert.match(start.developerInstructions, /realtime_delegation/);
  const realtime = got.find((m) => m.method === 'thread/realtime/start').params;
  assert.deepEqual(realtime.transport, { type: 'webrtc', sdp: 'OFFER' });
  assert.equal(realtime.outputModality, 'audio');
  assert.match(realtime.prompt, /chose Serbian latinica \(Latin script, never Cyrillic\) as their language/);
  assert.deepEqual(realtime.initialItems, openingItems(replyLanguageName('sr')));
  const results = got.filter((m) => m.method === undefined && m.result?.contentItems !== undefined);
  assert.deepEqual(results[0], { id: 901, result: { contentItems: [{ type: 'inputText', text: 'FILES: kuca.jpg' }, { type: 'inputImage', imageUrl: 'data:image/jpeg;base64,QUJD' }], success: true } });
  assert.deepEqual(results[1].result, { contentItems: [{ type: 'inputText', text: 'failed: nothing was found' }], success: false }, 'a failed tool is told as failed');
  assert.deepEqual(got.filter((m) => m.method === 'turn/start').map((m) => m.params.input[0].text), ['[WAKE]', '[SENKA] the worker finished']);

  // What Settings shows afterwards: the subscription, never a Google bill.
  const usage = chatgptUsage();
  assert.equal(usage?.usedPercent, 12);
  assert.equal(usage?.lastTalk?.usedBefore, 12);
  assert.equal(typeof usage?.lastTalk?.seconds, 'number');
});

test('a spent limit stops the voice and says so: before the talk, and in the middle of one', async () => {
  const spent = await fakeCodex('spent');
  await assert.rejects(talkOf(spent), (e: unknown) => {
    assert.ok(e instanceof ChatgptVoiceUnavailable);
    assert.equal(e.reason, 'limit');
    assert.match(e.message, /^The weekly ChatGPT limit is used up .*Voice stops until it renews; writing with Senka goes on\.$/);
    return true;
  });
  assert.equal((await spent.got()).some((m) => m.method === 'thread/start' || m.method === 'thread/realtime/start'), false, 'no talk is opened on a spent limit');

  const fake = await fakeCodex('ok');
  const talk = await talkOf(fake);
  const ends: [number, string][] = [];
  const session = talk.attach({ send: () => {}, end: (code, reason) => void ends.push([code, reason]) });
  session.fromClient(JSON.stringify({ tell: 'LIMIT' }));
  await until('the talk to end', () => ends.length === 1);
  assert.deepEqual(ends[0], [4000, 'The ChatGPT limit is used up. Voice stops; writing with Senka goes on.']);
  assert.ok(Buffer.byteLength(ends[0]![1]) <= 123, 'a WebSocket close reason holds 123 bytes');

  // OpenAI closing the talk over the limit is the limit too, not "the talk was closed".
  const closed = await talkOf(await fakeCodex('ok'));
  const closedEnds: [number, string][] = [];
  closed.attach({ send: () => {}, end: (code, reason) => void closedEnds.push([code, reason]) }).fromClient(JSON.stringify({ tell: 'CLOSED' }));
  await until('the closed talk to end', () => closedEnds.length === 1);
  assert.equal(closedEnds[0]![0], 4000);
});

test('voice service errors cannot echo speech into warnings, disconnects or logs', async t => {
  const lines: string[] = [];
  for (const method of ['log', 'error'] as const) t.mock.method(console, method, (...args: unknown[]) => lines.push(args.join(' ')));
  const talk = await talkOf(await fakeCodex('ok'));
  const session = talk.attach({ send: text => lines.push(text), end: (code, reason) => lines.push(code + ' ' + reason) });
  session.fromClient(JSON.stringify({ tell: 'PRIVATE_FAILURE' }));
  await until('failure was reported', () => lines.some(s => s.startsWith('4002 ')));
  assert.ok(lines.some(s => s.includes('senkaWarn')));
  assert.doesNotMatch(lines.join(' '), /Probna privatna/);
});

test('a turn of the mind that fails is said to the owner once, and the talk goes on', async () => {
  const talk = await talkOf(await fakeCodex('ok'));
  const events: any[] = [];
  const ends: unknown[] = [];
  const session = talk.attach({ send: (t) => void events.push(JSON.parse(t)), end: (...a) => void ends.push(a) });
  session.fromClient(JSON.stringify({ tell: 'BROKEN' }));
  await until('the failed turn to end', () => events.some((e) => e.brain === 'ended'));
  assert.deepEqual(events.filter((e) => e.senkaWarn !== undefined), [{ senkaWarn: 'Senka could not answer: the model is overloaded' }]);
  assert.deepEqual(ends, [], 'one failed answer does not end the talk');
  session.stop();
});

test('no talk without the ChatGPT sign-in: an API key sign-in and a missing Codex are refused with the reason', async () => {
  const keyed = await fakeCodex('apikey');
  await assert.rejects(talkOf(keyed), (e: unknown) => {
    assert.ok(e instanceof ChatgptVoiceUnavailable);
    assert.equal(e.reason, 'not-chatgpt');
    assert.match(e.message, /Voice must not spend a paid API key/);
    return true;
  });
  assert.equal((await keyed.got()).some((m) => m.method === 'thread/start'), false);
  await assert.rejects(openChatgptTalk({ offer: 'OFFER', context: '', current: null, language: '', command: () => null }), (e: unknown) => e instanceof ChatgptVoiceUnavailable && e.reason === 'no-codex');
});

test('a talk prepared ahead waits for its offer and is the one taken; another session, or an offer that never came, opens a new one', async () => {
  const fake = await fakeCodex('ok');
  const o = { context: '', current: null, language: '', ...fake.options };
  const sent = async (method: string) => (await fake.got()).filter((m) => m.method === method).length;
  warmChatgptTalk('s1', o);
  await until('the thread to be ready', async () => (await sent('thread/start')) === 1);
  assert.equal(await sent('thread/realtime/start'), 0, 'no talk is opened before the offer');
  const talk = await takeChatgptTalk('s1', 'OFFER', o);
  assert.equal(talk.sdp, 'ANSWER');
  assert.equal(await sent('initialize'), 1, 'the prepared process took the offer');
  assert.equal((await fake.got()).find((m) => m.method === 'thread/realtime/start').params.transport.sdp, 'OFFER');
  talk.attach({ send: () => {}, end: () => {} }).stop();

  // Prepared for one session, asked for by another: the prepared one is left alone.
  warmChatgptTalk('s1', o);
  const other = await takeChatgptTalk('s2', 'OFFER', o);
  other.attach({ send: () => {}, end: () => {} }).stop();
  await until('both processes to start', async () => (await sent('initialize')) === 3);
  // Preparing again ends the one nobody took, and so does an offer that never comes.
  warmChatgptTalk('s1', o, 3000);
  // Under load the process needs time to start: see it first, then let its wait run out.
  await until('the prepared process to start', async () => (await sent('initialize')) === 4);
  await new Promise((r) => setTimeout(r, 3100));
  const late = await takeChatgptTalk('s1', 'OFFER', o);
  late.attach({ send: () => {}, end: () => {} }).stop();
  assert.equal(await sent('initialize'), 5, 'an offer after the wait opens its own talk');
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(await sent('thread/realtime/start'), 3, 'the two nobody took opened no talk');
});

// ---------------------------------------------------------------- the panel's side

interface Stage {
  fetched: { url: string; body: any }[];
  track: { stopped: boolean; enabled: boolean };
  events: string[];
  mic: { level: number };
  voice: { level: number };
  pc: { closed: boolean; remote: any; ontrack: ((ev: unknown) => void) | null };
  speaker: { muted: boolean };
  ws: { sent: any[]; onmessage: ((ev: { data: string }) => void) | null; onclose: ((ev: { code: number; reason: string }) => void) | null };
  restore(): void;
}

/** A browser as far as voice-rtc.js needs one. `answer` is what the daemon says to the second call (the one with the offer). */
function stage(answer: { status: number; body: object }): Stage {
  const g = globalThis as Record<string, any>;
  const saved = Object.fromEntries(['navigator', 'AudioContext', 'AudioWorkletNode', 'RTCPeerConnection', 'Audio', 'WebSocket', 'fetch', 'location'].map((k) => [k, Object.getOwnPropertyDescriptor(g, k)]));
  const s = { fetched: [], track: { stopped: false }, pc: { closed: false, remote: null, ontrack: null }, speaker: { muted: false }, ws: { sent: [], onmessage: null, onclose: null } } as unknown as Stage;
  const analyser = (): { level: number; fftSize: number; getFloatTimeDomainData(b: Float32Array): void } => ({ level: 0, fftSize: 0, getFloatTimeDomainData(b) { b.fill(this.level); } });
  const track = Object.assign(s.track, { enabled: true, stop: () => void (s.track.stopped = true), onended: null });
  const stream = { getTracks: () => [track], getAudioTracks: () => [track] };
  const define = (k: string, value: unknown): void => void Object.defineProperty(g, k, { value, configurable: true, writable: true });
  define('navigator', { mediaDevices: { getUserMedia: async () => stream } });
  define('location', { origin: 'http://127.0.0.1:1' });
  s.events = [];
  define('AudioWorkletNode', class {
    port = { onmessage: null as any, postMessage: (message: string) => s.events.push(message) };
    connect(): void { this.port.onmessage({ data: 'first' }); }
  });
  define('AudioContext', class {
    state = 'running';
    audioWorklet = { addModule: async () => {} };
    createMediaStreamDestination(): object {
      return { stream: { getTracks: () => [], getAudioTracks: () => [{}] } };
    }
    made = 0;
    async resume(): Promise<void> {}
    async close(): Promise<void> {}
    createAnalyser(): object {
      const a = analyser();
      if (this.made++ === 0) s.mic = a;
      else s.voice = a;
      return a;
    }
    createMediaStreamSource(): object {
      return { connect() {} };
    }
  });
  define('RTCPeerConnection', class {
    iceGatheringState = 'complete';
    connectionState = 'new';
    localDescription: unknown = null;
    constructor() {
      Object.defineProperty(this, 'ontrack', { get: () => s.pc.ontrack, set: (f) => (s.pc.ontrack = f) });
    }
    addTrack(): void {}
    createDataChannel(): object { return {}; }
    async createOffer(): Promise<object> { return { type: 'offer', sdp: 'OFFER' }; }
    async setLocalDescription(d: unknown): Promise<void> { this.localDescription = d; }
    async setRemoteDescription(d: unknown): Promise<void> {
      s.pc.remote = d;
      this.connectionState = 'connected';
    }
    addEventListener(): void {}
    close(): void { s.pc.closed = true; }
  });
  define('Audio', class {
    srcObject: unknown = null;
    get muted(): boolean { return s.speaker.muted; }
    set muted(v: boolean) { s.speaker.muted = v; }
    async play(): Promise<void> {}
    pause(): void {}
  });
  define('WebSocket', class {
    readyState = 1;
    onopen: (() => void) | null = null;
    onerror: (() => void) | null = null;
    constructor(url: string) {
      Object.defineProperty(this, 'onmessage', { get: () => s.ws.onmessage, set: (f) => (s.ws.onmessage = f) });
      Object.defineProperty(this, 'onclose', { get: () => s.ws.onclose, set: (f) => (s.ws.onclose = f) });
      s.ws.sent.push({ opened: url });
      setTimeout(() => this.onopen?.(), 5);
    }
    send(text: string): void { s.ws.sent.push(JSON.parse(text)); }
    close(): void { this.readyState = 3; }
  });
  define('fetch', async (url: string, init: { body: string }) => {
    const body = JSON.parse(init.body);
    s.fetched.push({ url, body });
    const a = typeof body.sdp === 'string' ? answer : { status: 200, body: { engine: 'chatgpt' } };
    return { ok: a.status === 200, status: a.status, json: async () => a.body };
  });
  s.restore = () => {
    for (const [k, d] of Object.entries(saved)) {
      if (d === undefined) delete g[k];
      else Object.defineProperty(g, k, d);
    }
  };
  return s;
}

function hooksFor(tool: (name: string, args: unknown, hands: string) => unknown): { hooks: Record<string, (...a: any[]) => any>; seen: { states: string[]; heard: [string, number][]; said: string[]; sounds: (number | null)[]; turnEnds: boolean[]; closed: [string, string | undefined][] } } {
  const seen = { states: [] as string[], heard: [] as [string, number][], said: [] as string[], sounds: [] as (number | null)[], turnEnds: [] as boolean[], closed: [] as [string, string | undefined][] };
  return {
    seen,
    hooks: {
      state: (st: string) => void seen.states.push(st),
      heard: (text: string, turn: number) => void seen.heard.push([text, turn]),
      said: (text: string) => void seen.said.push(text),
      level: () => {},
      sound: (v: number | null) => void seen.sounds.push(v),
      turnEnd: (spoke: boolean) => void seen.turnEnds.push(spoke),
      keepAlive: () => false,
      propose: async () => 'proposed',
      send: async () => 'sent',
      tool,
      closed: (reason: string, kind?: string) => void seen.closed.push([reason, kind]),
    },
  };
}

test('the microphone listens before the session loads, releases the start once, and discards it on cancel or timeout', async () => {
  const { openLive } = await import(pathToFileURL(join(WEB, 'voice-live.js')).href);
  for (const outcome of ['connected', 'cancelled', 'timeout']) {
    const s = stage({ status: 200, body: { engine: 'chatgpt', sdp: 'ANSWER', token: 'tk', url: '/talk' } });
    const controller = new AbortController();
    const { hooks, seen } = hooksFor(() => '');
    const original = globalThis.setTimeout;
    let expire!: () => void;
    let resume!: () => void;
    const prepare = () => new Promise<void>(r => { resume = r; });
    try {
      globalThis.setTimeout = ((fn: () => void, ms: number) => {
        if (ms === 15_000) expire = fn;
        return original(fn, ms);
      }) as typeof setTimeout;
      const pending = openLive({ token: '', hooks: { ...hooks, signal: controller.signal }, prepare });
      await until('capture while loading', () => seen.states.includes('listening'));
      assert.equal(s.fetched.length, 1);
      assert.deepEqual(s.events, []);
      if (outcome === 'connected') {
        resume();
        const session = await pending;
        assert.deepEqual(s.events, ['connected']);
        session.close();
      } else {
        if (outcome === 'timeout') expire();
        else controller.abort();
        await assert.rejects(pending, outcome === 'timeout' ? /recording was discarded/ : /abort/i);
        resume();
        assert.deepEqual(s.events, []);
        assert.equal(s.fetched.length, 1);
      }
      assert.ok(s.track.stopped);
    } finally {
      globalThis.setTimeout = original;
      s.restore();
    }
  }
});

test('the actual microphone worklet keeps sample order across connect, goes live, clears on mute and fails closed at capacity', async () => {
  const source = await readFile(join(WEB, 'live-mic-worklet.js'), 'utf8');
  const messages: unknown[] = [];
  const base = class { port = { postMessage: (m: any) => m?.level === undefined && messages.push(m) }; };
  let processor: any;
  new Function('AudioWorkletProcessor', 'registerProcessor', 'sampleRate', source)(base, (name: string, ctor: any) => {
    if (name === 'opening-mic') processor = new ctor({ processorOptions: { seconds: 1 } });
  }, 16);
  const frame = (n: number) => {
    const out = new Float32Array(4);
    const ok = processor.process([[Float32Array.of(n, n + 1, n + 2, n + 3)]], [[out]]);
    return ok ? [...out] : null;
  };
  const post = (data: string) => processor.port.onmessage({ data });
  assert.deepEqual(frame(1), [0, 0, 0, 0]);
  assert.deepEqual(frame(5), [0, 0, 0, 0]);
  assert.deepEqual(messages.slice(), ['first']);
  post('connected');
  const heard = Array.from({ length: 10 }, (_, i) => frame(9 + 4 * i)!).flat();
  assert.equal(heard[0], 1);
  assert.deepEqual(heard.slice(-4), [45, 46, 47, 48]);
  for (let i = 1; i < heard.length; i++) {
    const step = heard[i]! - heard[i - 1]!;
    assert.ok(step > 0 && step <= 1.25, 'no gap, duplicate or reversal even as the queue wraps');
  }
  processor = new processor.constructor({ processorOptions: { seconds: 1 } });
  frame(1);
  post('mute');
  frame(5);
  post('unmute');
  frame(9);
  post('pcm');
  frame(13);
  assert.deepEqual(messages.slice(-2), [Float32Array.of(9, 10, 11, 12), Float32Array.of(13, 14, 15, 16)]);
  processor = new processor.constructor({ processorOptions: { seconds: 1 } });
  for (let i = 0; i < 4; i++) frame(i);
  assert.equal(frame(17), null);
  assert.equal(messages.at(-1), 'overflow');

  // The local recognizer is optional. Its result can race the connection and the next word.
  for (const next of ['hello', 'continued', 'connected']) {
    processor = new processor.constructor({ processorOptions: { seconds: 3, checkHello: true } });
    messages.length = 0;
    frame(1);
    const quiet = () => processor.process([[new Float32Array(4)]], [[new Float32Array(4)]]);
    quiet();
    quiet();
    assert.ok(messages.at(-1) instanceof Float32Array);
    if (next === 'continued') frame(5);
    if (next === 'connected') post('connected');
    post('hello');
    post('hello');
    const replies: unknown[] = messages.filter(m => m === 'reply');
    if (next === 'hello') {
      assert.equal(replies.length, 1);
      assert.deepEqual(frame(30), [0, 0, 0, 0], 'the local reply is not captured');
      // The page stops the reply when the peer listens (next test), so the worklet waits for no 'finished'.
      post('connected');
      assert.deepEqual(frame(40), [40, 41, 42, 43], 'no greeting sent again to the peer, and the next word is live');
    } else {
      if (next !== 'connected') post('connected');
      assert.equal(replies.length, 0);
      assert.equal(frame(9)![0], 1, 'the original utterance goes through in full');
    }
  }
});

test('while the voice connects the worklet reports the level about 20 times a second, and the page hands it to the circle', async () => {
  const source = await readFile(join(WEB, 'live-mic-worklet.js'), 'utf8');
  const RATE = 48_000;
  for (const ready of ['connected', 'pcm']) {
    const levels: number[] = [];
    const base = class { port = { postMessage: (m: any) => { if (m?.level !== undefined) levels.push(m.level); } }; };
    let processor: any;
    new Function('AudioWorkletProcessor', 'registerProcessor', 'sampleRate', source)(base, (name: string, ctor: any) => {
      if (name === 'opening-mic') processor = new ctor({ processorOptions: { seconds: 15 } });
    }, RATE);
    const second = (value: number) => {
      for (let n = 0; n < RATE; n += 128) processor.process([[new Float32Array(128).fill(value)]], [[new Float32Array(128)]]);
    };
    second(0.25);
    assert.ok(levels.length >= 15 && levels.length <= 20, `${levels.length} in one second`);
    assert.ok(levels.every((l) => Math.abs(l - 0.25) < 1e-6));
    processor.port.onmessage({ data: 'mute' });
    const before = levels.length;
    second(0.25);
    assert.equal(levels.length, before, 'muted: nothing moves');
    processor.port.onmessage({ data: 'unmute' });
    processor.port.onmessage({ data: ready });
    second(0.25);
    assert.equal(levels.length, before, `${ready}: the connection measures from here`);
  }

  const { openLive } = await import(pathToFileURL(join(WEB, 'voice-live.js')).href);
  const s = stage({ status: 200, body: { engine: 'chatgpt', sdp: 'ANSWER', token: 'tk', url: '/talk' } });
  try {
    const g = globalThis as Record<string, any>;
    g.AudioWorkletNode = class extends g.AudioWorkletNode {
      connect(): void {
        super.connect();
        this.port.onmessage({ data: { level: 0.2 } });
      }
    };
    const seen: number[] = [];
    const session = await openLive({ token: '', hooks: { ...hooksFor(() => '').hooks, level: (v: number) => void seen.push(v) } });
    assert.equal(seen[0], 0.2);
    session.close();
  } finally {
    s.restore();
  }
});

test('the local reply is stopped the moment the real voice listens, and one that comes later is not spoken', async () => {
  const { openLive } = await import(pathToFileURL(join(WEB, 'voice-live.js')).href);
  for (const when of ['before', 'after']) {
    const s = stage({ status: 200, body: { engine: 'chatgpt', sdp: 'ANSWER', token: 'tk', url: '/talk' } });
    try {
      const g = globalThis as Record<string, any>;
      let port: any;
      g.AudioWorkletNode = class extends g.AudioWorkletNode {
        connect(): void {
          port = this.port;
          super.connect();
          if (when === 'before') port.onmessage({ data: 'reply' });
        }
      };
      const seen: string[] = [];
      const reply = (done: () => void): (() => void) => {
        seen.push('reply');
        // What the worklet had been told when the reply was cut: the peer is connected, the reply not finished.
        return () => {
          seen.push(`stopped after ${s.events.join()}`);
          done();
        };
      };
      const session = await openLive({ token: '', hooks: { ...hooksFor(() => '').hooks, reply } });
      if (when === 'after') port.onmessage({ data: 'reply' });
      assert.deepEqual(seen, when === 'before' ? ['reply', 'stopped after connected'] : []);
      assert.deepEqual(s.events, when === 'before' ? ['connected', 'finished'] : ['connected']);
      session.close();
    } finally {
      s.restore();
    }
  }
});

test('voice.js: the local reply hands back its own stop, which cuts that reply once and never another speech', async () => {
  const voice = await readFile(join(WEB, 'voice.js'), 'utf8');
  const start = voice.indexOf('          reply: done => {');
  assert.notEqual(start, -1);
  const source = voice.slice(start + '          reply: '.length, voice.indexOf('\n          },', start) + '\n          }'.length);
  for (const ending of ['cut', 'ended by itself']) {
    const said: { onend?: () => void }[] = [];
    const count = { cancelled: 0, done: 0 };
    const env = {
      seq: 1, liveSeq: 1, hushed: false, cancelSpeech: null as (() => void) | null, states: [] as string[],
      root: { senkaReplyLang: () => 'sr' },
      setState: (st: string) => void env.states.push(st),
      SpeechSynthesisUtterance: class {},
      window: { speechSynthesis: { getVoices: () => [{ localService: true, lang: 'sr-RS' }], speak: (u: object) => void said.push(u), cancel: () => void count.cancelled++ } },
    };
    const reply = new Function('env', `with (env) {\nreturn (${source});\n}`)(env) as (done: () => void) => () => void;
    const stop = reply(() => void count.done++);
    assert.equal(said.length, 1);
    assert.equal(env.cancelSpeech, stop, 'a tap on the circle cuts it the same way');
    if (ending === 'ended by itself') said[0]!.onend!();
    stop();
    stop();
    assert.deepEqual(count, { cancelled: ending === 'cut' ? 1 : 0, done: 1 }, ending);
    assert.deepEqual(env.states, ['speaking', 'listening']);
    assert.equal(env.cancelSpeech, null);
  }
});

test('the panel: heard, said, tools, her states read from her sound, a tap that cuts her off, and the limit\'s own sentence', async () => {
  const s = stage({ status: 200, body: { engine: 'chatgpt', sdp: 'ANSWER', token: 'tk', url: '/api/voice/live/socket', hands: 'h', usedPercent: 37 } });
  try {
    const { openLive } = await import(pathToFileURL(join(WEB, 'voice-live.js')).href);
    const toolArgs: unknown[][] = [];
    const { hooks, seen } = hooksFor((...a) => {
      toolArgs.push(a);
      return { result: 'FILES: kuca.jpg', image: { mime: 'image/jpeg', base64: 'QUJD' } };
    });
    const session = await openLive({ token: 'auth', sessionId: 'abc', hooks, greet: true, idleMs: 60_000 });
    const from = (m: object): void => s.ws.onmessage!({ data: JSON.stringify(m) });
    const last = (): string | undefined => seen.states.at(-1);

    // Two calls to Senka and nothing else: which voice runs, then the offer. No Google address, no bill.
    assert.deepEqual(s.fetched, [{ url: '/api/voice/live', body: { sessionId: 'abc' } }, { url: '/api/voice/live', body: { sessionId: 'abc', sdp: 'OFFER' } }]);
    assert.deepEqual(s.pc.remote, { type: 'answer', sdp: 'ANSWER' });
    assert.deepEqual(s.ws.sent, [{ opened: 'ws://127.0.0.1:1/api/voice/live/socket?access_token=tk' }, { tell: '[WAKE]' }], 'woken by name: she is asked to say she heard');
    assert.deepEqual(session.plan, { usedPercent: 37 });
    assert.equal(last(), 'listening');

    from({ transcript: { role: 'user', delta: 'Nađi ' } });
    from({ transcript: { role: 'user', delta: 'kuću' } });
    // The whole arrives worse than its pieces: the pieces stay.
    from({ transcript: { role: 'user', text: ' Nađi ku ću' } });
    from({ transcript: { role: 'user', text: ' Nađi ku ću' } }); // duplicate final packet
    assert.deepEqual(seen.heard, [['Nađi', 1], ['Nađi kuću', 1], ['Nađi kuću', 1]]);
    from({ brain: 'started' });
    assert.equal(last(), 'thinking');
    from({ toolCall: { functionCalls: [{ id: 'c1', name: 'find', args: { query: 'kuća' } }] } });
    await until('the tool answer', () => s.ws.sent.length === 3);
    assert.deepEqual(toolArgs, [['find', { query: 'kuća' }, 'h']]);
    assert.deepEqual(s.ws.sent[2], { toolResponse: { functionResponses: [{ id: 'c1', name: 'find', response: { result: 'FILES: kuca.jpg' }, image: { mime: 'image/jpeg', base64: 'QUJD' } }] } });

    // Her sound is what says she is speaking; the mind's turn ending in the middle of it changes nothing.
    s.voice.level = 0.1;
    await until('speaking', () => last() === 'speaking');
    from({ transcript: { role: 'assistant', delta: 'Našla ' } });
    from({ transcript: { role: 'assistant', text: 'Našla sam sliku.' } });
    from({ transcript: { role: 'assistant', text: 'Otvaram je.' } });
    from({ transcript: { role: 'assistant', text: 'Otvaram je.' } });
    assert.deepEqual(seen.said, ['Našla', 'Našla sam sliku.', 'Našla sam sliku. Otvaram je.']);
    from({ brain: 'ended' });
    assert.equal(last(), 'speaking');
    assert.ok(seen.sounds.some((v) => typeof v === 'number' && v > 0), 'the mouth gets her loudness');
    s.voice.level = 0;
    await until('her turn to end', () => seen.turnEnds.length === 1);
    assert.deepEqual(seen.turnEnds, [true]);
    assert.equal(last(), 'listening');
    assert.equal(seen.sounds.at(-1), null, 'the mouth closes');

    // A tap cuts her off: her sound is off and what she goes on saying is not shown, until the owner speaks.
    s.voice.level = 0.1;
    await until('speaking again', () => last() === 'speaking');
    session.interrupt();
    assert.equal(s.speaker.muted, true);
    assert.equal(last(), 'listening');
    from({ transcript: { role: 'assistant', text: 'i još nešto' } });
    assert.equal(seen.said.length, 3);
    from({ transcript: { role: 'user', text: 'Dosta' } });
    assert.equal(s.speaker.muted, false);
    assert.deepEqual(seen.heard.at(-1), ['Dosta', 2]);
    s.voice.level = 0;

    assert.equal(session.report('gotovo'), true);
    assert.deepEqual(s.ws.sent.at(-1), { tell: '[SENKA] gotovo' });

    // The subscription ran out in the middle: the daemon's sentence reaches the owner whole, marked as the limit.
    const sentence = 'The ChatGPT limit is used up. Voice stops; writing with Senka goes on.';
    s.ws.onclose!({ code: 4000, reason: sentence });
    assert.deepEqual(seen.closed, [[sentence, 'limit']]);
    assert.equal(s.track.stopped, true, 'the microphone is released');
    assert.equal(s.pc.closed, true);
    assert.equal(session.report('posle kraja'), false);
  } finally {
    s.restore();
  }
});

test('the panel: a refused ChatGPT talk is final, said in the daemon\'s words, and releases the microphone', async () => {
  const sentence = 'The weekly ChatGPT limit is used up (it renews on 24 Dec). Voice stops until it renews; writing with Senka goes on.';
  const s = stage({ status: 402, body: { error: sentence, reason: 'limit' } });
  try {
    const { openLive, LiveVoiceError } = await import(pathToFileURL(join(WEB, 'voice-live.js')).href);
    const { hooks, seen } = hooksFor(() => '');
    await assert.rejects(openLive({ token: '', sessionId: '', hooks }), (e: any) => {
      assert.ok(e instanceof LiveVoiceError);
      assert.equal(e.reason, 'limit');
      assert.equal(e.final, true, 'voice.js never moves this talk to another voice');
      assert.equal(e.message, sentence);
      return true;
    });
    assert.equal(s.track.stopped, true);
    assert.equal(s.pc.closed, true);
    assert.deepEqual(seen.closed, [], 'a talk that never opened is reported by the rejection alone');
    assert.deepEqual(s.fetched.map((f) => f.url), ['/api/voice/live', '/api/voice/live']);
  } finally {
    s.restore();
  }
});

test('voice.js: the strip shows the subscription instead of Google\'s bill, a final refusal is said, and nothing of the ChatGPT voice reaches Google', async () => {
  const voice = await readFile(join(WEB, 'voice.js'), 'utf8');
  const start = voice.indexOf('  function showPlan(plan) {');
  assert.notEqual(start, -1);
  const source = voice.slice(start, voice.indexOf('\n  }', start) + 4);
  for (const [used, beside] of [[37, false], [85, true]] as const) {
    const env = { detailEl: { textContent: '', hidden: true }, spendLine: null as string | null };
    (new Function('env', `with (env) {\n${source}\nreturn showPlan;\n}`)(env) as (p: { usedPercent: number | null }) => void)({ usedPercent: used });
    assert.equal(env.detailEl.textContent, `ChatGPT subscription: ${used}% of the limit used`);
    assert.equal(env.detailEl.hidden, false);
    // spendLine is the line NOT repeated beside the icon: only a nearly spent limit is said there.
    assert.equal(env.spendLine, beside ? null : env.detailEl.textContent);
  }
  assert.match(voice, /if \(session\.plan !== undefined\) showPlan\(session\.plan\);\s+else void showGoogleSpend\(seq\);/);
  assert.match(voice, /e\?\.reason === 'mic' \|\| e\?\.reason === 'audio' \|\| e\?\.final === true/);
  assert.match(voice, /setState\('error', limit \? reason : `Live voice stopped: \$\{reason\}\. Tap the circle to reconnect\.`\);/);
  assert.match(voice, /voiceBtn\.hidden = !\(liveAllowed && liveEngine === 'chatgpt'\) && \(!usable \|\| micBtn\?\.hidden === true\);/);

  const rtc = await readFile(join(WEB, 'voice-rtc.js'), 'utf8');
  const server = await readFile(join(WEB, '..', 'src', 'voice-chatgpt.ts'), 'utf8');
  for (const [name, src] of [['voice-rtc.js', rtc], ['voice-chatgpt.ts', server]] as const) {
    assert.doesNotMatch(src, /generativelanguage|googleapis|googleBudget|liveKey|GEMINI|\/api\/voice\/budget/, `${name} has no way to Google`);
  }
  // The ChatGPT branch of the route answers before the Google budget and the Gemini token are touched.
  const routes = await readFile(join(WEB, '..', 'src', 'media-routes.ts'), 'utf8');
  const branch = routes.indexOf('    if (chatgpt) {');
  assert.ok(branch !== -1 && branch < routes.indexOf('const money = googleBudget().state();') && branch < routes.indexOf('mintLiveToken('));
  assert.match(routes.slice(branch, branch + 900), /return true;\n    \}\n    try \{/, 'the branch returns: nothing below it runs for the ChatGPT voice');
});

test('the mute button: she neither hears nor is heard, a tap does not undo it, and the talk outlives its silence clock', async () => {
  const s = stage({ status: 200, body: { engine: 'chatgpt', sdp: 'ANSWER', token: 'tk', url: '/api/voice/live/socket', hands: 'h' } });
  try {
    const { openLive } = await import(pathToFileURL(join(WEB, 'voice-live.js')).href);
    const { hooks, seen } = hooksFor(() => 'ok');
    const session = await openLive({ token: 'auth', sessionId: 'abc', hooks, idleMs: 40 });
    session.mute(true);
    assert.equal(s.track.enabled, false);
    assert.equal(s.speaker.muted, true);
    session.interrupt();
    // The owner's transcript ends a tap's cut; her mute stays.
    s.ws.onmessage!({ data: JSON.stringify({ transcript: { role: 'user', delta: 'hej' } }) });
    assert.equal(s.speaker.muted, true);
    await new Promise((r) => setTimeout(r, 120));
    assert.deepEqual(seen.closed, []);
    session.mute(false);
    assert.equal(s.track.enabled, true);
    assert.equal(s.speaker.muted, false);
    await until('silence ends it again', () => seen.closed.length === 1);
  } finally {
    s.restore();
  }
});
