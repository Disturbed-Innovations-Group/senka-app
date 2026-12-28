/**
 * The Director's blocking jobs: Stvorio's page queues one, this worker claims
 * it through the Copilot bridge function, does it on this computer and hands
 * the result back. Three kinds: `plan` (the shot list: from the story,
 * from the talk about it, or only lengths and camera words), `write` (the film
 * description, whole or shot by shot) and `render` (the video, in
 * parts, uploaded to the job's own folder).
 *
 * Its own queue and loop beside the Copilot's: a render of minutes must not
 * keep a chat message waiting. One job at a time. While one runs Stvorio hears
 * from us every 15 s; "ignored" in reply means the person cancelled it, and the
 * work stops there.
 */

import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readCard } from './blocking-craft.ts';
import { PART_SECONDS, type BlockingFilm } from './blocking-film.ts';
import { renderFilm, type RenderOptions } from './blocking-render.ts';
import { directTimeline, planTimeline, writeFilm, writeShot, type Timeline } from './blocking-write.ts';
import { readLimitedBody, reviewUrl } from './copilot-bridge.ts';
import { sniffImageMime } from './images.ts';
import { isPrivateHost } from './net-private.ts';
import type { Attachment, Provider } from './providers.ts';

const POLL_MS = 3_000;
const BACKOFF_MS = 15_000;
/** A Stvorio that does not have the queue yet is asked again this rarely. */
const NO_QUEUE_MS = 10 * 60_000;
const ALIVE_MS = 15_000;
/** Pictures that go with one request. */
const MAX_PICTURES = 12;

export interface BlockingJob {
  readonly id: string;
  readonly kind: string;
  readonly request: Readonly<Record<string, unknown>>;
}

