/**
 * What a computer and the Senka hub say to each other (hub.ts serves it,
 * hub-client.ts speaks it).
 *
 * The hub runs the subscription CLI; the computer keeps everything else --
 * sessions, the agent loop, the policy gate, every file and every command.
 * A run is ONE CLI process. The computer opens every connection (it asks the
 * hub for the run's events, long-polled), so nothing listens on the computer.
 *
 * The computer never sends the CLI's command line, only what the step needs
 * (model, depth, instructions, tool list). The hub builds the arguments
 * itself, with the CLI's own tools off: a member who could choose the flags
 * could switch the CLI's shell on and read the hub's subscription logins.
 */

/**
 * live: one process across a turn's tool calls; each call comes to the
 *       computer as a `call` event and its answer goes back (cli-live.ts).
 * capture: the calls are only recorded and come back with `exit` (cli-provider step()).
 * plain: no tools at all (classification, supervisor, a retry without tools).
 */
export type HubMode = 'live' | 'capture' | 'plain';

export const HUB_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type HubEffort = (typeof HUB_EFFORTS)[number];

export interface HubTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: unknown;
}

/** Which subscription CLI the hub runs. Claude is the default; Codex runs plain (its tools are text in its prompt, not MCP); agy (Gemini) runs capture or plain. */
export type HubCli = 'claude' | 'codex' | 'agy';

/**
 * agy reads pictures as files the prompt names by path. The computer cannot know
 * the hub's folder, so it names them under this mark; the hub puts its scratch
 * folder in its place on the way in, and the mark back on the way out.
 */
export const HUB_MEDIA_MARK = '/@senka-hub-media@';

/** A picture for a CLI that reads files (Codex --image): the hub writes it, the computer never names a path. */
export interface HubImage {
  readonly mime: string;
  readonly base64: string;
}

export interface HubRunSpec {
  /** Absent means claude: a computer older than this field keeps working. */
  readonly cli?: HubCli;
  readonly images?: readonly HubImage[];
  readonly mode: HubMode;
  readonly model: string;
  readonly effort?: HubEffort;
  /** The whole system prompt file, notes included, exactly as the computer would write it. */
  readonly system: string;
  readonly tools?: readonly HubTool[];
  /** The CLI's own wait on one tool call (MCP_TOOL_TIMEOUT), live only. */
  readonly toolTimeoutMs?: number;
  /** Chat (cli-live.ts liveText): send the answer's text pieces while the model writes them. An older hub ignores it. */
  readonly stream?: boolean;
}

/** What one held tool call is answered with: the live MCP server's shape (claude-live-mcp.mjs). */
export interface HubAnswer {
  readonly text: string;
  readonly images?: readonly { readonly mime: string; readonly base64: string }[];
  readonly isError?: boolean;
}

export type HubEvent =
  | { readonly seq: number; readonly type: 'stdout'; readonly data: string }
  | { readonly seq: number; readonly type: 'stderr'; readonly data: string }
  | { readonly seq: number; readonly type: 'call'; readonly call: number; readonly name: string; readonly args: Record<string, unknown> }
  | {
      readonly seq: number;
      readonly type: 'exit';
      readonly code: number | null;
      /** Capture and live mode: the recorded calls file, whole. */
      readonly recorded?: string;
      /** agy: its gate's decisions log (agy-gate.mjs), whole -- parseAgy refuses an own-tool step without it. */
      readonly gate?: string;
      /**
       * Why the hub ended it, when the hub did (the computer stopped asking, the
       * output grew too big). HUB_WHY_REVOKED when the team owner took the
       * access away; `detail` then says what the policy refused.
       */
      readonly why?: string;
      readonly detail?: string;
    };

/**
 * The team owner took server access away (plan D1). The exit of a run ended
 * for it, and every 403 the hub gives for a member's policy, carry this `why`;
 * the computer then STOPS the turn -- it never carries on with another model.
 */
export const HUB_WHY_REVOKED = 'revoked';
/** The hub's own CLI login is dead (hub-logins.ts deadLogin): a sign-in problem ON THE HUB, not this computer's token. */
export const HUB_WHY_LOGIN = 'hub-login';
/** How the computer's HubChild says it on the run's stderr, which every way a step ends still carries. */
export const HUB_REVOKED_MARK = '[hub: revoked]';
/** What the person reads when that happens. */
export const HUB_TURN_REVOKED = 'Server access was revoked by the team owner. This turn was stopped.';

/** An event before the hub numbers it. */
export type HubEventBody = HubEvent extends infer E ? (E extends unknown ? Omit<E, 'seq'> : never) : never;

/** Where a computer's hub is, and its person's token. */
export interface HubTarget {
  /** Base URL, no trailing slash: http://127.0.0.1:7790 through a tunnel, or the hub's public address. */
  readonly url: string;
  /** The token as of when this target was read: what sync callers (availability) see. */
  readonly token: string;
  /**
   * A Senka Cloud token expires; a long-lived run (a parked process) outlives it.
   * When set, every request asks this for the token instead of `token` -- and,
   * after a 401, passes the token that was refused so it is renewed, not re-sent.
   * null: the sign-in is gone and cannot be renewed. Absent for SENKA_HUB_TOKEN typed by hand.
   */
  readonly fresh?: (refused?: string) => Promise<string | null>;
}

/**
 * The hub a computer uses: SENKA_HUB_URL and SENKA_HUB_TOKEN, both or none.
 * Here, with the lookup passed in, so providers.ts can ask without importing
 * the client (which imports providers.ts).
 */
