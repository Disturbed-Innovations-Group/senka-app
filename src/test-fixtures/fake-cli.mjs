// Stands in for `claude -p` and `codex exec` in tests, so no test ever spends
// the owner's subscription. Selected by SENKA_FAKE_CLI_JS (cli-provider.ts).
//
// Records what it was called with -- argv, stdin and the API-key-shaped
// environment variables it could see -- to FAKE_CLI_LOG (one JSON line per
// call), then prints the reply for this call from FAKE_CLI_REPLIES (a JSON
// array of { stdout, code?, stderr? }, consumed in order).
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { decide } from '../agy-gate-lib.mjs';

const log = process.env.FAKE_CLI_LOG;
const replies = JSON.parse(readFileSync(process.env.FAKE_CLI_REPLIES, 'utf8'));

let stdin = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => (stdin += d));
process.stdin.on('end', () => {
  const lines = log === undefined ? [] : readFileSync(log, 'utf8').split('\n').filter((l) => l.trim() !== '');
  const n = lines.length;
  const keysSeen = Object.keys(process.env).filter((k) => /API_KEY|ANTROPHIC|OPEN_AI|AUTH_TOKEN/i.test(k));
  // The system prompt arrives as a file; read it now, before the caller deletes it.
  const argv = process.argv.slice(2);
  const sp = argv.indexOf('--system-prompt-file');
  const systemFile = sp === -1 ? null : readFileSync(argv[sp + 1], 'utf8');
  // agy mode: what Senka's capture MCP server would have been given, and the
  // profile the child was pointed at.
  const agyTools = process.env.SENKA_AGY_TOOLS ? readFileSync(process.env.SENKA_AGY_TOOLS, 'utf8') : null;
  const agy = { home: process.env.USERPROFILE ?? null, tools: agyTools === null ? null : JSON.parse(agyTools) };
  // Claude mode with Senka's tools over MCP: the capture server's files come
  // from its env block in --mcp-config, not from this process's environment.
  const mc = argv.indexOf('--mcp-config');
  const mcpEnv = mc === -1 ? null : JSON.parse(readFileSync(argv[mc + 1], 'utf8')).mcpServers?.senka?.env ?? null;
  const mcp = mcpEnv === null ? null : { tools: JSON.parse(readFileSync(mcpEnv.SENKA_AGY_TOOLS, 'utf8')), args: JSON.parse(readFileSync(argv[mc + 1], 'utf8')).mcpServers.senka.args };
  if (log !== undefined) appendFileSync(log, `${JSON.stringify({ argv, stdin, keysSeen, smallFast: process.env.ANTHROPIC_SMALL_FAST_MODEL ?? null, systemFile, agy, mcp })}\n`);
  const r = replies[Math.min(n, replies.length - 1)];
  if (Array.isArray(r.calls) && mcpEnv !== null) {
    for (const c of r.calls) appendFileSync(mcpEnv.SENKA_AGY_CALLS, `${JSON.stringify(c)}\n`);
  }
  // `mcpAll`: the init event lists every tool Senka offered, as the real CLI
  // does once the server has served its list.
  if (r.mcpAll && mcp !== null) {
    const [first, ...rest] = String(r.stdout).split('\n');
    const init = JSON.parse(first);
    init.tools = ['StructuredOutput', ...mcp.tools.map((t) => `mcp__senka__${t.name}`)];
    r.stdout = [JSON.stringify(init), ...rest].join('\n');
  }
  // What the capture server and the gate would have written for this step:
  // the calls, the "server ran" marker, and one gate decision per tool step.
  // `noReady` / `noGate` leave one out, to prove Senka notices.
  if (Array.isArray(r.calls) && process.env.SENKA_AGY_CALLS) {
    for (const c of r.calls) appendFileSync(process.env.SENKA_AGY_CALLS, `${JSON.stringify(c)}\n`);
  }
  if (process.env.SENKA_AGY_READY && !r.noReady) appendFileSync(process.env.SENKA_AGY_READY, '1');
  // The history agy keeps per conversation, so Senka's cleanup can be proven.
  const conv = /"conversation_id":"([0-9a-f-]{8,})"/.exec(String(r.stdout))?.[1];
  if (conv && process.env.SENKA_AGY_CALLS && process.env.USERPROFILE) {
    const cli = join(process.env.USERPROFILE, '.gemini', 'antigravity-cli');
    mkdirSync(join(cli, 'brain', conv), { recursive: true });
    writeFileSync(join(cli, 'brain', conv, 'task.md'), 'x');
    mkdirSync(join(cli, 'conversations'), { recursive: true });
    writeFileSync(join(cli, 'conversations', `${conv}.db`), 'x');
  }
  if (process.env.SENKA_AGY_GATE_LOG && !r.noGate) {
    for (const line of String(r.stdout).split('\n')) {
      const m = /"tool_name":"([^"]+)"/.exec(line);
      if (m && /"state":"(DONE|ERROR)"/.test(line)) appendFileSync(process.env.SENKA_AGY_GATE_LOG, `${JSON.stringify({ name: m[1] })}\n`);
    }
  }
  // `viewMedia`: agy opens every listed media file (SENKA_AGY_MEDIA) with view_file, judged by
  // the REAL gate's decision -- an allow is logged and the step is DONE, a deny is the hook's error.
  if (r.viewMedia && process.env.SENKA_AGY_MEDIA) {
    const out = String(r.stdout).split('\n');
    const last = out.pop();
    for (const [i, p] of JSON.parse(process.env.SENKA_AGY_MEDIA).entries()) {
      const d = decide(JSON.stringify({ toolCall: { name: 'view_file', args: { AbsolutePath: p } } }), process.env.SENKA_AGY_MEDIA).ok ? 'allow' : 'deny';
      if (process.env.SENKA_AGY_GATE_LOG) appendFileSync(process.env.SENKA_AGY_GATE_LOG, `${JSON.stringify({ name: 'view_file', server: '', path: p, decision: d })}\n`);
      const info = { parameters: { AbsolutePath: p }, ...(d === 'allow' ? {} : { error: { type: 'TOOL_ERROR', message: 'tool call denied by pre-tool hook' } }) };
      out.push(JSON.stringify({ event: 'step_update', step_update: { step_index: 90 + i, step_type: 'tool', tool_name: 'view_file', state: d === 'allow' ? 'DONE' : 'ERROR', tool_info: info } }));
    }
    out.push(last);
    r.stdout = out.join('\n');
  }
  if (r.stderr) process.stderr.write(r.stderr);
  process.stdout.write(r.stdout);
  // `hang`: answered, then never exits -- a step only a timeout or Stop ends.
  if (r.hang) setInterval(() => {}, 1000);
  else process.exit(r.code ?? 0);
});
