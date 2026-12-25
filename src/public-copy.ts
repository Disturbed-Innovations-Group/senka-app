/**
 * The public copy: the part of this repository anyone may see, and the check
 * that nothing secret rides along with it (owner, 2026-11-29).
 *
 * Senka is developed in a private repository; what people install comes from a
 * second, public one that holds a SNAPSHOT of the production branch -- one
 * commit per release, never the private history (2,694 commits nobody has read
 * for secrets). This module makes that snapshot and reads every file of it:
 *
 *   node --experimental-strip-types src/public-copy.ts [--ref main] [--out <new folder>]
 *                                        [--push <public repository> [--accept-listed]]
 *
 * Exit 0: nothing secret found. Exit 1: a secret, or a file that should never
 * be in a repository -- nothing may be published from that snapshot. Personal
 * details and network addresses are LISTED, not refused: a Supabase project
 * URL has to ship, a home folder in a test is harmless, and which of the rest
 * may be public is the owner's call.
 *
 * Without `--push` it only writes into `--out`. With it, a snapshot with no
 * secret becomes one commit on top of that repository's `main` (publish) --
 * unless it lists a personal detail or an address that repository does not
 * show yet: those wait for `--accept-listed`, the owner's word that he looked.
 * Ship it runs this after it pushed `main` to the private origin (daemon.ts
 * publishPublicCopy), in a repository that names its public repository in
 * config/public-copy.json -- the owner's Senka only: that file is left out of
 * every copy, so a colleague's ship it never tries. It never passes
 * --accept-listed: a new personal detail stops the ship until the owner looked.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { gitBin } from './git-bin.ts';

/**
 * What never goes into the public copy. A trailing slash is a folder.
 *  - Working material that is not Senka's code: renders, scenes, drafts, a
 *    session's scratch files, the owner's own creative method.
 *  - The owner's server side (the approved plan, 2026-11-29): what is deployed
 *    to the team's cloud and his servers, and the scripts that set those up. No
 *    Senka on a person's computer reads any of it (the one file that is read
 *    there is PUBLIC_KEEP); the tests that read it run in the private
 *    repository, where the proof is.
 * Code that runs on a person's computer is never listed here -- the Stvorio
 * parts included ("sve ide", owner) -- and a secret is not excluded, it is
 * REFUSED.
 */
export const PUBLIC_EXCLUDE: readonly string[] = [
  '.senka-tmp/',
  '.scratch/',
  '.impeccable/',
  'tmp-frames/',
  'cheese-blocking/',
  'storyboard/',
  '.claude/skills/hypergram-animation/',
  'scenariji_v2.md',
  'storm_prompt.txt',
  'trigger_scatter.ps1',
  'cloud/',
  'Dockerfile',
  'Dockerfile.hub',
  '.dockerignore',
  'fly.toml',
  'scripts/fly-secrets.ps1',
  'scripts/gateway-secrets.ps1',
  'scripts/slack-gateway-secrets.ps1',
  'scripts/github-app-setup.ps1',
  // With these gone a copy has no team hub to refresh at its own ship it (daemon.ts looks for hub-deploy.sh).
  'scripts/hub-deploy.sh',
  'scripts/hub-update.sh',
  // Where the owner's ship it publishes: a copy that carried it would try to publish too.
  'config/public-copy.json',
  // The owner's own repositories and their folders; without the file a copy simply has no preview (preview-serve.ts, ENOENT).
  'config/previews.json',
  // A shortened copy of the owner's own general rules (personal; only his Senka reads it, knowledge.ts shortRulesFile).
  'config/senka-rules.md',
  // The owner's own to-do work log (the System > TODO max playbook writes it): working material, not Senka's code.
  'docs/todo-max.md',
];

export const PUBLIC_COPY_CONFIG = 'config/public-copy.json';

