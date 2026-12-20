/**
 * A worker may not say "done" about work that does not build.
 *
 * Measured during this project's own construction: three defects survived a
 * green test run and were caught only because a human re-ran the proof and read
 * the output. A human is exactly what this system is meant to stop needing.
 *
 * The central property is not "a failing proof is reported" -- it is that a
 * failing proof does NOT end the turn. The worker is handed the error and keeps
 * working. A gate that merely labels a bad outcome has not gated anything.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runAgentLoop, type LoopEvent } from './agent-loop.ts';
import { runProof, findProof, proofMessage } from './proof.ts';
import { turnState } from './work-probe.ts';
import { closeInterrupted, type Record_, type Store } from './state.ts';
import type { Provider, Turn } from './providers.ts';

/**
 * A directory whose `npm run proof` exits with the code we choose.
 *
 * The script body goes in a FILE rather than inline after `node -e`. On Windows
 * the proof runs through a shell (npm is a .cmd), and a quoted JavaScript
 * fragment is then re-parsed by cmd.exe -- which mangles it in ways that look
 * exactly like the proof failing. Measured while writing these tests: three
 * cases failed for that reason and none of them was about the gate.
 */
async function repoWithProof(exitCode: number, prints = 'nothing interesting'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'senka-proof-'));
  await writeFile(
    join(dir, 'probe.js'),
    `console.log(${JSON.stringify(prints)});\nprocess.exit(${exitCode});\n`,
    'utf8',
  );
  await writeFile(
    join(dir, 'package.json'),
    JSON.stringify({ name: 'probe', scripts: { proof: 'node probe.js' } }),
    'utf8',
  );
  return dir;
}

const done = (report: string): Turn => ({
  text: '',
  toolCalls: [{ id: `d${Math.random().toString(36).slice(2, 7)}`, name: 'done', input: { report } }],
  stop: 'tools',
});

/** Calls done every time it is asked. The model that always claims success. */
function alwaysDone(): Provider {
  return {
    id: 'eager',
    capabilities: ['shell', 'write'],
    async send(): Promise<Turn> {
      return done('I finished the work');
    },
  };
}

test('a passing proof lets the worker finish', async () => {
  const dir = await repoWithProof(0);
  const out = await runAgentLoop({
    provider: alwaysDone(),
    ctx: { workDir: dir, scope: [] },
    system: 's',
    task: 'do it',
    proveBeforeDone: true,
  });

  assert.equal(out.status, 'done');
  assert.equal(out.proof?.kind, 'pass');
});

test('a plan ends without a proof record even in a repository with a proof command', async () => {
  const events: LoopEvent[] = [];
  const out = await runAgentLoop({
    provider: alwaysDone(),
    ctx: { workDir: await repoWithProof(1), scope: [], planOnly: true },
    system: 's',
    task: 'plan it',
    proveBeforeDone: true,
    onEvent: (event) => events.push(event),
  });

  assert.equal(out.status, 'done');
  assert.equal(out.proof, undefined);
  assert.ok(!events.some((event) => 'toolName' in event && event.toolName === 'proof'));
});

test('a FAILING proof does not end the turn', async () => {
  // The property that makes this a gate rather than a label: the eager model
  // calls done every step and the claim is never accepted.
  const dir = await repoWithProof(1, 'TypeError: x is not a function');
  const out = await runAgentLoop({
    provider: alwaysDone(),
    ctx: { workDir: dir, scope: [] },
    system: 's',
    task: 'do it',
    proveBeforeDone: true,
  });

  assert.notEqual(out.status, 'done', 'the claim was never accepted');
  assert.equal(out.proof?.kind, 'fail');
});

