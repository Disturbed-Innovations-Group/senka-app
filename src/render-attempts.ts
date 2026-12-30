/**
 * Every picture or video the person asked the app for, with its attempts (owner, 2026-12-18:
 * "pokušao sam, video sam da ne valja, promenio sam ... moram da vidim šta je napravljeno,
 * koliko puta je pokušano i dokle smo stigli").
 *
 * Measured in session e151bb41: three renders of one view with one method, then a refusal, then
 * the same answer twice -- no count, no spend, no best picture. So the count, the credits and the
 * best one are kept here, on disk, and the limits are checked in code before a render starts:
 * a change of model, a fix round or a restart does not start them again; the person's own new
 * request does.
 *
 * shortcut: a target is known by the name the worker gives it, so a renamed target counts from
 * zero; the report shows every name, and the reviewer sees it.
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { jobIdOf, resultFile } from './app-mirror.ts';
import { FREE_APP_TOOLS } from './spend-budget.ts';
import { asksToMake, isConfused } from './repeat-answer.ts';
import { builtIn, NO_DEFAULTS, parseCatalog, resolveRender, sizesOf, type GenDefaults } from './generation-defaults.ts';
import type { McpRegistry, McpResult, McpTool } from './mcp.ts';

export type RenderKind = 'image' | 'video';

/** The owner's limits (2026-12-18): a picture 3 attempts and 50 credits, a video 2 attempts and then the person decides. */
export const RENDER_LIMITS: Readonly<Record<RenderKind, { readonly attempts: number; readonly credits: number }>> = {
  image: { attempts: 3, credits: 50 },
  video: { attempts: 2, credits: Infinity },
};

export interface RenderAttempt {
  readonly n: number;
  readonly at: string;
  readonly round: number;
  /** running: started and not answered yet -- it counts, it may have been paid. */
  status: 'running' | 'made' | 'failed';
  readonly change: string;
  readonly model?: string;
  readonly prompt?: string;
  readonly projectId?: string;
  readonly quality?: string;
  /** What it was expected to cost, until the app says what it did. */
  readonly estimate: number;
  credits?: number;
  jobId?: string;
  url?: string;
  /** The person's original with only the marked places taken from this attempt. */
  merged?: string;
  /** What does not meet the list; absent until it was compared. */
  wrong?: string[];
  /** An upscale or the like: it costs, and it is not an attempt. */
  readonly extra?: boolean;
}

export interface RenderTarget {
  readonly name: string;
  readonly kind: RenderKind;
  must: string[];
  /** Things are taken OUT of the person's own picture: the first attempt is merged into a copy of it. */
  removes: boolean;
  /** The person named a model himself, so the house model is not forced. */
  ownModel: boolean;
  /** The person named a quality himself (4K, 1080p), so the default one is not forced. */
  ownQuality?: boolean;
  source?: string;
  round: number;
  attempts: RenderAttempt[];
}

/** A room turn the door stopped waiting for: asked about before anything new is paid. */
export interface PendingRender { readonly turnId: string; readonly threadId: string; readonly projectId: string; readonly generator: string; readonly at: string; readonly targets: readonly string[] }
export interface RenderBook { targets: RenderTarget[]; pending?: PendingRender }

/** The person's own new message, when this turn answers one; a fix round or a restart has none. */
export interface OwnerAsk { readonly at: string; readonly text: string }

const key = (s: string): string => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/đ/g, 'dj').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const inRound = (t: RenderTarget): RenderAttempt[] => t.attempts.filter((a) => a.round === t.round);
/** The attempts that count: one refused or failed with no picture is not among them. */
const counted = (t: RenderTarget): RenderAttempt[] => inRound(t).filter((a) => a.extra !== true && a.status !== 'failed');
export const spentOn = (t: RenderTarget): number => inRound(t).reduce((s, a) => s + (a.credits ?? (a.status === 'failed' ? 0 : a.estimate)), 0);

