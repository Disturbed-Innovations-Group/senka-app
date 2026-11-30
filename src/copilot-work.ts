/**
 * Where Copilot sessions live on disk, and what follows from being one.
 *
 * A Copilot session (daemon.ts copilotTurn, for the app's chat) works in
 * `<state>/copilot-work/...`, never in a repository. Two places read that fact
 * without the bridge: the context worker (context-engine.ts), which gives such
 * a session the product's memory folder instead of a repository's (plan item
 * 1.4), and the panel's send route, which refuses to run development in one
 * (plan item 1.5). Kept here with no imports of its own, so the worker thread
 * does not load the bridge and its MCP client to answer a path question.
 */

import { isAbsolute, join, relative } from 'node:path';

/** The folder under the state root that holds every Copilot session's work folder. */
export const COPILOT_WORK_ROOT = 'copilot-work';

/** A folder-safe name: ASCII letters and digits, hyphens between, at most 40 characters. */
export const slug = (s: string): string =>
  s.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);

/**
 * Whether `workDir` is a Copilot session's folder: the work root itself or
 * anything under it. Compared as paths (case-insensitively on Windows, as
 * path.relative compares), so a spelling difference is not a different folder.
 */
export function isCopilotWorkDir(stateRoot: string, workDir: string): boolean {
  const rel = relative(join(stateRoot, COPILOT_WORK_ROOT), workDir);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/**
 * The memory folder's name for a product's Copilot sessions, under
 * `<claude>/projects`: `<product>-copilot` (plan item 1.4). Not a repository's
 * path slug -- a Copilot session has no repository -- so a finding measured in
 * the app's chat ("this model takes no characters") outlives the session and
 * is read by the next one, and a Copilot turn never loads a repository's
 * memory because its work folder happened to sit inside that repository.
 */
export function copilotMemorySlug(product: string | undefined): string {
  const base = (product === undefined ? '' : slug(product)).replace(/-?copilot$/, '');
  return base === '' ? 'copilot' : `${base}-copilot`;
}
