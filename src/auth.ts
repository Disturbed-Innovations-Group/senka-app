/**
 * Who is allowed to talk to the daemon.
 *
 * Until now the answer was "whoever can reach the socket", and that was safe
 * only because the socket was loopback. The moment it is not -- Tailscale, a
 * phone on the same Wi-Fi, a tunnel -- this daemon is a remote shell with a
 * chat box. It executes `bash`. There is no weaker way to say it.
 *
 * Named tokens rather than accounts. This began as ONE shared secret, which was
 * right while there was one human: accounts would have added a user table, a
 * password hash, a session store and a login page, and none of that makes a
 * single-owner machine safer than one secret does.
 *
 * What changed is that several people now use it. A shared secret answers "may
 * this request proceed" but not "who is this", so the transcript could not say
 * who asked for a thing or who approved it -- and revoking one person's access
 * meant rotating everyone's. Each person gets their own token; the daemon keeps
 * only its HASH, and the match yields a NAME. That name is what the transcript
 * records. Attribution is a property of what the secret matched, never of
 * anything the page claims about itself.
 *
 * This is deliberately not a login. There is no password to forget, no session
 * to expire, no cookie, and no new credential store: one more entry in a list,
 * and deleting the line is the revocation.
 *
 * Three things this gets right that a naive version gets wrong:
 *
 *   1. Loopback stays open. Requiring a token on 127.0.0.1 would lock the owner
 *      out of their own machine to defend against an attacker who, by
 *      definition, is already on it. It also breaks every local script.
 *
 *   2. The comparison is constant time. A plain `===` leaks the token through
 *      how long the answer takes, one character at a time -- an old, real
 *      attack, and free to avoid.
 *
 *   3. A token in the URL is accepted for ONE path: the event stream, because
 *      EventSource cannot send headers. Everywhere else it must be a header,
 *      since URLs are logged by proxies, kept in history and pasted into chats.
 */

import { timingSafeEqual, randomBytes, createHash } from 'node:crypto';
import { networkInterfaces } from 'node:os';

/**
 * One person who may use this daemon.
 *
 * The hash, never the token. A file of plaintext secrets on the daemon host is
 * a worse thing to own than the sum of the tokens it holds, and nothing here
 * needs to read a token back -- only to recognise one.
 */
export interface Person {
  readonly name: string;
  /** sha256 of the token, hex. */
  readonly hash: string;
  /**
   * This person IS the owner, on their own token. Without it, the owner who
   * gave themselves a personal token (so the transcript names them) was a
   * colleague to every owner-only check -- measured 2026-09-26, their phone
   * was refused notifications "only the owner can turn on".
   */
  readonly owner?: boolean;
}

/** The shared token's holder, or a person marked as the owner. */
export function isOwner(who: string, people: readonly Person[]): boolean {
  return who === 'owner' || people.some((p) => p.name === who && p.owner === true);
}

export interface AuthConfig {
  /** The shared secret. Empty or absent means authentication is off. */
  readonly token?: string;
  /**
   * Named people, each with their own token. Checked before the shared one, so
   * a daemon can carry both while colleagues are being moved across.
   */
  readonly people?: readonly Person[];
  /**
   * Addresses that never need a token. Loopback by default: a caller already
   * on this machine can read the token off disk anyway.
   */
  readonly trustLocal?: boolean;
}

export type AuthVerdict =
  /**
   * `who` is the name the presented secret matched, and it is the ONLY source
   * of a name anywhere in this system. A client-supplied name would be a claim;
   * this is the consequence of holding a secret.
   */
  | { readonly ok: true; readonly who: string }
  | { readonly ok: false; readonly status: 401 | 403; readonly reason: string };

/** A token worth having: 32 random bytes, URL-safe. */
export function newToken(): string {
  return randomBytes(32).toString('base64url');
}

/** What gets stored for a token. The token itself never is. */
export function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/**
 * Compare two secrets without leaking their contents through timing.
 *
 * Length is compared first and separately, which is safe: the length of a
 * token is not the secret, and `timingSafeEqual` throws on a mismatch.
 */
function sameSecret(a: string, b: string): boolean {
  const x = Buffer.from(a, 'utf8');
  const y = Buffer.from(b, 'utf8');
  if (x.length !== y.length) return false;
  return timingSafeEqual(x, y);
}

