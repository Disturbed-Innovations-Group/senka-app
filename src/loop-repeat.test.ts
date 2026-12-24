/**
 * The two ways this loop can run forever, and how each one ends.
 *
 * There was a step ceiling of 40 here until 2026-09-22. It was removed because
 * it ended runs that were working -- measured on this machine, two of three
 * recorded runs were stopped by a limit rather than by finishing -- and because
 * no other tool the owner uses has one.
 *
 * Taking it off exposed what it had been hiding. A ceiling stops a stuck loop
 * and a busy one alike, so nothing had ever had to tell them apart. These tests
 * pin the two shapes that were then measured, live, by a suite that hung:
 *
 *   1. A model that asks for the identical calls forever.
 *   2. A model that claims `done` forever while the proof keeps failing the
 *      same way.
 *
 * Both end on REPETITION -- a fact about what happened -- not on a judgement
 * about whether the run looked productive. That distinction is the whole
 * reason the overseer that briefly lived here was deleted the same day.
 *
 * NOTE: none of these pass `maxSteps`. If the detection breaks, these tests
 * HANG rather than fail, and a hanging test is the failure.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { runAgentLoop, waitedOnLiveProcess, repeatMoved } from './agent-loop.ts';
import type { BrowserHandle } from './browser.ts';
import type { Message, Provider, Turn } from './providers.ts';
import type { PolicyContext } from './policy.ts';

async function workspace(): Promise<PolicyContext> {
  return { workDir: await mkdtemp(join(tmpdir(), 'senka-repeat-')), scope: [] };
}

const base = { system: 's', task: 'do the thing' };

test('a model repeating the SAME call forever is ended, not left running', async () => {
  const provider: Provider = {
    id: 'stuck',
    capabilities: ['write'],
    async send(): Promise<Turn> {
      return {
        text: '',
        // Same name, same arguments, every single turn.
        toolCalls: [{ id: `c${Math.random()}`, name: 'write', input: { path: 'x.txt', content: 'x' } }],
        stop: 'tools',
      };
    },
  };

  const out = await runAgentLoop({ ...base, ctx: await workspace(), provider });

  assert.equal(out.status, 'failed', 'it ends');
  assert.match(out.report, /same thing/i, 'and says why');
  assert.match(out.report, /write/, 'naming what was repeated');
  assert.ok(out.steps <= 6, `promptly, in ${out.steps} steps`);
});

test('a model doing DIFFERENT work is never interrupted', async () => {
  /**
   * The control, and the more important half.
   *
   * A detector that stops a stuck run is worthless if it also stops a working
   * one -- that was the failure of the thing this replaced. Here every call
   * differs, so the run must reach its own end untouched, however long it is.
   */
  let n = 0;
  const provider: Provider = {
    id: 'busy',
    capabilities: ['write'],
    async send(): Promise<Turn> {
      n++;
      if (n > 30) {
        return { text: '', toolCalls: [{ id: 'cd', name: 'done', input: { report: 'finished' } }], stop: 'tools' };
      }
      // Thirty writes, each to its own path: busy, not stuck.
      return {
        text: '',
        toolCalls: [{ id: `c${n}`, name: 'write', input: { path: `file${n}.txt`, content: `${n}` } }],
        stop: 'tools',
      };
    },
  };

  const out = await runAgentLoop({ ...base, ctx: await workspace(), provider });

  assert.equal(out.status, 'done', 'thirty steps of real work finished');
  assert.ok(out.steps > 30, `it ran past any old ceiling: ${out.steps} steps`);
});

test('a model reading the same file twice is not treated as stuck', async () => {
  // Two identical reads in a row are ordinary -- a model re-checks a file after
  // a failed edit. The limit is well above that, so this must simply finish.
  let n = 0;
  const provider: Provider = {
    id: 'rereader',
    capabilities: ['shell'],
    async send(): Promise<Turn> {
      n++;
      if (n > 3) {
        return { text: '', toolCalls: [{ id: 'cd', name: 'done', input: { report: 'done' } }], stop: 'tools' };
      }
      return {
        text: '',
        toolCalls: [{ id: `c${n}`, name: 'read', input: { path: 'same.txt' } }],
        stop: 'tools',
      };
    },
  };

  const out = await runAgentLoop({ ...base, ctx: await workspace(), provider });
  assert.equal(out.status, 'done', 'three identical reads are not a loop');
});

