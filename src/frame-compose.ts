/**
 * Frame composition for the Copilot room (owner, 2026-12-17): the Video
 * Copilot only sends a request and its pictures; Senka lays the pictures,
 * drawings and masks into ONE still here, in the background, with no
 * generator window -- then renders it with an app model and checks the result
 * before it goes back as a video frame.
 *
 *   compose_frame  layers (back to front) + optional masks -> one PNG on disk
 *   check_frame    a rendered still -> decoded, not blank, right aspect, not the
 *                  input returned unchanged, not an earlier render, layout kept
 *
 * Both run ffmpeg (media.ts). A check that cannot run is an ERROR, never a pass.
 */

import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { ffmpeg, run } from './media.ts';

export const COMPOSE_FRAME_TOOL = {
  name: 'compose_frame',
  description:
    'Lay pictures, drawings and masks into ONE still, in the background (no generator window opens). Layers go back to front; each is an https url or a local file, ' +
    'placed in a box given in percent of the canvas from the top left, optionally cut by a mask (white keeps, black hides; invert_mask flips it) and faded by opacity. ' +
    'Returns the local PNG path, its size, a sha256 and the layer list as laid. Then: upload_asset "init" -> put_file (that path) -> upload_asset "complete" gives the url ' +
    'that goes FIRST in generate_image reference_images. An input that cannot be read is an error naming that layer -- never a frame without it.',
  parameters: {
    type: 'object',
    properties: {
      width: { type: 'number', description: 'Canvas width in pixels (64-4096), e.g. 1920 for 16:9' },
      height: { type: 'number', description: 'Canvas height in pixels (64-4096), e.g. 1080 for 16:9' },
      background: { type: 'string', description: 'Canvas colour under every layer, "#rrggbb". Default "#000000".' },
      layers: {
        type: 'array',
        description: `Back to front, at most 12.`,
        items: {
          type: 'object',
          properties: {
            source: { type: 'string', description: 'The picture: https url or local path' },
            name: { type: 'string', description: 'What it is, e.g. "terrace photo", "bottle sketch"' },
            x: { type: 'number', description: 'Left edge, % of canvas width (default 0)' },
            y: { type: 'number', description: 'Top edge, % of canvas height (default 0)' },
            w: { type: 'number', description: 'Width, % of canvas width (default 100); the picture is scaled to fill the box' },
            h: { type: 'number', description: 'Height, % of canvas height (default 100)' },
            opacity: { type: 'number', description: '0-1, default 1' },
            mask: { type: 'string', description: 'Optional grey mask (url or path) with the same pixel size as its source: white keeps, black hides' },
            invert_mask: { type: 'boolean', description: 'true: black keeps, white hides' },
          },
          required: ['source'],
        },
      },
    },
    required: ['width', 'height', 'layers'],
  },
} as const;

export const CHECK_FRAME_TOOL = {
  name: 'check_frame',
  description:
    'Check a rendered still before it becomes a video frame: it must download and decode, not be one flat tone, have the asked aspect, not be the composite returned unchanged, ' +
    'not be an earlier render, and keep the composed layout (a coarse comparison: moved or replaced layers fail). ok:false lists each problem with its code. ' +
    'A picture that cannot be fetched or decoded is an ERROR, never a pass. Look at it yourself with view_media too: labels and identity are yours to judge.',
  parameters: {
    type: 'object',
    properties: {
      image: { type: 'string', description: 'The rendered still: the https url generate_image returned (or a local path)' },
      composite: { type: 'string', description: 'The compose_frame result it was rendered from (local path or its uploaded url)' },
      aspect_ratio: { type: 'string', description: 'The asked aspect, e.g. "16:9"' },
      earlier: { type: 'array', items: { type: 'string' }, description: 'Urls (or local paths) of inputs and earlier renders this result must not be. Their pixels are compared, so one that cannot be read is an error.' },
    },
    required: ['image'],
  },
} as const;

export const MAX_LAYERS = 12;
const MAX_SOURCE_BYTES = 40 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 30_000;
const FFMPEG_TIMEOUT_MS = 90_000;

/** How a tool reaches a picture: an https url is downloaded, a local path goes through the `read` gate. */
export interface SourceDeps {
  readonly resolvePath: (p: string) => string;
  /** The `read` verdict on an absolute path: a reason to refuse it, or null. */
  readonly refuse: (absPath: string) => string | null;
  /** Tests only: http:// to a local server. */
  readonly allowHttpForTests?: boolean;
}

