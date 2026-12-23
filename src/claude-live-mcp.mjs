// Stdio MCP server that offers Senka's tools to the Claude CLI and answers each
// call with its REAL result, inside the same CLI process.
//
// The capture server (agy-capture-mcp.mjs) only records a call and answers
// "Recorded"; the CLI then ends its step, Senka runs the call, and a NEW CLI
// process re-reads the whole conversation to see the result. Measured
// 2026-10-08 (session c9553308): 211-461 s per step, 11 steps without an edit.
// Here the call is recorded exactly the same way (the step's own check of
// recorded against native calls still holds), then handed to Senka over a
// loopback HTTP request that is answered only once Senka's agent loop has run
// the call through its policy gate. The model keeps its thinking, its context
// and its prompt cache between calls.
//
// Nothing on this machine is touched by this process: Senka runs every tool.
//
// Env (from the --mcp-config env block, one set per CLI process):
//   SENKA_AGY_TOOLS  JSON file of [{ name, description, inputSchema }]
//   SENKA_AGY_CALLS  every call, appended before it is handed over
//   SENKA_AGY_READY  written once the tool list is served
//   SENKA_LIVE_URL   http://127.0.0.1:<port>/call, served by cli-live.ts
//   SENKA_LIVE_TOKEN shared secret for that endpoint
//
// Fails LOUDLY at startup, like the capture server: a model without tools
// answers "I cannot", which would read as finished work.
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { createInterface } from 'node:readline';

const toolsFile = process.env.SENKA_AGY_TOOLS;
const callsFile = process.env.SENKA_AGY_CALLS;
const readyFile = process.env.SENKA_AGY_READY;
const liveUrl = process.env.SENKA_LIVE_URL;
const token = process.env.SENKA_LIVE_TOKEN;

function die(msg) {
  process.stderr.write(`senka live server: ${msg}\n`);
  process.exit(1);
}
if (!toolsFile || !callsFile || !readyFile || !liveUrl || !token) die('SENKA_AGY_TOOLS, SENKA_AGY_CALLS, SENKA_AGY_READY, SENKA_LIVE_URL and SENKA_LIVE_TOKEN must all be set');
let tools;
try {
  tools = JSON.parse(readFileSync(toolsFile, 'utf8'));
} catch (e) {
  die(`the tool list is unreadable: ${String(e)}`);
}
if (!Array.isArray(tools)) die('the tool list is not an array');

const send = (m) => process.stdout.write(`${JSON.stringify(m)}\n`);
const fail = (id, text) => send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text }] } });

/**
 * POST the call and wait for Senka's answer, however long the tool takes: no
 * socket timeout, because a test run or an owner's approval can take minutes.
 * Senka ends the wait itself (it kills this process tree) when it gives up.
 */
function handOver(name, args) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ token, name, arguments: args });
    const req = request(liveUrl, { method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (d) => (data += d));
      res.on('end', () => {
        if (res.statusCode !== 200) return reject(new Error(`Senka answered HTTP ${res.statusCode}: ${data.slice(0, 300)}`));
        try {
          resolve(JSON.parse(data));
        } catch (e) {
          reject(new Error(`Senka's answer is not JSON: ${String(e)}`));
        }
      });
    });
    req.setTimeout(0);
    req.on('error', reject);
    req.end(body);
  });
}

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
        serverInfo: { name: 'senka', version: '2.0.0' },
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
    const name = String(params?.name ?? '');
    const args = params?.arguments === undefined ? {} : params.arguments;
    // Recorded once the outcome is known, one line per call either way (Senka
    // checks the lines against the calls the CLI shows). A hand-over that
    // failed is marked, so Senka never runs it later in the model's place.
    const record = (failed) => appendFileSync(callsFile, `${JSON.stringify({ name, arguments: args, ...(failed ? { failed: true } : {}) })}\n`, 'utf8');
    handOver(name, args).then(
      (r) => {
        try {
          record(false);
        } catch (e) {
          // It RAN; only the bookkeeping failed. Said, and the answer still goes back.
          process.stderr.write(`senka live server: could not record ${name}: ${String(e)}\n`);
        }
        const content = [{ type: 'text', text: String(r.text ?? '') }];
        let videos = 0;
        for (const img of Array.isArray(r.images) ? r.images : []) {
          // The API takes pictures in a tool result, not video.
          if (String(img.mime).toLowerCase().startsWith('video/')) videos++;
          else content.push({ type: 'image', data: img.base64, mimeType: img.mime });
        }
        if (videos > 0) content.push({ type: 'text', text: `[${videos} video attachment(s) left out: they cannot be shown inside a tool result]` });
        send({ jsonrpc: '2.0', id, result: { content, ...(r.isError === true ? { isError: true } : {}) } });
      },
      (e) => {
        try {
          record(true);
        } catch {
          // Unrecorded AND unanswered: Senka refuses the whole answer, which is loud.
        }
        // Never a guessed result. A failure on the way BACK means Senka may
        // already have run it, so the model is told to check, not to repeat.
        fail(id, `Senka's answer for ${name} did not arrive (${String(e?.message ?? e)}). It may or may not have run: check before repeating anything that changes files or state.`);
      },
    );
  } else if (id !== undefined) {
    send({ jsonrpc: '2.0', id, result: {} });
  }
});
