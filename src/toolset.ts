/**
 * Which tools to offer on a given turn.
 *
 * Measured 2026-09-19 on this machine: 58 tools, 96,725 bytes of JSON schema --
 * roughly 24,000 tokens sent on EVERY call. A ten-step turn spends a quarter of
 * a million tokens describing tools it never uses, and the built-ins it does
 * use sit at the far end of a list the model has to read past.
 *
 * So MCP tools are filtered by the request; the built-ins never are.
 *
 * The asymmetry is deliberate. The built-in set is small, general and the
 * reason this system can work at all -- a worker that cannot read because the
 * word "read" was missing from the request is broken. MCP tools are many,
 * specific, and each one is only ever wanted by a request that is obviously
 * about it: nobody needs `generate_video` while fixing a test.
 *
 * Matching is on the tool's NAME and DESCRIPTION, not on a hand-kept list of
 * topics. A list would go stale the day a server adds a tool, and the failure
 * would be silent: the tool is simply never offered, and the model looks
 * incapable rather than under-informed.
 */

import type { ToolDefinition } from './tools.ts';

export interface ToolSelection {
  readonly tools: readonly ToolDefinition[];
  /** How many MCP tools were held back, so the saving can be seen rather than assumed. */
  readonly withheld: number;
}

/** Below this, filtering costs more in surprise than it saves in tokens. */
const ALWAYS_OFFER_ALL_BELOW = 12;

/**
 * Ceiling on the MCP schema sent with one call, on EVERY path.
 *
 * Measured 2026-10-12: adding REA (reverse engineering, 170 tools, 429,270
 * bytes) took the full surface from 50,277 to 479,547 bytes -- about 120,000
 * tokens per call -- and 7 of 10 ordinary requests, mostly Serbian, matched no
 * tool and fell through to "offer everything". The old fallbacks had no size
 * at all, so one large server made every such turn ten times dearer. 40,000
 * holds the whole stvorio server (34,920 B) and twice a healthy matched turn
 * (~19 KB).
 */
export const MAX_MCP_TOOL_BYTES = 40_000;

/** What one tool costs in the request: the unit the budget above is measured in. */
export function toolBytes(t: ToolDefinition): number {
  return JSON.stringify(t.parameters ?? {}).length + t.name.length + (t.description ?? '').length;
}

function serverOf(t: ToolDefinition): string {
  return /^mcp__(.+?)__/.exec(t.name)?.[1] ?? '';
}

/**
 * Admit tools in the given order until `limit` or the byte budget is reached.
 * Stops at the first tool that would cross the budget, so order decides what
 * is kept. The first tool is always admitted: an MCP surface that exists is
 * never offered as nothing.
 */
function admit(ordered: readonly ToolDefinition[], limit: number, budget: number): ToolDefinition[] {
  const out: ToolDefinition[] = [];
  let used = 0;
  for (const t of ordered) {
    if (out.length >= limit) break;
    const b = toolBytes(t);
    if (out.length > 0 && used + b > budget) break;
    out.push(t);
    used += b;
  }
  return out;
}

/**
 * The floor for a request that matched nothing: one tool from each server in
 * turn, in roster order and each server's own order. Every connected server is
 * represented while the budget allows, so the model still sees what kinds of
 * thing it can reach -- without the whole surface riding along.
 */
function fairShare(mcp: readonly ToolDefinition[], limit: number, budget: number): ToolDefinition[] {
  const byServer = new Map<string, ToolDefinition[]>();
  for (const t of mcp) {
    const s = serverOf(t);
    const list = byServer.get(s);
    if (list === undefined) byServer.set(s, [t]);
    else list.push(t);
  }
  const queues = [...byServer.values()];
  const interleaved: ToolDefinition[] = [];
  for (let i = 0; interleaved.length < mcp.length; i++) {
    for (const q of queues) {
      const t = q[i];
      if (t !== undefined) interleaved.push(t);
    }
  }
  return admit(interleaved, limit, budget);
}

/** Words too common to tell anything apart. */
const STOP = new Set([
  'the', 'a', 'an', 'and', 'or', 'of', 'to', 'in', 'on', 'for', 'with', 'from', 'by', 'at', 'as',
  'is', 'are', 'was', 'be', 'it', 'this', 'that', 'these', 'those', 'you', 'me', 'my', 'we',
  'do', 'does', 'did', 'can', 'will', 'would', 'should', 'get', 'use', 'make', 'run', 'add',
  'new', 'all', 'any', 'one', 'two', 'not', 'no', 'if', 'then', 'so', 'but', 'what', 'how', 'why',
  'file', 'files', 'code', 'test', 'tests', 'please', 'need', 'want', 'like', 'just',
]);

const WORD_ALIASES: Readonly<Record<string, string>> = {
  budzet: 'budget',
};

