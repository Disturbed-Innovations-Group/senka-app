/**
 * The computer's half of "Senka on the phone" (phone-relay.ts is the team server's).
 *
 * This computer opens ONE connection to the team server, only while Phone is on, and answers
 * the requests that come over it. Nothing listens here. Every one of those requests passes
 * `serve` below before any route sees it, static files, pages, saved files and the voice
 * socket included: the phone must be approved HERE. The server's word is not enough, so a
 * mistake on the server, or an email that is read, does not open this Senka. (The phone's key
 * passes through the server, which ends the TLS: whoever took the server over could use it.)
 *
 * Why not auth.ts alone: a Senka with no token and no people takes every caller as its owner
 * (right on loopback, where it then listens). A phone request therefore never meets that
 * rule -- it carries its own AuthConfig (`phoneOf`), holding the one approved phone.
 *
 * Approving: the person presses a button on this computer and gets a code, shown as a QR code
 * and as text (a phone's home-screen app cannot scan). It works once, for five minutes, and
 * five wrong tries end it. Only the hash of a phone's key is kept (state/phones.json).
 */

import { randomInt, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer as createHttp2Server, type Http2ServerResponse } from 'node:http2';
import { request as httpsRequest } from 'node:https';
import { hostname } from 'node:os';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';

import { hashToken, newToken, type AuthConfig } from './auth.ts';
import { writeJsonAtomic } from './cloud.ts';
import { asHttp1Request } from './http2-compat.ts';
import type { HubTarget } from './hub-protocol.ts';
import { PHONE_LINK_PATH, PHONE_PROTOCOL } from './phone-relay.ts';

const CODE_MS = 5 * 60_000;
const CODE_TRIES = 5;
/** No 0/O, 1/I/L: the code is also typed by hand. */
const LETTERS = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
/** The server asks every 20 s; this long without a question and the connection is dead, whatever TCP says. */
const SILENT_MS = 70_000;
const SEEN_SAVE_MS = 10 * 60_000;
/** Doors with keys of their own, for programs. A phone has no use for them. */
const NOT_FOR_PHONES = /^\/(?:box-door(?:\/|$)|mcp$)/;

interface Phone {
  readonly id: string;
  readonly name: string;
  /** sha256 of the phone's key. */
  readonly hash: string;
  /** The Cloud user it was approved for: another sign-in on this computer does not inherit it. */
  readonly user: string;
  readonly at: string;
  lastSeen?: string;
  /** Where its notifications go (push.ts): a phone that is removed must also stop ringing. */
  push?: string;
}

interface PhonesFile {
  on: boolean;
  /** This computer's name to the team server, made once. */
  readonly computer: string;
  phones: Phone[];
}

/** What a request that came through the phone relay may be judged by. */
export interface PhoneMark {
  readonly id: string;
  readonly auth: AuthConfig;
}

const marks = new WeakMap<object, PhoneMark>();
/** Set only by `serve`: undefined for every request that reached this daemon any other way. */
export const phoneOf = (req: IncomingMessage): PhoneMark | undefined => marks.get(req);

export interface PhoneDoorDeps {
  readonly stateRoot: string;
  /** The team server as THIS person (Cloud.hubTarget), or null: signed out, or on no team. */
  readonly target: () => HubTarget | null;
  /** The signed-in Cloud user, or null. */
  readonly user: () => string | null;
  readonly handle: (req: IncomingMessage, res: ServerResponse) => void;
  readonly upgrade: (req: IncomingMessage, socket: Duplex, head: Buffer) => void;
  readonly log?: (line: string) => void;
  readonly now?: () => number;
  readonly retryMs?: number;
}

export class PhoneDoor {
  private readonly d: PhoneDoorDeps;
  private readonly now: () => number;
  private file: PhonesFile = { on: false, computer: randomUUID(), phones: [] };
  private code: { hash: string; until: number; tries: number } | null = null;
  private stopped = true;
  private wake: (() => void) | null = null;
  private hangUp: (() => void) | null = null;
  private origin: string | null = null;
  private why: string | null = null;
  private seenSavedAt = 0;

