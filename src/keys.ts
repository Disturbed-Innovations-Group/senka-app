/**
 * The credential store: the one place in this repo that holds a secret VALUE.
 *
 * Everything else here reads keys by NAME out of the environment, and
 * docs/BOUNDARIES.md says plainly that nothing in Senka reads a value. This file
 * is the deliberate exception, added so an operator can type a key into the UI
 * instead of needing a second repository's secrets.ps1 on the machine. The
 * boundary does not disappear; it moves here, and this file is the whole of it.
 *
 * What protects a typed key, in order:
 *
 *   on disk      AES-256-GCM over the key map. The data key that encrypts it is
 *                never stored in the clear -- it is wrapped by DPAPI, bound to
 *                this Windows user account (on macOS: by a key held in the
 *                person's login keychain, see `keychainWrapper`; on Linux, only
 *                when the operator names one, by a 0600 key file outside state/,
 *                see `keyFileWrapper`). A copied file
 *                on another machine, or under another account, cannot be opened.
 *   in memory    only inside this module. The values never reach `process.env`,
 *                so no child process inherits them: not a shell tool, not an MCP
 *                server. That is the single most important property here, and
 *                `src/mcp.ts` spreading `...process.env` into every server it
 *                spawns is exactly why.
 *   from workers `state/keys.enc.json` is in policy.ts's SECRET_PATTERNS, so a
 *                model asking to read it is denied by the same gate that denies
 *                `.env` -- the daemon reads it directly, a worker never can.
 *   in logs      values are registered with providers.ts's `redact()`, so one
 *                landing in an error string is scrubbed before it is written.
 *
 * Envelope encryption rather than DPAPI over the whole file, for one measured
 * reason: DPAPI here is only reachable by spawning PowerShell, and a spawn per
 * key read would put a secret through a child process on every provider call.
 * Wrapping only the data key means PowerShell runs twice in the daemon's life --
 * once to create the data key, once at boot to unwrap it -- and an API key is
 * never an argument to, or output of, another process.
 *
 * FAILS CLOSED. If DPAPI cannot be reached, saving a key is refused and the
 * reason is reported. There is no plaintext fallback and no key derived from
 * something guessable like a machine name: a store that silently degrades to
 * obfuscation is worse than one that says it is unavailable, because the
 * operator would go on typing keys into it.
 */

