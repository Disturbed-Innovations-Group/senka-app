/**
 * The final blocking video, made on this computer: Senka's own headless browser
 * opens the blocking player page (Stvorio's /blocking-player.html -- the same
 * three.js player the Director's monitor runs), asks it for every frame of a
 * film description, checks each frame's report against blocking-film.ts and
 * pipes the pictures into ffmpeg.
 *
 * A film of any length comes out as PARTS of at most PART_SECONDS, each a clip
 * of its own (what one video generation takes as its reference), plus the
 * whole film as their lossless join. The join is then read back: every frame
 * counted and timed, and the two frames around each seam compared with the
 * pictures the player drew for them -- a dropped, repeated or shifted frame at
 * a seam fails the render instead of reaching a generation.
 *
 * Anything that goes wrong is an error naming the frame; a render that failed
 * or could not be checked leaves no film.mp4 behind.
 *
 *   node --experimental-strip-types src/blocking-render.ts <film.json> <outDir> <playerUrl>
 */

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BrowserInstance, findBrowser } from './browser.ts';
import { checkReport, filmProblems, frames, PART_SECONDS, splitParts, type BlockingFilm } from './blocking-film.ts';
import { ffmpeg, run } from './media.ts';
import { isPrivateHost } from './net-private.ts';

/** Below this, the frame beside a seam is not the picture the player drew for it (a neighbour across a cut measures 10-20 dB). */
export const SEAM_PSNR_MIN = 30;

export interface RenderOptions {
  /** Where the blocking player page is served. */
  readonly playerUrl: string;
  readonly outDir: string;
  /** The longest one part; PART_SECONDS unless a test says otherwise. */
  readonly partSeconds?: number;
  readonly signal?: AbortSignal;
  readonly onProgress?: (drawn: number, total: number) => void;
  /** Ports no page may reach (the daemon's own), as browser.ts takes them. */
  readonly blockedPorts?: () => readonly number[];
}

export interface RenderedPart {
  readonly file: string;
  readonly frames: number;
  readonly seconds: number;
  /** The ids of the shots in this part, in order. */
  readonly shots: readonly (string | number)[];
}

export interface Seam {
  /** The first frame of the later part, counted over the whole film. */
  readonly frame: number;
  /** The film's frame before the seam against the picture the player drew for it, in dB. */
  readonly psnr_before: number;
  /** The film's frame after the seam, likewise. */
  readonly psnr_after: number;
}

export interface RenderResult {
  readonly film: string;
  readonly frames: number;
  readonly seconds: number;
  readonly fps: number;
  readonly parts: readonly RenderedPart[];
  readonly seams: readonly Seam[];
  /** The largest distance between where the player drew an object and where the description puts it, in fractions of the picture. */
  readonly worst_offset: number;
  readonly ms: number;
}

const partName = (k: number, suffix: string): string => `part-${String(k + 1).padStart(2, '0')}${suffix}`;
const tail = (s: string): string => (s.length > 1500 ? `...${s.slice(-1500)}` : s);
/** Infinity (an identical frame) is not JSON; written as the word. */
const asJson = (r: RenderResult): string => JSON.stringify(r, (_k, v: unknown) => (v === Infinity ? 'identical' : v), 2);

/** A PNG data URL as bytes, refused unless it is a PNG of exactly this size. */
function pngOf(dataUrl: unknown, width: number, height: number, at: string): Buffer {
  const PREFIX = 'data:image/png;base64,';
  if (typeof dataUrl !== 'string' || !dataUrl.startsWith(PREFIX)) throw new Error(`${at}: the player returned no PNG picture`);
  const png = Buffer.from(dataUrl.slice(PREFIX.length), 'base64');
  // Signature (8) + IHDR length and name (8), then width and height.
  if (png.length < 24 || png.readUInt32BE(0) !== 0x89504e47) throw new Error(`${at}: the player's picture is not a PNG`);
  const w = png.readUInt32BE(16);
  const h = png.readUInt32BE(20);
  if (w !== width || h !== height) throw new Error(`${at}: the player drew ${w}x${h}, the film is ${width}x${height}`);
  return png;
}

