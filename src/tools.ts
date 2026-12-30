/**
 * Tools: what a worker can ask for, and what the daemon actually executes.
 *
 * The split matters. A tool DEFINITION is sent to the model as JSON schema; a
 * tool EXECUTION happens here, in the daemon's process, after policy.decide()
 * has allowed it. No worker ever holds a file handle, a shell, or a credential.
 *
 * The HTTP loops on this machine expose four tools (read_file, write_file,
 * list_dir, done) and no shell, which is why they were never plausible as full
 * workers. The set below is the one shared by every provider, so capability
 * stops being a property of which vendor answered.
 */

import { readFile, writeFile, mkdir, readdir, stat } from 'node:fs/promises';
import { resolve, dirname, relative, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import { runProcess, killedMessage } from './proc.ts';
import { decide, DESKTOP_TOOLS, copilotReadScope, stateFenced, type Decision, type PolicyContext, type ToolCall } from './policy.ts';
import { folderRulesFor, newFolderRulesState, type FolderRulesState } from './folder-rules.ts';
import { githubLinkFromOutput } from './github-ref.ts';
import { DESKTOP_TOOL_DEFS, runDesktop } from './desktop.ts';
import { consult as consultHooks } from './hooks.ts';
import { commitRefusal } from './commit-gate.ts';
import { mergeWithMq, submitMerge, type JobqConfig, type MqFallback, type MqRouteFor } from './jobq.ts';
import { findBash, NO_BASH } from './shell.ts';
import { stripNoise } from './shell-noise.ts';
import { DB_CLIENT, DB_TIMEOUT_MS, handedOverText, NO_BACKGROUND_FLAG, SHELL_PREAMBLE, TIMEOUT_HINT, promptRefusal } from './no-prompt.ts';
import type { Attachment } from './providers.ts';
import type { McpApp } from './mcp.ts';
import { fetchPublic, isPrivateHost } from './net-private.ts';
import { viewMedia } from './media.ts';
import { readLimitedBody } from './copilot-bridge.ts';

/** view_media reads at most this much: a long reference clip, never a whole film. */
const VIEW_MEDIA_MAX_BYTES = 200 * 1024 * 1024;
import { runDiagnostics } from './diagnostics.ts';
import { removeSafely } from './remove.ts';
import { withQuestionForm } from './owner-tools.ts';
import { syncWithIntegration } from './worktree.ts';

export interface ToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly parameters: Readonly<Record<string, unknown>>;
}

export type ToolResult =
  | { readonly ok: true; readonly content: string; readonly images?: readonly Attachment[]; readonly app?: McpApp }
  | { readonly ok: false; readonly error: string }
  | { readonly ok: false; readonly needsApproval: true; readonly reason: string; readonly fingerprint: string }
  | {
      readonly ok: false;
      readonly needsReview: true;
      readonly proposal: FileProposal;
    };

/**
 * A change the model wants to make, held until a human accepts it.
 *
 * `before` is read at PROPOSAL time and checked again at APPLY time. If the file
 * moved in between -- another session, the human's own editor -- the proposal is
 * refused rather than silently overwriting work that appeared after the model
 * last looked. A diff a human approved is a diff against a specific state.
 */
export interface FileProposal {
  readonly id: string;
  readonly path: string;
  readonly before: string;
  readonly after: string;
  /** True when the file did not exist; `before` is then empty. */
  readonly isNew: boolean;
}

/**
 * The shell's ceiling when the daemon names none. Long enough for a full test
 * run on this machine; short enough that a command waiting on input is noticed
 * within the same sitting rather than never.
 */
export const DEFAULT_BASH_TIMEOUT_MS = 10 * 60_000;

/** Truncation keeps one oversized file from evicting the conversation. */
const MAX_OUTPUT = 60_000;

function clip(s: string): string {
  return s.length <= MAX_OUTPUT
    ? s
    : `${s.slice(0, MAX_OUTPUT)}\n\n[truncated: ${s.length - MAX_OUTPUT} more characters]`;
}

/**
 * One window of a file for `read`: lines `offset`.. (1-based), at most `limit`
 * of them, cut on a line boundary at MAX_OUTPUT (READ_WINDOW when no `limit`
 * is asked). When less than the whole file is shown, a footer names the lines
 * shown and where to continue.
 *
 * Before 2026-10-02 `read` took no window and clipped at MAX_OUTPUT, so the
 * first 60 000 characters were ALL a model could ever see of a long file: a
 * 235 KB component read again showed the same first quarter, the model read it
 * again, and the stall check ended the run for circling on a file the tool
 * would not let it past.
 */
export function readWindow(content: string, offset?: number, limit?: number): string | { error: string } {
  const lines = content === '' ? [] : content.split('\n');
  // A trailing newline is the end of the last line, not an empty line after it.
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  const total = lines.length;
  const first = offset ?? 1;
  const wanted = limit ?? total;
  if (first === 1 && wanted >= total && content.length <= MAX_OUTPUT) return content;
  // A failure, not a quiet empty answer: a model paging one step too far is
  // told so, and the stall check does not count it as a whole-file re-read.
  if (first > total) return { error: `offset ${first} is past the end: the file has ${total} lines` };
  // An asked-for `limit` may fill one whole answer; an unasked window is
  // smaller, so several of them fit in a context before it is folded.
  const cap = limit === undefined ? READ_WINDOW : MAX_OUTPUT;
  const shown: string[] = [];
  let size = 0;
  for (let i = first - 1; i < total && shown.length < wanted; i++) {
    const line = lines[i] ?? '';
    if (shown.length > 0 && size + line.length + 1 > cap) break;
    // Always at least one line, or the window would page nowhere -- but a
    // single line past the ceiling (a minified bundle) is clipped like before.
    shown.push(
      line.length > cap
        ? `${line.slice(0, cap)} [line cut: ${line.length - cap} more characters; read reads whole lines, so use bash (cut -c) for the rest of this one]`
        : line,
    );
    size += line.length + 1;
  }
  const last = first + shown.length - 1;
  const rest = last < total ? `; read again with offset ${last + 1} to continue` : '';
  return `${shown.join('\n')}\n\n${FOOTER_OPEN}${first}-${last} of ${total}${rest}]`;
}

/**
 * One window of a file longer than MAX_OUTPUT when no `limit` is asked: about
 * 5 000 tokens. Measured 2026-10-02 with 60 000-character windows: a
 * gemini-3.1-pro-low run paged a 235 KB file to its end, but after three or
 * four windows the loop folded the context, the model lost what it had read
 * and asked for the same windows again until the stall check ended it.
 * Files up to MAX_OUTPUT still come back whole, as they always did.
 */
export const READ_WINDOW = 20_000;

/** How a window's footer begins: written by readWindow, found by shownLines. */
const FOOTER_OPEN = '[lines ';
const FOOTER_RE = new RegExp(`\\n${FOOTER_OPEN.replace('[', '\\[')}(\\d+)-(\\d+) of \\d+(?:;[^\\]\\n]*)?\\]$`);

