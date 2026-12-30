/**
 * A QR code as SVG, for the phone's address in Settings -> Phone (phone-door.ts).
 * Bytes, error correction M, versions 1-10 (up to 213 bytes; the address is about 110).
 * Written out here because it is one page of arithmetic and the alternative is a dependency.
 * ISO/IEC 18004: the numbers below are its tables.
 */

/** Per version: [error correction bytes per block, blocks of the first size, data bytes in each, blocks one byte longer]. */
const M: readonly (readonly [number, number, number, number])[] = [
  [10, 1, 16, 0], [16, 1, 28, 0], [26, 1, 44, 0], [18, 2, 32, 0], [24, 2, 43, 0],
  [16, 4, 27, 0], [18, 4, 31, 0], [22, 2, 38, 2], [22, 3, 36, 2], [26, 4, 43, 1],
];
const ALIGN: readonly (readonly number[])[] = [[], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34], [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50]];

const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
for (let i = 0, x = 1; i < 255; i++) {
  EXP[i] = x;
  EXP[i + 255] = x;
  LOG[x] = i;
  x = (x << 1) ^ (x & 128 ? 0x11d : 0);
}
const mul = (a: number, b: number): number => (a === 0 || b === 0 ? 0 : EXP[LOG[a]! + LOG[b]!]!);

/** Reed-Solomon: the `n` check bytes of one block. */
function check(data: readonly number[], n: number): number[] {
  let gen = [1];
  for (let i = 0; i < n; i++) {
    const next = [...gen, 0];
    gen.forEach((g, j) => (next[j + 1] = next[j + 1]! ^ mul(g, EXP[i]!)));
    gen = next;
  }
  const rem = [...data, ...new Array<number>(n).fill(0)];
  for (let i = 0; i < data.length; i++) {
    const f = rem[i]!;
    if (f !== 0) gen.forEach((g, j) => (rem[i + j] = rem[i + j]! ^ mul(g, f)));
  }
  return rem.slice(data.length);
}

