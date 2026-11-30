/**
 * D1 on the live path: the hub revokes access while a Claude process is
 * parked waiting for a tool result. The step must STOP with kind 'revoked' --
 * not "start the step fresh", which asks the hub for a second run.
 * (Written by an independent reviewer; kept as the regression test.)
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';

import { cliProvider } from './cli-provider.ts';
import { findParked, releaseParked } from './cli-live.ts';
import { HUB_TURN_REVOKED } from './hub-protocol.ts';
import { KNOWN_PROVIDERS, ProviderFailure, type Message } from './providers.ts';

test('D1: revocation while a live tool result is pending stops the provider without starting another hub run', { timeout: 15_000 }, async (t) => {
  // Exercise the wire exit event, HubChild, and the parked process together.
  const base = 'http://hub-revocation.test';
  const id = '11111111-1111-4111-8111-111111111111';
  const detail = 'server access was revoked by the team owner: server models are off';
  const realFetch = globalThis.fetch;
  let fed!: () => void;
  const promptArrived = new Promise<void>((resolve) => { fed = resolve; });
  let revoke!: () => void;
  const revoked = new Promise<void>((resolve) => { revoke = resolve; });
  let starts = 0;
  let polls = 0;
  const names = ['SENKA_HUB_URL', 'SENKA_HUB_TOKEN', 'SENKA_CLAUDE_LIVE'] as const;
  const saved = names.map((name) => process.env[name]);
  process.env['SENKA_HUB_URL'] = base;
  process.env['SENKA_HUB_TOKEN'] = 'test-member';
  process.env['SENKA_CLAUDE_LIVE'] = '1';

  t.mock.method(globalThis, 'fetch', (async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    // The live tool relay still uses the real local HTTP server.
    if (!url.startsWith(`${base}/`)) return realFetch(input, init);
    const path = new URL(url).pathname;
    if (path === '/hub/run') {
      starts++;
      // A second refusal masks the retry if only the final error is checked.
      if (starts > 1) return Response.json({ why: 'revoked', error: detail }, { status: 403 });
      return Response.json({ id });
    }
    if (path === `/hub/run/${id}/stdin`) {
      fed();
      return Response.json({ ok: true });
    }
    if (path === `/hub/run/${id}/events`) {
      if (polls++ === 0) {
        await promptArrived;
        const stdout = [
          { type: 'system', subtype: 'init', tools: ['StructuredOutput', 'mcp__senka__read'], apiKeySource: 'none', mcp_servers: [{ name: 'senka', status: 'connected' }] },
          { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'toolu_read', name: 'mcp__senka__read', input: { path: 'notes.txt' } }] } },
        ].map((event) => JSON.stringify(event)).join('\n') + '\n';
        return Response.json({ events: [
          { seq: 1, type: 'stdout', data: stdout },
          { seq: 2, type: 'call', call: 1, name: 'read', args: { path: 'notes.txt' } },
        ] });
      }
      await revoked;
      return Response.json({ events: [{ seq: 3, type: 'exit', code: null, why: 'revoked', detail }], exited: true });
    }
    if (path === `/hub/run/${id}/answer`) return Response.json({ ok: true });
    if (path === `/hub/run/${id}/kill`) {
      revoke();
      return Response.json({ ok: true });
    }
    throw new Error(`unexpected hub request: ${url}`);
  }) satisfies typeof fetch);

  const messages: Message[] = [{ role: 'user', content: 'Read the notes.' }];
  const tools = [{ name: 'read', description: 'Read a file', parameters: { type: 'object', properties: { path: { type: 'string' } } } }];
  try {
    const cfg = KNOWN_PROVIDERS.find((p) => p.id === 'claude');
    assert.ok(cfg);
    const provider = cliProvider(cfg, 'claude', 'claude-opus-5-5', undefined, 5_000);
    const first = await provider.send(messages, tools, 'test system');
    messages.push({ role: 'assistant', content: first.text, toolCalls: first.toolCalls });
    assert.equal(first.toolCalls.length, 1);
    const readCall = first.toolCalls[0];
    assert.ok(readCall);
    assert.equal(readCall.name, 'read');
    messages.push({ role: 'tool', content: 'The notes say seven.', toolCallId: readCall.id });
    const parked = findParked(messages);
    assert.ok(parked, 'the real provider is parked waiting for the tool result');
    assert.ok(parked.run.child);
    // Close BEFORE delivering: deliver() returns a reason instead of throwing.
    const closed = once(parked.run.child, 'close');
    revoke();
    await closed;
    await assert.rejects(provider.send(messages, tools, 'test system'), (error: unknown) => {
      assert.ok(error instanceof ProviderFailure);
      assert.equal(error.detail.kind, 'revoked');
      assert.ok(error.message.includes(HUB_TURN_REVOKED), error.message);
      return true;
    });
    assert.equal(starts, 1, 'revocation must stop this turn before any fresh hub run is requested');
  } finally {
    fed();
    revoke();
    try {
      await releaseParked(messages);
    } finally {
      for (const [i, name] of names.entries()) {
        const value = saved[i];
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  }
});