export interface Layer {
  readonly source: string;
  /** Box in percent of the canvas, from the top left. */
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly opacity: number;
  readonly mask?: string;
  readonly invertMask: boolean;
  readonly name: string;
}

export interface FrameSpec {
  readonly width: number;
  readonly height: number;
  readonly background: string;
  readonly layers: readonly Layer[];
}

const num = (v: unknown, name: string, min: number, max: number, dflt?: number): number => {
  if (v === undefined && dflt !== undefined) return dflt;
  if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max) throw new Error(`${name} must be a number from ${min} to ${max}`);
  return v;
};

/** Validates compose_frame's input; throws an Error the model reads. */
export function frameSpec(input: Readonly<Record<string, unknown>>): FrameSpec {
  const width = Math.round(num(input['width'], 'width', 64, 4096));
  const height = Math.round(num(input['height'], 'height', 64, 4096));
  const bg = input['background'] ?? '#000000';
  if (typeof bg !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(bg)) throw new Error('background must be a colour like "#1a1a1a"');
  const raw = input['layers'];
  if (!Array.isArray(raw) || raw.length === 0) throw new Error('layers must be a non-empty list, back to front');
  if (raw.length > MAX_LAYERS) throw new Error(`at most ${MAX_LAYERS} layers (got ${raw.length})`);
  const layers = raw.map((l: unknown, i): Layer => {
    if (typeof l !== 'object' || l === null || Array.isArray(l)) throw new Error(`layers[${i}] must be an object`);
    const o = l as Record<string, unknown>;
    const at = `layers[${i}]`;
    if (typeof o['source'] !== 'string' || o['source'].trim() === '') throw new Error(`${at}.source is required (an https url or a local path)`);
    const mask = o['mask'];
    if (mask !== undefined && (typeof mask !== 'string' || mask.trim() === '')) throw new Error(`${at}.mask must be an https url or a local path`);
    return {
      source: o['source'].trim(),
      x: num(o['x'], `${at}.x`, -100, 200, 0),
      y: num(o['y'], `${at}.y`, -100, 200, 0),
      w: num(o['w'], `${at}.w`, 0.1, 300, 100),
      h: num(o['h'], `${at}.h`, 0.1, 300, 100),
      opacity: num(o['opacity'], `${at}.opacity`, 0, 1, 1),
      ...(typeof mask === 'string' ? { mask: mask.trim() } : {}),
      invertMask: o['invert_mask'] === true,
      name: typeof o['name'] === 'string' && o['name'].trim() !== '' ? o['name'].trim().slice(0, 60) : `layer ${i + 1}`,
    };
  });
  return { width, height, background: bg.toLowerCase(), layers };
}

/** One picture fetched or read into `dir`; returns its path. Throws naming which input failed. */
async function fetchSource(src: string, label: string, dir: string, n: number, deps: SourceDeps): Promise<string> {
  if (/^https?:\/\//i.test(src)) {
    if (!URL.canParse(src)) throw new Error(`${label}: invalid image URL`);
    const url = new URL(src);
    if (url.protocol !== 'https:' && deps.allowHttpForTests !== true) throw new Error(`${label}: only https urls are accepted`);
    const res = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) }).catch(() => {
      throw new Error(`${label}: download failed or timed out`);
    });
    if (!res.ok) throw new Error(`${label}: download answered HTTP ${res.status}`);
    const type = res.headers.get('content-type') ?? '';
    if (type !== '' && !/^image\//i.test(type) && !/octet-stream/i.test(type)) throw new Error(`${label}: download is not an image`);
    const buf = Buffer.from(await res.arrayBuffer().catch(() => {
      throw new Error(`${label}: image download was interrupted`);
    }));
    if (buf.length === 0) throw new Error(`${label}: the download is empty`);
    if (buf.length > MAX_SOURCE_BYTES) throw new Error(`${label}: ${buf.length} bytes, the limit is ${MAX_SOURCE_BYTES}`);
    const out = join(dir, `in${n}${extname(url.pathname).slice(0, 6) || '.img'}`);
    await writeFile(out, buf);
    return out;
  }
  const abs = deps.resolvePath(src);
  const why = deps.refuse(abs);
  if (why !== null) throw new Error(`${label}: refused by policy: ${why}`);
  const st = await stat(abs).catch(() => null);
  if (st === null || !st.isFile()) throw new Error(`${label}: no such file`);
  if (st.size === 0) throw new Error(`${label}: the file is empty`);
  if (st.size > MAX_SOURCE_BYTES) throw new Error(`${label}: ${st.size} bytes, the limit is ${MAX_SOURCE_BYTES}`);
  return abs;
}

