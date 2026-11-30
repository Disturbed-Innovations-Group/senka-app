/**
 * The "creative work without code" switch (Cinema 4D, Blender) -- owner's
 * decisions 2026-11-19: Senka proposes it, a person turns it on with one
 * click; the reviewer runs only on request; the proof is a saved scene read
 * back from disk AND a render the worker opened.
 *
 * Narrow on purpose: a session whose folder holds a code proof (findProof)
 * never runs in this mode, so code keeps its review and its tests.
 *
 * Pure functions only; the daemon and the agent loop do the I/O.
 */

import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';

import { canonicalPath } from './worktree.ts';
import type { ProofResult } from './proof.ts';
import type { Record_ } from './state.ts';

/** Clock slack between this process and the program that saved the file (FAT/SMB round mtimes to 2 s). */
const MTIME_SLACK_MS = 2_000;

const NEEDS =
  'creative work: `done` needs `scene` -- the scene file you SAVED during this task (absolute path) -- and `render` -- ' +
  'an image rendered from it during this task that you opened with view_media. Save the scene, reopen or read it back, render the frames that matter, look at them, then call done with both paths.';

/**
 * The creative proof (owner, 2026-11-19: "both"). Senka itself reads the scene
 * back from disk -- not the worker's word -- and accepts the render only when
 * this run's own view_media call opened it. Both must be written during this
 * task, so a file from yesterday proves nothing about today's change.
 *
 * shortcut: the scene is read as bytes (exists, saved now, not empty, hashed);
 * what is INSIDE a .c4d/.blend is the worker's reopen script and the render --
 * upgrade if a scene parser ever exists in Senka.
 */
export async function creativeProof(input: unknown, viewed: ReadonlySet<string>, sinceMs: number, dir: string): Promise<ProofResult> {
  const started = Date.now();
  const fail = (why: string): ProofResult => ({ kind: 'fail', command: 'creative proof', exitCode: 1, output: `${why}\n\n${NEEDS}`, ms: Date.now() - started });
  const o = (input ?? {}) as { scene?: unknown; render?: unknown };
  if (typeof o.scene !== 'string' || o.scene.trim() === '') return fail('No `scene` was given.');
  if (typeof o.render !== 'string' || o.render.trim() === '') return fail('No `render` was given.');
  const scene = isAbsolute(o.scene) ? o.scene : resolve(dir, o.scene);
  const render = isAbsolute(o.render) ? o.render : resolve(dir, o.render);

  const s = await stat(scene).catch(() => null);
  if (s === null || !s.isFile()) return fail(`The scene ${scene} is not a file on disk.`);
  if (s.size === 0) return fail(`The scene ${scene} is empty.`);
  if (s.mtimeMs < sinceMs - MTIME_SLACK_MS) return fail(`The scene ${scene} was last saved ${new Date(s.mtimeMs).toISOString()}, before this task began: the change is not saved.`);
  let bytes: Buffer;
  try {
    bytes = await readFile(scene);
  } catch (e) {
    return fail(`The scene ${scene} could not be read back: ${String(e)}`);
  }
  if (bytes.length !== s.size) return fail(`The scene ${scene} read back ${bytes.length} bytes of ${s.size}: still being written.`);

  if (!viewed.has(canonicalPath(render))) return fail(`The render ${render} was not opened with view_media in this task: a render nobody looked at proves nothing.`);
  const r = await stat(render).catch(() => null);
  if (r === null || !r.isFile()) return fail(`The render ${render} is not a file on disk.`);
  if (r.mtimeMs < sinceMs - MTIME_SLACK_MS) return fail(`The render ${render} is from ${new Date(r.mtimeMs).toISOString()}, before this task began: render the changed scene.`);

  const sha = createHash('sha256').update(bytes).digest('hex').slice(0, 16);
  return {
    kind: 'pass',
    command: 'creative proof',
    output: `scene ${scene}: saved ${new Date(s.mtimeMs).toISOString()}, read back from disk ${bytes.length} bytes, sha256 ${sha}\nrender ${render}: written ${new Date(r.mtimeMs).toISOString()}, opened with view_media in this task`,
    ms: Date.now() - started,
  };
}

/** The words Senka's proposal button sends, and what a person may type. */
export const CREATIVE_ON = '/creative on';

/** "/creative on|off [message]" -- from a person only (the daemon checks who). */
export function parseCreativeCommand(text: string): { readonly on: boolean; readonly rest: string } | null {
  const m = /^\/creative\s+(on|off)\b(?:\s+([\s\S]*))?$/i.exec(text.trim());
  if (m === null) return null;
  return { on: (m[1] ?? '').toLowerCase() === 'on', rest: (m[2] ?? '').trim() };
}

/** "/review [message]": the reviewer, asked for explicitly, reads this turn. */
export function parseReviewCommand(text: string): { readonly rest: string } | null {
  const m = /^\/review\b(?:\s+([\s\S]*))?$/i.exec(text.trim());
  return m === null ? null : { rest: (m[1] ?? '').trim() };
}

/** What a bare `/review` asks the worker to do, so the reviewer has a turn to read. */
export const REVIEW_TASK =
  'Check the last finished work against what was asked: read the saved scene back from disk, render and look at the frames that matter, and report what you see. Change nothing unless the check finds a fault.';

/** A turn that wrote nothing is not a turn by a person: the system's own names. */
export function isPerson(by: string | undefined): boolean {
  return by !== undefined && by !== '' && by !== 'supervisor' && by !== 'auto-commit';
}

const SCENE_TOOL = /blender|c4d|cinema.?4d/i;
const SCENE_COMMAND = /\bc4dpy\b|\bc4d\b|cinema.?4d|\bblender\b|\bbpy\b|\.c4d\b|\.blend\b/i;

/** Whether one of these tool calls drove Cinema 4D or Blender (an MCP tool by name, or a shell command). */
export function drovesScene(records: readonly Record_[]): boolean {
  for (const r of records) {
    if (r.t !== 'tool') continue;
    if (SCENE_TOOL.test(r.name)) return true;
    if (r.name === 'bash') {
      const cmd = typeof r.input === 'string' ? r.input : String((r.input as { command?: unknown } | null)?.command ?? '');
      if (SCENE_COMMAND.test(cmd)) return true;
    }
  }
  return false;
}

/** Proposed already in this session: once is enough, an answer is not owed. */
export function proposedBefore(records: readonly Record_[]): boolean {
  return records.some((r) => r.t === 'outcome' && typeof r.report === 'string' && r.report.includes(`"send":"${CREATIVE_ON}"`));
}

/** The proposal, appended to the turn's answer: words plus the one-click button. */
export function proposalNote(serbian: boolean): string {
  const words = serbian
    ? 'Ova sesija izgleda kao kreativni rad bez koda (Cinema 4D ili Blender). U tom režimu recenzent radi samo kad ga pozoveš (/review), glavni posao radi jači model, a „gotovo“ traži sačuvanu scenu koju Senka pročita sa diska i render koji je radnik pogledao. Bez tvog klika ništa se ne menja.'
    : 'This session looks like creative work without code (Cinema 4D or Blender). In that mode the reviewer runs only when you ask (/review), the main work uses the strong model, and "done" needs a saved scene Senka reads back from disk plus a render the worker looked at. Nothing changes without your click.';
  const label = serbian ? 'Uključi kreativni rad' : 'Turn on creative work';
  return `\n\n${words} <!-- senka:action {"label":"${label}","send":"${CREATIVE_ON}"} -->`;
}
