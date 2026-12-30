/**
 * Moving the owner's keys and settings to another machine, in ONE file that is
 * useless without a passphrase.
 *
 * keys.enc.json cannot simply be copied: its data key is wrapped by DPAPI for
 * this Windows account. So the export decrypts through KeyStore, re-encrypts the
 * values under a key derived from a passphrase, and the import writes them back
 * through KeyStore.set -- under the DPAPI of the machine that imports.
 *
 * File layout (text, so a copy-paste or a mail attachment survives):
 *   line 1  SENKA-EXPORT
 *   line 2  header JSON  {v, kdf:{name,N,r,p,salt}, cipher, iv, createdAt}
 *   line 3  ciphertext, base64
 *   line 4  GCM tag, base64
 * The header bytes are the GCM additional data, so changing a parameter or the
 * version fails the check instead of decrypting under other settings.
 *
 * Nothing here logs, and nothing but the header is readable without the
 * passphrase -- not even the names of the keys.
 */

import { createCipheriv, createDecipheriv, randomBytes, scrypt } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const MAGIC = 'SENKA-EXPORT';
const N = 131072;
const R = 8;
const P = 1;
/** Shortest passphrase a person may choose. Generated ones are far longer. */
export const MIN_PASSPHRASE = 12;

/** State files that carry settings, never secrets. Plain JSON, copied as text. */
export const CONFIG_FILES = ['providers.json', 'profiles.json', 'playbooks.json'] as const;
/** Moved only when the owner ticks them: they are tied to THIS machine or grant access. */
export const OPTIONAL_FILES = ['typed-repos.json'] as const;

export interface Payload {
  readonly schema: 1;
  readonly createdAt: string;
  readonly keys: Record<string, { value: string; setAt: string }>;
  readonly files: Record<string, string>;
}

/** One message for every way a file can fail to open: a wrong passphrase must not be distinguishable from damage. */
export class TransferError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TransferError';
  }
}

function derive(pass: string, salt: Buffer, n = N, r = R, p = P): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(pass.normalize('NFKC'), salt, 32, { N: n, r, p, maxmem: 256 * 1024 * 1024 }, (err, key) => (err ? reject(err) : resolve(key)));
  });
}

/** Six random words from a short list would be weak; this is 24 random bytes as a readable, groupable string. */
export function generatePassphrase(): string {
  const b = randomBytes(24).toString('base64url');
  return b.match(/.{1,6}/g)!.join('-');
}

export async function seal(payload: Payload, passphrase: string): Promise<string> {
  if (passphrase.length < MIN_PASSPHRASE) throw new TransferError(`the passphrase needs at least ${MIN_PASSPHRASE} characters`);
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const header = JSON.stringify({
    v: 1,
    kdf: { name: 'scrypt', N, r: R, p: P, salt: salt.toString('base64') },
    cipher: 'aes-256-gcm',
    iv: iv.toString('base64'),
    createdAt: payload.createdAt,
  });
  const key = await derive(passphrase, salt);
  const c = createCipheriv('aes-256-gcm', key, iv);
  c.setAAD(Buffer.from(header, 'utf8'));
  const ct = Buffer.concat([c.update(Buffer.from(JSON.stringify(payload), 'utf8')), c.final()]);
  return `${MAGIC}\n${header}\n${ct.toString('base64')}\n${c.getAuthTag().toString('base64')}\n`;
}

export async function open(text: string, passphrase: string): Promise<Payload> {
  const bad = new TransferError('this file cannot be opened: wrong passphrase, or the file is damaged');
  const lines = text.replace(/\r/g, '').split('\n');
  if (lines[0] !== MAGIC || lines.length < 4) throw new TransferError('this is not a Senka export file');
  let h: { v?: unknown; kdf?: { name?: string; N?: number; r?: number; p?: number; salt?: string }; cipher?: string; iv?: string };
  try {
    h = JSON.parse(lines[1]!);
  } catch {
    throw bad;
  }
  // A version this build does not know is refused loudly, never read as empty.
  if (h.v !== 1) throw new TransferError(`this export is version ${String(h.v)}; this Senka understands 1`);
  if (h.kdf?.name !== 'scrypt' || h.cipher !== 'aes-256-gcm' || typeof h.kdf.salt !== 'string' || typeof h.iv !== 'string') throw bad;
  // Parameters come from the file: cap them so a crafted header cannot ask for unbounded work.
  if (h.kdf.N !== N || h.kdf.r !== R || h.kdf.p !== P) throw bad;
  try {
    const key = await derive(passphrase, Buffer.from(h.kdf.salt, 'base64'));
    const d = createDecipheriv('aes-256-gcm', key, Buffer.from(h.iv, 'base64'));
    d.setAAD(Buffer.from(lines[1]!, 'utf8'));
    d.setAuthTag(Buffer.from(lines[3]!, 'base64'));
    const plain = Buffer.concat([d.update(Buffer.from(lines[2]!, 'base64')), d.final()]);
    const p = JSON.parse(plain.toString('utf8')) as Payload;
    if (p.schema !== 1 || typeof p.keys !== 'object' || typeof p.files !== 'object') throw bad;
    return p;
  } catch {
    throw bad;
  }
}

