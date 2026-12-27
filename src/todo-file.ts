/**
 * The owner's global TODO list (~/.claude/TODO.md), written by the DAEMON.
 *
 * Same hole as the journal: the rule to record deferred problems reached every
 * Senka turn, and the write fence refused the file. Here the model supplies the
 * fields and the daemon writes them in the file's own shape (measured
 * 2026-09-25):
 *
 *   ## Otvoreno
 *
 *   ### -156. <Repo>: <title> (YYYY-MM-DD)
 *   - **REPO:** ...
 *   - **GDE:** ...
 *   - **ŠTA:** ...
 *   - **ZAŠTO SE ODLAŽE:** ...
 *   - **SLEDEĆI KORAK:** ...
 *   - **DOKAZ:** ...
 *   - **status:** OTVORENO
 *
 * Numbers descend and the newest entry sits at the TOP of "Otvoreno". The next
 * number is computed from the whole file at write time, inside the guarded
 * update (owner-file.ts) -- on 2026-09-25 two sessions each picked -153/-154
 * and later -155, because each counted in its head. The real file already
 * holds ten numbers used twice, so closing by number alone is refused when the
 * number is ambiguous.
 *
 * Closing follows the file's own rule ("Zatvorene stavke se ne brišu --
 * prebace se u sekciju Zatvoreno sa datumom i jednom linijom šta je bilo
 * rešenje"): the block MOVES to the top of "## Zatvoreno", its heading and
 * status are marked, and the resolution is added. Nothing else is touched.
 */

import { readFile } from 'node:fs/promises';
import { localDay } from './journal.ts';
import { updateOwnerFile } from './owner-file.ts';
import { fold } from './knowledge.ts';

export interface TodoFields {
  readonly title: string;
  readonly repo: string;
  readonly where: string;
  readonly what: string;
  readonly why: string;
  readonly next: string;
  readonly proof: string;
}

/** Every field is required by the file's own rules; a missing one is refused, not guessed. */
export function missingFields(f: Partial<Record<keyof TodoFields, unknown>>): string[] {
  const names: (keyof TodoFields)[] = ['title', 'repo', 'where', 'what', 'why', 'next', 'proof'];
  return names.filter((n) => typeof f[n] !== 'string' || (f[n] as string).trim() === '');
}

const HEADING = /^### -(\d+)\./;

/** The number the next entry gets: one past the largest anywhere in the file. */
export function nextNumber(text: string): number {
  let max = 0;
  for (const line of text.split('\n')) {
    const m = HEADING.exec(line);
    if (m !== null) max = Math.max(max, Number(m[1]));
  }
  return max + 1;
}

const one = (s: string): string => s.replace(/\s*\r?\n\s*/g, ' ').trim();

export function formatTodo(n: number, f: TodoFields, day: string): string[] {
  return [
    `### -${n}. ${one(f.title)} (${day})`,
    `- **REPO:** ${one(f.repo)}`,
    `- **GDE:** ${one(f.where)}`,
    `- **ŠTA:** ${one(f.what)}`,
    `- **ZAŠTO SE ODLAŽE:** ${one(f.why)}`,
    `- **SLEDEĆI KORAK:** ${one(f.next)}`,
    `- **DOKAZ:** ${one(f.proof)}`,
    '- **status:** OTVORENO',
  ];
}

