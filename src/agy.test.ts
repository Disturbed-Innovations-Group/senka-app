/**
 * Gemini through the Antigravity CLI (agy): the gate, the capture server, the
 * answer checks, and the whole loop against a stand-in agy.
 *
 * The event shapes below were captured from the live agy 1.2.10 on 2026-09-24.
 * Nothing here runs the real agy: SENKA_FAKE_CLI_JS stands in for it, and
 * SENKA_AGY_HOME points Senka's agy profile at a temporary folder.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AGY_CAPTURE_SCRIPT, AGY_GATE_SCRIPT, AGY_SETTINGS, agyInput, parseAgy, prepareAgyHome } from './agy.ts';
import { KNOWN_PROVIDERS, ProviderFailure, createProvider, type ProviderConfig } from './providers.ts';
import { Router } from './router.ts';
import { tuningFor } from './classify.ts';

// These pin agy's one-process-per-step path (still the fallback, and the one for media); the live path is agy-live.test.ts.
process.env['SENKA_AGY_LIVE'] = '0';

const FAKE = join(dirname(fileURLToPath(import.meta.url)), 'test-fixtures', 'fake-cli.mjs');
const GEMINI = KNOWN_PROVIDERS.find((p) => p.id === 'gemini') as ProviderConfig;

// ---------------------------------------------------------------- the gate

function gate(payload: unknown): { decision: string; reason?: string } {
  const r = spawnSync(process.execPath, [AGY_GATE_SCRIPT], { input: typeof payload === 'string' ? payload : JSON.stringify(payload), encoding: 'utf8' });
  return JSON.parse(r.stdout);
}

test('the gate allows only Senka\'s MCP tools', () => {
  assert.equal(gate({ toolCall: { name: 'call_mcp_tool', args: { ServerName: 'senka', ToolName: 'read', Arguments: {} } } }).decision, 'allow');
});

test('the gate denies every tool of agy\'s own, including the ones no permission rule covers', () => {
  // search_web, invoke_subagent and schedule ran with every rule set to deny (measured).
  for (const name of ['view_file', 'run_command', 'write_to_file', 'search_web', 'invoke_subagent', 'schedule', 'manage_task', 'browser_click_element', 'finish']) {
    const d = gate({ toolCall: { name, args: {} } });
    assert.equal(d.decision, 'deny', name);
    assert.match(d.reason ?? '', /senka/, `${name}: the model is told where its tools are`);
  }
});

test('the gate denies MCP calls to any other server', () => {
  assert.equal(gate({ toolCall: { name: 'call_mcp_tool', args: { ServerName: 'github', ToolName: 'x' } } }).decision, 'deny');
});

test('the gate fails closed on input it cannot read', () => {
  assert.equal(gate('not json').decision, 'deny');
  assert.equal(gate({}).decision, 'deny');
});

// ---------------------------------------------------- the capture server

async function mcp(
  tools: unknown,
  messages: unknown[],
  env: Record<string, string | undefined> = {},
): Promise<{ replies: any[]; calls: string; ready: boolean; code: number | null; stderr: string }> {
  const dir = mkdtempSync(join(tmpdir(), 'senka-mcp-'));
  const toolsFile = join(dir, 'tools.json');
  const callsFile = join(dir, 'calls.jsonl');
  const readyFile = join(dir, 'ready');
  writeFileSync(toolsFile, typeof tools === 'string' ? tools : JSON.stringify(tools));
  writeFileSync(callsFile, '');
  const base: Record<string, string | undefined> = { ...process.env, SENKA_AGY_TOOLS: toolsFile, SENKA_AGY_CALLS: callsFile, SENKA_AGY_READY: readyFile };
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete base[k];
    else base[k] = v;
  }
  const p = spawn(process.execPath, [AGY_CAPTURE_SCRIPT], { env: base });
  let out = '';
  let err = '';
  p.stdout.setEncoding('utf8');
  p.stderr.setEncoding('utf8');
  p.stdout.on('data', (d: string) => (out += d));
  p.stderr.on('data', (d: string) => (err += d));
  p.stdin.on('error', () => undefined);
  for (const m of messages) p.stdin.write(`${JSON.stringify(m)}\n`);
  p.stdin.end();
  const code = await new Promise<number | null>((r) => p.on('close', r));
  return {
    replies: out.split('\n').filter((l) => l.trim() !== '').map((l) => JSON.parse(l)),
    calls: readFileSync(callsFile, 'utf8'),
    ready: existsSync(readyFile),
    code,
    stderr: err,
  };
}

// Load-bearing: cli-provider retries a whole agy step when agy refuses one of
// its calls on the argument check, and that is safe ONLY because nothing in a
// step runs until Senka reads the recorded calls. Do not weaken this test.
test('the capture server lists Senka\'s tools and RECORDS a call instead of running it', async () => {
  const tools = [{ name: 'read', description: 'read a file', inputSchema: { type: 'object' } }];
  const { replies, calls, ready } = await mcp(tools, [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'read', arguments: { path: 'ČAPLJA.txt' } } },
  ]);
  assert.equal(replies[0].result.serverInfo.name, 'senka');
  assert.deepEqual(replies[1].result.tools.map((t: { name: string }) => t.name), ['read']);
  assert.ok(ready, 'serving the list marks the server as having run');
  assert.match(replies[2].result.content[0].text, /Recorded/);
  assert.deepEqual(JSON.parse(calls.trim()), { name: 'read', arguments: { path: 'ČAPLJA.txt' } }, 'recorded exactly, Serbian letters intact');
});

test('a call to a tool Senka does not have is still recorded, so the loop answers it and the logs stay in step', async () => {
  // Refusing it here left agy's log (1 call done) and Senka's (0 recorded)
  // apart, and a model's typo took the whole vendor down (silent-failure review).
  const { replies, calls } = await mcp([{ name: 'read', description: '', inputSchema: {} }], [
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'shell', arguments: { command: 'x' } } },
  ]);
  assert.match(replies[0].result.content[0].text, /Recorded/);
  assert.deepEqual(JSON.parse(calls.trim()), { name: 'shell', arguments: { command: 'x' } }, 'recorded -- nothing ran; Senka answers "no such tool"');
});

test('the capture server fails LOUDLY without its files, instead of offering no tools', async () => {
  const noCalls = await mcp([], [{ jsonrpc: '2.0', id: 1, method: 'tools/list' }], { SENKA_AGY_CALLS: undefined });
  assert.equal(noCalls.code, 1);
  assert.match(noCalls.stderr, /must all be set/);
  assert.equal(noCalls.ready, false);
  const badList = await mcp('not json', [{ jsonrpc: '2.0', id: 1, method: 'tools/list' }]);
  assert.equal(badList.code, 1);
  assert.match(badList.stderr, /unreadable/);
  assert.equal(badList.ready, false);
});

// ------------------------------------------------------- the answer checks

const CONV = '9a3a51c4-fbd5-45ee-b7be-5a5fb839192f';

/** Stream-json as the live agy prints it. */
function agyStream(o: { model?: string | null; steps?: object[]; status?: string; response?: string; error?: string } = {}): string {
  const lines: object[] = [];
  if (o.model !== null) {
    lines.push({ event: 'init', conversation_id: CONV, init: { model: o.model ?? 'gemini-3.1-pro-low', tools: ['call_mcp_tool', 'view_file'], permission_mode: 'request-review' } });
  }
  for (const [i, s] of (o.steps ?? []).entries()) lines.push({ event: 'step_update', step_update: { step_index: i + 2, ...s } });
  lines.push({
    event: 'result',
    result: {
      status: o.status ?? 'SUCCESS',
      response: o.response ?? '',
      ...(o.error !== undefined ? { error: o.error } : {}),
      usage: { input_tokens: 100, output_tokens: 5, thinking_tokens: 7, cache_read_tokens: 40 },
    },
  });
  return lines.map((l) => JSON.stringify(l)).join('\n');
}
const senkaStep = (tool = 'read', state = 'DONE', message?: string) => ({
  step_type: 'tool',
  state,
  tool_name: 'call_mcp_tool',
  tool_info: { name: 'call_mcp_tool', parameters: { ServerName: 'senka', ToolName: tool }, ...(message !== undefined ? { error: { type: 'TOOL_ERROR', message } } : {}) },
});
const deniedOwn = (name: string) => ({ step_type: 'tool', state: 'ERROR', tool_name: name, tool_info: { error: { type: 'TOOL_ERROR', message: `tool call denied by pre-tool hook: Tool ${name} is disabled.` } } });
const ownStep = (name: string, state: string, message?: string) => ({ step_type: 'tool', state, tool_name: name, tool_info: { parameters: {}, ...(message !== undefined ? { error: { message } } : {}) } });
const recorded = (...calls: { name: string; arguments?: unknown }[]) => calls.map((c) => `${JSON.stringify(c)}\n`).join('');
/** The gate log the real gate would have written for these steps. */
const gateLogFor = (steps: { tool_name: string }[]) => steps.map((s) => `${JSON.stringify({ name: s.tool_name })}\n`).join('');

