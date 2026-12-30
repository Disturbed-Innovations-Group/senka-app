/**
 * The team server's half of "Senka on the phone" (owner, 2026-12-29): one address
 * for the whole team, where each person reaches only the Senka on their OWN computer.
 *
 *   phone --https--> this server --(a connection the computer opened)--> that computer
 *
 * Three locks, in this order:
 *  1. Sign-in: without an app account that is on the team, only the sign-in page answers.
 *  2. The same account: a phone is joined to computers signed in as the same user, never
 *     to another's. There is no parameter that names a user, so there is nothing to guess.
 *  3. The approved phone: checked ON THE COMPUTER (phone-door.ts). This server passes the
 *     phone's key along and cannot decide that it is good.
 *
 * The computer's connection carries HTTP/2 with the roles turned around: the computer opened
 * it, this server sends the requests. So streams, back-pressure and cancelling are node's own,
 * and nothing listens on the computer.
 *
 * Kept here: nothing. No session, no file, no content or token in a log line -- only that a
 * computer joined or left. The phone's sign-in is a signed cookie on the phone. Membership is
 * asked again every CHECK_MS with the computer's own Cloud token (same person), so someone
 * taken off the team is out within a minute although their cookie still has days to run.
 */

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { connect, constants, type ClientHttp2Session, type ClientHttp2Stream } from 'node:http2';
import type { Duplex } from 'node:stream';

import type { HubAuth } from './hub-auth.ts';
import { phonePage } from './phone-page.ts';

export const PHONE_LINK_PATH = '/hub/phone/link';
export const PHONE_PROTOCOL = 'senka-phone';
/** How often a joined computer's membership is asked again. With the 20 s policy cache: at most ~45 s. */
export const CHECK_MS = 20_000;
/** A membership older than this serves nobody, whatever the reason it could not be read. */
export const MEMBER_MAX_MS = 60_000;
const SIGNED_IN_S = 30 * 24 * 3600;
const DEVICE_S = 400 * 24 * 3600;
const PAGE_MS = 12 * 3600_000;
const MAX_COMPUTERS = 5;
const MAX_FORM = 8 * 1024;
const MAX_PAGE = 16 * 1024 * 1024;

const IN = '__Host-senka-in';
const PC = '__Host-senka-pc';
const DEVICE = '__Host-senka-d-';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Never passed on: per-connection headers, and what only this server may say to a computer. */
const DROP = /^(?:connection|keep-alive|proxy-.*|transfer-encoding|te|upgrade|http2-settings|host|cookie|authorization|x-senka-.*|x-forwarded-.*|x-real-ip|forwarded)$/i;

export interface PhoneSignIn {
  /** Email the person their code. */
  send(email: string): Promise<void>;
  /** Check it; the sign-in it opens is used once here and closed. */
  verify(email: string, code: string): Promise<{ readonly userId: string; readonly token: string; readonly close: () => Promise<void> }>;
}

export interface PhoneRelayOptions {
  /** The address phones open, e.g. https://senka.example.com */
  readonly origin: string;
  /** Signs the phone's cookies. */
  readonly key: string;
  readonly auth: Pick<HubAuth, 'identify' | 'policy'>;
  readonly signIn: PhoneSignIn;
  /** The name of the app whose accounts sign in, as the page says it. */
  readonly app: string;
  readonly log?: (line: string) => void;
  readonly now?: () => number;
  readonly checkMs?: number;
  readonly memberMaxMs?: number;
}

interface Link {
  readonly user: string;
  readonly computer: string;
  readonly name: string;
  readonly h2: ClientHttp2Session;
  okAt: number;
  timer?: NodeJS.Timeout;
}

type Need = 'sign-in' | 'offline' | 'computer' | 'approve';
const NEED: Record<Need, { readonly status: number; readonly error: string }> = {
  'sign-in': { status: 401, error: 'sign in to open your Senka' },
  computer: { status: 409, error: 'choose which computer to open' },
  approve: { status: 401, error: 'this phone is not approved on that computer yet' },
  offline: { status: 503, error: 'your computer is off, or Phone is turned off in its Settings' },
};

