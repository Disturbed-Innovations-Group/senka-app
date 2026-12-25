/**
 * Tools the loop answers itself, like `plan` and `rename_session`. None of them
 * lets the MODEL touch the machine; where something is written, the daemon
 * writes it, in a shape the model cannot get wrong.
 *
 *   recall     -- read the BODY of a memory, or a whole skill, mid-task.
 *   ask_owner  -- ask the owner something, under a rule the loop enforces.
 *   journal    -- the words for the owner's Obsidian daily log (journal.ts).
 *   todo       -- add to / close an item of the owner's TODO list (todo-file.ts).
 */

import type { ToolDefinition } from './tools.ts';
import type { Plan } from './plan.ts';
import { basename, dirname, join } from 'node:path';
import { parseFrontmatter } from './knowledge.ts';
import { readMarkdownPrefix, MARKDOWN_HEADER_BYTES } from './markdown-source.ts';
import { withDeadline } from './deadline.ts';
import type { StallSnapshot } from './stall-guard.ts';
import type { ReplyLang } from './reply-lang.ts';

// --------------------------------------------------------------- journal

/**
 * The language words for the owner's own files are written in: the OWNER's
 * reply language (reply-lang.ts), whoever's turn it is -- the vault and the
 * TODO list are read by the owner. The structural words those files are parsed
 * by (point prefixes, section names, enum values) stay as they are in both.
 */
function ownerFileLanguage(lang: ReplyLang): string {
  return lang === 'sr'
    ? 'Serbian latinica, technical terms in English.'
    : 'English -- but keep the point prefixes, section names and enum values below exactly as written, the files are parsed by them.';
}

/** The journal tool, with its text in the owner's language. */
export function journalTool(lang: ReplyLang = 'sr'): ToolDefinition {
  return { ...JOURNAL_TOOL, description: JOURNAL_TOOL.description.replace(OWNER_LANGUAGE_SLOT, ownerFileLanguage(lang)) };
}

/** The todo tool, with its text in the owner's language. */
export function todoTool(lang: ReplyLang = 'sr'): ToolDefinition {
  return { ...TODO_TOOL, description: TODO_TOOL.description.replace(OWNER_LANGUAGE_SLOT, ownerFileLanguage(lang)) };
}

/** Where the language sentence goes in the two descriptions below. */
const OWNER_LANGUAGE_SLOT = 'Serbian latinica, technical terms in English.';

export const JOURNAL_TOOL: ToolDefinition = {
  name: 'journal',
  description:
    "Record this work in the owner's Obsidian vault. The system writes it -- never write the vault yourself. " +
    'Call it once near the end of real work (a change, a fix, a decision, a deploy), not for a conversation. ' +
    'Serbian latinica, technical terms in English. ' +
    '`title`: the piece of work in one line. `points`: 2-8 SHORT lines for the daily log, each starting with its ' +
    'kind: "Uzrok: ...", "Popravka: ...", "Dokaz: ..." (what was MEASURED), "Gotcha: ...", "Otvoreno: ...". ' +
    'The day note stays short and links to the real notes: if something BROKE, also give `incident` (becomes ' +
    'Projects/<project>/Incidents/<date> <symptom>.md); if a choice was made that someone must find later, also ' +
    'give `decision` whose title IS the decision as a sentence ("Naplata ide PRE posla", not "Naplata") ' +
    '(becomes Projects/<project>/Decisions/<title>.md). A later call in the same session adds under the same entry. ' +
    'When the work changes where the PROJECT stands, give `project` too -- the system finds this repository\'s ' +
    'project map itself (never name a file): `state` one line added on top of "Trenutno stanje"; `open` lines added ' +
    'to "Otvoreno"; `resolved` text that names exactly ONE existing "Otvoreno" line, which is struck through (never ' +
    'deleted).',
  parameters: {
    type: 'object',
    properties: {
      title: { type: 'string' },
      points: { type: 'array', items: { type: 'string' } },
      incident: {
        type: 'object',
        properties: {
          symptom: { type: 'string' },
          impact: { type: 'string' },
          cause: { type: 'string' },
          fix: { type: 'string' },
          proof: { type: 'string' },
          prevention: { type: 'string' },
          severity: { type: 'string', enum: ['niska', 'srednja', 'visoka', 'kritična'] },
        },
        required: ['symptom'],
      },
      decision: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          context: { type: 'string' },
          options: { type: 'string' },
          decision: { type: 'string' },
          why: { type: 'string' },
          consequences: { type: 'string' },
          status: { type: 'string', enum: ['predložena', 'prihvaćena', 'zamenjena'] },
        },
        required: ['title'],
      },
      project: {
        type: 'object',
        properties: {
          state: { type: 'string' },
          open: { type: 'array', items: { type: 'string' } },
          resolved: { type: 'array', items: { type: 'string' } },
        },
      },
    },
    required: ['title', 'points'],
  },
};