test('recorded calls become Senka tool calls; a tool the gate denied is fine', () => {
  const steps = [deniedOwn('view_file'), senkaStep()];
  const r = parseAgy(agyStream({ steps, response: 'Requested.' }), recorded({ name: 'read', arguments: { path: 'a.txt' } }), gateLogFor(steps));
  assert.equal(r.text, 'Requested.');
  assert.deepEqual(r.toolCalls.map((c) => [c.name, c.input]), [['read', { path: 'a.txt' }]]);
  assert.equal(r.model, 'gemini-3.1-pro-low');
  // thinking_tokens is INSIDE output_tokens (measured agy 1.6.2): added, it was counted twice.
  assert.equal(r.usage?.outputTokens, 5);
  assert.equal(r.usage?.thinkingTokens, 7);
});

test('a step that went ACTIVE then DONE is judged by where it ENDED', () => {
  const active = { ...senkaStep(), state: 'ACTIVE' };
  const r = parseAgy(agyStream({ steps: [active, senkaStep()].map((s) => ({ ...s })), response: '' }).replace('"step_index":3', '"step_index":2'), recorded({ name: 'read' }), gateLogFor([senkaStep()]));
  assert.equal(r.toolCalls.length, 1);
});

test('an own tool that ended any way but "denied by the gate" is refused -- done, failed, cancelled or still running', () => {
  for (const s of [ownStep('search_web', 'DONE'), ownStep('run_command', 'ERROR', 'exit status 1'), ownStep('write_to_file', 'CANCELLED'), ownStep('invoke_subagent', 'ACTIVE')]) {
    assert.throws(() => parseAgy(agyStream({ steps: [s], response: 'x' }), '', gateLogFor([s])), new RegExp(`${s.tool_name} ended`), `${s.tool_name} ${s.state}`);
  }
});

test('a bypass is refused even when the turn then failed -- never hidden behind a retry', () => {
  const s = ownStep('run_command', 'DONE');
  assert.throws(() => parseAgy(agyStream({ steps: [s], status: 'ERROR', error: 'quota' }), '', gateLogFor([s])), /run_command ended DONE/);
});

test('a gate that could not run is refused loudly, not taken as an answer', () => {
  // The exact message agy gave when the hook command was mis-quoted (live).
  const broken = ownStep('view_file', 'ERROR', 'JSON hook "jsonhook__senka-gate_PreToolUse_0_0" failed: command failed: exit status 1, stderr: \'senka-gate.cmd\' is not recognized');
  assert.throws(() => parseAgy(agyStream({ steps: [broken], response: 'I cannot read the file, sorry.' }), '', gateLogFor([broken])), /gate did not run/);
});

