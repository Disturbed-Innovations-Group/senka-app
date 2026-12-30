/**
 * Knowledge: the rules, memories and skills the system carries, in a form any
 * model can be given.
 *
 * Measured on this machine 2026-09-17: 817 lines of rules, 257 memory files,
 * 27 skills totalling 8 MB. All of it plain markdown with YAML frontmatter --
 * which is why it was always portable, and why the daemon can hand it to a
 * vendor that has never heard of the tool it was written for.
 *
 * Two things must not happen, and the design here is shaped by both:
 *
 *   1. Everything at once. 8 MB of skills does not fit in a context window, and
 *      stuffing it would evict the actual conversation. Skills load on a trigger.
 *
 *   2. Silent omission. A rule that quietly failed to load looks exactly like a
 *      model ignoring it. Loading reports what it found AND what it skipped.
 */

import { readFile, readdir, realpath, stat } from 'node:fs/promises';
import type { Stats } from 'node:fs';
import { join, resolve } from 'node:path';
import { findProject } from './journal.ts';
import { mapLimited } from './worktree.ts';
import { CACHE_BOUNDARY } from './cache-boundary.ts';
import { foldKey, underKey } from './path-key.ts';
import { looksSecret } from './policy.ts';
import { LONG_WORK_RULE } from './no-prompt.ts';
import { readMarkdownHeader, readMarkdownPrefix } from './markdown-source.ts';

export interface Doc {
  readonly name: string;
  readonly description: string;
  readonly body: string;
  readonly path: string;
  readonly bytes: number;
}

export interface KnowledgeSet {
  readonly rules: string;
  readonly memories: readonly Doc[];
  readonly skills: readonly Doc[];
  /**
   * Files present but unreadable or malformed. Named, never hidden.
   * `kind: 'content'` marks a skip decided from what is ON disk (a file read
   * but nameless, a folder of the wrong shape): reading again gives the same
   * answer. Absent `kind` is a read that failed and may succeed next time.
   */
  readonly skipped: readonly { readonly path: string; readonly why: string; readonly kind?: 'content' }[];
  /**
   * The session's REPOSITORY rules -- its CLAUDE.md files -- when the daemon
   * attached them for this turn. See `loadProjectRules`.
   */
  readonly projectRules?: readonly { readonly path: string; readonly text: string }[];
  /** The repository's Obsidian project notes, when attached. See `loadVaultProject`. */
  readonly vaultProject?: VaultNotes;
  /** This checkout can supply a repository map on request. */
  readonly hasRepoMap?: boolean;
  /** Coding turns carry skill descriptions. Room procedures are pinned separately. */
  readonly catalogueOnly?: boolean;
  /**
   * Set for a Copilot room turn (copilot-room.ts): `rules` are the ROOM's, said
   * under their own heading (`title`) with no coding-session additions, and
   * these skills go in whole before any matched by the request.
   */
  readonly room?: { readonly title: string; readonly pinned: readonly string[] };
  /** Where `rules` was read from, said as the source of the standing rules. */
  readonly rulesPath?: string;
}

export interface VaultNotes {
  /** The project's name, which is also its map's wiki link. */
  readonly name: string;
  /** Projects/<name>/<name>.md */
  readonly mapPath: string;
  /** Bounded source for the overview. Full notes are read separately on demand. */
  readonly map: string;
  /** Note NAMES only -- contents are read on demand. Null: the folder is missing or unreadable. */
  readonly decisions: readonly string[] | null;
  readonly incidents: readonly string[] | null;
}

export const VAULT_MAP_CAP = 4_096;
const VAULT_SOURCE_BYTES = 256 * 1024;

/**
 * The Obsidian notes of the project this repository belongs to: its map and
 * the names in its Decisions/ and Incidents/.
 *
 * Measured 2026-09-25: Senka wrote decisions and incidents into the vault
 * (journal.ts) and no turn ever read them back. A decision recorded only in
 * Decisions/ -- HyperMe's two-pass image path, 2026-09-03 -- stayed invisible
 * to every later session, which is how it never reached the code. Claude Code
 * gets the same notes from ~/.claude/hooks/vault-project-context.ps1; both
 * map a repository through the map's own `repo:` line (`findProject`).
 *
 * `repoDir` is the MAIN checkout, so a session in a worktree gets its
 * repository's notes. Knowledge/ is not read: it is a junction to the memory
 * folder this turn already loads.
 *
 * A missing vault, or a repository no map claims, is said through `skipped`
 * rather than looking like a project with no notes.
 */
export async function loadVaultProject(
  vaultDir: string,
  repoDir: string,
): Promise<{ notes: VaultNotes | null; skipped: { path: string; why: string }[] }> {
  const projects = join(vaultDir, 'Projects');
  const present = await stat(projects).then(
    (s) => s.isDirectory(),
    (e: NodeJS.ErrnoException) => (e.code === 'ENOENT' ? false : e),
  );
  if (present !== true) {
    const why = present === false ? 'no Projects folder' : present.message;
    return { notes: null, skipped: [{ path: projects, why: `VAULT MAP NOT LOADED: ${why}` }] };
  }

  // A map that exists but cannot be read (Obsidian or OneDrive holding it)
  // is named: "no project map" would send the owner to write one that exists.
  const unreadable: { path: string; why: string }[] = [];
  const project = await findProject(vaultDir, repoDir, (path, e) =>
    unreadable.push({ path, why: `VAULT MAP NOT LOADED: ${path} unreadable: ${e.message}` }),
  );
  if (project === null) {
    const also = unreadable.length > 0 ? ` (${unreadable.length} map(s) unreadable, below)` : '';
    return {
      notes: null,
      skipped: [{ path: projects, why: `VAULT MAP NOT LOADED: no readable project map has repo: ${repoDir}${also}` }, ...unreadable],
    };
  }

  const mapPath = join(project.dir, `${project.name}.md`);
  let map: string;
  try {
    map = (await readMarkdownPrefix(mapPath, VAULT_SOURCE_BYTES, projects)).text;
  } catch (e) {
    return { notes: null, skipped: [{ path: mapPath, why: `VAULT MAP NOT LOADED: ${(e as Error).message}` }] };
  }

  const skipped: { path: string; why: string }[] = [...unreadable];
  // null = the folder is not there, which the section says -- "(none yet)"
  // would read as "this project has decided nothing".
  const names = async (sub: string): Promise<string[] | null> => {
    const dir = join(project.dir, sub);
    try {
      return (await readdir(dir)).filter((n) => n.endsWith('.md')).map((n) => n.slice(0, -3)).sort();
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') skipped.push({ path: dir, why: `vault ${sub} unreadable: ${(e as Error).message}` });
      return null;
    }
  };

  return {
    notes: { name: project.name, mapPath, map, decisions: await names('Decisions'), incidents: await names('Incidents') },
    skipped,
  };
}

