/**
 * The folders the owner typed in by hand.
 *
 * The picker's list is built mostly from the sessions that already exist -- one
 * entry per distinct `workDir`, newest first -- which needs no storage at all
 * and reads the same in a browser tab and in the editor, because both ask the
 * same daemon. That covers almost everything.
 *
 * It does not cover one case the owner chose to keep (2026-09-22): a folder
 * typed in, whose sessions are then all deleted. Derived-only, it vanishes, and
 * the panel silently forgets a repository the owner is still working in. So a
 * hand-typed path is remembered here as well, and the two lists are merged.
 *
 * WHY NOT localStorage, which would be less code: the browser tab and the
 * editor's webview are different storage origins. A folder typed in one would
 * never appear in the other, and the owner uses both. Storage that lives beside
 * the sessions is the only kind both surfaces can see.
 *
 * Deliberately small: a flat list of strings, newest first, capped. It is a
 * convenience, so every failure here is silent to the caller and costs at most
 * a name the owner has to type again -- never a session that will not start.
 *
 * FORMAT VERSION 2 (2026-10-01): The file is now an object with a version
 * marker, not a bare array. Version 1 was contaminated: the daemon wrote every
 * session's workDir into it automatically, so worktree paths and System32
 * ended up in the list. Only version 2 data is read; old files are ignored.
 */

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';

/**
 * How many hand-typed folders are kept.
 *
 * The picker also shows every repository that has a session, so this is only
 * the overflow. Ten is more than the owner has repositories on this machine.
 */
export const KEEP = 10;

const FORMAT_VERSION = 2;

type StoredRepos = {
  readonly version: typeof FORMAT_VERSION;
  readonly repos: readonly string[];
};

/**
 * One spelling per folder: drive letter upper-cased, trailing separators
 * dropped (a bare drive root keeps its one). The editor reports `c:\x\`, a
 * typed path is `C:\x`, and before 2026-10-01 both were listed as two
 * folders -- the owner read the first as a repository that does not exist.
 */
export function canonicalRepo(path: string): string {
  let p = path.trim();
  if (/^[a-z]:/.test(p)) p = p[0]!.toUpperCase() + p.slice(1);
  while (p.length > 1 && /[\\/]$/.test(p) && !/^[A-Za-z]:[\\/]$/.test(p)) p = p.slice(0, -1);
  return p;
}

/** Windows folders are case-insensitive, so two spellings are one folder. */
function sameRepo(a: string): string {
  return process.platform === 'win32' ? a.toLowerCase().replace(/\//g, '\\') : a;
}

function dedupe(list: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of list) {
    const p = canonicalRepo(raw);
    if (p === '' || seen.has(sameRepo(p))) continue;
    seen.add(sameRepo(p));
    out.push(p);
  }
  return out;
}

function file(stateRoot: string): string {
  return join(stateRoot, 'typed-repos.json');
}

/**
 * Read the list. A missing or damaged file is an empty list, not an error:
 * this is a convenience, and a panel that will not open because a cache is
 * corrupt is worse than a panel with a short list.
 *
 * Only version 2 data is read. Version 1 (bare array) was contaminated by
 * automatic writes of session workDirs, so it is ignored.
 */
export async function typedRepos(stateRoot: string): Promise<readonly string[]> {
  let text: string;
  // Empty, but said in the daemon log when the file EXISTS and cannot be used:
  // since 2026-09-29 this list also tells a Playbook's worker where the other
  // repositories are, and a silently empty one sends it searching the disk.
  try {
    text = await readFile(file(stateRoot), 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') console.error(`typed repositories not read: ${String(e)}`);
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(text);
    // The old bare-array file (version 1) is ignored on purpose -- see the
    // header -- and said, so an emptier picker has a reason in the log.
    if (Array.isArray(parsed)) {
      console.error(`typed repositories ignored: ${file(stateRoot)} is the old version-1 list; add folders again from the picker`);
      return [];
    }
    if (typeof parsed !== 'object' || parsed === null) {
      console.error(`typed repositories ignored: ${file(stateRoot)} is not a JSON object`);
      return [];
    }
    const stored = parsed as StoredRepos;
    if (stored.version !== FORMAT_VERSION || !Array.isArray(stored.repos)) {
      console.error(`typed repositories ignored: ${file(stateRoot)} has an unknown format`);
      return [];
    }
    // Filtered on the way out, not trusted on the way in: this file is on disk
    // and something else may have written it.
    // Deduplicated on read too, so a file written before canonicalRepo
    // existed shows one entry per folder without being rewritten.
    return dedupe(stored.repos.filter((p): p is string => typeof p === 'string' && p.trim() !== '')).slice(0, KEEP);
  } catch (e) {
    console.error(`typed repositories ignored: ${file(stateRoot)} is not valid JSON: ${String(e)}`);
    return [];
  }
}

/**
 * Remember one folder, newest first, without duplicates.
 *
 * Returns whether it was written. The caller ignores it during session
 * creation -- a session must never fail because a convenience list could not
 * be saved -- but a test needs to tell "wrote nothing" from "wrote and lost it".
 */
export async function rememberRepo(stateRoot: string, path: string): Promise<boolean> {
  const p = canonicalRepo(path);
  if (p === '') return false;

  const current = await typedRepos(stateRoot);
  // One entry per FOLDER, compared case-insensitively on Windows. This was
  // case-sensitive until 2026-10-01 "to keep the typed spelling", and the
  // near-duplicate it accepted was not rare: the owner saw `senka` twice and
  // took one for a folder that does not exist. The newest spelling wins.
  const next = dedupe([p, ...current]).slice(0, KEEP);

  try {
    await mkdir(dirname(file(stateRoot)), { recursive: true });
    const stored: StoredRepos = { version: FORMAT_VERSION, repos: next };
    await writeFile(file(stateRoot), `${JSON.stringify(stored, null, 2)}\n`, 'utf8');
    return true;
  } catch {
    // Silent by design. The list is a convenience; losing it costs the owner
    // one retyped path and costs the session nothing.
    return false;
  }
}