/** The best one: the fewest things wrong, the earlier one when equal -- so a worse later attempt never replaces it. */
export function bestAttempt(t: RenderTarget): RenderAttempt | undefined {
  return counted(t).filter((a) => a.status === 'made' && a.wrong !== undefined).sort((a, b) => (a.wrong?.length ?? 0) - (b.wrong?.length ?? 0) || a.n - b.n)[0];
}
const accepted = (t: RenderTarget): boolean => bestAttempt(t)?.wrong?.length === 0;

export function findTarget(book: RenderBook, name: string, kind?: RenderKind): RenderTarget | undefined {
  return book.targets.find((t) => key(t.name) === key(name) && (kind === undefined || t.kind === kind));
}

const MODEL_NAMED = /\b(?:gpt|flux|seedream|dream|muse|midjourney|imagen|gemini|nano|banana|nb|seedance|kling|veo|runway|luma|ltx|happy\s?(?:horse|wan)|magi|omni)\b/i;
const QUALITY_NAMED = /\b(?:[1248]\s?k|(?:480|540|720|1080|1440|2160)\s?p|full\s?hd|uhd)\b/i;

/** Why no attempt may start on this target, or null. `cost` is what the next one is expected to take. */
export function attemptRefusal(t: RenderTarget, cost: number): string | null {
  const limit = RENDER_LIMITS[t.kind];
  const used = counted(t).length;
  const ask = t.kind === 'video' ? 'Show the person both and ask how to go on (ask_owner or a question in the report).' : 'Stop here: show every attempt, name the best one and say what is still wrong.';
  if (accepted(t)) return `"${t.name}" already meets its list (attempt ${bestAttempt(t)?.n}). Nothing more is rendered unless the person asks.`;
  if (used >= limit.attempts) return `"${t.name}": ${used} of ${limit.attempts} attempts are used. Nothing was started or spent. ${ask}`;
  const spent = spentOn(t);
  if (spent + cost > limit.credits) return `"${t.name}": ${spent} of ${limit.credits} credits are spent and this attempt would take about ${cost}. Nothing was started or spent. ${ask}`;
  return null;
}

export interface OpenAsk { readonly names: readonly string[]; readonly kind: RenderKind; readonly must: readonly string[]; readonly change: string; readonly removes: boolean; readonly source?: string; readonly owner?: OwnerAsk }

/** Get the targets of one request ready, or say why it may not start. Changes `book` only when every one may. */
export function openTargets(book: RenderBook, a: OpenAsk): RenderTarget[] {
  if (a.names.length === 0) throw new Error('renders: true needs `targets`: one short name per picture or video the person asked for, the same name on every attempt. Nothing was started.');
  if (new Set(a.names.map(key)).size !== a.names.length || a.names.some((n) => key(n) === '')) throw new Error('`targets` must be different, non-empty names');
  if (a.change === '') throw new Error('renders: true needs `change`: how this attempt is made and, after the first one, what is done differently. Nothing was started.');
  const ready = a.names.map((name) => {
    const old = findTarget(book, name, a.kind);
    if (old === undefined) {
      if (a.must.length === 0) throw new Error(`"${name}" is new: give \`must\`, the list its result is compared with. Nothing was started.`);
      return { t: { name, kind: a.kind, must: [...a.must], removes: a.removes, ownModel: false, round: 1, attempts: [] } as RenderTarget, round: 1 };
    }
    const last = old.attempts.filter((x) => x.extra !== true).at(-1);
    const closed = accepted(old) || counted(old).length >= RENDER_LIMITS[old.kind].attempts || spentOn(old) >= RENDER_LIMITS[old.kind].credits - 1;
    // Only the person opens a new count: a message of his after the last attempt that asks for work ("ne razumem" alone does not).
    const asked = a.owner !== undefined && last !== undefined && a.owner.at > last.at && !(isConfused(a.owner.text) && !asksToMake(a.owner.text));
    if (closed && asked) return { t: old, round: old.round + 1 };
    const now = counted(old);
    const open = now.find((x) => x.status === 'made' && x.wrong === undefined);
    if (open !== undefined) throw new Error(`"${old.name}": attempt ${open.n} was not compared with the list yet. Look at it beside the original and call judge_result first. Nothing was started.`);
    const going = now.find((x) => x.status === 'running');
    if (going !== undefined) {
      const lookup = going.jobId === undefined ? 'list_canvas' : `check_job ${going.jobId}`;
      throw new Error(`"${old.name}": attempt ${going.n} has no confirmed outcome yet. Check ${lookup}; nothing new was started.`);
    }
    const refused = attemptRefusal(old, 1);
    if (refused !== null) throw new Error(refused);
    if (now.some((x) => key(x.change) === key(a.change))) throw new Error(`"${old.name}": an earlier attempt was already made this way ("${a.change}"). Change the method, not only the words. Nothing was started.`);
    return { t: old, round: old.round };
  });
  return ready.map(({ t, round }) => {
    t.round = round;
    if (a.must.length > 0 && inRound(t).length === 0) t.must = [...a.must];
    if (a.removes) t.removes = true;
    if (a.source !== undefined && t.source === undefined) t.source = a.source;
    if (a.owner !== undefined && MODEL_NAMED.test(a.owner.text)) t.ownModel = true;
    if (a.owner !== undefined && QUALITY_NAMED.test(a.owner.text)) t.ownQuality = true;
    if (findTarget(book, t.name, t.kind) === undefined) book.targets.push(t);
    return t;
  });
}

