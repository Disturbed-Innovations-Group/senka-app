/**
 * Is this run circling?
 *
 * The loop already ends the one loop that is a FACT: the identical calls,
 * with identical arguments, five times in a row (agent-loop.ts REPEAT_LIMIT).
 * A worker that is stuck rarely looks like that. Measured on a stalled run:
 * one file read with `read`, then `cat`, then `sed -n '10,40p'`, then
 * `grep -A5` -- four different calls, the same unchanged bytes, over and over;
 * or a scratch script written as `scratch1.cjs`, `scratch2.cjs`, ... and each
 * run into the same "require is not defined in ES module scope". Every call
 * differs, so the identical-call guard never fires, and without a step ceiling
 * (removed 2026-09-22, see LoopOutcome) the run goes on until someone looks.
 *
 * So this watches three signals, each a COUNT of something that happened --
 * never a model's opinion of whether the run "looks like it is going
 * anywhere" (the paused status that tried that was removed the day it came):
 *
 *   READ_CHURN          one file, UNCHANGED (same size and mtime), read again
 *                       and again by any means. Nudge at 8, fail at 12.
 *   SAME_SHAPE_FAILURE  one failure, the same once numbers, paths and quoted
 *                       names are set aside, with no durable change since it
 *                       first came. Nudge at 5, fail at 8.
 *   NO_DURABLE_PROGRESS 40 steps or 20 minutes without a durable change, in a
 *                       run that wrote something or failed something. The
 *                       OWNER is told (once, again at 120 steps). It never
 *                       ends the run: a long quiet stretch is not proof.
 *
 * Durable is what would survive the session: a tracked file changed
 * (work-probe.ts `changedTracked`), a commit, a plan step marked done. An
 * untracked scratch file is not -- it is exactly what circling produces.
 *
 * Pure, no I/O, like stop-promise.ts: the loop measures (paths, stats, git),
 * this counts. Testable without a provider, a disk or a clock.
 */

import { readOnlyShell } from './work-probe.ts';
import { statements } from './outside-paths.ts';

/** One file a call read, as the loop measured it. */
export interface FileRead {
  /** Canonical absolute path (worktree.ts `canonicalPath`). */
  readonly path: string;
  /** `size:mtime` when it was read: a change to the file is a new print. */
  readonly print: string;
  /**
   * The lines the call showed, 1-based and inclusive, when the command names
   * them (`sed -n '10,40p'`, `head -n 50`); absent means the whole file.
   *
   * Paging through a long file in twelve disjoint windows is reading, not
   * circling -- only a window that OVERLAPS one already shown counts again.
   * The stalled run this was measured on re-read one function through
   * `sed -n 1635,1675p`, `1628,1670p`, `1643,1671p`: overlapping every time.
   */
  readonly range?: readonly [number, number];
  /**
   * What a search asked of the file (`grep` tool: pattern and glob). A search
   * shows the lines that match, not the file: twelve DIFFERENT names looked up
   * in one long component is finding one's way, measured 2026-10-02 as the
   * likely half of a run ended on a 4 182-line file. Only the same question
   * asked again counts again. A shell `grep`/`rg` (or a chain of them) counts the
   * same way, by its pattern (readQuery). Absent for every other kind of read.
   */
  readonly query?: string;
  /** The call that read it: a fold forgets only the reads whose results it dropped (onFold). */
  readonly callId?: string;
}

/**
 * What the loop should do after a step. At most one of each; `fail` wins.
 * `nudge` goes back to the model, `notify` to the owner, `fail` ends the run.
 */
export interface StallVerdict {
  readonly nudge?: string;
  readonly fail?: string;
  readonly notify?: string;
}

/** Programs that RUN something; a proof word after one of them is a proof run. */
const RUNNERS = new Set([
  'npm', 'pnpm', 'yarn', 'bun', 'npx', 'node', 'deno', 'tsc', 'vitest', 'jest', 'mocha', 'pytest',
  'cargo', 'go', 'make', 'dotnet', 'powershell', 'pwsh', 'bash', 'sh',
]);
const PROOF_WORD = /proof|\btests?\b|--test\b|vitest|jest|pytest|\bbuild\b|typecheck|\btsc\b|\blint\b|\bcheck\b|\bvet\b/i;