/**
 * A window argument as a model sent it: absent, a whole number >= 1, or such
 * digits in a string (some providers quote every argument). Anything else is
 * `null` -- refused out loud by `read`, never quietly taken as "whole file".
 */
export function windowArg(v: unknown): number | undefined | null {
  if (v === undefined || v === null) return undefined;
  const n = typeof v === 'number' ? v : typeof v === 'string' && /^\s*\d+\s*$/.test(v) ? Number(v) : Number.NaN;
  return Number.isInteger(n) && n >= 1 ? n : null;
}

/** How each file's part of a `read_many` answer begins, and the part naming files left out. */
const MANY_HEAD = '===== ';
const MANY_LEFT = '===== (left out) =====';

/** The closing part of a `read_many` answer: the files it did not show, and why. */
function manyLeftNote(left: readonly string[], over: readonly string[]): string {
  if (left.length === 0 && over.length === 0) return '';
  return (
    MANY_LEFT +
    (left.length > 0 ? `\nnot shown, past the size of one answer: ${left.join(', ')} -- read them with read` : '') +
    (over.length > 0 ? `\nnot read, more than ${READ_MANY_MAX} paths in one call: ${over.join(', ')} -- ask for them in another call` : '')
  );
}

const READ_MANY_MAX = 20;

/** What a `read_many` answer showed, per requested path (see shownMany). */
export interface ManyShown {
  /** Each file shown, with its lines (undefined: the whole file). */
  readonly shown: ReadonlyMap<string, [number, number] | undefined>;
  /** Files the answer says it did NOT read: left out for size, past the path cap, or unreadable. */
  readonly notRead: ReadonlySet<string>;
}

/**
 * Which of `paths` a `read_many` answer showed, and which lines of each.
 *
 * Parsed BACKWARDS over the requested paths, each header searched for only
 * before the next part's real header: so a file whose own text contains a line
 * like "===== other.ts =====" cannot split its part or stand in for the real
 * other.ts, which comes after it. (Only a file quoting a header with its OWN
 * name could still mislead this.) A path neither shown nor named as not read
 * is in neither set: the caller counts it the old way, as a whole read, rather
 * than letting the stall check go blind to it.
 */
export function shownMany(result: string, paths: readonly string[]): ManyShown {
  const shown = new Map<string, [number, number] | undefined>();
  const notRead = new Set<string>();
  const noteAt = result.lastIndexOf(`\n\n${MANY_LEFT}\n`);
  const body = noteAt === -1 ? result : result.slice(0, noteAt);
  const note = noteAt === -1 ? '' : result.slice(noteAt);
  const found: { path: string; from: number; at: number }[] = [];
  // A whole name in the note's lists (`: a, b -- ...`), never a substring of another.
  const named = (p: string): boolean => [': ', ', '].some((pre) => [', ', ' --'].some((post) => note.includes(`${pre}${p}${post}`)));
  let end = body.length;
  for (const p of [...paths].reverse()) {
    // Named as not shown: never searched for, so a look-alike line in some
    // other file cannot pass for it.
    if (named(p)) continue;
    const head = `${MANY_HEAD}${p} =====\n`;
    const mid = end > 2 ? body.lastIndexOf(`\n\n${head}`, end - 2) : -1;
    const at = mid !== -1 ? mid : end > 0 && body.startsWith(head) ? 0 : -1;
    if (at === -1) continue;
    const start = mid !== -1 ? at + 2 : 0;
    found.unshift({ path: p, from: start + head.length, at });
    end = at;
  }
  found.forEach((f, i) => {
    const part = body.slice(f.from, found[i + 1]?.at ?? body.length);
    if (part.startsWith('<<unreadable:')) notRead.add(f.path);
    else shown.set(f.path, shownLines(part));
  });
  for (const p of paths) if (!shown.has(p) && named(p)) notRead.add(p);
  return { shown, notRead };
}

/** The lines a `read` result showed, from its footer; undefined means the whole file. */
export function shownLines(result: string): [number, number] | undefined {
  const m = FOOTER_RE.exec(result);
  return m === null ? undefined : [Number(m[1]), Number(m[2])];
}