/** The comparison of one attempt. `wrong` empty = everything on the list is met. */
export function judgeAttempt(book: RenderBook, input: Readonly<Record<string, unknown>>): string {
  const t = targetOf(book, input);
  const n = typeof input['attempt'] === 'number' ? input['attempt'] : counted(t).at(-1)?.n;
  const a = t.attempts.find((x) => x.n === n);
  if (a === undefined || a.status !== 'made') throw new Error(`"${t.name}" has no finished attempt ${String(n)}`);
  const wrong = input['wrong'];
  if (!Array.isArray(wrong) || wrong.some((w) => typeof w !== 'string' || w.trim() === '')) throw new Error('`wrong` is the list of what does not meet the list; [] when everything does');
  if (wrong.length === 0 && t.removes && a.merged === undefined) {
    throw new Error(`"${t.name}": things are taken out of the person's own picture, so first carry only those places over with keep_original; then compare that copy.`);
  }
  a.wrong = (wrong as string[]).map((w) => w.trim());
  const best = bestAttempt(t);
  const left = RENDER_LIMITS[t.kind].attempts - counted(t).length;
  return a.wrong.length === 0
    ? `Attempt ${a.n} meets the list. "${t.name}" is finished.`
    : `Attempt ${a.n}: ${a.wrong.length} thing(s) wrong. Best so far: attempt ${best?.n}. ${left > 0 ? `${left} attempt(s) left: change the method and go on.` : 'No attempt is left: show every one and say what is still wrong.'}`;
}

export function targetOf(book: RenderBook, input: Readonly<Record<string, unknown>>): RenderTarget {
  const name = typeof input['target'] === 'string' ? input['target'] : '';
  const t = findTarget(book, name, input['kind'] === 'video' || input['kind'] === 'image' ? input['kind'] : undefined);
  if (t === undefined) throw new Error(`no target "${name}"; known: ${book.targets.map((x) => x.name).join(', ') || 'none'}`);
  return t;
}

/** Highest price on the app's picture list (2026-12-19): what an unpriced render is taken to cost. */
const UNPRICED = 26;
/** Measured: 6 at 1K is 9 at 2K. 4K is not measured, so it is taken high. */
const BY_SIZE: Readonly<Record<string, number>> = { '1K': 1, '2K': 1.5, '4K': 4 };

