/**
 * renderFilm (blocking-render.ts) with the real browser and the real ffmpeg,
 * against a stand-in player page that keeps the player's contract (load, frame)
 * but draws flat colours: what is tested is Senka's side -- parts, the join,
 * the seams, and that a player which drifts from the description fails the
 * render instead of becoming a video.
 */

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expected, frames, type BlockingFilm } from './blocking-film.ts';
import { renderFilm, SEAM_PSNR_MIN } from './blocking-render.ts';
import { findBrowser } from './browser.ts';
import { ffmpeg, run } from './media.ts';
import { PROBE_FILM } from './test-fixtures/blocking-probe-film.ts';

const found = findBrowser();
const hasFfmpeg = (await run(ffmpeg(), ['-version']).catch(() => ({ code: 1 }))).code === 0;
const skip = 'why' in found ? `no browser on this machine: ${found.why}` : hasFfmpeg ? false : 'ffmpeg is not installed';

// The probe film, small: the same 240 frames at a size that draws fast.
const FILM: BlockingFilm = { ...PROBE_FILM, film: { ...PROBE_FILM.film, width: 320, height: 180 } };

/** A page that answers like the player. `shift` moves every reported x from shot index `from` on; `drop` makes shot 0 one frame short. */
function page(shift = 0, drop = 0, from = 0): string {
  const reports = FILM.shots.map((shot, k) =>
    Array.from({ length: frames(FILM, shot) }, (_, i) => ({
      shot: shot.id,
      frame: i,
      t: i / FILM.film.fps,
      objects: Object.fromEntries(Object.entries(expected(FILM, shot, i)).map(([id, s]) => [id, { x: s.x + (k >= from ? shift : 0), y: s.y, in_frame: s.in_frame }])),
    })),
  );
  return `<!doctype html><title>stand-in player</title><canvas id="c"></canvas><script>
const R = ${JSON.stringify(reports)};
const c = document.getElementById('c'), g = c.getContext('2d');
window.blockingPlayer = {
  load(film) { c.width = film.film.width; c.height = film.film.height; return film.shots.map((s, i) => ({ id: s.id, frames: R[i].length - (i === 0 ? ${drop} : 0) })); },
  frame(s, i) {
    g.fillStyle = ['#a02020', '#20a020', '#2020a0'][s]; g.fillRect(0, 0, c.width, c.height);
    g.fillStyle = '#ffffff'; g.fillRect(i * 3, 40, 24, 90);
    return { report: R[s][i], png: c.toDataURL('image/png') };
  },
};
</script>`;
}

const servers: Server[] = [];
const dirs: string[] = [];
after(async () => {
  for (const s of servers) s.close();
  for (const d of dirs) await rm(d, { recursive: true, force: true }).catch(() => {});
});

/** `delayMs` holds the answer back, like a dev server compiling the player on its first visit. */
async function serve(html: string, delayMs = 0): Promise<string> {
  const s = createServer((_req, res) => {
    setTimeout(() => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(html);
    }, delayMs);
  });
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  const a = s.address();
  return `http://127.0.0.1:${typeof a === 'object' && a !== null ? a.port : 0}/`;
}

async function outDir(): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), 'senka-blocking-test-'));
  dirs.push(d);
  return d;
}

/** Frames of a clip, counted by decoding it. */
async function countFrames(file: string, dir: string): Promise<number> {
  const out = join(dir, 'count.crc');
  const r = await run(ffmpeg(), ['-hide_banner', '-loglevel', 'error', '-y', '-i', file, '-f', 'framecrc', out]);
  assert.equal(r.code, 0, r.stderr);
  return (await readFile(out, 'utf8')).split(/\r?\n/).filter((l) => l !== '' && !l.startsWith('#')).length;
}

test('a film longer than one part comes out as parts and their join, with the seam checked', { skip }, async () => {
  const dir = await outDir();
  const seen: number[] = [];
  // 7 s parts: shots 1 and 2 (3 s + 4 s) fill the first, shot 3 is the second.
  const r = await renderFilm(FILM, { playerUrl: await serve(page()), outDir: dir, partSeconds: 7, onProgress: (n) => seen.push(n) });
  assert.equal(r.frames, 240);
  assert.equal(r.seconds, 10);
  assert.deepEqual(r.parts.map((p) => [p.frames, p.seconds, p.shots]), [[168, 7, [1, 2]], [72, 3, [3]]]);
  assert.equal(seen.length, 240);
  assert.equal(seen.at(-1), 240);
  assert.ok(r.worst_offset < 1e-9);
  // The clips really hold those frames.
  assert.equal(await countFrames(r.film, dir), 240);
  assert.equal(await countFrames(join(dir, 'part-01.mp4'), dir), 168);
  assert.equal(await countFrames(join(dir, 'part-02.mp4'), dir), 72);
  // One seam, at the cut into shot 3, holding the frames drawn either side of it.
  assert.equal(r.seams.length, 1);
  assert.equal(r.seams[0]?.frame, 168);
  assert.ok((r.seams[0]?.psnr_before ?? 0) >= SEAM_PSNR_MIN && (r.seams[0]?.psnr_after ?? 0) >= SEAM_PSNR_MIN, JSON.stringify(r.seams));
  assert.equal(JSON.parse(await readFile(join(dir, 'render.json'), 'utf8')).frames, 240);
});

