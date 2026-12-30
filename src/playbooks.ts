/**
 * Playbook: a fixed context for one repeated kind of work -- a repository, a
 * brief, and a short list of skills and memories to pin -- picked once by
 * clicking a name in the rail instead of retyped every time.
 *
 * A Playbook is CONTEXT, never a permission. No field here may gate a tool:
 * `state/` is a folder the worker itself can write to, and letting anything
 * writable there control what the worker is ALLOWED to do would let a worker
 * grant itself permission by editing this file. Guards stay where they are
 * today -- on the `session` record and on `{t:'mode'}` records.
 *
 * A "category" is not a separate shape: it is a Playbook with children (found
 * by walking `parent`). `Marketing` with no `workDir` of its own is shown in
 * the rail but not clickable; `Marketing > TikTok sadržaj` is.
 *
 * See docs/PLAN-playbooks.md for the full design and why each choice was made.
 */

import { readFile, writeFile, mkdir, rename } from 'node:fs/promises';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { join, dirname } from 'node:path';
import { validateResultSchema, type ResultSchema } from './playbook-result.ts';

export const NAME_MAX = 80;
export const BRIEF_MAX = 4_000;
export const WORKDIR_MAX = 4_096;
/** How many skills or memories one Playbook may pin, each. */
export const MAX_PINS = 8;

export interface Playbook {
  readonly id: string;
  readonly name: string;
  /** null: a root category or playbook. */
  readonly parent: string | null;
  readonly workDir?: string;
  readonly brief?: string;
  /** Names only -- never bodies. Resolved against the live skill set at read time. */
  readonly skills?: readonly string[];
  readonly memories?: readonly string[];
  /** Reference .md/.txt/.json files for the project/Playbook (selected up to 16 KB per turn). */
  readonly knowledgeFiles?: readonly string[];
  /** The form a run fills in (docs/PLAN-playbook-obrazac-i-format.md, part A). */
  readonly parameters?: readonly PlaybookParameter[];
  /** The shape every run's `done` result must have (part B). */
  readonly result?: ResultSchema;
  /** Validation failure from disk. The original file stays untouched while this exists. */
  readonly settingsProblem?: string;
  /** Catalog provenance only; never permissions or a request to run. */
  readonly installedFrom?: { readonly id: string; readonly version: string };
  readonly updatedAt?: string;
}

export interface PlaybookParameter {
  readonly key: string;
  readonly label?: string;
  readonly inputType: 'string' | 'number' | 'boolean' | 'date' | 'select';
  readonly requirement: 'required' | 'optional';
  readonly description: string;
  readonly default?: string;
  readonly options?: readonly string[];
  /** 'repos': the choices are the known repositories, filled when the form opens. */
  readonly optionsFrom?: 'repos';
}
export const MAX_PARAMETERS = 8;
export const PARAM_VALUE_MAX = 500;
const PARAM_KEY = /^[a-z][a-z0-9_]{0,31}$/;
const INPUT_TYPES = new Set(['string', 'number', 'boolean', 'date', 'select']);
const PLACEHOLDER = /\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g;

type FieldError = { readonly ok: false; readonly field: string; readonly why: string };
const labelOf = (p: PlaybookParameter): string => p.label ?? p.key;

function typeError(inputType: PlaybookParameter['inputType'], value: string, name: string): string | null {
  if (inputType === 'number' && (!value.trim() || !Number.isFinite(Number(value)))) return `“${name}” must be a number.`;
  if (inputType === 'boolean' && value !== 'true' && value !== 'false') return `“${name}” must be yes or no.`;
  return null;
}