function settle(a: RenderAttempt, r: string): void {
  const file = resultFile(r);
  const credits = creditsIn(r);
  const job = jobIdOf(r);
  if (credits !== undefined) a.credits = credits;
  if (job !== undefined) a.jobId = job;
  if (file !== undefined) { a.url = file.url; a.status = 'made'; }
}

const unsettled = (b: RenderBook): RenderAttempt[] => b.targets.flatMap((t) => t.attempts).filter((a) => a.status === 'running');

/** A job's answer, whoever asked for it. */
export function noteJob(b: RenderBook, jobId: string, answer: string): void {
  const a = unsettled(b).find((x) => x.jobId === jobId);
  if (a === undefined) return;
  settle(a, answer);
  if (a.status === 'running' && /"status"\s*:\s*"(?:failed|error|cancelled)"/.test(answer)) a.status = 'failed';
}

/** A folder's canvas: a render whose answer never came back is found there by its prompt. */
export function noteCanvas(b: RenderBook, answer: string, project?: string, allowLegacy = true): void {
  let items: { prompt?: unknown; url?: unknown; created_at?: unknown; status?: unknown }[] = [];
  try {
    const j = JSON.parse(answer) as { folder?: { id?: unknown }; items?: unknown };
    if (typeof j.folder?.id === 'string') {
      if (project !== undefined && project !== j.folder.id) return;
      project = j.folder.id;
    }
    if (Array.isArray(j.items)) items = j.items as typeof items;
  } catch { return; }
  const known = new Set(b.targets.flatMap((t) => t.attempts).map((a) => a.url));
  for (const a of unsettled(b)) {
    if (a.projectId === undefined ? !allowLegacy : a.projectId !== project) continue;
    const prompt = a.prompt?.slice(0, 2000);
    if (prompt === undefined) continue;
    const it = items.find((i) => typeof i.url === 'string' && !known.has(i.url) && i.status === 'completed' && typeof i.prompt === 'string' && i.prompt.slice(0, 2000) === prompt &&
      typeof i.created_at === 'string' && Date.parse(i.created_at) >= Date.parse(a.at) - 60_000);
    if (it === undefined) continue;
    a.url = it.url as string;
    a.status = 'made';
    known.add(a.url);
  }
}

/** Before anything new is paid: was a render nobody answered for made after all? `look` calls a free tool of the app. */
export async function reconcile(books: RenderBooks, session: string, project: string | undefined, look: (bare: string, args: Record<string, unknown>) => Promise<McpResult>): Promise<void> {
  const open = unsettled(await books.read(session));
  for (const { jobId } of open) {
    if (jobId === undefined) continue;
    try {
      const r = await look('check_job', { job_id: jobId });
      await books.edit(session, (b) => noteJob(b, jobId, r.text));
    } catch (e) {
      // The app answers for a failed job with an error: that is the old render's outcome, not a failed look. Thrown on,
      // it came back as the answer to every new request for the same target (TODO -908).
      if (String(e).includes(`Job ${jobId} failed`)) {
        await books.edit(session, (b) => {
          const a = unsettled(b).find((x) => x.jobId === jobId);
          if (a !== undefined) a.status = 'failed';
        });
        continue;
      }
      // An expired job id can still have a published result on the folder's canvas.
      if (!/job_not_found/i.test(String(e))) throw e;
    }
  }
  const folders = new Set(unsettled(await books.read(session)).map((a) => a.projectId ?? project));
  for (const folder of folders) {
    if (folder === undefined) continue;
    const r = await look('list_canvas', { project_id: folder, limit: 50 });
    await books.edit(session, (b) => noteCanvas(b, r.text, folder, folder === project));
  }
}

