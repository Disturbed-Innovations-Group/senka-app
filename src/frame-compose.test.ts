/**
 * compose_frame / check_frame (frame-compose.ts) with the real ffmpeg: layers
 * land where their boxes say, a mask hides what it should, and every failure
 * (bad input, missing file, blank or unchanged or drifted result) is an error
 * or a named problem -- never a frame, never a pass.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkFrame, composeFrame, frameSpec, type SourceDeps } from './frame-compose.ts';
import { ffmpeg, run } from './media.ts';

const has = (await run(ffmpeg(), ['-version']).catch(() => ({ code: 1 }))).code === 0;
const skip = has ? false : 'ffmpeg is not installed';

async function solid(dir: string, name: string, color: string, size = '64x64'): Promise<string> {
  const p = join(dir, name);
  const r = await run(ffmpeg(), ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', `color=c=${color}:s=${size}`, '-frames:v', '1', p]);
  assert.equal(r.code, 0, r.stderr);
  return p;
}

/** One pixel of a PNG as rgb, read back through ffmpeg. */
async function pixel(file: string, x: number, y: number, dir: string): Promise<number[]> {
  const raw = join(dir, `px-${x}-${y}.rgb`);
  const r = await run(ffmpeg(), ['-hide_banner', '-loglevel', 'error', '-y', '-i', file, '-vf', `crop=1:1:${x}:${y},format=rgb24`, '-frames:v', '1', '-f', 'rawvideo', raw]);
  assert.equal(r.code, 0, r.stderr);
  return [...(await readFile(raw))];
}

const deps = (dir: string): SourceDeps => ({ resolvePath: (p) => (p.startsWith('/') || /^[A-Za-z]:/.test(p) ? p : join(dir, p)), refuse: () => null });

test('the spec is validated before anything runs', () => {
  assert.throws(() => frameSpec({ width: 10, height: 100, layers: [{ source: 'a' }] }), /width/);
  assert.throws(() => frameSpec({ width: 100, height: 100, layers: [] }), /non-empty/);
  assert.throws(() => frameSpec({ width: 100, height: 100, layers: [{}] }), /source is required/);
  assert.throws(() => frameSpec({ width: 100, height: 100, background: 'red', layers: [{ source: 'a' }] }), /background/);
  assert.throws(() => frameSpec({ width: 100, height: 100, layers: Array.from({ length: 13 }, () => ({ source: 'a' })) }), /at most 12/);
});