/** The string fields of an object argument, or undefined when there is none. */
export function stringFields(v: unknown): Record<string, string> | undefined {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) if (typeof x === 'string' && x.trim() !== '') out[k] = x;
  return Object.keys(out).length > 0 ? out : undefined;
}

/** A commit turn explicitly confirms a disposable file; source is refused. */
export const SCRATCH_TOOL: ToolDefinition = {
  name: 'scratch',
  description: 'Confirm one disposable untracked file that must not count as unfinished work or trigger auto-commit again. Give its path and reason. Only call this during a commit turn. Tracked edits, source files and unknown paths are refused.',
  parameters: {
    type: 'object',
    properties: { path: { type: 'string' }, reason: { type: 'string' } },
    required: ['path', 'reason'],
  },
};

// ------------------------------------------------------------------ todo

export const TODO_TOOL: ToolDefinition = {
  name: 'todo',
  description:
    "The owner's global TODO list. The system writes it -- never edit the list yourself. " +
    'op "list": open entries grouped by repository, optionally filtered by repo name or path. Default 20 entries. Pass the next offset to see more. ' +
    'op "add": a problem you are deliberately NOT fixing now; every field in Serbian latinica, technical terms in English. Fields: ' +
    'title ("<Repo>: <problem>"), repo (and branch if it matters), where (file:line, table, function), what ' +
    '(MEASURED, not assumed), why (the real reason it is deferred), next (the first concrete step), proof (how ' +
    'you will know it is done). An add that looks like an open entry is refused with its number; pass force: true ' +
    'only when it is a different problem. op "close" needs number (e.g. 151) and resolution (one line: what solved ' +
    'it). op "renumber": give one duplicate a fresh number using number and a unique part of title. ' +
    'op "archive": move closed entries older than keepDays (default 30) to TODO-arhiva.md -- only when the ' +
    'owner asks. Do not add what you are fixing in this session, or guesses you did not measure.',
  parameters: {
    type: 'object',
    properties: {
      op: { type: 'string', enum: ['list', 'add', 'close', 'renumber', 'archive'] },
      force: { type: 'boolean' },
      keepDays: { type: 'number' },
      limit: { type: 'integer', minimum: 1, maximum: 50 },
      offset: { type: 'integer', minimum: 0 },
      title: { type: 'string' },
      repo: { type: 'string' },
      where: { type: 'string' },
      what: { type: 'string' },
      why: { type: 'string' },
      next: { type: 'string' },
      proof: { type: 'string' },
      number: { type: 'number' },
      resolution: { type: 'string' },
    },
    required: ['op'],
  },
};

// ---------------------------------------------------------------- recall

/**
 * Until 2026-09-25 a worker saw each memory as ONE description line and a
 * skill only if its trigger words happened to be in the first message (max 3,
 * decided before any work). The measured findings the owner cares about --
 * "Vite 200 is not proof", "the ledger lies in both directions" -- live in the
 * bodies, which never reached any model. A skill written for Claude never
 * reached Kimi or DeepSeek unless the owner typed its name.
 */
export const RECALL_TOOL: ToolDefinition = {
  name: 'recall',
  description:
    'Read a memory, skill, Obsidian decision, incident or project note by title. Names are case-insensitive and a unique partial title works. ' +
    'For decisions or incidents, use "?words" to search the titles. For "repo-map", pass a topic or symbol to get a map of the current checkout.',
  parameters: {
    type: 'object',
    properties: {
      kind: { type: 'string', enum: ['memory', 'skill', 'decision', 'incident', 'vault-map', 'repo-map'] },
      name: { type: 'string' },
    },
    required: ['kind', 'name'],
  },
};

export type RecallDoc = { readonly name: string } & (
  { readonly body: string } | { readonly path: string }
);

export interface RecallSources {
  readonly memories: readonly RecallDoc[];
  readonly skills: readonly RecallDoc[];
  readonly vault?: {
    readonly name: string;
    readonly mapPath: string;
    readonly decisions: readonly string[];
    readonly incidents: readonly string[];
  };
  readonly repoMap?: (query: string) => Promise<string>;
}