const px = (pct: number, of: number): number => Math.round((pct / 100) * of);

/** The ffmpeg filter graph: a colour canvas, then every layer scaled into its box, masked, faded and laid on, in order. */
export function filterGraph(spec: FrameSpec, inputs: readonly { image: number; mask?: number }[]): string {
  const parts = [`color=c=0x${spec.background.slice(1)}:s=${spec.width}x${spec.height},format=rgba[b0]`];
  spec.layers.forEach((l, k) => {
    const w = Math.max(1, px(l.w, spec.width));
    const h = Math.max(1, px(l.h, spec.height));
    const io = inputs[k]!;
    let cur = `l${k}`;
    parts.push(`[${io.image}:v]scale=${w}:${h},format=rgba[${cur}]`);
    if (io.mask !== undefined) {
      // The mask multiplies the layer's own alpha: a cut-out PNG stays cut out where the mask is white.
      parts.push(`[${io.mask}:v]scale=${w}:${h},format=gray${l.invertMask ? ',negate' : ''}[m${k}]`);
      parts.push(`[${cur}]split[c${k}][a${k}]`, `[a${k}]alphaextract[ax${k}]`, `[ax${k}][m${k}]blend=all_mode=multiply[am${k}]`, `[c${k}][am${k}]alphamerge[lm${k}]`);
      cur = `lm${k}`;
    }
    if (l.opacity < 1) {
      parts.push(`[${cur}]colorchannelmixer=aa=${l.opacity.toFixed(3)}[lo${k}]`);
      cur = `lo${k}`;
    }
    parts.push(`[b${k}][${cur}]overlay=x=${px(l.x, spec.width)}:y=${px(l.y, spec.height)}:format=auto[b${k + 1}]`);
  });
  return parts.join(';');
}

export interface ComposeResult {
  readonly path: string;
  readonly width: number;
  readonly height: number;
  readonly sha256: string;
  /** Back to front, as laid: what the model is told the picture holds. */
  readonly layers: readonly { name: string; box: string; masked: boolean; opacity: number }[];
}