/** What scripts/proof.ps1 prints when a stage is cut by its own clock. */
const UNFINISHED = 'FAIL  npm run test (no end after 2260 s; process tree killed)\n\nPROOF FAIL\n  - npm run test did not finish in 2260 s -- process tree killed; the proof lock is released (a hung test, or SENKA_PROOF_STAGE_SEC / SENKA_PROOF_TYPECHECK_SEC too low)';
const NO_ROOM = "check-budget: no room for 8 thread(s) after 1137 s\nFAIL  no room in the check budget (nothing ran on this computer)\nOK    markdown sanity\n\nPROOF FAIL\n  - no room in this computer's check budget within the wait -- other checks hold it. Nothing ran on this computer, so this says nothing about the code; call done again when they end";

test('a proof that gave no verdict is tried ONCE: the answer stands, unconfirmed, and nobody is told to fix anything', async () => {
  // Sessions 99ad8c83, 32c78d01, f7d0e798 and 6a79f608: proofs that judged nothing were reported
  // as FAILED, sent the worker to call done again, and cost the owner 20-40 min a round.
  const run = async (prints: string) => {
    const told: string[] = [];
    const out = await runAgentLoop({
      provider: alwaysDone(),
      ctx: { workDir: await repoWithProof(1, prints), scope: [] },
      system: 's',
      task: 'do it',
      proveBeforeDone: true,
      stepBudget: { limit: 1, used: 0 },
      onEvent: (e: LoopEvent) => { if (e.type === 'result' && e.full !== undefined) told.push(e.full); },
    });
    return { out, told };
  };

  const idle = await run(NO_ROOM);
  assert.equal(idle.out.status, 'done', idle.out.report);
  assert.equal(idle.out.proof?.kind === 'unverified' ? idle.out.proof.why : idle.out.proof?.kind, 'busy');
  assert.equal(idle.told.length, 1);
  assert.match(idle.told[0]!, /^PROOF DID NOT RUN/);
  assert.doesNotMatch(idle.told[0]!, /Fix this|call done again with/);

  const late = await run(UNFINISHED);
  assert.equal(late.out.status, 'done');
  assert.deepEqual(late.out.proof?.kind === 'unverified' ? [late.out.proof.why, late.out.proof.step] : late.out.proof?.kind, ['timeout', 'test']);
  assert.equal(late.told.length, 1);

  for (const real of [NO_ROOM + '\n  - typecheck failed', UNFINISHED + '\n  - npm run typecheck exited 2']) {
    const red = await run(real);
    assert.equal(red.out.status, 'exhausted', 'a real failure beside it is still a failure');
    assert.match(red.out.report, /The last proof FAILED\./);
  }
});

test('the answer is shown before its proof runs, and a red proof says its step before the work goes on', async () => {
  const kinds = async (exit: number) => {
    const seen: LoopEvent[] = [];
    await runAgentLoop({
      provider: alwaysDone(),
      ctx: { workDir: await repoWithProof(exit, 'PROOF FAIL\n  - npm run typecheck exited 2'), scope: [] },
      system: 's', task: 'do it', proveBeforeDone: true,
      onEvent: (e: LoopEvent) => { if (['answer', 'check', 'done'].includes(e.type)) seen.push(e); },
    });
    return seen;
  };
  const green = await kinds(0);
  assert.deepEqual(green.map((e) => e.type), ['answer', 'done']);
  assert.equal(green[0]!.answer?.report, 'I finished the work');
  const red = await kinds(1);
  assert.deepEqual(red.map((e) => e.type).slice(0, 2), ['answer', 'check']);
  assert.equal(red[1]!.detail, 'npm run typecheck exited 2');
  assert.equal(red.some((e) => e.type === 'done'), false);
});

