/**
 * Screenshots of the owner's desktop are deleted after 7 days; the log records
 * stay (owner, 2026-12-17). A screen can show a bank, a password, a message.
 *
 * Only a picture that a record of THAT session names as a desktop screenshot is
 * removed: `desktop-action` before/after, and the pictures of a `screenshot`
 * result. Never by folder age or file name, never through a link. A pasted
 * image, a render and a browser_screenshot are not touched.
 */

import { lstat, readdir, readFile, realpath, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export const SCREEN_PICTURE_DAYS = 7;

const ID = /^[0-9a-f-]{36}$/i;
/** The desktop tool only, bare or behind Senka's MCP prefix -- never browser_screenshot. */
const SCREEN_TOOL = /^(?:mcp__[a-z0-9-]+__)?screenshot$/i;

export interface Sweep {
  files: number;
  bytes: number;
  failed: number;
}

interface Named {
  /** Ids under images/<session>/ and images/<session>/tool/. */
  readonly click: string[];
  readonly look: string[];
}

/** The ids of one session's log that are desktop screenshots older than `before`. */
export function expiredScreenIds(log: string, before: number): Named {
  const names = new Map<string, string>();
  let lastTool = '';
  const click: string[] = [];
  const look: string[] = [];
  const keep = new Set<string>();
  for (const line of log.split('\n')) {
    if (line.trim() === '') continue;
    let r: Record<string, unknown>;
    try {
      r = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue; // a torn line names nothing, so nothing is deleted for it
    }
    if (r['t'] === 'tool') {
      lastTool = String(r['name'] ?? '');
      if (typeof r['callId'] === 'string') names.set(r['callId'], lastTool);
      continue;
    }
    const at = Date.parse(String(r['at'] ?? ''));
    let ids: unknown[] = [];
    let into = click;
    if (r['t'] === 'desktop-action') ids = [r['before'], r['after']];
    else if (r['t'] === 'result' && Array.isArray(r['toolImageIds'])) {
      const tool = typeof r['callId'] === 'string' ? (names.get(r['callId']) ?? '') : lastTool;
      if (!SCREEN_TOOL.test(tool)) continue;
      ids = r['toolImageIds'];
      into = look;
    }
    for (const id of ids) {
      if (typeof id !== 'string' || !ID.test(id)) continue;
      // The same picture named again more recently stays.
      if (Number.isFinite(at) && at < before) into.push(id);
      else keep.add(id);
    }
  }
  return { click: click.filter((i) => !keep.has(i)), look: look.filter((i) => !keep.has(i)) };
}

/** A real folder that really sits where it says: no junction or symlink on the way. */
async function plainDir(dir: string, parent: string): Promise<boolean> {
  const s = await lstat(dir).catch(() => null);
  if (s === null || !s.isDirectory()) return false;
  return dirname(await realpath(dir)) === (await realpath(parent));
}

async function remove(dir: string, id: string, dryRun: boolean, out: Sweep): Promise<void> {
  for (const name of [id, `${id}.type`]) {
    const file = join(dir, name);
    const s = await lstat(file).catch(() => null);
    if (s === null || !s.isFile()) continue;
    try {
      if (!dryRun) await unlink(file);
      out.files += name === id ? 1 : 0;
      out.bytes += s.size;
    } catch (e) {
      out.failed += 1;
      console.error(`screen retention: ${file} not removed -- ${String(e)}`);
    }
  }
}

export async function sweepScreenPictures(stateRoot: string, opts: { now?: number; dryRun?: boolean } = {}): Promise<Sweep> {
  const before = (opts.now ?? Date.now()) - SCREEN_PICTURE_DAYS * 86_400_000;
  const out: Sweep = { files: 0, bytes: 0, failed: 0 };
  const sessions = join(stateRoot, 'sessions');
  const images = join(stateRoot, 'images');
  const names = await readdir(sessions).catch((e: NodeJS.ErrnoException) => {
    if (e.code === 'ENOENT') return [] as string[];
    throw e;
  });
  for (const name of names) {
    if (!name.endsWith('.jsonl')) continue;
    const sessionId = name.slice(0, -'.jsonl'.length);
    const dir = join(images, sessionId);
    // No pictures: the log is not even read.
    if (!(await plainDir(dir, images).catch(() => false))) continue;
    try {
      const { click, look } = expiredScreenIds(await readFile(join(sessions, name), 'utf8'), before);
      for (const id of click) await remove(dir, id, opts.dryRun === true, out);
      if (look.length > 0 && (await plainDir(join(dir, 'tool'), dir))) {
        for (const id of look) await remove(join(dir, 'tool'), id, opts.dryRun === true, out);
      }
    } catch (e) {
      out.failed += 1;
      console.error(`screen retention: session ${sessionId} skipped, nothing deleted for it -- ${String(e)}`);
    }
  }
  return out;
}

/** Shortly after start, then daily. Returns the stop. */
export function startScreenRetention(stateRoot: string, firstMs = 60_000): () => void {
  let running = false;
  const run = async (): Promise<void> => {
    if (running) return;
    running = true;
    try {
      const s = await sweepScreenPictures(stateRoot);
      console.log(`screen retention: removed ${s.files} screenshot(s) older than ${SCREEN_PICTURE_DAYS} days, ${(s.bytes / 1e6).toFixed(1)} MB${s.failed > 0 ? `, ${s.failed} failed` : ''}`);
    } catch (e) {
      console.error(`screen retention: the sweep failed -- ${String(e)}`);
    } finally {
      running = false;
    }
  };
  const first = setTimeout(() => void run(), firstMs);
  first.unref();
  const daily = setInterval(() => void run(), 86_400_000);
  daily.unref();
  return () => {
    clearTimeout(first);
    clearInterval(daily);
  };
}
