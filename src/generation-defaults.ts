/**
 * What a picture or a video is made with when the person names nothing (owner, 2026-12-22:
 * "u settingu ... default modele i kvalitet ... ako ne kažem drugačije"). ONE resolver for
 * every paid render: what the person said in his request > Settings > the built-in fallback.
 * A model named alone takes that model's own default quality.
 *
 * The models and their qualities are the app's own list (`list_models`, and the size enum of
 * its picture tool) -- never a list kept here. One choice for every project
 * (state/generation-defaults.json); a missing or older file reads as "nothing chosen".
 */

import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { isOwner, type Person } from './auth.ts';

export type GenKind = 'image' | 'video';
export const GEN_KINDS: readonly GenKind[] = ['image', 'video'];

export interface KindDefaults {
  /** The model used when none is named, or '' for the built-in one. */
  readonly model: string;
  /** Per model id: the quality used when none is named. */
  readonly quality: Readonly<Record<string, string>>;
}
export type GenDefaults = Readonly<Record<GenKind, KindDefaults>>;
export const NO_DEFAULTS: GenDefaults = { image: { model: '', quality: {} }, video: { model: '', quality: {} } };

/** What applies with nothing chosen in Settings; '' = the app's own choice. */
export type BuiltIn = Readonly<Record<GenKind, { readonly model: string; readonly quality: string }>>;
/** Pictures at 1K (owner's rule, 2026-12-21: a 4K attempt cost 21 credits); a video keeps the app's choice. */
export const builtIn = (imageModel = ''): BuiltIn => ({ image: { model: imageModel, quality: '1K' }, video: { model: '', quality: '' } });

export interface CatalogModel { readonly id: string; readonly qualities: readonly string[] }
export type Catalog = Readonly<Record<GenKind, readonly CatalogModel[]>>;

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x !== '') : []);

/** The size enum of a tool's `resolution` argument, as the app declares it. */
export function sizesOf(tool: { readonly parameters: unknown } | undefined): string[] {
  const p = (tool?.parameters as { properties?: Record<string, { enum?: unknown }> } | undefined)?.properties;
  return strings(p?.['resolution']?.enum);
}

/**
 * The app's `list_models` answer as a catalogue. It names no size per picture model, so every
 * picture model gets the picture tool's own sizes. Text that is not the list gives an empty
 * catalogue: nothing is checked against it, and Settings refuses to save.
 */
export function parseCatalog(listModels: string, imageSizes: readonly string[]): Catalog {
  let o: { image?: unknown; video?: unknown } = {};
  try {
    o = (JSON.parse(listModels) as typeof o | null) ?? {};
  } catch { /* not the list */ }
  const rows = (v: unknown): Record<string, unknown>[] =>
    (Array.isArray(v) ? v : []).filter((m): m is Record<string, unknown> => typeof m === 'object' && m !== null && typeof (m as { model?: unknown }).model === 'string');
  return {
    image: rows(o.image).map((m) => ({ id: m['model'] as string, qualities: [...imageSizes] })),
    // A video model the app does not render over MCP cannot be a default here.
    video: rows(o.video).filter((m) => m['mcp_enabled'] !== false).map((m) => ({ id: m['model'] as string, qualities: strings(m['qualities']) })),
  };
}

/** Anything unreadable falls back to "nothing chosen", field by field. */
export function parseGenDefaults(raw: unknown): GenDefaults {
  const o = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
  const kind = (v: unknown): KindDefaults => {
    const k = typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : {};
    const q = typeof k['quality'] === 'object' && k['quality'] !== null ? (k['quality'] as Record<string, unknown>) : {};
    return {
      model: typeof k['model'] === 'string' ? k['model'].trim() : '',
      quality: Object.fromEntries(Object.entries(q).filter((e): e is [string, string] => typeof e[1] === 'string' && e[1].trim() !== '').map(([id, v2]) => [id, v2.trim()])),
    };
  };
  return { image: kind(o['image']), video: kind(o['video']) };
}

const FILE = 'generation-defaults.json';

// shortcut: read from disk on every call -- a tiny file, read once per render request.
export function readGenDefaults(stateRoot: string): GenDefaults {
  try {
    return parseGenDefaults(JSON.parse(readFileSync(join(stateRoot, FILE), 'utf8')));
  } catch (e) {
    // A missing file is "nothing chosen"; a broken one is said, since renders then run on the built-in defaults.
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') console.error(`${join(stateRoot, FILE)} is unreadable, the built-in default models are used -- ${String(e)}`);
    return NO_DEFAULTS;
  }
}

export function writeGenDefaults(stateRoot: string, s: GenDefaults): void {
  mkdirSync(stateRoot, { recursive: true });
  const tmp = join(stateRoot, `${FILE}.${process.pid}.tmp`);
  writeFileSync(tmp, JSON.stringify(s), 'utf8');
  renameSync(tmp, join(stateRoot, FILE));
}

const spelled = (offered: readonly string[], q: string): string | undefined => offered.find((x) => x.toLowerCase() === q.toLowerCase());

