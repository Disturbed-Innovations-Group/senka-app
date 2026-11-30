/**
 * Gemini in one live agy process per turn (agy-live.ts): the stream is read
 * the way agy prints it (shapes from a real run, 2026-11-03), and the answer
 * is checked by the old step's parseAgy, not trusted.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { agyLiveMcpConfig, agyStream, checkAgyInit, parseAgyLive } from './agy-live.ts';

const init = '{"event":"init","conversation_id":"c134c271-05a4","init":{"model":"gemini-3.8-flash-low","tools":["call_mcp_tool"]}}';
const call = (state: string, q = 'a', i = 4) =>
  `{"event":"step_update","step_update":{"step_index":${i},"state":"${state}","step_type":"tool","tool_name":"call_mcp_tool","tool_info":{"name":"call_mcp_tool","parameters":{"Arguments":{"q":"${q}"},"ServerName":"senka","ToolName":"ping"}}}}`;
const delta = (t: string) => `{"event":"step_update","step_update":{"step_index":7,"state":"ACTIVE","step_type":"agent_response","text_delta":"${t}"}}`;
const result = '{"event":"result","result":{"status":"SUCCESS","response":"PELIKAN","usage":{"input_tokens":2000,"cache_read_tokens":6000,"output_tokens":20}}}';
const gate = '{"name":"call_mcp_tool","server":"senka","decision":"allow"}\n';
const offered = new Set(['ping']);

test('the stream announces each Senka call once, keeps words whole, and sees the end', () => {
  const s = agyStream();
  assert.equal(s.assistant(delta('Calling '), offered, 'mcp__senka__'), null);
  assert.equal(s.assistant(delta('it.'), offered, 'mcp__senka__'), null);
  assert.deepEqual(s.assistant(call('ACTIVE'), offered, 'mcp__senka__'), { said: ['Calling it.'], calls: [{ name: 'ping', input: { q: 'a' } }] });
  // The same step again (DONE) is not a second call.
  assert.equal(s.assistant(call('DONE'), offered, 'mcp__senka__'), null);
  assert.equal(s.assistant(call('ACTIVE').replace('"senka"', '"other"').replace('"step_index":4', '"step_index":9'), offered, 'mcp__senka__'), null);
  assert.equal(s.isResult(result), true);
  assert.equal(s.reachedInit(`${init}\n`), true);
});

test('a small or unnamed model is refused before any call runs', () => {
  assert.doesNotThrow(() => checkAgyInit(init));
  assert.throws(() => checkAgyInit(''), /did not report its model/);
  assert.throws(() => checkAgyInit(init.replace('gemini-3.8-flash-low', 'gemini-2.0-flash-lite')), /small model/);
});

test('a finished run answers with its words once every recorded call was answered', () => {
  const out = [init, call('ACTIVE'), call('DONE'), result].join('\n');
  const r = parseAgyLive(out, '', 0, '{"name":"ping","arguments":{"q":"a"}}\n', gate, [{ id: 'live-1', name: 'ping', input: { q: 'a' } }], true);
  assert.equal(r.text, 'PELIKAN');
  assert.deepEqual(r.toolCalls, []);
  assert.equal(r.usage?.cachedTokens, 6000);
});

test('an unrecorded call, a missing gate decision, an own tool or a give-up is refused', () => {
  const out = [init, call('ACTIVE'), call('DONE'), result].join('\n');
  const rec = '{"name":"ping","arguments":{"q":"a"}}\n';
  assert.throws(() => parseAgyLive(out, '', 0, rec, gate, [], true), /went unrecorded/);
  assert.throws(() => parseAgyLive(out, '', 0, rec, '', [{ id: 'l', name: 'ping', input: {} }], true), /cannot prove the gate saw/);
  const own = '{"event":"step_update","step_update":{"step_index":2,"state":"DONE","step_type":"tool","tool_name":"run_command","tool_info":{"name":"run_command","parameters":{}}}}';
  assert.throws(() => parseAgyLive([init, own, result].join('\n'), '', 0, '', '{"name":"run_command","decision":"deny"}\n', [], true), /own tool run_command/);
  const denied = own.replace('"DONE"', '"ERROR"').replace('"parameters":{}}', '"parameters":{},"error":{"message":"denied by pre-tool hook"}}');
  assert.throws(() => parseAgyLive([init, denied, result].join('\n'), '', 0, '', '{"name":"run_command","decision":"deny"}\n', [], true), /turned away and called none/);
});

test("agy's own wait on one call is lifted to Senka's", () => {
  const c = JSON.parse(agyLiveMcpConfig(720_000)) as { mcpServers: { senka: { timeoutSeconds: number; args: string[] } } };
  assert.equal(c.mcpServers.senka.timeoutSeconds, 720);
  assert.match(c.mcpServers.senka.args[0]!, /claude-live-mcp\.mjs$/);
});