const MASKS: readonly ((r: number, c: number) => boolean)[] = [
  (r, c) => (r + c) % 2 === 0,
  (r) => r % 2 === 0,
  (_, c) => c % 3 === 0,
  (r, c) => (r + c) % 3 === 0,
  (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
  (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
  (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
  (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
];

/** The remainder of `v` shifted by the generator's degree: format and version bits. */
function bch(v: number, gen: number): number {
  const deg = 31 - Math.clz32(gen);
  let d = v << deg;
  while (d !== 0 && 31 - Math.clz32(d) >= deg) d ^= gen << (31 - Math.clz32(d) - deg);
  return (v << deg) | d;
}

/** The code's squares, dark = true, without the quiet border. Throws when the text is too long. */
export function qrMatrix(text: string): boolean[][] {
  const bytes = [...Buffer.from(text, 'utf8')];
  const at = M.findIndex(([, a, n, b], i) => 4 + (i < 9 ? 8 : 16) + bytes.length * 8 <= (a * n + b * (n + 1)) * 8);
  if (at === -1) throw new Error('too long for a QR code');
  const [ec, short, len, long] = M[at]!;
  const version = at + 1;
  const total = short * len + long * (len + 1);

  let bits = '0100' + bytes.length.toString(2).padStart(version < 10 ? 8 : 16, '0') + bytes.map((b) => b.toString(2).padStart(8, '0')).join('');
  bits += '0'.repeat(Math.min(4, total * 8 - bits.length));
  bits += '0'.repeat((8 - (bits.length % 8)) % 8);
  const data = bits.match(/.{8}/g)!.map((b) => parseInt(b, 2));
  for (let i = 0; data.length < total; i++) data.push(i % 2 === 0 ? 0xec : 0x11);

  const blocks: number[][] = [];
  for (let i = 0, from = 0; i < short + long; i++) {
    const n = len + (i < short ? 0 : 1);
    blocks.push(data.slice(from, from + n));
    from += n;
  }
  const checks = blocks.map((b) => check(b, ec));
  const out: number[] = [];
  for (let i = 0; i <= len; i++) for (const b of blocks) if (i < b.length) out.push(b[i]!);
  for (let i = 0; i < ec; i++) for (const c of checks) out.push(c[i]!);

  const size = 17 + 4 * version;
  // undefined = still free for data; the fixed patterns go in first.
  const m: (boolean | undefined)[][] = Array.from({ length: size }, () => new Array<boolean | undefined>(size).fill(undefined));
  const put = (r: number, c: number, v: boolean): void => {
    if (r >= 0 && c >= 0 && r < size && c < size) m[r]![c] = v;
  };
  for (const [r0, c0] of [[0, 0], [0, size - 7], [size - 7, 0]] as const) {
    for (let r = -1; r <= 7; r++) for (let c = -1; c <= 7; c++) {
      const d = Math.max(Math.abs(r - 3), Math.abs(c - 3));
      put(r0 + r, c0 + c, d !== 2 && d !== 4);
    }
  }
  const mid = ALIGN[at]!;
  for (const r of mid) for (const c of mid) {
    if (m[r]![c] !== undefined) continue;
    for (let y = -2; y <= 2; y++) for (let x = -2; x <= 2; x++) put(r + y, c + x, Math.max(Math.abs(y), Math.abs(x)) !== 1);
  }
  for (let i = 8; i < size - 8; i++) {
    put(6, i, i % 2 === 0);
    put(i, 6, i % 2 === 0);
  }
  put(size - 8, 8, true);
  const format = (mask: number): void => {
    // M is level 0; 0x5412 keeps an all-zero format from looking blank.
    const f = bch(mask, 0x537) ^ 0x5412;
    for (let i = 0; i < 15; i++) {
      const v = ((f >> i) & 1) === 1;
      put(i < 6 ? i : i < 8 ? i + 1 : size - 15 + i, 8, v);
      put(8, i < 8 ? size - 1 - i : i < 9 ? 7 : 14 - i, v);
    }
  };
  format(0);
  if (version >= 7) {
    const v = bch(version, 0x1f25);
    for (let i = 0; i < 18; i++) {
      const on = ((v >> i) & 1) === 1;
      put(Math.floor(i / 3), size - 11 + (i % 3), on);
      put(size - 11 + (i % 3), Math.floor(i / 3), on);
    }
  }

  const free: (readonly [number, number])[] = [];
  for (let right = size - 1, up = true; right > 0; right -= 2, up = !up) {
    if (right === 6) right--;
    for (let i = 0; i < size; i++) {
      const r = up ? size - 1 - i : i;
      for (const c of [right, right - 1]) if (m[r]![c] === undefined) free.push([r, c]);
    }
  }
  const stream = out.map((b) => b.toString(2).padStart(8, '0')).join('');
  let best: boolean[][] = [];
  let least = Infinity;
  MASKS.forEach((mask, k) => {
    format(k);
    free.forEach(([r, c], i) => (m[r]![c] = (stream[i] === '1') !== mask(r, c)));
    const p = penalty(m as boolean[][]);
    if (p < least) {
      least = p;
      best = (m as boolean[][]).map((row) => [...row]);
    }
  });
  return best;
}

/** How hard this mask is to scan (the standard's four rules); the lowest is used. */
function penalty(m: readonly (readonly boolean[])[]): number {
  const n = m.length;
  let p = 0;
  const lines = [...m, ...m.map((_, c) => m.map((row) => row[c]!))].map((l) => l.map((v) => (v ? '1' : '0')).join(''));
  for (const l of lines) {
    for (const run of l.match(/1{5,}|0{5,}/g) ?? []) p += run.length - 2;
    for (let i = 0; i + 11 <= n; i++) if (/^(?:10111010000|00001011101)$/.test(l.slice(i, i + 11))) p += 40;
  }
  for (let r = 1; r < n; r++) for (let c = 1; c < n; c++) if (m[r]![c] === m[r - 1]![c] && m[r]![c] === m[r]![c - 1] && m[r]![c] === m[r - 1]![c - 1]) p += 3;
  const dark = m.flat().filter(Boolean).length;
  return p + Math.floor(Math.abs((dark * 100) / (n * n) - 50) / 5) * 10;
}

/** Dark on white whatever the theme: a scanner needs the contrast and the four empty squares around it. */
export function qrSvg(text: string): string {
  const m = qrMatrix(text);
  const n = m.length + 8;
  const d = m.flatMap((row, r) => row.flatMap((v, c) => (v ? [`M${c + 4} ${r + 4}h1v1h-1z`] : []))).join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${n} ${n}" shape-rendering="crispEdges"><path fill="#fff" d="M0 0h${n}v${n}H0z"/><path fill="#000" d="${d}"/></svg>`;
}
