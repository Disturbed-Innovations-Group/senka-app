/**
 * The app icon, made from the Senka logo rather than drawn.
 *
 * Source: web/senka.png, the supplied logo the page already uses (commit
 * 28bc725). Until 2026-10-10 this file drew its own mark -- a blue ring from
 * the Fable OS days -- so the window and its shortcuts kept the old icon long
 * after the page had the real one. One source now: change the logo, and the
 * next install or update (scripts/install.ps1 runs this every time) carries it
 * to the window too.
 *
 * The logo is 512x512; a Windows .ico holds at most 256x256, so it is drawn
 * smaller here: decoded, sampled down onto a dark square, encoded again (see
 * render() for why the square). No image library: this repo
 * refuses to pull a binary it cannot read, and an icon is not worth an
 * exception.
 */

import { deflateSync, inflateSync } from 'node:zlib';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const SOURCE = join(here, '..', 'web', 'senka.png');
const SIZE = 256;

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/**
 * Decode an 8-bit RGBA, non-interlaced PNG into raw pixels. Anything else
 * throws with what it found: a re-exported logo in another format must stop
 * the build loudly, not produce a garbled icon.
 */
function decode(file) {
  const buf = readFileSync(file);
  if (!buf.subarray(0, 8).equals(SIGNATURE)) throw new Error(`${file} is not a PNG`);
  let width = 0;
  let height = 0;
  const idat = [];
  for (let o = 8; o < buf.length; ) {
    const len = buf.readUInt32BE(o);
    const type = buf.toString('ascii', o + 4, o + 8);
    const data = buf.subarray(o + 8, o + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      const [depth, colour, , , interlace] = data.subarray(8, 13);
      if (depth !== 8 || colour !== 6 || interlace !== 0) {
        throw new Error(`${file}: need 8-bit RGBA without interlace, found depth ${depth}, colour type ${colour}, interlace ${interlace}`);
      }
    } else if (type === 'IDAT') {
      idat.push(data);
    }
    o += 12 + len;
  }
  if (width === 0 || idat.length === 0) throw new Error(`${file}: no IHDR or no image data`);

  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * 4;
  // Short data would read as undefined -> 0, a silently blank bottom edge.
  if (raw.length < height * (stride + 1)) {
    throw new Error(`${file}: image data is ${raw.length} bytes, its header needs ${height * (stride + 1)}`);
  }
  const px = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let x = 0; x < stride; x++) {
      const a = x >= 4 ? px[y * stride + x - 4] : 0;
      const b = y > 0 ? px[(y - 1) * stride + x] : 0;
      const c = x >= 4 && y > 0 ? px[(y - 1) * stride + x - 4] : 0;
      let v;
      switch (filter) {
        case 0: v = line[x]; break;
        case 1: v = line[x] + a; break;
        case 2: v = line[x] + b; break;
        case 3: v = line[x] + ((a + b) >> 1); break;
        case 4: {
          const p = a + b - c;
          const pa = Math.abs(p - a);
          const pb = Math.abs(p - b);
          const pc = Math.abs(p - c);
          v = line[x] + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
          break;
        }
        default: throw new Error(`${file}: unknown PNG filter ${filter} on row ${y}`);
      }
      px[y * stride + x] = v & 0xff;
    }
  }
  return { width, height, px };
}

/**
 * The logo is a white mark on transparency: right on the page's dark panel,
 * invisible on a light taskbar or desktop. So it sits on the panel colour, in
 * a rounded square, with room around it -- the shape the old drawn icon had.
 */
const BG = [37, 37, 38]; // #252526, the panel colour
const RADIUS = 44; // corner radius of the square, in icon pixels
const MARK = 196; // the logo's size inside the 256 square
const GRID = 4; // samples per axis per pixel: 16 per pixel, for smooth edges

/** Is (x, y) inside the rounded square? Coordinates in icon pixels. */
function inSquare(x, y) {
  const cx = Math.min(Math.max(x, RADIUS), SIZE - RADIUS);
  const cy = Math.min(Math.max(y, RADIUS), SIZE - RADIUS);
  return (x - cx) ** 2 + (y - cy) ** 2 <= RADIUS ** 2;
}

