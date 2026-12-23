/**
 * DeepSeek runs in the DeepSeek Harness as Kimi runs in Kimi Code and Claude
 * in Claude Code: one process across a turn's tool calls (dsh-live.ts).
 * Proven through the real Router, agent loop and live MCP server; only the
 * harness is a stand-in (fake-dsh-live.mjs) printing the measured --json stream.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { KNOWN_PROVIDERS, createProvider } from './providers.ts';
import { Router } from './router.ts';
import { deepSeekWebSearch } from './research.ts';
import { parkedCount } from './cli-live.ts';
import { DSH_OWN_TOOLS, dshEnv, dshSettings, dshStream, dshUsage, parseDsh } from './dsh-live.ts';

const FAKE = join(dirname(fileURLToPath(import.meta.url)), 'test-fixtures', 'fake-dsh-live.mjs');
const ds = KNOWN_PROVIDERS.find((p) => p.id === 'deepseek')!;

interface Plan {
  readonly messages: readonly (readonly { name: string; input: unknown }[])[];
  readonly text: string;
  readonly own?: string;
  readonly reason?: 'max-tokens';
}
interface Start { argv: string[]; task: string; patch: { id?: string; disabled?: boolean; config?: Record<string, unknown> }[]; settings: Record<string, Record<string, unknown>>; env: Record<string, string> }

async function withLive(plans: readonly Plan[], fn: () => Promise<void>): Promise<{ starts: Start[]; results: string[] }> {
  const dir = mkdtempSync(join(tmpdir(), 'senka-dsh-live-'));
  const log = join(dir, 'log.jsonl');
  writeFileSync(log, '');
  writeFileSync(join(dir, 'plans.json'), JSON.stringify(plans));
  const keys = ['SENKA_FAKE_DSH_JS', 'FAKE_DSH_LOG', 'FAKE_DSH_PLANS', 'DEEPSEEK_API_KEY', 'SENKA_DSH_LIVE'] as const;
  const saved = keys.map((k) => process.env[k]);
  process.env['SENKA_FAKE_DSH_JS'] = FAKE;
  process.env['FAKE_DSH_LOG'] = log;
  process.env['FAKE_DSH_PLANS'] = join(dir, 'plans.json');
  process.env['DEEPSEEK_API_KEY'] = 'test-key';
  delete process.env['SENKA_DSH_LIVE'];
  try {
    await fn();
  } finally {
    keys.forEach((k, i) => (saved[i] === undefined ? delete process.env[k] : (process.env[k] = saved[i])));
  }
  const lines = readFileSync(log, 'utf8').split('\n').filter((l) => l.trim() !== '').map((l) => JSON.parse(l) as Partial<Start> & { start?: number; result?: string });
  return { starts: lines.filter((l) => l.start !== undefined) as Start[], results: lines.filter((l) => l.result !== undefined).map((l) => l.result!) };
}

test('one DeepSeek harness process runs every tool call of the turn, and each result reaches the model', async () => {
  const w = await mkdtemp(join(tmpdir(), 'senka-dsh-work-'));
  await writeFile(join(w, 'notes.txt'), 'THE-NOTE-SAYS-SEVEN\n');
  await writeFile(join(w, 'a.txt'), 'ALPHA {{cwd}}\n');
  let r: Awaited<ReturnType<Router['run']>> | undefined;
  const seen = await withLive(
    [{ messages: [[{ name: 'read', input: { path: 'notes.txt' } }], [{ name: 'read', input: { path: 'a.txt' } }], [{ name: 'done', input: { report: 'it says seven' } }]], text: 'finished' }],
    async () => {
      r = await new Router([createProvider(ds)]).run({ task: 'what do the notes say? {{model}}', ctx: { workDir: w, scope: [] } as never, system: 'SENKA-SYSTEM-PROMPT', prefer: 'deepseek' });
    },
  );
  assert.equal(r?.kind, 'completed');
  if (r?.kind === 'completed') assert.equal(r.outcome.status, 'done', JSON.stringify(r.outcome.report));
  assert.equal(seen.starts.length, 1, 'ONE process for the whole turn, not one per step');
  assert.match(seen.results[0]!, /THE-NOTE-SAYS-SEVEN/, 'the real result, inside the same process');
  assert.match(seen.results[1]!, /ALPHA/);
  assert.equal(parkedCount(), 0, 'nothing is left parked once the loop has ended');
  // Three steps, the third closed by `done`: its step_end comes after the call, and is waited for (cli-live.ts settle).
  if (r?.kind === 'completed') {
    assert.ok((r.outcome.usage?.inputTokens ?? 0) >= 480, `the step that called done is counted too: ${JSON.stringify(r.outcome.usage)}`);
    assert.ok((r.outcome.usage?.cachedTokens ?? 0) >= 180, `the cache read is counted: ${JSON.stringify(r.outcome.usage)}`);
  }
  const s = seen.starts[0]!;
  // Instructions and conversation ride on stdin, braces untouched; no task argument.
  assert.match(s.task, /SENKA-SYSTEM-PROMPT/);
  assert.match(s.task, /CONVERSATION SO FAR:[\s\S]*what do the notes say\? \{\{model\}\}/);
  assert.deepEqual(s.argv.slice(0, 2), ['--profile', 'headless']);
  // Every own tool off, the stream on, the model is the provider's.
  const off = new Set(s.patch.filter((p) => p.disabled === true).map((p) => p.id));
  for (const id of DSH_OWN_TOOLS) assert.ok(off.has(id), `${id} disabled`);
  assert.deepEqual(s.patch.find((p) => p.id === 'headless-runner')?.config, { json: true });
  assert.equal(s.patch.find((p) => p.id === 'agent-default-model')?.config?.['model'], ds.model);
  const route = (s.settings['llm-pi-ai']!['providers'] as Record<string, { baseURL: string; apiKeyEnv: string }>)['senka']!;
  assert.equal(route.baseURL, ds.baseUrl);
  // The key by reference, under a name of its own; Senka's own key name never reaches the child.
  assert.equal(s.env[route.apiKeyEnv], 'present');
  assert.equal(s.env['DEEPSEEK_API_KEY'], undefined);
  assert.ok(s.env['DSH_HOME']!.includes('senka-dsh-'), 'a home of its own, inside the scratch');
});

test('a tool of the harness\'s own in the stream refuses the answer', () => {
  const stdout = ['{"type":"session","sessionId":"s"}', '{"type":"tool_call","callId":"c","tool":"bash","input":{}}', '{"type":"final","text":"done"}'].join('\n');
  assert.throws(() => parseDsh(stdout, '', 0, '', [], 'm'), /tool of its own \(bash\)/);
});

test('a turn that failed in-turn is refused even with a final event; an unrecorded call too', () => {
  const failed = ['{"type":"status","phase":"turn_end","turn":1,"reason":{"kind":"error"}}', '{"type":"final","text":""}'].join('\n');
  assert.throws(() => parseDsh(failed, 'dsh: MISSING_CREDENTIAL: no API key', 1, '', [], 'm'), /turn ended "error"/);
  const shown = ['{"type":"tool_call","callId":"c","tool":"mcp__senka__read","input":{"path":"a"}}', '{"type":"status","phase":"turn_end","turn":1,"reason":{"kind":"completed"}}', '{"type":"final","text":"I read it"}'].join('\n');
  assert.throws(() => parseDsh(shown, '', 0, '', [], 'm'), /went unrecorded/);
  assert.equal(parseDsh(shown, '', 0, '', [{ id: 'live-1', name: 'read', input: { path: 'a' } }], 'm').text, 'I read it');
});

test('a max-tokens turn starts one charged continuation with its completed calls intact', async () => {
  const w = await mkdtemp(join(tmpdir(), 'senka-dsh-work-'));
  const write = { name: 'write', input: { path: 'once.txt', content: 'written once' } };
  await writeFile(join(w, 'verify.test.mjs'), "import { readFileSync } from 'node:fs';\nconsole.log(readFileSync('once.txt', 'utf8'));\n");
  await writeFile(join(w, 'package.json'), JSON.stringify({ scripts: { 'test:files': 'node' } }));
  const check = { name: 'bash', input: { command: 'npm run test:files -- verify.test.mjs' } };
  const edit = { name: 'edit', input: { path: 'once.txt', old: 'written once', new: 'edited once' } };
  const limited = { messages: [[write], [check]], text: 'a partial answer', reason: 'max-tokens' as const };
  const router = new Router([createProvider(ds)]);
  const run = (maxSteps: number) => router.run({
    task: 'write the result',
    ctx: { workDir: w, scope: [] } as never,
    system: '',
    prefer: 'deepseek',
    maxSteps,
  });
  const seen = await withLive([limited, {
    messages: [[write], [check], [edit], [check], [check], [{ name: 'done', input: { report: 'finished' } }]],
    text: 'finished',
  }], async () => {
    // Keep the normal wrap-up warning out of the first process so this isolates the output limit.
    const result = await run(12);
    assert.equal(result.kind, 'completed');
    if (result.kind === 'completed') {
      assert.equal(result.outcome.status, 'done');
      assert.ok((result.outcome.usage?.outputTokens ?? 0) >= 40);
    }
  });
  assert.equal(readFileSync(join(w, 'once.txt'), 'utf8'), 'edited once');
  assert.equal(seen.starts.length, 2);
  assert.deepEqual(seen.starts[0]?.settings, seen.starts[1]?.settings);
  assert.match(seen.starts[1]!.task, /tool result for call[\s\S]*partial answer[\s\S]*one continuation/);
  assert.match(seen.results[1]!, /written once/);
  assert.match(seen.results[2]!, /already has a result/, 'an earlier write stays blocked');
  assert.match(seen.results[3]!, /already has a result/, 'the test has no new state to check yet');
  assert.match(seen.results[5]!, /edited once/, 'the same test runs after the edit');
  assert.match(seen.results[6]!, /already has a result/, 'another repeat needs another edit');

  const exhausted = { messages: [], text: '', reason: 'max-tokens' as const };
  for (const [limit, expectedStarts] of [[1, 1], [6, 2]] as const) {
    const attempts = await withLive([exhausted], async () => {
      const result = await run(limit);
      assert.equal(result.kind, 'completed');
      if (result.kind === 'completed') {
        assert.equal(result.outcome.status, 'failed');
        assert.match(result.outcome.report, /no continuation remaining/);
      }
    });
    assert.equal(attempts.starts.length, expectedStarts);
  }
});

test('native DeepSeek search and page fetch use Senka and invalid calls never reach the network', async (t) => {
  const w = await mkdtemp(join(tmpdir(), 'senka-dsh-work-'));
  const network: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string | URL, init?: RequestInit) => {
    network.push(String(url));
    if (String(url) === 'https://api.deepseek.com/anthropic/v1/messages') {
      const request = JSON.parse(String(init?.body));
      assert.deepEqual(request.tools, [{ type: 'web_search_20250305', name: 'web_search', max_uses: 1 }]);
      assert.match(request.messages[0].content, /public topic/);
      return Response.json({ content: [
        { type: 'web_search_tool_result', content: [{ type: 'web_search_result', title: 'Source', url: 'https://example.com/source' }] },
        { type: 'text', text: 'Native search found a source' },
      ] });
    }
    return new Response('page body');
  });
  const seen = await withLive([{ messages: [
    [{ name: 'shell_typo', input: {} }],
    [{ name: 'web_search', input: [] }],
    [{ name: 'web_search', input: null }],
    [{ name: 'web_search', input: { query: 'public topic', max: 99 } }],
    [{ name: 'web_search', input: { query: 'public topic' } }],
    [{ name: 'fetch', input: { url: 'https://127.0.0.1/' } }],
    [{ name: 'fetch', input: { url: 'https://example.com/source' } }],
  ], text: 'finished' }], async () => {
    const result = await new Router([createProvider(ds)]).run({
      task: 'look up a public topic',
      ctx: { workDir: w, scope: [] } as never,
      system: '',
      prefer: 'deepseek',
      webResearch: {
        generic: false,
        nativeSearch: { deepseek: deepSeekWebSearch },
        search: () => assert.fail('other search backend'),
        research: () => assert.fail('other research backend'),
      },
    });
    assert.equal(result.kind, 'completed');
  });
  assert.deepEqual(network, ['https://api.deepseek.com/anthropic/v1/messages', 'https://example.com/source']);
  assert.match(seen.results[0]!, /Refused by policy/);
  assert.match(seen.results[1]!, /Refused by policy/);
  assert.match(seen.results[2]!, /Refused by policy/);
  assert.match(seen.results[3]!, /1–10 sources/);
  assert.match(seen.results[4]!, /Native search found a source[\s\S]*https:\/\/example.com\/source/);
  assert.match(seen.results[5]!, /private address/);
  assert.match(seen.results[6]!, /page body/);
});

test('an unfunded DeepSeek account is reported as a balance failure', () => {
  const turnEnd = JSON.stringify({ type: 'status', phase: 'turn_end', reason: { kind: 'error', error: { message: '402: {"code":"insufficient_balance_error"}' } } });
  assert.throws(() => parseDsh(turnEnd, '', 1, '', [], 'deepseek-v4-pro'), /insufficient account balance \(HTTP 402\)/);
});

test('the stream reader: tool_call is a Senka call, text is said, final ends, session is init, step_end is usage', () => {
  const offered = new Set(['ping']);
  assert.deepEqual(dshStream.assistant('{"type":"tool_call","callId":"c","tool":"mcp__senka__ping","input":{"n":7}}', offered, 'mcp__senka__'), { said: [], calls: [{ name: 'ping', input: { n: 7 } }] });
  assert.equal(dshStream.assistant('{"type":"tool_call","callId":"c","tool":"mcp__senka__other","input":{}}', offered, 'mcp__senka__'), null);
  assert.deepEqual(dshStream.assistant('{"type":"text","text":"on it"}', offered, 'mcp__senka__'), { said: ['on it'], calls: [] });
  assert.equal(dshStream.isResult('{"type":"final","text":"x"}'), true);
  assert.equal(dshStream.isResult('{"type":"tool_result","result":"{\\"type\\":\\"final\\"}"}'), false);
  assert.equal(dshStream.reachedInit('{"type":"session","sessionId":"s"}\n'), true);
  assert.deepEqual(dshStream.usage?.('{"type":"status","phase":"step_end","usage":{"inputTokens":5,"outputTokens":2}}'), { inputTokens: 5, outputTokens: 2, cachedTokens: 0 });
  // A step with a retried attempt carries no usage at all (the harness omits a sum it cannot complete): not a zero.
  assert.equal(dshStream.usage?.('{"type":"status","phase":"step_end","turn":1,"step":1}'), null);
  assert.equal(dshStream.thinking?.('{"type":"thinking","text":"weighing it"}'), 'weighing it');
  assert.equal(dshStream.thinking?.('{"type":"text","text":"on it"}'), null);
});

test('step_end usage: the cache read and write are part of the input, and are said apart', () => {
  // The shape of dsh-llm-pi-ai mapUsage (0.2.1-rc.2): inputTokens is the miss; cache fields only above zero.
  assert.deepEqual(dshUsage({ inputTokens: 300, outputTokens: 40, totalTokens: 9340, cacheReadTokens: 9000 }), { inputTokens: 9300, outputTokens: 40, cachedTokens: 9000 });
  assert.deepEqual(dshUsage({ inputTokens: 300, outputTokens: 40, cacheReadTokens: 9000, cacheWriteTokens: 50, reasoningTokens: 12 }), { inputTokens: 9350, outputTokens: 40, cachedTokens: 9000, cacheWriteTokens: 50, thinkingTokens: 12 });
});

test('the deepest level reaches DeepSeek as max, not as high', () => {
  const s = JSON.parse(dshSettings(ds, 'deepseek-v4-pro', 'max')) as { 'agent-default-model': { reasoningEffort?: string }; 'llm-pi-ai': { providers: { senka: { models: { reasoningEfforts: Record<string, string> }[] } } } };
  assert.equal(s['agent-default-model'].reasoningEffort, 'max');
  assert.equal(s['llm-pi-ai'].providers.senka.models[0]!.reasoningEfforts['max'], 'max');
  assert.deepEqual(s['llm-pi-ai'].providers.senka, {
    apiKeyEnv: 'SENKA_DSH_API_KEY', api: 'openai-completions', baseURL: ds.baseUrl,
    compat: { thinkingFormat: 'deepseek', supportsReasoningEffort: true, maxTokensField: 'max_tokens' },
    reasoning: 'max', models: [{ id: ds.model, maxTokens: ds.maxTokens, reasoningEfforts: { low: 'low', high: 'high', max: 'max' } }],
  });
  assert.equal((JSON.parse(dshSettings(ds, 'deepseek-v4-pro', 'xhigh')) as typeof s)['agent-default-model'].reasoningEffort, 'high');
});

test('the child environment: every key stripped, the route\'s own set', () => {
  const env = dshEnv('m', 'C:/h', 'the-key', { PATH: 'p', DEEPSEEK_API_KEY: 'leak', ANTHROPIC_API_KEY: 'leak' });
  assert.equal(env['DEEPSEEK_API_KEY'], undefined);
  assert.equal(env['ANTHROPIC_API_KEY'], undefined);
  assert.equal(env['SENKA_DSH_API_KEY'], 'the-key');
  assert.equal(env['DSH_HOME'], 'C:/h');
});