/** The form, at save time. `briefChain` is every brief of the Playbook and its ancestors; null skips the usage rule. */
export function validatePlaybookParameters(params: unknown, briefChain: string | null): { readonly ok: true; readonly parameters: readonly PlaybookParameter[] } | FieldError {
  if (params === undefined || params === null) return { ok: true, parameters: [] };
  if (!Array.isArray(params)) return { ok: false, field: 'parameters', why: 'parameters must be a list' };
  if (params.length > MAX_PARAMETERS) return { ok: false, field: 'parameters', why: `at most ${MAX_PARAMETERS} fields` };
  const out: PlaybookParameter[] = [];
  for (const raw of params) {
    const r = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
    const key = typeof r['key'] === 'string' ? r['key'] : '';
    if (!PARAM_KEY.test(key)) return { ok: false, field: key || 'parameters', why: `field name "${key}" must be lower-case letters, digits or _` };
    if (out.some((o) => o.key === key)) return { ok: false, field: key, why: `field "${key}" appears twice` };
    const inputType = (typeof r['inputType'] === 'string' ? r['inputType'] : 'string') as PlaybookParameter['inputType'];
    if (!INPUT_TYPES.has(inputType)) return { ok: false, field: key, why: `unknown kind "${inputType}"` };
    const requirement = r['requirement'];
    if (requirement !== 'required' && requirement !== 'optional') return { ok: false, field: key, why: `field "${key}" must be required or optional` };
    const description = typeof r['description'] === 'string' ? r['description'].trim().slice(0, 200) : '';
    if (description === '') return { ok: false, field: key, why: `field "${key}" needs a description` };
    const lbl = typeof r['label'] === 'string' && r['label'].trim() !== '' ? r['label'].trim().slice(0, NAME_MAX) : undefined;
    const name = lbl ?? key;
    const def = typeof r['default'] === 'string' ? r['default'].trim().slice(0, PARAM_VALUE_MAX) : undefined;
    if (def !== undefined) {
      const why = typeError(inputType, def, name);
      if (why !== null) return { ok: false, field: key, why };
    }
    const optionsFrom = r['optionsFrom'] === 'repos' ? ('repos' as const) : undefined;
    const options = Array.isArray(r['options']) ? cleanList(r['options'], 20, PARAM_VALUE_MAX) : undefined;
    const hasOptions = options !== undefined && options.length > 0;
    if (inputType === 'select' && (optionsFrom !== undefined) === hasOptions) {
      return { ok: false, field: key, why: `a choice field "${name}" needs either its own choices or the known repositories` };
    }
    if (inputType !== 'select' && (optionsFrom !== undefined || options !== undefined)) return { ok: false, field: key, why: 'only a choice field has choices' };
    if (requirement === 'required' && def !== undefined) return { ok: false, field: key, why: `required field "${name}" may not have a default` };
    if (requirement === 'optional' && optionsFrom === undefined && (def === undefined || def === '')) return { ok: false, field: key, why: `optional field "${name}" needs a default` };
    if (optionsFrom !== undefined && def !== undefined) return { ok: false, field: key, why: 'a field filled from the repositories has no default' };
    if (def !== undefined && hasOptions && !options.includes(def)) return { ok: false, field: key, why: `the default of "${name}" must be one of its choices` };
    out.push({
      key,
      ...(lbl !== undefined ? { label: lbl } : {}),
      inputType,
      requirement,
      description,
      ...(def !== undefined ? { default: def } : {}),
      ...(hasOptions ? { options } : {}),
      ...(optionsFrom !== undefined ? { optionsFrom } : {}),
    });
  }
  if (briefChain === null) return { ok: true, parameters: out };
  const used = new Set([...briefChain.matchAll(PLACEHOLDER)].map((m) => m[1] as string));
  if (out.length > 0) for (const u of used) if (!out.some((o) => o.key === u)) return { ok: false, field: u, why: `the brief names {{ ${u} }}, and no such field exists` };
  for (const o of out) if (!used.has(o.key)) return { ok: false, field: o.key, why: `field "${labelOf(o)}" is never used in the brief` };
  return { ok: true, parameters: out };
}

/** The values one run starts with: required present, optional defaulted, choices and kinds checked. */
export function fillParameters(
  params: readonly PlaybookParameter[],
  given: unknown,
  repos: readonly string[] = [],
): { readonly ok: true; readonly values: Readonly<Record<string, string>> } | FieldError {
  const g = (typeof given === 'object' && given !== null ? given : {}) as Record<string, unknown>;
  const values: Record<string, string> = {};
  for (const p of params) {
    const raw = g[p.key];
    const givenValue = (typeof raw === 'string' ? raw : typeof raw === 'number' || typeof raw === 'boolean' ? String(raw) : '').trim().slice(0, PARAM_VALUE_MAX);
    if (givenValue === '' && p.requirement === 'required') return { ok: false, field: p.key, why: `The field “${labelOf(p)}” is required.` };
    const v = givenValue || (p.default ?? '').trim().slice(0, PARAM_VALUE_MAX);
    if (v === '' && p.optionsFrom === 'repos') {
      values[p.key] = '';
      continue;
    }
    const choices = p.optionsFrom === 'repos' ? repos : (p.options ?? []);
    if (p.inputType === 'select' && !choices.includes(v)) return { ok: false, field: p.key, why: `“${v}” is not one of the choices for “${labelOf(p)}”.` };
    const why = typeError(p.inputType, v, labelOf(p));
    if (why !== null) return { ok: false, field: p.key, why };
    values[p.key] = v;
  }
  return { ok: true, values };
}

