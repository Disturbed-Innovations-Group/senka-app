/**
 * Safe updates to files the OWNER keeps: the Obsidian daily note and the global
 * TODO list. Both are shared -- with other Claude Code sessions, with the owner
 * editing by hand, with Obsidian -- and a lost line there is lost work.
 *
 * What the first version got wrong (silent-failure review, 2026-09-25), and
 * what this does instead:
 *   - Two writes in the SAME daemon read the same text, and the second rename
 *     erased the first's entry while both reported success. -> One queue per
 *     file inside the process.
 *   - Another process writing between our read and our rename was erased the
 *     same way. -> The file is re-read right before the rename; if it changed,
 *     the update starts over from the new text.
 *   - Our own entry being erased by someone else AFTER the rename went unseen.
 *     -> A caller-supplied check reads the file back.
 *   - Obsidian, sync or an indexer holding the file made the rename fail once
 *     and for good. -> EPERM / EACCES / EBUSY are retried with a short backoff.
 *   - A CRLF file was rewritten as LF and a BOM dropped. -> Both are kept.
 *   - A file that is not clean UTF-8 would be rewritten with every accented
 *     letter destroyed. -> It is refused, untouched.
 *
 * What remains: a writer in ANOTHER process that lands between the final
 * re-read and the rename (a few milliseconds) is still replaced. The read-back
 * proves our change landed, not that theirs survived. Closing that needs a lock
 * every writer honours, and Claude Code's Edit tool honours none.
 */

import { readFile, writeFile, rename, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';

const queues = new Map<string, Promise<unknown>>();

/** Run `work` after every earlier update of the same file in this process. */
function serialised<T>(file: string, work: () => Promise<T>): Promise<T> {
  const key = resolve(file).toLowerCase();
  const prev = queues.get(key) ?? Promise.resolve();
  const next = prev.then(work, work);
  // The queue holds a settled promise either way, so one failed update never
  // blocks the next.
  queues.set(key, next.catch(() => undefined));
  return next;
}

/**
 * The file's text, refusing anything that is not clean UTF-8. A file some tool
 * wrote as ANSI or UTF-16 (the PowerShell 5.1 mechanism the owner has already
 * lost files to) would otherwise decode with U+FFFD in place of every accented
 * letter -- and the write-back would make that damage permanent.
 */
async function readOrEmpty(file: string): Promise<string> {
  const bytes = await readFile(file).catch((e: NodeJS.ErrnoException) => {
    if (e.code === 'ENOENT') return null;
    throw e;
  });
  if (bytes === null) return '';
  if ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff)) {
    throw new Error(`${file} is UTF-16; not touching it`);
  }
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new Error(`${file} is not valid UTF-8 (ANSI?); not touching it`);
  }
}

/** CRLF only when most lines use it: one stray CRLF must not convert the whole file. */
function mostlyCrlf(raw: string): boolean {
  const crlf = (raw.match(/\r\n/g) ?? []).length;
  const lf = (raw.match(/\n/g) ?? []).length - crlf;
  return crlf > lf;
}

const LOCKED = new Set(['EPERM', 'EACCES', 'EBUSY']);

/** A rename Windows refused because the file is open elsewhere (EPERM/EACCES/EBUSY): a few short retries, then the error stands. */
export async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let i = 0; ; i++) {
    try {
      await rename(from, to);
      return;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code ?? '';
      if (!LOCKED.has(code) || i >= 5) throw e;
      await new Promise((r) => setTimeout(r, 50 * (i + 1)));
    }
  }
}

export type Change<T> = { readonly text: string; readonly value: T } | { readonly error: string };

/**
 * Change a shared file safely. `change` receives the text with LF line endings
 * and no BOM; the file's own BOM and line endings are put back. `landed`, when
 * given, must find the change in the text read back after the write.
 */
export function updateOwnerFile<T>(
  file: string,
  change: (text: string) => Change<T>,
  landed?: (text: string, value: T) => boolean,
): Promise<{ value: T } | { error: string }> {
  return serialised(file, async () => {
    let lastProblem = 'another writer kept changing the file';
    for (let attempt = 1; attempt <= 3; attempt++) {
      const raw = await readOrEmpty(file);
      const bom = raw.startsWith('﻿');
      const crlf = mostlyCrlf(raw);
      const body = (bom ? raw.slice(1) : raw).replace(/\r\n/g, '\n');
      const r = change(body);
      if ('error' in r) return r;
      let out = crlf ? r.text.replace(/\n/g, '\r\n') : r.text;
      if (bom) out = `﻿${out}`;

      const tmp = `${file}.${randomUUID()}.tmp`;
      try {
        await writeFile(tmp, out, 'utf8');
        // Someone wrote between our read and now: start over from their text
        // rather than replace it.
        if ((await readOrEmpty(file)) !== raw) {
          await rm(tmp, { force: true });
          lastProblem = 'another writer changed the file between our read and our write, every time';
          continue;
        }
        await renameWithRetry(tmp, file);
      } catch (e) {
        await rm(tmp, { force: true }).catch(() => undefined);
        throw e;
      }
      if (landed === undefined || landed((await readOrEmpty(file)).replace(/\r\n/g, '\n'), r.value)) return { value: r.value };
      lastProblem = 'the change was written but was gone on read-back (someone replaced the file right after)';
    }
    return { error: `${file}: the change did not survive 3 attempts -- ${lastProblem}` };
  });
}