/**
 * Measured 2026-10-12: a worker waiting on a long test run with bg_wait was
 * ended at the fifth identical wait as "asked for the same thing" while the
 * tests were still running. Waiting on a live process is time passing.
 */
function waitStep(answer: string, name = 'bg_wait'): Message[] {
  const id = `w${Math.random()}`;
  return [
    { role: 'assistant', content: '', toolCalls: [{ id, name, input: { id: 'bg1' } }] },
    { role: 'tool', content: answer, toolCallId: id },
    // The step being judged: the same call again.
    { role: 'assistant', content: '', toolCalls: [{ id: `n${id}`, name, input: { id: 'bg1' } }] },
  ];
}

test('a wait that timed out on a live process is waiting, not repeating', () => {
  assert.equal(waitedOnLiveProcess(waitStep('bg1: timed out after 60 s; still running\n(no new output)')), true);
  assert.equal(waitedOnLiveProcess(waitStep('bg1: no output at all for 4 min; still running. Silent is not hung')), true);
});

test('the live-wait heads are the ones bg_wait actually prints', async () => {
  // If background.ts rewords them, the budget would silently stop applying.
  const src = await readFile(new URL('./background.ts', import.meta.url), 'utf8');
  assert.ok(src.includes('`timed out after ${sec} s'), 'background.ts bg_wait timeout head');
  assert.ok(src.includes('`no output at all for ${'), 'background.ts bg_wait quiet head');
  assert.ok(src.includes('const text = `${id}: ${head}'), 'background.ts bg_wait "<id>: <head>" shape');
});

/**
 * Measured 2026-11-11, session 97a7dc96: a proof printed a flaky `✖` and kept
 * running toward its own rerun; every wait (fail-fast) returned new lines and
 * the fifth was ended as "asked for the same thing". The process was alive.
 */
test('a wait that stopped on a printed failure while the process still runs is waiting', () => {
  const failLive = 'ERROR: bg1: a FAILURE was printed; the process is still running (pid 38500). Read the error below and fix it now -- do not wait for the rest\n15:00:01.673   ✖ failing tests:';
  assert.equal(waitedOnLiveProcess(waitStep(failLive)), true);
  assert.equal(waitedOnLiveProcess(waitStep('ERROR: bg1: the process ended: exited 1\nPROOF FAIL')), false, 'an exit is an answer');
});

test('the failure head is the one bg_wait actually prints', async () => {
  const src = await readFile(new URL('./background.ts', import.meta.url), 'utf8');
  assert.ok(src.includes('`a FAILURE was printed; the process is still ${stateWords(r.rec)}.'), 'background.ts bg_wait failure head');
});

/**
 * Measured 2026-11-27, session 104a8563: a worker waiting for each of 16 runs
 * with the same `pattern: "done results|..."` was ended at the fifth wait as
 * "asked for the same thing" -- every wait matched a NEW run's line while the
 * script was still running. A match on a live process is the next event.
 */
test('a wait that matched a new line while the process still runs is waiting', () => {
  const live = 'bg-811c432d: matched /done results|ALLDONE|GAVEUP|abort/; still running (pid 32352)\n22:54:21.523   done results/e5f-long-spin-2M-w16-t1024 exit=0 seconds=153';
  assert.equal(waitedOnLiveProcess(waitStep(live)), true);
  assert.equal(waitedOnLiveProcess(waitStep('bg1: matched /ready/; exited with code 0')), false, 'a match on an ended process is an answer');
});

test('the match head says whether the process still runs', async () => {
  const src = await readFile(new URL('./background.ts', import.meta.url), 'utf8');
  assert.ok(src.includes('`matched /${pattern}/; ${r.rec.state === \'running\' ? \'still \' : \'\'}${stateWords(r.rec)}`'), 'background.ts bg_wait match head');
});

