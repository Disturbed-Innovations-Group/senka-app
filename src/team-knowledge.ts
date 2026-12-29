/**
 * Rules and knowledge for the team, record by record (owner, 2026-12-22):
 * one rule, finding, decision or incident the owner gives the team on the
 * "Tim / Kreator" page travels through the cloud's team_knowledge table
 * (20261222120000) and reaches each member's Senka in the team skills mirror
 * (team-skills.ts), as a skill named tim-<kind>-<name>. It applies from that
 * member's next sync, with no new install.
 *
 * Before anything leaves this computer it passes the same secret and
 * personal-detail check that guards the public copy (public-copy.ts scanText).
 */

import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fold } from './knowledge.ts';
import { scanText } from './public-copy.ts';

export const KNOWLEDGE_KINDS = ['rule', 'finding', 'decision', 'incident'] as const;
export type KnowledgeKind = (typeof KNOWLEDGE_KINDS)[number];
export const isKnowledgeKind = (v: unknown): v is KnowledgeKind => (KNOWLEDGE_KINDS as readonly unknown[]).includes(v);

/** A record as the table holds it. */
export interface TeamKnowledgeRow {
  readonly kind: KnowledgeKind;
  readonly name: string;
  readonly title: string;
  readonly body: string;
  readonly published_by: string | null;
  readonly updated_at: string;
}

/** One record this computer could give the team. */
export interface LocalRecord {
  readonly kind: KnowledgeKind;
  readonly name: string;
  readonly title: string;
  readonly body: string;
}

/** The table's name rule: kebab-case, at most 48 characters (the folder adds "tim-<kind>-"). */
export function recordName(title: string): string {
  const s = fold(title).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return s.slice(0, 48).replace(/-+$/, '') || 'zapis';
}

/** The owner's rules file, one record per top-level "# " heading. */
export function splitRules(text: string): LocalRecord[] {
  const out: LocalRecord[] = [];
  let title: string | null = null;
  let lines: string[] = [];
  const flush = (): void => {
    if (title !== null) out.push({ kind: 'rule', name: recordName(title), title, body: [`# ${title}`, ...lines].join('\n').trim() });
  };
  for (const l of text.split('\n')) {
    const m = /^# (.+)$/.exec(l);
    if (m !== null) {
      flush();
      title = m[1]!.trim();
      lines = [];
    } else lines.push(l);
  }
  flush();
  return out;
}

/** Notes in one folder (the vault's Decisions/ or Incidents/), one record per .md file. */
export async function readNotes(dir: string, kind: KnowledgeKind): Promise<LocalRecord[]> {
  let names: string[];
  try {
    names = (await readdir(dir)).filter((n) => n.endsWith('.md')).sort();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw e;
  }
  return Promise.all(names.map(async (n) => {
    const title = n.slice(0, -3);
    return { kind, name: recordName(title), title, body: await readFile(join(dir, n), 'utf8') };
  }));
}

/** Why a record may not leave this computer, or null when it may. */
export function refusedForTeam(r: LocalRecord): string | null {
  if (Buffer.byteLength(r.body, 'utf8') > 65_536) return `"${r.title}" is over 64 KB`;
  const found = scanText(r.title, `${r.title}\n${r.body}`);
  if (found.length === 0) return null;
  return `"${r.title}" holds ${found.map((f) => `${f.kind} (${f.rule}, line ${f.line - 1})`).join(', ')}; take it out before giving it to the team`;
}

/** The skill folder name a record lands in on a member's disk. */
export const mirrorName = (kind: KnowledgeKind, name: string): string => `tim-${kind}-${name}`;

/** A record as a team skill row, so the existing mirror and skill index carry it. */
export function asSkillRow(r: TeamKnowledgeRow): { name: string; body: string; published_by: string | null; updated_at: string } {
  const what = { rule: 'Team rule', finding: 'Measured finding', decision: 'Decision', incident: 'Incident' }[r.kind];
  const description = `${what}: ${r.title}`.replace(/\s+/g, ' ').slice(0, 300);
  return {
    name: mirrorName(r.kind, r.name),
    body: `---\nname: ${mirrorName(r.kind, r.name)}\ndescription: ${description}\n---\n\n${r.body}\n`,
    published_by: r.published_by,
    updated_at: r.updated_at,
  };
}