  constructor(d: PhoneDoorDeps) {
    this.d = d;
    this.now = d.now ?? Date.now;
  }

  private get path(): string {
    return join(this.d.stateRoot, 'phones.json');
  }

  /** Throws on a file that is there and unreadable: written over, it would forget which phones are approved. */
  async load(): Promise<void> {
    const raw = await readFile(this.path, 'utf8').catch((e: NodeJS.ErrnoException) => {
      if (e.code === 'ENOENT') return null;
      throw e;
    });
    if (raw === null) return;
    const v = JSON.parse(raw) as Partial<PhonesFile>;
    if (typeof v.computer !== 'string' || !Array.isArray(v.phones)) throw new Error(`${this.path} is not a list of phones`);
    this.file = { on: v.on === true, computer: v.computer, phones: v.phones };
  }

  private save(): Promise<void> {
    return writeJsonAtomic(this.path, this.file);
  }

  status(): Record<string, unknown> {
    const user = this.d.user();
    return {
      on: this.file.on,
      signedIn: user !== null,
      connected: this.origin !== null,
      origin: this.origin,
      why: this.why,
      computer: hostname(),
      phones: this.file.phones.filter((p) => p.user === user).map(({ id, name, at, lastSeen }) => ({ id, name, at, lastSeen: lastSeen ?? null })),
    };
  }

  async setOn(on: boolean): Promise<void> {
    this.file.on = on;
    await this.save();
    if (!on) this.code = null;
    this.poke();
  }

  /** The phone that was removed, or null when there is none by that id. */
  async remove(id: string): Promise<Phone | null> {
    const gone = this.file.phones.find((p) => p.id === id);
    if (gone === undefined) return null;
    this.file.phones = this.file.phones.filter((p) => p !== gone);
    await this.save();
    // Its open streams were let in by the approval that just ended.
    this.poke();
    return gone;
  }

  /** This phone turned its notifications on. */
  async rings(id: string, endpoint: string): Promise<void> {
    const phone = this.file.phones.find((p) => p.id === id);
    if (phone === undefined || phone.push === endpoint) return;
    phone.push = endpoint;
    await this.save();
  }

  /** A new code for one phone; the one before it stops working. */
  newCode(): { readonly code: string; readonly url: string; readonly expiresAt: string } | null {
    if (this.origin === null) return null;
    const code = Array.from({ length: 8 }, () => LETTERS[randomInt(LETTERS.length)]).join('');
    const until = this.now() + CODE_MS;
    this.code = { hash: hashToken(code), until, tries: 0 };
    return { code: `${code.slice(0, 4)}-${code.slice(4)}`, url: `${this.origin}/phone#${this.file.computer}.${code}`, expiresAt: new Date(until).toISOString() };
  }

  private async approve(body: { code?: unknown; name?: unknown }): Promise<{ readonly status: number; readonly body: Record<string, unknown> }> {
    const user = this.d.user();
    const c = this.code;
    if (user === null || c === null || c.until < this.now()) return { status: 403, body: { error: 'that code has expired; make a new one on your computer' } };
    const typed = typeof body.code === 'string' ? body.code.toUpperCase().replace(/[^0-9A-Z]/g, '') : '';
    if (hashToken(typed) !== c.hash) {
      if (++c.tries >= CODE_TRIES) this.code = null;
      return { status: 403, body: { error: this.code === null ? 'too many wrong codes; make a new one on your computer' : 'that code is not right' } };
    }
    this.code = null;
    const token = newToken();
    const name = typeof body.name === 'string' && body.name.trim() !== '' ? body.name.trim().slice(0, 40) : 'Phone';
    this.file.phones.push({ id: randomUUID(), name, hash: hashToken(token), user, at: new Date(this.now()).toISOString() });
    await this.save();
    this.log(`phone: ${name} approved`);
    return { status: 200, body: { token } };
  }

