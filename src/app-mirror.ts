/**
 * Senka's conversation, mirrored into the app's Copilot session of the folder it renders
 * into (the app's `sync_copilot_session` MCP tool). The owner asked 2026-11-07 to see, in
 * the Copilot session, everything a Senka session does with the app: his messages to
 * Senka, Senka's answers, and each request it sent with the WHOLE prompt. 2026-11-10: also
 * the folders it made and the finished results -- generations, folders and results, never
 * the library reads. Same day: a session outside the app no longer mirrors Senka's own
 * prose -- the owner wants what he asked and the prompt that went, not how Senka works --
 * and a request goes only once the app accepted it.
 *
 * Pure: the daemon reads the session and calls the tool; this only decides what to send.
 * Every message carries an id derived from what it is, so a resend is a no-op on the app's
 * side and the daemon needs no cursor.
 */
import { createHash } from 'node:crypto';
import type { Record_ } from './state.ts';

/** The app's caps (mcp-copilot-sessions.ts MAX_SYNC_MESSAGES / MAX_SYNC_MESSAGE_CHARS). */
export const MIRROR_MAX_MESSAGES = 200;
export const MIRROR_MAX_CHARS = 20_000;

/** A tool of the app's MCP server that is mirrored, as the model calls it (`mcp__<server>__<name>`, or behind a proxy prefix). */
const mirroredTool = (server: string): RegExp => new RegExp(`(?:^|__)${server.replace(/[^\w-]/g, '')}__(generate_(?:video|image)|create_folder|check_job)$`);

export interface MirrorApp {
  /** The app's MCP server name (config/copilot-bridge.json mcpServer). */
  readonly server: string;
  /** How the app is called in the text the person reads. */
  readonly product: string;
}

export interface MirrorMessage {
  readonly id: string;
  readonly role: 'user' | 'assistant';
  readonly content: string;
  readonly created_at: string;
}

export interface MirrorPlan {
  /** The folder the latest render landed in, as the app answered it; absent when it did not say. */
  readonly folder?: string;
  /** The folder id the latest render was sent to (`project_id`), when it named one. */
  readonly projectId?: string;
  /** The latest render's generator page; absent when the session sent none (a Copilot session's own chat). */
  readonly generator?: 'image' | 'video';
  readonly messages: readonly MirrorMessage[];
}

/** A stable uuid-shaped id for one message: the same record always gives the same id. */
export function mirrorId(sessionId: string, role: string, at: string, content: string): string {
  const h = createHash('sha1').update(`${sessionId}\u0000${role}\u0000${at}\u0000${content}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${((parseInt(h[16] ?? '0', 16) & 3) | 8).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** The request as the person reads it: tool, settings, then the prompt verbatim. */
export function requestText(product: string, tool: string, input: unknown): string {
  const args = typeof input === 'object' && input !== null ? (input as Record<string, unknown>) : {};
  const settings = Object.entries(args)
    .filter(([k]) => k !== 'prompt' && k !== 'session')
    .map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`);
  const prompt = typeof args['prompt'] === 'string' ? args['prompt'] : '';
  return [`Request to ${product}: ${tool}`, ...settings, ...(prompt !== '' ? ['', 'Prompt:', prompt] : [])].join('\n');
}

function jsonOf(detail: string): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(detail);
    return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * The folder out of a tool result's text: `"folder": "..."` (JSON, sometimes wrapped), or the
 * `destination: <event> / <folder>` line a generate answer carries.
 */
export function folderOf(detail: string): string | undefined {
  const m = /"folder"\s*:\s*("(?:[^"\\]|\\.)*")/.exec(detail);
  if (m?.[1] !== undefined) {
    try {
      const v: unknown = JSON.parse(m[1]);
      return typeof v === 'string' && v.trim() !== '' ? v : undefined;
    } catch {
      return undefined;
    }
  }
  // shortcut: an event title holding " / " would cut the folder short; the MCP event's never does.
  const d = /^destination: .+? \/ (.+)$/m.exec(detail)?.[1]?.trim();
  return d !== undefined && d !== '' ? d : undefined;
}