/** Is this connection from this machine? */
export function isLoopback(remoteAddress: string | undefined): boolean {
  if (remoteAddress === undefined) return false;
  // Node reports IPv4-mapped IPv6 for a v4 connection on a dual-stack socket.
  const a = remoteAddress.startsWith('::ffff:') ? remoteAddress.slice(7) : remoteAddress;
  if (a === '::1') return true;
  // The whole 127/8 block, matched as an ADDRESS rather than a prefix: a
  // `startsWith('127.')` test also accepts `127.0.0.1.example.com`, which is a
  // hostname someone else controls. Node hands us an IP today, so this is not a
  // live hole -- but the function is exported, and the next caller may not.
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(a);
}

/**
 * Is this connection from this machine, counting its own LAN / Tailscale addresses?
 *
 * The Senka window (app/main.js) loads the daemon through the name on its TLS
 * certificate, `<host>.ts.net`, which resolves to this machine's OWN Tailscale
 * address. The connection then arrives from that address, not from 127.0.0.1.
 * Measured 2026-10-12: Settings -> Export in the window got a 403 "only on the
 * machine Senka runs on" while the same request to 127.0.0.1 got 200.
 *
 * Where the line is, measured 2026-10-12 (WSL VM 172.16.0.5 on this PC):
 *   - another DEVICE arrives with its own address and stays remote (VM ->
 *     host vEthernet 172.16.0.1: the daemon saw 172.16.0.5, export 403
 *     even with the owner's token). A peer cannot finish a TCP handshake under
 *     our address, and Tailscale binds each peer to its own 100.x address.
 *   - a VM or container ON this machine that dials one of our OTHER addresses
 *     (100.64.0.10, 192.168.1.20, 192.168.56.10) is NATed by Windows and
 *     arrives FROM that address, so it counts as this machine. That is the
 *     class Docker already had through host.docker.internal -> 127.0.0.1;
 *     it still needs the owner's token (401 without, 403 with a wrong one).
 * `own` is the list reachableAddresses gives (computed elsewhere, because
 * os.networkInterfaces() is slow on this machine).
 */
export function isThisMachine(remoteAddress: string | undefined, own: readonly { host: string }[]): boolean {
  if (isLoopback(remoteAddress)) return true;
  if (remoteAddress === undefined || remoteAddress === '') return false;
  const a = remoteAddress.startsWith('::ffff:') ? remoteAddress.slice(7) : remoteAddress;
  return own.some((o) => o.host === a);
}

/**
 * Was this request addressed to this machine by a local name?
 *
 * A loopback ADDRESS alone does not mean "the owner at this machine".
 * Measured 2026-10-03: Docker Desktop hands a container's request for
 * `host.docker.internal` to the host as 127.0.0.1 -- indistinguishable by
 * address from the owner's own browser -- so every container on this machine
 * was the owner, token or not, and could start turns (TODO -251). What differs
 * is the Host header the client used. A request that reached us through a name
 * other than localhost / a loopback IP is treated as remote and asked for a
 * token, the same way a DNS-rebound page in a browser is.
 *
 * Not a wall against a process that FORGES the header -- only a token is. It
 * closes the ordinary path: every container, compose stack and VM that reaches
 * the host the documented way. Absent Host counts as not local: every HTTP/1.1
 * client sends one, and Node refuses HTTP/1.1 requests without it.
 */
export function isLocalHost(host: string | string[] | undefined): boolean {
  const h = (Array.isArray(host) ? host[0] : host)?.trim().toLowerCase();
  if (h === undefined || h === '') return false;
  // Port off the end; IPv6 literals are bracketed in Host.
  const name = h.startsWith('[') ? h.slice(1, h.indexOf(']')) : h.replace(/:\d+$/, '');
  return name === 'localhost' || isLoopback(name);
}

/**
 * Decide whether one request may proceed.
 *
 * `urlToken` is passed only for the event stream, where the browser's
 * EventSource cannot set a header. Every other route must present the token in
 * `Authorization: Bearer <token>`.
 */
