/**
 * The corner voice's transcript, kept beside its session on this computer
 * (owner, 2026-12-23: "zar nismo dogovorili da čuvamo transkript svega što
 * pričamo da stoji u sesiji" -- after a restart she could not repeat the talk).
 *
 * web/voice-flow.js privateTalks holds the talk; web/voice.js writes it here
 * after every line and reads it back when a talk opens. It is never put into
 * the session's records, so no model reads it unless the voice asks for it
 * (recall_private answers on the computer).
 */

import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export interface TalkRow {
  readonly role: 'user' | 'assistant';
  readonly text: string;
  readonly turn: number;
  readonly at: number;
  readonly interrupted: boolean;
}
export interface KeptTalk {
  /** The session's lastClosed when the talk was written: a talk from before the session was closed is not brought back. */
  readonly epoch: string | null;
  readonly rows: readonly TalkRow[];
}

/** shortcut: the oldest lines go once a talk passes this, enough for "what did we say"; a whole-day log would need its own file. */
export const MAX_ROWS = 400;
const MAX_TEXT = 4_000;

export const validTalkId = (id: string): boolean => /^[a-zA-Z0-9_-]{1,80}$/.test(id);
const fileOf = (stateRoot: string, id: string): string => join(stateRoot, 'voice-talks', `${id}.json`);

/** What a body may hold, cleaned; null when it is not a talk at all. */
export function talkFrom(body: unknown): KeptTalk | null {
  const b = body as { epoch?: unknown; rows?: unknown } | null;
  if (b === null || typeof b !== 'object' || !Array.isArray(b.rows)) return null;
  const rows: TalkRow[] = [];
  for (const r of b.rows.slice(-MAX_ROWS) as Record<string, unknown>[]) {
    if (r === null || typeof r !== 'object' || (r['role'] !== 'user' && r['role'] !== 'assistant') || typeof r['text'] !== 'string' || r['text'].trim() === '') continue;
    rows.push({ role: r['role'], text: r['text'].slice(0, MAX_TEXT), turn: Number(r['turn']) || 0, at: Number(r['at']) || 0, interrupted: r['interrupted'] === true });
  }
  return { epoch: typeof b.epoch === 'string' ? b.epoch : null, rows };
}

export async function readTalk(stateRoot: string, id: string): Promise<KeptTalk | null> {
  try {
    return talkFrom(JSON.parse(await readFile(fileOf(stateRoot, id), 'utf8')));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
}

/** An empty talk removes the file: the owner removed the talk, or its session ended. */
export function writeTalk(stateRoot: string, id: string, talk: KeptTalk): Promise<void> {
  // One write at a time per talk: two lines a moment apart must not race over the same temp file.
  const run = (tails.get(id) ?? Promise.resolve()).catch(() => {}).then(() => put(fileOf(stateRoot, id), talk));
  tails.set(id, run);
  void run.finally(() => { if (tails.get(id) === run) tails.delete(id); }).catch(() => {});
  return run;
}
const tails = new Map<string, Promise<void>>();

async function put(file: string, talk: KeptTalk): Promise<void> {
  if (talk.rows.length === 0) {
    await rm(file, { force: true });
    return;
  }
  await mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(talk), 'utf8');
  await rename(tmp, file);
}
