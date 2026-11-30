/**
 * Named agents: a sub-task handed to a worker chosen for the JOB, not for the
 * fact that it was the next one available.
 *
 * `delegate.ts` already runs a sub-task in its own context and returns only
 * the report, which is the expensive half. What it cannot do is say WHO:
 * every delegate is the same anonymous worker with the same read-only tools,
 * so "have someone check this diff for silent failures" and "have someone
 * find where this is defined" are the same call with different prose.
 *
 * An agent is that missing half, written down: a name, the job it is for, the
 * model it should run on, the tools it may use, and the instructions it works
 * to. Stored as markdown with YAML frontmatter -- the same shape the owner
 * already uses for the agents on this machine, so the ones they have keep
 * working rather than needing to be rewritten.
 *
 * THE TOOL LIST IS A CEILING, NEVER A GRANT.
 *
 * An agent's `tools:` line can only narrow what a delegate already gets. A
 * file that asked for `bash` would otherwise be a way to hand a sub-task a
 * shell by writing a markdown file, which is the same mistake `allowWrite`
 * was found to have made in delegate.ts: one sentence of intent quietly
 * granting far more than it said. Everything an agent may do, a plain
 * delegate may already do.
 *
 * And the policy gate does not move. An agent inherits the caller's context
 * exactly -- same worktree, same scope, same approvals, same hooks. It is a
 * job description, not a permission.
 */

import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseFrontmatter } from './knowledge.ts';

/** What a delegate may be given. The agent list can only be a subset. */
export const DELEGATE_TOOLS: ReadonlySet<string> = new Set([
  'read',
  'read_many',
  'list',
  'grep',
  'glob',
  'fetch',
  'plan',
  'recall',
  'done',
]);

/** Additionally available when the caller allows writing. Still never `bash`. */
export const DELEGATE_WRITE_TOOLS: ReadonlySet<string> = new Set([...DELEGATE_TOOLS, 'write']);

export interface Agent {
  readonly name: string;
  /** What it is for, in the words the model will read when choosing. */
  readonly description: string;
  /** Its instructions. Prepended to the system prompt for its turn. */
  readonly instructions: string;
  /**
   * Which provider to prefer, by id. A HINT: if that provider has no key or is
   * cooling, the daemon uses whoever is available rather than failing.
   *
   * A named agent that cannot run because its preferred model is down is a
   * worse outcome than the same agent on a different model -- the instructions
   * are the substance, and they travel.
   */
  readonly model?: string;
  /** Narrowed from the delegate set. Absent means the whole delegate set. */
  readonly tools?: ReadonlySet<string>;
  /** Where it was read from, so a bad one can be found. */
  readonly path: string;
}

export interface AgentSet {
  readonly agents: readonly Agent[];
  /**
   * Files that could not be used, with the reason.
   *
   * Reported rather than dropped: an agent that silently does not exist is
   * one the person keeps trying to call, and the model answers that it has no
   * such agent -- which reads as the model being wrong.
   */
  readonly skipped: readonly { readonly path: string; readonly why: string }[];
}

/**
 * Read every agent in a directory.
 *
 * One file per agent, `<name>.md`, or a directory holding `AGENT.md`. Absent
 * directory means no agents, which is a normal state and not an error.
 */
export async function load(dir: string): Promise<AgentSet> {
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return { agents: [], skipped: [] };
  }

  const agents: Agent[] = [];
  const skipped: { path: string; why: string }[] = [];

  for (const entry of entries.sort()) {
    const path = entry.endsWith('.md') ? join(dir, entry) : join(dir, entry, 'AGENT.md');

    let raw: string;
    try {
      raw = await readFile(path, 'utf8');
    } catch {
      // A directory with no AGENT.md is not an agent and not a complaint --
      // the folder may be anything. A missing `.md` we listed IS worth saying.
      if (entry.endsWith('.md')) skipped.push({ path, why: 'could not be read' });
      continue;
    }

    const { name: fmName, description, body } = parseFrontmatter(raw);
    const name = fmName.trim() !== '' ? fmName.trim() : entry.replace(/\.md$/, '');

    if (description.trim() === '') {
      // The description is what the model reads when choosing. Without one the
      // agent can be named but never picked, which is worse than absent --
      // absent is at least visible.
      skipped.push({ path, why: 'no description; a model cannot choose an agent it cannot read about' });
      continue;
    }
    if (body.trim() === '') {
      skipped.push({ path, why: 'no instructions below the frontmatter' });
      continue;
    }
    if (agents.some((a) => a.name === name)) {
      skipped.push({ path, why: `a second agent named "${name}"` });
      continue;
    }

    const model = frontmatterValue(raw, 'model');
    const toolList = frontmatterValue(raw, 'tools');

    agents.push({
      name,
      description: description.trim(),
      instructions: body.trim(),
      ...(model !== '' ? { model } : {}),
      ...(toolList !== '' ? { tools: narrowTools(toolList) } : {}),
      path,
    });
  }

  return { agents, skipped };
}