export const TOOLS: readonly ToolDefinition[] = [
  {
    name: 'read',
    description:
      'Read a UTF-8 text file. Paths are relative to the work directory. A long file is shown in windows: ' +
      'the result then ends with "[lines A-B of N; read again with offset B+1 to continue]". ' +
      'Use offset and limit to read a part, or grep to find the line first.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path relative to the work directory' },
        offset: { type: 'number', description: 'First line to show, 1-based (default 1)' },
        limit: { type: 'number', description: 'How many lines to show at most (default: as many as fit)' },
      },
      required: ['path'],
    },
  },
  {
    name: 'write',
    description: 'Write a UTF-8 text file, creating parent directories as needed. Overwrites.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        content: { type: 'string' },
      },
      required: ['path', 'content'],
    },
  },
  {
    name: 'edit',
    description:
      'Replace an exact string in a file. Fails if the string is absent or appears more than once, so a near-miss is never silently applied to the wrong place.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        old: { type: 'string', description: 'Exact text to replace, including indentation' },
        new: { type: 'string' },
      },
      required: ['path', 'old', 'new'],
    },
  },
  {
    name: 'remove',
    description:
      'Delete a file or folder (recursively) inside the work directory, WITHOUT asking the owner -- when nothing unrecoverable can be lost: ' +
      'every file under it must be ignored by git (build output, caches, test state) or committed and unchanged. ' +
      'Refused, with the reason and nothing deleted, when it holds uncommitted work, a link or junction, a nested repository, a secret store, ' +
      'or lies outside the work folder. Use this for every delete instead of rm -r in bash, which always stops for approval.',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string', description: 'File or folder, relative to the work directory' } },
      required: ['path'],
    },
  },
  {
    name: 'list',
    description: 'List entries in a directory.',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string' } },
      required: ['path'],
    },
  },
  {
    name: 'grep',
    description: 'Search file contents by regular expression. Returns path:line: match.',
    parameters: {
      type: 'object',
      properties: {
        pattern: { type: 'string' },
        path: { type: 'string', description: 'Directory to search, relative to the work directory' },
        glob: { type: 'string', description: 'Optional filename filter, e.g. *.ts' },
      },
      required: ['pattern'],
    },
  },
  {
    name: 'glob',
    description:
      'Find files by name pattern, newest first. Use this to locate files; use grep to search inside them.',
    parameters: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'e.g. src/**/*.ts, or *.md' },
        path: { type: 'string', description: 'Directory to search from, relative to the work directory' },
      },
      required: ['pattern'],
    },
  },
  {
    name: 'diagnostics',
    description:
      'Type errors (and lint errors for named files) in the work folder, from the compilers the repository itself uses. ' +
      'Call it with the files you changed after editing TypeScript/JavaScript, before calling done -- it is faster than the full proof and names the line. ' +
      'Without paths it reports every type error in the project.',
    parameters: {
      type: 'object',
      properties: {
        paths: { type: 'array', items: { type: 'string' }, description: 'Files to report on, relative to the work directory' },
      },
    },
  },
  {
    name: 'read_many',
    description:
      'Read several files in one call. Prefer this over repeated read calls: one round trip instead of five.',
    parameters: {
      type: 'object',
      properties: {
        paths: { type: 'array', items: { type: 'string' }, description: 'Up to 20 paths' },
      },
      required: ['paths'],
    },
  },
  {
    name: 'fetch',
    description:
      'Fetch a URL and return its text. For documentation and APIs. Only https, and only GET.',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string' },
      },
      required: ['url'],
    },
  },
  {
    name: 'view_media',
    description:
      'LOOK at a picture or a video: a local file (path) or an https url (e.g. a reference video or image url from the app). ' +
      'A picture is shown to you as itself; a video as still frames at stated times (motion between them and audio are not seen). Read-only. Give exactly one of path or url.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'A local image or video file (absolute, or relative to the work directory)' },
        url: { type: 'string', description: 'An https url of an image or video' },
      },
    },
  },
  {
    name: 'bash',
    description:
      'Run a shell command in the work directory. Subject to policy: merges go through the orchestrator, broad staging is refused, secret stores are never read, deleted or overwritten, and SQL that deletes rows asks. ' +
      'Deleting files and folders, and working in other folders and repositories, runs without asking. ' +
      'Put throwaway scripts in the system temp folder (/tmp/<name>) or a .scratch/ folder, never in a repo folder like .tmp/, and clean them with remove or rm -f <file>. Files kept for the person go in the downloads folder your instructions name. ' +
      'Do not re-run a command whose output you already have: the answers to your earlier commands are in this conversation, above. ' +
      'It stops at 10 minutes; anything longer goes in bg_start.',
    parameters: {
      type: 'object',
      properties: { command: { type: 'string' } },
      required: ['command'],
    },
  },
  {
    name: 'plan',
    description:
      'Write or update the list of steps for this task, so the person watching can see where you are. Send the WHOLE list every time, with each step marked pending, running, done or blocked; at most one step may be running. A blocked step needs a note explaining the obstacle and stays open. Use it for work of three or more steps, update it as you go rather than only at the end, and keep a step that turned out to be unnecessary on the list marked done with a note saying why. The call answers with what is still outstanding.',
    parameters: {
      type: 'object',
      properties: {
        steps: {
          type: 'array',
          description: 'The whole list, in order. Sending a partial list replaces the plan with that shorter one.',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: 'Optional stable id; keep it the same across updates' },
              text: { type: 'string', description: 'One short line: what this step is' },
              state: { type: 'string', enum: ['pending', 'running', 'done', 'blocked'] },
              note: { type: 'string', description: 'What was found, or what is in the way' },
            },
            required: ['text'],
          },
        },
      },
      required: ['steps'],
    },
  },
  {
    name: 'sync_branch',
    description:
      "Bring the integration branch (development) into THIS session's own branch, in its own folder, so a conflict is fixed here by you rather than by the queue on a copy. " +
      'Commit first. A conflict is aborted -- nothing is left half-merged -- and the conflicting files are named; fix them on your branch, commit, and sync again. Never touches development or main. Then run the proof and submit_merge.',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'submit_merge',
    description:
      'Merge a branch into the integration branch through the orchestrator. Where the repository keeps a merge queue, this hands the branch over and returns a job id at once; where it keeps none, the machine-wide orchestrator (mq.ps1) merges it behind its lock with its own proof and this returns the outcome. Use this instead of running git merge, which policy refuses.',
    parameters: {
      type: 'object',
      properties: {
        branch: { type: 'string', description: 'The branch to merge into the integration branch' },
        repo: {
          type: 'string',
          description:
            'Only for a branch in ANOTHER repository: that repository\'s folder (a worktree of it, or its main checkout). ' +
            'Omitted, the branch is merged in this session\'s own repository. Needed because a branch name alone cannot say which repository it is in.',
        },
      },
      required: ['branch'],
    },
  },
  {
    name: 'done',
    description:
      'Call when the task is complete. `report` is the WHOLE answer the person reads in the chat, in the six-point shape your instructions give -- ' +
      'when they asked for a report, an analysis or a plan, the full text of it goes here, not a summary of it. ' +
      '`evidence` is everything that proves it -- ids, files and line numbers, commands and their output, hashes, query results: ' +
      'it is shown ONLY on the session page, never in the chat. ' +
      '`plan` is for when the person asked for a plan (or plan mode is on): the WHOLE plan in Markdown, which Senka shows under the report in the chat and alone on the session\'s Plan page; the report is then only a short lead-in to it. ' +
      'Senka keeps all three and nothing written after this call. ' +
      '`questions`: whenever the answer leaves decisions to the person (a plan\'s open questions, a choice between variants), give each one here too, ' +
      'with its options -- the person then gets the question window, question by question, instead of having to type answers to numbered text.',
    parameters: {
      type: 'object',
      properties: {
        report: { type: 'string' },
        questions: {
          type: 'array',
          description: 'The decisions left to the person, one entry each; they open as the question window.',
          items: {
            type: 'object',
            properties: {
              text: { type: 'string' },
              options: { type: 'array', items: { type: 'string' } },
              multiSelect: { type: 'boolean' },
              allowOther: { type: 'boolean' },
            },
            required: ['text'],
          },
        },
        evidence: { type: 'string', description: 'The proof: ids, files, commands, measurements. Shown on the session page only.' },
        scene: { type: 'string', description: 'Creative work (Cinema 4D / Blender sessions) only: the scene file you saved during this task, absolute path. Senka reads it back from disk.' },
        render: { type: 'string', description: 'Creative work only: an image rendered from the saved scene during this task that you opened with view_media.' },
        visual: {
          type: 'array',
          description: 'Visual work (a 3D scene, images, video, how a screen looks): one entry per thing that changed, and the picture that shows it -- an absolute path in your downloads folder, or the https address the app returned. Opened with view_media and on a page published after it was made, or done is sent back.',
          items: { type: 'object', properties: { what: { type: 'string' }, image: { type: 'string' } }, required: ['what', 'image'] },
        },
        noVisualChange: { type: 'string', description: 'Only when you ran a 3D program or edited a screen file and NOTHING anyone can see changed: why. The reviewer reads it.' },
        plan: {
          type: 'string',
          description: 'Only when the person asked for a plan: the whole plan, in Markdown. Shown under the report in the chat and alone on the Plan page.',
        },
        result: { type: 'object', description: 'Only when the session has a result format: the structured result, exactly in that format.' },
      },
      required: ['report'],
    },
  },
  // The desktop hands exist only where the helper can run. Offering them
  // elsewhere would spend tokens on every call for tools that always fail.
  ...(process.platform === 'win32' ? DESKTOP_TOOL_DEFS : []),
];

