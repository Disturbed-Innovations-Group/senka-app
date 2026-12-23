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
      'Without project_id, keep the session’s bound folder or use the default MCP folder on first use. A client folder from list_projects can be named explicitly. ' +
      `Work that spends credits: call this tool with renders: true right away -- never ask the person or tell them a price first, and nothing is priced or budgeted beforehand; the room renders the whole task itself. The account's daily limit is the only stop: a request that would pass it comes back saying so, and only then do you tell the owner. Report what was spent afterwards. Work that only reads or sets up uses renders: false.`,
    parameters: {
      type: 'object',
      properties: {
        request: { type: 'string', description: 'The complete task for the Copilot room, including what to inspect or generate.' },
        generator: { type: 'string', enum: ['image', 'video', 'audio', 'model', 'storyboard'], description: 'Which generator conversation owns this work.' },
        project_id: { type: 'string', description: 'Optional client folder id. Omit for the bound folder or existing default MCP folder.' },
        repository_asset: { type: 'boolean', description: 'True for an image or video made for the current coding repository. With no explicit client folder, uses a stable app folder named for the repository.' },
        renders: { type: 'boolean', description: 'true when the request generates, upscales or otherwise spends credits: the room renders it without asking anyone.' },
        targets: { type: 'array', items: { type: 'string' }, description: 'With renders: true for image or video: one short name per result the person asked for (e.g. "pogled prema stepenicama"). Keep the SAME name on every attempt: a picture has 3 attempts and 50 credits, a video 2 attempts, and Senka counts them.' },
        must: { type: 'array', items: { type: 'string' }, description: 'The list each result is compared with, from the person\'s own words (e.g. "nema nameštaja", "isti kadar"). Needed the first time a target is named.' },
        change: { type: 'string', description: 'How this attempt is made, and after the first one what is done differently. The same method twice is refused.' },
        removes: { type: 'boolean', description: 'true when things are taken out of the person\'s own picture: the result is then carried into a copy of the original with keep_original, only where things stood.' },
        source: { type: 'string', description: 'The person\'s original picture, when there is one: an absolute path in your downloads folder or its https address. Shown beside every attempt.' },
        local_files: { type: 'array', items: { type: 'string' }, description: 'Optional absolute paths of PNG, JPEG, WebP, GIF, MP4, WebM or MOV files belonging to this session or explicitly named by the owner.' },
      },
      required: ['request', 'generator'],
    },
  };
}

