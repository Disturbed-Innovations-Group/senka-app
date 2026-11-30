/**
 * One round-trip through this machine's credential store, for the installer's
 * summary: seal 32 random bytes with the OS wrapper (Keychain on a Mac, DPAPI
 * on Windows), open them again, compare. Prints "ok" or "FAILED: <reason>" and
 * exits 0 / 1.
 *
 * Why the installer runs it: the Mac codec speaks a protocol to
 * /usr/bin/security that the tests can only check against a stand-in. Run on a
 * real Mac at install time, a broken keychain shows up in the summary table --
 * not at the person's first typed key as an error they cannot interpret.
 *
 * It creates the real wrapping key when there is none (the one the store will
 * use anyway) and deletes nothing.
 *
 * Usage: node --experimental-strip-types scripts/check-keystore.ts
 */
import { randomBytes } from 'node:crypto';

import { KeyStoreUnavailable, wrapperFor } from '../src/keys.ts';

try {
  const w = wrapperFor();
  const raw = randomBytes(32);
  const back = await w.unprotect(await w.protect(raw));
  if (!back.equals(raw)) {
    console.log('FAILED: the store opened a different value than it sealed');
    process.exit(1);
  }
  console.log('ok');
} catch (e) {
  const why = e instanceof KeyStoreUnavailable ? `${e.message} (${e.cause_})` : e instanceof Error ? e.message : String(e);
  console.log(`FAILED: ${why}`);
  process.exit(1);
}
