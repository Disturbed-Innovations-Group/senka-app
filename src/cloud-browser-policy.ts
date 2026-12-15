import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isPrivateHost } from './net-private.ts';

/**
 * Production hosts, never named in code (no-hardcoded-repo.test.ts): every URL host in
 * config/sign-in.json (the apps' live backends and sites, a leading www. dropped) plus
 * SENKA_CLOUD_PROD_HOSTS (comma-separated). The cloud image must ship config/sign-in.json.
 */
export function prodHosts(file = join(import.meta.dirname, '..', 'config', 'sign-in.json'), env = process.env['SENKA_CLOUD_PROD_HOSTS'] ?? ''): string[] {
  const hosts = new Set(env.split(',').map((h) => h.trim().toLowerCase()).filter((h) => h !== ''));
  const walk = (v: unknown): void => {
    if (typeof v === 'string') { const u = URL.parse(v); if (u !== null && /^https?:$/.test(u.protocol)) hosts.add(u.hostname.toLowerCase().replace(/^www\./, '')); }
    else if (v !== null && typeof v === 'object') for (const x of Object.values(v)) walk(x);
  };
  try { walk(JSON.parse(readFileSync(file, 'utf8'))); } catch { /* no file: only the env names production */ }
  return [...hosts];
}
export const PROD_HOSTS: readonly string[] = prodHosts();

export function cloudBrowserRefusal(raw: string, allow: readonly string[]): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return 'the cloud browser needs a full HTTP or HTTPS URL';
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return 'the cloud browser only allows HTTP and HTTPS';
  const host = url.hostname.replace(/\.+$/, '');
  if (isPrivateHost(host) || host === 'internal' || host.endsWith('.internal')) {
    return 'private network destinations are refused in the cloud browser';
  }
  if (PROD_HOSTS.some((p) => host === p || host.endsWith('.' + p)) || host === 'app.netlify.com') {
    return 'production and infrastructure destinations are refused in the cloud browser';
  }

  try {
    // Apply the same rules to escaped path segments and repeated separators.
    url.pathname = decodeURIComponent(url.pathname).replace(/[\\/]+/g, '/');
  } catch {
    return 'the cloud browser refuses malformed URL paths';
  }
  const path = url.pathname.toLowerCase();
  if (
    (host === 'supabase.com' && /^\/dashboard(?:\/|$)/.test(path)) ||
    (host.endsWith('.supabase.co') && /^\/(?:(?:(?:auth|storage)\/v1\/)?admin|dashboard|pg|pg-meta)(?:\/|$)/.test(path)) ||
    (host === 'fly.io' && /^\/(?:dashboard|apps|organizations|user)(?:\/|$)/.test(path)) ||
    (host === 'github.com' && (/\/settings(?:\/|$)/.test(path) || /^\/[^/]+\/[^/]+\/pull\/[^/]+\/merge(?:\/|$)/.test(path))) ||
    (host === 'api.github.com' && /^\/repos\/[^/]+\/[^/]+\/(?:pulls\/[^/]+\/merge|merges|merge-upstream)(?:\/|$)/.test(path))
  ) {
    return 'infrastructure, settings, and merge endpoints are refused in the cloud browser';
  }
  if (allow.length !== 0 && !allow.some((entry) => entry.toLowerCase().replace(/\.+$/, '') === host)) {
    return 'the host is outside the cloud browser allowlist';
  }
  return null;
}
