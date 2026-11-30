/**
 * The plan's proof (Faza 6), against a real repository, not a mock of git:
 *
 *   1. request, then refusal: the other repository is byte for byte the same
 *      before and after -- the inspection only reads;
 *   2. request, then approval: a new branch and a new folder exist, and no
 *      branch that existed before moved;
 *   3. a dirty repository: the worker is told what is unsaved, and none of it
 *      is moved or lost;
 *   4. the same repository spelled differently (case, slashes, Git Bash drive,
 *      a trailing slash, the 8.3 short name) is the same key -- and so the
 *      same worktree;
 *   5. another session, same repository: the grant lives in the first
 *      session's log and nowhere else.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { mkdtemp, readdir, readFile, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';

import { grantRepo, inspectRepo, ungrantRepo, type RepoFacts } from './repo-request.ts';
import { pathKey, underKey } from './path-key.ts';
import { Store } from './state.ts';

const SID = 'abcdef12-3456-7890-abcd-ef1234567890';

type G = (...args: string[]) => string;

function gitIn(dir: string): G {
  return (...args) => {
    const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8', env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } });
    return `${r.stdout ?? ''}${r.stderr ?? ''}`.trim();
  };
}

/** A repository on `main` with one commit, in its own temp parent (so `<repo>-wt` lands beside it). */
async function repo(prefix: string): Promise<{ dir: string; g: G }> {
  const parent = await mkdtemp(join(tmpdir(), prefix));
  const dir = join(parent, 'other');
  await mkdir(dir);
  const g = gitIn(dir);
  g('init', '-q', '-b', 'main');
  g('config', 'user.email', 't@t');
  g('config', 'user.name', 't');
  g('config', 'commit.gpgsign', 'false');
  // The test reads a checked-out file back byte for byte; the machine's
  // autocrlf must not rewrite it on the way out.
  g('config', 'core.autocrlf', 'false');
  await writeFile(join(dir, 'a.txt'), 'one\n', 'utf8');
  g('add', 'a.txt');
  g('commit', '-qm', 'first');
  return { dir, g };
}

/** Every file under `dir` (the .git folder included) by content hash, plus what git says. Byte for byte. */
async function snapshot(dir: string, g: G): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const walk = async (d: string, rel: string): Promise<void> => {
    for (const e of await readdir(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      const r = rel === '' ? e.name : `${rel}/${e.name}`;
      if (e.isDirectory()) await walk(p, r);
      else if (e.isFile()) out[r] = createHash('sha256').update(await readFile(p)).digest('hex');
    }
  };
  await walk(dir, '');
  out['$status'] = g('status', '--porcelain');
  out['$refs'] = g('for-each-ref');
  out['$stash'] = g('stash', 'list');
  out['$worktrees'] = g('worktree', 'list', '--porcelain');
  return out;
}

/** A dirty repository: a modified tracked file, an untracked one, a stash. */
async function dirtyRepo(prefix: string): Promise<{ dir: string; g: G }> {
  const r = await repo(prefix);
  await writeFile(join(r.dir, 'a.txt'), 'changed\n', 'utf8');
  r.g('stash', 'push', '-q', '-m', 'parked');
  await writeFile(join(r.dir, 'a.txt'), 'changed again\n', 'utf8');
  await writeFile(join(r.dir, 'new.txt'), 'untracked\n', 'utf8');
  // One `status` before the snapshot, so the index refresh that a first
  // status may do is not mistaken for the inspection writing.
  r.g('status', '--porcelain');
  return r;
}

async function facts(dir: string, why = 'the merge queue fix lives there'): Promise<RepoFacts> {
  const f = await inspectRepo(dir, why, { base: tmpdir(), sessionId: SID });
  assert.ok(!('error' in f), 'error' in f ? f.error : '');
  return f;
}

test('1. a request that is refused leaves the other repository byte for byte as it was', async () => {
  const r = await dirtyRepo('senka-rr-refuse-');
  const before = await snapshot(r.dir, r.g);
  const f = await facts(r.dir);
  // The refusal is the owner pressing "no": nothing more runs. What ran is
  // the inspection, which must have read only.
  const after = await snapshot(r.dir, r.g);
  assert.deepEqual(after, before, 'the inspection changed nothing in the repository, its .git included');
  assert.deepEqual([...f.dirty].sort(), ['a.txt', 'new.txt']);
  assert.equal(f.stashes, 1);
  assert.equal(f.checkedOut, 'main');
  assert.equal(f.upstream, null, 'no remote, so nothing to say about pushes');
  assert.equal(f.branch, 'wip/session-abcdef12');
  assert.equal(f.branchTaken, null);
  assert.equal(basename(f.dir), 'session-abcdef12');
  assert.equal(basename(dirname(f.dir)), `${basename(f.top)}-wt`, 'beside the repository, like the session\'s own worktree');
  assert.equal(f.start, 'main', 'from the integration branch, by name');
});