export function readHubTarget(lookup: (name: string) => string | null): HubTarget | null {
  const url = lookup('SENKA_HUB_URL');
  const token = lookup('SENKA_HUB_TOKEN');
  if (url === null || token === null || token.trim() === '') return null;
  const clean = url.trim().replace(/\/+$/, '');
  if (!/^https?:\/\/[^\s/]+(\/\S*)?$/.test(clean)) return null;
  return { url: clean, token: token.trim() };
}

let cloudHub: (() => HubTarget | null) | null = null;

/** The daemon names where its team's hub is (Cloud.hubTarget: the owner's address + this person's Cloud token). */
export function useCloudHub(source: (() => HubTarget | null) | null): void {
  cloudHub = source;
}

/**
 * The hub this computer uses NOW: SENKA_HUB_URL/TOKEN typed by hand first (the
 * owner's own computer, scripts), else the team's hub from Senka Cloud, else
 * none (this computer's own CLI).
 */
export function currentHubTarget(lookup: (name: string) => string | null): HubTarget | null {
  return readHubTarget(lookup) ?? cloudHub?.() ?? null;
}

/** Long-poll ceiling: under every proxy's idle timeout, over a CLI's usual quiet stretch. */
export const HUB_POLL_MS = 25_000;

/** A model id the CLI could be handed: letters, digits and `.-_:/[]` only. */
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/\[\]-]{0,99}$/;
const IMAGE_MIME = /^image\/[a-z0-9.+-]{1,30}$/i;
const BASE64 = /^[A-Za-z0-9+/=\r\n]*$/;
const TOOL_NAME = /^[A-Za-z0-9_-]{1,64}$/;
/** A system prompt is a few hundred KB at most (measured: the largest Senka sends is ~120 KB). */
export const HUB_MAX_SYSTEM = 2_000_000;

/** The spec, checked; or why it is refused. */
export function readSpec(x: unknown): HubRunSpec | string {
  if (x === null || typeof x !== 'object' || Array.isArray(x)) return 'the run spec must be an object';
  const o = x as Record<string, unknown>;
  const cli = o['cli'];
  if (cli !== undefined && cli !== 'claude' && cli !== 'codex' && cli !== 'agy') return 'cli must be claude, codex or agy';
  const mode = o['mode'];
  if (mode !== 'live' && mode !== 'capture' && mode !== 'plain') return 'mode must be live, capture or plain';
  const model = o['model'];
  if (typeof model !== 'string' || !MODEL.test(model)) return 'model is missing or not a model id';
  const effort = o['effort'];
  if (effort !== undefined && !(HUB_EFFORTS as readonly unknown[]).includes(effort)) return `effort must be one of ${HUB_EFFORTS.join(', ')}`;
  const system = o['system'];
  if (typeof system !== 'string' || system.length > HUB_MAX_SYSTEM) return 'system must be a string under 2 MB';
  const rawTools = o['tools'];
  let tools: HubTool[] | undefined;
  if (rawTools !== undefined) {
    if (!Array.isArray(rawTools) || rawTools.length > 300) return 'tools must be a list of at most 300';
    tools = [];
    for (const t of rawTools) {
      if (t === null || typeof t !== 'object') return 'a tool must be an object';
      const r = t as Record<string, unknown>;
      if (typeof r['name'] !== 'string' || !TOOL_NAME.test(r['name'])) return 'a tool name must be letters, digits, _ or -';
      if (typeof r['description'] !== 'string') return `tool ${r['name']} has no description`;
      tools.push({ name: r['name'], description: r['description'], inputSchema: r['inputSchema'] ?? { type: 'object' } });
    }
  }
  if (cli === 'codex' && mode === 'capture') return 'codex runs live (the tools over MCP) or plain (no tools)';
  if (cli === 'agy' && mode === 'live') return 'agy runs capture (the tools over MCP) or plain (no tools)';
  const rawImages = o['images'];
  let images: HubImage[] | undefined;
  if (rawImages !== undefined) {
    if (cli !== 'codex' && cli !== 'agy') return 'images are only for codex and agy (claude takes them on its stdin)';
    if (!Array.isArray(rawImages) || rawImages.length > 20) return 'images must be a list of at most 20';
    images = [];
    for (const im of rawImages) {
      const r = im as Record<string, unknown> | null;
      const mimeOk = r !== null && typeof r === 'object' && typeof r['mime'] === 'string' && IMAGE_MIME.test(r['mime']);
      const dataOk = r !== null && typeof r === 'object' && typeof r['base64'] === 'string' && BASE64.test(r['base64']);
      if (r === null || !mimeOk || !dataOk) return 'an image needs an image/* mime and base64 data';
      images.push({ mime: r['mime'] as string, base64: r['base64'] as string });
    }
  }
  const codexChat = cli === 'codex' && mode === 'live' && o['stream'] === true;
  if (mode !== 'plain' && !codexChat && (tools === undefined || tools.length === 0)) return `${mode} mode needs the tool list`;
  const tt = o['toolTimeoutMs'];
  if (tt !== undefined && (typeof tt !== 'number' || !Number.isInteger(tt) || tt < 1_000 || tt > 3_600_000)) return 'toolTimeoutMs must be whole milliseconds between 1 s and 1 h';
  return {
    ...(cli !== undefined ? { cli } : {}),
    ...(images !== undefined ? { images } : {}),
    mode,
    model,
    ...(effort !== undefined ? { effort: effort as HubEffort } : {}),
    system,
    ...(tools !== undefined ? { tools } : {}),
    ...(typeof tt === 'number' ? { toolTimeoutMs: tt } : {}),
    ...(o['stream'] === true ? { stream: true } : {}),
  };
}
