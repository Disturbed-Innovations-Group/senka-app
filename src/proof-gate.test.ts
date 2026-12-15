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
import { mkdtemp, readFile, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runAgentLoop, type LoopEvent } from './agent-loop.ts';
import { runProof, findProof, proofMessage } from './proof.ts';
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

test('a step-capped turn whose last proof found no room in the check budget does not say the proof FAILED (session 99ad8c83)', async () => {
  // 2026-11-28: the done gate waited 19 min for check threads, ran nothing, and the
  // exhausted report told the owner and the next worker "The last proof FAILED".
  const noRoom = "check-budget: no room for 8 thread(s) after 1137 s\nFAIL  no room in the check budget (nothing ran on this computer)\nOK    markdown sanity\n\nPROOF FAIL\n  - no room in this computer's check budget within the wait -- other checks hold it. Nothing ran on this computer, so this says nothing about the code; call done again when they end";
  // One done, then other steps: the step a proof without a verdict hands back is spent, and the cap ends the turn.
  const doneThenList = (): Provider => {
    let n = 0;
    return {
      id: 'lister',
      capabilities: ['shell', 'write'],
      send: async (): Promise<Turn> => (n++ === 0 ? done('I finished the work') : { text: '', toolCalls: [{ id: `l${n}`, name: 'list', input: { path: '.' } }], stop: 'tools' }),
    };
  };
  const run = async (prints: string) => runAgentLoop({
    provider: doneThenList(),
    ctx: { workDir: await repoWithProof(1, prints), scope: [] },
    system: 's',
    task: 'do it',
    proveBeforeDone: true,
    stepBudget: { limit: 1, used: 0 },
  });

  const idle = await run(noRoom);
  assert.equal(idle.status, 'exhausted');
  assert.doesNotMatch(idle.report, /proof FAILED/);
  assert.match(idle.report, /last proof could not run: no room in this computer's check budget/);

  const cut = await run(UNFINISHED);
  assert.equal(cut.status, 'exhausted');
  assert.match(cut.report, /last proof did not finish in time/);
  assert.doesNotMatch(cut.report, /proof FAILED/);

  const real = await run(`${noRoom}\n  - typecheck failed`);
  assert.match(real.report, /The last proof FAILED\./, 'a real failure beside it is still a failure');
});

test('a done gate proof that found no room is not "fix this" and the unchanged done again is not a repeat (session 32c78d01)', async () => {
  // 2026-12-05: eight proofs waited ~19 min each and ran nothing; the worker was told
  // "Fix this and call done again", did exactly that, and was ended as "asked for the same thing 5 times".
  const dir = await mkdtemp(join(tmpdir(), 'senka-proof-'));
  await writeFile(
    join(dir, 'probe.js'),
    "console.log(`check-budget: waiting for 8 of 8 thread(s) -- behind pid ${process.pid}. Max 1137 s.\\nFAIL  no room in the check budget (nothing ran on this computer)\\n\\nPROOF FAIL\\n  - no room in this computer's check budget within the wait -- other checks hold it. Nothing ran on this computer, so this says nothing about the code; call done again when they end`);\nprocess.exit(1);\n",
    'utf8',
  );
  await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'probe', scripts: { proof: 'node probe.js' } }), 'utf8');
  const told: string[] = [];
  const out = await runAgentLoop({
    provider: alwaysDone(),
    ctx: { workDir: dir, scope: [] },
    system: 's',
    task: 'do it',
    proveBeforeDone: true,
    onEvent: (e: LoopEvent) => { if (e.type === 'result' && e.full !== undefined) told.push(e.full); },
  });

  assert.equal(out.status, 'failed');
  assert.doesNotMatch(out.report, /same thing/);
  assert.match(out.report, /could not run 3 times in a row: no room in this computer's check budget/);
  assert.ok(told.length > 0 && told.every((t) => /^PROOF DID NOT RUN/.test(t) && !/Fix this/.test(t)), told.join('\n---\n'));
});

/** What scripts/proof.ps1 prints when a stage is cut by its own clock. */
const UNFINISHED = 'FAIL  npm run test (no end after 2260 s; process tree killed)\n\nPROOF FAIL\n  - npm run test did not finish in 2260 s -- process tree killed; the proof lock is released (a hung test, or SENKA_PROOF_STAGE_SEC / SENKA_PROOF_TYPECHECK_SEC too low)';

/** A repository whose proof prints `first` and exits 1 on its first run, and passes after that. */
async function repoProvenSecondTime(first: string): Promise<string> {
  const dir = await repoWithProof(0);
  await writeFile(
    join(dir, 'probe.js'),
    `const fs = require('node:fs');\nif (fs.existsSync('ran')) process.exit(0);\nfs.writeFileSync('ran', '');\nconsole.log(${JSON.stringify(first)});\nprocess.exit(1);\n`,
    'utf8',
  );
  return dir;
}

test('a done on the LAST step whose proof was cut before a verdict does not end the turn as "larger than estimated" (session f7d0e798)', async () => {
  // 2026-12-13: the change was written and its tests green; the done gate's proof ran
  // 2311 s beside other sessions' suites and was cut at 40 min. That `done` was step 60 of 60.
  const run = async (dir: string) => runAgentLoop({
    provider: alwaysDone(),
    ctx: { workDir: dir, scope: [] },
    system: 's',
    task: 'do it',
    proveBeforeDone: true,
    stepBudget: { limit: 1, used: 0 },
  });

  const retried = await run(await repoProvenSecondTime(UNFINISHED));
  assert.equal(retried.status, 'done', retried.report);
  assert.equal(retried.proof?.kind, 'pass');

  const never = await run(await repoWithProof(1, UNFINISHED));
  assert.equal(never.status, 'failed', 'endless retries still end');
  assert.match(never.report, /did not finish 3 times in a row/);
  assert.doesNotMatch(never.report, /larger than estimated|proof FAILED/);

  const red = await run(await repoProvenSecondTime(`${UNFINISHED}\n  - npm run typecheck exited 2`));
  assert.equal(red.status, 'exhausted', 'a real failure beside it is charged as before');
  assert.match(red.report, /The last proof FAILED\./);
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
