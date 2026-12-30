// Stands in for `claude -p` on a LIVE step (cli-live.ts): unlike fake-cli.mjs
// it really starts the MCP server named in --mcp-config, talks MCP to it, and
// waits for each tool result the way the real CLI does -- so the whole live
// path (server, HTTP hand-over, park, resume) is exercised for real.
//
// FAKE_LIVE_PLANS: JSON array, one plan per process started (in order):
//   { "messages": [[{name, input}, ...], ...], "text": "final words", "dieAfter"?: n }
//   Each inner list is ONE assistant message; its calls go out one at a time.
//   `dieAfter`: exit right after the n-th tool result, without an answer.
//   `thinkMs`: the model's time before each message after the first; without it they
//   follow at once, as the calls of ONE model step do (the CLI streams each alone).
//   `lingerMs`: stay alive this long after printing `result`, as the real CLI
//   does (~2.2 s measured 2026-10-15) -- the answer must not wait for it.
//   `pieces` / `pieceMs`: the final answer first streams as these text deltas, that far apart.
// FAKE_LIVE_LOG: one JSON line per process ({ start }), per prompt received
// ({ fed, waitedMs } -- how long the process sat started before its prompt
// came) and per result ({ result }).
import { appendFileSync, readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

const log = process.env.FAKE_LIVE_LOG;
const plans = JSON.parse(readFileSync(process.env.FAKE_LIVE_PLANS, 'utf8'));
const started = readFileSync(log, 'utf8').split('\n').filter((l) => l.includes('"start"')).length;
const plan = plans[Math.min(started, plans.length - 1)];
appendFileSync(log, `${JSON.stringify({ start: started })}\n`);

const argv = process.argv.slice(2);
const cfg = JSON.parse(readFileSync(argv[argv.indexOf('--mcp-config') + 1], 'utf8')).mcpServers.senka;
const model = argv[argv.indexOf('--model') + 1];
const out = (e) => process.stdout.write(`${JSON.stringify(e)}\n`);

// --include-partial-messages, as the real CLI streams it (measured 2026-10-13):
// message_start, token deltas, then -- AFTER the assistant event -- a
// message_delta with the message's exact usage. Message k: 1000 input (900 from
// the cache, 50 written to it), 100*(k+1) output of which 10 thinking.
const partial = argv.includes('--include-partial-messages');
const ev = (event) => out({ type: 'stream_event', event });
function streamStart(k) {
  if (!partial) return;
  ev({ type: 'message_start', message: { id: `msg_${k}`, usage: { input_tokens: 50, cache_creation_input_tokens: 50, cache_read_input_tokens: 900, output_tokens: 1 } } });
  ev({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'tok' } });
}
function streamEnd(k) {
  if (!partial) return;
  ev({ type: 'message_delta', usage: { input_tokens: 50, cache_creation_input_tokens: 50, cache_read_input_tokens: 900, output_tokens: 100 * (k + 1), output_tokens_details: { thinking_tokens: 10 } } });
  ev({ type: 'message_stop' });
}

const spawnedAt = Date.now();
// `idleDieMs`: a process that exits on its own this long after starting if no
// prompt came -- a spare that died while it waited.
const idle = plan.idleDieMs !== undefined ? setTimeout(() => process.exit(5), plan.idleDieMs) : undefined;
let stdin = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => (stdin += d));
process.stdin.on('end', () => {
  if (idle !== undefined) clearTimeout(idle);
  const systemFile = argv.includes('--system-prompt-file') ? argv[argv.indexOf('--system-prompt-file') + 1] : undefined;
  const system = systemFile !== undefined ? readFileSync(systemFile, 'utf8') : '';
  appendFileSync(log, `${JSON.stringify({ fed: started, waitedMs: Date.now() - spawnedAt, stdin, system })}\n`);
  // `hangAfterFeed`: takes its prompt and then never says anything (stuck before init).
  if (plan.hangAfterFeed === true) {
    setInterval(() => undefined, 60_000);
    return;
  }
  void main();
});

async function main() {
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
  const { tools } = await rpc('tools/list', {});
  out({ type: 'system', subtype: 'init', tools: ['StructuredOutput', ...tools.map((t) => `mcp__senka__${t.name}`)], apiKeySource: 'none', model, mcp_servers: [{ name: 'senka', status: 'connected' }] });
  // `rateLimits`: the subscription's readings the run brings, one rate_limit_event each.
  for (const unifiedWindows of plan.rateLimits ?? []) out({ type: 'rate_limit_event', rate_limit_info: { unifiedWindows } });
  let n = 0;
  let k = 0;
  for (const message of plan.messages) {
    if (k > 0 && plan.thinkMs !== undefined) await new Promise((r) => setTimeout(r, plan.thinkMs));
    streamStart(k);
    out({ type: 'assistant', message: { content: [{ type: 'text', text: `step ${k}` }, ...message.map((c, i) => ({ type: 'tool_use', id: `toolu_${k}_${i}`, name: `mcp__senka__${c.name}`, input: c.input }))] } });
    streamEnd(k);
    for (const [i, c] of message.entries()) {
      const r = await rpc('tools/call', { name: c.name, arguments: c.input });
      const text = r.content?.[0]?.text ?? '';
      appendFileSync(log, `${JSON.stringify({ result: text, isError: r.isError === true })}\n`);
      out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: `toolu_${k}_${i}`, content: [{ type: 'text', text }] }] } });
      n++;
      if (plan.dieAfter === n) {
        server.kill();
        process.exit(3);
      }
    }
    k++;
  }
  // `echo`: calls the model ALSO lists in its structured answer, as models do.
  const answer = { text: plan.text, tool_calls: (plan.echo ?? []).map((c) => ({ name: c.name, input_json: JSON.stringify(c.input) })) };
  streamStart(k);
  if (partial && plan.pieces !== undefined) {
    ev({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } });
    for (const text of plan.pieces) {
      ev({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text } });
      await new Promise((r) => setTimeout(r, plan.pieceMs ?? 0));
    }
  }
  out({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'StructuredOutput', input: answer }] } });
  streamEnd(k);
  const result = { type: 'result', subtype: 'success', is_error: false, result: '', structured_output: answer, usage: { input_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: 90, output_tokens: 5, server_tool_use: { web_search_requests: 0, web_fetch_requests: 0 } }, modelUsage: { [model]: {} } };
  // `noFinalNewline`: the result is the last bytes on stdout, with no newline after it.
  if (plan.noFinalNewline === true) await new Promise((ok) => process.stdout.write(JSON.stringify(result), ok));
  else out(result);
  if (plan.lingerMs !== undefined) await new Promise((r) => setTimeout(r, plan.lingerMs));
  server.stdin.end();
  server.kill();
  process.exit(0);
}
