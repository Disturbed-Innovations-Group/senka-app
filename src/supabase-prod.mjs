/**
 * Reads a production Supabase project for the "in prod" check (backend-prod.ts):
 * which edge functions are deployed and when, and one READ-ONLY catalog query.
 * Never deploys, never writes: the query goes to the Management API's
 * read-only endpoint.
 *
 * Plain JS on purpose, like netlify-build.mjs: the daemon runs it through the
 * vault's `run` verb so the token lives only in this child's environment. Args:
 *   <TOKEN_KEY> functions <ref>
 *   <TOKEN_KEY> query <ref> <file holding the SQL>
 * It prints one JSON line and never the token.
 */

import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const API = 'https://api.supabase.com/v1';

/** slug -> last deploy time in ms, for every function not removed. */
export async function deployedFunctions(ref, token, f = fetch) {
  const r = await f(`${API}/projects/${ref}/functions`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(30_000) });
  if (!r.ok) return { ok: false, error: `GET /projects/${ref}/functions answered ${r.status}` };
  const list = await r.json();
  if (!Array.isArray(list)) return { ok: false, error: 'the functions list is not a list' };
  const functions = [];
  for (const fn of list) {
    if (typeof fn?.slug !== 'string' || fn.status === 'REMOVED') continue;
    const raw = typeof fn.updated_at === 'number' ? fn.updated_at : Date.parse(String(fn.updated_at));
    // The API names milliseconds; a value in seconds is read as such rather than as 1970.
    const updatedAt = raw < 1e12 ? raw * 1000 : raw;
    if (Number.isFinite(updatedAt)) functions.push({ slug: fn.slug, updatedAt });
  }
  return { ok: true, functions };
}

export async function readOnlyQuery(ref, token, sql, f = fetch) {
  const r = await f(`${API}/projects/${ref}/database/query/read-only`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query: sql }),
    signal: AbortSignal.timeout(60_000),
  });
  const text = await r.text();
  if (!r.ok) return { ok: false, error: `the read-only query answered ${r.status}: ${text.slice(0, 300)}` };
  const rows = JSON.parse(text);
  return Array.isArray(rows) ? { ok: true, rows } : { ok: false, error: 'the query answered no rows list' };
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [key = '', mode = '', ref = '', file = ''] = process.argv.slice(2);
  const token = /^[A-Z][A-Z0-9_]*$/.test(key) ? process.env[key] : undefined;
  const run = async () => {
    if (!token) return { ok: false, error: `${key} is not set` };
    if (!/^[a-z]{20}$/.test(ref)) return { ok: false, error: `not a Supabase project ref: ${ref}` };
    if (mode === 'functions') return deployedFunctions(ref, token);
    if (mode === 'query') return readOnlyQuery(ref, token, await readFile(file, 'utf8'));
    return { ok: false, error: `unknown mode ${mode}` };
  };
  const r = await run().catch((e) => ({ ok: false, error: String(e) }));
  console.log(JSON.stringify(r));
  process.exitCode = r.ok ? 0 : 1;
}
