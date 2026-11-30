/**
 * ONE spelling per folder, so an approval bound to a folder cannot be walked
 * around by spelling the same folder differently.
 *
 * Measured on this machine (2026-10-19): the same repository arrives as
 * `C:\Users\Korisnik\senka`, `c:/users/korisnik/senka/`,
 * `C:\Users\KORISN~1\senka` (the 8.3 short name tmpdir() answers with) and
 * `/c/Users/Korisnik/senka` (Git Bash, which every `bash` tool command is
 * written in). Compared as strings, those are four folders; on disk they are
 * one. An approval keyed on the typed text would ask four times, or -- worse
 * -- a check keyed on it would let the fourth spelling through unasked.
 *
 * A key is: the Git Bash drive form turned native, `~` expanded, resolved
 * against the folder the text was written in, taken through `realpath` where
 * the path exists (8.3 names, junctions and case on Windows come back as the
 * disk spells them; a path that does not exist yet is resolved from its first
 * existing ancestor), forward slashes, no trailing slash, and lower-case on
 * Windows where the file system is case-insensitive.
 *
 * Pure except for `realpath`, so policy.ts can use it per call.
 */

import { realpathSync } from 'node:fs';
import { dirname, isAbsolute, resolve, sep } from 'node:path';

/** What the keys are judged against. Overridable so the tests pin both answers on one machine. */
export interface KeyOptions {
  readonly platform?: NodeJS.Platform;
  /** The home folder `~` stands for. */
  readonly home?: string;
}

/**
 * A Git Bash drive path (`/c/Users/x`) as Windows spells it (`C:/Users/x`),
 * and `~` / `$HOME` / `%USERPROFILE%` as the home folder. Anything else is
 * answered unchanged. On a POSIX platform `/c/...` is a real folder and stays.
 */
export function bashToNative(p: string, opts: KeyOptions = {}): string {
  const platform = opts.platform ?? process.platform;
  const home = opts.home;
  if (home !== undefined) {
    if (p === '~') return home;
    const tilde = /^~[\\/]/.exec(p);
    if (tilde !== null) return home + p.slice(1);
    const env = /^(?:\$HOME|\$\{HOME\}|%USERPROFILE%|\$env:USERPROFILE|\$Env:USERPROFILE)(?=$|[\\/])/.exec(p);
    if (env !== null) return home + p.slice(env[0].length);
  }
  if (platform === 'win32') {
    const drive = /^\/([A-Za-z])(?=\/|$)/.exec(p);
    if (drive !== null) return `${drive[1]!.toUpperCase()}:${p.slice(2) === '' ? '/' : p.slice(2)}`;
  }
  return p;
}

/**
 * The real spelling of `abs` as far as the disk knows it: the longest existing
 * prefix through `realpath`, the rest appended as given. A path that does not
 * exist at all is answered resolved only. Exported for policy.ts, whose fence
 * compares a root and a target that may be spelled by different hands (the
 * 8.3 `KORISN~1` of tmpdir() against git's long form) -- same folder, and it
 * must read as the same folder.
 */
export function realPath(abs: string): string {
  let head = abs;
  let tail = '';
  for (;;) {
    try {
      const real = realpathSync.native(head);
      return tail === '' ? real : `${real}${sep}${tail}`;
    } catch {
      const up = dirname(head);
      if (up === head) return abs;
      const name = head.slice(up.length).replace(/^[\\/]+/, '');
      tail = tail === '' ? name : `${name}${sep}${tail}`;
      head = up;
    }
  }
}

/** Forward slashes, no trailing slash (a bare drive root keeps its one slash), lower-case on Windows. */
export function foldKey(abs: string, opts: KeyOptions = {}): string {
  const platform = opts.platform ?? process.platform;
  let k = abs.replace(/\\/g, '/');
  k = k.length > 1 ? k.replace(/\/+$/, '') : k;
  if (/^[A-Za-z]:$/.test(k)) k += '/';
  return platform === 'win32' ? k.toLowerCase() : k;
}

/**
 * The key of a path as written in `base` (absolute paths ignore `base`).
 * Never throws: a path the disk cannot answer for is still keyed, from its
 * resolved spelling.
 */
export function pathKey(p: string, base: string, opts: KeyOptions = {}): string {
  const native = bashToNative(p.trim(), opts);
  const abs = isAbsolute(native) ? resolve(native) : resolve(base, native);
  return foldKey(realPath(abs), opts);
}

/** Whether key `p` is `root` or lies under it. Both must already be keys. */
export function underKey(root: string, p: string): boolean {
  if (p === root) return true;
  const prefix = root.endsWith('/') ? root : `${root}/`;
  return p.startsWith(prefix);
}