/** The public repository ship it publishes this one to, or null when the repository names none. A file that names it badly is an error, never a quiet skip. */
export function publicCopyUrl(repo: string): string | null {
  const file = join(repo, PUBLIC_COPY_CONFIG);
  if (!existsSync(file)) return null;
  const url = (JSON.parse(readFileSync(file, 'utf8')) as { url?: unknown }).url;
  if (typeof url !== 'string' || !/^https:\/\/\S+$/.test(url)) throw new Error(`${PUBLIC_COPY_CONFIG}: "url" must be an https address`);
  return url;
}

/** Inside an excluded folder, yet run on a person's own computers: the check worker their Linux box installs (scripts/install-linux-box.ps1). */
const PUBLIC_KEEP: readonly string[] = ['cloud/verify/worker.mjs'];

export function isExcluded(path: string, exclude: readonly string[] = PUBLIC_EXCLUDE): boolean {
  return !PUBLIC_KEEP.includes(path) && exclude.some((e) => (e.endsWith('/') ? path.startsWith(e) : path === e));
}

export interface Finding {
  readonly file: string;
  /** 1-based; 0 for a finding about the file itself. */
  readonly line: number;
  readonly kind: 'secret' | 'personal' | 'address';
  readonly rule: string;
}

/** Vendor formats precise enough to refuse on sight. A value is never printed: the rule and the line are. */
const SECRETS: readonly (readonly [string, RegExp])[] = [
  ['private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['GitHub token', /\b(gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{40,})/],
  ['model vendor key (sk-)', /\bsk-(ant-|proj-|or-)?[A-Za-z0-9_-]{32,}/],
  ['Supabase secret key', /\bsb_secret_[A-Za-z0-9_-]{20,}/],
  ['Supabase access token', /\bsbp_[a-f0-9]{40}\b/],
  ['Google API key', /\bAIza[0-9A-Za-z_-]{35}\b/],
  ['AWS access key', /\bAKIA[0-9A-Z]{16}\b/],
  ['Slack token', /\bxox[baprs]-[A-Za-z0-9-]{10,}/],
  ['Stripe live key', /\b[sr]k_live_[A-Za-z0-9]{20,}/],
  ['Netlify token', /\bnfp_[A-Za-z0-9]{36,}/],
  ['Fly token', /\bFlyV1 fm[12]_[A-Za-z0-9+/=_-]{20,}/],
  ['Tailscale key', /\btskey-[a-z]+-[A-Za-z0-9-]{20,}/],
];

/** Files that have no business in a repository, whatever they hold. */
const SECRET_FILES = /(^|\/)(\.env(\.(?!example$)[^/]*)?|vault\.dpapi\.json|keys[^/]*\.enc\.json|id_(rsa|ed25519|ecdsa))$|\.(pem|p12|pfx)$/;

const JWT = /\beyJ[A-Za-z0-9_-]{8,}\.(eyJ[A-Za-z0-9_-]{8,})\.[A-Za-z0-9_-]{8,}/g;
const HOME = /\b[A-Za-z]:[\\/]{1,2}Users[\\/]{1,2}([A-Za-z0-9._-]+)|\/(?:home|Users)\/([A-Za-z0-9._-]+)\//g;
/** Home folders that name nobody. */
const NOBODY = /^(you|me|user|users|name|username|owner|someone|public|default|shared|runner|runneradmin|node|root|app|x|a|b|alice|bob|test|tester|ci|korisnik|korisn)$/i;
const EMAIL = /[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+\.)+[A-Za-z]{2,}/g;
/** Addresses that are nobody's: reserved test and example domains, bot and no-reply senders. */
const NOBODY_MAIL = /(\.test|\.example|\.invalid|\.local|example\.(com|org|net)|noreply\.[a-z.]+|users\.noreply\.github\.com|anthropic\.com)$|^(noreply|no-reply|git)@/i;
const IPV4 = /\b(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\b/g;
const HOSTS = /\b[a-z0-9-]+(\.[a-z0-9-]+)*\.(ts\.net|fly\.dev|netlify\.app)\b/gi;

/** A JWT's `role`, or null when it is not a JWT with a JSON payload. */
function jwtRole(payload: string): string | null {
  try {
    const p = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { role?: unknown };
    return typeof p.role === 'string' ? p.role : '';
  } catch {
    return null;
  }
}

/** A machine or a server, not documentation: public and Tailscale (100.64/10) addresses; never loopback, LAN examples or versions. */
function realAddress(a: number, b: number, c: number, d: number): boolean {
  if ([a, b, c, d].some((n) => n > 255)) return false;
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
  if ((a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 169 && b === 254)) return false;
  if ((a === 192 && b === 0 && c === 2) || (a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113)) return false;
  // Version-like quads (1.2.3.4, 2.1.280.0) are what the code is full of; a real host rarely starts that low.
  return a >= 20;
}

/** Every finding in one file's text. Pure: the same text gives the same answer anywhere. */
export function scanText(file: string, text: string): Finding[] {
  const out: Finding[] = [];
  const add = (line: number, kind: Finding['kind'], rule: string): void => {
    if (!out.some((f) => f.line === line && f.rule === rule)) out.push({ file, line, kind, rule });
  };
  text.split('\n').forEach((l, i) => {
    const n = i + 1;
    for (const [rule, re] of SECRETS) if (re.test(l)) add(n, 'secret', rule);
    for (const m of l.matchAll(JWT)) {
      const role = jwtRole(m[1]!);
      // The anon key is made to ship in clients; anything else signed is not.
      if (role !== null && role !== 'anon') add(n, 'secret', role === 'service_role' ? 'Supabase service-role key' : 'signed token (JWT)');
    }
    for (const m of l.matchAll(HOME)) if (!NOBODY.test(m[1] ?? m[2] ?? '')) add(n, 'personal', `home folder of "${m[1] ?? m[2]}"`);
    for (const m of l.matchAll(EMAIL)) if (!NOBODY_MAIL.test(m[0])) add(n, 'personal', 'email address');
    for (const m of l.matchAll(IPV4)) if (realAddress(Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4]))) add(n, 'address', 'network address');
    for (const m of l.matchAll(HOSTS)) add(n, 'address', `host on ${m[2]}`);
  });
  return out;
}

