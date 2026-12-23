/**
 * Skills as executable procedures, and the tool that lets a worker read or
 * write one.
 *
 * Coding turns receive a skill catalogue. The tool reads the selected
 * procedure from the user's, enabled plugins', team's or repo's skills.
 *
 * The tool description carries a compact catalogue so the model can choose
 * a skill without spending a separate turn listing them.
 *
 * `create_skill` is the write side, and it is deliberately narrow: owner-only,
 * top-level names only, and it goes through the SAME safe-write discipline as
 * the journal and the TODO list (owner-file.ts) -- because `~/.claude/skills`
 * is, like those two files, shared with the human and with Claude Code, and a
 * write that raced another writer there would corrupt a real tool, not a log
 * line.
 */

import { readFile, readdir, realpath, stat, mkdir, writeFile, rename } from 'node:fs/promises';
import { foldKey, underKey } from './path-key.ts';
import type { Stats } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, dirname, relative, resolve, sep } from 'node:path';
import { parseFrontmatter } from './knowledge.ts';
import type { ToolDefinition } from './tools.ts';
import { redactSecretsOnly } from './share-redact.ts';
import { MARKDOWN_HEADER_BYTES, readMarkdownHeader, readMarkdownPrefix } from './markdown-source.ts';

/**
 * `team`: SKILL.md files an owner or admin published to Senka Cloud, synced to
 * this machine by team-skills.ts. The LOWEST precedence -- any user, plugin or
 * repo skill of the same name shadows it -- because a team default must never
 * override what this person (or this repository) chose for themselves.
 * `room`: a Copilot room skill (copilot-room.ts) -- the kit's or the team
 * hub's. Never in a coding session's index; the only kind a Copilot turn sees.
 */
export type SkillSource = 'user' | 'plugin' | 'repo' | 'team' | 'room';

export interface SkillEntry {
  /** The name a worker calls it by. Plugin skills are namespaced `plugin:skill`. */
  readonly name: string;
  readonly description: string;
  readonly source: SkillSource;
  /** The plugin's own name (`document-skills`), only when source is 'plugin'. */
  readonly plugin?: string;
  /** Absolute path to SKILL.md. */
  readonly path: string;
  /** Absolute paths to every other file the skill folder carries (references/, scripts/, ...). */
  readonly files: readonly string[];
  readonly catalogueOnly?: true;
  readonly bytes: number;
  readonly mtimeMs: number;
}

export interface SkillIndex {
  readonly entries: readonly SkillEntry[];
  readonly skipped: readonly { readonly path: string; readonly why: string }[];
}

export interface SkillIndexPaths {
  /** `~/.claude/skills`. */
  readonly userSkillsDir: string;
  /**
   * `~/.claude/settings.json` (for `enabledPlugins`) and
   * `~/.claude/plugins/installed_plugins.json` (for each enabled plugin's
   * active `installPath`) -- the two files that, together, are the ONLY
   * reliable way to know which plugin version is live. The cache directory
   * keeps orphaned old versions beside the live one (`.orphaned_at` marks the
   * stale ones), so scanning the cache tree by name would as often as not
   * pick up a version nobody has enabled.
   */
  readonly claudeSettingsPath: string;
  readonly installedPluginsPath: string;
  /** The session's repository root, for `.claude/skills`. Absent: no repo skills. */
  readonly repoRoot?: string;
  /**
   * Root of the synced team skills (team-skills.ts): `<root>/<teamId>/<name>/SKILL.md`.
   * Absent: no team skills. Written only by the sync, never by `writeSkill`.
   */
  readonly teamSkillsDir?: string;
  readonly catalogueOnly?: boolean;
}

