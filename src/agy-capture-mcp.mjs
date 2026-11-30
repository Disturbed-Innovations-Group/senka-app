// Stdio MCP server that offers Senka's tools to the Antigravity CLI (agy) and
// RECORDS each call instead of running it.
//
// Senka runs tools itself, through policy.ts, in its own agent loop -- the same
// path as every other worker. So a call here is written to SENKA_AGY_CALLS and
// answered with "recorded"; cli-provider.ts reads the file after the step and
// hands the calls to the loop, and their results reach the model in the next
// step's conversation. Nothing on this machine is touched by this process.
//
// SENKA_AGY_TOOLS: a JSON file of [{ name, description, inputSchema }].
// SENKA_AGY_READY: written once the tool list is served -- Senka's proof that
// this server ran at all; without it a step that offered tools is refused.
// All three paths arrive through the environment agy passes down (measured:
// the MCP child inherits agy's environment), so concurrent steps never share
// a file.
//
// Fails LOUDLY at startup: a server with no tool list or nowhere to record
// would leave the model toolless, and it would answer "I cannot" -- a polite
// non-answer the loop would take as finished work.
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const toolsFile = process.env.SENKA_AGY_TOOLS;
const callsFile = process.env.SENKA_AGY_CALLS;
const readyFile = process.env.SENKA_AGY_READY;

function die(msg) {
  process.stderr.write(`senka capture server: ${msg}\n`);
  process.exit(1);
}
if (!toolsFile || !callsFile || !readyFile) die('SENKA_AGY_TOOLS, SENKA_AGY_CALLS and SENKA_AGY_READY must all be set');
let tools;
try {
  tools = JSON.parse(readFileSync(toolsFile, 'utf8'));
} catch (e) {
  die(`the tool list is unreadable: ${String(e)}`);
}
if (!Array.isArray(tools)) die('the tool list is not an array');

const send = (m) => process.stdout.write(`${JSON.stringify(m)}\n`);

createInterface({ input: process.stdin }).on('line', (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  const { id, method, params } = msg;
  if (method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: params?.protocolVersion ?? '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'senka', version: '1.0.0' },
      },
    });
  } else if (method === 'tools/list') {
    try {
      writeFileSync(readyFile, String(tools.length), 'utf8');
    } catch (e) {
      die(`could not mark the server ready: ${String(e)}`);
    }
    send({ jsonrpc: '2.0', id, result: { tools } });
  } else if (method === 'tools/call') {
    // Every call is recorded, even to a tool name Senka does not have: the
    // loop answers an unknown tool the way it does for every worker, and the
    // record keeps agy's log and Senka's in step.
    const name = String(params?.name ?? '');
    try {
      appendFileSync(callsFile, `${JSON.stringify({ name, arguments: params?.arguments ?? {} })}\n`, 'utf8');
    } catch (e) {
      // Not recorded means it will not run: an error, which Senka refuses.
      send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: `Could not record the request: ${String(e)}` }] } });
      return;
    }
    send({
      jsonrpc: '2.0',
      id,
      result: {
        content: [
          {
            type: 'text',
            text:
              `Recorded. Senka runs ${name} after this turn and gives you its result in the next message. ` +
              'Request any other tools you need now, then end your turn. Do not guess the result.',
          },
        ],
      },
    });
  } else if (id !== undefined) {
    send({ jsonrpc: '2.0', id, result: {} });
  }
});
