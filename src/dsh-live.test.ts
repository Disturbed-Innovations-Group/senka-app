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
import { parkedCount } from './cli-live.ts';
import { DSH_OWN_TOOLS, dshEnv, dshStream, parseDsh } from './dsh-live.ts';

const FAKE = join(dirname(fileURLToPath(import.meta.url)), 'test-fixtures', 'fake-dsh-live.mjs');
const ds = KNOWN_PROVIDERS.find((p) => p.id === 'deepseek')!;

interface Plan {
  readonly messages: readonly (readonly { name: string; input: unknown }[])[];
  readonly text: string;
  readonly own?: string;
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
  if (r?.kind === 'completed') assert.ok((r.outcome.usage?.inputTokens ?? 0) >= 200, `step_end usage counted: ${JSON.stringify(r.outcome.usage)}`);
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

test('the stream reader: tool_call is a Senka call, text is said, final ends, session is init, step_end is usage', () => {
  const offered = new Set(['ping']);
  assert.deepEqual(dshStream.assistant('{"type":"tool_call","callId":"c","tool":"mcp__senka__ping","input":{"n":7}}', offered, 'mcp__senka__'), { said: [], calls: [{ name: 'ping', input: { n: 7 } }] });
  assert.equal(dshStream.assistant('{"type":"tool_call","callId":"c","tool":"mcp__senka__other","input":{}}', offered, 'mcp__senka__'), null);
  assert.deepEqual(dshStream.assistant('{"type":"text","text":"on it"}', offered, 'mcp__senka__'), { said: ['on it'], calls: [] });
  assert.equal(dshStream.isResult('{"type":"final","text":"x"}'), true);
  assert.equal(dshStream.isResult('{"type":"tool_result","result":"{\\"type\\":\\"final\\"}"}'), false);
  assert.equal(dshStream.reachedInit('{"type":"session","sessionId":"s"}\n'), true);
  assert.deepEqual(dshStream.usage?.('{"type":"status","phase":"step_end","usage":{"inputTokens":5,"outputTokens":2}}'), { inputTokens: 5, outputTokens: 2, cachedTokens: 0 });
});

test('the child environment: every key stripped, the route\'s own set', () => {
  const env = dshEnv('m', 'C:/h', 'the-key', { PATH: 'p', DEEPSEEK_API_KEY: 'leak', ANTHROPIC_API_KEY: 'leak' });
  assert.equal(env['DEEPSEEK_API_KEY'], undefined);
  assert.equal(env['ANTHROPIC_API_KEY'], undefined);
  assert.equal(env['SENKA_DSH_API_KEY'], 'the-key');
  assert.equal(env['DSH_HOME'], 'C:/h');
});