/** A file's text, or null when it does not exist. Any other read failure throws. */
async function readExisting(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
}

/**
 * Record what a file held before it is written, so the turn can be rewound.
 * Returns the refusal when the record could not be saved: a write that would
 * leave a hole in the rewind history is not made (see checkpoints.ts).
 */
async function checkpointBefore(ctx: PolicyContext, target: string, before: string | null, after: string): Promise<string | null> {
  if (ctx.checkpoint === undefined) return null;
  try {
    await ctx.checkpoint(target, before, after);
    return null;
  } catch (e) {
    return `Not written: the rewind checkpoint for this file could not be saved (${(e as Error).message}). The file is unchanged.`;
  }
}

/**
 * Apply a proposal a human accepted.
 *
 * The file is re-read and compared against what the model saw. If it changed in
 * between -- a parallel session, the human's own editor, a rebase -- the apply
 * is REFUSED. A human approved a specific diff against a specific state; writing
 * `after` over something else is not that diff, and it would silently destroy
 * whatever appeared in the meantime.
 */
export async function applyProposal(p: FileProposal, ctx: PolicyContext): Promise<ToolResult> {
  // Policy runs again at apply time: a proposal is not a permit, and the scope
  // could have narrowed since the model asked.
  // And so do the owner's checks. This is the one write that does not go
  // through `execute()`, so without this a proposal would be a way for a file
  // to be written past every hook -- the person's own guard silently not
  // applying to the one change they looked at most closely.
  const verdict = await gate({ tool: 'write', input: { path: p.path } }, ctx);

  if (verdict.kind === 'deny') return { ok: false, error: `Refused by policy: ${verdict.reason}` };
  // An `ask` here becomes a refusal, because the human is already answering a
  // question about this exact diff and stacking a second dialogue on top of
  // the accept they just clicked is not something anyone can follow.
  //
  // Worded as what it IS. "Refused by policy" would attribute it to the
  // built-in gate, which allowed this -- a check merely wanted confirmation,
  // and an accepted proposal has no way to carry one. Naming the wrong layer
  // sends the person to the wrong file.
  if (verdict.kind === 'ask') {
    return {
      ok: false,
      error: `Not applied: ${verdict.reason}. A check wanted confirmation, and an accepted proposal cannot carry one -- make the change through a normal turn instead.`,
    };
  }

  const target = resolve(ctx.workDir, p.path);
  // Only ENOENT is "absent" -- see readExisting.
  let current: string | null;
  try {
    current = await readExisting(target);
  } catch (e) {
    return { ok: false, error: `${p.path} could not be read, so it was not changed: ${(e as Error).message}` };
  }

  if (p.isNew) {
    if (current !== null) {
      return { ok: false, error: `${p.path} was created by something else since this was proposed` };
    }
  } else if (current === null) {
    return { ok: false, error: `${p.path} no longer exists` };
  } else if (current !== p.before) {
    return {
      ok: false,
      error: `${p.path} changed since this diff was produced. Re-read it and propose again.`,
    };
  }

  const unsaved = await checkpointBefore(ctx, target, current, p.after);
  if (unsaved !== null) return { ok: false, error: unsaved };
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, p.after, 'utf8');
  return { ok: true, content: `applied ${p.path} (${p.after.length} bytes)` };
}

/** What a walk skips in a fenced session: for the owner only folders are asked about (Senka's storage is a folder), for anyone else every entry. */
function walkFence(ctx: PolicyContext): ((path: string, isDir: boolean) => boolean) | undefined {
  const all = copilotReadScope(ctx);
  if (!all && !stateFenced(ctx)) return undefined;
  return (path, isDir) => (!all && !isDir) || decide({ tool: 'read', input: { path } }, ctx).kind === 'allow';
}

async function walk(dir: string, out: string[], depth = 0, allowed?: (path: string, isDir: boolean) => boolean): Promise<void> {
  if (depth > 12) return;
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (e.name === 'node_modules' || e.name === '.git' || e.name === 'dist') continue;
    const full = resolve(dir, e.name);
    if (allowed !== undefined && !allowed(full, e.isDirectory())) continue;
    if (e.isDirectory()) await walk(full, out, depth + 1, allowed);
    else out.push(full);
  }
}

function matchesGlob(name: string, glob: string | undefined): boolean {
  if (glob === undefined || glob === '') return true;
  const re = new RegExp(`^${glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`, 'i');
  return re.test(name);
}

/**
 * A PATH glob, where `**` crosses directories and `*` does not.
 *
 * Separate from matchesGlob above, which matches a bare filename: there, `*`
 * spanning separators is harmless because a name contains none. Here it is the
 * whole distinction -- `src/*.ts` must not match `src/a/b.ts`, or the pattern
 * says nothing.
 *
 * A pattern with no slash matches the BASENAME, because `*.ts` meaning "only
 * files in the root" is never what anyone intends by it.
 */
function globToRegExp(pattern: string): RegExp {
  const p = pattern.replace(/\\/g, '/');
  const body = p
    .replace(/[.+^${}()|[\]]/g, '\\$&')
    // Ordered so `**` is consumed before the single-star rule sees it.
    .replace(/\*\*\//g, ' SLASHSTAR ')
    .replace(/\*\*/g, ' DEEP ')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]')
    // `a/**/b` must also match `a/b`: the directories between are optional.
    .replace(/ SLASHSTAR /g, '(?:.*/)?')
    .replace(/ DEEP /g, '.*');

  return new RegExp(p.includes('/') ? `^${body}$` : `(^|/)${body}$`, 'i');
}

/**
 * The built-in decision, then the owner's checks on top of it.
 *
 * One helper for all three effect surfaces -- `execute`, `applyProposal` and
 * `runMcp` in the agent loop -- because a fourth surface that forgot to call
 * the hooks is exactly the hole this layer was found to have on its first
 * review: MCP tools were reached by a different dispatch and no hook ever ran
 * on them, while startup still printed the hook's name.
 */
export async function gate(call: ToolCall, ctx: PolicyContext): Promise<Decision> {
  const built = decide(call, ctx);
  if (built.kind === 'deny') return built;

  // A commit needs a fresh proof of the exact tree it snapshots. Asked of the
  // canonical hook rather than re-implemented -- see commit-gate.ts. Checked
  // for `ask` as well as `allow`: a human approving a commit is approving the
  // commit, not waiving the proof.
  if ((call.tool === 'bash' || call.tool === 'bg_start') && ctx.commitGate !== false) {
    const command = typeof call.input['command'] === 'string' ? (call.input['command'] as string) : '';
    const refused = await commitRefusal(command, ctx.workDir, typeof ctx.commitGate === 'string' ? ctx.commitGate : undefined);
    if (refused !== null) return { kind: 'deny', reason: refused };
  }

  if (ctx.hooks === undefined || ctx.hooks.length === 0) return built;

  const { decision } = await consultHooks(ctx.hooks, call, built, {
    workDir: ctx.workDir,
    sessionId: ctx.sessionId ?? '',
    ...(ctx.onHookVerdict !== undefined ? { onVerdict: ctx.onHookVerdict } : {}),
  });
  return decision;
}