/** Find one document by name: exact (case-insensitive) first, then a unique partial match. */
export function findDoc<T extends { readonly name: string }>(docs: readonly T[], wanted: string): { doc: T } | { error: string } {
  const w = wanted.trim().toLowerCase().replace(/\.md$/, '');
  if (w === '') return { error: 'a name is needed' };
  const exact = docs.find((d) => d.name.toLowerCase() === w);
  if (exact !== undefined) return { doc: exact };
  const partial = docs.filter((d) => d.name.toLowerCase().includes(w));
  if (partial.length === 1 && partial[0] !== undefined) return { doc: partial[0] };
  if (partial.length > 1) {
    return { error: `"${wanted}" matches ${partial.length} entries: ${partial.slice(0, 10).map((d) => d.name).join(', ')}` };
  }
  return { error: `no entry named "${wanted}"` };
}

/** Bodies are capped: a skill of 80 KB read twice would push the task out of the window. */
export const RECALL_MAX_CHARS = 24_000;

export function recallText(doc: { readonly name: string; readonly body: string }): string {
  const body = doc.body.length > RECALL_MAX_CHARS ? `${doc.body.slice(0, RECALL_MAX_CHARS)}\n[... cut at ${RECALL_MAX_CHARS} characters]` : doc.body;
  return `# ${doc.name}\n\n${body}`;
}

/** Source paths come from the turn's catalogue, never from tool arguments. */
export async function readRecallDoc(doc: RecallDoc, root?: string): Promise<string> {
  if ('body' in doc) return recallText(doc);
  const cap = MARKDOWN_HEADER_BYTES + 4 * RECALL_MAX_CHARS;
  const { text, bytes } = await readMarkdownPrefix(doc.path, cap, root);
  const parsed = parseFrontmatter(text);
  if (root === undefined && parsed.name !== doc.name) throw new Error('the source no longer has that name');
  const body = root === undefined ? parsed.body : text;
  const shown = recallText({ name: doc.name, body });
  return bytes > cap ? `${shown}\n[... source read capped at ${cap} bytes]` : shown;
}

type RecallResult = { ok: true; text: string } | { ok: false; error: string };

export async function runRecallTool(
  sources: RecallSources,
  input: Readonly<Record<string, unknown>>,
  refuseRead?: (path: string) => string | undefined,
): Promise<RecallResult> {
  const kind = input['kind'];
  const name = typeof input['name'] === 'string' ? input['name'].trim() : '';
  if (name === '') return { ok: false, error: 'a name is needed' };

  const read = async (): Promise<RecallResult> => {
    if (kind === 'repo-map') {
      if (sources.repoMap === undefined) return { ok: false, error: 'no repository map is available for this turn' };
      const text = await sources.repoMap(name);
      return text === '' ? { ok: false, error: 'the checkout has no indexed source files' } : { ok: true, text };
    }
    if (kind === 'memory' || kind === 'skill') {
      const found = findDoc(kind === 'memory' ? sources.memories : sources.skills, name);
      return 'doc' in found ? { ok: true, text: await readRecallDoc(found.doc) } : { ok: false, error: found.error };
    }
    if (kind !== 'decision' && kind !== 'incident' && kind !== 'vault-map') {
      return { ok: false, error: 'kind must be memory, skill, decision, incident, vault-map or repo-map' };
    }
    const vault = sources.vault;
    if (vault === undefined) return { ok: false, error: 'no Obsidian project is attached to this turn' };
    const root = dirname(vault.mapPath);
    const readNote = async (doc: { name: string; path: string }): Promise<RecallResult> => {
      const refusal = refuseRead?.(doc.path);
      return refusal === undefined ? { ok: true, text: await readRecallDoc(doc, root) } : { ok: false, error: refusal };
    };
    if (kind === 'vault-map') {
      const found = findDoc([{ name: vault.name, path: vault.mapPath }], name);
      return 'doc' in found ? readNote(found.doc) : { ok: false, error: found.error };
    }

    const titles = kind === 'decision' ? vault.decisions : vault.incidents;
    if (name.startsWith('?')) {
      const refusal = refuseRead?.(vault.mapPath);
      if (refusal !== undefined) return { ok: false, error: refusal };
      const words = name.slice(1).toLowerCase().trim().split(/\s+/).filter(Boolean);
      // "?" alone lists every title: the overview names only the ones that match the request.
      if (words.length === 0) {
        if (titles.length === 0) return { ok: false, error: `no ${kind} notes yet` };
        const more = titles.length > 50 ? `\n... and ${titles.length - 50} more; add words after "?" to narrow` : '';
        return { ok: true, text: `${titles.length} title(s):\n${titles.slice(0, 50).join('\n')}${more}` };
      }
      const hits = titles.filter((title) => words.every((word) => title.toLowerCase().includes(word)));
      if (hits.length === 0) return { ok: false, error: `no ${kind} matches "${name.slice(1)}"` };
      return { ok: true, text: `${hits.length} matching title(s):\n${hits.slice(0, 10).join('\n')}` };
    }
    const found = findDoc(titles.map((title) => ({ name: title })), name);
    if ('error' in found) return { ok: false, error: found.error };
    const file = `${found.doc.name}.md`;
    if (file !== basename(file) || /[\\/:]/.test(file)) return { ok: false, error: 'invalid note title' };
    return readNote({ name: found.doc.name, path: join(root, kind === 'decision' ? 'Decisions' : 'Incidents', file) });
  };

  const result = await withDeadline(read(), kind === 'repo-map' ? 35_000 : 10_000).then(
    (r): RecallResult => r.ok ? r.value : { ok: false, error: 'the requested source did not answer in time' },
    (error: unknown): RecallResult => ({ ok: false, error: `could not read "${name}": ${error instanceof Error ? error.message : String(error)}` }),
  );
  return result;
}