/** A skill folder: its SKILL.md and every other file beside it, recursively. */
async function readSkillFolder(
  dir: string,
  source: SkillSource,
  plugin: string | undefined,
  skipped: { path: string; why: string }[],
  catalogueOnly: boolean,
  /** Team skills are named by their FOLDER (validated at sync), not by frontmatter someone else wrote. */
  fixedName?: string,
): Promise<SkillEntry | null> {
  const skillMd = join(dir, 'SKILL.md');
  let header: { text: string; bytes: number };
  let st: Stats;
  try {
    header = await readMarkdownHeader(skillMd);
    st = await stat(skillMd);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') skipped.push({ path: skillMd, why: (e as Error).message });
    return null;
  }
  const parsed = parseFrontmatter(header.text);
  const name = fixedName ?? parsed.name;
  const description = parsed.description;
  if (name === '') {
    skipped.push({ path: skillMd, why: 'no name in frontmatter' });
    return null;
  }

  const files = catalogueOnly ? [] : await bundledFiles(dir, skipped);

  return {
    name: plugin === undefined ? name : `${plugin}:${name}`,
    description,
    source,
    ...(plugin !== undefined ? { plugin } : {}),
    path: skillMd,
    files,
    ...(catalogueOnly ? { catalogueOnly: true } : {}),
    bytes: header.bytes,
    mtimeMs: st.mtimeMs,
  };
}

/** Follow bundled links within this skill and report links that cannot be shown. */
async function bundledFiles(dir: string, skipped: { path: string; why: string }[]): Promise<string[]> {
  const report = (path: string, error: unknown): null => {
    skipped.push({ path, why: error instanceof Error ? error.message : String(error) });
    return null;
  };
  const root = await realpath(dir).then(foldKey, (error: unknown) => report(dir, error));
  if (root === null) return [];
  const ancestors = new Set<string>();
  const files: string[] = [];
  const walk = async (folder: string, key: string): Promise<void> => {
    if (ancestors.has(key)) {
      report(folder, 'bundled folder links back to an ancestor');
      return;
    }
    ancestors.add(key);
    const entries = await readdir(folder).catch((error: unknown) => report(folder, error)) ?? [];
    for (const name of entries.sort()) {
      if (name.startsWith('.') || (folder === dir && name === 'SKILL.md')) continue;
      const path = join(folder, name);
      const info = await realpath(path).then(async (target) => {
        const targetKey = foldKey(target);
        if (!underKey(root, targetKey)) return report(path, 'bundled path is outside the skill folder');
        return { key: targetKey, stat: await stat(target) };
      }).catch((error: unknown) => report(path, error));
      if (info?.stat.isDirectory()) await walk(path, info.key);
      else if (info?.stat.isFile()) files.push(path);
    }
    ancestors.delete(key);
  };
  await walk(dir, root);
  return files;
}

/**
 * Non-dot subfolder names of `dir`, or [] when it cannot be listed at all. A
 * folder that is not there is simply empty; one that is there but refused
 * (EACCES/EPERM, ...) is recorded in `skipped` -- otherwise every skill in it
 * vanished from the index with nothing saying why.
 */
async function subfolderNames(dir: string, skipped: { path: string; why: string }[]): Promise<string[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    return entries.filter((e) => e.isDirectory() && !e.name.startsWith('.')).map((e) => e.name);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') skipped.push({ path: dir, why: `skills folder not listed: ${(e as Error).message}` });
    return [];
  }
}

/** `~/.claude/skills/<name>/SKILL.md`, one skill per top-level folder. */
async function loadUserSkills(dir: string, skipped: { path: string; why: string }[], catalogueOnly: boolean): Promise<SkillEntry[]> {
  const names = await subfolderNames(dir, skipped);
  const out: SkillEntry[] = [];
  for (const name of names) {
    const entry = await readSkillFolder(join(dir, name), 'user', undefined, skipped, catalogueOnly);
    if (entry !== null) out.push(entry);
  }
  return out;
}

interface InstalledPlugin {
  readonly installPath: string;
}

/**
 * Which plugins are enabled, and where each one's ACTIVE version lives on disk.
 *
 * `enabledPlugins` in settings.json is keyed `"<plugin>@<marketplace>": bool`.
 * `installed_plugins.json` maps the same key to a list of installs (one per
 * scope); `[0].installPath` is the live one -- the same file Claude Code's own
 * plugin loader trusts, rather than guessing from the cache folder's contents
 * (measured layout: a plugin keeps every version it has ever had on disk,
 * marking replaced ones with a `.orphaned_at` file, so picking "the folder
 * that's there" would as often pick a stale version as the live one).
 */
