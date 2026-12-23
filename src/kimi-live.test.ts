/**
 * Kimi runs in the Kimi Code CLI as Claude runs in Claude Code: one process
 * across a turn's tool calls, each result handed back into the same process
 * (kimi-live.ts). Proven through the real Router, the real agent loop and the
 * real live MCP server; only the CLI is a stand-in (fake-kimi-live.mjs), which
 * talks MCP to that server and prints the stream measured on Kimi Code 2.3.1.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KNOWN_PROVIDERS, createProvider } from './providers.ts';
import { Router } from './router.ts';
import { LiveRun, parkedCount } from './cli-live.ts';
import { KIMI_GATE_REFUSAL, agentFile, kimiEnv, kimiStream, kimiWire, kimiWireEnabled, parseKimi, renderConversation } from './kimi-live.ts';
import { withLive } from './test-fixtures/kimi-live-harness.ts';

const kimi = KNOWN_PROVIDERS.find((p) => p.id === 'kimi')!;
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC';

async function work(): Promise<string> {
  const w = await mkdtemp(join(tmpdir(), 'senka-kimi-work-'));
  await writeFile(join(w, 'notes.txt'), 'THE-NOTE-SAYS-SEVEN\n');
  await writeFile(join(w, 'a.txt'), 'ALPHA\n');
  return w;
}

test('one Kimi CLI process runs every tool call of the turn, and each result reaches the model', async () => {
  const w = await work();
  let r: Awaited<ReturnType<Router['run']>> | undefined;
  const seen = await withLive(
    [{ messages: [[{ name: 'read', input: { path: 'notes.txt' } }], [{ name: 'read', input: { path: 'a.txt' } }], [{ name: 'done', input: { report: 'it says seven' } }]], text: 'finished', usage: { inputOther: 39, output: 7, inputCacheRead: 3 } }],
    async () => {
      const router = new Router([createProvider(kimi)]);
      r = await router.run({ task: 'what do the notes say?', ctx: { workDir: w, scope: [] } as never, system: 'SENKA-SYSTEM-PROMPT', prefer: 'kimi' });
    },
  );
  assert.equal(r?.kind, 'completed');
  if (r?.kind === 'completed') {
    assert.equal(r.outcome.status, 'done', JSON.stringify(r.outcome.report));
    assert.ok(r.outcome.usage !== undefined, 'the turn carries usage');
    // The step that called `done`: its count is in the wire file before the call goes out.
    assert.equal(r.outcome.usage.inputTokens, 42, 'fresh input and the cache read');
    assert.equal(r.outcome.usage.outputTokens, 7);
    assert.equal(r.outcome.usage.cachedTokens, 3);
  }
  assert.equal(seen.starts.length, 1, 'ONE process for the whole turn, not one per step');
  assert.match(seen.results[0]!, /THE-NOTE-SAYS-SEVEN/, 'the real result, inside the same process');
  assert.match(seen.results[1]!, /ALPHA/);
  assert.equal(parkedCount(), 0, 'nothing is left parked once the loop has ended');
  const s = seen.starts[0]!;
  // The system prompt and the conversation ride in the agent file, with Senka's tools only.
  assert.match(s.agent, /^---\nname: senka\n/);
  assert.match(s.agent, /tools:\n  - mcp__senka__\*\n/);
  assert.match(s.agent, /SENKA-SYSTEM-PROMPT/);
  assert.match(s.agent, /CONVERSATION SO FAR:[\s\S]*what do the notes say\?/);
  assert.equal(s.argv[s.argv.indexOf('--output-format') + 1], 'stream-json');
  // The model and key go in as KIMI_MODEL_*; Senka's own key name never reaches the child.
  assert.equal(s.env['KIMI_MODEL_NAME'], kimi.model);
  assert.equal(s.env['KIMI_MODEL_API_KEY'], 'present');
  assert.equal(s.env['KIMI_CODING_API_KEY'], undefined);
  assert.equal(s.env['KIMI_CODE_NO_AUTO_UPDATE'], '1');
  assert.ok(s.env['KIMI_CODE_HOME']!.includes('senka-kimi-'), 'a home of its own, inside the scratch');
});

test('a tool of Kimi\'s own in the stream refuses the answer', () => {
  const stdout = [
    '{"role":"meta","type":"system.version","version":"2.3.1"}',
    '{"role":"assistant","tool_calls":[{"type":"function","id":"t1","function":{"name":"Bash","arguments":"{\\"command\\":\\"dir\\"}"}}]}',
    '{"role":"assistant","content":"done"}',
  ].join('\n');
  assert.throws(() => parseKimi(stdout, '', 0, '', [], 'k3'), /tool of its own \(Bash\)/);
});

test('a Senka call shown but never handed over refuses the answer; a failed hand-over is accounted for', () => {
  const stdout = [
    '{"role":"assistant","tool_calls":[{"type":"function","id":"t1","function":{"name":"mcp__senka__read","arguments":"{\\"path\\":\\"a\\"}"}}]}',
    '{"role":"assistant","content":"I read it"}',
  ].join('\n');
  assert.throws(() => parseKimi(stdout, '', 0, '', [], 'k3'), /went unrecorded/);
  const one = [{ id: 'live-1', name: 'read', input: { path: 'a' } }];
  assert.equal(parseKimi(stdout, '', 0, '{"name":"read","arguments":{"path":"a"}}\n', one, 'k3').text, 'I read it');
  assert.equal(parseKimi(stdout, '', 0, '{"name":"read","arguments":{"path":"a"},"failed":true}\n', [], 'k3').text, 'I read it');
});

test('a run that dies before any answer is read from stderr: a 401 is an auth failure', () => {
  assert.throws(
    () => parseKimi('{"role":"meta","type":"system.version","version":"2.3.1"}\n', 'error: failed to run prompt: provider.auth_error: 401 The API Key appears to be invalid', 1, '', [], 'k3'),
    (e: unknown) => (e as { kind?: string }).kind === 'auth',
  );
});

test('the stream reader: arguments arrive as a JSON string, the resume hint ends the answer, the version line is init', () => {
  const a = kimiStream.assistant('{"role":"assistant","content":"on it","tool_calls":[{"type":"function","id":"t","function":{"name":"mcp__senka__ping","arguments":"{\\"n\\":7}"}},{"type":"function","id":"u","function":{"name":"mcp__senka__other","arguments":"{}"}}]}', new Set(['ping']), 'mcp__senka__');
  assert.deepEqual(a, { said: ['on it'], calls: [{ name: 'ping', input: { n: 7 } }] });
  assert.equal(kimiStream.assistant('{"role":"tool","tool_call_id":"t","content":"pong-7"}', new Set(['ping']), 'mcp__senka__'), null);
  assert.equal(kimiStream.isResult('{"role":"meta","type":"session.resume_hint","session_id":"s"}'), true);
  assert.equal(kimiStream.isResult('{"role":"tool","content":"the file says session.resume_hint"}'), false);
  assert.equal(kimiStream.reachedInit('{"role":"meta","type":"system.version","version":"2.3.1"}\n'), true);
  // The print stream carries no usage (measured 2.3.1): it is read from the wire file (kimiWire).
  assert.equal(kimiStream.usage?.('{"role":"assistant","content":"on it"}'), null);
  assert.deepEqual(kimiStream.usage?.('{"role":"assistant","usage":{"prompt_tokens":100,"input_tokens":100,"completion_tokens":5,"output_tokens":5}}'), { inputTokens: 100, outputTokens: 5, cachedTokens: 0 });
});

test('the child environment: keys stripped, Kimi\'s own model and key set, depth mapped', () => {
  const env = kimiEnv(kimi, 'k3', 'max', 'C:/h', 'the-key', 5000, { PATH: 'p', KIMI_CODING_API_KEY: 'leak', ANTHROPIC_API_KEY: 'leak' });
  assert.equal(env['KIMI_CODING_API_KEY'], undefined);
  assert.equal(env['ANTHROPIC_API_KEY'], undefined);
  assert.equal(env['KIMI_MODEL_API_KEY'], 'the-key');
  assert.equal(env['KIMI_MODEL_NAME'], 'k3');
  assert.equal(env['KIMI_MODEL_BASE_URL'], kimi.baseUrl);
  assert.equal(env['KIMI_MODEL_THINKING_EFFORT'], 'high');
  // medium 400s on the CLI endpoint (measured 2026-11-24), so it collapses to high like xhigh/max.
  assert.equal(kimiEnv(kimi, 'k3', 'medium', 'C:/h', 'k', 1)['KIMI_MODEL_THINKING_EFFORT'], 'high');
  assert.equal(kimiEnv(kimi, 'k3', 'low', 'C:/h', 'k', 1)['KIMI_MODEL_THINKING_EFFORT'], 'low');
  assert.equal(kimiEnv(kimi, 'k3', undefined, 'C:/h', 'k', 1)['KIMI_MODEL_THINKING_EFFORT'], undefined);
  assert.equal(env['KIMI_MCP_TOOL_TIMEOUT_MS'], '5000');
  assert.equal(kimiEnv(kimi, 'kimi-for-coding-highspeed', undefined, 'C:/h', 'k', 1)['KIMI_MODEL_MAX_CONTEXT_SIZE'], '262144');
});

// --- Pictures: files Kimi opens with its own ReadMediaFile, held to Senka's list by a hook (kimi-gate.mjs) ---


test('without a picture nothing changes: no ReadMediaFile, no hook', () => {
  assert.match(agentFile('S', renderConversation([{ role: 'user', content: 'hi' }])), /tools:\n  - mcp__senka__\*\nsubagents/);
  // An image with no file written for it is still said to be unseen, never named.
  assert.match(renderConversation([{ role: 'user', content: 'hi', images: [{ mime: 'image/png', base64: PNG }] }]), /you cannot see images on this worker/);
});

test('numbering counts every role, so a later picture points at its own file', () => {
  const r = renderConversation(
    [
      { role: 'user', content: 'a', images: [{ mime: 'image/png', base64: PNG }] },
      { role: 'assistant', content: 'b', toolCalls: [{ id: 'c1', name: 'shot', input: {} }] },
      { role: 'tool', content: 'shot', toolCallId: 'c1', images: [{ mime: 'image/png', base64: PNG }] },
    ],
    ['C:/s/media-1.png', 'C:/s/media-2.png'],
  );
  assert.ok(r.includes('[user] [attached: image 1 at C:/s/media-1.png'), r);
  assert.ok(r.includes('[tool result for call c1] [attached: image 2 at C:/s/media-2.png'), r);
});

test('parseKimi: a read of a listed file passes, an unlisted one passes only when the gate refused it', () => {
  const media = ['C:/scratch/media-1.png'];
  const call = (id: string, path: string) => `{"role":"assistant","tool_calls":[{"type":"function","id":"${id}","function":{"name":"ReadMediaFile","arguments":${JSON.stringify(JSON.stringify({ path }))}}}]}`;
  const end = '{"role":"assistant","content":"red"}';
  assert.equal(parseKimi([call('r1', 'c:/scratch/media-1.png'), end].join('\n'), '', 0, '', [], 'k3', media).text, 'red');
  const refused = `{"role":"tool","tool_call_id":"r2","content":${JSON.stringify(KIMI_GATE_REFUSAL)}}`;
  assert.equal(parseKimi([call('r2', 'C:/Windows/x.png'), refused, end].join('\n'), '', 0, '', [], 'k3', media).text, 'red');
  assert.throws(() => parseKimi([call('r3', 'C:/Windows/x.png'), end].join('\n'), '', 0, '', [], 'k3', media), /ReadMediaFile on C:\/Windows\/x\.png/);
  // With no attachments, ReadMediaFile is a tool of its own like any other.
  assert.throws(() => parseKimi([call('r4', 'c:/scratch/media-1.png'), end].join('\n'), '', 0, '', [], 'k3'), /tool of its own \(ReadMediaFile\)/);
});

test('the wire record of a real Kimi Code 2.3.1 run: five steps, their cache reads and their reasoning', () => {
  // src/test-fixtures/live-samples/kimi-wire-2.3.1.jsonl: the wire file of a live turn (2026-12-22, k3.1-pro), cut to what the reader looks at.
  const home = mkdtempSync(join(tmpdir(), 'senka-kimi-wire-'));
  const dir = join(home, 'sessions', 'wd_x', 'session_y', 'agents', 'main');
  mkdirSync(dir, { recursive: true });
  const read = kimiWire(home);
  assert.deepEqual(read(), { usage: { inputTokens: 0, outputTokens: 0, cachedTokens: 0, cacheWriteTokens: 0 }, thinking: [] }, 'no file yet is no usage, not an error');
  copyFileSync(new URL('./test-fixtures/live-samples/kimi-wire-2.3.1.jsonl', import.meta.url), join(dir, 'wire.jsonl'));
  const first = read();
  // inputOther 7748 + inputCacheRead 26910: the input includes what was served from the cache, as for Claude.
  assert.deepEqual(first.usage, { inputTokens: 34658, outputTokens: 1887, cachedTokens: 26910, cacheWriteTokens: 0 });
  assert.equal(first.thinking?.length, 5);
  // Read again: nothing is counted twice. A line still being written waits for its newline.
  appendFileSync(join(dir, 'wire.jsonl'), '{"type":"usage.record","usage":{"inputOther":10,"output":1,"inputCacheRead":5,"inputCacheCreation":2}');
  assert.deepEqual(read().usage, first.usage);
  appendFileSync(join(dir, 'wire.jsonl'), '}\n');
  assert.deepEqual(read().usage, { inputTokens: 34675, outputTokens: 1888, cachedTokens: 26915, cacheWriteTokens: 2 });
  // The scratch folder is gone before the last hand-over: the totals stay.
  rmSync(home, { recursive: true, force: true });
  assert.deepEqual(read().usage, { inputTokens: 34675, outputTokens: 1888, cachedTokens: 26915, cacheWriteTokens: 2 });
});

test('a temporarily unavailable wire record cannot count the same tokens twice', async (t) => {
  let usage = { inputTokens: 100, outputTokens: 40, cachedTokens: 25 };
  let readable = true;
  const run = new LiveRun({
    offered: new Set(),
    prefix: 'mcp__senka__',
    stream: kimiStream,
    start: async () => ({
      child: spawn(process.execPath, ['-e', 'process.stdin.resume()']),
      callsFile: '',
      cleanup: async () => {},
      side: () => {
        if (!readable) throw new Error('wire temporarily unavailable');
        return { usage };
      },
    }),
    checkInit: () => {},
    final: () => ({ text: '', toolCalls: [] }),
    kill: async (_pid, child) => { child.kill(); },
  });
  t.after(() => run.dispose());
  await run.open();
  assert.deepEqual((await run.settle(0)).usage, usage);
  readable = false;
  assert.equal((await run.settle(0)).usage, undefined);
  readable = true;
  assert.equal((await run.settle(0)).usage, undefined);
  usage = { ...usage, cachedTokens: 30 };
  assert.deepEqual((await run.settle(0)).usage, { inputTokens: 0, outputTokens: 0, cachedTokens: 5 });
});

test('SENKA_KIMI_WIRE=0 is the way back: the wire record is not read', () => {
  const saved = process.env['SENKA_KIMI_WIRE'];
  try {
    delete process.env['SENKA_KIMI_WIRE'];
    assert.equal(kimiWireEnabled(), true);
    process.env['SENKA_KIMI_WIRE'] = '0';
    assert.equal(kimiWireEnabled(), false);
  } finally {
    if (saved === undefined) delete process.env['SENKA_KIMI_WIRE'];
    else process.env['SENKA_KIMI_WIRE'] = saved;
  }
});
