/**
 * The done gate reuses a proof only when the newest proof run of the repo's own
 * scripts/proof.ps1 wrote the token inside its window, nothing rewrote it, the
 * token is full, and the commit hook's positive marker says that exact tree is
 * proven now. Every other path runs the suite (TODO -234).
 *
 * The hook cases run the REAL ~/.claude/hooks/deny-unproven-commit.ps1 against
 * a real git repository, always with a temporary USERPROFILE so the owner's
 * kill switch and failure log are never involved. The current tree hash is
 * read from the hook's own deny message, so nothing here ports Get-TreeState.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cp, mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DEFAULT_COMMIT_GATE, runHook } from './commit-gate.ts';
import { hookFreshTree, isNearMissProof, mayReuseProof, parseProofCommand, recordRun, tokenIsFull, type SeenRun } from './proof-reuse.ts';

const HOOK = DEFAULT_COMMIT_GATE;
const haveHook = existsSync(HOOK);
const ZERO = '0'.repeat(64);

async function home(killSwitch?: string): Promise<Record<string, string>> {
  const h = await mkdtemp(join(tmpdir(), 'senka-reuse-home-'));
  await mkdir(join(h, '.claude'));
  if (killSwitch !== undefined) await writeFile(join(h, '.claude', 'proof-gate-state.json'), killSwitch, 'utf8');
  return { USERPROFILE: h, HOME: h };
}

async function repo(): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), 'senka-reuse-repo-'));
  const git = (...a: string[]) => execFileSync('git', ['-C', d, ...a], { stdio: 'ignore' });
  git('init', '-q', '-b', 'main');
  await writeFile(join(d, '.gitignore'), '.proof-green\n', 'utf8');
  await writeFile(join(d, 'a.txt'), 'one\n', 'utf8');
  await mkdir(join(d, 'scripts'));
  await writeFile(join(d, 'scripts', 'proof.ps1'), 'exit 0', 'utf8');
  git('add', '.gitignore', 'a.txt', 'scripts/proof.ps1');
  git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init');
  return d;
}

/** The tree hash the real hook computes for `dir`, read from its own deny text. */
async function currentTree(dir: string, env: Record<string, string>): Promise<string> {
  await writeFile(join(dir, '.proof-green'), JSON.stringify({ tree: ZERO, testsRun: true }), 'utf8');
  const out = await runHook('git commit -m x', dir, HOOK, env);
  const m = /current\s*:\s*([0-9a-f]{64})/.exec(out.stdout);
  assert.ok(m, `the hook named the current tree (got: ${out.stdout.slice(0, 200)})`);
  return m![1]!;
}

const token = (dir: string, body: object) => writeFile(join(dir, '.proof-green'), JSON.stringify(body), 'utf8');
const sameTop = (top: string) => async () => top;
const tick = () => new Promise((r) => setTimeout(r, 30));
const PROOF = 'powershell -NoProfile -ExecutionPolicy Bypass -File scripts/proof.ps1 2>&1 | tail -5';

/** A proof run of `dir` that "writes" `body` as its green token, recorded as the loop would. */
async function greenRun(dir: string, body: { tree: string; [k: string]: unknown }, said?: string): Promise<SeenRun> {
  const start = Date.now();
  await tick();
  await token(dir, body);
  await tick();
  const out = said ?? `proof: tests OK\nproof: GREEN. token tree=${body.tree.slice(0, 12)}...`;
  const run = await recordRun(PROOF, dir, start, Date.now(), out, sameTop(dir));
  assert.ok(run, `${PROOF} is a proof run`);
  return run!;
}

test('only the one proof shape is a run -- reading, flags or extra commands are not', () => {
  const d = 'C:/r';
  assert.ok(parseProofCommand(PROOF, d));
  assert.ok(parseProofCommand('cd "C:/r" && pwsh -File scripts/proof.ps1; echo "PROOF_EXIT=$?"', 'C:/x'));
  assert.ok(parseProofCommand('cd /c/r && powershell.exe -NoProfile -File scripts\\proof.ps1', 'C:/x'));
  for (const not of [
    'cat scripts/proof.ps1',
    'grep -n Skip scripts/proof.ps1',
    'git log -- scripts/proof.ps1',
    'echo proof.ps1',
    'pwsh -File scripts/proof.ps1 -SkipTests',
    'pwsh -File scripts/proof.ps1 -Sk',
    'pwsh -File scripts/proof.ps1; echo \'{"tree":"x","testsRun":true}\' > .proof-green',
    'pwsh -File scripts/proof.ps1 && cp /tmp/t .proof-green',
    'pwsh -File C:/Users/me/.claude/hooks/proof.ps1',
    'npm test',
    // silent-failure-hunter, round 2: the shell runs these inside the path.
    'cd "C:/r" && powershell -NoProfile -File "$(cp${IFS}t${IFS}.proof-green)/../scripts/proof.ps1"',
    'cd "C:/r/$(cp t .proof-green)/.." && powershell -File scripts/proof.ps1',
    'pwsh -File `cp t .proof-green`/scripts/proof.ps1',
    'pwsh -File x/../scripts/proof.ps1',
    'pwsh -File scripts/proof.ps1\ncp t .proof-green',
  ]) {
    assert.equal(parseProofCommand(not, d), null, not);
  }
  const p = parseProofCommand('cd "C:/Users/x/repo" && pwsh -File scripts/proof.ps1', 'C:/elsewhere')!;
  assert.equal(p.dir.replace(/\\/g, '/'), 'C:/Users/x/repo');
});