async function enabledPluginPaths(
  settingsPath: string,
  installedPath: string,
  skipped: { path: string; why: string }[],
): Promise<{ key: string; name: string; installPath: string }[]> {
  const readJson = async <T>(path: string): Promise<T | null> => {
    try {
      return JSON.parse(await readFile(path, 'utf8')) as T;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') skipped.push({ path, why: `plugin list not read: ${(e as Error).message}` });
      return null;
    }
  };

  const settings = await readJson<{ enabledPlugins?: Record<string, boolean> }>(settingsPath);
  const enabled = Object.entries(settings?.enabledPlugins ?? {})
    .filter(([, on]) => on === true)
    .map(([key]) => key);
  if (enabled.length === 0) return [];

  const installed = await readJson<{ plugins?: Record<string, readonly InstalledPlugin[]> }>(installedPath);
  const out: { key: string; name: string; installPath: string }[] = [];
  for (const key of enabled) {
    const installs = installed?.plugins?.[key];
    const first = installs?.[0];
    if (first === undefined) {
      skipped.push({ path: installedPath, why: `plugin "${key}" is enabled but not in installed_plugins.json` });
      continue;
    }
    // The plugin's own name is the part before '@' -- what a skill is
    // namespaced under (`document-skills:xlsx`), not the marketplace it came
    // from, which the owner never sees or types.
    out.push({ key, name: key.split('@')[0] ?? key, installPath: first.installPath });
  }
  return out;
}

/** Every enabled plugin's `skills/<name>/SKILL.md`. A plugin with no `skills/` folder contributes nothing -- not an error. */
async function loadPluginSkills(
  settingsPath: string,
  installedPath: string,
  skipped: { path: string; why: string }[],
  catalogueOnly: boolean,
): Promise<SkillEntry[]> {
  const plugins = await enabledPluginPaths(settingsPath, installedPath, skipped);
  const out: SkillEntry[] = [];
  for (const p of plugins) {
    const skillsDir = join(p.installPath, 'skills');
    // No skills/ folder answers [] -- not every plugin has one.
    const names = await subfolderNames(skillsDir, skipped);
    for (const name of names) {
      const entry = await readSkillFolder(join(skillsDir, name), 'plugin', p.name, skipped, catalogueOnly);
      if (entry !== null) out.push(entry);
    }
  }
  return out;
}

/** `<repoRoot>/.claude/skills/<name>/SKILL.md`, checked into the repository. */
async function loadRepoSkills(repoRoot: string, skipped: { path: string; why: string }[], catalogueOnly: boolean): Promise<SkillEntry[]> {
  const dir = join(repoRoot, '.claude', 'skills');
  const names = await subfolderNames(dir, skipped);
  const out: SkillEntry[] = [];
  for (const name of names) {
    const entry = await readSkillFolder(join(dir, name), 'repo', undefined, skipped, catalogueOnly);
    if (entry !== null) out.push(entry);
  }
  return out;
}

/** `<teamRoot>/<teamId>/<name>/SKILL.md` -- every team folder the sync left in place (normally one). */
async function loadTeamSkills(root: string, skipped: { path: string; why: string }[], catalogueOnly: boolean): Promise<SkillEntry[]> {
  const out: SkillEntry[] = [];
  for (const team of await subfolderNames(root, skipped)) {
    const teamDir = join(root, team);
    for (const name of await subfolderNames(teamDir, skipped)) {
      // The sync never writes a bad name; one found here was put there by
      // hand, and a folder name is the one thing a traversal rides on.
      if (!validateSkillName(name).ok) {
        skipped.push({ path: join(teamDir, name), why: 'team skill folder name is not a valid skill name' });
        continue;
      }
      const entry = await readSkillFolder(join(teamDir, name), 'team', undefined, skipped, catalogueOnly, name);
      if (entry !== null) out.push(entry);
    }
  }
  return out;
}

/**
 * Build the index fresh. Callers needing it per-turn should go through
 * `cachedSkillIndex`, which invalidates on mtime rather than re-walking three
 * directory trees (one of them a plugin cache with dozens of orphaned
 * versions) on every message.
 */