export class PhoneRelay {
  private readonly o: PhoneRelayOptions;
  private readonly host: string;
  private readonly now: () => number;
  private readonly links = new Map<string, Map<string, Link>>();
  private readonly tries = new Map<string, number[]>();

  constructor(o: PhoneRelayOptions) {
    this.o = o;
    this.host = new URL(o.origin).host;
    this.now = o.now ?? Date.now;
  }

  private log(line: string): void {
    (this.o.log ?? ((l: string) => console.log(l)))(line);
  }

  /** Is this request for the phones' address? Everything on that address is this module's, nothing else is. */
  owns(req: IncomingMessage): boolean {
    return req.headers.host?.toLowerCase() === this.host;
  }

  close(): void {
    for (const mine of this.links.values()) for (const l of mine.values()) this.drop(l);
  }

  // ---------------------------------------------------------------- the computer's connection

  /** `Upgrade: senka-phone` from a computer, with its person's Cloud token. */
  async join(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    socket.on('error', () => socket.destroy());
    const refuse = (status: number, error: string): void => {
      const body = JSON.stringify({ error });
      socket.end(`HTTP/1.1 ${status} Refused\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`);
    };
    if (req.headers.upgrade?.toLowerCase() !== PHONE_PROTOCOL) return refuse(400, 'this address is for a computer joining the phone relay');
    const token = /^Bearer (.+)$/i.exec(req.headers.authorization ?? '')?.[1]?.trim() ?? '';
    const computer = String(req.headers['x-senka-computer'] ?? '');
    if (token === '' || !UUID.test(computer)) return refuse(401, 'a Senka Cloud sign-in and a computer id are needed');
    const id = await this.o.auth.identify(token);
    if (!id.ok) return refuse(id.status, id.error);
    const policy = await this.o.auth.policy(id.userId, token);
    if (!policy.ok) return refuse(policy.status, policy.error);
    if (socket.destroyed) return;

    const mine = this.links.get(id.userId) ?? new Map<string, Link>();
    if (!mine.has(computer) && mine.size >= MAX_COMPUTERS) return refuse(429, `at most ${MAX_COMPUTERS} computers per person`);
    let name = 'Computer';
    try {
      name = decodeURIComponent(String(req.headers['x-senka-computer-name'] ?? '')).replace(/[^\p{L}\p{N} ._-]/gu, '').slice(0, 60) || name;
    } catch {
      // A malformed name costs the name, not the connection.
    }

    socket.write(`HTTP/1.1 101 Switching Protocols\r\nupgrade: ${PHONE_PROTOCOL}\r\nconnection: Upgrade\r\nx-senka-phone: ${this.o.origin}\r\n\r\n`);
    if (head.length > 0) socket.unshift(head);
    const h2 = connect('http://computer.invalid', { createConnection: () => socket as never, maxSessionMemory: 128 });
    const link: Link = { user: id.userId, computer, name, h2, okAt: this.now() };
    h2.on('error', () => this.drop(link));
    h2.on('close', () => this.drop(link));
    // An HTTP server's socket stays half open when the other side closes, and h2 does not say so: phones would hang on it.
    socket.on('end', () => this.drop(link));
    // The same computer again (its network changed): the new connection is the true one.
    const before = mine.get(computer);
    mine.set(computer, link);
    this.links.set(id.userId, mine);
    if (before !== undefined) this.drop(before);
    link.timer = setInterval(() => void this.check(link), this.o.checkMs ?? CHECK_MS);
    link.timer.unref();
    this.log('phone relay: a computer joined');
  }

  private drop(link: Link): void {
    clearInterval(link.timer);
    const mine = this.links.get(link.user);
    if (mine?.get(link.computer) === link) {
      mine.delete(link.computer);
      if (mine.size === 0) this.links.delete(link.user);
      this.log('phone relay: a computer left');
    }
    if (!link.h2.destroyed) link.h2.destroy();
  }

  /** Still that person, still on the team? Asked with a token the computer hands over fresh; silence is also a no. */
  private async check(link: Link): Promise<void> {
    const token = await this.ask(link, { 'x-senka-ask': 'token' }).then((r) => (r.status === 200 ? r.body : ''), () => '');
    if (token === '') return this.drop(link);
    const id = await this.o.auth.identify(token);
    if (!id.ok) {
      if (id.status !== 503) this.drop(link);
      return;
    }
    if (id.userId !== link.user) return this.drop(link);
    const p = await this.o.auth.policy(link.user, token);
    if (p.ok) link.okAt = this.now();
    // A cloud that cannot be reached is not a "no": the link stays, and serves nobody once okAt is too old.
    else if (p.status !== 503) this.drop(link);
  }

