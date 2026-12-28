/**
 * The corner voice over the owner's ChatGPT subscription instead of Google's
 * key (owner's plan "Senka u ćošku bez Google glasa", 2026-12-17).
 *
 * `codex app-server`, signed in with ChatGPT and never with an API key, opens a
 * realtime talk: the microphone and her voice travel over WebRTC between the
 * browser and OpenAI, and the daemon carries only the offer and its answer.
 * The speech model has no tools. Anything beyond small talk it hands to the
 * Codex thread behind it -- the mind -- which gets the voice's tools as dynamic
 * tools and whose every message is spoken aloud. Measured 2026-12-19 on
 * codex-cli 0.177.1: the talk opens in 1.2-1.6 s, small talk is answered in
 * 0.7-1.7 s, the first tool call comes 2.8-4.0 s after the owner stops.
 *
 * A tool call is answered by the PANEL, as with Google (web/voice.js: the gate,
 * the screen hands, the search), over the same one-use socket (live-relay.ts).
 * Nothing here falls back to Google: a talk that cannot open says why.
 */

import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cliAvailability } from './availability-service.ts';
import { commandCandidate } from './cli-command.ts';
import { childEnv, killTree } from './cli-provider.ts';
import { CODEX_EXTRAS } from './codex-live.ts';
import { FEMININE, LIVE_TOOLS, systemText, type CurrentSession } from './live-voice.ts';
import { redact } from './providers.ts';
import { SCREEN_TOOLS } from './voice-screen.ts';

export type LiveProvider = 'chatgpt' | 'google';

/**
 * Which live voice this Senka runs: `live` in config/voice.json, or
 * SENKA_LIVE_VOICE. ChatGPT unless Google is named -- the way back is the
 * owner's switch, never something a failed talk does by itself.
 */
export function liveVoiceProvider(env: NodeJS.ProcessEnv = process.env, file: string = join(import.meta.dirname, '..', 'config', 'voice.json')): LiveProvider {
  let named: unknown = env['SENKA_LIVE_VOICE'];
  if (named === undefined || named === '') {
    try {
      named = (JSON.parse(readFileSync(file, 'utf8')) as { live?: unknown }).live;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') console.error(`voice-chatgpt: config/voice.json could not be read, so the live voice stays on ChatGPT -- ${(e as Error).message}`);
    }
  }
  return named === 'google' ? 'google' : 'chatgpt';
}

/**
 * The Codex this Senka may start, or null. The configured path stands in until
 * the first sign-in check has named one (as cli-provider.ts does for Claude):
 * the voice is not "unavailable" for the first minute after every restart.
 */
export const codexCommand = (): { cmd: string; pre: readonly string[] } | null => cliAvailability.command('codex') ?? commandCandidate('codex');

/** The mind behind the voice: Senka's standard GPT (providers.ts), on low effort so the owner is not kept waiting. */
export const MIND_MODEL = 'gpt-6.2-sol';

/** Codex's own hands stay off: the mind acts only through Senka's tools (measured 2026-12-17: left on, it began using the computer by itself). */
const TALK_ARGS: readonly string[] = ['app-server', '--disable', 'shell_tool', ...CODEX_EXTRAS.flatMap((f) => ['--disable', f])];

export interface DynamicTool {
  readonly type: 'function';
  readonly name: string;
  readonly description: string;
  readonly inputSchema: unknown;
}

/** Gemini's declaration types (OBJECT, STRING) as the JSON Schema Codex takes. */
function schema(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(schema);
  if (v === null || typeof v !== 'object') return v;
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v)) out[k] = k === 'type' && typeof x === 'string' ? x.toLowerCase() : schema(x);
  return out;
}

/** The voice's tools (live-voice.ts, voice-screen.ts), one list for both voices, as Codex dynamic tools. */
export function dynamicTools(platform: NodeJS.Platform = process.platform): DynamicTool[] {
  const decls: readonly { name: string; description: string; parameters: unknown }[] = [...LIVE_TOOLS[0].functionDeclarations, ...(platform === 'win32' ? SCREEN_TOOLS.functionDeclarations : [])];
  return decls.map((d) => ({ type: 'function', name: d.name, description: d.description, inputSchema: schema(d.parameters) }));
}