export async function buildSkillIndex(paths: SkillIndexPaths): Promise<SkillIndex> {
  const skipped: { path: string; why: string }[] = [];
  const catalogueOnly = paths.catalogueOnly === true;
  const user = await loadUserSkills(paths.userSkillsDir, skipped, catalogueOnly);
  const plugin = await loadPluginSkills(paths.claudeSettingsPath, paths.installedPluginsPath, skipped, catalogueOnly);
  const repo = paths.repoRoot === undefined ? [] : await loadRepoSkills(paths.repoRoot, skipped, catalogueOnly);
  const team = paths.teamSkillsDir === undefined ? [] : await loadTeamSkills(paths.teamSkillsDir, skipped, catalogueOnly);

  // A repo skill and a user skill sharing a name is the owner's own skill
  // living in both places (or a repo intentionally overriding one) -- repo
  // wins, since it is the more specific of the two and travels with the
  // checkout. Plugin skills are namespaced (`plugin:name`) so they never
  // collide with either.
  const byName = new Map<string, SkillEntry>();
  // Team first, so every other source overwrites it. A shadowed team skill is
  // recorded in `skipped` rather than dropped silently: "the team published X
  // and my model never sees it" must be answerable from the index.
  for (const e of team) byName.set(e.name, e);
  for (const e of [...user, ...plugin, ...repo]) {
    const prior = byName.get(e.name);
    if (prior?.source === 'team') skipped.push({ path: prior.path, why: `team skill "${e.name}" is shadowed by your ${e.source} skill` });
    byName.set(e.name, e);
  }

  return { entries: [...byName.values()].sort((a, b) => a.name.localeCompare(b.name)), skipped };
}

interface CacheEntry {
  readonly index: SkillIndex;
  readonly signature: string;
}

const cache = new Map<string, CacheEntry>();

/**
 * A cheap signature for "has anything changed": the mtime of the two files
 * that decide what plugin skills exist, plus the user and repo skills roots'
 * own mtimes (a folder's mtime changes when an entry is added or removed).
 * Not a full tree walk -- that IS the rebuild -- just enough to skip rebuilding
 * on every turn of a session that added no skill.
 */
async function signature(paths: SkillIndexPaths): Promise<string> {
  const mtime = async (p: string): Promise<number> => {
    try {
      return (await stat(p)).mtimeMs;
    } catch {
      return 0;
    }
  };
  // The entry names too: on Windows a folder's mtime does not reliably move at
  // once when a subfolder is created (measured 2026-10-07: a new skill folder
  // was missed in 2 of 5 runs of skills.test.ts). One readdir per root, still
  // not a tree walk.
  const names = async (p: string): Promise<string> => {
    try {
      return (await readdir(p)).sort().join('/');
    } catch {
      return '';
    }
  };
  const parts = await Promise.all([
    names(paths.userSkillsDir),
    paths.repoRoot === undefined ? Promise.resolve('') : names(join(paths.repoRoot, '.claude', 'skills')),
    mtime(paths.userSkillsDir),
    mtime(paths.claudeSettingsPath),
    mtime(paths.installedPluginsPath),
    paths.repoRoot === undefined ? Promise.resolve(0) : mtime(join(paths.repoRoot, '.claude', 'skills')),
    // The sync rewrites a stamp file in this root after every change, so the
    // root's own mtime moves even when only a SKILL.md deep inside changed.
    paths.teamSkillsDir === undefined ? Promise.resolve(0) : mtime(paths.teamSkillsDir),
  ]);
  return parts.join(':');
}

/** The index for these paths, rebuilt only when its signature has moved since the last call. */
export async function cachedSkillIndex(paths: SkillIndexPaths): Promise<SkillIndex> {
  const key = JSON.stringify(paths);
  const sig = await signature(paths);
  const hit = cache.get(key);
  if (hit !== undefined && hit.signature === sig) return hit.index;
  const index = await buildSkillIndex(paths);
  cache.set(key, { index, signature: sig });
  return index;
}

/** Test-only: forget everything cached, so a test that writes new skill files is not reading yesterday's index. */
export function resetSkillCache(): void {
  cache.clear();
}