/**
 * A shell command that runs a proof, test suite, build or typecheck: judged by
 * the program in command position, so `grep -rn proof scripts/` or
 * `cat test/fixture.json` finding nothing is a failed read, not a failing proof.
 * `cd dir && ...` prefixes are skipped; any segment of a chain may be the run.
 */
export function isProofCommand(cmd: string): boolean {
  return cmd.split(/&&|\|\||[;|\n]/).some((seg) => {
    const first = (seg.trim().split(/\s+/)[0] ?? '').replace(/^.*[\\/]/, '').replace(/\.(exe|cmd)$/i, '').toLowerCase();
    return RUNNERS.has(first) && PROOF_WORD.test(seg);
  });
}

/**
 * The run a failed result belongs to, or undefined when it is not a failed
 * proof/test/build run. One run counts ONCE however often it is waited on
 * (silent-failure review, 2026-10-10: a fail-fast wait, then a re-wait on the
 * same process, made one flaky proof read as two). A wait that never reached a
 * process -- an unknown id, a bad pattern -- carries no `<id>: ` head and is not one.
 */
export function failedRunKey(name: string, input: Readonly<Record<string, unknown>>, ok: boolean, text: string, callId: string): string | undefined {
  // bg_output answers ok -- it read the output -- but a run that ended
  // non-zero is headed `<id>: the process ended: exited with code N`
  // (background.ts). The same key as bg_wait: one run counts once, however it
  // was read (TODO -312). Only the head counts, never a line inside the output.
  if (name === 'bg_output') {
    const id = typeof input['id'] === 'string' ? input['id'] : '';
    return id !== '' && text.startsWith(`${id}: the process ended: exited with code `) ? `bg:${id}` : undefined;
  }
  if (ok) return undefined;
  const cmd = typeof input['command'] === 'string' ? input['command'] : '';
  if (name === 'bg_wait') {
    const id = typeof input['id'] === 'string' ? input['id'] : '';
    return id !== '' && text.includes(`${id}: `) ? `bg:${id}` : undefined;
  }
  // A bg_start that exited non-zero at once is a run that already failed.
  if (name === 'bash' || name === 'bg_start') return isProofCommand(cmd) ? `${name}:${callId}` : undefined;
  return undefined;
}

/** Counts since the last durable change; see StallGuard.snapshot. */
export interface StallSnapshot {
  readonly failuresQuiet: number;
  /** Distinct proof/test/build runs that failed (failedRunKey, onRunFailed). */
  readonly commandFailuresQuiet: number;
  readonly stepsQuiet: number;
  readonly quietMs: number;
  /** How many times the owner has been told the run may be stuck (0, 1, 2). */
  readonly notified: number;
}

export interface StallLimits {
  readonly readNudge: number;
  readonly readFail: number;
  readonly failureNudge: number;
  readonly failureFail: number;
  /** A shell command killed at its time limit, the same way: no nudge first (no-prompt.ts). */
  readonly timeoutFail: number;
  /** The same, by DIFFERENT commands (commandKind): a slow machine, not one stuck command. */
  readonly timeoutAnyFail: number;
  readonly quietSteps: number;
  readonly quietMs: number;
  readonly quietAgainSteps: number;
}

export const STALL_LIMITS: StallLimits = {
  readNudge: 8,
  readFail: 12,
  failureNudge: 5,
  failureFail: 8,
  timeoutFail: 2,
  timeoutAnyFail: 4,
  quietSteps: 40,
  quietMs: 20 * 60_000,
  quietAgainSteps: 120,
};

/** The bash tool's own words for a command killed at its limit (proc.ts killedMessage); bg_wait says "s", not "ms". */
const TIMED_OUT = /^(?:ERROR:\s*)?timed out after \d+ ms/;

