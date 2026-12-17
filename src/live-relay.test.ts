import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { handleUpgrade, issueTicket, liveHandsOpen, type Upstream } from './live-relay.ts';

test('a real WebSocket client talks through the relay; a ticket works once and only from the same origin', async () => {
  const sent: string[] = [];
  const up: Upstream = { onopen: null, onmessage: null, onclose: null, onerror: null, send: (d) => void sent.push(d), close: () => {} };
  const server = createServer();
  server.on('upgrade', (req, socket, head) =>
    handleUpgrade(req, socket, head, () => {
      setImmediate(() => up.onopen!());
      return up;
    }),
  );
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  const ticket = issueTicket({ upstreamUrl: 'x', setup: { model: 'mine' }, model: 'gemini-3.8-live', hands: 'h1' });
  const open = (origin: string) => new (WebSocket as any)(`ws://${host}/api/voice/live/socket?access_token=${ticket}`, { headers: { origin } }) as WebSocket;
  const refused = (ws: WebSocket) => new Promise<void>((r) => (ws.onerror = () => r()));
  try {
    await refused(open('http://elsewhere.example'));
    const again = issueTicket({ upstreamUrl: 'x', setup: { model: 'mine' }, model: 'gemini-3.8-live', hands: 'h1' });
    const ws = new (WebSocket as any)(`ws://${host}/api/voice/live/socket?access_token=${again}`, { headers: { origin: `http://${host}` } }) as WebSocket;
    await new Promise<void>((r) => (ws.onopen = () => r()));
    assert.equal(liveHandsOpen('h1'), true);
    // A long message, so the 16-bit length form is used in both directions.
    const long = 'č'.repeat(40_000);
    ws.send(JSON.stringify({ clientContent: { turns: [{ parts: [{ text: long }] }] } }));
    const back = new Promise<string>((r) => (ws.onmessage = (e) => r(String(e.data))));
    for (let i = 0; i < 100 && sent.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(sent[0], JSON.stringify({ setup: { model: 'mine' } }));
    assert.ok(sent[1]!.includes(long));
    up.onmessage!({ data: JSON.stringify({ serverContent: { outputTranscription: { text: long } } }) });
    assert.ok((await back).includes(long));
    const closed = new Promise<void>((r) => (ws.onclose = () => r()));
    ws.close();
    await closed;
    for (let i = 0; i < 100 && liveHandsOpen('h1'); i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(liveHandsOpen('h1'), false, 'the hands close with the conversation');
    await refused(new (WebSocket as any)(`ws://${host}/api/voice/live/socket?access_token=${again}`, { headers: { origin: `http://${host}` } }) as WebSocket);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
