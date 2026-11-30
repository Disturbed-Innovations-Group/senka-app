/**
 * Who is really on the other end of a loopback connection.
 *
 * Senka trusts loopback as the owner (auth.ts). Measured 2026-10-03: Docker
 * Desktop delivers a container's connection to host.docker.internal as
 * 127.0.0.1, and the container can send any Host header it likes -- `Host:
 * localhost:7777` from inside a container read the owner's sessions with no
 * token. Neither the address nor the headers tell a container from the owner's
 * browser.
 *
 * What a container cannot choose is WHICH PROCESS on this machine holds the
 * other end of the socket. For the owner's browser, editor or curl it is that
 * program; for a container it is Docker's proxy (measured: `com.docker.backend`
 * against `curl` for a host request).
 *
 * AN ALLOW-LIST, NOT A DENY-LIST. A deny-list of known relays is a guess that
 * misses the next one: Podman's gvproxy, Rancher's host-switch, WSL mirrored
 * networking, and every owner-run tunnel (ssh -R, cloudflared, ngrok, a dev
 * tunnel) would all have passed as the owner. So only the owner's own client
 * programs are the owner; anything else on loopback is asked for the token,
 * the same as a phone -- and the refusal names the program, so a new client of
 * the owner's is one line here, not a mystery 401.
 *
 * One netstat snapshot serves every connection that arrives within a short
 * window, and names are cached per PID, so a burst of connections -- a page
 * load, or a container trying hundreds -- costs one or two process spawns, not
 * one per connection. A lookup that cannot answer counts as NOT the owner, and
 * is logged with its reason: the owner can still sign in with the token, and an
 * unverified loopback is exactly what a container is.
 *
 * macOS has the same shape of hole (Docker Desktop, Senka-Setup.command installs
 * there) and is handled the same way, through lsof instead of netstat/tasklist.
 * Linux keeps the plain loopback rule.
 */

import { execFile } from 'node:child_process';
import { isLoopback } from './auth.ts';

/**
 * The owner's own client programs, by image name (lower case, no `.exe`).
 * Browsers, the editor, the desktop app, the shells and CLIs the owner drives
 * Senka from. A VM/container relay or a tunnel is deliberately absent.
 */
export const OWNER_CLIENTS: ReadonlySet<string> = new Set([
  'chrome', 'msedge', 'firefox', 'brave', 'opera', 'vivaldi', 'arc',
  'code', 'code - insiders', 'cursor',
  'senka', 'electron',
  'node',
  'powershell', 'pwsh',
  'curl',
  'claude',
  // macOS (lsof +c 0 names): a browser's sockets belong to its network helper.
  // shortcut: names from the vendors' process layout, not yet measured on a real
  // Mac; a missing one asks for the token (named in the log), it never lets a stranger in.
  'google chrome', 'google chrome helper', 'safari', 'com.apple.webkit.networking',
  'microsoft edge helper', 'brave browser helper', 'arc helper',
  'code helper', 'code helper (plugin)', 'cursor helper', 'senka helper',
]);

interface SocketLike {
  readonly remoteAddress?: string | undefined;
  readonly remotePort?: number | undefined;
  readonly localAddress?: string | undefined;
  readonly localPort?: number | undefined;
  /**
   * Set only on the in-process stand-in mcp-server.ts builds when it re-enters
   * a route: its `remoteAddress` is already the verdict for the real
   * connection. A network socket never carries it.
   */
  readonly senkaVerified?: true;
}

/** Who is at the client end: a process name, or why it could not be told. */
export type PeerAnswer = { readonly name: string } | { readonly why: string };
type Lookup = (server: { host: string; port: number }, client: { host: string; port: number }) => Promise<PeerAnswer>;

const pending = new WeakMap<object, Promise<string>>();
const settled = new WeakMap<object, string>();

// Generous: a lookup that runs out of time is the OWNER getting a 401. Measured
// 2026-10-03: at 3 s, a loaded machine (a full test suite at concurrency 6)
// turned the owner's own loopback calls into 401s. Each connection waits at
// most once -- the verdict is kept for the socket.
const BUDGET_MS = 10_000;

function run(file: string, args: readonly string[]): Promise<{ ok: true; out: string } | { ok: false; why: string }> {
  return new Promise((done) => {
    execFile(file, [...args], { windowsHide: true, timeout: BUDGET_MS, maxBuffer: 32 * 1024 * 1024 }, (err, stdout) =>
      done(err === null ? { ok: true, out: String(stdout) } : { ok: false, why: `${file} failed: ${(err as NodeJS.ErrnoException).code ?? ''} ${err.message}`.trim() }),
    );
  });
}