const https = (v: unknown): string | undefined => (typeof v === 'string' && /^https:\/\/\S+$/.test(v) ? v : undefined);

/** The finished file's address in a result: check_job's `result` object, or a generate answer's `URL:` line. */
function resultUrl(detail: string): string | undefined {
  return resultFile(detail)?.url;
}

/** resultUrl, with what the answer says about the file: video or picture, and a poster when it gave one. */
export function resultFile(detail: string): { url: string; kind?: 'image' | 'video'; poster?: string } | undefined {
  const line = /^URL: (https:\/\/\S+)$/m.exec(detail)?.[1];
  if (line !== undefined) return { url: line };
  const j = jsonOf(detail);
  if (j === null || j['status'] !== 'completed') return undefined;
  const r = typeof j['result'] === 'object' && j['result'] !== null ? (j['result'] as Record<string, unknown>) : {};
  const poster = https(r['thumbnailUrl']) ?? https(r['posterUrl']) ?? https(r['thumbnail']);
  for (const k of ['wasabiUrl', 'videoUrl', 'imageUrl', 'url']) {
    const url = https(r[k]);
    if (url === undefined) continue;
    const kind = https(r['videoUrl']) !== undefined ? 'video' : https(r['imageUrl']) !== undefined ? 'image' : undefined;
    return { url, ...(kind !== undefined ? { kind } : {}), ...(poster !== undefined ? { poster } : {}) };
  }
  return undefined;
}

/** The job id a generate answer hands back: `job_id: x` line or a JSON `job_id` / `jobId`. */
export function jobIdOf(detail: string): string | undefined {
  const line = /^job_id: (\S+)$/m.exec(detail)?.[1];
  if (line !== undefined) return line;
  const j = jsonOf(detail);
  const v = j?.['job_id'] ?? j?.['jobId'];
  return typeof v === 'string' && v !== '' ? v : undefined;
}

/** The line a run_in_copilot answer carries the room's finished files on. */
export const ROOM_MEDIA_PREFIX = 'media: ';

/** The files on a run_in_copilot answer's `media: [...]` line, each checked like a gallery entry. */
function roomMedia(detail: string): TurnMedia[] {
  const line = /^media: (\[.*\])$/m.exec(detail)?.[1];
  if (line === undefined) return [];
  let list: unknown;
  try {
    list = JSON.parse(line);
  } catch {
    return [];
  }
  if (!Array.isArray(list)) return [];
  const text = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() !== '' ? v : undefined);
  return list.flatMap((m: unknown): TurnMedia[] => {
    const o = typeof m === 'object' && m !== null ? (m as Record<string, unknown>) : {};
    const url = https(o['url']);
    const kind = o['kind'];
    if (url === undefined || (kind !== 'image' && kind !== 'video')) return [];
    const prompt = text(o['prompt']);
    const model = text(o['model']);
    const poster = https(o['poster']);
    return [{ url, kind, ...(prompt !== undefined ? { prompt: prompt.slice(0, 2001) } : {}), ...(model !== undefined ? { model } : {}), ...(poster !== undefined ? { poster } : {}) }];
  });
}

/** One file the app finished during a turn, as the report's gallery shows it. */
export interface TurnMedia {
  readonly url: string;
  readonly kind: 'image' | 'video';
  /** The prompt of the generate call that made it, when the turn holds it. */
  readonly prompt?: string;
  readonly model?: string;
  readonly poster?: string;
}

/** Most files one report draws; a turn that made more shows the newest. */
export const TURN_MEDIA_MAX = 60;

/**
 * The files the app finished in this turn (records at or after `since`): every finished
 * generate (`URL:` answer) and every completed job, once per address, with the prompt and
 * model of the call that made it. The report draws them as a gallery (owner 2026-11-12:
 * see the results in Senka's report, not on the site).
 */
