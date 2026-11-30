/**
 * Does an answer end on a promise the run cannot keep?
 *
 * Ported from `~/.claude/hooks/no-silent-stop.ps1`, the Stop hook Claude Code
 * runs on this machine. The owner wrote that hook because the RULE alone failed:
 * a session wrote "next: phase 2" and ended its answer, and the owner waited
 * 15-20 minutes for a message that could never arrive (measured 2026-09-11).
 * A run does not exist between the person's messages -- there is no thread
 * waiting, no timer -- so "I'll let you know" is, at the end of a run, always
 * untrue.
 *
 * Senka had the same hole in a wider form: a worker that answers in prose, with
 * no tool call, ends the loop as `done` (agent-loop.ts). Nothing read the words.
 *
 * Pure: text in, the matched phrase (or null) out. The loop decides what to do
 * with it, which keeps this testable without a provider.
 */

/**
 * Serbian letters folded to ASCII before matching, as the hook does. The phrase
 * list stays plain ASCII so this file cannot be broken by an encoding
 * round-trip -- the failure that once silenced the PowerShell original.
 */
function fold(s: string): string {
  return s
    .replace(/[ćč]/g, 'c')
    .replace(/[ĆČ]/g, 'C')
    .replace(/š/g, 's')
    .replace(/Š/g, 'S')
    .replace(/ž/g, 'z')
    .replace(/Ž/g, 'Z')
    .replace(/đ/g, 'dj')
    .replace(/Đ/g, 'Dj')
    .toLowerCase();
}

/**
 * A quotation is not a promise.
 *
 * Measured on the hook itself (2026-09-12): a report explaining WHICH phrases
 * are caught contained them as examples, and a finished answer was blocked.
 * Code, table rows, block quotes and short quoted phrases are removed first.
 */
function stripQuoted(s: string): string {
  return s
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`]*`/g, ' ')
    .replace(/^\s*\|.*$/gm, ' ')
    .replace(/^\s*>.*$/gm, ' ')
    .replace(/["“”„][^"“”„]{0,80}["“”„]/g, ' ')
    .replace(/'[^'\n]{0,80}'/g, ' ');
}

/**
 * Phrases that promise work after the answer ends. Same four families as the
 * hook: "I'll report back", deferral to the next message, the person used as a
 * timer, and waiting on background work. English equivalents added because
 * Senka's workers answer in either language.
 */
const PROMISES: readonly string[] = [
  // Serbian, from no-silent-stop.ps1
  'javicu', 'javljam kad', 'javim kad',
  'cekam da', 'sacekacu', 'saceka', 'cekamo',
  'kad zavrsi', 'kad prodje', 'kad bude gotov',
  'praticu', 'pratim pa',
  'u toku je', 'radi u pozadini pa',
  'sledecoj poruci', 'sledecem odgovoru', 'sledeci odgovor',
  'u sledecoj', 'nastavljam u sledec', 'nastavicu u sledec',
  'krecem od koraka', 'pocinjem u sledec', 'radim u sledec',
  'cim mi kazes', 'kad mi kazes', 'kad mi javis', 'javi mi kad',
  'kad ta sesija zavrsi', 'kad se lock oslobodi', 'kad se brava oslobodi',
  'kad dodje red', 'kad red dodje', 'pokreni ti',
  'cekam ishod', 'cekam rezultat', 'cekam da radnik', 'cekam merge',
  'cekam da zavrsi', 'radnik je krenuo', 'sada cekam', 'sad cekam',
  'sledece je', 'sledeci korak je',
  // English equivalents
  "i'll let you know", 'i will let you know', "i'll report back", 'i will report back',
  'in the next message', 'in my next message', 'in the next reply',
  'next i will', "next, i'll", "next i'll", 'the next step is',
  'once it finishes', 'when it finishes', 'let me know when',
  "i'm waiting for", 'i am waiting for', 'waiting for the result',
];

/**
 * The matched promise, or null when the answer does not promise later work.
 *
 * There is deliberately no list of "honest reasons to stop" that can excuse a
 * match. The hook had one, checked first, and it once let "queued, slot 4/4 ...
 * I'll merge as soon as you tell me" through because one permitted word ended
 * the check early. An honest stop contains no promise; if it contains one, the
 * promise is what the person reads.
 */
export function unkeptPromise(text: string): string | null {
  const flat = fold(stripQuoted(text));
  for (const p of PROMISES) {
    if (flat.includes(p)) return p;
  }
  return null;
}

/** What the model is told when its prose ending is refused. */
export function promiseRefusal(hit: string): string {
  return [
    `Your answer ended on a promise that cannot be kept after this run ends ("${hit}").`,
    'This run does not exist between the person\'s messages: nothing waits, nothing reports back later.',
    'Do ONE of these now:',
    '  1. Do that step now, in this run, then call `done`.',
    '  2. Hand it to the queue with `submit_merge` (or the repo\'s job queue), then call `done` saying so.',
    '  3. If neither is possible, call `done` and say plainly that you stopped and what you need.',
  ].join('\n');
}
