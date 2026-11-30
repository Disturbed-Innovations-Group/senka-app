/**
 * Items 2 and 3: no model grades its own vendor's work, an independent test
 * decides by exit code, and a scorecard records who actually finishes.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, mkdir, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { excludeWorker, type SupervisorPick } from './supervisor.ts';
import { verify, snapshotCommit, parseRun, parseTest, runCommandProblem, environmentFailure } from './verify.ts';
import { summarise, appendScore, readScorecard } from './scorecard.ts';
import type { Provider } from './providers.ts';

const pick = (id: string): SupervisorPick => ({
  provider: { id, capabilities: [], send: async () => ({ text: '', toolCalls: [], stop: 'end' }) } as Provider,
  tuning: { model: id },
});

test('the reviewer is never the worker\'s vendor while another is up', () => {
  const r = excludeWorker([pick('claude'), pick('gpt'), pick('kimi')], 'claude');
  assert.deepEqual(r.picks.map((p) => p.provider.id), ['gpt', 'kimi']);
  assert.equal(r.sameVendor, false);
});

test('when only the worker\'s vendor is up it still reviews -- and says so', () => {
  const r = excludeWorker([pick('claude')], 'claude');
  assert.deepEqual(r.picks.map((p) => p.provider.id), ['claude']);
  assert.equal(r.sameVendor, true);
});

async function repo(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'senka-verify-'));
  const git = (...a: string[]): void => void execFileSync('git', a, { cwd: dir, stdio: 'ignore' });
  git('init', '-q');
  git('config', 'user.email', 't@t');
  git('config', 'user.name', 't');
  await writeFile(join(dir, 'sum.js'), 'export const sum = (a, b) => a + b;\n', 'utf8');
  git('add', 'sum.js');
  git('commit', '-q', '-m', 'init');
  return dir;
}

test('the snapshot holds untracked work and never touches the real index', async () => {
  const dir = await repo();
  await writeFile(join(dir, 'new.js'), 'export const x = 1;\n', 'utf8');
  const commit = await snapshotCommit(dir);
  const files = execFileSync('git', ['ls-tree', '--name-only', commit], { cwd: dir, encoding: 'utf8' });
  assert.match(files, /new\.js/);
  assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: dir, encoding: 'utf8' }).trim(), '?? new.js', 'still untracked in the real index');
});

test('RUN and TEST are read from the LAST lines, fenced or not', () => {
  assert.equal(parseRun('blah\nRUN: node a.js\nmore\nRUN: `node --test b.test.js`'), 'node --test b.test.js');
  assert.equal(parseTest('TEST: t/x.test.js\nRUN: node t/x.test.js'), 't/x.test.js');
  assert.equal(parseRun('no command here'), null);
});

async function withModules(dir: string): Promise<string> {
  const marker = join(dir, 'node_modules', 'pkg', 'marker.txt');
  await mkdir(join(dir, 'node_modules', 'pkg'), { recursive: true });
  await writeFile(marker, 'keep me', 'utf8');
  return marker;
}

test('a verifier test that FAILS is a fail -- by exit code, whatever the verifier says', async () => {
  const dir = await repo();
  const marker = await withModules(dir);
  const v = await verify({
    workDir: dir,
    task: 'sum must add',
    files: ['sum.js'],
    runVerifier: async (copy) => {
      await writeFile(join(copy, 'check.mjs'), "import { sum } from './sum.js';\nif (sum(2, 2) !== 5) { console.error('sum(2,2) is not 5'); process.exit(1); }\n", 'utf8');
      return { report: 'Everything looks great, all good!\nTEST: check.mjs\nRUN: node check.mjs' };
    },
  });
  assert.equal(v.kind, 'fail');
  assert.match(v.kind === 'fail' ? v.output : '', /sum\(2,2\) is not 5/);
  assert.match(v.kind === 'fail' ? v.test : '', /import \{ sum \}/, 'the test text travels to the worker');
  // The copy's node_modules was a junction to the real one; removing the copy
  // must not have followed it.
  assert.equal(await readFile(marker, 'utf8'), 'keep me', 'the real node_modules survived the cleanup');
});

test('a verifier test that passes is a pass, and the copy is gone afterwards', async () => {
  const dir = await repo();
  let copyDir = '';
  const v = await verify({
    workDir: dir,
    task: 'sum must add',
    files: ['sum.js'],
    runVerifier: async (copy) => {
      copyDir = copy;
      await writeFile(join(copy, 'check.mjs'), "import { sum } from './sum.js';\nif (sum(2, 2) !== 4) process.exit(1);\n", 'utf8');
      return { report: 'TEST: check.mjs\nRUN: node check.mjs' };
    },
  });
  assert.equal(v.kind, 'pass');
  assert.equal(existsSync(copyDir), false);
  assert.equal(execFileSync('git', ['worktree', 'list'], { cwd: dir, encoding: 'utf8' }).trim().split('\n').length, 1, 'no worktree left behind');
});

test('a verifier that CHANGES the code under test is discarded, never a pass', async () => {
  // The silent-failure review's HIGH finding: a verifier that stubs the code
  // makes its own test pass, which would read as VERIFIED.
  const v = await verify({
    workDir: await repo(),
    task: 'sum must add',
    files: ['sum.js'],
    runVerifier: async (copy) => {
      await writeFile(join(copy, 'sum.js'), 'export const sum = () => 5;\n', 'utf8');
      await writeFile(join(copy, 'check.mjs'), "import { sum } from './sum.js';\nif (sum(2, 2) !== 5) process.exit(1);\n", 'utf8');
      return { report: 'TEST: check.mjs\nRUN: node check.mjs' };
    },
  });
  assert.equal(v.kind, 'unavailable');
  assert.match(v.kind === 'unavailable' ? v.why : '', /changed files other than its test \(sum\.js\)/);
});

test('a RUN command that chains, changes directory or is not a runner is refused, never run', async () => {
  assert.match(runCommandProblem('node check.mjs && git push', 'check.mjs') ?? '', /chains/);
  assert.match(runCommandProblem('cd .. && node x.mjs', 'x.mjs') ?? '', /chains|directory/);
  assert.match(runCommandProblem('rm -rf src check.mjs', 'check.mjs') ?? '', /not a test runner/);
  assert.match(runCommandProblem('node other.mjs', 'check.mjs') ?? '', /does not run the named test/);
  assert.equal(runCommandProblem('node --test src/x.test.ts', 'src/x.test.ts'), null);
  assert.equal(runCommandProblem('npx vitest run src\\x.test.ts', 'src/x.test.ts'), null);
});

test('a test that could not really run (missing PACKAGE) is unavailable, a missing RELATIVE module is a real failure', () => {
  assert.notEqual(environmentFailure(1, "Error: Cannot find module 'vitest'", null), null);
  assert.equal(environmentFailure(1, "Error: Cannot find module './feature.js'", null), null, 'the file the work should have created');
  assert.notEqual(environmentFailure(127, 'bash: nodex: command not found', null), null);
  assert.equal(environmentFailure(1, 'AssertionError: expected 4', null), null);
});

test('a verifier that names no command is UNAVAILABLE, never a pass', async () => {
  const v = await verify({ workDir: await repo(), task: 't', files: [], runVerifier: async () => ({ report: 'looks fine' }) });
  assert.equal(v.kind, 'unavailable');
});

test('the scorecard counts per worker, attributes verdicts to the worker, and never hides a bad line', () => {
  const rows = [
    { kind: 'turn', at: '1', session: 's1', provider: 'gpt', klass: 'hard', status: 'done', proof: 'fail', usd: 0, inputTokens: 100, outputTokens: 10, fixRound: 0 },
    { kind: 'verdict', at: '2', session: 's1', provider: 'gpt', verdict: 'FIX' },
    { kind: 'turn', at: '3', session: 's1', provider: 'gpt', klass: 'hard', status: 'done', proof: 'pass', fixRound: 1 },
    { kind: 'verdict', at: '4', session: 's1', provider: 'gpt', verdict: 'VERIFIED' },
    { kind: 'turn', at: '5', session: 's2', provider: 'deepseek', klass: 'standard', status: 'failed', usd: 0.02, fixRound: 0 },
    { kind: 'turn', at: '6', session: 's2', provider: 'deepseek', klass: 'standard', status: 'question', fixRound: 0 },
    { kind: 'turn', at: '7', session: 's2', provider: 'deepseek', klass: 'standard', status: 'done-open', fixRound: 0 },
  ].map((r) => JSON.stringify(r));
  const card = summarise([...rows, 'not json', '']);
  assert.equal(card.unreadable, 1);
  const gpt = card.providers.find((p) => p.provider === 'gpt')!;
  assert.equal(gpt.turns, 2);
  assert.equal(gpt.proofFail, 1);
  assert.equal(gpt.proofPass, 1);
  assert.equal(gpt.fixRounds, 1);
  assert.equal(gpt.reviewFix, 1);
  assert.equal(gpt.verified, 1);
  assert.equal(gpt.usdUnknown, 1, 'a turn with no cost is unknown, not free');
  assert.equal(card.byClass['hard']?.[0]?.reviewFix, 1, 'the verdict lands in the class of the turn it judged');
  const ds = card.providers.find((p) => p.provider === 'deepseek')!;
  assert.equal(ds.failed, 1);
  assert.equal(ds.questions, 1);
  assert.equal(ds.doneOpen, 1);
  assert.equal(ds.done, 0, 'neither a question nor an open plan counts as done');
});

test('the scorecard file round-trips, and a missing file is an empty card', async () => {
  const file = join(await mkdtemp(join(tmpdir(), 'senka-score-')), 'sub', 'scorecard.jsonl');
  assert.equal((await readScorecard(file)).rows, 0);
  await appendScore(file, { kind: 'turn', at: 'x', session: 's', provider: 'kimi', status: 'done', fixRound: 0 });
  assert.equal((await readScorecard(file)).providers[0]?.provider, 'kimi');
});