for (const how of ['message', 'stopped'] as const) {
  test(`${how === 'message' ? 'a new message' : 'Stop'} cuts a running proof at once and leaves no process behind`, async () => {
    const dir = await repoWithProof(0);
    await writeFile(join(dir, 'probe.js'), "require('node:fs').writeFileSync('pid', String(process.pid));\nsetTimeout(() => {}, 120000);\n", 'utf8');
    const running = () => existsSync(join(dir, 'pid'));
    const began = Date.now();
    const out = await runAgentLoop({
      provider: alwaysDone(), ctx: { workDir: dir, scope: [] }, system: 's', task: 'do it', proveBeforeDone: true,
      ...(how === 'message' ? { messageWaiting: running } : { shouldStop: running }),
    });
    assert.equal(out.status, 'done', 'the answer was finished');
    assert.equal(out.report, 'I finished the work');
    assert.equal(out.proof?.kind === 'unverified' ? out.proof.why : out.proof?.kind, how);
    assert.ok(Date.now() - began < 60_000, 'did not wait the proof out');
    const pid = Number(await readFile(join(dir, 'pid'), 'utf8'));
    const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
    for (let i = 0; i < 120 && alive(); i++) await new Promise((r) => setTimeout(r, 250));
    assert.equal(alive(), false, 'the proof process is gone');
  });
}

