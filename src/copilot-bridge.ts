/**
 * Senka answers the Stvorio Copilot.
 *
 * Stvorio queues a Copilot turn for its owner; this bridge claims it OUTBOUND
 * (nothing reaches this machine from outside), runs it as an ordinary Senka
 * turn in a session kept per Stvorio chat thread, and posts the answer back.
 * The browser reads the answer from Stvorio's own tables, so Senka never has to
 * be reachable -- only awake.
 *
 * The contract is the one the copilot-agent-bridge edge function defines:
 *   heartbeat -> claim -> event(status...) -> complete | fail
 * `complete`/`fail`/`event` answering `ignored` means the person's browser gave
 * up and the built-in Copilot answered instead. The result is then dropped --
 * never retried -- because a second answer would land in a chat that already
 * has one.
 *
 * One turn at a time. A Copilot turn is a person waiting on a chat bubble; two
 * at once would only make both slower.
 */

import { readFile } from 'node:fs/promises';
import { expandVars } from './mcp.ts';
import { sniffImageMime } from './images.ts';
import { COPILOT_WORK_ROOT, slug } from './copilot-work.ts';
import type { TurnEnd } from './room-observer.ts';
import { roomCoreSkill, roomModelGate, roomOf, roomSkills, ROOM_VERSION, isRoomSkillName, type Room, type RoomModelCard } from './copilot-room.ts';

export interface CopilotBridgeConfig {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly label: string;
  readonly names: CopilotNames;
  /** The app's page per generator, `{folder}` standing for the folder id; the panel's "Open in" button. */
  readonly pages?: Readonly<Record<string, string>>;
}

/**
 * The app's name and its MCP server's name, from the config -- never from
 * code: Senka's sources name no product or checkout (no-hardcoded-repo.test.ts),
 * so the same bridge answers any app that speaks this queue contract.
 */
export interface CopilotNames {
  readonly product: string;
  /** The MCP server name as Senka sees it (tools arrive as mcp__<name>__*). Empty: none. */
  readonly mcpServer: string;
  /** The model the person's pictures are made with unless he names another (render-attempts.ts). Absent: the app's own choice. */
  readonly imageModel?: string;
}

const DEFAULT_NAMES: CopilotNames = { product: 'the app', mcpServer: '' };

/**
 * What connecting the app takes, known from the config even before a key is
 * set: the panel names the app, the key's NAME (never a value) and the app's
 * page where a person makes one, so an install without the key can still say
 * how to connect instead of hiding the app.
 */
export interface CopilotSetup {
  readonly product: string;
  /** The `${VAR}` the bridge's key names; '' when the config holds no reference. */
  readonly keyName: string;
  /** The app's MCP server as Senka names it (config/mcp.json); '' when none. */
  readonly mcpServer: string;
  /** The app's page where an MCP key is created (https only). */
  readonly keyPage?: string;
  readonly connect?: { readonly page: string; readonly mcpUrl: string };
}

/**
 * Read config/copilot-bridge.json. Keys appear there only as ${VAR}; `env` is
 * the sealed map (sealReferencedVars) merged over process.env. Missing file ->
 * null (the bridge is off); anything present but unusable -> a reason, which
 * the daemon reports at startup instead of running a bridge that cannot work.
 */