test('a wait that got an answer, or any other tool, still counts as a repeat', () => {
  assert.equal(waitedOnLiveProcess(waitStep('bg1: the process ended: exited 0')), false);
  assert.equal(waitedOnLiveProcess(waitStep('bg1: matched /ready/')), false);
  assert.equal(waitedOnLiveProcess(waitStep('bg1: timed out after 60 s; still running', 'read')), false);
  assert.equal(waitedOnLiveProcess([{ role: 'assistant', content: '', toolCalls: [{ id: 'a', name: 'bg_wait', input: {} }] }]), false);
});

/**
 * Measured 2026-10-14, session b801d0f5: a worker stepping up a long log with
 * browser_scroll -200 was ended at the fifth step as "asked for the same
 * thing", while the log really moved 200 px each time. Same arguments with a
 * changing answer is progress; same arguments with the same answer is stuck.
 */
function fakeBrowser(answer: (n: number) => string): BrowserHandle & { calls: () => number } {
  let n = 0;
  return {
    tools: [{ name: 'browser_scroll', description: 'wheel', parameters: { type: 'object', properties: { dy: { type: 'number' } }, required: ['dy'] } }],
    async call() {
      n++;
      return { ok: true, content: answer(n) };
    },
    calls: () => n,
  };
}

function scroller(steps: number): Provider {
  let n = 0;
  return {
    id: 'scroller',
    capabilities: ['shell'],
    async send(): Promise<Turn> {
      n++;
      if (n > steps) return { text: '', toolCalls: [{ id: 'cd', name: 'done', input: { report: 'measured' } }], stop: 'tools' };
      return { text: '', toolCalls: [{ id: `s${n}`, name: 'browser_scroll', input: { dy: -200 } }], stop: 'tools' };
    },
  };
}

test('stepping through a list with the SAME scroll, answered differently each time, is not ended', async () => {
  // The incident, exactly: eight wheels of -200 px, each answer a new position.
  const browser = fakeBrowser((n) => `wheel up 200 px; scroller under the pointer div.fo-log: ${36000 - 200 * n} of 36056 (moved 200 px up); page 0 of 0`);
  const out = await runAgentLoop({ ...base, ctx: await workspace(), provider: scroller(8), browser });
  assert.equal(out.status, 'done', out.report);
  assert.equal(browser.calls(), 8, 'every scroll ran');
});

test('the same scroll answered the same every time is still stuck, and ends', async () => {
  const browser = fakeBrowser(() => 'wheel up 200 px; page 0 of 0\nNothing moved: the top is reached here');
  const out = await runAgentLoop({ ...base, ctx: await workspace(), provider: scroller(50), browser });
  assert.equal(out.status, 'failed');
  assert.match(out.report, /same thing 6 times in a row \(browser_scroll\)/);
  assert.ok(out.steps <= 6, `promptly, in ${out.steps} steps`);
});

test('a scroll that moves and then reaches the end ends a worker that keeps pushing', async () => {
  const browser = fakeBrowser((n) => `scroller div.log: ${Math.max(0, 1000 - 200 * n)} of 2000`);
  const out = await runAgentLoop({ ...base, ctx: await workspace(), provider: scroller(50), browser });
  assert.equal(out.status, 'failed');
  assert.match(out.report, /same thing/);
  assert.ok(browser.calls() <= 10, `soon after the end: ${browser.calls()} scrolls`);
});

test('a scroll that moves forever (infinite page) still ends on its own budget', async () => {
  const browser = fakeBrowser((n) => `scroller div.feed: ${200 * n} of ${200 * n + 800}`);
  const out = await runAgentLoop({ ...base, ctx: await workspace(), provider: scroller(1000), browser });
  assert.equal(out.status, 'failed');
  assert.match(out.report, /page kept changing/);
  assert.ok(browser.calls() < 60, `bounded: ${browser.calls()} scrolls`);
});

/**
 * Measured 2026-10-30, session 7a67b828: a worker stepped a rotate slider with
 * browser_press PageUp and was ended at the fifth press -- every answer was the
 * bare "pressed PageUp". browser_press now answers with the focused value
 * (browser.test.ts proves that on a real page); a changing value is progress.
 */