/**
 * Draw the icon: each pixel averages GRID x GRID samples, both of the square
 * (its anti-aliased edge) and of the logo (a downscale by area). Logo colour
 * is weighted by its alpha, so transparent pixels do not pull its edge grey.
 */
function render(logo) {
  const out = Buffer.alloc(SIZE * SIZE * 4);
  const offset = (SIZE - MARK) / 2;
  const scale = logo.width / MARK;
  for (let y = 0; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) {
      let cover = 0;
      let r = 0, g = 0, b = 0, a = 0;
      for (let sy = 0; sy < GRID; sy++) {
        for (let sx = 0; sx < GRID; sx++) {
          const px = x + (sx + 0.5) / GRID;
          const py = y + (sy + 0.5) / GRID;
          if (!inSquare(px, py)) continue;
          cover++;
          const lx = Math.floor((px - offset) * scale);
          const ly = Math.floor((py - offset) * scale);
          if (lx < 0 || ly < 0 || lx >= logo.width || ly >= logo.height) continue;
          const i = (ly * logo.width + lx) * 4;
          const al = logo.px[i + 3];
          r += logo.px[i] * al;
          g += logo.px[i + 1] * al;
          b += logo.px[i + 2] * al;
          a += al;
        }
      }
      if (cover === 0) continue;
      // The logo over the panel colour, inside the covered part of the pixel.
      const la = a / (cover * 255);
      const o = (y * SIZE + x) * 4;
      for (let c = 0; c < 3; c++) {
        const mark = a > 0 ? [r, g, b][c] / a : 0;
        out[o + c] = Math.round(mark * la + BG[c] * (1 - la));
      }
      out[o + 3] = Math.round((cover / (GRID * GRID)) * 255);
    }
  }
  return { width: SIZE, height: SIZE, px: out };
}

/** One PNG chunk: length, type, payload, CRC32. */
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body) >>> 0);
  return Buffer.concat([len, body, crc]);
}

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(buf) {
  let c = -1;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return c ^ -1;
}

/** Straight-alpha RGBA, each row prefixed with filter byte 0. */
function encode({ width, height, px }) {
  const rows = [];
  for (let y = 0; y < height; y++) {
    rows.push(Buffer.from([0]), px.subarray(y * width * 4, (y + 1) * width * 4));
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // colour type: RGBA
  // 10..12 stay zero: deflate, no filter method, no interlace.
  return Buffer.concat([
    SIGNATURE,
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(Buffer.concat(rows), { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const logo = decode(SOURCE);
if (logo.width !== logo.height || logo.width < MARK) {
  throw new Error(`${SOURCE} must be square and at least ${MARK}px; it is ${logo.width}x${logo.height}`);
}
const png = encode(render(logo));

// The same image as an .ico, for the desktop and Start menu shortcuts that
// scripts/install.ps1 makes: a .lnk takes its icon from an .ico or an .exe,
// never a .png. An .ico may carry a PNG as its single image (Vista and later),
// so this is a 22-byte header in front of the same bytes. Both are built
// before either is written, so a failure cannot leave one old and one new.
const ico = Buffer.alloc(22);
ico.writeUInt16LE(0, 0); // reserved
ico.writeUInt16LE(1, 2); // type: icon
ico.writeUInt16LE(1, 4); // one image
ico[6] = 0; // width 256 is written as 0
ico[7] = 0; // height 256 is written as 0
ico[8] = 0; // no palette
ico[9] = 0; // reserved
ico.writeUInt16LE(1, 10); // colour planes
ico.writeUInt16LE(32, 12); // bits per pixel
ico.writeUInt32LE(png.length, 14);
ico.writeUInt32LE(22, 18); // the image starts right after this header
const icoBytes = Buffer.concat([ico, png]);

const out = join(here, 'icon.png');
const icoOut = join(here, 'icon.ico');
writeFileSync(out, png);
writeFileSync(icoOut, icoBytes);
console.log(`wrote ${out} (${png.length} bytes, from ${SOURCE})`);
console.log(`wrote ${icoOut} (${icoBytes.length} bytes)`);
