/**
 * A shell command must never wait for input nobody will type.
 *
 * Measured 2026-10-27 (session a02dede9, Kimi): seven database queries in a
 * row each hung the full 10-minute shell limit -- 70 of 88 minutes -- because
 * psql got an EMPTY address, fell back to localhost and asked for a password.
 * Closing stdin (proc.ts) does not help: on Windows psql reads the password
 * from the console (CONIN$), and the worker's shell has a hidden one. The
 * worker saw only "timed out" and tried again. Two ways in were measured:
 *   - `bash .scratch/q.sh` with the URL variable unset (no secrets wrapper);
 *   - `secrets.ps1 run -- psql "$env:URL"`: bash expands `$env` to nothing
 *     inside double quotes before PowerShell ever sees the command.
 *
 * Applied by the bash tool (tools.ts) for every worker, whatever the model.
 */

/**
 * Prepended to every bash command. psql and pg_dump become functions --
 * exported, so a script the command runs (`bash q.sh`) gets them too -- that
 * refuse to start without a database address and otherwise run with `-w`
 * (never prompt for a password: fail at once instead).
 */
export const SHELL_PREAMBLE = [
  '__senka_pg() { local t="$1"; shift; local a has=',
  '  [ -n "${PGHOST:-}${PGSERVICE:-}" ] && has=1',
  '  for a in "$@"; do case "$a" in *://*|*host=*|-h|-h?*|--host|--host=*|--help|-\\?|-V|--version) has=1;; esac; done',
  '  if [ -z "$has" ]; then echo "senka: $t was not run: it got no database address. The variable that should hold the URL is probably empty, and $t would fall back to localhost and wait for a password nobody types. Check that variable (for a local server pass -h localhost)." >&2; return 2; fi',
  '  command "$t" -w "$@"; }',
  'psql() { __senka_pg psql "$@"; }; pg_dump() { __senka_pg pg_dump "$@"; }; pg_dumpall() { __senka_pg pg_dumpall "$@"; }',
  'export -f __senka_pg psql pg_dump pg_dumpall',
  // A server that does not answer fails in seconds; git never prompts in a hidden window.
  'export PGCONNECT_TIMEOUT="${PGCONNECT_TIMEOUT:-20}" GIT_TERMINAL_PROMPT=0',
  '',
].join('\n');

/** An interactive database client: a hang there is a prompt, never real work. */
export const DB_CLIENT = /\b(psql|mysql|mariadb|sqlcmd|mongosh|redis-cli)\b/i;

/** The limit for a command that runs a database client (DEFAULT_BASH_TIMEOUT_MS is 10 min). */
export const DB_TIMEOUT_MS = 60_000;

/** What a timeout tells the worker, so it is not read as a passing glitch. */
export const TIMEOUT_HINT =
  'A command still running at its limit is almost always waiting for input nobody will type (a password, a confirmation, a pager) ' +
  'or for a server that does not answer, or it is a recursive search walking a huge tree (grep -r over folders full of node_modules or repo copies -- ' +
  'piping through `grep -v node_modules` filters the output, not the walk): use the grep tool (it skips node_modules, .git and dist) on one narrow folder, ' +
  'or add --exclude-dir=node_modules. Work that really takes longer (a probe of every model, a full build or test suite) belongs in bg_start, ' +
  'then bg_wait or bg_output -- bash cannot run it in the background. If it was a chain of quick look-ups, the machine is probably overloaded: ' +
  'split it into separate calls and put `timeout 60` before each slow part (also inside `$(...)`). ' +
  'Do not run it again unchanged: the same kind of command at its limit twice ends this run.';

