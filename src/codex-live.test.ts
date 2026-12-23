/**
 * Codex in one live process per turn (codex-live.ts): the stream is read as
 * codex-cli 0.153.4 prints it (lines below are from a real run, 2026-11-03),
 * and the answer is checked, not trusted.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CODEX_EXTRAS, codexAppArgs, codexAppStream, codexLiveArgs, codexStream, parseCodexApp, parseCodexLive } from './codex-live.ts';

const started = '{"type":"item.started","item":{"id":"item_1","type":"mcp_tool_call","server":"senka","tool":"ping","arguments":{"q":"a"},"result":null,"error":null,"status":"in_progress"}}';
const said = '{"type":"item.completed","item":{"id":"item_2","type":"agent_message","text":"PELIKAN"}}';
const done = '{"type":"turn.completed","usage":{"input_tokens":54661,"cached_input_tokens":40192,"cache_write_input_tokens":0,"output_tokens":105,"reasoning_output_tokens":24}}';
const offered = new Set(['ping']);

test('the stream announces a Senka call, the words, the end and the usage', () => {
  assert.deepEqual(codexStream.assistant(started, offered, 'mcp__senka__'), { said: [], calls: [{ name: 'ping', input: { q: 'a' } }] });
  assert.deepEqual(codexStream.assistant(said, offered, 'mcp__senka__'), { said: ['PELIKAN'], calls: [] });
  // Another server's tool, or one Senka never offered, is not a Senka call.
  assert.equal(codexStream.assistant(started.replace('"senka"', '"other"'), offered, 'mcp__senka__'), null);
  assert.equal(codexStream.assistant(started, new Set(['bash']), 'mcp__senka__'), null);
  assert.equal(codexStream.isResult(done), true);
  assert.equal(codexStream.isResult(said), false);
  assert.equal(codexStream.reachedInit('{"type":"thread.started","thread_id":"x"}\n'), true);
  assert.deepEqual(codexStream.usage!(done), { inputTokens: 54661, outputTokens: 105, cachedTokens: 40192, thinkingTokens: 24 });
});

test('a finished run answers with its last words once every shown call was answered', () => {
  const out = [started, said, done].join('\n');
  const r = parseCodexLive(out, '', 0, '{"name":"ping"}\n', [{ id: 'live-1', name: 'ping', input: { q: 'a' } }], 'gpt-5.6-terra');
  assert.equal(r.text, 'PELIKAN');
  assert.equal(r.usage?.cachedTokens, 40192);
});

test('a call that went unrecorded, an own tool, or a give-up is refused', () => {
  assert.throws(() => parseCodexLive([started, said, done].join('\n'), '', 0, '', [], 'm'), /went unrecorded/);
  const own = '{"type":"item.started","item":{"id":"item_3","type":"command_execution","command":"dir"}}';
  assert.throws(() => parseCodexLive([own, said, done].join('\n'), '', 0, '', [], 'm'), /its own tool/);
  const giveUp = '{"type":"item.completed","item":{"id":"i","type":"agent_message","text":"I cannot access the tools."}}';
  assert.throws(() => parseCodexLive([giveUp, done].join('\n'), 'ERROR codex_core::tools::router: error=patch rejected: read-only', 0, '', [], 'm'), /called none of Senka's tools/);
  assert.throws(() => parseCodexLive('{"type":"turn.failed","error":{"message":"usage limit reached"}}', '', 1, '', [], 'm'), /codex CLI failed/);
});

test('the process gets Senka server, auto-approved calls, no extras and the prompt on stdin', () => {
  const a = codexLiveArgs('gpt-5.6-sol', 'medium', { command: 'C:\\node.exe', args: ['C:\\s\\live.mjs'], env: { SENKA_LIVE_TOKEN: 't' } }, 720_000, []);
  assert.ok(a.includes('mcp_servers.senka.command="C:\\\\node.exe"'));
  assert.ok(a.includes('mcp_servers.senka.env={SENKA_LIVE_TOKEN="t"}'));
  assert.ok(a.includes('mcp_servers.senka.tool_timeout_sec=720'));
  assert.ok(a.includes('mcp_servers.senka.default_tools_approval_mode="approve"'));
  assert.ok(a.includes('-s') && a.includes('read-only') && a.includes('shell_tool'));
  // Without code_mode_host no MCP call can run (measured).
  assert.ok(!CODEX_EXTRAS.includes('code_mode_host'));
  assert.equal(a.at(-1), '-');
});

test('Chat on Codex: app-server keeps the same lockdown, and its stream reads like exec', () => {
  const argv = codexAppArgs('low', { command: 'node', args: ['mcp.mjs'], env: { A: 'b' } }, 60_000);
  assert.equal(argv[0], 'app-server');
  assert.ok(argv.includes('shell_tool') && CODEX_EXTRAS.every((f) => argv.includes(f)), 'its own tools are off');
  assert.ok(argv.includes('web_search="disabled"') && argv.includes('mcp_servers.senka.default_tools_approval_mode="approve"'));
  const offered = new Set(['read']);
  const line = (o: unknown): string => JSON.stringify(o);
  const call = line({ method: 'item/started', params: { item: { type: 'mcpToolCall', server: 'senka', tool: 'read', arguments: { path: 'a' } } } });
  assert.deepEqual(codexAppStream.assistant(call, offered, 'mcp__senka__'), { said: [], calls: [{ name: 'read', input: { path: 'a' } }] });
  const said = line({ method: 'item/completed', params: { item: { type: 'agentMessage', text: 'Zdravo' } } });
  assert.deepEqual(codexAppStream.assistant(said, offered, 'mcp__senka__'), { said: ['Zdravo'], calls: [] });
  assert.equal(codexAppStream.isResult(line({ method: 'turn/completed', params: { turn: { status: 'completed' } } })), true);
  const stdout = [
    line({ method: 'thread/started', params: {} }),
    line({ method: 'item/started', params: { item: { type: 'userMessage' } } }),
    line({ method: 'item/agentMessage/delta', params: { delta: 'Zdr' } }),
    said,
    line({ method: 'thread/tokenUsage/updated', params: { tokenUsage: { total: { inputTokens: 100, cachedInputTokens: 40, outputTokens: 7, reasoningOutputTokens: 0 }, last: {} } } }),
    line({ method: 'turn/completed', params: { turn: { status: 'completed' } } }),
  ].join('\n');
  const p = parseCodexApp(stdout, '', null, '', [], 'gpt-x');
  assert.equal(p.text, 'Zdravo');
  assert.deepEqual(p.usage, { inputTokens: 100, outputTokens: 7, cachedTokens: 40 });
});

test('Chat on Codex: its own tool, a failed turn or a refused request is never an answer', () => {
  const line = (o: unknown): string => JSON.stringify(o);
  const said = line({ method: 'item/completed', params: { item: { type: 'agentMessage', text: 'x' } } });
  const own = [line({ method: 'item/started', params: { item: { type: 'commandExecution' } } }), said].join('\n');
  assert.throws(() => parseCodexApp(own, '', null, '', [], 'm'), /own tool/);
  const failed = line({ method: 'turn/completed', params: { turn: { status: 'failed', error: { message: 'usage limit reached' } } } });
  assert.throws(() => parseCodexApp(failed, '', null, '', [], 'm'), /usage limit/);
  assert.throws(() => parseCodexApp(line({ id: 1, error: { message: 'unknown model' } }), '', 0, '', [], 'm'), /unknown model/);
  // A retried error is not the end; the answer after it stands.
  const retried = [line({ method: 'error', params: { willRetry: true, error: { message: 'reconnecting' } } }), said].join('\n');
  assert.equal(parseCodexApp(retried, '', null, '', [], 'm').text, 'x');
});

test('the exec stream shows its reasoning as an item, and says its usage comes late', () => {
  assert.equal(codexStream.thinking?.('{"type":"item.completed","item":{"id":"i1","type":"reasoning","text":"**Reading the spec**"}}'), '**Reading the spec**');
  assert.equal(codexStream.thinking?.('{"type":"item.completed","item":{"id":"i2","type":"agent_message","text":"reasoning about it"}}'), null);
  assert.equal(codexStream.lateUsage, true);
});
