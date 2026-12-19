/**
 * Live voice: a real-time conversation layer over Senka (owner, 2026-10-13:
 * "mnogo je sporo... nema odziva u realnom vremenu").
 *
 * The old voice loop chained four waits per exchange -- the person's pause
 * (1.2 s of silence), a transcription call (~2.8 s measured), the whole worker
 * turn, then a full speech synthesis before the first sound (5.07 s measured
 * for a 400-character answer, nothing streamed). Gemini Live answers in audio
 * over one WebSocket: first sound 0.94 s after a turn, measured 2026-10-13 on
 * `gemini-3.8-live` with this key, in Serbian, in the Latin script, and it
 * called the `send_to_senka` tool unprompted when asked for code work.
 *
 * So Live is the voice, and Senka's worker stays the hands: small talk and
 * questions about the conversation are answered at once; anything that needs
 * the repository is handed to the worker through the SAME composer a human
 * types into (web/voice-live.js), and the worker's answer is fed back to Live
 * to say in a sentence or two.
 *
 * The Gemini key never reaches the browser. The daemon mints a single-use
 * ephemeral token (v1alpha auth_tokens, the only kind Live accepts from a
 * client) and hands the browser that, plus the session setup built here.
 */

import { lookupKey, mayUseKey, redact } from './providers.ts';
import type { Record_ } from './state.ts';
import { SCREEN_RULES, SCREEN_TOOLS } from './voice-screen.ts';

/** Measured live 2026-10-13: listed by this key's models.list with bidiGenerateContent. */
export const LIVE_MODEL = 'models/gemini-3.8-live';

/** The client endpoint for an ephemeral token ("Constrained" is the token-auth variant). */
export const LIVE_WS_URL =
  'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1alpha.GenerativeService.BidiGenerateContentConstrained';

const GEMINI_KEY_NAMES = ['GOOGLE_AI_API_KEY', 'GEMINI_API_KEY'] as const;

/** The Gemini key, under the same rule voice.ts and tts.ts follow, or null. */
export function liveKey(): string | null {
  if (!mayUseKey('voice')) return null;
  for (const n of GEMINI_KEY_NAMES) {
    const v = lookupKey(n);
    if (v !== null) return v;
  }
  return null;
}

/** How many earlier exchanges the voice is told about, and how much of each. */
const CONTEXT_TURNS = 6;
const CONTEXT_CHARS = 500;

/**
 * The last few exchanges of the open session, as plain lines for the system
 * instruction -- enough that "what did you just do?" has an answer without
 * handing the worker a question it already answered.
 */
export function recentContext(records: readonly Record_[], turns = CONTEXT_TURNS): string {
  const lines: string[] = [];
  for (const r of records) {
    if (r.t === 'user' && r.text.trim() !== '') lines.push(`Owner: ${clip(r.text)}`);
    else if (r.t === 'outcome' && r.report.trim() !== '') lines.push(`Senka (${r.status}): ${clip(r.report)}`);
  }
  return lines.slice(-turns * 2).join('\n');
}

function clip(text: string): string {
  const one = text.replace(/\s+/g, ' ').trim();
  return one.length <= CONTEXT_CHARS ? one : `${one.slice(0, CONTEXT_CHARS)}…`;
}

/**
 * The session the panel has open, told to the voice so "this one", "current"
 * and the [SENKA] reports it receives have a name.
 */
export interface CurrentSession {
  readonly id: string;
  readonly title: string;
  readonly workDir: string;
  /** The session's one-line task, when a rename recorded one. */
  readonly task?: string;
}

/**
 * The names the voice's own tool list shares with Senka's MCP server
 * (mcp-server.ts TOOLS): the voice's eyes, and the hands planAction
 * (web/voice-flow.js) reaches for. Pinned by live-voice.test.ts against that
 * list, so the voice can never call a tool the daemon does not serve.
 */
export const VOICE_MCP_TOOLS = ['senka_list_sessions', 'senka_status', 'senka_send', 'senka_start', 'senka_stop'] as const;

