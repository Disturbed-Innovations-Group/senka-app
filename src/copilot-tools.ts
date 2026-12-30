/**
 * What a Copilot turn (send()'s `kind: 'copilot'`) may be offered and run.
 *
 * An allow-list, decided by the turn's KIND in code -- never by the brief. A
 * Copilot session is the app's chat: measured 2026-10-08, one message typed
 * into such a session from the panel ran as an ordinary turn and grew to 77
 * bash calls, a commit, a merge and turns of 600k tokens. The brief already
 * said "no shell, no git"; text is not a boundary. This list is applied twice:
 * to the tools OFFERED (agent-loop.ts, before the first step) and to every
 * call that ARRIVES (policy.ts decide, and the loop before any dispatch), so a
 * tool replayed from history or named without being offered is refused too.
 *
 * Also here: the host's own tools for the owner's Copilot turns (plan items
 * 2 and 3 of the two-way talk) -- `put_file`, and Senka's read-only session
 * tools from mcp-server.ts. Never on a member's turn (actorUserId present).
 */

import { open, stat } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { request as httpsRequest } from 'node:https';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { isAbsolute, resolve as resolvePath } from 'node:path';
import type { ToolDefinition } from './tools.ts';
import type { PolicyContext } from './policy.ts';
import { TOOLS as SENKA_MCP_TOOLS } from './mcp-server.ts';
import { CHECK_FRAME_TOOL, COMPOSE_FRAME_TOOL, checkFrame, composeFrame } from './frame-compose.ts';

/**
 * Built-in tools a Copilot turn may use. Read-only on disk and on the web,
 * the step list, the answer, the room's skills -- and the host tools below.
 * NOT here, on purpose: bash/powershell, write/edit/remove, submit_merge,
 * delegate/adopt, create_skill, schedule, bg_*, the desktop hands and the
 * browser, journal/todo, ask_owner, rename_session, diagnostics (the
 * repository's compilers).
 */
export const COPILOT_BUILTINS: ReadonlySet<string> = new Set([
  'read', 'read_many', 'list', 'grep', 'glob', 'fetch', 'view_media',
  'plan', 'done', 'history',
  'skill', 'recall',
  'web_search', 'research',
  'put_file', 'compose_frame', 'check_frame', 'senka_list_sessions', 'senka_status',
]);

/** Senka's own session tools an owner's Copilot turn gets: read only, never send/start/stop/fanout/wait. */
export const COPILOT_SENKA_TOOLS: readonly string[] = ['senka_list_sessions', 'senka_status'];

/** Whether a Copilot turn may be offered / run this tool. MCP tools pass here; who may use them is decided by the registry and `shell: false`. */
export function copilotToolAllowed(name: string): boolean {
  return COPILOT_BUILTINS.has(name) || name.startsWith('mcp__');
}

export const PUT_FILE_MAX_BYTES = 200 * 1024 * 1024;

export const PUT_FILE_TOOL: ToolDefinition = {
  name: 'put_file',
  description:
    'Upload ONE local file by HTTP PUT to an https URL (read-only on disk; at most 200 MB). ' +
    'It exists for this flow: the app\'s MCP `upload_asset` with phase "init" returns a presigned PUT url -> put_file sends the file there ' +
    '(content_type and any headers that init named) -> `upload_asset` with phase "complete" returns the file\'s url -> the app\'s prompt-handoff tool takes that url as a reference image. ' +
    'Returns the HTTP status, the bytes sent and the response ETag when there is one. A non-2xx answer is an error naming the status. Secret stores are refused, as with `read`.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'The local file the person named (absolute, or relative to the work directory)' },
      url: { type: 'string', description: 'https URL to PUT to (e.g. the presigned url from upload_asset init)' },
      content_type: { type: 'string', description: 'Sent as Content-Type, e.g. "image/png"' },
      headers: { type: 'object', description: 'Optional extra headers, e.g. {"x-amz-acl":"public-read"}', additionalProperties: { type: 'string' } },
    },
    required: ['path', 'url', 'content_type'],
  },
};

/** The two Senka session tools, as the loop offers them (same names and schemas mcp-server.ts serves). */
export function senkaSessionToolDefs(): ToolDefinition[] {
  return SENKA_MCP_TOOLS.filter((t) => COPILOT_SENKA_TOOLS.includes(t.name)).map((t) => ({
    name: t.name,
    description: t.description,
    parameters: t.inputSchema,
  }));
}

