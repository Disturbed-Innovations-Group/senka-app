/**
 * Passkeys, the cloud half (cloud/supabase/functions/passkey/core.ts): the real
 * verification code against a simulated authenticator that signs with real
 * WebCrypto keys, over in-memory storage. What must hold: a good passkey opens
 * the account's one-time sign-in; replay, a wrong site, a copied key (counter
 * going back), a missing user-verification flag and another person's request
 * are all refused.
 */

import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';

import {
  b64urlDecode,
  b64urlEncode,
  derToRaw,
  handlePasskey,
  parseOrigin,
  type ChallengeRow,
  type PasskeyDeps,
  type StoredPasskey,
} from '../cloud/supabase/functions/passkey/core.ts';

const ORIGIN = 'http://localhost:7777';
const RP = 'localhost';
const enc = new TextEncoder();
type Buf = Parameters<typeof crypto.subtle.digest>[1];
type Key = Awaited<ReturnType<typeof crypto.subtle.importKey>>;
type KeyPair = { publicKey: Key; privateKey: Key };

function memory() {
  const challenges = new Map<string, ChallengeRow>();
  const keys = new Map<string, StoredPasskey>();
  const users = new Map<string, string>([
    ['tok-ana', 'u-ana'],
    ['tok-bob', 'u-bob'],
  ]);
  const emails = new Map<string, string>([
    ['u-ana', 'ana@example.com'],
    ['u-bob', 'bob@example.com'],
  ]);
  const deps: PasskeyDeps = {
    async putChallenge(c, row) {
      challenges.set(c, row);
    },
    async takeChallenge(c) {
      const r = challenges.get(c) ?? null;
      challenges.delete(c);
      return r;
    },
    async addPasskey(p) {
      keys.set(p.credentialId, { ...p, createdAt: 'now', lastUsedAt: null });
    },
    async getPasskey(id) {
      return keys.get(id) ?? null;
    },
    async listPasskeys(u) {
      return [...keys.values()].filter((k) => k.userId === u);
    },
    async deletePasskey(u, id) {
      const k = keys.get(id);
      if (!k || k.userId !== u) return false;
      keys.delete(id);
      return true;
    },
    async touchPasskey(id, counter) {
      const k = keys.get(id);
      if (k) keys.set(id, { ...k, counter, lastUsedAt: 'now' });
    },
    async tokenUser(t) {
      const id = users.get(t);
      return id === undefined ? null : { id, email: emails.get(id)! };
    },
    async userEmail(u) {
      return emails.get(u) ?? null;
    },
    async mintLink(email) {
      return `hash-for-${email}`;
    },
  };
  return { deps, keys, challenges };
}

/** Wrap a raw r||s signature in DER, the way an authenticator sends it. */
function rawToDer(raw: Uint8Array): Uint8Array {
  const int = (b: Uint8Array): number[] => {
    let i = 0;
    while (i < b.length - 1 && b[i] === 0) i++;
    const v = [...b.subarray(i)];
    if (v[0]! >= 0x80) v.unshift(0);
    return [0x02, v.length, ...v];
  };
  const body = [...int(raw.subarray(0, 32)), ...int(raw.subarray(32))];
  return Uint8Array.from([0x30, body.length, ...body]);
}

async function sha(b: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', b as Buf));
}

