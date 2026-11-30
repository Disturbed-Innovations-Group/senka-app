/**
 * Ship it for a session whose task works in more than one repository
 * (owner, 2026-11-14): one press ships THIS session's work in every
 * repository of the task, whatever the repositories are.
 *
 *   - no ticking: only rows the ship sheet already proved are this session's
 *     (ship-origin.ts, origin 'current') go; nobody else's branch does;
 *   - a repository that is not ready is said with its reason, and the panel
 *     asks the owner whether to go on without it -- never decided here;
 *   - the order is not decided here either: the panel asks the owner each time.
 *
 * Pure: the route measures, this decides what each repository would ship.
 */

import { git } from './worktree.ts';

interface Row {
  readonly branch: string;
  readonly origin?: string;
  readonly carries?: readonly string[];
  /** When it landed in the integration branch, ISO. */
  readonly at?: string;
}

/** One repository section of the ship sheet, as the waiting route measured it. */
export interface SessionShipSection {
  readonly label: string;
  /** Index into snap.repos; absent for the session's own repository. */
  readonly repo?: number;
  readonly ok: boolean;
  readonly error?: string;
  readonly integration?: string;
  readonly production?: string;
  readonly via?: string;
  readonly single?: boolean;
  readonly redeploy?: string;
  readonly aheadCount?: number;
  readonly waiting?: readonly Row[];
  /** The session's own folder there: null when it could not be measured, absent when the session has none. */
  readonly folder?: { readonly ahead: number; readonly dirty: number } | null;
}

export type SessionShipItem =
  | { readonly label: string; readonly repo?: number; readonly state: 'ready'; readonly branches: readonly string[]; readonly only: boolean; readonly via: string; readonly production: string; readonly note?: string }
  | { readonly label: string; readonly repo?: number; readonly state: 'not-ready'; readonly why: string }
  | { readonly label: string; readonly repo?: number; readonly state: 'nothing' };

export function sessionShipPlan(sections: readonly SessionShipSection[]): SessionShipItem[] {
  return sections.flatMap((s): SessionShipItem | SessionShipItem[] => {
    const base = { label: s.label, ...(s.repo !== undefined ? { repo: s.repo } : {}) };
    const notReady = (why: string): SessionShipItem => ({ ...base, state: 'not-ready', why });
    if (!s.ok) return notReady(s.error ?? 'could not read what is waiting');
    const integration = s.integration ?? 'development';
    if (s.folder === null) return notReady("this session's folder there could not be measured");
    if (s.folder !== undefined && s.folder.dirty > 0) return notReady(`${s.folder.dirty} uncommitted change${s.folder.dirty === 1 ? '' : 's'} in this session's folder`);
    if (s.folder !== undefined && s.folder.ahead > 0) return notReady(`${s.folder.ahead} commit${s.folder.ahead === 1 ? '' : 's'} of this session ${s.folder.ahead === 1 ? 'is' : 'are'} not in ${integration} yet`);
    const ready = (branches: readonly string[], only: boolean): SessionShipItem => ({ ...base, state: 'ready', branches, only, via: s.via ?? 'queue', production: s.production ?? 'main' });
    // One branch is both integration and production: it all goes, there is nothing to pick.
    if (s.single === true) return (s.aheadCount ?? 0) > 0 || s.redeploy !== undefined ? ready([], false) : { ...base, state: 'nothing' };
    const rows = s.waiting ?? [];
    const mine = rows.filter((r) => r.origin === 'current');
    if (mine.length === 0) return { ...base, state: 'nothing' };
    const names = new Set(mine.map((r) => r.branch));
    const dragged = [...new Set(mine.flatMap((r) => (r.carries ?? []).filter((c) => !names.has(c))))];
    if (dragged.length === 0) return ready([...names], false);
    // Its own commits only (daemon "only" = Ship only this), on either path -- Senka's merges or the
    // repository's own queue: one branch per ship, oldest landing first; what they carry stays waiting.
    const note = `switched to Ship only this -- its branch also carries other work (${dragged.join(', ')}), which stays waiting; only this session's own commits go`;
    const landed = (b: string) => Date.parse(mine.find((r) => r.branch === b)?.at ?? '') || 0;
    return [...names].sort((a, b) => landed(a) - landed(b)).map((b): SessionShipItem => ({ ...base, state: 'ready', branches: [b], only: true, via: s.via ?? 'queue', production: s.production ?? 'main', note }));
  });
}

/** Identify the change by its exact paths, modes, and before/after Git objects. */
function missingChanges(rawLog: string): number | null {
  const commits: { ref: string; files: string[] }[] = [];
  const fields = rawLog.split('\0');
  let commit: (typeof commits)[number] | undefined;
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i]?.trimStart();
    if (field === undefined || field === '') continue;
    if (/^[<>][0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(field)) {
      commit = { ref: field, files: [] };
      commits.push(commit);
    } else if (field.startsWith(':') && commit !== undefined) {
      const file = fields[++i];
      if (file === undefined || file === '') return null;
      commit.files.push(JSON.stringify([field, file]));
    } else {
      return null;
    }
  }
  const landed = new Set<string>();
  const expected = new Set<string>();
  for (const { ref, files } of commits) {
    // A merge, empty commit, or undecodable path cannot establish a copy.
    const id = files.length === 0 || files.some((file) => file.includes('\uFFFD')) ? ref : JSON.stringify(files.sort());
    (ref.startsWith('<') ? landed : expected).add(id);
  }
  return [...expected].filter((id) => !landed.has(id)).length;
}

/** Changes of `branch` missing in `integration`, and uncommitted changes. Null when git does not answer. */
export async function sessionFolderFacts(dir: string, branch: string, integration: string): Promise<{ readonly ahead: number; readonly dirty: number } | null> {
  const [count, status] = await Promise.all([
    git(['rev-list', '--count', `${integration}..${branch}`], dir),
    git(['status', '--porcelain'], dir),
  ]);
  if (count.code !== 0 || status.code !== 0) return null;
  const dirty = status.text.split('\n').filter((l) => l.trim() !== '').length;
  if (count.text === '0') return { ahead: 0, dirty };

  // shortcut: if another change also altered a touched file before the copy landed, its blob transition differs.
  const history = await git([
    'log', '--left-right', '--raw', '-z', '--no-abbrev', '--no-renames', '--diff-merges=off',
    '--no-show-signature', '--no-notes', '--ignore-submodules=none', '--root', '--format=%m%H',
    `${integration}...${branch}`,
  ], dir);
  if (history.code !== 0) return null;
  const ahead = missingChanges(history.text);
  return ahead === null ? null : { ahead, dirty };
}