/** How alike one frame of a video and one still are, in dB (Infinity when identical). */
async function psnr(video: string, frame: number, still: string, signal?: AbortSignal): Promise<number> {
  const graph = `[0:v]select=eq(n\\,${frame}),setpts=PTS-STARTPTS,format=yuv420p[a];[1:v]format=yuv420p[b];[a][b]psnr`;
  const r = await run(ffmpeg(), ['-hide_banner', '-nostats', '-i', video, '-i', still, '-lavfi', graph, '-frames:v', '1', '-f', 'null', '-'], signal);
  const m = /PSNR .*average:(inf|[\d.]+)/.exec(r.stderr);
  if (r.code !== 0 || m === null) throw new Error(`frame ${frame} of ${video} could not be compared with ${still}: ${tail(r.stderr)}`);
  return m[1] === 'inf' ? Infinity : Number(m[1]);
}

/** Every frame of the video in order: how many there are, and the first one (if any) that is not at i / fps. */
async function timing(video: string, fps: number, scratch: string, signal?: AbortSignal): Promise<{ readonly frames: number; readonly offBeat: string | null }> {
  const out = join(scratch, 'frames.crc');
  // passthrough: the timestamps as they are in the file, with nothing dropped or repeated to tidy them.
  const r = await run(ffmpeg(), ['-hide_banner', '-loglevel', 'error', '-y', '-i', video, '-map', '0:v:0', '-fps_mode', 'passthrough', '-f', 'framecrc', out], signal);
  if (r.code !== 0) throw new Error(`${video} could not be read back: ${tail(r.stderr)}`);
  const text = await readFile(out, 'utf8');
  const tb = /^#tb 0: (\d+)\/(\d+)/m.exec(text);
  if (tb === null) throw new Error(`${video}: its frames carry no time base`);
  const unit = Number(tb[1]) / Number(tb[2]);
  let n = 0;
  let offBeat: string | null = null;
  for (const line of text.split(/\r?\n/)) {
    if (line === '' || line.startsWith('#')) continue;
    const pts = Number(line.split(',')[2]);
    if (offBeat === null && !(Math.abs(pts * unit * fps - n) < 1e-3)) offBeat = `frame ${n} is at ${(pts * unit).toFixed(4)} s, not ${(n / fps).toFixed(4)} s`;
    n++;
  }
  return { frames: n, offBeat };
}

/** Makes the folder and removes what a render writes in it (the film, the parts, the seam pictures, render.json) and nothing else. */
async function clearRender(outDir: string): Promise<void> {
  await mkdir(outDir, { recursive: true });
  for (const name of await readdir(outDir)) {
    if (name === 'film.mp4' || name === 'render.json' || /^part-\d+(\.mp4|-first\.png|-last\.png)$/.test(name)) await rm(join(outDir, name), { force: true });
  }
}

/** The player page's first visit: a dev server compiles it then, measured at 24 s on a busy machine (to-do 735). */
const PLAYER_LOAD_MS = 180_000;

/** ffmpeg has this long to take a frame, and to finish a clip once the last frame is in; a stuck one is an error, never an endless wait. */
const FFMPEG_STALL_MS = 120_000;

/** True when `p` settled within `ms`. */
function within(p: Promise<unknown>, ms: number): Promise<boolean> {
  return new Promise((res) => {
    const timer = setTimeout(() => res(false), ms);
    const settled = (): void => {
      clearTimeout(timer);
      res(true);
    };
    p.then(settled, settled);
  });
}

