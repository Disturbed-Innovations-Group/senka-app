/**
 * The list of people who may use this daemon.
 *
 * A small file of `{ name, hash }`, and a command that adds one. Deliberately
 * not a user system: no passwords, no sessions, no reset flow, nothing to
 * expire. The security property is the same as the shared token it replaces --
 * possession of a secret -- with the single addition that the daemon learns a
 * NAME from the match, which is what makes a transcript able to say who asked.
 *
 * The raw token is printed ONCE, to the terminal of whoever runs the command,
 * and never stored. That is not caution for its own sake: a file that can hand
 * back everyone's token is a worse thing to hold than the tokens themselves,
 * and the one place this daemon must never leak into is its own state
 * directory, which is backed up and synced.
 */

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { newToken, hashToken, type Person } from './auth.ts';

/** Where the list lives, relative to the daemon's state root. */
export function peopleFile(stateRoot: string): string {
  return join(stateRoot, 'people.json');
}

/**
 * Read the list. A missing file is an empty list, not an error.
 *
 * A daemon with no people is the normal case -- it is how every existing
 * install starts -- and treating that as a failure would refuse to boot.
 */
/** Who-acted names the daemon writes itself (auth.ts 'owner', daemon.ts supervisor / AUTO_COMMIT_BY). */
export const RESERVED_NAMES: ReadonlySet<string> = new Set(['owner', 'supervisor', 'auto-commit']);

export async function loadPeople(stateRoot: string): Promise<readonly Person[]> {
  const raw = await readFile(peopleFile(stateRoot), 'utf8').catch(() => null);
  if (raw === null) return [];

  let parsed: unknown;
  try {
    // A BOM makes JSON.parse throw, and a file written by a Windows editor has
    // one. Measured on this machine already, in a different file.
    parsed = JSON.parse(raw.replace(/^﻿/, ''));
  } catch (e) {
    // Loud. A corrupt list read as "no people" would silently drop everyone's
    // access and, on a wide bind, could look like the daemon simply refusing.
    throw new Error(`${peopleFile(stateRoot)} is not valid JSON: ${(e as Error).message}`);
  }

  if (!Array.isArray(parsed)) throw new Error(`${peopleFile(stateRoot)} must contain a JSON array`);

  return parsed.flatMap((p: unknown): Person[] => {
    if (typeof p !== 'object' || p === null) return [];
    const { name, hash, owner } = p as { name?: unknown; hash?: unknown; owner?: unknown };
    if (typeof name !== 'string' || typeof hash !== 'string') return [];
    if (name === '' || !/^[0-9a-f]{64}$/.test(hash)) return [];
    // Names the daemon itself uses for who acted. A person called "owner" IS
    // the owner to isOwner(); one called "supervisor" or "auto-commit" reads as
    // a system turn and inherits the previous speaker -- possibly the owner --
    // for owner-only tools such as Stvorio's. Ignored, and said so.
    if (RESERVED_NAMES.has(name.trim().toLowerCase())) {
      console.error(`people.json: "${name}" is a reserved name and was ignored -- give this person another name`);
      return [];
    }
    // Strictly `true`: "owner": "yes" or 1 in a hand-edited file grants nothing.
    return [{ name, hash, ...(owner === true ? { owner: true } : {}) }];
  });
}

/**
 * Add a person, returning the token to hand them.
 *
 * The token is returned rather than printed here so the caller decides where
 * it goes -- and so a test can check this without capturing stdout.
 */
export async function invite(stateRoot: string, name: string): Promise<string> {
  const clean = name.trim();
  if (clean === '') throw new Error('a person needs a name');
  // The name ends up in transcripts and in a JSON file. Keeping it to plain
  // characters avoids a name that renders as something else entirely.
  if (!/^[\w][\w .-]{0,40}$/.test(clean)) {
    throw new Error(`"${clean}" is not a usable name: letters, digits, spaces, dots and dashes`);
  }
  if (RESERVED_NAMES.has(clean.toLowerCase())) {
    throw new Error(`"${clean}" is a name the daemon uses for itself; pick another`);
  }

  const people = await loadPeople(stateRoot);
  if (people.some((p) => p.name.toLowerCase() === clean.toLowerCase())) {
    // Refused rather than replaced. Silently reissuing would revoke the token
    // that person is already using, and they would find out by being locked out.
    throw new Error(`${clean} is already on the list; remove them first to reissue`);
  }

  const token = newToken();
  const next = [...people, { name: clean, hash: hashToken(token) }];

  const file = peopleFile(stateRoot);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(next, null, 2)}\n`, 'utf8');

  return token;
}

/** Mark a person as the owner (see Person.owner). Returns whether they were found. */
export async function markOwner(stateRoot: string, name: string): Promise<boolean> {
  const people = await loadPeople(stateRoot);
  const key = name.trim().toLowerCase();
  if (!people.some((p) => p.name.toLowerCase() === key)) return false;
  const next = people.map((p) => (p.name.toLowerCase() === key ? { ...p, owner: true } : p));
  await writeFile(peopleFile(stateRoot), `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  return true;
}

/** Remove a person. Returns whether there was one to remove. */
export async function revoke(stateRoot: string, name: string): Promise<boolean> {
  const people = await loadPeople(stateRoot);
  const next = people.filter((p) => p.name.toLowerCase() !== name.trim().toLowerCase());
  if (next.length === people.length) return false;

  await writeFile(peopleFile(stateRoot), `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  return true;
}