/** A git repository whose proof passes and leaves a mark outside the repository. */
async function countedRepo(): Promise<{ dir: string; ran: () => boolean; git: (...a: string[]) => void }> {
  const dir = await repoWithProof(0);
  const mark = join(await mkdtemp(join(tmpdir(), 'senka-proof-mark-')), 'ran');
  await writeFile(join(dir, 'probe.js'), `require('node:fs').writeFileSync(${JSON.stringify(mark)}, '');\n`, 'utf8');
  const git = (...a: string[]): void => void execFileSync('git', ['-C', dir, '-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { stdio: 'ignore' });
  git('init', '-q', '-b', 'main');
  git('add', 'probe.js', 'package.json');
  git('commit', '-qm', 'init');
  return { dir, ran: () => existsSync(mark), git };
}

test('a turn that changed nothing runs no proof and claims none; an edit, a commit, or an earlier worker\'s change does run it', async () => {
  const turn = async (dir: string, first?: Turn, extra: object = {}) => {
    let n = 0;
    return runAgentLoop({
      provider: { id: 'w', capabilities: ['shell', 'write'], send: async (): Promise<Turn> => (n++ === 0 && first !== undefined ? first : done('answered')) },
      ctx: { workDir: dir, scope: [] }, system: 's', task: 'a question', proveBeforeDone: true, ...extra,
    });
  };
  const write: Turn = { text: '', toolCalls: [{ id: 'w1', name: 'write', input: { path: 'note.txt', content: 'x' } }], stop: 'tools' };

  const asked = await countedRepo();
  // Someone's loose file was there before the turn: still nothing of this turn's.
  await writeFile(join(asked.dir, 'loose.txt'), 'x', 'utf8');
  const quiet = await turn(asked.dir);
  assert.equal(quiet.status, 'done');
  assert.equal(quiet.proof, undefined, 'not pass: nothing was proven');
  assert.equal(asked.ran(), false);

  const edited = await countedRepo();
  assert.equal((await turn(edited.dir, write)).proof?.kind, 'pass');
  assert.equal(edited.ran(), true);

  // Clean at both ends, but the commit moved.
  const committed = await countedRepo();
  const before = turnState(committed.dir);
  await before;
  await writeFile(join(committed.dir, 'b.txt'), 'x', 'utf8');
  committed.git('add', 'b.txt');
  committed.git('commit', '-qm', 'b');
  assert.equal((await turn(committed.dir, undefined, { startState: before })).proof?.kind, 'pass', 'the turn began before the commit');

  const blind = await countedRepo();
  assert.equal((await turn(blind.dir, undefined, { startState: Promise.resolve(null) })).proof?.kind, 'pass', 'a state git could not read counts as changed');
});

test('a proof that found no room and was killed before its summary is still "did not run", not "fix this"', async () => {
  // 2026-12-14: proof.ps1 ended with exit 4294967295 after "FAIL  no room", with no PROOF FAIL list.
  const killed = 'check-budget: no room for 4 thread(s) after 30 s (0 other check(s) ahead in line).\nFAIL  no room in the check budget (nothing ran on this computer)\nOK    markdown sanity -- 108 file(s), no mojibake, fences balanced';
  const told = async (prints: string) => proofMessage(await runProof({ workDir: await repoWithProof(1, prints) }));
  assert.match(await told(killed), /^PROOF DID NOT RUN/);
  assert.match(await told(`${killed}\nFAIL  conflict markers`), /^PROOF FAILED/, 'a real failure beside it is still a failure');

  const ps1 = await readFile(new URL('../scripts/proof.ps1', import.meta.url), 'utf8');
  assert.ok(ps1.includes("Say 'FAIL  no room in the check budget (nothing ran on this computer)'"), 'proof.ps1 no-room line');
});

test("the gate's own timeout is told as no verdict, in the words proof.ps1 and the gate use", async () => {
  const dir = await repoWithProof(0);
  await writeFile(join(dir, 'probe.js'), 'setTimeout(() => {}, 60000);\n', 'utf8');
  const cut = proofMessage(await runProof({ workDir: dir, timeoutMs: 1500 }));
  assert.match(cut, /^PROOF DID NOT FINISH/);
  assert.match(cut, /TIMED OUT after 1500ms/, 'the output still travels back');
  assert.doesNotMatch(cut, /PROOF FAILED/);

  const ps1 = await readFile(new URL('../scripts/proof.ps1', import.meta.url), 'utf8');
  assert.ok(ps1.includes('$failures.Add("npm run $name did not finish in $stageSec s -- '), 'proof.ps1 stage timeout line');
});

test('a model that repeats the SAME failing proof is not left running', async () => {
  /**
   * The one genuine endless loop this system has, measured 2026-09-22.
   *
   * A model that calls `done` every turn gets the same failing proof back every
   * turn. The old step ceiling hid this: 40 steps and it stopped, looking like
   * a limit doing its job. With no ceiling -- which is the point -- it ran for
   * ten minutes before being killed by hand.
   *
   * It ends on the failure REPEATING IDENTICALLY, not on a count of attempts:
   * a model actually fixing things gets a different error each time, and must
   * be allowed to keep going. Note there is no `maxSteps` here. If this ever
   * hangs again, it means the repeat detection stopped working, and the test
   * hanging IS the failure.
   */
  const dir = await repoWithProof(1, 'TypeError: x is not a function');
  const out = await runAgentLoop({
    provider: alwaysDone(),
    ctx: { workDir: dir, scope: [] },
    system: 's',
    task: 'do it',
    proveBeforeDone: true,
  });

  assert.equal(out.status, 'failed', 'it ends, and says the work failed');
  assert.equal(out.proof?.kind, 'fail', 'carrying the proof verdict');
  assert.match(out.report, /same error/i, 'and says WHY it stopped repeating');
  assert.match(out.report, /TypeError: x is not a function/, "with the proof's own words");
  // Bounded, and small. A run that needed dozens of identical failures to
  // notice would have burned the budget this exists to protect.
  assert.ok(out.steps <= 4, `stopped promptly, took ${out.steps} steps`);
});

test('an approved continuation cannot finish on a failed proof even if files were written before this turn', async () => {
  const dir = await repoWithProof(1, 'approved work fails verification');
  const events: LoopEvent[] = [];
  const out = await runAgentLoop({
    provider: alwaysDone(),
    ctx: { workDir: dir, scope: [] },
    system: 's',
    task: 'continue the approved work',
    approvedExecution: true,
    inheritedPlan: { at: new Date().toISOString(), steps: [{ id: 'a', text: 'apply the change', state: 'done' }] },
    onEvent: (event) => events.push(event),
  });

  assert.equal(out.status, 'failed');
  assert.equal(out.proof?.kind, 'fail');
  assert.match(out.report, /approved work fails verification/);
  assert.equal(events.some((event) => event.type === 'done'), false);
  assert.ok(out.steps <= 4);
});

test('an approved run can report a documented blocker but is sent back for a pending step', async () => {
  const dir = await repoWithProof(0, 'green');
  for (const state of ['blocked', 'pending'] as const) {
    const events: LoopEvent[] = [];
    let calls = 0;
    const steps = [
      { id: 'a', text: 'Verify the change', state: 'done' as const },
      { id: 'b', text: 'Verify it live', state, note: 'Service unavailable' },
    ];
    const out = await runAgentLoop({
      provider: {
        id: 'stub', capabilities: ['shell'],
        async send() {
          if (++calls === 1) return { text: '', toolCalls: [{ id: 'plan', name: 'plan', input: { steps } }], stop: 'tools' };
          return done('Verification outcome');
        },
      },
      ctx: { workDir: dir, scope: [] },
      system: 's', task: 'continue approved work', approvedExecution: true,
      inheritedPlan: { at: 'now', steps },
      onEvent: (event) => events.push(event),
    });
    if (state === 'blocked') {
      assert.equal(out.status, 'done');
      assert.deepEqual(out.openSteps, ['Verify it live (Service unavailable)']);
      assert.ok(events.some((event) => event.type === 'plan' && event.steps?.some((s) => s.state === 'blocked')));
    } else {
      assert.equal(out.status, 'failed');
      assert.ok(events.some((event) => event.type === 'result' && event.detail?.includes('NOT DONE')));
    }
  }
});

test("the proof's output reaches the model, so it can fix the actual error", async () => {
  // A gate that says "it failed" and nothing else sends the worker back blind.
  let sawError = false;
  const reader: Provider = {
    id: 'reader',
    capabilities: ['shell', 'write'],
    async send(messages): Promise<Turn> {
      if (messages.some((m) => m.content.includes('TypeError: x is not a function'))) sawError = true;
      return done('finished');
    },
  };

  const dir = await repoWithProof(1, 'TypeError: x is not a function');
  await runAgentLoop({
    provider: reader,
    ctx: { workDir: dir, scope: [] },
    system: 's',
    task: 'do it',
    proveBeforeDone: true,
    maxSteps: 3,
  });

  assert.equal(sawError, true);
});

test('a repository with NO proof command reports unavailable, never pass', async () => {
  // Absence of tests is not evidence the code works. A gate that treats it as
  // such is worse than none: it prints a green line.
  const bare = await mkdtemp(join(tmpdir(), 'senka-bare-'));
  const out = await runAgentLoop({
    provider: alwaysDone(),
    ctx: { workDir: bare, scope: [] },
    system: 's',
    task: 'do it',
    proveBeforeDone: true,
  });

  assert.equal(out.status, 'done', 'the work can still finish');
  assert.equal(out.proof?.kind, 'unavailable', 'but it is not claimed as proven');
});

test('with the gate off, nothing is run and nothing is claimed', async () => {
  const dir = await repoWithProof(1);
  const out = await runAgentLoop({
    provider: alwaysDone(),
    ctx: { workDir: dir, scope: [] },
    system: 's',
    task: 'do it',
  });

  assert.equal(out.status, 'done');
  assert.equal(out.proof, undefined, 'absent, which is a third state -- not pass, not fail');
});

/** Prices a render (prepare_spend_budget), optionally writes a file first, then claims done every step. */
function pricer(writes: boolean): Provider {
  let step = 0;
  return {
    id: 'pricer',
    capabilities: ['shell', 'write'],
    async send(): Promise<Turn> {
      step++;
      if (writes && step === 1) return { text: '', toolCalls: [{ id: 'w1', name: 'write', input: { path: 'note.txt', content: 'x' } }], stop: 'tools' };
      if (step <= (writes ? 2 : 1)) return { text: '', toolCalls: [{ id: `p${step}`, name: 'mcp__stvorio__prepare_spend_budget', input: { credits: 12 } }], stop: 'tools' };
      return done('12 kredita, da li da pokrenem?');
    },
  };
}
const priceServer = {
  tools: [{ name: 'mcp__stvorio__prepare_spend_budget', server: 'stvorio', bareName: 'prepare_spend_budget', description: 'price', parameters: { type: 'object', properties: {} } }],
  connected: ['stvorio'], failed: [],
  call: async () => ({ text: '{"offer":"e30.sig","credits":12}', images: [] }),
  retryFailed: async () => {}, visibleTo: () => priceServer, close: async () => {},
};

test('4. a turn that only asks a price runs no proof; a turn that also changed a file still does', async () => {
  // A passing proof: had it run, the outcome would say 'pass'.
  const dir = await repoWithProof(0);
  const asked = await runAgentLoop({ provider: pricer(false), ctx: { workDir: dir, scope: [] }, system: 's', task: 'render 3', proveBeforeDone: true, mcp: priceServer as never });
  assert.equal(asked.status, 'done', 'the price question ends the turn');
  assert.equal(asked.proof, undefined, 'and no proof ran for it');
  const wrote = await runAgentLoop({ provider: pricer(true), ctx: { workDir: dir, scope: [] }, system: 's', task: 'render 3', proveBeforeDone: true, mcp: priceServer as never });
  assert.equal(wrote.proof?.kind, 'pass', 'a changed file is proven, price or not');
});

test('the verdict is the EXIT CODE, not the text', async () => {
  // Measured on this machine: npx exits 255 over a SUCCESSFUL deploy, and a
  // .ps1 through the Bash tool exits 0 having never run. Text lies in both
  // directions, so it is never consulted.
  const liar = await repoWithProof(1, 'PROOF GREEN\nAll tests passed!');
  assert.equal((await runProof({ workDir: liar })).kind, 'fail');

  const quiet = await repoWithProof(0, '');
  assert.equal((await runProof({ workDir: quiet })).kind, 'pass');
});

test('a hanging proof is abandoned rather than hanging the turn', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-hang-'));
  await writeFile(join(dir, 'hang.js'), 'setTimeout(() => {}, 60000);\n', 'utf8');
  await writeFile(
    join(dir, 'package.json'),
    JSON.stringify({ name: 'h', scripts: { proof: 'node hang.js' } }),
    'utf8',
  );

  const r = await runProof({ workDir: dir, timeoutMs: 1500 });
  assert.equal(r.kind, 'fail');
  assert.match(r.kind === 'fail' ? r.output : '', /TIMED OUT/);
});

test("a repo-specific gate is preferred over the package's test script", async () => {
  // scripts/proof.ps1 checks things npm test does not -- in this project,
  // markdown encoding and a token bound to the exact tree state.
  const dir = await mkdtemp(join(tmpdir(), 'senka-pref-'));
  await mkdir(join(dir, 'scripts'), { recursive: true });
  await writeFile(join(dir, 'scripts', 'proof.ps1'), 'exit 0', 'utf8');
  await writeFile(join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'echo x' } }), 'utf8');

  const found = await findProof(dir);
  assert.match(found?.args.join(' ') ?? '', /proof\.ps1/);
});