/**
 * Read one more scalar out of the frontmatter.
 *
 * `parseFrontmatter` returns name, description and body, which is what the
 * knowledge layer needs. Rather than widen that -- and change what every
 * other caller gets -- the two extra fields are read here, where they are
 * wanted.
 */
function frontmatterValue(raw: string, key: string): string {
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(raw);
  if (fm === null) return '';
  const line = new RegExp(`^${key}:\\s*(.+)$`, 'm').exec(fm[1] ?? '');
  return (line?.[1] ?? '').trim().replace(/^["']|["']$/g, '');
}

/**
 * Turn a `tools:` line into a set, keeping only what a delegate already has.
 *
 * Anything else is DROPPED rather than refused, because the owner's existing
 * files name another tool's vocabulary -- `Read`, `Grep`, `WebFetch` -- and
 * refusing those would mean none of their agents load at all. Case-folded and
 * mapped where the meaning is unambiguous.
 *
 * A list that narrows to nothing yields the full delegate set rather than an
 * agent that can do nothing: a file saying `tools: Task` means "the author
 * named tools we do not have", not "this agent may not read".
 */
export function narrowTools(line: string): ReadonlySet<string> {
  const ALIASES: Record<string, string> = {
    read: 'read',
    readfile: 'read',
    read_many: 'read_many',
    list: 'list',
    ls: 'list',
    glob: 'glob',
    grep: 'grep',
    search: 'grep',
    fetch: 'fetch',
    webfetch: 'fetch',
    write: 'write',
    plan: 'plan',
    todowrite: 'plan',
    done: 'done',
  };

  const asked = line
    .replace(/[[\]]/g, ' ')
    .split(/[,\s]+/)
    .map((t) => t.trim().toLowerCase())
    .filter((t) => t !== '');

  // `*` or `all` is the author saying "everything you would normally give",
  // which is the delegate set -- never more.
  if (asked.some((t) => t === '*' || t === 'all')) return DELEGATE_WRITE_TOOLS;

  const out = new Set<string>();
  for (const t of asked) {
    const mapped = ALIASES[t];
    if (mapped !== undefined && DELEGATE_WRITE_TOOLS.has(mapped)) out.add(mapped);
  }

  // `done` is how a turn ends. An agent without it runs to its step limit and
  // reports as exhausted, which reads as a broken agent rather than a tool
  // list missing one entry.
  if (out.size > 0) out.add('done');

  return out.size === 0 ? DELEGATE_TOOLS : out;
}

/**
 * Pick an agent by name from what the model asked for.
 *
 * Exact match first, then case-insensitive, then a unique prefix. No fuzzy
 * scoring: a model asking for "reviewer" and silently getting "code-simplifier"
 * would produce work nobody asked for, and the failure would be invisible in
 * the report.
 */
export function find(agents: readonly Agent[], name: string): Agent | null {
  const want = name.trim();
  if (want === '') return null;

  const exact = agents.find((a) => a.name === want);
  if (exact !== undefined) return exact;

  const folded = agents.filter((a) => a.name.toLowerCase() === want.toLowerCase());
  if (folded.length === 1) return folded[0] ?? null;

  const prefixed = agents.filter((a) => a.name.toLowerCase().startsWith(want.toLowerCase()));
  return prefixed.length === 1 ? (prefixed[0] ?? null) : null;
}

/**
 * The one-line catalogue the model is shown, so it can choose.
 *
 * Names and descriptions only. The instructions are often thousands of words,
 * and sending all of them on every call to advertise agents that will not be
 * used is the same waste the tool-list filtering already measured at ~24,000
 * tokens a call.
 */
export function catalogue(agents: readonly Agent[]): string {
  if (agents.length === 0) return '';
  return agents.map((a) => `  ${a.name} -- ${a.description}`).join('\n');
}
