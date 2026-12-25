/**
 * A name for a session the worker never named.
 *
 * `rename_session` is a tool the worker MAY call, and measured 2026-10-02 it
 * often does not: 8 of 22 sessions in a week ended with no rename record at
 * all, among them a Gemini turn (gemini-3.1-pro-low) that spent 13 minutes
 * narrating queued searches and never named anything. Those sessions sit in
 * the rail under the first 48 characters of the owner's message -- which is
 * the one thing that does NOT tell ten open sessions apart, because the owner
 * starts most of them the same way.
 *
 * So the daemon asks once itself, in the background, the moment a turn starts
 * on a session that has no rename record yet. It does not wait for the turn to
 * end: a worker that stalls is exactly the one that never names, and the name
 * must not depend on it finishing.
 *
 * Rules, each tested in auto-name.test.ts:
 *
 *   - A rename of ANY author wins. The owner's pencil is final; a worker that
 *     names the session itself knows the work better than this guess. The
 *     check is made again AFTER the answer arrives, so a name given while the
 *     call was in flight is never overwritten.
 *   - Read strictly. A reply without one clean `TITLE:` line is no name. A
 *     title over 48 characters or 6 words is a sentence, not a name, and is
 *     refused rather than cut -- cutting a refusal is how a model's apology
 *     became a session title in the Claude Code hook (measured 2026-09-10).
 *   - Never rejects. Whatever goes wrong comes back as `{ error }` and is
 *     logged; a label is not worth failing a turn over.
 *
 * Off switch: SENKA_AUTO_NAME=0.
 */

import type { SupervisorPick } from './supervisor.ts';
import type { Usage } from './cost.ts';
import type { Record_ } from './state.ts';
import { validateTask, validateTitle } from './session-title.ts';
import { replyLanguageName, type ReplyLang } from './reply-lang.ts';

/** A name, not a sentence: the same caps the Claude Code author applies. */
export const NAME_MAX_CHARS = 48;
export const NAME_MAX_WORDS = 6;

/** Per vendor. A name arriving later than this is still a name, but a slow vendor should yield to the next. */
export const NAME_WAIT_MS = 15000;

/**
 * Asks per session per daemon run. A vendor that is down is retried on the
 * next turn; one that never answers in the format is not billed forever.
 */
export const AUTO_NAME_TRIES = 3;

import { modelTags, vocabulary } from './session-tags.ts';

const SYSTEM = 'You name work sessions for a person who keeps many open at once. Reply in the exact format asked and nothing else.';

/**
 * `lang` is the reply language of the person the session belongs to
 * (reply-lang.ts): the name sits in THEIR session list. Absent, the name
 * follows the request's language, as before the setting existed.
 */
export function namePrompt(request: string, lang?: ReplyLang): string {
  return [
    'A person opened a work session with a coding assistant with the request below.',
    'Give the session a NAME the person can find it by in a list of ten sessions:',
    'two or three words about the PROBLEM being solved, not the technology. No dates, no branch names, no quotes, no trailing period.',
    'Then a TASK line: a short paraphrase, 8-15 words, of what is being asked for, in plain language -- not the request copied.',
    lang === undefined ? 'Write both in the same language as the request.' : `Write both in ${replyLanguageName(lang)}, whatever language the request is in.`,
    '',
    'Request:',
    '"""',
    request.slice(0, 4000),
    '"""',
    '',
    'Answer with exactly three lines and nothing else:',
    'TITLE: <name>',
    'TASK: <task>',
    `TAGS: <3-6 relevant comma-separated labels from this list only, no synonyms: ${vocabulary}>`,
  ].join('\n');
}

export interface ParsedName {
  readonly autoTags?: readonly string[];
  readonly title: string;
  readonly task?: string;
}

