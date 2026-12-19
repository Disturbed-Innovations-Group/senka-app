/**
 * HTTPS, when there is a certificate for it.
 *
 * The microphone is why this exists. A browser gives a page access to the
 * microphone only in a SECURE CONTEXT: https, or localhost. On a phone
 * reaching this daemon over Tailscale the address is neither, so the
 * getUserMedia call is refused before any permission prompt appears -- the
 * button simply does nothing, with no error the user can act on.
 *
 * Nothing else here needs TLS. The traffic already crosses an encrypted
 * WireGuard tunnel between two of your own machines; this is not about
 * confidentiality, it is about a rule the browser applies to the address bar.
 *
 * The certificate comes from `tailscale cert`, which is free and automatic on
 * a tailnet where HTTPS is enabled. This module does not issue one: issuing
 * requires the tailnet's own setting, which lives in an admin console and not
 * on this machine. It finds what is there and reports honestly when nothing
 * is.
 */

import { X509Certificate } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

export interface TlsMaterial {
  readonly cert: Buffer;
  readonly key: Buffer;
  /** The name the certificate is for, which is the only name it works under. */
  readonly domain: string;
}

/**
 * Why TLS is not on, in words a human can act on.
 *
 * Three different absences, three different actions. Collapsing them into
 * "no certificate" is what makes a person try the same thing twice.
 */
export type TlsStatus =
  | { readonly kind: 'ready'; readonly material: TlsMaterial }
  | { readonly kind: 'no-domain'; readonly why: string }
  | { readonly kind: 'no-files'; readonly domain: string; readonly looked: readonly string[] }
  | { readonly kind: 'unreadable'; readonly domain: string; readonly why: string };

/**
 * Where a certificate for `domain` would be.
 *
 * `tailscale cert <domain>` writes `<domain>.crt` and `<domain>.key` into the
 * working directory it was run from, so the state directory is where this
 * daemon's own copy belongs: beside the sessions, inside the folder that is
 * already excluded from git.
 */
export function certPaths(stateRoot: string, domain: string): { cert: string; key: string } {
  return {
    cert: join(stateRoot, 'tls', `${domain}.crt`),
    key: join(stateRoot, 'tls', `${domain}.key`),
  };
}

/**
 * Load the certificate, if there is one.
 *
 * Never throws: a daemon that refuses to start because TLS is unavailable is
 * worse than one that starts on http and says so. The caller decides.
 */
export async function loadTls(stateRoot: string, domain: string | null): Promise<TlsStatus> {
  if (domain === null || domain === '') {
    return {
      kind: 'no-domain',
      why: 'no Tailscale domain is known for this machine',
    };
  }

  const paths = certPaths(stateRoot, domain);
  const cert = await readFile(paths.cert).catch(() => null);
  const key = await readFile(paths.key).catch(() => null);

  if (cert === null || key === null) {
    return { kind: 'no-files', domain, looked: [paths.cert, paths.key] };
  }

  // A file that exists but holds nothing is a distinct failure from one that
  // is absent: it usually means an issuing command failed halfway and left a
  // stub, and reporting it as "not found" sends the reader looking in the
  // wrong place.
  if (cert.length === 0 || key.length === 0) {
    return { kind: 'unreadable', domain, why: 'the certificate or key file is empty' };
  }

  // Checked rather than assumed: a PEM starts with a BEGIN line, and anything
  // else here is a file that will make Node throw at listen time with a
  // message about the TLS context rather than about this file.
  const head = cert.subarray(0, 40).toString('utf8');
  if (!head.includes('-----BEGIN')) {
    return { kind: 'unreadable', domain, why: `${paths.cert} is not a PEM certificate` };
  }

  return { kind: 'ready', material: { cert, key, domain } };
}

/**
 * What the panel says when the renewal did not happen, or null.
 *
 * The daily task (scripts/enable-https.ps1) renews with 30 days left, so under
 * 14 means it has been failing. Measured 2026-12-19: a certificate expired with
 * the daemon still saying "https on", and the desktop window stopped opening.
 */
export function tlsExpiryProblem(s: TlsStatus, now = Date.now()): string | null {
  if (s.kind !== 'ready') return null;
  const until = new Date(new X509Certificate(s.material.cert).validTo);
  const days = (until.getTime() - now) / 86_400_000;
  if (days >= 14) return null;
  return `the https certificate ${days < 0 ? 'expired' : 'expires'} on ${until.toISOString().slice(0, 10)} and was not renewed; run scripts/enable-https.ps1 (its log: state/https-renew.log)`;
}

/** What to tell the human, per status. One line, naming the next action. */
export function tlsMessage(s: TlsStatus): string {
  switch (s.kind) {
    case 'ready':
      return `https on, certificate for ${s.material.domain}`;
    case 'no-domain':
      return `http only: ${s.why}. The microphone will not work from a phone.`;
    case 'no-files':
      return (
        `http only: no certificate for ${s.domain}. ` +
        `Run scripts/enable-https.ps1 to fetch one. The microphone will not work from a phone until then.`
      );
    case 'unreadable':
      return `http only: ${s.why}. Delete the files and run scripts/enable-https.ps1 again.`;
  }
}
