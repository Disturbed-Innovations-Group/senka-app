/**
 * Compaction: what to keep when the conversation outgrows the window.
 *
 * Without this a long session simply fails -- the provider rejects the request
 * and the work stops mid-task. With a naive version it is worse: the model
 * silently forgets a decision it made an hour ago and starts contradicting
 * itself, which reads as the model being stupid rather than the daemon dropping
 * its memory.
 *
 * So the rule here is not "drop the oldest". It is:
 *
 *   - The FIRST user message is never dropped. It is the task. A conversation
 *     that forgets what it was asked to do is worse than one that fails loudly.
 *   - The most RECENT exchanges are kept whole, because that is where the work
 *     currently is.
 *   - Everything in between is replaced by a summary that the daemon writes from
 *     the record, not by asking a model to summarise itself.
 *
 * The summary is mechanical on purpose. Asking a model to compact its own
 * context costs a round trip, can fail, and produces different text on every
 * run -- three properties that make a bug here almost impossible to reproduce.
 */

import type { Message } from './providers.ts';

export interface CompactionResult {
  readonly messages: readonly Message[];
  readonly compacted: boolean;
  /** What was folded away, for the human and for the log. */
  readonly summary: string;
  readonly droppedMessages: number;
  readonly beforeBytes: number;
  readonly afterBytes: number;
}

export function sizeOf(messages: readonly Message[]): number {
  let n = 0;
  for (const m of messages) {
    n += Buffer.byteLength(m.content, 'utf8');
    if (m.toolCalls !== undefined) n += Buffer.byteLength(JSON.stringify(m.toolCalls), 'utf8');
  }
  return n;
}

/**
 * Describe the folded middle from the records themselves.
 *
 * Files touched and commands run are extracted rather than paraphrased: after
 * compaction the model needs to know what already happened on disk, and a prose
 * summary of "I made some changes" is exactly the thing that causes it to redo
 * work or contradict an earlier edit.
 */
function describe(dropped: readonly Message[], preface?: string, cutPeople: readonly Message[] = []): string {
  // Map, re-set on each touch: insertion order is then "last touched", and the
  // newest 40 are the ones kept.
  const files = new Map<string, string>();
  const commands: string[] = [];
  const decisions: string[] = [];
  const oldToolImages = new Set<number>();

  for (const m of dropped) {
    if (m.rec !== undefined && ((m.toolImageIds?.length ?? 0) > 0
      || ((m.images?.length ?? 0) > 0 && (m.role === 'tool' || m.content.startsWith('[tool result]'))))) {
      oldToolImages.add(m.rec);
    }
    const no = cite(m);
    for (const c of m.toolCalls ?? []) {
      const input = c.input as Record<string, unknown>;
      const p = input['path'] ?? input['file_path'];
      if (typeof p === 'string') {
        files.delete(p);
        files.set(p, no.trim());
      }
      const cmd = input['command'];
      if (typeof cmd === 'string') commands.push(`${no}${clip(cmd, COMMAND_MAX_CHARS)}`);
    }
    // An assistant turn with prose and no tool calls is usually a decision or a
    // finding -- the kind of thing that must not vanish.
    if (m.role === 'assistant' && m.content.length > 80 && (m.toolCalls ?? []).length === 0) {
      decisions.push(`${no}${m.content.length > 300 ? `${m.content.slice(0, 300)}...` : m.content}`);
    }
  }

  const parts: string[] = [
    ...(preface !== undefined && preface.trim() !== '' ? [preface.trim()] : []),
    `[Earlier in this session, folded to save space: ${dropped.length} messages. ` +
      'A "#n" is the number of the original record in this session\'s log; where the `history` tool is offered, it reads that record whole or searches the log by regex.]',
  ];
  if (files.size > 0) {
    parts.push(`Files already touched: ${[...files].slice(-40).map(([p, n]) => (n === '' ? p : `${p} (${n})`)).join(', ')}`);
  }
  // The LAST commands: the early ones are the exploration, the late ones are
  // where the work stood when it was folded.
  if (commands.length > 0) {
    const shown = commands.slice(-COMMANDS_KEPT);
    const lead = commands.length > shown.length ? ` (the last ${shown.length} of ${commands.length})` : '';
    parts.push(`Commands already run${lead}:\n${shown.map((c) => `  ${c}`).join('\n')}`);
  }
  if (decisions.length > 0) parts.push(`Statements made earlier:\n${decisions.slice(-6).map((d) => `  - ${d}`).join('\n')}`);
  if (oldToolImages.size > 0) {
    const records = [...oldToolImages].slice(-COMMANDS_KEPT).map((n) => `#${n}`).join(', ');
    parts.push(`Earlier tool images: ${records}. Use history with from and to set to the same record number and includeImages true to see a picture again.`);
  }
  if (cutPeople.length > 0) {
    parts.push(
      `Older messages from the person, shortened here (read them whole with \`history\`):\n` +
        cutPeople.map((m) => `  - ${cite(m)}${clip(m.content, 200)}`).join('\n'),
    );
  }
  parts.push('Do not redo work listed above without checking the current state first.');
  return parts.join('\n\n');
}

