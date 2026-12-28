/**
 * The live voice socket goes THROUGH the daemon (browser <-> daemon <-> Google):
 * the only way it can count what a conversation costs and cut it mid-sentence
 * when the day's money is gone (google-budget.ts).
 *
 * The browser gets a one-use ticket from the owner-only POST /api/voice/live
 * and opens /api/voice/live/socket with it. The setup sent to Google is the
 * daemon's own, never the browser's, so the model and its price are known.
 */

import { createHash, randomBytes } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { costFromUsage, googleBudget, spentMessage, type GoogleBudget } from './google-budget.ts';

export const LIVE_SOCKET_PATH = '/api/voice/live/socket';
const MAX_FRAME = 8 * 1024 * 1024;

export interface LiveGrant {
  /** The key the panel shows to use the screen while this conversation is open. */
  readonly hands?: string;
  readonly upstreamUrl: string;
  readonly setup: Record<string, unknown>;
  readonly model: string;
}

/** The panel's end of the socket, as the relay hands it on. */
export interface RelayClient {
  send(text: string): void;
  end(code: number, reason: string): void;
}

/**
 * A talk the daemon holds itself (voice-chatgpt.ts): the sound goes browser <->
 * OpenAI, so this socket carries only its events and the panel's tool answers.
 * Nothing of it is sent to Google and nothing is charged to the Google budget.
 */
export interface TalkGrant {
  readonly hands?: string;
  readonly talk: { attach(client: RelayClient): { fromClient(text: string): void; stop(): void } };
}

/** What the relay needs of the socket to Google (node's own WebSocket fits). */
export interface Upstream {
  binaryType?: string;
  onopen: ((e?: unknown) => void) | null;
  onmessage: ((e: { data: unknown }) => void) | null;
  onclose: ((e: { code?: number; reason?: string }) => void) | null;
  onerror: ((e?: unknown) => void) | null;
  send(data: string): void;
  close(): void;
}

const tickets = new Map<string, { grant: LiveGrant | TalkGrant; until: number }>();
/** Screen hands work only while their live conversation is open. */
const openHands = new Set<string>();
export const liveHandsOpen = (key: string): boolean => openHands.has(key);

export function issueTicket(grant: LiveGrant | TalkGrant, now = Date.now()): string {
  for (const [k, v] of tickets) if (v.until < now) tickets.delete(k);
  const ticket = randomBytes(24).toString('hex');
  tickets.set(ticket, { grant, until: now + 60_000 });
  return ticket;
}

function takeTicket(ticket: string): LiveGrant | TalkGrant | null {
  const t = tickets.get(ticket);
  tickets.delete(ticket);
  return t !== undefined && t.until >= Date.now() ? t.grant : null;
}

export function frame(opcode: number, payload: Buffer): Buffer {
  const n = payload.length;
  const head = n < 126 ? Buffer.from([0x80 | opcode, n]) : n < 65536 ? Buffer.alloc(4) : Buffer.alloc(10);
  if (n >= 126) {
    head[0] = 0x80 | opcode;
    if (n < 65536) {
      head[1] = 126;
      head.writeUInt16BE(n, 2);
    } else {
      head[1] = 127;
      head.writeBigUInt64BE(BigInt(n), 2);
    }
  }
  return Buffer.concat([head, payload]);
}

