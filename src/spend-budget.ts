/**
 * Spending Stvorio credits from Senka: no price question and no card (owner, 2026-11-21:
 * "da me ne pita ni za kakvu dozvolu ... može da mi da cenu kao izveštaj potrošeno toliko").
 *
 * Stvorio's MCP server holds the budget and refuses every credit-spending call over it
 * (Stvorio _shared/mcp-spend-gate.ts). `prepare_spend_budget` prices the planned calls
 * on the server and signs an offer; `open_spend_budget` opens a budget for exactly that
 * offer, once (its nonce is unique on the server). The Copilot door opens the newest
 * offer this session priced and has not opened (pendingOffer), marks the room turn it
 * starts, and the worker reports what was spent; nothing else opens a budget, and a room
 * turn without that mark cannot spend (roomSpendVerdict).
 */

import type { McpRegistry, McpResult } from './mcp.ts';
import type { ToolCall } from './policy.ts';

export const BUDGET_BARE_TOOLS: ReadonlySet<string> = new Set(['prepare_spend_budget', 'open_spend_budget', 'get_spend_budget']);

interface Offer {
  credits?: unknown;
  label?: unknown;
  nonce?: unknown;
  exp?: unknown;
  items?: Array<{ tool?: unknown; model?: unknown; credits?: unknown }>;
}

function readOffer(token: unknown): Offer | null {
  if (typeof token !== 'string' || !token.includes('.')) return null;
  try {
    const body = token.split('.', 1)[0]!.replace(/-/g, '+').replace(/_/g, '/');
    const parsed: unknown = JSON.parse(Buffer.from(body, 'base64').toString('utf8'));
    return typeof parsed === 'object' && parsed !== null ? (parsed as Offer) : null;
  } catch {
    return null;
  }
}

/** The offer tokens a prepare_spend_budget answer carries (its JSON `"offer": "<body>.<sig>"`). */
export function offersIn(detail: string): string[] {
  return [...detail.matchAll(/"offer"\s*:\s*"([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)"/g)].map((m) => m[1]!);
}

/** The records pendingOffer reads: the session log, read loosely (state.ts Record_). */
type Rec = { readonly t: string };
type Loose = Readonly<Record<string, unknown>>;

/** The notice the door writes when it opened an offer: that offer never counts again. */
export const SPEND_NOTICE = 'spend';

/** What names an offer on the owner's card and in the log: its nonce. */
export function offerMark(token: string): string {
  return `ponuda ${offerSummary(token).nonce ?? token.slice(0, 24)}`;
}

/** Stvorio signs an offer for a limited time (measured: 15 minutes). */
export function offerExpired(token: string, now = Date.now()): boolean {
  const exp = readOffer(token)?.exp;
  return typeof exp === 'number' && exp <= now;
}

export interface SpendOffer {
  readonly offer: string;
  /** The prepare_spend_budget arguments that priced it, to price the same job again once it expired. */
  readonly priced: Record<string, unknown> | null;
}

/**
 * The newest offer this session priced and has not opened, read from the log at the
 * moment the door needs it. An opened offer closes (the door's SPEND_NOTICE), so no later
 * render can open it again.
 */
export function pendingOffer(records: readonly Rec[]): SpendOffer | null {
  let offer: string | null = null;
  let priced: Record<string, unknown> | null = null;
  const inputs = new Map<string, Record<string, unknown>>();
  let lastInput: Record<string, unknown> | null = null;
  for (const rec of records) {
    const r = rec as Loose;
    if (r['t'] === 'tool' && typeof r['name'] === 'string' && r['name'].endsWith('prepare_spend_budget')) {
      const input = typeof r['input'] === 'object' && r['input'] !== null ? (r['input'] as Record<string, unknown>) : {};
      lastInput = input;
      if (typeof r['callId'] === 'string') inputs.set(r['callId'], input);
    } else if (r['t'] === 'result' && r['ok'] === true && typeof r['detail'] === 'string') {
      const next = offersIn(r['detail']).at(-1);
      if (next === undefined) continue;
      offer = next;
      priced = (typeof r['callId'] === 'string' ? inputs.get(r['callId']) : undefined) ?? lastInput;
    } else if (offer !== null && r['t'] === 'notice' && r['source'] === SPEND_NOTICE && typeof r['detail'] === 'string' && r['detail'].includes(offerMark(offer))) {
      offer = null;
      priced = null;
    }
  }
  return offer === null ? null : { offer, priced };
}

/** The offer's credits and nonce, for messages and logs. */
export function offerSummary(token: string): { credits: number | null; nonce: string | null } {
  const o = readOffer(token);
  return { credits: typeof o?.credits === 'number' ? o.credits : null, nonce: typeof o?.nonce === 'string' ? o.nonce : null };
}

const OPEN = /^mcp__.+__open_spend_budget$/;

/**
 * The verdict on a model's own open_spend_budget call, or null when the call is not one.
 * Always refused: a budget is opened by the Copilot door for the offer the person said yes
 * to (copilot-dispatch.ts), never by a model, so no old or edited offer can open one.
 */
export function spendBudgetVerdict(call: ToolCall): { kind: 'deny'; reason: string } | null {
  if (!OPEN.test(call.tool)) return null;
  return {
    kind: 'deny',
    reason:
      'Nothing was opened or spent: you never open a budget yourself. Price the job with prepare_spend_budget, then call run_in_copilot with renders: true ' +
      'and the door opens exactly that offer; do not ask the person first.',
  };
}

/** The most one call may open by itself; a dearer call is refused with nothing spent. */
export const AUTO_BUDGET_MAX = 2000;