// ----------------------------------------------------------- room_review

/**
 * The Copilot room's weekly digest session (room-digest.ts): the only place a
 * room skill changes. Offered ONLY in that session and only to its owner (or a
 * team admin); the daemon does the cloud writes (cloud.ts), so the model never
 * holds a token and cannot write any other skill than a room one.
 */
export const ROOM_REVIEW_TOOL: ToolDefinition = {
  name: 'room_review',
  description:
    "The team's Copilot room skills and their proposals, in the team cloud. Actions: " +
    '"digest" -- record this week\'s report and YOUR proposals (day = Monday YYYY-MM-DD, summary, observations: how many turns you read, proposals: [{skill, title, change, why}]); answers their ids. ' +
    '"list" -- the open proposals (members\' and the digest\'s) with ids. ' +
    '"history" -- every saved report and proposal of any status (open, approved, rejected), oldest first, each under its date. ' +
    '"publish" -- put a NEW full body of one room skill online (skill, body, base_version: the version the body was written FROM as the brief lists it, 0 = the kit\'s, proposals: ids of the approved proposals it carries); answers the new version. Only after the owner approved. Refused when the skill moved on since base_version, or when the body is unchanged. ' +
    '"reject" -- mark proposals rejected (proposals: ids). ' +
    '"versions" -- the published versions of one skill (skill). ' +
    '"restore" -- put an earlier version back (skill, version). ' +
    'Room skills carry the product\'s prefix (the brief names them); a body keeps its frontmatter (name, description) and its "## Learned in use" section.',
  parameters: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['digest', 'list', 'history', 'publish', 'reject', 'versions', 'restore'] },
      day: { type: 'string' },
      summary: { type: 'string' },
      observations: { type: 'integer' },
      skill: { type: 'string' },
      body: { type: 'string' },
      base_version: { type: 'integer' },
      version: { type: 'integer' },
      proposals: {
        type: 'array',
        items: {
          anyOf: [
            { type: 'string' },
            {
              type: 'object',
              properties: { skill: { type: 'string' }, title: { type: 'string' }, change: { type: 'string' }, why: { type: 'string' } },
              required: ['skill', 'title', 'change'],
            },
          ],
        },
      },
    },
    required: ['action'],
  },
};

// ------------------------------------------------------------- ask_owner

/**
 * The rule "do not ask, finish the work" lived only in prose, and was broken
 * 88 times in one measured week (2026-09-01..07). Here it is a tool with the
 * rule inside it. The model says WHAT KIND of question it is asking; two kinds
 * always reach the owner, the rest are refused while there is work left.
 */
export const ASK_KINDS = ['delete-data', 'production', 'ambiguous-intent', 'continue'] as const;
export type AskKind = (typeof ASK_KINDS)[number];

