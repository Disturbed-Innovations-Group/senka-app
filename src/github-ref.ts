/**
 * A GitHub pull request or issue as the owner pastes it, and the sessions
 * linked to it (docs/PLAN-github-pr-i-issue.md, part 14; Claude Code
 * --from-pr). Local and read-only: nothing here calls GitHub or runs work.
 * The text is untrusted; nothing parsed here goes into a shell or a URL.
 */
const REPO = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;

export interface GithubRef {
  /** "owner/name", or null for a bare "#123". */
  readonly repo: string | null;
  readonly number: number;
  readonly kind?: 'pr' | 'issue';
}

export interface GithubLink {
  readonly repo: string;
  readonly number: number;
  readonly kind: 'pr' | 'issue';
  readonly role: 'reviewed' | 'opened' | 'from-issue';
}

const num = (s: string): number | null => {
  const n = Number(s);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
};
const repoOk = (r: string): boolean => REPO.test(r) && !r.split('/').some((p) => p === '.' || p === '..');

export function githubRepoFromRemote(remote: string): string | null {
  const match = /^(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([^/]+\/[^/]+)$/i.exec(remote);
  const repo = match?.[1]?.replace(/\.git$/i, '');
  return repo !== undefined && repoOk(repo) ? repo.toLowerCase() : null;
}

/** "#123", "123", "owner/repo#123", "owner/repo/pull/123", a github.com pull or issues URL; anything else null. */
export function parseGithubRef(text: string): GithubRef | null {
  const t = text.trim();
  let m = /^#?(\d{1,9})$/.exec(t);
  if (m) {
    const n = num(m[1]!);
    return n === null ? null : { repo: null, number: n };
  }
  m = /^([^\s#/]+\/[^\s#/]+)#(\d{1,9})$/.exec(t);
  if (m && repoOk(m[1]!)) {
    const n = num(m[2]!);
    return n === null ? null : { repo: m[1]!, number: n };
  }
  m = /^(?:https?:\/\/(?:www\.)?github\.com\/)?([^\s/]+\/[^\s/]+)\/(pull|issues)\/(\d{1,9})(?:[/?#].*)?$/.exec(t);
  if (m && repoOk(m[1]!) && (t.startsWith('http') ? /^https?:\/\/(www\.)?github\.com\//.test(t) : true)) {
    const n = num(m[3]!);
    return n === null ? null : { repo: m[1]!, number: n, kind: m[2] === 'pull' ? 'pr' : 'issue' };
  }
  return null;
}

/** The pull request a successful `gh pr create` printed, or null; only a github.com pull URL counts. */
export function githubLinkFromOutput(out: string): { repo: string; number: number } | null {
  const m = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/(\d{1,9})[ \t\r]*$/m.exec(out);
  if (m === null || !repoOk(m[1]!)) return null;
  const n = num(m[2]!);
  return n === null ? null : { repo: m[1]!, number: n };
}

/** The links a session's log holds, and -- for a cloud review made before links were recorded -- the one its title names. */
export function linksOf(records: readonly { readonly t: string }[], legacyReviewTitle?: string): GithubLink[] {
  const out: GithubLink[] = [];
  for (const r of records) {
    if (r.t !== 'github') continue;
    const g = r as unknown as GithubLink;
    if (!out.some((o) => o.repo === g.repo && o.number === g.number && o.kind === g.kind)) out.push({ repo: g.repo, number: g.number, kind: g.kind, role: g.role });
  }
  if (out.length === 0) {
    const m = /^(?:☁|⇄) Review ([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d{1,9})$/.exec(legacyReviewTitle ?? '');
    const n = m ? num(m[2]!) : null;
    if (m && n !== null && repoOk(m[1]!)) out.push({ repo: m[1]!, number: n, kind: 'pr', role: 'reviewed' });
  }
  return out;
}

export function matchesGithubRef(link: GithubLink, ref: GithubRef): boolean {
  return link.number === ref.number
    && (ref.repo === null || link.repo.toLowerCase() === ref.repo.toLowerCase())
    && (ref.kind === undefined || link.kind === ref.kind);
}

/** Sessions linked to the ref; a bare "#123" matches the number in any repository (the rail narrows by its repo filter). */
export function sessionsForRef<T extends { readonly github?: readonly GithubLink[] }>(sessions: readonly T[], ref: GithubRef): T[] {
  return sessions.filter((s) => (s.github ?? []).some((g) => matchesGithubRef(g, ref)));
}