test('every tail form is accepted; a proof.ps1 in another shape is named at the gate', async () => {
  for (const ok of ['pwsh -File scripts/proof.ps1 2>&1 | tail -n 40', 'pwsh -File scripts/proof.ps1 2>&1 | tail -n40', 'pwsh -File scripts/proof.ps1 | tail -40']) {
    assert.ok(parseProofCommand(ok, 'C:/r'), ok);
  }
  const odd = 'pwsh -Command "& ./scripts/proof.ps1"';
  assert.equal(isNearMissProof(odd, 'C:/r'), true);
  assert.equal(isNearMissProof('npm test', 'C:/r'), false, 'not about proof.ps1 at all');
  assert.equal(isNearMissProof(PROOF, 'C:/r'), false, 'an accepted run is not a near miss');
  const v = await mayReuseProof([], await repo(), fresh(ZERO), [odd]);
  assert.equal(v.reuse, false);
  assert.match(v.why, /^proof\.ps1 seen but command shape not recognised: pwsh -Command/);
});

test('a token is full only in the exact shapes the proof scripts write', () => {
  assert.equal(tokenIsFull({ testsRun: true }), true, 'stvorio');
  assert.equal(tokenIsFull({ testsRun: false, stages: ['npm run test'] }), false, 'testsRun false wins');
  assert.equal(tokenIsFull({ stages: ['npm run typecheck', 'npm run test', 'markdown sanity (23 files)'] }), true, 'senka');
  assert.equal(tokenIsFull({ stages: ['npm run typecheck', 'markdown sanity (23 files)'] }), false, 'senka without its test stage');
  assert.equal(tokenIsFull({ checks: ['tsc', 'test:vitest'] }), true, 'hooks/proof.ps1');
  assert.equal(tokenIsFull({ checks: ['tsc', 'test:none'] }), false, 'no tests is not full');
  assert.equal(tokenIsFull({}), false, 'an unknown shape is not full');
});

const fresh = (tree: string) => async () => ({ tree, why: 'marker' });

test('a run that wrote nothing (red, or masked exit) is no proof, even over an older token', async () => {
  const d = await repo();
  await token(d, { tree: 'a'.repeat(64), testsRun: true });
  await tick();
  const start = Date.now();
  await tick();
  const run = (await recordRun(PROOF, d, start, Date.now(), 'proof: FAILED at tests. No token written.', sameTop(d)))!;
  const v = await mayReuseProof([run], d, fresh('a'.repeat(64)));
  assert.equal(v.reuse, false);
  assert.match(v.why, /did not print a green verdict|did not write the token/);
});

test('the run must say green, and name the same tree as the token', async () => {
  const d = await repo();
  const silent = await greenRun(d, { tree: '1'.repeat(64), testsRun: true }, 'something else entirely');
  assert.match((await mayReuseProof([silent], d, fresh('1'.repeat(64)))).why, /did not print a green verdict/);
  const other = await greenRun(d, { tree: '2'.repeat(64), testsRun: true }, `proof: GREEN. token tree=${'3'.repeat(12)}...`);
  assert.match((await mayReuseProof([other], d, fresh('2'.repeat(64)))).why, /different tree than the run printed/);
  const senka = await greenRun(d, { tree: '4'.repeat(64), stages: ['npm run typecheck', 'npm run test'] }, '\nPROOF GREEN\n  + npm run test');
  assert.equal((await mayReuseProof([senka], d, fresh('4'.repeat(64)))).reuse, true, "Senka's own green line");
});

test('an older green run never hides a newer red one', async () => {
  const d = await repo();
  const green = await greenRun(d, { tree: 'b'.repeat(64), testsRun: true });
  await tick();
  const start = Date.now();
  await tick();
  const red = (await recordRun(PROOF, d, start, Date.now(), 'proof: FAILED at tests', sameTop(d)))!;
  const v = await mayReuseProof([green, red], d, fresh('b'.repeat(64)));
  assert.equal(v.reuse, false, 'the newest run decides');
});

test('a token rewritten after the run is refused, whatever it says', async () => {
  const d = await repo();
  const run = await greenRun(d, { tree: 'c'.repeat(64), testsRun: true });
  await tick();
  await token(d, { tree: 'd'.repeat(64), testsRun: true }); // the hook's deny text prints the hash to copy
  const v = await mayReuseProof([run], d, fresh('d'.repeat(64)));
  assert.equal(v.reuse, false);
  assert.equal(v.why, 'the token was rewritten after the proof run');
});