// A cold dev server (vite) answered the player's first visit after 24 s on a busy machine; the browser's own 25 s limit failed the render (to-do 735).
// The answer alone takes 30 s; the 240 frames after it did not fit in the other 90 s on a loaded machine (TODO -942).
test('a player page that answers slowly, like a cold dev server, still renders', { skip, timeout: 300_000 }, async () => {
  const dir = await outDir();
  const r = await renderFilm(FILM, { playerUrl: await serve(page(), 30_000), outDir: dir });
  assert.equal(r.frames, 240);
  assert.equal(await countFrames(r.film, dir), 240);
});

test('a player that draws an object away from the description fails the render and leaves no film', { skip }, async () => {
  const dir = await outDir();
  // What an earlier, longer render left in the same folder must not stand beside this failure as if it were its result.
  for (const stale of ['film.mp4', 'render.json', 'part-03.mp4', 'part-03-first.png']) await writeFile(join(dir, stale), 'earlier render');
  await writeFile(join(dir, 'timeline.json'), '{}');
  await assert.rejects(renderFilm(FILM, { playerUrl: await serve(page(0.05)), outDir: dir }), /shot 1 frame 0: hero is drawn at 0\.550,0\.500; the description puts it at 0\.500,0\.500/);
  for (const gone of ['film.mp4', 'render.json', 'part-01.mp4', 'part-03.mp4', 'part-03-first.png']) assert.equal(existsSync(join(dir, gone)), false, gone);
  assert.equal(existsSync(join(dir, 'timeline.json')), true, 'only the render\'s own files are removed');
});

test('a failure in a later part takes the finished parts with it', { skip }, async () => {
  const dir = await outDir();
  // 7 s parts: the first (shots 1 and 2) is drawn and written whole, then shot 3 drifts.
  await assert.rejects(renderFilm(FILM, { playerUrl: await serve(page(0.05, 0, 2)), outDir: dir, partSeconds: 7 }), /^Error: shot 3 frame 0: /);
  for (const gone of ['film.mp4', 'render.json', 'part-01.mp4', 'part-01-last.png', 'part-02.mp4', 'part-02-first.png']) assert.equal(existsSync(join(dir, gone)), false, gone);
});

test('an ffmpeg that cannot start fails the render with its reason instead of taking the process down', { skip }, async (t) => {
  const dir = await outDir();
  const url = await serve(page());
  const before = process.env['SENKA_FFMPEG'];
  process.env['SENKA_FFMPEG'] = join(dir, 'no-such-ffmpeg.exe');
  t.after(() => {
    if (before === undefined) delete process.env['SENKA_FFMPEG'];
    else process.env['SENKA_FFMPEG'] = before;
  });
  await assert.rejects(renderFilm(FILM, { playerUrl: url, outDir: dir }), /ffmpeg stopped at shot 1 frame \d+ \(exit -1\): .*ENOENT/s);
  assert.equal(existsSync(join(dir, 'film.mp4')), false);
});

test('a player that counts other frames than the description is refused before a frame is drawn', { skip }, async () => {
  const dir = await outDir();
  await assert.rejects(renderFilm(FILM, { playerUrl: await serve(page(0, 1)), outDir: dir }), /the player counts \[71,96,72\] frames per shot, the description has \[72,96,72\]/);
  assert.equal(existsSync(join(dir, 'film.mp4')), false);
});

test('a description that is not a film is refused without a browser, and an earlier render does not stay as its result', async () => {
  const dir = await outDir();
  const stale = async (): Promise<void> => {
    for (const name of ['film.mp4', 'render.json', 'part-01.mp4', 'timeline.json']) await writeFile(join(dir, name), 'earlier render');
  };
  const onlyTimelineLeft = async (): Promise<void> => assert.deepEqual((await readdir(dir)).filter((n) => n !== 'film.json'), ['timeline.json']);

  await stale();
  const bad = { ...FILM, shots: [] } as BlockingFilm;
  await assert.rejects(renderFilm(bad, { playerUrl: 'http://127.0.0.1:9/', outDir: dir }), /cannot be drawn:\nshots: the film needs at least one shot/);
  await onlyTimelineLeft();

  // From the command line, a film.json that is not even JSON.
  await stale();
  await writeFile(join(dir, 'film.json'), '{ cut off');
  const r = await run(process.execPath, ['--experimental-strip-types', fileURLToPath(new URL('./blocking-render.ts', import.meta.url)), join(dir, 'film.json'), dir, 'http://127.0.0.1:9/']);
  assert.equal(r.code, 1, r.stderr);
  assert.match(r.stderr, /BLOCKING RENDER FAILED/);
  await onlyTimelineLeft();
  assert.equal(existsSync(join(dir, 'film.json')), true, 'the description itself is not the render\'s to remove');
});
