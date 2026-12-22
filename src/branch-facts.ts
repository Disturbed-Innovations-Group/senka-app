/**
 * Where this branch stands, told to the worker before it starts.
 *
 * A worker handed a task in a session whose branch already holds the answer
 * does not know it. Nothing in the task says "this was done on this branch two
 * hours ago", so it reads the code, finds the code does not match what the
 * task describes -- because the integration branch has moved on -- and
 * re-implements, or reads the same files over and over trying to reconcile
 * two versions of the truth. The stall guard (stall-guard.ts) catches the
 * circling; this removes the most common reason for it.
 *
 * So the daemon measures, read-only, before every turn and again at every
 * mid-run fold (agent-loop.ts -- a run an hour in needs the branch as it is
 * NOW; the fold keeps the stale block at the top, so each block carries the
 * time it was measured):
 *
 *   - which branch the folder is on, and which branch work merges into;
 *   - the branch's own commits (`git log <target>..HEAD`, first ten);
 *   - how far the integration branch has moved on (`rev-list HEAD..<target>`);
 *   - and ONLY when it has, which files a trial merge would conflict in
 *     (`merge-tree --write-tree`, which touches no working folder and no ref).
 *
 * Every figure that could not be measured is SAID as not measured, with the
 * reason -- never left out. A block that silently omits "main is 149 commits
 * ahead" reads exactly like one where main is not ahead at all.
 */

import { git, currentBranch, integrationBranch, commitsAhead } from './worktree.ts';

export interface BranchFacts {
  readonly dir: string;
  /** Null when git did not answer; 'detached' for a detached HEAD. */
  readonly branch: string | null;
  /** The integration branch (worktree.ts `integrationBranch`); null when git could not say. */
  readonly target: string | null;
  /** Commits on HEAD the target lacks; null when not measured. */
  readonly ahead: number | null;
  /** `git log --oneline <target>..HEAD -10`; null when not measured. */
  readonly log: readonly string[] | null;
  /** Commits on the target that HEAD lacks; null when not measured. */
  readonly behind: number | null;
  /**
   * Files a trial merge of the target into HEAD conflicts in. Empty: it merges
   * clean. Null: not measured -- see `conflictsWhy` (not needed when behind is 0).
   */
  readonly conflicts: readonly string[] | null;
  readonly conflictsWhy?: string;
  /** Set when the folder is not a git repository at all: nothing else applies. */
  readonly notRepo?: true;
  /** Set when the repository declares no integration branch and `target` is only the current one. */
  readonly targetGuessed?: true;
}

/**
 * Measure the branch facts of `dir`. Never throws; `signal` kills every git
 * child still running (deadline.ts `withDeadlineAbort`).
 */
export async function measureBranchFacts(dir: string, signal?: AbortSignal): Promise<BranchFacts> {
  const probe = await git(['rev-parse', '--is-inside-work-tree'], dir, signal);
  if (probe.code !== 0 && /not a git repository/i.test(probe.text)) {
    return { dir, branch: null, target: null, ahead: null, log: null, behind: null, conflicts: null, notRepo: true };
  }
  const [branch, target] = await Promise.all([
    currentBranch(dir, signal).catch(() => null),
    integrationBranch(dir, signal).catch(() => null),
  ]);
  if (target === null) {
    return { dir, branch, target, ahead: null, log: null, behind: null, conflicts: null, conflictsWhy: 'no integration branch could be read' };
  }
  // `integrationBranch` falls back to the CURRENT branch when the repository
  // declares none (no local development, no origin/HEAD). That is its last
  // resort, not a fact: "this IS the integration branch" said on a feature
  // branch would hide exactly the "already done here" this block exists for.
  if (target === branch) {
    const [dev, head] = await Promise.all([
      git(['rev-parse', '--verify', '--quiet', 'refs/heads/development'], dir, signal),
      git(['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD'], dir, signal),
    ]);
    if (dev.code !== 0 && head.code !== 0) {
      return { dir, branch, target, ahead: null, log: null, behind: null, conflicts: null, targetGuessed: true };
    }
  }
  const [ahead, logged, behindRaw] = await Promise.all([
    commitsAhead(dir, target, signal).catch(() => null),
    git(['log', '--oneline', '--no-decorate', `${target}..HEAD`, '-10'], dir, signal),
    git(['rev-list', '--count', `HEAD..${target}`], dir, signal),
  ]);
  // `git()` hands back stdout and stderr together: only lines shaped like a
  // commit (`<hash> <subject>`) are commits -- a warning is not one of them.
  const log = logged.code === 0 ? logged.text.split('\n').map((l) => l.trim()).filter((l) => /^[0-9a-f]{7,64}\s/.test(l)) : null;
  const n = behindRaw.code === 0 ? Number(behindRaw.text.trim()) : Number.NaN;
  const behind = Number.isFinite(n) ? n : null;

  // The trial merge only when there is something to merge: on a branch level
  // with its target it would answer "clean" at the cost of a tree write.
  if (behind === null) return { dir, branch, target, ahead, log, behind, conflicts: null, conflictsWhy: 'the distance from the target was not measured' };
  if (behind === 0) return { dir, branch, target, ahead, log, behind, conflicts: [] };
  // `--write-tree` writes objects into the object store and nothing else: no
  // index, no working folder, no ref moves. Exit 0 clean, 1 conflicted; any
  // other code is git failing, which is said rather than read as "clean".
  const trial = await git(['merge-tree', '--write-tree', '--name-only', '--no-messages', target, 'HEAD'], dir, signal);
  if (trial.code !== 0 && trial.code !== 1) {
    return { dir, branch, target, ahead, log, behind, conflicts: null, conflictsWhy: `git merge-tree failed (exit ${trial.code}): ${trial.text.split('\n')[0] ?? ''}`.trim() };
  }
  // First line is the tree id; the conflicted names follow, one per line. A
  // first line that is NOT a tree id means something (stderr) came first, and
  // a list read from that would name the wrong files as if measured.
  const out = trial.text.split('\n').map((l) => l.trim()).filter((l) => l !== '');
  if (!/^[0-9a-f]{40,64}$/.test(out[0] ?? '')) {
    return { dir, branch, target, ahead, log, behind, conflicts: null, conflictsWhy: 'git merge-tree answered in a shape that could not be read' };
  }
  const names = trial.code === 0 ? [] : [...new Set(out.slice(1))];
  return { dir, branch, target, ahead, log, behind, conflicts: names };
}

