/**
 * A Claude step with tools runs LIVE: one CLI process across a turn's tool
 * calls, each result handed back into the same process (cli-live.ts).
 *
 * Measured 2026-10-08 (session c9553308): one process per step, 211-461 s per
 * step, 11 steps without an edit. Proven here through the real Router, the
 * real agent loop and the real live MCP server; only the CLI is a stand-in
 * (fake-claude-live.mjs), which talks MCP to that server like the real one.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { KNOWN_PROVIDERS, createProvider } from './providers.ts';
import { Router } from './router.ts';
import { claudeDelta, dropSpares, parkedCount, partialJsonString, spareCount, spareScope, type DeltaBlocks } from './cli-live.ts';
import { TOOLS } from './tools.ts';
import { CACHE_BOUNDARY } from './cache-boundary.ts';

const FAKE = join(dirname(fileURLToPath(import.meta.url)), 'test-fixtures', 'fake-claude-live.mjs');
const claude = KNOWN_PROVIDERS.find((p) => p.id === 'claude')!;

interface Plan {
  readonly messages: readonly (readonly { name: string; input: unknown }[])[];
  readonly text: string;
  readonly dieAfter?: number;
  readonly echo?: readonly { name: string; input: unknown }[];
  readonly thinkMs?: number;
  readonly lingerMs?: number;
  readonly idleDieMs?: number;
  readonly hangAfterFeed?: boolean;
  readonly noFinalNewline?: boolean;
}

async function withLive(
  plans: readonly Plan[],
  fn: () => Promise<void>,
): Promise<{ starts: number; results: { result: string; isError: boolean }[]; fed: { fed: number; waitedMs: number; stdin: string; system: string }[] }> {
  const dir = mkdtempSync(join(tmpdir(), 'senka-live-'));
  const log = join(dir, 'log.jsonl');
  const file = join(dir, 'plans.json');
  writeFileSync(log, '');
  writeFileSync(file, JSON.stringify(plans));
  const saved = { js: process.env['SENKA_FAKE_CLI_JS'], log: process.env['FAKE_LIVE_LOG'], plans: process.env['FAKE_LIVE_PLANS'] };
  process.env['SENKA_FAKE_CLI_JS'] = FAKE;
  process.env['FAKE_LIVE_LOG'] = log;
  process.env['FAKE_LIVE_PLANS'] = file;
  try {
    await fn();
  } finally {
    for (const [k, v] of [['SENKA_FAKE_CLI_JS', saved.js], ['FAKE_LIVE_LOG', saved.log], ['FAKE_LIVE_PLANS', saved.plans]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
  const lines = readFileSync(log, 'utf8')
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map((l) => JSON.parse(l) as { start?: number; result?: string; isError?: boolean; fed?: number; waitedMs?: number; stdin?: string; system?: string });
  return {
    starts: lines.filter((l) => l.start !== undefined).length,
    results: lines.filter((l) => l.result !== undefined).map((l) => ({ result: l.result!, isError: l.isError === true })),
    fed: lines.filter((l) => l.fed !== undefined).map((l) => ({ fed: l.fed!, waitedMs: l.waitedMs ?? 0, stdin: l.stdin ?? '', system: l.system ?? '' })),
  };
}

/**
 * How many fake CLIs have logged their start. A spare counts in the pool the
 * moment it is spawned, but the fake picks its plan by this count when ITS
 * Node is up: a step started before then races the spare for the same plan.
 */
function startsLogged(): number {
  const log = process.env['FAKE_LIVE_LOG'];
  if (log === undefined) return 0;
  return readFileSync(log, 'utf8').split('\n').filter((l) => l.includes('"start"')).length;
}

/** The spare is in the pool AND its process is up (it has taken its plan). */
async function spareUp(starts: number): Promise<void> {
  await until(() => spareCount() === 1 && startsLogged() >= starts, 15_000, 'the spare to start');
}

/** Until `cond` holds, polled; fails the test after `ms`. */
async function until(cond: () => boolean, ms: number, what: string): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

async function work(): Promise<string> {
  const w = await mkdtemp(join(tmpdir(), 'senka-live-work-'));
  await writeFile(join(w, 'notes.txt'), 'THE-NOTE-SAYS-SEVEN\n');
  await writeFile(join(w, 'a.txt'), 'ALPHA\n');
  await writeFile(join(w, 'b.txt'), 'BETA\n');
  return w;
}

