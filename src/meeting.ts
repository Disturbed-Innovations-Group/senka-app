/**
 * Meeting recording (owner, 2026-12-03: "snimanje sastanka, pa zapis i sažetak").
 *
 * The browser records two things from one mixed stream (web/meeting.js):
 *   - the whole meeting, in 10 s timeslices of ONE MediaRecorder, appended here
 *     to a single `.webm` -- slices of one recorder concatenate into a playable
 *     file, so no ffmpeg;
 *   - self-contained segments (the recorder restarted every 2 min), each sent
 *     to the SAME transcription dictation uses (voice.ts, the key rule
 *     `mayUseKey('voice')`), small enough for its 2048 output tokens.
 *
 * Bytes reach the disk BEFORE any transcription, and a failed transcription
 * never deletes audio. The summary is not made here: `finish` returns the task
 * text the panel submits to the session's own worker (subscription, no key) --
 * "diktiranje sme da troši API ključ, rad ne sme".
 */

import { appendFile, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

/** ChatGPT Record's limit, which the owner's model follows: 2 h of active recording. */
export const MAX_ACTIVE_SEC = 2 * 60 * 60;
/** A disk guard far above 2 h of opus (~30-60 MB/h measured for webm voice). */
export const MAX_AUDIO_BYTES = 400 * 1024 * 1024;

export type Transcribe = (audio: Buffer, mime: string, signal?: AbortSignal) => Promise<{ readonly text: string }>;

interface Segment {
  readonly atSec: number;
  readonly mime: string;
  text: string | null;
}

interface Meeting {
  readonly id: string;
  readonly sessionId: string;
  readonly dir: string;
  readonly base: string;
  readonly source: string;
  readonly startedAt: Date;
  audioBytes: number;
  done: boolean;
  /** Set by discard: a transcription still in flight must not write the files back. */
  gone: boolean;
  readonly segments: Map<number, Segment>;
  readonly mute: AbortController;
  /** Writes to one meeting run in order: slices arrive faster than a disk can be trusted to. */
  chain: Promise<unknown>;
}

export class MeetingError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
    this.name = 'MeetingError';
  }
}

/** Obvious credentials read aloud, masked before the transcript touches the disk. */
export function maskSecrets(text: string): string {
  return text
    .replace(/\bsk-[A-Za-z0-9_-]{16,}/g, '[hidden]')
    .replace(/\bAIza[0-9A-Za-z_-]{30,}/g, '[hidden]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/gi, 'Bearer [hidden]');
}

const two = (n: number): string => String(n).padStart(2, '0');
const stamp = (sec: number): string => {
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600);
  return h > 0 ? `${two(h)}:${two(Math.floor((s % 3600) / 60))}:${two(s % 60)}` : `${two(Math.floor(s / 60))}:${two(s % 60)}`;
};

export class Meetings {
  private readonly open = new Map<string, Meeting>();
  private readonly transcribe: Transcribe;

  constructor(transcribe: Transcribe) {
    this.transcribe = transcribe;
  }

  /** `dir` is the session's downloads folder (downloads.ts); made here, on the first real byte's way. */
  async start(dir: string, sessionId: string, source: string, now: Date = new Date()): Promise<{ id: string; base: string }> {
    await mkdir(dir, { recursive: true });
    const id = randomUUID();
    const base = `meeting-${two(now.getHours())}${two(now.getMinutes())}${two(now.getSeconds())}-${id}`;
    const m: Meeting = {
      id,
      sessionId,
      dir,
      base,
      source,
      startedAt: now,
      audioBytes: 0,
      done: false,
      gone: false,
      segments: new Map(),
      mute: new AbortController(),
      chain: Promise.resolve(),
    };
    await this.writeTranscript(m);
    this.open.set(m.id, m);
    return { id: m.id, base };
  }

  private get(id: string, sessionId: string): Meeting {
    const m = this.open.get(id);
    // The session must match too: a meeting id is not a key to another session's folder.
    if (m === undefined || m.sessionId !== sessionId) {
      throw new MeetingError(404, 'no such recording here (Senka may have restarted; what reached the disk is kept)');
    }
    return m;
  }

  mute(id: string, sessionId: string): void {
    this.get(id, sessionId).mute.abort();
  }

  private serial<T>(m: Meeting, job: () => Promise<T>): Promise<T> {
    const next = m.chain.then(job, job);
    m.chain = next.catch(() => undefined);
    return next;
  }

  audioFile(m: { dir: string; base: string }): string {
    return join(m.dir, `${m.base}.webm`);
  }

  private segFile(m: Meeting, seq: number): string {
    return join(m.dir, m.base, `seg-${String(seq).padStart(3, '0')}.webm`);
  }

  private transcriptFile(m: Meeting): string {
    return join(m.dir, `${m.base}-transcript.md`);
  }

  /** One timeslice of the whole-meeting recorder, appended in arrival order. */
  async appendAudio(id: string, sessionId: string, bytes: Buffer): Promise<{ bytes: number }> {
    const m = this.get(id, sessionId);
    return this.serial(m, async () => {
      if (m.done) throw new MeetingError(409, 'this recording is already finished');
      if (m.audioBytes + bytes.length > MAX_AUDIO_BYTES) throw new MeetingError(413, 'the recording is larger than Senka keeps for one meeting');
      await appendFile(this.audioFile(m), bytes);
      m.audioBytes += bytes.length;
      return { bytes: m.audioBytes };
    });
  }