/** What a picture call is expected to cost, from the app's own price list. */
export function imageEstimate(listModels: string, args: Readonly<Record<string, unknown>>): number {
  let each: unknown;
  try {
    each = ((JSON.parse(listModels) as { image?: { model?: string; credits_per_image?: number }[] }).image ?? []).find((m) => m.model === args['model'])?.credits_per_image;
  } catch { /* not the list: unpriced */ }
  const count = ['num_images', 'number_of_images', 'n', 'count'].map((k) => args[k]).find((v): v is number => typeof v === 'number' && v > 0) ?? 1;
  return Math.ceil((typeof each === 'number' ? each : UNPRICED) * (BY_SIZE[String(args['resolution'] ?? '1K').toUpperCase()] ?? 4) * count);
}

/** `credits: 9` or `"credits": 9` in an answer. */
const creditsIn = (text: string): number | undefined => {
  const m = /^\s*"?credits"?\s*:\s*(\d+(?:\.\d+)?)/m.exec(text)?.[1];
  return m === undefined ? undefined : Number(m);
};

export interface RoomGuard {
  readonly kind: RenderKind;
  readonly names: readonly string[];
  readonly change: string;
  /** The built-in picture model, used when Settings name none. */
  readonly imageModel?: string;
  /** The owner's default models and qualities (generation-defaults.ts). */
  readonly defaults?: GenDefaults;
  readonly projectId?: string;
  /** Read, change and write the session's book, one at a time. */
  readonly edit: <T>(work: (book: RenderBook) => T) => Promise<T>;
}

/**
 * The room's view of the app while it answers a request from Senka's door: every paid call
 * belongs to a target, is checked against its limits before it starts and written down after.
 */
