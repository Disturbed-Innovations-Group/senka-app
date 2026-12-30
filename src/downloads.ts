/**
 * The ONE place files saved for the owner go (owner, 2026-11-16: "sve da se
 * čuva na jednom mestu ... po datumima ... da može lako da se nađe"):
 *
 *   <senka>/downloads/<YYYY-MM-DD>/<session-title>-<id8>/
 *
 * Day first, then session: a day's work is one folder to open, and inside it
 * each session that saved something has its own. A place the person names
 * explicitly wins -- that is the worker's rule (agent-loop.ts downloadsRule),
 * and policy.ts lets writes land here without widening anything else.
 *
 * Not for scratch: caches, locks, CLI homes and throwaway scripts stay in
 * the temp folder, where they are cleaned up.
 */
import { realpathSync } from 'node:fs';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { mkdir, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { newToken } from './auth.ts';
import { slug } from './copilot-work.ts';
import { localDay } from './journal.ts';

/**
 * `<senka>/downloads`, beside the REAL state folder: the live worktree's
 * `state` is a junction to the main checkout's, so the live Senka and the
 * owner's checkout name the same downloads folder, while the preview (its own
 * state) gets its own.
 */
export function downloadsRoot(stateRoot: string): string {
  let real = resolve(stateRoot);
  try {
    real = realpathSync.native(real);
  } catch {
    // Not created yet (a fresh install): the folder as written.
  }
  return join(dirname(real), 'downloads');
}

/**
 * This session's folder for `now`'s day. Not created here -- a session that
 * saves nothing leaves no empty folder; the write tool makes it, bash says
 * `mkdir -p`. A folder already made today for this session is reused even
 * after a rename, so one session is one folder a day.
 */
export async function downloadsDir(root: string, session: { readonly id: string; readonly title?: string }, now: Date = new Date()): Promise<string> {
  const day = join(root, localDay(now));
  const tail = session.id.slice(0, 8);
  const made = (await readdir(day).catch(() => [] as string[])).find((n) => n === tail || n.endsWith(`-${tail}`));
  if (made !== undefined) return join(day, made);
  const name = slug(session.title ?? '');
  return join(day, name === '' ? tail : `${name}-${tail}`);
}

/**
 * Every day's folder of one session, oldest first: work that goes on over
 * several days keeps saving into the folder it began in (2026-12-01: seven
 * renders saved into a folder two days old were never shown).
 */
export async function sessionDirs(root: string, id: string): Promise<string[]> {
  const tail = id.slice(0, 8);
  const out: string[] = [];
  for (const day of (await readdir(root).catch(() => [] as string[])).filter((d) => /^\d{4}-\d\d-\d\d$/.test(d)).sort())
    for (const n of await readdir(join(root, day)).catch(() => [] as string[])) if (n === tail || n.endsWith(`-${tail}`)) out.push(join(root, day, n));
  return out;
}

/**
 * This installation's own key for file addresses, made once and kept in `state/file-key`.
 * Until 2026-12-29 the access token was the key, so every Senka without a token signed
 * with '' -- the same signature on every computer.
 */
export async function loadFileKey(stateRoot: string): Promise<string> {
  const file = join(stateRoot, 'file-key');
  const have = await readFile(file, 'utf8').then(
    (s) => s.trim(),
    (e: NodeJS.ErrnoException) => {
      if (e.code === 'ENOENT') return '';
      throw e;
    },
  );
  if (have.length >= 32) return have;
  const made = newToken();
  await mkdir(stateRoot, { recursive: true });
  await writeFile(`${file}.tmp`, `${made}
`, { encoding: 'utf8', mode: 0o600 });
  await rename(`${file}.tmp`, file);
  return made;
}

/** Where Senka serves a saved file from (daemon.ts), and how an address is signed. */
export const DL_PREFIX = '/dl/';
const sign = (secret: string, rel: string): string => createHmac('sha256', secret).update(rel).digest('hex').slice(0, 32);

/**
 * The path (no host) of one saved file: relative to the downloads root, with a signature only Senka can make.
 * `version` (its time on disk) makes a file rendered again under the same name a NEW address.
 */
export function dlPath(secret: string, root: string, file: string, version?: number): string {
  const rel = relative(root, file).split(sep).join('/');
  return `${DL_PREFIX}${rel.split('/').map(encodeURIComponent).join('/')}?s=${sign(secret, rel)}${version === undefined ? '' : `&v=${Math.round(version)}`}`;
}

/** The file a signed `/dl/` request names, or null: bad signature, or a path that leaves the root. */
export function dlResolve(secret: string, root: string, rel: string, sig: string): string | null {
  const want = Buffer.from(sign(secret, rel));
  const got = Buffer.from(sig);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
  const file = resolve(root, ...rel.split('/'));
  return file.startsWith(resolve(root) + sep) ? file : null;
}

/**
 * The key a session's Media list is asked with: handed out only with that session (GET
 * /api/session/:id), so a page that has session A open cannot list B by naming B's id.
 */
export const sessionMediaKey = (secret: string, sessionId: string): string => sign(secret, `media-rail:${sessionId}`);
export function sessionMediaKeyOk(secret: string, sessionId: string, key: string): boolean {
  const want = Buffer.from(sessionMediaKey(secret, sessionId));
  const got = Buffer.from(key);
  return sessionId !== '' && want.length === got.length && timingSafeEqual(want, got);
}

/** File times run on the kernel's coarse clock (a Linux tick, up to 10 ms; a Windows tick, 15.6 ms), so a file written just after `Date.now()` can carry an earlier time. */
const COARSE_MS = 16;

/** The latest of a file's times: a Windows copy (Copy-Item, copyFile) keeps the original's times, and only its birth says it is new here. */
const touchedMs = (st: { mtimeMs: number; ctimeMs: number; birthtimeMs: number }): number => Math.max(st.mtimeMs, st.ctimeMs, st.birthtimeMs);

/**
 * Files written in `dir` (any depth, up to 4) at or after `sinceMs`, oldest first. A missing
 * folder is no files. shortcut: mtime decides "made this turn"; a file only touched counts.
 */
export async function filesSince(dir: string, sinceMs: number, depth = 4): Promise<string[]> {
  const out: { f: string; t: number }[] = [];
  for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const f = join(dir, e.name);
    if (e.isDirectory()) {
      if (depth > 0) for (const x of await filesSince(f, sinceMs, depth - 1)) out.push({ f: x, t: await stat(x).then(touchedMs).catch(() => 0) });
    } else if (e.isFile()) {
      const st = await stat(f).catch(() => null);
      const t = st === null ? 0 : touchedMs(st);
      if (t >= sinceMs - COARSE_MS) out.push({ f, t });
    }
  }
  return out.sort((a, b) => a.t - b.t).map((x) => x.f);
}

