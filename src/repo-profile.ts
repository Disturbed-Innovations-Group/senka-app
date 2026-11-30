/**
 * What a repository IS, read the same way for every repository: one file at its
 * root, `senka.json`, travelling with the code. Owner, 2026-10-29: "svaki repo
 * mora da ima istu isplaniranu i istu stvar" -- before this, what Senka knew of a
 * repository sat in four places (config/live-sites.json, config/netlify-builds.json,
 * CLAUDE.md, the vault), and every repository answered "in prod" its own way.
 *
 * {
 *   "sites": [{ "name": "Gledao", "shipId": "review", "paths": ["apps/review/"], "except": [],
 *               "version": "https://gledao.com/build-info.json",
 *               "netlifySiteId": "cb1f…", "deploy": "npm run deploy:review" }]
 * }
 *
 * A site is how production is seen. Its live commit comes from `version` (a
 * build-info.json the site serves) or, failing that, from Netlify's published
 * deploy (`netlifySiteId`; Netlify records the commit of every build it makes
 * from Git). `deploy: "netlify-build"` = Ship it starts that Netlify build itself
 * (src/netlify-build.mjs); any other command is run by the repository's own queue.
 *
 * No file: the profile is DERIVED (a Netlify link folder = one site), so a new
 * repository is described from its first session, and Senka's list
 * (state/repo-profiles.json) records which repositories run on a derived one.
 */

import { readFileSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { git } from './worktree.ts';

export interface Site {
  readonly name: string;
  /** Stable key emitted by this repository's Ship it planner; null = no planner mapping. */
  readonly shipId: string | null;
  /** Files this site shows (empty = every file). */
  readonly paths: readonly string[];
  /** Files it never shows (another site's). */
  readonly except: readonly string[];
  /** https URL of a build-info.json naming the commit the live build came from. */
  readonly version: string | null;
  readonly netlifySiteId: string | null;
  readonly deploy: string | null;
}

/**
 * A production backend: a Supabase project whose edge functions and migrations
 * live in this repository (backend-prod.ts). Work that changes them is in
 * production only once that project holds them, not when the site does.
 */
export interface Backend {
  readonly name: string;
  /** The PRODUCTION Supabase project ref. */
  readonly supabaseProject: string;
  /** The vault key name of a Management API token for it; passed to the vault by name only. */
  readonly tokenKey: string;
  /** Folder of migration files, e.g. "supabase/migrations/"; null = none. */
  readonly migrations: string | null;
  /** Folder of edge functions, one folder each, e.g. "supabase/functions/"; null = none. */
  readonly functions: string | null;
}

export interface RepoProfile {
  readonly sites: readonly Site[];
  readonly backends: readonly Backend[];
  /** `file`: the repository's senka.json; `derived`: none, read off the repository. */
  readonly source: 'file' | 'derived';
}

const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v.trim() : null);

/** One senka.json; throws on a file that is not a profile, so a broken one is said, never read as "no sites". */
export function parseProfile(text: string): RepoProfile {
  const doc = JSON.parse(text) as { sites?: unknown; backends?: unknown };
  if (doc === null || typeof doc !== 'object' || !Array.isArray(doc.sites)) throw new Error('senka.json has no "sites" list');
  const sites = doc.sites.map((raw, i): Site => {
    const s = (raw ?? {}) as Record<string, unknown>;
    const version = str(s.version);
    if (version !== null && !version.startsWith('https://')) throw new Error(`site ${i}: "version" must be an https URL`);
    const netlifySiteId = str(s.netlifySiteId);
    if (netlifySiteId !== null && !/^[0-9a-f-]{36}$/i.test(netlifySiteId)) throw new Error(`site ${i}: "netlifySiteId" is not a Netlify site id`);
    const shipId = str(s.shipId);
    if (shipId !== null && !/^[a-z0-9][a-z0-9_-]*$/.test(shipId)) throw new Error(`site ${i}: "shipId" is not a planner site key`);
    return { name: str(s.name) ?? `site ${i + 1}`, shipId, paths: strs(s.paths), except: strs(s.except), version, netlifySiteId, deploy: str(s.deploy) };
  });
  const shipIds = sites.flatMap((s) => s.shipId === null ? [] : [s.shipId]);
  if (new Set(shipIds).size !== shipIds.length) throw new Error('site "shipId" values must be unique');
  if (doc.backends !== undefined && !Array.isArray(doc.backends)) throw new Error('"backends" must be a list');
  const backends = (Array.isArray(doc.backends) ? doc.backends : []).map((raw, i): Backend => {
    const b = (raw ?? {}) as Record<string, unknown>;
    const supabaseProject = str(b.supabaseProject);
    if (supabaseProject === null || !/^[a-z]{20}$/.test(supabaseProject)) throw new Error(`backend ${i}: "supabaseProject" is not a Supabase project ref`);
    // It goes on a command line, so only a plain name.
    const tokenKey = str(b.tokenKey);
    if (tokenKey === null || !/^[A-Z][A-Z0-9_]*$/.test(tokenKey)) throw new Error(`backend ${i}: "tokenKey" is not a vault key name`);
    return { name: str(b.name) ?? supabaseProject, supabaseProject, tokenKey, migrations: str(b.migrations), functions: str(b.functions) };
  });
  return { sites, backends, source: 'file' };
}

/** No senka.json: a Netlify link folder (.netlify/state.json) is one site that Netlify builds from Git. */
export function deriveProfile(root: string): RepoProfile {
  try {
    const id = str((JSON.parse(readFileSync(join(root, '.netlify', 'state.json'), 'utf8')) as { siteId?: unknown }).siteId);
    if (id !== null && /^[0-9a-f-]{36}$/i.test(id)) {
      return { sites: [{ name: 'Netlify', shipId: null, paths: [], except: [], version: null, netlifySiteId: id, deploy: 'netlify-build' }], backends: [], source: 'derived' };
    }
  } catch {
    // No link folder: nothing derived, the repository has no site.
  }
  return { sites: [], backends: [], source: 'derived' };
}

/**
 * The repository's profile: senka.json as the integration branch holds it (what
 * was merged, not whatever a working copy has), else the production branch,
 * else the working file, else derived. A senka.json that does not parse is an
 * error, never "no sites": a broken file must not turn every site off.
 */
export async function readRepoProfile(root: string): Promise<RepoProfile> {
  for (const ref of ['development', 'main', 'master']) {
    const r = await git(['show', `${ref}:senka.json`], root);
    if (r.code === 0) return parseProfile(r.text);
  }
  let text: string | null = null;
  try {
    text = await readFile(join(root, 'senka.json'), 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
  return text === null ? deriveProfile(root) : parseProfile(text);
}

/** Senka's list of repositories and how each is described (state/repo-profiles.json); written only when it changes. */
export async function noteProfile(file: string, root: string, p: RepoProfile): Promise<void> {
  let list: Record<string, unknown> = {};
  try {
    list = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') console.error(`repo profiles: ${file} not read, rewritten -- ${String(e)}`);
  }
  const entry = { source: p.source, sites: p.sites.map((s) => s.name) };
  if (JSON.stringify(list[root]) === JSON.stringify(entry)) return;
  list[root] = entry;
  await writeFile(file, JSON.stringify(list, null, 2) + '\n', 'utf8');
}
