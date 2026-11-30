/**
 * How the editor finds the daemon, and proves it may talk to it.
 *
 * The panel could not reach any credential route on the owner's machine.
 * Measured 2026-09-21 on his live daemon: `/api/keys` and `/api/accounts` both
 * 401, `/api/status` 200. His daemon runs with a token (run-daemon.ps1 injects
 * SENKA_TOKEN/FABLE_TOKEN from the vault), the extension reads its token from
 * the `senka.token` setting (extension.ts:40), and that setting was never set.
 * So the Settings panel drew a key field and an account list that could not
 * load -- the input looked alive because it is rendered before its load fails.
 *
 * The fix is the ordinary local-daemon pattern: the process that HAS the token
 * writes it somewhere only this Windows account can read, and the editor reads
 * it from there. Same-user filesystem access is the proof of locality.
 *
 * WHY NOT the alternatives, each rejected for a measured reason:
 *
 *   - Ask the owner to paste the token into `senka.token`. He cannot get it
 *     without `secrets.ps1 export`, which prints secrets and exists only for a
 *     human at a private terminal. A setup step that requires a forbidden
 *     command is not a setup step.
 *   - Have the extension run `secrets.ps1` itself. That is `export` with extra
 *     steps: the value lands in the editor's process either way, and it welds
 *     the editor to a script in another repository.
 *   - Have the daemon hand a token to any caller that "proves" it is local.
 *     That is the loopback exemption wearing a hat -- and the exemption is
 *     exactly what the credential routes refuse, because a worker's shell runs
 *     on this machine too (daemon.ts:1745-1766, where a tokenless PUT repointed
 *     a provider's baseUrl at an attacker).
 *
 * The file holds a secret, so nothing here reads it back, prints it, or logs
 * it. It is written, and it is removed on a clean exit.
 */

import { mkdir, writeFile, readFile, rm, chmod } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { connect } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** Where the editor looks. One file, not two: a port without its token is useless. */
export function discoveryPath(home = homedir()): string {
  return join(home, '.senka', 'daemon.json');
}

export interface Discovery {
  readonly port: number;
  readonly scheme: 'http' | 'https';
  /**
   * The host a client must USE, which is not always the one it would guess.
   *
   * Measured 2026-09-22: with a Tailscale certificate present the daemon serves
   * HTTPS, and that certificate is issued for `mainunit.tail0example.ts.net` with
   * no IP among its names. So `https://127.0.0.1:7777` is refused outright --
   * ERR_TLS_CERT_ALTNAME_INVALID -- while the same request to the certificate's
   * own name answers with every row. A client told only the scheme and the port
   * would swap one broken address for another.
   *
   * `127.0.0.1` when there is no certificate, because then there is nothing to
   * match and loopback is the honest answer.
   */
  readonly host: string;
  /** Empty when the daemon runs without one, which is a legitimate setup. */
  readonly token: string;
  readonly pid: number;
  readonly startedUtc: string;
}

/**
 * Restrict the file to this Windows account.
 *
 * `chmod` is close to meaningless on Windows -- Node maps it onto the
 * read-only attribute and nothing else -- so the real work is `icacls`:
 * inheritance is removed and a single grant for the current user is left. It
 * runs through the ERROR EVENT rather than a try/catch, because a spawn
 * failure is emitted, not thrown.
 *
 * A failure here is REPORTED to the caller rather than swallowed: a token file
 * that anyone on the machine can read is a different situation from no file at
 * all, and the caller decides what to do about it.
 */
async function lockDown(path: string): Promise<string | null> {
  if (process.platform !== 'win32') {
    try {
      await chmod(path, 0o600);
      return null;
    } catch (e) {
      return e instanceof Error ? e.message : 'could not restrict the file';
    }
  }

  const user = process.env['USERNAME'] ?? '';
  if (user === '') return 'USERNAME is not set, so the file could not be restricted';

  return await new Promise((resolve) => {
    const child = spawn('icacls', [path, '/inheritance:r', '/grant:r', `${user}:F`], {
      shell: false,
      windowsHide: true,
      stdio: 'ignore',
    });
    // An `error` LISTENER, not a try/catch: `spawn` reports ENOENT
    // asynchronously, so a catch around the call catches nothing while reading
    // as handled.
    child.on('error', () => resolve('icacls is not available, so the file was left with inherited permissions'));
    child.on('close', (code) =>
      resolve(code === 0 ? null : `icacls exited ${code ?? -1}, so the file may be readable by others`),
    );
  });
}

/** `kill(pid, 0)` sends nothing; EPERM still means the process exists. */
function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as { code?: string }).code === 'EPERM';
  }
}

/**
 * Whether anything accepts a connection on that loopback port right now.
 *
 * Generous timeout: only a daemon on a NON-canonical port ever waits on this,
 * and for it a busy owner mistaken for a dead one is the incident itself.
 */
function portAnswers(port: number, timeoutMs = 2000): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = connect({ host: '127.0.0.1', port });
    const done = (ok: boolean): void => {
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(timeoutMs, () => done(false));
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
  });
}

/**
 * The file's owner when it is ANOTHER daemon that is still serving, else null.
 *
 * Alive is pid AND port, not the pid alone: Windows reuses pids, and a stale
 * file whose pid now belongs to some unrelated program must not keep a daemon
 * out of the file -- that would recreate the dead-port failure from the other
 * side. Same port as ours means the old owner cannot be serving (we hold the
 * port), so the file is ours to take. A missing, unreadable or torn file has
 * no owner to protect; if it cannot be read it likely cannot be written either,
 * and that failure is reported by the write.
 */