/** The minimal KeyStore surface this module needs. */
export interface KeyLike {
  list(): readonly { name: string; setAt: string }[];
  get(name: string): string | null;
  setMany(values: ReadonlyMap<string, string>): Promise<void>;
}

export interface Selection {
  readonly keys: boolean;
  readonly config: boolean;
  readonly typedRepos: boolean;
}

export async function gather(stateRoot: string, store: KeyLike, sel: Selection): Promise<Payload> {
  const keys: Payload['keys'] = {};
  if (sel.keys) {
    for (const k of store.list()) {
      const v = store.get(k.name);
      if (v !== null) keys[k.name] = { value: v, setAt: k.setAt };
    }
  }
  const files: Record<string, string> = {};
  const names = [...(sel.config ? CONFIG_FILES : []), ...(sel.typedRepos ? OPTIONAL_FILES : [])];
  for (const f of names) {
    try {
      files[f] = await readFile(join(stateRoot, f), 'utf8');
    } catch (e) {
      // Absent is normal (never configured); anything else must be seen.
      if ((e as { code?: string }).code !== 'ENOENT') throw e;
    }
  }
  return { schema: 1, createdAt: new Date().toISOString(), keys, files };
}

export interface Preview {
  readonly keys: { name: string; exists: boolean }[];
  readonly files: { name: string; exists: boolean }[];
}

export function preview(p: Payload, store: KeyLike, existsFile: (n: string) => boolean): Preview {
  const have = new Set(store.list().map((k) => k.name));
  return {
    keys: Object.keys(p.keys).sort().map((name) => ({ name, exists: have.has(name) })),
    files: Object.keys(p.files).sort().map((name) => ({ name, exists: existsFile(name) })),
  };
}

export interface Apply {
  readonly keys: readonly string[];
  readonly files: readonly string[];
  /** Overwrite what is already here. False keeps local values. */
  readonly replace: boolean;
}

/**
 * Write the chosen parts. Only adds or replaces -- never deletes. Config files
 * are backed up first, and only names from the fixed lists are ever written, so
 * a crafted payload cannot reach another path.
 */
export async function apply(p: Payload, stateRoot: string, store: KeyLike, a: Apply): Promise<{ keys: number; files: number; backup: string | null }> {
  const have = new Set(store.list().map((k) => k.name));
  const keys = new Map<string, string>();
  for (const name of a.keys) {
    if (!Object.hasOwn(p.keys, name) || (have.has(name) && !a.replace)) continue;
    const value = p.keys[name]?.value;
    if (!name.trim() || name !== name.trim() || typeof value !== 'string' || !value) {
      throw new TransferError('invalid key in the selection');
    }
    keys.set(name, value);
  }

  // Finish validation and read every original before changing anything.
  const allowed = new Set<string>([...CONFIG_FILES, ...OPTIONAL_FILES]);
  const files: { name: string; target: string; text: string; old: string | null }[] = [];
  for (const name of new Set(a.files)) {
    if (!allowed.has(name) || !Object.hasOwn(p.files, name)) continue;
    const text = p.files[name];
    if (typeof text !== 'string') throw new TransferError(`invalid settings file: ${name}`);
    try {
      JSON.parse(text);
    } catch {
      throw new TransferError(`invalid JSON in ${name}`);
    }
    const target = join(stateRoot, name);
    let old: string | null = null;
    try {
      old = await readFile(target, 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
    if (old === null || a.replace) files.push({ name, target, text, old });
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  let backup: string | null = null;
  if (files.length) await mkdir(stateRoot, { recursive: true });
  for (const { name, old } of files) {
    if (old === null) continue;
    if (backup === null) {
      backup = join(stateRoot, `import-backup-${stamp}-${randomBytes(4).toString('hex')}`);
      await mkdir(backup);
    }
    await writeFile(join(backup, name), old, 'utf8');
  }

  const written: typeof files = [];
  try {
    for (const file of files) {
      await replaceFile(file.target, file.text);
      written.push(file);
    }
    if (keys.size) await store.setMany(keys);
  } catch (cause) {
    const errors: unknown[] = [];
    for (const { target, old } of written.reverse()) {
      try {
        if (old === null) await unlink(target);
        else await replaceFile(target, old);
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length) throw new AggregateError([cause, ...errors], 'import rollback failed');
    throw cause;
  }
  return { keys: keys.size, files: files.length, backup };
}

async function replaceFile(target: string, text: string): Promise<void> {
  const tmp = `${target}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    await writeFile(tmp, text, 'utf8');
    await rename(tmp, target);
  } finally {
    await unlink(tmp).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== 'ENOENT') throw e;
    });
  }
}