/** How many of the folded middle's commands the summary lists -- the most recent ones. */
const COMMANDS_KEPT = 20;
const COMMAND_MAX_CHARS = 500;
/** A person's folded-middle message is kept verbatim up to this... */
const PERSON_MAX_CHARS = 3_000;
/** ...and all of them together up to this, newest first: a fold must still shrink. */
const PEOPLE_MAX_BYTES = 100_000;

function cite(m: Message): string {
  return m.rec === undefined ? '' : `#${m.rec} `;
}

function clip(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max)}... [cut]` : s;
}

/**
 * What a person said in the folded middle, kept as messages of their own.
 *
 * Their words are the decisions and approvals the work answers to; a summary
 * that names files and commands but not "do NOT touch main" is how a long run
 * starts contradicting its owner. Kept as messages, not summary text, so a
 * later fold finds them again by `human` instead of losing them inside an old
 * summary. Bounded, newest first; what does not fit is cited in the summary.
 */
function keepPeople(middle: readonly Message[]): { kept: Message[]; cut: Message[] } {
  const kept: Message[] = [];
  const cut: Message[] = [];
  let bytes = 0;
  for (const m of [...middle].reverse()) {
    if (m.human !== true) continue;
    const content =
      m.content.length > PERSON_MAX_CHARS
        ? `${m.content.slice(0, PERSON_MAX_CHARS)}\n[cut at ${PERSON_MAX_CHARS} characters${m.rec === undefined ? '' : ` -- the whole message is record #${m.rec}, readable with \`history\``}]`
        : m.content;
    const size = Buffer.byteLength(content, 'utf8');
    if (bytes + size > PEOPLE_MAX_BYTES) {
      cut.unshift(m);
      continue;
    }
    bytes += size;
    kept.unshift({ role: 'user', content, human: true, ...(m.rec !== undefined ? { rec: m.rec } : {}) });
  }
  return { kept, cut };
}

export interface CompactOptions {
  /** Fold when the conversation exceeds this. Bytes, not tokens: measurable without a tokeniser. */
  readonly budgetBytes: number;
  /** How many of the most recent messages to keep verbatim. */
  readonly keepRecent?: number;
  /**
   * Put FIRST in the summary: a fresh measurement of something the folded
   * middle may have carried. The agent loop passes the branch facts
   * (branch-facts.ts): a run that has worked for an hour needs the branch as
   * it is NOW, and the fold is the one moment the conversation is rewritten
   * anyway -- so the measurement costs no extra message and no cache break.
   */
  readonly preface?: string;
}

export function compact(messages: readonly Message[], opts: CompactOptions): CompactionResult {
  const beforeBytes = sizeOf(messages);
  const keepRecent = opts.keepRecent ?? 12;

  if (beforeBytes <= opts.budgetBytes || messages.length <= keepRecent + 2) {
    return {
      messages,
      compacted: false,
      summary: '',
      droppedMessages: 0,
      beforeBytes,
      afterBytes: beforeBytes,
    };
  }

  // The first user message is the task. It is kept whatever else goes.
  const firstUserIdx = messages.findIndex((m) => m.role === 'user');
  const head: Message[] = firstUserIdx === -1 ? [] : [messages[firstUserIdx] as Message];

  const tailStart = Math.max(firstUserIdx + 1, messages.length - keepRecent);
  const middle = messages.slice(firstUserIdx + 1, tailStart);
  let tail = messages.slice(tailStart);

  // A tool result whose matching request was folded away is an orphan: the
  // provider rejects it, or worse, reads it as a result for something else.
  // Measured shape of the bug: anthropic answers 400 on a tool_result with no
  // preceding tool_use.
  const liveCallIds = new Set<string>();
  for (const m of tail) for (const c of m.toolCalls ?? []) liveCallIds.add(c.id);
  tail = tail.filter((m) => {
    if (m.role !== 'tool' || m.toolCallId === undefined || liveCallIds.has(m.toolCallId)) return true;
    if (((m.toolImageIds?.length ?? 0) > 0 || (m.images?.length ?? 0) > 0) && m.rec !== undefined) middle.push(m);
    return false;
  });

  // And the other direction: a REQUEST whose result is not here. Anthropic
  // rejects that too, with the same 400 -- a tool_use must be answered.
  //
  // It happens without any fold being at fault: a turn stopped between the call
  // and its result leaves one behind, and until 2026-09-19 replay turned every
  // call into prose, so no pair could survive to be broken. Measured by the
  // test that now covers it, which failed on the first run.
  //
  // The call is dropped, not invented an answer for. A fabricated "(no result)"
  // would be a tool result the daemon made up, and the model cannot tell that
  // apart from one a tool produced.
  const answered = new Set<string>();
  for (const m of tail) {
    if (m.role === 'tool' && m.toolCallId !== undefined) answered.add(m.toolCallId);
  }
  tail = tail
    .map((m) => {
      if (m.toolCalls === undefined || m.toolCalls.length === 0) return m;
      const kept = m.toolCalls.filter((c) => answered.has(c.id));
      if (kept.length === m.toolCalls.length) return m;
      // An assistant turn left with neither prose nor calls carries nothing;
      // it is removed below rather than sent as an empty message.
      return kept.length === 0 ? { role: m.role, content: m.content } : { ...m, toolCalls: kept };
    })
    .filter((m) => m.content !== '' || (m.toolCalls ?? []).length > 0 || (m.toolImageIds?.length ?? 0) > 0 || (m.images?.length ?? 0) > 0);

  const people = keepPeople(middle);
  const summary = describe(middle, opts.preface, people.cut);
  // The last assistant prose before the fold: a reasoning model (Kimi, DeepSeek)
  // that cannot see its own reasoning after the fold re-derives it from prose.
  // Keeping the final pre-fold assistant turn as a user-side note gives the model
  // an anchor -- the last thing it concluded before the record was rewritten.
  const lastAssistantProse = [...middle].reverse().find((m) => m.role === 'assistant' && m.content.trim() !== '');
  const anchor: Message[] =
    lastAssistantProse !== undefined
      ? [{ role: 'user', content: `[Last thing the assistant concluded before the fold: ${lastAssistantProse.content.slice(0, 400)}]` }]
      : [];
  const out: Message[] = [...head, { role: 'user', content: summary }, ...anchor, ...people.kept, ...tail];

  return {
    messages: out,
    compacted: true,
    summary,
    droppedMessages: middle.length,
    beforeBytes,
    afterBytes: sizeOf(out),
  };
}