  /** One small question from this server to the computer itself. */
  private ask(link: Link, headers: Record<string, string>, body?: unknown): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
      const s = link.h2.request({ ':method': 'POST', ':path': '/', ':authority': this.host, ...headers });
      const timer = setTimeout(() => s.close(constants.NGHTTP2_CANCEL), 10_000);
      let status = 0;
      let text = '';
      s.setEncoding('utf8');
      s.on('response', (h) => (status = Number(h[':status'] ?? 0)));
      s.on('data', (c: string) => {
        text += c;
        if (text.length > 64 * 1024) s.close(constants.NGHTTP2_CANCEL);
      });
      s.on('error', reject);
      s.on('close', () => {
        clearTimeout(timer);
        if (status !== 0 && s.readableEnded) resolve({ status, body: text });
        else reject(new Error('the computer did not answer'));
      });
      s.end(body === undefined ? '' : JSON.stringify(body));
    });
  }

  // ---------------------------------------------------------------- the phone

  private seal(kind: 'in' | 'page', v: Record<string, unknown>): string {
    const body = Buffer.from(JSON.stringify({ ...v, k: kind })).toString('base64url');
    return `${body}.${createHmac('sha256', this.o.key).update(body).digest('base64url')}`;
  }

  /** What `seal` made, unless it was changed, is of another kind or has ended. */
  private open(kind: 'in' | 'page', raw: string | undefined): Record<string, unknown> | null {
    const [body = '', sig = '', more] = (raw ?? '').split('.');
    const want = createHmac('sha256', this.o.key).update(body).digest();
    const got = Buffer.from(sig, 'base64url');
    if (body === '' || more !== undefined || got.length !== want.length || !timingSafeEqual(got, want)) return null;
    const v = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as Record<string, unknown>;
    return v['k'] === kind && typeof v['x'] === 'number' && v['x'] > this.now() ? v : null;
  }

  private userOf(cookies: ReadonlyMap<string, string>): string | null {
    const u = this.open('in', cookies.get(IN))?.['u'];
    return typeof u === 'string' ? u : null;
  }

  /** The computers of this person that may be served right now. */
  private online(user: string): Link[] {
    return [...(this.links.get(user)?.values() ?? [])].filter((l) => this.now() - l.okAt <= (this.o.memberMaxMs ?? MEMBER_MAX_MS));
  }

  /** Where this phone's request goes, or what the person has to do first. */
  private route(cookies: ReadonlyMap<string, string>): { readonly link: Link; readonly device: string } | Need {
    const user = this.userOf(cookies);
    if (user === null) return 'sign-in';
    const mine = this.online(user);
    if (mine.length === 0) return 'offline';
    const chosen = cookies.get(PC);
    const link = chosen !== undefined ? mine.find((l) => l.computer === chosen) : mine.length === 1 ? mine[0] : undefined;
    if (link === undefined) return chosen !== undefined ? 'offline' : 'computer';
    const device = cookies.get(deviceCookie(user, link.computer));
    return device === undefined ? 'approve' : { link, device };
  }

  async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', this.o.origin);
    const path = url.pathname;
    const reads = req.method === 'GET' || req.method === 'HEAD';

    // A published page runs in a sandbox that carries no cookie. Its own addresses hold a pass
    // instead, made when the signed-in phone opened it: good for /p/ and /dl/, where the page's
    // share token or the file's signature is still asked for.
    const passed = /^\/phone\/x\/([\w.-]+)(\/(?:p|dl)\/.*)$/.exec(path);
    if (passed !== null) {
      const v = this.open('page', passed[1]);
      const link = v === null ? undefined : this.online(String(v['u'])).find((l) => l.computer === v['c']);
      if (v === null || link === undefined) return answer(res, v === null ? 401 : 503, NEED[v === null ? 'sign-in' : 'offline']);
      return this.forward(req, res, link, `${passed[2]}${url.search}`, { 'x-senka-page': String(v['d']) }, passed[1]);
    }

    // The cookie is what lets a request in, so a request that changes something must come from this address.
    if (!reads && req.headers.origin !== this.o.origin) return answer(res, 403, { error: 'this request did not come from this address' });
    const cookies = cookiesOf(req);
    if (path === '/phone' || path.startsWith('/phone/')) return this.own(req, res, path, cookies);

    const to = this.route(cookies);
    if (typeof to === 'string') return this.missing(req, res, to);
    const pass = path.startsWith('/p/')
      ? this.seal('page', { u: to.link.user, c: to.link.computer, d: sha256(to.device), x: this.now() + PAGE_MS })
      : undefined;
    return this.forward(req, res, to.link, `${path}${url.search}`, { 'x-senka-device': to.device }, pass);
  }

  /** The sign-in page and its few questions: the only things that answer without all three locks. */
  private async own(req: IncomingMessage, res: ServerResponse, path: string, cookies: ReadonlyMap<string, string>): Promise<void> {
    if (path === '/phone' && req.method === 'GET') return this.page(res, 200);
    const user = this.userOf(cookies);
    if (path === '/phone/state' && req.method === 'GET') {
      const mine = user === null ? [] : this.online(user);
      return answer(res, 200, {
        signedIn: user !== null,
        chosen: cookies.get(PC) ?? null,
        computers: mine.map((l) => ({ id: l.computer, name: l.name, approved: cookies.has(deviceCookie(user ?? '', l.computer)) })),
      });
    }
    if (req.method !== 'POST') return answer(res, 404, { error: 'not found' });
    const b = await formOf(req);
    if (b === null) return answer(res, 400, { error: 'a small JSON object is expected' });
    const from = String(req.headers['x-forwarded-for'] ?? '').split(',').at(-1)?.trim() ?? '';

    if (path === '/phone/code' || path === '/phone/sign-in') {
      const email = typeof b['email'] === 'string' ? b['email'].trim().toLowerCase() : '';
      if (!/^[^\s@]+@[^\s@]+$/.test(email) || email.length > 254) return answer(res, 400, { error: 'type your email' });
      const sending = path === '/phone/code';
      if (this.tooMany(`${path} ${email}`, sending ? 5 : 10) || this.tooMany(`${path} from ${from}`, 40)) return answer(res, 429, { error: 'too many tries; wait 15 minutes' });
      if (sending) {
        try {
          await this.o.signIn.send(email);
        } catch (e) {
          // An address without an account (404, or Auth's own 422) gets the same answer as one with it: this page is open to anyone.
          const status = (e as { status?: number }).status;
          if (status !== 404 && status !== 422) {
            this.log(`phone relay: a sign-in code could not be sent (${status ?? 'no status'})`);
            return status === 429 ? answer(res, 429, { error: 'a code was sent a moment ago; wait a minute before asking for another' }) : answer(res, 502, { error: 'the code could not be sent; try again in a moment' });
          }
        }
        return answer(res, 200, { ok: true });
      }
      const code = typeof b['code'] === 'string' ? b['code'].trim() : '';
      let got: Awaited<ReturnType<PhoneSignIn['verify']>>;
      try {
        got = await this.o.signIn.verify(email, code);
      } catch {
        return answer(res, 401, { error: 'that code is not right, or it has expired' });
      }
      const policy = await this.o.auth.policy(got.userId, got.token);
      await got.close().catch(() => undefined);
      if (!policy.ok) return answer(res, policy.status === 503 ? 503 : 403, { error: policy.status === 503 ? policy.error : 'this account is not on the team' });
      const me = userTag(got.userId);
      // Someone else on this phone before: their computer and their approvals go with them.
      const gone = [...cookies.keys()].filter((c) => (c.startsWith(DEVICE) && !c.startsWith(`${DEVICE}${me}-`)) || (c === PC && user !== got.userId));
      res.setHeader('set-cookie', [setCookie(IN, this.seal('in', { u: got.userId, x: this.now() + SIGNED_IN_S * 1000 }), SIGNED_IN_S), ...gone.map((c) => setCookie(c, '', 0))]);
      return answer(res, 200, { ok: true, user: me });
    }

    if (path === '/phone/sign-out') {
      res.setHeader('set-cookie', [...cookies.keys()].filter((c) => c === IN || c === PC || c.startsWith(DEVICE)).map((c) => setCookie(c, '', 0)));
      return answer(res, 200, { ok: true });
    }
    if (user === null) return answer(res, 401, NEED['sign-in']);
    const link = this.online(user).find((l) => l.computer === b['computer']);
    if (link === undefined) return answer(res, 503, NEED.offline);
    if (path === '/phone/computer') {
      res.setHeader('set-cookie', [setCookie(PC, link.computer, DEVICE_S)]);
      return answer(res, 200, { ok: true });
    }
    if (path === '/phone/approve') {
      if (this.tooMany(`approve ${user}`, 20)) return answer(res, 429, { error: 'too many tries; wait 15 minutes' });
      const r = await this.ask(link, { 'x-senka-ask': 'approve' }, { code: b['code'], name: b['name'] }).catch(() => null);
      const said = r === null ? null : (JSON.parse(r.body) as { token?: unknown; error?: unknown });
      if (r === null || said === null) return answer(res, 503, NEED.offline);
      if (r.status !== 200 || typeof said.token !== 'string') return answer(res, 403, { error: typeof said.error === 'string' ? said.error : 'that code is not right' });
      // The phone's key goes into a cookie no script can read, never into this answer.
      res.setHeader('set-cookie', [setCookie(deviceCookie(user, link.computer), said.token, DEVICE_S), setCookie(PC, link.computer, DEVICE_S)]);
      return answer(res, 200, { ok: true });
    }
    return answer(res, 404, { error: 'not found' });
  }

  /** One of the locks is closed: a person gets the page that opens it, a script the reason. */
  private missing(req: IncomingMessage, res: ServerResponse, need: Need): void {
    if (req.method === 'GET' && String(req.headers.accept ?? '').includes('text/html')) return this.page(res, NEED[need].status);
    return answer(res, NEED[need].status, { error: NEED[need].error, phone: need });
  }

  private page(res: ServerResponse, status: number): void {
    const nonce = randomBytes(16).toString('base64');
    res.writeHead(status, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'content-security-policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
    });
    res.end(phonePage(nonce, this.o.app));
  }

  private tooMany(what: string, max: number): boolean {
    const since = this.now() - 15 * 60_000;
    if (this.tries.size > 10_000) for (const [k, at] of this.tries) if ((at.at(-1) ?? 0) < since) this.tries.delete(k);
    const at = (this.tries.get(what) ?? []).filter((t) => t > since);
    if (at.length >= max) return true;
    this.tries.set(what, [...at, this.now()]);
    return false;
  }

  /** The phone's request, as it is, over the computer's connection; the answer the same way back. */
  private forward(req: IncomingMessage, res: ServerResponse, link: Link, path: string, say: Record<string, string>, pass?: string): void {
    const body = req.headers['transfer-encoding'] !== undefined || Number(req.headers['content-length'] ?? 0) > 0;
    let s: ClientHttp2Stream;
    try {
      s = link.h2.request({ ...passHeaders(req), ...say, ':method': req.method ?? 'GET', ':path': path, ':authority': this.host, ':scheme': 'https' }, { endStream: !body });
    } catch {
      return answer(res, 503, { ...NEED.offline, phone: 'offline' });
    }
    req.setTimeout(0);
    res.on('close', () => {
      if (!s.closed) s.close(constants.NGHTTP2_CANCEL);
    });
    const failed = (): void => {
      if (!res.headersSent) answer(res, 503, { ...NEED.offline, phone: 'offline' });
      // Broken, not ended: a clean end would pass half an answer off as a whole one.
      else if (!res.writableEnded) res.destroy();
    };
    s.on('error', failed);
    s.on('close', () => {
      if (!s.readableEnded) failed();
    });
    s.on('response', (h) => {
      // The computer itself said no: the phone was removed there, or that Senka signed out.
      const need = h['x-senka-need'];
      if (need === 'approve' || need === 'offline') {
        s.resume();
        if (need === 'approve') res.setHeader('set-cookie', [setCookie(deviceCookie(link.user, link.computer), '', 0)]);
        return this.missing(req, res, need);
      }
      const headers = Object.fromEntries(Object.entries(h).filter(([k]) => !k.startsWith(':') && !/^(?:connection|keep-alive|transfer-encoding|set-cookie|x-senka-.*)$/i.test(k)));
      const status = Number(h[':status'] ?? 502);
      if (pass !== undefined && String(h['content-type'] ?? '').startsWith('text/html')) {
        const parts: Buffer[] = [];
        let size = 0;
        s.on('data', (c: Buffer) => {
          size += c.length;
          if (size > MAX_PAGE) s.close(constants.NGHTTP2_CANCEL);
          else parts.push(c);
        });
        s.on('end', () => {
          const html = Buffer.from(withPass(Buffer.concat(parts).toString('utf8'), pass));
          res.writeHead(status, { ...headers, ...(req.method === 'HEAD' ? {} : { 'content-length': html.length }) });
          res.end(html);
        });
        return;
      }
      res.writeHead(status, headers);
      // An event stream says nothing for minutes; the phone must still see that it opened.
      res.flushHeaders();
      s.pipe(res);
    });
    if (body) req.pipe(s);
  }

  /** The live voice socket: the same three locks, then bytes both ways. */
  upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    socket.on('error', () => socket.destroy());
    const refuse = (status: number): void => void socket.end(`HTTP/1.1 ${status} Refused\r\nconnection: close\r\n\r\n`);
    if (req.headers.origin !== this.o.origin) return refuse(403);
    const to = this.route(cookiesOf(req));
    if (typeof to === 'string') return refuse(NEED[to].status);
    const url = new URL(req.url ?? '/', this.o.origin);
    let s: ClientHttp2Stream;
    try {
      s = to.link.h2.request(
        { ...passHeaders(req), 'x-senka-device': to.device, 'x-senka-ask': 'upgrade', ':method': 'POST', ':path': `${url.pathname}${url.search}`, ':authority': this.host, ':scheme': 'https' },
        { endStream: false },
      );
    } catch {
      // The connection ended in this very moment; thrown from here it would end the team server.
      return refuse(503);
    }
    s.on('error', () => socket.destroy());
    s.on('close', () => socket.destroy());
    socket.on('close', () => {
      if (!s.closed) s.close(constants.NGHTTP2_CANCEL);
    });
    s.on('response', (h) => {
      if (h[':status'] !== 200) return refuse(403);
      if (head.length > 0) s.write(head);
      s.pipe(socket);
      socket.pipe(s);
    });
  }
}