export function turnMedia(records: readonly Record_[], server: string, since: string): TurnMedia[] {
  // A worker can generate media without a Copilot bridge. In that case only
  // accept generator results and job checks paired with their generator.
  const tool = server ? mirroredTool(server) : /(?:^|__)(generate_(?:video|image)|check_job)$/;
  const door = new RegExp(`(?:^|__)${server.replace(/[^\w-]/g, '')}__run_in_copilot$`);
  type Call = { name: string; input: Record<string, unknown>; source: string; index: number };
  const calls = new Map<string, Call>();
  const jobs = new Map<string, Call>();
  const out = new Map<string, TurnMedia>();
  let previous: Call | null = null;
  records.forEach((r, index) => {
    if (r.t === 'tool') {
      const name = tool.exec(r.name)?.[1] ?? (server && door.test(r.name) ? 'run_in_copilot' : undefined);
      const input = typeof r.input === 'object' && r.input !== null ? (r.input as Record<string, unknown>) : {};
      const source = r.name.split('__').at(-2) ?? '';
      previous = name === undefined ? null : { name, input, source, index };
      if (previous && r.callId !== undefined) calls.set(r.callId, previous);
      return;
    }
    if (r.t !== 'result' || !r.ok) return;
    const prev = previous as Call | null;
    const call = r.callId !== undefined ? calls.get(r.callId) : prev !== null && index === prev.index + 1 ? prev : undefined;
    if (call === undefined) return;
    if (call.name === 'run_in_copilot') {
      // The room's own gallery, handed back on the answer of this same dispatch (daemon.ts dispatchToCopilotNow).
      if (r.at >= since) for (const m of roomMedia(r.detail)) { out.delete(m.url); out.set(m.url, m); }
      return;
    }
    const job = jobIdOf(r.detail);
    const jobKey = (id: string) => `${call.source}:${id}`;
    if (call.name.startsWith('generate_') && job !== undefined) jobs.set(jobKey(job), call);
    if (r.at < since) return;
    const file = resultFile(r.detail);
    if (file === undefined) return;
    const asked = typeof call.input['job_id'] === 'string' ? call.input['job_id'] : undefined;
    const made = call.name.startsWith('generate_') ? call : asked !== undefined ? jobs.get(jobKey(asked)) : undefined;
    if (!server && made === undefined) return;
    const kind = made?.name === 'generate_video' ? 'video' : made?.name === 'generate_image' ? 'image' : file.kind ?? (/\.(mp4|mov|webm|m4v)(\?|$)/i.test(file.url) ? 'video' : 'image');
    const prompt = typeof made?.input['prompt'] === 'string' && made.input['prompt'].trim() !== '' ? made.input['prompt'] : undefined;
    const model = typeof made?.input['model'] === 'string' && made.input['model'] !== '' ? made.input['model'] : undefined;
    out.delete(file.url);
    out.set(file.url, { url: file.url, kind, ...(prompt !== undefined ? { prompt: prompt.length <= 2000 ? prompt : `${prompt.slice(0, 2000)}…` } : {}), ...(model !== undefined ? { model } : {}), ...(file.poster !== undefined ? { poster: file.poster } : {}) });
  });
  return [...out.values()].slice(-TURN_MEDIA_MAX);
}

function capped(text: string): string {
  // shortcut: a message over the app's cap is cut with a note rather than refused whole;
  // prompts are a few thousand characters, so only a huge pasted log ever reaches this.
  return text.length <= MIRROR_MAX_CHARS ? text : `${text.slice(0, MIRROR_MAX_CHARS - 80)}\n\n[… shortened from ${text.length} characters]`;
}

/**
 * What to mirror for this session, or null when there is nothing to send. A session outside
 * the app (`copilot` false) mirrors only once the app accepted a render request -- there is
 * no folder session to write into before -- and then the person's messages and the app
 * work, without Senka's prose. A Copilot session (`copilot` true) already lives
 * in its folder's session: what the person typed in the app is there, so only what was
 * typed in Senka, Senka's answers to it, and the app requests of every turn go. The latest
 * render decides the folder and the generator page; the newest MIRROR_MAX_MESSAGES go.
 */
