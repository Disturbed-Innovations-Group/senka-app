/**
 * "Ne razumem" gets a different answer (owner, 2026-12-18). Measured in session e151bb41:
 * the person said he did not understand and to make the pictures, and got the same answer again.
 */

const plain = (s: string): string => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

/** The person says the last answer did not reach him. */
export function isConfused(text: string): boolean {
  return /\bne (?:razum|kapir|shvat)|\bnije mi jasn|\bsta (?:ti )?(?:to )?znaci\b|\bdon'?t (?:understand|get it)|\bdo not understand|\bwhat does (?:that|this|it) mean|\bnot clear to me/.test(plain(text));
}

/** The person (also) asks for the work itself. */
export function asksToMake(text: string): boolean {
  return /\b(?:generisi|napravi|uradi|zavrsi|probaj|pokusaj|nastavi|popravi|izvedi|pokreni|doradi|generate|make|finish|try again|do it|continue|fix)/.test(plain(text));
}

export function confusedNote(text: string): string {
  return [
    'THE PERSON DID NOT UNDERSTAND YOUR LAST ANSWER. Do not repeat it or reword it point by point.',
    'Explain it in at most three short everyday sentences; for this answer that replaces the six points. No technical words, no word the person asked about. When it is about a picture, save a copy with the wrong places circled in your downloads folder and show it.',
    asksToMake(text)
      ? 'He also asks for the work: DO it now and report the result. An explanation alone is not an answer.'
      : 'Ask him something only when the decision is really his.',
  ].join('\n');
}

const words = (s: string): Set<string> => new Set(plain(s).replace(/<!--[\s\S]*?-->/g, ' ').match(/[\p{L}\p{N}]{3,}/gu) ?? []);

/** The same answer again: nearly all words shared, both ways. Short answers ("Gotovo.") never count. */
export function sameAnswer(a: string, b: string): boolean {
  const x = words(a);
  const y = words(b);
  if (Math.min(x.size, y.size) < 12) return false;
  const both = [...x].filter((w) => y.has(w)).length;
  return both / (x.size + y.size - both) >= 0.7;
}

export const SAME_ANSWER =
  'NOT DONE. This is the answer the person already got, and he wrote again because it did not help. Do what his LAST message asks. If something stops you, say in new, plain words what was tried, where it stopped and what the best result so far is. Then call done again.';
