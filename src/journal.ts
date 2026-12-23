/**
 * The owner's Obsidian daily log, written by the DAEMON in the vault's own shape.
 *
 * The owner's standing rule (~/.claude/CLAUDE.md, "Obsidian vault logging") is
 * that every piece of real work is logged without being asked. Senka loaded
 * that rule into every turn and then fenced the worker to its work folder, so a
 * worker that obeyed was refused (measured 2026-09-25: write to Daily/... ->
 * deny). Nothing Senka did ever reached the vault.
 *
 * The model supplies the WORDS (the `journal` tool); the daemon does the
 * writing, so the vault's shape does not depend on which vendor ran. The shape
 * is the vault's own (Vault/CLAUDE.md, restructured 2026-09-25):
 *
 *   Projects/<X>/<X>.md                     project map; `repo:` in its frontmatter names the repository
 *   Projects/<X>/Incidents/<day> <symptom>.md   from Templates/Incident -- something broke
 *   Projects/<X>/Decisions/<the decision>.md    from Templates/Odluka   -- a choice to find later
 *   Daily/YYYY-MM-DD.md                     from Templates/Daily; a SHORT entry that links to the above:
 *
 *   ## Urađeno
 *
 *   - **[[Stvorio]] <title>** (`branch` `sha`)
 *     - Uzrok: ... / Popravka: ... / Dokaz: ...
 *     - Incident: [[2026-09-25 <symptom>]]
 *     - Senka: gpt · proof pass · review PASS · 3 fajla      <- measured, added by the daemon
 *
 * "The Daily note is never the ONLY place something is recorded": incidents and
 * decisions get their own notes; lessons are Claude Code memory, which Senka's
 * auto-memory already writes into the folder the vault's Knowledge/ junctions to.
 * Measured on the vault: UTF-8 without BOM, LF endings.
 *
 * APPEND ONLY. Existing lines are never rewritten -- the owner and other
 * sessions write into the same file (owner-file.ts guards the write). A later
 * turn of the same session adds its points UNDER that session's entry, found
 * by an Obsidian comment marker Obsidian does not render, so one piece of work
 * stays one entry the way the hand-written ones do.
 */