/** Desktop actions that change something on screen; these get a before/after trail. */
const DESKTOP_EFFECTS: ReadonlySet<string> = new Set(['click', 'mouse_move', 'type', 'key', 'scroll', 'focus_window']);

/**
 * A shell command that drives the mouse, the keyboard or another window's
 * buttons. Such a command is the desktop hands by another road, and could
 * press some page's Allow button as well as the `click` tool could -- so it
 * marks the session's hands live exactly as a click does (see
 * PolicyContext.markDesktopHands). A name list, so best-effort by nature.
 */
export const SCRIPTED_INPUT =
  /\b(SendKeys|SendWait|SendInput|mouse_event|keybd_event|SetCursorPos|InvokePattern|AutomationElement|AppActivate|xdotool|pyautogui)\b/i;

/**
 * A desktop action, with the screen captured before and after it while the
 * switch is on.
 *
 * The trail is a courtesy to the person, never a gate on the action: a
 * screenshot that fails is recorded as missing, and a trail that cannot be
 * written is reported beside the result rather than failing an action that
 * already happened.
 */
async function runDesktopAudited(call: ToolCall, ctx: PolicyContext, signal?: AbortSignal): Promise<ToolResult> {
  const audit = ctx.desktopAudit;
  let active = false;
  try {
    active = audit !== undefined && DESKTOP_EFFECTS.has(call.tool) && audit.active();
  } catch {
    active = false;
  }
  if (!active || audit === undefined) return runDesktop(call.tool, call.input, signal);

  const shot = async (): Promise<string | undefined> => {
    const s = await runDesktop('screenshot', {}, signal);
    return s.ok && s.images?.[0] !== undefined ? s.images[0].base64 : undefined;
  };

  const before = await shot().catch(() => undefined);
  // Whatever happens to the action, the trail records that it was attempted:
  // an action that threw may still have reached the screen.
  let r: ToolResult;
  try {
    r = await runDesktop(call.tool, call.input, signal);
  } catch (e) {
    r = { ok: false, error: `desktop action failed: ${(e as Error).message}` };
  }
  const after = await shot().catch(() => undefined);

  try {
    await audit.record({
      tool: call.tool,
      input: call.input,
      ok: r.ok,
      detail: r.ok ? r.content : 'error' in r ? r.error : 'not run',
      ...(before !== undefined ? { before } : {}),
      ...(after !== undefined ? { after } : {}),
    });
  } catch (e) {
    // The daemon has already turned the switch off and said so; the worker is
    // told too, so it does not assume the next click will run unattended.
    const note = `[desktop trail NOT written: ${(e as Error).message}; desktop control was turned off]`;
    return r.ok ? { ...r, content: `${r.content}\n${note}` } : 'error' in r ? { ok: false, error: `${r.error}\n${note}` } : r;
  }
  return r;
}

/**
 * An edit's `old` and `new` in the line endings of the file they go into.
 *
 * Models write `\n`; most of this repository is CRLF (core.autocrlf). Matched
 * byte for byte, every edit spanning two lines of a CRLF file failed with
 * "string not found" -- measured 2026-10-08, session c9553308, web/app.css with
 * 3461 CRLF lines -- and the model had no way to tell why. A file that uses
 * ONE ending gets both strings in that ending; a mixed file, or one with no
 * line break, gets them exactly as sent, so nothing is guessed.
 */
export function fitLineEndings(file: string, old: string, neu: string): { old: string; new: string } {
  const crlf = file.includes('\r\n');
  const lf = /(^|[^\r])\n/.test(file);
  if (crlf && !lf) {
    const to = (s: string) => s.replace(/\r?\n/g, '\r\n');
    return { old: to(old), new: to(neu) };
  }
  if (lf && !crlf) {
    const to = (s: string) => s.replace(/\r\n/g, '\n');
    return { old: to(old), new: to(neu) };
  }
  return { old, new: neu };
}

/**
 * submit_merge through an mq route (jobq.ts MqRoute): the daemon's queue when
 * the route carries one, else mq.ps1 itself. One function for the session's
 * own repository and for another repository (submit_merge `repo`), so the
 * two paths cannot drift apart -- the only difference is which route is given.
 */
async function viaMq(mq: MqFallback, branch: string): Promise<ToolResult> {
  if ('error' in mq) return { ok: false, error: `cannot merge here: ${mq.error}` };
  // Merging the integration branch into itself is "Already up to date",
  // exit 0, and the ancestry proof passes trivially -- a success report
  // for a merge that moved nothing. The panel's route refuses the same.
  if (branch === mq.target) {
    return { ok: false, error: `${branch} is the integration branch itself; name the branch the work was committed on` };
  }
  if (mq.enqueue !== undefined) {
    const q = await mq.enqueue(branch).catch((e: unknown) => ({ error: String(e) }));
    if ('error' in q) return { ok: false, error: `could not queue the merge: ${q.error}` };
    return {
      ok: true,
      content: `queued the merge of ${branch} into ${mq.target} as job ${q.id} (${q.words}). It lands on its own; a conflict is resolved and checked automatically, and the owner sees every step in the Merge list. Do not wait for it and do not merge by hand.`,
    };
  }
  const ready = mq.prepare === undefined ? { dir: mq.dir } : await mq.prepare().catch((e: unknown) => ({ error: `git did not answer: ${String(e)}` }));
  if ('error' in ready) return { ok: false, error: `cannot merge here: ${ready.error}` };
  const m = await mergeWithMq(mq.script, ready.dir, branch, mq.target);
  // The tail carries mq.ps1's verdict; CONFLICT lines come earlier and
  // name the files to resolve, so they are kept wherever they fall.
  const lines = m.output.split('\n');
  const tail = lines.slice(-12);
  const shown = [...lines.filter((l) => l.startsWith('CONFLICT') && !tail.includes(l)), ...tail].join('\n');
  if (!m.ok) return { ok: false, error: `mq.ps1 refused (exit ${m.exitCode}): ${shown}` };
  // The merge already landed: a failure to move the live folder is
  // reported on its own line, never turned into a failed merge.
  const live = mq.after === undefined ? null : await mq.after().catch((e: unknown) => `live folder NOT moved: ${String(e)}`);
  return {
    ok: true,
    content: `merged ${branch} into ${mq.target} through mq.ps1 (this repository has no merge queue):\n${shown}${live !== null ? `\n${live}` : ''}`,
  };
}

