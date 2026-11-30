/**
 * Is this a folder a session can work in?
 *
 * The owner types a path into the composer's repository picker, and that path
 * ends up in `workDir` -- which reaches shell commands, git operations and
 * worktree creation. Until now `POST /api/session` took any string at all:
 * measured 2026-09-22, there was no existence check, no directory check, no
 * absolute-path check. A typo produced a session that looked fine and failed
 * later, somewhere else, with an error naming neither the path nor the typo.
 *
 * WHERE THIS RUNS, and why it is not its own endpoint: inside session creation,
 * immediately before the path is used. A separate `/api/validate` route would
 * answer about a filesystem that can change before the session is created --
 * the gap between "I checked" and "I used it" is a real one, and closing it is
 * free here because the caller is about to use the value anyway. It also keeps
 * the daemon's route surface as it is; `settings.test.ts:177` records why a
 * route that takes a path from a client is treated carefully in this process.
 *
 * WHAT IS REFUSED, and nothing more:
 *   - a path that does not exist
 *   - a path that is a file rather than a directory
 *
 * WHAT IS ALLOWED, deliberately:
 *   - a directory that is NOT a git repository. `git init` may not have run
 *     yet, or the clone may be about to happen. Refusing it would block a
 *     legitimate first step, and nothing here needs git to be true.
 *   - a relative path, including the bare `.`. MEASURED 2026-09-22 against the
 *     live daemon: two of three existing sessions carry `workDir: "."`. An
 *     absolute-path rule would have been correct in the abstract and would have
 *     broken most of the owner's real sessions, which is the whole reason this
 *     file resolves rather than rejects.
 *
 * The answer is a VALUE, never an exception: the caller decides whether a bad
 * path is a 400 or a warning, and a thrown error inside session creation would
 * read to the panel as "the daemon is broken".
 */

import { stat } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';

export type RepoPath =
  /** Usable. `path` is absolute and is what the session should store. */
  | { readonly ok: true; readonly path: string }
  /** Not usable. `why` is one plain sentence, safe to show a human. */
  | { readonly ok: false; readonly why: string };

/**
 * Resolve and check one candidate working directory.
 *
 * `base` is what a relative path is measured from -- the daemon's own working
 * directory, passed in rather than read here so a test can point it somewhere
 * and so this file has no opinion about which process it runs in.
 */
export async function checkRepoPath(input: unknown, base: string): Promise<RepoPath> {
  if (typeof input !== 'string') return { ok: false, why: 'A folder must be given as text.' };

  const raw = input.trim();
  if (raw === '') return { ok: false, why: 'No folder was given.' };

  // A NUL byte cannot appear in a real path, and Node throws on it rather than
  // returning an error. Caught here so the answer stays a value.
  if (raw.includes('\0')) return { ok: false, why: 'That folder name contains a character a path cannot hold.' };

  // Never expanded: `~`, `%VAR%` and `$VAR` are shell syntax, and this value is
  // not going through a shell. Expanding them here would make the stored path
  // depend on an environment the session may not run in.
  const path = isAbsolute(raw) ? raw : resolve(base, raw);

  let info;
  try {
    info = await stat(path);
  } catch (e) {
    // The message names the path, which the owner typed and already knows. It
    // never carries the system error text: on Windows those name the account
    // and the share, and this string is shown in a panel.
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return { ok: false, why: `There is no folder at ${path}` };
    if (code === 'EACCES' || code === 'EPERM') return { ok: false, why: `That folder cannot be opened: ${path}` };
    return { ok: false, why: `That folder could not be read: ${path}` };
  }

  if (!info.isDirectory()) return { ok: false, why: `That is a file, not a folder: ${path}` };

  return { ok: true, path };
}