test('2. an approval makes a new branch and a new folder, and no existing branch moves', async () => {
  const r = await dirtyRepo('senka-rr-grant-');
  r.g('branch', 'feat/x');
  const refsBefore = r.g('for-each-ref');
  const headBefore = r.g('rev-parse', 'HEAD');
  const statusBefore = r.g('status', '--porcelain');
  const f = await facts(r.dir);

  const made = await grantRepo(f);
  assert.equal(made.branch, 'wip/session-abcdef12');
  assert.equal(pathKey(made.dir, tmpdir()), pathKey(f.dir, tmpdir()));
  const wt = gitIn(made.dir);
  assert.equal(wt('rev-parse', '--abbrev-ref', 'HEAD'), 'wip/session-abcdef12', 'the folder is a checkout of the new branch');
  assert.equal(wt('rev-parse', 'HEAD'), headBefore, 'started from main\'s tip');
  assert.equal(await readFile(join(made.dir, 'a.txt'), 'utf8'), 'one\n', 'the worktree holds the committed file, not the dirty copy');

  // Every ref that existed before is exactly where it was; one ref is new.
  const refsAfter = r.g('for-each-ref').split('\n');
  for (const line of refsBefore.split('\n')) assert.ok(refsAfter.includes(line), `unchanged: ${line}`);
  assert.equal(refsAfter.length, refsBefore.split('\n').length + 1, 'exactly one new ref');
  assert.ok(refsAfter.some((l) => l.endsWith('refs/heads/wip/session-abcdef12')));
  // The main checkout did not move and its unsaved work is still there.
  assert.equal(r.g('rev-parse', 'HEAD'), headBefore);
  assert.equal(r.g('rev-parse', '--abbrev-ref', 'HEAD'), 'main', 'no branch switch in the main checkout');
  assert.equal(r.g('status', '--porcelain'), statusBefore, 'the dirty files are exactly as they were');
  assert.equal(await readFile(join(r.dir, 'a.txt'), 'utf8'), 'changed again\n');
  assert.equal(r.g('stash', 'list').split('\n').length, 1, 'the stash is still there');

  // Undo (the daemon's path when the record cannot be written) takes both away.
  assert.equal(await ungrantRepo(f), null);
  assert.ok(!r.g('for-each-ref').includes('wip/session-abcdef12'));
});

test('3. a dirty repository: what is unsaved is read, and nothing of it is moved or lost', async () => {
  const r = await dirtyRepo('senka-rr-dirty-');
  const before = await snapshot(r.dir, r.g);
  const f = await facts(r.dir, 'needs the shared helper');
  assert.ok(f.dirty.some((d) => d.includes('a.txt')) && f.dirty.some((d) => d.includes('new.txt')), 'the unsaved files are read');
  assert.equal(f.dirty.length, 2);
  assert.equal(f.why, 'needs the shared helper');
  assert.equal(f.branch, 'wip/session-abcdef12');
  assert.equal(f.stashes, 1);
  assert.deepEqual(await snapshot(r.dir, r.g), before, 'reading moved nothing');
  assert.equal(await readFile(join(r.dir, 'new.txt'), 'utf8'), 'untracked\n');
});

test('3b. a branch that already exists is said, and the session gets the next name', async () => {
  const r = await repo('senka-rr-taken-');
  r.g('branch', 'wip/session-abcdef12');
  const f = await facts(r.dir);
  assert.equal(f.branchTaken, 'wip/session-abcdef12');
  assert.equal(f.branch, 'wip/session-abcdef12-2');
});