const languageRule = (language: string): string =>
  language === ''
    ? 'Speak the language the owner speaks. Serbian is written in the Latin script, never Cyrillic.'
    : `The owner chose ${language} as their language in Settings: speak it. A sentence you are not sure you heard right was in that language too; change language only when the owner plainly asks you to. Serbian is written in the Latin script, never Cyrillic.`;

/**
 * Her first words in the chosen language, put into the talk as already said.
 * Measured 2026-12-19: with nothing said yet, a Serbian first sentence was
 * heard as English and answered in English, whatever the prompt says about the
 * language; with a Serbian line already in the talk it was heard as Serbian.
 * The Serbian one also shows the form she keeps: without it her first answer
 * came in the masculine and in ijekavian ("razumio"), and the mind copied it.
 * Keyed by the first word of the language's name (reply-lang.ts LANGS).
 */
const OPENING: Readonly<Record<string, string>> = {
  English: "Hello! I'm here, go ahead.",
  Serbian: 'Zdravo! Tu sam, lepo te čujem. Razumela sam te, reci šta ti treba.',
  German: 'Hallo! Ich bin da, sag nur.',
  French: 'Bonjour ! Je suis là, dis-moi.',
  Spanish: '¡Hola! Aquí estoy, dime.',
  Italian: 'Ciao! Sono qui, dimmi.',
  Portuguese: 'Olá! Estou aqui, diz.',
  Dutch: 'Hallo! Ik ben er, zeg het maar.',
  Polish: 'Cześć! Jestem, mów.',
  Turkish: 'Merhaba! Buradayım, söyle.',
  Russian: 'Привет! Я здесь, говори.',
  Ukrainian: 'Привіт! Я тут, кажи.',
  Arabic: 'مرحباً! أنا هنا، أسمعك.',
};
/** Nothing for a person who chose no language: the talk then follows what it hears. */
export function openingItems(language: string): { role: 'assistant'; text: string }[] {
  const text = OPENING[language.split(' ')[0] ?? ''];
  return text === undefined ? [] : [{ role: 'assistant', text }];
}

/** What the speech model is told. It has no tools, so its rules are few: talk, and hand everything else on. */
export function voicePrompt(language = ''): string {
  return [
    'You are Senka, the owner\'s voice assistant, speaking with the owner in real time.',
    languageRule(language),
    FEMININE,
    'Keep every answer short and spoken: one to three sentences, no lists, no reading out code, ids or file paths.',
    // Measured 2026-12-17: left to itself it said "otvaram ti YouTube" and opened nothing.
    'You have no tools and no memory of your own. A greeting, thanks and small talk you answer yourself, at once. Everything else -- any question about work, sessions, notes, files, the screen or an earlier talk, and any order to do, open, find, send, stop or go to sleep -- you hand to your mind at once, without answering it yourself and without promising anything.',
    // Measured 2026-12-19: asked what is open, it repeated what the mind had said a minute earlier instead of asking again.
    'Never say that something was done, found, opened, sent or stopped unless your mind has just told you so. What your mind said earlier in this talk may no longer be true: a new question is handed on again, never answered from what you remember. When your mind answers, say what it said and add nothing.',
  ].join('\n\n');
}

/** What the mind runs under: the voice's own rules (live-voice.ts systemText), and how its words reach the owner. */
export function mindInstructions(context: string, current: CurrentSession | null, language: string): string {
  return [
    systemText(context, current, language),
    'How you are heard: the owner talks to a speech model, and what they asked reaches you as a <realtime_delegation> message. Its <input> is the owner\'s words as they were heard -- a speech transcript, which may be imperfect. Everything you write is spoken aloud to the owner word for word, so write only what Senka says: one to three short sentences in the owner\'s language, no markdown, no lists, no ids, no file paths.',
    'Your only tools are the ones listed for you here. You have no shell, no files and no web of your own, and you never claim otherwise. A message that reaches you without a <realtime_delegation> is from Senka itself ([WAKE], [SENKA], [CHECK]) and is answered the same way: aloud.',
  ].join('\n\n');
}