function presser(steps: number): Provider {
  let n = 0;
  return {
    id: 'presser',
    capabilities: ['shell'],
    async send(): Promise<Turn> {
      n++;
      if (n > steps) return { text: '', toolCalls: [{ id: 'cd', name: 'done', input: { report: 'rotated' } }], stop: 'tools' };
      return { text: '', toolCalls: [{ id: `p${n}`, name: 'browser_press', input: { key: 'PageUp' } }], stop: 'tools' };
    },
  };
}

function fakePressBrowser(answer: (n: number) => string): BrowserHandle & { calls: () => number } {
  let n = 0;
  return {
    tools: [{ name: 'browser_press', description: 'key', parameters: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] } }],
    async call() {
      n++;
      return { ok: true, content: answer(n) };
    },
    calls: () => n,
  };
}

test('stepping a slider with the SAME key, its value changing each time, is not ended', async () => {
  const browser = fakePressBrowser((n) => `pressed PageUp\nfocus: span[role=slider] "Rotate" value="${10 * n}"; page scrolled 0`);
  const out = await runAgentLoop({ ...base, ctx: await workspace(), provider: presser(8), browser });
  assert.equal(out.status, 'done', out.report);
  assert.equal(browser.calls(), 8, 'every press ran');
});

test('the same key answered the same every time is still stuck, and ends', async () => {
  const browser = fakePressBrowser(() => 'pressed PageUp\nfocus: span[role=slider] "Rotate" value="360"; page scrolled 0');
  const out = await runAgentLoop({ ...base, ctx: await workspace(), provider: presser(50), browser });
  assert.equal(out.status, 'failed');
  assert.match(out.report, /same thing 6 times in a row \(browser_press\)/);
});

test('repeatMoved: only a moving tool, only the same calls, only a changed answer', () => {
  const step = (name: string, answer: string, id: string): Message[] => [
    { role: 'assistant', content: '', toolCalls: [{ id, name, input: { dy: -200 } }] },
    { role: 'tool', content: answer, toolCallId: id },
  ];
  const judged = (name: string): Message => ({ role: 'assistant', content: '', toolCalls: [{ id: 'j', name, input: { dy: -200 } }] });
  assert.equal(repeatMoved([...step('browser_scroll', 'at 400', 'a'), ...step('browser_scroll', 'at 200', 'b'), judged('browser_scroll')]), true);
  assert.equal(repeatMoved([...step('browser_scroll', 'at 0', 'a'), ...step('browser_scroll', 'at 0', 'b'), judged('browser_scroll')]), false, 'same answer: stuck');
  assert.equal(repeatMoved([...step('read', 'v1', 'a'), ...step('read', 'v2', 'b'), judged('read')]), false, 'not a moving tool');
  assert.equal(repeatMoved([...step('browser_scroll', 'at 200', 'b'), judged('browser_scroll')]), false, 'nothing to compare yet');
});

test('a model claiming done against a PERMANENTLY failing proof is ended', async () => {
  // The second shape. The proof keeps returning the same error and the model
  // keeps saying it has finished; without this it repeats forever.
  const dir = await mkdtemp(join(tmpdir(), 'senka-proof-'));
  await writeFile(
    join(dir, 'package.json'),
    JSON.stringify({ name: 't', scripts: { test: 'node -e "console.error(\'TypeError: x\'); process.exit(1)"' } }),
    'utf8',
  );

  const provider: Provider = {
    id: 'eager',
    capabilities: ['write'],
    async send(): Promise<Turn> {
      return { text: '', toolCalls: [{ id: `c${Math.random()}`, name: 'done', input: { report: 'finished' } }], stop: 'tools' };
    },
  };

  const out = await runAgentLoop({
    ...base,
    ctx: { workDir: dir, scope: [] },
    provider,
    proveBeforeDone: true,
  });

  assert.equal(out.status, 'failed', 'it ends');
  assert.equal(out.proof?.kind, 'fail', 'carrying the proof verdict');
  assert.match(out.report, /same error/i, 'and says why it stopped');
});