class Authenticator {
  id = b64urlEncode(crypto.getRandomValues(new Uint8Array(16)));
  counter = 0;
  private readonly pair: KeyPair;
  private constructor(pair: KeyPair) {
    this.pair = pair;
  }
  static async make(): Promise<Authenticator> {
    return new Authenticator(await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']));
  }
  async spki(): Promise<string> {
    return b64urlEncode(new Uint8Array(await crypto.subtle.exportKey('spki', this.pair.publicKey)));
  }
  clientData(type: string, challenge: string, origin = ORIGIN): Uint8Array {
    return enc.encode(JSON.stringify({ type, challenge, origin }));
  }
  async registration(challenge: string, origin = ORIGIN) {
    return {
      id: this.id,
      clientDataJSON: b64urlEncode(this.clientData('webauthn.create', challenge, origin)),
      publicKey: await this.spki(),
      alg: -7,
      transports: ['internal'],
    };
  }
  async assertion(challenge: string, o: { flags?: number; counter?: number; rp?: string; origin?: string } = {}) {
    const flags = o.flags ?? 0x05;
    const counter = o.counter ?? ++this.counter;
    const authData = new Uint8Array(37);
    authData.set(await sha(enc.encode(o.rp ?? RP)), 0);
    authData[32] = flags;
    new DataView(authData.buffer).setUint32(33, counter, false);
    const cd = this.clientData('webauthn.get', challenge, o.origin ?? ORIGIN);
    const signed = new Uint8Array([...authData, ...(await sha(cd))]);
    const raw = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, this.pair.privateKey, signed as Buf));
    return {
      id: this.id,
      clientDataJSON: b64urlEncode(cd),
      authenticatorData: b64urlEncode(authData),
      signature: b64urlEncode(rawToDer(raw)),
    };
  }
}

async function register(m: ReturnType<typeof memory>, a: Authenticator, token = 'tok-ana') {
  const opt = await handlePasskey({ action: 'register-options', origin: ORIGIN, access_token: token }, m.deps);
  assert.equal(opt.status, 200, JSON.stringify(opt.body));
  const challenge = (opt.body['options'] as { challenge: string }).challenge;
  return handlePasskey({ action: 'register', origin: ORIGIN, access_token: token, credential: await a.registration(challenge), label: 'laptop' }, m.deps);
}

async function loginChallenge(m: ReturnType<typeof memory>): Promise<string> {
  const r = await handlePasskey({ action: 'login-options', origin: ORIGIN }, m.deps);
  assert.equal(r.status, 200);
  return (r.body['options'] as { challenge: string }).challenge;
}

