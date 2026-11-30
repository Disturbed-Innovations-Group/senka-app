/**
 * Web Push: tell the owner's phone when Senka stops to ask.
 *
 * Measured 2026-09-25: a session stopped at 22:18 for an approval and stood
 * until 06:34, because the question existed only on a screen nobody was
 * looking at. The owner runs Senka from the iPhone home screen (standalone,
 * served over the Tailscale certificate), which is exactly the shape iOS
 * 16.4+ delivers Web Push to.
 *
 * Built on node:crypto alone -- no dependency:
 *   - VAPID (RFC 8292): an ES256 JWT proving the sender, keys made once and
 *     kept in state/push/vapid.json (a secret: policy.ts refuses workers).
 *   - Message encryption (RFC 8291, aes128gcm): the push service -- Apple's,
 *     for an iPhone -- relays bytes it cannot read.
 *
 * What is sent is deliberately thin: "waiting for your approval" and the
 * session's title. Never the command, never the work.
 *
 * Endpoints are an ALLOW-LIST of the real push services. A subscription is
 * a URL the daemon will POST to; without the list, anyone able to subscribe
 * could point the daemon at any address.
 */

import {
  createECDH,
  createHmac,
  createCipheriv,
  createPrivateKey,
  generateKeyPairSync,
  randomBytes,
  sign,
  type KeyObject,
} from 'node:crypto';
import { mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { DEFAULT_PUSH_PREFS, parsePrefs, type PushPrefs } from './push-words.ts';

export interface PushSubscriptionJSON {
  readonly endpoint: string;
  readonly keys: { readonly p256dh: string; readonly auth: string };
}

export interface PushMessage {
  readonly title: string;
  readonly body: string;
  /** Opened when the notification is tapped. */
  readonly url: string;
  /** A later message with the same tag replaces the earlier one on the phone. */
  readonly tag?: string;
  /** The card is refreshed in place but still rings (Android replaces a same-tag card silently otherwise). */
  readonly renotify?: boolean;
}

/** Hosts of the push services browsers actually use. */
const PUSH_HOSTS: readonly RegExp[] = [
  /(^|\.)push\.apple\.com$/i,
  /^fcm\.googleapis\.com$/i,
  /(^|\.)push\.services\.mozilla\.com$/i,
  /(^|\.)notify\.windows\.com$/i,
];

export function isPushEndpoint(endpoint: string): boolean {
  try {
    const u = new URL(endpoint);
    return u.protocol === 'https:' && PUSH_HOSTS.some((re) => re.test(u.hostname));
  } catch {
    return false;
  }
}

const b64u = (b: Buffer): string => b.toString('base64url');
const fromB64u = (s: string): Buffer => Buffer.from(s, 'base64url');

function hmac(key: Buffer, data: Buffer): Buffer {
  return createHmac('sha256', key).update(data).digest();
}

/**
 * RFC 8291 aes128gcm body for one subscriber. `salt` and `serverKeys` are
 * parameters only so a test can pin them; production passes neither.
 */
export function encrypt(
  payload: Buffer,
  sub: PushSubscriptionJSON,
  opts: { salt?: Buffer; serverKeys?: ReturnType<typeof createECDH> } = {},
): Buffer {
  const uaPublic = fromB64u(sub.keys.p256dh);
  const authSecret = fromB64u(sub.keys.auth);
  if (uaPublic.length !== 65 || uaPublic[0] !== 0x04) throw new Error('p256dh is not an uncompressed P-256 key');
  if (authSecret.length !== 16) throw new Error('auth secret is not 16 bytes');

  const ecdh = opts.serverKeys ?? createECDH('prime256v1');
  if (opts.serverKeys === undefined) ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey();
  const shared = ecdh.computeSecret(uaPublic);

  const prkKey = hmac(authSecret, shared);
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]);
  const ikm = hmac(prkKey, Buffer.concat([keyInfo, Buffer.from([1])]));

  const salt = opts.salt ?? randomBytes(16);
  const prk = hmac(salt, ikm);
  const cek = hmac(prk, Buffer.from('Content-Encoding: aes128gcm\0\x01')).subarray(0, 16);
  const nonce = hmac(prk, Buffer.from('Content-Encoding: nonce\0\x01')).subarray(0, 12);

  // One record, so the 0x02 "last record" delimiter follows the payload.
  const cipher = createCipheriv('aes-128-gcm', cek, nonce);
  const body = Buffer.concat([cipher.update(Buffer.concat([payload, Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);

  const rs = Buffer.alloc(4);
  rs.writeUInt32BE(4096);
  return Buffer.concat([salt, rs, Buffer.from([asPublic.length]), asPublic, body]);
}

/** The VAPID `Authorization` header value for one endpoint. */
export function vapidHeader(endpoint: string, key: KeyObject, publicKey: string, subject: string, now = Date.now()): string {
  const aud = new URL(endpoint).origin;
  const head = b64u(Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  // 12 h: the spec allows up to 24 h; a clock a little off must not void it.
  const claims = b64u(Buffer.from(JSON.stringify({ aud, exp: Math.floor(now / 1000) + 12 * 3600, sub: subject })));
  const sig = sign('sha256', Buffer.from(`${head}.${claims}`), { key, dsaEncoding: 'ieee-p1363' });
  return `vapid t=${head}.${claims}.${b64u(sig)}, k=${publicKey}`;
}

interface VapidFile {
  readonly publicKey: string;
  readonly privateJwk: Record<string, string>;
}

export interface PushOptions {
  /** state/push; holds vapid.json (secret) and subscriptions.json. */
  readonly dir: string;
  /** VAPID `sub`: Apple refuses a JWT without one. A URL, never the owner's address. */
  readonly subject?: string;
  /** Tests point this at a local server; production keeps the allow-list. */
  readonly isAllowedEndpoint?: (endpoint: string) => boolean;
  readonly fetch?: typeof fetch;
}

export type SendResult = { readonly sent: number; readonly removed: number; readonly failed: readonly string[] };

/** The last send, kept so the phone can say "notifications are failing" instead of going quiet. */
export interface PushStatus extends SendResult {
  readonly at: string;
}

/** A message as it was sent, and when (Push.sentSince). */
export type SentMessage = PushMessage & { readonly at: number };

/** How many sent messages are kept for the window: more than one turn's worth of news, never a history. */
const SENT_KEPT = 50;

/** Apple caps a payload at 4 KB; one aes128gcm record carries 4079 bytes of it. */
const TITLE_MAX = 80;
const BODY_MAX = 160;

function hostOf(endpoint: string): string {
  try {
    return new URL(endpoint).host;
  } catch {
    return '(unparsable endpoint)';
  }
}

function clip(s: string, n: number): string {
  return s.length <= n ? s : `${s.slice(0, n - 1)}…`;
}

export class Push {
  /** In flight or done; every caller shares ONE load, so two first uses cannot make two key pairs. */
  private keys: Promise<{ key: KeyObject; publicKey: string }> | null = null;
  /**
   * Every read-modify-write of subscriptions.json runs through this chain.
   * Without it, a send removing a dead phone saved the list it read before
   * posting -- and erased a subscription added during those seconds.
   */
  private chain: Promise<unknown> = Promise.resolve();
  /**
   * The last messages sent, oldest first, each with a strictly rising `at`:
   * the SAME ones the phone gets, read by the Senka window to show them in the
   * corner of the screen (GET /api/desktop). In memory only -- a restart
   * forgets them, and a notification about something from before is noise.
   */
  private readonly sentLog: SentMessage[] = [];
  private readonly subject: string;
  private readonly allowed: (endpoint: string) => boolean;
  private readonly doFetch: typeof fetch;
  private readonly opts: PushOptions;

  constructor(opts: PushOptions) {
    this.opts = opts;
    const subject = opts.subject || process.env['SENKA_PUSH_SUBJECT'] || 'https://github.com/DisturbedMediaGroup/senka';
    // Apple rejects an empty or schemeless `sub` with BadJwtToken on EVERY push.
    if (!/^(mailto:|https:\/\/)/.test(subject)) throw new Error(`push subject must start with mailto: or https:// (got "${subject}")`);
    this.subject = subject;
    this.allowed = opts.isAllowedEndpoint ?? isPushEndpoint;
    this.doFetch = opts.fetch ?? fetch;
  }

  private file(name: string): string {
    return join(this.opts.dir, name);
  }

  private locked<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => undefined);
    return run;
  }

  /** Write via a unique temp file and rename, so a crash never leaves half a file. */
  private async writeAtomic(name: string, text: string, mode?: number): Promise<void> {
    await mkdir(this.opts.dir, { recursive: true });
    const tmp = this.file(`${name}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
    await writeFile(tmp, text, { encoding: 'utf8', ...(mode !== undefined ? { mode } : {}) });
    await rename(tmp, this.file(name));
  }

  /** The VAPID pair, made on first use and kept. A new pair would orphan every subscription. */
  vapid(): Promise<{ key: KeyObject; publicKey: string }> {
    this.keys ??= this.loadKeys();
    // A failed load is not cached: the next call tries again.
    this.keys.catch(() => {
      this.keys = null;
    });
    return this.keys;
  }

  private async loadKeys(): Promise<{ key: KeyObject; publicKey: string }> {
    let v: VapidFile | null = null;
    let text: string | null = null;
    try {
      text = await readFile(this.file('vapid.json'), 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error(`push keys unreadable (${(e as NodeJS.ErrnoException).code ?? 'error'})`);
    }
    if (text !== null) {
      try {
        v = JSON.parse(text) as VapidFile;
      } catch {
        // Never the parser's message: it quotes the file, and the file is a private key.
        throw new Error('state/push/vapid.json is not valid JSON; delete it to make new keys (phones must then turn notifications on again)');
      }
    } else {
      const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
      const jwk = pair.privateKey.export({ format: 'jwk' }) as Record<string, string>;
      const pub = Buffer.concat([Buffer.from([4]), fromB64u(jwk['x']!), fromB64u(jwk['y']!)]);
      v = { publicKey: b64u(pub), privateJwk: jwk };
      await this.writeAtomic('vapid.json', JSON.stringify(v), 0o600);
    }
    return { key: createPrivateKey({ key: v.privateJwk, format: 'jwk' }), publicKey: v.publicKey };
  }

  async subscriptions(): Promise<PushSubscriptionJSON[]> {
    try {
      const v = JSON.parse(await readFile(this.file('subscriptions.json'), 'utf8')) as unknown;
      return Array.isArray(v) ? (v as PushSubscriptionJSON[]) : [];
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw new Error(`push subscriptions unreadable: ${String(e)}`);
    }
  }

  /** Validate and store; the same endpoint replaces its earlier keys. */
  async subscribe(raw: unknown): Promise<{ ok: true } | { ok: false; error: string }> {
    const s = raw as Partial<PushSubscriptionJSON> | null;
    const endpoint = typeof s?.endpoint === 'string' ? s.endpoint : '';
    const p256dh = typeof s?.keys?.p256dh === 'string' ? s.keys.p256dh : '';
    const auth = typeof s?.keys?.auth === 'string' ? s.keys.auth : '';
    if (!this.allowed(endpoint)) return { ok: false, error: 'not a push service endpoint' };
    if (fromB64u(p256dh).length !== 65 || fromB64u(auth).length !== 16) return { ok: false, error: 'malformed subscription keys' };
    return this.locked(async () => {
      const list = (await this.subscriptions()).filter((x) => x.endpoint !== endpoint);
      list.push({ endpoint, keys: { p256dh, auth } });
      await this.writeAtomic('subscriptions.json', JSON.stringify(list, null, 2));
      return { ok: true } as const;
    });
  }

  async unsubscribe(endpoint: string): Promise<void> {
    await this.locked(async () => {
      const list = await this.subscriptions();
      const next = list.filter((x) => x.endpoint !== endpoint);
      if (next.length !== list.length) await this.writeAtomic('subscriptions.json', JSON.stringify(next, null, 2));
    });
  }

  /** Which kinds of news the owner wants (state/push/prefs.json); everything on by default. */
  async prefs(): Promise<PushPrefs> {
    try {
      return parsePrefs(JSON.parse(await readFile(this.file('prefs.json'), 'utf8')));
    } catch {
      return DEFAULT_PUSH_PREFS;
    }
  }

  async setPrefs(raw: unknown): Promise<PushPrefs> {
    const next = parsePrefs({ ...(await this.prefs()), ...(typeof raw === 'object' && raw !== null ? raw : {}) });
    await this.writeAtomic('prefs.json', JSON.stringify(next));
    return next;
  }

  /** What was sent after `since` (an `at` handed out earlier), oldest first. */
  sentSince(since: number): readonly SentMessage[] {
    return this.sentLog.filter((m) => m.at > since);
  }

  /** What the last send did; null when nothing has been sent yet. */
  async status(): Promise<PushStatus | null> {
    try {
      return JSON.parse(await readFile(this.file('status.json'), 'utf8')) as PushStatus;
    } catch {
      return null;
    }
  }

  /**
   * Send to every subscriber. A 404/410 means the phone dropped the
   * subscription, so it is removed; any other failure is REPORTED -- in the
   * result, and in status.json for the phone to show -- never retried in a
   * loop and never silent.
   */
  async send(msg: PushMessage): Promise<SendResult> {
    const clipped: PushMessage = { ...msg, title: clip(msg.title, TITLE_MAX), body: clip(msg.body, BODY_MAX) };
    // Before the phones, and with none subscribed too: the window's corner notification needs no phone.
    this.sentLog.push({ ...clipped, at: Math.max(Date.now(), (this.sentLog.at(-1)?.at ?? 0) + 1) });
    if (this.sentLog.length > SENT_KEPT) this.sentLog.shift();
    const list = await this.subscriptions();
    if (list.length === 0) return { sent: 0, removed: 0, failed: [] };
    const { key, publicKey } = await this.vapid();
    const payload = Buffer.from(JSON.stringify(clipped), 'utf8');
    const gone: string[] = [];
    const failed: string[] = [];
    let sent = 0;
    for (const sub of list) {
      const host = hostOf(sub.endpoint);
      if (!this.allowed(sub.endpoint)) {
        failed.push(`${host}: not an allowed push service`);
        continue;
      }
      try {
        const res = await this.doFetch(sub.endpoint, {
          method: 'POST',
          // An allowed host must not be able to bounce the POST elsewhere.
          redirect: 'error',
          headers: {
            authorization: vapidHeader(sub.endpoint, key, publicKey, this.subject),
            'content-encoding': 'aes128gcm',
            'content-type': 'application/octet-stream',
            ttl: String(24 * 3600),
            urgency: 'high',
            ...(msg.tag !== undefined ? { topic: msg.tag.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32) } : {}),
          },
          body: new Uint8Array(encrypt(payload, sub)),
          signal: AbortSignal.timeout(15_000),
        });
        if (res.status === 404 || res.status === 410) gone.push(sub.endpoint);
        else if (res.ok) sent++;
        else failed.push(`${host}: HTTP ${res.status} ${(await res.text().catch(() => '')).slice(0, 200)}`.trim());
      } catch (e) {
        failed.push(`${host}: ${String(e)}`);
      }
    }
    if (gone.length > 0) {
      // Re-read under the lock and remove ONLY the dead endpoints: a phone
      // that subscribed while these requests were out must survive.
      await this.locked(async () => {
        const fresh = await this.subscriptions();
        await this.writeAtomic('subscriptions.json', JSON.stringify(fresh.filter((x) => !gone.includes(x.endpoint)), null, 2));
      });
    }
    const result: SendResult = { sent, removed: gone.length, failed };
    await this.writeAtomic('status.json', JSON.stringify({ at: new Date().toISOString(), ...result })).catch((e: unknown) =>
      console.error(`push: status not recorded: ${String(e)}`),
    );
    return result;
  }
}