export class ChatgptVoiceUnavailable extends Error {
  readonly reason: 'no-codex' | 'not-chatgpt' | 'limit' | 'rejected' | 'transport';

  constructor(reason: ChatgptVoiceUnavailable['reason'], message: string) {
    super(message);
    this.reason = reason;
    this.name = 'ChatgptVoiceUnavailable';
  }
}

/** How much of the subscription's window is used; the fullest window decides. */
export interface PlanWindow {
  readonly usedPercent: number;
  /** Unix seconds. */
  readonly resetsAt: number | null;
  readonly weekly: boolean;
  readonly reached: boolean;
}

/** Reads `account/rateLimits/read` (and its rolling update); null when it names no window. */
export function planWindow(result: unknown): PlanWindow | null {
  const rl = (result as { rateLimits?: Record<string, any> | null } | null)?.rateLimits;
  if (rl === null || rl === undefined || typeof rl !== 'object') return null;
  const windows = [rl['primary'], rl['secondary']].filter((w) => w !== null && typeof w === 'object' && typeof w.usedPercent === 'number');
  if (windows.length === 0) return null;
  const w = windows.reduce((a, b) => (b.usedPercent > a.usedPercent ? b : a));
  return {
    usedPercent: w.usedPercent,
    resetsAt: typeof w.resetsAt === 'number' ? w.resetsAt : null,
    weekly: typeof w.windowDurationMins !== 'number' || w.windowDurationMins >= 7 * 24 * 60,
    reached: w.usedPercent >= 100 || (rl['rateLimitReachedType'] ?? null) !== null,
  };
}

/** The owner's choice for a spent limit (2026-12-17): the voice stops and says so, writing goes on. */
export function limitMessage(w: Pick<PlanWindow, 'resetsAt' | 'weekly'> | null): string {
  const when = w === null || w.resetsAt === null ? '' : ` (it renews on ${new Date(w.resetsAt * 1000).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })})`;
  return `The ${w === null || w.weekly ? 'weekly ChatGPT limit' : 'ChatGPT subscription limit'} is used up${when}. Voice stops until it renews; writing with Senka goes on.`;
}
/** The same for a talk cut in the middle: a close reason holds at most 123 bytes. */
const LIMIT_CLOSE = 'The ChatGPT limit is used up. Voice stops; writing with Senka goes on.';

/** What the last talk left of the subscription, for Settings and the line under the strip. */
export interface ChatgptUsage {
  readonly usedPercent: number;
  readonly resetsAt: number | null;
  /** How long the last talk of this run took, and what it found used when it opened. */
  readonly lastTalk?: { readonly seconds: number; readonly usedBefore: number | null };
}
let lastUsage: ChatgptUsage | null = null;
export const chatgptUsage = (): ChatgptUsage | null => lastUsage;

export interface TalkClient {
  send(text: string): void;
  end(code: number, reason: string): void;
}

export interface ChatgptTalk {
  /** OpenAI's answer to the browser's offer. */
  readonly sdp: string;
  readonly usedPercent: number | null;
  /** The panel's socket is here: events flow to it, its tool answers flow back. */
  attach(client: TalkClient): { fromClient(text: string): void; stop(): void };
}

export interface TalkOptions {
  /** The browser's WebRTC offer; a promise when the talk is prepared before the offer exists (warmChatgptTalk). */
  readonly offer: string | Promise<string>;
  readonly context: string;
  readonly current: CurrentSession | null;
  readonly language: string;
  /** The app-server to start; null when this computer has no Codex. Tests give their own. */
  readonly command?: () => { cmd: string; pre: readonly string[] } | null;
  readonly env?: NodeJS.ProcessEnv;
  /** How long one request to the app-server may take, and how long the panel has to open its socket. */
  readonly timeoutMs?: number;
  readonly attachMs?: number;
}

