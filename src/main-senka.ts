import type { Message, Provider } from './providers.ts';
import type { SessionState } from './session-state.ts';
import type { ToolDefinition } from './tools.ts';

export interface MainSenkaRow {
  readonly id: string;
  readonly title: string;
  readonly parent?: string;
  readonly state: SessionState;
  readonly question?: string;
  readonly finishedAt?: string;
}

/** What a session's own log says about whose it is. */
export interface OwnershipFacts {
  readonly id: string;
  /** true: opened by the owner. false: opened by someone else. Absent: a log older than the mark, or one Senka opened. */
  readonly localOwner?: boolean;
  /** The colleague who opened it with their own key. */
  readonly openedBy?: string;
  /** Imported from a teammate's share. */
  readonly imported?: true;
  /** Who wrote its first message. */
  readonly firstBy?: string;
  readonly parent?: string;
  readonly workDir: string;
}

/**
 * Does Main Senka show this session to the owner (owner, 2026-12-13)? A mark
 * decides; an unmarked one is his unless it, or a session above it, is known
 * to be someone else's.
 */
export async function isOwnersSession(
  facts: OwnershipFacts,
  parentOf: (id: string) => OwnershipFacts | undefined | Promise<OwnershipFacts | undefined>,
  isOthers: (facts: OwnershipFacts) => boolean,
): Promise<boolean> {
  const seen = new Set<string>();
  let cur: OwnershipFacts | undefined = facts;
  while (cur !== undefined) {
    if (typeof cur.localOwner === 'boolean') return cur.localOwner;
    if (cur.imported === true || isOthers(cur)) return false;
    if (cur.parent === undefined || seen.has(cur.parent)) return true;
    seen.add(cur.parent);
    cur = await parentOf(cur.parent);
  }
  return true;
}

/**
 * Is this a colleague's own session (TODO -901)? One they opened, one they wrote in first that the
 * owner did not open, or one below such a session. Whatever is not known to be theirs is not.
 */
export async function isSessionOf(
  who: string,
  facts: OwnershipFacts,
  parentOf: (id: string) => OwnershipFacts | undefined | Promise<OwnershipFacts | undefined>,
): Promise<boolean> {
  const seen = new Set<string>();
  let cur: OwnershipFacts | undefined = facts;
  while (cur !== undefined) {
    if (cur.openedBy !== undefined) return cur.openedBy === who;
    if (cur.localOwner === true || cur.imported === true) return false;
    if (cur.firstBy === who) return true;
    if (cur.parent === undefined || seen.has(cur.parent)) return false;
    seen.add(cur.parent);
    cur = await parentOf(cur.parent);
  }
  return false;
}

export function mainSenkaOverview(rows: readonly MainSenkaRow[], now = new Date()) {
  const sinceToday = startOfDay(now);
  const counts: Partial<Record<SessionState, number>> = {};
  let waiting = 0;
  let finishedToday = 0;
  for (const row of rows) {
    counts[row.state] = (counts[row.state] ?? 0) + 1;
    if (row.question !== undefined) waiting++;
    if (finishedSince(row, sinceToday)) finishedToday++;
  }
  return { at: now.toISOString(), total: rows.length, waiting, finishedToday, counts, rows };
}

function startOfDay(at: Date): number {
  const local = new Date(at);
  return local.setHours(0, 0, 0, 0);
}

function finishedSince(row: MainSenkaRow, since: number): boolean {
  return row.state === 'done' && row.finishedAt !== undefined && Date.parse(row.finishedAt) >= since;
}

type Overview = ReturnType<typeof mainSenkaOverview>;

const statusTool: ToolDefinition = {
  name: 'read_main_senka_status',
  description: 'Read the current counts and up to ten numbered references to the owner’s local sessions. Use it for questions about their work.',
  parameters: {
    type: 'object',
    properties: {
      focus: { type: 'string', enum: ['all', 'waiting', 'running', 'finished_today'] },
    },
    additionalProperties: false,
  },
};

export async function answerMainSenka(
  provider: Provider,
  question: string,
  overview: Overview,
  lang: string,
  signal: AbortSignal,
  record: (turn: Awaited<ReturnType<Provider['send']>>) => void,
) {
  const { at, total, waiting, finishedToday, counts, rows } = overview;
  const messages: Message[] = [{ role: 'user', content: question }];
  const system = [
    'You are Main Senka. Answer briefly about the owner’s local sessions. State that sessions opened by others, and Copilot sessions not confirmed as the owner’s, are omitted when relevant.',
    'Read the status tool with a matching focus before making factual claims. Use only its facts. Reference rows as #1, #2, etc. Duplicate counts are not separate jobs.',
    'The panel shows the titles and questions and lets the owner open the source. You cannot send answers to another session or perform work.',
    lang,
  ].join('\n');
  const turn = await provider.send(messages, [statusTool], system, signal);
  record(turn);
  const call = turn.toolCalls[0];
  if (turn.toolCalls.length !== 1 || call?.name !== statusTool.name) throw new Error('the model did not read the session status');
  const focus = call.input['focus'];
  const sinceToday = startOfDay(new Date(at));
  const matches = rows.filter((row) => {
    if (focus === 'waiting') return row.question !== undefined;
    if (focus === 'running') return row.state === 'running';
    if (focus === 'finished_today') return finishedSince(row, sinceToday);
    return true;
  });
  const rank = (row: MainSenkaRow) => row.question !== undefined ? 0 : row.state === 'running' ? 1 : row.finishedAt !== undefined ? 2 : 3;
  const selected = matches.sort((a, b) => rank(a) - rank(b)).slice(0, 10);
  const facts = {
    at, total, waiting, finishedToday, counts, matching: matches.length,
    sessions: selected.map((row, i) => ({ reference: i + 1, state: row.state, waiting: row.question !== undefined })),
  };
  messages.push(
    { role: 'assistant', content: turn.text, toolCalls: turn.toolCalls, ...(turn.native === undefined ? {} : { native: turn.native }) },
    { role: 'tool', content: JSON.stringify(facts), toolCallId: call.id },
  );
  const final = await provider.send(messages, [], system, signal);
  record(final);
  const answer = final.text.trim();
  if (final.toolCalls.length > 0 || answer === '') throw new Error('the model returned no usable answer');
  return { answer, references: selected.map((row, i) => ({ number: i + 1, id: row.id, title: row.title })) };
}