const strip = (s: string): string => s.replace(/^[\s*_"'`“”„]+|[\s*_"'`“”„.]+$/g, '');

/**
 * The name, read strictly, or WHICH rule refused it -- a log that says only
 * "unreadable" cannot tell two TITLE lines from a title one word too long.
 * A bad TASK line is dropped, not fatal: the name alone is what the rail needs.
 */
export function readName(text: string): ({ readonly ok: true } & ParsedName) | { readonly ok: false; readonly why: string } {
  const titles = [...text.matchAll(/^[ \t]*\**[ \t]*TITLE[ \t]*\**[ \t]*:(.*)$/gim)].map((m) => strip(m[1] ?? ''));
  if (titles.length !== 1) return { ok: false, why: `${titles.length} TITLE lines` };
  const title = titles[0]!;
  if (title === '' || title === '<name>') return { ok: false, why: 'empty or template TITLE' };
  if (title.length > NAME_MAX_CHARS) return { ok: false, why: `TITLE is ${title.length} characters (max ${NAME_MAX_CHARS})` };
  const words = title.split(/\s+/).length;
  if (words > NAME_MAX_WORDS) return { ok: false, why: `TITLE is ${words} words (max ${NAME_MAX_WORDS})` };
  const vt = validateTitle(title);
  if (!vt.ok) return { ok: false, why: vt.error };

  const tags = modelTags(/^\s*\**TAGS\**\s*:(.*)$/im.exec(text)?.[1] ?? '');
  const name = { ok: true, title: vt.title, ...(tags.length ? { autoTags: tags } : {}) } as const;
  const tasks = [...text.matchAll(/^[ \t]*\**[ \t]*TASK[ \t]*\**[ \t]*:(.*)$/gim)].map((m) => strip(m[1] ?? ''));
  if (tasks.length !== 1 || tasks[0] === '<task>') return name;
  const vk = validateTask(tasks[0]);
  return vk.ok && vk.task !== undefined ? { ...name, task: vk.task } : name;
}

/** `readName` without the reason. */
export function parseName(text: string): ParsedName | null {
  const r = readName(text);
  if (!r.ok) return null;
  const { ok, ...name } = r;
  return name;
}

/** Has anyone -- the owner or a worker -- named this session yet? */
export function hasRename(records: readonly Record_[]): boolean {
  return records.some((r) => r.t === 'rename');
}

/** The request a name is made from: the session's first message, else the one just sent. */
export function requestFor(records: readonly Record_[], current: string): string {
  const first = records.find((r) => r.t === 'user');
  const text = first?.t === 'user' && typeof first.text === 'string' && first.text.trim() !== '' ? first.text : current;
  return text;
}

export type NameAnswer =
  | { readonly ok: true; readonly title: string; readonly task?: string; readonly autoTags?: readonly string[]; readonly id: string; readonly model: string; readonly usage?: Usage }
  | { readonly ok: false; readonly error: string };

/**
 * Ask the vendors IN ORDER until one gives a readable name. Sequential, not
 * parallel: one name is needed, and asking both would bill two for it.
 * Never rejects.
 */
export async function askName(
  picks: readonly SupervisorPick[],
  request: string,
  opts: { readonly timeoutMs?: number; readonly signal?: AbortSignal; readonly lang?: ReplyLang } = {},
): Promise<NameAnswer> {
  if (picks.length === 0) return { ok: false, error: 'no vendor available to name the session' };
  const timeoutMs = opts.timeoutMs ?? NAME_WAIT_MS;
  const prompt = namePrompt(request, opts.lang);
  const why: string[] = [];

  for (const p of picks) {
    if (opts.signal?.aborted === true) return { ok: false, error: 'stopped' };
    const ctl = new AbortController();
    const onOuter = (): void => ctl.abort();
    opts.signal?.addEventListener('abort', onOuter, { once: true });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const turn = await Promise.race([
        p.provider.send([{ role: 'user', content: prompt }], [], SYSTEM, ctl.signal),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            ctl.abort();
            reject(new Error(`no answer within ${timeoutMs} ms`));
          }, timeoutMs);
          timer.unref?.();
        }),
      ]);
      // A tool-call-only turn has no text; that is an empty reply, not a TypeError.
      const text = typeof turn.text === 'string' ? turn.text : '';
      const r = readName(text);
      if (r.ok) {
        return {
          ok: true,
          title: r.title,
          ...(r.task !== undefined ? { task: r.task } : {}),
          ...(r.autoTags ? { autoTags: r.autoTags } : {}),
          id: p.provider.id,
          model: turn.model ?? p.tuning.model,
          ...(turn.usage !== undefined ? { usage: turn.usage } : {}),
        };
      }
      const cut = turn.stop === 'length' ? ', cut off at its token limit' : '';
      why.push(`${p.provider.id}: ${r.why}${cut} (${text.length} chars: ${JSON.stringify(text.trim().slice(0, 60))})`);
    } catch (e) {
      why.push(`${p.provider.id}: ${String((e as Error)?.message ?? e).slice(0, 120)}`);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onOuter);
    }
  }
  return { ok: false, error: why.join('; ') };
}