/**
 * Execute one tool call. Policy is consulted HERE, immediately before the effect,
 * never at request time -- a check that happens earlier can be invalidated by
 * anything that happens in between.
 */
const PATH_TOOLS = new Set(['read', 'read_many', 'edit', 'write', 'grep', 'glob', 'list']);

export async function execute(
  call: ToolCall,
  ctx: PolicyContext,
  jobq?: JobqConfig,
  /** Aborted by the Stop button: a running command is killed, not waited out. */
  signal?: AbortSignal,
  /** How a repository WITHOUT a queue merges. Used only when `jobq` is absent. */
  mq?: MqFallback,
  /** How another repository merges (submit_merge `repo`). Absent, `repo` is refused. */
  mqFor?: MqRouteFor,
  folderRules: FolderRulesState = newFolderRulesState(),
): Promise<ToolResult> {
  const r = await executeTool(call, ctx, jobq, signal, mq, mqFor);
  // Only standalone commands have an exit code attributable to gh.
  if (r.ok && call.tool === 'bash' && /^gh[ \t]+pr[ \t]+create(?:[ \t]+[^\r\n;|&<>`$()]*|)$/.test(String(call.input['command'] ?? '').trim())) {
    const link = githubLinkFromOutput(r.content);
    if (link !== null) await ctx.githubLink?.(link);
  }
  if (!r.ok || !PATH_TOOLS.has(call.tool)) return r;
  // A subfolder's CLAUDE.md / AGENTS.md / GEMINI.md, the moment the worker first touches it (docs/PLAN-pravila-po-folderu-i-lsp.md).
  const inp = call.input;
  const targets = call.tool === 'read_many' && Array.isArray(inp['paths']) ? (inp['paths'] as unknown[]).filter((p): p is string => typeof p === 'string') : [typeof inp['path'] === 'string' ? (inp['path'] as string) : '.'];
  let section = '';
  for (const t of targets) {
    try {
      section += await folderRulesFor(ctx.workDir, t, folderRules);
    } catch (e) {
      // The tool's own result stands; the rules that could not be read are said, not dropped.
      section += `FOLDER RULES NOT CHECKED for ${t}: ${String(e)}\n\n`;
    }
  }
  return section === '' ? r : { ...r, content: `${section}${r.content}` };
}

async function executeTool(
  call: ToolCall,
  ctx: PolicyContext,
  jobq?: JobqConfig,
  signal?: AbortSignal,
  mq?: MqFallback,
  mqFor?: MqRouteFor,
): Promise<ToolResult> {
  // The built-in gate, then the owner's checks on top -- which may only
  // tighten it. See hooks.ts for why that direction is the only safe one.
  const verdict = await gate(call, ctx);

  if (verdict.kind === 'deny') return { ok: false, error: `Refused by policy: ${verdict.reason}` };
  if (verdict.kind === 'ask') {
    // `decide` already consults `approved` for the fingerprints IT mints, so
    // an `ask` surviving to here is one the human has not answered. A hook's
    // fingerprint is new and `decide` has never seen it, so that one is
    // checked here -- otherwise a hook that asks would ask again on the very
    // next step and the turn could never get past it.
    if (ctx.approved?.has(verdict.fingerprint) !== true) {
      return { ok: false, needsApproval: true, reason: verdict.reason, fingerprint: verdict.fingerprint };
    }
  }

  const inp = call.input;
  const str = (k: string): string => (typeof inp[k] === 'string' ? (inp[k] as string) : '');
  const abs = (p: string): string => resolve(ctx.workDir, p);

  try {
    switch (call.tool) {
      case 'read': {
        const content = await readFile(abs(str('path')), 'utf8');
        const offset = windowArg(inp['offset']);
        const limit = windowArg(inp['limit']);
        if (offset === null || limit === null) {
          return { ok: false, error: `offset and limit must be whole numbers >= 1 (got offset ${JSON.stringify(inp['offset'])}, limit ${JSON.stringify(inp['limit'])})` };
        }
        const window = readWindow(content, offset, limit);
        return typeof window === 'string' ? { ok: true, content: window } : { ok: false, error: window.error };
      }

      case 'write': {
        const target = abs(str('path'));
        const after = str('content');
        // Only "it does not exist" is null. A file that is there but could not
        // be read -- locked by an editor or antivirus, no permission -- would
        // otherwise be recorded as created by this turn, and rewinding it
        // would DELETE the person's file (checkpoints.ts).
        const before = await readExisting(target);

        if (ctx.reviewWrites === true) {
          return {
            ok: false,
            needsReview: true,
            proposal: {
              id: randomUUID(),
              path: str('path'),
              before: before ?? '',
              after,
              isNew: before === null,
            },
          };
        }

        const unsaved = await checkpointBefore(ctx, target, before, after);
        if (unsaved !== null) return { ok: false, error: unsaved };
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, after, 'utf8');
        return { ok: true, content: `wrote ${str('path')} (${after.length} bytes)` };
      }

      case 'edit': {
        const target = abs(str('path'));
        const before = await readFile(target, 'utf8');
        if (str('old') === '') return { ok: false, error: 'old must not be empty' };
        const fit = fitLineEndings(before, str('old'), str('new'));
        const count = before.split(fit.old).length - 1;
        // Neither zero nor many: a replace-all would edit places the worker never
        // saw, and a silent no-op reads as success while the file is unchanged.
        if (count === 0) return { ok: false, error: `string not found in ${str('path')}` };
        if (count > 1) return { ok: false, error: `string appears ${count} times in ${str('path')}; make it unique` };

        // A function, not the string: `$&`, `$'` and `$1` in the new text are
        // code to write, never replacement patterns.
        const after = before.replace(fit.old, () => fit.new);

        if (ctx.reviewWrites === true) {
          return {
            ok: false,
            needsReview: true,
            proposal: { id: randomUUID(), path: str('path'), before, after, isNew: false },
          };
        }

        const unsaved = await checkpointBefore(ctx, target, before, after);
        if (unsaved !== null) return { ok: false, error: unsaved };
        await writeFile(target, after, 'utf8');
        return { ok: true, content: `edited ${str('path')}` };
      }

      case 'remove':
        // Not checkpointed for rewind, on purpose: it only deletes files git
        // holds committed, or ignored build/cache/test files that are rebuilt
        // (remove.ts), and refuses everything else.
        return await removeSafely(ctx.workDir, str('path'));

      case 'diagnostics': {
        const raw = inp['paths'];
        const paths = Array.isArray(raw) ? raw.filter((p): p is string => typeof p === 'string') : [];
        const content = await runDiagnostics({ workDir: ctx.workDir, paths, ...(signal !== undefined ? { signal } : {}) });
        return { ok: true, content: clip(content) };
      }

      case 'list': {
        const dir = abs(str('path') === '' ? '.' : str('path'));
        const entries = await readdir(dir, { withFileTypes: true });
        const lines = entries.map((e) => (e.isDirectory() ? `${e.name}/` : e.name)).sort();
        return { ok: true, content: clip(lines.join('\n')) };
      }

      case 'glob': {
        // Finding files by NAME is a different job from searching inside them,
        // and doing it with grep means reading every byte of every file to
        // answer a question about paths.
        const root = abs(str('path') === '' ? '.' : str('path'));
        const st = await stat(root).catch(() => null);
        if (st === null) return { ok: false, error: `no such path: ${str('path')}` };

        const all: string[] = [];
        if (st.isDirectory()) await walk(root, all, 0, walkFence(ctx));
        else all.push(root);

        const re = globToRegExp(str('pattern'));
        const matched: { path: string; at: number }[] = [];
        for (const f of all) {
          const rel = relative(ctx.workDir, f).split(sep).join('/');
          if (!re.test(rel)) continue;
          const s = await stat(f).catch(() => null);
          matched.push({ path: rel, at: s?.mtimeMs ?? 0 });
        }

        // Newest first: when a pattern matches many files, the ones just
        // touched are almost always the ones being asked about.
        matched.sort((a, b) => b.at - a.at);
        const shown = matched.slice(0, 300);
        return {
          ok: true,
          content:
            shown.length === 0
              ? `no files match ${str('pattern')}`
              : shown.map((m) => m.path).join('\n') +
                (matched.length > shown.length ? `\n\n[${matched.length - shown.length} more]` : ''),
        };
      }

      case 'read_many': {
        const raw = call.input['paths'];
        if (!Array.isArray(raw) || raw.length === 0) return { ok: false, error: 'paths must be a non-empty array' };
        // Capped: this exists to save round trips, not to pull a repository
        // into the context window.
        const paths = raw.slice(0, READ_MANY_MAX).map((p) => String(p));
        // Past the cap: named in the answer, never dropped without a word.
        const over = raw.slice(READ_MANY_MAX).map((p) => String(p));

        // Each path is gated INDIVIDUALLY. Without this, one call with twenty
        // paths would be one policy decision, and a single allowed path would
        // carry nineteen unchecked ones past the gate.
        for (const p of paths) {
          const verdict = decide({ tool: 'read', input: { path: p } }, ctx);
          if (verdict.kind === 'deny') return { ok: false, error: `Refused by policy: ${verdict.reason}` };
          if (verdict.kind === 'ask') {
            return { ok: false, needsApproval: true, reason: verdict.reason, fingerprint: verdict.fingerprint };
          }
        }

        // Each file as `read` would show it with no window: whole when short, its
        // first window and a footer when long. A file that no longer fits in
        // this answer is NAMED, not cut mid-way -- before 2026-10-02 the joined
        // text was clipped at MAX_OUTPUT, so the files after the cut vanished
        // behind one "[truncated]" with no word of which ones or how to see them.
        const parts: string[] = [];
        const left: string[] = [];
        let size = 0;
        for (const [i, p] of paths.entries()) {
          const text = await readFile(abs(p), 'utf8').then(
            (t) => {
              const w = readWindow(t);
              return typeof w === 'string' ? w : `<<unreadable: ${w.error}>>`;
            },
            (e: unknown) => `<<unreadable: ${(e as Error).message}>>`,
          );
          const part = `${MANY_HEAD}${p} =====\n${text}`;
          // Room is kept for the closing note as if every file after this one
          // were left out too: the note naming them must never be the part cut.
          const note = manyLeftNote([...left, ...paths.slice(i + 1)], over);
          if (parts.length > 0 && size + part.length + 2 + note.length + 2 > MAX_OUTPUT) {
            left.push(p);
            continue;
          }
          parts.push(part);
          size += part.length + 2;
        }
        const note = manyLeftNote(left, over);
        if (note !== '') parts.push(note);
        return { ok: true, content: clip(parts.join('\n\n')) };
      }

      case 'fetch': {
        const url = str('url');
        let parsed: URL;
        try {
          parsed = new URL(url);
        } catch {
          return { ok: false, error: `not a URL: ${url}` };
        }
        // https only. A worker fetching http: can be redirected by anyone on
        // the path, and what comes back is text this system will act on.
        if (parsed.protocol !== 'https:') {
          return { ok: false, error: `only https is allowed, not ${parsed.protocol}` };
        }
        // Loopback and private ranges are refused: `fetch` must not become a
        // way to reach this machine's own services -- including this daemon --
        // from inside a worker's sandbox.
        if (isPrivateHost(parsed.hostname)) {
          return { ok: false, error: `refusing to fetch a private address: ${parsed.hostname}` };
        }

        try {
          const res = await fetchPublic(parsed, {
            headers: { accept: 'text/*, application/json;q=0.9, */*;q=0.1' },
            signal: AbortSignal.timeout(30_000),
          });
          const body = await res.text();
          return {
            ok: true,
            content: clip(`HTTP ${res.status} ${parsed.hostname}\n\n${body}`),
          };
        } catch (e) {
          return { ok: false, error: `fetch failed: ${(e as Error).message}` };
        }
      }

      case 'view_media': {
        const path = str('path');
        const url = str('url');
        if ((path === '') === (url === '')) return { ok: false, error: 'give exactly one of path or url' };
        if (path !== '') {
          const st = await stat(abs(path));
          if (st.size > VIEW_MEDIA_MAX_BYTES) return { ok: false, error: `${path} is ${st.size} bytes; the limit is ${VIEW_MEDIA_MAX_BYTES}` };
          return await viewMedia(await readFile(abs(path)), path, undefined, signal);
        }
        let parsed: URL;
        try {
          parsed = new URL(url);
        } catch {
          return { ok: false, error: `not a URL: ${url}` };
        }
        // Same fence as `fetch`: https only, never this machine's own services.
        if (parsed.protocol !== 'https:') return { ok: false, error: `only https is allowed, not ${parsed.protocol}` };
        if (isPrivateHost(parsed.hostname)) return { ok: false, error: `refusing to fetch a private address: ${parsed.hostname}` };
        const res = await fetchPublic(parsed, { signal: AbortSignal.timeout(120_000) });
        if (!res.ok) return { ok: false, error: `HTTP ${res.status} fetching ${parsed.hostname}` };
        const bytes = await readLimitedBody(res.body, VIEW_MEDIA_MAX_BYTES);
        if (bytes.length > VIEW_MEDIA_MAX_BYTES) return { ok: false, error: `the file at ${parsed.hostname} is larger than ${VIEW_MEDIA_MAX_BYTES} bytes` };
        return await viewMedia(bytes, parsed.pathname.split('/').pop() || parsed.hostname, undefined, signal);
      }

      case 'grep': {
        const glob = str('glob');
        if (/\{[^{}]*,[^{}]*\}/.test(glob)) {
          return { ok: false, error: 'grep glob does not support brace alternatives such as *.{ts,tsx}; run one search per extension' };
        }
        const root = abs(str('path') === '' ? '.' : str('path'));
        let re: RegExp;
        try {
          re = new RegExp(str('pattern'));
        } catch (e) {
          return { ok: false, error: `bad pattern: ${(e as Error).message}` };
        }
        const files: string[] = [];
        const st = await stat(root).catch(() => null);
        if (st === null) return { ok: false, error: `no such path: ${str('path')}` };
        if (st.isDirectory()) await walk(root, files, 0, walkFence(ctx));
        else files.push(root);

        const hits: string[] = [];
        for (const f of files) {
          if (!matchesGlob(f.split(sep).pop() ?? '', glob === '' ? undefined : glob)) continue;
          const text = await readFile(f, 'utf8').catch(() => null);
          if (text === null) continue;
          const lines = text.split('\n');
          for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            if (line !== undefined && re.test(line)) {
              hits.push(`${relative(ctx.workDir, f).split(sep).join('/')}:${i + 1}: ${line.trim()}`);
              if (hits.length >= 400) break;
            }
          }
          if (hits.length >= 400) break;
        }
        return { ok: true, content: hits.length === 0 ? '(no matches)' : clip(hits.join('\n')) };
      }

      case 'bash': {
        const command = str('command');
        // Git Bash on Windows silently cut -lc at 8186 bytes, even halfway through a here-document.
        const script = SHELL_PREAMBLE + command;
        if (process.platform === 'win32' && Buffer.byteLength(script) > 8_000) {
          return { ok: false, error: `Bash command too long for Git Bash on Windows (maximum ${8_000 - Buffer.byteLength(SHELL_PREAMBLE)} UTF-8 bytes). Split it into shorter commands. Nothing ran.` };
        }
        if (SCRIPTED_INPUT.test(command)) ctx.markDesktopHands?.();

        // Named explicitly, never taken from PATH. On Windows PATH answers with
        // System32\bash.exe -- the WSL launcher -- and on this machine WSL has
        // no distribution, so every command died as a Linux error about
        // /bin/bash. See shell.ts.
        const shellPath = findBash();
        if (shellPath === null) return { ok: false, error: NO_BASH };

        // Git Bash: POSIX syntax, matching how the existing scripts are written.
        // Bounded by a timeout and by the Stop button, each of which kills the
        // whole process tree -- see proc.ts for why the child alone is not enough.
        // Never wait for typed input (no-prompt.ts): refused before running
        // when it would, and a database client gets a short limit.
        const refusal = promptRefusal(command);
        if (refusal !== null) return { ok: false, error: refusal };
        if (call.input['run_in_background'] === true) return { ok: false, error: NO_BACKGROUND_FLAG };
        const base = ctx.bashTimeoutMs ?? DEFAULT_BASH_TIMEOUT_MS;
        const timeoutMs = DB_CLIENT.test(command) ? Math.min(base, DB_TIMEOUT_MS) : base;
        const out = await runProcess(shellPath, ['-lc', script], {
          cwd: ctx.workDir,
          timeoutMs,
          ...(signal !== undefined ? { signal } : {}),
          // A database client at its limit is a prompt, never work: killed as before.
          ...(ctx.handOver !== undefined && !DB_CLIENT.test(command) ? { handOver: ctx.handOver } : {}),
        });
        if (out.handedOver !== undefined) {
          return { ok: true, content: `${handedOverText(out.handedOver, timeoutMs)}\n${clip(stripNoise(out.text, ctx.shellNoise ?? [])) || '(no output yet)'}` };
        }
        const killed = killedMessage(out, timeoutMs);
        // The profile's own lines out BEFORE clipping (shell-noise.ts): a
        // command that printed nothing then says "(no output)" again, and a
        // failure starts with the command's error rather than the profile's.
        const said = stripNoise(out.text, ctx.shellNoise ?? []);
        // An orphan was killed AFTER the command itself finished: the command's
        // own exit code still decides, with the kill named beside it. Reporting
        // it as a failure would have the worker re-run work that completed.
        if (killed !== null && out.killed === 'orphan') {
          return out.code === 0
            ? { ok: true, content: `${clip(said) || '(no output)'}\n[${killed}]` }
            : { ok: false, error: `exit ${out.code}\n${clip(said)}\n[${killed}]` };
        }
        // The hint goes last: the stall check tells failures apart by their first lines.
        if (killed !== null) return { ok: false, error: `${killed}\n${clip(said)}${out.killed === 'timeout' ? `\n${TIMEOUT_HINT}` : ''}` };
        // The exit code is reported, never swallowed: a worker that reads only
        // stdout will call a failed build a success.
        return out.code === 0
          ? { ok: true, content: clip(said) || '(no output)' }
          : { ok: false, error: `exit ${out.code}\n${clip(said)}` };
      }

      case 'submit_merge': {
        const branch = str('branch');
        // A branch in ANOTHER repository, named by its folder because the
        // branch's name alone cannot say which repository (a worktree there
        // can carry the same wip/session-<id> name as the session's own).
        // It takes the route the daemon builds for THAT repository: the
        // same queue, declared target and guards the session's own repository
        // gets -- never the session's queue (jobq), never the session's route.
        const repo = str('repo').trim();
        if (repo !== '') {
          if (mqFor === undefined) {
            return {
              ok: false,
              error: 'submit_merge with `repo` merges in another repository, which this turn cannot (a delegate or Copilot turn, or no daemon route)',
            };
          }
          const route = await mqFor(repo).catch((e: unknown): MqFallback => ({ error: String(e) }));
          return await viaMq(route, branch);
        }
        if (jobq === undefined) {
          // Measured 2026-09-27: in Senka's own repository (no scripts/jobq.ps1)
          // every session stopped here while the panel's button merged fine
          // through mq.ps1 -- policy refuses `git merge`, so the model had no
          // path left and handed the merge to the owner. Same path as the button.
          if (mq === undefined) {
            return { ok: false, error: 'no merge queue is configured for this daemon, and no mq.ps1 route either' };
          }
          return await viaMq(mq, branch);
        }
        const r = await submitMerge(jobq, branch);
        // The exit code decides, never the prose. A submission with no job id is
        // reported as a failure because it cannot be followed up afterwards.
        return r.ok
          ? { ok: true, content: `submitted to the merge queue as ${r.jobId}. A worker performs the merge behind the lock; do not wait for it.` }
          : { ok: false, error: `merge queue refused (exit ${r.exitCode}): ${r.output}` };
      }

      case 'sync_branch': {
        const r = await syncWithIntegration(ctx.workDir, signal);
        return r.ok ? { ok: true, content: r.said } : { ok: false, error: r.error };
      }

      case 'done':
        return { ok: true, content: withQuestionForm(str('report'), inp['questions']) };

      default:
        // Policy already decided above, like every other tool.
        if (DESKTOP_TOOLS.has(call.tool)) return await runDesktopAudited(call, ctx, signal);
        return { ok: false, error: `unknown tool: ${call.tool}` };
    }
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}