/** Why these defaults cannot be saved against this catalogue, or null. */
export function defaultsRefusal(s: GenDefaults, catalog: Catalog): string | null {
  for (const kind of GEN_KINDS) {
    const known = catalog[kind];
    if (known.length === 0) return `the app's list of ${kind} models could not be read, so nothing was saved`;
    const ids = [...(s[kind].model === '' ? [] : [s[kind].model]), ...Object.keys(s[kind].quality)];
    for (const id of ids) {
      const m = known.find((x) => x.id === id);
      if (m === undefined) return `${id} is not a ${kind} model the app offers`;
      const q = s[kind].quality[id];
      if (q !== undefined && m.qualities.length > 0 && spelled(m.qualities, q) === undefined) return `${id} has no ${q}; it offers ${m.qualities.join(', ')}`;
    }
  }
  return null;
}

export interface RenderAsk {
  readonly kind: GenKind;
  /** What the call itself carries. */
  readonly model?: string;
  readonly quality?: string;
  /** Whether the PERSON named a model / a quality in his request. */
  readonly namedModel: boolean;
  readonly namedQuality: boolean;
}
export interface Resolved { readonly model?: string; readonly quality?: string; readonly note?: string }

/**
 * The model and quality one render runs with. Throws, with nothing started, when the call
 * carries a model or quality the person did not ask for, or a quality he asked for that the
 * model does not offer. `undefined` = left to the app.
 */
export function resolveRender(ask: RenderAsk, set: GenDefaults, builtin: BuiltIn, catalog: Catalog): Resolved {
  const noun = ask.kind === 'image' ? 'pictures' : 'videos';
  const house = set[ask.kind].model || builtin[ask.kind].model;
  if (ask.model !== undefined && !ask.namedModel && house !== '' && ask.model !== house) {
    throw new Error(`The person's ${noun} are made with ${house}, not ${ask.model}, unless he names another model. Use that model${ask.kind === 'image' ? ' (generate_image, the picture as a reference)' : ''}. Nothing was started.`);
  }
  // What he asked for is never swapped for a default in silence.
  if (ask.namedModel && ask.model === undefined) throw new Error('The person named a model in his request: pass it as `model`. Nothing was started.');
  if (ask.namedQuality && ask.quality === undefined) throw new Error('The person named a quality in his request: pass it as `resolution`. Nothing was started.');
  const model = ask.model ?? (house === '' ? undefined : house);
  const offered = model === undefined ? [] : (catalog[ask.kind].find((m) => m.id === model)?.qualities ?? []);
  const lacks = (q: string): boolean => offered.length > 0 && spelled(offered, q) === undefined;
  let preset = (model === undefined ? undefined : set[ask.kind].quality[model]) ?? builtin[ask.kind].quality;
  let note: string | undefined;
  if (preset !== '' && lacks(preset)) {
    // shortcut: the app lists a model's qualities from the lowest up, so the first is the cheapest.
    note = `${model} has no ${preset} (the default); ${offered[0]} was used instead.`;
    preset = offered[0]!;
  }
  const out = (quality: string | undefined): Resolved => ({
    ...(model !== undefined ? { model } : {}),
    ...(quality !== undefined && quality !== '' ? { quality: spelled(offered, quality) ?? quality } : {}),
    ...(note !== undefined ? { note } : {}),
  });
  if (ask.quality === undefined) return out(preset);
  if (lacks(ask.quality)) throw new Error(`${model} has no ${ask.quality}; it offers ${offered.join(', ')}. Nothing was started.`);
  if (!ask.namedQuality && preset !== '' && ask.quality.toLowerCase() !== preset.toLowerCase()) {
    throw new Error(`The person's ${noun} with ${model ?? 'this model'} are made at ${preset}, not ${ask.quality}, unless he names another quality. Nothing was started.`);
  }
  note = undefined;
  return out(ask.quality);
}

export interface GenDefaultsRouteDeps {
  readonly stateRoot: string;
  readonly people: readonly Person[];
  readonly builtin: BuiltIn;
  /** The app's catalogue now; empty lists when the app cannot be reached. */
  readonly catalog: () => Promise<Catalog>;
  readonly body: (req: IncomingMessage) => Promise<Record<string, unknown>>;
  readonly json: (res: ServerResponse, status: number, value: unknown) => undefined;
}

/** `/api/generation-defaults`: GET for anyone signed in, POST for the owner only. */
export async function genDefaultsRoute(path: string, req: IncomingMessage, res: ServerResponse, actor: string, d: GenDefaultsRouteDeps): Promise<boolean> {
  if (path !== '/api/generation-defaults') return false;
  if (req.method !== 'GET' && req.method !== 'POST') return false;
  const catalog = await d.catalog();
  if (req.method === 'POST') {
    if (!isOwner(actor, d.people)) {
      d.json(res, 403, { ok: false, error: 'only the owner may change the default models' });
      return true;
    }
    const next = parseGenDefaults(await d.body(req));
    const why = defaultsRefusal(next, catalog);
    if (why !== null) {
      d.json(res, 400, { ok: false, error: why });
      return true;
    }
    writeGenDefaults(d.stateRoot, next);
  }
  d.json(res, 200, { ok: true, settings: readGenDefaults(d.stateRoot), builtin: d.builtin, catalog });
  return true;
}