test('layers land in their boxes, back to front, and a mask hides what is black', { skip }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-frame-test-'));
  const bg = await solid(dir, 'bg.png', 'blue', '160x90');
  const red = await solid(dir, 'red.png', 'red');
  const green = await solid(dir, 'green.png', 'lime');
  // Left half white (keep), right half black (hide).
  const mask = join(dir, 'mask.png');
  assert.equal((await run(ffmpeg(), ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=white:s=64x64', '-vf', 'drawbox=x=32:y=0:w=32:h=64:c=black:t=fill', '-frames:v', '1', mask])).code, 0);
  const r = await composeFrame(
    {
      width: 320,
      height: 180,
      layers: [
        { source: 'bg.png', name: 'background' },
        { source: 'red.png', name: 'red box', x: 10, y: 10, w: 30, h: 50 },
        { source: 'green.png', name: 'green cut', x: 50, y: 50, w: 40, h: 40, mask: 'mask.png' },
      ],
    },
    join(dir, 'out'),
    deps(dir),
  );
  assert.equal(r.width, 320);
  assert.equal(r.layers.length, 3);
  assert.equal(r.layers[2]!.masked, true);
  const [bgPx, redPx, greenKept, greenHidden] = await Promise.all([pixel(r.path, 5, 5, dir), pixel(r.path, 60, 40, dir), pixel(r.path, 180, 120, dir), pixel(r.path, 270, 120, dir)]);
  assert.ok(bgPx[2]! > 200 && bgPx[0]! < 50, `background blue: ${bgPx}`);
  assert.ok(redPx[0]! > 200 && redPx[2]! < 50, `red box: ${redPx}`);
  assert.ok(greenKept[1]! > 200 && greenKept[2]! < 50, `mask white keeps green: ${greenKept}`);
  assert.ok(greenHidden[2]! > 200 && greenHidden[1]! < 50, `mask black shows blue through: ${greenHidden}`);

  // The inverted mask flips which half shows.
  const inv = await composeFrame({ width: 320, height: 180, layers: [{ source: 'bg.png' }, { source: 'green.png', x: 50, y: 50, w: 40, h: 40, mask: 'mask.png', invert_mask: true }] }, join(dir, 'out'), deps(dir));
  assert.ok((await pixel(inv.path, 180, 120, dir))[2]! > 200, 'inverted: the white half now hides');
  assert.ok((await pixel(inv.path, 270, 120, dir))[1]! > 200, 'inverted: the black half now shows');
});

test('compose_frame: a white mask preserves transparent source pixels', { skip }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-frame-test-'));
  await solid(dir, 'bg.png', 'blue', '160x90');
  await solid(dir, 'white.png', 'white');
  // A cut-out that is red in EVERY pixel, opaque on the left half only: a mask that replaced its alpha would paint the right half red.
  const cut = await run(ffmpeg(), ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=red:s=64x64,format=rgba,geq=r=255:g=0:b=0:a=255*lt(X\\,32)', '-frames:v', '1', join(dir, 'cut.png')]);
  assert.equal(cut.code, 0, cut.stderr);
  const r = await composeFrame({ width: 320, height: 180, layers: [{ source: 'bg.png' }, { source: 'cut.png', x: 25, y: 25, w: 50, h: 50, mask: 'white.png' }] }, join(dir, 'out'), deps(dir));
  const [kept, through] = await Promise.all([pixel(r.path, 100, 90, dir), pixel(r.path, 220, 90, dir)]);
  assert.ok(kept[0]! > 200 && kept[2]! < 50, `the opaque half stays red: ${kept}`);
  assert.ok(through[2]! > 200 && through[0]! < 50, `the transparent half still shows the background: ${through}`);
});

test('a missing or refused input is an error naming the layer, and no frame is written', { skip }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-frame-test-'));
  await solid(dir, 'bg.png', 'blue');
  await assert.rejects(composeFrame({ width: 100, height: 100, layers: [{ source: 'bg.png' }, { source: 'gone.png', name: 'bottle' }] }, join(dir, 'out'), deps(dir)), /bottle \(layers\[1\]\.source\): no such file/);
  await assert.rejects(composeFrame({ width: 100, height: 100, layers: [{ source: 'bg.png', mask: 'secret.png' }] }, join(dir, 'out'), { ...deps(dir), refuse: (p) => (p.endsWith('secret.png') ? 'a secret store' : null) }), /mask\): refused by policy: a secret store/);
  await assert.rejects(composeFrame({ width: 100, height: 100, layers: [{ source: 'http://example.com/a.png' }] }, join(dir, 'out'), deps(dir)), /only https/);
});

test('check_frame rejects an invalid aspect before accessing a picture', async () => {
  for (const aspect_ratio of ['0:0', '16:0', '0:9', `${'9'.repeat(400)}:1`]) {
    await assert.rejects(checkFrame({ image: 'not-read.png', aspect_ratio }, deps('')), /finite positive ratio/);
  }
});

