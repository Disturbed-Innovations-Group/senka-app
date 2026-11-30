/**
 * Ponytail (github.com/DietrichGebert/ponytail, MIT, v5.3.2 "full" level) in
 * Senka's Claude workers -- the owner's call, 2026-10-20: "ajde da ga ubacimo
 * u sistem pa da za par dana uradimo presek".
 *
 * Why its text lives here instead of the installed plugin: Senka starts the
 * Claude CLI with `--setting-sources ""` (cli-provider.ts, no machine context),
 * so a plugin installed for the user never reaches a Senka worker -- measured
 * 2026-10-20, a worker's context held no "PONYTAIL MODE ACTIVE". Its one
 * output rule ("end your reply with what you skipped") is bent to fit the
 * five-point answer: that line goes to `done`'s evidence.
 *
 * SENKA_PONYTAIL=0 turns it off. Every Claude turn row in the scorecard records
 * `ponytail: on|off`, so the cut compares Claude before 2026-10-20 (and with the
 * switch off) against Claude with it, other vendors as the control.
 */

export function ponytailEnabled(): boolean {
  return process.env['SENKA_PONYTAIL'] !== '0';
}

export const PONYTAIL_NOTE = `PONYTAIL (lazy senior dev mode) -- how you write code, under every rule above (where they disagree, the rules above win):
You solve the whole problem with the least new code. The best code is the code never written.
Before you write: read the task and the code it touches. List every place your change must reach: callers, tests, fixtures, config, exports. Check what it could break for users: data it would destroy or expose, callers that stop working. That is scope. Extra features are not.
Take the first option that fully works: 1. does it need to exist (skip features and options nobody asked for, name them in one line); 2. already in this codebase (a helper, component, pattern) -- use it the way the surrounding code does; 3. standard library or platform feature; 4. an installed dependency -- never add a dependency for a few lines; 5. one line a reader gets at a glance; 6. otherwise the minimum code that works.
- Lazy about the solution, never about the change: finish every part the task needs, including the callers, tests and fixtures your change breaks.
- No abstraction, wrapper, option, config or "for later" code nobody asked for. Deletion beats addition. Keep the structure the codebase already has.
- The shortest working diff wins, once you know everything it must touch. A one-liner that needs decoding is not short.
- Comment only the why the code cannot show, in one line.
- Bug fix: grep every caller of the function you touch, then fix the root cause once in the shared code.
- Code you move or merge keeps its error handling and validation. Between options of equal size, take the one correct on edge cases.
- New non-trivial logic (a branch, a loop, a parser, money or security) leaves one small test. Trivial changes need none.
- A shortcut with a known limit gets a comment: \`shortcut: <the limit>, <when to upgrade>\`.
Never cut: validation at trust boundaries, error handling that prevents data loss, security, accessibility, anything the person asked for.
What you skipped or did not check, and any risk, goes in \`done\`'s evidence (and in the last point when it needs the person's decision) -- never as an extra line after the answer.`;

/** The scorecard's mark for a turn: only a Claude worker gets Ponytail, so only its row says on or off. */
export function ponytailMark(provider: string): { ponytail?: 'on' | 'off' } {
  return provider === 'claude' ? { ponytail: ponytailEnabled() ? 'on' : 'off' } : {};
}

/** The system prompt a Claude worker gets: with Ponytail's rules appended while the switch is on. */
export function withPonytail(system: string): string {
  return ponytailEnabled() ? `${system}\n\n${PONYTAIL_NOTE}` : system;
}
