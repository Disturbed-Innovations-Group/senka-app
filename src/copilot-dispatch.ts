/**
 * The Stvorio door of an ordinary Senka turn. Everything that spends credits or
 * sets a generator up is one request that runs inside a dedicated Copilot room;
 * looking at the account and organising it (spend-budget.ts DIRECT_APP_TOOLS)
 * the turn does itself. Copilot turns themselves receive the raw tools.
 */

import type { McpRegistry, McpResult, McpTool } from './mcp.ts';
import { ROOM_MEDIA_PREFIX } from './app-mirror.ts';
import { DIRECT_APP_TOOLS } from './spend-budget.ts';

export const COPILOT_DISPATCH_BARE = 'run_in_copilot';

export function copilotDispatchTool(server: string, product: string): McpTool {
  return {
    name: `mcp__${server}__${COPILOT_DISPATCH_BARE}`,
    server,
    bareName: COPILOT_DISPATCH_BARE,
    description:
      `Run the whole ${product} request inside this Senka session's dedicated ${product} Copilot conversation and wait for its answer. ` +
      'Use this for every generation, edit, upscale and anything else that spends credits, and for what only the room does: setting a generator up, saving to the Library, sending to review, uploading, making Elements. ' +
      `Looking and organising -- folders, a canvas, the library, elements, moodboards, a render's status, a new folder, moving, tagging, renaming -- are this server's own free tools (mcp__${server}__list_projects and the rest): call those yourself, in any folder of the account, without asking. ` +
      'Image and video files attached to the same Senka message are forwarded to that room automatically; say which reference, frame or video slots the request wants, never paste local paths into request. ' +
      'A file on this computer that was NOT attached goes in local_files by its absolute path, from any folder of this computer. Hidden metadata (GPS, phone, capture time) is removed from every forwarded file. ' +
      'Omit project_id to use the same default MCP folder the product generation tools already use; any folder of the account (its id from list_projects) may be named. ' +
      `Work that spends credits: call this tool with renders: true right away -- never ask the person or tell them a price first, and nothing is priced or budgeted beforehand; the room renders the whole task itself. The account's daily limit is the only stop: a request that would pass it comes back saying so, and only then do you tell the owner. Report what was spent afterwards. Work that only reads or sets up uses renders: false.`,
    parameters: {
      type: 'object',
      properties: {
        request: { type: 'string', description: 'The complete task for the Copilot room, including what to inspect or generate.' },
        generator: { type: 'string', enum: ['image', 'video', 'audio', 'model', 'storyboard'], description: 'Which generator conversation owns this work.' },
        project_id: { type: 'string', description: 'Optional folder id. Omit for the existing default MCP folder.' },
        renders: { type: 'boolean', description: 'true when the request generates, upscales or otherwise spends credits: the room renders it without asking anyone.' },
        local_files: { type: 'array', items: { type: 'string' }, description: 'Optional absolute paths of PNG, JPEG, WebP, GIF, MP4, WebM or MOV files belonging to this session or explicitly named by the owner.' },
      },
      required: ['request', 'generator'],
    },
  };
}

/**
 * What an ordinary session that works with the app is told about it (owner, 2026-11-22: "Senka je
 * mozak, Stvorio su ruke"). Measured that day: such a session knew one sentence about one door, so
 * it had nothing to propose from and answered "I cannot do that from here". Built from the tools
 * this turn really holds (`bare`), so it promises nothing that is not there; naming them by their
 * full name is also what puts them on the table (agent-loop.ts namedMcp).
 */
