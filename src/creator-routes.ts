/**
 * The "Tim / Kreator" page's routes (owner, 2026-12-22): what each part of Senka
 * and each record is for -- TIM or KREATOR -- and moving it, by the owner only.
 *
 * Three gates, all here: this is the creator's Senka (the repository names a
 * public copy -- config/public-copy.json never goes public, so no colleague's
 * Senka has it); the caller holds the strict owner credential (explicitOwner,
 * the one that guards keys); and the call comes from this computer. A record
 * moves at once (through the team server); a whole system moves in a work
 * session of its own and reaches the team at the next ship it. Every move is
 * one line in state/creator-moves.jsonl.
 */

import type { IncomingHttpHeaders } from 'node:http';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { appendFile, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { AuthConfig } from './auth.ts';
import { explicitOwner } from './local-authority.ts';
import { PUBLIC_COPY_CONFIG } from './public-copy.ts';
import { isKnowledgeKind, type KnowledgeKind } from './team-knowledge.ts';
import { audit, foundInCode, loadRegistry, type Namena, type Registry } from './systems.ts';

export const isCreatorRoute = (path: string): boolean => path === '/api/creator' || path.startsWith('/api/creator/');

/** The one switch "this is the creator's Senka": the repository it runs from publishes the public copy. */
export function isCreatorSenka(root: string): boolean {
  return existsSync(join(root, PUBLIC_COPY_CONFIG));
}

export const MOVES_FILE = 'creator-moves.jsonl';
/** Records the owner already saw on the page; a record not in it is new and waits for a place. */
export const SEEN_FILE = 'creator-seen.json';

export type RecordKind = 'skill' | 'mcp' | KnowledgeKind;
const isRecordKind = (v: unknown): v is RecordKind => v === 'skill' || v === 'mcp' || isKnowledgeKind(v);

export interface RecordRow {
  kind: RecordKind;
  name: string;
  /** What the owner reads (rules and knowledge); absent: the name is the title. */
  title?: string;
  namena: Namena;
  /** Who published it to the team, and when (skills). */
  by?: string | null;
  at?: string | null;
}

export interface CreatorDeps {
  /** The repository this Senka runs from. */
  root: string;
  stateRoot: string;
  /** `git ls-files` of root. */
  files: () => Promise<string[]>;
  inPublicCopy: (path: string) => boolean;
  /** Records that already have a way to the team. `why` says what could not be read. */
  records: () => Promise<{ rows: RecordRow[]; why: string[] }>;
  moveRecord: (kind: RecordRow['kind'], name: string, toTeam: boolean) => Promise<void>;
  /** Opens the work session that moves a whole system; returns its id. */
  moveSystem: (id: string, to: Namena, brief: string, who: string) => Promise<string>;
  now?: () => string;
}

interface Request {
  method: string;
  path: string;
  auth: AuthConfig;
  headers: IncomingHttpHeaders;
  isLocal: () => Promise<boolean>;
  body: () => Promise<Record<string, unknown>>;
}

export interface Move {
  at: string;
  who: string;
  kind: RecordKind | 'system';
  name: string;
  from: Namena;
  to: Namena;
  session?: string;
}

const answer = (status: number, body: unknown) => ({ status, body });
const isNamena = (v: unknown): v is Namena => v === 'TIM' || v === 'KREATOR';

async function readMoves(stateRoot: string): Promise<Move[]> {
  let text: string;
  try {
    text = await readFile(join(stateRoot, MOVES_FILE), 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw e;
  }
  const out: Move[] = [];
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    try {
      out.push(JSON.parse(line) as Move);
    } catch {
      // A torn last line (a crash mid-append) is skipped, never the whole log.
    }
  }
  return out;
}

/** Names under state/ no system claims: what runs on this computer but has no place yet. */
export function unclaimedState(reg: Registry, stateRoot: string): string[] {
  let names: string[];
  try {
    names = readdirSync(stateRoot, { withFileTypes: true }).map((d) => (d.isDirectory() ? `${d.name}/` : d.name));
  } catch {
    return [];
  }
  const claims = reg.systems.flatMap((s) => s.belezi ?? []);
  const match = (c: string, n: string) => (c.includes('*') ? new RegExp('^' + c.split('*').map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$').test(n) : c === n);
  // Temporary files of an atomic write and locks are not things Senka keeps.
  return names.filter((n) => !/\.tmp|\.lock$/.test(n) && !claims.some((c) => match(c, n))).sort();
}

/**
 * For each marked code file (KREATOR, still in the public copy): the TIM systems whose
 * own code imports it -- what would stop for the team if it were switched off there.
 * shortcut: matches relative `from './<name>.ts'` imports in src/ only, which is how this repo imports.
 */
export function teamUsers(root: string, reg: Registry, perSystem: Map<string, string[]>): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const code = reg.izuzeci.filter((e) => e.file.startsWith('src/') && e.file.endsWith('.ts'));
  if (code.length === 0) return out;
  const team = reg.systems.filter((s) => s.namena === 'TIM').flatMap((s) => (perSystem.get(s.id) ?? []).filter((f) => f.startsWith('src/') && !f.endsWith('.test.ts')).map((f) => ({ f, id: s.id })));
  const texts = team.map(({ f, id }) => {
    try { return { id, text: readFileSync(join(root, f), 'utf8') }; } catch { return { id, text: '' }; }
  });
  for (const e of code) {
    const needle = `'./${e.file.slice(4)}'`;
    out.set(e.file, [...new Set(texts.filter((t) => t.text.includes(needle)).map((t) => t.id))].sort());
  }
  return out;
}

const recordKey = (r: { kind: string; name: string }): string => `${r.kind}:${r.name}`;

async function readSeen(stateRoot: string): Promise<Set<string> | null> {
  try {
    return new Set(JSON.parse(await readFile(join(stateRoot, SEEN_FILE), 'utf8')) as string[]);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
}

async function writeSeen(stateRoot: string, seen: Set<string>): Promise<void> {
  const file = join(stateRoot, SEEN_FILE);
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify([...seen].sort(), null, 1), 'utf8');
  await rename(tmp, file);
}

async function markSeen(stateRoot: string, keys: string[]): Promise<void> {
  const seen = (await readSeen(stateRoot)) ?? new Set<string>();
  for (const k of keys) seen.add(k);
  await writeSeen(stateRoot, seen);
}

export interface Watch {
  /** What has no place: files, cloud tables, routes and tabs the registry does not know, names under state/. */
  waiting: string[];
  /** Records that appeared since the owner last looked; each stays here until he moves it or leaves it with the creator. */
  newRecords: RecordRow[];
  /** What could not be read. */
  why: string[];
  movesThisWeek: number;
}

/**
 * The page's and the morning brief's one comparison of the registry with what is
 * really here. The first run remembers every record as seen, so only what appears
 * after it waits -- never the whole library at once.
 */
export async function watchCreator(deps: CreatorDeps, reg: Registry = loadRegistry(deps.root)): Promise<Watch> {
  const files = await deps.files();
  const a = audit(reg, files, foundInCode(deps.root), deps.inPublicCopy);
  const waiting = [
    ...a.unassigned.map((x) => `file ${x}`),
    ...a.conflicts.map((x) => `file claimed twice ${x}`),
    ...a.unclaimed,
    ...a.twice,
    ...a.unmarked.map((x) => `unmarked in the public copy ${x}`),
    ...unclaimedState(reg, deps.stateRoot).map((x) => `state:${x}`),
  ];
  const r = await deps.records();
  const week = Date.parse((deps.now ?? (() => new Date().toISOString()))()) - 7 * 86_400_000;
  const movesThisWeek = (await readMoves(deps.stateRoot)).filter((m) => Date.parse(m.at) >= week).length;
  // A read that failed makes the team's records look like the creator's: nothing is called new, nothing is seeded.
  if (r.why.length > 0) return { waiting, newRecords: [], why: r.why, movesThisWeek };
  let seen = await readSeen(deps.stateRoot);
  if (seen === null) {
    seen = new Set(r.rows.map(recordKey));
    await writeSeen(deps.stateRoot, seen);
  }
  const known = seen;
  return { waiting, newRecords: r.rows.filter((x) => x.namena === 'KREATOR' && !known.has(recordKey(x))), why: r.why, movesThisWeek };
}

/** The morning brief's section, or null when nothing waits and nothing moved. */
export function watchSection(w: Watch): string | null {
  if (w.waiting.length === 0 && w.newRecords.length === 0 && w.movesThisWeek === 0 && w.why.length === 0) return null;
  const lines = [`Waiting for a place: ${w.waiting.length + w.newRecords.length}. Moves in the last 7 days: ${w.movesThisWeek}.`];
  for (const x of w.why) lines.push(`- not read: ${x}`);
  for (const x of [...w.waiting, ...w.newRecords.map((n) => `new: ${n.kind} ${n.title ?? n.name}`)].slice(0, 10)) lines.push(`- ${x}`);
  return lines.join('\n');
}

/** The registry's sides, as the page and the session list name them. */
export const SIDE: Readonly<Record<Namena, string>> = { TIM: 'TEAM', KREATOR: 'CREATOR' };

/** What moving a whole system would change, said before it is done. */
export function systemPreview(reg: Registry, files: string[], inPublicCopy: (p: string) => boolean, id: string, to: Namena): { ok: true; from: Namena; files: number; entersPublic: string[]; staysPublicMarked: string[]; says: string[] } | { ok: false; error: string } {
  const s = reg.systems.find((x) => x.id === id);
  if (s === undefined) return { ok: false, error: `no system "${id}"` };
  if (s.namena === to) return { ok: false, error: `"${s.ime}" is already ${SIDE[to]}` };
  if (s.zakljucan !== undefined) return { ok: false, error: `"${s.ime}" is locked: ${s.zakljucan}` };
  const mine = audit(reg, files, { tabele: [], rute: [], tabovi: [] }, inPublicCopy).perSystem.get(id) ?? [];
  const out = mine.filter((p) => !inPublicCopy(p));
  const inn = mine.filter((p) => inPublicCopy(p));
  const says: string[] = [];
  if (to === 'TIM') {
    says.push(out.length > 0 ? `${out.length} file(s) leave the exclusion list and go into the public copy; the public copy is checked for secrets and personal details when it is published.` : 'every file of it is already in the public copy.');
    says.push('Its marks are removed: it is the team\'s now.');
  } else {
    says.push(inn.length > 0 ? `${inn.length} file(s) stay in the public copy, marked (owner's decision, 2026-12-22); the team keeps running them until you switch them off for the team.` : 'none of its files are in the public copy.');
  }
  says.push('Takes effect for the team at the next ship it, when a colleague\'s Senka takes that version.');
  return { ok: true, from: s.namena, files: mine.length, entersPublic: to === 'TIM' ? out : [], staysPublicMarked: to === 'KREATOR' ? inn : [], says };
}

export function systemBrief(reg: Registry, id: string, to: Namena, preview: Extract<ReturnType<typeof systemPreview>, { ok: true }>): string {
  const s = reg.systems.find((x) => x.id === id)!;
  return [
    `The owner moved the system "${s.ime}" (id ${id}) from ${preview.from} to ${to} on the Team / Creator page. Do exactly this, nothing else:`,
    `1. In config/systems.json set "namena" of "${id}" to "${to}".`,
    to === 'TIM'
      ? `2. Remove its entries from "izuzeci", and remove from PUBLIC_EXCLUDE in src/public-copy.ts the entries that only this system's files match (${preview.entersPublic.length} file(s)). Keep every other exclusion.`
      : `2. Add one entry to "izuzeci" for each of its ${preview.staysPublicMarked.length} file(s) in the public copy, system "${id}", oznaka "KREATOR · ostaje u javnoj kopiji · premestio vlasnik ${new Date().toISOString().slice(0, 10)}". Exclude nothing.`,
    '3. Run the proof (src/systems.test.ts must be green), commit only those files, and submit the branch to development. Do not ship.',
  ].join('\n');
}

export async function creatorRoute(deps: CreatorDeps, req: Request): Promise<{ status: number; body: unknown }> {
  if (!isCreatorSenka(deps.root)) return answer(404, { ok: false, error: 'the Team / Creator page exists only on the creator\'s Senka' });
  const owner = explicitOwner(req.auth, req.headers);
  if (!owner.ok) return answer(owner.status, { ok: false, error: owner.reason });
  if (!(await req.isLocal())) return answer(403, { ok: false, error: 'Open the Team / Creator page on the computer running Senka.' });
  const now = deps.now ?? (() => new Date().toISOString());
  const log = (m: Move) => appendFile(join(deps.stateRoot, MOVES_FILE), JSON.stringify(m) + '\n', 'utf8');
  const reg = loadRegistry(deps.root);

  if (req.path === '/api/creator' && req.method === 'GET') {
    const files = await deps.files();
    const a = audit(reg, files, foundInCode(deps.root), deps.inPublicCopy);
    const w = await watchCreator(deps, reg);
    const moves = await readMoves(deps.stateRoot);
    const marks = new Map<string, { code: number; other: number }>();
    for (const e of reg.izuzeci) {
      const m = marks.get(e.system) ?? { code: 0, other: 0 };
      if (e.file.startsWith('src/')) m.code++;
      else m.other++;
      marks.set(e.system, m);
    }
    const users = teamUsers(deps.root, reg, a.perSystem);
    const systems = reg.systems.map((s) => {
      // A system move is waiting for ship it while the registry this Senka runs from still says the old place.
      const last = [...moves].reverse().find((m) => m.kind === 'system' && m.name === s.id);
      return {
        id: s.id, ime: s.ime, namena: s.namena, kanal: s.kanal, zakljucan: s.zakljucan ?? null,
        files: a.perSystem.get(s.id)?.length ?? 0,
        marked: marks.get(s.id) ?? { code: 0, other: 0 },
        markedFiles: reg.izuzeci.filter((e) => e.system === s.id).map((e) => ({ file: e.file, oznaka: e.oznaka, ...(users.has(e.file) ? { usedByTeam: users.get(e.file) } : {}) })),
        records: s.belezi ?? [],
        waitingShip: last !== undefined && last.to !== s.namena ? last.to : null,
      };
    });
    return answer(200, { ok: true, systems, waiting: w.waiting, newRecords: w.newRecords, moves: moves.slice(-50).reverse() });
  }

  if (req.path === '/api/creator/records' && req.method === 'GET') {
    const r = await deps.records();
    const seen = await readSeen(deps.stateRoot);
    return answer(200, { ok: true, rows: r.rows.map((x) => ({ ...x, isNew: seen !== null && x.namena === 'KREATOR' && !seen.has(recordKey(x)) })), why: r.why });
  }

  if (req.path === '/api/creator/move' && req.method === 'POST') {
    const b = await req.body();
    const kind = b['kind'];
    const name = typeof b['name'] === 'string' ? b['name'] : '';
    if (!isRecordKind(kind) || name === '' || !isNamena(b['to'])) return answer(400, { ok: false, error: 'give kind (skill, mcp, rule, finding, decision or incident), name and to (TIM or KREATOR)' });
    const to = b['to'];
    const all = await deps.records();
    // With a source unread, "already there" or "on the creator's side" may be wrong: say why instead of moving.
    if (all.why.length > 0) return answer(503, { ok: false, error: `cannot move while this is unread: ${all.why.join('; ')}` });
    const row = all.rows.find((r) => r.kind === kind && r.name === name);
    if (row === undefined) return answer(404, { ok: false, error: `no ${kind} named "${name}"` });
    if (row.namena === to) return answer(409, { ok: false, error: `"${name}" is already ${to}` });
    // Read before the move: a source that updates its own row in place would make the log say from = to.
    const from = row.namena;
    await deps.moveRecord(kind, name, to === 'TIM');
    const m: Move = { at: now(), who: owner.who, kind, name, from, to };
    await log(m);
    await markSeen(deps.stateRoot, [recordKey(m)]);
    return answer(200, { ok: true, moved: m });
  }

  // "Leave it with the creator": a new record gets its place without moving.
  if (req.path === '/api/creator/seen' && req.method === 'POST') {
    const b = await req.body();
    if (!isRecordKind(b['kind']) || typeof b['name'] !== 'string' || b['name'] === '') return answer(400, { ok: false, error: 'give kind and name' });
    await markSeen(deps.stateRoot, [recordKey({ kind: b['kind'], name: b['name'] })]);
    return answer(200, { ok: true });
  }

  if (req.path === '/api/creator/system' && req.method === 'POST') {
    const b = await req.body();
    const id = typeof b['id'] === 'string' ? b['id'] : '';
    if (!isNamena(b['to'])) return answer(400, { ok: false, error: 'to is TIM or KREATOR' });
    const to = b['to'];
    const p = systemPreview(reg, await deps.files(), deps.inPublicCopy, id, to);
    if (!p.ok) return answer(409, { ok: false, error: p.error });
    if (b['confirm'] !== true) return answer(200, { ok: true, preview: p });
    const session = await deps.moveSystem(id, to, systemBrief(reg, id, to, p), owner.who);
    const m: Move = { at: now(), who: owner.who, kind: 'system', name: id, from: p.from, to, session };
    await log(m);
    return answer(200, { ok: true, moved: m, preview: p });
  }

  return answer(404, { ok: false, error: `no such route: ${req.method} ${req.path}` });
}
