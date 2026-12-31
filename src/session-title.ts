import type { Record_ } from './state.ts';

/**
 * Titles that mean "nobody named this".
 *
 * Both are defaults the daemon itself wrote: `untitled` is the fallback in the
 * create route, `session` is what the web panel sent before it had an input.
 * Measured across 45 live logs on 2026-09-20: 14 `untitled`, 6 `session`.
 *
 * Hand-typed names stay untouched even when they are terse. `par-1` and
 * `crash2` were chosen by a human and are not this function's business --
 * replacing them would be a second, unasked-for behaviour hiding inside a
 * fallback.
 */
const DEFAULT_TITLES: ReadonlySet<string> = new Set(['', 'untitled', 'session']);

/**
 * Is this a title nobody chose -- the daemon's own placeholders?
 *
 * Used where the daemon must not treat a default as a name: a Playbook click
 * that sends no title is named after the Playbook, not left "session" or
 * "untitled". A missing or non-string value is a default too -- it names
 * nothing.
 */
export function isDefaultTitle(title: unknown): boolean {
  return typeof title !== 'string' || DEFAULT_TITLES.has(title.trim());
}

/** How much of a first message reads as a name rather than a paragraph. */
const MAX = 48;

/** The longest task line that still reads beside a name in the header. */
export const TASK_MAX = 120;

export interface ResolvedTitle {
  readonly title: string;
  /**
   * True when the title was derived from the conversation and has never been
   * saved. The panel shows these differently and offers to keep them; a
   * derived name that looked stored would be a name nobody could correct.
   */
  readonly derived: boolean;
}

/**
 * What to show for a session whose title is still a default.
 *
 * Derivation happens at READ time and writes nothing: a name inferred from the
 * first message is a guess, and a guess that silently persists is indis-
 * tinguishable from one a human chose. Clicking it in the panel is what turns
 * it into a stored title.
 *
 * Deliberately no model call. This runs on every status poll, for every
 * session in the rail; a provider request here would add cost and a failure
 * mode to a label.
 */
export function resolveTitle(stored: string, records: readonly Record_[]): ResolvedTitle {
  return resolveTitleFrom(stored, firstSaid(records));
}

/**
 * The first thing the person said in a session: typed, else spoken in voice
 * mode (owner, 2026-12-31: a talk with no session open opens one, named after
 * its first sentence). What Senka said never names a session.
 */
export function firstSaid(records: readonly Record_[]): string | undefined {
  const first = records.find((r) => r.t === 'user') ?? records.find((r) => r.t === 'voice' && r.role === 'user');
  return first?.t === 'user' || first?.t === 'voice' ? first.text : undefined;
}

/**
 * Coerce a value the log CLAIMS is a string.
 *
 * `Store.load` parses each line and casts it to `Record_` without validating,
 * so a hand-edited or truncated log can put a number, an object or null where
 * a title or a message belongs. Measured: before this guard existed, one such
 * row threw inside the status route and the whole poll returned 500 -- which
 * the panel renders as "daemon unreachable" while the daemon is healthy.
 *
 * A name is cosmetic. Nothing about it is worth taking the session rail down.
 */
const asText = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

/**
 * The same rule, for callers that already hold the first message.
 *
 * `Store.list()` reads every log in full and hands back that one line, so the
 * status poll resolves 45 names without opening 45 files a second time.
 */
export function resolveTitleFrom(stored: unknown, firstMessage?: unknown): ResolvedTitle {
  // A non-string title is a corrupt log, not a name. Treated as empty so the
  // row falls through to derivation instead of throwing.
  const title = asText(stored) ?? '';
  if (!DEFAULT_TITLES.has(title.trim())) return { title, derived: false };

  const text = asText(firstMessage);
  if (text === undefined) return { title, derived: false };

  const derived = firstLine(text);
  // An empty or whitespace-only first message derives nothing. Falling back to
  // the stored default keeps the rail honest instead of showing a blank row.
  return derived === '' ? { title, derived: false } : { title: derived, derived: true };
}

/**
 * The first non-empty line of a message, shortened to fit a rail.
 *
 * Cuts on a word boundary where there is one in range, because a name ending
 * mid-word reads as broken rather than truncated. The ellipsis is a single
 * character, not three dots, so the cap is a character count a reader can
 * verify against what they see.
 */
function firstLine(text: string): string {
  const line = text.split('\n').map((l) => l.trim()).find((l) => l !== '') ?? '';
  if (line.length <= MAX) return line;

  const cut = line.slice(0, MAX);
  const space = cut.lastIndexOf(' ');
  // Only prefer the word boundary when it is not so early that the name loses
  // its meaning; below half the budget, a clean cut says more than one word.
  return `${space > MAX / 2 ? cut.slice(0, space) : cut}…`.trim();
}

/** The longest name that still reads as a label in a list. */
export const TITLE_MAX = 80;