/** {{ key }} in a brief, replaced by the run's values; an unknown key stays as written. */
export function renderBrief(brief: string, values: Readonly<Record<string, string>> | undefined): string {
  if (values === undefined) return brief;
  return brief.replace(PLACEHOLDER, (all, k: string) => (k in values ? (values[k] as string) : all));
}

export function playbooksFile(stateRoot: string): string {
  return join(stateRoot, 'playbooks.json');
}

function clean(v: unknown, max: number): string {
  if (typeof v !== 'string') return '';
  return v.trim().slice(0, max);
}

function cleanList(v: unknown, max: number, itemMax: number): string[] {
  if (!Array.isArray(v)) return [];
  const out: string[] = [];
  for (const item of v) {
    const c = clean(item, itemMax);
    if (c !== '' && !out.includes(c)) out.push(c);
    if (out.length >= max) break;
  }
  return out;
}

/** One record, sanitised. Unknown fields dropped -- this file is rewritten whole. */
function sanitise(raw: unknown): Playbook | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as Record<string, unknown>;
  const id = clean(r['id'], 64);
  const name = clean(r['name'], NAME_MAX);
  if (id === '' || name === '') return null;
  const parent = typeof r['parent'] === 'string' && r['parent'].trim() !== '' ? clean(r['parent'], 64) : null;
  const workDir = clean(r['workDir'], WORKDIR_MAX);
  const brief = clean(r['brief'], BRIEF_MAX);
  const skills = cleanList(r['skills'], MAX_PINS, NAME_MAX);
  const memories = cleanList(r['memories'], MAX_PINS, NAME_MAX);
  const knowledgeFiles = cleanList(r['knowledgeFiles'], MAX_PINS, WORKDIR_MAX);
  const source = r['installedFrom'];
  const provenance = typeof source === 'object' && source !== null ? source as Record<string, unknown> : {};
  const sourceId = clean(provenance['id'], 64);
  const sourceVersion = clean(provenance['version'], 64);
  const updatedAt = typeof r['updatedAt'] === 'string' ? r['updatedAt'] : '';
  // A load must report invalid settings before a later save can overwrite the file.
  const params = validatePlaybookParameters(r['parameters'], null);
  const parameters = params.ok && params.parameters.length > 0 ? params.parameters : undefined;
  const format = r['result'] == null ? { ok: true as const } : validateResultSchema(r['result']);
  const result = format.ok && r['result'] != null ? (r['result'] as ResultSchema) : undefined;
  let settingsProblem: string | undefined;
  if (!params.ok) settingsProblem = `Playbook "${name}", parameters (${params.field}): ${params.why}`;
  else if (!format.ok) settingsProblem = `Playbook "${name}", result (${format.field}): ${format.why}`;

  return {
    id,
    name,
    parent,
    ...(workDir === '' ? {} : { workDir }),
    ...(brief === '' ? {} : { brief }),
    ...(skills.length === 0 ? {} : { skills }),
    ...(memories.length === 0 ? {} : { memories }),
    ...(knowledgeFiles.length === 0 ? {} : { knowledgeFiles }),
    ...(parameters === undefined ? {} : { parameters }),
    ...(result === undefined ? {} : { result }),
    ...(settingsProblem === undefined ? {} : { settingsProblem }),
    ...(sourceId !== '' && sourceVersion !== '' ? { installedFrom: { id: sourceId, version: sourceVersion } } : {}),
    ...(updatedAt === '' ? {} : { updatedAt }),
  };
}

export interface LoadedPlaybooks {
  readonly list: readonly Playbook[];
  /** Why the file could not be used, or null. Surfaced to the UI, never thrown. */
  readonly problem: string | null;
}

/**
 * Read every Playbook. NEVER THROWS -- a hand-edited file must not stop the
 * daemon from serving conversations, same policy as `profiles.ts`.
 */
