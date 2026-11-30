/**
 * Hosts that are this machine or its local network.
 *
 * Shared by `fetch` (tools.ts), which refuses them outright, and the browser
 * (browser-policy.ts), which allows them only to the owner. One definition,
 * so the two cannot drift: a range added for one is added for both.
 *
 * Loopback and the private ranges, so neither tool can become a path back into
 * this machine's own services -- this daemon among them, which would let a
 * worker drive the system that is supposed to be driving it.
 */
import { BlockList, isIP } from 'node:net';

const PRIVATE = new BlockList();
// IPv4 rules also match the IPv4-mapped IPv6 form (::ffff:127.0.0.1 is loopback).
for (const [net, bits] of [['127.0.0.0', 8], ['10.0.0.0', 8], ['0.0.0.0', 8], ['192.168.0.0', 16], ['172.16.0.0', 12], ['169.254.0.0', 16]] as const) {
  PRIVATE.addSubnet(net, bits, 'ipv4');
}
PRIVATE.addAddress('::', 'ipv6');
PRIVATE.addAddress('::1', 'ipv6');
PRIVATE.addSubnet('fc00::', 7, 'ipv6'); // unique-local
PRIVATE.addSubnet('fe80::', 10, 'ipv6'); // link-local

export function isPrivateHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h.endsWith('.localhost')) return true;
  // IP literals only; a NAME that resolves to a private address is not caught
  // here, and cannot be without resolving it first. Stated rather than implied.
  const v = isIP(h);
  return v !== 0 && PRIVATE.check(h, v === 6 ? 'ipv6' : 'ipv4');
}

/**
 * fetch for a worker: follows at most `max` redirects itself, so every hop is
 * checked like the first -- https only, never a private host. With
 * `redirect: 'follow'` a public URL could bounce to this machine's own services.
 */
export async function fetchPublic(url: URL, init: RequestInit, max = 5): Promise<Response> {
  let at = url;
  for (let hop = 0; ; hop++) {
    const res = await fetch(at, { ...init, redirect: 'manual' });
    const loc = res.headers.get('location');
    if (res.status < 300 || res.status > 399 || loc === null) return res;
    await res.body?.cancel();
    if (hop >= max) throw new Error(`more than ${max} redirects`);
    const next = new URL(loc, at);
    if (next.protocol !== 'https:') throw new Error(`redirected to ${next.protocol}; only https is allowed`);
    if (isPrivateHost(next.hostname)) throw new Error(`redirected to a private address: ${next.hostname}`);
    at = next;
  }
}
