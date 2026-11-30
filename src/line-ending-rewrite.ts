import { git } from './worktree.ts';

const MIN_REWRITTEN_LINES = 200;
const MAX_MEANINGFUL_SHARE = 0.1;

export interface LineEndingRewrite {
  readonly files: readonly {
    readonly path: string;
    readonly changed: number;
    readonly meaningful: number;
  }[];
}

function numstat(text: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const line of text.split('\n')) {
    const [added, removed, path] = line.split('\t');
    if (path === undefined) continue;
    const a = Number(added);
    const r = Number(removed);
    if (Number.isFinite(a) && Number.isFinite(r)) out.set(path, a + r);
  }
  return out;
}

/**
 * Find a large rewrite that disappears when only end-of-line whitespace is
 * ignored. `head=null` includes the worktree; a ref checks a queued branch.
 */
export async function lineEndingRewrite(
  dir: string,
  target: string,
  head: string | null,
): Promise<LineEndingRewrite | null> {
  const against = head ?? 'HEAD';
  const base = await git(['merge-base', target, against], dir);
  if (base.code !== 0 || base.text.trim() === '') return null;
  const range = head === null ? base.text.trim() : `${base.text.trim()}..${head}`;
  const common = ['diff', '--text', '--no-renames', '--numstat'];
  const [all, meaningful] = await Promise.all([
    git([...common, range], dir),
    git([...common, '--ignore-space-at-eol', range], dir),
  ]);
  if (all.code !== 0 || meaningful.code !== 0) return null;

  const withoutEndings = numstat(meaningful.text);
  const files = [...numstat(all.text)]
    .map(([path, changed]) => ({ path, changed, meaningful: withoutEndings.get(path) ?? 0 }))
    .filter(({ changed, meaningful: real }) =>
      changed >= MIN_REWRITTEN_LINES &&
      real <= changed * MAX_MEANINGFUL_SHARE &&
      changed - real >= MIN_REWRITTEN_LINES,
    );
  return files.length === 0 ? null : { files };
}

export function lineEndingRewriteMessage(issue: LineEndingRewrite): string {
  const files = issue.files
    .slice(0, 3)
    .map((f) => `${f.path}: ${f.changed} changed lines, ${f.meaningful} after ignoring line endings`)
    .join('; ');
  return (
    `not queued: this branch appears to rewrite line endings rather than code (${files}). ` +
    'Restore those files from the branch base, reapply only the intended edits, then run proof and submit the branch again.'
  );
}