export interface PutFileResult {
  readonly status: number;
  readonly bytes: number;
  readonly etag?: string;
}

export interface PutFileDeps {
  /** Turn a relative path into an absolute one (the session's work directory). */
  readonly resolvePath: (p: string) => string;
  /** The `read` gate: a reason to refuse this path, or null. */
  readonly refuse: (absPath: string) => string | null;
  /** Tests only: allow http:// to a local server. Production never sets it. */
  readonly allowHttpForTests?: boolean;
  readonly maxBytes?: number;
}

/** Validates, then streams the file. Throws an Error whose message is what the model reads. */
export async function putFile(input: Readonly<Record<string, unknown>>, deps: PutFileDeps): Promise<PutFileResult> {
  const pathArg = input['path'];
  const urlArg = input['url'];
  const ctype = input['content_type'];
  const extra = input['headers'];
  if (typeof pathArg !== 'string' || pathArg.trim() === '') throw new Error('path is required');
  if (typeof urlArg !== 'string' || urlArg.trim() === '') throw new Error('url is required');
  if (typeof ctype !== 'string' || ctype.trim() === '') throw new Error('content_type is required');
  let url: URL;
  try {
    url = new URL(urlArg);
  } catch {
    throw new Error(`not a URL: ${urlArg.slice(0, 200)}`);
  }
  const httpOk = deps.allowHttpForTests === true && url.protocol === 'http:';
  if (url.protocol !== 'https:' && !httpOk) throw new Error(`only https URLs are accepted (got ${url.protocol}//)`);
  const headers: Record<string, string> = {};
  if (extra !== undefined && extra !== null) {
    if (typeof extra !== 'object' || Array.isArray(extra)) throw new Error('headers must be an object of header names to string values');
    for (const [k, v] of Object.entries(extra as Record<string, unknown>)) {
      if (typeof v !== 'string') throw new Error(`header ${k} must be a string`);
      // Framing is ours: a model-supplied length would desync the body.
      if (/^(content-length|transfer-encoding|host|connection)$/i.test(k)) throw new Error(`header ${k} is set by put_file itself`);
      headers[k] = v;
    }
  }
  const abs = deps.resolvePath(pathArg);
  const why = deps.refuse(abs);
  if (why !== null) throw new Error(`Refused by policy: ${why}`);
  let size: number;
  try {
    const st = await stat(abs);
    if (!st.isFile()) throw new Error(`not a file: ${pathArg}`);
    size = st.size;
  } catch (e) {
    if (e instanceof Error && e.message.startsWith('not a file')) throw e;
    throw new Error(`cannot read ${pathArg}: ${e instanceof Error ? e.message : String(e)}`);
  }
  const max = deps.maxBytes ?? PUT_FILE_MAX_BYTES;
  if (size > max) throw new Error(`${pathArg} is ${size} bytes; the limit is ${max}`);

  const fh = await open(abs, 'r');
  try {
    const body = fh.createReadStream({ autoClose: false });
    const res = await new Promise<IncomingMessage>((resolve, reject) => {
      const req = (url.protocol === 'https:' ? httpsRequest : httpRequest)(
        url,
        { method: 'PUT', headers: { ...headers, 'Content-Type': ctype, 'Content-Length': String(size) } },
        resolve,
      );
      req.on('error', reject);
      req.setTimeout(10 * 60_000, () => req.destroy(new Error('the upload timed out after 10 minutes')));
      (body as Readable).on('error', (e) => req.destroy(e));
      (body as Readable).pipe(req);
    });
    // Drained, not read: an S3 error body is small, a success body is empty.
    const chunks: Buffer[] = [];
    let kept = 0;
    for await (const c of res) {
      const b = Buffer.isBuffer(c) ? c : Buffer.from(String(c));
      if (kept < 2_000) chunks.push(b);
      kept += b.length;
    }
    const status = res.statusCode ?? 0;
    if (status < 200 || status >= 300) {
      const text = Buffer.concat(chunks).toString('utf8').slice(0, 500).trim();
      throw new Error(`the upload was refused: HTTP ${status}${text !== '' ? ` -- ${text}` : ''}`);
    }
    const etag = res.headers['etag'];
    return { status, bytes: size, ...(typeof etag === 'string' && etag !== '' ? { etag } : {}) };
  } finally {
    await fh.close().catch(() => undefined);
  }
}

