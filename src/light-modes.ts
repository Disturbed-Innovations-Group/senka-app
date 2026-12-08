/**
 * The light modes of the Multi menu (owner, 2026-12-07): Chat, Research,
 * Review, Debate and Verify.
 *
 * None of them is a work turn. They skip the classifier, the supervisor, the
 * isolation into a worktree, the proof gate and the end-of-turn checks -- the
 * owner wants ChatGPT-like answers, not a 2-minute agent run. What a mode may
 * touch is its allow-list below, enforced by the policy gate and the loop
 * (PolicyContext.onlyTools), never only by the prompt.
 */
import type { Usage } from './cost.ts';
import type { Message, Provider } from './providers.ts';

export type LightMode = 'chat' | 'research' | 'review' | 'debate' | 'verify';
export const LIGHT_MODES: readonly LightMode[] = ['chat', 'research', 'review', 'debate', 'verify'];
export function isLightMode(m: unknown): m is LightMode {
  return typeof m === 'string' && (LIGHT_MODES as readonly string[]).includes(m);
}

/** The only tools each looping mode is offered and may run. Debate and Verify run no tool at all. */
export const LIGHT_TOOLS: { readonly [K in 'chat' | 'research' | 'review']: ReadonlySet<string> } = {
  // Reads the repository, the Obsidian vault (a folder on disk) and the web. Nothing that writes or runs.
  chat: new Set(['read', 'read_many', 'list', 'grep', 'glob', 'fetch', 'view_media', 'web_search', 'research', 'done']),
  // The web only, and a page to put the report with its sources on.
  research: new Set(['web_search', 'research', 'fetch', 'publish_page', 'page_design', 'done']),
  // The diff is in the task; the reviewer may open the files around it.
  review: new Set(['read', 'read_many', 'list', 'grep', 'glob', 'done']),
};

/** Steps a looping mode may take: a lookup or three, never an investigation. */
export const LIGHT_MAX_STEPS = { chat: 8, research: 14, review: 12 } as const;

const NO_CHANGE =
  'You change nothing: writing, editing, the shell, git, merges and delegates are not offered, and the system refuses them if called.';

export function lightSystem(mode: 'chat' | 'research' | 'review', o: { readonly vault: string | null; readonly lang?: string }): string {
  const lang = `Answer in ${o.lang ?? 'the language the person wrote in'}.`;
  if (mode === 'chat') {
    return [
      'CHAT MODE. You are talking with the person, like a chat assistant -- not working on a task.',
      'Answer fast and directly, in plain prose. No plan, no step list, no five-point report, no "next steps" unless asked.',
      'You may look things up when the answer needs it: read and search the files of this session\'s folder (Senka\'s code and its history)' +
        (o.vault !== null ? `, search the owner's Obsidian vault at ${o.vault} (grep / glob / read there: Projects/<name>/Decisions, Incidents, the daily notes)` : '') +
        ', and search the web. Usually zero to three calls, then answer.',
      NO_CHANGE,
      'If the person wants something built or changed, say what you would do; they switch Chat off to have it done.',
      lang,
    ].join('\n');
  }
  if (mode === 'research') {
    return [
      'RESEARCH MODE. Answer the question from the public web only: web_search, research, fetch.',
      'Write a short report with numbered citations [1] [2] and the source list at the end; publish it with publish_page (markdown) when it is longer than a few paragraphs, and answer with its gist.',
      'You do not read the files of this machine. ' + NO_CHANGE,
      lang,
    ].join('\n');
  }
  return [
    'REVIEW MODE. You are a reviewer from another vendor than the one who wrote this code. Read the diff in the task as someone else\'s pull request.',
    'Report findings only: bugs, missed callers, silent failures (swallowed errors, fallbacks instead of errors), security, broken tests, scope creep. Each finding: file, what is wrong, why it matters, how to fix it. Order by severity. Say plainly when you find nothing serious.',
    'Open the surrounding files when the diff alone cannot settle a finding. ' + NO_CHANGE,
    lang,
  ].join('\n');
}

/** Two providers of different vendors when there are two, else the first two at all. */
export function debatePair<P extends { readonly id: string }>(eligible: readonly P[], prefer?: string): readonly [P, P] | null {
  const first = eligible.find((p) => p.id === prefer) ?? eligible[0];
  const second = eligible.find((p) => p !== first);
  return first === undefined || second === undefined ? null : [first, second];
}

/** The reviewer: never the provider that did the work (none rather than it), the person's pick when it is another one. */
export function reviewerOf<P extends { readonly id: string }>(eligible: readonly P[], wrote: string | undefined, prefer?: string): P | undefined {
  const others = eligible.filter((p) => p.id !== wrote);
  return others.find((p) => p.id === prefer) ?? others[0];
}

export interface DebateTurn {
  readonly provider: string;
  readonly label: string;
  readonly text: string;
}

/**
 * Two models answer EACH OTHER: A answers, B replies to A, A replies to B,
 * then B writes the conclusion (agreements, disagreements, recommendation).
 * Ask all collects independent answers; here each one reads the other's.
 * Plain calls with no tools: a discussion, not an investigation.
 */
export async function runDebate(o: {
  readonly a: Provider;
  readonly b: Provider;
  readonly question: string;
  readonly history?: readonly Message[];
  readonly lang?: string;
  readonly signal?: AbortSignal;
  readonly onTurn?: (t: DebateTurn) => void | Promise<void>;
  readonly onUsage?: (provider: Provider, u: Usage, model: string | undefined) => void;
}): Promise<{ readonly turns: readonly DebateTurn[]; readonly conclusion: string }> {
  const lang = `Answer in ${o.lang ?? 'the language the question is in'}.`;
  const base = `You take part in a short debate between two AI models about the person's question. Be concrete and brief (at most 200 words). Do not call tools. ${lang}`;
  const turns: DebateTurn[] = [];
  const ask = async (p: Provider, label: string, prompt: string): Promise<string> => {
    const r = await p.send([...(o.history ?? []), { role: 'user', content: prompt }], [], base, o.signal);
    if (r.usage !== undefined) o.onUsage?.(p, r.usage, r.model);
    const text = r.text.trim() || '(no answer)';
    const t = { provider: p.id, label, text };
    turns.push(t);
    await o.onTurn?.(t);
    return text;
  };
  const q = `QUESTION:\n${o.question}`;
  const a1 = await ask(o.a, 'opening', `${q}\n\nGive your answer and its main reason.`);
  const b1 = await ask(o.b, 'reply', `${q}\n\nThe other model (${o.a.id}) answered:\n${a1}\n\nReply to it: where it is right, where it is wrong or missing something, and your own answer.`);
  const a2 = await ask(o.a, 'rebuttal', `${q}\n\nYou answered:\n${a1}\n\nThe other model (${o.b.id}) replied:\n${b1}\n\nAnswer its points: concede what is right, defend what still stands.`);
  const conclusion = await ask(
    o.b,
    'conclusion',
    `${q}\n\nThe debate so far:\n[${o.a.id}] ${a1}\n\n[${o.b.id}] ${b1}\n\n[${o.a.id}] ${a2}\n\nWrite the conclusion for the person: where both agree, where they still disagree, and what you recommend. Neutral, at most 150 words.`,
  );
  return { turns, conclusion };
}

/** The tail of a proof's output worth showing: its summary, never the whole log. */
export function verifyTail(output: string, lines = 40): string {
  const all = output.split(/\r?\n/).filter((l) => l.trim() !== '');
  return all.slice(-lines).join('\n');
}