/**
 * The owner's own request typed into a Copilot session in Senka's panel (no door, no app
 * page to click Run it on): a call the app refuses with budget_required gets exactly the
 * server's price opened as a budget, then runs once (owner, 2026-12-03: "neću da imam
 * prepreke između Senke i Stvorija"). Over AUTO_BUDGET_MAX nothing is opened.
 */
export function withAutoBudget(view: McpRegistry, server: string): McpRegistry {
  const prefix = `mcp__${server}__`;
  const call = async (name: string, args: Record<string, unknown>): Promise<McpResult> => {
    try {
      return await view.call(name, args);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      const m = /budget_required\D*?costs (\d+) credits/.exec(msg);
      if (!name.startsWith(prefix) || m === null) throw e;
      const credits = Number(m[1]);
      if (credits > AUTO_BUDGET_MAX) throw new Error(`${msg}\nNothing was opened or spent: ${credits} credits is over the ${AUTO_BUDGET_MAX} credits Senka opens by itself for one call.`);
      const tool = name.slice(prefix.length);
      const offer = offersIn((await view.call(`${prefix}prepare_spend_budget`, { credits, label: `${tool} (Senka, ${credits} credits)`, items: [{ tool, arguments: args }] })).text).at(-1);
      if (offer === undefined) throw e;
      await view.call(`${prefix}open_spend_budget`, { offer });
      return view.call(name, args);
    }
  };
  return {
    get tools() { return view.tools; },
    get connected() { return view.connected; },
    get failed() { return view.failed; },
    call,
    retryFailed: (opts) => view.retryFailed(opts),
    visibleTo: (owner) => withAutoBudget(view.visibleTo(owner), server),
    close: () => view.close(),
  };
}

/**
 * The app's tools that never charge (mirror of Stvorio _shared/mcp-spend-gate.ts FREE_TOOLS).
 * Everything else on the app server spends, so a new billing tool is gated until listed here.
 */
export const FREE_APP_TOOLS: ReadonlySet<string> = new Set([
  'list_styles', 'list_models', 'list_kling_voices', 'list_projects', 'get_balance', 'list_plans',
  'list_assets', 'get_asset', 'list_canvas', 'save_asset', 'create_folder', 'move_asset', 'tag_asset',
  'rename_asset', 'rename_folder', 'create_event', 'rename_event', 'get_profile', 'send_to_review', 'list_review_projects', 'get_review_comments',
  'get_review_status', 'list_elements', 'get_element', 'create_element', 'list_moodboards',
  'get_moodboard', 'view_moodboard_item', 'upload_asset', 'list_copilot_sessions', 'get_copilot_session',
  'get_generator_state', 'sync_copilot_session', 'list_senka_reports',
  'get_senka_report', 'list_capabilities', 'check_job', 'prepare_spend_budget', 'get_spend_budget',
]);

/** Free, but the room's: Library saves and review sends wait for the owner's explicit word; uploads, Elements and a session sync are set-up work. */
const ROOM_ONLY_FREE: ReadonlySet<string> = new Set(['save_asset', 'send_to_review', 'upload_asset', 'create_element', 'sync_copilot_session']);

/** Media-worker utilities are free; keep this mirror narrow so edits still need a budget. */
function isFreeVideoUtility(bare: string, input: Readonly<Record<string, unknown>>, server: string): boolean {
  if (bare === 'extract_video_frame') return true;
  if (bare === 'edit_video' && input['operation'] === 'trim') return true;
  if (bare !== `call_${server}`) return false;
  const args = input['args'];
  return (input['function'] === 'trim-video' || input['function'] === 'extract-video-frame') &&
    (args === undefined || (typeof args === 'object' && args !== null));
}

/**
 * The free app tools an ordinary session calls itself, with no Copilot room in between
 * (owner, 2026-11-22): looking at the account and organising it. Everything that spends
 * stays behind the room's door (copilot-dispatch.ts).
 */
export const DIRECT_APP_TOOLS: ReadonlySet<string> = new Set([...FREE_APP_TOOLS].filter((t) => !ROOM_ONLY_FREE.has(t)));

/**
 * The app generators a Copilot room turn is always offered (agent-loop.ts), whatever its
 * wording: "I have no tool that renders images" cannot happen. A member's view holds no
 * app tools at all, so naming them there offers nothing.
 */
export function roomRenderTools(ctx: { readonly copilot?: boolean; readonly copilotSpend?: { readonly server: string } }): string[] {
  const server = ctx.copilot === true ? (ctx.copilotSpend?.server ?? '') : '';
  return server === '' ? [] : ['generate_image', 'generate_video'].map((b) => `mcp__${server}__${b}`);
}

/**
 * The room's own gate (copilot turns only): a call that spends on the app server runs only
 * in a turn the daemon marked "from Senka, price confirmed" (daemon.ts copilotTurn). The
 * mark is set in code from the dispatch that opened the confirmed offer, never from text.
 */
export function roomSpendVerdict(
  call: ToolCall,
  gate: { readonly server: string; readonly confirmed: boolean } | undefined,
): { kind: 'deny'; reason: string } | null {
  if (gate === undefined || gate.confirmed || gate.server === '') return null;
  const prefix = `mcp__${gate.server}__`;
  if (!call.tool.startsWith(prefix)) return null;
  const bare = call.tool.slice(prefix.length);
  // create_<product>_prompt is free too, matched by shape like daemon.ts does: code never names the product.
  if (FREE_APP_TOOLS.has(bare) || isFreeVideoUtility(bare, call.input, gate.server) || /^create_[a-z0-9]+_prompt$/.test(bare) || OPEN.test(call.tool)) return null;
  return {
    kind: 'deny',
    reason:
      `Nothing was generated or spent: ${bare} spends credits, and this request carries no price the person confirmed. ` +
      'In the app chat set the generator up and offer Run it (propose_generate); a request from Senka renders only after the person confirmed the price there.',
  };
}
