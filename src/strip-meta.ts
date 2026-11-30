/**
 * Hidden metadata out of a picture or clip before it leaves this machine for
 * the app (run_in_copilot). The owner's rule (2026-11-18): GPS, phone model and
 * capture time never travel, from a pasted photo or a local file alike.
 *
 * Images are rewritten chunk by chunk, pixels untouched: only the chunks a
 * decoder needs (and the colour profile) are kept. Anything that cannot be
 * parsed is REFUSED, never sent as it was -- failing closed is the point.
 */

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ffmpeg, run } from './media.ts';

/** The real type from the first bytes, never from the file name. */
export function sniffMedia(b: Buffer): string | null {
  if (b.length >= 8 && b.readUInt32BE(0) === 0x89504e47) return 'image/png';
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length >= 6 && /^GIF8[79]a$/.test(b.toString('latin1', 0, 6))) return 'image/gif';
  if (b.length >= 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  if (b.length >= 4 && b.readUInt32BE(0) === 0x1a45dfa3) return 'video/webm';
  if (b.length >= 12 && b.toString('latin1', 4, 8) === 'ftyp') return b.toString('latin1', 8, 10) === 'qt' ? 'video/quicktime' : 'video/mp4';
  return null;
}

const bad = (what: string): never => { throw new Error(`cannot strip metadata: ${what}`); };

