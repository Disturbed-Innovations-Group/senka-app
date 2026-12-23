// Stands in for `dsh --profile headless --patch <file>` on a LIVE DeepSeek
// step (dsh-live.ts): it reads the task from stdin, starts the MCP server the
// patch inserts, talks MCP to it, waits for each tool result the way the real
// harness does, and prints the --json event stream measured on 0.2.1-rc.2.
//
// FAKE_DSH_PLANS: JSON array, one plan per process started (in order):
//   { "messages": [[{name, input}, ...], ...], "text": "final words", "own"?: "bash" }
// FAKE_DSH_LOG: one JSON line per process ({ start, argv, task, patch, settings, env }) and per result ({ result }).
import { appendFileSync, readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { join } from 'node:path';

const log = process.env.FAKE_DSH_LOG;
const plans = JSON.parse(readFileSync(process.env.FAKE_DSH_PLANS, 'utf8'));
const started = readFileSync(log, 'utf8').split('\n').filter((l) => l.includes('"start"')).length;
const plan = plans[Math.min(started, plans.length - 1)];

const argv = process.argv.slice(2);
const patch = JSON.parse(readFileSync(argv[argv.indexOf('--patch') + 1], 'utf8'));
const settings = JSON.parse(readFileSync(join(process.env.DSH_HOME, 'settings.yaml'), 'utf8'));
let task = '';
for await (const c of process.stdin) task += c;
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => /^DSH_|API_KEY/.test(k)).map(([k, v]) => [k, k.endsWith('API_KEY') ? 'present' : v]));
appendFileSync(log, `${JSON.stringify({ start: started, argv, task, patch, settings, env })}\n`);
const cfg = patch.find((p) => p.insert !== undefined).insert[0].config;
const out = (e) => process.stdout.write(`${JSON.stringify(e)}\n`);

out({ type: 'session', sessionId: 'session-fake', cwd: process.cwd() });
const server = spawn(cfg.command, cfg.args, { env: { ...process.env, ...cfg.env }, stdio: ['pipe', 'pipe', 'inherit'] });
const waiting = new Map();
createInterface({ input: server.stdout }).on('line', (line) => {
  const m = JSON.parse(line);
  waiting.get(m.id)?.(m.result);
  waiting.delete(m.id);
});
let next = 1;
const rpc = (method, params) =>
  new Promise((ok) => {
    const id = next++;
    waiting.set(id, ok);
    server.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
await rpc('initialize', { protocolVersion: '2025-06-18' });
await rpc('tools/list', {});
let k = 0;
out({ type: 'status', phase: 'turn_start', turn: 1 });
for (const message of plan.messages) {
  out({ type: 'status', phase: 'step_start', turn: 1, step: k + 1 });
  if (plan.own !== undefined && k === 0) out({ type: 'tool_call', callId: 'own', tool: plan.own, input: {} });
  for (const [i, c] of message.entries()) {
    out({ type: 'tool_call', callId: `c${k}_${i}`, tool: `mcp__senka__${c.name}`, input: c.input });
    const r = await rpc('tools/call', { name: c.name, arguments: c.input });
    const text = r.content?.[0]?.text ?? '';
    appendFileSync(log, `${JSON.stringify({ result: text, isError: r.isError === true })}\n`);
    out({ type: 'tool_result', callId: `c${k}_${i}`, status: 'completed', result: text });
  }
  // As the harness (dsh-headless json-stream.js): AFTER the step's tools ran; inputTokens is the cache miss, the read beside it.
  out({ type: 'status', phase: 'step_end', turn: 1, step: k + 1, usage: { inputTokens: 100, outputTokens: 10, totalTokens: 170, cacheReadTokens: 60 } });
  k++;
}
out({ type: 'text', text: plan.text });
out({ type: 'status', phase: 'step_end', turn: 1, step: k + 1, usage: { inputTokens: 100, outputTokens: 10, totalTokens: 110 } });
out({ type: 'status', phase: 'turn_end', turn: 1, reason: { kind: plan.reason ?? 'completed' } });
out({ type: 'final', text: plan.text });
await new Promise((r) => setTimeout(r, 200));
server.stdin.end();
server.kill();
process.exit(plan.reason === 'max-tokens' ? 1 : 0);
