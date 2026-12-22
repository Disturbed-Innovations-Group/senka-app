/**
 * Who each part of Senka is for (owner, 2026-12-22): TIM -- the people who use
 * Senka -- or KREATOR -- whoever maintains it. The registry is config/systems.json;
 * this module answers "which system owns this file" and audits the repository
 * against it, so nothing new lands without a place (src/systems.test.ts).
 */

import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';

export type Namena = 'TIM' | 'KREATOR';

export interface SystemEntry {
  id: string;
  ime: string;
  namena: Namena;
  kanal: string;
  zakljucan?: string;
  /** Stems of top-level src/ files (`*` wildcard). */
  src?: string[];
  /** Repository paths; a trailing `/` is a folder, `*` a wildcard. */
  paths?: string[];
  /** Names under state/ this system writes. */
  belezi?: string[];
  tabele?: string[];
  rute?: string[];
  tabovi?: string[];
}

/** A KREATOR file the owner keeps in the public copy, and why (owner, 2026-12-22). */
export interface Izuzetak {
  file: string;
  system: string;
  oznaka: string;
}

export interface Registry {
  systems: SystemEntry[];
  izuzeci: Izuzetak[];
}

export const REGISTRY_FILE = 'config/systems.json';

export function loadRegistry(root: string): Registry {
  const r = JSON.parse(readFileSync(join(root, REGISTRY_FILE), 'utf8')) as Registry;
  return { systems: r.systems ?? [], izuzeci: r.izuzeci ?? [] };
}

function wild(pattern: string, text: string): boolean {
  if (!pattern.includes('*')) return pattern === text;
  const esc = (s: string) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp('^' + pattern.split('*').map(esc).join('.*') + '$', 's').test(text);
}

function stem(base: string): string {
  for (const ext of ['.d.mts', '.mts', '.mjs', '.ts', '.js']) if (base.endsWith(ext)) return base.slice(0, -ext.length);
  return base;
}

/** Tests travel with the system of the code they test, so they are not assigned on their own. */
export function isTestFile(p: string): boolean {
  return p.startsWith('src/') && (p.includes('.test.') || p.startsWith('src/test-fixtures/'));
}

/** The system that owns a file: the most specific claim wins; a tie is a conflict. */
export function ownerOf(reg: Registry, p: string): { id: string | null; conflict?: string[] } {
  const hits: { id: string; score: number }[] = [];
  for (const s of reg.systems) {
    if (p.startsWith('src/') && !p.slice(4).includes('/')) for (const st of s.src ?? []) if (wild(st, stem(p.slice(4)))) hits.push({ id: s.id, score: 1000 + st.length });
    for (const pat of s.paths ?? []) {
      if (pat.endsWith('/') ? p.startsWith(pat) : wild(pat, p)) hits.push({ id: s.id, score: pat.split('*').join('').length });
    }
  }
  if (hits.length === 0) return { id: null };
  const top = Math.max(...hits.map((h) => h.score));
  const ids = [...new Set(hits.filter((h) => h.score === top).map((h) => h.id))];
  return ids.length === 1 ? { id: ids[0]! } : { id: null, conflict: ids };
}

/** What the code itself shows: cloud tables, /api/ prefixes, Settings tabs. */
export function foundInCode(root: string): { tabele: string[]; rute: string[]; tabovi: string[] } {
  const tabele = new Set<string>();
  const mig = join(root, 'cloud/supabase/migrations');
  if (existsSync(mig)) {
    for (const f of readdirSync(mig)) for (const m of readFileSync(join(mig, f), 'utf8').matchAll(/create table (?:if not exists )?public\.([a-z_]+)/g)) tabele.add(m[1]!);
  }
  const rute = new Set<string>();
  for (const f of readdirSync(join(root, 'src'))) {
    if (!f.endsWith('.ts') || f.includes('.test.')) continue;
    for (const line of readFileSync(join(root, 'src', f), 'utf8').split('\n')) {
      // A route a comment only names is not one the code serves or calls.
      if (/^\s*(\*|\/\/|\/\*)/.test(line)) continue;
      for (const m of line.matchAll(/['"`(]\/api\/([a-z][a-z-]*)/g)) rute.add(m[1]!);
    }
  }
  const ui = readFileSync(join(root, 'web/settings-ui.js'), 'utf8');
  const at = ui.indexOf('const TABS = [');
  const blk = at < 0 ? '' : ui.slice(at, ui.indexOf('\n];', at));
  const tabovi = new Set([...blk.matchAll(/^\s*(?:\{\s*)?id: '([a-z-]+)'/gm)].map((m) => m[1]!));
  return { tabele: [...tabele].sort(), rute: [...rute].sort(), tabovi: [...tabovi].sort() };
}

export interface Audit {
  unassigned: string[];
  conflicts: string[];
  /** Names found in the code no system claims, or two do: "kind:name[ -> a,b]". */
  unclaimed: string[];
  twice: string[];
  /** KREATOR files that go into the public copy without an entry in izuzeci. */
  unmarked: string[];
  /** izuzeci entries that no longer match a KREATOR file in the public copy. */
  stale: string[];
  perSystem: Map<string, string[]>;
}

export function audit(reg: Registry, files: readonly string[], found: ReturnType<typeof foundInCode>, inPublicCopy: (p: string) => boolean): Audit {
  const a: Audit = { unassigned: [], conflicts: [], unclaimed: [], twice: [], unmarked: [], stale: [], perSystem: new Map(reg.systems.map((s) => [s.id, []])) };
  const namena = new Map(reg.systems.map((s) => [s.id, s.namena]));
  const marked = new Map(reg.izuzeci.map((e) => [e.file, e]));
  const creatorPublic = new Set<string>();
  for (const p of files) {
    if (isTestFile(p)) continue;
    const o = ownerOf(reg, p);
    if (o.conflict) a.conflicts.push(`${p} -> ${o.conflict.join(',')}`);
    else if (o.id === null) a.unassigned.push(p);
    else {
      a.perSystem.get(o.id)!.push(p);
      if (namena.get(o.id) === 'KREATOR' && inPublicCopy(p)) {
        creatorPublic.add(p);
        if (marked.get(p)?.system !== o.id) a.unmarked.push(`${p} (${o.id})`);
      }
    }
  }
  for (const e of reg.izuzeci) if (!creatorPublic.has(e.file)) a.stale.push(e.file);
  for (const [key, names] of [['tabele', found.tabele], ['rute', found.rute], ['tabovi', found.tabovi]] as const) {
    for (const n of names) {
      const who = reg.systems.filter((s) => (s[key] ?? []).includes(n)).map((s) => s.id);
      if (who.length === 0) a.unclaimed.push(`${key}:${n}`);
      else if (who.length > 1) a.twice.push(`${key}:${n} -> ${who.join(',')}`);
    }
  }
  const seen = new Map<string, string>();
  for (const s of reg.systems) for (const n of s.belezi ?? []) {
    if (seen.has(n)) a.twice.push(`belezi:${n} -> ${seen.get(n)},${s.id}`);
    else seen.set(n, s.id);
  }
  return a;
}
