#!/usr/bin/env node
/**
 * Hand a finished HTML page to Senka: stored as a Senka page, and with
 * --online put on the team web host. Made for pages another tool designed --
 * a Claude Artifact downloaded to a file, an HTML file Astra wrote.
 *
 *   node scripts/pages-publish.mjs --file page.html --title "Weekly report" [--online] [--model claude] [--id <page-id>]
 *
 * Prints one JSON line: the Senka page id, its share path, and (with
 * --online) the online link. Exit 0 only when everything asked for happened:
 * 2 = stored on this Senka but NOT online; 3 = online in the cloud but the
 * site does not serve it yet (the deploy is pending; Senka retries).
 *
 * Where the daemon is, and certificates, exactly as senka-mcp-stdio.mjs:
 * SENKA_URL, else ~/.senka/daemon.json (scheme and port, at 127.0.0.1), else
 * https://127.0.0.1:7777; certificate checks off only for loopback.
 * Token: SENKA_TOKEN when set; without it, loopback is the owner.
 */

import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';

function fail(msg, code = 1) {
  process.stderr.write(`pages-publish: ${msg}\n`);
  process.exit(code);
}

const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(`--${name}`);
  return i === -1 ? undefined : args[i + 1];
};
const file = opt('file');
const title = opt('title');
if (file === undefined || title === undefined || title.trim() === '') fail('usage: --file <page.html> --title "<title>" [--online] [--model <name>] [--id <page-id>]');

let html;
try {
  html = readFileSync(file, 'utf8').replace(/^﻿/, '');
} catch (e) {
  fail(`cannot read ${file}: ${e.message}`);
}
if (html.trim() === '') fail(`${file} is empty`);

function base() {
  const explicit = process.env.SENKA_URL;
  if (explicit !== undefined && explicit.trim() !== '') return new URL(explicit.trim().replace(/\/+$/, ''));
  try {
    const d = JSON.parse(readFileSync(join(homedir(), '.senka', 'daemon.json'), 'utf8').replace(/^﻿/, ''));
    const port = Number(d.port);
    if (Number.isInteger(port) && port > 0) return new URL(`${d.scheme === 'http' ? 'http' : 'https'}://127.0.0.1:${port}`);
  } catch (e) {
    if (e?.code !== 'ENOENT') process.stderr.write(`pages-publish: discovery file unreadable (${e?.message ?? e}); using the default\n`);
  }
  return new URL('https://127.0.0.1:7777');
}

const url = new URL('/api/pages/import', base());
const loopback = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$/.test(url.hostname);
const body = JSON.stringify({
  title: title.trim(),
  html,
  online: args.includes('--online'),
  ...(opt('model') !== undefined ? { model: opt('model') } : {}),
  ...(opt('id') !== undefined ? { id: opt('id') } : {}),
});
const headers = { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) };
if ((process.env.SENKA_TOKEN ?? '') !== '') headers.authorization = `Bearer ${process.env.SENKA_TOKEN}`;

const req = (url.protocol === 'https:' ? httpsRequest : httpRequest)(
  url,
  { method: 'POST', headers, timeout: 90_000, ...(url.protocol === 'https:' && loopback ? { rejectUnauthorized: false } : {}) },
  (res) => {
    let raw = '';
    res.setEncoding('utf8');
    res.on('data', (c) => (raw += c));
    res.on('end', () => {
      let j;
      try {
        j = JSON.parse(raw);
      } catch {
        fail(`Senka answered ${res.statusCode} without JSON`);
      }
      if (res.statusCode !== 200 || j.ok !== true) {
        process.stdout.write(JSON.stringify(j) + '\n');
        fail(j.error ?? `Senka answered ${res.statusCode}`, j.id !== undefined ? 2 : 1);
      }
      const share = new URL(j.share, base()).toString();
      const o = j.online;
      const out = {
        id: j.id,
        version: j.version,
        share,
        ...(o ? { onlineUrl: o.url, onlineLive: o.live, ...(o.deployError ? { deployError: o.deployError } : {}), ...(o.saveError ? { saveError: o.saveError } : {}) } : {}),
      };
      process.stdout.write(JSON.stringify(out) + '\n');
      // Online asked for and stored, but the site does not serve it yet: not a success.
      if (args.includes('--online') && o?.live !== true) {
        fail(`stored online but NOT live yet${o?.deployError ? `: ${o.deployError}` : ''} (Senka retries; the Pages panel has "Sync now")`, 3);
      }
    });
  },
);
req.on('timeout', () => req.destroy(new Error('no answer in 90 s')));
req.on('error', (e) => fail(`cannot reach Senka at ${url.origin}: ${e.message}`));
req.end(body);