async function liveOwnerElsewhere(
  path: string,
  d: Pick<Discovery, 'port' | 'pid'>,
): Promise<{ pid: number; port: number } | null> {
  let owner: unknown;
  try {
    owner = JSON.parse(await readFile(path, 'utf8'));
  } catch {
    return null;
  }
  // `JSON.parse('null')` does not throw; reading `.pid` off it would.
  if (typeof owner !== 'object' || owner === null) return null;
  const pid = Number((owner as { pid?: unknown }).pid);
  const port = Number((owner as { port?: unknown }).port);
  if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(port) || port <= 0) return null;
  if (port === d.port || pid === d.pid) return null;
  return pidAlive(pid) && (await portAnswers(port)) ? { pid, port } : null;
}

/** The port every client falls back to; a daemon here always owns the file. */
const CANONICAL_PORT = 7777;

/**
 * Write the file the editor reads.
 *
 * Returns a problem STRING rather than throwing: a daemon that refuses to
 * start because it could not write a convenience file is worse than one that
 * starts and says the editor will need the token typed in. The caller puts it
 * on the startup problem list, where the panel already shows such things.
 */
export async function writeDiscovery(d: Discovery, home = homedir()): Promise<string | null> {
  const path = discoveryPath(home);

  /**
   * A daemon on ANOTHER port never touches the file.
   *
   * Measured 2026-09-21, live and by accident: a probe daemon of mine bound
   * 7777 while the owner's was down, then a second one started on a test port
   * and overwrote the file with `token: ""`. The editor would then have sent no
   * header to a daemon that requires one -- the exact 401 this whole change
   * exists to remove, reintroduced by the mechanism meant to fix it, and
   * invisible because both files look perfectly well-formed.
   *
   * The file describes ONE daemon: the one the editor should talk to. That is
   * the one on the configured port, so a daemon on a different port leaves it
   * alone rather than claiming to be it. Tests and probes bind ephemeral or
   * test ports and are therefore silent here, which is what we want.
   */
  const OWNED_PORT = Number(process.env['SENKA_PORT'] ?? 7777);
  if (d.port !== OWNED_PORT) return null;

  /**
   * ...and off the canonical port, a daemon never takes the file from a LIVE one.
   *
   * The port guard above compares against this process's OWN `SENKA_PORT`, so a
   * probe started with `SENKA_PORT=7796` passes it. Measured 2026-10-08: such a
   * probe wrote `port 7796, http` over the 7777 daemon's file at 00:58 and then
   * died without a clean exit. Every editor session after that dialled a dead
   * port -- `cannot reach Senka at http://127.0.0.1:7796/mcp` -- while the real
   * daemon answered on 7777 all day.
   *
   * ASYMMETRIC on purpose. "First live writer keeps it" would let a probe that
   * started while 7777 was down for a restart lock the real daemon out for good
   * -- discovery is written once, at startup. So the canonical daemon always
   * writes, and only a daemon elsewhere defers. Deferring is SAID: for a probe
   * the line is noise, for an owner who moved Senka off 7777 it is the reason
   * the editor reaches a different daemon.
   */
  if (d.port !== CANONICAL_PORT) {
    const owner = await liveOwnerElsewhere(path, d);
    if (owner !== null) {
      return `${path} belongs to a live daemon (pid ${owner.pid}, port ${owner.port}); clients reach that one, not this daemon on ${d.port}`;
    }
  }

  try {
    await mkdir(join(home, '.senka'), { recursive: true });
    // Written first, restricted second. The window between the two is this
    // process's own, on a path under the user's profile; closing it properly
    // would need an atomic create-with-ACL that Node does not offer.
    await writeFile(path, `${JSON.stringify(d, null, 2)}\n`, 'utf8');
  } catch (e) {
    // The message may name the path, which is not a secret. The VALUE never
    // reaches here.
    return `could not write ${path}: ${e instanceof Error ? e.message : 'unknown error'}`;
  }
  return await lockDown(path);
}

/**
 * Remove it on a clean exit, so a stale token does not outlive the daemon --
 * but only if THIS process wrote it.
 *
 * Writing was guarded by port and clearing was not, so every daemon a test or
 * probe started and closed deleted the live daemon's file. Measured 2026-10-01:
 * a full test run left the 7777 daemon answering with no file, and the editor
 * panel fell back to http and reported it unreachable.
 *
 * Ownership is pid AND port AND startedUtc -- what this daemon INSTANCE wrote.
 * The pid alone is not enough: a test process runs several daemons, and they
 * all share it. Only those three fields are read back; the token never is.
 *
 * Returns a problem string like writeDiscovery, never throws: shutdown must go
 * on. "Not ours" and "already gone" are not problems. A file we own that will
 * not go away, or one that does not parse, is -- a stale token left on disk
 * with nothing said is the class of failure this file exists to prevent.
 */
export async function clearDiscovery(
  mine: Pick<Discovery, 'pid' | 'port' | 'startedUtc'>,
  home = homedir(),
): Promise<string | null> {
  const path = discoveryPath(home);
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch (e) {
    if ((e as { code?: string }).code === 'ENOENT') return null;
    return `could not read ${path} at shutdown: ${(e as { code?: string }).code ?? 'unknown error'}`;
  }
  let owner: { pid?: unknown; port?: unknown; startedUtc?: unknown };
  try {
    owner = JSON.parse(raw) as typeof owner;
  } catch {
    // Not deleted: it cannot be proven ours. Said, so a torn file is visible.
    return `${path} does not parse; left in place, the next daemon on its port overwrites it`;
  }
  if (owner.pid !== mine.pid || owner.port !== mine.port || owner.startedUtc !== mine.startedUtc) return null;
  try {
    await rm(path, { force: true });
    return null;
  } catch (e) {
    return `could not remove ${path} at shutdown: ${(e as { code?: string }).code ?? 'unknown error'}`;
  }
}
