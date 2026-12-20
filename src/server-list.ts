/**
 * The Servers card's list (Reporting window, owner 2026-11-21): every preview
 * server that was started at least once stays listed -- up or down -- until the
 * owner deletes it. Only names are kept; the address and how to start it stay
 * in config/previews.json.
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

export const SERVER_LIST_FILE = 'servers.json';

/** The listed names. Absent file = none yet; an unreadable one throws (said by the caller, never written over). */
export async function readServerList(stateDir: string): Promise<string[]> {
  let raw: string;
  try {
    raw = await readFile(join(stateDir, SERVER_LIST_FILE), 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw e;
  }
  const v = JSON.parse(raw) as { names?: unknown } | null;
  if (!Array.isArray(v?.names)) throw new Error('invalid server list: names must be an array');
  return v.names.filter((n): n is string => typeof n === 'string');
}

async function write(stateDir: string, names: readonly string[]): Promise<void> {
  const file = join(stateDir, SERVER_LIST_FILE);
  await mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify({ names }, null, 2), 'utf8');
  await rename(tmp, file);
}

const writes = new Map<string, Promise<void>>();

async function update(stateDir: string, change: (names: string[]) => string[]): Promise<void> {
  const dir = resolve(stateDir);
  const next = (writes.get(dir) ?? Promise.resolve()).catch(() => {}).then(async () => {
    const names = await readServerList(dir);
    const updated = change(names);
    if (updated !== names) await write(dir, updated);
  });
  writes.set(dir, next);
  try {
    await next;
  } finally {
    if (writes.get(dir) === next) writes.delete(dir);
  }
}

/** Lists `name` (first start); already listed changes nothing. */
export function addServer(stateDir: string, name: string): Promise<void> {
  return update(stateDir, (names) => names.includes(name) ? names : [...names, name]);
}

/** Takes `name` off the list; the server itself is not touched. */
export function removeServer(stateDir: string, name: string): Promise<void> {
  return update(stateDir, (names) => names.includes(name) ? names.filter((n) => n !== name) : names);
}