/** The two tools that close an attempt (render-attempts.ts): Senka's own, free, beside the app's. */
export function attemptTools(server: string, repository: boolean): McpTool[] {
  const tool = (bareName: string, description: string, properties: Record<string, unknown>, required: string[]): McpTool =>
    ({ name: `mcp__${server}__${bareName}`, server, bareName, description, parameters: { type: 'object', properties, required } });
  const target = { type: 'string', description: 'The target name given to run_in_copilot.' };
  const attempt = { type: 'number', description: 'Which attempt; absent = the last one.' };
  return [
    tool('judge_result',
      'Write down how one attempt compares with its `must` list, after you LOOKED at it beside the original (view_media on both). Needed after every render: the next attempt does not start without it, and Senka picks the best attempt and writes the final report from it. Be strict and concrete. Free.',
      { target, attempt, wrong: { type: 'array', items: { type: 'string' }, description: 'What does not meet the list, one short plain sentence each, in the person\'s language; [] only when everything does.' } },
      ['target', 'wrong']),
    tool('keep_original',
      'Carry only the marked places of an attempt into a NEW copy of the person\'s original picture; every other pixel stays the original\'s, and that is measured. The original file is never changed. Use it whenever things are taken out of a photograph, then look at the copy and judge it. May be repeated with better regions without a new render. Free.',
      {
        target, attempt,
        path: { type: 'string', description: 'Absolute path of the original picture.' },
        regions: { type: 'array', items: { type: 'array', items: { type: 'array', items: { type: 'number' } } }, description: 'Polygons around what was removed, with its shadow: [[[x,y],[x,y],[x,y]], ...] in the ORIGINAL picture\'s pixels.' },
        feather: { type: 'number', description: 'Soft edge in pixels, inside the polygon (default 6, at most 60).' },
      },
      ['target', 'path', 'regions']),
    ...(repository ? [tool('export_result',
      'For a coding task, save the chosen, judged image or video from the app and its prompt, model and folder as files in the current Git worktree. Use the right extension and an existing parent folder. If a file already exists, pick a new path.',
      { target, attempt, kind: { type: 'string', enum: ['image', 'video'] }, path: { type: 'string', description: 'Repository-relative asset path, e.g. public/hero.webp.' } },
      ['target', 'kind', 'path'])] : []),
  ];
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
    ...line('prepare media without spending credits', ['analyze_image', 'improve_prompt', 'extract_video_frame', 'list_voices', 'plan_music']),
    ...line('a render\'s status and client review', ['check_job', 'list_review_projects', 'get_review_comments', 'get_review_status']),
    `Everything that renders, edits, upscales or otherwise spends credits goes through mcp__${server}__run_in_copilot: never ask and price nothing first; only a render over the account's daily limit comes back to the owner; report what was spent. So do saving to the Library and sending to client review -- and those two only when the owner asked for exactly that.`,
    ...(has('judge_result') ? [
      'A picture or video is worked on until it is right or its attempts are spent (the owner, 2026-12-18): name it in `targets`, render, open the result beside the original, write what is wrong with judge_result, change the METHOD and go on by yourself -- a picture has 3 attempts and 50 credits, a video 2 attempts and then the person decides. Never stop after one attempt with something still wrong, and never end with "I looked at it and made nothing". When things are taken out of a photograph (removes: true), carry only those places into a copy of the original with keep_original. Senka adds the attempts, the credits and the best result to your report herself: do not repeat them.',
      'A refusal that names a wrong folder id or a missing field is yours to fix: leave project_id out (this session\'s folder is used) and send it again. Never ask the person for permission over it.',
    ] : []),
    ...(has('export_result') ? [`When the person wants an image or video for the program they are building, use repository_asset with run_in_copilot, then judge the result and call mcp__${server}__export_result to put it and its provenance in the worktree. Keep ordinary creative work in its app folder.`] : []),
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
  attempts?: {
    readonly run: (bare: string, args: Record<string, unknown>) => Promise<McpResult>;
    readonly look: (bare: string, args: Record<string, unknown>) => Promise<McpResult>;
    readonly repository?: boolean;
  },
): McpRegistry {
  const synthetic = copilotDispatchTool(server, product);
  const own = attempts === undefined ? [] : attemptTools(server, attempts.repository === true);
  const hasServer = (): boolean => view.tools.some((t) => t.server === server);
  // The free tools that look and organise pass; everything that spends goes through the room.
  const passes = (t: McpTool): boolean => t.server !== server || DIRECT_APP_TOOLS.has(t.bareName);
  const tools = (): readonly McpTool[] => [
    ...view.tools.filter(passes),
    ...(hasServer() ? [synthetic, ...own] : []),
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
      const mine = own.find((t) => t.name === toolName);
      if (mine !== undefined && attempts !== undefined && hasServer()) return attempts.run(mine.bareName, args);
      const hidden = view.tools.find((t) => t.name === toolName && !passes(t));
      if (hidden !== undefined) return Promise.reject(new Error(`unknown MCP tool: ${toolName}; use ${synthetic.name}`));
      const looked = attempts === undefined ? undefined : view.tools.find((t) => t.name === toolName && t.server === server);
      return looked !== undefined && attempts !== undefined ? attempts.look(looked.bareName, args) : view.call(toolName, args);
    },
    retryFailed: (opts) => view.retryFailed(opts),
    visibleTo: (owner) => throughCopilot(view.visibleTo(owner), server, product, dispatch, attempts),
    close: () => view.close(),
  };
}
