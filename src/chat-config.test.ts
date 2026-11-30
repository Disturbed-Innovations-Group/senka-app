/**
 * config/chat.json (chat-config.ts): what the window is allowed to load as the
 * chat column, and which of that page's requests it may hold back.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadChatConfig } from './chat-config.ts';

async function file(content: string): Promise<string> {
  const f = join(await mkdtemp(join(tmpdir(), 'senka-chat-')), 'chat.json');
  await writeFile(f, content, 'utf8');
  return f;
}

test('no file: no chat, and nothing to report', () => {
  assert.deepEqual(loadChatConfig(join(tmpdir(), 'senka-chat-absent', 'chat.json')), { chat: null, problem: null });
});

test('a valid file gives the label, the page and the read requests', async () => {
  const f = await file('\uFEFF{ "label": " Acme ", "url": "https://app.example/chat", "readRequests": ["/rest/v1/rpc/mark_read"] }');
  assert.deepEqual(loadChatConfig(f), {
    chat: { label: 'Acme', url: 'https://app.example/chat', readRequests: ['/rest/v1/rpc/mark_read'] },
    problem: null,
  });
});

test('the label falls back to the host, and readRequests may be left out', async () => {
  const f = await file('{ "url": "http://127.0.0.1:8080/chat" }');
  assert.deepEqual(loadChatConfig(f).chat, { label: '127.0.0.1', url: 'http://127.0.0.1:8080/chat', readRequests: [] });
});

test('a page that is not https (or this machine), or carries credentials, is refused with a reason', async () => {
  for (const url of ['http://app.example/chat', 'file:///c:/chat.html', 'https://me:pw@app.example/chat', 'https://app.example/chat#x', 'chat']) {
    const r = loadChatConfig(await file(JSON.stringify({ url })));
    assert.equal(r.chat, null, url);
    assert.match(r.problem ?? '', /url must be https/, url);
  }
});

test('a read request that is not a plain path is refused: it would hold back more than it names', async () => {
  for (const readRequests of [['*'], ['rest/v1/rpc/x'], ['/a?b=1'], [''], 'nope', [7]]) {
    const r = loadChatConfig(await file(JSON.stringify({ url: 'https://app.example/chat', readRequests })));
    assert.equal(r.chat, null, JSON.stringify(readRequests));
    assert.match(r.problem ?? '', /readRequests/, JSON.stringify(readRequests));
  }
});

test('broken JSON is said, not guessed around', async () => {
  assert.match(loadChatConfig(await file('{ "url": ')).problem ?? '', /not valid JSON/);
});

test('the file this repository ships loads', () => {
  const shipped = join(dirname(fileURLToPath(import.meta.url)), '..', 'config', 'chat.json');
  const r = loadChatConfig(shipped);
  assert.equal(r.problem, null);
  assert.ok(r.chat !== null && r.chat.readRequests.length > 0, 'the shipped chat names the request that marks messages read');
});