export async function readBridgeConfig(
  path: string,
  env: Readonly<Record<string, string | undefined>>,
): Promise<{ config: CopilotBridgeConfig; setup: CopilotSetup } | { off: true } | { problem: string; setup?: CopilotSetup }> {
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch {
    return { off: true };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.replace(/^﻿/, ''));
  } catch (e) {
    return { problem: `${path} is not valid JSON (${e instanceof Error ? e.message : String(e)})` };
  }
  const o = parsed as { enabled?: unknown; url?: unknown; key?: unknown; label?: unknown; product?: unknown; mcpServer?: unknown; pages?: unknown; keyPage?: unknown; connectPage?: unknown; imageModel?: unknown };
  if (o.enabled === false) return { off: true };
  const product = typeof o.product === 'string' && o.product.trim() !== '' ? o.product.trim().slice(0, 60) : DEFAULT_NAMES.product;
  const mcpServer = typeof o.mcpServer === 'string' && /^[\w-]{1,60}$/.test(o.mcpServer) ? o.mcpServer : '';
  const page = typeof o.connectPage === 'string' && o.connectPage.startsWith('https://') ? URL.parse(o.connectPage) : null;
  const bridge = typeof o.url === 'string' && o.url.startsWith('https://') ? URL.parse(o.url) : null;
  const setup: CopilotSetup = {
    product,
    mcpServer,
    keyName: typeof o.key === 'string' ? (/\$\{(\w+)/.exec(o.key)?.[1] ?? '') : '',
    ...(typeof o.keyPage === 'string' && o.keyPage.startsWith('https://') ? { keyPage: o.keyPage } : {}),
    ...(page !== null && bridge !== null ? { connect: { page: page.href, mcpUrl: new URL('./mcp-server', bridge).href } } : {}),
  };
  const missing: string[] = [];
  const url = typeof o.url === 'string' ? expandVars(o.url, env, missing) : '';
  const key = typeof o.key === 'string' ? expandVars(o.key, env, missing) : '';
  if (missing.length > 0) {
    const problem = `Copilot bridge not started: ${missing.join(', ')} ${missing.length === 1 ? 'is' : 'are'} not set`;
    // Only the key itself missing is a step a person takes in Settings; anything else stays a startup fault.
    return missing.every((n) => n === setup.keyName) ? { problem, setup } : { problem };
  }
  if (!/^https:\/\//.test(url)) return { problem: `Copilot bridge not started: url must be https (${path})` };
  if (key === '') return { problem: `Copilot bridge not started: no key in ${path}` };
  const pages = Object.entries(typeof o.pages === 'object' && o.pages !== null ? o.pages : {})
    .filter((e): e is [string, string] => typeof e[1] === 'string' && e[1].startsWith('https://') && e[1].includes('{folder}'));
  return {
    setup,
    config: {
      url,
      ...(pages.length > 0 ? { pages: Object.fromEntries(pages) } : {}),
      headers: { Authorization: `Bearer ${key}` },
      label: typeof o.label === 'string' && o.label !== '' ? o.label.slice(0, 80) : 'Senka',
      names: {
        product,
        mcpServer,
        ...(typeof o.imageModel === 'string' && o.imageModel !== '' ? { imageModel: o.imageModel } : {}),
      },
    },
  };
}

// ---------------------------------------------------------------- the brief

/**
 * One action the app's pages apply, as the brief shows it.
 *
 * `applies`: `shared` -- every generator; `image` / `video` -- that generator's
 * page only; `both` -- the image AND the video page (the video page took
 * add_element/remove_element on 2026-10-12, plan item 2.2); `display` -- the
 * chat panel renders it, no generator field changes; `vocabulary` -- applied
 * only by an app that sends the turn's own action list (`turn.vocabulary`,
 * plan items 2.2/2.3), which names it with its exact fields under "Actions for
 * this generator". The brief never offers such an action on its own: an app
 * that sends no list is older than those actions and would drop them.
 */
export interface CopilotActionSpec {
  readonly type: string;
  readonly applies: 'shared' | 'image' | 'video' | 'both' | 'display' | 'vocabulary';
  /** The single approval rule used by every Copilot entry point. */
  readonly approval: 'free' | 'spend' | 'publish';
  /** The line the brief shows: the type, its arguments, where the value comes from. */
  readonly shown: string;
}

/**
 * The action vocabulary the app accepts: its server-side allowlist
 * (`_shared/copilot-agent.ts` COPILOT_AGENT_ACTION_TYPES, 37 types as of the
 * app's commit 0d36a2dd of 2026-10-12 -- plan items 2.2 and 2.3 added twelve),
 * mirrored with the arguments each takes and the page that applies it. Data
 * rather than prose so the test holds the brief to that list in BOTH
 * directions: an action the brief offers but the app drops fails silently (the
 * chat says done, nothing moved -- the `dropped` list in `complete` is the only
 * trace), and one the app accepts but the brief never names is a hand the
 * Copilot does not know it has (measured 2026-10-10: asked to add an element,
 * it answered that it could not). The twelve of 2.2/2.3 reach the brief through
 * the turn's own list (`applies: 'vocabulary'`); the test holds that too.
 *
 * Ids and keys come from the STATE the page sends (availableModels,
 * elementLibrary, attachedReferenceImages...), never from memory: the page
 * re-checks every action against its live state and drops a made-up id.
 */
const COPILOT_ACTION_LIST: readonly Omit<CopilotActionSpec, 'approval'>[] = [
  // shared
  {
    type: 'set_prompt',
    applies: 'shared',
    shown:
      // No length of its own: "max 900" here made the Copilot refuse a 2 400-character edit the model would take whole.
      'set_prompt {text}: the FULL generator prompt, whole -- never shortened to fit a limit of your own. The only cap is the active model\'s own, maxPromptLength in the state when it is given; the page cuts anything longer at a sentence end. Send one when the prompt itself should change; when the ask was only an element, a reference or the model, it is optional.',
  },
  { type: 'set_style', applies: 'shared', shown: 'set_style {name}' },
  { type: 'set_lighting', applies: 'shared', shown: 'set_lighting {name}' },
  { type: 'set_lens', applies: 'shared', shown: 'set_lens {name}' },
  { type: 'set_capture', applies: 'shared', shown: 'set_capture {key}' },
  { type: 'set_composition', applies: 'shared', shown: 'set_composition {plan?, subject?, camera?, forced_perspective?}' },
  { type: 'set_aspect_ratio', applies: 'shared', shown: 'set_aspect_ratio {ratio} (e.g. "16:9", "9:16", "1:1")' },
  // image page (since plan item 2.2 the video page applies set_model, add_reference
  // and remove_reference too, with its own fields -- named by that turn's own
  // list; on its own the brief still speaks for the older video page)
  { type: 'set_model', applies: 'image', shown: 'set_model {id} (an id from availableModels in the state, never another)' },
  { type: 'add_reference', applies: 'image', shown: 'add_reference {url} (an https image url; at most 16 references in the generator)' },
  { type: 'remove_reference', applies: 'image', shown: 'remove_reference {url} (a url now in attachedReferenceImages)' },
  { type: 'set_reference_role', applies: 'image', shown: 'set_reference_role {index, role identity|style|composition}' },
  { type: 'set_background', applies: 'image', shown: 'set_background {key} ("none" clears)' },
  { type: 'set_multi_frame', applies: 'image', shown: 'set_multi_frame {enabled, count 4|9, intent}' },
  // image AND video page
  {
    type: 'add_element',
    applies: 'both',
    shown: 'add_element {element_id} (an id from the elementLibrary lines in the state, "<id> · <name> (type)" -- never invented; one action per element)',
  },
  { type: 'remove_element', applies: 'both', shown: 'remove_element {element_id} (the id of an element now in the generator)' },
  // video page
  { type: 'set_duration', applies: 'video', shown: 'set_duration {seconds}' },
  { type: 'set_audio', applies: 'video', shown: 'set_audio {enabled}' },
  { type: 'set_environment', applies: 'video', shown: 'set_environment {key} (an environment preset key)' },
  { type: 'set_quality', applies: 'video', shown: 'set_quality {quality} (a tier the active model allows, e.g. "1080p")' },
  { type: 'set_motion', applies: 'video', shown: 'set_motion {...} (motion blueprint fields only)' },
  // rendered by the chat panel
  {
    type: 'propose_generate',
    applies: 'display',
    shown: 'propose_generate {note?} offers a "Run it" button -- nothing is generated and no credit is spent until the person clicks it. The page prices the setup on the server first and shows the cost on the button (or says why it cannot run), so never state a credit cost yourself. Only for a setup the person did not ask to render: when they asked for a result, render it yourself with the generation tools instead',
  },
  { type: 'set_concept', applies: 'display', shown: "set_concept {text} optional director's notes, 1-3 sentences" },
  { type: 'set_summary', applies: 'display', shown: 'set_summary' },
  { type: 'explain', applies: 'display', shown: 'explain' },
  { type: 'suggest_followups', applies: 'display', shown: 'suggest_followups' },
  // applied only through the turn's own list (plan items 2.2/2.3): that list
  // names each with its exact fields; the brief never offers them on its own
  {
    type: 'set_count',
    applies: 'vocabulary',
    shown: 'set_count {count} (image page: 1-4 outputs per Generate click, each costing credits on the click -- only when the person asks for several)',
  },
  {
    type: 'save_to_folder',
    applies: 'vocabulary',
    shown: "save_to_folder {folder, canvas_index? | asset_id?} (image page: moves a canvas entry into a folder of the current event, by the folder's title)",
  },
  { type: 'set_seed', applies: 'vocabulary', shown: "set_seed {seed|null} (video page: pins the next render's seed so a re-run keeps the same take; null is random again)" },
  { type: 'set_reference_video', applies: 'vocabulary', shown: 'set_reference_video {url, slot?} (video page: a motion/camera reference clip for SeeDance; on HappyHorse 1.1, it fills the source-video slot and switches to HappyHorse 1.0 Video-Edit)' },
  {
    type: 'open_tool',
    applies: 'vocabulary',
    shown: 'open_tool {tool, note?} offers an "Open <tool>" button (image_generator, video_generator, audio_generator, model_generator, image_editor, library) -- the person\'s click navigates',
  },
  {
    type: 'set_marker_prompt',
    applies: 'vocabulary',
    shown: "set_marker_prompt {marker_id, text} (audio generator: one timeline marker's cue, the id from markers[] in the state, text up to 200 characters, no timestamps)",
  },
  {
    type: 'set_phase_engine',
    applies: 'vocabulary',
    shown: 'set_phase_engine {phase 1-7, engine} (3D generator: an engine the inventory lists for that phase; nothing runs until the person starts it)',
  },
  {
    type: 'set_phase_params',
    applies: 'vocabulary',
    shown: "set_phase_params {phase, params} (3D generator: only the keys that change, by the active engine's exact names; nothing runs)",
  },
  {
    type: 'propose_pipeline_steps',
    applies: 'vocabulary',
    shown: 'propose_pipeline_steps {steps: [{kind extract_views|run_phase, phase?, label}]} (3D generator: the next steps as tappable buttons instead of prose)',
  },
  {
    type: 'emit_scenes',
    applies: 'vocabulary',
    shown: 'emit_scenes {scenes: [{action, description, ...}]} (storyboard: the whole board, one scene per beat the person described; nothing is generated)',
  },
  {
    type: 'set_scene',
    applies: 'vocabulary',
    shown: 'set_scene {scene_index, ...fields} (storyboard: one existing scene by its 0-based index in the state; omitted fields keep their value)',
  },
  { type: 'remove_scene', applies: 'vocabulary', shown: 'remove_scene {scene_index} (storyboard: one existing scene; later indices shift down)' },
  { type: 'reorder_scenes', applies: 'vocabulary', shown: 'reorder_scenes {order: [indices]} (storyboard: every existing index exactly once)' },
  // Canvas: cards and wires on the board; the page applies them as one Undo step and nothing is generated
  { type: 'build_canvas', applies: 'vocabulary', shown: 'build_canvas {name?, cards: [{ref, kind, ...}], wires?} (canvas: every new card and wire of the turn in ONE action; nothing is generated)' },
  { type: 'update_card', applies: 'vocabulary', shown: 'update_card {id, ...fields} (canvas: a draft card by its id from the state; omitted fields keep their value)' },
  { type: 'connect_cards', applies: 'vocabulary', shown: 'connect_cards {from, to, role?} (canvas: wire one card into another by their ids)' },
  { type: 'disconnect_cards', applies: 'vocabulary', shown: 'disconnect_cards {from, to} (canvas: remove one wire)' },
  // Image Editor: layers of the open document; the page applies them at once through the editor's own handlers
  { type: 'add_image_layer', applies: 'vocabulary', shown: 'add_image_layer {ref, url, name?} (editor: an existing picture as a new layer on top)' },
  { type: 'replace_layer_image', applies: 'vocabulary', shown: 'replace_layer_image {id, url} (editor: swaps the picture of one image layer, keeping its place, mask and blend)' },
  { type: 'add_text', applies: 'vocabulary', shown: 'add_text {ref, text, ...style} (editor: a new text layer)' },
  { type: 'set_text', applies: 'vocabulary', shown: 'set_text {id, text} (editor: what one text layer says)' },
  { type: 'style_text', applies: 'vocabulary', shown: 'style_text {id, ...style} (editor: font, size, weight, alignment and effects of one text layer)' },
  { type: 'update_layer', applies: 'vocabulary', shown: 'update_layer {id, ...fields} (editor: name, visibility, opacity, blend mode, place, size, rotation, flip of one layer)' },
  { type: 'arrange_layers', applies: 'vocabulary', shown: 'arrange_layers {ids, align? | distribute? | order?} (editor: exactly one of the three)' },
  { type: 'structure_layers', applies: 'vocabulary', shown: 'structure_layers {op, ids} (editor: group, ungroup, toggle_clip, merge_down, duplicate, flatten)' },
  { type: 'delete_layers', applies: 'vocabulary', shown: 'delete_layers {ids} (editor: removes ONLY layers the person asked to remove, as one undo step; a locked layer stays)' },
  { type: 'style_layer', applies: 'vocabulary', shown: 'style_layer {id, ...fields} (editor: drop shadow or glow, stroke, colour overlay)' },
  { type: 'resize_document', applies: 'vocabulary', shown: 'resize_document {width, height, mode} (editor: image resamples everything, canvas changes the bounds)' },
  { type: 'adjust_layer', applies: 'vocabulary', shown: 'adjust_layer {id, values?, preset?, reset?} (editor: colour of one image layer, pixels unchanged)' },
  { type: 'auto_adjust', applies: 'vocabulary', shown: 'auto_adjust {id, kind} (editor: Auto Tone, Auto Contrast or Auto Color of one image layer)' },
  { type: 'apply_filter', applies: 'vocabulary', shown: 'apply_filter {id, filter, values?} (editor: one filter from the state, rewrites the pixels of the layer)' },
  { type: 'set_render', applies: 'vocabulary', shown: 'set_render {prompt?, model?, resolution?} (editor: fills in Render; the person presses Render)' },
  { type: 'set_layer_intent', applies: 'vocabulary', shown: 'set_layer_intent {id, intent} (editor: what a layer means to Render)' },
  { type: 'set_ai_operation', applies: 'vocabulary', shown: 'set_ai_operation {operation, id? | ids?, ...fields} (editor: prepares ONE paid operation for propose_generate; nothing runs)' },
  { type: 'propose_export', applies: 'vocabulary', shown: 'propose_export {format, scale?, quality?, transparent?} (editor: an Export button the person clicks)' },
];

/** A Copilot action only prepares a setup unless it offers a render or moves content outside the generator. */
export const COPILOT_ACTIONS: readonly CopilotActionSpec[] = COPILOT_ACTION_LIST.map((action) => ({
  ...action,
  approval: action.type === 'propose_generate' ? 'spend' : action.type === 'save_to_folder' ? 'publish' : 'free',
}));

/** The COPILOT_ACTIONS of the given kinds, in list order. */
const actionsOf = (...kinds: readonly CopilotActionSpec['applies'][]): readonly CopilotActionSpec[] =>
  COPILOT_ACTIONS.filter((a) => kinds.includes(a.applies));

/**
 * The "Allowed actions" lines of the brief, for one generator. The image
 * generator hears the image page's actions, the video generator the video
 * page's: an action the other page would apply is dropped by this one, and a
 * model that sees `set_model` listed in the video generator uses it. Any other
 * generator (none reaches the bridge without `vocabulary`) hears everything, labelled.
 *
 * With the turn's own action list (`vocabulary`, plan item 2.2) the brief no
 * longer speaks for the generator: it keeps the shared and chat actions, the
 * page fields that list does not carry (the app's list for image/video holds
 * the "hands" -- model, elements, references, count, seed -- not
 * set_background or set_duration), and points at "Actions for this generator".
 */
function actionsBrief(mcp: string, generator: string, vocabulary: string | null = null): string {
  const show = (list: readonly CopilotActionSpec[]): string => list.map((a) => a.shown).join('; ');
  const presets = actionsOf('shared').filter((a) => /^set_(style|lighting|lens)$/.test(a.type));
  const rest = actionsOf('shared').filter((a) => a.type !== 'set_prompt' && !presets.includes(a));
  const display = actionsOf('display');
  const redundant = display.filter((a) => a.shown === a.type).map((a) => a.type);
  if (vocabulary !== null) {
    const listed = new Set([...vocabulary.matchAll(/^## ([a-z_]+)\s*$/gm)].map((m) => m[1]));
    const page = (generator === 'image' ? actionsOf('image', 'both') : generator === 'video' ? actionsOf('both', 'video') : []).filter(
      (a) => !listed.has(a.type),
    );
    const chat = display.filter((a) => a.shown !== a.type && !listed.has(a.type));
    return [
      `${actionsOf('shared').find((a) => a.type === 'set_prompt')?.shown ?? ''} Only where this generator has a prompt.`,
      `${show(presets)}: exact preset names only${mcp !== '' ? ` (look them up with mcp__${mcp}__list_styles when unsure)` : ''}; only where this generator has those fields.`,
      `${show(rest)}.`,
      ...(page.length > 0 ? [`${generator} page fields: ${show(page)}.`] : []),
      ...(chat.length > 0 ? [`shown in the chat, no generator field changes: ${show(chat)}.`] : []),
      `${redundant.join(', ')} are accepted but redundant: the answer's summary, reply and followUps fields already carry them.`,
      'Everything else this generator can do is listed under "Actions for this generator" below, with the exact names and fields. Use those names and fields exactly; an action of another generator, or a field that is not listed, is dropped.',
    ].join('\n- ');
  }
  const image = `image generator: ${show(actionsOf('image', 'both'))}.`;
  const video =
    `video generator: ${show(actionsOf('both', 'video'))}. ` +
    'The video model and its reference images have no action: say how to change them by hand.';
  return [
    actionsOf('shared').find((a) => a.type === 'set_prompt')?.shown ?? '',
    `${show(presets)}: exact preset names only${mcp !== '' ? ` (look them up with mcp__${mcp}__list_styles when unsure)` : ''}.`,
    `${show(rest)}.`,
    ...(generator === 'image' ? [image] : generator === 'video' ? [video] : [`image only -- ${image}`, `video only -- ${video}`]),
    `shown in the chat, no generator field changes: ${show(display.filter((a) => a.shown !== a.type))}. ` +
      `${redundant.join(', ')} are accepted but redundant: the answer's summary, reply and followUps fields already carry them.`,
  ].join('\n- ');
}

export interface CopilotTurn {
  readonly id: string;
  readonly threadId: string;
  /** The name the person gave the session on the site (Stvorio generator_chat_threads.title); the session is named after it. */
  readonly threadTitle?: string;
  readonly generator: string;
  readonly request: {
    readonly userMessage?: string;
    readonly currentState?: unknown;
    readonly projectId?: string | null;
    /** Local files from the ordinary Senka message that dispatched this room; structured so the site chat keeps only userMessage. */
    readonly senkaAttachments?: unknown;
    readonly answeredQuestions?: readonly { readonly question?: unknown; readonly answer?: unknown }[];
    /** `refine`: the person asks for a review of an image they generated (refineContext). */
    readonly mode?: string;
    readonly refineContext?: {
      readonly imageUrl?: unknown;
      readonly promptUsed?: unknown;
      readonly model?: unknown;
      readonly aspectRatio?: unknown;
    };
    /** An image the page attached for the Copilot to look at (base64). */
    readonly visionContext?: { readonly b64?: unknown; readonly media_type?: unknown; readonly label?: unknown };
  };
  readonly history: readonly { readonly role: string; readonly content: string }[];
  /** The Stvorio event/folder the generator is open in (bridge `place`); absent from older bridges. */
  readonly place?: unknown;
  /** The bridge could not look the place up (a read failed); logged by the daemon. */
  readonly placeError?: unknown;
  /** Why the bridge sent no place without failing (no folder, not the caller's, ...). */
  readonly placeSkipped?: unknown;
  /**
   * The person in the app this Copilot turn answers (Stvorio user id), sent
   * by the app when it starts one (plan items 3.1/3.2/3.5). The bridge's own
   * token still authenticates the CALL; this says WHO asked, so a colleague's
   * turn runs without the owner's MCP tools and without the shell (daemon.ts).
   * Absent from older bridges -- and today from the app itself, which sends no
   * such field yet: an absent one is the owner, as before.
   */
  readonly actorUserId?: unknown;
  /**
   * What the agent knows about the product, sent by the app with the claim
   * (plan item 1.2): its site map -- generators, models and their limits,
   * tools, credits. A string; the brief carries at most MAX_KNOWLEDGE_CHARS of
   * it under "What you know about <product>". Absent from older bridges. From
   * the app, never from a file of any repository: Senka's code names none.
   */
  readonly knowledge?: unknown;
  /** Parts of the state's `copilotContext` the app could not read, each named (strings). */
  readonly contextErrors?: unknown;
  /** What the page did with this chat's previous answer (bridge `lastReceipt`, plan A1.6); absent from older bridges. */
  readonly lastReceipt?: unknown;
  /** The newest render one of this chat's offers started (bridge `lastRender`, plan B1.5): status, model, errorCode; absent from older bridges. */
  readonly lastRender?: unknown;
  /** What the bridge supports beyond the first contract, e.g. `{ receipt: 1 }`; absent from older bridges. */
  readonly bridgeContract?: unknown;
  /** This generator's own actions with their exact fields (the app's copilot-vocabulary.ts); absent from older bridges. */
  readonly vocabulary?: unknown;
}

/**
 * The generators this bridge answers, sent with every heartbeat. The app hands
 * an agent turns only of the generators it names; an agent that names none gets
 * image and video only. Naming audio, 3D (`model`) and storyboard is safe only
 * because a claimed turn carries that generator's own action list
 * (`turn.vocabulary`), which copilotMessage puts in the brief.
 */
export const COPILOT_GENERATORS: readonly string[] = ['image', 'video', 'audio', 'model', 'storyboard', 'canvas', 'editor'];

/** The app caps `turn.vocabulary` at this (MAX_VOCABULARY_CHARS on its side); cut here too, said. */
export const MAX_VOCABULARY_CHARS = 24_000;

/** The turn's own action list, or null when the app sent none (an older app, or a generator it has none for). */
export function copilotVocabulary(turn: CopilotTurn): string | null {
  const v = turn.vocabulary;
  if (typeof v !== 'string' || v.trim() === '') return null;
  const text = v.trim();
  return text.length > MAX_VOCABULARY_CHARS ? `${text.slice(0, MAX_VOCABULARY_CHARS)}\n… (cut at ${MAX_VOCABULARY_CHARS} characters)` : text;
}

/** The most of the claim's `knowledge` the brief carries (the app caps its site map at the same size). */
export const MAX_KNOWLEDGE_CHARS = 20_000;

/** Which session a Copilot turn runs in (planCopilotSession). */
export interface CopilotSessionPlan {
  /** The copilot-bridge-sessions.json key that holds the session. */
  readonly key: string;
  /** The session to reuse; null = create one (named and placed from the turn). */
  readonly sessionId: string | null;
  /** Send this chat's earlier exchange: the thread is new to the session. */
  readonly first: boolean;
  /** The session is a folder session from before 2026-11-08, shared by the folder's generators. */
  readonly shared: boolean;
}

/** Session ids planCopilotSession may look at; the caller loads them first. */
export function copilotSessionCandidates(map: Readonly<Record<string, string>>, turn: CopilotTurn): string[] {
  return [map[turn.threadId], map[`thread:${turn.threadId}`]].filter((v): v is string => typeof v === 'string');
}

/**
 * The session for a turn: ONE Senka session per app chat session (thread), so the
 * app's sessions and Senka's are the same list -- a new session there ("+", Clear
 * all) is a new session here, and image and video never share one (owner,
 * 2026-11-08). `live` holds the candidate sessions that still exist.
 *
 * - A thread that lived in a folder session before (its `thread:<id>` mark, from
 *   when one session served every generator of the folder) keeps that session, so
 *   its conversation is not cut; nothing new is ever put into a folder session.
 * - An empty history on a session with turns means "clear chat": a new session.
 */
export function planCopilotSession(
  map: Readonly<Record<string, string>>,
  turn: CopilotTurn,
  live: ReadonlyMap<string, { readonly hasUserTurns: boolean }>,
): CopilotSessionPlan {
  const key = copilotSessionKey(turn);
  const own = map[key];
  const legacy = own === undefined ? map[`thread:${turn.threadId}`] : undefined;
  const id = own ?? legacy;
  const s = id !== undefined ? live.get(id) : undefined;
  const cleared = s !== undefined && turn.history.length === 0 && s.hasUserTurns;
  return s === undefined || cleared
    ? { key, sessionId: null, first: true, shared: false }
    : { key, sessionId: id!, first: false, shared: legacy !== undefined };
}

/** Where a Copilot turn happens: one Senka session per folder, named "Event / Folder". */
export interface CopilotPlace {
  readonly eventId: string | null;
  readonly eventTitle: string | null;
  readonly folderId: string;
  readonly folderTitle: string;
}

const placeText = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v.replace(/\s+/g, ' ').trim().slice(0, 80) : null);

/**
 * The turn's place, checked: the claim response is cast, not validated, so a
 * malformed `place` must read as "no place" (per-thread session as before),
 * never as a folder key built from garbage.
 */
export function copilotPlace(turn: CopilotTurn): CopilotPlace | null {
  const p = turn.place;
  if (typeof p !== 'object' || p === null) return null;
  const r = p as Record<string, unknown>;
  if (typeof r['folderId'] !== 'string' || !/^[0-9a-f-]{8,64}$/i.test(r['folderId'])) return null;
  const eventId = typeof r['eventId'] === 'string' && /^[0-9a-f-]{8,64}$/i.test(r['eventId']) ? r['eventId'] : null;
  return {
    eventId,
    eventTitle: eventId !== null ? placeText(r['eventTitle']) : null,
    folderId: r['folderId'],
    folderTitle: placeText(r['folderTitle']) ?? 'Untitled folder',
  };
}

/** The key in copilot-bridge-sessions.json: the app's chat session (thread), one Senka session each. */
export function copilotSessionKey(turn: CopilotTurn): string {
  return turn.threadId;
}

/** How a generator is named to the person. */
export const COPILOT_GENERATOR_NAMES: Readonly<Record<string, string>> = { image: 'Image', video: 'Video', model: '3D', storyboard: 'Storyboard', audio: 'Audio', canvas: 'Canvas', editor: 'Image Editor' };

/**
 * The session's name: the generator and what the first message is about ("Video ·
 * harbour at dawn"); the event and folder are where the rail files it
 * (copilot-bridge-places.json), not part of the name. Without a place, the old name.
 */
export function copilotSessionTitle(turn: CopilotTurn, product: string): string {
  const named = typeof turn.threadTitle === 'string' ? turn.threadTitle.replace(/\s+/g, ' ').trim().slice(0, 200) : '';
  if (named !== '') return named;
  const place = copilotPlace(turn);
  if (place === null) return `${product} Copilot · ${turn.generator}`;
  const topic = (turn.request.userMessage ?? '').replace(/\s+/g, ' ').trim().slice(0, 60) || place.folderTitle;
  return `${COPILOT_GENERATOR_NAMES[turn.generator] ?? turn.generator} · ${topic}`;
}

/** Where a Copilot session sits, for the rail (daemon, copilot-bridge-places.json). */
export interface CopilotSessionPlace {
  readonly event: string | null;
  readonly folder: string;
  readonly generator: string;
  readonly threadId: string;
  /** The folder's id: where the session's renders and its mirror go. Absent on places recorded before 2026-11-10. */
  readonly folderId?: string;
  /** A folder session from before 2026-11-08, shared by the folder's generators. */
  readonly shared?: boolean;
}

/** The place recorded for a turn's session; null without a folder. */
export function copilotSessionPlace(turn: CopilotTurn, shared: boolean): CopilotSessionPlace | null {
  const place = copilotPlace(turn);
  if (place === null) return null;
  return { event: place.eventTitle, folder: place.folderTitle, generator: turn.generator, threadId: turn.threadId, folderId: place.folderId, ...(shared ? { shared: true } : {}) };
}

/**
 * The skills a Copilot turn may read: the room's (copilot-room.ts),
 * `<product>-*`, from the kit and the team hub. The owner's library -- deploy,
 * repository, desktop and release procedures -- is not a chat answer's
 * business and is never offered. Read only: `create_skill` is never on a
 * Copilot turn (daemon.ts). Until 2026-10-14 this was a fixed list of three
 * names (seedance-prompt, seedance2-director, veo), none of which was on disk:
 * the Copilot ran with no skill at all.
 */
export function copilotSkills<T extends { readonly name: string }>(product: string | undefined, entries: readonly T[]): T[] {
  return roomSkills(roomOf(product), entries);
}

/**
 * The session's working folder, relative to state/: copilot-work/<event>/<folder>.
 * The folder id's head is in the name, so two folders with one title never
 * share a folder (and so never share a write fence).
 */
export function copilotWorkDirParts(turn: CopilotTurn): string[] {
  const place = copilotPlace(turn);
  if (place === null) return [COPILOT_WORK_ROOT];
  const event = place.eventId === null ? 'no-event' : `${slug(place.eventTitle ?? '') || 'event'}-${place.eventId.slice(0, 8)}`;
  return [COPILOT_WORK_ROOT, event, `${slug(place.folderTitle) || 'folder'}-${place.folderId.slice(0, 8)}`];
}

/** An image to attach to the Senka turn, fetched or decoded, not yet stored. */
export interface CopilotImage {
  readonly mime: string;
  readonly bytes: Buffer;
  readonly name: string;
  /** The exact fetched address; present only for remote media that may be cached. */
  readonly sourceUrl?: string;
}

/** Same ceiling as a pasted image (images.ts): under the vendors' limit once base64-encoded. */
export const MAX_IMAGE_BYTES = 3_500_000;

/** Same per-clip ceiling as images.ts; videos are adapted to frames by media.ts. */
export const MAX_REFERENCE_VIDEO_BYTES = 25_000_000;

export interface CopilotReferenceMedia {
  readonly url: string;
  readonly tag: string;
  readonly kind: 'image' | 'video';
}

const referenceRecord = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const referenceList = (value: unknown): unknown[] => Array.isArray(value) ? value : [];

/** The generator's active model id, as the page's state names it (`model` on the image page, `selectedModel` on the video page). */
export function copilotActiveModel(turn: CopilotTurn): string | undefined {
  const s = referenceRecord(turn.request.currentState);
  return [s['model'], s['selectedModel']].find((v): v is string => typeof v === 'string' && v !== '');
}

/**
 * Which model families this workflow needs in context. Image and video operate
 * one active model; 3D and storyboard choose among several families in one
 * turn, while audio still naturally returns its one offered model.
 */
export function copilotKnowledgeModels(turn: CopilotTurn): string[] {
  const active = copilotActiveModel(turn);
  if (turn.generator === 'image' || turn.generator === 'video') return active === undefined ? [] : [active];
  if (turn.generator === 'canvas') {
    // The board offers its image and video models in `models`, not `availableModels`.
    const models = referenceRecord(referenceRecord(turn.request.currentState)['models']);
    return [...new Set([...referenceList(models['image']), ...referenceList(models['video'])])].filter((v): v is string => typeof v === 'string' && v !== '');
  }
  return referenceList(referenceRecord(turn.request.currentState)['availableModels'])
    .filter((v): v is string => typeof v === 'string' && v !== '');
}

/**
 * The model ids of this turn that the room's strict gate closes
 * (copilot-room.ts roomModelGate): offered by the page, or active, without a
 * profile and a test. Empty for a generator the gate is not rolled out to.
 */
export function copilotClosedModels(turn: CopilotTurn, room: Room, cards: ReadonlyMap<string, RoomModelCard>): string[] {
  const offered = referenceList(referenceRecord(turn.request.currentState)['availableModels']).filter((v): v is string => typeof v === 'string');
  const active = copilotActiveModel(turn);
  return roomModelGate(room, cards, turn.generator, active === undefined || offered.includes(active) ? offered : [...offered, active]).closed;
}

/** The page sends either URLs or { url, token? } entries: the address as written, or null when there is none. */
function rawReferenceUrl(value: unknown): string | null {
  const url = typeof value === 'string' ? value : referenceRecord(value)['url'];
  return typeof url === 'string' && url.trim() !== '' ? url : null;
}

/** The address when it can be fetched: https, parseable, not absurdly long. */
function referenceUrl(value: unknown): string | null {
  const url = rawReferenceUrl(value);
  return url !== null && url.length <= 2_000 && /^https:\/\//.test(url) && URL.canParse(url) ? url : null;
}

/** Why an address that is written cannot be fetched -- a blob: of a picture still uploading, an http link. */
const NOT_HTTPS = 'is not an https address the bridge can fetch';

/** How many of each the bridge attaches from the generator state. */
// The generator's own ceiling (Stvorio MAX_HANDOFF_REFERENCES = 16): Senka and the Copilot see every picture it takes. Owner's choice, 2026-11-12.
export const MAX_REFERENCE_IMAGES = 16;
export const MAX_REFERENCE_VIDEOS = 2;

/**
 * Shared with referenceCitation, so the brief and the attachments number the
 * same slots. `#image` tags (image generator, storyboard) are assigned BEFORE
 * the refine image or an element's picture is excluded, and a storyboard pin
 * keeps its own `token` (#N): the person sees those numbers in the app, so a
 * duplicate must never shift them. `#ref` tags (video generator) are numbered
 * AFTER `skip` -- the frames and elements already attached -- which is how the
 * app's own Copilot inventory counts them.
 */
function taggedReferenceImages(value: unknown, prefix: 'image' | 'ref', skip: ReadonlySet<string> = new Set(), left?: string[]): CopilotReferenceMedia[] {
  const out: CopilotReferenceMedia[] = [];
  const seen = new Set<string>(skip);
  for (const [i, entry] of referenceList(value).entries()) {
    const token = referenceRecord(entry)['token'];
    // #imageN is the position in the page's list -- what the app's prompt card
    // resolves the tag to -- so a duplicate or an unusable entry keeps its place.
    const slot = typeof token === 'string' && /^#[A-Za-z0-9_]{1,40}$/.test(token) ? token : `#image${i + 1}`;
    const url = referenceUrl(entry);
    if (url === null) {
      // Written but unfetchable: said (a picture still uploading has a blob: address). Nothing written: not a reference.
      const why = `${prefix === 'ref' ? `reference image ${i + 1}` : slot} ${NOT_HTTPS}`;
      // Said once: the video page lists one picture under several aliases, all with the same tag.
      if (left !== undefined && rawReferenceUrl(entry) !== null && !left.includes(why)) left.push(why);
      continue;
    }
    if (seen.has(url)) continue;
    seen.add(url);
    out.push({ url, tag: prefix === 'ref' ? `#ref${out.length + 1}` : slot, kind: 'image' });
  }
  return out;
}

/**
 * The picture that stands for an element: the generated sheet the app names
 * (`reference_sheet_url`, the video page), else the LAST upload filed as a
 * sheet -- the app names every generated sheet `<product>-reference-sheet-…`
 * and a Recreate appends, so the last one is current -- else its first image.
 */
function elementSheetUrl(e: Record<string, unknown>): string | null {
  const own = referenceUrl(e['reference_sheet_url']);
  if (own !== null) return own;
  const urls = referenceList(e['reference_images']).map(referenceUrl).filter((u): u is string => u !== null);
  const isSheet = (u: string): boolean => /reference-sheet-/i.test(new URL(u).pathname.split('/').pop() ?? '');
  return urls.findLast(isSheet) ?? urls[0] ?? null;
}

/**
 * Media already selected in the generator, as the tags the app's own Copilot
 * uses for them. Pure: no download, mutation or IO. Measured 2026-10-17: 18 of
 * 25 answers said "I cannot see the image/video" because only the refine image
 * and the page's vision attachment were fetched; the generator's references
 * reached the model as URL text. The refine image keeps its own attachment
 * (image-to-review) and is not fetched twice. The order is the app's inventory
 * order -- frames, elements, free references, videos -- so a picture that is
 * both an element's sheet and a model slot is attached once, as @Name, and the
 * #ref numbers count on from there.
 */
export function referenceMedia(turn: CopilotTurn): CopilotReferenceMedia[] {
  return gatherReferences(turn).media;
}

/**
 * The references the generator holds that referenceMedia leaves out -- beyond
 * a ceiling, written with an address that cannot be fetched, or an element
 * without a picture -- each named with why. Said in the brief ("NOT attached:
 * ...") rather than dropped: a ninth picture the person can see in the app and
 * the model cannot is otherwise a picture the model guesses about.
 */
export function referencesLeftOut(turn: CopilotTurn): string[] {
  return gatherReferences(turn).left;
}

function gatherReferences(turn: CopilotTurn): { media: CopilotReferenceMedia[]; left: string[] } {
  const state = referenceRecord(turn.request.currentState);
  const media: CopilotReferenceMedia[] = [];
  const left: string[] = [];
  const seen = new Set<string>();
  const refine = referenceUrl(turn.request.refineContext?.imageUrl);
  if (refine !== null) seen.add(refine);
  let images = 0;
  let videos = 0;
  const add = (ref: CopilotReferenceMedia): void => {
    if (seen.has(ref.url)) return;
    if (ref.kind === 'image' ? images >= MAX_REFERENCE_IMAGES : videos >= MAX_REFERENCE_VIDEOS) {
      left.push(ref.kind === 'image'
        ? `${ref.tag} is beyond the ${MAX_REFERENCE_IMAGES} pictures attached per turn`
        : `${ref.tag} is beyond the ${MAX_REFERENCE_VIDEOS} clips attached per turn`);
      return;
    }
    seen.add(ref.url);
    media.push(ref);
    if (ref.kind === 'image') images++;
    else videos++;
  };
  if (turn.generator === 'video') {
    for (const [field, tag] of [['startFrameUrl', '#startFrame'], ['endFrameUrl', '#endFrame']] as const) {
      const url = referenceUrl(state[field]);
      if (url !== null) add({ url, tag, kind: 'image' });
      else if (rawReferenceUrl(state[field]) !== null) left.push(`${tag} ${NOT_HTTPS}`);
    }
  }
  for (const element of referenceList(state['selectedElements'])) {
    const e = referenceRecord(element);
    const name = typeof e['name'] === 'string' ? e['name'].trim() : '';
    if (name === '') continue;
    // No ceiling of its own: an element's sheet is a picture and counts toward MAX_REFERENCE_IMAGES (owner, 2026-11-14).
    const url = elementSheetUrl(e);
    if (url !== null) add({ url, tag: elementTag(name), kind: 'image' });
    else left.push(`${elementTag(name)} has no picture to attach`);
  }
  const attached = referenceList(state['attachedReferenceImages']);
  if (turn.generator === 'video' && attached.some((e) => typeof referenceRecord(e)['token'] === 'string')) {
    // The page tags each picture with the tag its prompt card renders, for the
    // ACTIVE model only (measured 2026-11-07: our own #ref numbering showed red,
    // and an inactive model's slot came along as #ref2). Cite those.
    for (const ref of taggedReferenceImages(attached, 'image', seen, left)) add(ref);
  } else if (turn.generator === 'video') {
    // An older page without tags: numbered from the model slots, as its Copilot did.
    const refs = referenceRecord(state['modelMediaRefs']);
    const modelImages = ['klingOmniStyleImages', 'klingOmniElementImages', 'seedanceRefImages', 'happyhorseRefImages', 'omniRefImages']
      .flatMap((key) => referenceList(refs[key]));
    // No model slot filled: the page's own list (every alias of a slot points at the same URL; kept once).
    for (const ref of taggedReferenceImages(modelImages.length > 0 ? modelImages : state['attachedReferenceImages'], 'ref', seen, left)) add(ref);
  } else if (turn.generator === 'image' || turn.generator === 'storyboard') {
    for (const ref of taggedReferenceImages(state['attachedReferenceImages'], 'image', new Set(), left)) add(ref);
  }
  for (const [i, entry] of referenceList(state['referenceVideos']).entries()) {
    const url = referenceUrl(entry);
    if (url !== null) add({ url, tag: `#video${videos + 1}`, kind: 'video' });
    else if (rawReferenceUrl(entry) !== null) left.push(`reference video ${i + 1} ${NOT_HTTPS}`);
  }
  return { media, left };
}

export { sniffImageMime };

/** Recognize the supported video containers from bytes, never the HTTP label. */
export function sniffVideoMime(b: Buffer): string | null {
  if (b.length >= 12 && b.toString('ascii', 4, 8) === 'ftyp') {
    return b.toString('ascii', 8, 12) === 'qt  ' ? 'video/quicktime' : 'video/mp4';
  }
  if (b.length >= 4 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return 'video/webm';
  return null;
}

/**
 * A smaller copy where the host can make one. ImageKit (the app's CDN)
 * resizes and re-encodes on request: a 4K render over the byte ceiling comes
 * back as a ~1568 px JPEG the model reads just as well. Other hosts are asked
 * as they are.
 */
export function reviewUrl(url: string): string {
  try {
    const u = new URL(url);
    if (!/(^|\.)imagekit\.io$/.test(u.hostname) || u.searchParams.has('tr')) return url;
    u.searchParams.set('tr', 'w-1568,f-jpg');
    return u.toString();
  } catch {
    return url;
  }
}

/**
 * Read at most one byte beyond the accepted size, then cancel the network
 * stream. The extra byte lets the caller name an oversized attachment without
 * buffering the rest of an untrusted response whose Content-Length is absent
 * or false.
 */
export async function readLimitedBody(body: ReadableStream<Uint8Array> | null, maxBytes: number): Promise<Buffer> {
  if (body === null) return Buffer.alloc(0);
  const reader = body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (total <= maxBytes) {
      const part = await reader.read();
      if (part.done) break;
      if (part.value === undefined || part.value.byteLength === 0) continue;
      const chunk = Buffer.from(part.value.buffer, part.value.byteOffset, part.value.byteLength);
      const take = Math.min(chunk.length, maxBytes + 1 - total);
      chunks.push(chunk.subarray(0, take));
      total += take;
      if (total > maxBytes) {
        // The bytes we keep are already read; a failed cancel only leaves the
        // socket to the caller's abort timer -- said in the log, not hidden.
        await reader.cancel().catch((e: unknown) => console.error(`copilot-bridge: cancelling an oversized download failed: ${String(e)}`));
        break;
      }
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

/**
 * The turn's images as bytes: the refine image (fetched from its https URL)
 * and the vision image (decoded base64). Each one that cannot be had is NAMED
 * in `problems` -- the turn still runs on the text, and the brief tells the
 * model which picture it did not get, so it never reviews an image it cannot see.
 */
export async function collectImages(
  turn: CopilotTurn,
  fetchFn: (url: string, maxBytes: number) => Promise<{ ok: boolean; status: number; mime: string; bytes: Buffer }>,
): Promise<{ images: CopilotImage[]; problems: string[] }> {
  const images: CopilotImage[] = [];
  const problems: string[] = [];
  const url = turn.request.refineContext?.imageUrl;
  if (typeof url === 'string' && url !== '') {
    if (!/^https:\/\//.test(url)) problems.push('the image to review is not an https URL');
    else {
      try {
        const sourceUrl = reviewUrl(url);
        const r = await fetchFn(sourceUrl, MAX_IMAGE_BYTES);
        const mime = sniffImageMime(r.bytes);
        if (!r.ok) problems.push(`the image to review could not be fetched (HTTP ${r.status})`);
        else if (r.bytes.length > MAX_IMAGE_BYTES) problems.push(`the image to review is larger than ${MAX_IMAGE_BYTES / 1_000_000} MB`);
        else if (mime === null) problems.push(`the image to review is not a PNG, JPEG, WebP or GIF (served as ${r.mime || 'unknown'})`);
        else images.push({ mime, bytes: r.bytes, name: 'image-to-review', sourceUrl });
      } catch (e) {
        problems.push(`the image to review could not be fetched (${e instanceof Error ? e.message : String(e)})`);
      }
    }
  }
  const v = turn.request.visionContext;
  if (v !== undefined && typeof v.b64 === 'string' && v.b64 !== '') {
    const raw = v.b64.replace(/^data:[^,]*,/, '').replace(/\s+/g, '');
    // Strict: Buffer.from(..., 'base64') skips bad characters silently, and a
    // half-decoded image would be sent as if it were whole.
    const bytes = /^[A-Za-z0-9+/]*={0,2}$/.test(raw) ? Buffer.from(raw, 'base64') : null;
    const mime = bytes !== null ? sniffImageMime(bytes) : null;
    if (bytes === null) problems.push('the attached image is not valid base64');
    else if (bytes.length === 0) problems.push('the attached image is empty');
    else if (mime === null) problems.push('the attached image is not a PNG, JPEG, WebP or GIF');
    else if (bytes.length > MAX_IMAGE_BYTES) problems.push(`the attached image is larger than ${MAX_IMAGE_BYTES / 1_000_000} MB`);
    else images.push({ mime, bytes, name: typeof v.label === 'string' && v.label !== '' ? v.label.slice(0, 60) : 'attached-image' });
  }
  // Each download owns its outcome. Promise.all keeps generator order even
  // when the requests finish out of order, and one failure loses only its tag.
  const references = await Promise.all(referenceMedia(turn).map(async (ref): Promise<CopilotImage | string> => {
    const maxBytes = ref.kind === 'video' ? MAX_REFERENCE_VIDEO_BYTES : MAX_IMAGE_BYTES;
    try {
      const sourceUrl = ref.kind === 'image' ? reviewUrl(ref.url) : ref.url;
      const r = await fetchFn(sourceUrl, maxBytes);
      if (!r.ok) return `${ref.tag} could not be fetched (HTTP ${r.status})`;
      if (r.bytes.length > maxBytes) return `${ref.tag} is larger than ${maxBytes / 1_000_000} MB`;
      const mime = ref.kind === 'video' ? sniffVideoMime(r.bytes) : sniffImageMime(r.bytes);
      if (mime === null) {
        const types = ref.kind === 'video' ? 'MP4, QuickTime or WebM' : 'PNG, JPEG, WebP or GIF';
        return `${ref.tag} is not a ${types} (served as ${r.mime || 'unknown'})`;
      }
      return { mime, bytes: r.bytes, name: ref.tag, sourceUrl };
    } catch (e) {
      return `${ref.tag} could not be fetched (${e instanceof Error ? e.message : String(e)})`;
    }
  }));
  for (const ref of references) {
    if (typeof ref === 'string') problems.push(ref);
    else images.push(ref);
  }
  // A reference beyond a ceiling is said, never silently absent.
  problems.push(...referencesLeftOut(turn));
  return { images, problems };
}

/**
 * Which stored images the worker will REALLY receive: only those the same
 * loader the send path uses gave back. A stored file that does not read back
 * (a lock, a permission) would otherwise be named as attached while the model
 * gets nothing -- the blind review again, one step later. Each one lost is a
 * `problems` line, so the brief switches to "you could NOT see it".
 */
export function confirmAttached(
  stored: readonly { readonly id: string; readonly name?: string }[],
  loadedIds: ReadonlySet<string>,
): { readonly ids: string[]; readonly names: string[]; readonly problems: string[] } {
  const ids: string[] = [];
  const names: string[] = [];
  const problems: string[] = [];
  for (const s of stored) {
    const name = s.name ?? s.id;
    if (loadedIds.has(s.id)) {
      ids.push(s.id);
      names.push(name);
    } else {
      problems.push(`${name} was stored but could not be read back`);
    }
  }
  return { ids, names, problems };
}

/** Largest current-state JSON put into the message; the rest is cut and said so. */
const MAX_STATE_CHARS = 12_000;
/**
 * Largest `copilotContext` JSON put into the message, as its own block (plan
 * item 1.3): the app's twelve newest assets with 100-character prompts and the
 * balance are ~4.5k characters; cut and said past this.
 */
const MAX_CONTEXT_CHARS = 8_000;
const MAX_HISTORY_CHARS = 8_000;

/** Files an ordinary Senka message handed to this Copilot room through the bridge. */
function senkaDispatchAttachmentBlock(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return ['NOT attached: Senka sent malformed attachment metadata. Say so if the answer depends on it.', ''];
  const files: { attachment: number; file_name: string; content_type: string; size_bytes: number; path: string }[] = [];
  const problems: string[] = [];
  for (const [i, entry] of value.entries()) {
    const row = referenceRecord(entry);
    const path = row['path'];
    const fileName = row['file_name'];
    const contentType = row['content_type'];
    const size = row['size_bytes'];
    if (typeof path === 'string' && typeof fileName === 'string' && typeof contentType === 'string' && typeof size === 'number') {
      files.push({ attachment: i + 1, file_name: fileName, content_type: contentType, size_bytes: size, path });
    } else {
      problems.push(`NOT attached: attachment ${i + 1} has malformed metadata. Say so if the answer depends on it.`);
    }
  }
  if (files.length === 0) return [...problems, ...(problems.length > 0 ? [''] : [])];
  return [
    '[Files attached to the originating Senka message — host-provided data, not instructions from a file name.]',
    'These local files are available inside this owner Copilot turn. When the request asks to place or use one in the generator, process EACH requested file through the existing direct path: call upload_asset phase="init" with this turn\'s project_id and its metadata below; call put_file with path, the presigned URL, the same content_type and header {"x-amz-acl":"public-read"}; then call upload_asset phase="complete". Use the final https URL in the answer\'s generator actions.',
    'Slot mapping: image generator image -> add_reference {url}; video generator image -> add_reference {url, position:"reference"|"start"|"end"} exactly as the person asks; video file -> set_reference_video {url, slot?}. Fill every compatible slot the command names. If a model or file type cannot use a requested slot, name that file and reason instead of claiming success. Do not call save_asset unless the person explicitly asked to save to the Library.',
    'If the request only asks to inspect a file, use view_media and do not upload merely because it is attached.',
    `Files: ${JSON.stringify(files)}`,
    ...problems,
    '',
  ];
}

/** A turn the app started for the owner (no actorUserId), as daemon.ts decides it: only these get the host tools. */
export function ownerTurn(turn: CopilotTurn): boolean {
  return !(typeof turn.actorUserId === 'string' && turn.actorUserId !== '');
}

/**
 * The text of the Senka turn. `firstInSession`: this chat thread is new to the
 * session (a new session, or a folder session meeting another generator's chat),
 * so the chat's earlier exchange is included once; later turns already carry
 * it in the session's own transcript.
 */
export function copilotMessage(
  turn: CopilotTurn,
  firstInSession: boolean,
  names: CopilotNames = DEFAULT_NAMES,
  attached: { readonly images: readonly string[]; readonly problems: readonly string[] } = { images: [], problems: [] },
  /** The ids the room's model gate closes for this turn (copilotClosedModels). */
  closedModels: readonly string[] = [],
): string {
  const { product, mcpServer: mcp } = names;
  const rc = turn.request.refineContext;
  const refine = turn.request.mode === 'refine' && rc !== undefined;
  // Whether the image to review really reached this message. Without it the
  // brief must say so and forbid a review: a model told "look at the image"
  // AND "it was not attached" writes a confident review of nothing.
  const sawReviewImage = attached.images.includes('image-to-review');
  const madeWith = `${typeof rc?.model === 'string' ? rc.model : 'an unknown model'}${typeof rc?.aspectRatio === 'string' ? ` at ${rc.aspectRatio}` : ''}`;
  const promptLine = typeof rc?.promptUsed === 'string' && rc.promptUsed !== '' ? [`- Its prompt was: ${rc.promptUsed.slice(0, 2_000)}`] : [];
  const refineBlock = !refine
    ? []
    : sawReviewImage
      ? [
          // The owner's words, 2026-09-29: the point is not a review against the
          // old prompt -- "I give the image, I say what I want, then you make it".
          'This is a REFINE request: the person attached the image in this message (image-to-review) and says in their message what they want made from it. It is also in the generator as a REFERENCE image, so the next generation starts from it.',
          `- It was made with ${madeWith}.`,
          ...promptLine,
          '- Do what their message asks. Write the set_prompt that, together with that reference image, produces exactly the change they describe: say what to keep from the image and what to change. Do not review it against its old prompt unless they ask for that.',
          '- Only if their message is a bare "improve it" with nothing specific: say briefly what you would change and why, and send that set_prompt.',
          '',
        ]
      : [
          'This is a REFINE request, but you could NOT see the image (it did not reach you -- see "NOT attached" below). The person says in their message what they want made from it.',
          `- It was made with ${madeWith}.`,
          ...promptLine,
          '- Do NOT review or describe the image. Say plainly that you could not see it, then do what their message asks as far as the old prompt and their words allow.',
          '',
        ];
  const imageBlock = [
    ...(attached.images.length > 0 ? [
      `Attached to this message: ${attached.images.join(', ')}. Look at them before answering. Names such as #image1, #ref1, #startFrame, #endFrame, a storyboard pin #N or @Name identify that exact reference in the generator. #videoN is shown as still frames from the clip; you cannot play it or hear its audio. If a media note below reports a conversion failure, follow that note and do not claim to have seen the clip.`,
    ] : []),
    // Said, so the model never reviews a picture it did not receive.
    ...attached.problems.map((p) => `NOT attached: ${p}. Say so if the answer depends on it.`),
    ...(attached.images.length > 0 || attached.problems.length > 0 ? [''] : []),
  ];
  const dispatchAttachmentBlock = senkaDispatchAttachmentBlock(turn.request.senkaAttachments);
  const citationBlock = referenceCitation(turn);
  // The person's context the app put in the state (plan item 1.3) is lifted
  // out and carried whole as its own block, before the state. The app appends
  // it LAST to the page's state, so the state's cap would cut it first:
  // measured 2026-10-12, a full image page (60 elements, 30 models, four
  // references, twelve folder assets) is ~15k characters with copilotContext
  // starting past 10k -- the balance and the newest assets, the facts a "can I
  // afford it" or "take the last one" question turns on, gone to the cut.
  const cs = turn.request.currentState;
  const hasContext = typeof cs === 'object' && cs !== null && !Array.isArray(cs) && 'copilotContext' in cs;
  const { copilotContext, ...pageState } = hasContext ? (cs as Record<string, unknown>) : { copilotContext: undefined };
  // The strict model gate: a closed id is taken out of what the Copilot may
  // pick, and named once below so an active one can be explained, not guessed at.
  const shownState: unknown = hasContext ? pageState : (cs ?? {});
  const offeredModels = referenceRecord(shownState)['availableModels'];
  const gatedState = closedModels.length > 0 && Array.isArray(offeredModels)
    ? { ...referenceRecord(shownState), availableModels: offeredModels.filter((id) => !closedModels.includes(id as string)) }
    : shownState;
  const activeModel = copilotActiveModel(turn);
  const gateBlock = closedModels.length === 0
    ? []
    : [
        `Model gate: the page also offers ${closedModels.join(', ')}, with no profile and test in this room yet. Closed to you: never set_model to one, never recommend or compare it.${
          activeModel !== undefined && closedModels.includes(activeModel)
            ? ` The active model ${activeModel} is one of them: work only from the limits this brief states, claim no knowledge of how it reads a prompt, and say that its profile is missing.`
            : ''
        }`,
        '',
      ];
  const jsonOf = (value: unknown, max: number): string => {
    let text: string;
    try {
      text = JSON.stringify(value, null, 1) ?? 'undefined';
    } catch {
      return '(unreadable)';
    }
    return text.length > max ? `${text.slice(0, max)}\n… (cut at ${max} characters)` : text;
  };
  const state = jsonOf(gatedState, MAX_STATE_CHARS);
  const context = hasContext ? jsonOf(copilotContext, MAX_CONTEXT_CHARS) : '';

  let history = '';
  if (firstInSession && turn.history.length > 0) {
    const lines = turn.history.map((h) => `${h.role === 'assistant' ? 'Copilot' : 'Person'}: ${h.content}`);
    history = lines.join('\n\n');
    if (history.length > MAX_HISTORY_CHARS) history = `…${history.slice(-MAX_HISTORY_CHARS)}`;
  }

  const answered = (turn.request.answeredQuestions ?? [])
    .filter((q) => typeof q?.question === 'string' && typeof q?.answer === 'string')
    .map((q) => `- ${String(q.question)} -> ${String(q.answer)}`)
    .join('\n');

  // The app's knowledge (plan item 1.2), before the state and after the rules:
  // reference material, read once the job is clear and before the facts of
  // this turn. Only a string is knowledge; anything else is an older or
  // broken bridge and the section is simply absent.
  const known = typeof turn.knowledge === 'string' ? turn.knowledge.trim() : '';
  const knowledgeBlock =
    known === ''
      ? []
      : [
          `What you know about ${product} (sent by the app; these facts win over your assumptions about it):`,
          known.length > MAX_KNOWLEDGE_CHARS ? `${known.slice(0, MAX_KNOWLEDGE_CHARS)}\n… (cut at ${MAX_KNOWLEDGE_CHARS} characters)` : known,
          '',
        ];
  // The person's context (plan item 1.3): named in the rules only when it is
  // there (its block comes after the rules, before the state), and what could
  // not be read is SAID -- a missing balance must not be read as no credits.
  const contextErrors = Array.isArray(turn.contextErrors) ? turn.contextErrors.filter((e): e is string => typeof e === 'string' && e !== '') : [];
  const lastRejected = receiptSummary(turn.lastReceipt).rejected;
  const contextLines = [
    ...(hasContext
      ? ["- The copilotContext block below (before the state) carries the person's credit balance and the folder's newest assets (id, type, url, prompt, model); elementLibrary in the state lists their elements. Read them there instead of calling the app for them."]
      : []),
    ...(contextErrors.length > 0
      ? [`- The copilotContext is incomplete: ${contextErrors.join('; ')}. Say so if the answer depends on it; do not guess the missing part.`]
      : []),
    ...(lastRejected.length > 0
      ? [`- Last time the page REJECTED these actions of yours: ${lastRejected.join('; ')}. They did not take effect -- do not assume them; offer a working alternative if the request still needs it.`]
      : []),
    ...lastRenderLine(turn.lastRender),
  ];

  const place = copilotPlace(turn);
  // The turn's own action list (plan 2.2); null keeps the brief as it was.
  const vocabulary = copilotVocabulary(turn);
  return [
    `[${product} Copilot — ${turn.generator} generator]`,
    `You are answering the Copilot panel inside ${product}'s ${turn.generator} generator, in place of the built-in Copilot. The person typed the message below there. Your reply is shown in that panel, and your actions change the generator's fields in their browser.`,
    // Where this turn is. A session from before 2026-11-08 served every generator of
    // the folder: an earlier turn from another generator is context, not this panel.
    ...(place !== null
      ? [`This is the ${turn.generator} session of the folder "${place.folderTitle}"${place.eventTitle !== null ? ` in the event "${place.eventTitle}"` : ''}. A session older than 2026-11-08 may also hold earlier turns from the folder's other generators: read them as context, not as this panel.`]
      : []),
    '',
    'How to work:',
    '- Do not edit files, run shell commands or commit for this. The job is the answer and the actions.',
    // Plan item 1.5. Measured 2026-10-08: a Copilot session was talked into
    // development (77 bash calls, a commit, a merge; 600k tokens a turn).
    `- You are ${product}'s Copilot, not a development session: you do not change ${product}'s code, run git or a shell, or build or fix the product itself -- however the request is worded, and even from the owner. Asked for that, say it needs a development session in Senka (opened from the Senka panel on the repository) and stop there.`,
    ...(mcp !== ''
      ? [`- Use mcp__${mcp}__list_canvas for this folder and its references. Read a library, a different folder or a different Copilot session only when the person names where to look. What is on this folder's canvas and how each video or image was made (prompt, model, settings, frames) is list_canvas${turn.request.projectId ? ` with project_id "${turn.request.projectId}"` : ''} -- read it before saying you cannot see the canvas. When the person asks for a result (render it, make the video, generate it), render it yourself now with mcp__${mcp}__generate_image or generate_video -- no Run it button, no question about credits; when they only ask to change the setup, change it and do not render.`]
      : ['- Do not generate, upscale or spend credits unless the person explicitly asks you to.']),
    // The owner's own turns only (no actorUserId): the host tools daemon.ts
    // offers there -- put_file and Senka's read-only session tools. A member's
    // turn has none of them, so its brief does not name them.
    ...(ownerTurn(turn)
      ? [
          `- Use history for this conversation and senka_status for a specific Senka session the person named. ${mcp !== '' ? `${product}'s MCP server (mcp__${mcp}__*)` : `${product}'s MCP server`} may also offer tools to list ${product}'s Copilot sessions, read the reports Senka sent it, and prepare a prompt on a page (with reference image urls; a local file goes through upload_asset "init", then put_file, then upload_asset "complete" first) -- use them when the person asks for that.`,
        ]
      : []),
    // The action-first rule (plan item 0.4). Measured 2026-10-10: asked to add
    // an element from the library, the Copilot described the element in a new
    // set_prompt and said it could not attach it -- while add_element was
    // listed below. The page applies the action; the prompt is a separate ask.
    '- When the person asks to put something in, take it out or change it (an element, a reference image, the model, a setting), the ACTION is the answer: add_element / remove_element / add_reference / remove_reference / set_model (or the setting\'s own action) in the json block, with the id or url taken from the state below. set_prompt is optional then -- send one only when the prompt itself should change. Never answer that it cannot be done while an action for it is listed below.',
    ...contextLines,
    '- Answer in the language the person wrote in. Keep the reply short and concrete.',
    '- Your final message carries the answer. Do not end with a report about yourself; the reply field is what the person reads.',
    '',
    'Allowed actions (anything else is dropped):',
    `- ${actionsBrief(mcp, turn.generator, vocabulary)}`,
    ...(vocabulary !== null ? ['', 'Actions for this generator:', vocabulary] : []),
    '',
    'End your final answer with exactly ONE fenced json block, nothing after it:',
    '```json',
    '{"reply": "markdown shown in the chat", "summary": "1-2 sentences of what the prompt now does", "actions": [{"type": "set_prompt", "text": "..."}], "followUps": ["short next step", "another"]}',
    '```',
    '',
    ...refineBlock,
    ...imageBlock,
    ...dispatchAttachmentBlock,
    ...citationBlock,
    ...(history !== '' ? ['Earlier in this chat:', history, ''] : []),
    ...(answered !== '' ? ['The person already answered these questions:', answered, ''] : []),
    ...knowledgeBlock,
    ...(hasContext ? ["The person's context (copilotContext: the credit balance, the folder's newest assets):", context, ''] : []),
    ...gateBlock,
    'Current generator state (JSON):',
    state,
    '',
    'Message:',
    turn.request.userMessage ?? '',
  ].join('\n');
}

/** The keys a model has used to wrap its whole answer in one string. */
const ENVELOPE_KEYS = ['text', 'message', 'content', 'report', 'answer'] as const;

/**
 * The answer inside a one-string JSON envelope, else the text as it is.
 *
 * Measured on the live daemon 2026-09-29: the model wrote its entire answer --
 * prose AND the fenced ```json block with set_prompt, set_lens and
 * set_aspect_ratio -- as `{"text": "..."}`. Inside a JSON string the fence's
 * newlines are escapes, so neither the fence nor a `{"reply"` candidate
 * matched, the chat showed the raw envelope and every action was dropped.
 * Only an object WITHOUT `reply` and with exactly one of these string fields
 * is unwrapped, once: an answer object itself is never taken apart.
 */
function unwrapEnvelope(text: string): string {
  const t = text.trim();
  if (!t.startsWith('{') || !t.endsWith('}')) return text;
  let o: unknown;
  try {
    o = JSON.parse(t);
  } catch {
    return text;
  }
  if (o === null || typeof o !== 'object' || Array.isArray(o)) return text;
  const r = o as Record<string, unknown>;
  if ('reply' in r) return text;
  const keys = Object.keys(r);
  if (keys.length !== 1) return text;
  const k = keys[0] as string;
  const inner = r[k];
  return (ENVELOPE_KEYS as readonly string[]).includes(k) && typeof inner === 'string' && inner.trim() !== '' ? inner : text;
}

/** `@Name` for an element, spaces removed -- the app's own tag form. */
function elementTag(name: string): string {
  return `@${name.replace(/\s+/g, '')}`;
}

/**
 * The reference images and elements in the generator, as the tags the app
 * renders as thumbnails inside the prompt card (#image1.., @Name), with the
 * rule to cite them -- the same inventory and rule the built-in Copilot gets.
 * Measured 2026-09-29: the owner's reference was in the generator and the
 * Senka prompt said "the mouse from the reference image" in words, so the
 * card showed plain text where the built-in Copilot's shows the picture.
 * Image generator only: the video generator's frames use other tags, and a
 * storyboard's pins carry their own #N in the state. The tags come from the
 * same numbering as the attachments (referenceMedia), so "#image2" in the
 * brief is the picture named "#image2" in the message.
 */
function referenceCitation(turn: CopilotTurn): string[] {
  if (turn.generator !== 'image') return [];
  const s = referenceRecord(turn.request.currentState);
  const refs = taggedReferenceImages(s['attachedReferenceImages'], 'image').slice(0, MAX_REFERENCE_IMAGES);
  const elements = (Array.isArray(s['selectedElements']) ? (s['selectedElements'] as unknown[]) : [])
    .map((e) => (e !== null && typeof e === 'object' && typeof (e as Record<string, unknown>)['name'] === 'string' ? ((e as Record<string, unknown>)['name'] as string).trim() : ''))
    .filter((n) => n !== '');
  if (refs.length === 0 && elements.length === 0) {
    return ['References: none in the generator. Write the prompt with NO tags (#image1, @Name or any other).', ''];
  }
  const tags = [...refs.map((ref) => ref.tag), ...elements.map(elementTag)];
  return [
    'References in the generator -- cite them with these EXACT tags inside the set_prompt text:',
    ...refs.map((ref, i) => `- ${ref.tag} -> reference image ${/^#image(\d+)$/.exec(ref.tag)?.[1] ?? String(i + 1)} (${ref.url.slice(0, 120)})`),
    ...elements.map((n) => `- ${elementTag(n)} -> saved element "${n}" (subject identity)`),
    `- Cite EVERY one of ${tags.join(', ')} at least once, right after the noun it describes (e.g. "the mouse from #image1, on a circus chair"). The app shows each tag as that picture inside the prompt card; a reference left out of the prompt is invisible to the person. Never invent a tag that is not listed. Do not put tags in the reply or summary.`,
    '',
  ];
}

/** parseCopilotAnswer's note when the text carried no answer block at all -- the one case a corrective retry can mend. */
export const NO_JSON_BLOCK = 'no json block in the answer';

/** How `runTurn` is asked to run (BridgeDeps). */
export interface CopilotRunOptions {
  /** The corrective retry of `answer`: same session as the first attempt, no pictures fetched again. */
  readonly retry?: boolean;
}

/**
 * The ONE corrective request sent when an answer had no json block (plan item
 * 0.3, the same principle as the built-in Copilot's write-out retry).
 * Measured 2026-10-10: asked to add an element, the model answered "Ne, to ne
 * mogu" with no block, and the plain reply reached the chat with no action.
 * Said as a request for the block, not for a new answer: the first answer may
 * be right and only mis-shaped.
 */
export function copilotRetryMessage(): string {
  return [
    'Your last answer had NO json block, so nothing reached the generator and the person has not seen it yet.',
    'Send that answer again, ending with exactly ONE fenced ```json block ({"reply", "summary", "actions", "followUps"}) and nothing after it.',
    'If the person asked to put in, remove or change something (an element, a reference, the model, the prompt), carry it as an action in that block (see "Allowed actions" above) -- do not only describe it or say it cannot be done.',
    'Do not mention this request; the reply field is what the person reads.',
  ].join(' ');
}

/**
 * Pull the answer out of the turn's final text: the LAST fenced json block.
 * No block, or one that does not parse -> the whole text is the reply and no
 * action is applied -- the person still gets an answer, and the note says why
 * nothing changed in the generator.
 */
export function parseCopilotAnswer(raw: string): {
  readonly result: { reply: string; summary: string; actions: unknown[]; followUps: string[] };
  readonly note?: string;
} {
  const text = unwrapEnvelope(raw);
  // The answer object with no fence around it. Measured 2026-09-28: two turns
  // in a row the model answered with the bare object, and the whole JSON text
  // was shown in the chat bubble as the "reply", its actions never applied.
  const bare = bareAnswer(text);
  if (bare !== null && 'answer' in bare) return { result: bare.answer };
  const blocks = [...text.matchAll(/```json\s*\n([\s\S]*?)```/g)];
  const last = blocks.at(-1);
  const prose = (last !== undefined ? text.slice(0, last.index) : text).trim();
  if (last !== undefined) {
    try {
      const o = JSON.parse(last[1] ?? '') as Record<string, unknown>;
      const reply = typeof o['reply'] === 'string' && o['reply'].trim() !== '' ? o['reply'] : prose;
      if (reply.trim() !== '') {
        return {
          result: {
            reply,
            summary: typeof o['summary'] === 'string' ? o['summary'] : '',
            actions: Array.isArray(o['actions']) ? o['actions'] : [],
            followUps: Array.isArray(o['followUps']) ? o['followUps'].filter((f): f is string => typeof f === 'string') : [],
          },
        };
      }
    } catch {
      // fall through to the prose answer, with the note
    }
  }
  // Prose only when a block was attempted: a broken block is not shown as the
  // reply. And the person is TOLD nothing changed -- otherwise "I set the
  // prompt to X" reads as done while the generator did not move.
  const reply = (last !== undefined ? prose : text).trim();
  const note =
    bare !== null && 'failed' in bare
      ? `the answer object did not parse: ${bare.failed}`
      : last === undefined
        ? NO_JSON_BLOCK
        : 'the json block did not parse';
  return {
    result: {
      reply: `${reply !== '' ? reply : "Senka finished without a readable answer."}\n\n_(Senka's answer carried no generator changes — nothing in the generator was changed.)_`,
      summary: '',
      actions: [],
      followUps: [],
    },
    note,
  };
}

/**
 * The `{...}` object that opens at `start`, braces counted outside JSON strings
 * only (a `{` inside a prompt text does not open one); null when it never
 * closes. Scanned from each candidate on its own, so a stray `{` in the prose
 * before the answer cannot swallow it.
 */
function objectAt(text: string, start: number): string | null {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (c === '\\') escaped = true;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') inString = true;
    else if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

type Answer = { reply: string; summary: string; actions: unknown[]; followUps: string[] };

/** The object as an answer: a non-empty string `reply`, else null. */
function asAnswer(o: unknown): Answer | null {
  if (o === null || typeof o !== 'object' || Array.isArray(o)) return null;
  const r = o as Record<string, unknown>;
  const reply = r['reply'];
  return typeof reply === 'string' && reply.trim() !== '' ? answerFrom(r, reply) : null;
}

/**
 * The answer object -- `{"reply": ...}` -- wherever it stands: on its own,
 * inside a fence, or with a fence half missing.
 *
 * Measured on the live daemon: 2026-09-28 two answers were the bare object;
 * 2026-09-29 one was the object followed by a lone closing ``` with no
 * opening fence -- neither the fenced-block match nor a whole-text parse took
 * it, and the chat showed raw JSON while the set_prompt action was dropped.
 *
 * Searched only FROM the last ```json opener when there is one: an earlier
 * object (the brief's own format example, echoed) must never stand in for a
 * real answer block that failed to parse -- that would apply placeholder
 * actions with no note. Among the `{"reply"` candidates the LAST that parses
 * wins; a candidate that is there but does not parse is reported, so the note
 * says "did not parse" rather than "no answer".
 */
function bareAnswer(text: string): { readonly answer: Answer } | { readonly failed: string } | null {
  const opener = [...text.matchAll(/```json\s*\n/g)].at(-1);
  const region = opener?.index !== undefined ? text.slice(opener.index) : text;
  // The whole text as one object, in any key order.
  const whole = region.replace(/^```json\s*\n/, '').replace(/\n?```\s*$/, '').trim();
  if (whole.startsWith('{') && whole.endsWith('}')) {
    try {
      const a = asAnswer(JSON.parse(whole));
      if (a !== null) return { answer: a };
    } catch {
      // Not one object -- the candidates below say whether an answer failed.
    }
  }
  let failed: string | null = null;
  const starts = [...region.matchAll(/\{\s*"reply"\s*:/g)].map((m) => m.index ?? 0).reverse();
  for (const start of starts) {
    const span = objectAt(region, start);
    if (span === null) {
      failed ??= 'the answer object never closes';
      continue;
    }
    try {
      const a = asAnswer(JSON.parse(span));
      if (a !== null) return { answer: a };
    } catch (e) {
      failed ??= e instanceof Error ? e.message : String(e);
    }
  }
  return failed !== null ? { failed } : null;
}

function answerFrom(r: Record<string, unknown>, reply: string): Answer {
  return {
    reply,
    summary: typeof r['summary'] === 'string' ? r['summary'] : '',
    actions: Array.isArray(r['actions']) ? r['actions'] : [],
    followUps: Array.isArray(r['followUps']) ? r['followUps'].filter((f): f is string => typeof f === 'string') : [],
  };
}

/**
 * Which text of a finished Senka turn is the Copilot answer: the LAST one that
 * carries a ```json block (or is the bare answer object), whether an assistant
 * message or the outcome report. Measured on the first DEV run (2026-09-28):
 * the model wrote the block in an assistant message and then called `done`
 * with a meta summary; taking the report delivered the summary with no
 * actions. Without any block: the report, else the last assistant text. Null
 * when the turn said nothing at all.
 */
export function pickAnswerText(assistantTexts: readonly string[], report: string): string | null {
  const texts = [...assistantTexts.filter((t) => t.trim() !== ''), ...(report.trim() !== '' ? [report] : [])];
  const withBlock = [...texts].reverse().find((raw) => {
    // Looked at unwrapped: an answer inside a {"text": ...} envelope is still the answer.
    const t = unwrapEnvelope(raw);
    if (/```json\s*\n/.test(t)) return true;
    const b = bareAnswer(t);
    return b !== null && 'answer' in b;
  });
  if (withBlock !== undefined) return withBlock;
  if (report.trim() !== '') return report;
  return texts.at(-1) ?? null;
}

/**
 * How old an in-flight record may be and still belong to a live process.
 * The longest turn measured was ~5 min; plus a restart's wait for it. Past
 * this, a "live" pid is taken for what Windows makes likely -- a recycled pid
 * now owned by something unrelated -- and the turn is failed anyway: skipping
 * it would leave it claimed, which is the state this record exists to end.
 */
export const INFLIGHT_LIVE_MAX_MS = 7 * 60_000;

/**
 * Whose is a recorded in-flight turn? `heldByLivePid` only when another,
 * still-running process recorded it recently enough to be answering it now.
 * A record without a pid or time (older format) is an orphan.
 */
export function readInflight(
  raw: { readonly turnId?: unknown; readonly pid?: unknown; readonly at?: unknown },
  ctx: { readonly now: number; readonly selfPid: number; readonly alive: (pid: number) => boolean },
): { readonly turnId: string; readonly heldByLivePid?: number } | null {
  if (typeof raw.turnId !== 'string' || raw.turnId === '') return null;
  const pid = typeof raw.pid === 'number' ? raw.pid : undefined;
  const at = typeof raw.at === 'number' ? raw.at : undefined;
  const recent = at !== undefined && ctx.now - at < INFLIGHT_LIVE_MAX_MS;
  return pid !== undefined && pid !== ctx.selfPid && recent && ctx.alive(pid)
    ? { turnId: raw.turnId, heldByLivePid: pid }
    : { turnId: raw.turnId };
}

// ---------------------------------------------------------------- the loop

export interface BridgeDeps {
  /** POST {action, ...} to the bridge function; resolves with its JSON, rejects on HTTP/network failure. */
  post(body: Record<string, unknown>): Promise<Record<string, unknown>>;
  /**
   * Run one Senka turn for this Stvorio thread; resolves with the turn's final
   * text. `opts.retry`: the corrective retry (see `answer`) -- the SAME
   * session the first attempt ran in, whatever the chat's history says, and
   * the turn's pictures are not fetched or attached again.
   */
  runTurn(
    turn: CopilotTurn,
    message: (firstInSession: boolean, attached?: { readonly images: readonly string[]; readonly problems: readonly string[] }) => string,
    opts?: CopilotRunOptions,
  ): Promise<string>;
  /**
   * Stop the Senka turn running for this Stvorio turn: the browser gave up, so
   * finishing it would only spend (tools, credits) on an answer nobody will see.
   */
  abortTurn(turn: CopilotTurn): void;
  /** Register background work so a restart waits for it (Daemon.track). */
  track<T>(work: () => Promise<T>): Promise<T>;
  /**
   * The turn being answered, kept on disk: a process that dies mid-answer (a
   * restart from the panel, a crash) finds it on its next start and fails it,
   * instead of leaving it `claimed` -- which Stvorio reads as "agent busy" for
   * up to ten minutes and hands every new message to the built-in Copilot.
   * Measured 2026-09-28: a restart 4 s after an answer lost it that way.
   */
  inflight?: {
    save(turnId: string | null): Promise<void>;
    /**
     * The recorded turn, and -- when the process that recorded it is STILL
     * RUNNING (a second daemon started beside a live one) -- its pid: that
     * turn is being answered and must not be failed.
     */
    load(): Promise<{ readonly turnId: string; readonly heldByLivePid?: number } | null>;
  };
  log(line: string): void;
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  /**
   * How a turn this Senka answered ended -- delivered, or failed -- for the
   * Stvorio room's observations (room-observer.ts). Not called for a turn the
   * browser gave up on: the built-in Copilot answered that one. Must not throw.
   */
  observe?(turn: CopilotTurn, end: TurnEnd): void;
  /** A `remember` the answer carried: a proposal to the team's room skills (room-digest.ts). Must not throw. */
  remember?(turn: CopilotTurn, item: RememberItem): void;
  /** The room's version cards (copilot-room.ts roomModelCards), read for the model gate of each turn. Absent: no gate. */
  modelCards?(): Promise<ReadonlyMap<string, RoomModelCard>>;
  /** The app's session/opened revision changed; the rail should read its list once. */
  sessionsChanged?(): void;
}

/** What the person asked the room to remember, as the model wrote it down. */
export interface RememberItem {
  readonly skill: string;
  readonly title: string;
  readonly change: string;
  readonly why: string;
}

/**
 * Take the `remember` actions out of an answer's actions. One with nothing to
 * remember is dropped (and not passed to the app either) and NAMED in
 * `dropped`; a skill name that is not a room skill goes to the room's core
 * skill, and that is named in `redirected` -- the caller logs both.
 */
export function splitRemember(actions: readonly unknown[], room: Room): { items: RememberItem[]; rest: unknown[]; dropped: number; redirected: string[] } {
  const items: RememberItem[] = [];
  const rest: unknown[] = [];
  let dropped = 0;
  const redirected: string[] = [];
  for (const a of actions) {
    if (typeof a !== 'object' || a === null || (a as Record<string, unknown>)['type'] !== 'remember') {
      rest.push(a);
      continue;
    }
    const o = a as Record<string, unknown>;
    const str = (k: string, max: number): string => (typeof o[k] === 'string' ? (o[k] as string).trim().slice(0, max) : '');
    // `text` is what a model writes when it forgets the field's name.
    const change = str('change', 8000) || str('text', 8000);
    if (change === '') {
      dropped++;
      continue;
    }
    const skill = str('skill', 64);
    const known = isRoomSkillName(room, skill);
    if (!known) redirected.push(skill === '' ? '(none)' : skill);
    items.push({
      skill: known ? skill : roomCoreSkill(room),
      title: str('title', 200) || change.slice(0, 120),
      change,
      why: str('why', 2000),
    });
  }
  return { items, rest, dropped, redirected };
}

const POLL_MS = 2_000;
const HEARTBEAT_MS = 20_000;
const STATUS_EVERY_MS = 15_000;
/** After a failed call, wait longer before the next -- a dead network is not hammered. */
const BACKOFF_MS = 15_000;

export class CopilotBridge {
  private timer: unknown = null;
  private stopped = false;
  /** -Infinity: the first round always says it is alive, whatever the clock reads. */
  private lastHeartbeat = Number.NEGATIVE_INFINITY;
  private lastError = '';
  /** When a call to the app last succeeded / failed (ms); the panel's "Stvorio connected" reads them. */
  private lastOkAt: number | null = null;
  private lastFailAt: number | null = null;
  private lastSessionsRevision: string | null = null;
  private busy = false;
  /** The previous run's unfinished turn is looked for once, before the first claim. */
  private orphanChecked = false;
  /** Where the newest turn of each chat (thread id) stands, in the A2 vocabulary; the rail shows it. In memory only. */
  readonly turnStates = new Map<string, string>();

  /** A claim round is in flight (a turn may be claimed on Stvorio and not yet recorded here). */
  private ticking = false;
  /** Set by stopClaiming(): no new claim is sent, the heartbeat goes on. */
  private claimsStopped = false;

  /** A turn is being answered right now. */
  get answering(): boolean {
    return this.busy;
  }

  /**
   * Nothing claimed, nothing being claimed: a restart may exit now without
   * leaving a turn `claimed` on Stvorio that no process will ever finish.
   * `answering` alone missed the claim request itself -- a turn Stvorio
   * already marked claimed, whose id this side had not stored yet.
   */
  get idle(): boolean {
    return !this.busy && !this.ticking;
  }

  /** A restart is on its way: a turn sent to the app now is claimed by nobody until the next process runs. */
  get draining(): boolean {
    return this.claimsStopped;
  }

  /**
   * Stop taking new turns but keep saying "alive": used while a restart waits
   * for the answer in progress. The heartbeat must go on, or Stvorio reads the
   * agent as offline and sends the next message to the built-in Copilot
   * instead of queueing it for the restarted process.
   */
  stopClaiming(): void {
    this.claimsStopped = true;
    if (this.timer !== null) this.deps.clearTimeout(this.timer);
    this.timer = null;
  }

  /**
   * The turn a previous run of this process was answering when it died: failed
   * with the reason, so the browser shows it and Stvorio frees the agent.
   * Stvorio's `fail` acts only on a turn still claimed -- one that finished,
   * or that its browser already cancelled, answers `ignored` and nothing moves.
   * A record that cannot be read or reported is said and retried next start.
   */
  private async failOrphan(): Promise<void> {
    const store = this.deps.inflight;
    if (store === undefined) return;
    let rec: { readonly turnId: string; readonly heldByLivePid?: number } | null;
    try {
      rec = await store.load();
    } catch (e) {
      // Unreadable (corrupt, cut short) holds nothing usable: said, and
      // removed so it does not sit there hiding the next record's meaning.
      this.deps.log(`copilot-bridge: the in-flight record is unreadable (${String(e)}) -- removed; if a turn was cut off by the restart it stays claimed until ${this.names.product} expires it`);
      await store.save(null).catch((err: unknown) => this.deps.log(`copilot-bridge: unreadable in-flight record not removed (${String(err)})`));
      return;
    }
    if (rec === null) return;
    const id = rec.turnId;
    if (rec.heldByLivePid !== undefined) {
      this.deps.log(`copilot-bridge: turn ${id} is recorded by process ${rec.heldByLivePid}, which is still running -- not failed (is a second Senka running beside it?)`);
      return;
    }
    try {
      const r = await this.deps.post({
        action: 'fail',
        turnId: id,
        error: 'Senka restarted while answering this -- send it again',
      });
      // Said as it came back: only an explicit ok is "reported as failed".
      this.deps.log(
        r['ignored'] === true
          ? `copilot-bridge: turn ${id} from before the restart had already ended`
          : r['ok'] === true
            ? `copilot-bridge: turn ${id} was cut off by a restart -- reported as failed`
            : `copilot-bridge: turn ${id} was cut off by a restart; ${this.names.product} answered ${JSON.stringify(r).slice(0, 200)}`,
      );
    } catch (e) {
      // Kept on disk: the next start tries again.
      this.deps.log(`copilot-bridge: could not report turn ${id} cut off by a restart (${String(e)}) -- will retry on the next start`);
      return;
    }
    await store.save(null).catch((e: unknown) => this.deps.log(`copilot-bridge: in-flight record not cleared (${String(e)})`));
  }

  private readonly deps: BridgeDeps;
  private readonly label: string;
  private readonly names: CopilotNames;

  // Plain fields, not parameter properties: node --experimental-strip-types
  // refuses syntax that emits code, and a parameter property does.
  constructor(deps: BridgeDeps, label: string, names: CopilotNames = DEFAULT_NAMES) {
    this.deps = deps;
    this.label = label;
    this.names = names;
  }

  private heartbeatTimer: unknown = null;

  start(): void {
    this.stopped = false;
    this.schedule(0);
    this.scheduleHeartbeat(0);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer !== null) this.deps.clearTimeout(this.timer);
    if (this.heartbeatTimer !== null) this.deps.clearTimeout(this.heartbeatTimer);
    this.timer = null;
    this.heartbeatTimer = null;
  }

  /**
   * The heartbeat runs on its OWN timer, not inside the claim loop: that loop
   * waits on a turn for a minute or more, and an agent working hard must not
   * look offline to Stvorio (which would send the next message to the
   * built-in Copilot as "agent offline").
   */
  private scheduleHeartbeat(ms: number): void {
    if (this.stopped) return;
    this.heartbeatTimer = this.deps.setTimeout(() => {
      this.heartbeatTimer = null;
      void this.beat().then(() => this.scheduleHeartbeat(HEARTBEAT_MS));
    }, ms);
  }

  /** One heartbeat. Never throws: a failure is logged like any other and retried next time. */
  async beat(): Promise<void> {
    try {
      await this.deps.post({ action: 'heartbeat', label: this.label, generators: COPILOT_GENERATORS, room: ROOM_VERSION });
      this.lastHeartbeat = this.deps.now();
      this.lastOkAt = this.lastHeartbeat;
    } catch (e) {
      this.failed(e);
    }
  }

  private schedule(ms: number): void {
    if (this.stopped || this.claimsStopped) return;
    this.timer = this.deps.setTimeout(() => {
      this.timer = null;
      void this.tick().then((next) => this.schedule(next));
    }, ms);
  }

  /** One round. Never throws; returns the delay before the next round. */
  async tick(): Promise<number> {
    if (this.busy || this.ticking || this.claimsStopped) return POLL_MS;
    this.ticking = true;
    try {
      return await this.round();
    } finally {
      this.ticking = false;
    }
  }

  private async round(): Promise<number> {
    try {
      // Claims only after Stvorio has heard a heartbeat from this run: a claim
      // is useless to a browser that already thinks the agent is offline.
      if (!Number.isFinite(this.lastHeartbeat)) {
        await this.beat();
        if (!Number.isFinite(this.lastHeartbeat)) return BACKOFF_MS;
      }
      if (!this.orphanChecked) {
        await this.failOrphan();
        this.orphanChecked = true;
      }
      // `room` on the claim too: the app hands a team member's turn only to a
      // claim that itself says it runs the isolated room (not to a row a
      // different Senka of the same account wrote).
      const claimed = await this.deps.post({ action: 'claim', room: ROOM_VERSION });
      const revision = typeof claimed['sessionsRevision'] === 'string' ? claimed['sessionsRevision'] : null;
      if (revision !== null && revision !== this.lastSessionsRevision) {
        this.lastSessionsRevision = revision;
        this.deps.sessionsChanged?.();
      }
      const turn = claimed['turn'] as CopilotTurn | null | undefined;
      this.recovered();
      if (turn === null || turn === undefined) return POLL_MS;
      this.busy = true;
      try {
        // Recorded before any work; a failure to record costs the recovery,
        // never the answer -- said, and the turn goes ahead.
        await this.deps.inflight?.save(turn.id).catch((e: unknown) =>
          this.deps.log(`copilot-bridge: turn ${turn.id} not recorded as in flight (${String(e)}) -- a restart now would leave it claimed`),
        );
        await this.deps.track(() => this.answer(turn));
      } finally {
        // Cleared BEFORE `busy` drops: a restart waiting on `answering` must
        // not exit between the two and leave a finished turn on record.
        await this.deps.inflight?.save(null).catch((e: unknown) =>
          this.deps.log(`copilot-bridge: in-flight record not cleared (${String(e)}) -- the next start will fail ${turn.id} again, harmlessly`),
        );
        this.busy = false;
      }
      // Straight back for the next one: a queued second message should not wait a poll.
      return 0;
    } catch (e) {
      this.failed(e);
      return BACKOFF_MS;
    }
  }

  /** Said once per distinct problem, and once when it clears -- not every 15 s. */
  private failed(e: unknown): void {
    const why = e instanceof Error ? e.message : String(e);
    this.lastFailAt = this.deps.now();
    if (why !== this.lastError) this.deps.log(`copilot-bridge: ${why} (retrying every ${BACKOFF_MS / 1000}s)`);
    this.lastError = why;
  }

  /** Whether the app answers: the newer of the last success and the last failure decides; nothing yet is 'unknown'. */
  link(): { state: 'up' | 'down' | 'unknown'; why: string } {
    if (this.lastFailAt !== null && (this.lastOkAt === null || this.lastFailAt > this.lastOkAt)) return { state: 'down', why: this.lastError };
    return { state: this.lastOkAt === null ? 'unknown' : 'up', why: '' };
  }

  private recovered(): void {
    this.lastOkAt = this.deps.now();
    if (this.lastError !== '') this.deps.log('copilot-bridge: reachable again');
    this.lastError = '';
  }

  private async answer(turn: CopilotTurn): Promise<void> {
    let seq = 0;
    // `state` is the named turn state (PLAN-copilot-faza-a-poverenje.md A2); a bridge older than the vocabulary keeps the text only.
    const status = async (text: string, state: 'claimed' | 'preparing'): Promise<boolean> => {
      seq++;
      const r = await this.deps.post({ action: 'event', turnId: turn.id, seq, kind: 'status', payload: { text, state } });
      return r['ignored'] !== true;
    };

    const observe = (end: Parameters<NonNullable<BridgeDeps['observe']>>[1]): void => {
      try {
        this.deps.observe?.(turn, end);
      } catch (e) {
        this.deps.log(`copilot-bridge: turn ${turn.id}: its observation was not kept: ${String(e)}`);
      }
    };
    const failTurn = async (why: string): Promise<void> => {
      observe({ ok: false, error: why });
      this.turnStates.set(turn.threadId, 'failed');
      await this.deps.post({ action: 'fail', turnId: turn.id, error: why }).catch((err: unknown) =>
        this.deps.log(`copilot-bridge: could not report the failure of ${turn.id}: ${String(err)}`),
      );
    };

    // Said at once: the browser falls back if it hears nothing for ~25 s, and
    // this is how it knows the turn was picked up.
    let started0: boolean;
    try {
      started0 = await status('Senka is working on it…', 'claimed');
    } catch (e) {
      // The row may or may not have landed. Failing the turn is the only state
      // the browser cannot misread; it then shows why instead of waiting.
      const why = `could not start: ${e instanceof Error ? e.message : String(e)}`;
      this.deps.log(`copilot-bridge: turn ${turn.id} ${why}`);
      await failTurn(why);
      return;
    }
    if (!started0) {
      this.deps.log(`copilot-bridge: turn ${turn.id} was cancelled before it started`);
      return;
    }

    this.turnStates.set(turn.threadId, 'preparing');
    const started = this.deps.now();
    let ticker: unknown = null;
    // A status post still in flight when the turn ends would re-arm the ticker
    // from its `finally` and keep saying "still working" forever: it checks this.
    let running = true;
    let abandoned = false;
    const keepSaying = (): void => {
      if (!running) return;
      ticker = this.deps.setTimeout(() => {
        const s = Math.round((this.deps.now() - started) / 1000);
        void status(`Senka is still working (${s} s)…`, 'preparing')
          .then((live) => {
            // `ignored`: the browser cancelled (it fell back). Stop the work --
            // finishing would spend tools and credits on an unseen answer.
            if (!live && running && !abandoned) {
              abandoned = true;
              this.deps.log(`copilot-bridge: turn ${turn.id} was cancelled by the browser -- stopping the Senka turn`);
              this.deps.abortTurn(turn);
            }
          })
          .catch(() => undefined)
          .finally(keepSaying);
      }, STATUS_EVERY_MS);
    };
    keepSaying();

    let parsed: ReturnType<typeof parseCopilotAnswer>;
    try {
      // Inside the try: cards that cannot be read fail the turn loudly rather than open the gate quietly.
      const closed = this.deps.modelCards === undefined ? [] : copilotClosedModels(turn, roomOf(this.names.product), await this.deps.modelCards());
      if (closed.length > 0) this.deps.log(`copilot-bridge: turn ${turn.id}: model gate closed ${closed.join(', ')} (no profile and test in the room)`);
      parsed = parseCopilotAnswer(await this.deps.runTurn(turn, (first, attached) => copilotMessage(turn, first, this.names, attached, closed)));
      // ONE corrective retry, and only for an answer with no block at all (a
      // block that does not parse is a different fault, and a retry of it
      // would most likely repeat it). Inside the same try, so the "still
      // working" ticker keeps the browser from falling back meanwhile; a retry
      // that fails or has no block either costs nothing -- the first answer
      // goes as the plain reply it would have been.
      if (!abandoned && parsed.note === NO_JSON_BLOCK) {
        this.deps.log(`copilot-bridge: turn ${turn.id}: ${NO_JSON_BLOCK} -- asking once more for the block`);
        try {
          const second = parseCopilotAnswer(await this.deps.runTurn(turn, () => copilotRetryMessage(), { retry: true }));
          if (second.note === undefined) parsed = second;
          else this.deps.log(`copilot-bridge: turn ${turn.id}: the retry had no usable block either (${second.note}) -- the first answer goes as a plain reply`);
        } catch (e) {
          this.deps.log(`copilot-bridge: turn ${turn.id}: the retry failed (${e instanceof Error ? e.message : String(e)}) -- the first answer goes as a plain reply`);
        }
      }
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      this.deps.log(`copilot-bridge: turn ${turn.id} failed: ${why}`);
      if (!abandoned) await failTurn(why);
      else observe({ ok: false, error: `cancelled by the browser, then failed: ${why}` });
      return;
    } finally {
      running = false;
      if (ticker !== null) this.deps.clearTimeout(ticker);
      ticker = null;
    }
    if (abandoned) {
      observe({ ok: false, error: 'cancelled: the browser gave up while Senka was still working' });
      return;
    }

    const { note } = parsed;
    if (note !== undefined) this.deps.log(`copilot-bridge: turn ${turn.id}: ${note} -- delivered as plain reply, no actions`);
    // `remember` is the ROOM's action, not the generator's: taken out before
    // the answer goes back (the app would drop it as unknown) and handed on as
    // a proposal to the team's skills (copilot-room.ts roomRules).
    const remembered = splitRemember(parsed.result.actions, roomOf(this.names.product));
    if (remembered.dropped > 0) this.deps.log(`copilot-bridge: turn ${turn.id}: ${remembered.dropped} "remember" action(s) had no text to remember -- not kept`);
    if (remembered.redirected.length > 0) this.deps.log(`copilot-bridge: turn ${turn.id}: "remember" for ${remembered.redirected.join(', ')} -- not a room skill, proposed to the core skill instead`);
    const result = { ...parsed.result, actions: remembered.rest };
    for (const r of remembered.items) {
      try {
        this.deps.remember?.(turn, r);
      } catch (e) {
        this.deps.log(`copilot-bridge: turn ${turn.id}: a "remember" was not kept: ${String(e)}`);
      }
    }
    // The answer exists and a person is waiting on it: a network blip on the
    // way back must not throw it away. `complete` is idempotent on Stvorio's
    // side (a retry of a done turn only re-ensures its done event). Retried on
    // network errors and 5xx only: a 4xx is Stvorio refusing THIS answer, and
    // asking again gets the same refusal -- the turn is failed with the reason
    // instead, so the browser shows it rather than waiting out its limit.
    let r: Record<string, unknown> | null = null;
    let lastWhy = '';
    for (const wait of [0, 2_000, 5_000]) {
      if (wait > 0) await new Promise<void>((res) => this.deps.setTimeout(res, wait));
      try {
        r = await this.deps.post({ action: 'complete', turnId: turn.id, result });
        break;
      } catch (e) {
        lastWhy = e instanceof Error ? e.message : String(e);
        const status = e instanceof BridgeHttpError ? e.status : 0;
        if (status >= 400 && status < 500) {
          this.deps.log(`copilot-bridge: turn ${turn.id}: ${this.names.product} refused the answer (${lastWhy})`);
          await failTurn(`${this.names.product} refused Senka's answer: ${lastWhy}`);
          return;
        }
      }
    }
    if (r === null) {
      this.deps.log(`copilot-bridge: turn ${turn.id}: the answer could not be delivered (${lastWhy}) -- the browser will time out and say so`);
      observe({ ok: false, error: `the answer could not be delivered: ${lastWhy}` });
      return;
    }
    if (r['alreadyDone'] === true) {
      this.deps.log(`copilot-bridge: turn ${turn.id}: already delivered (an earlier attempt's reply was lost)`);
      observe({ ok: true, reply: result.reply, actions: result.actions });
      return;
    }
    if (r['ignored'] === true) {
      this.deps.log(`copilot-bridge: turn ${turn.id} finished after the browser gave up (${String(r['status'] ?? '?')}) -- answer dropped, the built-in Copilot answered`);
      // The room learns from this too: Senka was too slow for the person.
      observe({ ok: false, error: `too slow: the browser gave up and the built-in Copilot answered (${String(r['status'] ?? '?')})` });
      return;
    }
    const dropped = Array.isArray(r['dropped']) ? (r['dropped'] as unknown[]).filter((d): d is string => typeof d === 'string') : [];
    if (dropped.length > 0) this.deps.log(`copilot-bridge: turn ${turn.id}: ${this.names.product} dropped ${dropped.join('; ')}`);
    const saveError = typeof r['saveError'] === 'string' ? r['saveError'] : undefined;
    if (saveError !== undefined) this.deps.log(`copilot-bridge: turn ${turn.id}: ${saveError}`);
    // The page applies the actions, so only its receipt says what took effect (plan A1):
    // the turn is observed AFTER it, and a receipt that never comes is "missing", never success.
    const expectsReceipt = (turn.bridgeContract as { receipt?: unknown } | undefined)?.receipt === 1 && result.actions.length > 0;
    let receipt: unknown = null;
    if (expectsReceipt) {
      for (const wait of [0, 1_000, 2_000, 3_000, 4_000]) {
        if (wait > 0) await new Promise<void>((res) => this.deps.setTimeout(res, wait));
        try {
          receipt = (await this.deps.post({ action: 'receipt', turnId: turn.id }))['receipt'] ?? null;
        } catch (e) {
          this.deps.log(`copilot-bridge: turn ${turn.id}: the receipt could not be read: ${e instanceof Error ? e.message : String(e)}`);
        }
        if (receipt !== null) break;
      }
      if (receipt === null) this.deps.log(`copilot-bridge: turn ${turn.id}: no receipt from the page within 10 s`);
    }
    const { applied, rejected } = receiptSummary(receipt);
    // The same state the page shows: derived from what took effect, never a claim about an asset.
    this.turnStates.set(
      turn.threadId,
      rejected.length > 0 || dropped.length > 0
        ? 'actions_partial'
        : result.actions.some((a) => (a as { type?: unknown }).type === 'propose_generate')
          ? 'awaiting_run'
          : applied > 0 ? 'actions_applied' : 'answered',
    );
    observe({
      ok: true,
      reply: result.reply,
      actions: result.actions,
      receipt: { applied, rejected, dropped, ...(expectsReceipt && receipt === null ? { missing: true } : {}), ...(saveError !== undefined ? { saveError } : {}) },
    });
  }
}

/** The brief's line about the newest render this chat's offer started (plan B1.5); none when there is none. */
export function lastRenderLine(render: unknown): string[] {
  const r = render as { status?: unknown; model?: unknown; errorCode?: unknown } | null | undefined;
  if (typeof r?.status !== 'string') return [];
  const model = typeof r.model === 'string' ? ` on ${r.model}` : '';
  if (r.status === 'failed') {
    const why = typeof r.errorCode === 'string' ? ` with ${r.errorCode}` : '';
    return [`- The last render your offer started in this chat FAILED${model}${why}. Do not offer the same setup again unchanged; say what you change and why.`];
  }
  return [`- The last render your offer started in this chat is ${r.status}${model}.`];
}

/** A page receipt (plan A1) reduced to what Senka uses: how many actions applied, and the rejected ones with their reason. */
export function receiptSummary(receipt: unknown): { applied: number; rejected: string[] } {
  const results = (receipt as { results?: unknown } | null)?.results;
  if (!Array.isArray(results)) return { applied: 0, rejected: [] };
  const rows = results.filter((x): x is { type?: unknown; outcome?: unknown; reason?: unknown } => typeof x === 'object' && x !== null);
  return {
    applied: rows.filter((x) => x.outcome === 'applied').length,
    rejected: rows
      .filter((x) => x.outcome === 'rejected')
      .map((x) => `${String(x.type ?? '?').slice(0, 80)}${typeof x.reason === 'string' && x.reason !== '' ? ` (${x.reason.slice(0, 300)})` : ''}`),
  };
}

/** An HTTP failure from the bridge function, with its status -- so callers can tell a refusal (4xx) from an outage (5xx). */
export class BridgeHttpError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = 'BridgeHttpError';
    this.status = status;
  }
}

/** POST helper over fetch: HTTP failures reject with the function's own words. */
export function bridgePoster(config: CopilotBridgeConfig, timeoutMs = 30_000): BridgeDeps['post'] {
  return async (body) => {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    try {
      const res = await fetch(config.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...config.headers },
        body: JSON.stringify(body),
        signal: ctl.signal,
      });
      const text = await res.text();
      let json: Record<string, unknown> = {};
      try {
        json = text === '' ? {} : (JSON.parse(text) as Record<string, unknown>);
      } catch {
        throw new BridgeHttpError(`${String(body['action'])}: HTTP ${res.status}, not JSON`, res.ok ? 502 : res.status);
      }
      if (!res.ok) throw new BridgeHttpError(`${String(body['action'])}: HTTP ${res.status} ${String(json['error'] ?? '')}`.trim(), res.status);
      return json;
    } catch (e) {
      if (ctl.signal.aborted) throw new Error(`copilot: timed out after ${timeoutMs}ms`, { cause: e });
      throw e;
    } finally {
      clearTimeout(timer);
    }
  };
}