export const ASK_TOOL: ToolDefinition = {
  name: 'ask_owner',
  description:
    'Ask the owner a question and end this run until they answer. The owner does NOT want to be asked: use it only ' +
    'when you cannot proceed. kind "delete-data" (anything that deletes rows or stored files) and "production" ' +
    '(anything touching the live system) are always delivered. "ambiguous-intent" is delivered only when no plan ' +
    'step is left to do, or when Senka itself has measured this run blocked (failed proof/build/test runs with no durable progress). "continue" (asking permission to go on) is never delivered -- just go on. ' +
    'The owner reads it as ONE card, so make it complete: problem (two or three sentences: what blocks you and why), ' +
    'question (one precise question, or several numbered in the text), options (the answers you would accept), ' +
    'expected (what a usable answer looks like, e.g. "reply 1 or 2"). Everything else about the work stays out of it. ' +
    'Never ask whether to publish or ship: an answer is not the owner\'s Ship it and starts nothing -- say in your report that the work is ready and which change waits in Ship it. ' +
    'When you need several answers or a choice, ALSO give `questions`: one entry per question, each with its options, ' +
    'multiSelect true when more than one may be ticked, allowOther false only when a free answer makes no sense. ' +
    'The owner then gets a window, question by question, and his answers come back as the next message.',
  parameters: {
    type: 'object',
    properties: {
      problem: { type: 'string' },
      question: { type: 'string' },
      kind: { type: 'string', enum: [...ASK_KINDS] },
      options: { type: 'array', items: { type: 'string' } },
      expected: { type: 'string' },
      questions: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            text: { type: 'string' },
            options: { type: 'array', items: { type: 'string' } },
            multiSelect: { type: 'boolean' },
            allowOther: { type: 'boolean' },
          },
          required: ['text'],
        },
      },
    },
    required: ['problem', 'question', 'kind'],
  },
};

/** Marks a delivered ask_owner report, so the interface can draw it as the question card. */
export const ASK_CARD_MARK = '<!-- senka:ask -->';
/** Opens the embedded form that web/app.js askForm() reads; closed by " -->". */
export const ASK_FORM_OPEN = '<!-- senka:form ';

export interface AskQuestion {
  readonly id: string;
  readonly text: string;
  readonly options: readonly string[];
  readonly multiSelect: boolean;
  readonly allowOther: boolean;
}

/** The model's `questions`, kept only where they are usable. */
export function askQuestions(raw: unknown): AskQuestion[] {
  if (!Array.isArray(raw)) return [];
  const out: AskQuestion[] = [];
  for (const q of raw.slice(0, 12)) {
    if (q === null || typeof q !== 'object') continue;
    const r = q as Record<string, unknown>;
    const text = typeof r['text'] === 'string' ? r['text'].trim() : '';
    if (text === '') continue;
    const options = Array.isArray(r['options'])
      ? r['options'].filter((o): o is string => typeof o === 'string' && o.trim() !== '').map((o) => o.trim()).slice(0, 12)
      : [];
    out.push({ id: `q${out.length + 1}`, text, options, multiSelect: r['multiSelect'] === true, allowOther: r['allowOther'] !== false });
  }
  return out;
}

/** JSON inside an HTML comment: ">" is escaped so no text can close the comment early. */
function formComment(questions: readonly AskQuestion[]): string {
  return `${ASK_FORM_OPEN}${JSON.stringify({ questions }).replace(/>/g, '\\u003e')} -->`;
}

/**
 * A `done` answer (a plan, a proposal) that leaves decisions to the owner
 * carries the same window as ask_owner. Measured 2026-10-31: a plan's six
 * questions were only numbered text inside the plan, so no window opened.
 * At the END, so the report's own words (points 2 and 5) stay where they were.
 */
export function withQuestionForm(report: string, raw: unknown): string {
  const questions = askQuestions(raw);
  return questions.length > 0 ? `${report}\n\n${formComment(questions)}` : report;
}

export type AskVerdict =
  | { readonly deliver: true; readonly text: string }
  | { readonly deliver: false; readonly reason: string };

/**
 * Failed command runs (proof, test, build, typecheck -- stall-guard.ts
 * isCommandRun) with no durable change in between that make a run blocked by
 * measurement. Two, because the owner's rule is "a proof failing twice for the
 * same phase is a reason to stop" -- and on 2026-10-10 a run whose proof had
 * failed twice on unrelated flaky tests was refused, relaunched the proof a
 * third time and sat 22 minutes with no way to reach the owner.
 */
export const BLOCKED_FAILURES = 2;

/** Blocked by what the loop measured, never by what the model says. */
function measuredBlocked(stall: StallSnapshot | undefined): boolean {
  return stall !== undefined && (stall.commandFailuresQuiet >= BLOCKED_FAILURES || stall.notified > 0);
}