export interface BlockingDeps {
  post(body: Record<string, unknown>): Promise<Record<string, unknown>>;
  /** The model that writes, pinned; null when none is available now. */
  writer(): Provider | null;
  /** Where the blocking player page is served. */
  readonly playerUrl: string;
  /** PUT the file to the presigned address; rejects when it was not taken. */
  put(url: string, file: string, signal: AbortSignal): Promise<void>;
  /** A picture; rejects when it cannot be had, and the work goes on without it and says so. */
  picture(url: string): Promise<Attachment>;
  track<T>(work: () => Promise<T>): Promise<T>;
  log(line: string): void;
  readonly blockedPorts?: () => readonly number[];
  /** Tests only. */
  readonly render?: (film: BlockingFilm, o: RenderOptions) => Promise<{ readonly parts: readonly { readonly file: string; readonly seconds: number }[] }>;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const text = (v: unknown): string => (typeof v === 'string' ? v : '');
const why = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** PUT a finished part to its presigned address. Both headers are part of the signature: without either the storage answers 403. */
export async function putVideo(url: string, file: string, signal: AbortSignal): Promise<void> {
  const body = new Uint8Array(await readFile(file));
  const res = await fetch(url, { method: 'PUT', headers: { 'content-type': 'video/mp4', 'x-amz-acl': 'public-read' }, body, signal: AbortSignal.any([signal, AbortSignal.timeout(5 * 60_000)]) });
  if (res.ok) return;
  // S3 says why in <Code>; only that word is kept, the rest of the answer names keys and addresses.
  const code = /<Code>(\w{1,60})<\/Code>/.exec(await res.text().catch(() => ''))?.[1];
  throw new Error(`the video was not taken by the storage (HTTP ${res.status}${code !== undefined ? ` ${code}` : ''})`);
}

const MAX_PICTURE_BYTES = 5_000_000;

/** A picture from the web; rejects with the reason when it cannot be had. */
export async function fetchPicture(url: string): Promise<Attachment> {
  const u = new URL(reviewUrl(url));
  if (u.protocol !== 'https:' || isPrivateHost(u.hostname)) throw new Error('not a public https address');
  const res = await fetch(u, { redirect: 'error', signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const bytes = await readLimitedBody(res.body, MAX_PICTURE_BYTES);
  const mime = sniffImageMime(bytes);
  if (bytes.length > MAX_PICTURE_BYTES || mime === null) throw new Error('not a picture under 5 MB');
  return { mime, base64: bytes.toString('base64') };
}

/**
 * The page names shots by long ids; the model, and an error the person reads,
 * get them as 1, 2, 3 in timeline order.
 */
function numbered(ids: readonly unknown[]): { readonly to: (id: unknown) => number; readonly back: (n: string | number) => string } {
  const list = ids.map(String);
  return {
    to: (id) => {
      const k = list.indexOf(String(id));
      if (k < 0) throw new Error(`the request names a shot (${String(id)}) that its timeline does not have`);
      return k + 1;
    },
    back: (n) => list[Number(n) - 1] ?? String(n),
  };
}

const renamed = (film: BlockingFilm, id: (x: string | number) => string | number): BlockingFilm => ({ ...film, shots: film.shots.map((s) => ({ ...s, id: id(s.id) })) });

/** The person's own pictures as they came over the wire, each with what they wrote under it. */
function notedPictures(v: unknown): { readonly name: string; readonly says: string; readonly url: string }[] {
  return (Array.isArray(v) ? v.filter(isObj) : []).map((p, k) => ({ name: `picture ${k + 1}`, says: text(p['note']).trim() || 'No words from the person.', url: text(p['url']) }));
}

/** A film as it came over the wire; its content is checked where it is used (filmProblems). */
function filmIn(v: unknown): BlockingFilm | null {
  return isObj(v) && Array.isArray(v['shots']) && v['shots'].every(isObj) ? (v as unknown as BlockingFilm) : null;
}

export class BlockingWorker {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped = true;
  private running: AbortController | null = null;
  private claiming = false;
  private lastSaid = '';
  private readonly deps: BlockingDeps;

  constructor(deps: BlockingDeps) {
    this.deps = deps;
  }

  /** Nothing claimed and nothing being claimed. */
  get idle(): boolean {
    return this.running === null && !this.claiming;
  }

  start(): void {
    this.stopped = false;
    this.schedule(0);
  }

  /** No new job; the one running goes on. */
  stopClaiming(): void {
    this.stopped = true;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }

  /** No new job, and the one running ends now -- reported as failed, so the page does not wait for it. */
  stop(): void {
    this.stopClaiming();
    this.running?.abort(new Error('Senka was restarted while working on this. Start it again.'));
  }

  private schedule(ms: number): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => void this.round().then((next) => this.schedule(next)), ms);
  }

  /** One look at the queue. Never throws; returns the wait before the next. */
  async round(): Promise<number> {
    this.claiming = true;
    try {
      const job = (await this.deps.post({ action: 'blocking_claim' }))['job'];
      this.say('');
      if (!isObj(job) || typeof job['id'] !== 'string') return POLL_MS;
      const one: BlockingJob = { id: job['id'], kind: text(job['kind']), request: isObj(job['request']) ? job['request'] : {} };
      await this.deps.track(() => this.run(one));
      return 0;
    } catch (e) {
      const status = (e as { status?: unknown }).status;
      // A bridge from before this queue answers 400 to an action it does not know.
      const noQueue = status === 400;
      this.say(noQueue ? 'blocking: the app does not have the Director queue yet' : `blocking: ${why(e)}`);
      return noQueue ? NO_QUEUE_MS : BACKOFF_MS;
    } finally {
      this.claiming = false;
    }
  }

  /** Each distinct trouble once, not every round. */
  private say(line: string): void {
    if (line !== '' && line !== this.lastSaid) this.deps.log(line);
    this.lastSaid = line;
  }

  private async run(job: BlockingJob): Promise<void> {
    const ctl = new AbortController();
    this.running = ctl;
    let progress = job.kind === 'render' ? 'Starting the render' : 'Senka is writing';
    let told = '';
    let cancelled = false;
    const alive = async (): Promise<void> => {
      try {
        const r = await this.deps.post({ action: 'blocking_progress', jobId: job.id, ...(progress !== told ? { progress } : {}) });
        told = progress;
        if (r['ignored'] === true && !ctl.signal.aborted) {
          cancelled = true;
          ctl.abort(new Error('cancelled in the app'));
        }
      } catch (e) {
        this.say(`blocking: progress of ${job.id} not told (${why(e)})`); // the next beat tries again
      }
    };
    await alive();
    // Often enough to see a cancel soon; a render's count moves every beat anyway.
    const beat = setInterval(() => void alive(), job.kind === 'render' ? ALIVE_MS / 3 : ALIVE_MS);
    const t0 = Date.now();
    try {
      ctl.signal.throwIfAborted();
      const result = await this.work(job, ctl.signal, (p) => (progress = p));
      ctl.signal.throwIfAborted();
      const r = await this.deliver({ action: 'blocking_complete', jobId: job.id, result });
      this.deps.log(`blocking: ${job.kind} ${job.id} ${r['ignored'] === true ? 'finished after it was cancelled' : 'done'} in ${Math.round((Date.now() - t0) / 1000)} s`);
    } catch (e) {
      const reason = ctl.signal.aborted ? why(ctl.signal.reason) : why(e);
      this.deps.log(`blocking: ${job.kind} ${job.id} ${cancelled ? 'cancelled' : `failed: ${reason}`}`);
      if (!cancelled) await this.deliver({ action: 'blocking_fail', jobId: job.id, error: reason }).catch((err: unknown) => this.deps.log(`blocking: the failure of ${job.id} was not delivered (${why(err)}); the app ends it after ten silent minutes`));
    } finally {
      clearInterval(beat);
      this.running = null;
    }
  }

  /** The last word on a job is worth three tries: minutes of work hang on one request. */
  private async deliver(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    for (let k = 1; ; k++) {
      try {
        return await this.deps.post(body);
      } catch (e) {
        const status = (e as { status?: unknown }).status;
        if (k === 3 || (typeof status === 'number' && status < 500)) throw e;
        await new Promise((r) => setTimeout(r, k * 1_000));
      }
    }
  }

  private async work(job: BlockingJob, signal: AbortSignal, say: (progress: string) => void): Promise<Record<string, unknown>> {
    if (job.kind === 'render') return this.renderJob(job, signal, say);
    const writer = this.deps.writer();
    if (writer === null) throw new Error('No model can write right now. Try again in a few minutes.');
    if (job.kind === 'plan') return this.planJob(job.request, writer, signal);
    if (job.kind === 'write') return this.writeJob(job.request, writer, signal, say);
    throw new Error(`this Senka does not know the job "${job.kind}"; update Senka`);
  }

  /** The pictures that could be had, and by name the ones that could not: the page tells the person. */
  private async open<T extends { readonly name: string; readonly url: string }>(wanted: readonly T[]): Promise<{ readonly pictures: (T & { readonly image: Attachment })[]; readonly missed: string[] }> {
    const pictures: (T & { readonly image: Attachment })[] = [];
    const missed: string[] = [];
    for (const w of wanted) {
      if (w.url === '') continue;
      try {
        if (pictures.length >= MAX_PICTURES) throw new Error(`only ${MAX_PICTURES} pictures go with one request`);
        pictures.push({ ...w, image: await this.deps.picture(w.url) });
      } catch (e) {
        missed.push(w.name);
        this.deps.log(`blocking: ${w.name} was not opened (${why(e)})`);
      }
    }
    return { pictures, missed };
  }

  /** The story as shots, or the next answer of the Director's Copilot. */
  private async directJob(task: 'brief' | 'chat', req: Readonly<Record<string, unknown>>, writer: Provider, signal: AbortSignal): Promise<Record<string, unknown>> {
    const shots = Array.isArray(req['shots']) ? req['shots'].filter(isObj) : [];
    const ids = numbered(shots.map((s) => s['id']));
    const chat = (Array.isArray(req['chat']) ? req['chat'].filter(isObj) : []).map((m) => ({ role: m['role'] === 'assistant' ? ('assistant' as const) : ('user' as const), text: text(m['text']) }));
    const story = text(req['story']);
    if (task === 'chat' && chat.at(-1)?.role !== 'user') throw new Error('There is no message to answer.');
    const { pictures, missed } = await this.open(notedPictures(req['pictures']));
    if (task === 'brief' && story.trim() === '' && pictures.length === 0) throw new Error(missed.length > 0 ? `There is no story, and Senka could not open ${missed.join(', ')}.` : 'Say what happens first.');
    const made = await directTimeline(
      writer,
      { task, story, about: text(req['about']), look: text(req['look']), chat, shots: shots.map((s) => ({ id: ids.to(s['id']), seconds: Number(s['seconds']), text: text(s['text']), camera: text(s['camera']), card: readCard(s['card']).card })) },
      pictures,
      signal,
    );
    return { ...made, shots: made.shots?.map((s) => ({ ...s, id: s.id === null ? null : ids.back(s.id) })) ?? null, missed };
  }

  private async planJob(req: Readonly<Record<string, unknown>>, writer: Provider, signal: AbortSignal): Promise<Record<string, unknown>> {
    const task = req['task'];
    if (task === 'brief' || task === 'chat') return this.directJob(task, req, writer, signal);
    const shots = Array.isArray(req['shots']) ? req['shots'].filter(isObj) : [];
    if (shots.length === 0) throw new Error('The timeline has no shots.');
    const ids = numbered(shots.map((s) => s['id']));
    const { pictures, missed } = await this.open(shots.map((s) => ({ shot: ids.to(s['id']), name: `the picture of shot ${ids.to(s['id'])}`, url: text(s['imageUrl']) })));
    const blind = shots.findIndex((s) => text(s['text']).trim() === '' && !pictures.some((p) => p.shot === ids.to(s['id'])));
    if (blind >= 0) throw new Error(`Shot ${blind + 1} has no words and no picture Senka could open. Say what happens in it.`);
    const made = await planTimeline(writer, text(req['about']), shots.map((s) => ({ id: ids.to(s['id']), text: text(s['text']), camera: text(s['camera']), card: readCard(s['card']).card })), pictures, signal);
    return { shots: made.shots.map((s) => ({ ...s, id: ids.back(s.id) })), attempts: made.attempts, missed };
  }

  private async writeJob(req: Readonly<Record<string, unknown>>, writer: Provider, signal: AbortSignal, say: (progress: string) => void): Promise<Record<string, unknown>> {
    const t = req['timeline'];
    const all = isObj(t) && Array.isArray(t['shots']) ? t['shots'].filter(isObj) : [];
    if (!isObj(t) || all.length === 0) throw new Error('The timeline has no shots.');
    const ids = numbered(all.map((s) => s['id']));
    const timeline = { ...t, shots: all.map((s) => ({ ...s, id: ids.to(s['id']) })) } as unknown as Timeline; // writeFilm refuses what is not a timeline
    const asked = Array.isArray(req['shotIds']) ? req['shotIds'].map(ids.to) : [];
    if (asked.length === 0) throw new Error('No shot was asked for.');
    const have = filmIn(req['film']);
    let film = have === null ? null : renamed(have, ids.to);
    const frames = all.flatMap((s) => {
      const n = ids.to(s['id']);
      return asked.includes(n) ? [{ name: `the picture of shot ${n}`, says: `The storyboard frame of shot id ${n}.`, url: text(s['imageUrl']) }] : [];
    });
    const { pictures, missed } = await this.open([...notedPictures(req['pictures']), ...frames]);
    const attempts: unknown[] = [];
    if (film === null || asked.length === all.length) {
      const w = await writeFilm(writer, { ...timeline, shots: timeline.shots.filter((s) => asked.includes(Number(s.id))) }, signal, pictures);
      film = w.film;
      attempts.push(...w.attempts);
    } else {
      for (const [k, id] of asked.entries()) {
        say(`Writing shot ${id} (${k + 1} of ${asked.length})`);
        const w = await writeShot(writer, timeline, film, id, signal, pictures);
        film = w.film;
        attempts.push(...w.attempts);
      }
    }
    return { film: renamed(film, ids.back), attempts, missed };
  }

  private async renderJob(job: BlockingJob, signal: AbortSignal, say: (progress: string) => void): Promise<Record<string, unknown>> {
    const film = filmIn(job.request['film']);
    if (film === null) throw new Error('There is no film to render.');
    const want = Number(job.request['partSeconds']);
    const partSeconds = Number.isFinite(want) && want >= 1 ? Math.min(want, PART_SECONDS) : PART_SECONDS;
    const ids = numbered(film.shots.map((s) => s.id));
    const dir = await mkdtemp(join(tmpdir(), 'senka-director-'));
    try {
      const r = await (this.deps.render ?? renderFilm)(renamed(film, ids.to), {
        playerUrl: this.deps.playerUrl,
        outDir: dir,
        partSeconds,
        signal,
        ...(this.deps.blockedPorts !== undefined ? { blockedPorts: this.deps.blockedPorts } : {}),
        onProgress: (n, total) => say(`Drawing ${Math.floor((100 * n) / total)}%`),
      });
      const parts: { url: string; assetId: string; seconds: number }[] = [];
      for (const [k, p] of r.parts.entries()) {
        const name = r.parts.length === 1 ? 'Director blocking' : `Director blocking, part ${k + 1} of ${r.parts.length}`;
        say(`Uploading ${k + 1} of ${r.parts.length}`);
        const sizeBytes = (await stat(p.file)).size;
        const up = (await this.deliver({ action: 'blocking_upload_init', jobId: job.id, fileName: `director-blocking-${k + 1}.mp4`, sizeBytes }))['upload'];
        if (!isObj(up) || typeof up['presigned_put_url'] !== 'string') throw new Error('The app gave no place to upload the video to.');
        await this.deps.put(up['presigned_put_url'], p.file, signal);
        const asset = (await this.deliver({ action: 'blocking_upload_complete', jobId: job.id, uploadId: up['upload_id'], seconds: p.seconds, prompt: name }))['asset'];
        if (!isObj(asset) || typeof asset['url'] !== 'string') throw new Error('The app did not confirm the uploaded video.');
        parts.push({ url: asset['url'], assetId: String(asset['asset_id']), seconds: p.seconds });
      }
      return { parts };
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch((e: unknown) => this.deps.log(`blocking: ${dir} not removed (${why(e)})`));
    }
  }
}
