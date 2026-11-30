/**
 * A tool answer that no retry, re-read or re-plan can change (owner, 2026-11-23: "ako ne
 * uradi, da odmah stane i kaže ne mogu zbog toga i toga"). Measured on session 7424775f,
 * 2026-11-23: Stvorio refused a free trim with `no_price` and the session went back to
 * its plan 22 times over two hours.
 *
 * Narrow on purpose: only answers that SAY they are final. A guess here ends correct work.
 */

/** The first line of an answer that is final; a Copilot room starts its report with it, so the session that sent the request stops too. */
export const BLOCKER_PREFIX = 'BLOCKED: ';

const NO_PRICE = /has no server price before it runs, so it cannot run under a Senka budget|"code"\s*:\s*"no_price"/;

/**
 * The reason, when `text` (an MCP tool's answer) is a final blocker; null otherwise.
 * The price refusal counts only on a call that FAILED: a log or a file that quotes it is not one.
 */
export function knownBlocker(text: string, failed: boolean): string | null {
  for (const line of text.split('\n')) {
    const at = line.indexOf(BLOCKER_PREFIX);
    // At the start of a line, or after the error wrapper ("ERROR: BLOCKED: ...").
    if (at !== -1 && /^\s*(?:ERROR:\s*)?(?:\w+ Copilot \w+:\s*)?$/.test(line.slice(0, at))) {
      const why = line.slice(at + BLOCKER_PREFIX.length).trim();
      if (why !== '') return why;
    }
  }
  const m = failed ? NO_PRICE.exec(text) : null;
  if (m === null) return null;
  const line = text.split('\n').find((l) => NO_PRICE.test(l)) ?? m[0];
  return line.trim().replace(/^ERROR:\s*/, '').slice(0, 400);
}

/** What the person reads when a run stops on one. */
export function blockerReport(tool: string, why: string, lang: string | undefined): string {
  return lang === 'sr'
    ? `Stala sam odmah: ${tool} je vratio prepreku koju ponovni pokušaj ne menja, pa nisam nastavila u krug. Razlog: ${why}`
    : `Stopped at once: ${tool} returned a blocker no retry changes, so the run did not go round again. Reason: ${why}`;
}