function vaultSection(v: VaultNotes, request: string): string {
  const headings = [...v.map.matchAll(/^##[ \t]+(.+)$/gm)];
  const section = (title: string): string => {
    const i = headings.findIndex((h) => fold(h[1]!.trim()) === title);
    const heading = headings[i];
    if (heading === undefined) return '';
    return v.map.slice(heading.index + heading[0].length, headings[i + 1]?.index).trim();
  };
  const excerpt = (text: string, cap: number): string => {
    const bytes = Buffer.from(text, 'utf8');
    if (bytes.length <= cap) return text;
    const lead = new TextDecoder().decode(bytes.subarray(0, cap - 3), { stream: true });
    const lastLine = lead.lastIndexOf('\n');
    return `${lastLine > 0 ? lead.slice(0, lastLine) : lead.trimEnd()}…`;
  };
  const state = section('trenutno stanje') || v.map.replace(/^\uFEFF?---\r?\n[\s\S]*?\r?\n---\r?\n/, '').trim().split(/^## /m)[0] || '';
  const open = section('otvoreno');
  const overview = [
    `# Obsidian project notes (project: ${v.name})`,
    'Use `recall` with kind "decision", "incident", or "vault-map" and the title to read one source. Use "?words" in place of a note title to find matching titles, or "?" alone to list them all. Read a relevant decision or incident before working on it.',
    ...(state === '' ? [] : [`## Trenutno stanje\n${excerpt(state, 1_500)}`]),
    ...(open === '' ? [] : [`## Otvoreno\n${excerpt(open, 800)}`]),
  ].join('\n\n');
  const list = (names: readonly string[] | null, sub: string): string => {
    if (names === null) return `- (${sub} folder missing or unreadable)`;
    if (names.length === 0) return '- (none yet)';
    const hits = selectMemories(names.map((name) => ({ name, description: '' })), request, 6);
    if (hits.length === 0) return `- (${names.length} titles; recall with name "?" lists them)`;
    return hits.map(({ name }) => `- ${name}`).join('\n');
  };
  const notes = `## Decisions\n${list(v.decisions, 'Decisions')}\n\n## Incidents\n${list(v.incidents, 'Incidents')}`;
  return `${overview}\n\n${excerpt(notes, VAULT_MAP_CAP - Buffer.byteLength(overview) - 2)}`;
}

/**
 * The rules a repository carries for itself, as Claude Code reads them:
 * `CLAUDE.md`, `.claude/CLAUDE.md` and `CLAUDE.local.md` at the repository root.
 *
 * Until 2026-09-25 Senka read only the global `~/.claude/CLAUDE.md`. The global
 * file is deliberately repo-agnostic (moved that way 2026-09-08 so it works in
 * seven repos); everything specific -- the PROD and DEV Supabase refs, the one
 * sanctioned deploy command, `VITE_IMAGEKIT_ID` must stay unset (the 2026-08-09
 * incident that removed every image from the live site) -- lives in the repo's
 * own file. A worker without it knows the rule "ask the repo" and not the
 * answer.
 *
 * Absence is normal (most repos have no `.claude/CLAUDE.md`) and is not
 * reported. Any other read failure is, through `skipped`. `exclude` keeps the
 * global rules file from being loaded twice when a session works inside
 * `~/.claude` itself.
 */
export const ROOT_RULE_FILES: readonly string[] = ['CLAUDE.md', join('.claude', 'CLAUDE.md'), 'CLAUDE.local.md'];
/** A subfolder's rules (owner, 2026-11-28): the root's three in the root's order, then AGENTS.md and GEMINI.md. */
export const FOLDER_RULE_FILES: readonly string[] = [...ROOT_RULE_FILES, 'AGENTS.md', 'GEMINI.md'];

export async function loadProjectRules(
  root: string,
  exclude: readonly string[] = [],
  files: readonly string[] = ROOT_RULE_FILES,
  within?: string,
): Promise<{ rules: { path: string; text: string }[]; skipped: { path: string; why: string }[] }> {
  const boundary = within === undefined ? undefined : foldKey(await realpath(within));
  const norm = (p: string): string => resolve(p).toLowerCase();
  const skip = new Set(exclude.map(norm));
  const rules: { path: string; text: string }[] = [];
  const skipped: { path: string; why: string }[] = [];
  for (const p of files.map((f) => join(root, f))) {
    if (skip.has(norm(p))) continue;
    try {
      const target = boundary === undefined ? p : await realpath(p);
      const targetKey = foldKey(target);
      if (boundary !== undefined && (!underKey(boundary, targetKey) || looksSecret(targetKey))) {
        skipped.push({ path: p, why: 'the rules file resolves outside the allowed project files' });
        continue;
      }
      if (boundary !== undefined && skip.has(norm(target))) continue;
      const text = await readFile(target, 'utf8');
      if (text.trim() !== '') rules.push({ path: p, text });
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        skipped.push({ path: p, why: `PROJECT RULES NOT LOADED: ${(e as Error).message}` });
      }
    }
  }
  return { rules, skipped };
}

/**
 * Parse YAML frontmatter far enough for `name` and `description`, and no further.
 * A real YAML parser would be a dependency and a parsing surface for files this
 * process reads by the hundred; the two fields that matter are flat strings.
 */
export function parseFrontmatter(text: string): { name: string; description: string; body: string } {
  if (text.startsWith('\uFEFF---')) text = text.slice(1);
  if (!text.startsWith('---')) return { name: '', description: '', body: text };
  const end = text.indexOf('\n---', 3);
  if (end === -1) return { name: '', description: '', body: text };

  const head = text.slice(3, end);
  // `\n---` may be followed by \r\n, and authors leave a blank line after it.
  // Trimming only ONE newline left a leading blank, which then looked like the
  // body did not start where it does.
  const body = text.slice(end + 4).replace(/^(?:\r?\n)+/, '');

  const field = (key: string): string => {
    // Descriptions run long and wrap; take the line and any indented
    // continuations, which is how these files are actually written.
    const re = new RegExp(`^${key}:[ \\t]*(.*)$`, 'm');
    const m = re.exec(head);
    if (m === null) return '';
    const first = (m[1] ?? '').trim();
    const rest = head
      .slice((m.index ?? 0) + m[0].length)
      .split('\n')
      .slice(1);
    const cont: string[] = [];
    for (const line of rest) {
      if (/^[ \t]+\S/.test(line) && !/^[ \t]*\w+:/.test(line)) cont.push(line.trim());
      else break;
    }
    // A YAML block scalar -- `description: |` or `>`, with the text indented
    // underneath -- puts the indicator where the value would be. Measured
    // 2026-09-20 on ~/.claude/skills/lazyweb: its description came back as
    // the single character "|", so the command list showed "| Lazyweb is..."
    // and, worse, the skill could never be selected by a trigger phrase --
    // there was nothing to match against.
    //
    // The continuation lines above already collect the indented body, so the
    // fix is to drop the indicator rather than to parse YAML.
    const head_ = /^[|>][-+]?\d*$/.test(first) ? '' : first;
    return unquote([head_, ...cont].join(' ').trim());
  };

  return { name: field('name'), description: field('description'), body };
}

/**
 * A YAML quoted scalar, without its quotes.
 *
 * Measured 2026-09-24 on the claude.ai-synced skills: their descriptions are
 * written `description: "Use this skill ..."`, and the command list showed the
 * opening quote -- `"Use this skill` -- on every one of them. Worse, the stray
 * leading `"` paired with the first quote inside the text and made a bogus
 * trigger "phrase" for `selectSkills`. Only a value that both starts AND ends
 * with the same quote is unwrapped; a quote in the middle of a sentence is text.
 */
function unquote(v: string): string {
  if (v.length >= 2 && v.startsWith('"') && v.endsWith('"')) return v.slice(1, -1).replace(/\\"/g, '"');
  if (v.length >= 2 && v.startsWith("'") && v.endsWith("'")) return v.slice(1, -1).replace(/''/g, "'");
  return v;
}

function memoryEntry(entry: string): string | null {
  return entry.endsWith('.md') && entry !== 'MEMORY.md' ? entry : null;
}

async function loadDir(
  dir: string,
  pick: (entry: string) => string | null,
  skipped: Skipped,
  catalogueOnly: boolean,
): Promise<Doc[]> {
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch (e) {
    skipped.push({ path: dir, why: `unreadable directory: ${(e as Error).message}` });
    return [];
  }

  const rels = entries.map((entry) => pick(entry)).filter((rel) => rel !== null);
  // One after another, a busy disk took minutes for one memory folder (2026-12-13).
  const docs = await mapLimited(rels, 4, (rel) => readDoc(join(dir, rel), skipped, catalogueOnly));
  return docs.filter((doc) => doc !== null);
}

export interface KnowledgePaths {
  readonly rulesFile: string;
  /** Senka's shortened copy of the rules (config/senka-rules.md). Absent or unreadable: `rulesFile` is read whole. */
  readonly shortRulesFile?: string;
  /** Absent: no memories -- the daemon picks one per session's repository. */
  readonly memoryDir?: string;
  readonly skillsDir: string;
  readonly catalogueOnly?: boolean;
}

export async function load(paths: KnowledgePaths): Promise<KnowledgeSet> {
  const skipped: { path: string; why: string }[] = [];

  let rules = '';
  try {
    rules = await readFile(paths.rulesFile, 'utf8');
  } catch (e) {
    // The rules are the one thing whose absence must be loud: a worker running
    // without them looks like a worker ignoring them.
    skipped.push({ path: paths.rulesFile, why: `RULES NOT LOADED: ${(e as Error).message}` });
  }

  let rulesPath = paths.rulesFile;
  if (paths.shortRulesFile !== undefined) {
    try {
      const short = await readFile(paths.shortRulesFile, 'utf8');
      if (short.trim() === '') throw new Error('the shortened rules file is empty');
      rules = short;
      rulesPath = paths.shortRulesFile;
      // Shown, not hidden: the owner changed his rules after the copy was made.
      const [ownerStat, copyStat] = await Promise.all([stat(paths.rulesFile).catch(() => null), stat(paths.shortRulesFile)]);
      if (ownerStat !== null && ownerStat.mtimeMs > copyStat.mtimeMs) {
        skipped.push({ path: paths.shortRulesFile, why: "RULES COPY OLDER: the owner's rules file changed after the shortened copy Senka reads; the copy may miss a new rule" });
      }
    } catch (e) {
      // Falls back to the owner's whole file (read above), and says so.
      if (rules !== '') skipped.push({ path: paths.shortRulesFile, why: `SHORT RULES NOT LOADED, reading the whole rules file: ${(e as Error).message}` });
    }
  }

  const memories = paths.memoryDir === undefined
    ? []
    : await loadDir(
        paths.memoryDir,
        memoryEntry,
        skipped,
        paths.catalogueOnly === true,
      );
  const skills = await loadSkills(paths.skillsDir, skipped, paths.catalogueOnly);

  return { rules, memories, skills, skipped, rulesPath, ...(paths.catalogueOnly === true ? { catalogueOnly: true } : {}) };
}

type Skipped = { path: string; why: string; kind?: 'content' }[];

/**
 * Skills: one folder per skill, each with a SKILL.md -- plus CONTAINER folders
 * that hold skills two levels down.
 *
 * Measured 2026-09-24: `~/.claude/skills/synced` is where claude.ai drops the
 * skills it syncs, laid out as `synced/<account-id>/<skill>/SKILL.md`. The old
 * loader read every top-level folder as a skill, reported `synced/SKILL.md` as
 * ENOENT -- a red "skills" chip for a folder that is fine -- and never saw the
 * 19 skills inside it.
 *
 * The container test is deliberately narrow (see `containerSkills`), because
 * the failure on the other side is worse: a real skill whose SKILL.md went
 * missing must still be REPORTED, not reinterpreted as a container and its
 * example subfolders loaded as skills in its place.
 *
 * One skill can appear more than once: two account folders sync the same set.
 * A skill the owner keeps at the top level wins over a synced copy of the same
 * name; between synced copies the most recently written file wins, and a tie
 * goes to the path that sorts first, so the choice never depends on the order
 * the file system lists them in. The losing copies are not reported: two
 * accounts syncing the same set is the normal case, not a problem.
 */
export async function loadSkills(dir: string, skipped: Skipped, catalogueOnly = false): Promise<Doc[]> {
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch (e) {
    skipped.push({ path: dir, why: `unreadable directory: ${(e as Error).message}` });
    return [];
  }

  const top: Doc[] = [];
  const nested: { doc: Doc; mtime: number }[] = [];
  const files: { path: string; mtime?: number }[] = [];
  for await (const f of skillFiles(dir, entries, skipped)) files.push(f);
  const docs = await mapLimited(files, 4, (f) => readDoc(f.path, skipped, catalogueOnly));
  for (const [i, f] of files.entries()) {
    const doc = docs[i];
    if (doc === null || doc === undefined) continue;
    if (f.mtime === undefined) top.push(doc);
    else nested.push({ doc, mtime: f.mtime });
  }

  const byName = new Map<string, Doc>(top.map((d) => [d.name, d]));
  const newest = new Map<string, { doc: Doc; mtime: number }>();
  for (const n of nested) {
    if (byName.has(n.doc.name)) continue;
    const seen = newest.get(n.doc.name);
    if (
      seen === undefined ||
      n.mtime > seen.mtime ||
      (n.mtime === seen.mtime && n.doc.path < seen.doc.path)
    ) {
      newest.set(n.doc.name, n);
    }
  }
  return [...top, ...[...newest.values()].map((n) => n.doc)];
}

/**
 * Errors that say "ask again in a moment", not "this is how the disk is":
 * antivirus/OneDrive holding a file, too many open handles. `strict` (the
 * freshness walk) throws these so the check is retried; every OTHER error is
 * classified exactly as load() classifies it, so a dangling link or an EACCES
 * that load() reports cannot switch freshness off for good.
 */
const TRANSIENT_FS = new Set(['EBUSY', 'EMFILE', 'ENFILE', 'EAGAIN']);
const isTransientFs = (e: unknown): boolean => TRANSIENT_FS.has((e as NodeJS.ErrnoException).code ?? '');

/** Shared discovery keeps freshness and loading on the same container rules. */
async function* skillFiles(dir: string, entries: string[], skipped: Skipped, strict = false): AsyncGenerator<{ path: string; mtime?: number }> {
  for (const entry of entries) {
    if (entry.includes('.')) continue;
    const found = await containerSkills(join(dir, entry), skipped, strict);
    if (found === null) yield { path: join(dir, entry, 'SKILL.md') };
    else yield* found;
  }
}

/**
 * Metadata only. Missing inputs are ordinary; a STABLE error (EACCES, a link
 * that points nowhere) is part of the signature, so it changes exactly when the
 * error appears or clears; only a transient one throws, and the check is retried.
 */
export async function knowledgeSignature(paths: KnowledgePaths): Promise<string> {
  const unreadable: unknown[] = [];
  const entries = async (dir: string): Promise<string[]> => {
    try { return await readdir(dir); }
    catch (e) {
      if (isTransientFs(e)) throw e;
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') unreadable.push([dir, 'unreadable', code]);
      return [];
    }
  };
  const files = [paths.rulesFile, ...(paths.shortRulesFile !== undefined ? [paths.shortRulesFile] : [])];
  if (paths.memoryDir !== undefined) {
    for (const entry of await entries(paths.memoryDir)) {
      if (memoryEntry(entry) !== null) files.push(join(paths.memoryDir, entry));
    }
  }
  for await (const f of skillFiles(paths.skillsDir, await entries(paths.skillsDir), [], true)) files.push(f.path);
  // Measured on this machine: a single stat took 29 s. Never fan out a whole
  // memory library at once; the caller also bounds the wait with a deadline.
  const parts = await mapLimited(files.sort(), 4, async (path) => {
    try {
      const st = await stat(path);
      // ctime and ino as well: a writer that keeps mtime (sync tools,
      // robocopy /COPY:DAT) or a 2 s-mtime volume would otherwise look unchanged.
      return [path, st.mtimeMs, st.ctimeMs, st.size, st.ino];
    } catch (e) {
      if (isTransientFs(e)) throw e;
      const code = (e as NodeJS.ErrnoException).code;
      return code === 'ENOENT' || code === 'ENOTDIR' ? [path, 'absent'] : [path, 'unreadable', code];
    }
  });
  return JSON.stringify([...parts, ...unreadable]);
}

/**
 * The SKILL.md files inside `dir` if it is a container, or null if it is not.
 *
 * A container is exactly the shape claude.ai writes: no SKILL.md of its own,
 * nothing in it but folders (dot-files aside), none of THOSE with a SKILL.md
 * either -- they are account groups -- and at least one skill below them.
 * Anything else is null, and the caller reads the folder as one skill, which
 * reports a missing SKILL.md the way it always did.
 *
 * Inside a container every problem is reported rather than skipped: a skill
 * folder with no SKILL.md, a file that cannot be stat'ed, a group that cannot
 * be listed, a link that points nowhere.
 */
async function containerSkills(dir: string, skipped: Skipped, strict = false): Promise<{ path: string; mtime: number }[] | null> {
  if ((await probe(join(dir, 'SKILL.md'), strict)) !== 'absent') return null;

  const groups = await subdirs(dir, null, strict);
  if (groups === null || groups.length === 0) return null;
  for (const g of groups) {
    if ((await probe(join(g, 'SKILL.md'), strict)) !== 'absent') return null;
  }

  // Past this point `dir` is a container, so what goes wrong below is named.
  const problems: Skipped = [];
  const hits: { path: string; mtime: number }[] = [];
  for (const g of groups) {
    for (const s of (await subdirs(g, problems, strict)) ?? []) {
      const path = join(s, 'SKILL.md');
      const p = await probe(path, strict);
      if (p === 'absent') problems.push({ path, why: 'no SKILL.md in a synced skill folder', kind: 'content' });
      else if (p instanceof Error) problems.push({ path, why: p.message });
      else hits.push({ path, mtime: p.mtimeMs });
    }
  }
  // Nothing loadable at all: not a container after all. The caller's own
  // report (`<dir>/SKILL.md` missing) then says so, alongside these.
  skipped.push(...problems);
  return hits.length === 0 ? null : hits;
}

/**
 * A SKILL.md: its stats, 'absent', or the error that stopped us knowing.
 *
 * Only ENOENT and ENOTDIR mean absent. EACCES, EBUSY (antivirus, OneDrive),
 * ELOOP and the rest are "could not tell", and are reported as such -- read as
 * absent, they would quietly turn a skill into nothing.
 */
async function probe(path: string, strict = false): Promise<Stats | 'absent' | Error> {
  try {
    const st = await stat(path);
    return st.isFile() ? st : new Error('SKILL.md is not a file');
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (strict && isTransientFs(e)) throw e;
    return code === 'ENOENT' || code === 'ENOTDIR' ? 'absent' : (e as Error);
  }
}

/**
 * The non-dot sub-folders of `dir`, links followed -- a junction to a skill is
 * a skill. Null when `dir` cannot be listed, or when it holds anything other
 * than folders (then it is not a container level at all).
 *
 * `problems` null means "only asking whether this looks like a container":
 * nothing is reported, because a no here just hands the folder back to the
 * plain-skill path, which reports for itself.
 */
async function subdirs(dir: string, problems: Skipped | null, strict = false): Promise<string[] | null> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (e) {
    if (strict && isTransientFs(e)) throw e;
    problems?.push({ path: dir, why: `unreadable directory: ${(e as Error).message}` });
    return null;
  }
  const out: string[] = [];
  for (const name of names.sort()) {
    if (name.startsWith('.')) continue;
    const path = join(dir, name);
    let st: Stats;
    try {
      st = await stat(path);
    } catch (e) {
      if (strict && isTransientFs(e)) throw e;
      if (problems === null) return null;
      problems.push({ path, why: `unreadable entry: ${(e as Error).message}` });
      continue;
    }
    if (st.isDirectory()) out.push(path);
    else if (problems === null) return null;
  }
  return out;
}

async function readDoc(path: string, skipped: Skipped, catalogueOnly: boolean): Promise<Doc | null> {
  let source: { text: string; bytes: number };
  try {
    source = catalogueOnly ? await readMarkdownHeader(path) : await readFile(path, 'utf8').then((text) => ({ text, bytes: Buffer.byteLength(text) }));
  } catch (e) {
    skipped.push({ path, why: (e as Error).message });
    return null;
  }
  const { name, description, body } = parseFrontmatter(source.text);
  if (name === '') {
    // An index or a stray file, not a document with an identity.
    skipped.push({ path, why: UNNAMED, kind: 'content' });
    return null;
  }
  return { name, description, body, path, bytes: source.bytes };
}

/**
 * How many memory files exist across every repository's folder under
 * `<claude>/projects/<slug>/memory`. Status reports this: the boot-time set has
 * no repository, so its own count is always 0 -- measured 2026-10-02, a "0
 * memories" chip read as "Senka has no memory" while turns loaded 354. Names
 * only (readdir), no bodies -- so a file with no name is counted here even
 * though turns skip it (the panel says "memory files"). Only ABSENCE counts as
 * none; a folder that exists but cannot be listed is NAMED in `unreadable`,
 * never thrown (one locked folder must not take status, or the daemon's boot
 * line, down with it) and never silently dropped from the count.
 */
export async function countMemories(
  projectsDir: string,
  listDir: (dir: string) => Promise<string[]> = (dir) => readdir(dir),
): Promise<{ memories: number; repos: number; unreadable: readonly { path: string; why: string }[] }> {
  const unreadable: { path: string; why: string }[] = [];
  const list = (dir: string): Promise<string[] | null> =>
    listDir(dir).catch((e: unknown) => {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') unreadable.push({ path: dir, why: `memory folder not counted: ${String(e)}` });
      return null;
    });
  const projects = await list(projectsDir);
  // A repository without a memory folder is normal; the projects folder itself
  // missing is a wrong path, and a quiet "0" would read as "no memory" again.
  if (projects === null && !unreadable.some((u) => u.path === projectsDir)) {
    unreadable.push({ path: projectsDir, why: 'projects folder does not exist -- no memories can be found' });
  }
  let memories = 0;
  let repos = 0;
  for (const p of projects ?? []) {
    const files = await list(join(projectsDir, p, 'memory'));
    if (files === null) continue;
    const n = files.filter((f) => memoryEntry(f) !== null).length;
    if (n > 0) { repos++; memories += n; }
  }
  return { memories, repos, unreadable };
}

/** The `skipped` reason for a file that was read but carries no name. */
export const UNNAMED = 'no name in frontmatter';

/**
 * A skip decided from what is on disk -- reading again gives the same answer,
 * so it never justifies a reload. Every skip without `kind` is a read that
 * failed and may succeed next time.
 */
export function isContentSkip(s: { readonly kind?: 'content' }): boolean {
  return s.kind === 'content';
}

/**
 * Fold a string for matching: lowercase, and Serbian diacritics stripped.
 *
 * The owner dictates in Serbian. Speech-to-text returns "resenja" as often as
 * "rešenja", and a phone keyboard gives whichever layout is loaded -- so the
 * same sentence reaches the daemon spelled two ways.
 *
 * Measured 2026-09-20 against the real skill set: `daj mi dva rešenja` fired
 * `consensus` and `daj mi dva resenja` fired nothing, as did `drugo misljenje`
 * against `drugo mišljenje`. The skill was never reached, and the failure is
 * invisible -- there is nothing to see except an answer that did not follow
 * the workflow the person expected, which reads as the model ignoring them.
 *
 * NFD would decompose `š` into `s` + a combining caron, but `đ` is not a
 * decomposable form of `d`, so a table is needed anyway. Written out rather
 * than half-done: a fold that handles four of five letters is one that fails
 * on exactly the word nobody tested.
 */
export function fold(s: string): string {
  return s
    .toLowerCase()
    .replace(/č|ć/g, 'c')
    .replace(/ž/g, 'z')
    .replace(/š/g, 's')
    .replace(/đ/g, 'd')
    // Digraphs, which a keyboard without the Serbian layout produces for the
    // single letters: dž -> dz is already covered by ž above.
    .replace(/dj/g, 'd');
}

/**
 * Pick the skills whose description matches the request.
 *
 * Deliberately simple: a skill's description already lists its own trigger
 * phrases, in the language the owner uses. Matching those words is closer to how
 * the author intended the skill to fire than any similarity score would be, and
 * it is inspectable -- when a skill does not load, the reason is a word that was
 * not said.
 *
 * Both sides are folded, so a trigger written with diacritics fires on a
 * request typed without them and the other way round.
 */
export function selectSkills(skills: readonly Doc[], request: string, limit = 3): readonly Doc[] {
  const text = fold(request);
  const scored: { doc: Doc; score: number }[] = [];

  for (const doc of skills) {
    let score = 0;
    // Folded like the request, so `/sisanje` reaches a skill named `šišanje`.
    //
    // Honest note on what this is worth: I could not build a case where it
    // changes the OUTCOME. The `\b...\b` branch below already replaces every
    // non-ASCII character with `.`, and a slash is a non-word character, so
    // `\bnaru.ba\b` matches inside `/narudba` too -- scoring 40 where the
    // slash branch would have scored 100. Four attempts to write a failing
    // test for the name fold all stayed green, and each time the reason was
    // that wildcard.
    //
    // Kept because it makes the two branches agree about what the name IS,
    // and because relying on a wildcard to cover a diacritic is an accident
    // rather than a decision. The phrase and request folds, which do change
    // outcomes, are tested next door.
    const name = fold(doc.name);

    // A slash command or the bare skill name is an explicit request.
    if (text.includes(`/${name}`)) score += 100;
    else if (new RegExp(`\\b${name.replace(/[^a-z0-9]/g, '.')}\\b`).test(text)) score += 40;

    // Quoted trigger phrases inside the description, e.g. "ship it".
    for (const m of doc.description.matchAll(/["“]([^"”]{3,40})["”]/g)) {
      const phrase = fold(m[1] ?? '').trim();
      if (phrase !== '' && text.includes(phrase)) score += 30;
    }

    if (score > 0) scored.push({ doc, score });
  }

  return scored
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((s) => s.doc);
}

/**
 * Memories whose description shares meaningful words with the request.
 *
 * Folded on both sides, like the skills above: a memory written "greška" is
 * wanted by a request typed "greska", and the two would otherwise never meet.
 * Splitting after the fold also means the character class no longer has to
 * list the diacritics -- there are none left by then.
 */
export function selectMemories<T extends Pick<Doc, 'name' | 'description'>>(memories: readonly T[], request: string, limit = 8): readonly T[] {
  const words = new Set(
    fold(request)
      .split(/[^a-z0-9]+/i)
      .filter((w) => w.length > 3),
  );
  if (words.size === 0) return [];

  const scored: { doc: T; score: number }[] = [];
  for (const doc of memories) {
    const hay = fold(`${doc.name} ${doc.description}`);
    let score = 0;
    for (const w of words) if (hay.includes(w)) score++;
    if (score > 0) scored.push({ doc, score });
  }

  return scored
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((s) => s.doc);
}

export interface ContextPack {
  readonly system: string;
  readonly loadedSkills: readonly string[];
  readonly loadedMemories: readonly string[];
  readonly bytes: number;
  readonly warnings: readonly string[];
  /** Each block the system was joined from, with where it came from (docs/PLAN-kontekst-i-primenjena-pravila.md). */
  readonly ruleBlocks?: readonly RuleBlock[];
}

export interface RuleBlock {
  readonly kind: 'base-system' | 'playbook' | 'standing-rules' | 'compass-note' | 'project-rules' | 'project-knowledge' | 'vault-project' | 'repo-map' | 'skill-index' | 'memories' | 'loaded-skill' | 'skipped';
  readonly title: string;
  /** A file on disk, or "builtin:<name>". */
  readonly source: string;
  /** Before the cache boundary: the same on every turn. */
  readonly cachedPrefix: boolean;
  readonly text: string;
  readonly note?: string;
}

/**
 * What a Playbook pins into every turn, regardless of what the request's
 * words would have selected on their own.
 *
 * `skills`/`memories` are NAMES -- resolved against the live knowledge set at
 * build time, same as everything else here, so a skill renamed or removed
 * since the Playbook was made fails loud (a warning) rather than silently
 * vanishing from context.
 */
export interface PlaybookPins {
  /** "Marketing > TikTok sadržaj" -- shown to the model so it knows why. */
  readonly path: string;
  readonly brief?: string;
  readonly skills?: readonly string[];
  readonly memories?: readonly string[];
  /** The folder this session works in -- the repository the Playbook runs for. */
  readonly workDir?: string;
  /** Other repositories the owner has worked in, absolute paths. */
  readonly repos?: readonly string[];
  /** A problem with the Playbook itself the worker should be able to repeat. */
  readonly note?: string;
  /** The Playbook's knowledge files, already read and cut to the budget (readKnowledgeFiles). */
  readonly knowledge?: readonly { readonly path: string; readonly text: string }[];
}

/** Total bytes of Playbook knowledge files one turn carries. */
export const KNOWLEDGE_BUDGET = 16_000;

/**
 * Read a Playbook's knowledge files (relative to `base`, or absolute) within
 * one shared budget. A secret-looking path is refused, an unreadable file is
 * said, never dropped silently.
 * shortcut: files go in listed order, cut at the budget -- no relevance ranking; upgrade when a Playbook outgrows 16 KB.
 */
export async function readKnowledgeFiles(
  files: readonly string[],
  base: string,
  budget = KNOWLEDGE_BUDGET,
): Promise<{ path: string; text: string }[]> {
  const out: { path: string; text: string }[] = [];
  let left = budget;
  for (const f of files) {
    if (left <= 0) {
      out.push({ path: f, text: '(not included: the 16 KB knowledge budget is used up)' });
      continue;
    }
    if (looksSecret(f)) {
      out.push({ path: f, text: '(refused: the path looks like a secret store)' });
      continue;
    }
    try {
      const body = await readFile(resolve(base, f), 'utf8');
      const bytes = Buffer.byteLength(body, 'utf8');
      const text = bytes <= left ? body : `${Buffer.from(body, 'utf8').subarray(0, left).toString('utf8')}\n(cut at the knowledge budget)`;
      left -= Math.min(bytes, left);
      out.push({ path: f, text });
    } catch (e) {
      out.push({ path: f, text: `(KNOWLEDGE FILE NOT LOADED: ${e instanceof Error ? e.message : String(e)})` });
    }
  }
  return out;
}

/**
 * Build what the model actually receives.
 *
 * Rules go in whole -- they are the contract, and a truncated contract is worse
 * than none. Skills go in whole when they fire, because half a procedure is a
 * procedure that fails in the middle. Memories contribute their description
 * only: 257 of them are an index, not a library to recite.
 */
export const DEFAULT_CONTEXT_BUDGET = 120_000;

export function buildContext(
  knowledge: KnowledgeSet,
  request: string,
  baseSystem: string,
  pins?: PlaybookPins,
  budgetBytes = DEFAULT_CONTEXT_BUDGET,
): ContextPack {
  const parts: string[] = [baseSystem];
  const warnings: string[] = [];
  // Each block with its source, so a turn can show which instructions applied (docs/PLAN-kontekst-i-primenjena-pravila.md).
  const blocks: RuleBlock[] = [{ kind: 'base-system', title: 'Base system', source: 'builtin:base-system', cachedPrefix: true, text: baseSystem }];
  let pastBoundary = false;
  const add = (kind: RuleBlock['kind'], title: string, source: string, text: string): void => {
    parts.push(text);
    blocks.push({ kind, title, source, cachedPrefix: !pastBoundary, text });
  };

  // The Playbook this session was opened from, if any. Placed right after the
  // base system and BEFORE the standing rules' own layering logic below, so it
  // reads like a briefing handed to the worker before it does anything else --
  // the same reason project rules go in whole rather than as a scored match.
  if (pins !== undefined) {
    const lines = [`This session was opened from the Playbook **${pins.path}**.`];
    // Where it runs, said outright: a worker that has to guess which
    // repository "Stvorio" is will search the disk for it (measured
    // 2026-09-29), and one that finds it still cannot change anything there.
    if (pins.workDir !== undefined && pins.workDir !== '') {
      lines.push(
        `It runs for the repository in **${pins.workDir}** -- this session's work folder. ` +
          'Work that belongs to this repository is in scope; changes are only possible inside this folder.',
      );
    }
    if (pins.repos !== undefined && pins.repos.length > 0) {
      lines.push(
        [
          'Other repositories the owner works in (absolute paths -- use them, never search the disk for one):',
          ...pins.repos.map((r) => `- ${r}`),
          'If the owner asks for work in one of THOSE, say that this session cannot change it and that they should pick that repository in the folder picker and open the Playbook again.',
        ].join('\n'),
      );
    }
    if (pins.note !== undefined && pins.note !== '') lines.push(`NOTE: ${pins.note}`);
    if (pins.brief !== undefined && pins.brief !== '') lines.push(pins.brief);
    // After the brief: a brief that names a command to "run once" does not say how long it takes.
    lines.push(`HOW LONG STEPS RUN, whatever the text above says: ${LONG_WORK_RULE}`);
    for (const k of pins.knowledge ?? []) lines.push(`## Knowledge file: ${k.path}\n\n${k.text}`);
    add('playbook', `Playbook: ${pins.path}`, 'builtin:playbook', `# Playbook: ${pins.path}\n\n${lines.join('\n\n')}`);
  }

  if (knowledge.room !== undefined) {
    // A Copilot room turn: the room's rules, not the owner's, and none of the
    // coding session's compass note -- there is no branch to measure here.
    add('standing-rules', knowledge.room.title, 'builtin:copilot-room', `# ${knowledge.room.title}\n\n${knowledge.rules}`);
  } else if (knowledge.rules === '') {
    warnings.push('RULES NOT LOADED -- the worker is running without the owner\'s rules');
  } else {
    add('standing-rules', 'Standing rules', knowledge.rulesPath ?? 'builtin:standing-rules', '# Standing rules\n\nThese are binding. A refusal from the system is a rule, not an obstacle to route around.\n\n' + knowledge.rules);
    // The rules ask for a 📍/➡️/🔓/👥 compass at the end of an answer. In
    // Senka the panel draws that compass itself, measured from git, under
    // every answer (owner, 2026-10-01) -- a second, written one is a claim
    // beside the measurement. Said after the rules so it is read as the
    // exception to them, not overruled by them.
    add('compass-note', 'Compass in this panel', 'builtin:compass-note', '# Compass in this panel\n\nSenka draws the compass under every answer itself: where the work is, why the turn stopped, who worked, tokens spent -- measured, not written. Do NOT end your answer with your own 📍 / ➡️ / 🔓 / 👥 compass block; the rule asking for it is met by the panel. Everything else in the rules above stands.');
  }

  // In whole, like the standing rules and for the same reason, and AFTER them:
  // the global file says repo specifics live in the repo, so the repo's word
  // on its own facts is the later, more specific one.
  for (const r of knowledge.projectRules ?? []) {
    add('project-rules', `Project rules (${r.path})`, r.path, `# Project rules (${r.path})\n\nBinding for this repository.\n\n${r.text}`);
  }

  // Names only, so a skill whose trigger words were not in the first message
  // can still be found and read mid-task with `recall`. Descriptions would cost
  // what the tool-list filtering measured (~24k tokens) for 30-odd skills.
  // Above the cache boundary: the list changes when a skill is installed, not
  // when the request does.
  const skillNames = knowledge.skills.map((s) => s.name).filter((n) => n !== '');
  if (skillNames.length > 0) {
    add('skill-index', 'Skills readable with recall', 'builtin:skill-index', `# Skills readable with \`recall\` (kind "skill"), if that tool is offered\n\n${skillNames.join(', ')}`);
  }

  // Everything above is the same on every turn of a session; everything below
  // is chosen from this request. A vendor's prompt cache matches a PREFIX, so
  // one scored memory placed among the rules would make all 50 KB of them a
  // fresh read on every turn. See CACHE_BOUNDARY.
  parts.push(CACHE_BOUNDARY);
  pastBoundary = true;

  // Whole and small (capped), like the project rules: what the project has
  // already decided and what has already broken. Below the boundary because
  // every session's journal entry rewrites the map: measured 2026-12-22, it
  // differed between consecutive messages in 275 of 605 pairs, each time
  // turning the whole stable prefix into a fresh cache write.
  if (knowledge.vaultProject !== undefined) add('vault-project', `Obsidian project notes (${knowledge.vaultProject.name})`, knowledge.vaultProject.mapPath, vaultSection(knowledge.vaultProject, request));

  const pinnedMemories = (pins?.memories ?? [])
    .map((name) => knowledge.memories.find((m) => m.name === name))
    .filter((m) => m !== undefined);
  for (const name of pins?.memories ?? []) {
    if (!knowledge.memories.some((m) => m.name === name)) {
      warnings.push(`Playbook memory "${name}" was pinned but no longer exists`);
    }
  }
  const scoredMemories = selectMemories(knowledge.memories, request);
  const memories = [...pinnedMemories, ...scoredMemories.filter((m) => !pinnedMemories.includes(m))];
  if (memories.length > 0) {
    add(
      'memories',
      'Relevant measured findings',
      'builtin:memories',
      '# Relevant measured findings\n\n' +
        'Each line is something already measured on this machine. Treat them as facts that were true when written; verify anything you depend on. ' +
        'When one matters, read it in full with `recall` (kind "memory", the bold name) if that tool is offered.\n\n' +
        memories.map((m) => `- **${m.name}** — ${m.description}`).join('\n'),
    );
  }

  if (knowledge.hasRepoMap) {
    add('repo-map', 'Repository map on demand', 'builtin:repo-map', 'For a map of tracked source files and declarations, use `recall` (kind "repo-map", name: the topic or symbol).');
  }

  const pinnedNames = [...(knowledge.room?.pinned ?? []), ...(pins?.skills ?? [])];
  const pinnedSkills = pinnedNames
    .map((name) => knowledge.skills.find((sk) => sk.name === name))
    .filter((sk) => sk !== undefined);
  for (const name of knowledge.room?.pinned ?? []) {
    if (!knowledge.skills.some((sk) => sk.name === name)) {
      warnings.push(`ROOM SKILL NOT INSTALLED: "${name}" (neither in the kit nor in the team hub)`);
    }
  }
  for (const name of pins?.skills ?? []) {
    if (!knowledge.skills.some((sk) => sk.name === name)) {
      warnings.push(`Playbook skill "${name}" was pinned but no longer exists`);
    }
  }
  const scoredSkills = selectSkills(knowledge.skills, request);
  const skills = [...pinnedSkills, ...scoredSkills.filter((sk) => !pinnedSkills.includes(sk))];
  const included: string[] = [];
  let used = Buffer.byteLength(parts.join('\n\n'), 'utf8');

  for (const s of skills) {
    const block = knowledge.catalogueOnly === true
      ? `# Relevant skill: ${s.name}\n\n${s.description.slice(0, 320)}\n\nRead this procedure before using it with \`recall\` (kind "skill", name "${s.name}").`
      : `# Skill: ${s.name}\n\n${s.body}`;
    const size = Buffer.byteLength(block, 'utf8');
    if (used + size > budgetBytes) {
      // Named, not dropped quietly. A half-loaded procedure is worse than an
      // absent one, and the human needs to know which it was.
      warnings.push(`skill "${s.name}" matched but did not fit the context budget (${size} bytes)`);
      continue;
    }
    add(knowledge.catalogueOnly === true ? 'skill-index' : 'loaded-skill', `Skill: ${s.name}`, s.path, block);
    if (knowledge.catalogueOnly !== true) included.push(s.name);
    used += size;
  }

  for (const s of knowledge.skipped) {
    warnings.push(`${s.path}: ${s.why}`);
    blocks.push({ kind: 'skipped', title: s.path, source: s.path, cachedPrefix: false, text: '', note: s.why });
  }

  const system = parts.join('\n\n');
  return {
    system,
    loadedSkills: included,
    loadedMemories: memories.map((m) => m.name),
    bytes: Buffer.byteLength(system, 'utf8'),
    warnings,
    ruleBlocks: blocks,
  };
}