/** The instruction the voice runs under. Exported for the test that pins its rules. */
export function systemText(context: string, current: CurrentSession | null = null): string {
  const title = current === null ? '' : current.title.replace(/\s+/g, ' ').trim();
  return [
    'You are Senka, the owner\'s voice assistant, speaking with the owner in real time.',
    'Speak the language the owner speaks. It is usually Serbian: then answer in Serbian, and anything written must use the Latin script, never Cyrillic.',
    'Senka is a woman: where the language marks it, speak of yourself in the feminine ("pronašla sam", "nisam uspela"), never the masculine.',
    'Keep every answer short and spoken: one to three sentences, no lists, no markdown, no reading out code, ids or file paths.',
    'You do NOT have the repository, files, terminal or tools of the worker. Never pretend to have done work.',
    ...(process.platform === 'win32' ? SCREEN_RULES : []),
    // What Senka is (owner, 2026-10-22: "orkestrator iznad svih sesija"): the
    // words the voice needs to understand what its tools show it, no more.
    // The tools themselves are Senka's own MCP server (mcp-server.ts), reached
    // from the panel: the voice carries no orchestration of its own.
    'What Senka is: a local orchestrator that runs WORK SESSIONS. Each session is one conversation with a worker (a coding model that has the repository, files and terminal) in one folder. A session has a title, a state -- running, idle, done, needs-input (it asked the owner something), needs-approval (it waits for the owner to approve something in the panel), failed -- and a last report, the worker\'s finished answer.',
    'Your eyes: senka_list_sessions lists the sessions (title, state, folder, id); senka_status reads one session -- its state, its last report, the question it asked or the approval it waits for, and its last steps while it runs. Call them before you say anything about what runs or waits; never guess a state. Approvals are given only by the owner in the panel: say so, you cannot give them.',
    'Your hands: propose_task puts a task in front of the owner for ONE session -- "current" (the conversation open on screen, the default), a session id from the list, or "new" for a new session; propose_stop proposes stopping a running session; send_to_senka carries out the latest proposal once the owner has said to go. Name sessions by their TITLE when you speak, never by id; when more than one could be meant, ask which; say the title back before you propose anything for it.',
    // Chain of command (owner, 2026-10-14): talking about a problem is not an
    // order. "Imam čašu" must lead to questions, not to a task for the worker.
    'Talking about a problem is NOT an order to do it. First understand it: ask short questions until you know what is wrong and what the owner wants instead. Do not send anything while you are still discussing.',
    'When you understand, say the task back in one or two sentences -- and which session it goes to -- and ask whether you understood it right, then call propose_task with the task written completely. Proposing sends nothing.',
    'Only after the owner clearly says to go -- "pošalji", "šalji", "kreni", "uradi", "izvrši", "send it", "go ahead", "do it" -- call send_to_senka (no arguments: it carries out the latest proposal), then say briefly that the work has started. A plain "da" or "tako je" confirms your understanding; it is not the order to send.',
    'A stop is the same: propose_stop, ask "Da je zaustavim?", and only "zaustavi", "ugasi", "prekini" or "uradi" lets send_to_senka stop it.',
    'If the owner changes the task, call propose_task again with the new version. send_to_senka refuses until the owner has said to go after the latest proposal; when it refuses, ask the owner and wait.',
    'A message that is exactly [WAKE] means the owner just called you by name to start talking. Answer with one or two words in the owner\'s language, such as "Reci?" or "Da, slušam.", and then listen.',
    'Messages that start with [SENKA] are a worker\'s finished report -- of the open conversation, or of another session named in the message. Say what came of it in one or two plain sentences, and mention anything that needs the owner\'s decision.',
    current === null
      ? ''
      : `The conversation open on screen is the session "${title}" (id ${current.id}), in the folder ${current.workDir}.${current.task !== undefined && current.task.trim() !== '' ? ` It is about: ${current.task.trim()}` : ''}`,
    context === '' ? '' : `Recent conversation in this session, oldest first:\n${context}`,
  ].filter((l) => l !== '').join('\n\n');
}

/**
 * The tools the voice can call; web/voice-live.js forwards them to voice.js.
 * The two senka_* ones are answered by Senka's MCP server through /mcp; the
 * proposals and send_to_senka are the chain of command in voice.js.
 */