test('a proof runner that cannot start is unavailable, not failed', async () => {
  // "The runner is missing" and "the code is broken" are different facts and
  // must not read the same.
  const dir = await mkdtemp(join(tmpdir(), 'senka-norunner-'));
  await writeFile(join(dir, 'package.json'), JSON.stringify({ scripts: { proof: 'x' } }), 'utf8');

  const r = await runProof({ workDir: join(dir, 'does-not-exist') });
  assert.equal(r.kind, 'unavailable');
});

test('a package.json with a BOM is still read', async () => {
  // Measured live 2026-09-19: a probe repo created with PowerShell's
  // `Out-File -Encoding utf8` was reported as having NO proof command, because
  // JSON.parse throws on a leading EF BB BF. The gate then said NOT VERIFIED
  // about a repository that could have been verified -- the exact silent pass
  // this whole thing exists to prevent, wearing the label of honesty.
  const dir = await mkdtemp(join(tmpdir(), 'senka-bom-'));
  await writeFile(join(dir, 'probe.js'), 'process.exit(0);\n', 'utf8');
  await writeFile(
    join(dir, 'package.json'),
    `﻿${JSON.stringify({ name: 'b', scripts: { proof: 'node probe.js' } })}`,
    'utf8',
  );

  const found = await findProof(dir);
  assert.notEqual(found, null, 'the proof script is found despite the BOM');
  assert.equal(found?.unreadable, undefined);
  assert.equal((await runProof({ workDir: dir })).kind, 'pass');
});

