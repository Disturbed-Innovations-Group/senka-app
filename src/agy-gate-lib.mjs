// The decisions of agy-gate.mjs, kept apart so tests can call them without
// running the hook (which always acts on stdin when loaded). See that file.
//
// A path the MODEL names is never handed to the filesystem before it has
// matched the list as a string: resolving `\\host\share\x` opens an SMB (or
// WebDAV) connection and sends the owner's NTLM hash before any comparison
// could refuse it (silent-failure review, 2026-10-02). So: local drive paths
// only, compared as text against the long paths Senka itself resolved when it
// wrote the files; only a match is then checked on disk -- a regular file, not
// a link someone swapped in since.
import { lstatSync } from 'node:fs';

/** `C:\...` and nothing else: no UNC, no `\\?\` / `\\.\` device paths, no relative or drive-relative paths. */
// Or an absolute POSIX path (`/tmp/...`): the team's Linux hub runs agy too (hub.ts). Never `//host` or `/\host`.
const LOCAL = /^(?:[A-Za-z]:[\\/]|\/(?![\\/]))/;

/** A path as text: separators unified, `.` and `..` segments refused, case folded. Null when it is not a plain local path. */
export function normalise(p) {
  if (typeof p !== 'string' || !LOCAL.test(p)) return null;
  const parts = p.replace(/\//g, '\\').split('\\');
  // A POSIX path's leading `/` is the one empty first segment allowed.
  if (parts.some((s, i) => s === '.' || s === '..' || (s === '' && i !== parts.length - 1 && !(i === 0 && p[0] === '/')))) return null;
  return parts.join('\\').toLowerCase();
}

/** The listed media, normalised; null for anything that is not a non-empty list of local paths. */
export function mediaList(mediaEnv) {
  if (typeof mediaEnv !== 'string' || mediaEnv === '') return null;
  let list;
  try {
    list = JSON.parse(mediaEnv);
  } catch {
    return null;
  }
  if (!Array.isArray(list) || list.length === 0) return null;
  const out = list.map(normalise);
  return out.every((x) => x !== null) ? out : null;
}

/** Is `path` one of the listed media files, and still a plain file on disk? False on anything unexpected. */
export function isListedMedia(path, mediaEnv) {
  try {
    const want = normalise(path);
    const list = mediaList(mediaEnv);
    if (want === null || list === null || !list.includes(want)) return false;
    // Only now, and only on a path Senka wrote: a file, not a symlink or a junction swapped in.
    const st = lstatSync(path);
    return st.isFile() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * The arguments view_file may carry. Anything else -- a second path-like
 * field a later agy might honour -- is a deny, not ignored.
 */
const VIEW_ARGS = new Set(['AbsolutePath', 'toolAction', 'toolSummary', 'StartLine', 'EndLine', 'IsArtifact']);

/** The decision for one hook payload. */
export function decide(raw, mediaEnv) {
  let call = {};
  try {
    call = JSON.parse(raw).toolCall ?? {};
  } catch {
    call = {};
  }
  if (call === null || typeof call !== 'object') call = {};
  const name = typeof call.name === 'string' ? call.name : '';
  const args = call.args !== null && typeof call.args === 'object' ? call.args : {};
  const server = String(args.ServerName ?? args.serverName ?? '').toLowerCase();
  const path = typeof args.AbsolutePath === 'string' ? args.AbsolutePath : '';
  if (name === 'call_mcp_tool' && server === 'senka') return { name, server, ok: true };
  if (name === 'view_file' && Object.keys(args).every((k) => VIEW_ARGS.has(k)) && isListedMedia(path, mediaEnv)) {
    return { name, server, path, ok: true };
  }
  return { name, server, ...(path !== '' ? { path } : {}), ok: false };
}