const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

/**
 * The block's first words, with the time it was measured. A fold keeps the
 * turn's FIRST message verbatim (compact.ts), so after one the model holds two
 * of these -- the stale one at the top and the fresh one in the summary. The
 * time is what tells them apart.
 */
const header = (at: Date): string => `BRANCH STATE FROM SENKA (measured ${at.toTimeString().slice(0, 8)}):`;

/**
 * The person's own words of a task the daemon put this block in front of
 * (`${block}\n\n${text}`, daemon.ts): the block's lines carry no blank line.
 */
export function withoutBranchBlock(task: string): string {
  if (!task.startsWith('BRANCH STATE FROM SENKA (')) return task;
  const at = task.indexOf('\n\n');
  return at < 0 ? task : task.slice(at + 2);
}

/**
 * The block prepended to the task, or null for a folder that is not a
 * repository (there is no branch to be wrong about, and a conversation in a
 * plain folder should not carry a paragraph about git).
 */
export function branchFactsText(f: BranchFacts, at: Date = new Date()): string | null {
  if (f.notRepo === true) return null;
  const on = f.branch === null ? 'on a branch git did not name (not measured)' : f.branch === 'detached' ? 'on a detached HEAD' : `on ${f.branch}`;
  const lines: string[] = [`${header(at)} folder ${f.dir} ${on}.`];
  if (f.target === null) {
    lines.push('The integration branch was not measured (git could not name one), so this branch\'s own commits are unknown.');
    return lines.join('\n');
  }
  const t = f.target;
  if (f.targetGuessed === true) {
    lines.push('No integration branch is declared here (no local development, no origin/HEAD), so this branch\'s own commits and its distance were not measured.');
    return lines.join('\n');
  }
  if (f.branch === t) {
    lines.push(`This IS the integration branch (${t}).`);
  } else if (f.ahead === null || f.log === null) {
    lines.push(`This branch's own commits were not measured (git did not answer ${t}..HEAD).`);
  } else if (f.ahead === 0) {
    lines.push(`This branch holds no commit ${t} does not have.`);
  } else {
    lines.push(`This branch holds ${plural(f.ahead, 'commit')} ${t} does not have${f.ahead > f.log.length ? ` (newest ${f.log.length} shown)` : ''}:`);
    for (const l of f.log) lines.push(`  ${l}`);
  }
  if (f.branch !== t) {
    if (f.behind === null) {
      lines.push(`How far ${t} has moved on was not measured.`);
    } else if (f.behind === 0) {
      lines.push(`${t} has no commit this branch lacks.`);
    } else {
      const trial =
        f.conflicts === null
          ? `a trial merge was not measured (${f.conflictsWhy ?? 'no reason given'})`
          : f.conflicts.length === 0
            ? 'a trial merge is clean'
            : `a trial merge conflicts in ${plural(f.conflicts.length, 'file')}: ${f.conflicts.slice(0, 12).join(', ')}${f.conflicts.length > 12 ? ', ...' : ''}`;
      lines.push(`${t} is ${plural(f.behind, 'commit')} ahead of this branch; ${trial}.`);
    }
  }
  if ((f.ahead ?? 0) > 0) lines.push('Read those commits before implementing; the task may already be done here.');
  return lines.join('\n');
}

/** The block when the measurement itself did not finish: said, never left out. */
export function branchFactsUnmeasured(dir: string, why: string, at: Date = new Date()): string {
  return `${header(at)} folder ${dir}: not measured (${why}). Check \`git log\` against the integration branch yourself before implementing.`;
}