export async function renderFilm(film: BlockingFilm, o: RenderOptions): Promise<RenderResult> {
  const t0 = Date.now();
  // First of all, before anything can refuse: a stale film, part or render.json would read as this render's result.
  await clearRender(o.outDir);
  const bad = filmProblems(film, false); // who is in the picture was the writer's check; the person may have cut shots since
  if (bad.length > 0) throw new Error(`the film description cannot be drawn:\n${bad.join('\n')}`);
  const found = findBrowser();
  if ('why' in found) throw new Error(`there is no browser to draw with: ${found.why}`);

  const { fps, width, height } = film.film;
  const parts = splitParts(film, o.partSeconds ?? PART_SECONDS);
  const total = parts.reduce((a, p) => a + p.frames, 0);
  const filmFile = join(o.outDir, 'film.mp4');
  const scratch = await mkdtemp(join(tmpdir(), 'senka-blocking-'));
  const rendered: RenderedPart[] = [];
  let worst = 0;
  let drawn = 0;

  try {
    // The page may reach this machine only when the player itself is served from it (a dev server, the preview).
    const local = isPrivateHost(new URL(o.playerUrl).hostname);
    const browser = new BrowserInstance({ exe: found.exe, root: scratch, privateNetwork: () => local, blockedPorts: o.blockedPorts ?? (() => []) });
    try {
      await browser.launch();
      await browser.open(o.playerUrl, PLAYER_LOAD_MS);
      const loaded = await browser.value(`window.blockingPlayer.load(${JSON.stringify(film)})`, 60_000).catch((e: unknown) => {
        throw new Error(`the player at ${o.playerUrl} did not take the film: ${e instanceof Error ? e.message : String(e)}`);
      });
      const counts = Array.isArray(loaded) ? loaded.map((s: unknown) => (typeof s === 'object' && s !== null ? (s as { frames?: unknown }).frames : undefined)) : [];
      const want = film.shots.map((s) => frames(film, s));
      if (counts.length !== want.length || counts.some((c, i) => c !== want[i])) {
        throw new Error(`the player counts ${JSON.stringify(counts)} frames per shot, the description has ${JSON.stringify(want)}`);
      }

      for (const [k, part] of parts.entries()) {
        const file = join(o.outDir, partName(k, '.mp4'));
        const ff = spawn(
          ffmpeg(),
          ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'image2pipe', '-c:v', 'png', '-framerate', String(fps), '-i', '-',
            '-an', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', file],
          { stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true },
        );
        // Written from the events when ffmpeg has gone, whenever that is.
        const exit = { gone: false, code: null as number | null };
        let fferr = '';
        ff.stderr.setEncoding('utf8');
        ff.stderr.on('data', (d: string) => (fferr += d));
        // A dead ffmpeg shows as a failed write; its exit code and stderr say why.
        ff.stdin.on('error', () => {});
        const closed = new Promise<void>((done) => {
          // 'error' is an ffmpeg that never started. Handled here: left to events.once it would reject with nobody waiting yet.
          ff.once('error', (e) => {
            fferr += String(e);
            exit.gone = true;
            exit.code = -1;
            done();
          });
          ff.once('close', (code) => {
            if (!exit.gone) exit.code = code;
            exit.gone = true;
            done();
          });
        });
        try {
          let at = 0;
          for (const seg of part.segments) {
            const shot = film.shots[seg.shot];
            if (shot === undefined) throw new Error(`the film has no shot at index ${seg.shot}`);
            for (let i = seg.from; i < seg.to; i++, at++) {
              o.signal?.throwIfAborted();
              const where = `shot ${shot.id} frame ${i}`;
              const got = (await browser.value(`window.blockingPlayer.frame(${seg.shot}, ${i})`)) as { report?: unknown; png?: unknown } | undefined;
              const checked = checkReport(film, shot, i, got?.report);
              if (checked.problem !== null) throw new Error(checked.problem);
              worst = Math.max(worst, checked.worst);
              const png = pngOf(got?.png, width, height, where);
              if (exit.gone) throw new Error(`ffmpeg stopped at ${where} (exit ${String(exit.code)}): ${tail(fferr)}`);
              if (!ff.stdin.write(png) && !(await within(Promise.race([once(ff.stdin, 'drain'), closed]), FFMPEG_STALL_MS))) {
                throw new Error(`ffmpeg took no frame for ${FFMPEG_STALL_MS / 1000} s at ${where}`);
              }
              // The pictures either side of a seam are kept: the join is checked against them.
              if (at === 0 && k > 0) await writeFile(join(o.outDir, partName(k, '-first.png')), png);
              if (at === part.frames - 1 && k < parts.length - 1) await writeFile(join(o.outDir, partName(k, '-last.png')), png);
              o.onProgress?.(++drawn, total);
            }
          }
          ff.stdin.end();
          if (!(await within(closed, FFMPEG_STALL_MS))) throw new Error(`ffmpeg did not finish ${file} in ${FFMPEG_STALL_MS / 1000} s`);
          if (exit.code !== 0) throw new Error(`ffmpeg could not write ${file} (exit ${String(exit.code)}): ${tail(fferr)}`);
        } catch (e) {
          ff.kill();
          await within(closed, 10_000); // a process that outlives its kill is not waited on forever
          throw e; // the outer catch removes the half clip with the rest of this render
        }
        rendered.push({ file, frames: part.frames, seconds: part.frames / fps, shots: [...new Set(part.segments.map((g) => film.shots[g.shot]?.id ?? g.shot))] });
      }
    } finally {
      await browser.close();
    }

    // The whole film is the parts' own streams, joined without encoding again.
    const list = join(scratch, 'parts.txt');
    await writeFile(list, rendered.map((p) => `file '${p.file.replace(/\\/g, '/').replace(/'/g, "'\\''")}'\n`).join(''));
    const joined = await run(ffmpeg(), ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', '-movflags', '+faststart', filmFile], o.signal);
    if (joined.code !== 0) throw new Error(`the parts could not be joined: ${tail(joined.stderr)}`);

    const read = await timing(filmFile, fps, scratch, o.signal);
    if (read.frames !== total) throw new Error(`the joined film has ${read.frames} frames, the description has ${total}`);
    if (read.offBeat !== null) throw new Error(`the joined film is off the beat: ${read.offBeat}`);
    const seams: Seam[] = [];
    let frame = 0;
    for (const [k, part] of rendered.entries()) {
      frame += part.frames;
      if (k === rendered.length - 1) break;
      const seam: Seam = {
        frame,
        psnr_before: await psnr(filmFile, frame - 1, join(o.outDir, partName(k, '-last.png')), o.signal),
        psnr_after: await psnr(filmFile, frame, join(o.outDir, partName(k + 1, '-first.png')), o.signal),
      };
      if (seam.psnr_before < SEAM_PSNR_MIN || seam.psnr_after < SEAM_PSNR_MIN) {
        throw new Error(`the seam at frame ${frame} does not hold the frames the player drew (${seam.psnr_before.toFixed(1)} dB before, ${seam.psnr_after.toFixed(1)} dB after; ${SEAM_PSNR_MIN} needed)`);
      }
      seams.push(seam);
    }
    const result: RenderResult = { film: filmFile, frames: total, seconds: total / fps, fps, parts: rendered, seams, worst_offset: worst, ms: Date.now() - t0 };
    await writeFile(join(o.outDir, 'render.json'), asJson(result));
    return result;
  } catch (e) {
    // A failed render leaves nothing that reads as a result: no film, no finished part, no render.json.
    await clearRender(o.outDir);
    throw e;
  } finally {
    await rm(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => {});
  }
}

async function main(argv: readonly string[]): Promise<number> {
  const [filmPath, outDir, playerUrl] = argv;
  if (filmPath === undefined || outDir === undefined || playerUrl === undefined) {
    console.error('usage: node --experimental-strip-types src/blocking-render.ts <film.json> <outDir> <playerUrl>');
    return 2;
  }
  try {
    await clearRender(outDir); // a film.json that cannot be read is a failed render too
    const film = JSON.parse(await readFile(filmPath, 'utf8')) as BlockingFilm; // renderFilm refuses what is not a film
    let said = 0;
    const r = await renderFilm(film, {
      playerUrl,
      outDir,
      onProgress: (n, total) => {
        if (n !== total && n - said < 240) return;
        said = n;
        console.error(`drawn ${n} of ${total} frames`);
      },
    });
    console.log(asJson(r));
    return 0;
  } catch (e) {
    console.error(`BLOCKING RENDER FAILED: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
}

if (process.argv[1] !== undefined && resolve(fileURLToPath(import.meta.url)).toLowerCase() === resolve(process.argv[1]).toLowerCase()) {
  process.exit(await main(process.argv.slice(2)));
}