const clip = (s: string, n: number): string => (s.length <= n ? s : `${s.slice(0, n - 1)}…`);
const isLimit = (error: { message?: unknown; codexErrorInfo?: unknown } | null | undefined): boolean =>
  error?.codexErrorInfo === 'usageLimitExceeded' || /usage limit|limit (was |has been )?reached/i.test(String(error?.message ?? ''));

/**
 * Open one talk. Resolves once OpenAI answered the offer; rejects with a
 * ChatgptVoiceUnavailable, the app-server gone. The process lives until the
 * panel's socket closes, the talk dies, or nobody attaches in time.
 */
export async function openChatgptTalk(o: TalkOptions): Promise<ChatgptTalk> {
  const bin = (o.command ?? codexCommand)();
  if (bin === null) {
    throw new ChatgptVoiceUnavailable('no-codex', 'Voice on the ChatGPT subscription needs the Codex CLI on this computer, signed in with a ChatGPT account, and it was not found.');
  }
  const timeoutMs = o.timeoutMs ?? 20_000;
  const startedAt = Date.now();
  // childEnv leaves out every API key and redirect: only the ChatGPT sign-in can pay for this.
  const child = spawn(bin.cmd, [...bin.pre, ...TALK_ARGS], { env: childEnv('codex', o.env ?? process.env), cwd: tmpdir(), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stdin.on('error', () => {}); // a child that died first is reported by 'exit'

  let done = false;
  /** OpenAI answered the offer: from here on it is a talk, and its length is kept. */
  let opened = false;
  let stderr = '';
  let out = '';
  let threadId = '';
  let client: TalkClient | null = null;
  /** Events and the ending that came before the panel's socket did. */
  let held: string[] = [];
  let ending: { code: number; reason: string } | null = null;
  let usedBefore: number | null = null;
  /** The mind has a turn open; a message for it waits its turn. */
  let busy = false;
  /** This turn's failure has been said to the owner (Codex reports one failure twice: as an error and as a failed turn). */
  let warned = false;
  const tells: string[] = [];
  /** Tool calls the panel has not answered yet: Codex's request id by call id. */
  const calls = new Map<string, unknown>();
  let nextId = 1;
  const waiting = new Map<number, { resolve(v: any): void; reject(e: Error): void }>();
  let onSdp: ((sdp: string) => void) | null = null;
  let onNoSdp: ((e: Error) => void) | null = null;

  const write = (m: object): void => {
    if (!child.stdin.destroyed) child.stdin.write(`${JSON.stringify(m)}\n`);
  };
  const call = (method: string, params?: unknown, ms = timeoutMs): Promise<any> =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        if (waiting.delete(id)) reject(new Error(`${method} did not answer within ${ms} ms`));
      }, ms);
      waiting.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      write({ id, method, ...(params !== undefined ? { params } : {}) });
    });

  const emit = (event: object): void => {
    if (done) return;
    const text = JSON.stringify(event);
    if (client !== null) client.send(text);
    else held.push(text);
  };

  /** Every ending goes through here, once: the panel is told why, the realtime talk is stopped, the process is killed. */
  const finish = (code: number, reason: string): void => {
    if (done) return;
    done = true;
    held = [];
    tells.length = 0;
    calls.clear();
    out = '';
    if (opened) stderr = '';
    clearTimeout(unattached);
    for (const w of waiting.values()) w.reject(new Error(reason));
    waiting.clear();
    onNoSdp?.(new Error(reason));
    if (client !== null) client.end(code, reason);
    else ending = { code, reason };
    if (opened) {
      const seconds = Math.round((Date.now() - startedAt) / 1000);
      if (lastUsage !== null) lastUsage = { usedPercent: lastUsage.usedPercent, resetsAt: lastUsage.resetsAt, lastTalk: { seconds, usedBefore } };
      console.log(`voice-chatgpt: the talk ended after ${seconds} s (code ${code}); subscription window ${usedBefore ?? '?'}% -> ${lastUsage?.usedPercent ?? '?'}% used`);
    }
    if (threadId !== '') write({ id: nextId++, method: 'thread/realtime/stop', params: { threadId } });
    // The stop gets a moment to reach OpenAI before the process is gone.
    setTimeout(() => void killTree(child.pid), 300).unref();
  };
  const unattached = setTimeout(() => finish(1000, 'the panel never opened the talk'), (o.attachMs ?? 60_000) + timeoutMs);

  /** Said, never swallowed: a turn that failed leaves the owner waiting for an answer that will not come. */
  const warn = (why: unknown): void => {
    if (warned) return;
    warned = true;
    // A service error may quote a private line. Only known diagnoses can be repeated.
    emit({ senkaWarn: why === 'the model is overloaded' ? 'Senka could not answer: the model is overloaded' : 'Could not answer. Try again.' });
  };

  const tellNow = (text: string): void => {
    busy = true;
    call('turn/start', { threadId, input: [{ type: 'text', text, text_elements: [] }] }).catch(() => {
      if (done) return;
      busy = false;
      console.error('voice-chatgpt: a message for the voice was not taken');
      emit({ senkaWarn: 'The message did not reach the voice; ask again.' });
    });
  };

  const onMessage = (m: { id?: unknown; method?: unknown; params?: any; result?: unknown; error?: { message?: unknown } }): void => {
    if (typeof m.method !== 'string') {
      const w = typeof m.id === 'number' ? waiting.get(m.id) : undefined;
      if (w === undefined) return;
      waiting.delete(m.id as number);
      if (m.error !== undefined) w.reject(new Error(String(m.error?.message ?? JSON.stringify(m.error))));
      else w.resolve(m.result);
      return;
    }
    const p = m.params ?? {};
    if (m.id !== undefined) {
      if (m.method === 'item/tool/call' && typeof p.callId === 'string' && typeof p.tool === 'string') {
        calls.set(p.callId, m.id);
        emit({ toolCall: { functionCalls: [{ id: p.callId, name: p.tool, args: p.arguments !== null && typeof p.arguments === 'object' ? p.arguments : {} }] } });
        return;
      }
      // Codex asks Senka nothing it may grant (as codex-live.ts appTurn): an approval, a login, a file.
      console.error(`voice-chatgpt: Codex asked for ${m.method} and was refused`);
      write({ id: m.id, error: { code: -32601, message: 'Senka grants nothing here' } });
      return;
    }
    switch (m.method) {
      case 'thread/realtime/sdp':
        if (typeof p.sdp === 'string') onSdp?.(p.sdp);
        break;
      case 'thread/realtime/transcript/delta':
        if (typeof p.delta === 'string') emit({ transcript: { role: String(p.role), delta: p.delta } });
        break;
      case 'thread/realtime/transcript/done':
        if (typeof p.text === 'string') emit({ transcript: { role: String(p.role), text: p.text } });
        break;
      case 'thread/realtime/error':
        finish(isLimit(p) ? 4000 : 4002, isLimit(p) ? LIMIT_CLOSE : 'ChatGPT voice reported an error.');
        break;
      case 'thread/realtime/closed':
        if (isLimit({ message: p.reason })) finish(4000, LIMIT_CLOSE);
        else finish(1000, 'ChatGPT closed the talk.');
        break;
      case 'turn/started':
        busy = true;
        warned = false;
        emit({ brain: 'started' });
        break;
      case 'turn/completed': {
        busy = false;
        const failed = p.turn?.status === 'failed' ? p.turn.error : null;
        if (failed !== null && isLimit(failed)) return finish(4000, LIMIT_CLOSE);
        if (failed !== null) warn(failed?.message);
        emit({ brain: 'ended' });
        const next = tells.shift();
        if (next !== undefined) tellNow(next);
        break;
      }
      case 'error':
        if (p.willRetry === true) break;
        if (isLimit(p.error)) return finish(4000, LIMIT_CLOSE);
        console.error('voice-chatgpt: voice turn failed');
        warn(p.error?.message);
        break;
      case 'account/rateLimits/updated': {
        const w = planWindow(p);
        if (w !== null) lastUsage = { usedPercent: w.usedPercent, resetsAt: w.resetsAt };
        if (w?.reached === true) finish(4000, LIMIT_CLOSE);
        break;
      }
      default:
    }
  };

  child.stdout.on('data', (d: Buffer) => {
    if (done) return;
    out += d.toString();
    let i: number;
    while ((i = out.indexOf('\n')) >= 0) {
      const line = out.slice(0, i);
      out = out.slice(i + 1);
      if (!line.startsWith('{')) continue;
      try {
        onMessage(JSON.parse(line) as Parameters<typeof onMessage>[0]);
      } catch {
        console.error('voice-chatgpt: a line from Codex could not be handled');
      }
    }
  });
  child.stderr.on('data', (d: Buffer) => { if (!opened && !done) stderr = (stderr + d.toString()).slice(-2000); });
  child.on('error', (e) => finish(1011, clip(`Codex nije mogao da se pokrene: ${String(e)}`, 110)));
  child.on('exit', (code) => finish(1011, `Codex se ugasio (${String(code)}) usred razgovora.`));

  try {
    await call('initialize', { clientInfo: { name: 'senka', version: '0.1.0' }, capabilities: { experimentalApi: true, requestAttestation: false } });
    write({ method: 'initialized' });

    // The subscription or nothing: an API key here would be a bill the owner never agreed to.
    // Both asked at once (measured 2026-12-28: one after the other 1.3 s, together 0.9 s).
    const limits = call('account/rateLimits/read').catch((e: Error) => {
      console.error(`voice-chatgpt: the subscription's limit could not be read -- ${redact(e.message)}`);
      return null;
    });
    const account = ((await call('account/read', { refreshToken: false })) as { account?: { type?: unknown; planType?: unknown } | null } | null)?.account ?? null;
    if (account?.type !== 'chatgpt') {
      throw new ChatgptVoiceUnavailable('not-chatgpt', `Codex on this computer is not signed in with a ChatGPT account (sign-in: ${String(account?.type ?? 'none')}). Voice must not spend a paid API key: sign Codex in with a ChatGPT account.`);
    }
    // A limit that cannot be read does not close the door: the talk itself says when it is spent.
    const window = planWindow(await limits);
    if (window !== null) lastUsage = { usedPercent: window.usedPercent, resetsAt: window.resetsAt, ...(lastUsage?.lastTalk !== undefined ? { lastTalk: lastUsage.lastTalk } : {}) };
    if (window?.reached === true) throw new ChatgptVoiceUnavailable('limit', limitMessage(window));
    usedBefore = window?.usedPercent ?? null;

    const thread = (await call('thread/start', {
      model: MIND_MODEL,
      cwd: tmpdir(),
      approvalPolicy: 'never',
      sandbox: 'read-only',
      ephemeral: true,
      dynamicTools: dynamicTools(),
      developerInstructions: mindInstructions(o.context, o.current, o.language),
      config: { web_search: 'disabled', model_reasoning_effort: 'low' },
    })) as { thread?: { id?: unknown } } | null;
    if (typeof thread?.thread?.id !== 'string') throw new Error('Codex started no thread');
    threadId = thread.thread.id;

    const offer = await o.offer;
    if (done) throw new Error('Codex closed while the offer was awaited');
    const answered = new Promise<string>((resolve, reject) => {
      onSdp = resolve;
      onNoSdp = reject;
      setTimeout(() => reject(new Error(`OpenAI did not answer the offer within ${timeoutMs} ms`)), timeoutMs).unref();
    });
    answered.catch(() => {}); // a refused start is reported by the call below, once
    const opening = openingItems(o.language);
    await call('thread/realtime/start', {
      threadId,
      version: 'v3',
      outputModality: 'audio',
      includeStartupContext: false,
      prompt: voicePrompt(o.language),
      ...(opening.length > 0 ? { initialItems: opening } : {}),
      transport: { type: 'webrtc', sdp: offer },
    });
    const sdp = await answered;
    onNoSdp = null;
    opened = true;
    stderr = '';
    // The one line that says who pays: the sign-in kind, the plan and the window. Never a token, never the address.
    console.log(`voice-chatgpt: a talk is open on the ChatGPT subscription (sign-in chatgpt, plan ${String(account.planType ?? '?')}, ${usedBefore ?? '?'}% of the window used), mind ${MIND_MODEL}`);

    return {
      sdp,
      usedPercent: usedBefore,
      attach(c) {
        client = c;
        for (const text of held) c.send(text);
        held = [];
        if (ending !== null) c.end(ending.code, ending.reason);
        clearTimeout(unattached);
        return {
          fromClient(text) {
            if (done) return;
            let msg: Record<string, any>;
            try {
              msg = JSON.parse(text) as Record<string, any>;
            } catch {
              return finish(1003, 'bad message');
            }
            for (const r of msg['toolResponse']?.functionResponses ?? []) {
              const id = calls.get(String(r?.id));
              if (id === undefined) continue; // answered already, or never asked: nothing of Codex's waits for it
              calls.delete(String(r.id));
              const result = r.response?.result;
              const said = typeof result === 'string' ? result : JSON.stringify(result ?? '');
              const image = r.image !== null && typeof r.image === 'object' && typeof r.image.base64 === 'string' ? [{ type: 'inputImage', imageUrl: `data:${String(r.image.mime ?? 'image/png')};base64,${r.image.base64}` }] : [];
              write({ id, result: { contentItems: [{ type: 'inputText', text: said }, ...image], success: !/^failed:/.test(said) } });
            }
            if (typeof msg['tell'] === 'string' && msg['tell'].trim() !== '') {
              if (busy) tells.push(msg['tell']);
              else tellNow(msg['tell']);
            }
          },
          stop() {
            finish(1000, 'closed');
          },
        };
      },
    };
  } catch (e) {
    const known = e instanceof ChatgptVoiceUnavailable;
    const why = redact((e as Error).message);
    finish(1011, 'the talk did not open');
    if (known) throw e;
    if (isLimit({ message: why })) throw new ChatgptVoiceUnavailable('limit', limitMessage(null));
    const gone = /did not answer|ugasio|pokrene/i.test(why);
    // A process that died says why on stderr; a refusal says it in its own answer.
    const tail = gone && stderr.trim() !== '' ? ` (${clip(redact(stderr.trim().split(/\r?\n/).at(-1) ?? ''), 200)})` : '';
    throw new ChatgptVoiceUnavailable(gone ? 'transport' : 'rejected', `ChatGPT glas se nije otvorio: ${clip(why, 300)}${tail}`);
  }
}