export async function loadPlaybooks(stateRoot: string): Promise<LoadedPlaybooks> {
  const file = playbooksFile(stateRoot);
  // Only a MISSING file means "no Playbooks yet". Any other read error --
  // antivirus holding the file, a read overlapping savePlaybooks' rename on
  // Windows (EBUSY/EPERM/EACCES) -- is a problem, not an empty list: read as
  // empty it showed "No playbooks yet" and let the next save write over all.
  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { list: [], problem: null };
    return { list: [], problem: `cannot read ${file}: ${(e as Error).message}` };
  }

  let parsed: unknown;
  try {
    // Same BOM strip as profiles.ts / people.ts: a file touched by a Windows
    // editor carries one, and JSON.parse throws on it.
    parsed = JSON.parse(raw.replace(/^﻿/, ''));
  } catch (e) {
    return { list: [], problem: `${file} is not valid JSON: ${(e as Error).message}` };
  }
  if (!Array.isArray(parsed)) {
    return { list: [], problem: `${file} must contain a JSON array` };
  }

  const list: Playbook[] = [];
  const seenIds = new Set<string>();
  for (const entry of parsed) {
    const p = sanitise(entry);
    if (p === null || seenIds.has(p.id)) continue;
    seenIds.add(p.id);
    list.push(p);
  }
  return { list, problem: list.find((p) => p.settingsProblem !== undefined)?.settingsProblem ?? null };
}

/** Write the whole list. Temp file + rename, like `profiles.ts` -- atomic on one volume. */
export async function savePlaybooks(stateRoot: string, list: readonly Playbook[]): Promise<void> {
  const file = playbooksFile(stateRoot);
  await mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
  await writeFile(tmp, `${JSON.stringify(list, null, 2)}\n`, 'utf8');
  await rename(tmp, file);
}

/** A fresh Playbook id. */
export function newPlaybookId(): string {
  return randomUUID();
}

/** Resolved view of one Playbook: everything an ancestor contributed, merged in. */
export interface ResolvedPlaybook {
  readonly id: string;
  readonly name: string;
  /** "Marketing > TikTok sadržaj" -- root to leaf. */
  readonly path: string;
  readonly workDir: string | null;
  readonly brief: string;
  readonly skills: readonly string[];
  readonly memories: readonly string[];
  readonly knowledgeFiles: readonly string[];
  /** The nearest Playbook in the chain that has a form / a result format (owner, 2026-11-28: like a folder). */
  readonly parameters: readonly PlaybookParameter[];
  readonly result?: ResultSchema;
  readonly settingsProblem?: string;
}

/**
 * Walk from `id` to its root and merge. Pure, so a test can call it directly.
 *
 * A cycle -- a hand-edited `parent` pointing back into its own ancestry --
 * is broken by a visited set and a depth cap; without it this would hang the
 * daemon on the first turn that touches it.
 *
 * - `brief`: ancestors' text joined ROOT FIRST, so a later, more specific line
 *   follows an earlier, general one -- the same order the repo's own
 *   CLAUDE.md follows the global rules.
 * - `skills` / `memories`: a union, ancestor first, no duplicates.
 * - `workDir`: the NEAREST one set (the leaf wins over its parent).
 */
export function resolvePlaybook(all: readonly Playbook[], id: string): ResolvedPlaybook | null {
  const byId = new Map(all.map((p) => [p.id, p] as const));
  const start = byId.get(id);
  if (start === undefined) return null;

  const chain: Playbook[] = [];
  const visited = new Set<string>();
  let cur: Playbook | undefined = start;
  const MAX_DEPTH = 64;
  while (cur !== undefined && !visited.has(cur.id) && chain.length < MAX_DEPTH) {
    visited.add(cur.id);
    chain.unshift(cur); // root ends up first
    cur = cur.parent === null ? undefined : byId.get(cur.parent);
  }

  const path = chain.map((p) => p.name).join(' > ');
  const briefs = chain.map((p) => p.brief).filter((b): b is string => b !== undefined && b !== '');

  const skills: string[] = [];
  const memories: string[] = [];
  const knowledgeFiles: string[] = [];
  for (const p of chain) {
    for (const s of p.skills ?? []) if (!skills.includes(s)) skills.push(s);
    for (const m of p.memories ?? []) if (!memories.includes(m)) memories.push(m);
    for (const kf of p.knowledgeFiles ?? []) if (!knowledgeFiles.includes(kf)) knowledgeFiles.push(kf);
  }

  let workDir: string | null = null;
  for (let i = chain.length - 1; i >= 0; i--) {
    const w = chain[i]?.workDir;
    if (w !== undefined && w !== '') {
      workDir = w;
      break;
    }
  }

  const nearest = <K extends 'parameters' | 'result'>(k: K): Playbook[K] | undefined => {
    for (let i = chain.length - 1; i >= 0; i--) if (chain[i]?.[k] !== undefined) return chain[i]?.[k];
    return undefined;
  };
  const result = nearest('result');
  const settingsProblem = chain.find((p) => p.settingsProblem !== undefined)?.settingsProblem;
  return {
    id: start.id,
    name: start.name,
    path,
    workDir,
    brief: briefs.join('\n\n'),
    skills,
    memories,
    knowledgeFiles,
    parameters: nearest('parameters') ?? [],
    ...(result !== undefined ? { result } : {}),
    ...(settingsProblem === undefined ? {} : { settingsProblem }),
  };
}