describe('passkey function', () => {
  it('registers a passkey, then signs in with it and mints the account sign-in', async () => {
    const m = memory();
    const a = await Authenticator.make();
    const reg = await register(m, a);
    assert.equal(reg.status, 200, JSON.stringify(reg.body));
    assert.equal(m.keys.size, 1);

    const ch = await loginChallenge(m);
    const r = await handlePasskey({ action: 'login', origin: ORIGIN, credential: await a.assertion(ch) }, m.deps);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body['email'], 'ana@example.com');
    assert.equal(r.body['token_hash'], 'hash-for-ana@example.com');
    assert.equal(m.keys.get(a.id)!.counter, 1);
  });

  it('refuses a replayed answer: the challenge is spent by the first one', async () => {
    const m = memory();
    const a = await Authenticator.make();
    await register(m, a);
    const ch = await loginChallenge(m);
    const cred = await a.assertion(ch);
    assert.equal((await handlePasskey({ action: 'login', origin: ORIGIN, credential: cred }, m.deps)).status, 200);
    const again = await handlePasskey({ action: 'login', origin: ORIGIN, credential: cred }, m.deps);
    assert.equal(again.status, 400);
  });

  it('refuses a signature made by a different key', async () => {
    const m = memory();
    const a = await Authenticator.make();
    await register(m, a);
    const thief = await Authenticator.make();
    thief.id = a.id;
    const ch = await loginChallenge(m);
    const r = await handlePasskey({ action: 'login', origin: ORIGIN, credential: await thief.assertion(ch) }, m.deps);
    assert.equal(r.status, 401);
  });

  it('refuses an answer for another site, without user verification, or from a passkey that is not registered', async () => {
    const m = memory();
    const a = await Authenticator.make();
    await register(m, a);
    const other = await handlePasskey({ action: 'login', origin: ORIGIN, credential: await a.assertion(await loginChallenge(m), { rp: 'evil.example' }) }, m.deps);
    assert.equal(other.status, 401);
    const noUv = await handlePasskey({ action: 'login', origin: ORIGIN, credential: await a.assertion(await loginChallenge(m), { flags: 0x01 }) }, m.deps);
    assert.equal(noUv.status, 401);
    const stranger = await Authenticator.make();
    const unknown = await handlePasskey({ action: 'login', origin: ORIGIN, credential: await stranger.assertion(await loginChallenge(m)) }, m.deps);
    assert.equal(unknown.status, 401);
  });

  it('refuses a counter that goes back (a copied passkey) but allows a passkey that always says 0', async () => {
    const m = memory();
    const a = await Authenticator.make();
    await register(m, a);
    assert.equal((await handlePasskey({ action: 'login', origin: ORIGIN, credential: await a.assertion(await loginChallenge(m), { counter: 5 }) }, m.deps)).status, 200);
    assert.equal((await handlePasskey({ action: 'login', origin: ORIGIN, credential: await a.assertion(await loginChallenge(m), { counter: 3 }) }, m.deps)).status, 401);

    const m2 = memory();
    const b = await Authenticator.make();
    await register(m2, b);
    for (let i = 0; i < 2; i++) {
      assert.equal((await handlePasskey({ action: 'login', origin: ORIGIN, credential: await b.assertion(await loginChallenge(m2), { counter: 0 }) }, m2.deps)).status, 200);
    }
  });

  it('refuses a registration without a sign-in, with a challenge of someone else, or from the wrong origin', async () => {
    const m = memory();
    const a = await Authenticator.make();
    assert.equal((await handlePasskey({ action: 'register-options', origin: ORIGIN }, m.deps)).status, 401);
    assert.equal((await handlePasskey({ action: 'register-options', origin: ORIGIN, access_token: 'nope' }, m.deps)).status, 401);

    const opt = await handlePasskey({ action: 'register-options', origin: ORIGIN, access_token: 'tok-ana' }, m.deps);
    const ch = (opt.body['options'] as { challenge: string }).challenge;
    const bobs = await handlePasskey({ action: 'register', origin: ORIGIN, access_token: 'tok-bob', credential: await a.registration(ch) }, m.deps);
    assert.equal(bobs.status, 403);
    assert.equal(m.keys.size, 0);

    const opt2 = await handlePasskey({ action: 'register-options', origin: ORIGIN, access_token: 'tok-ana' }, m.deps);
    const ch2 = (opt2.body['options'] as { challenge: string }).challenge;
    const wrong = await handlePasskey({ action: 'register', origin: ORIGIN, access_token: 'tok-ana', credential: await a.registration(ch2, 'http://localhost:9999') }, m.deps);
    assert.equal(wrong.status, 400);
  });

  it('lists and removes only the signed-in person\'s own passkeys', async () => {
    const m = memory();
    const a = await Authenticator.make();
    await register(m, a);
    const mine = await handlePasskey({ action: 'list', access_token: 'tok-ana' }, m.deps);
    assert.equal((mine.body['passkeys'] as unknown[]).length, 1);
    assert.equal(((await handlePasskey({ action: 'list', access_token: 'tok-bob' }, m.deps)).body['passkeys'] as unknown[]).length, 0);
    assert.equal((await handlePasskey({ action: 'delete', access_token: 'tok-bob', id: a.id }, m.deps)).status, 404);
    assert.equal((await handlePasskey({ action: 'delete', access_token: 'tok-ana', id: a.id }, m.deps)).status, 200);
    assert.equal(m.keys.size, 0);
  });

  it('only accepts https or localhost, never an IP address', () => {
    assert.deepEqual(parseOrigin('http://localhost:7777'), { origin: 'http://localhost:7777', rpId: 'localhost' });
    assert.deepEqual(parseOrigin('https://senka.example.com'), { origin: 'https://senka.example.com', rpId: 'senka.example.com' });
    assert.throws(() => parseOrigin('http://127.0.0.1:7777'), /IP address/);
    assert.throws(() => parseOrigin('http://senka.example.com'), /https/);
    assert.throws(() => parseOrigin(''), /required/);
  });

  it('turns a DER signature into raw r||s, including short and zero-padded integers', () => {
    const raw = new Uint8Array(64);
    raw[31] = 0x07; // r = 7 (very short)
    raw.fill(0xff, 32); // s with the high bit set (needs a 0x00 pad in DER)
    assert.deepEqual([...derToRaw(rawToDer(raw))], [...raw]);
    assert.throws(() => derToRaw(Uint8Array.from([1, 2, 3])), /signature/);
    assert.equal(b64urlDecode(b64urlEncode(raw)).length, 64);
  });
});