  /**
   * One self-contained segment: saved first, then transcribed. Its file is
   * removed only after a transcript was written; a failure keeps it for the
   * retry in `finish`, and the transcript says the gap out loud.
   */
  async addSegment(id: string, sessionId: string, seq: number, atSec: number, mime: string, bytes: Buffer, signal?: AbortSignal): Promise<{ text: string | null }> {
    const m = this.get(id, sessionId);
    if (!Number.isInteger(seq) || seq < 0 || seq > 9999) throw new MeetingError(400, 'bad segment number');
    if (!Number.isFinite(atSec) || atSec < 0 || atSec >= MAX_ACTIVE_SEC) throw new MeetingError(409, 'past the 2 h limit of one recording');
    if (m.done) throw new MeetingError(409, 'this recording is already finished');
    const file = this.segFile(m, seq);
    await mkdir(join(m.dir, m.base), { recursive: true });
    await writeFile(file, bytes);
    const seg: Segment = { atSec, mime, text: null };
    m.segments.set(seq, seg);
    await this.serial(m, () => this.writeTranscript(m));
    return { text: await this.fill(m, seq, seg, bytes, signal) };
  }

  private async fill(m: Meeting, seq: number, seg: Segment, bytes: Buffer, signal?: AbortSignal): Promise<string | null> {
    if (signal?.aborted) return null;
    let text: string;
    try {
      text = maskSecrets((await this.transcribe(bytes, seg.mime, signal)).text);
    } catch (e) {
      console.error(`meeting ${m.base}: segment ${seq} not transcribed, audio kept: ${(e as Error).message}`);
      return null;
    }
    if (signal?.aborted) return null;
    seg.text = text;
    if (m.gone) return text;
    await this.serial(m, () => this.writeTranscript(m));
    await rm(this.segFile(m, seq), { force: true });
    return text;
  }

  /** Rewritten whole (tmp + rename) so segments finishing out of order still read in order. */
  private async writeTranscript(m: Meeting): Promise<void> {
    if (m.gone) return;
    const lines = [
      `# Meeting transcript ${m.startedAt.getFullYear()}-${two(m.startedAt.getMonth() + 1)}-${two(m.startedAt.getDate())} ${two(m.startedAt.getHours())}:${two(m.startedAt.getMinutes())}`,
      '',
      `Sound source: ${m.source}`,
      `Audio: ${m.base}.webm`,
      '',
    ];
    for (const [, s] of [...m.segments.entries()].sort((a, b) => a[0] - b[0])) {
      lines.push(`[${stamp(s.atSec)}] ${s.text === null ? '(not transcribed)' : s.text}`, '');
    }
    const file = this.transcriptFile(m);
    await writeFile(`${file}.tmp`, lines.join('\n'), 'utf8');
    await rename(`${file}.tmp`, file);
  }

  /**
   * Close the recording, retry each untranscribed segment once, and return the
   * task for the session's worker. No model is called here beyond those retries.
   */
  async finish(id: string, sessionId: string, retry = true, signal?: AbortSignal): Promise<{ task: string; transcript: string; audio: string; missing: number }> {
    const m = this.get(id, sessionId);
    signal = signal ? AbortSignal.any([m.mute.signal, signal]) : m.mute.signal;
    await this.serial(m, async () => {
      m.done = true;
    });
    for (const [seq, seg] of m.segments) {
      if (!retry || signal?.aborted) break;
      if (seg.text !== null) continue;
      const bytes = await readFile(this.segFile(m, seq)).catch(() => null);
      if (bytes !== null) await this.fill(m, seq, seg, bytes, signal);
    }
    const missing = [...m.segments.values()].filter((s) => s.text === null).length;
    this.open.delete(m.id);
    const transcript = this.transcriptFile(m);
    const audio = this.audioFile(m);
    return { task: summaryTask(transcript, audio, join(m.dir, `${m.base}-summary.md`), missing), transcript, audio, missing };
  }

  /** The person's "Delete": every file of this recording, and nothing else in the folder. */
  async discard(id: string, sessionId: string): Promise<void> {
    const m = this.get(id, sessionId);
    m.done = true;
    m.gone = true;
    this.open.delete(m.id);
    await m.chain;
    await rm(this.audioFile(m), { force: true });
    await rm(this.transcriptFile(m), { force: true });
    await rm(`${this.transcriptFile(m)}.tmp`, { force: true });
    await rm(join(m.dir, m.base), { recursive: true, force: true });
  }
}

/** The message the panel submits to the worker when the recording ends (no review step: owner, 2026-12-03). */
export function summaryTask(transcript: string, audio: string, summary: string, missing: number): string {
  return [
    `The meeting recording is finished. Transcript: ${transcript} (audio: ${audio}).`,
    missing > 0 ? `${missing} part(s) not transcribed; their audio is kept beside the transcript.` : '',
    'Read the transcript and write the meeting summary: a short overview, the decisions made, action items with the person responsible and the date when one is mentioned, open questions, and a draft of a short message to the team (a draft only, send it to nobody).',
    'Do not invent quotes or names that are not in the transcript. Do not copy passwords, keys or other credentials.',
    `Save the summary as ${summary} and give it in the answer.`,
  ].filter((l) => l !== '').join(' ');
}