test('Senka\'s own tool refused by the gate (an agy format change) or unrecorded is refused, not a polite non-answer', () => {
  const denied = senkaStep('read', 'ERROR', 'tool call denied by pre-tool hook: Tool call_mcp_tool is disabled.');
  assert.throws(() => parseAgy(agyStream({ steps: [denied], response: 'I could not access the file.' }), '', gateLogFor([denied])), /Senka's tool read ended ERROR/);
  const unrecorded = senkaStep('read', 'ERROR', 'Could not record the request');
  assert.throws(() => parseAgy(agyStream({ steps: [unrecorded], response: 'x' }), '', gateLogFor([unrecorded])), /Senka's tool read ended ERROR/);
});

test('a tool step with no logged gate decision is refused -- the gate must be proven, not assumed', () => {
  const steps = [deniedOwn('view_file'), senkaStep()];
  assert.throws(() => parseAgy(agyStream({ steps, response: 'x' }), recorded({ name: 'read' }), gateLogFor([senkaStep()])), /gate logged 0 decision\(s\) for view_file/);
});

test('an unreadable step line is refused; other noise is not', () => {
  const s = agyStream({ response: 'ok' });
  assert.throws(() => parseAgy(`${s}\n{"event":"step_update","step_upd`, '', ''), /unreadable step line/);
  assert.equal(parseAgy(`warning: something\n${s}`, '', '').text, 'ok');
});

test('a small model, or no model reported, is refused', () => {
  assert.throws(() => parseAgy(agyStream({ model: 'gemini-3.5-flash', response: 'x' }), '', ''), /small model/);
  assert.throws(() => parseAgy(agyStream({ model: 'gemini-3.8-flash-lite', response: 'x' }), '', ''), /small model/);
  // 3.6+ Flash outranks 3.1 Pro by measurement and is NOT refused.
  assert.equal(parseAgy(agyStream({ model: 'gemini-3.8-flash-high', response: 'x' }), '', '').text, 'x');
  assert.throws(() => parseAgy(agyStream({ model: null, response: 'x' }), '', ''), /did not report its model/);
});

test('recorded calls must match agy\'s completed Senka calls in order and by name, not just in count', () => {
  const one = [senkaStep('read')];
  assert.throws(() => parseAgy(agyStream({ steps: one, response: 'x' }), '', gateLogFor(one)), /\[read\] but \[\] were recorded/);
  assert.throws(() => parseAgy(agyStream({ response: 'x' }), recorded({ name: 'read' }), ''), /\[\] but \[read\]/);
  const two = [senkaStep('read'), senkaStep('write')];
  assert.throws(() => parseAgy(agyStream({ steps: two, response: 'x' }), recorded({ name: 'write' }, { name: 'read' }), gateLogFor(two)), /\[read, write\] but \[write, read\]/);
});

test('arguments are an object, a JSON string of one, or absent -- anything else is refused, never replaced with {}', () => {
  const one = [senkaStep('read')];
  const ok = (args: unknown) => parseAgy(agyStream({ steps: one, response: '' }), recorded({ name: 'read', arguments: args }), gateLogFor(one)).toolCalls[0]!.input;
  assert.deepEqual(ok({ path: 'a' }), { path: 'a' });
  assert.deepEqual(ok('{"path":"b"}'), { path: 'b' });
  assert.deepEqual(ok(undefined), {});
  assert.throws(() => ok([1, 2]), /non-object arguments/);
  assert.throws(() => ok('not json'), /unreadable arguments/);
});

test('a failed turn is classified, object errors included; an empty one is refused', () => {
  const kind = (error: unknown) => {
    try {
      parseAgy(agyStream({ status: 'ERROR', error: error as string }), '', '');
    } catch (e) {
      return (e as { kind?: string; message: string });
    }
    return undefined;
  };
  assert.equal(kind('RESOURCE_EXHAUSTED: quota')?.kind, 'rate_limit');
  assert.equal(kind('Eligibility check failed')?.kind, 'auth');
  assert.equal(kind({ code: 429, message: 'RESOURCE_EXHAUSTED' })?.kind, 'rate_limit', 'an object error is read, not "[object Object]"');
  assert.equal(kind('model gemini-9 not found')?.kind, 'fatal', 'an unknown model is not retried forever');
  assert.throws(() => parseAgy(agyStream({ response: '   ' }), '', ''), /said nothing/);
  assert.throws(() => parseAgy('', '', ''), /no result/);
});

test('the stdin line has the shape agy reads', () => {
  assert.deepEqual(JSON.parse(agyInput('zdravo ČAPLJA')), { event: 'user', message: { role: 'user', content: 'zdravo ČAPLJA' } });
});

// ----------------------------------------------------- Senka's agy profile

test('Senka\'s agy profile has the gate, the capture server and the deny rules -- and never strict mode', () => {
  const home = prepareAgyHome(mkdtempSync(join(tmpdir(), 'senka-agyhome-')));
  const settings: { toolPermission?: unknown; permissions: { deny: string[] } } = JSON.parse(
    readFileSync(join(home, '.gemini', 'antigravity-cli', 'settings.json'), 'utf8'),
  );
  assert.deepEqual(JSON.parse(JSON.stringify(AGY_SETTINGS)), settings);
  assert.equal(settings.toolPermission, undefined, 'strict refused MCP too (measured)');
  for (const d of ['write_file(*)', 'read_url(*)', 'execute_url(*)', 'command(*)']) assert.ok(settings.permissions.deny.includes(d), d);
  // Reads are the hook's alone since 2026-10-02: `deny read_file(*)` beat even
  // an allow for the exact media file, so Gemini could never see a picture.
  assert.ok(!settings.permissions.deny.includes('read_file(*)'), 'read_file is guarded by the hook (agy-gate-lib.mjs), not by settings');
  const hooks = JSON.parse(readFileSync(join(home, '.gemini', 'config', 'hooks.json'), 'utf8'));
  const pre = hooks['senka-gate'].PreToolUse[0];
  assert.equal(pre.matcher, '*', 'every tool passes the gate');
  const cmd: string = pre.hooks[0].command;
  assert.ok(!cmd.includes('"'), 'no quotes: agy escapes them as \\" and cmd cannot read that (measured)');
  if (process.platform === 'win32') {
    assert.ok(existsSync(cmd), 'an absolute path to the wrapper -- the hook does not run next to hooks.json');
    assert.match(readFileSync(cmd, 'utf8'), /agy-gate\.mjs/);
  }
  const mcpConfig = JSON.parse(readFileSync(join(home, '.gemini', 'config', 'mcp_config.json'), 'utf8'));
  assert.deepEqual(mcpConfig.mcpServers.senka.args, [AGY_CAPTURE_SCRIPT]);
});

// ------------------------------------------------ the provider and the loop

interface FakeCall { argv: string[]; stdin: string; keysSeen: string[]; agy: { home: string | null; tools: { name: string }[] | null } }

async function withFakeAgy(replies: readonly object[], fn: () => Promise<void>): Promise<FakeCall[]> {
  const dir = mkdtempSync(join(tmpdir(), 'senka-fakeagy-'));
  const log = join(dir, 'calls.jsonl');
  const rep = join(dir, 'replies.json');
  writeFileSync(log, '');
  writeFileSync(rep, JSON.stringify(replies));
  const keys = ['SENKA_FAKE_CLI_JS', 'FAKE_CLI_LOG', 'FAKE_CLI_REPLIES', 'SENKA_AGY_HOME', 'GEMINI_API_KEY', 'GOOGLE_APPLICATION_CREDENTIALS'] as const;
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  process.env['SENKA_FAKE_CLI_JS'] = FAKE;
  process.env['FAKE_CLI_LOG'] = log;
  process.env['FAKE_CLI_REPLIES'] = rep;
  process.env['SENKA_AGY_HOME'] = join(dir, 'home');
  // Present in the daemon's environment; must never reach agy.
  process.env['GEMINI_API_KEY'] = 'present-but-not-allowed';
  process.env['GOOGLE_APPLICATION_CREDENTIALS'] = 'C:\\adc.json';
  try {
    await fn();
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
  return readFileSync(log, 'utf8').split('\n').filter((l) => l.trim() !== '').map((l) => JSON.parse(l) as FakeCall);
}

test('Gemini is a subscription CLI worker with no key, on the two Gemini models agy still offers', () => {
  assert.equal(GEMINI.wire, 'cli');
  assert.equal(GEMINI.cli, 'agy');
  assert.deepEqual(GEMINI.keyEnv, []);
  // Since 2026-10-18 the class's depth goes into the id: light thinks less
  // than standard on the same Flash, hard and frontier run Argon High.
  assert.equal(tuningFor(GEMINI, 'light')?.model, 'gemini-4-hydrogen-low');
  assert.equal(tuningFor(GEMINI, 'standard')?.model, 'gemini-4-neon-medium');
  assert.equal(tuningFor(GEMINI, 'hard')?.model, 'gemini-4-carbon-high');
  assert.equal(tuningFor(GEMINI, 'frontier')?.model, 'gemini-4-carbon-high');
  // Measured 2026-10-16: `agy models` lists only TWO Gemini models (3.8 Flash
  // and 4 Argon, each low/medium/high) -- 3.1 Pro, 3.6 and 3.7 Flash are gone.
  // Three different models is no longer possible, so the ladder is 3.8 Flash
  // for everyday work and 4 Argon for the two upper levels, deeper at the top.
  const rungs = [GEMINI.tiers?.standard, GEMINI.tiers?.hard, GEMINI.tiers?.frontier].map((m) => m?.replace(/-(low|medium|high)$/, ''));
  assert.deepEqual(rungs, ['gemini-4-neon', 'gemini-4-carbon', 'gemini-4-carbon'], `the ladder: ${rungs.join(', ')}`);
  assert.equal(tuningFor(GEMINI, 'hard')?.effort, 'high');
  assert.equal(tuningFor(GEMINI, 'frontier')?.effort, 'high', 'agy has nothing deeper than high: xhigh runs as high');
});

test('the class depth reaches the Gemini id: A/B arms and the plan rung are real choices, not one id', () => {
  // Opus-medium arm of the hard bucket: the hard rung, thinking medium.
  assert.equal(tuningFor(GEMINI, 'hard', { tier: 'hard', effort: 'medium' })?.model, 'gemini-4-carbon-medium');
  // The plan rung: the standard model, thinking hard.
  assert.equal(tuningFor(GEMINI, 'hard', { tier: 'standard', effort: 'high' })?.model, 'gemini-4-neon-high');
  // max (a failure at xhigh deepens to it) is still high: agy lists no deeper id.
  assert.equal(tuningFor(GEMINI, 'frontier', { tier: 'frontier', effort: 'max' })?.model, 'gemini-4-carbon-high');
  // An id without a depth suffix is left as it is.
  const { lightModel: _l, ...noLight } = GEMINI;
  const plain = { ...noLight, tiers: { standard: 'gemini-3.8-flash' } };
  assert.equal(tuningFor(plain, 'light')?.model, 'gemini-3.8-flash');
});

test('the depth reported for Gemini is the one in the id that runs, not the class\'s wish', () => {
  // A route line saying "low" while -medium ran is a misreport someone
  // debugging would take as truth (supervisor review).
  for (const [klass, effort] of [['light', 'low'], ['standard', 'medium'], ['hard', 'high'], ['frontier', 'high']] as const) {
    const t = tuningFor(GEMINI, klass)!;
    assert.equal(t.effort, effort, klass);
    assert.ok(t.model.endsWith(`-${effort}`), `${klass}: ${t.model} carries ${effort}`);
  }
  // Every other vendor keeps the class's own depth.
  assert.equal(tuningFor(KNOWN_PROVIDERS.find((p) => p.id === 'claude')!, 'standard')?.effort, 'medium');
});

test('agy\'s copy of each conversation is removed after the step, and its logs are cut to the newest', async () => {
  let home = '';
  await withFakeAgy([{ stdout: agyStream({ response: 'ok' }) }], async () => {
    home = process.env['SENKA_AGY_HOME']!;
    const log = join(home, '.gemini', 'antigravity-cli', 'log');
    mkdirSync(log, { recursive: true });
    for (let i = 0; i < 25; i += 1) writeFileSync(join(log, `cli-20260924_${String(100000 + i)}.log`), 'x');
    await createProvider(GEMINI).send([{ role: 'user', content: 'hi' }], [], 's');
  });
  const cli = join(home, '.gemini', 'antigravity-cli');
  assert.equal(existsSync(join(cli, 'brain', CONV)), false, 'the brain folder of this conversation is gone');
  assert.equal(existsSync(join(cli, 'conversations', `${CONV}.db`)), false, 'and its database');
  assert.equal(readdirSync(join(cli, 'log')).length, 20, 'the 20 newest logs are kept');
  assert.ok(existsSync(join(cli, 'log', 'cli-20260924_100024.log')), 'the newest survives');
});

test('a step that is STOPPED still removes agy\'s copy of its conversation', async () => {
  let home = '';
  await withFakeAgy([{ stdout: agyStream({ response: 'ok' }), hang: true }], async () => {
    home = process.env['SENKA_AGY_HOME']!;
    const db = join(home, '.gemini', 'antigravity-cli', 'conversations', `${CONV}.db`);
    const abort = new AbortController();
    const call = createProvider(GEMINI).send([{ role: 'user', content: 'hi' }], [], 's', abort.signal);
    for (let i = 0; i < 200 && !existsSync(db); i++) await new Promise((r) => setTimeout(r, 50));
    assert.ok(existsSync(db), 'the stand-in wrote its history and is still running');
    // Its stdout (with the conversation id) reaches the step a moment after the file.
    await new Promise((r) => setTimeout(r, 300));
    abort.abort();
    await assert.rejects(call, /stopped by you/);
  });
  const cli = join(home, '.gemini', 'antigravity-cli');
  assert.equal(existsSync(join(cli, 'conversations', `${CONV}.db`)), false, 'the database is gone after a Stop');
  assert.equal(existsSync(join(cli, 'brain', CONV)), false, 'and the brain folder');
});

test('an exhausted AI Pro quota is a rate limit, so the router cools Gemini down instead of retrying into it', async () => {
  // The real agy quota text was not captured (it takes an exhausted plan);
  // these are Google's documented shapes for it.
  for (const error of ['RESOURCE_EXHAUSTED: Quota exceeded for quota metric', { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'You have exhausted your capacity' }]) {
    let err: unknown;
    await withFakeAgy([{ stdout: agyStream({ status: 'ERROR', error: error as string }) }], async () => {
      try {
        await createProvider(GEMINI).send([{ role: 'user', content: 'x' }], [], 's');
      } catch (e) {
        err = e;
      }
    });
    assert.ok(err instanceof ProviderFailure, JSON.stringify(error));
    assert.equal((err as ProviderFailure).detail.kind, 'rate_limit', JSON.stringify(error));
  }
});

test('one step: stdin input, the model id, no --effort, Senka\'s own profile, and no key or ADC in the environment', async () => {
  const calls = await withFakeAgy([{ stdout: agyStream({ response: 'ok' }) }], async () => {
    const turn = await createProvider(GEMINI, tuningFor(GEMINI, 'hard')!).send([{ role: 'user', content: 'hi ČAPLJA' }], [], 'sys');
    assert.equal(turn.text, 'ok');
  });
  const c = calls[0]!;
  assert.deepEqual(c.argv.slice(0, 4), ['--input-format', 'stream-json', '--output-format', 'stream-json']);
  assert.equal(c.argv[c.argv.indexOf('--model') + 1], 'gemini-4-carbon-high');
  assert.ok(!c.argv.includes('--effort'), 'the depth is in the id; --effort beside it is refused (measured)');
  assert.ok(!c.argv.includes('-p'), 'the prompt goes on stdin, not the command line');
  const input = JSON.parse(c.stdin);
  assert.equal(input.event, 'user');
  assert.match(input.message.content, /hi ČAPLJA/);
  assert.match(input.message.content, /MCP server "senka"/);
  assert.deepEqual(c.keysSeen, [], 'no key reaches agy');
  assert.ok(c.agy.home?.includes('home'), 'agy runs in Senka\'s own profile, not the owner\'s');
});

test('no Application Default Credentials path reaches agy: gcloud config points at an empty folder', async () => {
  const { agyEnv } = await import('./cli-provider.ts');
  const saved = { a: process.env['GOOGLE_APPLICATION_CREDENTIALS'], c: process.env['CLOUDSDK_CONFIG'], p: process.env['GCLOUD_PROJECT'], q: process.env['GOOGLE_CLOUD_QUOTA_PROJECT'] };
  process.env['GOOGLE_APPLICATION_CREDENTIALS'] = 'C:\\adc.json';
  process.env['CLOUDSDK_CONFIG'] = 'C:\\real-gcloud';
  process.env['GCLOUD_PROJECT'] = 'billed';
  process.env['GOOGLE_CLOUD_QUOTA_PROJECT'] = 'billed';
  try {
    const env = agyEnv('gemini-3.1-pro-high', 'C:\\senka-agy');
    assert.equal(env['GOOGLE_APPLICATION_CREDENTIALS'], undefined);
    assert.equal(env['GCLOUD_PROJECT'], undefined);
    assert.equal(env['GOOGLE_CLOUD_QUOTA_PROJECT'], undefined);
    assert.equal(env['CLOUDSDK_CONFIG'], join('C:\\senka-agy', 'no-gcloud'), 'not the owner\'s gcloud, where ADC would be found');
    assert.equal(env['USERPROFILE'], 'C:\\senka-agy');
  } finally {
    for (const [k, v] of [['GOOGLE_APPLICATION_CREDENTIALS', saved.a], ['CLOUDSDK_CONFIG', saved.c], ['GCLOUD_PROJECT', saved.p], ['GOOGLE_CLOUD_QUOTA_PROJECT', saved.q]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test('agy\'s own updater is off (it opened a terminal window) and Senka runs `agy update` itself, at most every 6 hours', async () => {
  const { agyEnv, updateAgyHidden } = await import('./cli-provider.ts');
  assert.equal(agyEnv('gemini-3.8-flash-high', 'C:\\senka-agy')['AGY_CLI_DISABLE_AUTO_UPDATE'], 'true', '"1" is ignored by agy, only "true" works');
  const calls: string[][] = [];
  const run = async (_cmd: string, args: readonly string[], env: NodeJS.ProcessEnv) => {
    calls.push([...args, String(env['AGY_CLI_DISABLE_AUTO_UPDATE'])]);
    return { stdout: '', stderr: '', timedOut: false, code: 0 };
  };
  const bin = { cmd: 'agy', pre: [] as readonly string[] };
  const t0 = 4e15;
  assert.equal(updateAgyHidden(bin, 'C:\\h', t0, run), true);
  assert.equal(updateAgyHidden(bin, 'C:\\h', t0 + 60_000, run), false, 'not again within 6 hours');
  assert.equal(updateAgyHidden(bin, 'C:\\h', t0 + 6 * 3_600_000 + 1, run), true);
  assert.deepEqual(calls, [['update', 'true'], ['update', 'true']]);
});

test('after `agy update`, the ~200 MB agy.exe.<n>.old it leaves is removed, nothing else', async () => {
  const { removeOldAgy } = await import('./cli-provider.ts');
  const dir = mkdtempSync(join(tmpdir(), 'senka-agyold-'));
  for (const n of ['agy.exe', 'agy.exe.1792761128242254100.old', 'other.exe.1.old', 'notes.old']) writeFileSync(join(dir, n), 'x');
  await removeOldAgy(join(dir, 'agy.exe'));
  assert.deepEqual(readdirSync(dir).sort(), ['agy.exe', 'notes.old', 'other.exe.1.old']);
});

test('a step that offered tools but whose tool server never ran is refused, not taken as "I could not"', async () => {
  let err: unknown;
  await withFakeAgy([{ stdout: agyStream({ response: 'I could not access the file.' }), noReady: true }], async () => {
    try {
      await createProvider(GEMINI).send([{ role: 'user', content: 'read x' }], [{ name: 'read', description: 'read', parameters: { type: 'object' } } as never], 's');
    } catch (e) {
      err = e;
    }
  });
  assert.match(String((err as Error)?.message), /tool server \(MCP\) did not start/);
});

test('an own tool the gate denied is remembered as turned away', () => {
  const steps = [deniedOwn('write_to_file'), deniedOwn('view_file')];
  const r = parseAgy(agyStream({ steps, response: 'I cannot write files here.' }), '', gateLogFor(steps));
  assert.deepEqual(r.turnedAway, ['write_to_file', 'view_file']);
  assert.equal(parseAgy(agyStream({ response: 'ok' }), '', '').turnedAway, undefined);
});

/** A tool name agy does not have, exactly as agy 1.2.14 ended it (measured 2026-09-30): no gate call, nothing recorded. */
const unknownTool = (name: string) => ({
  step_type: 'tool',
  state: 'ERROR',
  tool_name: name,
  tool_info: { name, parameters: { command: 'echo hi' }, error: { type: 'TOOL_ERROR', message: `unknown tool: "${name}" — check spelling` } },
});

test('a tool name agy does not have is a misstep to correct, not a bypass -- the task goes on (2026-09-30)', () => {
  // Gemini copied `mcp__senka__bash` from the Claude workers' steps in the
  // same session; refusing it threw away 26 finished steps as "unavailable".
  const steps = [senkaStep('bash'), unknownTool('mcp__senka__bash')];
  const r = parseAgy(agyStream({ steps, response: 'Checking the diff.' }), recorded({ name: 'bash', arguments: { command: 'git status' } }), gateLogFor([senkaStep('bash')]));
  assert.deepEqual(r.toolCalls.map((c) => c.name), ['bash'], 'the call that did go through Senka stands');
  assert.deepEqual(r.turnedAway, ['mcp__senka__bash']);
  // Alone, with no gate decision at all: agy rejects the name before its hooks run.
  const alone = parseAgy(agyStream({ steps: [unknownTool('mcp__senka__bash')], response: 'Shall I use call_mcp_tool?' }), '', '');
  assert.deepEqual(alone.turnedAway, ['mcp__senka__bash']);
});

/** A Senka call agy 1.2.14 refused on its own argument check, as it ended live (2026-09-30, sessions 308dfd16 and b6d9b329). */
const badArgs = (tool = 'bash') => senkaStep(tool, 'ERROR', "invalid arguments:\n- missing properties 'toolSummary', 'toolAction'");

test('a Senka call agy refused on its own argument check is a misstep, not a fatal -- with or without a gate decision', () => {
  const alone = parseAgy(agyStream({ steps: [badArgs()], response: '' }), '', '');
  assert.deepEqual(alone.rejectedArgs, ["bash: invalid arguments: - missing properties 'toolSummary', 'toolAction'"]);
  assert.deepEqual(alone.toolCalls, []);
  // The gate saw it too: still not fatal, and the good call beside it stands.
  const steps = [senkaStep('read'), badArgs('grep')];
  const mixed = parseAgy(agyStream({ steps, response: 'x' }), recorded({ name: 'read', arguments: { path: 'a' } }), gateLogFor(steps));
  assert.deepEqual(mixed.toolCalls.map((c) => c.name), ['read']);
  assert.equal(mixed.rejectedArgs?.length, 1);
  // Any OTHER error of Senka's own tool is still refused.
  assert.throws(() => parseAgy(agyStream({ steps: [senkaStep('bash', 'ERROR', 'exit status 1')], response: 'x' }), '', gateLogFor([senkaStep('bash')])), /Senka's tool bash ended ERROR/);
});

test('a Senka read of an attachment\'s scratch file is sent back as a misstep, never run after the folder is gone', () => {
  // As it ran in session 2764ec0f (2026-10-22): read of media-17.jpg, ENOENT, eight times.
  const steps = [senkaStep('read'), senkaStep('read')];
  const calls = recorded(
    { name: 'read', arguments: { path: 'C:\\Users\\Korisnik\\AppData\\Local\\Temp\\senka-agy-dTmN7M\\media-17.jpg' } },
    { name: 'read', arguments: { path: 'src/a.ts' } },
  );
  const r = parseAgy(agyStream({ steps, response: 'x' }), calls, gateLogFor(steps));
  assert.deepEqual(r.toolCalls.map((c) => c.input), [{ path: 'src/a.ts' }]);
  assert.equal(r.rejectedArgs?.length, 1);
  assert.match(r.rejectedArgs![0]!, /^read: .*view_file/);
});

test('Gemini left out agy\'s toolSummary/toolAction and stopped: told exactly that, retried once, and the task goes on', async () => {
  const OFFERED = [{ name: 'bash', description: 'run', parameters: { type: 'object' } } as never];
  const refused = { stdout: agyStream({ steps: [badArgs()], response: '' }) };
  const works = { stdout: agyStream({ steps: [senkaStep('bash')], response: '' }), calls: [{ name: 'bash', arguments: { command: 'git diff' } }] };
  const calls = await withFakeAgy([refused, works], async () => {
    const t = await createProvider(GEMINI).send([{ role: 'user', content: 'show the diff' }], OFFERED, 's');
    assert.deepEqual(t.toolCalls.map((c) => c.name), ['bash']);
  });
  assert.equal(calls.length, 2, 'exactly one retry');
  const note = JSON.parse(calls[1]!.stdin).message.content as string;
  assert.match(note, /SYSTEM CORRECTION: .*refused your call_mcp_tool call before it ran.*toolSummary/);
  assert.doesNotMatch(note, /as native tools/, 'not the native-tool correction: it used the right channel');

  let err: unknown;
  await withFakeAgy([refused, refused], async () => {
    try {
      await createProvider(GEMINI).send([{ role: 'user', content: 'show the diff' }], OFFERED, 's');
    } catch (e) {
      err = e;
    }
  });
  assert.ok(err instanceof ProviderFailure);
  assert.match((err as Error).message, /refused the model's call twice on its own argument check/);
});

test('refused again and closed with `done`: a give-up, never a finished turn (silent-failure review, 2026-10-01)', async () => {
  const OFFERED = [{ name: 'bash', description: 'run', parameters: { type: 'object' } } as never];
  const refused = { stdout: agyStream({ steps: [badArgs()], response: '' }) };
  const refusedThenDone = {
    stdout: agyStream({ steps: [badArgs(), senkaStep('done')], response: '' }),
    calls: [{ name: 'done', arguments: { report: 'Tools are unavailable.' } }],
  };
  let err: unknown;
  await withFakeAgy([refused, refusedThenDone], async () => {
    try {
      await createProvider(GEMINI).send([{ role: 'user', content: 'show the diff' }], OFFERED, 's');
    } catch (e) {
      err = e;
    }
  });
  assert.ok(err instanceof ProviderFailure);
  assert.match((err as Error).message, /refused the model's call twice on its own argument check \(bash: invalid arguments/);
  // Retried, not refused again, and still nothing asked: says THAT, not "refused twice".
  let quiet: unknown;
  await withFakeAgy([refused, { stdout: agyStream({ response: 'I cannot do this.' }) }], async () => {
    try {
      await createProvider(GEMINI).send([{ role: 'user', content: 'show the diff' }], OFFERED, 's');
    } catch (e) {
      quiet = e;
    }
  });
  assert.match((quiet as Error).message, /told what agy requires and still requested no tool; agy refused on its argument check: bash/);
});

test('a refused call BESIDE one that went through still gets the retry -- the capture server ran nothing, so nothing runs twice', async () => {
  const OFFERED = [{ name: 'read', description: 'read', parameters: { type: 'object' } } as never, { name: 'grep', description: 'grep', parameters: { type: 'object' } } as never];
  const mixed = { stdout: agyStream({ steps: [senkaStep('read'), badArgs('grep')], response: '' }), calls: [{ name: 'read', arguments: { path: 'a' } }] };
  const works = { stdout: agyStream({ steps: [senkaStep('read'), senkaStep('grep')], response: '' }), calls: [{ name: 'read', arguments: { path: 'a' } }, { name: 'grep', arguments: { pattern: 'x' } }] };
  const calls = await withFakeAgy([mixed, works], async () => {
    const t = await createProvider(GEMINI).send([{ role: 'user', content: 'look' }], OFFERED, 's');
    // Only the retry's calls reach Senka: `read` once, not twice.
    assert.deepEqual(t.toolCalls.map((c) => c.name), ['read', 'grep']);
  });
  assert.equal(calls.length, 2, 'exactly one retry');
  assert.match(JSON.parse(calls[1]!.stdin).message.content, /NONE of the calls from that attempt ran/);
});

test('only agy\'s own "unknown tool" ending is excused: any other ERROR of an own tool is still refused', () => {
  for (const s of [
    ownStep('run_command', 'ERROR', 'exit status 1: unknown tool: x'),
    ownStep('mcp__senka__bash', 'ERROR', 'exit status 1'),
    ownStep('mcp__senka__bash', 'DONE'),
    // agy's wording, but about ANOTHER name than the step's own.
    ownStep('invoke_subagent', 'ERROR', 'unknown tool: "foo" — check spelling'),
  ]) {
    assert.throws(() => parseAgy(agyStream({ steps: [s], response: 'x' }), '', gateLogFor([s])), /instead of being denied by the gate/, `${s.tool_name} ${s.state}`);
  }
  // call_mcp_tool to another server that answered "unknown tool": it got past the gate, never excused.
  const foreign = { step_type: 'tool', state: 'ERROR', tool_name: 'call_mcp_tool', tool_info: { name: 'call_mcp_tool', parameters: { ServerName: 'github', ToolName: 'x' }, error: { message: 'unknown tool: "call_mcp_tool" — check spelling' } } };
  assert.throws(() => parseAgy(agyStream({ steps: [foreign], response: 'x' }), '', gateLogFor([foreign])), /instead of being denied by the gate/);
});

test('a misnamed call with an empty answer is retried, not lost -- and a second silence is refused', async () => {
  const OFFERED_EDIT = [{ name: 'edit', description: 'edit a file', parameters: { type: 'object' } } as never];
  const silent = { stdout: agyStream({ steps: [unknownTool('mcp__senka__edit')], response: '' }) };
  const works = { stdout: agyStream({ steps: [senkaStep('edit')], response: '' }), calls: [{ name: 'edit', arguments: { path: 'a.txt' } }] };
  const calls = await withFakeAgy([silent, works], async () => {
    const t = await createProvider(GEMINI).send([{ role: 'user', content: 'fix a.txt' }], OFFERED_EDIT, 's');
    assert.deepEqual(t.toolCalls.map((c) => c.name), ['edit']);
  });
  assert.equal(calls.length, 2);
  let err: unknown;
  await withFakeAgy([silent, silent], async () => {
    try {
      await createProvider(GEMINI).send([{ role: 'user', content: 'fix a.txt' }], OFFERED_EDIT, 's');
    } catch (e) {
      err = e;
    }
  });
  assert.ok(err instanceof ProviderFailure);
  assert.equal((err as ProviderFailure).detail.kind, 'fatal');
  // No tools offered: nothing to retry, and silence is still no answer.
  let none: unknown;
  await withFakeAgy([silent], async () => {
    try {
      await createProvider(GEMINI).send([{ role: 'user', content: 'x' }], [], 's');
    } catch (e) {
      none = e;
    }
  });
  assert.match(String((none as Error)?.message), /said nothing and asked for nothing/);
});

const OFFERED_EDIT = [{ name: 'edit', description: 'edit a file', parameters: { type: 'object' } } as never];

test('Gemini called mcp__senka__edit, a name agy has not, and stopped: corrected once, and the task goes on', async () => {
  const misnamed = { stdout: agyStream({ steps: [unknownTool('mcp__senka__edit')], response: 'The tool is unknown. Shall I use call_mcp_tool?' }) };
  const works = { stdout: agyStream({ steps: [senkaStep('edit')], response: '' }), calls: [{ name: 'edit', arguments: { path: 'a.txt' } }] };
  const calls = await withFakeAgy([misnamed, works], async () => {
    const t = await createProvider(GEMINI).send([{ role: 'user', content: 'fix a.txt' }], OFFERED_EDIT, 's');
    assert.deepEqual(t.toolCalls.map((c) => c.name), ['edit']);
  });
  assert.equal(calls.length, 2, 'exactly one retry');
  assert.match(JSON.parse(calls[0]!.stdin).message.content, /no tool named mcp__senka__<name> here/, 'told up front');
  assert.match(JSON.parse(calls[1]!.stdin).message.content, /SYSTEM CORRECTION: .*mcp__senka__edit.*call_mcp_tool/);
});

test('Gemini denied its own tool and gave up: asked once more, told its channel (2026-09-26, same hole as Codex)', async () => {
  const gaveUp = { stdout: agyStream({ steps: [deniedOwn('write_to_file')], response: 'I cannot write files in this session.' }) };
  const works = { stdout: agyStream({ steps: [senkaStep('edit')], response: '' }), calls: [{ name: 'edit', arguments: { path: 'a.txt' } }] };
  const calls = await withFakeAgy([gaveUp, works], async () => {
    const t = await createProvider(GEMINI).send([{ role: 'user', content: 'fix a.txt' }], OFFERED_EDIT, 's');
    assert.deepEqual(t.toolCalls.map((c) => c.name), ['edit']);
    assert.doesNotMatch(t.text, /cannot write/, 'the give-up text never reaches the owner');
  });
  assert.equal(calls.length, 2, 'exactly one retry');
  assert.doesNotMatch(JSON.parse(calls[0]!.stdin).message.content, /SYSTEM CORRECTION/);
  assert.match(JSON.parse(calls[1]!.stdin).message.content, /SYSTEM CORRECTION: .*write_to_file.*call_mcp_tool/);
});

test('Gemini denied its own tool and closed the task with `done`: that is a give-up too, and gets the retry', async () => {
  // AGY_TOOL_NOTE says to call `done` when finished -- so "tools are
  // unavailable" as a done report would otherwise end the task (silent-failure review).
  const givesUpViaDone = {
    stdout: agyStream({ steps: [deniedOwn('write_to_file'), senkaStep('done')], response: '' }),
    calls: [{ name: 'done', arguments: { report: 'Tools are unavailable in this session.' } }],
  };
  const works = { stdout: agyStream({ steps: [senkaStep('edit')], response: '' }), calls: [{ name: 'edit', arguments: { path: 'a.txt' } }] };
  const calls = await withFakeAgy([givesUpViaDone, works], async () => {
    const t = await createProvider(GEMINI).send([{ role: 'user', content: 'fix a.txt' }], OFFERED_EDIT, 's');
    assert.deepEqual(t.toolCalls.map((c) => c.name), ['edit']);
  });
  assert.equal(calls.length, 2);
});

test('Gemini giving up twice is refused, never a finished turn', async () => {
  const gaveUp = { stdout: agyStream({ steps: [deniedOwn('write_to_file')], response: 'I cannot write files.' }) };
  let err: unknown;
  const calls = await withFakeAgy([gaveUp, gaveUp], async () => {
    try {
      await createProvider(GEMINI).send([{ role: 'user', content: 'fix a.txt' }], OFFERED_EDIT, 's');
    } catch (e) {
      err = e;
    }
  });
  assert.ok(err instanceof ProviderFailure);
  assert.match((err as Error).message, /write_to_file natively twice/);
  assert.equal(calls.length, 2, 'no third attempt');
});

test('a step whose gate logged nothing is refused', async () => {
  let err: unknown;
  await withFakeAgy([{ stdout: agyStream({ steps: [deniedOwn('view_file')], response: 'x' }), noGate: true }], async () => {
    try {
      await createProvider(GEMINI).send([{ role: 'user', content: 'x' }], [], 's');
    } catch (e) {
      err = e;
    }
  });
  assert.match(String((err as Error)?.message), /gate logged 0 decision/);
});

test('an auto turn through the Router: Gemini requests Senka\'s tool, Senka runs it, the result comes back, done', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'senka-agyloop-'));
  writeFileSync(join(dir, 'notes.txt'), 'KANARINAC ČAPLJA-12', 'utf8');
  let r: Awaited<ReturnType<Router['run']>> | undefined;
  const calls = await withFakeAgy(
    [
      { stdout: agyStream({ steps: [deniedOwn('view_file'), senkaStep('read')], response: 'Requested.' }), calls: [{ name: 'read', arguments: { path: 'notes.txt' } }] },
      { stdout: agyStream({ steps: [senkaStep('done')], response: '' }), calls: [{ name: 'done', arguments: { report: 'KANARINAC ČAPLJA-12' } }] },
    ],
    async () => {
      const router = new Router([createProvider(GEMINI)]);
      r = await router.run({
        task: 'read notes.txt',
        ctx: { workDir: dir, scope: [] } as never,
        system: 's',
        prefer: 'gemini',
        tune: (id) => tuningFor(KNOWN_PROVIDERS.find((p) => p.id === id)!, 'standard'),
      });
    },
  );
  assert.equal(r?.kind, 'completed');
  if (r?.kind === 'completed') {
    assert.equal(r.tuning?.model, 'gemini-4-neon-medium');
    assert.equal(r.tuning?.effort, 'medium', 'the route line shows the depth that ran');
    assert.equal(r.outcome.status, 'done');
    assert.equal(r.outcome.report, 'KANARINAC ČAPLJA-12');
  }
  assert.ok(calls[0]!.agy.tools?.some((t) => t.name === 'read'), 'Senka\'s tools were offered over MCP');
  assert.match(JSON.parse(calls[1]!.stdin).message.content, /KANARINAC ČAPLJA-12/, 'the tool result Senka produced reached the next step');
});