/**
 * A question about publishing. Its answer is not the owner's Ship it: on
 * 2026-12-22 the owner answered "da" to "shall I publish this change?" and the
 * repository's queue refused the job (exit 40, no Ship it signal) -- TODO -709.
 */
const PUBLISH_ASK = /\b(?:ship[\s-]?it|objav\w*|publish\w*|deploy\w*|(?:na|u)\s+produkcij\w*|to\s+production|go(?:es)?\s+live)\b/i;
/** On the card of such a question, for the owner and for the worker that reads the answer. */
export const SHIP_IT_NOTE =
  '**Publishing:** an answer here publishes nothing and queues nothing. Production is published only by your Ship it, where you tick just this change.';

/** Decide whether a question reaches the owner. Pure; the loop acts on it. */
export function judgeQuestion(input: Readonly<Record<string, unknown>>, plan: Plan | null, stall?: StallSnapshot): AskVerdict {
  const question = typeof input['question'] === 'string' ? input['question'].trim() : '';
  const kind = input['kind'];
  if (question === '') return { deliver: false, reason: 'a question is needed' };
  if (typeof kind !== 'string' || !(ASK_KINDS as readonly string[]).includes(kind)) {
    return { deliver: false, reason: `kind must be one of: ${ASK_KINDS.join(', ')}` };
  }
  if (kind === 'continue') {
    return {
      deliver: false,
      reason:
        'NOT DELIVERED: the owner has ruled that asking whether to continue is never needed. Continue with the next step now.',
    };
  }
  const left = plan === null ? [] : plan.steps.filter((s) => s.state !== 'done');
  const blocked = kind === 'ambiguous-intent' && left.length > 0 && measuredBlocked(stall);
  if (kind === 'ambiguous-intent' && left.length > 0 && !blocked) {
    return {
      deliver: false,
      reason:
        `NOT DELIVERED: ${left.length} plan step(s) are still open (${left.map((s) => s.text).slice(0, 3).join('; ')}). ` +
        'Finish them; choose the most reasonable reading and say which one you chose. Ask only about deleting data or production. ' +
        `If you are blocked, this is delivered once Senka has measured it: ${BLOCKED_FAILURES} failed command runs ` +
        '(proof/build/test) with no durable progress in between, or the stall check reporting the run stuck.',
    };
  }
  const options = Array.isArray(input['options'])
    ? (input['options'] as unknown[]).filter((o): o is string => typeof o === 'string' && o.trim() !== '')
    : [];
  // Ends on the question itself, so the rail's "question" state (session-state.ts)
  // reads it the same way it reads any other question.
  const q = /[?？]\s*$/.test(question) ? question : `${question}?`;
  const problem = typeof input['problem'] === 'string' ? input['problem'].trim() : '';
  const expected = typeof input['expected'] === 'string' ? input['expected'].trim() : '';
  // One card, in the order the owner reads it: why, what I would accept, what
  // I expect back -- and the question LAST, so the text still ends on "?".
  const questions = askQuestions(input['questions']);
  const parts = [
    // Mark first (the panel and the rail key on it), then the form, which only
    // the panel reads -- the words below still carry everything for a reader
    // or a model that never sees the window.
    questions.length > 0 ? `${ASK_CARD_MARK}\n${formComment(questions)}` : ASK_CARD_MARK,
    ...(problem !== '' ? [`**Problem:** ${problem}`] : []),
    ...questions.map((x, i) => [`**${i + 1}. ${x.text}**`, ...x.options.map((o) => `- ${o}`)].join('\n')),
    ...(options.length > 0 ? [options.map((o, i) => `${i + 1}. ${o}`).join('\n')] : []),
    ...(expected !== '' ? [`**Expected answer:** ${expected}`] : []),
    // Delivered on measurement, not on the model's framing: the owner judges from the counts.
    ...(blocked && stall !== undefined
      ? [
          `**Measured by Senka:** ${stall.commandFailuresQuiet} failed command run(s), ${Math.round(stall.quietMs / 60_000)} min and ` +
            `${stall.stepsQuiet} step(s) without durable progress; ${left.length} plan step(s) still open.`,
        ]
      : []),
    ...(kind === 'production' && PUBLISH_ASK.test(`${problem} ${question}`) ? [SHIP_IT_NOTE] : []),
    `**Question:** ${q}`,
  ];
  return { deliver: true, text: parts.join('\n\n') };
}