const plainHost = (h: string): string => (h.startsWith('::ffff:') ? h.slice(7) : h).toLowerCase();

const parseAddr = (a: string): { host: string; port: number } | null => {
  const m = /^(?:\[(.+)\]|(.+)):(\d+)$/.exec(a);
  return m === null ? null : { host: plainHost(m[1] ?? m[2] ?? ''), port: Number(m[3]) };
};
const same = (a: { host: string; port: number } | null, b: { host: string; port: number }): boolean =>
  a !== null && a.port === b.port && a.host === plainHost(b.host) && isLoopback(a.host);

/**
 * The PID holding the client end of a loopback connection, from `netstat -ano`.
 * The CLIENT's row has the client address as local and the server address as
 * foreign; both host and port must match, so neither the server's own row nor
 * another loopback client on the same port can be taken for it.
 */
export function pidFromNetstat(netstat: string, server: { host: string; port: number }, client: { host: string; port: number }): number | null {
  const parse = parseAddr;
  for (const line of netstat.split(/\r?\n/)) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 4 || cols[0]?.toUpperCase() !== 'TCP') continue;
    if (same(parse(cols[1] ?? ''), client) && same(parse(cols[2] ?? ''), server)) {
      const pid = Number(cols[cols.length - 1]);
      if (Number.isInteger(pid) && pid > 0) return pid;
    }
  }
  return null;
}

/** `"name.exe","1234",...` from `tasklist /FO CSV /NH`, as `name` in lower case. */
export function nameFromTasklist(csv: string): string | null {
  const m = /^"([^"]+)"/m.exec(csv.trim());
  if (m === null || m[1] === undefined) return null;
  return m[1].toLowerCase().replace(/\.exe$/, '');
}

// One netstat in flight at a time, reused for a moment: a page load opens
// several connections at once, and an attacker can open hundreds.
let snapshot: { at: number; p: Promise<{ ok: true; out: string } | { ok: false; why: string }> } | null = null;
const SNAPSHOT_MS = 250;
const names = new Map<number, { at: number; p: Promise<string | null> }>();
const NAME_MS = 30_000;

function netstatNow(fresh = false): Promise<{ ok: true; out: string } | { ok: false; why: string }> {
  const now = Date.now();
  if (!fresh && snapshot !== null && now - snapshot.at < SNAPSHOT_MS) return snapshot.p;
  snapshot = { at: now, p: run('netstat', ['-ano']) };
  return snapshot.p;
}

function nameOf(pid: number): Promise<string | null> {
  const now = Date.now();
  const hit = names.get(pid);
  if (hit !== undefined && now - hit.at < NAME_MS) return hit.p;
  const p = run('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH']).then((r) => (r.ok ? nameFromTasklist(r.out) : null));
  names.set(pid, { at: now, p });
  // A failure is not remembered: one slow tasklist must not make this PID a
  // stranger for the next thirty seconds.
  void p.then((n) => {
    if (n === null && names.get(pid)?.p === p) names.delete(pid);
  });
  return p;
}

/** The process name at the client end of a loopback connection. */
export const peerProcess: Lookup = async (server, client) => {
  let ns = await netstatNow();
  // A shared snapshot that failed is not reused: one fresh attempt of our own.
  if (!ns.ok) ns = await netstatNow(true);
  if (!ns.ok) return { why: ns.why };
  let pid = pidFromNetstat(ns.out, server, client);
  // A connection newer than the shared snapshot: one fresh look.
  if (pid === null) {
    ns = await netstatNow(true);
    if (!ns.ok) return { why: ns.why };
    pid = pidFromNetstat(ns.out, server, client);
  }
  if (pid === null) return { why: `no netstat row for ${client.host}:${client.port} -> ${server.host}:${server.port}` };
  const name = await nameOf(pid);
  return name === null ? { why: `tasklist did not name pid ${pid}` } : { name };
};

/**
 * The command at the client end, from macOS `lsof -nP +c 0 -iTCP@host:port
 * -sTCP:ESTABLISHED -Fpcn`: `p<pid>`, `c<command>`, then one `n<local>-><remote>`
 * per socket. Only the CLIENT's row (client -> server) counts, as with netstat;
 * the server's own row for the same pair is the daemon itself.
 */