function words(text: string): Set<string> {
  const out = new Set<string>();
  const plain = text.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  for (const raw of plain.split(/[^a-z0-9]+/)) {
    // Three characters is where a token starts carrying meaning: "db" and "ui"
    // match everything, and dropping them costs one rare hit.
    if (raw.length < 3 || STOP.has(raw)) continue;
    out.add(raw);
    // Language aliases translate intent, not tool names; the roster remains the source of topics.
    const alias = WORD_ALIASES[raw];
    if (alias !== undefined) out.add(alias);
    // A crude singular, so "videos" finds `generate_video`.
    if (raw.endsWith('s') && raw.length > 4) out.add(raw.slice(0, -1));
  }
  return out;
}

/** What one word found in a tool's NAME scores; a description word scores 1. */
const NAME_WEIGHT = 10;

/**
 * Score one MCP tool against the request.
 *
 * The NAME weighs far more than the description: a server's description is
 * marketing prose that mentions half its domain, while its name is what the
 * author thought the tool does.
 */
function score(tool: ToolDefinition, want: ReadonlySet<string>): number {
  const name = words(tool.name.replace(/^mcp__[^_]+__/, ''));
  const desc = words(tool.description ?? '');

  let n = 0;
  for (const w of want) {
    if (name.has(w)) n += NAME_WEIGHT;
    else if (desc.has(w)) n += 1;
  }
  return n;
}

/**
 * Pick the tools for this turn.
 *
 * `builtins` are always returned in full. `mcp` is filtered to what the request
 * plausibly wants, plus a floor of the highest-scoring few so a vaguely worded
 * request still reaches something.
 */
export function selectTools(
  builtins: readonly ToolDefinition[],
  mcp: readonly ToolDefinition[],
  request: string,
  limit = 12,
  budget = MAX_MCP_TOOL_BYTES,
  preferred: readonly string[] = [],
): ToolSelection {
  // A small MCP surface is not worth filtering: the tokens saved are few and
  // the chance of hiding the one tool that mattered is not. Small in BYTES as
  // well as in count -- a dozen tools of 17 KB each is not small.
  if (mcp.length <= ALWAYS_OFFER_ALL_BELOW && mcp.reduce((n, t) => n + toolBytes(t), 0) <= budget) {
    return { tools: [...builtins, ...mcp], withheld: 0 };
  }

  const pick = (chosen: readonly ToolDefinition[]): ToolSelection => ({
    tools: [...builtins, ...chosen],
    withheld: mcp.length - chosen.length,
  });
  // A short continuation ("continue", "nastavi", "ajde") carries little
  // vocabulary of its own. Keep the MCP tools used in the immediately previous
  // turn at the front, while the same count and byte ceilings still decide how
  // many fit. Unknown or no-longer-connected names are simply ignored.
  const preferredSet = new Set(preferred);
  const prior = mcp.filter((t) => preferredSet.has(t.name));
  const withPrior = (chosen: readonly ToolDefinition[]): ToolDefinition[] => {
    const seen = new Set<string>();
    return admit([...prior, ...chosen].filter((t) => !seen.has(t.name) && seen.add(t.name)), limit, budget);
  };

  // No word to match on, or no tool matched: never "everything" -- that path
  // once shipped 479,547 bytes per call -- and never nothing, which reads as
  // the model having forgotten what it can do. A bounded slice of every server.
  const want = words(request);
  if (want.size === 0) return pick(withPrior(fairShare(mcp, limit, budget)));

  const ranked = mcp
    .map((t) => ({ t, n: score(t, want) }))
    .filter((x) => x.n > 0)
    .sort((a, b) => b.n - a.n);
  if (ranked.length === 0) return pick(withPrior(fairShare(mcp, limit, budget)));

  // One server may not take more than half the slots while another server
  // still has a matching tool: a 170-tool server matches some word of almost
  // any request by sheer vocabulary. Slots nobody else can use go back to it.
  // The cap only orders tools WITHIN a tier: a description-only match never
  // displaces a name match. Measured 2026-10-12: capping across tiers swapped
  // stvorio's video tools for REA tools that merely mention "video", and the
  // turn grew from 19 KB to 34 KB.
  const cap = Math.ceil(limit / 2);
  const capped = (tier: readonly ToolDefinition[]): ToolDefinition[] => {
    const perServer = new Map<string, number>();
    const first: ToolDefinition[] = [];
    const rest: ToolDefinition[] = [];
    for (const t of tier) {
      const s = serverOf(t);
      const n = perServer.get(s) ?? 0;
      if (n < cap) {
        first.push(t);
        perServer.set(s, n + 1);
      } else rest.push(t);
    }
    return [...first, ...rest];
  };
  const named = ranked.filter((x) => x.n >= NAME_WEIGHT).map((x) => x.t);
  const described = ranked.filter((x) => x.n < NAME_WEIGHT).map((x) => x.t);
  return pick(withPrior([...capped(named), ...capped(described)]));
}

