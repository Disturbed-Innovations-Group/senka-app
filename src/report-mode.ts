/**
 * Which report a finished turn owes the person (owner, 2026-12-22): a CREATIVE
 * report when the whole result is made media -- the pictures, video, sound or 3D
 * ARE the report, so it only says what was made and how -- and the WORK report
 * (the six points) for everything else. Decided here, in one place, from what the
 * turn did, never from what the worker says it did.
 *
 * The rule for the edge cases: a turn that made media AND changed code or files of
 * the repository is work (a mixed task gets the six points); a turn that made no
 * media is work; a plan is never creative.
 */
import type { Message } from './providers.ts';
import { basename, isAbsolute, relative, resolve } from 'node:path';

export type ReportMode = 'creative' | 'work';

export interface TurnFacts {
  /** Media files made this turn: saved images/video/audio/3D, or a render the Copilot room ran. */
  readonly madeMedia: number;
  /** Something in the repository changed: an edit, a written file outside downloads, a commit. */
  readonly changedCode: boolean;
  /** The answer is a plan (plan mode, or `done` carried one). */
  readonly plan: boolean;
}

export function reportMode(f: TurnFacts): ReportMode {
  return f.madeMedia > 0 && !f.changedCode && !f.plan ? 'creative' : 'work';
}

const MEDIA_FILE = /\.(png|jpe?g|webp|gif|avif|bmp|mp4|webm|mov|m4v|mp3|wav|ogg|m4a|flac|glb|gltf|fbx|obj|blend|usdz|stl)$/i;
const GIT_CHANGE = /\bgit\s+(?:commit|add|apply|cherry-pick|am|merge|rm|mv)\b/;

function inside(dir: string, p: string): boolean {
  const rel = relative(resolve(dir), resolve(p));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/**
 * The facts of one run, read from its own tool calls (`calls`) and the files it
 * saved for the person (`saved`, paths in the downloads folder).
 */
export function turnFacts(calls: readonly Message[], saved: readonly string[], downloads: string | undefined, plan: boolean): TurnFacts {
  const facts = new ReportFacts();
  for (const m of calls) facts.observe(m.toolCalls ?? []);
  return facts.summary(saved, downloads, plan);
}

// Independent of the model's sliding history. Never retain tool payloads.
export class ReportFacts {
  private changedCode = false;
  private renders = 0;
  private readonly writes: string[] = [];
  private readonly shots: string[] = [];

  observe(calls: NonNullable<Message['toolCalls']>): void {
    for (const c of calls) {
      const input = (c.input ?? {}) as Record<string, unknown>;
      const name = c.name.replace(/^mcp__senka__/, '');
      if (name === 'edit' || name === 'remove' || name === 'adopt' || name === 'submit_merge') this.changedCode = true;
      else if (name === 'write') {
        const p = typeof input['path'] === 'string' ? input['path'] : '';
        this.writes.push(p);
      } else if ((name === 'bash' || name === 'shell') && GIT_CHANGE.test(typeof input['command'] === 'string' ? input['command'] : '')) this.changedCode = true;
      else if (/run_in_copilot$/.test(name) && input['renders'] === true) this.renders++;
      else if (name === 'browser_screenshot' && typeof input['save'] === 'string') this.shots.push(basename(input['save']).toLowerCase());
    }
  }

  summary(saved: readonly string[], downloads: string | undefined, plan: boolean): TurnFacts {
    const changedCode = this.changedCode || this.writes.some((p) => downloads === undefined || !inside(downloads, p));
    // A screenshot kept as proof shows a screen, not something the turn made.
    const made = saved.filter((f) => MEDIA_FILE.test(f) && !this.shots.some((x) => basename(f).toLowerCase().startsWith(x.replace(/\.png$/, ''))));
    return { madeMedia: made.length + this.renders, changedCode, plan };
  }
}

export const CREATIVE_INSTRUCTION =
  '- When the whole result of the turn is MADE MEDIA (pictures, video, sound, 3D) and nothing in the repository changed: a CREATIVE report instead of the six points -- the media under the answer IS the report. One short line per thing made: what it is and how it was made (model, references, settings), then, only when one still stands, one line naming a problem with its to-do number. No story of the session, no numbered points. A task that made media AND changed code or files is work: it gets the six points. Senka decides which one the turn owes from what it did, and sends `done` back when the shape does not fit.';

export const CREATIVE_BACK =
  'NOT DONE. This turn only made media (nothing in the repository changed), so it owes a CREATIVE report, not the six points: the media under the answer is the report. Give one short line per thing made -- what it is and how it was made (model, references, settings) -- and, only if one still stands, one line naming a problem with its to-do number. Then call done again.';

export const WORK_BACK =
  'NOT DONE. This turn changed the repository, so it owes the WORK report -- the six numbered points -- even when it also made media. Give the whole answer again in the six points and call done again.';