export function withAttempts(view: McpRegistry, server: string, g: RoomGuard): McpRegistry {
  const pays = (t: McpTool): boolean => t.server === server && !FREE_APP_TOOLS.has(t.bareName);
  const tools = (): readonly McpTool[] => g.names.length < 2 ? view.tools : view.tools.map((t) => {
    if (!pays(t)) return t;
    const p = t.parameters as { properties?: object; required?: readonly string[] };
    return { ...t, parameters: { ...p, properties: { ...p.properties, target: { type: 'string', enum: [...g.names], description: 'Which of the requested results this call makes.' } }, required: [...(p.required ?? []), 'target'] } };
  });
  let prices: Promise<string> | undefined;
  /** One render per target and request: the session compares it before the next one. */
  const taken = new Set<string>();
  const call = async (name: string, given: Record<string, unknown>): Promise<McpResult> => {
    const tool = view.tools.find((t) => t.name === name);
    if (tool === undefined || !pays(tool)) {
      const r = await view.call(name, given);
      const id = given['job_id'];
      if (tool?.server === server && tool.bareName === 'check_job' && typeof id === 'string') {
        await g.edit((b) => noteJob(b, id, r.text));
      }
      return r;
    }
    const { target, ...args } = given;
    const wanted = g.names.length === 1 ? g.names[0] : g.names.find((n) => n === target);
    if (wanted === undefined) throw new Error(`name the \`target\` of this call: ${g.names.join(', ')}. Nothing was started.`);
    const extra = /upscale/i.test(tool.bareName);
    const kind: RenderKind = /video/.test(tool.bareName) ? 'video' : /image/.test(tool.bareName) ? 'image' : g.kind;
    // A picture made for a video (its first frame) is a picture: its own count and credits.
    const label = kind === g.kind ? wanted : `${wanted} (${kind})`;
    const own = await g.edit((b) => { const t = findTarget(b, wanted, g.kind); return { model: t?.ownModel === true, quality: t?.ownQuality === true }; });
    const free = own.model;
    // The model and quality of every render come from one resolver (generation-defaults.ts).
    const gen = tool.bareName === `generate_${kind}`;
    let note: string | undefined;
    if (!extra && (gen || (kind === 'image' && typeof args['model'] === 'string'))) {
      prices ??= view.call(`mcp__${server}__list_models`, {}).then((r) => r.text, () => '');
      const catalog = parseCatalog(await prices, sizesOf(view.tools.find((t) => t.server === server && t.bareName === 'generate_image')));
      const use = resolveRender({
        kind,
        ...(typeof args['model'] === 'string' ? { model: args['model'] } : {}),
        ...(gen && typeof args['resolution'] === 'string' ? { quality: args['resolution'] } : {}),
        // A picture made for a video (its first frame): what he named for the video is not asked of it.
        namedModel: own.model && (kind === g.kind || typeof args['model'] === 'string'),
        namedQuality: gen && own.quality && kind === g.kind,
      }, g.defaults ?? NO_DEFAULTS, builtIn(g.imageModel), catalog);
      if (gen) {
        if (use.model !== undefined) args['model'] = use.model;
        if (use.quality !== undefined) args['resolution'] = use.quality;
        // Never skipped in silence: with no list, a quality the model lacks is not caught here.
        note = use.note ?? (catalog[kind].length === 0 ? `The app's list of ${kind} models could not be read, so the quality was not checked against the model.` : undefined);
      }
    }
    if (!extra && taken.has(label)) throw new Error(`"${label}" was already rendered in this request. Report it as it is; the session compares it with its list before another attempt. Nothing was started.`);
    if (!extra) taken.add(label);
    let estimate = 0;
    if (kind === 'image') {
      prices ??= view.call(`mcp__${server}__list_models`, {}).then((r) => r.text, () => '');
      estimate = imageEstimate(await prices, args);
    }
    const n = await g.edit((b) => {
      let t = findTarget(b, label, kind);
      if (t === undefined) {
        t = { name: label, kind, must: [], removes: false, ownModel: free, ...(own.quality ? { ownQuality: true } : {}), round: 1, attempts: [] };
        b.targets.push(t);
      }
      const why = extra ? (spentOn(t) + estimate > RENDER_LIMITS[kind].credits ? `"${label}": this would pass ${RENDER_LIMITS[kind].credits} credits. Nothing was started.` : null) : attemptRefusal(t, estimate);
      if (why !== null) throw new Error(why);
      const a: RenderAttempt = {
        n: t.attempts.reduce((m, x) => Math.max(m, x.n), 0) + 1, at: new Date().toISOString(), round: t.round, status: 'running', change: g.change, estimate,
        ...(typeof args['model'] === 'string' ? { model: args['model'] } : {}),
        ...(typeof args['prompt'] === 'string' ? { prompt: args['prompt'] } : {}),
        ...(g.projectId !== undefined ? { projectId: g.projectId } : {}),
        ...(typeof args['resolution'] === 'string' ? { quality: args['resolution'] } : {}),
        ...(extra ? { extra: true } : {}),
      };
      t.attempts.push(a);
      return a.n;
    }).catch((e: unknown) => { taken.delete(label); throw e; });
    const mine = (b: RenderBook): RenderAttempt | undefined => findTarget(b, label, kind)?.attempts.find((x) => x.n === n);
    let r: McpResult;
    try {
      r = await view.call(name, args);
    } catch (e) {
      // A call nobody answered may still have rendered, so it keeps counting; a refused one does not.
      if (!/timed? ?out|timeout|abort|socket|ECONN|fetch failed|network|terminated|closed|\b50[0234]\b/i.test(String(e))) {
        taken.delete(label);
        await g.edit((b) => { const a = mine(b); if (a !== undefined) a.status = 'failed'; });
      }
      throw e;
    }
    try {
      await g.edit((b) => {
        const a = mine(b);
        if (a === undefined) return;
        settle(a, r.text);
        // No picture, no job and no charge: nothing was rendered, so nothing counts.
        if (a.status === 'running' && a.jobId === undefined) {
          a.status = a.credits === undefined ? 'failed' : 'made';
          if (a.status === 'failed') taken.delete(label);
        }
      });
      return note === undefined ? r : { ...r, text: `${r.text}\nNOTE: ${note}` };
    } catch (e) {
      // Paid and made: the result is handed over even when it could not be written down (it stays "running", so it counts).
      console.error(`render attempt ${n} of "${label}" was not written down -- ${String(e)}`);
      return { ...r, text: `${r.text}\nNOTE: Senka could not write this attempt down (${e instanceof Error ? e.message : String(e)}). Report the result; do not render it again.` };
    }
  };
  return {
    get tools() { return tools(); },
    get connected() { return view.connected; },
    get failed() { return view.failed; },
    call,
    retryFailed: (o) => view.retryFailed(o),
    visibleTo: (o) => withAttempts(view.visibleTo(o), server, g),
    close: () => view.close(),
  };
}