test('an unparseable package.json says so, rather than "no proof command"', async () => {
  // A broken manifest may well define a proof. Reporting it as absent turns a
  // repository problem into a confident "nothing to verify".
  const dir = await mkdtemp(join(tmpdir(), 'senka-badjson-'));
  await writeFile(join(dir, 'package.json'), '{ this is not json', 'utf8');

  const r = await runProof({ workDir: dir });
  assert.equal(r.kind, 'unavailable');
  assert.match(r.kind === 'unavailable' ? r.why : '', /could not be read/);
  assert.doesNotMatch(r.kind === 'unavailable' ? r.why : '', /has no proof command/);
});

test('the message tells the model it is NOT done', async () => {
  // Wording matters: a model told only "the proof failed" may report that as
  // its result and stop.
  const msg = proofMessage({ kind: 'fail', command: 'npm run proof', exitCode: 1, output: 'boom', ms: 10 });
  assert.match(msg, /You are NOT done/);
  assert.match(msg, /boom/);
});

test('only the END of a long output is kept', async () => {
  // A suite that passes 200 tests before failing would otherwise push its own
  // verdict out of the window.
  const dir = await mkdtemp(join(tmpdir(), 'senka-long-'));
  await writeFile(
    join(dir, 'noisy.js'),
    "for (let i = 0; i < 4000; i++) console.log('line ' + i);\nconsole.log('THE ACTUAL ERROR');\nprocess.exit(1);\n",
    'utf8',
  );
  await writeFile(
    join(dir, 'package.json'),
    JSON.stringify({ name: 'l', scripts: { proof: 'node noisy.js' } }),
    'utf8',
  );

  const r = await runProof({ workDir: dir });
  assert.equal(r.kind, 'fail');
  assert.match(r.kind === 'fail' ? r.output : '', /THE ACTUAL ERROR/);
});

test('a restart while the proof ran keeps the finished answer, unconfirmed; a restart after a red proof is an interrupted turn', async () => {
  const at = '2026-12-14T10:00:00.000Z';
  const end = async (more: object[]) => {
    const records = [{ t: 'user', at, text: 'do it' }, { t: 'answer', at, provider: 'w', report: 'I finished the work' }, ...more] as Record_[];
    const wrote: Record_[] = [];
    const store = { list: async () => [{ id: 's' }], load: async () => ({ records }), append: async (_: string, r: Record_) => void wrote.push(r) } as unknown as Store;
    return { closed: await closeInterrupted(store), last: wrote[0] as Extract<Record_, { t: 'outcome' }> };
  };
  const kept = await end([]);
  assert.deepEqual([kept.last.status, kept.last.report, kept.last.proof, kept.last.proofWhy], ['done', 'I finished the work', 'unverified', 'restart']);
  assert.deepEqual(kept.closed, [], 'a finished answer is not resumed as interrupted work');
  const red = await end([{ t: 'result', at, ok: false, detail: 'PROOF FAILED' }]);
  assert.equal(red.last.status, 'interrupted');
  assert.deepEqual(red.closed, ['s']);
});
