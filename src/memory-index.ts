/**
 * Keep `MEMORY.md` pointing at every memory the auto-memory worker writes.
 *
 * Claude Code loads `MEMORY.md` -- the index, one line per memory -- into every
 * session; a memory file with no line there is effectively invisible to it.
 * Senka's writer used to produce bare files and never touch the index (and,
 * until 2026-09-25, wrote them into the repository instead of the memory
 * folder at all: 15 of them sat untracked in `senka/memory/`).
 *
 * Done by the daemon, not asked of the model: a model told "and add a line to
 * the index" does it most of the time, and the times it does not are exactly
 * the silent kind this system exists to remove. The daemon diffs the folder
 * before and after, and indexes what is new.
 */

import { readdir, readFile, appendFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { selectMemories } from './knowledge.ts';

export const MEMORY_INDEX = 'MEMORY.md';
const INDEX = MEMORY_INDEX;

/** The memory files present now. A folder that does not exist yet has none. */
export async function memoryFiles(dir: string): Promise<ReadonlySet<string>> {
  const names = await readdir(dir).catch((e: NodeJS.ErrnoException) => {
    if (e.code === 'ENOENT') return [] as string[];
    throw e;
  });
  return new Set(names.filter((n) => n.toLowerCase().endsWith('.md') && n !== INDEX));
}

/** `name` and `description` from a memory's YAML frontmatter, when present. */
export function frontmatter(text: string): { name?: string; description?: string } {
  const m = /^﻿?---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (m === null) return {};
  const field = (k: string): string | undefined => {
    const f = new RegExp(`^${k}:\\s*(.+?)\\s*$`, 'm').exec(m[1] ?? '');
    const v = f?.[1]?.replace(/^["']|["']$/g, '').trim();
    return v === undefined || v === '' ? undefined : v;
  };
  const name = field('name');
  const description = field('description');
  return { ...(name !== undefined ? { name } : {}), ...(description !== undefined ? { description } : {}) };
}

/**
 * `metadata.type` of a memory, as Claude Code writes it:
 *
 *   metadata:
 *     type: feedback
 *
 * null when the frontmatter has no such nested key (or no frontmatter).
 */
export function memoryType(text: string): string | null {
  const m = /^﻿?---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (m === null) return null;
  const t = /^metadata:[ \t]*\r?\n(?:[ \t]+.*\r?\n)*?[ \t]+type:[ \t]*["']?(\w+)/m.exec(`${m[1] ?? ''}\n`);
  return t?.[1] ?? null;
}

export const MEMORY_TYPES: ReadonlySet<string> = new Set(['user', 'feedback', 'project', 'reference']);

/**
 * What the auto-memory writer is asked to do.
 *
 * The memory in the shape Claude Code writes it -- one memory system, read by
 * both. Measured 2026-10-10: Senka asked only for name and description, so its
 * memories had no type, no reason and no links, and nothing stopped it writing
 * the same lesson twice. `near` is the closest existing memories (by shared
 * words, not all ~400 -- Fable, gate 2026-10-10), so the writer updates one
 * instead of adding a duplicate.
 */
export function memoryTask(
  task: string,
  report: string,
  dir: string,
  near: readonly { readonly file: string; readonly description: string }[],
): string {
  const nearList =
    near.length > 0
      ? `\n\nPostojeće memorije koje bi mogle da pokrivaju isto (fajl — opis):\n${near.map((d) => `- ${d.file} — ${d.description}`).join('\n')}\nAko jedna od njih već pokriva ovo učenje, DOPUNI taj fajl umesto da praviš novi.`
      : '';
  return `Završen je zadatak: "${task}"
Rezultat: "${report}"

Zapiši ključna tehnička učenja iz ovog zadatka u memoriju, u folderu ${dir} (to je tvoj radni folder -- dovoljno je samo ime fajla). Jedna činjenica po fajlu, kratko deskriptivno ime sa .md ekstenzijom (kebab-case).

Format je OBAVEZAN, tačno ovako:
---
name: <kratak-kebab-case-slug>
description: <jedna linija, po njoj se memorija bira>
metadata:
  type: <user | feedback | project | reference>
---

<činjenica>

Za type feedback i project posle činjenice dodaj red "**Why:** ..." i red "**How to apply:** ...". Poveži srodne memorije sa [[ime-druge-memorije]] (ime je njen name: slug). Datumi apsolutni (YYYY-MM-DD). Ne zapisuj ono što već beleži repo (struktura koda, git istorija) niti ono što važi samo za ovaj razgovor.${nearList}

MEMORY.md ne diraj -- indeks ažurira sistem sam.`;
}

/** `memoryTask` with the closest 15 memories of `dir`. A catalogue that cannot be read costs the hint, never the run. */
export async function memoryTaskFor(dir: string, task: string, report: string): Promise<string> {
  const catalogue = await memoryCatalogue(dir).catch((e: unknown) => {
    console.error(`auto-memory: existing memories in ${dir} not listed for the writer: ${String(e)}`);
    return [];
  });
  const near = selectMemories(
    catalogue.map((c) => ({ name: c.name, description: c.description, body: '', path: c.file, bytes: 0 })),
    `${task}\n${report}`,
    15,
  );
  return memoryTask(task, report, dir, near.map((d) => ({ file: d.path, description: d.description })));
}

/** Name, description and file of every memory in the folder. Unreadable files are skipped. */
export async function memoryCatalogue(dir: string): Promise<{ file: string; name: string; description: string }[]> {
  const out: { file: string; name: string; description: string }[] = [];
  for (const file of [...(await memoryFiles(dir))].sort()) {
    const text = await readFile(join(dir, file), 'utf8').catch(() => null);
    if (text === null) continue;
    const fm = frontmatter(text);
    out.push({ file, name: fm.name ?? file.replace(/\.md$/i, ''), description: fm.description ?? '' });
  }
  return out;
}

/**
 * The folder before the writer runs: which memory files exist, and a
 * fingerprint (size + mtime) of every `.md` INCLUDING the index, so a writer
 * that rewrites `MEMORY.md` or an existing memory can be named afterwards.
 */
export interface MemorySnapshot {
  readonly files: ReadonlySet<string>;
  readonly prints: ReadonlyMap<string, string>;
}

async function fingerprints(dir: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const names = await readdir(dir).catch((e: NodeJS.ErrnoException) => {
    if (e.code === 'ENOENT') return [] as string[];
    throw e;
  });
  for (const n of names) {
    if (!n.toLowerCase().endsWith('.md')) continue;
    const s = await stat(join(dir, n));
    if (s.isFile()) out.set(n, `${s.size}:${s.mtimeMs}`);
  }
  return out;
}

export async function memorySnapshot(dir: string): Promise<MemorySnapshot> {
  return { files: await memoryFiles(dir), prints: await fingerprints(dir) };
}

/** Files that existed in the snapshot and are now different, or gone. */
export async function changedSince(dir: string, before: MemorySnapshot): Promise<readonly string[]> {
  const now = await fingerprints(dir);
  const changed: string[] = [];
  for (const [name, print] of before.prints) {
    if (now.get(name) !== print) changed.push(name);
  }
  return changed.sort();
}

/**
 * Append an index line for every memory file that appeared since `before`.
 *
 * Returns the lines added and the files that could not be indexed. One
 * unreadable file does not cost the others their lines. A file the index
 * already names is skipped, so a rerun never duplicates. Appends only: the
 * owner edits `MEMORY.md` by hand, and a rewrite would be one bug away from
 * losing those edits.
 */
export async function indexNewMemories(
  dir: string,
  before: ReadonlySet<string>,
): Promise<{ added: readonly string[]; failed: readonly { file: string; why: string }[] }> {
  const now = await memoryFiles(dir);
  const fresh = [...now].filter((n) => !before.has(n)).sort();
  if (fresh.length === 0) return { added: [], failed: [] };

  const indexPath = join(dir, INDEX);
  const existing = await readFile(indexPath, 'utf8').catch((e: NodeJS.ErrnoException) => {
    if (e.code === 'ENOENT') return null;
    throw e;
  });

  const lines: string[] = [];
  const failed: { file: string; why: string }[] = [];
  for (const file of fresh) {
    if (existing !== null && existing.includes(`(${file})`)) continue;
    try {
      const info = await stat(join(dir, file));
      if (!info.isFile()) continue;
      const fm = frontmatter(await readFile(join(dir, file), 'utf8'));
      const title = fm.name ?? file.replace(/\.md$/i, '');
      lines.push(`- [${title}](${file})${fm.description !== undefined ? ` — ${fm.description}` : ''}`);
    } catch (e) {
      failed.push({ file, why: String(e) });
    }
  }
  if (lines.length === 0) return { added: [], failed };

  const head = existing === null ? '# Memory Index\n\n' : existing.endsWith('\n') || existing === '' ? '' : '\n';
  await appendFile(indexPath, `${head}${lines.join('\n')}\n`, 'utf8');
  return { added: lines, failed };
}