/**
 * Phase 4 (docs/PLAN-kontekst-usteda.md): the tool list goes BEFORE the system prompt in the
 * cache, so a list that changes between messages reads nothing from the cache (measured
 * 2026-12-22: 43% of message pairs). The list is chosen once per session; a tool kept out of it
 * is reached through these two, which leave the list as it is -- a live process is started with
 * its tools and cannot take new ones mid-turn anyway.
 */
export const FIND_TOOLS_NAME = 'find_tools';
export const CALL_TOOL_NAME = 'call_tool';
/** What one find_tools answer may carry: half the list's own ceiling. */
const FIND_BUDGET = 20_000;

/** The groups (MCP servers) with tools kept out of the list, in one line: "stvorio (22), rea (170)". */
export function groupLine(withheld: readonly ToolDefinition[]): string {
  const n = new Map<string, number>();
  for (const t of withheld) n.set(serverOf(t), (n.get(serverOf(t)) ?? 0) + 1);
  return [...n].map(([s, k]) => `${s} (${k})`).join(', ');
}

/** The two unlocking tools, or none when every MCP tool is already in the list. */
export function unlockTools(withheld: readonly ToolDefinition[]): ToolDefinition[] {
  if (withheld.length === 0) return [];
  return [
    {
      name: FIND_TOOLS_NAME,
      description: `More tools are connected than your list shows. Not in it, by group: ${groupLine(withheld)}. Call this with a group or with words for what you need; it answers with those tools' names, what they do and their input. Run one with ${CALL_TOOL_NAME}.`,
      parameters: {
        type: 'object',
        properties: {
          group: { type: 'string', description: 'One group from the list above' },
          words: { type: 'string', description: 'What the tool should do' },
        },
      },
    },
    {
      name: CALL_TOOL_NAME,
      description: `Run a tool ${FIND_TOOLS_NAME} showed you. It goes through the same checks as any tool in your list.`,
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'The tool name, exactly as find_tools gave it' },
          input: { type: 'object', description: 'Its input, as find_tools described it' },
        },
        required: ['name'],
      },
    },
  ];
}

/** The answer to find_tools: the matching withheld tools with their input schemas. */
export function findTools(withheld: readonly ToolDefinition[], input: Readonly<Record<string, unknown>>): string {
  const group = typeof input['group'] === 'string' ? input['group'].trim() : '';
  const want = typeof input['words'] === 'string' ? input['words'].trim() : '';
  const pool = group === '' ? withheld : withheld.filter((t) => serverOf(t) === group);
  if (pool.length === 0) return `ERROR: no tool kept out of your list${group !== '' ? ` is in the group "${group}"` : ''}. Groups: ${groupLine(withheld) || 'none'}.`;
  const found = want === '' ? admit(pool, 12, FIND_BUDGET) : selectTools([], pool, want, 12, FIND_BUDGET).tools;
  const shown = found.map((t) => ({ name: t.name, description: t.description ?? '', input: t.parameters ?? {} }));
  const more = pool.length > found.length ? `\n${found.length} of ${pool.length} shown; other words show others.` : '';
  return `${JSON.stringify(shown)}${more}`;
}

/** The tool a call really runs: call_tool's inner tool when it names a connected MCP tool, else the call itself. */
export function calledTool<T extends { readonly name: string; readonly input: Readonly<Record<string, unknown>> }>(call: T, mcp: readonly ToolDefinition[]): T {
  if (call.name !== CALL_TOOL_NAME) return call;
  const name = call.input['name'];
  if (typeof name !== 'string' || !mcp.some((t) => t.name === name)) return call;
  const inner = call.input['input'];
  return { ...call, name, input: inner !== null && typeof inner === 'object' && !Array.isArray(inner) ? (inner as Record<string, unknown>) : {} };
}

/**
 * What one tool result carries to the MODEL (Phase 5, docs/PLAN-kontekst-usteda.md): every
 * later step of the turn sends it again, so 60,000 characters once became 15,000 tokens on
 * every call after it. The start and the end stay (a command's header and its verdict); the
 * whole output stays in the session's log for `history`. `read` pages itself and is left whole.
 */
export const MODEL_RESULT_CHARS = 20_000;

export function forModel(tool: string, s: string): string {
  if (tool === 'read' || s.length <= MODEL_RESULT_CHARS) return s;
  const half = MODEL_RESULT_CHARS / 2;
  return `${s.slice(0, half)}\n\n[${s.length - MODEL_RESULT_CHARS} characters cut from the middle; the whole output is in this session's log (history)]\n\n${s.slice(-half)}`;
}