/**
 * Tools the HOST adds to a loop, answered by the caller (daemon.ts): the
 * definitions offered and how a call is run. `ctx` is the loop's policy
 * context, for gates such as put_file's secret check.
 */
export interface HostTools {
  readonly defs: readonly ToolDefinition[];
  /** `signal` aborts on Stop; a tool of seconds may ignore it. */
  call(name: string, input: Readonly<Record<string, unknown>>, ctx: PolicyContext, signal?: AbortSignal): Promise<{ ok: boolean; text: string }>;
}

/** Several hosts' tools as one, each call answered by the host that offers the name; undefined when there are none. */
export function joinHostTools(parts: readonly (HostTools | undefined)[]): HostTools | undefined {
  const hosts = parts.filter((p): p is HostTools => p !== undefined);
  if (hosts.length <= 1) return hosts[0];
  return {
    defs: hosts.flatMap((h) => h.defs),
    call: (name, input, ctx, signal) => {
      const host = hosts.find((h) => h.defs.some((d) => d.name === name));
      return host === undefined ? Promise.resolve({ ok: false, text: `unknown tool "${name}"` }) : host.call(name, input, ctx, signal);
    },
  };
}

/** What the daemon hands hostToolsFor: how to reach Senka's own session routes, read only. */
export interface HostToolDeps {
  /** Senka's read-only session tools (mcp-server.ts callTool over a backend that can start nothing). */
  readonly senka: (name: string, args: Record<string, unknown>) => Promise<unknown>;
  /** policy.ts decide, for put_file's path: the `read` verdict on it. */
  readonly decide: (call: { tool: string; input: Readonly<Record<string, unknown>> }, ctx: PolicyContext) => { kind: string; reason?: string };
  readonly putFileTestHttp?: boolean;
}

/** The owner's Copilot host tools: put_file, senka_list_sessions, senka_status. Never build this for a member's turn. */
export function hostToolsFor(deps: HostToolDeps): HostTools {
  return {
    defs: [PUT_FILE_TOOL, COMPOSE_FRAME_TOOL as unknown as ToolDefinition, CHECK_FRAME_TOOL as unknown as ToolDefinition, ...senkaSessionToolDefs()],
    async call(name, input, ctx) {
      if (name === COMPOSE_FRAME_TOOL.name || name === CHECK_FRAME_TOOL.name) {
        const source = {
          resolvePath: (p: string) => (isAbsolute(p) ? p : resolvePath(ctx.workDir, p)),
          refuse: (abs: string) => deps.decide({ tool: 'read', input: { path: abs } }, ctx).kind === 'allow'
            ? null : 'the file is outside the allowed reads for this conversation',
        };
        try {
          const r = name === COMPOSE_FRAME_TOOL.name ? await composeFrame(input, resolvePath(ctx.workDir, 'frames'), source) : await checkFrame(input, source);
          return { ok: true, text: JSON.stringify(r) };
        } catch (e) {
          return { ok: false, text: `ERROR: ${name}: ${e instanceof Error ? e.message : String(e)}` };
        }
      }
      if (name === PUT_FILE_TOOL.name) {
        try {
          const r = await putFile(input, {
            resolvePath: (p) => (isAbsolute(p) ? p : resolvePath(ctx.workDir, p)),
            // Exactly the `read` gate: secret stores refused there are refused here.
            refuse: (abs) => {
              const v = deps.decide({ tool: 'read', input: { path: abs } }, ctx);
              return v.kind === 'allow' ? null : (v.reason ?? `${v.kind}: reading ${abs} is not allowed`);
            },
            ...(deps.putFileTestHttp === true ? { allowHttpForTests: true } : {}),
          });
          return { ok: true, text: JSON.stringify(r) };
        } catch (e) {
          return { ok: false, text: `ERROR: put_file: ${e instanceof Error ? e.message : String(e)}` };
        }
      }
      if (COPILOT_SENKA_TOOLS.includes(name)) {
        try {
          return { ok: true, text: JSON.stringify(await deps.senka(name, { ...input })) };
        } catch (e) {
          return { ok: false, text: `ERROR: ${name}: ${e instanceof Error ? e.message : String(e)}` };
        }
      }
      return { ok: false, text: `ERROR: ${name} is not a host tool` };
    },
  };
}