/** Client frames (always masked) to whole messages. Throws on anything a browser would not send. */
export function frameReader(onMessage: (opcode: number, data: Buffer) => void): (chunk: Buffer) => void {
  let buf = Buffer.alloc(0);
  let parts: Buffer[] = [];
  let kind = 0;
  let size = 0;
  return (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
      if (buf.length < 2) return;
      const fin = (buf[0]! & 0x80) !== 0;
      const opcode = buf[0]! & 0x0f;
      if ((buf[1]! & 0x80) === 0) throw new Error('unmasked frame');
      let n = buf[1]! & 0x7f;
      let at = 2;
      if (n === 126) {
        if (buf.length < 4) return;
        n = buf.readUInt16BE(2);
        at = 4;
      } else if (n === 127) {
        if (buf.length < 10) return;
        n = Number(buf.readBigUInt64BE(2));
        at = 10;
      }
      if (n > MAX_FRAME) throw new Error('frame too large');
      if (buf.length < at + 4 + n) return;
      const mask = buf.subarray(at, at + 4);
      const data = Buffer.from(buf.subarray(at + 4, at + 4 + n));
      for (let i = 0; i < data.length; i++) data[i] = data[i]! ^ mask[i % 4]!;
      buf = buf.subarray(at + 4 + n);
      if (opcode >= 8) {
        onMessage(opcode, data);
        continue;
      }
      if (opcode !== 0) {
        kind = opcode;
        parts = [];
        size = 0;
      }
      size += data.length;
      if (size > MAX_FRAME) throw new Error('message too large');
      parts.push(data);
      if (fin) onMessage(kind, Buffer.concat(parts));
    }
  };
}

const b64Bytes = (s: unknown): number => (typeof s === 'string' ? Math.floor((s.length * 3) / 4) : 0);

/** What a message costs as it flows, before Google reports it (published per-minute rates). */
export function estimateUsd(msg: Record<string, any>): number {
  let usd = 0;
  const input = msg['realtimeInput'];
  if (input?.audio) usd += (b64Bytes(input.audio.data) / 32_000 / 60) * 0.005; // 16 kHz PCM
  if (input?.video) usd += 0.00026; // one picture, 258 tokens
  if (typeof input?.text === 'string') usd += (input.text.length / 3) * 0.75e-6;
  if (msg['clientContent']) usd += (JSON.stringify(msg['clientContent']).length / 3) * 0.75e-6;
  for (const p of msg['serverContent']?.modelTurn?.parts ?? []) {
    if (p.inlineData?.data) usd += (b64Bytes(p.inlineData.data) / 48_000 / 60) * 0.018; // 24 kHz PCM
  }
  return usd;
}

/**
 * Wire one browser (`send`/`end`) to Google and meter it. Returns what to feed
 * with the browser's messages, and its stop.
 */
export function meter(
  grant: LiveGrant,
  up: Upstream,
  client: RelayClient,
  budget: GoogleBudget = googleBudget(),
): { fromClient(text: string): void; stop(): void } {
  let open = false;
  let done = false;
  let waiting: string[] = [];
  /** Charged by estimate since Google's last usage report. */
  let estimated = 0;
  /** Not yet written to the ledger. */
  let pending = 0;

  const finish = (code: number, reason: string): void => {
    if (done) return;
    done = true;
    try {
      if (pending !== 0) budget.add(pending);
    } catch (e) {
      console.error(`live relay: the last cost was not written -- ${(e as Error).message}`);
    }
    client.end(code, reason);
    up.close();
  };

  /** False when the money ran out (or cannot be counted): the session is over. */
  const charge = (usd: number, flush: boolean): boolean => {
    try {
      pending += usd;
      const s = budget.state();
      const out = s.spentUsd + pending >= s.limitUsd;
      if (flush || out || pending >= 0.002) {
        const after = budget.add(pending);
        pending = 0;
        if (after.warn) client.send(JSON.stringify({ senkaWarn: `80% of the daily $${after.limitUsd} limit for Google is used.` }));
      }
      // A close reason holds at most 123 bytes.
      if (out) finish(4000, `The daily $${s.limitUsd} limit for Google is used up. It works again from midnight.`);
      return !out;
    } catch (e) {
      console.error(`live relay: ${(e as Error).message}`);
      finish(4001, 'The spend counter does not work, the talk was cut off.');
      return false;
    }
  };

  up.binaryType = 'arraybuffer';
  up.onopen = () => {
    open = true;
    up.send(JSON.stringify({ setup: grant.setup }));
    for (const m of waiting) up.send(m);
    waiting = [];
  };
  up.onmessage = (e) => {
    if (done) return;
    const text = typeof e.data === 'string' ? e.data : Buffer.from(e.data as ArrayBuffer).toString('utf8');
    let msg: Record<string, any>;
    try {
      msg = JSON.parse(text) as Record<string, any>;
    } catch {
      return finish(4002, 'Google sent an unreadable message.');
    }
    const flowing = estimateUsd(msg);
    estimated += flowing;
    let due = flowing;
    const real = msg['usageMetadata'] ? costFromUsage(grant.model, msg['usageMetadata']) : null;
    if (real !== null) {
      // The report covers what was already estimated: only the difference is added.
      due += Math.max(0, real - estimated);
      estimated = 0;
    }
    if (charge(due, real !== null)) client.send(text);
  };
  up.onclose = (e) => finish(1000, String(e.reason ?? '').slice(0, 100) || 'Google je zatvorio razgovor.');
  up.onerror = () => finish(1011, 'veza sa Google-om je pukla');

  return {
    fromClient(text) {
      if (done) return;
      let msg: Record<string, any>;
      try {
        msg = JSON.parse(text) as Record<string, any>;
      } catch {
        return finish(1003, 'bad message');
      }
      if (msg['setup']) return; // the daemon sends its own
      if (!['realtimeInput', 'clientContent', 'toolResponse'].some((k) => k in msg)) return;
      const usd = estimateUsd(msg);
      estimated += usd;
      if (!charge(usd, false)) return;
      if (open) up.send(text);
      else waiting.push(text);
    },
    stop() {
      finish(1000, 'closed');
    },
  };
}