// ------------------------------------------------------------- the catalogue

/** How much of the tool's own description the catalogue may cost. */
export const CATALOGUE_BUDGET = 6_000;

/**
 * One line per skill: `name — description`, trimmed to stay scannable. Over
 * budget, keeps the entries whose name or description shares a word with
 * `taskWords` and says how many were left out (never silently -- an omitted
 * skill the model never got to see is the exact failure `recall`'s "at most 3,
 * decided before the task" already had, moved one layer down if this hid it
 * the same way).
 */
export function buildCatalogue(entries: readonly SkillEntry[], taskWords: string, budget = CATALOGUE_BUDGET): string {
  if (entries.length === 0) return '(no skills found)';

  const oneLine = (e: SkillEntry): string => {
    const desc = e.description === '' ? '(no description)' : e.description;
    const trimmed = desc.length > 160 ? `${desc.slice(0, 160)}…` : desc;
    return `${e.name} — ${trimmed}`;
  };

  const lines = entries.map(oneLine);
  const whole = lines.join('\n');
  if (Buffer.byteLength(whole, 'utf8') <= budget) return whole;

  const words = new Set(
    taskWords
      .toLowerCase()
      .split(/[^a-z0-9]+/i)
      .filter((w) => w.length > 3),
  );
  const scored = entries.map((e, i) => {
    const hay = `${e.name} ${e.description}`.toLowerCase();
    let score = 0;
    for (const w of words) if (hay.includes(w)) score++;
    return { line: lines[i] as string, score };
  });
  scored.sort((a, b) => b.score - a.score);

  const kept: string[] = [];
  let used = 0;
  let cut = 0;
  for (const s of scored) {
    const size = Buffer.byteLength(`${s.line}\n`, 'utf8');
    if (used + size > budget) {
      cut++;
      continue;
    }
    kept.push(s.line);
    used += size;
  }
  // Restore the order the caller passed in among the ones kept, so the
  // catalogue still reads as the alphabetised index rather than a relevance
  // shuffle -- only the SELECTION was by relevance, not the display order.
  const keptSet = new Set(kept);
  const ordered = lines.filter((l) => keptSet.has(l));
  return cut === 0 ? ordered.join('\n') : `${ordered.join('\n')}\n… and ${cut} more; use skill("?query") to search them`;
}

// ------------------------------------------------------------------- search