/** Told to every worker, and again inside every Playbook (knowledge.ts), whatever the Playbook's own text says. */
export const LONG_WORK_RULE =
  'Anything that may take more than a few minutes -- a proof, a full test or type-check run, a build, an install, a download, a render, a long script, waiting for a merge -- ' +
  'starts with bg_start from the first try, never in bash: a background job has no time limit and lives through a restart of Senka. ' +
  'Wait for it with bg_wait (no pattern, timeoutSec up to 600), as many times as it takes, and read its exit code: anything but 0 is a failure. ' +
  'A bash command still running after ten minutes is not stopped: it moves to the background and you get its id. Never start the same job twice.';

/** What a worker is told when its command passed the limit and goes on in the background (background.ts `adopt`). */
export const handedOverText = (id: string, limitMs: number): string =>
  `Still running after ${Math.round(limitMs / 1000)} s and NOT stopped: it goes on in the background as ${id}. It has no result yet. Do not start it again. ` +
  `Wait for it with bg_wait (id ${id}, no pattern, timeoutSec up to 600), again if needed, and read its exit code: anything but 0 is a failure. ` +
  'If it is not real work but waits for input nobody will type or for a server that does not answer, or walks a huge folder tree, end it with bg_stop. ' +
  'Next time start work this long with bg_start: that also lives through a restart of Senka, this one does not.';

/**
 * Claude Code's own Bash tool takes `run_in_background`; Senka's bash does not.
 * Measured 2026-10-28 (session dd26a8f9, Kimi): a model-probe asked for it,
 * the flag was dropped, and the call sat out the full 10-minute limit a second
 * time, which ended the run. Refused before running instead.
 */
export const NO_BACKGROUND_FLAG =
  'Refused before running: Senka\'s bash has no run_in_background -- it would run in the foreground and stop at the 10-minute limit. ' +
  'Start it with bg_start (same command), then read it with bg_wait or bg_output.';

/** Bodies of `<<'EOF'` / `<<"EOF"` heredocs: bash expands nothing inside them. */
function withoutQuotedHeredocs(cmd: string): string {
  return cmd.replace(/<<-?\s*(['"])(\w+)\1[^\n]*\n[\s\S]*?(?:^|\n)\s*\2\s*(?:\n|$)/g, '\n');
}

/** Whether `$env:` appears where bash expands it: outside single quotes, unescaped. */
function bashEatsEnv(cmd: string): boolean {
  const s = withoutQuotedHeredocs(cmd);
  let single = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '\\' && !single) { i++; continue; }
    if (c === "'") { single = !single; continue; }
    if (!single && c === '$' && /^\$env:\w/i.test(s.slice(i, i + 6))) return true;
  }
  return false;
}

/** A PowerShell route (secrets.ps1 run, powershell -Command) that reaches psql natively. */
const PS_ROUTE = /secrets\.ps1["']?\s+run\b|\b(?:powershell|pwsh)(?:\.exe)?\b[^|;&\n]*\s-(?:c|command)\b/i;
const PG_CLIENT = /\b(psql|pg_dump|pg_dumpall)\b/;
const NO_PASSWORD = /(?:^|\s)(?:-w|--no-password)(?=\s|$)/;

/**
 * Why a command would wait for a password, decided BEFORE it runs; null when
 * it would not. Only the two shapes the shell functions above cannot reach.
 */
export function promptRefusal(cmd: string): string | null {
  if (bashEatsEnv(cmd)) {
    return (
      'Refused before running: this command has $env:NAME where bash expands it, so bash replaces $env with nothing before PowerShell sees it ' +
      '(a database URL becomes ":NAME" and psql waits for a password). Write it in single quotes (\'$env:NAME\') so PowerShell expands it, or use ${NAME} for a bash variable.'
    );
  }
  const route = PS_ROUTE.exec(cmd);
  if (route !== null) {
    const rest = cmd.slice(route.index);
    if (PG_CLIENT.test(rest) && !NO_PASSWORD.test(rest)) {
      return (
        'Refused before running: psql started through PowerShell is not covered by Senka\'s no-password guard, so a missing password would make it wait ' +
        'for one nobody types. Add -w (never prompt) to the psql call and run it again.'
      );
    }
  }
  return null;
}