/** Insert a new entry at the top of "## Otvoreno". Pure; LF text. */
export function insertTodo(text: string, block: readonly string[]): string {
  const lines = text.split('\n');
  let at = lines.findIndex((l) => /^##\s+Otvoreno\s*$/.test(l));
  if (at < 0) {
    // A file without the section gets one at the end rather than a guess at
    // where the owner would have wanted it.
    if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
    lines.push('', '## Otvoreno', '');
    at = lines.length - 2;
  }
  // Skip the blank line(s) after the heading; the new block goes first.
  let insert = at + 1;
  while (insert < lines.length && (lines[insert] ?? '').trim() === '') insert++;
  lines.splice(insert, 0, ...block, '');
  const out = lines.join('\n');
  return out.endsWith('\n') ? out : `${out}\n`;
}

/**
 * The block of the entry starting at `start`: up to the next `##`/`###`
 * heading or `---` separator -- ignoring either inside a ``` code fence, where
 * they are the entry's own text.
 */
function blockEnd(lines: readonly string[], start: number): number {
  let fenced = false;
  let end = start + 1;
  for (; end < lines.length; end++) {
    const l = lines[end] ?? '';
    if (/^\s*```/.test(l)) fenced = !fenced;
    if (fenced) continue;
    if (/^#{2,3}\s/.test(l) || /^---\s*$/.test(l)) break;
  }
  // Trailing blank lines stay where they are: they are the gap between entries.
  while (end > start + 1 && (lines[end - 1] ?? '').trim() === '') end--;
  return end;
}

/** Move entry -N to the top of "## Zatvoreno", marked closed with the resolution. Pure; LF text. */
export function closeTodoText(
  text: string,
  n: number,
  resolution: string,
  day: string,
  titleHint?: string,
): { text: string; title: string } | { error: string } {
  const lines = text.split('\n');
  const closedAt = lines.findIndex((l) => /^##\s+Zatvoreno\s*$/.test(l));
  const open = lines
    .map((l, i) => ({ l, i }))
    .filter(({ l, i }) => l.startsWith(`### -${n}.`) && (closedAt < 0 || i < closedAt) && !l.includes('ZATVORENO'));
  const hint = titleHint?.trim().toLowerCase() ?? '';
  const chosen = hint === '' ? open : open.filter(({ l }) => l.toLowerCase().includes(hint));
  if (chosen.length === 0) {
    const anywhere = lines.some((l) => l.startsWith(`### -${n}.`));
    return { error: anywhere ? `no OPEN entry -${n}${hint !== '' ? ` matching "${titleHint}"` : ''} (it may already be closed)` : `no entry -${n} in the TODO list` };
  }
  if (chosen.length > 1) {
    return {
      error: `-${n} is used by ${chosen.length} open entries -- pass part of the title to pick one: ${chosen.map(({ l }) => `"${l.replace(/^### -\d+\.\s*/, '')}"`).join('; ')}`,
    };
  }

  const start = chosen[0]!.i;
  const end = blockEnd(lines, start);
  const block = lines.slice(start, end);
  const title = (block[0] ?? '').replace(/^### -\d+\.\s*/, '');
  block[0] = `${block[0]} — ZATVORENO ${day}`;
  const status = block.findIndex((l) => /^- \*\*status:\*\*/.test(l));
  const statusLine = `- **status:** ZATVORENO ${day}`;
  if (status >= 0) block[status] = statusLine;
  else block.push(statusLine);
  block.push(`- **rešenje:** ${one(resolution)}`);

  // Remove the block and ONE of the blank lines around it, so the entries it
  // sat between keep a single gap.
  let removeEnd = end;
  if ((lines[removeEnd] ?? null) === '' && (start === 0 || (lines[start - 1] ?? '') === '')) removeEnd++;
  lines.splice(start, removeEnd - start);

  let target = lines.findIndex((l) => /^##\s+Zatvoreno\s*$/.test(l));
  if (target < 0) {
    if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
    lines.push('', '## Zatvoreno', '');
    target = lines.length - 2;
  }
  let insert = target + 1;
  while (insert < lines.length && (lines[insert] ?? '').trim() === '') insert++;
  lines.splice(insert, 0, ...block, '');
  const out = lines.join('\n');
  return { text: out.endsWith('\n') ? out : `${out}\n`, title };
}

/** An OPEN entry with this exact title, if the list already has one. */
export function openWithTitle(text: string, title: string): number | null {
  const lines = text.split('\n');
  const closedAt = lines.findIndex((l) => /^##\s+Zatvoreno\s*$/.test(l));
  const want = one(title);
  for (let i = 0; i < lines.length && (closedAt < 0 || i < closedAt); i++) {
    const m = /^### -(\d+)\. (.*) \(\d{4}-\d{2}-\d{2}\)$/.exec(lines[i] ?? '');
    if (m !== null && m[2] === want) return Number(m[1]);
  }
  return null;
}

// ------------------------------------------------------------ reading the list

/** One `### -N.` entry of the list, as the file holds it. */
export interface TodoBlock {
  readonly number: number;
  /** The heading after "-N. ", date and ZATVORENO mark included. */
  readonly heading: string;
  /** Line index of the heading, and one past the block's last line. */
  readonly start: number;
  readonly end: number;
  readonly section: 'open' | 'closed' | 'other';
  /** Closed: by its section, by "ZATVORENO" in the heading, or by its status line. */
  readonly closed: boolean;
  /** The day it was closed, when the block says one. */
  readonly closedOn: string | null;
  readonly repo: string;
  readonly where: string;
  readonly next: string;
  /** The "Sidro brojača" line that keeps the numbering: never an entry. */
  readonly anchor: boolean;
}

function field(lines: readonly string[], label: string): string {
  // The colon may be missing and a dash may follow the label: older entries read REPO, a dash, then the name (TODO -858).
  const re = new RegExp(`^- \\*\\*${label}[^*]*\\*\\*\\s*(?:[—–-]\\s+)?(.*)$`);
  for (const l of lines) {
    const m = re.exec(l);
    if (m !== null) return (m[1] ?? '').trim();
  }
  return '';
}

/** Every `### -N.` block, in file order. Pure; LF text. */
export function parseTodo(text: string): TodoBlock[] {
  const lines = text.split('\n');
  const openAt = lines.findIndex((l) => /^##\s+Otvoreno\s*$/.test(l));
  const closedAt = lines.findIndex((l) => /^##\s+Zatvoreno\s*$/.test(l));
  const out: TodoBlock[] = [];
  let fenced = false;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i] ?? '';
    if (/^\s*```/.test(l)) fenced = !fenced;
    if (fenced) continue;
    const m = HEADING.exec(l);
    if (m === null) continue;
    const end = blockEnd(lines, i);
    const body = lines.slice(i, end);
    const heading = l.replace(/^### -\d+\.\s*/, '');
    const section = closedAt >= 0 && i > closedAt ? 'closed' : openAt >= 0 && i > openAt ? 'open' : 'other';
    const status = field(body, 'status');
    const closedMark = /ZATVORENO\s+(\d{4}-\d{2}-\d{2})/.exec(body.join('\n'));
    out.push({
      number: Number(m[1]),
      heading,
      start: i,
      end,
      section,
      closed: section === 'closed' || /ZATVORENO/.test(heading) || /^ZATVORENO/.test(status),
      closedOn: closedMark?.[1] ?? null,
      repo: field(body, 'REPO'),
      where: field(body, 'GDE'),
      next: field(body, 'SLEDEĆI KORAK'),
      anchor: /Sidro brojača/i.test(heading),
    });
  }
  return out;
}

const repoName = (b: TodoBlock): string => (b.repo.split(/[\s(,]/)[0] ?? '').trim() || '(no repo given)';

/** Every open entry, and those of one repository (a name or a path; '' = all). */
function openOf(text: string, repoGiven: string): { open: TodoBlock[]; matches: TodoBlock[] } {
  const open = parseTodo(text).filter((b) => !b.closed && !b.anchor);
  const key = (repo: string) => repo.trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  const repo = key(repoGiven);
  const repoBase = repo.split('/').at(-1);
  const matches = repo === '' ? open : open.filter((b) =>
    b.repo.split(/\s+(?:[+/]|i)\s+/).some((part) => {
      // A recorded name ends at its first addition -- a comma, a dash, a middle dot, a bracket -- and may stand in backticks (TODO -858).
      const recorded = key(part.replace(/[`"']/g, '').replace(/\s*[,(;].*$|\s+[—–·-]\s.*$/, '').replace(/\.$/, ''));
      return recorded === repo || recorded.split('/').at(-1) === repoBase;
    }),
  );
  return { open, matches };
}

// ---------------------------------------------------------------- TODO max

export const TODO_MAX = 'System > TODO max';
/** Send-backs in a row that may bring no new row before the run is let go. */
export const TODO_MAX_IDLE = 2;

export interface TodoMaxLeft {
  /** Open entries of the repository with no row in docs/todo-max.md, newest first. */
  readonly left: readonly number[];
  readonly rows: number;
  /** The playbook's fuse: the last three rows are NIJE USPELO. */
  readonly fuse: boolean;
}

/** What a TODO max run still owes, measured from its two files -- never from what the worker says. */
export function todoMaxLeft(todo: string, journal: string, repo: string): TodoMaxLeft {
  const rows = [...journal.matchAll(/^\|\s*-(\d+)\b[^|]*\|([^|]*)\|/gm)].map((m) => ({ n: Number(m[1]), outcome: m[2] ?? '' }));
  const seen = new Set(rows.map((r) => r.n));
  const last = rows.slice(-3);
  return {
    left: openOf(todo, repo).matches.map((b) => b.number).filter((n) => !seen.has(n)),
    rows: rows.length,
    fuse: last.length === 3 && last.every((r) => /NIJE USPELO/.test(r.outcome)),
  };
}

/**
 * The finish gate of a TODO max run (agent-loop.ts `ctx.finishGate`): the run is sent back while
 * entries have no row. Measured 2026-12-26 (session 13203d22): 181 entries listed, one done, the
 * step marked blocked on a queued merge, and `done` was accepted. Bounded by progress: after
 * TODO_MAX_IDLE send-backs with no new row the run is let go, said as unfinished.
 */
export function todoMaxGate(read: () => Promise<TodoMaxLeft>): () => Promise<{ sendBack: boolean; text: string } | null> {
  let lastRows = -1;
  let idle = 0;
  return async () => {
    const s = await read();
    if (s.left.length === 0 || s.fuse) return null;
    idle = s.rows > lastRows ? 0 : idle + 1;
    lastRows = s.rows;
    const n = `${s.left.length} open entr${s.left.length === 1 ? 'y' : 'ies'} of this repository`;
    if (idle >= TODO_MAX_IDLE) return { sendBack: false, text: `TODO max ended with ${n} not handled: ${TODO_MAX_IDLE} send-backs brought no new row in docs/todo-max.md` };
    return {
      sendBack: true,
      text:
        `NOT DONE. TODO max: ${n} ${s.left.length === 1 ? 'has' : 'have'} no row in docs/todo-max.md yet (next: ${s.left.slice(0, 5).map((x) => `-${x}`).join(', ')}). ` +
        'The run ends only when every open entry has its row, the owner stops it, or the fuse blows. ' +
        'A merge still in the queue is no reason to stop or to wait: it lands on its own, and you check it when the next entry starts. ' +
        'Take the next entry NOW. One you cannot work gets its PRESKOČENO row with the reason, and that counts.',
    };
  };
}

/**
 * The open entries, grouped by repository -- the `todo` tool's "list".
 *
 * "Pogledaj to-do" used to depend on the model reading a 6000-line file and
 * telling open from closed by itself (measured 2026-10-10: the owner's list
 * has open entries closed by hand in place, and old `## ` sections between).
 */
export function listOpen(text: string, options: { repo?: string; limit?: number | undefined; offset?: number | undefined } = {}): string {
  const { open, matches } = openOf(text, options.repo ?? '');
  if (open.length === 0) return 'The TODO list has no open entries.';
  const repo = options.repo?.trim() ?? '';
  const limit = typeof options.limit === 'number' && Number.isSafeInteger(options.limit) && options.limit > 0 ? Math.min(options.limit, 50) : 20;
  const offset = typeof options.offset === 'number' && Number.isSafeInteger(options.offset) && options.offset >= 0 ? options.offset : 0;
  const byRepo = new Map<string, { label: string; entries: string[] }>();
  const clip = (value: string, max: number) => value.length > max ? value.slice(0, max - 1) + '…' : value;
  let count = 0;
  let bytes = 0;
  for (const b of matches.slice(offset, offset + limit)) {
    const label = clip(repoName(b), 100);
    const name = label.toLowerCase();
    const entry = `- -${b.number}. ${clip(b.heading, 180)}${b.next !== '' ? `\n  next: ${clip(b.next, 240)}` : ''}`;
    const size = Buffer.byteLength(entry + label) + 20;
    if (bytes + size > 12_000) break;
    bytes += size;
    count++;
    const group = byRepo.get(name) ?? { label, entries: [] };
    group.entries.push(entry);
    byRepo.set(name, group);
  }
  const parts: string[] = [`${matches.length} open entr${matches.length === 1 ? 'y' : 'ies'}:`];
  if (repo !== '') parts.push(`Repository filter: ${clip(options.repo ?? '', 100)} (${open.length} open across all repositories)`);
  for (const { label, entries } of [...byRepo.values()].sort((a, b) => b.entries.length - a.entries.length)) {
    parts.push('', `## ${label} (${entries.length})`, ...entries);
  }
  if (offset + count < matches.length) parts.push('', `Showing ${count} of ${matches.length}. Next offset: ${offset + count}.`);
  else if (count === 0) parts.push('No entries on this page.');
  return parts.join('\n');
}

// ---------------------------------------------------------- similar entries

const STOP = new Set(['the', 'and', 'kad', 'kada', 'koji', 'koja', 'koje', 'nije', 'samo', 'posle', 'pre', 'bez', 'sve', 'ali', 'jer', 'with', 'from', 'that', 'this']);

function words(s: string): Set<string> {
  return new Set(
    // "<Repo>: <problem>" -- the repository prefix is shared by every entry
    // of that repo, so it says nothing about the problem itself.
    fold(s.replace(/^[^:]{1,40}:\s*/, '').replace(/\(\d{4}-\d{2}-\d{2}\)/g, ' ').replace(/ZATVORENO.*$/, ''))
      .split(/[^a-z0-9]+/)
      // Numbers of any length count: "paralelno 1" and "paralelno 2" are two
      // problems, and the number is all that tells them apart.
      .filter((w) => (w.length > 2 || /^\d+$/.test(w)) && !STOP.has(w)),
  );
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let both = 0;
  for (const w of a) if (b.has(w)) both++;
  return both / (a.size + b.size - both);
}

/** Files named in a `where` field: "src/x.ts:42, y.sql" -> x.ts, y.sql. */
function files(where: string): Set<string> {
  const out = new Set<string>();
  for (const m of where.matchAll(/([\w.-]+\.[a-z]{1,5})(?::\d+)?/gi)) out.add((m[1] ?? '').toLowerCase());
  return out;
}

export const SIMILAR_TITLE = 0.6;

/**
 * Open entries that look like the one being added.
 *
 * Measured 2026-10-10: duplicates were caught only by an IDENTICAL title, so
 * the same problem worded twice became two entries. `similar` (folded title
 * words overlap >= SIMILAR_TITLE, diacritics ignored) refuses the add;
 * `related` (an open entry about the same file) is only reported -- the owner's
 * list has dozens of open entries on daemon.ts, and a guard that every add has
 * to override is noise (Fable, gate 2026-10-10).
 */
export function findSimilar(text: string, title: string, where: string): { similar: TodoBlock[]; related: TodoBlock[] } {
  const want = words(title);
  const mine = files(where);
  const similar: TodoBlock[] = [];
  const related: TodoBlock[] = [];
  for (const b of parseTodo(text)) {
    if (b.closed || b.anchor) continue;
    if (jaccard(want, words(b.heading)) >= SIMILAR_TITLE) similar.push(b);
    else if (mine.size > 0 && [...files(b.where)].some((f) => mine.has(f))) related.push(b);
  }
  return { similar, related };
}

export async function addTodo(
  file: string,
  f: TodoFields,
  now: Date = new Date(),
  force = false,
): Promise<{ number: number; existing?: true; related?: readonly string[] } | { error: string }> {
  const missing = missingFields(f);
  if (missing.length > 0) return { error: `missing fields: ${missing.join(', ')}` };
  let existing = false;
  let related: string[] = [];
  const r = await updateOwnerFile(
    file,
    (text) => {
      // The same problem added twice -- a provider that failed mid-turn and
      // the one that redid the task -- stays ONE entry.
      const already = openWithTitle(text, f.title);
      if (already !== null) {
        existing = true;
        return { text, value: already };
      }
      existing = false;
      const near = findSimilar(text, f.title, f.where);
      if (!force && near.similar.length > 0) {
        return {
          error:
            `looks like an open entry already: ${near.similar.map((b) => `-${b.number} "${b.heading}"`).join('; ')}. ` +
            'If it is the same problem, leave that entry; if it is a different one, call again with force: true.',
        };
      }
      // Forced past a look-alike: it is still named, beside the same-file ones.
      related = [...near.similar, ...near.related].map((b) => `-${b.number} ${b.heading}`);
      const n = nextNumber(text);
      return { text: insertTodo(text, formatTodo(n, f, localDay(now))), value: n };
    },
    // Landed: our heading is there, exactly once.
    (text, n) => text.split('\n').filter((l) => l.startsWith(`### -${n}. ${one(f.title)} (`)).length === 1,
  );
  if ('error' in r) return r;
  if (existing) return { number: r.value, existing: true };
  return related.length > 0 ? { number: r.value, related } : { number: r.value };
}

// ---------------------------------------------------------------- archive

const ARCHIVE_HEAD = '# TODO — arhiva zatvorenih stavki\n\nPremešteno iz `~/.claude/TODO.md`, redosled kao u originalu. Samo za čitanje.\n';

/** Closed entries (in "## Zatvoreno") closed before `cutoff` (YYYY-MM-DD). Entries with no date stay. */
export function archivable(text: string, cutoff: string): TodoBlock[] {
  return parseTodo(text).filter((b) => b.section === 'closed' && !b.anchor && b.closedOn !== null && b.closedOn < cutoff);
}

/**
 * A block, by its WHOLE text. Everything here is keyed on that, never on the
 * heading alone: two closed entries can share a heading line (a hand copy, a
 * heading quoted in another entry's code fence), and a heading-keyed archive
 * skipped the second body and then removed both -- found by the
 * silent-failure-hunter, 2026-10-10.
 */
const blockText = (lines: readonly string[], b: TodoBlock): string => lines.slice(b.start, b.end).join('\n');

/** The archive holds this exact block (as whole lines). */
function holds(archive: string, text: string): boolean {
  return `\n${archive}\n`.includes(`\n${text}\n`);
}

/** Append blocks to the archive text, each once (by its whole text). Pure; LF text. */
export function appendToArchive(archive: string, blocks: readonly string[]): string {
  let out = archive.trim() === '' ? ARCHIVE_HEAD : archive.replace(/\n*$/, '\n');
  for (const b of blocks) {
    if (b === '' || holds(out, b)) continue;
    out += `\n${b}\n`;
  }
  return out;
}

/**
 * Remove the closed entries whose WHOLE text is in `texts`, and keep the
 * numbering: the anchor ("### -N. Sidro brojača") is raised to the largest
 * number the list ever used, or added when the list has none. Pure; LF text.
 *
 * nextNumber() takes the largest number IN THE FILE, so moving the newest
 * closed entries out would hand their numbers out again -- the owner's file
 * keeps an anchor for exactly this ("ne briši; nije stavka").
 */
export function removeArchived(text: string, texts: ReadonlySet<string>, day: string): { text: string; removed: string[] } {
  const max = nextNumber(text) - 1;
  const lines = text.split('\n');
  const drop = parseTodo(text)
    .filter((b) => b.section === 'closed' && !b.anchor && texts.has(blockText(lines, b)))
    .sort((a, b) => b.start - a.start);
  const removed = drop.map((b) => blockText(lines, b));
  for (const b of drop) {
    // The block and the one blank line after it, so neighbours keep one gap.
    const extra = (lines[b.end] ?? null) === '' ? 1 : 0;
    lines.splice(b.start, b.end - b.start + extra);
  }
  let out = lines.join('\n');
  const anchorLine = `### -${max}. Sidro brojača — najveći broj do ${day} (ne briši; nije stavka)`;
  const anchor = parseTodo(out).find((b) => b.anchor);
  if (anchor !== undefined) {
    if (anchor.number < max) {
      const ls = out.split('\n');
      ls[anchor.start] = anchorLine;
      out = ls.join('\n');
    }
  } else if (max > 0 && nextNumber(out) - 1 < max) {
    out = `${out.replace(/\n*$/, '\n')}\n${anchorLine}\n`;
  }
  return { text: out.endsWith('\n') ? out : `${out}\n`, removed };
}

const lf = (s: string): string => s.replace(/^﻿/, '').replace(/\r\n/g, '\n');

/**
 * A file as strict UTF-8 -- the decoder updateOwnerFile uses. readFile(…, 'utf8')
 * turns bad bytes into U+FFFD silently, and those mangled bodies would reach
 * the archive before the list write refused the file.
 */
async function readStrict(file: string): Promise<string> {
  return lf(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await readFile(file)));
}

/**
 * Move closed entries older than `keepDays` from the list to the archive file
 * (~/.claude/TODO-arhiva.md), as the owner's rule says once "Zatvoreno" grows.
 *
 * Two files, and an entry must never be in neither: the archive is written and
 * read back FIRST, and the list then loses only entries whose WHOLE current
 * text the archive provably holds -- an entry edited meanwhile stays. A
 * failure between the two leaves an entry in both: a duplicate, never a loss.
 */
export async function archiveTodo(
  file: string,
  archiveFile: string,
  keepDays = 30,
  now: Date = new Date(),
): Promise<{ moved: number; kept: number } | { error: string }> {
  if (!Number.isFinite(keepDays) || keepDays < 0) return { error: 'keepDays must be 0 or more' };
  const cutoff = localDay(new Date(now.getTime() - keepDays * 86_400_000));
  let current: string;
  try {
    current = await readStrict(file);
  } catch (e) {
    return { error: `the TODO list could not be read as UTF-8, nothing moved: ${String(e)}` };
  }
  const lines = current.split('\n');
  const plan = archivable(current, cutoff).map((b) => blockText(lines, b));
  const closedCount = (text: string): number => parseTodo(text).filter((b) => b.section === 'closed' && !b.anchor).length;
  if (plan.length === 0) return { moved: 0, kept: closedCount(current) };

  const a = await updateOwnerFile(
    archiveFile,
    (text) => ({ text: appendToArchive(text, plan), value: true }),
    (text) => plan.every((b) => holds(lf(text), b)),
  );
  if ('error' in a) return { error: `archive not written, the list is unchanged: ${a.error}` };

  let archive: string;
  try {
    archive = await readStrict(archiveFile);
  } catch (e) {
    return { error: `the archive could not be read back, the list is unchanged: ${String(e)}` };
  }
  const archived = new Set(plan.filter((b) => holds(archive, b)));
  let removed: string[] = [];
  const t = await updateOwnerFile(
    file,
    (text) => {
      const r = removeArchived(text, archived, localDay(now));
      removed = r.removed;
      return { text: r.text, value: r.removed };
    },
    (text, gone) => {
      const ls = text.split('\n');
      const left = new Set(parseTodo(text).filter((b) => b.section === 'closed').map((b) => blockText(ls, b)));
      return gone.every((g) => !left.has(g));
    },
  );
  if ('error' in t) {
    return { error: `the archive holds every entry it was given; removing them from the list failed (nothing is lost -- an entry still in the list is now in both files): ${t.error}` };
  }
  return { moved: removed.length, kept: closedCount(await readStrict(file)) };
}

export async function renumberTodo(file: string, n: number, title: string): Promise<{ number: number } | { error: string }> {
  const hint = title.trim().toLowerCase();
  if (hint === '') return { error: 'renumber needs part of the title' };
  const result = await updateOwnerFile(file, (text) => {
    const numbered = parseTodo(text).filter((b) => b.number === n);
    const matches = numbered.filter((b) => !b.closed && !b.anchor && b.heading.toLowerCase().includes(hint));
    if (matches.length !== 1) return { error: `title must match one open entry -${n}, matched ${matches.length}` };
    if (numbered.length < 2) return { error: `-${n} is already unique` };
    const entry = matches[0]!;
    const number = nextNumber(text);
    const lines = text.split('\n');
    lines[entry.start] = `### -${number}. ${entry.heading}`;
    return { text: lines.join('\n'), value: { number, heading: entry.heading } };
  }, (text, entry) => {
    const matches = parseTodo(text).filter((b) => b.number === entry.number);
    return matches.length === 1 && matches[0]?.heading === entry.heading;
  });
  return 'error' in result ? result : { number: result.value.number };
}

export async function closeTodo(
  file: string,
  n: number,
  resolution: string,
  now: Date = new Date(),
  titleHint?: string,
): Promise<{ ok: true; title: string } | { error: string }> {
  if (resolution.trim() === '') return { error: 'a resolution line is required: what solved it' };
  const day = localDay(now);
  const r = await updateOwnerFile(
    file,
    (text) => {
      const c = closeTodoText(text, n, resolution, day, titleHint);
      return 'error' in c ? c : { text: c.text, value: c.title };
    },
    (text, title) => text.includes(`### -${n}. ${title} — ZATVORENO ${day}`),
  );
  return 'error' in r ? r : { ok: true, title: r.value };
}