function stripJpeg(b: Buffer): Buffer {
  const out: Buffer[] = [b.subarray(0, 2)];
  let p = 2;
  while (p < b.length) {
    if (b[p] !== 0xff) bad('JPEG marker expected');
    const m = b[p + 1] ?? bad('truncated JPEG');
    if (m === 0xff) { p++; continue; } // fill byte
    if (m === 0xd9) { out.push(b.subarray(p, p + 2)); return Buffer.concat(out); } // EOI: anything appended after it (a motion-photo clip) is dropped
    if (m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { out.push(b.subarray(p, p + 2)); p += 2; continue; }
    if (p + 4 > b.length) bad('truncated JPEG');
    const len = b.readUInt16BE(p + 2);
    const end = p + 2 + len;
    if (len < 2 || end > b.length) bad('JPEG segment length');
    const body = b.subarray(p + 4, end);
    if (m === 0xe0 && body.toString('latin1', 0, 5) === 'JFIF\0' && body.length >= 14) {
      // JFIF kept without its embedded thumbnail.
      const jfif = Buffer.from(body.subarray(0, 14));
      jfif[12] = 0; jfif[13] = 0;
      const head = Buffer.from([0xff, 0xe0, 0, 16]);
      out.push(head, jfif);
    } else if ((m >= 0xe0 && m <= 0xef) || m === 0xfe) {
      // APPn and COM: EXIF, XMP, MPF (extra pictures), maker notes, comments. Only the colour data stays.
      const keep = (m === 0xe2 && body.toString('latin1', 0, 12) === 'ICC_PROFILE\0') || (m === 0xee && body.toString('latin1', 0, 5) === 'Adobe');
      if (keep) out.push(b.subarray(p, end));
    } else {
      out.push(b.subarray(p, end));
    }
    p = end;
    if (m === 0xda) {
      // Entropy-coded scan: runs to the next marker that is not a stuffed 00 or a restart.
      let q = p;
      while (q + 1 < b.length && !(b[q] === 0xff && b[q + 1] !== 0x00 && !((b[q + 1] ?? 0) >= 0xd0 && (b[q + 1] ?? 0) <= 0xd7))) q++;
      if (q + 1 >= b.length) bad('JPEG has no end marker');
      out.push(b.subarray(p, q));
      p = q;
    }
  }
  return bad('JPEG has no end marker');
}

const PNG_KEEP = new Set(['IHDR', 'PLTE', 'IDAT', 'IEND', 'tRNS', 'gAMA', 'cHRM', 'sRGB', 'iCCP', 'sBIT', 'bKGD', 'pHYs', 'cICP', 'acTL', 'fcTL', 'fdAT']);

function stripPng(b: Buffer): Buffer {
  const out: Buffer[] = [b.subarray(0, 8)];
  let p = 8;
  while (p + 12 <= b.length) {
    const len = b.readUInt32BE(p);
    const type = b.toString('latin1', p + 4, p + 8);
    const end = p + 12 + len;
    if (end > b.length) bad('PNG chunk length');
    if (PNG_KEEP.has(type)) out.push(b.subarray(p, end));
    if (type === 'IEND') return Buffer.concat(out);
    p = end;
  }
  return bad('PNG has no IEND');
}

const WEBP_KEEP = new Set(['VP8 ', 'VP8L', 'VP8X', 'ALPH', 'ANIM', 'ANMF', 'ICCP']);

function stripWebp(b: Buffer): Buffer {
  const out: Buffer[] = [];
  let p = 12;
  const riffEnd = Math.min(b.length, 8 + b.readUInt32LE(4));
  while (p + 8 <= riffEnd) {
    const id = b.toString('latin1', p, p + 4);
    const len = b.readUInt32LE(p + 4);
    const end = p + 8 + len + (len & 1);
    if (p + 8 + len > riffEnd) bad('WebP chunk length');
    if (WEBP_KEEP.has(id)) {
      const chunk = Buffer.from(b.subarray(p, Math.min(end, riffEnd)));
      if (id === 'VP8X' && chunk.length > 8) chunk[8] = (chunk[8] ?? 0) & ~0x0c; // EXIF and XMP flags off
      out.push(chunk);
    }
    p = end;
  }
  const body = Buffer.concat(out);
  const head = Buffer.alloc(12);
  head.write('RIFF', 0, 'latin1');
  head.writeUInt32LE(body.length + 4, 4);
  head.write('WEBP', 8, 'latin1');
  return Buffer.concat([head, body]);
}

function stripGif(b: Buffer): Buffer {
  const at = (i: number): number => b[i] ?? bad('truncated GIF');
  const subBlocksEnd = (i: number): number => { while (at(i) !== 0) i += at(i) + 1; return i + 1; };
  const flags = at(10);
  let p = 13 + (flags & 0x80 ? 3 * 2 ** ((flags & 7) + 1) : 0);
  const out: Buffer[] = [b.subarray(0, p)];
  for (;;) {
    const kind = at(p);
    if (kind === 0x3b) { out.push(b.subarray(p, p + 1)); return Buffer.concat(out); }
    if (kind === 0x2c) {
      const lf = at(p + 9);
      const data = p + 10 + (lf & 0x80 ? 3 * 2 ** ((lf & 7) + 1) : 0);
      const end = subBlocksEnd(data + 1);
      out.push(b.subarray(p, end));
      p = end;
    } else if (kind === 0x21) {
      const label = at(p + 1);
      const end = subBlocksEnd(p + 2);
      const app = label === 0xff ? b.toString('latin1', p + 3, p + 14) : '';
      // Comments and application blocks (XMP lives there) go; frame timing and the loop count stay.
      if (label === 0xf9 || label === 0x01 || app === 'NETSCAPE2.0' || app === 'ANIMEXTS1.0') out.push(b.subarray(p, end));
      p = end;
    } else {
      bad('GIF block');
    }
  }
}

/** A clip remuxed without its container and stream tags (location, device, dates). Needs ffmpeg; without it the clip is refused. */
async function stripVideo(b: Buffer, mime: string, signal?: AbortSignal): Promise<Buffer> {
  const dir = await mkdtemp(join(tmpdir(), 'senka-strip-'));
  try {
    const src = join(dir, 'in');
    const ext = mime === 'video/webm' ? 'webm' : mime === 'video/quicktime' ? 'mov' : 'mp4';
    const dst = join(dir, `out.${ext}`);
    await writeFile(src, b);
    const r = await run(ffmpeg(), ['-hide_banner', '-loglevel', 'error', '-i', src, '-map', '0', '-map_metadata', '-1', '-map_metadata:s', '-1',
      '-map_chapters', '-1', '-c', 'copy', '-fflags', '+bitexact', '-y', dst], signal);
    if (r.code !== 0) bad(`ffmpeg: ${r.stderr.trim().slice(-200)}`);
    return await readFile(dst);
  } finally {
    // A leftover here is a copy of the owner's clip in %TEMP%: said, not swallowed.
    await rm(dir, { recursive: true, force: true }).catch((e: unknown) => console.error(`strip-meta: could not remove ${dir}: ${String(e)}`));
  }
}

/** The same picture or clip without hidden metadata, and its sniffed type. Throws when it cannot be made clean. */
export async function stripMetadata(b: Buffer, signal?: AbortSignal): Promise<{ mime: string; bytes: Buffer }> {
  const mime = sniffMedia(b) ?? bad('not a PNG, JPEG, WebP, GIF, MP4, WebM or MOV file');
  const bytes = mime === 'image/jpeg' ? stripJpeg(b)
    : mime === 'image/png' ? stripPng(b)
    : mime === 'image/webp' ? stripWebp(b)
    : mime === 'image/gif' ? stripGif(b)
    : await stripVideo(b, mime, signal);
  return { mime, bytes };
}