test('one CLI process survives the step warning and returns a batch intact', async () => {
  const w = await work();
  let r: Awaited<ReturnType<Router['run']>> | undefined;
  const seen = await withLive(
    [
      {
        messages: [
          [{ name: 'read', input: { path: 'notes.txt' } }],
          // Two calls in ONE assistant message: handed to the loop as one step.
          [{ name: 'read', input: { path: 'a.txt' } }, { name: 'read', input: { path: 'b.txt' } }],
          [{ name: 'done', input: { report: 'it says seven' } }],
        ],
        text: 'finished',
      },
    ],
    async () => {
      const router = new Router([createProvider(claude)]);
      r = await router.run({ task: 'what do the notes say?', ctx: { workDir: w, scope: [] } as never, system: 's', prefer: 'claude', maxSteps: 3 });
    },
  );
  assert.equal(r?.kind, 'completed');
  if (r?.kind === 'completed') assert.equal(r.outcome.status, 'done', JSON.stringify(r.outcome.report));
  assert.equal(seen.starts, 1, 'ONE process for the whole turn, not one per step');
  assert.match(seen.results[0]!.result, /Senka's step budget.*LAST STEPS/s);
  assert.match(seen.results[0]!.result, /THE-NOTE-SAYS-SEVEN/, 'the real result, inside the same process');
  assert.match(seen.results[1]!.result, /ALPHA/);
  assert.match(seen.results[2]!.result, /BETA/);
  assert.ok(seen.results.slice(0, 3).every((x) => !x.isError));
  assert.equal(parkedCount(), 0, 'nothing is left parked once the loop has ended');
});

/** Seven single-call messages and `done` under a budget of 5 model steps (below 5 the budget's own warnings would change the instructions, which starts a new process). */
async function eightCallsOnFiveSteps(thinkMs?: number): Promise<Awaited<ReturnType<Router['run']>> | undefined> {
  const w = await work();
  let r: Awaited<ReturnType<Router['run']>> | undefined;
  const calls = [
    { name: 'read', input: { path: 'notes.txt' } },
    { name: 'read', input: { path: 'a.txt' } },
    { name: 'read', input: { path: 'b.txt' } },
    { name: 'list', input: { path: '.' } },
    { name: 'glob', input: { pattern: '*.txt' } },
    { name: 'glob', input: { pattern: 'a*' } },
    { name: 'grep', input: { pattern: 'ALPHA' } },
    { name: 'done', input: { report: 'it says seven' } },
  ];
  await withLive([{ messages: calls.map((c) => [c]), text: 'finished', ...(thinkMs !== undefined ? { thinkMs } : {}) }], async () => {
    r = await new Router([createProvider(claude)]).run({ task: 'what do the notes say?', ctx: { workDir: w, scope: [] } as never, system: 's', prefer: 'claude', maxSteps: 5 });
  });
  return r;
}

test('calls the model sent together cost ONE step of the budget, though the CLI hands them over one by one (session 0a72ef8a)', async () => {
  // 2026-12-16: 13 model steps were charged as 20 (one step held 7 calls), so a light turn was ended "exhausted" with its report and page delivered.
  const r = await eightCallsOnFiveSteps();
  assert.equal(r?.kind, 'completed');
  if (r?.kind === 'completed') assert.equal(r.outcome.status, 'done', r.outcome.report);
});

test('calls the model thought about one after another are still charged a step each', async () => {
  const r = await eightCallsOnFiveSteps(1_500);
  assert.ok(r !== undefined && 'outcome' in r && r.outcome?.status === 'exhausted', JSON.stringify(r).slice(0, 300));
});

test('a live turn that ends with done carries every message\'s tokens, not 0 (TODO -339)', async () => {
  // Until 2026-10-13 a live step ending in tool calls carried no usage, and a
  // turn closed by `done` was disposed before the CLI's `result`: 86 of 175
  // turns since 2026-10-10 recorded 0 tokens. Each message's usage now comes
  // from its message_delta stream event.
  const w = await work();
  let r: Awaited<ReturnType<Router['run']>> | undefined;
  await withLive(
    [
      {
        messages: [
          [{ name: 'read', input: { path: 'notes.txt' } }],
          [{ name: 'read', input: { path: 'a.txt' } }],
          [{ name: 'done', input: { report: 'it says seven' } }],
        ],
        text: 'finished',
      },
    ],
    async () => {
      const router = new Router([createProvider(claude)]);
      r = await router.run({ task: 'what do the notes say?', ctx: { workDir: w, scope: [] } as never, system: 's', prefer: 'claude' });
    },
  );
  assert.equal(r?.kind, 'completed');
  if (r?.kind !== 'completed') return;
  assert.equal(r.outcome.status, 'done', JSON.stringify(r.outcome.report));
  const u = r.outcome.usage;
  assert.ok(u !== undefined, 'the turn reports usage');
  // Three messages (100, 200, 300 output; 1000 input each): the done message included.
  assert.equal(u.outputTokens, 600, 'every message counted once, the one that called done too');
  assert.equal(u.inputTokens, 3000);
  assert.equal(u.cachedTokens, 2700);
  assert.equal(u.cacheWriteTokens, 150);
  assert.equal(u.thinkingTokens, 30);
});

test('a message after the results is never handed down a tool result: the parked process is let go, the step starts fresh', async () => {
  const provider = createProvider(claude);
  const tools = TOOLS.filter((t) => t.name === 'read');
  let second: Awaited<ReturnType<typeof provider.send>> | undefined;
  const seen = await withLive(
    [
      { messages: [[{ name: 'read', input: { path: 'a.txt' } }]], text: 'never' },
      { messages: [], text: 'understood, stopping' },
    ],
    async () => {
      const first = await provider.send([{ role: 'user', content: 'go' }], tools, 's');
      assert.equal(first.toolCalls.length, 1);
      assert.equal(parkedCount(), 1, 'parked after its first call');
      const call = first.toolCalls[0]!;
      second = await provider.send(
        [
          { role: 'user', content: 'go' },
          { role: 'assistant', content: first.text, toolCalls: first.toolCalls },
          { role: 'tool', content: 'ALPHA', toolCallId: call.id },
          { role: 'user', content: 'stop, do not touch b.txt' },
        ],
        tools,
        's',
      );
    },
  );
  assert.equal(second?.text, 'understood, stopping');
  assert.equal(seen.starts, 2, 'a fresh process, where the message is a real user turn');
  // The old process is killed right after its held call is ended; it may die
  // before it writes that down. What it did see must be the ending, nothing else.
  assert.ok(seen.results.length <= 1);
  for (const r of seen.results) {
    assert.equal(r.isError, true, 'the held call was ended, not answered');
    assert.doesNotMatch(r.result, /ALPHA|stop, do not/, 'nothing was smuggled into the old process');
  }
  assert.equal(parkedCount(), 0);
});

test('a call that ran live and is ALSO listed in the structured answer is not run a second time', async () => {
  const provider = createProvider(claude);
  const tools = TOOLS.filter((t) => t.name === 'bash');
  const commit = { name: 'bash', input: { command: 'git commit -m x' } };
  const other = { name: 'bash', input: { command: 'git log -1' } };
  let last: Awaited<ReturnType<typeof provider.send>> | undefined;
  await withLive([{ messages: [[commit]], text: 'committed', echo: [commit, other] }], async () => {
    const first = await provider.send([{ role: 'user', content: 'commit it' }], tools, 's');
    assert.deepEqual(first.toolCalls.map((c) => c.input), [commit.input]);
    last = await provider.send(
      [
        { role: 'user', content: 'commit it' },
        { role: 'assistant', content: first.text, toolCalls: first.toolCalls },
        { role: 'tool', content: '[main 1a2b3c] x', toolCallId: first.toolCalls[0]!.id },
      ],
      tools,
      's',
    );
  });
  assert.equal(last?.text, 'committed');
  assert.deepEqual(last?.toolCalls.map((c) => c.input), [other.input], 'the commit that already ran is dropped; a call it never made still runs');
  assert.equal(parkedCount(), 0);
});

test('a parked process that dies is not the end: the step starts fresh from the conversation', async () => {
  const w = await work();
  let r: Awaited<ReturnType<Router['run']>> | undefined;
  const seen = await withLive(
    [
      // Dies right after its first tool result.
      { messages: [[{ name: 'read', input: { path: 'notes.txt' } }], [{ name: 'read', input: { path: 'a.txt' } }]], text: 'never', dieAfter: 1 },
      // The fresh process carries on and finishes.
      { messages: [[{ name: 'done', input: { report: 'seven' } }]], text: 'finished' },
    ],
    async () => {
      const router = new Router([createProvider(claude)]);
      r = await router.run({ task: 'what do the notes say?', ctx: { workDir: w, scope: [] } as never, system: 's', prefer: 'claude' });
    },
  );
  assert.equal(r?.kind, 'completed');
  if (r?.kind === 'completed') assert.equal(r.outcome.status, 'done', JSON.stringify(r.outcome.report));
  assert.equal(seen.starts, 2, 'the dead process was replaced, once');
  assert.match(seen.results[0]!.result, /THE-NOTE-SAYS-SEVEN/);
  assert.equal(parkedCount(), 0);
});

test('the answer is taken from the result line, not after the process exits', async () => {
  // Measured 2026-10-15: the real CLI exits 2.1-2.3 s after its result, and
  // every Copilot answer waited for that exit. Here it lingers 8 s.
  const provider = createProvider(claude);
  const tools = TOOLS.filter((t) => t.name === 'read');
  let took = 0;
  let answer: Awaited<ReturnType<typeof provider.send>> | undefined;
  await withLive([{ messages: [], text: 'quick answer', lingerMs: 8_000 }], async () => {
    const t0 = Date.now();
    answer = await provider.send([{ role: 'user', content: 'hi' }], tools, 's');
    took = Date.now() - t0;
  });
  assert.equal(answer?.text, 'quick answer');
  assert.ok(took < 6_000, `answered in ${took} ms -- it waited for the lingering exit`);
});

test('a Copilot-style step leaves a spare, and the next step with the same instructions is answered by it', async () => {
  const provider = createProvider(claude);
  const tools = TOOLS.filter((t) => t.name === 'read');
  let second: Awaited<ReturnType<typeof provider.send>> | undefined;
  const seen = await withLive(
    [
      { messages: [], text: 'first answer' },
      { messages: [], text: 'second answer' },
      { messages: [], text: 'never fed' },
    ],
    async () => {
      try {
        await spareScope.run(true, async () => {
          await provider.send([{ role: 'user', content: 'one' }], tools, 's');
          await spareUp(2);
          // The spare sits started; the person reads the first answer meanwhile.
          await new Promise((r) => setTimeout(r, 800));
          second = await provider.send([{ role: 'user', content: 'two' }], tools, 's');
        });
      } finally {
        await dropSpares();
      }
    },
  );
  assert.equal(second?.text, 'second answer');
  assert.deepEqual(seen.fed.map((f) => f.fed), [0, 1], 'the second step went to the process started ahead, not a new one');
  // Counted from the fake's own start (after its Node boot), so under the 800 ms slept.
  assert.ok(seen.fed[1]!.waitedMs >= 300, `the spare was started before its prompt came (waited ${seen.fed[1]!.waitedMs} ms)`);
  assert.equal(spareCount(), 0);
});

test('memories and skills chosen per message do not stop the spare: they go in with the prompt, the stable rules stay the system', async () => {
  // buildContext (knowledge.ts) scores memories and skills on each message's
  // words, below CACHE_BOUNDARY. Kept in the system, every message would ask
  // for different instructions and no spare would ever fit.
  const provider = createProvider(claude);
  const tools = TOOLS.filter((t) => t.name === 'read');
  const sys = (picked: string) => `STABLE RULES\n\n${CACHE_BOUNDARY}\n\n# Relevant measured findings\n\n- ${picked}`;
  let second: Awaited<ReturnType<typeof provider.send>> | undefined;
  const seen = await withLive(
    [
      { messages: [], text: 'first answer' },
      { messages: [], text: 'second answer' },
      { messages: [], text: 'never fed' },
    ],
    async () => {
      try {
        await spareScope.run(true, async () => {
          await provider.send([{ role: 'user', content: 'one' }], tools, sys('MEMORY-PICKED-FOR-ONE'));
          await spareUp(2);
          second = await provider.send([{ role: 'user', content: 'two' }], tools, sys('MEMORY-PICKED-FOR-TWO'));
        });
      } finally {
        await dropSpares();
      }
    },
  );
  assert.equal(second?.text, 'second answer');
  assert.deepEqual(seen.fed.map((f) => f.fed), [0, 1], 'the spare answered although the picked memory changed');
  const fedTwo = seen.fed[1]!;
  assert.match(fedTwo.system, /STABLE RULES/);
  assert.doesNotMatch(fedTwo.system, /MEMORY-PICKED/, 'nothing chosen per message in the process instructions');
  assert.match(fedTwo.stdin, /MEMORY-PICKED-FOR-TWO/, "this message's own pick reached the model, with the prompt");
  assert.doesNotMatch(fedTwo.stdin, /MEMORY-PICKED-FOR-ONE/);
  assert.doesNotMatch(fedTwo.stdin + fedTwo.system, /senka:cache-boundary/, 'the marker is never sent as text');
});

test('outside a spare scope too, only the stable rules are the system: the picked part goes with the prompt (cache)', async () => {
  const provider = createProvider(claude);
  const tools = TOOLS.filter((t) => t.name === 'read');
  const seen = await withLive([{ messages: [], text: 'plain' }], async () => {
    await provider.send([{ role: 'user', content: 'one' }], tools, `STABLE RULES\n\n${CACHE_BOUNDARY}\n\nPICKED-PART`);
  });
  assert.match(seen.fed[0]!.system, /STABLE RULES/);
  assert.doesNotMatch(seen.fed[0]!.system, /PICKED-PART/, 'nothing chosen per message in the process instructions');
  assert.match(seen.fed[0]!.stdin, /PICKED-PART/, "the message's own part reached the model, with the prompt");
  assert.doesNotMatch(seen.fed[0]!.stdin + seen.fed[0]!.system, /senka:cache-boundary/, 'the marker is never sent as text');
});

test('a step with different instructions never takes a spare started for others', async () => {
  const provider = createProvider(claude);
  const tools = TOOLS.filter((t) => t.name === 'read');
  let second: Awaited<ReturnType<typeof provider.send>> | undefined;
  const seen = await withLive(
    [
      { messages: [], text: 'first answer' },
      { messages: [], text: 'spare for s' },
      { messages: [], text: 'answer under other instructions' },
    ],
    async () => {
      try {
        await spareScope.run(true, async () => {
          await provider.send([{ role: 'user', content: 'one' }], tools, 's');
          await spareUp(2);
          second = await provider.send([{ role: 'user', content: 'two' }], tools, 'other instructions');
        });
      } finally {
        await dropSpares();
      }
    },
  );
  assert.equal(second?.text, 'answer under other instructions');
  assert.deepEqual(seen.fed.map((f) => f.fed), [0, 2], 'the spare for other instructions was left unfed');
});

test('a spare that died while it waited is passed over: the step starts cold and answers', async () => {
  const provider = createProvider(claude);
  const tools = TOOLS.filter((t) => t.name === 'read');
  let second: Awaited<ReturnType<typeof provider.send>> | undefined;
  const seen = await withLive(
    [
      { messages: [], text: 'first answer' },
      { messages: [], text: 'the dead spare', idleDieMs: 100 },
      { messages: [], text: 'cold answer' },
    ],
    async () => {
      try {
        await spareScope.run(true, async () => {
          await provider.send([{ role: 'user', content: 'one' }], tools, 's');
          await spareUp(2);
          await new Promise((r) => setTimeout(r, 600));
          second = await provider.send([{ role: 'user', content: 'two' }], tools, 's');
        });
      } finally {
        await dropSpares();
      }
    },
  );
  assert.equal(second?.text, 'cold answer');
  assert.deepEqual(seen.fed.map((f) => f.fed), [0, 2]);
});

test('a result with no newline after it still ends a resumed run as an answer, not a death', async () => {
  // The close handler flushes the last partial line; it must count as the
  // result too, or a run that already answered live calls is "died" and redone.
  const provider = createProvider(claude);
  const tools = TOOLS.filter((t) => t.name === 'read');
  let last: Awaited<ReturnType<typeof provider.send>> | undefined;
  const seen = await withLive([{ messages: [[{ name: 'read', input: { path: 'a.txt' } }]], text: 'read it', noFinalNewline: true }], async () => {
    const first = await provider.send([{ role: 'user', content: 'read a' }], tools, 's');
    last = await provider.send(
      [
        { role: 'user', content: 'read a' },
        { role: 'assistant', content: first.text, toolCalls: first.toolCalls },
        { role: 'tool', content: 'ALPHA', toolCallId: first.toolCalls[0]!.id },
      ],
      tools,
      's',
    );
  });
  assert.equal(last?.text, 'read it');
  assert.equal(seen.starts, 1, 'the same process answered; nothing was started over');
});

test('a spare stuck before it reports its session is dropped in seconds, and the step answers cold', async () => {
  const provider = createProvider(claude);
  const tools = TOOLS.filter((t) => t.name === 'read');
  let second: Awaited<ReturnType<typeof provider.send>> | undefined;
  let took = 0;
  const seen = await withLive(
    [
      { messages: [], text: 'first answer' },
      { messages: [], text: 'stuck spare', hangAfterFeed: true },
      { messages: [], text: 'cold answer' },
    ],
    async () => {
      try {
        await spareScope.run(true, async () => {
          await provider.send([{ role: 'user', content: 'one' }], tools, 's');
          await spareUp(2);
          const t0 = Date.now();
          second = await provider.send([{ role: 'user', content: 'two' }], tools, 's');
          took = Date.now() - t0;
        });
      } finally {
        await dropSpares();
      }
    },
  );
  assert.equal(second?.text, 'cold answer');
  assert.deepEqual(seen.fed.map((f) => f.fed), [0, 1, 2], 'the stuck spare took the prompt, then a cold process answered');
  assert.ok(took < 30_000, `the stuck spare held the step ${took} ms -- bounded by the init wait, not the step limit`);
});

test('no spare is started outside a spare scope (ordinary sessions)', async () => {
  const provider = createProvider(claude);
  const tools = TOOLS.filter((t) => t.name === 'read');
  const seen = await withLive([{ messages: [], text: 'plain' }], async () => {
    await provider.send([{ role: 'user', content: 'one' }], tools, 's');
    await new Promise((r) => setTimeout(r, 300));
  });
  assert.equal(spareCount(), 0);
  assert.equal(seen.starts, 1);
});

test('Chat streaming: the growing answer field of a tool call decodes as far as it is complete', () => {
  assert.equal(partialJsonString('{"tool_calls":[],"te', 'text'), null);
  assert.equal(partialJsonString('{"text":"Beo', 'text'), 'Beo');
  const bs = String.fromCharCode(92); // a backslash, spelled out so no escaping layer eats it
  assert.equal(partialJsonString(`{"text":"a${bs}nb${bs}`, "text"), `a${String.fromCharCode(10)}b`, "an escape cut in half waits");
  assert.equal(partialJsonString(`{"text":"${bs}u010`, "text"), "");
  assert.equal(partialJsonString(`{"text":"${bs}u010d"}`, "text"), "č");
  // A nested, escaped "text" inside another string is not the answer field.
  assert.equal(partialJsonString(`{"tool_calls":[{"input_json":"{${bs}"text${bs}":${bs}"x`, "text"), null);
});

test('Chat streaming: text blocks and the StructuredOutput / done answer pass on, other tool calls do not', () => {
  const ev = (event: unknown): string => JSON.stringify({ type: 'stream_event', event });
  const blocks: DeltaBlocks = new Map();
  const seen = (event: unknown): string => claudeDelta(ev(event), blocks);
  seen({ type: 'message_start', message: {} });
  seen({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
  assert.equal(seen({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Gledam. ' } }), 'Gledam. ');
  seen({ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', name: 'mcp__senka__read' } });
  assert.equal(seen({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"path":"a.ts"}' } }), '');
  seen({ type: 'message_start', message: {} });
  seen({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', name: 'StructuredOutput' } });
  const parts = ['{"te', 'xt":"Odg', 'ovor', ' je 4', '2.","tool_calls":[]}'].map((p) => seen({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: p } }));
  assert.deepEqual(parts, ['', 'Odg', 'ovor', ' je 4', '2.']);
  seen({ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', name: 'mcp__senka__done' } });
  assert.equal(seen({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"report":"Gotovo' } }), 'Gotovo');
});