export const LIVE_TOOLS = [
  {
    functionDeclarations: [
      {
        name: 'senka_list_sessions',
        description:
          'List Senka\'s sessions, newest first: title, state (running, idle, done, needs-input, needs-approval, failed), folder, id. Call it before speaking about what runs or waits.',
        parameters: {
          type: 'OBJECT',
          properties: { limit: { type: 'INTEGER', description: 'How many, newest first. Default 12.' } },
        },
      },
      {
        name: 'senka_status',
        description:
          'One session\'s state, its last report (or the question it asked, or the approval it waits for) and, while it runs, its last steps. Without a session: the conversation open on screen.',
        parameters: {
          type: 'OBJECT',
          properties: { session: { type: 'STRING', description: 'A session id from senka_list_sessions. Omit for the open conversation.' } },
        },
      },
      {
        name: 'propose_task',
        description:
          'Put a task in front of the owner for approval, after you said it back and asked whether you understood. Sends NOTHING. Call again to replace it when the owner corrects you.',
        parameters: {
          type: 'OBJECT',
          properties: {
            task: { type: 'STRING', description: 'The task, complete, as the worker should receive it.' },
            session: {
              type: 'STRING',
              description: '"current" (the conversation open on screen, the default), a session id from senka_list_sessions, or "new" for a new session.',
            },
            repo: {
              type: 'STRING',
              description: 'For "new" only: the folder the session works in, as listed for another session. Default: Senka\'s own folder.',
            },
          },
          required: ['task'],
        },
      },
      {
        name: 'propose_stop',
        description:
          'Propose stopping a running session. Stops NOTHING: the owner must say to go ("zaustavi", "uradi") before send_to_senka carries it out.',
        parameters: {
          type: 'OBJECT',
          properties: { session: { type: 'STRING', description: 'The session id from senka_list_sessions.' } },
          required: ['session'],
        },
      },
      {
        name: 'send_to_senka',
        description:
          'Carry out the latest proposal: send the proposed task to its session, or stop the proposed session. Only after the owner said to go ("pošalji", "kreni", "uradi", "zaustavi", "send it"). Refused otherwise.',
        parameters: { type: 'OBJECT', properties: {} },
      },
    ],
  },
] as const;

/** The `setup` message the browser sends first on the Live socket. */
export function buildLiveSetup(context: string, current: CurrentSession | null = null): Record<string, unknown> {
  return {
    model: LIVE_MODEL,
    generationConfig: { responseModalities: ['AUDIO'] },
    inputAudioTranscription: {},
    outputAudioTranscription: {},
    systemInstruction: { parts: [{ text: systemText(context, current) }] },
    tools: process.platform === 'win32' ? [...LIVE_TOOLS, SCREEN_TOOLS] : LIVE_TOOLS,
    // A long talk outgrows the window; the server drops the oldest turns
    // instead of ending the session.
    // Every turn is billed for the whole window again, so it is kept short (google-budget.ts).
    contextWindowCompression: { triggerTokens: '8000', slidingWindow: { targetTokens: '4000' } },
  };
}

export class LiveUnavailable extends Error {
  // A plain field, not a constructor parameter property: the daemon runs under
  // --experimental-strip-types, which refuses parameter properties and would
  // take the whole daemon down at import (caught by the live probe 2026-10-13).
  readonly reason: 'no-key' | 'rejected' | 'transport';

  constructor(reason: 'no-key' | 'rejected' | 'transport', message: string) {
    super(message);
    this.reason = reason;
    this.name = 'LiveUnavailable';
  }
}

/**
 * Mint one ephemeral token: one use, a minute to open the session, half an
 * hour of talk. Never logged, returned only to the owner's own browser.
 */
export async function mintLiveToken(
  key: string,
  now: number = Date.now(),
  fetchImpl: typeof fetch = fetch,
): Promise<{ token: string; expiresAt: string }> {
  const expireTime = new Date(now + 30 * 60_000).toISOString();
  let res: Response;
  try {
    res = await fetchImpl(`https://generativelanguage.googleapis.com/v1alpha/auth_tokens?key=${encodeURIComponent(key)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ uses: 1, expireTime, newSessionExpireTime: new Date(now + 60_000).toISOString() }),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (e) {
    throw new LiveUnavailable('transport', redact(`could not reach Gemini: ${(e as Error).message}`));
  }
  const body = (await res.json().catch(() => ({}))) as { name?: unknown; error?: { message?: unknown } };
  if (!res.ok || typeof body.name !== 'string' || body.name === '') {
    const why = typeof body.error?.message === 'string' ? body.error.message : `HTTP ${res.status}`;
    throw new LiveUnavailable('rejected', redact(`Gemini refused a live token: ${why}`));
  }
  return { token: body.name, expiresAt: expireTime };
}