/**
 * A name a session may actually be given, or the reason it may not.
 *
 * One function because there are now TWO ways to rename a session -- the
 * panel's pencil, and the model's `rename_session` tool -- and two copies of
 * the same three rules is how they drift apart. A tool that accepted a
 * newline the route rejects would write a record that splits one JSONL line
 * into two, and the second half is an unparseable line in an otherwise good
 * transcript.
 *
 * Returns the TRIMMED name on success, so callers cannot accidentally store
 * the untrimmed one they were handed.
 */
export function validateTitle(raw: unknown): { ok: true; title: string } | { ok: false; error: string } {
  const title = typeof raw === 'string' ? raw.trim() : '';

  if (title === '') return { ok: false, error: 'a session needs a name' };
  // Bounded because it is rendered in a list and written into a log that
  // stays readable by eye.
  if (title.length > TITLE_MAX) {
    return { ok: false, error: `that name is too long (${TITLE_MAX} max)` };
  }
  // Newlines would split one JSONL record into two.
  if (/[\r\n]/.test(title)) return { ok: false, error: 'a name cannot contain line breaks' };

  return { ok: true, title };
}

/**
 * Has a PERSON already named this session?
 *
 * A rename record carries `by` only when someone other than the owner wrote
 * it -- the route omits the field for the owner, and the tool sets
 * `by: 'model'`. So an owner rename is one with no `by`, and that name is not
 * the model's to replace: a worker asked to "name it something better" would
 * otherwise overwrite a label the person chose and is scanning the list by.
 *
 * Only the LAST rename is consulted, matching the replay in state.ts: an owner
 * name followed by nothing is protected, and an owner who renames after the
 * model simply takes the name back.
 */

/**
 * A task line a rename may carry, or the reason it may not. Same rules as
 * the title, looser cap: a header line can be longer than a rail label.
 *
 * An absent or empty task is VALID and means 'keep what is there' -- the
 * caller passes undefined and the stored description survives.
 */
export function validateTask(value: unknown): { ok: true; task: string | undefined } | { ok: false; error: string } {
  if (value === undefined || value === null) return { ok: true, task: undefined };
  if (typeof value !== 'string') return { ok: false, error: 'task must be text' };
  const task = value.trim();
  if (task === '') return { ok: true, task: undefined };
  if (task.includes('\n')) return { ok: false, error: 'the task is one line, not a paragraph' };
  if (task.length > TASK_MAX) return { ok: false, error: `the task is ${task.length} characters; the most a header line can hold is ${TASK_MAX}` };
  return { ok: true, task };
}

export function ownerNamed(records: readonly Record_[]): string | null {
  for (let i = records.length - 1; i >= 0; i--) {
    const r = records[i];
    if (r?.t !== 'rename') continue;
    return r.by === undefined ? r.title : null;
  }
  return null;
}

/**
 * The tool that lets a worker name the session it is running in.
 *
 * Offered only when the caller supplies a way to store the name, exactly like
 * `delegate`: a delegated sub-task runs without that callback, so it cannot
 * relabel the parent session -- enforced by the tool list rather than by a
 * sentence in a prompt.
 *
 * It exists because a model asked to name a session had NO tool that could,
 * and answered that it had done so anyway. Measured 2026-09-20: 46 session
 * logs, exactly one rename record in any of them, and that one written from
 * the panel's pencil button. The fabrication is closed by giving the claim
 * something real to be about, not by telling the model not to make it.
 */
export const RENAME_TOOL = {
  name: 'rename_session',
  description:
    'Give THIS session a name, shown in the list of sessions, and one line saying what the work IS. Call this yourself, without being asked, as soon as you understand what the work is -- the person keeps many sessions open and finds them by this name. Senka may already have set a provisional name; replace it whenever you can name the work better. The name is what they scan that list by, so use two or three words about the problem being solved, not the technology, and no dates or branch names. The task line is read beside the name in the header: a SHORT PARAPHRASE in your own words of what is being asked for, about 10-15 words -- not the person\'s sentence copied verbatim, and not a technical rewording either. Someone scanning the header should instantly know what the task is, in plain language. Write the name and the task line in the person\'s REPLY LANGUAGE (given at the end of your instructions). Example: the person wrote three paragraphs asking why the header shows a name twice and how to turn on two-way voice; the task line reads "why the header name repeats and how to turn on two-way voice" (in Serbian: "zašto se naslov duplira i kako uključiti glas u oba smera"), not the paragraphs themselves. Refused if the person named the session themselves; their name is not yours to replace. There is no other way to set it: saying you have named a session does not name it.',
  parameters: {
    type: 'object',
    properties: {
      title: { type: 'string', description: `The name. One line, up to ${TITLE_MAX} characters.` },
      task: {
        type: 'string',
        description:
          `What the session is doing, in one line, up to ${TASK_MAX} characters. Optional; leave it out when the request is too vague to describe honestly.`,
      },
    },
    required: ['title'],
  },
} as const;
