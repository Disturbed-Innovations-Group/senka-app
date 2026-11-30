#!/usr/bin/env node
/**
 * stdio <-> HTTP bridge for Senka's MCP server (src/mcp-server.ts).
 *
 * Some MCP clients speak only stdio, and a client that does speak HTTP cannot
 * reach https://127.0.0.1:7777 when the daemon's certificate is issued for a
 * Tailscale name (no IP among its names) or is self-signed. This bridge reads
 * newline-delimited JSON-RPC from stdin, POSTs each message to `<daemon>/mcp`,
 * and writes each JSON reply as one line on stdout. Nothing else is ever
 * written to stdout; diagnostics go to stderr.
 *
 * Zero dependencies, on purpose: it is registered once and must keep working.
 *
 * Where the daemon is, in order:
 *   1. SENKA_MCP_URL, e.g. https://127.0.0.1:7777 (the /mcp path is added);
 *   2. the discovery file ~/.senka/daemon.json -- its scheme and port, always
 *      at 127.0.0.1 (the file's host is the certificate name, which would
 *      leave this machine's loopback trust for no reason);
 *   3. https://127.0.0.1:7777.
 *
 * Certificates: verification is switched off ONLY when the target host is
 * loopback -- where the peer is this machine by definition. A non-loopback
 * SENKA_MCP_URL is verified normally.
 *
 * Token: the env var SENKA_TOKEN, sent as Authorization: Bearer, when set.
 * Without it, loopback is the owner. The discovery file's token is never
 * read: loopback does not need it and this script should not hold it.
 */

import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { createInterface } from 'node:readline';

const REQUEST_TIMEOUT_MS = 180_000; // senka_wait may hold for 120 s

function log(line) {
  process.stderr.write(`senka-mcp-stdio: ${line}\n`);
}

function isLoopbackHost(h) {
  const x = h.replace(/^\[|\]$/g, '');
  return x === 'localhost' || x === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(x);
}

function daemonUrl() {
  const explicit = process.env.SENKA_MCP_URL;
  if (explicit !== undefined && explicit.trim() !== '') return new URL(explicit.trim().replace(/\/+$/, '').replace(/\/mcp$/, '') + '/mcp');
  try {
    const d = JSON.parse(readFileSync(join(homedir(), '.senka', 'daemon.json'), 'utf8').replace(/^﻿/, ''));
    const scheme = d.scheme === 'http' ? 'http' : 'https';
    const port = Number(d.port);
    if (Number.isInteger(port) && port > 0) return new URL(`${scheme}://127.0.0.1:${port}/mcp`);
    log('discovery file has no usable port; using the default');
  } catch (e) {
    if (e?.code !== 'ENOENT') log(`discovery file unreadable (${e?.message ?? e}); using the default`);
  }
  return new URL('https://127.0.0.1:7777/mcp');
}

const url = daemonUrl();
const loopback = isLoopbackHost(url.hostname);
const token = process.env.SENKA_TOKEN ?? '';
log(`forwarding to ${url.href}${loopback ? ' (loopback)' : ''}${token !== '' ? ', with a token' : ''}`);

/** The MCP protocol version the client negotiated, echoed as the header the spec asks for. */
let protocolVersion = '';

function post(body) {
  return new Promise((resolve, reject) => {
    const headers = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'content-length': Buffer.byteLength(body),
    };
    if (token !== '') headers.authorization = `Bearer ${token}`;
    if (protocolVersion !== '') headers['mcp-protocol-version'] = protocolVersion;
    const opts = { method: 'POST', headers, timeout: REQUEST_TIMEOUT_MS };
    if (url.protocol === 'https:') opts.rejectUnauthorized = !loopback;
    const req = (url.protocol === 'https:' ? httpsRequest : httpRequest)(url, opts, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, type: String(res.headers['content-type'] ?? ''), text: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error(`no answer from ${url.host} in ${REQUEST_TIMEOUT_MS / 1000} s`)));
    req.on('error', reject);
    req.end(body);
  });
}

function write(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

/** The JSON-RPC messages in a reply: plain JSON, or the data lines of an SSE stream. */
function repliesIn(r) {
  if (r.text.trim() === '') return [];
  if (/text\/event-stream/i.test(r.type)) {
    const out = [];
    for (const block of r.text.split(/\r?\n\r?\n/)) {
      const data = block.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trimStart()).join('\n');
      if (data !== '') out.push(JSON.parse(data));
    }
    return out;
  }
  const v = JSON.parse(r.text);
  return Array.isArray(v) ? v : [v];
}

function idsOf(msg) {
  const list = Array.isArray(msg) ? msg : [msg];
  return list.filter((m) => m !== null && typeof m === 'object' && 'id' in m && 'method' in m).map((m) => m.id);
}

const inflight = new Set();

async function forward(line) {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } });
    return;
  }
  const ids = idsOf(msg);
  try {
    const r = await post(line);
    if (r.status === 202 && r.text.trim() === '') return;
    let replies;
    try {
      replies = repliesIn(r);
    } catch (e) {
      // A body that is not JSON-RPC, whatever the status. Left as [] on a 2xx,
      // nothing was ever written for these ids and the client waited forever.
      const why = `Senka answered HTTP ${r.status} with a body that is not JSON-RPC (${e?.message ?? e}): ${r.text.slice(0, 300)}`;
      log(why);
      for (const id of ids) write({ jsonrpc: '2.0', id, error: { code: -32603, message: why } });
      return;
    }
    if (r.status >= 400 && replies.length === 0) {
      // The daemon refused before JSON-RPC (401/403/415...). Said to the
      // client on every request that expected an answer, never dropped.
      const why = `Senka answered HTTP ${r.status}: ${r.text.slice(0, 300)}`;
      log(why);
      for (const id of ids) write({ jsonrpc: '2.0', id, error: { code: -32000, message: why } });
      return;
    }
    const answered = new Set();
    for (const rep of replies) {
      const v = rep?.result?.protocolVersion;
      if (typeof v === 'string' && v !== '') protocolVersion = v;
      if (rep !== null && typeof rep === 'object' && 'id' in rep) answered.add(JSON.stringify(rep.id));
      write(rep);
    }
    // Every request gets an answer: one the reply left out is said, not waited on.
    const missing = ids.filter((id) => !answered.has(JSON.stringify(id)));
    if (missing.length > 0) {
      const why = `Senka answered HTTP ${r.status} without a reply for this request`;
      log(`${why} (${missing.length} id(s))`);
      for (const id of missing) write({ jsonrpc: '2.0', id, error: { code: -32603, message: why } });
    }
  } catch (e) {
    const why = `cannot reach Senka at ${url.href}: ${e?.message ?? e}`;
    log(why);
    for (const id of ids) write({ jsonrpc: '2.0', id, error: { code: -32000, message: why } });
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (line.trim() === '') return;
  // Concurrently: a senka_wait may hold for two minutes, and a ping sent
  // meanwhile must not queue behind it. JSON-RPC replies carry their id.
  const p = forward(line).finally(() => inflight.delete(p));
  inflight.add(p);
});
rl.on('close', async () => {
  await Promise.allSettled([...inflight]);
  process.exit(0);
});
