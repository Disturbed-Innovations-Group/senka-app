/**
 * Which `bash` the daemon actually runs.
 *
 * `spawn('bash', ...)` trusts PATH, and on Windows PATH answers with
 * `C:\Windows\System32\bash.exe` -- the WSL launcher, not a shell. Measured on
 * this machine 2026-09-19: WSL is installed but its only registered
 * distribution is `docker-desktop`, a service VM with no `/bin/bash`, so every
 * command the worker ran died as:
 *
 *   WSL (12 - Relay) ERROR: CreateProcessCommon:818: execvpe(/bin/bash) failed
 *
 * That reads as a broken command rather than a missing shell, which is why it
 * survived a whole session: exit 127 with a Linux-shaped message looks like the
 * script's fault. Every other tool worked, so the daemon looked healthy.
 *
 * Resolution is explicit and ordered. Nothing here falls back to bare `bash`:
 * a fallback would restore exactly the failure this module exists to remove,
 * and it would do it silently.
 */

import { existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { gitBin } from './git-bin.ts';

/** Cached because it cannot change while the process runs, and it stats files. */
let cached: string | null | undefined;

/**
 * Git ships bash next to itself. `git --exec-path` prints
 * `<root>/mingw64/libexec/git-core`, so the shell is three levels up.
 *
 * Asking git is better than guessing a path: it follows a Git installed
 * anywhere, including a portable one on another drive.
 */
function fromGit(): string | null {
  try {
    const execPath = execFileSync(gitBin(), ['--exec-path'], {
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (execPath === '') return null;

    // <root>/mingw64/libexec/git-core -> <root>
    const root = dirname(dirname(dirname(execPath)));
    for (const candidate of [join(root, 'bin', 'bash.exe'), join(root, 'usr', 'bin', 'bash.exe')]) {
      if (existsSync(candidate)) return candidate;
    }
  } catch {
    // git absent or not answering. The next source decides; this is not the
    // failure, only the absence of one answer.
  }
  return null;
}

/** Known install locations, in the order Git's own installer uses them. */
function fromKnownPaths(): string | null {
  const roots = [
    process.env['ProgramFiles'],
    process.env['ProgramW6432'],
    process.env['ProgramFiles(x86)'],
    process.env['LOCALAPPDATA'] === undefined
      ? undefined
      : join(process.env['LOCALAPPDATA'], 'Programs'),
  ];
  for (const root of roots) {
    if (root === undefined || root === '') continue;
    for (const tail of [['Git', 'bin', 'bash.exe'], ['Git', 'usr', 'bin', 'bash.exe']]) {
      const candidate = join(root, ...tail);
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

/**
 * The bash this daemon will run, or null if there is none.
 *
 * Null is a real answer, not an error: the caller turns it into a message that
 * names the missing thing. Returning bare `'bash'` instead would hand the
 * worker the WSL launcher and a misleading error from inside it.
 */
export function findBash(): string | null {
  if (cached !== undefined) return cached;

  // An explicit choice wins over anything discovered. Someone running a shell
  // the discovery does not know about should not have to patch this file.
  const override = process.env['SENKA_BASH'];
  if (override !== undefined && override !== '' && existsSync(override)) {
    cached = override;
    return cached;
  }

  if (process.platform !== 'win32') {
    // Elsewhere PATH means what it says.
    cached = 'bash';
    return cached;
  }

  cached = fromGit() ?? fromKnownPaths();
  return cached;
}

/** What to tell a worker whose shell does not exist. Names the fix, not the symptom. */
export const NO_BASH =
  'no POSIX shell is available on this machine. Windows resolves `bash` to the WSL ' +
  'launcher, which has no Linux distribution installed here. Install Git for Windows ' +
  '(which ships Git Bash), or set SENKA_BASH to the full path of a bash.exe.';

/** Testing seam: discovery caches, and a test that changes the environment must be able to clear it. */
export function resetBashCache(): void {
  cached = undefined;
}