test('stopping mid-step leaves no tool call without its answer', async () => {
  /**
   * Stop is now checked BETWEEN tool calls, not only between steps, so a click
   * no longer waits for every command in a step to finish.
   *
   * That creates a hazard worth pinning: returning between two calls leaves the
   * assistant turn holding calls nothing answered, and a tool_use with no
   * tool_result is a 400 from the vendor on the next turn. The transcript is
   * repaired on the way out; this proves it.
   */
  let asked = 0;
  const provider: Provider = {
    id: 'multi',
    capabilities: ['write'],
    async send(): Promise<Turn> {
      asked++;
      return {
        text: '',
        toolCalls: [
          { id: 'a1', name: 'write', input: { path: 'one.txt', content: '1' } },
          { id: 'a2', name: 'write', input: { path: 'two.txt', content: '2' } },
          { id: 'a3', name: 'write', input: { path: 'three.txt', content: '3' } },
        ],
        stop: 'tools',
      };
    },
  };

  // Stop from the moment the first tool has run.
  let stop = false;
  const ctx = await workspace();
  const out = await runAgentLoop({
    ...base,
    ctx,
    provider,
    shouldStop: () => stop,
    onEvent: (e) => {
      if (e.type === 'result') stop = true;
    },
  });

  assert.equal(out.status, 'stopped', 'it stopped');
  assert.equal(asked, 1, 'without asking the model again');

  // Every call still present must have an answer, and every answer a call.
  const calls = new Set<string>();
  const answers = new Set<string>();
  for (const m of out.messages) {
    for (const c of m.toolCalls ?? []) calls.add(c.id);
    if (m.role === 'tool' && m.toolCallId !== undefined) answers.add(m.toolCallId);
  }
  for (const id of calls) assert.ok(answers.has(id), `call ${id} has no answer -- the vendor would refuse this`);
  for (const id of answers) assert.ok(calls.has(id), `answer ${id} has no call -- the vendor would refuse this`);

  // And the work that DID run is on disk, as the report promises.
  assert.equal(await readFile(join(ctx.workDir, 'one.txt'), 'utf8'), '1', 'the completed write survived');
});

/**
 * Measured 2026-11-04, session 1b440717: a worker polling a Seedance render with
 * `mcp__stvorio__check_job` was ended at the fifth identical poll as "asked for
 * the same thing", while every answer said the job was still running.
 */
const RUNNING = '{\n  "job_id": "j1",\n  "status": "running",\n  "progress": 50,\n  "note": "Still running. Poll again in a few seconds."\n}';
const SUCCEEDED = '{\n  "job_id": "j1",\n  "status": "succeeded",\n  "url": "https://x/v.mp4"\n}';

function jobs(answer: (n: number) => string): { tools: { name: string; description: string; parameters: object }[]; call(): Promise<{ text: string; images: [] }>; calls: () => number } {
  let n = 0;
  return {
    tools: [{ name: 'mcp__stvorio__check_job', description: 'poll a job', parameters: { type: 'object', properties: { job_id: { type: 'string' } } } }],
    async call() {
      n++;
      return { text: answer(n), images: [] };
    },
    calls: () => n,
  };
}

function poller(polls: number): Provider {
  let n = 0;
  return {
    id: 'poller',
    capabilities: ['shell'],
    async send(): Promise<Turn> {
      n++;
      if (n > polls) return { text: '', toolCalls: [{ id: 'cd', name: 'done', input: { report: 'rendered' } }], stop: 'tools' };
      return { text: '', toolCalls: [{ id: `p${n}`, name: 'mcp__stvorio__check_job', input: { job_id: 'j1' } }], stop: 'tools' };
    },
  };
}

test('a job poll answered "running" is waiting, not repeating', () => {
  assert.equal(waitedOnLiveProcess(waitStep(RUNNING, 'mcp__stvorio__check_job')), true);
  assert.equal(waitedOnLiveProcess(waitStep('{"status": "queued"}', 'check_job')), true);
  assert.equal(waitedOnLiveProcess(waitStep(SUCCEEDED, 'mcp__stvorio__check_job')), false, 'a finished job is an answer');
  assert.equal(waitedOnLiveProcess(waitStep(RUNNING, 'mcp__stvorio__list_jobs')), false, 'only the poll tool');
});

