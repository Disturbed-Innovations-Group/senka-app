/**
 * The provider registry: which workers exist, and who decides.
 *
 * `KNOWN_PROVIDERS` in providers.ts is the set measured on this machine and
 * compiled in. It stays the default, because a machine with no config file must
 * still have working providers -- and because those entries carry hard-won
 * detail in their comments (why Anthropic's key is spelled ANTROPHIC, why
 * gemini-3-pro answers 404) that a config file would lose.
 *
 * This module adds an OVERLAY on top: `state/providers.json`, written by the
 * operator through the UI. An entry sharing an id with a default overrides it
 * field by field; a new id adds a worker; `enabled: false` retires one without
 * deleting the record of why it was there. So a new model, a changed base URL or
 * a different key name is a settings change, not a code change -- which is the
 * whole point of a system that claims its models are interchangeable.
 *
 * VALIDATION IS THE LOAD-BEARING PART. This file is edited by a human through a
 * form, so it will contain typos, and it is read at boot, so a bad entry must
 * never take the daemon down. Every entry is checked field by field; a rejected
 * one is REPORTED with the reason and skipped, and the rest still load. Silently
 * dropping a malformed entry would look exactly like the UI not having saved it.
 */

import { readFile, mkdir, rename, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';

import { KNOWN_PROVIDERS, TIER_ORDER, isSmallModel, type MediaCapability, type ModelTier, type ProviderConfig } from './providers.ts';

/**
 * The HTTP wire formats an operator may name in Settings. `cli` exists (the
 * built-in Claude and GPT subscription workers, cli-provider.ts) but is not
 * offered here: an overlay naming a CLI would be a command line typed into a
 * web form.
 */
const WIRES: readonly string[] = ['anthropic', 'openai-compat', 'gemini'];

/**
 * One operator-supplied entry. Every field optional except `id`, so an overlay
 * can change ONE thing about a default without restating the rest -- restating
 * is how a config file drifts from the code it overrides.
 */
export interface ProviderOverlay {
  readonly id: string;
  readonly label?: string;
  readonly wire?: string;
  readonly baseUrl?: string;
  readonly model?: string;
  readonly keyEnv?: readonly string[];
  readonly maxTokens?: number;
  readonly tokenField?: string;
  readonly capabilities?: readonly string[];
  /**
   * Which model runs at each rung, overriding the built-in ladder rung by rung.
   *
   * Partial on purpose: choosing a new "strongest" must not restate the other
   * two, or the built-ins they would have inherited stop updating with the code.
   * A rung absent here keeps the built-in model.
   */
  readonly tiers?: Partial<Record<ModelTier, string>>;
  /** false retires a provider without deleting the entry that explains it. */
  readonly enabled?: boolean;
  /**
   * What the model sees, once the operator has measured it. Without this an
   * added (or re-pointed) provider gets descriptions, never pixels -- the
   * honest default for a model nobody tested, and this is the way out of it.
   */
  readonly media?: MediaCapability;
}

/** Why one entry was refused. Surfaced, never swallowed. */
export interface RegistryProblem {
  /** The id if it was readable, else a positional label. */
  readonly where: string;
  readonly why: string;
}

export interface RegistryResult {
  readonly providers: readonly ProviderConfig[];
  readonly problems: readonly RegistryProblem[];
  /**
   * Ids the operator's overlay touched, for the UI to mark.
   *
   * Includes providers they ADDED, not only built-ins they changed. Measured
   * 2026-09-21 by a failing test: a wholly new provider came back unmarked, so
   * the panel would show an operator's own entry as though it were built in --
   * and "which of these did I add" is the first question anyone editing this
   * list asks.
   */
  readonly overridden: readonly string[];
  /**
   * Providers switched off by the overlay, described well enough to draw.
   *
   * They are not in `providers` -- nothing may route to them -- but the panel
   * must still show them, or one press of Off leaves no way back to On. Before
   * this existed the panel lost a retired provider on the next load (measured
   * 2026-09-24).
   */
  readonly retired: readonly { id: string; label: string; model: string; keyEnv: readonly string[] }[];
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function stringList(v: unknown): readonly string[] | null {
  if (!Array.isArray(v)) return null;
  const out: string[] = [];
  for (const item of v) {
    if (typeof item !== 'string' || item.trim() === '') return null;
    out.push(item.trim());
  }
  return out;
}

/**
 * Check one raw entry. Returns the overlay, or the reason it cannot be used.
 *
 * Deliberately strict about `wire`: an unknown value means `createProvider`
 * would fall through to its default branch and treat the entry as
 * OpenAI-compatible, producing confusing 404s from an endpoint that speaks a
 * different dialect. Better to refuse the entry and say which values exist.
 */
export function validateOverlay(raw: unknown, index: number): ProviderOverlay | RegistryProblem {
  const where = isRecord(raw) && typeof raw['id'] === 'string' ? raw['id'] : `entry ${String(index + 1)}`;

  if (!isRecord(raw)) return { where, why: 'not an object' };

  const id = raw['id'];
  if (typeof id !== 'string' || id.trim() === '') return { where, why: 'id is required and must be a non-empty string' };
  if (!/^[a-z0-9][a-z0-9-]*$/.test(id.trim())) {
    // The id appears in routing preferences, status payloads and URLs. Keeping it
    // to a known alphabet means it never needs escaping in any of them.
    return { where, why: `id "${id}" must be lowercase letters, digits and dashes` };
  }

  const out: Record<string, unknown> = { id: id.trim() };

  if (raw['wire'] !== undefined) {
    if (typeof raw['wire'] !== 'string' || !WIRES.includes(raw['wire'])) {
      return {
        where,
        why:
          `wire "${String(raw['wire'])}" is not one this build speaks. ` +
          `Use one of: ${WIRES.join(', ')}. ` +
          'A vendor CLI is not a wire -- it runs its own tools and would bypass the policy gate.',
      };
    }
    out['wire'] = raw['wire'];
  }

  if (raw['baseUrl'] !== undefined) {
    if (typeof raw['baseUrl'] !== 'string') return { where, why: 'baseUrl must be a string' };
    let parsed: URL;
    try {
      parsed = new URL(raw['baseUrl']);
    } catch {
      return { where, why: `baseUrl "${raw['baseUrl']}" is not a URL` };
    }
    // http:// would send a key in clear text over the wire. Refused rather than
    // warned about: there is no case here where that is what someone meant.
    if (parsed.protocol !== 'https:') {
      return { where, why: `baseUrl must be https (got ${parsed.protocol}) -- a key must not travel in clear text` };
    }
    out['baseUrl'] = raw['baseUrl'];
  }

  for (const field of ['label', 'model'] as const) {
    if (raw[field] !== undefined) {
      if (typeof raw[field] !== 'string' || (raw[field] as string).trim() === '') {
        return { where, why: `${field} must be a non-empty string` };
      }
      out[field] = (raw[field] as string).trim();
    }
  }

  if (raw['keyEnv'] !== undefined) {
    const names = stringList(raw['keyEnv']);
    if (names === null) return { where, why: 'keyEnv must be a list of non-empty strings' };
    if (names.length === 0) return { where, why: 'keyEnv cannot be empty -- a provider with no key name can never be ready' };
    out['keyEnv'] = names;
  }

  if (raw['capabilities'] !== undefined) {
    const caps = stringList(raw['capabilities']);
    if (caps === null) return { where, why: 'capabilities must be a list of non-empty strings' };
    out['capabilities'] = caps;
  }

  if (raw['maxTokens'] !== undefined) {
    const n = raw['maxTokens'];
    if (typeof n !== 'number' || !Number.isInteger(n) || n <= 0) {
      return { where, why: 'maxTokens must be a positive whole number' };
    }
    out['maxTokens'] = n;
  }

  if (raw['tokenField'] !== undefined) {
    if (raw['tokenField'] !== 'max_tokens' && raw['tokenField'] !== 'max_completion_tokens') {
      return { where, why: 'tokenField must be max_tokens or max_completion_tokens' };
    }
    out['tokenField'] = raw['tokenField'];
  }

  if (raw['enabled'] !== undefined) {
    if (typeof raw['enabled'] !== 'boolean') return { where, why: 'enabled must be true or false' };
    out['enabled'] = raw['enabled'];
  }

  if (raw['media'] !== undefined) {
    const m = raw['media'];
    if (!isRecord(m) || !['native', 'describe'].includes(String(m['image'])) || !['native', 'frames', 'describe'].includes(String(m['video']))) {
      return { where, why: 'media must be { "image": "native" | "describe", "video": "native" | "frames" | "describe" }' };
    }
    out['media'] = { image: m['image'], video: m['video'] };
  }

  if (raw['tiers'] !== undefined) {
    const t = raw['tiers'];
    if (!isRecord(t)) return { where, why: 'tiers must be an object of rung -> model id' };
    const tiers: Partial<Record<ModelTier, string>> = {};
    for (const [rung, model] of Object.entries(t)) {
      if (!(TIER_ORDER as readonly string[]).includes(rung)) {
        return { where, why: `tiers: "${rung}" is not a rung -- use ${TIER_ORDER.join(', ')}` };
      }
      if (typeof model !== 'string' || model.trim() === '') {
        return { where, why: `tiers.${rung} must be a non-empty model id` };
      }
      // Refused, not merely skipped: `modelFor` would pass over a small model
      // silently, so the rung would run something other than what was chosen
      // while the panel showed the choice as saved.
      if (isSmallModel(model)) {
        return { where, why: `tiers.${rung}: "${model.trim()}" is a small model, and no small model does work here` };
      }
      tiers[rung as ModelTier] = model.trim();
    }
    if (Object.keys(tiers).length > 0) out['tiers'] = tiers;
  }

  // `unknown` first: `out` is built key by key above, so TypeScript cannot see
  // that `id` is present, and a direct cast is rejected for that reason.
  return out as unknown as ProviderOverlay;
}

/**
 * Build a ProviderConfig without ever assigning `undefined` to an optional field.
 *
 * `exactOptionalPropertyTypes` is on, which makes `{tokenField: undefined}`
 * different from `{}` -- and the former is not a valid ProviderConfig. Spreading
 * a possibly-undefined value would produce exactly that, so the field is added
 * only when it has a value.
 */
function withTokenField(
  base: Omit<ProviderConfig, 'tokenField'>,
  tokenField: ProviderConfig['tokenField'] | undefined,
): ProviderConfig {
  return tokenField === undefined ? base : { ...base, tokenField };
}

/**
 * Merge the compiled defaults with an operator overlay.
 *
 * A NEW id must supply everything, because there is no default to fall back on.
 * An existing id may supply one field. That asymmetry is checked here rather
 * than in `validateOverlay`, which sees one entry and cannot know whether a
 * default exists for it.
 */
export function mergeRegistry(
  defaults: readonly ProviderConfig[],
  overlays: readonly ProviderOverlay[],
): RegistryResult {
  const byId = new Map<string, ProviderConfig>(defaults.map((d) => [d.id, d]));
  const problems: RegistryProblem[] = [];
  const overridden: string[] = [];
  const retired = new Set<string>();
  const retiredInfo: { id: string; label: string; model: string; keyEnv: readonly string[] }[] = [];

  for (const o of overlays) {
    const base = byId.get(o.id);

    if (o.enabled === false) {
      // Retiring something that was never there is not an error -- the operator
      // wanted it gone, and it is gone.
      retired.add(o.id);
      if (base !== undefined) overridden.push(o.id);
      retiredInfo.push({
        id: o.id,
        label: o.label ?? base?.label ?? o.id,
        model: o.model ?? base?.model ?? '',
        keyEnv: o.keyEnv ?? base?.keyEnv ?? [],
      });
      continue;
    }

    if (base === undefined) {
      const missing = (['wire', 'baseUrl', 'model', 'keyEnv'] as const).filter((f) => o[f] === undefined);
      if (missing.length > 0) {
        problems.push({
          where: o.id,
          why: `new provider needs ${missing.join(', ')} -- there is no built-in "${o.id}" to inherit from`,
        });
        continue;
      }
      // An added provider is the operator's too, so it is marked like a changed
      // one. Without this the panel shows their own entry as built in.
      overridden.push(o.id);
      byId.set(
        o.id,
        withTokenField(
          {
            id: o.id,
            label: o.label ?? o.id,
            wire: o.wire as ProviderConfig['wire'],
            baseUrl: o.baseUrl as string,
            model: o.model as string,
            keyEnv: o.keyEnv as readonly string[],
            maxTokens: o.maxTokens ?? 8000,
            // Defaulting to the full set would hand an unproven endpoint the work
            // reserved for providers measured to handle it. Empty means routing
            // only sends it jobs that require nothing in particular.
            capabilities: o.capabilities ?? [],
            // Nobody measured what this one sees. Sent an image, a text-only
            // model answers 200 and ignores it (DeepSeek, 2026-10-02), so an
            // unproven endpoint gets a description instead of pixels it may drop.
            media: o.media ?? { image: 'describe', video: 'describe' },
            ...(o.tiers === undefined ? {} : { tiers: o.tiers }),
          },
          o.tokenField as ProviderConfig['tokenField'] | undefined,
        ),
      );
      continue;
    }

    overridden.push(o.id);
    const { tokenField: baseTokenField, ...rest0 } = base;
    // A built-in's media capability was measured on ITS endpoint. Pointed at
    // another wire or URL it is a different model, and inherits nothing.
    const baseRest = o.wire !== undefined || o.baseUrl !== undefined
      ? { ...rest0, media: { image: 'describe', video: 'describe' } as const }
      : rest0;
    byId.set(
      o.id,
      withTokenField(
        {
          ...baseRest,
          ...(o.label === undefined ? {} : { label: o.label }),
          ...(o.wire === undefined ? {} : { wire: o.wire as ProviderConfig['wire'] }),
          ...(o.baseUrl === undefined ? {} : { baseUrl: o.baseUrl }),
          ...(o.model === undefined ? {} : { model: o.model }),
          ...(o.keyEnv === undefined ? {} : { keyEnv: o.keyEnv }),
          ...(o.maxTokens === undefined ? {} : { maxTokens: o.maxTokens }),
          ...(o.capabilities === undefined ? {} : { capabilities: o.capabilities }),
          ...(o.media === undefined ? {} : { media: o.media }),
          // Rung by rung over the built-in ladder, never a replacement of it:
          // an operator who picked a new "strongest" keeps the built-in
          // everyday and heavy, including when the code later updates them.
          ...(o.tiers === undefined ? {} : { tiers: { ...(baseRest.tiers ?? {}), ...o.tiers } }),
        },
        // The overlay's value if it gave one, otherwise whatever the built-in had.
        // Omitting a field must not silently clear it: GPT's endpoint REJECTS
        // `max_tokens`, so losing `max_completion_tokens` here would break the
        // provider while the entry looks like a harmless label change.
        (o.tokenField as ProviderConfig['tokenField'] | undefined) ?? baseTokenField,
      ),
    );
  }

  for (const id of retired) byId.delete(id);

  return { providers: [...byId.values()], problems, overridden, retired: retiredInfo };
}

/**
 * The operator's provider file. Names and URLs only -- never a key VALUE.
 *
 * Kept separate from `keys.enc.json` for that reason: this file is ordinary
 * configuration worth reading in a diff, and mixing a secret into it would drag
 * the whole thing behind the encryption and out of view.
 */
export class Registry {
  private readonly file: string;
  private overlays: readonly ProviderOverlay[] = [];
  private problems: readonly RegistryProblem[] = [];
  private loaded = false;

  constructor(stateRoot: string) {
    this.file = join(stateRoot, 'providers.json');
  }

  /**
   * Read and validate. A missing file means "no overlay", which is the state on
   * a fresh machine and not a problem to report.
   *
   * Re-reads every time it is called, so a save followed by a rebuild sees the
   * new content rather than a cached copy.
   */
  async load(): Promise<void> {
    this.loaded = true;
    let raw: string;
    try {
      raw = await readFile(this.file, 'utf8');
    } catch (e) {
      const code = (e as { code?: string }).code;
      this.overlays = [];
      this.problems =
        code === 'ENOENT' ? [] : [{ where: this.file, why: `cannot read: ${String(code ?? 'unknown error')}` }];
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (e) {
      // Reported, and the defaults still load. A hand-edited file with a
      // trailing comma must not cost the operator every provider.
      this.overlays = [];
      this.problems = [{ where: this.file, why: `not valid JSON: ${e instanceof Error ? e.message : String(e)}` }];
      return;
    }

    if (!Array.isArray(parsed)) {
      this.overlays = [];
      this.problems = [{ where: this.file, why: 'expected a list of provider entries' }];
      return;
    }

    const good: ProviderOverlay[] = [];
    const bad: RegistryProblem[] = [];
    for (const [i, entry] of parsed.entries()) {
      const checked = validateOverlay(entry, i);
      if ('why' in checked) bad.push(checked);
      else good.push(checked);
    }
    this.overlays = good;
    this.problems = bad;
  }

  /** The effective registry: compiled defaults with the overlay applied. */
  effective(): RegistryResult {
    const merged = mergeRegistry(KNOWN_PROVIDERS, this.overlays);
    return { ...merged, problems: [...this.problems, ...merged.problems] };
  }

  /** The operator's entries, for the UI to edit. */
  entries(): readonly ProviderOverlay[] {
    return this.overlays;
  }

  /**
   * Replace the whole overlay.
   *
   * Whole-file rather than per-entry: the file is small, the UI edits a list, and
   * a partial write leaves an ordering question nobody wants to answer. Written
   * to a temp file and renamed so a crash mid-write cannot leave invalid JSON
   * that would cost every overlay entry on the next boot.
   *
   * Validation runs BEFORE the write, and the whole save is refused if any entry
   * is bad -- writing a file this daemon would then reject on boot is a silent
   * failure dressed as a successful save.
   */
  async replace(entries: readonly unknown[]): Promise<readonly RegistryProblem[]> {
    return this.serial(() => this.write(entries));
  }

  /**
   * Run overlay changes one at a time.
   *
   * Every change reads a list, then awaits a write. Two in flight both started
   * from the same list and the second rename won -- so changing Everyday and
   * then Heavy quickly lost the first, which had already answered ok.
   */
  private chain: Promise<unknown> = Promise.resolve();
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => undefined);
    return run;
  }

  /**
   * Change ONE entry, against the file as it is on disk right now.
   *
   * Re-read first, inside the lock: the in-memory copy may be older than a hand
   * edit. And REFUSED while the file has problems -- a file that failed to load
   * (a trailing comma, a lock held by an antivirus) reads as an empty overlay,
   * and writing "empty plus one change" back over it would erase every entry
   * the operator had while answering ok. Measured in review, 2026-10-01.
   */
  private editOne(
    id: string,
    change: (prev: Record<string, unknown>) => Record<string, unknown>,
  ): Promise<readonly RegistryProblem[]> {
    return this.serial(async () => {
      await this.load();
      if (this.problems.length > 0) {
        return [
          {
            where: this.file,
            why: `providers.json has problems (${this.problems.map((p) => `${p.where}: ${p.why}`).join('; ')}) -- fix the file before changing models here, or the change would overwrite it`,
          },
        ];
      }
      const prev = this.overlays.find((o) => o.id === id);
      const next = change({ ...(prev ?? { id }) });
      const others = this.overlays.filter((o) => o.id !== id);
      // An entry left holding nothing but its id says nothing; it is dropped.
      return this.write(Object.keys(next).length > 1 ? [...others, next] : others);
    });
  }

  private async write(entries: readonly unknown[]): Promise<readonly RegistryProblem[]> {
    const good: ProviderOverlay[] = [];
    const bad: RegistryProblem[] = [];
    for (const [i, e] of entries.entries()) {
      const checked = validateOverlay(e, i);
      if ('why' in checked) bad.push(checked);
      else good.push(checked);
    }

    const seen = new Set<string>();
    for (const o of good) {
      if (seen.has(o.id)) bad.push({ where: o.id, why: 'listed twice -- one entry per provider id' });
      seen.add(o.id);
    }

    // A merge check too: a new id missing required fields must be caught at save
    // time, while the operator is looking at the form, not at the next boot.
    for (const p of mergeRegistry(KNOWN_PROVIDERS, good).problems) bad.push(p);

    if (bad.length > 0) return bad;

    await mkdir(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${randomBytes(6).toString('hex')}.tmp`;
    await writeFile(tmp, `${JSON.stringify(good, null, 2)}\n`, 'utf8');
    await rename(tmp, this.file);
    this.overlays = good;
    this.problems = [];
    this.loaded = true;
    return [];
  }

  /**
   * Change the model at some rungs of one provider, leaving everything else.
   *
   * Merged HERE, against the overlay on disk (see `editOne`), rather than sent
   * whole by the panel: a page holding a list read minutes ago would otherwise
   * write that stale list back and undo whatever changed in between.
   *
   * An empty string means "back to the built-in model" and DELETES the rung
   * from the overlay instead of storing "" -- so on disk, present always means
   * overridden. A provider whose overlay ends up holding nothing but its id is
   * dropped from the file rather than kept as an empty entry.
   */
  async setTiers(id: string, patch: Readonly<Record<string, string>>): Promise<readonly RegistryProblem[]> {
    // Checked here too: an unknown rung with an empty choice would otherwise
    // pass (nothing to validate after the delete) and answer ok for nothing.
    for (const rung of Object.keys(patch)) {
      if (!(TIER_ORDER as readonly string[]).includes(rung)) {
        return [{ where: id, why: `tiers: "${rung}" is not a rung -- use ${TIER_ORDER.join(', ')}` }];
      }
    }
    return this.editOne(id, (next) => {
      const tiers: Record<string, string> = { ...((next['tiers'] as Record<string, string> | undefined) ?? {}) };
      for (const [rung, model] of Object.entries(patch)) {
        if (model.trim() === '') delete tiers[rung];
        else tiers[rung] = model;
      }
      delete next['tiers'];
      if (Object.keys(tiers).length > 0) next['tiers'] = tiers;
      return next;
    });
  }

  /**
   * Switch one provider off or back on, leaving the rest of its entry.
   *
   * Same server-side merge as `setTiers`. On is the built-in state, so turning
   * a provider back on REMOVES `enabled` rather than storing `true`.
   */
  async setEnabled(id: string, enabled: boolean): Promise<readonly RegistryProblem[]> {
    return this.editOne(id, (next) => {
      if (enabled) delete next['enabled'];
      else next['enabled'] = false;
      return next;
    });
  }

  /** Whether load() has run. The daemon asserts this before serving status. */
  ready(): boolean {
    return this.loaded;
  }
}
