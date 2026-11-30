/**
 * The owner's supervisor choice: which vendor and model supervises, and
 * whether every finished task is reviewed (level A) or only hard work.
 *
 * Owner's call, 2026-10-27: level A by default -- every finished turn that
 * changed files is reviewed before it lands; the direction BEFORE work stays
 * for hard and frontier only. One choice for every project (state/supervisor.json).
 * Picking the worker's own vendor is allowed and only warned about.
 */

import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { isOwner, type Person } from './auth.ts';
import { isSmallModel, type ProviderConfig } from './providers.ts';

/** Vendors the owner may pin as supervisor (owner's list, 2026-10-27). */
export const SUPERVISOR_CHOICES: readonly string[] = ['claude', 'kimi'];

export interface SupervisorSettings {
  /** Level A: review every finished task, not only hard and frontier. */
  readonly everyTask: boolean;
  /** Pinned vendor, or '' for Senka's own order. */
  readonly provider: string;
  /** Pinned model of that vendor, or '' for its strongest. */
  readonly model: string;
}

export const DEFAULT_SUPERVISOR: SupervisorSettings = { everyTask: true, provider: '', model: '' };

const FILE = 'supervisor.json';

/** Anything unreadable or unknown falls back to the default, field by field. */
export function parseSupervisor(raw: unknown): SupervisorSettings {
  const o = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
  const provider = typeof o['provider'] === 'string' && SUPERVISOR_CHOICES.includes(o['provider']) ? o['provider'] : '';
  return {
    everyTask: typeof o['everyTask'] === 'boolean' ? o['everyTask'] : DEFAULT_SUPERVISOR.everyTask,
    provider,
    model: provider !== '' && typeof o['model'] === 'string' ? o['model'].trim() : '',
  };
}

// shortcut: read from disk on every call -- a tiny file, read a few times per turn.
// `fallback` is what a missing or unreadable file means (a test daemon passes level A off).
export function readSupervisor(stateRoot: string, fallback: SupervisorSettings = DEFAULT_SUPERVISOR): SupervisorSettings {
  try {
    return parseSupervisor(JSON.parse(readFileSync(join(stateRoot, FILE), 'utf8')));
  } catch {
    return fallback;
  }
}

export function writeSupervisor(stateRoot: string, s: SupervisorSettings): void {
  mkdirSync(stateRoot, { recursive: true });
  const tmp = join(stateRoot, `${FILE}.${process.pid}.tmp`);
  writeFileSync(tmp, JSON.stringify(s), 'utf8');
  renameSync(tmp, join(stateRoot, FILE));
}

/** The models a vendor offers as supervisor: its configured rungs, no small models. */
export function supervisorModels(cfg: ProviderConfig): readonly string[] {
  const all = [...Object.values(cfg.tiers ?? {}), cfg.model].filter((m): m is string => typeof m === 'string' && m !== '' && !isSmallModel(m));
  return [...new Set(all)];
}

/** Puts the pinned vendor first; the others stay behind it so an outage never leaves work unwatched. */
export function pinFirst<T extends { readonly id: string }>(ordered: readonly T[], pinned: string): readonly T[] {
  if (pinned === '') return ordered;
  return [...ordered.filter((p) => p.id === pinned), ...ordered.filter((p) => p.id !== pinned)];
}

export interface SupervisorRouteDeps {
  readonly stateRoot: string;
  readonly people: readonly Person[];
  readonly providers: () => readonly ProviderConfig[];
  readonly up: () => readonly string[];
  readonly body: (req: IncomingMessage) => Promise<Record<string, unknown>>;
  readonly json: (res: ServerResponse, status: number, value: unknown) => undefined;
}

/** `/api/supervisor`: GET for anyone signed in, POST for the owner only. */
export async function supervisorRoute(path: string, req: IncomingMessage, res: ServerResponse, actor: string, d: SupervisorRouteDeps): Promise<boolean> {
  if (path !== '/api/supervisor') return false;
  if (req.method === 'POST') {
    if (!isOwner(actor, d.people)) {
      d.json(res, 403, { ok: false, error: 'only the owner may change the supervisor' });
      return true;
    }
    const next = parseSupervisor(await d.body(req));
    const cfg = d.providers().find((c) => c.id === next.provider);
    if (next.model !== '' && (cfg === undefined || !supervisorModels(cfg).includes(next.model))) {
      d.json(res, 400, { ok: false, error: `${next.model} is not a model of ${next.provider}` });
      return true;
    }
    writeSupervisor(d.stateRoot, next);
  } else if (req.method !== 'GET') {
    return false;
  }
  const up = d.up();
  const choices = SUPERVISOR_CHOICES.flatMap((id) => {
    const cfg = d.providers().find((c) => c.id === id);
    return cfg === undefined ? [] : [{ id, label: cfg.label, models: supervisorModels(cfg), up: up.includes(id) }];
  });
  d.json(res, 200, { ok: true, settings: readSupervisor(d.stateRoot), choices });
  return true;
}
