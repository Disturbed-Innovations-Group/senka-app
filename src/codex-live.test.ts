/**
 * Codex in one live process per turn (codex-live.ts): the stream is read as
 * codex-cli 0.153.4 prints it (lines below are from a real run, 2026-11-03),
 * and the answer is checked, not trusted.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CODEX_EXTRAS, codexLiveArgs, codexStream, parseCodexLive } from './codex-live.ts';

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
  assert.deepEqual(codexStream.usage!(done), { inputTokens: 54661, outputTokens: 129, cachedTokens: 40192, thinkingTokens: 24 });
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
