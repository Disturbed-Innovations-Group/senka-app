/**
 * The done gate, end to end through runAgentLoop: a worker that ran the full
 * proof and changed nothing since is not made to run it again; a worker that
 * changed a file after its proof is.
 *
 * The fixture's scripts/proof.ps1 counts its runs in a file OUTSIDE the
 * repository and writes a real `.proof-green` -- the tree hash is read from the
 * real commit hook's own deny text, so nothing here ports Get-TreeState.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runAgentLoop } from './agent-loop.ts';
import { DEFAULT_COMMIT_GATE } from './commit-gate.ts';
import type { Provider, Turn } from './providers.ts';

const haveHook = existsSync(DEFAULT_COMMIT_GATE);

async function gatedRepo(): Promise<{ dir: string; counter: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'senka-reuse-loop-'));
  const counter = join(await mkdtemp(join(tmpdir(), 'senka-reuse-count-')), 'runs.txt');
  const git = (...a: string[]) => execFileSync('git', ['-C', dir, ...a], { stdio: 'ignore' });
  git('init', '-q', '-b', 'main');
  // Git for Windows sets core.autocrlf=true system-wide, so `git add` stores
  // the fixture's CRLF proof.ps1 as LF, while the hook diffs with autocrlf
  // off. Files written in the same instant as the index are "racily clean":
  // git compares their content, sees CRLF against LF and reports a change --
  // until any `git status` refreshes the index stat and the change vanishes.
  // The token then named one tree and the gate's check another, 6 runs in 10
  // (measured 2026-10-03; 10 in 10 green with this line). Real proofs never
  // hit it: their files are long older than the index.
  git('config', 'core.autocrlf', 'false');
  await writeFile(join(dir, '.gitignore'), '.proof-green\n', 'utf8');
  await writeFile(join(dir, 'a.txt'), 'one\n', 'utf8');
  await mkdir(join(dir, 'scripts'));
  // A green proof: count the run, ask the real hook for the current tree, write the token.
  const ps = [
    `Add-Content -LiteralPath '${counter}' -Value 'run'`,
    `$top = (git rev-parse --show-toplevel).Trim()`,
    `$tok = Join-Path $top '.proof-green'`,
    `[IO.File]::WriteAllText($tok, '{"tree":"${'0'.repeat(64)}","testsRun":true}')`,
    `$payload = '{"tool_name":"Bash","tool_input":{"command":"git commit -m x"},"cwd":"' + ($top -replace '\\\\','/') + '"}'`,
    `$out = $payload | powershell -NoProfile -ExecutionPolicy Bypass -File '${DEFAULT_COMMIT_GATE}' | Out-String`,
    `if ($out -notmatch 'current\\s*:\\s*([0-9a-f]{64})') { Write-Output "no tree from hook: $out"; exit 1 }`,
    `[IO.File]::WriteAllText($tok, ('{"tree":"' + $Matches[1] + '","testsRun":true}'))`,
    `Write-Output 'PROOF GREEN'`,
  ].join('\r\n');
  await writeFile(join(dir, 'scripts', 'proof.ps1'), ps, 'utf8');
  git('add', '.gitignore', 'a.txt', 'scripts/proof.ps1');
  git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init');
  return { dir, counter };
}

const runs = async (counter: string): Promise<number> =>
  existsSync(counter) ? (await readFile(counter, 'utf8')).split(/\r?\n/).filter((l) => l === 'run').length : 0;

/** Plays the given turns in order, then calls done. */
function scripted(turns: Turn[]): Provider {
  let i = 0;
  return {
    id: 'scripted',
    capabilities: ['shell', 'write'],
    async send(): Promise<Turn> {
      const t = turns[i++];
      if (t !== undefined) return t;
      return { text: '', toolCalls: [{ id: `done${i}`, name: 'done', input: { report: 'finished' } }], stop: 'tools' };
    },
  };
}

const bash = (command: string): Turn => ({
  text: '',
  toolCalls: [{ id: `b${Math.random().toString(36).slice(2, 7)}`, name: 'bash', input: { command } }],
  stop: 'tools',
});

const PROOF = 'powershell -NoProfile -ExecutionPolicy Bypass -File scripts/proof.ps1; echo "PROOF_EXIT=$?"';

test('a full proof the worker just ran, tree unchanged: done does not run it again', { skip: !haveHook && 'no commit hook on this machine' }, async () => {
  const { dir, counter } = await gatedRepo();
  const lines: string[] = [];
  const out = await runAgentLoop({
    provider: scripted([{ text: '', toolCalls: [{ id: 'w0', name: 'write', input: { path: 'a.txt', content: 'this turn changed it\n' } }], stop: 'tools' }, bash(PROOF)]),
    ctx: { workDir: dir, scope: [] },
    system: 's',
    task: 'do it',
    proveBeforeDone: true,
    onEvent: (e: { detail?: string }) => void (typeof e.detail === 'string' && lines.push(e.detail)),
  } as Parameters<typeof runAgentLoop>[0]);
  assert.ok(lines.some((l) => /proof: not re-run/.test(l)), `the trace says why (${lines.filter((l) => l.startsWith('proof:')).join(' | ')})`);
  assert.equal(out.status, 'done');
  assert.equal(out.proof?.kind, 'pass');
  assert.equal(out.proof?.kind === 'pass' ? out.proof.reused : undefined, true);
  assert.equal(await runs(counter), 1, 'the suite ran once -- the worker\'s run');
});

test('a file changed after the proof: done runs the suite again', { skip: !haveHook && 'no commit hook on this machine' }, async () => {
  const { dir, counter } = await gatedRepo();
  const out = await runAgentLoop({
    provider: scripted([
      bash(PROOF),
      { text: '', toolCalls: [{ id: 'w1', name: 'write', input: { path: 'a.txt', content: 'changed after the proof\n' } }], stop: 'tools' },
    ]),
    ctx: { workDir: dir, scope: [] },
    system: 's',
    task: 'do it',
    proveBeforeDone: true,
  });
  assert.equal(out.status, 'done');
  assert.equal(out.proof?.kind, 'pass');
  assert.notEqual(out.proof?.kind === 'pass' ? out.proof.reused : undefined, true);
  assert.equal(await runs(counter), 2, 'the gate ran its own proof on the changed tree');
});

test('no proof run in the turn: done runs the suite, as before', { skip: !haveHook && 'no commit hook on this machine' }, async () => {
  const { dir, counter } = await gatedRepo();
  const out = await runAgentLoop({
    provider: scripted([{ text: '', toolCalls: [{ id: 'w1', name: 'write', input: { path: 'a.txt', content: 'changed\n' } }], stop: 'tools' }]),
    ctx: { workDir: dir, scope: [] },
    system: 's',
    task: 'do it',
    proveBeforeDone: true,
  });
  assert.equal(out.status, 'done');
  assert.equal(await runs(counter), 1, 'only the gate ran it');
});