export function appMap(server: string, product: string, bare: readonly string[]): string {
  const has = (t: string): boolean => bare.includes(t);
  const full = (ts: readonly string[]): string => ts.filter(has).map((t) => `mcp__${server}__${t}`).join(', ');
  const line = (label: string, ts: readonly string[]): string[] => (ts.some(has) ? [`- ${label}: ${full(ts)}`] : []);
  const missing = [
    ...(has('list_events') || has('create_event') ? [] : ['listing or making an event on its own (an event is named together with its folder)']),
    ...(has('get_profile') ? [] : ['reading or changing the profile']),
  ];
  return [
    `${product.toUpperCase()} IS THE OWNER'S OWN ACCOUNT. The key this Senka holds signs in as the owner, so the owner here and the owner in ${product} are one person: every event, folder, canvas, library asset, element and moodboard that account holds is yours to read and to organise, in any folder, without asking and without the owner naming it first. Never answer that something cannot be done from here before you have called the tool for it.`,
    `How ${product} is laid out: an event (a client job) holds folders; a folder has five generators -- image, video, audio, model (3D) and storyboard -- and one canvas of their results; the Library holds every saved asset; Elements are saved characters, products and props; moodboards and client review sit beside them.`,
    'Free, called by you directly:',
    ...line('find your way', ['list_projects', 'list_events', 'list_canvas', 'get_generator_state', 'list_copilot_sessions', 'get_copilot_session']),
    ...line('library, elements, moodboards', ['list_assets', 'get_asset', 'list_elements', 'get_element', 'list_moodboards', 'get_moodboard', 'view_moodboard_item']),
    ...line('organise', ['create_folder', 'create_event', 'rename_event', 'move_asset', 'tag_asset', 'rename_asset', 'rename_folder']),
    ...line('what it can do and what it costs', ['list_capabilities', 'list_models', 'list_styles', 'get_balance', 'get_profile']),
    ...line('a render\'s status and client review', ['check_job', 'list_review_projects', 'get_review_comments', 'get_review_status']),
    `Everything that renders, edits, upscales or otherwise spends credits goes through mcp__${server}__run_in_copilot: never ask and price nothing first; only a render over the account's daily limit comes back to the owner; report what was spent. So do saving to the Library and sending to client review -- and those two only when the owner asked for exactly that.`,
    `Moving work between generators is yours to do: take the result's url from the canvas and name it in the next run_in_copilot request as the start frame, end frame or reference of the other generator; a file on this computer goes in local_files. Never ask the owner to carry a picture from one generator to another.`,
    `Deleting does not exist: no tool removes an asset, a folder, an element or an event. Asked to delete, say so in one sentence and stop -- no follow-up question, no other way around.${missing.length > 0 ? ` Not built yet either: ${missing.join('; ')}. Say "that is not built in ${product}", never "I cannot do that from here".` : ''}`,
    `After a result, name one or two concrete things ${product} can do with it as the next step (animate the still, upscale it, a reference sheet or an Element from it, sound for the video, a 3D model, send it to review).`,
  ].join('\n');
}

/** Told after a room answer that carries media: Senka already shows it under the answer, so the worker goes on or ends (owner, 2026-11-21). */
export const MEDIA_SHOWN =
  'The media above is already shown to the person under your answer, with its links. Do not download it or open it to review it. ' +
  'If the task still has steps, go on with them now; when nothing is left, call done at once and list every link.';

/** The room's answer and, when it carries media, MEDIA_SHOWN. */
function answered(r: McpResult): McpResult {
  return r.text.split('\n').some((l) => l.startsWith(ROOM_MEDIA_PREFIX)) ? { ...r, text: [r.text, '', MEDIA_SHOWN].join('\n') } : r;
}

export function throughCopilot(
  view: McpRegistry,
  server: string,
  product: string,
  // `renders`: the room renders it itself (daemon.ts spendConfirmedTurns). Nothing is priced or opened first:
  // the app counts the account's daily total on its server and refuses only past the limit.
  dispatch: (args: Record<string, unknown>, renders: boolean) => Promise<McpResult>,
): McpRegistry {
  const synthetic = copilotDispatchTool(server, product);
  const hasServer = (): boolean => view.tools.some((t) => t.server === server);
  // The free tools that look and organise pass; everything that spends goes through the room.
  const passes = (t: McpTool): boolean => t.server !== server || DIRECT_APP_TOOLS.has(t.bareName);
  const tools = (): readonly McpTool[] => [
    ...view.tools.filter(passes),
    ...(hasServer() ? [synthetic] : []),
  ];
  const send = async (args: Record<string, unknown>): Promise<McpResult> => answered(await dispatch(args, args['renders'] === true));
  return {
    get tools() { return tools(); },
    get connected() { return view.connected; },
    get failed() { return view.failed; },
    call(toolName, args) {
      if (toolName === synthetic.name) {
        return hasServer() ? send(args) : Promise.reject(new Error(`unknown MCP tool: ${toolName}`));
      }
      const hidden = view.tools.find((t) => t.name === toolName && !passes(t));
      if (hidden !== undefined) return Promise.reject(new Error(`unknown MCP tool: ${toolName}; use ${synthetic.name}`));
      return view.call(toolName, args);
    },
    retryFailed: (opts) => view.retryFailed(opts),
    visibleTo: (owner) => throughCopilot(view.visibleTo(owner), server, product, dispatch),
    close: () => view.close(),
  };
}