test('check_frame: blank, wrong aspect, unchanged, earlier render and drifted layout are named; an undecodable picture is an error', { skip }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-frame-test-'));
  const flat = await solid(dir, 'flat.png', 'gray', '160x90');
  const blank = await checkFrame({ image: flat, aspect_ratio: '1:1' }, deps(dir));
  assert.equal(blank.ok, false);
  assert.deepEqual(blank.problems.map((p) => p.code).sort(), ['aspect', 'blank']);

  await solid(dir, 'bg.png', 'blue', '160x90');
  await solid(dir, 'red.png', 'red');
  const comp = await composeFrame({ width: 320, height: 180, layers: [{ source: 'bg.png' }, { source: 'red.png', x: 0, y: 0, w: 50, h: 100 }] }, join(dir, 'c'), deps(dir));
  const same = await checkFrame({ image: comp.path, composite: comp.path, aspect_ratio: '16:9', earlier: [comp.path] }, deps(dir));
  assert.deepEqual(same.problems.map((p) => p.code).sort(), ['earlier_render', 'unchanged']);

  const reencoded = join(dir, 'reencoded.png');
  const encode = await run(ffmpeg(), ['-hide_banner', '-loglevel', 'error', '-i', comp.path, '-frames:v', '1', '-compression_level', '0', reencoded]);
  assert.equal(encode.code, 0, encode.stderr);
  assert.ok(!(await readFile(reencoded)).equals(await readFile(comp.path)), 'the PNG encoding must differ');
  const unchanged = await checkFrame({ image: reencoded, composite: comp.path }, deps(dir));
  assert.equal(unchanged.ok, false);
  assert.deepEqual(unchanged.problems.map((p) => p.code), ['unchanged']);

  // The same layout, slightly different pixels: a pass.
  const near = await composeFrame({ width: 320, height: 180, layers: [{ source: 'bg.png' }, { source: 'red.png', x: 0, y: 0, w: 52, h: 100 }] }, join(dir, 'n'), deps(dir));
  const ok = await checkFrame({ image: near.path, composite: comp.path, aspect_ratio: '16:9' }, deps(dir));
  assert.equal(ok.ok, true, JSON.stringify(ok.problems));

  const unverifiable = await checkFrame({ image: near.path, composite: flat, aspect_ratio: '16:9' }, deps(dir));
  assert.equal(unverifiable.ok, false);
  assert.deepEqual(unverifiable.problems.map((p) => p.code), ['layout_unverifiable']);

  // The red half moved to the other side: drift.
  const moved = await composeFrame({ width: 320, height: 180, layers: [{ source: 'bg.png' }, { source: 'red.png', x: 50, y: 0, w: 50, h: 100 }] }, join(dir, 'm'), deps(dir));
  const drift = await checkFrame({ image: moved.path, composite: comp.path }, deps(dir));
  assert.deepEqual(drift.problems.map((p) => p.code), ['layout_drift']);

  const junk = join(dir, 'junk.png');
  await (await import('node:fs/promises')).writeFile(junk, 'not a picture');
  await assert.rejects(checkFrame({ image: junk }, deps(dir)), /cannot be decoded/);
});

test('check_frame: an earlier render re-encoded at a new path is caught by its pixels; a different one passes, an unreadable one is an error', { skip }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-frame-test-'));
  await solid(dir, 'bg.png', 'blue', '160x90');
  await solid(dir, 'red.png', 'red');
  const still = (w: number) => composeFrame({ width: 320, height: 180, layers: [{ source: 'bg.png' }, { source: 'red.png', x: 0, y: 0, w, h: 100 }] }, join(dir, 'f'), deps(dir));
  const [composite, earlier, other] = [await still(50), await still(52), await still(54)];
  const returned = join(dir, 'returned.png');
  const encode = await run(ffmpeg(), ['-hide_banner', '-loglevel', 'error', '-i', earlier.path, '-frames:v', '1', '-compression_level', '0', returned]);
  assert.equal(encode.code, 0, encode.stderr);
  assert.ok(!(await readFile(returned)).equals(await readFile(earlier.path)), 'the PNG encoding must differ');
  const check = (list: string[]) => checkFrame({ image: returned, composite: composite.path, aspect_ratio: '16:9', earlier: list }, deps(dir));

  // Not the first of the list: every earlier picture is compared.
  assert.deepEqual((await check([other.path, earlier.path])).problems.map((p) => p.code), ['earlier_render']);
  const fresh = await check([other.path, 'bg.png']);
  assert.equal(fresh.ok, true, JSON.stringify(fresh.problems));
  await assert.rejects(check(['gone.png']), /earlier\[0\]: no such file/);
});