/** `skill("?query")`: entries whose name or description contains every word of the query. */
export function searchSkills(entries: readonly SkillEntry[], query: string): readonly SkillEntry[] {
  const words = query
    .toLowerCase()
    .split(/[^a-z0-9]+/i)
    .filter((w) => w.length > 0);
  if (words.length === 0) return [];
  return entries.filter((e) => {
    const hay = `${e.name} ${e.description}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  });
}

// -------------------------------------------------------------- the `skill` tool

export const SKILL_BODY_MAX = 60_000;

export const SKILL_TOOL_NAME = 'skill';

export function skillTool(entries: readonly SkillEntry[], taskWords: string): ToolDefinition {
  const catalogue = buildCatalogue(entries, taskWords);
  return {
    name: SKILL_TOOL_NAME,
    description:
      'Read a skill -- a written procedure for doing one kind of task well -- by name, and follow it. ' +
      'Prefer this over `recall` for anything that is a PROCEDURE (how to do a thing) rather than a fact ' +
      '(something already measured); `recall` still works for memories and for a skill whose full name you already have. ' +
      'Call `skill("?<query>")` to search when the one you want is not below. ' +
      'Returns the skill\'s full text, the absolute paths of any files it bundles (read those with `read` when the skill points at one), and your `args` echoed back.\n\n' +
      `Available skills:\n${catalogue}`,
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'A skill\'s name (plugin skills are "plugin:skill"), or "?query" to search.' },
        args: { type: 'string', description: 'Optional: what you want it for, passed through so the skill can specialise its advice.' },
      },
      required: ['name'],
    },
  };
}

export type SkillToolResult = { readonly ok: true; readonly text: string } | { readonly ok: false; readonly error: string };

/**
 * Resolve a `skill(name, args?)` call against a built index, without touching
 * disk: search, exact-match and ambiguous-partial-match all resolve from the
 * index alone. Returns the matched entry so the caller reads its body
 * (`skillBody`) -- kept separate so the matching logic is synchronous and
 * unit-testable without a real SKILL.md on disk for every case.
 */
export function resolveSkillTool(
  entries: readonly SkillEntry[],
  input: Readonly<Record<string, unknown>>,
): { readonly kind: 'search'; readonly text: string } | { readonly kind: 'found'; readonly entry: SkillEntry; readonly args?: string } | { readonly kind: 'error'; readonly error: string } {
  const raw = typeof input['name'] === 'string' ? input['name'].trim() : '';
  const args = typeof input['args'] === 'string' ? input['args'] : undefined;
  if (raw === '') return { kind: 'error', error: 'a skill name is needed (or "?query" to search)' };

  if (raw.startsWith('?')) {
    const query = raw.slice(1).trim();
    if (query === '') return { kind: 'error', error: 'a search term is needed after "?"' };
    const hits = searchSkills(entries, query);
    if (hits.length === 0) return { kind: 'error', error: `no skill matches "${query}"` };
    const lines = hits.map((e) => `${e.name} — ${e.description === '' ? '(no description)' : e.description}`);
    return { kind: 'search', text: `${hits.length} match(es) for "${query}":\n${lines.join('\n')}\n\nCall skill(name) to read one.` };
  }

  const wanted = raw.toLowerCase();
  const exact = entries.find((e) => e.name.toLowerCase() === wanted);
  if (exact !== undefined) return { kind: 'found', entry: exact, ...(args !== undefined ? { args } : {}) };

  const partial = entries.filter((e) => e.name.toLowerCase().includes(wanted));
  if (partial.length === 1 && partial[0] !== undefined) return { kind: 'found', entry: partial[0], ...(args !== undefined ? { args } : {}) };
  if (partial.length > 1) {
    return { kind: 'error', error: `"${raw}" matches ${partial.length} skills: ${partial.slice(0, 10).map((e) => e.name).join(', ')}` };
  }
  return { kind: 'error', error: `no skill named "${raw}". Use skill("?${raw}") to search.` };
}

/** The full `skill(name, args?)` answer, including the disk read for a match. */
export async function runSkillTool(entries: readonly SkillEntry[], input: Readonly<Record<string, unknown>>): Promise<SkillToolResult> {
  const resolved = resolveSkillTool(entries, input);
  if (resolved.kind === 'error') return { ok: false, error: resolved.error };
  if (resolved.kind === 'search') return { ok: true, text: resolved.text };
  try {
    return { ok: true, text: await skillBody(resolved.entry, resolved.args) };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

/**
 * The full text a `skill(name)` call returns: the SKILL.md body, its bundled
 * files, and the args echoed back. THROWS when the file cannot be read -- it
 * used to return an "ERROR: ..." string, which runSkillTool then handed on as
 * ok: true, so the failure reached the model dressed as the skill's text.
 */
export async function skillBody(entry: SkillEntry, args: string | undefined): Promise<string> {
  const cap = MARKDOWN_HEADER_BYTES + 4 * SKILL_BODY_MAX;
  const { text, bytes } = await readMarkdownPrefix(entry.path, cap).catch((error: unknown) => {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`${entry.path} could not be read: ${reason}`);
  });
  const { body } = parseFrontmatter(text);
  const parts = [`# Skill: ${entry.name}`, entry.description, body.slice(0, SKILL_BODY_MAX)];
  if (body.length > SKILL_BODY_MAX) parts.push(`[... cut at ${SKILL_BODY_MAX} characters]`);
  if (bytes > cap) parts.push(`[... source read capped at ${cap} bytes]`);

  const skipped: { path: string; why: string }[] = [];
  const files = entry.catalogueOnly ? await bundledFiles(dirname(entry.path), skipped) : entry.files;
  if (files.length > 0) parts.push(`## Bundled files\n${files.map((f) => `- ${f}`).join('\n')}`);
  if (skipped.length > 0) parts.push(`Some bundled files could not be listed:\n${skipped.map((s) => `- ${s.path}: ${s.why}`).join('\n')}`);
  if (args !== undefined && args !== '') parts.push(`## Your args\n${args}`);
  return parts.filter((p) => p !== '').join('\n\n');
}

// --------------------------------------------------------- the `create_skill` tool

export const CREATE_SKILL_TOOL: ToolDefinition = {
  name: 'create_skill',
  description:
    'Write a NEW skill to the owner\'s global skill library (~/.claude/skills), so it is available in every future ' +
    'session and repository, not just this one. Owner-only, and asked for approval every time -- this changes the ' +
    'owner\'s global setup, not this session\'s work folder. `name` must be kebab-case (letters, digits, hyphens) with ' +
    'no path separators; it becomes the folder name. Refuses to overwrite an existing skill unless `replace` is true, ' +
    'and a replace is asked for like a new one. Write the body the way SKILL.md files are written: a short first ' +
    'paragraph saying what it is for and when to use it, then the procedure. A skill saved from work that was just ' +
    'done (to repeat it, or to make it a routine) has these sections: When to use it; Inputs and access; Steps; How to ' +
    'check the result; What it returns; What needs the owner\'s approval; When data is missing or stale. Never write a ' +
    'secret value into a skill -- name it by reference (the env variable or vault key name); a body carrying one is refused.',
  parameters: {
    type: 'object',
    properties: {
      name: { type: 'string', description: 'kebab-case, e.g. "ship-it". Becomes ~/.claude/skills/<name>/SKILL.md.' },
      description: { type: 'string', description: 'One line: what it is for and when to use it. Shown in every catalogue.' },
      body: { type: 'string', description: 'The full procedure, in markdown, WITHOUT frontmatter (that is generated).' },
      replace: { type: 'boolean', description: 'true to overwrite an existing skill of this name. Defaults to false.' },
    },
    required: ['name', 'description', 'body'],
  },
};

/** kebab-case, no path separators, reasonable length -- it becomes a folder name on disk. */
export function validateSkillName(raw: unknown): { ok: true; name: string } | { ok: false; error: string } {
  const name = typeof raw === 'string' ? raw.trim() : '';
  if (name === '') return { ok: false, error: 'a skill name is needed' };
  if (name.length > 64) return { ok: false, error: 'skill names are capped at 64 characters' };
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(name)) {
    return { ok: false, error: 'a skill name must be kebab-case (lowercase letters, digits, hyphens), e.g. "ship-it"' };
  }
  return { ok: true, name };
}

function frontmatterBlock(name: string, description: string): string {
  // The two fields parseFrontmatter reads, written the plain way (no quoting
  // needed: a hyphen-only name and a description this function does not allow
  // to contain a leading newline are both safe as bare YAML scalars). A
  // description containing a literal colon-space would break a bare scalar,
  // so those are quoted; everything else is left plain to match how the
  // owner's own skills are written.
  const desc = description.includes(': ') || description.startsWith('"') || description.startsWith("'")
    ? `"${description.replace(/"/g, '\\"')}"`
    : description;
  return `---\nname: ${name}\ndescription: ${desc}\n---\n\n`;
}

export type CreateSkillResult =
  | { readonly ok: true; readonly path: string; readonly replaced: boolean }
  | { readonly ok: false; readonly error: string };

/**
 * Write `~/.claude/skills/<name>/SKILL.md`. Top-level only -- never a nested or
 * synced-container path -- and refuses silently-clobbering an existing skill
 * unless `replace` is explicit. Uses the same tmp-file-then-rename shape as
 * `owner-file.ts` (write to a sibling temp file, then rename over the target)
 * so a reader never observes a half-written SKILL.md; a full read-modify-write
 * merge lock is not needed here the way it is for the journal or the TODO list
 * because this always creates or fully replaces one file, never edits a
 * shared one in place.
 */
export async function writeSkill(
  skillsDir: string,
  name: string,
  description: string,
  body: string,
  replace: boolean,
): Promise<CreateSkillResult> {
  const dir = join(skillsDir, name);
  const path = join(dir, 'SKILL.md');

  // The team folder belongs to the sync: a skill written there would be
  // deleted by the next sync, or worse, read as something the team published.
  const team = await insideTeamSkills(skillsDir);
  if (team !== null) return { ok: false, error: `refusing to write into the synced team skills folder (${team}); team skills are published from the Team tab` };

  // ~/.claude/skills is shared with Claude Code and may be published to the team: a secret must never land there.
  if (redactSecretsOnly(`${description}\n${body}`).redactedCount > 0) {
    return { ok: false, error: 'the skill carries a secret value; name it by reference (the env variable or vault key name), never the value' };
  }

  const existed = await stat(path).then(() => true, () => false);
  if (existed && !replace) {
    return { ok: false, error: `a skill named "${name}" already exists at ${path}. Pass replace: true to overwrite it.` };
  }

  // Strip a frontmatter block the model included of its own -- but only one
  // that IS frontmatter (carries name:/description:). A body that opens with
  // a horizontal rule would otherwise lose everything up to the next `---`.
  const lead = /^\s*---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(body);
  const isFrontmatter = lead !== null && /^(?:name|description)\s*:/m.test(lead[1] ?? '');
  const trimmedBody = (isFrontmatter ? body.slice(lead[0].length) : body).trim();
  const content = `${frontmatterBlock(name, description)}${trimmedBody}\n`;

  try {
    await mkdir(dir, { recursive: true });
    const tmp = join(dir, `.SKILL.md.${Date.now()}.tmp`);
    await writeFile(tmp, content, 'utf8');
    await rename(tmp, path);
  } catch (e) {
    return { ok: false, error: `could not write ${path}: ${(e as Error).message}` };
  }

  return { ok: true, path, replaced: existed };
}

/**
 * The marker team-skills.ts writes at the root of the folder it owns. Checked
 * by `writeSkill` on the target and every ancestor, so the refusal holds no
 * matter which path a caller was configured with.
 */
export const TEAM_SKILLS_MARKER = '.senka-team-skills';

async function insideTeamSkills(dir: string): Promise<string | null> {
  let cur = resolve(dir);
  for (;;) {
    if (await stat(join(cur, TEAM_SKILLS_MARKER)).then(() => true, () => false)) return cur;
    const up = dirname(cur);
    if (up === cur) return null;
    cur = up;
  }
}

/**
 * A stable identity for a create_skill approval, matching policy.ts's
 * `fingerprint` shape. Covers WHAT is written, not only where: with just
 * {name, replace}, an approval given for one body let the model write any
 * other body under the same name. The content goes in as a short hash, so the
 * fingerprint stays a readable size.
 */
export function createSkillFingerprint(input: Readonly<Record<string, unknown>>): string {
  const name = typeof input['name'] === 'string' ? input['name'] : '';
  const replace = input['replace'] === true;
  const description = typeof input['description'] === 'string' ? input['description'] : '';
  const body = typeof input['body'] === 'string' ? input['body'] : '';
  const content = createHash('sha256').update(JSON.stringify([description, body])).digest('hex').slice(0, 16);
  return `create_skill:${JSON.stringify({ name, replace, content })}`;
}

/** What the owner is shown when approving a create_skill: how long the body is, and how it starts. */
export function createSkillPreview(input: Readonly<Record<string, unknown>>): string {
  const body = typeof input['body'] === 'string' ? input['body'] : '';
  const head = body.replace(/\s+/g, ' ').trim().slice(0, 200);
  return `body ${body.length} chars: "${head}${body.length > 200 ? '…' : ''}"`;
}

/** A content hash of one SKILL.md (what a routine's approval is pinned to), or null when it cannot be read. */
export async function skillSha(skillMdPath: string): Promise<string | null> {
  try {
    return createHash('sha256').update(await readFile(skillMdPath)).digest('hex');
  } catch {
    return null;
  }
}

/** Relative-path list, for a status line that should not print the whole home directory every time. */
export function relativeFiles(root: string, files: readonly string[]): string[] {
  return files.map((f) => relative(root, f).split(sep).join('/'));
}

// Re-exported so callers do not need to know skills sit one directory above
// their SKILL.md, or reach into node:path themselves.
export const skillFolder = (skillMdPath: string): string => dirname(skillMdPath);