/** The books on disk, one file per session; every change is written before the next one is read. */
export class RenderBooks {
  private readonly dir: string;
  private readonly line = new Map<string, Promise<unknown>>();
  constructor(stateRoot: string) { this.dir = join(stateRoot, 'render-attempts'); }

  private file(session: string): string { return join(this.dir, `${session.replace(/[^\w-]/g, '_')}.json`); }

  async read(session: string): Promise<RenderBook> {
    try {
      const b = JSON.parse(await readFile(this.file(session), 'utf8')) as RenderBook;
      if (!Array.isArray(b.targets)) throw new Error('no targets');
      return b;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { targets: [] };
      // An unreadable count is never read as "nothing spent yet".
      throw new Error(`${this.file(session)} is unreadable (${e instanceof Error ? e.message : String(e)}); no render starts without its count`);
    }
  }

  edit<T>(session: string, work: (book: RenderBook) => T): Promise<T> {
    const run = (this.line.get(session) ?? Promise.resolve()).catch(() => undefined).then(async () => {
      const book = await this.read(session);
      const before = JSON.stringify(book);
      const out = work(book);
      if (JSON.stringify(book) !== before) {
        const file = this.file(session);
        await mkdir(dirname(file), { recursive: true });
        await writeFile(`${file}.tmp`, JSON.stringify(book, null, 1), 'utf8');
        await rename(`${file}.tmp`, file);
      }
      return out;
    });
    this.line.set(session, run);
    return run;
  }
}

/** The targets this turn worked on. */
export const touchedSince = (book: RenderBook, since: string): RenderTarget[] => book.targets.filter((t) => counted(t).some((a) => a.at >= since));

/** An unfinished comparison or another affordable attempt is work for the worker, not the owner. */
export function renderNext(book: RenderBook, since: string): string | undefined {
  if (book.pending !== undefined) return undefined;
  for (const t of touchedSince(book, since)) {
    const attempts = counted(t);
    const last = attempts.at(-1);
    if (last?.status !== 'made' || last.url === undefined) continue;
    if (last.wrong === undefined) return `Open attempt ${last.n} for "${t.name}" beside the original, then record the comparison with judge_result.`;
    if (attemptRefusal(t, last.credits ?? last.estimate) === null) {
      return `"${t.name}" still needs work after attempt ${last.n}. Change the method, try again within the limits and compare the result.`;
    }
  }
  return undefined;
}

const num = (n: number): string => String(Math.round(n * 10) / 10);