export function authorise(
  cfg: AuthConfig,
  req: { readonly headers: Record<string, string | string[] | undefined>; readonly remoteAddress?: string },
  urlToken?: string,
): AuthVerdict {
  const expected = cfg.token ?? '';
  const people = cfg.people ?? [];

  // Nothing configured at all: this daemon is not asking who anyone is.
  if (expected === '' && people.length === 0) return { ok: true, who: 'owner' };

  if (cfg.trustLocal !== false && isLoopback(req.remoteAddress) && isLocalHost(req.headers['host'])) return { ok: true, who: 'owner' };

  const header = req.headers['authorization'];
  const raw = Array.isArray(header) ? header[0] : header;
  const presented =
    typeof raw === 'string' && /^Bearer /i.test(raw) ? raw.slice(7).trim() : (urlToken ?? '');

  if (presented === '') {
    return { ok: false, status: 401, reason: 'this daemon needs a token: Authorization: Bearer <token>' };
  }

  /**
   * Every person is checked, and the loop never exits early.
   *
   * Returning on the first match would make the answer arrive sooner for a
   * token belonging to whoever is listed first -- which leaks position in the
   * list, and with it a way to probe. The hash comparison is already constant
   * time; stopping early would throw that away one level up.
   */
  const digest = hashToken(presented);
  let matched: string | null = null;
  for (const p of people) {
    if (sameSecret(digest, p.hash)) matched = p.name;
  }
  if (matched !== null) return { ok: true, who: matched };

  // The shared token still works, as the owner. Removing it would lock out
  // every script and phone bookmark the moment the first person is added.
  if (expected !== '' && sameSecret(presented, expected)) return { ok: true, who: 'owner' };

  // 403, not 401: the caller did present something. Saying "unauthorised"
  // would invite a retry with the same wrong secret forever.
  return { ok: false, status: 403, reason: 'that token is not valid for this daemon' };
}

/**
 * Addresses another device could reach this daemon on.
 *
 * Tailscale first, then the LAN, then loopback: that is the order they are
 * useful in. A `100.x` address is a Tailscale one and works from anywhere
 * that tailnet reaches; a `192.168.x` works on this Wi-Fi; loopback works
 * only here, and is listed last so it is not mistaken for something to send
 * to a phone.
 *
 * Bound to loopback, there is nothing to offer and the list says so by being
 * loopback alone -- rather than listing addresses that will refuse the
 * connection, which reads as a broken daemon rather than a deliberate bind.
 */
export function reachableAddresses(bind: string): readonly { kind: string; host: string }[] {
  const local = bind === '127.0.0.1' || bind === '::1' || bind === 'localhost';
  if (local) return [{ kind: 'this machine', host: '127.0.0.1' }];

  const out: { kind: string; host: string }[] = [];
  for (const [, addrs] of Object.entries(networkInterfaces())) {
    for (const a of addrs ?? []) {
      if (a.family !== 'IPv4' || a.internal) continue;
      if (a.address.startsWith('100.')) out.push({ kind: 'Tailscale', host: a.address });
      else out.push({ kind: 'this network', host: a.address });
    }
  }

  // Tailscale first: it is the one that works away from this Wi-Fi.
  out.sort((x, y) => (x.kind === 'Tailscale' ? -1 : y.kind === 'Tailscale' ? 1 : 0));
  out.push({ kind: 'this machine', host: '127.0.0.1' });
  return out;
}

/**
 * Refuse to run a non-loopback bind without a token.
 *
 * Returns the reason to refuse, or null to proceed. This is the guard that
 * makes the whole module worth having: a config that binds wide and forgets the
 * token is the exact mistake that turns a helpful daemon into an open shell,
 * and it is silent -- everything works, for everyone.
 */
export function refuseUnsafeBind(
  bind: string,
  token: string | undefined,
  people?: readonly Person[],
): string | null {
  const local = bind === '127.0.0.1' || bind === '::1' || bind === 'localhost';
  if (local) return null;
  if (token !== undefined && token !== '') return null;
  // Named people are authentication too. Without this, moving from the shared
  // token to per-person tokens would refuse to start -- and the obvious way out
  // of that refusal is to put the shared token back, undoing the change.
  if (people !== undefined && people.length > 0) return null;
  return (
    `refusing to bind to ${bind} with no token: this daemon runs shell commands, ` +
    'so an unauthenticated non-loopback bind is remote code execution. ' +
    'Set FABLE_TOKEN, add a person with `senka invite <name>`, or bind to 127.0.0.1.'
  );
}