const sha256 = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex');
/** A short name for a user in a cookie's name: which approvals are whose, without the id itself. */
const userTag = (user: string): string => sha256(user).slice(0, 12);
const deviceCookie = (user: string, computer: string): string => `${DEVICE}${userTag(user)}-${computer}`;
const setCookie = (name: string, value: string, maxAge: number): string => `${name}=${value}; Path=/; Max-Age=${maxAge}; Secure; HttpOnly; SameSite=Lax`;

function cookiesOf(req: IncomingMessage): Map<string, string> {
  const out = new Map<string, string>();
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out.set(part.slice(0, i).trim(), part.slice(i + 1).trim());
  }
  return out;
}

function passHeaders(req: IncomingMessage): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [k, v] of Object.entries(req.headers)) if (v !== undefined && !DROP.test(k)) out[k] = v;
  return out;
}

/** A page's own addresses, moved behind its pass (PhoneRelay.handle). */
export function withPass(html: string, pass: string): string {
  return html.replace(/(["'(=\s,])\/(p|dl)\/(?=[\w%-])/g, (_, before: string, kind: string) => `${before}/phone/x/${pass}/${kind}/`);
}

function answer(res: ServerResponse, status: number, value: unknown): void {
  if (res.headersSent) return;
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
  res.end(JSON.stringify(value));
}

async function formOf(req: IncomingMessage): Promise<Record<string, unknown> | null> {
  let text = '';
  for await (const c of req) {
    text += String(c);
    if (text.length > MAX_FORM) return null;
  }
  try {
    const v = JSON.parse(text) as unknown;
    return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    // Not JSON: the caller answers 400.
    return null;
  }
}