test('3c. refusals are values: no folder, not a repository, the session\'s own repository', async () => {
  const nowhere = join(tmpdir(), 'senka-rr-nowhere-does-not-exist');
  const none = await inspectRepo(nowhere, 'x', { base: tmpdir(), sessionId: SID });
  assert.ok('error' in none && /no folder/.test(none.error));
  const plain = await mkdtemp(join(tmpdir(), 'senka-rr-plain-'));
  const notRepo = await inspectRepo(plain, 'x', { base: tmpdir(), sessionId: SID });
  assert.ok('error' in notRepo && /not inside a git repository/.test(notRepo.error));
  const r = await repo('senka-rr-own-');
  const own = await inspectRepo(r.dir, 'x', { base: tmpdir(), sessionId: SID, ownRepo: pathKey(r.dir, tmpdir()) });
  assert.ok('error' in own && /this session's own repository/.test(own.error));
  const empty = await inspectRepo('   ', 'x', { base: tmpdir(), sessionId: SID });
  assert.ok('error' in empty);
});

test('3d. who else works there is told, and a failing lookup is said rather than read as nobody', async () => {
  const r = await repo('senka-rr-held-');
  const held = await inspectRepo(r.dir, 'x', { base: tmpdir(), sessionId: SID, heldBy: async () => ['„Topaz refund” (11111111)'] });
  assert.ok(!('error' in held));
  assert.deepEqual(held.heldBy, ['„Topaz refund” (11111111)']);
  const broken = await inspectRepo(r.dir, 'x', { base: tmpdir(), sessionId: SID, heldBy: async () => { throw new Error('store locked'); } });
  assert.ok(!('error' in broken));
  assert.match(broken.heldBy[0] ?? '', /could not be measured: Error: store locked/);
});

test('4. the same repository spelled differently is the same key, so the same approval', async () => {
  const r = await repo('senka-rr-spell-');
  const real = realpathSync.native(r.dir);
  const base = tmpdir();
  const keys = new Set<string>();
  keys.add(pathKey(r.dir, base));
  keys.add(pathKey(real, base));
  keys.add(pathKey(`${r.dir}${process.platform === 'win32' ? '\\' : '/'}`, base, {}));
  keys.add(pathKey(r.dir.replace(/\\/g, '/'), base));
  keys.add(pathKey(`${r.dir.replace(/\\/g, '/')}/`, base));
  if (process.platform === 'win32') {
    keys.add(pathKey(r.dir.toUpperCase(), base));
    keys.add(pathKey(r.dir.toLowerCase(), base));
    // Git Bash: /c/Users/... for C:\Users\...
    const drive = real[0]!.toLowerCase();
    keys.add(pathKey(`/${drive}/${real.slice(3).replace(/\\/g, '/')}`, base));
  }
  assert.equal(keys.size, 1, `one key for every spelling: ${[...keys].join(' | ')}`);
  const key = [...keys][0]!;
  assert.ok(!key.includes('\\') && !key.endsWith('/'), key);
  if (process.platform === 'win32') assert.equal(key, key.toLowerCase());
  assert.ok(!/~/.test(key), 'an 8.3 short name is expanded');

  // The inspection keys the MAIN CHECKOUT, whatever folder inside it was named.
  const inner = join(r.dir, 'sub');
  await mkdir(inner);
  const a = await inspectRepo(r.dir.replace(/\\/g, '/'), 'x', { base, sessionId: SID });
  const b = await inspectRepo(inner, 'x', { base, sessionId: SID });
  assert.ok(!('error' in a) && !('error' in b));
  assert.equal(a.key, key);
  assert.equal(b.key, key, 'a sub-folder names the same repository');
  // ...and a different repository is a different key.
  const other = await repo('senka-rr-spell2-');
  const c = await inspectRepo(other.dir, 'x', { base, sessionId: SID });
  assert.ok(!('error' in c));
  assert.notEqual(c.key, key);
  assert.ok(!underKey(key, c.key));
});

test('5. another session, same repository: the grant is in the first session\'s log and nowhere else', async () => {
  const r = await repo('senka-rr-other-');
  const f = await facts(r.dir);
  const store = new Store(await mkdtemp(join(tmpdir(), 'senka-rr-state-')));
  const a = await store.create('first', tmpdir(), []);
  const b = await store.create('second', tmpdir(), []);
  // Only the session the grant was made for widens.
  await store.append(a, { t: 'repo', at: new Date().toISOString(), repo: f.top, dir: f.dir, branch: f.branch });
  assert.deepEqual((await store.load(a))?.repos, [{ repo: f.top, dir: f.dir, branch: f.branch }]);
  assert.deepEqual((await store.load(b))?.repos, []);
});
