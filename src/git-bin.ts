/**
 * Which git the daemon runs -- by ABSOLUTE path -- and the one switch that
 * stops Windows from running programs out of a worktree at all.
 *
 * A bare program name handed to spawn/execFile is looked up by the OS. On
 * Windows libuv (and cmd.exe) look in the child's working folder FIRST -- for
 * the daemon that is a session's worktree, a folder a worker writes to. A
 * `git.exe` planted there answers every git question the daemon asks (status
 * "clean", --is-ancestor "yes"); a planted `powershell.exe` answers the merge
 * itself (jobq.ts runs mq.ps1 with the worktree as cwd). Measured by
 * silent-failure-hunter on 2026-10-13 (TODO -340): reproduced with the daemon
 * started outside Claude Code. Inside a Claude Code session it does NOT
 * reproduce, because Claude Code sets NoDefaultCurrentDirectoryInExePath for
 * its children -- so a test run from a session passes either way.
 *
 * Two layers, because either alone has a gap:
 *   1. NoDefaultCurrentDirectoryInExePath=1, set when this module loads (every
 *      module that spawns git imports it, daemon.ts among them). libuv and
 *      cmd.exe then skip the working folder for EVERY program -- git,
 *      powershell, cmd, npm -- and for every child the daemon starts.
 *   2. git by absolute path, so the answer does not depend on PATH order
 *      either (`npm run` puts node_modules/.bin first; user folders such as
 *      ~/.claude/bin can sit before Program Files).
 *
 * Resolution order on Windows: the Git for Windows install location, then
 * absolute PATH entries. On macOS/Linux the working folder is never searched
 * (only an empty or `.` PATH entry does that, which is skipped), and a fixed
 * list would pick /usr/bin/git -- on a Mac the xcrun shim, which fails without
 * Command Line Tools or swaps Homebrew's git for an older one -- so PATH alone.
 *
 * `strict` (remove.ts) also skips PATH folders under the user's profile and
 * returns null when nothing qualifies, so a delete is refused rather than
 * judged by an unknown git. The daemon at large is NOT strict: scoop and
 * portable installs live under the profile. If nothing absolute is found it
 * uses the bare name and says so on stderr -- and does not remember that
 * answer, so a git installed or reinstalled later is found on the next call.
 */

import { realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { posix, win32 } from 'node:path';

if (process.platform === 'win32') process.env['NoDefaultCurrentDirectoryInExePath'] = '1';

function isFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

/** The long, real form of a folder (8.3 names and \\?\ prefixes resolved), or the input when it does not exist. */
function real(p: string): string {
  try {
    return realpathSync.native(p);
  } catch {
    return p;
  }
}

/** Where Git for Windows installs itself. Empty elsewhere: see the module comment. */
export function knownGitPaths(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): string[] {
  if (platform !== 'win32') return [];
  return [env['ProgramFiles'], env['ProgramW6432'], 'C:\\Program Files']
    .filter((d): d is string => typeof d === 'string' && d !== '')
    .map((d) => win32.join(d, 'Git', 'cmd', 'git.exe'));
}

/**
 * The absolute path of git, or null. Pure in its inputs, so tests can hand
 * it a platform, a PATH, a home and a file check of their own.
 */
export function resolveGit(opts: {
  readonly strict?: boolean;
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly home?: string;
  readonly exists?: (p: string) => boolean;
  readonly realpath?: (p: string) => string;
} = {}): string | null {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const exists = opts.exists ?? isFile;
  const canon = opts.realpath ?? real;
  const path = platform === 'win32' ? win32 : posix;
  for (const p of knownGitPaths(platform, env)) if (exists(p)) return p;

  const fold = (p: string): string => (platform === 'win32' ? p.toLowerCase() : p);
  const home = fold(canon(path.resolve(opts.home ?? homedir())));
  const underHome = (dir: string): boolean => {
    const rel = path.relative(home, fold(canon(path.resolve(dir))));
    return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
  };

  const name = platform === 'win32' ? 'git.exe' : 'git';
  for (const dir of (env['PATH'] ?? env['Path'] ?? '').split(path.delimiter)) {
    if (dir === '' || !path.isAbsolute(dir) || /(^|[\\/])node_modules([\\/]|$)/i.test(dir)) continue;
    if (opts.strict === true && underHome(dir)) continue;
    const p = path.join(dir, name);
    if (exists(p)) return p;
  }
  return null;
}

let cached: string | undefined;
let warned = false;

/**
 * git for the daemon's own commands: absolute when it can be. When not, the
 * bare name -- still kept out of the working folder by the switch above --
 * warned once, and resolved again on the next call rather than remembered.
 */
export function gitBin(): string {
  if (cached !== undefined) return cached;
  const found = resolveGit();
  if (found !== null) return (cached = found);
  if (!warned) {
    warned = true;
    console.error('git-bin: no git found at the install location or on an absolute PATH entry; using bare "git" until one is (TODO -340)');
  }
  return 'git';
}