export function planAppMirror(records: readonly Record_[], sessionId: string, app: MirrorApp, copilot = false): MirrorPlan | null {
  const tool = mirroredTool(app.server);
  const messages: MirrorMessage[] = [];
  const ids = new Set<string>();
  // `kind` and `key` make the id: a message by its time, a folder by its id, a result by its address.
  const push = (role: 'user' | 'assistant', kind: string, key: string, at: string, content: string): void => {
    const id = mirrorId(sessionId, kind, key, content);
    if (ids.has(id)) return;
    ids.add(id);
    messages.push({ id, role, content: capped(content), created_at: at });
  };
  let latest: { generator: 'image' | 'video'; folder?: string; projectId?: string } | null = null;
  // The mirrored tool calls still waiting for their answer: by call id, else the record right before.
  type Call = { name: string; index: number; at: string; input: unknown; callId?: string };
  const calls = new Map<string, Call>();
  let previous: Call | null = null;
  let typedInApp = false;
  records.forEach((r, index) => {
    if (r.t === 'user' || r.t === 'assistant') {
      if (r.t === 'user') typedInApp = copilot && r.shown !== undefined;
      if (typedInApp || r.text.trim() === '' || (r.t === 'assistant' && !copilot)) return;
      // Same id as before 2026-11-10 (role, time, text), so nothing already sent is sent twice.
      push(r.t, r.t, r.at, r.at, r.text);
      return;
    }
    if (r.t === 'tool') {
      const g = tool.exec(r.name);
      previous = null;
      if (g?.[1] === undefined) return;
      const name = g[1];
      previous = { name, index, at: r.at, input: r.input, ...(r.callId !== undefined ? { callId: r.callId } : {}) };
      if (r.callId !== undefined) calls.set(r.callId, previous);
      return;
    }
    if (r.t !== 'result' || !r.ok) return;
    const prev = previous as Call | null;
    const call = r.callId !== undefined ? calls.get(r.callId) : prev !== null && prev.callId === undefined && index === prev.index + 1 ? prev : undefined;
    if (call === undefined) return;
    if (r.callId !== undefined) calls.delete(r.callId);
    if (call.name.startsWith('generate_')) {
      // Keyed and timed by the call, as before 2026-11-10, so a request already mirrored is not sent twice.
      push('assistant', 'request', call.at, call.at, requestText(app.product, call.name, call.input));
      const input = typeof call.input === 'object' && call.input !== null ? (call.input as Record<string, unknown>) : {};
      latest = {
        generator: call.name === 'generate_video' ? 'video' : 'image',
        ...(typeof input['folder'] === 'string' && input['folder'].trim() !== '' ? { folder: input['folder'] } : {}),
        ...(typeof input['project_id'] === 'string' && input['project_id'].trim() !== '' ? { projectId: input['project_id'].trim() } : {}),
      };
      const f = folderOf(r.detail);
      if (f !== undefined) latest.folder = f;
    }
    if (call.name === 'create_folder') {
      const j = jsonOf(r.detail);
      const folder = typeof j?.['folder'] === 'string' ? j['folder'] : '';
      if (folder === '') return;
      const place = typeof j?.['event'] === 'string' && j['event'] !== '' ? `${j['event']} / ${folder}` : folder;
      push('assistant', 'folder', typeof j?.['folder_id'] === 'string' ? j['folder_id'] : place, r.at, `Folder created in ${app.product}: ${place}`);
      return;
    }
    const url = resultUrl(r.detail);
    if (url === undefined) return;
    // One line per finished file, however often its job was polled.
    push('assistant', 'result', url, r.at, `Result from ${app.product}:\n${url}`);
  });
  const found = latest as { generator: 'image' | 'video'; folder?: string; projectId?: string } | null;
  if (found === null && !copilot) return null;
  if (messages.length === 0) return null;
  return {
    ...(found?.folder !== undefined ? { folder: found.folder } : {}),
    ...(found?.projectId !== undefined ? { projectId: found.projectId } : {}),
    ...(found !== null ? { generator: found.generator } : {}),
    messages: messages.slice(-MIRROR_MAX_MESSAGES),
  };
}
