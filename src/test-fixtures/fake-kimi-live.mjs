// Stands in for `kimi -p --output-format stream-json` on a LIVE Kimi step
// (kimi-live.ts): it starts the MCP server named in $KIMI_CODE_HOME/mcp.json,
// talks MCP to it, waits for each tool result the way the real CLI does, and
// prints Kimi's stream-json lines as measured on Kimi Code CLI 2.3.1.
//
// FAKE_KIMI_PLANS: JSON array, one plan per process started (in order):
//   { "messages": [[{name, input}, ...], ...], "text": "final words", "own"?: "Bash",
//     "usage"?: { "inputOther": N, "output": N, "inputCacheRead": N, "inputCacheCreation": N } }
//   Each inner list is ONE assistant message; its calls go out one at a time.
//   `own`: ALSO shows a call to a tool of its own by that name (never run).
//   `usage`: the LAST message's step, written as the real CLI writes it (measured
//   2.3.1, 2026-12-22): a `usage.record` and the reasoning in the WIRE file under
//   $KIMI_CODE_HOME, before the step's calls go out. The print stream carries none.
// FAKE_KIMI_LOG: one JSON line per process ({ start, argv, agent, env }) and
// per result ({ result }).
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { join } from 'node:path';

const log = process.env.FAKE_KIMI_LOG;
const plans = JSON.parse(readFileSync(process.env.FAKE_KIMI_PLANS, 'utf8'));
const started = readFileSync(log, 'utf8').split('\n').filter((l) => l.includes('"start"')).length;
const plan = plans[Math.min(started, plans.length - 1)];

const argv = process.argv.slice(2);
const agent = readFileSync(argv[argv.indexOf('--agent-file') + 1], 'utf8');
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => /^KIMI_|API_KEY/.test(k)).map(([k, v]) => [k, k.endsWith('API_KEY') ? 'present' : v]));
// The step home's config.toml (the media gate hook), when there is one.
let config;
try {
  config = readFileSync(join(process.env.KIMI_CODE_HOME, 'config.toml'), 'utf8');
} catch {
  config = undefined;
}
appendFileSync(log, `${JSON.stringify({ start: started, argv, agent, env, config })}\n`);
const cfg = JSON.parse(readFileSync(join(process.env.KIMI_CODE_HOME, 'mcp.json'), 'utf8')).mcpServers.senka;
const out = (e) => process.stdout.write(`${JSON.stringify(e)}\n`);

// The real CLI reads nothing from stdin; neither does this.
out({ role: 'meta', type: 'system.version', version: 'fake' });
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
for (const message of plan.messages) {
  const calls = message.map((c, i) => ({ type: 'function', id: `tool_${k}_${i}`, function: { name: `mcp__senka__${c.name}`, arguments: JSON.stringify(c.input) } }));
  if (plan.own !== undefined && k === 0) calls.push({ type: 'function', id: 'tool_own', function: { name: plan.own, arguments: '{}' } });
  const isLast = k === plan.messages.length - 1;
  const assistantEvent = { role: 'assistant', content: isLast ? plan.text : `step ${k}`, tool_calls: calls };
  if (isLast && plan.usage !== undefined) {
    const dir = join(process.env.KIMI_CODE_HOME, 'sessions', 'wd_fake', 'session_fake', 'agents', 'main');
    mkdirSync(dir, { recursive: true });
    appendFileSync(
      join(dir, 'wire.jsonl'),
      `${JSON.stringify({ type: 'context.append_loop_event', agentId: 'main', event: { type: 'content.part', part: { type: 'think', think: 'FAKE-REASONING' } } })}\n` +
        `${JSON.stringify({ type: 'usage.record', agentId: 'main', usage: plan.usage, usageScope: 'turn' })}\n`,
    );
  }
  out(assistantEvent);
  for (const [i, c] of message.entries()) {
    const r = await rpc('tools/call', { name: c.name, arguments: c.input });
    const text = r.content?.[0]?.text ?? '';
    appendFileSync(log, `${JSON.stringify({ result: text, isError: r.isError === true })}\n`);
    out({ role: 'tool', tool_call_id: `tool_${k}_${i}`, content: text });
  }
  k++;
}
out({ role: 'meta', type: 'session.resume_hint', session_id: 'session_fake', content: 'To resume this session: kimi -r session_fake' });
// As the real CLI: the hint is printed ~2 s before the exit.
await new Promise((r) => setTimeout(r, 300));
server.stdin.end();
server.kill();
process.exit(0);