/** What a session opened from a Playbook is briefed with, pinned at creation (the rail's click and a routine's run alike). */
export function playbookSessionPin(resolved: ResolvedPlaybook, params: Readonly<Record<string, string>> | undefined): {
  readonly id: string;
  readonly path: string;
  readonly brief: string;
  readonly skills: readonly string[];
  readonly memories: readonly string[];
  readonly params?: Readonly<Record<string, string>>;
  readonly result?: ResultSchema;
} {
  return {
    id: resolved.id,
    path: resolved.path,
    brief: renderBrief(resolved.brief, params),
    skills: resolved.skills,
    memories: resolved.memories,
    ...(params !== undefined ? { params } : {}),
    ...(resolved.result !== undefined ? { result: resolved.result } : {}),
  };
}

/** A content hash of a resolved Playbook (what a routine's approval is pinned to); a rename or a moved parent counts as a change. */
export function playbookSha(p: ResolvedPlaybook): string {
  return createHash('sha256').update(JSON.stringify(p)).digest('hex');
}

/**
 * Held by the daemon, mirroring `Profiles`: re-reads while a problem stands,
 * so a file fixed by hand is picked up on the next call rather than at the
 * next restart.
 */
export class Playbooks {
  private readonly stateRoot: string;
  private list: Playbook[] = [];
  private problem: string | null = null;

  constructor(stateRoot: string) {
    this.stateRoot = stateRoot;
  }

  /** Why the file is unusable, or null. Surfaced to the UI, never thrown. */
  reason(): string | null {
    return this.problem;
  }

  /**
   * Read the file, every time.
   *
   * It used to return early once loaded, like `Profiles`. But every write
   * route here saves and then calls load() to pick the change up -- and got
   * the old list back. Measured 2026-09-26: a created Playbook was on disk
   * while GET /api/playbooks answered [], and the next create saved
   * `[...stale list, new]`, erasing the one before. The file is a few KB and
   * read only on Playbook routes and when a session opens from one.
   */
  async load(): Promise<void> {
    const { list, problem } = await loadPlaybooks(this.stateRoot);
    this.list = [...list];
    this.problem = problem;
  }

  /** Every Playbook, as last loaded. Call `load()` first for a fresh read. */
  all(): readonly Playbook[] {
    return this.list;
  }

  /** The resolved view of one Playbook, or null if it does not exist. */
  resolve(id: string): ResolvedPlaybook | null {
    return resolvePlaybook(this.list, id);
  }
}

/**
 * The form and the result format a save asks for (docs/PLAN-playbook-obrazac-i-format.md):
 * absent keeps what the Playbook had, null or [] clears it, and a bad one is refused by field.
 * The brief-usage rule reads the whole chain, so `{{ projekat }}` may sit in a category's brief.
 */
export function formAndFormat(b: Record<string, unknown>, candidate: Playbook, all: readonly Playbook[]): { ok: true; playbook: Playbook } | { ok: false; field: string; error: string } {
  const { parameters: oldParams, result: oldResult, ...rest } = candidate;
  let parameters = oldParams;
  let result = oldResult;
  if ('parameters' in b) {
    const chain = resolvePlaybook([...all.filter((p) => p.id !== candidate.id), rest], candidate.id)?.brief ?? '';
    const v = validatePlaybookParameters(b['parameters'], chain);
    if (!v.ok) return { ok: false, field: v.field, error: v.why };
    parameters = v.parameters.length > 0 ? v.parameters : undefined;
  }
  if ('result' in b) {
    if (b['result'] === null) result = undefined;
    else {
      const v = validateResultSchema(b['result']);
      if (!v.ok) return { ok: false, field: v.field, error: v.why };
      result = b['result'] as NonNullable<Playbook['result']>;
    }
  }
  return { ok: true, playbook: { ...rest, ...(parameters !== undefined ? { parameters } : {}), ...(result !== undefined ? { result } : {}) } };
}