  // ---------------------------------------------------------------- the connection

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    void this.run();
  }

  stop(): void {
    this.stopped = true;
    this.poke();
  }

  /** On/off, a removed phone or another sign-in: the connection is opened again, or stays closed. */
  poke(): void {
    this.hangUp?.();
    this.wake?.();
  }

  private log(line: string): void {
    (this.d.log ?? ((l: string) => console.log(l)))(line);
  }

  private async run(): Promise<void> {
    const first = this.d.retryMs ?? 1_000;
    let wait = first;
    let said = '';
    let refused: string | undefined;
    while (!this.stopped) {
      const target = this.d.target();
      const user = this.d.user();
      if (!this.file.on || target === null || user === null) {
        this.why = !this.file.on ? null : user === null ? 'Sign in first (Settings → Team).' : 'The team server is not known yet.';
        // An address that is still being read answers in a moment; off waits for poke().
        await this.sleep(this.file.on ? 5_000 : 2 ** 31 - 1);
        continue;
      }
      let ran = false;
      try {
        const token = target.fresh === undefined ? target.token : await target.fresh(refused);
        refused = undefined;
        if (token === null) throw new Error('Your sign-in has expired. Sign in again (Settings → Team).');
        const end = await this.connect(target.url, token, user);
        ran = end.ran;
        this.why = end.why;
        if (end.status === 401) refused = token;
      } catch (e) {
        this.why = (e as Error).message;
      }
      this.origin = null;
      if (this.why !== null && this.why !== said) this.log(`phone: ${this.why}`);
      said = this.why ?? '';
      wait = ran ? first : Math.min(wait * 2, 60_000);
      // Spread out, so a server that restarted is not met by the whole team at once.
      if (!this.stopped && this.file.on) await this.sleep(wait * (0.5 + Math.random() / 2));
    }
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const t = setTimeout(() => this.wake?.(), ms);
      t.unref();
      this.wake = () => {
        this.wake = null;
        clearTimeout(t);
        resolve();
      };
    });
  }

  /** One connection, from opening to its end. */
  private connect(base: string, token: string, user: string): Promise<{ readonly ran: boolean; readonly why: string | null; readonly status?: number }> {
    return new Promise((resolve) => {
      const url = new URL(`${base}${PHONE_LINK_PATH}`);
      const req = (url.protocol === 'https:' ? httpsRequest : httpRequest)(url, {
        headers: { connection: 'Upgrade', upgrade: PHONE_PROTOCOL, authorization: `Bearer ${token}`, 'x-senka-computer': this.file.computer, 'x-senka-computer-name': encodeURIComponent(hostname()) },
      });
      const over = (r: { ran: boolean; why: string | null; status?: number }): void => {
        this.hangUp = null;
        resolve(r);
      };
      this.hangUp = () => req.destroy(new Error('closed here'));
      req.setTimeout(20_000, () => req.destroy(new Error('The team server did not answer.')));
      req.on('error', (e) => over({ ran: false, why: e.message === 'closed here' ? null : `The team server could not be reached: ${e.message}` }));
      req.on('response', (res) => {
        res.resume();
        const status = res.statusCode ?? 0;
        over({
          ran: false,
          status,
          why: status === 404 ? 'The team server has no phone address yet.' : status === 403 ? 'This account is not on the team.' : status === 401 ? 'The team server did not accept this sign-in.' : `The team server refused the connection (${status}).`,
        });
      });
      req.on('upgrade', (res, socket, head) => {
        req.setTimeout(0);
        socket.setTimeout(0);
        const origin = res.headers['x-senka-phone'];
        let heardAt = this.now();
        const server = createHttp2Server({ maxSessionMemory: 128 }, (q, s) => {
          if (q.headers['x-senka-ask'] === 'token') heardAt = this.now();
          void this.serve(asHttp1Request(q), s, user).catch((e: unknown) => {
            this.log(`phone: a request failed: ${(e as Error).name}`);
            if (!s.headersSent) s.writeHead(500, { 'content-type': 'application/json' });
            s.end(JSON.stringify({ error: 'the request failed on your computer' }));
          });
        });
        server.on('sessionError', () => socket.destroy());
        const watch = setInterval(() => {
          if (this.now() - heardAt > SILENT_MS) socket.destroy();
        }, 10_000);
        watch.unref();
        socket.on('error', () => socket.destroy());
        socket.on('close', () => {
          clearInterval(watch);
          server.close();
          over({ ran: true, why: this.file.on && !this.stopped ? 'The connection to the team server was lost; connecting again.' : null });
        });
        this.hangUp = () => socket.destroy();
        this.origin = typeof origin === 'string' && /^https?:\/\/[^\s/]+$/.test(origin) ? origin : null;
        this.why = this.origin === null ? 'The team server did not say its phone address.' : null;
        if (head.length > 0) socket.unshift(head);
        // Node's HTTP/2 server takes a TLS socket only when TLS itself agreed on h2; here the upgrade above did.
        if ('alpnProtocol' in socket) Object.assign(socket, { alpnProtocol: 'h2' });
        server.emit('connection', socket);
      });
      req.end();
    });
  }

  // ---------------------------------------------------------------- every request from the server

  private async serve(req: IncomingMessage, res: Http2ServerResponse, linkUser: string): Promise<void> {
    // `need` tells the server which of its pages the person should see instead of this JSON.
    const say = (status: number, body: unknown, need?: 'approve' | 'offline'): void => {
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...(need === undefined ? {} : { 'x-senka-need': need }) });
      res.end(JSON.stringify(body));
    };
    const h = req.headers;
    const ask = h['x-senka-ask'];
    const device = typeof h['x-senka-device'] === 'string' ? h['x-senka-device'] : '';
    const pageHash = typeof h['x-senka-page'] === 'string' ? h['x-senka-page'] : '';
    for (const k of Object.keys(h)) if (k.startsWith('x-senka-') || k === 'authorization' || k === 'cookie') delete h[k];

    // The sign-in this connection was opened with is no longer the one here: it serves nobody.
    if (this.d.user() !== linkUser || !this.file.on) return say(503, { error: 'signed out on this computer' }, 'offline');
    if (ask === 'token') {
      const t = this.d.target();
      const token = t === null ? null : t.fresh === undefined ? t.token : await t.fresh();
      res.writeHead(token === null ? 401 : 200, { 'content-type': 'text/plain', 'cache-control': 'no-store' });
      res.end(token ?? '');
      return;
    }
    if (ask === 'approve') {
      let text = '';
      for await (const c of req) if ((text += String(c)).length > 8_192) return say(413, { error: 'too long' });
      const r = await this.approve(JSON.parse(text) as Record<string, unknown>);
      return say(r.status, r.body);
    }

    const hash = device !== '' ? hashToken(device) : pageHash;
    const phone = hash === '' ? undefined : this.file.phones.find((p) => p.hash === hash && p.user === linkUser);
    if (phone === undefined) return say(401, { error: 'this phone is not approved on this computer' }, 'approve');
    const path = new URL(req.url ?? '/', 'http://phone').pathname;
    if (NOT_FOR_PHONES.test(path) || (device === '' && !/^\/(?:p|dl)\//.test(path))) return say(404, { error: 'not found' });

    phone.lastSeen = new Date(this.now()).toISOString();
    if (this.now() - this.seenSavedAt > SEEN_SAVE_MS) {
      this.seenSavedAt = this.now();
      void this.save().catch((e: unknown) => this.log(`phone: last seen was not saved: ${(e as Error).message}`));
    }
    // The approved phone is its owner, and only through its own key. A published page's own
    // request (pageHash) has no key: there the page's share token or the file's signature decides.
    if (device !== '') h['authorization'] = `Bearer ${device}`;
    marks.set(req, { id: phone.id, auth: { people: [{ name: 'owner', hash: phone.hash, owner: true }], trustLocal: false } });
    if (ask === 'upgrade') {
      const s = res.stream;
      s.respond({ ':status': 200 });
      this.d.upgrade(req, s, Buffer.alloc(0));
      return;
    }
    this.d.handle(req, res as unknown as ServerResponse);
  }
}