export function nameFromLsof(out: string, server: { host: string; port: number }, client: { host: string; port: number }): string | null {
  let name: string | null = null;
  for (const line of out.split(/\r?\n/)) {
    const v = line.slice(1);
    if (line.startsWith('p')) name = null;
    else if (line.startsWith('c')) name = v.trim().toLowerCase();
    else if (line.startsWith('n') && name !== null) {
      const [from, to] = v.split('->');
      if (to !== undefined && same(parseAddr(from ?? ''), client) && same(parseAddr(to), server)) return name;
    }
  }
  return null;
}

/**
 * The process name at the client end on macOS. Docker Desktop there has the
 * same hole (a container reaches 127.0.0.1 through Docker's backend process).
 * lsof sees only this user's processes: a root relay is "no row", so it needs
 * the token, as an unverified peer does on Windows.
 */
export const peerProcessMac: Lookup = async (server, client) => {
  const host = plainHost(client.host);
  const r = await run('lsof', ['-nP', '+c', '0', `-iTCP@${host.includes(':') ? `[${host}]` : host}:${client.port}`, '-sTCP:ESTABLISHED', '-Fpcn']);
  if (!r.ok) return { why: r.why };
  const name = nameFromLsof(r.out, server, client);
  return name === null ? { why: `no lsof row for ${client.host}:${client.port} -> ${server.host}:${server.port}` } : { name };
};

const logged = new Set<string>();
function logOnce(key: string, line: string): void {
  if (logged.has(key)) return;
  if (logged.size > 500) logged.clear();
  logged.add(key);
  console.error(line);
}

/**
 * The address authorisation should see for this connection: the real one when
 * the peer is one of the owner's own programs, otherwise a non-loopback label
 * that says why (`client:<name>` or `unverified:<reason>`). Once per socket.
 */
export function effectiveRemote(socket: SocketLike, lookup: Lookup = process.platform === 'darwin' ? peerProcessMac : peerProcess, platform: string = process.platform): Promise<string> {
  const raw = socket.remoteAddress ?? '';
  const known = pending.get(socket);
  if (known !== undefined) return known;
  const p = (async (): Promise<string> => {
    if (socket.senkaVerified === true) return raw;
    if ((platform !== 'win32' && platform !== 'darwin') || !isLoopback(raw)) return raw;
    if (typeof socket.localPort !== 'number' || typeof socket.remotePort !== 'number') return 'unverified:no port pair';
    let a: PeerAnswer;
    try {
      a = await lookup({ host: socket.localAddress ?? '127.0.0.1', port: socket.localPort }, { host: raw, port: socket.remotePort });
    } catch (e) {
      a = { why: `lookup threw: ${String(e)}` };
    }
    if ('why' in a) {
      logOnce(`why:${a.why.slice(0, 60)}`, `auth: a loopback connection could not be identified, so it needs the token: ${a.why}`);
      return `unverified:${a.why.slice(0, 120)}`;
    }
    if (OWNER_CLIENTS.has(a.name)) return raw;
    logOnce(`name:${a.name}`, `auth: loopback client "${a.name}" is not one of the owner's programs (peer-process.ts OWNER_CLIENTS), so it needs the token`);
    return `client:${a.name}`;
  })();
  pending.set(socket, p);
  void p.then((v) => {
    settled.set(socket, v);
    // A lookup that FAILED is not this connection's answer for good: under
    // HTTP/2 the app holds one connection for as long as it runs, so one slow
    // netstat would make the owner a stranger -- every call a 401 -- until a
    // restart. The next request on the connection asks again. A NAMED
    // stranger (`client:`) is an answer and stays.
    if (v.startsWith('unverified:') && pending.get(socket) === p) pending.delete(socket);
  });
  return p;
}

/**
 * The address already decided for this socket, for code that re-dispatches a
 * request (mcp-server.ts) and must carry the verdict, not the raw address.
 * Undecided: a non-loopback label, so a forgotten await fails closed.
 */
export function settledRemote(socket: SocketLike): string {
  return settled.get(socket) ?? (isLoopback(socket.remoteAddress) ? 'unverified:not decided yet' : (socket.remoteAddress ?? ''));
}

/** The words a 401 should add when the address is one of ours. */
export function remoteNote(remote: string): string | null {
  if (remote.startsWith('client:')) return `this machine's program "${remote.slice(7)}" is not one of the owner's clients`;
  if (remote.startsWith('unverified:')) return `the program on this machine could not be identified (${remote.slice(11)})`;
  return null;
}
