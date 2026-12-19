/**
 * Only the marked places change (owner, 2026-12-18: "original ostane sačuvan, a menjaju se samo
 * obeležena mesta"). An image model redraws the whole photograph; this takes its pixels inside
 * the marked polygons and every other pixel from the person's own picture, into a NEW file.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { ffmpeg } from './media.ts';

export type Point = readonly [number, number];

function run(args: readonly string[], input?: Buffer): Promise<{ out: Buffer; err: string }> {
  return new Promise((resolve, reject) => {
    const c = spawn(ffmpeg(), ['-hide_banner', ...args], { windowsHide: true });
    const out: Buffer[] = [];
    let err = '';
    c.stdout.on('data', (d: Buffer) => out.push(d));
    c.stderr.on('data', (d: Buffer) => { if (err.length < 64_000) err += d.toString(); });
    c.on('error', reject);
    c.stdin.on('error', () => undefined);
    c.on('close', () => resolve({ out: Buffer.concat(out), err }));
    c.stdin.end(input);
  });
}

async function sizeOf(file: string): Promise<{ w: number; h: number }> {
  const m = /Video:.*?\b(\d{2,5})x(\d{2,5})\b/.exec((await run(['-i', file])).err);
  if (m === null) throw new Error(`${file} is not a picture that can be read`);
  return { w: Number(m[1]), h: Number(m[2]) };
}

async function pixels(file: string, w: number, h: number): Promise<Buffer> {
  // noautorotate: the size above is the stored one, and both must agree.
  const r = await run(['-loglevel', 'error', '-noautorotate', '-i', file, '-frames:v', '1', '-vf', `scale=${w}:${h}:flags=lanczos`, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']);
  if (r.out.length !== w * h * 3) throw new Error(`${file} could not be read: ${r.err.trim().slice(-200)}`);
  return r.out;
}

/** 0..1 per pixel: 1 well inside a polygon, falling to 0 at its edge over `feather` pixels; 0 everywhere outside. */
export function maskOf(polygons: readonly (readonly Point[])[], w: number, h: number, feather: number): Float32Array {
  const m = new Float32Array(w * h);
  for (const poly of polygons) {
    for (let y = 0; y < h; y++) {
      const cuts: number[] = [];
      for (let i = 0; i < poly.length; i++) {
        const [x1, y1] = poly[i]!;
        const [x2, y2] = poly[(i + 1) % poly.length]!;
        const cy = y + 0.5;
        if (y1 <= cy !== y2 <= cy) cuts.push(x1 + ((cy - y1) / (y2 - y1)) * (x2 - x1));
      }
      cuts.sort((a, b) => a - b);
      for (let i = 0; i + 1 < cuts.length; i += 2) for (let x = Math.max(0, Math.ceil(cuts[i]! - 0.5)); x < w && x + 0.5 <= cuts[i + 1]!; x++) m[y * w + x] = 1;
    }
  }
  if (feather < 1) return m;
  // Distance to the nearest pixel outside, two passes (city-block); the picture's own border is not an edge.
  const d = new Float32Array(w * h);
  for (let i = 0; i < d.length; i++) d[i] = m[i] === 0 ? 0 : feather + 1;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const i = y * w + x; if (x > 0) d[i] = Math.min(d[i]!, d[i - 1]! + 1); if (y > 0) d[i] = Math.min(d[i]!, d[i - w]! + 1); }
  for (let y = h - 1; y >= 0; y--) for (let x = w - 1; x >= 0; x--) { const i = y * w + x; if (x < w - 1) d[i] = Math.min(d[i]!, d[i + 1]! + 1); if (y < h - 1) d[i] = Math.min(d[i]!, d[i + w]! + 1); }
  for (let i = 0; i < d.length; i++) m[i] = Math.min(1, d[i]! / (feather + 1));
  return m;
}

export function polygonsOf(raw: unknown): Point[][] {
  const ok = Array.isArray(raw) && raw.length > 0 && raw.every((p) => Array.isArray(p) && p.length >= 3 && p.every((q) => Array.isArray(q) && q.length === 2 && q.every((v) => typeof v === 'number' && Number.isFinite(v))));
  if (!ok) throw new Error('`regions` is a list of polygons, each at least three [x, y] points in the original picture\'s pixels');
  return raw as Point[][];
}

const hashOf = async (f: string): Promise<string> => createHash('sha256').update(await readFile(f)).digest('hex');

/** `out` is written new; the original is only read, and that is checked. */
export async function keepOriginal(o: { readonly original: string; readonly result: string; readonly regions: readonly (readonly Point[])[]; readonly out: string; readonly feather?: number }): Promise<{ w: number; h: number; changedShare: number; changedOutside: number }> {
  if (await stat(o.out).then(() => true, () => false)) throw new Error(`${o.out} already exists`);
  const before = await hashOf(o.original);
  const { w, h } = await sizeOf(o.original);
  const r = await sizeOf(o.result);
  if (Math.abs(r.w / r.h / (w / h) - 1) > 0.02) throw new Error(`the result is ${r.w}x${r.h} and the original ${w}x${h}: not the same frame, so places cannot be carried over. Crop it to the original's frame first or render in its aspect ratio.`);
  const [a, b] = await Promise.all([pixels(o.original, w, h), pixels(o.result, w, h)]);
  const m = maskOf(o.regions, w, h, Math.min(60, Math.max(0, Math.round(o.feather ?? 6))));
  const c = Buffer.from(a);
  let marked = 0;
  for (let i = 0; i < m.length; i++) {
    const k = m[i]!;
    if (k === 0) continue;
    marked++;
    for (let j = i * 3; j < i * 3 + 3; j++) c[j] = Math.round(a[j]! * (1 - k) + b[j]! * k);
  }
  const w1 = await run(['-loglevel', 'error', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', `${w}x${h}`, '-i', '-', '-frames:v', '1', '-n', o.out], c);
  // Read back from the file, not from the buffer that was sent.
  const saved = await pixels(o.out, w, h).catch((e: unknown) => { throw new Error(`not written: ${w1.err.trim().slice(-200) || String(e)}`); });
  let changedOutside = 0;
  for (let i = 0; i < m.length; i++) if (m[i] === 0 && (saved[i * 3] !== a[i * 3] || saved[i * 3 + 1] !== a[i * 3 + 1] || saved[i * 3 + 2] !== a[i * 3 + 2])) changedOutside++;
  if (changedOutside > 0) throw new Error(`${changedOutside} pixels outside the marked places changed`);
  if ((await hashOf(o.original)) !== before) throw new Error('the original file changed while it was read');
  return { w, h, changedShare: marked / m.length, changedOutside };
}