test('typecheck-only tokens and repos without scripts/proof.ps1 run the suite', async () => {
  const d = await repo();
  const run = await greenRun(d, { tree: 'e'.repeat(64), testsRun: false });
  assert.match((await mayReuseProof([run], d, fresh('e'.repeat(64)))).why, /typecheck only/);
  const bare = await mkdtemp(join(tmpdir(), 'senka-reuse-bare-'));
  assert.match((await mayReuseProof([], bare, fresh('e'.repeat(64)))).why, /no scripts\/proof\.ps1/);
  assert.match((await mayReuseProof([], d, fresh('e'.repeat(64)))).why, /no run of scripts\/proof\.ps1/);
});

test('a hook that throws, or a tree that moved, runs the suite and says why', async () => {
  const d = await repo();
  const run = await greenRun(d, { tree: 'f'.repeat(64), testsRun: true });
  const threw = await mayReuseProof([run], d, async () => {
    throw new Error('boom');
  });
  assert.match(threw.why, /could not be asked/);
  assert.equal((await mayReuseProof([run], d, fresh('9'.repeat(64)))).why, 'the tree changed after the proof this turn ran');
  assert.equal((await mayReuseProof([run], d, fresh('f'.repeat(64)))).reuse, true);
});

test('real hook: fresh token -> marker; edit after -> refusal with its reason', { skip: !haveHook && 'no commit hook on this machine' }, async () => {
  const d = await repo();
  const env = await home();
  const tree = await currentTree(d, env);
  await token(d, { tree, testsRun: true });
  const out = await runHook('git commit -m x', d, HOOK, { ...env, SENKA_PROOF_PROBE: '1' });
  assert.match(out.stdout, new RegExp(`^SENKA-PROOF-FRESH ${tree}`, 'm'), 'the real allow prints the marker');
  assert.equal((await runHook('git commit -m x', d, HOOK, env)).stdout.trim(), '', 'without the switch the allow is silent, as Claude Code sees it');
  await writeFile(join(d, 'a.txt'), 'edited after the proof\n', 'utf8');
  const after = await runHook('git commit -m x', d, HOOK, { ...env, SENKA_PROOF_PROBE: '1' });
  assert.doesNotMatch(after.stdout, /SENKA-PROOF-FRESH/);
});

test('real hook: a switch inherited by the daemon, in any case, never reaches a commit check', { skip: !haveHook && 'no commit hook' }, async () => {
  const d = await repo();
  const env = await home();
  const tree = await currentTree(d, env);
  await token(d, { tree, testsRun: true });
  for (const name of ['SENKA_PROOF_PROBE', 'senka_proof_probe']) {
    process.env[name] = '1';
    try {
      // The property is "no marker": an allow (silent) or a deny are both the
      // commit gate's own verdict, untouched.
      assert.doesNotMatch((await runHook('git commit -m x', d, HOOK, env)).stdout, /SENKA-PROOF-FRESH/, `inherited ${name}`);
    } finally {
      delete process.env[name];
    }
  }
});

test('real hook: the kill switch off ("false", 0, false) gives no marker', { skip: !haveHook && 'no commit hook' }, async () => {
  const d = await repo();
  const tree = await currentTree(d, await home());
  await token(d, { tree, testsRun: true });
  for (const off of ['{"active":"false"}', '{"active":0}', '{"active":false}']) {
    const out = await runHook('git commit -m x', d, HOOK, { ...(await home(off)), SENKA_PROOF_PROBE: '1' });
    assert.equal(out.code, 0);
    assert.doesNotMatch(out.stdout, /SENKA-PROOF-FRESH/, `switch ${off}`);
  }
});

test('real hook: a throw before the allow lands in its catch and prints no marker', { skip: !haveHook && 'no commit hook' }, async () => {
  const d = await repo();
  const env = await home();
  const tree = await currentTree(d, env);
  await token(d, { tree, testsRun: true });
  const copy = await mkdtemp(join(tmpdir(), 'senka-reuse-hook-'));
  await cp(join(dirname(HOOK), 'lib'), join(copy, 'lib'), { recursive: true });
  const src = await readFile(HOOK, 'utf8');
  const at = src.indexOf("if ($env:SENKA_PROOF_PROBE -eq '1')");
  assert.ok(at > 0, 'the marker line is where the allow is');
  const script = join(copy, 'deny-unproven-commit.ps1');
  await writeFile(script, `${src.slice(0, at)}throw 'injected'\n    ${src.slice(at)}`, 'utf8');
  const out = await runHook('git commit -m x', d, script, { ...env, SENKA_PROOF_PROBE: '1' });
  assert.equal(out.code, 0, 'the catch exits 0, as the commit gate expects');
  assert.doesNotMatch(out.stdout, /SENKA-PROOF-FRESH/);
});

test('no hook on the machine: nothing is fresh, and it says so', async () => {
  const v = await hookFreshTree(await repo(), join(tmpdir(), 'no-such-hook.ps1'));
  assert.equal(v.tree, null);
  assert.match(v.why, /did not run/);
});