/**
 * The one part of a file a `Range` header asks for: null is the whole file (no header, or a form
 * not served in parts), 'bad' lies outside it (416). Without this a browser cannot seek in a video.
 */
export function byteRange(header: string | undefined, size: number): { readonly start: number; readonly end: number } | 'bad' | null {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header?.trim() ?? '');
  if (m === null || (m[1] === '' && m[2] === '')) return null;
  // A part that ends before it starts is not a part: the header is ignored (RFC 9110, 14.1.1).
  if (m[1] !== '' && m[2] !== '' && Number(m[2]) < Number(m[1])) return null;
  const start = m[1] === '' ? Math.max(0, size - Number(m[2])) : Number(m[1]);
  const end = m[1] === '' || m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
  return start > end ? 'bad' : { start, end };
}

/** Content types a browser shows inline; anything else is sent as a download. */
export const DL_TYPES: Readonly<Record<string, string>> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.avif': 'image/avif', '.bmp': 'image/bmp',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime', '.m4v': 'video/mp4',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.m4a': 'audio/mp4', '.flac': 'audio/flac', '.aac': 'audio/aac', '.opus': 'audio/ogg',
};

const FILE_PATH = /(?<![\w:/.])(?:[A-Za-z]:[\\/]|\/)[^\s"'`<>|*?]+?\.(?:png|jpe?g|webp|gif|avif|bmp|mp4|webm|mov|m4v|mp3|wav|ogg|m4a|flac|glb|gltf|fbx|obj|blend|usdz|stl|c4d|pdf|docx?|xlsx?|pptx?)(?![\w])/gi;

/** The first bare path to a file in a report that lies outside the session's downloads folder `dir`, or null (such a file is not shown in Media). */
export function strayPath(report: string, dir: string): string | null {
  const norm = (p: string): string => p.replaceAll(String.fromCharCode(92), '/').toLowerCase();
  const inside = norm(dir).replace(/\/+$/, '') + '/';
  for (const m of report.matchAll(FILE_PATH)) if (!norm(m[0]).startsWith(inside)) return m[0];
  return null;
}