/** Segments that only set the scene: never what a command hung on. */
const SCENERY = /^(?:$|[#"')\]}]|(?:cd|date|echo|printf|export|set|true|for|case|done|fi|esac|test|\[)(?=\s|$))/;

/**
 * The first program a shell command really runs (`grep`, `ls`, `powershell`):
 * what makes two commands killed at their limit the SAME command again. `cd`,
 * `date`, `echo`, assignments and loop words before it are set aside.
 * shortcut: names the first program, not the one that hung; a chain is judged
 * by its opening. Read the hung process from the killed tree if that misjudges.
 */
export function commandKind(cmd: string): string {
  for (const part of cmd.split(/&&|\|\||\$\(|[;|\n]/)) {
    const seg = part
      .trim()
      .replace(/^(?:(?:do|then|else|if|while|until|time|!)\s+)+/, '')
      .replace(/^(?:\w+=(?:"[^"]*"|'[^']*'|\S*)\s*)+/, '')
      .replace(/^timeout\s+(?:-k\s+\S+\s+|-\S+\s+)*\S+\s+/, '');
    if (SCENERY.test(seg)) continue;
    return (seg.split(/\s+/)[0] ?? '').replace(/^.*[\\/]/, '').replace(/\.(exe|cmd)$/i, '').toLowerCase();
  }
  return '';
}

/** The sentence every nudge ends with: one concrete way out, never "try harder". */
const WAY_OUT =
  'State in one sentence what you are changing and why the last attempt failed, then change it with `edit` on the file itself. ' +
  'If BRANCH STATE shows the work already committed, say so and call `done`.';

/**
 * Said with a re-read nudge only: the commonest reason a model re-reads one
 * file is that the part it needs was never in what `read` showed it.
 */
const READ_WAY_ON =
  'If the part you need was not in what you were shown, do not read the whole file again: ' +
  '`grep` for the exact name to get its line number, then `read` with `offset` (and `limit`) at that line.';

/** Said instead when the re-reads were the same search asked again. */
const SEARCH_WAY_ON =
  'You have asked the same search of it again; the answer will not change. Use the line numbers it already gave you: ' +
  '`read` with `offset` at one of them, or search for a different name. ' +
  'If every answer shows the name only where it is used and never where it is defined, it is not defined in this file: ' +
  'write it with `edit`, or look in another file -- do not search this one for it again.';

/**
 * A failure's shape: its first two meaningful lines with the parts that vary
 * between attempts set aside -- quoted strings, absolute paths and URLs, hex
 * ids, numbers. `scratch3.cjs` and `scratch7.cjs` failing the same way are one
 * shape; "cannot find module" and "type error" are two.
 */
export function failureShape(text: string, noise: readonly string[] = []): string {
  const skip = new Set(noise);
  return text
    .split('\n')
    .map((l) => l.replace(/\r$/, '').trim())
    // Lines every failure carries whatever went wrong: the bash tool's own
    // `exit N` header and npm's `> pkg@1.0.0 test` banner. Kept, they would
    // make two different test failures one shape.
    .filter((l) => l !== '' && !skip.has(l) && !/^(?:ERROR:\s*)?exit -?\d+$/i.test(l) && !l.startsWith('> '))
    .slice(0, 2)
    .join('\n')
    .replace(/"[^"\n]*"|'[^'\n]*'|`[^`\n]*`/g, '<str>')
    .replace(/(?:file:\/\/\/?|[A-Za-z]:[\\/]|\/)[^\s:'"()<>,]*/g, '<path>')
    .replace(/\b0x[0-9a-f]+\b|\b[0-9a-f]{7,}\b/gi, '<hex>')
    // Numbers set aside -- but not an error CODE's: TS2322 and TS2345 are two
    // different failures, and so are E2BIG and EACCES.
    .replace(/(?<![A-Za-z\d])\d+/g, '<n>');
}

/**
 * A shell command that only prints parts of files: `readOnlyShell`, plus
 * `sed -n` without `-i` or a `w` command -- the commonest way a model pages
 * through a file, which `readOnlyShell` (rightly, for its own job) does not
 * list, since `sed` in general edits.
 */
export function readsFiles(cmd: string): boolean {
  if (readOnlyShell(cmd)) return true;
  const segments = statements(cmd).map((s) => s.trim()).filter((s) => s !== '');
  return (
    segments.length > 0 &&
    segments.every((s) => readOnlyShell(s) || (/^sed\s+-n\b/.test(s) && !/\s-i\b|\s--in-place\b|[>]|\bw\s/.test(s)))
  );
}

/** A shell word: quoted (a `\"` inside does not end it) or bare. */
const SHELL_WORD = /"((?:\\.|[^"\\])*)"|'([^']*)'|([^\s|&;<>]+)/g;

/** Programs that show none of a file's text: naming a file to one of them is not reading it. */
const SHOWS_NO_TEXT = /^(?:cd|echo|printf|true|test|\[|wc|ls|stat|file|find)(?=\s|$)/;

/** A command line split at `&&`, `||`, `;` and line ends outside quotes; a pipe stays whole. */
function pipelines(cmd: string): string[] {
  return (cmd.match(/(?:"(?:\\.|[^"\\])*"|'[^']*'|\\.|(?<!\|)\|(?!\|)|(?<!&)&(?!&)|[^|&;\r\n\\])+/g) ?? []).map((s) => s.trim()).filter((s) => s !== '');
}

/**
 * The separate looks inside one call, each to be asked for its own files,
 * window and search. `cd X && grep a f && sed -n '1,9p' f` is a search and a
 * window; taken as one it was neither, so it counted as the whole file, and
 * then every later look at the file was a "re-read" (session 76a8e907,
 * 2026-12-27: twelve different looks at a 21 187-line file ended a run).
 */
export function readParts(tool: string, input: Readonly<Record<string, unknown>>): ReadonlyArray<Readonly<Record<string, unknown>>> {
  if (tool !== 'bash') return [input];
  const cmd = typeof input['command'] === 'string' ? input['command'] : '';
  return readsFiles(cmd) ? pipelines(cmd).map((command) => ({ command })) : [];
}

/**
 * The paths a call may have READ, as the model wrote them (relative to the
 * work folder, or absolute). The loop stats each and keeps the ones that are
 * files, so a pattern or a flag that happens to be a word costs nothing.
 *
 * `read` and `grep` name theirs; a reading shell command (`cat f`,
 * `sed -n '10,40p' f`, `grep -A5 x f`) has its words taken, quotes removed.
 * A writing shell command reads nothing here: it is judged by what it changed.
 */
export function readTargets(tool: string, input: Readonly<Record<string, unknown>>): string[] {
  if (tool === 'read' || tool === 'grep') {
    const p = input['path'];
    return typeof p === 'string' && p !== '' ? [p] : [];
  }
  if (tool === 'read_many') {
    const ps = input['paths'];
    return Array.isArray(ps) ? ps.filter((p): p is string => typeof p === 'string' && p !== '').slice(0, 24) : [];
  }
  if (tool !== 'bash') return [];
  const cmd = typeof input['command'] === 'string' ? input['command'] : '';
  if (!readsFiles(cmd) || pipelines(cmd).every((s) => SHOWS_NO_TEXT.test(s))) return [];
  const out: string[] = [];
  for (const m of cmd.matchAll(SHELL_WORD)) {
    const word = m[1] ?? m[2] ?? m[3] ?? '';
    if (word === '' || word.startsWith('-') || /[*?$`]/.test(word)) continue;
    out.push(word);
    if (out.length >= 24) break;
  }
  return out;
}

/**
 * The window of lines a reading shell command shows, when it names one:
 * `sed -n 'A,Bp'` (or `Ap`), `head -n N` / `head -N`. Anything else -- `cat`,
 * `grep`, `tail`, the `read` tool -- is the whole file (undefined).
 */
export function readRange(tool: string, input: Readonly<Record<string, unknown>>): [number, number] | undefined {
  if (tool !== 'bash') return undefined;
  const cmd = typeof input['command'] === 'string' ? input['command'] : '';
  const sed = /\bsed\s+-n\s+['"]?(\d+)(?:,(\d+))?p['"]?/.exec(cmd);
  if (sed !== null) {
    const a = Number(sed[1]);
    const b = sed[2] !== undefined ? Number(sed[2]) : a;
    return [Math.min(a, b), Math.max(a, b)];
  }
  const head = /\bhead\s+(?:-n\s*|-)(\d+)\b/.exec(cmd);
  if (head !== null) return [1, Number(head[1])];
  return undefined;
}

/** The question a search call asked (see FileRead.query); undefined for everything else. */
export function readQuery(tool: string, input: Readonly<Record<string, unknown>>): string | undefined {
  if (tool === 'bash') return shellGrepQuery(typeof input['command'] === 'string' ? input['command'] : '');
  if (tool !== 'grep') return undefined;
  const pattern = typeof input['pattern'] === 'string' ? input['pattern'] : '';
  const glob = typeof input['glob'] === 'string' ? input['glob'] : '';
  return `${pattern}\u0000${glob}`;
}

/** grep/rg flags whose NEXT word is their value, not the pattern. */
const GREP_VALUE_FLAGS = new Set([
  // grep
  '-A', '-B', '-C', '--after-context', '--before-context', '--context', '-m', '--max-count',
  '-d', '--directories', '-D', '--devices', '--exclude', '--include', '--exclude-dir',
  // rg
  '-g', '--glob', '--iglob', '-t', '--type', '-T', '--type-not', '-E', '--encoding',
  '-M', '--max-columns', '-j', '--threads', '--color', '-r', '--replace',
]);

/**
 * The question of a shell search over files: `grep -n -A5 "name" src/a.ts`,
 * `rg name src`, or a chain made only of searches (`grep x a.ts; grep x b.js`,
 * `grep x a.ts | head -40`, `echo ---` between them). A chained search shows
 * matches, not the file: counted as a whole read, it made every later window
 * of that file a "re-read" -- measured 2026-10-26, two new windows of a
 * 13 000-line file ended a run. Undefined when any part reads otherwise
 * (`cat a | grep x` reads the file whole, `; sed -n` shows a window).
 *
 * One plain pattern is keyed like the `grep` tool's with no glob: the same
 * name asked through either tool is the same question asked again.
 */
function shellGrepQuery(cmd: string): string | undefined {
  if (!readsFiles(cmd)) return undefined;
  const asked: string[] = [];
  for (const seg of pipelines(cmd)) {
    const [search = '', ...filters] = statements(seg).map((s) => s.trim());
    if (filters.length === 0 && SHOWS_NO_TEXT.test(search)) continue;
    const one = grepPatterns(search);
    if (one === undefined) return undefined;
    asked.push(...one);
    for (const f of filters) {
      if (/^(?:head|tail|wc|sort|uniq|cut|sed\s+-n)\b/.test(f)) continue;
      // A second grep narrows the answer: part of the question.
      const narrowed = grepPatterns(f);
      if (narrowed === undefined) return undefined;
      asked.push(...narrowed.map((p) => `|${p}`));
    }
  }
  const unique = [...new Set(asked)];
  if (unique.length === 0) return undefined;
  if (unique.length === 1 && unique[0]!.startsWith('p:')) return `${unique[0]!.slice(2)}\u0000`;
  return `sh\u0000${unique.join('\u0000')}`;
}

/** The patterns one `grep`/`rg` command asks for; undefined when it is not one. */
function grepPatterns(cmd: string): string[] | undefined {
  const words = [...cmd.matchAll(SHELL_WORD)].map((m) => m[1] ?? m[2] ?? m[3] ?? '');
  if (!/^(?:grep|egrep|fgrep|rg)$/.test(words[0] ?? '')) return undefined;
  // Every pattern the command asks for: `-e a -e b` and `-e a -e c` are two
  // different questions. `-f FILE` reads its patterns from a file this cannot
  // see, so the file's name stands in for them.
  const asked: string[] = [];
  let positional: string | undefined;
  for (let i = 1; i < words.length; i++) {
    const w = words[i] ?? '';
    if (w === '-e' || w === '--regexp') {
      asked.push(`e:${words[++i] ?? ''}`);
    } else if (w === '-f' || w === '--file') {
      asked.push(`f:${words[++i] ?? ''}`);
    } else if (w.startsWith('--regexp=')) asked.push(`e:${w.slice('--regexp='.length)}`);
    else if (w.startsWith('--file=')) asked.push(`f:${w.slice('--file='.length)}`);
    else if (GREP_VALUE_FLAGS.has(w)) i++;
    else if (!w.startsWith('-') && positional === undefined) positional = w;
  }
  // With -e/-f, the first plain word is a path, not a pattern.
  if (asked.length > 0) return asked;
  return positional === undefined ? undefined : [`p:${positional}`];
}

/** Whether a window overlaps any already shown; a whole-file read overlaps everything. */
function overlaps(range: readonly [number, number] | undefined, seen: ReadonlyArray<readonly [number, number] | undefined>): boolean {
  if (range === undefined) return seen.length > 0;
  return seen.some((s) => s === undefined || (range[0] <= s[1] && s[0] <= range[1]));
}

export class StallGuard {
  private readonly limits: StallLimits;
  private readonly noise: readonly string[];
  private readonly reads = new Map<
    string,
    {
      print: string;
      count: number;
      nudged: boolean;
      /** Each window shown, with the call that showed it (onFold keeps the ones still in context). */
      ranges: Array<{ range: readonly [number, number] | undefined; call: string | undefined }>;
      queries: Array<{ query: string; call: string | undefined }>;
      /** The last re-read counted was a repeated search, so the nudge must not say "grep". */
      searched: boolean;
    }
  >();
  private readonly shapes = new Map<string, { count: number; nudged: boolean; sample: string; timeout: boolean; kinds: Map<string, number> }>();
  private stepsQuiet = 0;
  private quietSince: number;
  private failuresQuiet = 0;
  private readonly failedRuns = new Set<string>();
  private wrote = false;
  private notified = 0;
  /**
   * Set once a shell command's effect on the tree could not be measured (git
   * slow, no repository, the work folder unresolved). From then on this run
   * can be NUDGED but never ENDED: an edit made through the shell that the
   * probe could not see would otherwise read as "no durable change", and a
   * worker really landing work with `sed -i` would be killed for it.
   */
  private blind = false;

  constructor(now: number, limits: Partial<StallLimits> = {}, noise: readonly string[] = []) {
    this.limits = { ...STALL_LIMITS, ...limits };
    this.noise = noise;
    this.quietSince = now;
  }

  /**
   * The files one call read. One call counts once per file, and only when
   * NOTHING it showed of that file was new: a repeated search beside a new
   * window is still paging.
   */
  onCall(reads: readonly FileRead[]): void {
    for (const path of new Set(reads.map((r) => r.path))) {
      const parts = reads.filter((r) => r.path === path);
      const known = this.reads.get(path);
      const print = parts[0]!.print;
      // A search showed matches, not a window: it overlaps no later read.
      const ranges = parts.filter((r) => r.query === undefined).map((r) => ({ range: r.range, call: r.callId }));
      const queries = parts.flatMap((r) => (r.query === undefined ? [] : [{ query: r.query, call: r.callId }]));
      // A new print is a changed file: whatever was read before is not what
      // is there now, so re-reading it is looking, not circling.
      if (known === undefined || known.print !== print) {
        this.reads.set(path, { print, count: 1, nudged: false, ranges, queries, searched: false });
        continue;
      }
      // A new question of the same file is searching, and a new, disjoint
      // window of it is paging: neither is a re-read.
      const shown = known.ranges.map((k) => k.range);
      if (queries.every((q) => known.queries.some((k) => k.query === q.query)) && ranges.every((w) => overlaps(w.range, shown))) {
        known.count++;
        known.searched = ranges.length === 0;
      }
      // Kept even when repeated: its call id is what a later fold looks for.
      // Bounded: a long read-only run pages many windows between resets.
      known.ranges = [...known.ranges, ...ranges].slice(-64);
      known.queries = [...known.queries, ...queries].slice(-64);
    }
  }

  /**
   * A proof, test, build or typecheck run failed (failedRunKey, or the `done`
   * gate's own proof). Those failing are what the owner's "fails twice, stop"
   * rule is about, unlike a missing file the model can fix. Counted once per key.
   */
  onRunFailed(key: string): void {
    this.failedRuns.add(key);
  }

  /** One tool result, with the shell command behind it when there was one. Only failures are counted. */
  onResult(ok: boolean, text: string, command = ''): void {
    if (ok) return;
    this.failuresQuiet++;
    const shape = failureShape(text, this.noise);
    if (shape === '') return;
    const kind = commandKind(command);
    const known = this.shapes.get(shape);
    if (known === undefined) {
      // The same two lines the shape is made of, as they first read.
      const said = text
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l !== '' && !this.noise.includes(l))
        .slice(0, 2)
        .join(' / ');
      this.shapes.set(shape, { count: 1, nudged: false, sample: said.length > 240 ? `${said.slice(0, 240)}...` : said, timeout: TIMED_OUT.test(text), kinds: new Map([[kind, 1]]) });
    } else {
      known.count++;
      known.kinds.set(kind, (known.kinds.get(kind) ?? 0) + 1);
    }
  }

  /**
   * The context was folded: a window whose result the fold dropped is no
   * longer in front of the model, so reading it again is new to it. A window
   * whose result survived (its call id is in `kept`) still counts, and so do
   * the counts themselves -- circling inside one context still ends the run.
   * Measured 2026-10-26: a run paging a 13 063-line file was ended at
   * "12 re-reads" while five folds had dropped the windows it re-read.
   *
   * A warning is an ordinary message the fold may drop while the reads it
   * warned about survive: unless `stillSaid` finds it in what is left, it is
   * given again at the next step, so the ending is never the first word left.
   */
  onFold(kept: ReadonlySet<string>, stillSaid: (text: string) => boolean = () => false): void {
    const live = (k: { call: string | undefined }): boolean => k.call !== undefined && kept.has(k.call);
    for (const [path, r] of this.reads) {
      r.ranges = r.ranges.filter(live);
      r.queries = r.queries.filter(live);
      if (r.nudged && !stillSaid(`STALL CHECK FROM SENKA: you have read ${path} `)) r.nudged = false;
    }
    for (const s of this.shapes.values()) {
      if (s.nudged && !stillSaid(`no tracked file has changed since it first appeared: ${s.sample}`)) s.nudged = false;
    }
  }

  /** A writing call's effect could not be measured: see `blind`. Sticky for the run. */
  onUnmeasured(): void {
    this.blind = true;
  }

  /** The run changed a file (any file, tracked or not): quiet stretches then say so. */
  onWrote(): void {
    this.wrote = true;
  }

  /**
   * Something durable happened. Every count starts over: a run that is
   * landing work is not stalled, whatever it read or failed on the way.
   * (Reads start over too -- a worker re-reading its spec between real edits
   * is working from it, not circling on it.)
   */
  onDurable(now: number): void {
    this.reads.clear();
    this.shapes.clear();
    this.stepsQuiet = 0;
    this.quietSince = now;
    this.failuresQuiet = 0;
    this.failedRuns.clear();
    this.notified = 0;
  }

  /**
   * What the loop has measured since the last durable change, for a judge that
   * must not take the model's word for being stuck (owner-tools.ts judgeQuestion).
   */
  snapshot(now: number): StallSnapshot {
    return {
      failuresQuiet: this.failuresQuiet,
      commandFailuresQuiet: this.failedRuns.size,
      stepsQuiet: this.stepsQuiet,
      quietMs: now - this.quietSince,
      notified: this.notified,
    };
  }

  /** Called once per step, after its calls. */
  tick(now: number): StallVerdict {
    this.stepsQuiet++;
    const L = this.limits;
    let nudge: string | undefined;

    for (const [path, r] of this.reads) {
      if (r.count >= L.readFail && !this.blind) {
        return {
          fail:
            `Ended by the stall check: ${path} was read ${r.count} times without changing in between, ` +
            `after being told at ${L.readNudge}. The run was circling on one unchanged file rather than working.`,
        };
      }
      if (nudge === undefined && r.count >= L.readNudge && !r.nudged) {
        r.nudged = true;
        nudge =
          `STALL CHECK FROM SENKA: you have read ${path} ${r.count} times and it has not changed since the first of them. ` +
          `Reading it again will not show anything new; at ${L.readFail} reads this run is ended.\n` +
          `${r.searched ? SEARCH_WAY_ON : READ_WAY_ON}\n${WAY_OUT}`;
      }
    }

    for (const s of this.shapes.values()) {
      // Not disarmed by `blind`: a command killed at its limit landed nothing, measured or not.
      // The shape alone is not the same command: a killed one is headed by the first line it printed, so any two
      // that open with `date` share it (ba919010: a `find` and an `ls`, 76 min apart, on a machine at 100% CPU).
      if (s.timeout && (Math.max(...s.kinds.values()) >= L.timeoutFail || s.count >= L.timeoutAnyFail)) {
        return {
          fail:
            // One kind, not one command: two different trees can be behind it (b73b4511: two whole-disk grep -r).
            `Ended by the stall check: commands ran into their time limit ${s.count} times with no durable change in between -- ` +
            `each was waiting for something that never came (typed input such as a password, a server) or walking a tree too big to finish ` +
            `(grep -r over node_modules or many repo copies), or the machine was too busy to finish it; another such call would end the same way: ${s.sample}`,
        };
      }
      if (s.count >= L.failureFail && !this.blind) {
        return {
          fail:
            `Ended by the stall check: the same failure came back ${s.count} times with no durable change in between ` +
            `(no tracked file changed, no commit, no plan step done): ${s.sample}`,
        };
      }
      if (nudge === undefined && s.count >= L.failureNudge && !s.nudged) {
        s.nudged = true;
        nudge =
          `STALL CHECK FROM SENKA: the same failure has come back ${s.count} times and no tracked file has changed since it first appeared: ${s.sample}\n` +
          `Another attempt of the same kind will fail the same way; at ${L.failureFail} this run is ended.\n${WAY_OUT}`;
      }
    }

    // The owner is told; the run is not touched. A pure-read run (research,
    // review) is quiet by nature and says nothing.
    let notify: string | undefined;
    const minutes = Math.round((now - this.quietSince) / 60_000);
    const active = this.wrote || this.failuresQuiet > 0;
    if (active && this.notified === 0 && (this.stepsQuiet >= L.quietSteps || now - this.quietSince >= L.quietMs)) {
      this.notified = 1;
      notify = `no durable progress for ${this.stepsQuiet} steps (${minutes} min): no tracked file changed, no commit, no plan step done; ${this.failuresQuiet} failed call(s) meanwhile -- the session may be stuck`;
    } else if (active && this.notified === 1 && this.stepsQuiet >= L.quietAgainSteps) {
      this.notified = 2;
      notify = `still no durable progress after ${this.stepsQuiet} steps (${minutes} min); ${this.failuresQuiet} failed call(s) meanwhile -- the session may be stuck`;
    }

    return { ...(nudge !== undefined ? { nudge } : {}), ...(notify !== undefined ? { notify } : {}) };
  }
}