test('polling a still-running job eight times, until it finishes, is not ended', async () => {
  // The incident: the job answered "running" for longer than five polls.
  const mcp = jobs((n) => (n < 8 ? RUNNING : SUCCEEDED));
  const out = await runAgentLoop({ ...base, ctx: await workspace(), provider: poller(8), mcp: mcp as never, jobPollPaceMs: 0 });
  assert.equal(out.status, 'done', out.report);
  assert.equal(mcp.calls(), 8, 'every poll ran');
});

test('polling a job that already finished is still the stuck repeat, and ends', async () => {
  const mcp = jobs(() => SUCCEEDED);
  const out = await runAgentLoop({ ...base, ctx: await workspace(), provider: poller(50), mcp: mcp as never, jobPollPaceMs: 0 });
  assert.equal(out.status, 'failed');
  assert.match(out.report, /same thing 6 times in a row \(mcp__stvorio__check_job\)/);
});

test('a repeated poll of a running job is paced, so the budget lasts minutes, not seconds', async () => {
  const mcp = jobs((n) => (n < 3 ? RUNNING : SUCCEEDED));
  const started = Date.now();
  const out = await runAgentLoop({ ...base, ctx: await workspace(), provider: poller(3), mcp: mcp as never, jobPollPaceMs: 1500 });
  assert.equal(out.status, 'done', out.report);
  assert.ok(Date.now() - started >= 3000, "two paced repeats of 1.5 s");
});

/**
 * Measured 2026-11-07, session cb9327ac: a proof waiting for a test slot, read
 * with bg_output a minute apart, was ended at the fifth identical read as
 * "asked for the same thing" while every answer said the process was running.
 */
test('bg_output on a process still running is waiting; on one that ended it is a repeat', () => {
  const live = 'bg-b3cb0a39 "Senka affected proof" running (pid 12056); 3 of 3 line(s)\n21:25:04.249   test-slot: all 2 test slots are busy';
  assert.equal(waitedOnLiveProcess(waitStep(live, 'bg_output')), true);
  assert.equal(waitedOnLiveProcess(waitStep('bg1 "proof" exited 0; 3 of 3 line(s)\nPROOF GREEN', 'bg_output')), false, 'an ended process is an answer');
  assert.equal(waitedOnLiveProcess(waitStep('bg1: the process ended: exited 1\nbg1 "p" exited 1; 1 of 1 line(s)', 'bg_output')), false);
  assert.equal(waitedOnLiveProcess(waitStep(live, 'read')), false, 'only bg_output reads a process');
});

test('the bg_output head is the one background.ts actually prints', async () => {
  const src = await readFile(new URL('./background.ts', import.meta.url), 'utf8');
  assert.ok(src.includes('const head = `${rec.id} "${rec.name}" ${stateWords(rec)}; '), 'background.ts output head');
  assert.ok(src.includes('return `running (pid ${r.pid ?? \'?\'})`;'), 'background.ts stateWords running');
});

test('waiting on a still-running job does not spend a step-capped turn\'s budget', async () => {
  // Measured 2026-11-20, session 82d3dede: a standard turn (60 steps) had its
  // change written and committed, and was ended "exhausted" while bg_wait was
  // still waiting for its proof to get a test slot. Waiting is time, not work.
  const mcp = jobs((n) => (n < 8 ? RUNNING : SUCCEEDED));
  const out = await runAgentLoop({ ...base, ctx: await workspace(), provider: poller(8), mcp: mcp as never, jobPollPaceMs: 0, stepBudget: { limit: 4, used: 0 } });
  assert.equal(out.status, 'done', out.report);
  assert.equal(mcp.calls(), 8, 'every poll ran');
});

/** Polls that differ from step to step (timeouts 60/90/120 s, bg_output between), as a real worker writes them. */
function variedPoller(polls: number): Provider {
  let n = 0;
  return {
    id: 'poller',
    capabilities: ['shell'],
    async send(): Promise<Turn> {
      n++;
      if (n > polls) return { text: '', toolCalls: [{ id: 'cd', name: 'done', input: { report: 'proved' } }], stop: 'tools' };
      return { text: '', toolCalls: [{ id: `p${n}`, name: 'mcp__stvorio__check_job', input: { job_id: 'j1', round: n % 3 } }], stop: 'tools' };
    },
  };
}