import { mkdir, readdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { join, basename } from 'node:path';
import { spawn } from 'node:child_process';
import { updateOwnerFile } from './owner-file.ts';
import { gitBin } from './git-bin.ts';
import { readMarkdownHeader } from './markdown-source.ts';

/** The short HEAD commit of `dir`, or null. Never throws: a missing sha costs the entry a field, not the entry. */
export function shortHead(dir: string): Promise<string | null> {
  return new Promise((done) => {
    const child = spawn(gitBin(), ['rev-parse', '--short', 'HEAD'], { cwd: dir, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    child.stdout.on('data', (d: Buffer) => (out += d.toString()));
    child.on('error', () => done(null));
    child.on('close', (code) => done(code === 0 && out.trim() !== '' ? out.trim() : null));
  });
}

export interface JournalEntry {
  /** The piece of work, as a heading: "Director: refresh obrisao 19 scena". */
  readonly title: string;
  /**
   * Sub-points, in the owner's reply language (owner-tools.ts journalTool),
   * each with its prefix: "Uzrok: ...", "Popravka: ...", "Dokaz: ...".
   */
  readonly points: readonly string[];
  /** Something broke: becomes Projects/<X>/Incidents/<day> <symptom>.md, linked from the day. */
  readonly incident?: IncidentInput;
  /** A decision someone must find later: Projects/<X>/Decisions/<decision>.md, linked from the day. */
  readonly decision?: DecisionInput;
  /** Where the project now stands: written into its map (see applyProjectUpdate). */
  readonly project?: ProjectUpdate;
}

export interface ProjectUpdate {
  /** One line, added on top of "## Trenutno stanje". */
  readonly state?: string;
  /** Lines added to "## Otvoreno" (each once). */
  readonly open?: readonly string[];
  /** Text naming exactly one "## Otvoreno" line, which is struck through. */
  readonly resolved?: readonly string[];
}

const foldText = (s: string): string =>
  s.toLowerCase().replace(/č|ć/g, 'c').replace(/ž/g, 'z').replace(/š/g, 's').replace(/đ/g, 'd').replace(/\s+/g, ' ').trim();

/**
 * Line range of `## <name>`'s body (after the heading, up to the next `## `),
 * or null. A heading with more after the name ("## Otvoreno (2)") is the same
 * section -- an exact match appended a second one beside it.
 */
function sectionRange(lines: readonly string[], name: string): { head: number; end: number } | null {
  const re = new RegExp(`^##\\s+${name}(\\s|$|[(—:-])`, 'i');
  const head = lines.findIndex((l) => re.test(l.trim()));
  if (head < 0) return null;
  let end = head + 1;
  while (end < lines.length && !/^##\s/.test(lines[end] ?? '')) end++;
  return { head, end };
}

/**
 * A project map, updated with where the project now stands. Pure; LF text.
 *
 * Measured 2026-10-10: the vault's rule says to keep "Trenutno stanje" and
 * "Otvoreno" true, and Senka wrote only the day, incidents and decisions -- the
 * map stayed as the owner last left it. Nothing here deletes: a state is a new
 * dated line on top, an open item is added once, a resolved one is struck
 * through. A `resolved` text that matches no open line, or more than one, is
 * returned as a problem and changes nothing -- a guess here would strike out
 * the wrong item in the owner's map.
 */
export function applyProjectUpdate(text: string, upd: ProjectUpdate, day: string): { text: string; problems: string[]; notes: string[] } {
  let lines = text.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  const problems: string[] = [];
  /** Outcomes that are not failures but differ from what was asked ("already open"). */
  const notes: string[] = [];
  const ensure = (name: string): { head: number; end: number } => {
    const found = sectionRange(lines, name);
    if (found !== null) return found;
    // Before "## Pregled" (the embedded base every map ends with), so the new
    // section is near the top of what an 8 KB read of the map sees.
    const pregled = lines.findIndex((l) => /^##\s+Pregled\b/.test(l));
    if (pregled >= 0) {
      lines.splice(pregled, 0, `## ${name}`, '');
      return { head: pregled, end: pregled + 2 };
    }
    lines = [...lines, '', `## ${name}`, ''];
    return { head: lines.length - 2, end: lines.length };
  };
  /** The item text of an Otvoreno line: no bullet, no checkbox, no trailing (date). */
  const itemOf = (l: string): string => foldText(l.replace(/^\s*-\s+(\[ \]\s+)?/, '').replace(/\s*\(\d{4}-\d{2}-\d{2}\)\s*$/, ''));

  const state = upd.state === undefined ? '' : oneLine(upd.state);
  if (state !== '') {
    const s = ensure('Trenutno stanje');
    let at = s.head + 1;
    while (at < s.end && (lines[at] ?? '').trim() === '') at++;
    lines.splice(at, 0, ...(at === s.head + 1 ? ['', `- ${day}: ${state}`] : [`- ${day}: ${state}`]));
  }

  for (const raw of upd.open ?? []) {
    const item = oneLine(raw);
    if (item === '') continue;
    const s = ensure('Otvoreno');
    const want = foldText(item);
    // Only the SAME item, still open, counts as already there: a substring
    // match dropped short items and reopened problems whose old line is
    // struck through (hunter, 2026-10-10).
    const open = lines.slice(s.head + 1, s.end).filter((l) => /^\s*-\s/.test(l) && !/^\s*-\s+\[x\]/i.test(l));
    const same = open.find((l) => itemOf(l) === want);
    if (same !== undefined) {
      // Said, not swallowed: the model asked for an add, and "it was already
      // there" is a different outcome (Fable, review 2026-10-10).
      const since = /\((\d{4}-\d{2}-\d{2})\)\s*$/.exec(same)?.[1];
      notes.push(`"${item}" je već otvoreno${since !== undefined ? ` od ${since}` : ''}, nije menjano`);
      continue;
    }
    let at = s.end;
    while (at > s.head + 1 && (lines[at - 1] ?? '').trim() === '') at--;
    const block = at === s.head + 1 ? ['', `- [ ] ${item} (${day})`] : [`- [ ] ${item} (${day})`];
    lines.splice(at, 0, ...block);
  }

  for (const raw of upd.resolved ?? []) {
    const item = oneLine(raw);
    if (item === '') continue;
    const s = sectionRange(lines, 'Otvoreno');
    const want = foldText(item);
    const hits: number[] = [];
    if (s !== null) {
      for (let i = s.head + 1; i < s.end; i++) {
        const l = lines[i] ?? '';
        if (/^\s*-\s/.test(l) && !/^\s*-\s+\[x\]/i.test(l) && foldText(l).includes(want)) hits.push(i);
      }
    }
    if (hits.length !== 1) {
      problems.push(`"${item}" matches ${hits.length} open line${hits.length === 1 ? '' : 's'} in "Otvoreno" -- nothing struck through`);
      continue;
    }
    const i = hits[0]!;
    const l = lines[i] ?? '';
    const indent = /^\s*/.exec(l)?.[0] ?? '';
    const rest = l.replace(/^\s*-\s+(\[ \]\s+)?/, '');
    lines[i] = `${indent}- [x] ~~${rest}~~ (rešeno ${day})`;
  }

  // An item added at the end of a section must not run into the next heading.
  for (let i = lines.length - 1; i > 0; i--) {
    if (/^##\s/.test(lines[i] ?? '') && (lines[i - 1] ?? '').trim() !== '') lines.splice(i, 0, '');
  }
  return { text: `${lines.join('\n').replace(/\n+$/, '')}\n`, problems, notes };
}

/** The map file of a project: Projects/<X>/<X>.md, or the flat Projects/<X>.md. */
async function projectMapFile(project: VaultProject): Promise<string> {
  const folder = join(project.dir, `${project.name}.md`);
  const exists = await readFile(folder, 'utf8').then(
    () => true,
    (e: NodeJS.ErrnoException) => (e.code === 'ENOENT' ? false : Promise.reject(e)),
  );
  return exists ? folder : `${project.dir}.md`;
}

export interface JournalContext {
  readonly vaultDir: string;
  /** The session's repository folder (its name picks the project link). */
  readonly repoDir: string | null;
  readonly branch: string | null;
  readonly sha: string | null;
  /** One stable id per session, so later turns extend the same entry. */
  readonly sessionId: string;
  /** One id per turn, so the read-back can tell THIS turn's lines landed. */
  readonly turnId: string;
  /** Measured facts, appended by the daemon as the last point. */
  readonly measured: string | null;
  /** When the turn STARTED: a turn that crosses midnight belongs to the day it began. */
  readonly now?: Date;
  /**
   * `repoDir` is a repository's main checkout (not merely a folder), so a
   * missing project map may be created for it. See `createProjectMap`.
   */
  readonly createProject?: boolean;
}

/** YYYY-MM-DD in LOCAL time: the owner's day, not UTC's. */
export function localDay(d: Date): string {
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export interface VaultProject {
  /** The map's name, which is also its wiki link: [[Stvorio]]. */
  readonly name: string;
  /** Projects/<name>/ -- where Incidents/ and Decisions/ live. */
  readonly dir: string;
  /**
   * The map names THIS repository in its `repo:` line. A map found only by
   * its folder name is good enough for a link in the day's note, never for
   * rewriting its "Trenutno stanje" (stvorio-site is not Stvorio).
   */
  readonly byRepo?: boolean;
}

/** `repo:` from a project map's flat frontmatter. */
function frontmatterRepo(text: string): string | null {
  const m = /^﻿?---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  const r = m === null ? null : /^repo:\s*(.+?)\s*$/m.exec(m[1] ?? '');
  return r?.[1]?.replace(/^["']|["']$/g, '') ?? null;
}

const normPath = (p: string): string => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();

/** `dir` is `root` or inside it -- compared as the maps compare paths (slashes, case). */
export function isInside(dir: string, root: string): boolean {
  const d = normPath(dir);
  const r = normPath(root);
  return r !== '' && (d === r || d.startsWith(`${r}/`));
}

/**
 * `isInside` on the REAL paths. Measured 2026-10-10: os.tmpdir() is
 * C:\Users\KORISN~1\AppData\Local\Temp (8.3) while git names the same repo
 * C:/Users/Korisnik/AppData/Local/Temp/..., so the text comparison said
 * "not inside" and a scratch repo got a map. A path that cannot be resolved
 * is compared as given.
 */
export async function isInsideReal(dir: string, root: string): Promise<boolean> {
  // fs/promises realpath is the native one: it expands 8.3 names.
  const real = (p: string): Promise<string> => realpath(p).catch(() => p);
  return isInside(await real(dir), await real(root));
}

/**
 * The vault project a repository belongs to (vault layout of 2026-09-25:
 * `Projects/<Name>/<Name>.md`, the project map, with `repo:` in its
 * frontmatter). Matched by that `repo:` path first -- it is what the map says
 * about itself -- then by the folder name (stvorio-development -> Stvorio).
 * The older flat layout (`projects/<Name>.md`) is still recognised.
 */
export async function findProject(
  vaultDir: string,
  repoDir: string | null,
  /** Told about every map or folder that exists but cannot be read, so a reader can say it. */
  onUnreadable?: (path: string, error: Error) => void,
): Promise<VaultProject | null> {
  if (repoDir === null) return null;
  // `Projects`, as the vault documents it and createProjectMap writes it: one
  // folder on Windows, two on a case-sensitive file system.
  const root = join(vaultDir, 'Projects');
  const entries = await readdir(root, { withFileTypes: true }).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== 'ENOENT') {
      console.error(`journal: Projects/ unreadable, entry left unlinked: ${String(e)}`);
      onUnreadable?.(root, e);
    }
    return [];
  });
  // A map that is not there is skipped; one that cannot be READ is said --
  // silently, the project would look missing and its notes would go astray.
  const readMap = (path: string): Promise<string | null> =>
    readMarkdownHeader(path).then((header) => header.text).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== 'ENOENT') {
        console.error(`journal: project map ${path} unreadable: ${String(e)}`);
        onUnreadable?.(path, e);
      }
      return null;
    });
  const maps: { name: string; dir: string; repo: string | null }[] = [];
  for (const e of entries) {
    if (e.isDirectory()) {
      const text = await readMap(join(root, e.name, `${e.name}.md`));
      if (text !== null) maps.push({ name: e.name, dir: join(root, e.name), repo: frontmatterRepo(text) });
    } else if (e.isFile() && e.name.endsWith('.md') && !e.name.startsWith('_')) {
      const name = e.name.slice(0, -3);
      const text = (await readMap(join(root, e.name))) ?? '';
      maps.push({ name, dir: join(root, name), repo: frontmatterRepo(text) });
    }
  }
  maps.sort((a, b) => a.name.localeCompare(b.name));
  const want = normPath(repoDir);
  const byRepo = maps.find((m) => m.repo !== null && normPath(m.repo) === want);
  if (byRepo !== undefined) return { name: byRepo.name, dir: byRepo.dir, byRepo: true };
  // Git expands Windows 8.3 paths. A project map may have been written with the shorter spelling.
  const realRepo = await realpath(repoDir).then(normPath, () => null);
  if (realRepo !== null) {
    for (const map of maps) {
      if (map.repo === null) continue;
      const real = await realpath(map.repo).then(normPath, () => null);
      if (real === realRepo) return { name: map.name, dir: map.dir, byRepo: true };
    }
  }
  // By name only among maps that DO NOT name their repository: a map that
  // says `repo: X` is not also the project of every repo whose folder starts
  // like it (claude-plugins is not "Claude sistem", stvorio-site is not Stvorio).
  const unclaimed = maps.filter((m) => m.repo === null);
  const repo = basename(repoDir).toLowerCase();
  const matches = (key: string): boolean => key !== '' && (repo === key || repo.startsWith(`${key}-`) || repo.startsWith(`${key}_`));
  const byName =
    unclaimed.find((m) => matches(m.name.toLowerCase())) ?? unclaimed.find((m) => matches((m.name.split(/\s+-\s+|\s+/)[0] ?? '').toLowerCase()));
  return byName === undefined ? null : { name: byName.name, dir: byName.dir };
}

/**
 * How the entry names its project: a wiki link to its map ([[Stvorio]]), or
 * the repository's own name and a dash when the vault has no map for it.
 */
export async function projectPrefix(vaultDir: string, repoDir: string | null): Promise<string> {
  if (repoDir === null) return '';
  const p = await findProject(vaultDir, repoDir);
  if (p !== null) return `[[${p.name}]] `;
  const shown = basename(repoDir);
  return `${shown.charAt(0).toUpperCase()}${shown.slice(1)} — `;
}

// ------------------------------------------------ incident / decision notes

export interface IncidentInput {
  /** The symptom, which names the note: "Projects/X/Incidents/<day> <symptom>.md". */
  readonly symptom: string;
  readonly impact?: string;
  readonly cause?: string;
  readonly fix?: string;
  readonly proof?: string;
  readonly prevention?: string;
  readonly severity?: string;
}

export interface DecisionInput {
  /** The decision AS A SENTENCE -- it is the note's name (the template's own rule). */
  readonly title: string;
  readonly context?: string;
  readonly options?: string;
  readonly decision?: string;
  readonly why?: string;
  readonly consequences?: string;
  readonly status?: string;
}

/**
 * A name Windows and Obsidian both accept: no \ / : * ? " < > | # ^ [ ],
 * no leading dot (a hidden note Obsidian does not index), no trailing dot,
 * never empty, never a Windows device name (CON, NUL, COM1...).
 */
export function safeNoteName(s: string, fallback = 'beleška'): string {
  let n = oneLine(s).replace(/[\\/:*?"<>|#^[\]]/g, '-').replace(/^[.\s-]+/, '').replace(/[.\s]+$/, '').slice(0, 120).trim();
  if (n === '' || /^-+$/.test(n)) n = fallback;
  if (/^(con|prn|aux|nul|com\d|lpt\d)$/i.test(n)) n = `${n}-`;
  return n;
}

/**
 * Put `value` on the template's `- <label>:` line under `## heading`, keeping
 * every other line of the section (the Incident template's "- znanje:", the
 * Odluka template's "- zamenjuje: · zamenjena sa:"). Extra lines are added
 * under them; a section without the label gets it.
 */
export function fillListLine(text: string, heading: string, label: RegExp, value: string, extra: readonly string[] = []): string {
  const lines = text.split('\n');
  const at = lines.findIndex((l) => l.trim() === `## ${heading}`);
  if (at < 0) return `${text.replace(/\n*$/, '\n')}\n## ${heading}\n\n${value}\n${extra.join('\n')}${extra.length > 0 ? '\n' : ''}`;
  let end = at + 1;
  while (end < lines.length && !/^##\s/.test(lines[end] ?? '')) end++;
  // An unknown value leaves the template's line as it is, rather than filled
  // with nothing.
  const hit = lines.slice(at + 1, end).findIndex((l) => label.test(l));
  if (value !== '' && hit >= 0) {
    const i = at + 1 + hit;
    lines[i] = `${(lines[i] ?? '').replace(/\s*$/, '')} ${value}`;
  } else if (value !== '') {
    lines.splice(end, 0, `- ${value}`);
    end++;
  }
  let last = end;
  while (last > at + 1 && (lines[last - 1] ?? '').trim() === '') last--;
  lines.splice(last, 0, ...extra);
  return lines.join('\n');
}

/** Put `body` under `## heading` in `text`, replacing the template's placeholder there. */
export function fillSection(text: string, heading: string, body: string | undefined): string {
  if (body === undefined || body.trim() === '') return text;
  const lines = text.split('\n');
  const at = lines.findIndex((l) => l.trim() === `## ${heading}`);
  if (at < 0) return `${text.replace(/\n*$/, '\n')}\n## ${heading}\n\n${body.trim()}\n`;
  let end = at + 1;
  while (end < lines.length && !/^##\s/.test(lines[end] ?? '')) end++;
  lines.splice(at + 1, end - at - 1, '', body.trim(), '');
  return lines.join('\n');
}

/** The vault's own template, with {{date}} / {{title}} / projekat filled; a built-in shape when missing. */
async function fromTemplate(vaultDir: string, name: 'Incident' | 'Odluka', day: string, title: string, project: string, fallback: string): Promise<string> {
  const path = join(vaultDir, 'Templates', `${name}.md`);
  const t = await readFile(path, 'utf8').catch((e: NodeJS.ErrnoException) => {
    // Missing is expected in a bare vault; anything else is said.
    if (e.code !== 'ENOENT') console.error(`journal: template ${path} unreadable, built-in shape used: ${String(e)}`);
    return fallback;
  });
  // Replacements are FUNCTIONS: a string replacement would expand `$&`, `$'`
  // or `$$` in a title the model wrote.
  return t
    .replace(/\r\n/g, '\n')
    .replace(/^﻿/, '')
    .replace(/\{\{date\}\}/g, () => day)
    .replace(/\{\{title\}\}/g, () => oneLine(title))
    .replace(/^projekat:\s*"\[\[\]\]"\s*$/m, () => `projekat: "[[${project}]]"`);
}

/**
 * Create a note ONLY if no note of that name exists: an existing note is the
 * owner's, and "(2)" is appended rather than anything overwritten. Returns
 * the note's name (for the [[link]]).
 */
async function createNote(dir: string, name: string, text: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  for (let i = 1; i <= 20; i++) {
    const n = i === 1 ? name : `${name} (${i})`;
    try {
      await writeFile(join(dir, `${n}.md`), text.endsWith('\n') ? text : `${text}\n`, { encoding: 'utf8', flag: 'wx' });
      return n;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
  }
  throw new Error(`${dir}: 20 notes named "${name}" already exist`);
}

const PROJECT_FALLBACK = '---\ntip: projekat\nstatus: aktivan\nrepo:\nkreirano: {{date}}\n---\n\n# {{title}}\n\nJedna rečenica: šta je projekat i zašto postoji.\n\n## Trenutno stanje\n\n## Gde šta živi\n\n| Šta | Gde |\n|---|---|\n| Odluke | `Decisions/` |\n| Incidenti | `Incidents/` |\n\n## Ključne beleške\n\n## Otvoreno\n';

/**
 * A project map for a repository no map claims yet: `Projects/<Name>/<Name>.md`
 * with `repo:` set to the repository, plus empty Decisions/ and Incidents/.
 *
 * Measured 2026-10-10: a colleague's vault starts with no maps, and Senka only
 * ever READ them -- so every incident and decision stayed a line in the day's
 * note, and no turn ever saw the project's notes. The vault's rule is that a
 * map without a correct `repo:` line is invisible; this writes exactly that
 * line, so the next turn (loadVaultProject) finds it.
 *
 * Never overwrites: a folder whose map belongs to ANOTHER repository gets
 * " (2)". A map that appeared meanwhile for THIS repository (a parallel turn
 * made it) is used as it is, so two turns never make two maps.
 */
export async function createProjectMap(vaultDir: string, repoDir: string, day: string): Promise<VaultProject> {
  const shown = basename(repoDir);
  const base = safeNoteName(`${shown.charAt(0).toUpperCase()}${shown.slice(1)}`, 'Projekat');
  const want = normPath(repoDir);
  const template = await readFile(join(vaultDir, 'Templates', 'Projekat.md'), 'utf8').catch((e: NodeJS.ErrnoException) => {
    if (e.code !== 'ENOENT') console.error(`journal: template Projekat unreadable, built-in shape used: ${String(e)}`);
    return PROJECT_FALLBACK;
  });
  const fill = (t: string, name: string): string =>
    t
      .replace(/\r\n/g, '\n')
      .replace(/^﻿/, '')
      .replace(/\{\{date\}\}/g, () => day)
      .replace(/\{\{title\}\}/g, () => name)
      .replace(/^repo:[ \t]*$/m, () => `repo: ${repoDir}`);
  for (let i = 1; i <= 20; i++) {
    const name = i === 1 ? base : `${base} (${i})`;
    let text = fill(template, name);
    // A template whose repo: line is missing or already filled would give a
    // map that does not name THIS repository -- invisible, the very failure
    // this exists for. The built-in shape always carries the line.
    if (normPath(frontmatterRepo(text) ?? '') !== want) {
      if (i === 1 && template !== PROJECT_FALLBACK) console.error(`journal: Templates/Projekat.md has no empty "repo:" line in its frontmatter; built-in shape used for ${name}`);
      text = fill(PROJECT_FALLBACK, name);
    }
    const dir = join(vaultDir, 'Projects', name);
    const map = join(dir, `${name}.md`);
    // The old flat layout (Projects/<Name>.md) claims the same Projects/<Name>/
    // folder for its notes: a second "<Name>" there would share Incidents/ with
    // another project and make [[<Name>]] ambiguous.
    const flat = await readFile(join(vaultDir, 'Projects', `${name}.md`), 'utf8').catch((e: NodeJS.ErrnoException) => {
      if (e.code === 'ENOENT') return null;
      throw e;
    });
    if (flat !== null) {
      const owner = frontmatterRepo(flat);
      if (owner === null) throw new Error(`${join(vaultDir, 'Projects', `${name}.md`)} exists but has no repo: line -- add "repo: ${repoDir}" to its frontmatter`);
      if (normPath(owner) !== want) continue;
      return { name, dir, byRepo: true };
    }
    await mkdir(dir, { recursive: true });
    try {
      await writeFile(map, text, { encoding: 'utf8', flag: 'wx' });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      // `wx` creates the file before it writes it: a parallel turn's map can
      // be read EMPTY for a moment, and an empty map would pass for another
      // repository's -- one more "(2)" for this one. Read until it has a
      // frontmatter, briefly; a map that never gets one is not ours.
      let existing = await readFile(map, 'utf8');
      for (let t = 0; t < 20 && !/^﻿?---\r?\n[\s\S]*?\r?\n---/.test(existing); t++) {
        await new Promise((r) => setTimeout(r, 25));
        existing = await readFile(map, 'utf8');
      }
      const theirs = frontmatterRepo(existing);
      // A map with NO repo: line is not another repository's -- it is a map
      // that is invisible (the vault's own rule). A "(2)" beside it would leave
      // it invisible and split the project in two; the owner is told instead.
      if (theirs === null) throw new Error(`${map} exists but has no repo: line -- add "repo: ${repoDir}" to its frontmatter`);
      if (normPath(theirs) !== want) continue;
    }
    await mkdir(join(dir, 'Decisions'), { recursive: true });
    await mkdir(join(dir, 'Incidents'), { recursive: true });
    return { name, dir, byRepo: true };
  }
  throw new Error(`${join(vaultDir, 'Projects')}: 20 folders named "${base}" already belong to other repositories`);
}

const INCIDENT_FALLBACK = '---\ntip: incident\nprojekat: "[[]]"\nstatus: otvoren\nozbiljnost: srednja\ndatum: {{date}}\n---\n\n# {{date}} {{title}}\n\n## Simptom\n\n## Uticaj\n\n## Uzrok\n\n## Popravka\n\n## Dokaz\n\n## Prevencija\n\n## Veze\n';
const DECISION_FALLBACK = '---\ntip: odluka\nprojekat: "[[]]"\nstatus: predložena\nimplementirano: false\ndatum: {{date}}\n---\n\n# {{title}}\n\n## Kontekst\n\n## Opcije\n\n## Odluka\n\n## Zašto\n\n## Posledice\n\n## Veze\n';

export async function writeIncident(vaultDir: string, project: VaultProject, day: string, inc: IncidentInput, commit: string): Promise<string> {
  const symptom = safeNoteName(inc.symptom, 'incident');
  let text = await fromTemplate(vaultDir, 'Incident', day, symptom, project.name, INCIDENT_FALLBACK);
  text = fillSection(text, 'Simptom', inc.symptom);
  text = fillSection(text, 'Uticaj', inc.impact);
  text = fillSection(text, 'Uzrok', inc.cause);
  text = fillSection(text, 'Popravka', inc.fix);
  text = fillSection(text, 'Dokaz', inc.proof);
  text = fillSection(text, 'Prevencija', inc.prevention);
  text = fillListLine(text, 'Veze', /^-\s*commit \/ PR:/, commit === '' ? '' : commit, ['- zapisala: Senka']);
  // Fixed and proven -> closed; otherwise it stays open, as the template starts it.
  if (inc.fix !== undefined && inc.proof !== undefined && inc.fix.trim() !== '' && inc.proof.trim() !== '') text = text.replace(/^status:\s*otvoren\s*$/m, () => 'status: zatvoren');
  const sev = inc.severity;
  if (sev !== undefined && /^(niska|srednja|visoka|kritična)$/.test(sev)) text = text.replace(/^ozbiljnost:.*$/m, () => `ozbiljnost: ${sev}`);
  return createNote(join(project.dir, 'Incidents'), `${day} ${symptom}`, text);
}

export async function writeDecision(vaultDir: string, project: VaultProject, day: string, dec: DecisionInput, commit: string): Promise<string> {
  const title = safeNoteName(dec.title, 'odluka');
  let text = await fromTemplate(vaultDir, 'Odluka', day, title, project.name, DECISION_FALLBACK);
  // The template's own hint ("Naslov je sama odluka...") is dropped once filled.
  text = text.replace(/^<!-- Naslov je sama odluka[^\n]*-->\n\n?/m, '');
  text = fillSection(text, 'Kontekst', dec.context);
  text = fillSection(text, 'Opcije', dec.options);
  text = fillSection(text, 'Odluka', dec.decision);
  text = fillSection(text, 'Zašto', dec.why);
  text = fillSection(text, 'Posledice', dec.consequences);
  text = fillListLine(text, 'Veze', /^-\s*kod \/ PR \/ commit:/, commit === '' ? '' : commit, ['- zapisala: Senka']);
  const st = dec.status;
  if (st !== undefined && /^(predložena|prihvaćena|zamenjena)$/.test(st)) text = text.replace(/^status:.*$/m, () => `status: ${st}`);
  return createNote(join(project.dir, 'Decisions'), title, text);
}

const marker = (sessionId: string): string => `%% senka:${sessionId} %%`;
const turnMark = (turnId: string): string => `%% t:${turnId} %%`;

/** One line, no markdown line breaks: a point that spans lines would break the list. */
function oneLine(s: string): string {
  return s.replace(/\s*\r?\n\s*/g, ' ').trim();
}

export function formatHead(prefix: string, title: string, branch: string | null, sha: string | null, sessionId: string): string {
  const where = [branch, sha].filter((x): x is string => x !== null && x !== '').map((x) => `\`${x}\``).join(' ');
  return `- **${prefix}${oneLine(title)}**${where !== '' ? ` (${where})` : ''} ${marker(sessionId)}`;
}

export function formatPoints(points: readonly string[], measured: string | null): string[] {
  const out = points.map(oneLine).filter((p) => p !== '').map((p) => `  - ${p}`);
  if (measured !== null && measured !== '') out.push(`  - ${oneLine(measured)}`);
  return out;
}

/**
 * Where new lines go in `text` (LF), as a pure function so the rules are testable:
 *   - an entry of this session exists -> after its last sub-point; a title
 *     different from the entry's own is added as a point, never dropped;
 *   - otherwise -> at the end of the `## Urađeno` section (before the next
 *     `## ` heading), creating the section when the day has none.
 */
export function insertEntry(
  text: string,
  sessionId: string,
  head: string,
  points: readonly string[],
  day: string,
  title?: string,
  /** The vault's Templates/Daily.md, used when the day's note does not exist yet. */
  dailyTemplate?: string,
): string {
  const fresh = dailyTemplate !== undefined && dailyTemplate.trim() !== '' ? dailyTemplate.replace(/\r\n/g, '\n').replace(/^﻿/, '') : `# ${day}\n\n## Urađeno\n`;
  const lines = text === '' ? fresh.split('\n') : text.split('\n');
  // A trailing newline leaves one empty last element; it is put back at the end.
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();

  const tag = marker(sessionId);
  const at = lines.findIndex((l) => l.includes(tag));
  if (at >= 0) {
    let end = at + 1;
    while (end < lines.length && /^\s{2,}\S/.test(lines[end] ?? '')) end++;
    const t = title === undefined ? '' : oneLine(title);
    const extra = t !== '' && !(lines[at] ?? '').includes(`${t}**`) ? [`  - **${t}**`] : [];
    lines.splice(end, 0, ...extra, ...points);
    return `${lines.join('\n')}\n`;
  }

  let section = lines.findIndex((l) => /^##\s+Urađeno\s*$/.test(l));
  if (section < 0) {
    lines.push('', '## Urađeno', '');
    section = lines.length - 2;
  }
  let end = section + 1;
  while (end < lines.length && !/^#{1,2}\s/.test(lines[end] ?? '')) end++;
  // Back over trailing blank lines so the entry sits with the others.
  let insert = end;
  while (insert > section + 1 && (lines[insert - 1] ?? '').trim() === '') insert--;
  // One blank line before every entry, as the hand-written days have them, and
  // one after when a heading follows.
  const block = ['', head, ...points];
  if (insert < lines.length && (lines[insert] ?? '').trim() !== '') block.push('');
  lines.splice(insert, 0, ...block);
  return `${lines.join('\n')}\n`;
}

/**
 * Append this turn's entry (or points) to its day's note. Returns the file
 * written. Throws when the entry did not land -- a lost log line is said.
 */
export async function writeJournal(entry: JournalEntry, ctx: JournalContext): Promise<string> {
  const day = localDay(ctx.now ?? new Date());
  const dir = join(ctx.vaultDir, 'Daily');
  await mkdir(dir, { recursive: true });
  const file = join(dir, `${day}.md`);
  const failed: string[] = [];
  const unreadable: string[] = [];
  let project = await findProject(ctx.vaultDir, ctx.repoDir, (p, e) => unreadable.push(`${p}: ${e.message}`));
  // A repository with no map gets one, so its incidents and decisions become
  // notes and later turns see them. A map that cannot be made costs only the
  // notes (they stay inline, below) and is said at the end, never the entry.
  if (project === null && ctx.createProject === true && ctx.repoDir !== null) {
    if (unreadable.length > 0) {
      // "No map found" is not "no map" when one could not be READ (OneDrive or
      // antivirus holding it): a new map then would be a duplicate whose notes
      // are orphaned the moment the real one is readable again.
      failed.push(`project map not created -- unreadable: ${unreadable.join(', ')}`);
    } else {
      try {
        project = await createProjectMap(ctx.vaultDir, ctx.repoDir, day);
      } catch (e) {
        failed.push(`project map: ${String(e)}`);
      }
    }
  }
  const prefix = project !== null ? `[[${project.name}]] ` : await projectPrefix(ctx.vaultDir, ctx.repoDir);
  const head = formatHead(prefix, entry.title, ctx.branch, ctx.sha, ctx.sessionId);

  // The vault's rule: "the Daily note is never the ONLY place something is
  // recorded". An incident or a decision becomes its own note in the project,
  // and the day's entry LINKS to it. Without a project map to hold it, the
  // day keeps a one-line summary instead -- nothing is dropped.
  const commit = [ctx.branch, ctx.sha].filter((x): x is string => x !== null && x !== '').map((x) => `\`${x}\``).join(' ');
  // Each note on its own: a note that cannot be made costs its LINK, never
  // the day's entry -- the day keeps the words inline and says why. Notes
  // that were made are named in any later error, so none is left unexplained.
  const links: string[] = [];
  const made: string[] = [];
  const inc = entry.incident;
  if (inc !== undefined && inc.symptom.trim() !== '') {
    const inline = `Incident: ${inc.symptom}${inc.cause !== undefined ? ` — uzrok: ${inc.cause}` : ''}`;
    if (project === null) links.push(inline);
    else {
      try {
        const name = await writeIncident(ctx.vaultDir, project, day, inc, commit);
        made.push(join(project.dir, 'Incidents', `${name}.md`));
        links.push(`Incident: [[${name}]]`);
      } catch (e) {
        failed.push(`incident note: ${String(e)}`);
        links.push(`${inline} (beleška nije napravljena: ${String(e)})`);
      }
    }
  }
  const dec = entry.decision;
  if (dec !== undefined && dec.title.trim() !== '') {
    const inline = `Odluka: ${dec.title}`;
    if (project === null) links.push(inline);
    else {
      try {
        const name = await writeDecision(ctx.vaultDir, project, day, dec, commit);
        made.push(join(project.dir, 'Decisions', `${name}.md`));
        links.push(`Odluka: [[${name}]]`);
      } catch (e) {
        failed.push(`decision note: ${String(e)}`);
        links.push(`${inline} (beleška nije napravljena: ${String(e)})`);
      }
    }
  }
  // What the map update will NOT do as asked ("already open since …"), read
  // ahead so the day's entry can say it -- the map itself is written after the
  // day. A map that cannot be read here is reported by that later write.
  const mapNotes: string[] = [];
  if (entry.project !== undefined && project !== null && project.byRepo === true) {
    const upd0 = entry.project;
    await projectMapFile(project)
      .then((f) => readFile(f, 'utf8'))
      .then((t) => mapNotes.push(...applyProjectUpdate(t.replace(/^﻿/, '').replace(/\r\n/g, '\n'), upd0, day).notes.map((n) => `Mapa: ${n}`)))
      .catch(() => undefined);
  }
  const points = formatPoints([...entry.points, ...links, ...mapNotes], ctx.measured);
  const template = await readFile(join(ctx.vaultDir, 'Templates', 'Daily.md'), 'utf8').catch(() => undefined);
  // The turn mark rides on the LAST point: the read-back looks for it, so an
  // entry identical to an earlier turn's cannot pass for this one.
  const marked = points.length > 0 ? [...points.slice(0, -1), `${points[points.length - 1]} ${turnMark(ctx.turnId)}`] : [`  - ${turnMark(ctx.turnId)}`];
  const r = await updateOwnerFile(
    file,
    (text) => ({ text: insertEntry(text, ctx.sessionId, head, marked, day, entry.title, template), value: true }),
    (text) => text.includes(turnMark(ctx.turnId)),
  );
  if ('error' in r) {
    throw new Error(`${r.error}${made.length > 0 ? ` -- notes already created, not linked from the day: ${made.join(', ')}` : ''}`);
  }
  // The project's map, after the day: the day is the record, the map is its
  // summary. The map is the one the repository resolves to -- never a file the
  // model names.
  const upd = entry.project;
  if (upd !== undefined && (upd.state !== undefined || (upd.open?.length ?? 0) > 0 || (upd.resolved?.length ?? 0) > 0)) {
    if (project === null) {
      failed.push(
        unreadable.length > 0
          ? `project map not updated: a map could not be read (${unreadable.join(', ')})`
          : 'project map not updated: this repository has no project map',
      );
    } else if (project.byRepo !== true) {
      failed.push(`project map not updated: [[${project.name}]] is matched to this repository only by its folder name -- add "repo: ${ctx.repoDir ?? ''}" to its frontmatter`);
    } else {
      try {
        const mapFile = await projectMapFile(project);
        let problems: string[] = [];
        // What this update adds, so the read-back can find it (a save from
        // Obsidian right after our write would otherwise erase it unseen).
        const marks = [
          ...(upd.state !== undefined && oneLine(upd.state) !== '' ? [`- ${day}: ${oneLine(upd.state)}`] : []),
          ...(upd.open ?? []).map((o) => oneLine(o)).filter((o) => o !== ''),
        ];
        const m = await updateOwnerFile(
          mapFile,
          (text) => {
            if (text.trim() === '') return { error: `${mapFile} is missing or empty` };
            const out = applyProjectUpdate(text, upd, day);
            problems = out.problems;
            return { text: out.text, value: true };
          },
          // Folded, as the duplicate check compares: an open item already there
          // in other case or without diacritics is found, not reported lost.
          (text) => marks.every((mk) => foldText(text).includes(foldText(mk))),
        );
        if ('error' in m) failed.push(`project map not updated: ${m.error}`);
        else failed.push(...problems.map((p) => `project map: ${p}`));
      } catch (e) {
        failed.push(`project map not updated: ${String(e)}`);
      }
    }
  }
  // The day's entry landed (with the words inline); a note that could not be
  // made is still said.
  if (failed.length > 0) throw new Error(`the day's entry was written, but ${failed.join('; ')}`);
  return file;
}