/** A talk prepared while the panel opens its microphone: everything up to the offer. One at a time. */
let warm: { readonly key: string; offer(sdp: string): void; drop(): void; readonly talk: Promise<ChatgptTalk> } | null = null;

/**
 * Start preparing a talk before its offer exists. Measured 2026-12-28: Codex needs 1.4-1.9 s before
 * it can take the offer; begun only once the panel had made one, that was a second of the 4.1 s under
 * "Connecting…" (3.1 s with this). Nothing is spent until the offer comes; without one in `waitMs` the
 * process is ended.
 */
export function warmChatgptTalk(key: string, o: Omit<TalkOptions, 'offer'>, waitMs = 20_000): void {
  warm?.drop();
  let offer!: (sdp: string) => void;
  let drop!: () => void;
  const offered = new Promise<string>((resolve, reject) => {
    offer = resolve;
    drop = () => reject(new Error('the panel sent no offer'));
  });
  offered.catch(() => {}); // a talk that failed before the offer never reads it
  const talk = openChatgptTalk({ ...o, offer: offered });
  talk.catch(() => {}); // told to whoever takes it; untaken, there is nobody to tell
  const mine = { key, offer, drop, talk };
  warm = mine;
  setTimeout(() => {
    if (warm !== mine) return;
    warm = null;
    drop();
  }, waitMs).unref();
}

/** The talk prepared under this key, given its offer; a new one when none waits. */
export function takeChatgptTalk(key: string, sdp: string, o: Omit<TalkOptions, 'offer'>): Promise<ChatgptTalk> {
  const w = warm;
  if (w === null || w.key !== key) return openChatgptTalk({ ...o, offer: sdp });
  warm = null;
  w.offer(sdp);
  return w.talk;
}