import { spawn } from 'node:child_process';
import { createCipheriv, createDecipheriv, randomBytes, timingSafeEqual } from 'node:crypto';
import { link, mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

/** What `list()` reports. Names and metadata only -- never a value, not even a fragment. */
export interface KeyRecord {
  readonly name: string;
  /** ISO 8601, when this name was last written. */
  readonly setAt: string;
}

/**
 * The file's shape. Version is carried so a later codec change can be detected
 * rather than guessed at: an unknown version refuses to open instead of
 * decrypting garbage and reporting an empty store, which would look exactly
 * like "no keys have been saved yet".
 */
interface Envelope {
  readonly version: 1;
  /** DPAPI-wrapped data key, base64. */
  readonly wrappedKey: string;
  /** AES-256-GCM nonce, base64. */
  readonly iv: string;
  /** GCM authentication tag, base64. */
  readonly tag: string;
  /** Ciphertext of the JSON key map, base64. */
  readonly data: string;
}

/** The decrypted map: key name -> { value, setAt }. */
interface Entry {
  readonly value: string;
  readonly setAt: string;
}

export class KeyStoreUnavailable extends Error {
  // Assigned in the body, not as a parameter property: `--experimental-strip-types`
  // erases types and never emits code, so a parameter property throws at LOAD
  // time while `tsc --noEmit` stays green. Same trap as ProviderFailure.
  readonly cause_: string;

  constructor(message: string, cause: string) {
    super(message);
    this.cause_ = cause;
    this.name = 'KeyStoreUnavailable';
  }
}

/**
 * Run PowerShell with bytes in and bytes out, over stdio only.
 *
 * Base64 travels on stdin and stdout rather than argv because a command line is
 * visible to every process on the machine that can list processes -- `Get-Process`
 * or a task manager would show a wrapped key as plain text in the arguments
 * column. stdin is not visible that way.
 *
 * -NonInteractive so a prompt can never hang the daemon at boot; -NoProfile so a
 * user profile cannot change the behaviour of a security primitive.
 */
async function powershell(script: string, stdin: string): Promise<string> {
  const r = await runHelper(
    'powershell',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
    stdin,
    'DPAPI',
  );
  if (r.code !== 0) {
    // `code === null` means killed by a signal -- which is how the timeout
    // surfaces. Distinct message so a stall does not read as a refusal.
    const why = r.code === null ? 'killed (timed out or terminated)' : `exited ${String(r.code)}`;
    throw new KeyStoreUnavailable(`DPAPI helper ${why}`, r.err.trim().slice(0, 300));
  }
  return r.out.trim();
}

/** What one run of a helper program produced. `code === null`: killed (the timeout). */
export interface HelperResult {
  readonly code: number | null;
  readonly out: string;
  readonly err: string;
}

/** Runs a helper with bytes on stdin; the seam a test replaces. */
export type HelperRunner = (cmd: string, args: readonly string[], stdin: string) => Promise<HelperResult>;

/**
 * Spawn one helper (powershell for DPAPI, /usr/bin/security for the macOS
 * Keychain) and collect its output. A secret only ever travels on stdin or
 * stdout, never in `args` -- see `powershell` above for why.
 */
async function runHelper(cmd: string, args: readonly string[], stdin: string, label: string): Promise<HelperResult> {
  return await new Promise<HelperResult>((resolve, reject) => {
    const ps = spawn(
      cmd,
      [...args],
      {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        // A HANG here is the worst outcome in this file: this runs inside
        // `start()`, before the server listens, so an `Add-Type` stuck behind a
        // cold profile or an antivirus filter driver would leave the daemon
        // booting forever with nothing printed. `-NonInteractive` rules out a
        // prompt but not a stall. A killed child arrives below as `code === null`
        // and is reported like any other refusal.
        timeout: 15_000,
        killSignal: 'SIGKILL',
      },
    );

    let out = '';
    let err = '';
    ps.stdout.setEncoding('utf8');
    ps.stderr.setEncoding('utf8');
    ps.stdout.on('data', (c: string) => {
      out += c;
    });
    ps.stderr.on('data', (c: string) => {
      err += c;
    });

    // A spawn failure (PowerShell absent, blocked by policy) arrives as 'error',
    // not as a non-zero exit, and without this the promise would never settle --
    // the daemon would hang at boot rather than report the store unavailable.
    ps.on('error', (e) => {
      reject(new KeyStoreUnavailable(`cannot run ${cmd} for ${label}`, e.message));
    });

    ps.on('close', (code) => {
      resolve({ code, out, err });
    });

    // Writing to a child that died between spawn and this write emits EPIPE on
    // the STREAM, not on the child. Without a listener here that is an unhandled
    // 'error' event, which throws and takes the daemon down -- from the one code
    // path whose stated job is to report the store unavailable instead.
    ps.stdin.on('error', (e: Error) => {
      reject(new KeyStoreUnavailable(`cannot write to the ${label} helper`, e.message));
    });
    ps.stdin.end(stdin);
  });
}

// `[Console]::In.ReadToEnd()` rather than a parameter, so the payload arrives on
// stdin. `$ErrorActionPreference = 'Stop'` makes a .NET failure a non-zero exit
// instead of a warning followed by empty output that would parse as "no keys".
const PROTECT_SCRIPT =
  "$ErrorActionPreference='Stop';Add-Type -AssemblyName System.Security;" +
  "$b=[Convert]::FromBase64String([Console]::In.ReadToEnd().Trim());" +
  "[Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect($b,$null,'CurrentUser'))";

const UNPROTECT_SCRIPT =
  "$ErrorActionPreference='Stop';Add-Type -AssemblyName System.Security;" +
  "$b=[Convert]::FromBase64String([Console]::In.ReadToEnd().Trim());" +
  "[Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Unprotect($b,$null,'CurrentUser'))";

/** Wrap the data key so only this Windows user can unwrap it. */
async function dpapiProtect(raw: Buffer): Promise<string> {
  const b64 = await powershell(PROTECT_SCRIPT, raw.toString('base64'));
  if (b64 === '') throw new KeyStoreUnavailable('DPAPI returned nothing', 'empty stdout from Protect');
  return b64;
}

async function dpapiUnprotect(wrapped: string): Promise<Buffer> {
  if (wrapped.startsWith(KEYCHAIN_PREFIX)) {
    throw new KeyStoreUnavailable(
      'this store was written on a Mac',
      'this store was written on a Mac -- its key is in that Mac\'s keychain; move state/keys*.enc.json aside and type the keys in again here',
    );
  }
  const b64 = await powershell(UNPROTECT_SCRIPT, wrapped);
  if (b64 === '') throw new KeyStoreUnavailable('DPAPI returned nothing', 'empty stdout from Unprotect');
  return Buffer.from(b64, 'base64');
}

/**
 * How the data key is wrapped on this machine. DPAPI on Windows, the login
 * keychain on macOS; anywhere else there is no OS store to bind a key to, and
 * the store says so instead of inventing one (FAILS CLOSED, top of file).
 */
export interface KeyWrapper {
  protect(raw: Buffer): Promise<string>;
  unprotect(wrapped: string): Promise<Buffer>;
}

/**
 * macOS: one random 32-byte WRAPPING key lives in the person's login keychain
 * (service "Senka", account "credential-store"), and the data key is sealed
 * with it by AES-256-GCM. The envelope's `wrappedKey` is then
 * `kc1:<base64 iv|tag|ciphertext>` -- the prefix is what lets a store copied
 * between a Mac and a PC refuse by name instead of failing as "tampered".
 *
 * Why a wrapping key and not the data key itself in the keychain: both stores
 * (keys.enc.json and keys-cloud.enc.json) share one keychain item, as both
 * share one DPAPI user on Windows, and a store file stays self-describing.
 *
 * Every call goes through /usr/bin/security by absolute path. Items it creates
 * trust /usr/bin/security (`-T`), so a later read from the daemon -- which is
 * that same binary -- does not raise a keychain "allow access" dialog that a
 * daemon started at sign-in has no window to show. The secret is never an
 * argument: `security -i` reads its command line from STDIN, and
 * `find-generic-password -w` prints the value to STDOUT.
 *
 * Creating the item is race-free: `add-generic-password` without `-U` refuses
 * when the item exists, and the value used is always the one READ BACK
 * afterwards -- so two stores saving for the first time at once both end up
 * with whichever key landed first, never one each.
 */
export const KEYCHAIN_PREFIX = 'kc1:';
const SECURITY = '/usr/bin/security';
const KC_SERVICE = 'Senka';
const KC_ACCOUNT = 'credential-store';
/** `security`'s exit code for "The specified item could not be found in the keychain." */
const KC_NOT_FOUND = 44;

export function keychainWrapper(run: HelperRunner = (c, a, s) => runHelper(c, a, s, 'Keychain')): KeyWrapper {
  // One read per process: the wrapping key does not change under a running
  // daemon, and it keeps the keychain out of every save.
  let cached: Buffer | null = null;

  async function read(): Promise<Buffer | null> {
    const r = await run(SECURITY, ['find-generic-password', '-s', KC_SERVICE, '-a', KC_ACCOUNT, '-w'], '');
    if (r.code === KC_NOT_FOUND) return null;
    if (r.code !== 0) {
      const why = r.code === null ? 'killed (timed out or terminated)' : `exited ${String(r.code)}`;
      throw new KeyStoreUnavailable(`keychain read ${why}`, r.err.trim().slice(0, 300));
    }
    const key = Buffer.from(r.out.trim(), 'base64');
    // A value of the wrong size is someone else's item under our name, or a
    // truncated write -- never a key to seal with.
    if (key.length !== 32) throw new KeyStoreUnavailable('the Senka keychain item is not a 32-byte key', `got ${String(key.length)} bytes`);
    return key;
  }

  async function wrappingKey(create: boolean): Promise<Buffer> {
    if (cached !== null) return cached;
    let key = await read();
    if (key === null) {
      if (!create) {
        // Not "gone for good": `security` also answers 44 when the login
        // keychain is not in the search list (a session without the GUI, a
        // keychain macOS reset or renamed). So the keys are kept and the
        // advice is to look first -- discarding them is the last step.
        throw new KeyStoreUnavailable(
          'the Senka item is missing from the login keychain',
          'the Senka item is missing from the login keychain Senka can see -- check that you are signed in at the Mac itself and that Keychain Access shows an item named "Senka" (`security list-keychains` lists what is searched); only if it is really gone, move state/keys*.enc.json aside and type the keys in again',
        );
      }
      const fresh = randomBytes(32).toString('base64');
      // base64 has no spaces or quotes, so the one line needs no escaping. The
      // exit code of `security -i` does not report the inner command's outcome;
      // the read below is the verdict.
      await run(SECURITY, ['-i'], `add-generic-password -s ${KC_SERVICE} -a ${KC_ACCOUNT} -T ${SECURITY} -w ${fresh}\n`);
      key = await read();
      if (key === null) throw new KeyStoreUnavailable('could not create the Senka keychain item', 'the item is absent after adding it -- is the login keychain locked?');
    }
    cached = key;
    return key;
  }

  return {
    async protect(raw: Buffer): Promise<string> {
      const k = await wrappingKey(true);
      const iv = randomBytes(12);
      const c = createCipheriv('aes-256-gcm', k, iv);
      const ct = Buffer.concat([c.update(raw), c.final()]);
      return KEYCHAIN_PREFIX + Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64');
    },
    async unprotect(wrapped: string): Promise<Buffer> {
      if (!wrapped.startsWith(KEYCHAIN_PREFIX)) {
        throw new KeyStoreUnavailable(
          'this store was written on Windows',
          'this store was written on Windows -- its key is bound to that PC\'s account (DPAPI); move state/keys*.enc.json aside and type the keys in again on this Mac',
        );
      }
      const k = await wrappingKey(false);
      const b = Buffer.from(wrapped.slice(KEYCHAIN_PREFIX.length), 'base64');
      if (b.length < 12 + 16 + 1) throw new KeyStoreUnavailable('the wrapped key is truncated', `${String(b.length)} bytes`);
      const d = createDecipheriv('aes-256-gcm', k, b.subarray(0, 12));
      d.setAuthTag(b.subarray(12, 28));
      try {
        return Buffer.concat([d.update(b.subarray(28)), d.final()]);
      } catch (e) {
        // GCM refuses: the keychain item was replaced since this store was written.
        throw new KeyStoreUnavailable('the wrapped key does not open with the keychain\'s key', e instanceof Error ? e.message : String(e));
      }
    },
  };
}

const dpapiWrapper: KeyWrapper = { protect: dpapiProtect, unprotect: dpapiUnprotect };

function unsupportedWrapper(platform: string): KeyWrapper {
  const no = async (): Promise<never> => {
    throw new KeyStoreUnavailable(`no credential store on ${platform}`, 'typed keys need Windows (DPAPI), macOS (Keychain), or SENKA_KEY_FILE naming a 0600 key file outside state/; keys from the environment still work');
  };
  return { protect: no, unprotect: no };
}

/**
 * Linux (a server, a container): no login keychain and no DPAPI, so the
 * wrapping key is a 32-byte file the operator NAMES in `SENKA_KEY_FILE` --
 * outside `state/`, owned by the daemon's user, mode 0600 (for a container: a
 * mounted secret). The data key is sealed with it exactly as on macOS, under
 * the prefix `lf1:`.
 *
 * Opt-in, never a default: without `SENKA_KEY_FILE` the store still refuses
 * (FAILS CLOSED, top of file). A file key is weaker than an OS store -- anyone
 * who can read that file as this user opens the store -- and saying so is the
 * operator's choice, not something Senka assumes on a machine it knows nothing
 * about. What it does keep: a copied `keys.enc.json` alone opens nothing, and
 * no value ever lands in the clear on disk.
 *
 * The file is refused when other users can read or write it, when it is not
 * exactly 32 bytes once decoded, or when the path is relative (a relative path
 * moves with the daemon's working folder and would quietly mint a second key).
 * Created race-free: `wx` refuses when it exists, and the key used is always
 * the one read back, as with the keychain.
 */
export const KEYFILE_PREFIX = 'lf1:';

export interface KeyFileOps {
  read(path: string): Promise<string | null>;
  /** Creates the file with mode 0600, refusing (EEXIST) when it exists. */
  create(path: string, content: string): Promise<void>;
  /** Permission bits, or null where they mean nothing (Windows). */
  mode(path: string): Promise<number | null>;
}

const realKeyFileOps: KeyFileOps = {
  async read(path) {
    try {
      return await readFile(path, 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw new KeyStoreUnavailable('cannot read SENKA_KEY_FILE', e instanceof Error ? e.message : String(e));
    }
  },
  async create(path, content) {
    // Written whole under a private name, then hard-linked into place: link()
    // is atomic and refuses (EEXIST) when the name exists, so a second process
    // never reads a half-written key -- `wx` straight onto the name would let
    // it read an empty file between open and write.
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const tmp = `${path}.${randomBytes(6).toString('hex')}.tmp`;
    await writeFile(tmp, content, { flag: 'wx', mode: 0o600 });
    try {
      await link(tmp, path);
    } finally {
      // A leftover is a 0600 copy of the same key beside it -- no wider
      // exposure than the key file itself, so it does not fail the save.
      await unlink(tmp).catch(() => undefined);
    }
  },
  async mode(path) {
    if (process.platform === 'win32') return null;
    return (await stat(path)).mode & 0o777;
  },
};

export function keyFileWrapper(path: string, ops: KeyFileOps = realKeyFileOps): KeyWrapper {
  let cached: Buffer | null = null;
  const where = `SENKA_KEY_FILE (${path})`;

  async function read(): Promise<Buffer | null> {
    const text = await ops.read(path);
    if (text === null) return null;
    const m = await ops.mode(path);
    if (m !== null && (m & 0o077) !== 0) {
      throw new KeyStoreUnavailable(`${where} is readable by other users`, `mode is ${m.toString(8)}; run chmod 600 on it -- a key file others can read protects nothing`);
    }
    const key = Buffer.from(text.trim(), 'base64');
    if (key.length !== 32) throw new KeyStoreUnavailable(`${where} is not a 32-byte key`, `got ${String(key.length)} bytes`);
    return key;
  }

  async function wrappingKey(create: boolean): Promise<Buffer> {
    if (cached !== null) return cached;
    if (!path.startsWith('/') && !/^[A-Za-z]:[\\/]/.test(path)) {
      throw new KeyStoreUnavailable('SENKA_KEY_FILE must be an absolute path', `got "${path}"`);
    }
    let key = await read();
    if (key === null) {
      if (!create) {
        throw new KeyStoreUnavailable(
          `${where} is missing`,
          `${where} is missing, so the saved keys cannot be opened -- restore that file (it is the only key to them); only if it is really gone, move state/keys*.enc.json aside and type the keys in again`,
        );
      }
      try {
        await ops.create(path, randomBytes(32).toString('base64') + '\n');
      } catch (e) {
        // EEXIST: another store created it first -- read theirs below.
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') {
          throw new KeyStoreUnavailable(`cannot create ${where}`, e instanceof Error ? e.message : String(e));
        }
      }
      key = await read();
      if (key === null) throw new KeyStoreUnavailable(`could not create ${where}`, 'the file is absent after writing it');
    }
    cached = key;
    return key;
  }

  return {
    async protect(raw: Buffer): Promise<string> {
      const k = await wrappingKey(true);
      const iv = randomBytes(12);
      const c = createCipheriv('aes-256-gcm', k, iv);
      const ct = Buffer.concat([c.update(raw), c.final()]);
      return KEYFILE_PREFIX + Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64');
    },
    async unprotect(wrapped: string): Promise<Buffer> {
      if (!wrapped.startsWith(KEYFILE_PREFIX)) {
        const from = wrapped.startsWith(KEYCHAIN_PREFIX) ? 'a Mac (Keychain)' : 'Windows (DPAPI)';
        throw new KeyStoreUnavailable(
          `this store was written on ${from}`,
          `this store was written on ${from} -- its key is bound to that machine; move state/keys*.enc.json aside and type the keys in again here`,
        );
      }
      const k = await wrappingKey(false);
      const b = Buffer.from(wrapped.slice(KEYFILE_PREFIX.length), 'base64');
      if (b.length < 12 + 16 + 1) throw new KeyStoreUnavailable('the wrapped key is truncated', `${String(b.length)} bytes`);
      const d = createDecipheriv('aes-256-gcm', k, b.subarray(0, 12));
      d.setAuthTag(b.subarray(12, 28));
      try {
        return Buffer.concat([d.update(b.subarray(28)), d.final()]);
      } catch (e) {
        throw new KeyStoreUnavailable(`the wrapped key does not open with ${where}`, e instanceof Error ? e.message : String(e));
      }
    },
  };
}

let darwinWrapper: KeyWrapper | null = null;
const fileWrappers = new Map<string, KeyWrapper>();

/**
 * The wrapper for this OS. Exported for tests; the daemon never picks one itself.
 * Anywhere but Windows and macOS, `SENKA_KEY_FILE` (an absolute path) turns on
 * the file key above; without it the store refuses, as it always has.
 */
export function wrapperFor(platform: string = process.platform, env: NodeJS.ProcessEnv = process.env): KeyWrapper {
  if (platform === 'win32') return dpapiWrapper;
  if (platform === 'darwin') return (darwinWrapper ??= keychainWrapper());
  const file = env['SENKA_KEY_FILE']?.trim() ?? '';
  if (file !== '') {
    let w = fileWrappers.get(file);
    if (w === undefined) fileWrappers.set(file, (w = keyFileWrapper(file)));
    return w;
  }
  return unsupportedWrapper(platform);
}

/**
 * The seam the rest of the daemon talks to.
 *
 * Deliberately small: get one value by name, set one, delete one, list the
 * names. Everything about encryption, DPAPI and file layout stays inside, so the
 * codec can be replaced (a different OS, a hardware token) without any caller
 * changing -- and so there is exactly one place to audit.
 */
export class KeyStore {
  private readonly file: string;
  /** Decrypted, in this process only. Never copied into process.env. */
  private entries: Map<string, Entry> = new Map();
  private dataKey: Buffer | null = null;
  private loaded = false;

  /**
   * How the store failed to open, or null. Held rather than thrown from the
   * constructor: a daemon that cannot open the store must still start and still
   * serve providers whose keys come from the environment -- and must be able to
   * TELL the operator why the typed-key feature is unavailable. Throwing at boot
   * would take the whole daemon down over an optional feature.
   */
  private unavailable: string | null = null;

  /**
   * `fileName` lets a second store sit beside the provider keys without
   * mixing into them (cloud.ts keeps its sign-in in `keys-cloud.enc.json`).
   * Any name must start with `keys` so policy.ts's `state/keys*` pattern
   * denies it to workers the day it is created.
   */
  private readonly wrapper: KeyWrapper;

  constructor(stateRoot: string, fileName = 'keys.enc.json', wrapper: KeyWrapper = wrapperFor()) {
    if (!/^keys[\w.-]*\.json$/.test(fileName)) throw new Error(`a key store file must be named keys*.json, not ${fileName}`);
    this.file = join(stateRoot, fileName);
    this.wrapper = wrapper;
  }

  /** Why the store is unusable, in words fit for the UI, or null when it is fine. */
  reason(): string | null {
    return this.unavailable;
  }

  /**
   * Read and decrypt, once. Safe to call repeatedly.
   *
   * A missing file is an EMPTY store, not an error: that is the state on a fresh
   * machine, and treating it as a failure would report "store broken" to every
   * operator who has not yet typed a key.
   */
  async load(): Promise<void> {
    // RETRIES after a failure, and re-reads when the file changed underneath.
    //
    // An earlier version latched `loaded` before doing any work, so the first
    // call's outcome was final for the life of the process. Two ways that bit:
    // a transient DPAPI failure at boot (a GPO refresh, AV touching
    // powershell.exe) disabled typed keys until a restart with nothing saying
    // so; and a store file appearing after boot was never picked up, leaving
    // providers `no-key` with no error anywhere. Both read to an operator as
    // "the feature does not work", which is the silent-failure shape this
    // codebase refuses everywhere else.
    if (this.loaded && this.unavailable === null) return;
    this.unavailable = null;

    let raw: string;
    try {
      raw = await readFile(this.file, 'utf8');
    } catch (e) {
      const code = (e as { code?: string }).code;
      if (code === 'ENOENT') {
        // A fresh machine: empty and correct, and NOT latched as loaded. A file
        // that appears later -- a restored backup, or another instance's write
        // -- must be picked up by the next refresh. Latching here made an
        // arrived store invisible, with the providers reporting no-key and no
        // error anywhere to explain it.
        return;
      }
      this.unavailable = `cannot read ${this.file}: ${String(code ?? 'unknown error')}`;
      return;
    }

    try {
      const env = JSON.parse(raw) as Envelope;
      if (env.version !== 1) {
        // Refuse rather than attempt: a wrong codec would either throw here or,
        // worse, produce plausible garbage that reads as an empty store.
        this.unavailable = `keys.enc.json is version ${String(env.version)}, this build understands 1`;
        return;
      }

      const key = await this.wrapper.unprotect(env.wrappedKey);
      const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(env.iv, 'base64'));
      decipher.setAuthTag(Buffer.from(env.tag, 'base64'));
      const plain = Buffer.concat([decipher.update(Buffer.from(env.data, 'base64')), decipher.final()]);

      const map = JSON.parse(plain.toString('utf8')) as Record<string, Entry>;
      this.entries = new Map(Object.entries(map));
      this.dataKey = key;
      // Set only on a clean pass, so a failure above leaves the next refresh
      // free to try again.
      this.loaded = true;
    } catch (e) {
      // GCM's final() throws on a tampered or truncated file. Reported as such
      // rather than as an empty store, because "someone edited this" and "you
      // have saved no keys" must never look the same.
      const why = e instanceof KeyStoreUnavailable ? e.cause_ : e instanceof Error ? e.message : String(e);
      this.unavailable = `cannot open the credential store: ${why}`;
    }
  }

  /**
   * The value for a name, or null.
   *
   * Returns null both when the name is absent and when the store never opened,
   * so a caller falling back to `process.env` behaves identically in both cases.
   */
  get(name: string): string | null {
    return this.entries.get(name)?.value ?? null;
  }

  /** Every stored name with when it was written. Never a value. */
  list(): readonly KeyRecord[] {
    return [...this.entries.entries()]
      .map(([name, e]) => ({ name, setAt: e.setAt }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  /** Whether a name is held, for a UI that shows presence without showing content. */
  has(name: string): boolean {
    return this.entries.has(name);
  }

  /** Every stored value, for registering with the log redactor. Callers must not persist these. */
  values(): readonly string[] {
    return [...this.entries.values()].map((e) => e.value);
  }

  /**
   * Store one key by name.
   *
   * Refuses an empty value rather than storing it: an empty string would make
   * `resolveKeyName` report the provider ready and then fail on first use with
   * an auth error, which reads as a revoked key rather than as a blank field.
   */
  async set(name: string, value: string): Promise<void> {
    await this.setMany(new Map([[name, value]]));
  }

  /** Publish the whole selection only after its single atomic save succeeds. */
  async setMany(values: ReadonlyMap<string, string>): Promise<void> {
    await this.update((entries) => {
      for (const [name, value] of values) {
        if (name.trim() === '') throw new Error('a key needs a name');
        if (value === '') throw new Error('a key needs a value; to remove one, delete it');
        entries.set(name.trim(), { value, setAt: new Date().toISOString() });
      }
      return values.size > 0;
    });
  }

  /** Remove one name. Absent is not an error -- the caller wanted it gone, and it is. */
  async delete(name: string): Promise<boolean> {
    return this.update((entries) => entries.delete(name));
  }

  // Serialize snapshot writes so a concurrent edit cannot publish a stale copy.
  private pending = Promise.resolve();

  private update(change: (entries: Map<string, Entry>) => boolean): Promise<boolean> {
    const result = this.pending.then(async () => {
      await this.load();
      if (this.unavailable !== null) {
        throw new KeyStoreUnavailable('the credential store is unavailable', this.unavailable);
      }
      const entries = new Map(this.entries);
      if (!change(entries)) return false;
      await this.save(entries);
      this.entries = entries;
      return true;
    });
    this.pending = result.then(() => undefined, () => undefined);
    return result;
  }

  /**
   * Encrypt and write.
   *
   * Written to a temporary file and renamed, because rename is atomic on the
   * same volume: a crash mid-write leaves the previous store intact rather than
   * a half-written envelope that GCM would then refuse to open, taking every
   * saved key with it. The JSONL store next door takes append-only for the same
   * reason; a small file that is rewritten whole needs this instead.
   */
  private async save(entries: ReadonlyMap<string, Entry>): Promise<void> {
    await mkdir(dirname(this.file), { recursive: true });

    // Created on first save, then reused: a new data key every write would mean
    // a DPAPI spawn per keystroke-save, and the wrapped key is what DPAPI guards.
    if (this.dataKey === null) this.dataKey = randomBytes(32);
    const wrappedKey = await this.wrapper.protect(this.dataKey);

    const map: Record<string, Entry> = {};
    for (const [k, v] of entries) map[k] = v;

    // A fresh nonce per write. Reusing one with the same key breaks GCM
    // completely -- not "weakens", breaks.
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.dataKey, iv);
    const data = Buffer.concat([cipher.update(Buffer.from(JSON.stringify(map), 'utf8')), cipher.final()]);

    const env: Envelope = {
      version: 1,
      wrappedKey,
      iv: iv.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
      data: data.toString('base64'),
    };

    const tmp = `${this.file}.${randomBytes(6).toString('hex')}.tmp`;
    // 0o600: on Windows this is advisory, but the file is inside state/ which is
    // gitignored, and on any POSIX port it is the difference that matters.
    await writeFile(tmp, JSON.stringify(env), { encoding: 'utf8', mode: 0o600 });
    await rename(tmp, this.file);
  }
}

/**
 * Compare two secrets without leaking which byte differed.
 *
 * Exported for callers that must check a supplied key against a stored one.
 * Length is compared first and separately: `timingSafeEqual` THROWS on a length
 * mismatch rather than returning false, which would turn a wrong-length guess
 * into a 500 instead of a refusal. Mirrors `sameSecret` in auth.ts.
 */
export function sameKey(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}