/** The server's 'upgrade' listener. Anything but the live socket with a good ticket is dropped. */
export function handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, connect: (url: string) => Upstream = (u) => new WebSocket(u) as unknown as Upstream): void {
  socket.on('error', () => socket.destroy());
  const url = new URL(req.url ?? '/', 'http://x');
  const key = req.headers['sec-websocket-key'];
  const origin = req.headers.origin;
  const sameOrigin = typeof origin === 'string' && URL.canParse(origin) && new URL(origin).host === req.headers.host;
  const grant = url.pathname === LIVE_SOCKET_PATH && typeof key === 'string' && sameOrigin ? takeTicket(url.searchParams.get('access_token') ?? '') : null;
  if (grant === null) {
    socket.end('HTTP/1.1 403 Forbidden\r\nconnection: close\r\n\r\n');
    return;
  }
  const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\nsec-websocket-accept: ${accept}\r\n\r\n`);

  const client: RelayClient = {
    send: (text) => {
      if (!socket.writableEnded) socket.write(frame(1, Buffer.from(text)));
    },
    end: (code, reason) => {
      if (socket.writableEnded) return;
      const body = Buffer.concat([Buffer.alloc(2), Buffer.from(reason).subarray(0, 123)]);
      body.writeUInt16BE(code, 0);
      socket.end(frame(8, body));
    },
  };
  const session = 'talk' in grant ? grant.talk.attach(client) : meter(grant, connect(grant.upstreamUrl), client);
  if (grant.hands !== undefined) openHands.add(grant.hands);
  const read = frameReader((opcode, data) => {
    if (opcode === 8) session.stop();
    else if (opcode === 9) socket.write(frame(10, data));
    else if (opcode === 1 || opcode === 2) session.fromClient(data.toString('utf8'));
  });
  const feed = (chunk: Buffer): void => {
    try {
      read(chunk);
    } catch (e) {
      console.error(`live relay: bad frame from the panel -- ${(e as Error).message}`);
      session.stop();
      socket.destroy();
    }
  };
  socket.on('data', feed);
  socket.on('close', () => {
    if (grant.hands !== undefined) openHands.delete(grant.hands);
    session.stop();
  });
  if (head.length > 0) feed(head);
}

export { spentMessage };
