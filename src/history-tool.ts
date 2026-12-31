/**
 * `history`: the session's own log, read back by the worker.
 *
 * A fold (compact.ts) replaces the middle of the conversation with a summary
 * that cites records as "#n". The originals stay in the session's log; this
 * reads them -- by number range, or by regex -- so a cited decision can be
 * read word for word instead of guessed from a 300-character excerpt.
 *
 * Read-only, and only THIS session: the daemon binds the reader to the
 * session id it runs. The tool takes no id and no path, so a model cannot
 * point it at another session's log.
 */

import type { ToolDefinition } from './tools.ts';
import { pickView, type Record_ } from './state.ts';

export const HISTORY_TOOL: ToolDefinition = {
  name: 'history',
  description:
    "Read this session's own log, which keeps every record whole -- including what a fold summarised as \"#n\". " +
    'Give `from` and `to` (record numbers, inclusive) to read records, or `pattern` (a regular expression, ' +
    'case-insensitive) to find them; both together search only that range. For a long record set from and to to its number and offset to the character count already read, excluding the #n prefix. To recover images set includeImages and give one exact record (from and to equal). Set imageIndex to a zero-based index to retrieve a single image. ' +
    // One sentence, so a worker asked "look at what we said" knows where it is; the lines themselves are never in its conversation.
    'What the person and Senka said in voice mode in this session is in the log too, not in your conversation: find it with pattern "spoken in voice mode". Read-only, this session only.',
  parameters: {
    type: 'object',
    properties: {
      pattern: { type: 'string' },
      from: { type: 'number' },
      to: { type: 'number' },
      offset: { type: 'integer', minimum: 0 },
      includeImages: { type: 'boolean' },
      imageIndex: { type: 'number' },
    },
  },
};

/** Whole answer is capped, like `recall`: a read must not push the task out of the window. */
export const HISTORY_MAX_CHARS = 24_000;
const RECORD_MAX_CHARS = 6_000;
const MAX_HITS = 40;

/** A record as text: what was said or done, in the words stored. */
function recordText(r: Record_): string {
  switch (r.t) {
    case 'user':
      return `user${r.by !== undefined ? ` (${r.by})` : ''}: ${r.text}`;
    case 'assistant':
      return `assistant (${r.provider}): ${r.text}`;
    case 'tool':
      return `tool call (${r.provider}) ${r.name} ${JSON.stringify(r.input)}`;
    case 'result':
      return `tool ${r.ok ? 'result' : 'error'}: ${r.detail.replace(/\[image returned below\]/g,
        r.toolImageIds === undefined ? '[image not available in resumed context]' : '[tool image]')}`;
    case 'outcome':
      return `outcome (${r.provider}, ${r.status}): ${r.report}`;
    // Never in the worker's conversation (state.ts toMessages): read here, when the person asks for it.
    case 'voice':
      return `spoken in voice mode (${r.role === 'user' ? 'the person' : 'Senka'}${r.interrupted === true ? ', interrupted' : ''}): ${r.text}`;
    // The count only: a model's reasoning is a record for people, never text handed back to a model.
    case 'step':
      return `step (${r.provider}${r.model !== undefined ? ` ${r.model}` : ''}): ${r.inputTokens === undefined ? 'no usage reported' : `input ${r.inputTokens}, output ${r.outputTokens ?? 0}, cached ${r.cachedTokens ?? 0}`}`;
    default:
      return `${r.t}: ${JSON.stringify(r)}`;
  }
}

function clip(text: string, offset: number): string {
  const end = offset + RECORD_MAX_CHARS;
  const page = text.slice(offset, end);
  return text.length > end ? `${page}\n[... record cut at ${end} characters]` : page;
}

export function historyText(records: readonly Record_[], input: Readonly<Record<string, unknown>>): {
  ok: boolean;
  text: string;
  toolImageIds?: readonly string[];
  toolImagesMissing?: number;
} {
  const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? Math.trunc(v) : undefined);
  const from = Math.max(0, num(input['from']) ?? 0);
  const to = Math.min(records.length - 1, num(input['to']) ?? records.length - 1);
  const pattern = typeof input['pattern'] === 'string' && input['pattern'] !== '' ? input['pattern'] : undefined;
  const offset = input['offset'] ?? 0;
  if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0) {
    return { ok: false, text: 'ERROR: offset must be a non-negative integer' };
  }
  const includeImages = input['includeImages'] === true;
  if (includeImages && (num(input['from']) !== from || num(input['to']) !== from || to !== from)) {
    return { ok: false, text: 'ERROR: image recovery needs one existing session-log record (from and to must be equal)' };
  }
  if (pattern === undefined && num(input['from']) === undefined && num(input['to']) === undefined) {
    return { ok: false, text: `ERROR: give a pattern, or from/to record numbers (this log has records #0-#${records.length - 1})` };
  }
  let re: RegExp | undefined;
  if (pattern !== undefined) {
    try {
      re = new RegExp(pattern, 'i');
    } catch (e) {
      return { ok: false, text: `ERROR: not a valid regular expression: ${String(e)}` };
    }
  }

  const out: string[] = [];
  let size = 0;
  let hits = 0;
  // The unchosen answers of a picked run stay out of the model's reach here too; numbers do not move.
  const view = pickView(records);
  for (let i = from; i <= to; i++) {
    const shown = view.has(i) ? view.get(i) : (records[i] as Record_);
    if (shown === undefined || shown === null) continue;
    const text = recordText(shown);
    if (re !== undefined && !re.test(text)) continue;
    if (++hits > MAX_HITS) {
      out.push(`[stopped at ${MAX_HITS} records -- narrow the pattern or the range]`);
      break;
    }
    const line = `#${i} ${clip(text, offset)}`;
    if (size + line.length > HISTORY_MAX_CHARS) {
      out.push(`[stopped before #${i}: answer cap of ${HISTORY_MAX_CHARS} characters -- continue with from: ${i}]`);
      break;
    }
    size += line.length;
    out.push(line);
  }
  if (out.length === 0) return { ok: true, text: `no record matches in #${from}-#${to}` };
  const selected = includeImages && view.get(from) !== null ? records[from] : undefined;
  const index = input['imageIndex'];
  const refs = selected?.t === 'result' && Array.isArray(selected.toolImageIds) ? selected.toolImageIds : undefined;
  if (index !== undefined && (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= (refs?.length ?? 0))) {
    return { ok: false, text: 'ERROR: imageIndex needs an available zero-based image index in the selected result' };
  }
  const toolImageIds = typeof index === 'number' ? refs?.slice(index, index + 1) : refs;
  return {
    ok: true,
    text: out.join('\n\n'),
    ...(toolImageIds === undefined ? {} : { toolImageIds }),
    ...(index === undefined && selected?.t === 'result' && selected.toolImagesMissing !== undefined
      ? { toolImagesMissing: selected.toolImagesMissing } : {}),
  };
}