test('many short waits on a live proof do not end a step-capped turn as "larger than estimated"', async () => {
  // Measured 2026-11-28, session cc77b9e2: the change was written and staged;
  // the proof queued behind other sessions' checks for 30 min a try, and the
  // worker waited with 60-120 s timeouts. 49 live waits: the first 30 were
  // free, the rest ate the 60 steps, and the turn ended "exhausted".
  const mcp = jobs((n) => (n <= 45 ? RUNNING : SUCCEEDED));
  const out = await runAgentLoop({ ...base, ctx: await workspace(), provider: variedPoller(46), mcp: mcp as never, jobPollPaceMs: 0, stepBudget: { limit: 10, used: 0 } });
  assert.equal(out.status, 'done', out.report);
});

test('free waiting is bounded by the time spent waiting, so endless waiting still ends', async (t) => {
  let clock = Date.now();
  t.mock.method(Date, 'now', () => (clock += 5 * 60_000)); // every reading five minutes on
  const mcp = jobs(() => RUNNING);
  const out = await runAgentLoop({ ...base, ctx: await workspace(), provider: variedPoller(500), mcp: mcp as never, jobPollPaceMs: 0, stepBudget: { limit: 4, used: 0 } });
  assert.equal(out.status, 'exhausted', out.report);
  assert.ok(mcp.calls() < 100, `ended after ${mcp.calls()} polls`);
});

test('a step-capped turn that only ever waits still ends on its own budget', async () => {
  const mcp = jobs(() => RUNNING);
  const out = await runAgentLoop({ ...base, ctx: await workspace(), provider: poller(500), mcp: mcp as never, jobPollPaceMs: 0, stepBudget: { limit: 4, used: 0 } });
  assert.notEqual(out.status, 'done');
});

test('waiting forever on a live process or job still ends, on the live-wait budget', async () => {
  // The bound every live wait shares (timeout, quiet, failure, match): no exemption is endless.
  const mcp = jobs(() => RUNNING);
  const out = await runAgentLoop({ ...base, ctx: await workspace(), provider: poller(500), mcp: mcp as never, jobPollPaceMs: 0 });
  assert.equal(out.status, 'failed');
  assert.match(out.report, /waited on the same still-running background process 30 times in a row/);
});

test('the fifth identical call is warned, not run; a different call or done after it saves the run', async () => {
  let n = 0;
  const seen: string[] = [];
  const provider: Provider = {
    id: 'warned',
    capabilities: ['write'],
    async send(messages: readonly Message[]): Promise<Turn> {
      n++;
      const last = messages.filter((m) => m.role === 'tool').at(-1);
      if (last !== undefined) seen.push(last.content);
      if (n > 5) return { text: '', toolCalls: [{ id: 'cd', name: 'done', input: { report: 'finished' } }], stop: 'tools' };
      return { text: '', toolCalls: [{ id: `c${n}`, name: 'write', input: { path: 'x.txt', content: 'x' } }], stop: 'tools' };
    },
  };
  const out = await runAgentLoop({ ...base, ctx: await workspace(), provider });
  assert.equal(out.status, 'done', out.report);
  assert.match(seen.at(-1) ?? '', /^NOT RUN: you asked for this same call 5 times/);
});

test('repeating the same call after the warning still ends the run', async () => {
  const provider: Provider = {
    id: 'ignores',
    capabilities: ['write'],
    async send(): Promise<Turn> {
      return { text: '', toolCalls: [{ id: `c${Math.random()}`, name: 'write', input: { path: 'x.txt', content: 'x' } }], stop: 'tools' };
    },
  };
  const out = await runAgentLoop({ ...base, ctx: await workspace(), provider });
  assert.equal(out.status, 'failed');
  assert.match(out.report, /same thing/i);
  assert.ok(out.steps <= 7, `in ${out.steps} steps`);
});