function git(repo: string, args: readonly string[], opts: { env?: NodeJS.ProcessEnv; input?: string } = {}): string {
  const r = spawnSync(gitBin(), ['-C', repo, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...(opts.env ? { env: opts.env } : {}), ...(opts.input !== undefined ? { input: opts.input } : {}) });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${(r.stderr || r.error?.message || '').trim()}`);
  return r.stdout;
}

/**
 * Write `ref`'s files, minus the excluded ones, into `out` (a folder that does
 * not exist yet). Through an index of its own: the repository's index, work
 * tree and branches are not touched, and an excluded file never reaches disk.
 * `tree` is those same files as a git tree: what publish() commits is exactly
 * what was written here and read by the scan.
 */
export function exportTree(repo: string, ref: string, out: string, exclude: readonly string[] = PUBLIC_EXCLUDE): { files: number; excluded: number; tree: string } {
  const all = git(repo, ['ls-tree', '-r', '--name-only', '-z', ref]).split('\0').filter((p) => p !== '');
  const dropped = all.filter((p) => isExcluded(p, exclude));
  const scratch = mkdtempSync(join(tmpdir(), 'senka-public-index-'));
  try {
    const env = { ...process.env, GIT_INDEX_FILE: join(scratch, 'index') };
    git(repo, ['read-tree', ref], { env });
    if (dropped.length > 0) git(repo, ['update-index', '--force-remove', '-z', '--stdin'], { env, input: dropped.join('\0') + '\0' });
    git(repo, ['checkout-index', '-a', `--prefix=${resolve(out).replace(/\\/g, '/')}/`], { env });
    return { files: all.length - dropped.length, excluded: dropped.length, tree: git(repo, ['write-tree'], { env }).trim() };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * Read every file under `dir` -- the ones that are not text too. A key inside
 * a picture is still a key, and one stray byte makes git call a source file
 * binary: nothing is judged by its name alone.
 */
export function scanTree(dir: string): Finding[] {
  const out: Finding[] = [];
  const walk = (rel: string): void => {
    for (const name of readdirSync(join(dir, rel))) {
      const path = rel === '' ? name : `${rel}/${name}`;
      if (statSync(join(dir, path)).isDirectory()) {
        walk(path);
        continue;
      }
      if (SECRET_FILES.test(path)) out.push({ file: path, line: 0, kind: 'secret', rule: 'a file that must not be in a repository' });
      out.push(...scanText(path, readFileSync(join(dir, path), 'utf8')));
    }
  };
  walk('');
  return out;
}

/** A git call that talks to the public repository: never a sign-in window or a prompt -- a missing sign-in is an error to read, not a hang. */
function remote(repo: string, args: readonly string[]): string {
  return git(repo, ['-c', 'credential.interactive=never', ...args], { env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
}

/** The commit the public repository's `main` is at -- fetched, so it can be read and built on here -- or null while that repository is empty. */
export function publicTip(repo: string, url: string): string | null {
  const tip = remote(repo, ['ls-remote', url, 'refs/heads/main']).split(/\s+/)[0] ?? '';
  if (tip === '') return null;
  remote(repo, ['fetch', '--quiet', '--no-tags', '--no-write-fetch-head', url, 'refs/heads/main']);
  return tip;
}

/** Who the public commits are by: the git identity of whoever runs this (a private e-mail address) never travels. */
const PUBLISHER = { GIT_AUTHOR_NAME: 'Senka', GIT_AUTHOR_EMAIL: 'senka@noreply.invalid', GIT_COMMITTER_NAME: 'Senka', GIT_COMMITTER_EMAIL: 'senka@noreply.invalid' };

/**
 * Put `tree` (exportTree's) on the public repository's `main` as ONE commit on
 * top of `tip` (publicTip's). No private commit travels: the new commit's only
 * ancestors are earlier publications. And because every release is a child of
 * the last, an installed copy updates by a plain fast-forward, with no sign-in
 * (self-update.ts). Never forced: a `main` that moved since `tip` was read
 * refuses the push. Null when `tip` already holds exactly this copy.
 */
/** What ship it says of a `--push` run (daemon.ts publishPublicCopy): only exit 0 is published. */
export function pushVerdict(code: number, out: string): { ok: true; said: string; commit: string | null } | { ok: false; said: string } {
  const lines = out.split(/\r?\n/);
  if (code === 0) {
    const commit = /^PUBLIC_COMMIT ([0-9a-f]{40})\r?$/m.exec(out)?.[1] ?? null;
    return { ok: true, said: `public copy ${lines.find((l) => l.startsWith('published')) ?? 'published'}`, commit };
  }
  const verdict = lines.filter((l) => /^(published|NOT PUBLISHED|VERDICT)/.test(l)).join(' | ') || lines.slice(-3).join(' | ');
  return { ok: false, said: `the public copy was NOT published (exit ${code}): ${verdict.slice(0, 600)}` };
}

export function publish(repo: string, tree: string, url: string, tip: string | null, message: string): string | null {
  if (tip !== null && git(repo, ['rev-parse', `${tip}^{tree}`]).trim() === tree) return null;
  const commit = git(repo, ['commit-tree', tree, ...(tip !== null ? ['-p', tip] : []), '-m', message], { env: { ...process.env, ...PUBLISHER } }).trim();
  remote(repo, ['push', '--quiet', url, `${commit}:refs/heads/main`]);
  return commit;
}

/**
 * The personal details and addresses in `now` that `before` (the copy already
 * public) does not have: by file and rule, counted, never by value. What is
 * public was accepted when it was published; anything more waits for the owner.
 * shortcut: one detail swapped for another in the same file is not noticed (same file, rule and count); compare a hash of the value if that ever matters.
 */
export function newlyListed(now: readonly Finding[], before: readonly Finding[]): string[] {
  const count = (list: readonly Finding[]): Map<string, number> => {
    const m = new Map<string, number>();
    for (const f of list) if (f.kind !== 'secret') m.set(`${f.file}  ${f.rule}`, (m.get(`${f.file}  ${f.rule}`) ?? 0) + 1);
    return m;
  };
  const had = count(before);
  return [...count(now)].filter(([k, n]) => n > (had.get(k) ?? 0)).map(([k]) => k).sort();
}

function main(argv: readonly string[]): number {
  const arg = (name: string): string | undefined => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const ref = arg('--ref') ?? 'main';
  const out = arg('--out') ?? mkdtempSync(join(tmpdir(), 'senka-public-'));
  const repo = process.cwd();
  const commit = git(repo, ['rev-parse', '--short', ref]).trim();
  const made = exportTree(repo, ref, join(out, 'senka'));
  const found = scanTree(join(out, 'senka'));
  const of = (kind: Finding['kind']): Finding[] => found.filter((f) => f.kind === kind);
  console.log(`public copy of ${ref} (${commit}): ${made.files} files written to ${join(out, 'senka')}, ${made.excluded} left out`);
  console.log('history: none -- the copy is one snapshot, the private commits are not in it');
  for (const kind of ['secret', 'personal', 'address'] as const) {
    const list = of(kind);
    const files = new Set(list.map((f) => f.file));
    console.log(`${kind}: ${list.length} finding(s) in ${files.size} file(s)`);
    const byRule = new Map<string, number>();
    for (const f of list) byRule.set(f.rule, (byRule.get(f.rule) ?? 0) + 1);
    for (const [rule, n] of [...byRule].sort((a, b) => b[1] - a[1])) console.log(`  ${n} x ${rule}`);
    // Where, never what: a line number is enough to find it, and the value stays out of the log.
    for (const f of kind === 'secret' ? list : []) console.log(`  ${f.file}:${f.line}  ${f.rule}`);
    if (kind !== 'secret') for (const file of [...files].sort()) console.log(`  ${file}`);
  }
  const secrets = of('secret').length;
  console.log(secrets === 0 ? 'VERDICT: no secret found -- personal details and addresses above are the owner\'s to look at before the first publication' : `VERDICT: ${secrets} secret(s) -- nothing may be published from this snapshot`);
  if (!argv.includes('--push') || secrets > 0) return secrets === 0 ? 0 : 1;
  const url = arg('--push');
  if (url === undefined || url.startsWith('--')) {
    // Never a quiet "nothing was pushed": asked to publish and not told where is an error.
    console.log('NOT PUBLISHED: --push needs the address of the public repository');
    return 1;
  }

  const tip = publicTip(repo, url);
  let before: Finding[] = [];
  if (tip !== null) {
    // What the public repository shows today, read the same way.
    exportTree(repo, tip, join(out, 'public-now'), []);
    before = scanTree(join(out, 'public-now'));
  }
  const added = newlyListed(found, before);
  if (added.length > 0 && !argv.includes('--accept-listed')) {
    console.log(`NOT PUBLISHED: ${added.length} place(s) with a personal detail or an address that ${url} does not show yet -- look at them, then run again with --accept-listed`);
    for (const a of added) console.log(`  ${a}`);
    return 1;
  }
  const published = publish(repo, made.tree, url, tip, `Senka ${commit}`);
  console.log(`PUBLIC_COMMIT ${published ?? tip}`);
  console.log(published === null ? `published: nothing new -- ${url} already holds this copy` : `published: ${published.slice(0, 7)} ${tip === null ? 'as the first publication' : `on top of ${tip.slice(0, 7)}`} at ${url}`);
  return 0;
}

// Compared the way cloud-worker.ts does: a drive letter's case must not turn the check into a silent exit 0.
if (process.argv[1] !== undefined && resolve(fileURLToPath(import.meta.url)).toLowerCase() === resolve(process.argv[1]).toLowerCase()) process.exit(main(process.argv.slice(2)));
