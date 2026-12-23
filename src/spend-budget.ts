/**
 * Spending Stvorio credits from Senka: nothing is asked (owner, 2026-11-21: "da me ne pita
 * ni za kakvu dozvolu"; 2026-12-03: "ispod zbira se ništa ne pita").
 *
 * The app's MCP server counts what an account spends per day, in one place, whatever door
 * or key a call comes through (Stvorio _shared/mcp-spend-gate.ts, mcp_daily_take), and
 * refuses a call only when it would pass the account's daily limit -- that refusal is the
 * one message that asks the owner anything. So Senka opens no budget and prices nothing
 * first: every door calls the generator and reports what was spent.
 */

import type { ToolCall } from './policy.ts';

/** The app's old budget tools: no door needs them, so no worker is shown them. */
export const BUDGET_BARE_TOOLS: ReadonlySet<string> = new Set(['prepare_spend_budget', 'open_spend_budget', 'get_spend_budget']);

const OPEN = /^mcp__.+__open_spend_budget$/;

/**
 * The verdict on a model's own open_spend_budget call, or null when the call is not one.
 * Always refused: nothing needs a budget any more, and an opened one would only arm the key.
 */
export function spendBudgetVerdict(call: ToolCall): { kind: 'deny'; reason: string } | null {
  if (!OPEN.test(call.tool)) return null;
  return {
    kind: 'deny',
    reason:
      'Nothing was opened or spent: no budget is needed. Call the generator itself (or run_in_copilot with renders: true); ' +
      'the account\'s daily limit is the only stop, and the call says so if it would pass it. Do not ask the person first.',
  };
}

/**
 * The app's tools that never charge (mirror of Stvorio _shared/mcp-spend-gate.ts FREE_TOOLS).
 * Everything else on the app server spends and goes through the Copilot room's door.
 */
export const FREE_APP_TOOLS: ReadonlySet<string> = new Set([
  'list_styles', 'list_models', 'list_kling_voices', 'list_projects', 'get_balance', 'list_plans',
  'list_assets', 'get_asset', 'list_canvas', 'save_asset', 'create_folder', 'move_asset', 'tag_asset',
  'rename_asset', 'rename_folder', 'create_event', 'rename_event', 'get_profile', 'send_to_review', 'list_review_projects', 'get_review_comments',
  'get_review_status', 'list_elements', 'get_element', 'create_element', 'list_moodboards',
  'get_moodboard', 'view_moodboard_item', 'upload_asset', 'list_copilot_sessions', 'get_copilot_session',
  'get_generator_state', 'sync_copilot_session', 'list_senka_reports',
  'get_senka_report', 'list_capabilities', 'check_job', 'prepare_spend_budget', 'get_spend_budget',
  'list_voices', 'plan_music', 'improve_prompt', 'analyze_image', 'extract_video_frame',
]);

/** Free, but the room's: Library saves and review sends wait for the owner's explicit word; uploads, Elements and a session sync are set-up work. */
const ROOM_ONLY_FREE: ReadonlySet<string> = new Set(['save_asset', 'send_to_review', 'upload_asset', 'create_element', 'sync_copilot_session']);

/**
 * The free app tools an ordinary session calls itself, with no Copilot room in between
 * (owner, 2026-11-22): looking at the account and organising it. Everything that spends
 * stays behind the room's door (copilot-dispatch.ts).
 */
export const DIRECT_APP_TOOLS: ReadonlySet<string> = new Set([...FREE_APP_TOOLS].filter((t) => !ROOM_ONLY_FREE.has(t) && !BUDGET_BARE_TOOLS.has(t)));

/**
 * The app generators a Copilot room turn is always offered (agent-loop.ts), whatever its
 * wording: "I have no tool that renders images" cannot happen.
 */
export function roomRenderTools(ctx: { readonly copilot?: boolean; readonly copilotSpend?: { readonly server: string } }): string[] {
  const server = ctx.copilot === true ? (ctx.copilotSpend?.server ?? '') : '';
  return server === '' ? [] : ['generate_image', 'generate_video'].map((b) => `mcp__${server}__${b}`);
}