/** Where it stands, written by Senka from the book -- whatever the worker's own report says. */
export function attemptsText(targets: readonly RenderTarget[], sr: boolean, page?: { readonly title: string; readonly link: string }): string {
  if (targets.length === 0) return '';
  const line = (t: RenderTarget): string => {
    const used = counted(t);
    const best = bestAttempt(t);
    const limit = RENDER_LIMITS[t.kind];
    const estimate = inRound(t).some((a) => a.credits === undefined && a.estimate > 0 && a.status !== 'failed');
    const spent = `${estimate ? (sr ? 'oko ' : 'about ') : ''}${num(spentOn(t))}${Number.isFinite(limit.credits) ? (sr ? ` od ${limit.credits}` : ` of ${limit.credits}`) : ''}`;
    const state = best === undefined
      ? (sr ? 'rezultat još nije upoređen sa spiskom' : 'the result was not compared with the list yet')
      : best.wrong?.length === 0
        ? (sr ? `pokušaj ${best.n} ispunjava sve sa spiska` : `attempt ${best.n} meets the whole list`)
        : (sr ? `najbolji je pokušaj ${best.n}, a još ne valja: ${best.wrong?.join('; ')}` : `attempt ${best.n} is the best, still wrong: ${best.wrong?.join('; ')}`);
    const knownSpend = !used.some((a) => a.credits === undefined && a.estimate === 0);
    return sr
      ? `- **${t.name}:** pokušaja ${used.length} od ${limit.attempts}, ${knownSpend ? `potrošeno ${spent} kredita` : 'ukupna potrošnja nije potvrđena'}; ${state}.`
      : `- **${t.name}:** attempts ${used.length} of ${limit.attempts}, ${knownSpend ? `${spent} credits spent` : 'total credits not confirmed'}; ${state}.`;
  };
  const rows = targets.flatMap((t) => counted(t).map((a) => [t.name, a.n, a.credits ?? a.estimate, a.change, a.wrong === undefined ? (sr ? 'nije upoređeno' : 'not compared') : a.wrong.join('; ') || (sr ? 'ništa' : 'nothing')]));
  // Inside a marker the text must not close the comment.
  const marker = (kind: string, o: unknown): string => `<!-- senka:${kind} ${JSON.stringify(o).replace(/-->/g, '->')} -->`;
  const open = targets.filter((t) => !accepted(t));
  const first = open[0];
  const b = first === undefined ? undefined : bestAttempt(first);
  const buttons = first === undefined ? [] : sr
    ? [...(b !== undefined ? [{ label: 'Prihvati ovu', send: `Prihvatam pokušaj ${b.n} za „${first.name}“ kao konačan.` }] : []), { label: 'Probaj drugim načinom', send: `Probaj „${first.name}“ ponovo, drugim načinom.` }, { label: 'Stani ovde', send: `Stani ovde sa „${first.name}“, ne pravi nove pokušaje.` }]
    : [...(b !== undefined ? [{ label: 'Accept this one', send: `I accept attempt ${b.n} of "${first.name}" as final.` }] : []), { label: 'Try another way', send: `Try "${first.name}" again, another way.` }, { label: 'Stop here', send: `Stop here with "${first.name}", make no new attempts.` }];
  return [
    sr ? '**Dokle smo stigli sa slikama i videom:**' : '**Where the pictures and videos stand:**',
    ...targets.map(line),
    ...(page === undefined ? [] : ['', sr ? `Svi pokušaji pored originala: [${page.title}](${page.link})` : `Every attempt beside the original: [${page.title}](${page.link})`]),
    '',
    marker('table', { title: sr ? 'Pokušaji' : 'Attempts', columns: sr ? ['Šta', 'Pokušaj', 'Krediti', 'Kako', 'Ne valja'] : ['What', 'Attempt', 'Credits', 'How', 'Wrong'], rows }),
    ...buttons.map((x) => marker('action', x)),
  ].join('\n');
}

/** The same, as publish_page's gallery items: each attempt beside the original, the best one marked. */
export function attemptsGallery(targets: readonly RenderTarget[], sr: boolean): { title: string; now: string[]; before: string[]; changed: string[]; open: string[] }[] {
  return targets.flatMap((t) => {
    const best = bestAttempt(t);
    return counted(t).filter((a) => a.url !== undefined || a.merged !== undefined).map((a) => ({
      title: `${t.name} — ${sr ? 'pokušaj' : 'attempt'} ${a.n}, ${num(a.credits ?? a.estimate)} ${sr ? 'kredita' : 'credits'}${a === best ? (sr ? ' · NAJBOLJI' : ' · BEST') : ''}`,
      now: [a.merged ?? a.url ?? ''],
      before: t.source === undefined ? [] : [t.source],
      changed: [a.change],
      open: a.wrong ?? [],
    }));
  });
}