/** Lays the frame into `outDir` after decoding each source and matching mask sizes. */
export async function composeFrame(input: Readonly<Record<string, unknown>>, outDir: string, deps: SourceDeps): Promise<ComposeResult> {
  const spec = frameSpec(input);
  const tmp = await mkdtemp(join(tmpdir(), 'senka-frame-'));
  try {
    const files: string[] = [];
    const inputs: { image: number; mask?: number }[] = [];
    for (const [k, l] of spec.layers.entries()) {
      const name = /^[\p{L}\p{N} ._()-]+$/u.test(l.name) ? l.name : `layer ${k + 1}`;
      const sourceLabel = `${name} (layers[${k}].source)`;
      const source = await fetchSource(l.source, sourceLabel, tmp, files.length, deps);
      const size = await decode(source, tmp, sourceLabel);
      const image = files.push(source) - 1;
      if (l.mask === undefined) {
        inputs.push({ image });
        continue;
      }
      const maskLabel = `${name} (layers[${k}].mask)`;
      const mask = await fetchSource(l.mask, maskLabel, tmp, files.length, deps);
      const maskSize = await decode(mask, tmp, maskLabel);
      if (maskSize.width !== size.width || maskSize.height !== size.height) {
        throw new Error(`${maskLabel}: mask is ${maskSize.width}x${maskSize.height}; expected ${size.width}x${size.height} to match its source`);
      }
      inputs.push({ image, mask: files.push(mask) - 1 });
    }
    const staged = join(tmp, 'composite.png');
    const r = await run(
      ffmpeg(),
      ['-hide_banner', '-loglevel', 'error', '-xerror', '-y', ...files.flatMap((f) => ['-f', 'image2pipe', '-i', f]), '-filter_complex', filterGraph(spec, inputs), '-map', `[b${spec.layers.length}]`, '-frames:v', '1', staged],
      AbortSignal.timeout(FFMPEG_TIMEOUT_MS),
    ).catch(() => {
      throw new Error('composition could not run or timed out');
    });
    if (r.code !== 0) throw new Error(`composition failed (ffmpeg exit ${String(r.code)})`);
    const bytes = await readFile(staged).catch(() => null);
    if (bytes === null || bytes.length === 0) throw new Error('composition wrote no picture');
    const out = join(outDir, `frame-${randomUUID()}.png`);
    try {
      await mkdir(outDir, { recursive: true });
      await writeFile(out, bytes, { flag: 'wx' });
    } catch {
      throw new Error('the composed picture could not be saved');
    }
    return {
      path: out,
      width: spec.width,
      height: spec.height,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      layers: spec.layers.map((l) => ({ name: l.name, box: `x ${l.x}% y ${l.y}% w ${l.w}% h ${l.h}%`, masked: l.mask !== undefined, opacity: l.opacity })),
    };
  } finally {
    await rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
}

const THUMB = 32;

/** A picture decoded to a THUMB x THUMB grey grid, and its real size from ffmpeg's stream line. */
async function decode(path: string, tmp: string, label: string): Promise<{ grey: Buffer; width: number; height: number }> {
  const raw = join(tmp, `${randomUUID()}.grey`);
  const r = await run(ffmpeg(), ['-hide_banner', '-xerror', '-f', 'image2pipe', '-i', path, '-vf', `scale=${THUMB}:${THUMB},format=gray`, '-frames:v', '1', '-f', 'rawvideo', raw], AbortSignal.timeout(FFMPEG_TIMEOUT_MS)).catch(() => {
    throw new Error(`${label}: image decoder could not run or timed out`);
  });
  const size = /Stream #0:.*?\bVideo:.*?\b(\d{1,5})x(\d{1,5})\b/.exec(r.stderr);
  const grey = r.code === 0 ? await readFile(raw).catch(() => null) : null;
  if (grey === null || grey.length !== THUMB * THUMB || size === null) throw new Error(`${label}: the picture cannot be decoded`);
  return { grey, width: Number(size[1]), height: Number(size[2]) };
}

/** Hash the decoded RGBA pixels, so an unchanged image cannot pass by being re-encoded. */
async function pixelHash(path: string, tmp: string): Promise<string> {
  const out = join(tmp, `${randomUUID()}.hash`);
  const result = await run(
    ffmpeg(),
    ['-hide_banner', '-loglevel', 'error', '-xerror', '-f', 'image2pipe', '-i', path, '-map', '0:v:0', '-frames:v', '1', '-c:v', 'rawvideo', '-pix_fmt', 'rgba', '-f', 'hash', '-hash', 'sha256', out],
    AbortSignal.timeout(FFMPEG_TIMEOUT_MS),
  ).catch(() => null);
  const hash = result?.code === 0 ? await readFile(out, 'utf8').catch(() => '') : '';
  if (!/^SHA256=[0-9a-f]{64}$/i.test(hash.trim())) throw new Error('unchanged image check could not read the decoded pixels');
  return hash.trim();
}

type Decoded = Awaited<ReturnType<typeof decode>>;

/**
 * The same picture, whatever its address or encoding; the cheap comparisons go first.
 * shortcut: only a lossless copy is recognised, compare with a tolerance if a generator ever returns lossy ones.
 */
async function samePicture(a: string, da: Decoded, b: string, db: Decoded, tmp: string): Promise<boolean> {
  const [bytesA, bytesB] = await Promise.all([readFile(a), readFile(b)]);
  if (bytesA.equals(bytesB)) return true;
  if (da.width !== db.width || da.height !== db.height || !da.grey.equals(db.grey)) return false;
  const [hashA, hashB] = await Promise.all([pixelHash(a, tmp), pixelHash(b, tmp)]);
  return hashA === hashB;
}

export interface CheckProblem {
  readonly code: 'blank' | 'aspect' | 'unchanged' | 'earlier_render' | 'layout_drift' | 'layout_unverifiable';
  readonly reason: string;
}

export interface CheckResult {
  readonly ok: boolean;
  readonly width: number;
  readonly height: number;
  readonly problems: readonly CheckProblem[];
  /** Correlation of the coarse grey layout with the composite, -1..1, when one was given and it has any structure. */
  readonly layoutSimilarity?: number;
}

// shortcut: a 32x32 grey comparison catches a moved or replaced layout, not a changed label; the model's own view_media look does that.
const BLANK_STDDEV = 3;
const DRIFT_LIMIT = 0.4;

/** Pearson correlation of two equal grids; null when either is flat (no layout to compare). */
export function similarity(a: Buffer, b: Buffer): number | null {
  const n = a.length;
  const ma = a.reduce((s, v) => s + v, 0) / n;
  const mb = b.reduce((s, v) => s + v, 0) / n;
  let ab = 0, aa = 0, bb = 0;
  for (let i = 0; i < n; i++) {
    const da = a[i]! - ma, db = b[i]! - mb;
    ab += da * db; aa += da * da; bb += db * db;
  }
  return aa === 0 || bb === 0 ? null : ab / Math.sqrt(aa * bb);
}

/** Checks a rendered still. Throws (never passes) when the picture cannot be fetched or decoded. */
export async function checkFrame(input: Readonly<Record<string, unknown>>, deps: SourceDeps): Promise<CheckResult> {
  const image = input['image'];
  if (typeof image !== 'string' || image.trim() === '') throw new Error('image is required (the rendered still: an https url or a local path)');
  const aspect = input['aspect_ratio'];
  let wantedAspect: number | undefined;
  if (aspect !== undefined) {
    if (typeof aspect !== 'string' || !/^\d+(\.\d+)?:\d+(\.\d+)?$/.test(aspect)) {
      throw new Error('aspect_ratio must look like "16:9"');
    }
    const [width, height] = aspect.split(':').map(Number) as [number, number];
    wantedAspect = width / height;
    if (!Number.isFinite(wantedAspect) || wantedAspect <= 0) throw new Error('aspect_ratio must have a finite positive ratio');
  }
  const earlier = input['earlier'];
  if (earlier !== undefined && (!Array.isArray(earlier) || earlier.some((e) => typeof e !== 'string'))) throw new Error('earlier must be a list of urls');
  const composite = input['composite'];
  if (composite !== undefined && (typeof composite !== 'string' || composite.trim() === '')) throw new Error('composite must be the composed frame (a url or a local path)');

  const problems: CheckProblem[] = [];
  const before = ((earlier as string[] | undefined) ?? []).map((e) => e.trim());
  const known = before.includes(image.trim());
  if (known) problems.push({ code: 'earlier_render', reason: 'this url is an earlier render or input, not the new result' });
  const tmp = await mkdtemp(join(tmpdir(), 'senka-check-'));
  try {
    const file = await fetchSource(image.trim(), 'image', tmp, 0, deps);
    const got = await decode(file, tmp, 'image');
    const n = got.grey.length;
    const mean = got.grey.reduce((s, v) => s + v, 0) / n;
    const sd = Math.sqrt(got.grey.reduce((s, v) => s + (v - mean) ** 2, 0) / n);
    if (sd < BLANK_STDDEV) problems.push({ code: 'blank', reason: `the picture is one flat tone (spread ${sd.toFixed(1)})` });
    if (wantedAspect !== undefined) {
      const actualAspect = got.width / got.height;
      if (Math.abs(actualAspect - wantedAspect) / wantedAspect > 0.03) problems.push({ code: 'aspect', reason: `${got.width}x${got.height} is not ${aspect}` });
    }
    // A generator can hand back an earlier result at a new address: compare the pictures, not only the urls.
    for (const [i, e] of known ? [] : before.entries()) {
      const label = `earlier[${i}]`;
      const efile = await fetchSource(e, label, tmp, 2 + i, deps);
      if (!(await samePicture(file, got, efile, await decode(efile, tmp, label), tmp))) continue;
      problems.push({ code: 'earlier_render', reason: `the result has the same pixels as ${label}: an earlier render or input came back, not a new one` });
      break;
    }
    let layoutSimilarity: number | undefined;
    if (typeof composite === 'string') {
      const cfile = await fetchSource(composite.trim(), 'composite', tmp, 1, deps);
      const c = await decode(cfile, tmp, 'composite');
      if (await samePicture(file, got, cfile, c, tmp)) problems.push({ code: 'unchanged', reason: 'the result has the same pixels as the composite: nothing was rendered' });
      const r = similarity(got.grey, c.grey);
      if (r === null) {
        problems.push({ code: 'layout_unverifiable', reason: 'one of the pictures has no measurable layout to compare' });
      } else {
        layoutSimilarity = Math.round(r * 100) / 100;
        if (r < DRIFT_LIMIT) problems.push({ code: 'layout_drift', reason: `the picture keeps the composed layout only ${layoutSimilarity} (need ${DRIFT_LIMIT}): layers moved or were replaced` });
      }
    }
    return { ok: problems.length === 0, width: got.width, height: got.height, problems, ...(layoutSimilarity !== undefined ? { layoutSimilarity } : {}) };
  } finally {
    await rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
}
