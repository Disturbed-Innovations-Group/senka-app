/**
 * A commit without a fresh proof is refused at commit time.
 *
 * These run the REAL canonical hook against a throwaway repository, because
 * the whole point of commit-gate.ts is that it does not re-implement the check.
 * A test against a stub would prove only that the stub agrees with itself.
 * Skipped, loudly, on a machine that does not have the hook.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { commitRefusal, mightCommit, asCommit, withLiteralPaths, DEFAULT_COMMIT_GATE } from './commit-gate.ts';
import { execute } from './tools.ts';

const hasHook = existsSync(DEFAULT_COMMIT_GATE);

async function repo(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'senka-commit-'));
  const git = (...a: string[]): void => void execFileSync('git', a, { cwd: dir, stdio: 'ignore' });
  git('init', '-q');
  git('config', 'user.email', 't@t');
  git('config', 'user.name', 't');
  await writeFile(join(dir, 'a.txt'), 'x', 'utf8');
  git('add', 'a.txt');
  return dir;
}

test('the pre-filter never misses a commit, and ignores what is plainly not one', () => {
  assert.equal(mightCommit('git commit -m "x" a.txt'), true);
  assert.equal(mightCommit('git -C ../wt commit -m x'), true);
  assert.equal(mightCommit('cd x && git add a && git commit -F msg.txt'), true);
  assert.equal(mightCommit('git status --short'), false);
  assert.equal(mightCommit('npm test'), false);
});

test('a commit with no .proof-green is refused by the canonical hook', { skip: !hasHook && 'canonical hook not installed' }, async () => {
  const dir = await repo();
  const why = await commitRefusal('git commit -m "x" a.txt', dir);
  assert.notEqual(why, null, 'refused');
  assert.match(why ?? '', /proof/i, 'and the refusal names the proof');
});

test('a non-commit command never starts the hook', async () => {
  // A script path that does not exist would log a fail-open line if it were
  // consulted; the pre-filter returns before that.
  assert.equal(await commitRefusal('git status', tmpdir(), join(tmpdir(), 'no-such-hook.ps1')), null);
});

test('a missing hook fails OPEN, like the hook itself -- and says so in the failure log', async () => {
  const dir = await repo();
  const log = join(dir, 'failures.log');
  assert.equal(await commitRefusal('git commit -m x a.txt', dir, join(dir, 'no-such-hook.ps1'), log), null);
  assert.match(await readFile(log, 'utf8'), /senka commit-gate\t.*no-such-hook\.ps1 not found/);
});

test('a hook that CRASHES is a logged fail-open, never a silent allow', async () => {
  // The silent-failure review's critical finding: a hook dying before its own
  // try/catch (a dot-sourced lib that will not load) exits non-zero with empty
  // stdout, which used to read as the hook's allow -- and left no trace.
  const dir = await repo();
  const crash = join(dir, 'crash.ps1');
  await writeFile(crash, "Write-Error 'lib failed to load' -ErrorAction Continue; exit 1\n", 'utf8');
  const log = join(dir, 'failures.log');
  assert.equal(await commitRefusal('git commit -m x a.txt', dir, crash, log), null);
  // Compared with all whitespace removed: PowerShell wraps the error at the
  // console width -- anywhere, inside a word too -- and where the break lands
  // moves with the length of the temp path (2026-10-10, TODO -311).
  const flat = (await readFile(log, 'utf8')).replace(/\s+/g, '');
  assert.match(flat, /hookexited1:.*libfailedtoload/);
});

test('a deny printed by a hook that then exits non-zero is still a deny', async () => {
  const dir = await repo();
  const s = join(dir, 'deny-then-die.ps1');
  await writeFile(
    s,
    `Write-Output '{"hookSpecificOutput":{"permissionDecision":"deny","permissionDecisionReason":"no proof"}}'; exit 3\n`,
    'utf8',
  );
  assert.equal(await commitRefusal('git commit -m x a.txt', dir, s, join(dir, 'f.log')), 'no proof');
});

test('the bash tool is refused through the one gate every effect passes', { skip: !hasHook && 'canonical hook not installed' }, async () => {
  // Wired into gate(), not into the bash case alone: MCP, proposals and bash
  // all reach effects through gate(), and a check beside it is a check one
  // surface forgets.
  const dir = await repo();
  const r = await execute({ tool: 'bash', input: { command: 'git commit -m "x" a.txt' } }, { workDir: dir, scope: [], autoApprove: true });
  assert.equal(r.ok, false);
  assert.match('error' in r ? r.error : '', /Refused by policy: .*proof/is);
});

test('commitGate: false turns the gate off for a caller with no proof to offer', async () => {
  const dir = await repo();
  const r = await execute({ tool: 'bash', input: { command: 'git commit -q -m "x" a.txt' } }, { workDir: dir, scope: [], autoApprove: true, commitGate: false });
  assert.equal(r.ok, true, 'error' in r ? r.error : '');
});

test('the continue-forms that end in a commit reach the gate too (2026-10-16)', () => {
  for (const c of [
    'git cherry-pick --continue',
    'GIT_EDITOR=true git cherry-pick --continue 2>&1 | tail -2',
    'git -C ../wt revert --continue',
    'git add x && git rebase --continue',
  ]) assert.equal(mightCommit(c), true, c);
  assert.equal(mightCommit('git cherry-pick --abort'), false);
  assert.equal(mightCommit('git cherry-pick abc123'), false);
  assert.match(asCommit('git cherry-pick --continue'), /^git commit -m "continue"$/m);
  assert.match(asCommit('git -C /c/wt revert --continue'), /^git -C \/c\/wt commit -m "continue"$/m, 'the folder it names is kept');
  assert.equal(asCommit('git commit -m x a.txt'), 'git commit -m x a.txt', 'a real commit is passed through untouched');
});

test('a folder named through a variable or a relative path is written out for the hook (TODO -638, -588)', { skip: process.platform !== 'win32' && 'Windows path spelling' }, () => {
  const at = (c: string): string => withLiteralPaths(c, 'C:\\work\\session');
  assert.equal(at('W="/c/x/wt"; cd "$W" && git commit -m a'), 'W="/c/x/wt"; cd "/c/x/wt" && git commit -m a');
  assert.equal(at('w=/c/x/wt; git -C ${w} commit -m a'), 'w=/c/x/wt; git -C "/c/x/wt" commit -m a');
  assert.equal(at('cd ../other && git commit -m a'), 'cd "C:/work/other" && git commit -m a');
  assert.equal(at('cd /c/x/a; cd ../b && git commit -m a'), 'cd "/c/x/a"; cd "c:/x/b" && git commit -m a');
  assert.equal(at('W=/c/a; W=/c/b; cd $W && git commit -m a'), 'W=/c/a; W=/c/b; cd "/c/b" && git commit -m a', 'the last value wins');
  for (const c of ['cd "$(pwd)" && git commit -m a', 'cd "$UNKNOWN" && cd sub && git commit -m a', 'git commit -m "costs $W" a.txt', 'W=$(pwd); cd "$W" && git commit -m a'])
    assert.equal(at(c), c, 'what the text does not settle is left to the hook');
});

test('a commit is measured in the tree it lands in, both ways (TODO -638, -588)', { skip: !hasHook && 'canonical hook not installed' }, async () => {
  const proven = await repo();
  const unproven = await repo();
  const log = join(await mkdtemp(join(tmpdir(), 'senka-gate-log-')), 'f.log');
  const token = (tree: string): Promise<void> => writeFile(join(proven, '.proof-green'), JSON.stringify({ tree }), 'utf8');
  // The hook itself says which tree it wants proven; the token is exactly that.
  await token('x');
  const hash = /current\s*:\s*([0-9a-f]{64})/.exec((await commitRefusal('git commit -m x', proven, undefined, log)) ?? '')?.[1];
  assert.ok(hash, 'the hook printed the tree hash');
  await token(hash);
  const slash = (d: string): string => d.replace(/\\/g, '/');
  for (const [into, from, refused] of [[proven, unproven, false], [unproven, proven, true]] as const) {
    for (const c of [
      `W="${slash(into)}"; cd "$W" && git commit -m x`,
      `w=${slash(into)}; git -C $w commit -m x`,
      `cd ../${basename(into)} && git commit -m x`,
      `cd ${slash(into)} && GIT_EDITOR=true git cherry-pick --continue`,
    ]) assert.equal((await commitRefusal(c, from, undefined, log)) !== null, refused, c);
  }
  await writeFile(join(proven, 'a.txt'), 'changed', 'utf8');
  assert.match((await commitRefusal(`W="${slash(proven)}"; cd "$W" && git commit -m x`, unproven, undefined, log)) ?? '', /stale/);
  assert.equal(existsSync(log), false, 'no verdict came from a fail-open');
});

test('a cherry-pick --continue with no .proof-green is refused like a commit', { skip: !hasHook && 'canonical hook not installed' }, async () => {
  const dir = await repo();
  const why = await commitRefusal('git cherry-pick --continue', dir);
  assert.notEqual(why, null, 'refused');
  assert.match(why ?? '', /proof/i);
});
