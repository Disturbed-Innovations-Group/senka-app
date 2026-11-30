/**
 * A worker that tells the person the session is "read-only" when nothing was refused.
 *
 * Measured 2026-11-23: GPT (Codex live) said "ova sesija je samo za čitanje"
 * 81 times in 8 sessions without one refused write; when it later tried,
 * `edit` went through. Its own Codex sandbox is read-only by design, and the
 * model took that for the whole of Senka. Sent back once per run, so it tries.
 */
import type { Message } from './providers.ts';

// About its own session and unquoted: a quoted „samo za čitanje“ is someone reporting the phrase, not claiming it.
const CLAIM = /(?:sesij\w*|pristup\w*|dozvol\w*|fajlov\w*|folder\w*|radni\s+prostor|radnik|session|filesystem|workspace|sandbox|access)[^.\n„"“]{0,60}?(?<![„"“'‘])(?:samo\s+za\s+[čc]itanje|read[- ]only)|nemam\s+(?:dozvol\w*|pristup\w*)\s+(?:za\s+)?(?:upis|izmen\w*|pisanj\w*)|no write (?:access|permission)/i;
/** A tool answer that really turned a write away. */
const REFUSAL = /Refused by policy|refused by the owner|permission denied|EACCES|EPERM|read-only file system/i;

/** The claim, when the text makes it and no tool answer in the conversation refused anything; else null. */
export function falseReadOnlyClaim(text: string, messages: readonly Message[]): string | null {
  const m = CLAIM.exec(text);
  if (m === null) return null;
  const refused = messages.some((x) => x.role === 'tool' && typeof x.content === 'string' && REFUSAL.test(x.content));
  return refused ? null : m[0];
}

export function readOnlyClaimMessage(hit: string): string {
  return (
    `NOT DONE. You told the person "${hit}", but no tool of this session refused a write. ` +
    "Only your OWN built-in tools are locked (by design); Senka's tools -- edit, write, bash -- CAN change files. " +
    'Do the change the person asked for now with them. Tell the person something is blocked only after one of those calls was actually refused, and quote the refusal.'
  );
}
