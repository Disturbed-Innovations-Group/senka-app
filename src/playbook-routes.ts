/**
 * The Playbook routes: `/api/playbooks` and `/api/playbooks/:id`.
 *
 * A Playbook is a fixed context for one repeated kind of work -- a repository,
 * a brief, and a short list of skills/memories to pin -- picked once from the
 * rail instead of retyped every time. See playbooks.ts.
 *
 * Moved out of daemon.ts on 2026-10-02 unchanged (pattern: profile-routes.ts).
 * Every write holds the daemon's Playbook lock (`lock`) from load to save, as
 * it did inline.
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  newPlaybookId,
  savePlaybooks,
  NAME_MAX as PLAYBOOK_NAME_MAX,
  BRIEF_MAX as PLAYBOOK_BRIEF_MAX,
  WORKDIR_MAX as PLAYBOOK_WORKDIR_MAX,
  MAX_PINS as PLAYBOOK_MAX_PINS,
  resolvePlaybook,
  validatePlaybookParameters,
  type Playbook,
  type Playbooks,
} from './playbooks.ts';
import { validateResultSchema } from './playbook-result.ts';

/**
 * The form and the result format a save asks for (docs/PLAN-playbook-obrazac-i-format.md):
 * absent keeps what the Playbook had, null or [] clears it, and a bad one is refused by field.
 * The brief-usage rule reads the whole chain, so `{{ projekat }}` may sit in a category's brief.
 */
function formAndFormat(b: Record<string, unknown>, candidate: Playbook, all: readonly Playbook[]): { ok: true; playbook: Playbook } | { ok: false; field: string; error: string } {
  const { parameters: oldParams, result: oldResult, ...rest } = candidate;
  let parameters = oldParams;
  let result = oldResult;
  if ('parameters' in b) {
    const chain = resolvePlaybook([...all.filter((p) => p.id !== candidate.id), rest], candidate.id)?.brief ?? '';
    const v = validatePlaybookParameters(b['parameters'], chain);
    if (!v.ok) return { ok: false, field: v.field, error: v.why };
    parameters = v.parameters.length > 0 ? v.parameters : undefined;
  }
  if ('result' in b) {
    if (b['result'] === null) result = undefined;
    else {
      const v = validateResultSchema(b['result']);
      if (!v.ok) return { ok: false, field: v.field, error: v.why };
      result = b['result'] as NonNullable<Playbook['result']>;
    }
  }
  return { ok: true, playbook: { ...rest, ...(parameters !== undefined ? { parameters } : {}), ...(result !== undefined ? { result } : {}) } };
}

export interface PlaybookRouteDeps {
  readonly playbooks: Playbooks;
  readonly stateRoot: string;
  /** Take the Playbook write lock; the returned function releases it. */
  readonly lock: () => Promise<() => void>;
  readonly body: (req: IncomingMessage) => Promise<Record<string, unknown>>;
  readonly json: (res: ServerResponse, status: number, value: unknown) => undefined;
  /** The repositories a 'repos' choice field offers (the same list as the folder picker). */
  readonly knownRepos?: () => Promise<readonly string[]>;
}

/**
 * Answers the request when it is a Playbook route; false leaves it to the
 * caller -- including `/api/playbooks/:id` with a method this route does not
 * handle, which fell through to the later routes when it lived inline.
 */
export async function playbookRoute(path: string, req: IncomingMessage, res: ServerResponse, d: PlaybookRouteDeps): Promise<boolean> {
  /**
   * The whole flat list is served on GET, never a subtree: the rail builds
   * the category tree client-side from `parent`, and it needs the whole
   * list anyway to know which categories have children.
   */
  if (path === '/api/playbooks' && req.method === 'GET') {
    await d.playbooks.load();
    d.json(res, 200, { playbooks: d.playbooks.all(), problem: d.playbooks.reason() });
    return true;
  }

  if (path === '/api/playbooks' && req.method === 'POST') {
    const b = await d.body(req);
    const release = await d.lock();
    try {
      await d.playbooks.load();
      // Never write over a file that could not be read: the list in hand is
      // then empty, and `[...all(), new]` would replace every Playbook with one.
      const unreadable = d.playbooks.reason();
      if (unreadable !== null) {
        d.json(res, 409, { ok: false, error: `not saved: ${unreadable}` });
        return true;
      }

      const name = typeof b['name'] === 'string' ? b['name'].trim() : '';
      if (name === '') {
        d.json(res, 400, { ok: false, error: 'a Playbook needs a name' });
        return true;
      }

      const parent = typeof b['parent'] === 'string' && b['parent'].trim() !== '' ? b['parent'].trim() : null;
      if (parent !== null && !d.playbooks.all().some((p) => p.id === parent)) {
        d.json(res, 400, { ok: false, error: 'no such parent Playbook' });
        return true;
      }

      const workDir = typeof b['workDir'] === 'string' ? b['workDir'].trim() : '';
      const brief = typeof b['brief'] === 'string' ? b['brief'].trim() : '';
      const skills = Array.isArray(b['skills']) ? b['skills'].filter((s) => typeof s === 'string') : [];
      const memories = Array.isArray(b['memories']) ? b['memories'].filter((s) => typeof s === 'string') : [];

      const draft: Playbook = {
        id: newPlaybookId(),
        name: name.slice(0, PLAYBOOK_NAME_MAX),
        parent,
        ...(workDir === '' ? {} : { workDir: workDir.slice(0, PLAYBOOK_WORKDIR_MAX) }),
        ...(brief === '' ? {} : { brief: brief.slice(0, PLAYBOOK_BRIEF_MAX) }),
        ...(skills.length === 0 ? {} : { skills: skills.slice(0, PLAYBOOK_MAX_PINS) }),
        ...(memories.length === 0 ? {} : { memories: memories.slice(0, PLAYBOOK_MAX_PINS) }),
        updatedAt: new Date().toISOString(),
      };
      const checked = formAndFormat(b, draft, d.playbooks.all());
      if (!checked.ok) {
        d.json(res, 400, { ok: false, field: checked.field, error: checked.error });
        return true;
      }
      const playbook = checked.playbook;

      await savePlaybooks(d.stateRoot, [...d.playbooks.all(), playbook]);
      await d.playbooks.load();
      d.json(res, 200, { ok: true, playbook });
      return true;
    } finally {
      release();
    }
  }

  // What a run's form shows: the nearest form and format in the chain, 'repos' choices already filled.
  const form = /^\/api\/playbooks\/([^/]+)\/form$/.exec(path);
  if (form && req.method === 'GET') {
    await d.playbooks.load();
    const resolved = d.playbooks.resolve(decodeURIComponent(form[1] as string));
    const problem = d.playbooks.all().length === 0 ? d.playbooks.reason() : resolved?.settingsProblem;
    if (problem != null) {
      d.json(res, 409, { ok: false, error: problem });
      return true;
    }
    if (resolved === null) {
      d.json(res, 404, { ok: false, error: 'no such Playbook' });
      return true;
    }
    const repos = resolved.parameters.some((p) => p.optionsFrom === 'repos') ? ((await d.knownRepos?.()) ?? []) : [];
    const parameters = resolved.parameters.map((p) => (p.optionsFrom === 'repos' ? { ...p, options: repos } : p));
    d.json(res, 200, { ok: true, path: resolved.path, parameters, ...(resolved.result !== undefined ? { result: resolved.result } : {}) });
    return true;
  }

  if (path.startsWith('/api/playbooks/')) {
    const pid = path.slice('/api/playbooks/'.length);
    if (pid === '' || pid.includes('/')) {
      d.json(res, 400, { ok: false, error: 'missing or malformed playbook id' });
      return true;
    }
    const release = await d.lock();
    try {
      await d.playbooks.load();
      const unreadable = d.playbooks.reason();
      if (unreadable !== null) {
        d.json(res, 409, { ok: false, error: `not saved: ${unreadable}` });
        return true;
      }
      const existing = d.playbooks.all().find((p) => p.id === pid);
      if (existing === undefined) {
        d.json(res, 404, { ok: false, error: 'no such Playbook' });
        return true;
      }

      if (req.method === 'POST' || req.method === 'PUT') {
        const b = await d.body(req);

        // A parent that would make the Playbook its own ancestor is refused
        // rather than silently accepted: resolvePlaybook already breaks a
        // cycle it finds, but writing one in the first place is a mistake the
        // route can catch instead of quietly capping the walk at MAX_DEPTH.
        let parent = existing.parent;
        if (b['parent'] === null) parent = null;
        else if (typeof b['parent'] === 'string' && b['parent'].trim() !== '') {
          const np = b['parent'].trim();
          if (np === pid) {
            d.json(res, 400, { ok: false, error: 'a Playbook cannot be its own parent' });
            return true;
          }
          if (!d.playbooks.all().some((p) => p.id === np)) {
            d.json(res, 400, { ok: false, error: 'no such parent Playbook' });
            return true;
          }
          parent = np;
        }

        // Each field's NEXT value, computed before the object is built, so an
        // optional field can be OMITTED (cleared) rather than ever set to a
        // literal `undefined` -- this file's tsconfig has
        // exactOptionalPropertyTypes, which treats `{ k: undefined }` as a
        // different (and here, disallowed) shape from omitting `k` entirely.
        const nextName =
          typeof b['name'] === 'string' && b['name'].trim() !== ''
            ? b['name'].trim().slice(0, PLAYBOOK_NAME_MAX)
            : existing.name;
        const workDirRaw = typeof b['workDir'] === 'string' ? b['workDir'].trim() : undefined;
        const nextWorkDir =
          workDirRaw === undefined
            ? existing.workDir
            : workDirRaw === ''
              ? undefined
              : workDirRaw.slice(0, PLAYBOOK_WORKDIR_MAX);
        const briefRaw = typeof b['brief'] === 'string' ? b['brief'].trim() : undefined;
        const nextBrief =
          briefRaw === undefined
            ? existing.brief
            : briefRaw === ''
              ? undefined
              : briefRaw.slice(0, PLAYBOOK_BRIEF_MAX);
        const nextSkills = Array.isArray(b['skills'])
          ? b['skills'].filter((s) => typeof s === 'string').slice(0, PLAYBOOK_MAX_PINS)
          : existing.skills;
        const nextMemories = Array.isArray(b['memories'])
          ? b['memories'].filter((s) => typeof s === 'string').slice(0, PLAYBOOK_MAX_PINS)
          : existing.memories;

        const draft: Playbook = {
          id: existing.id,
          name: nextName,
          parent,
          ...(nextWorkDir === undefined ? {} : { workDir: nextWorkDir }),
          ...(nextBrief === undefined ? {} : { brief: nextBrief }),
          ...(nextSkills === undefined || nextSkills.length === 0 ? {} : { skills: nextSkills }),
          ...(nextMemories === undefined || nextMemories.length === 0 ? {} : { memories: nextMemories }),
          ...(existing.parameters !== undefined ? { parameters: existing.parameters } : {}),
          ...(existing.result !== undefined ? { result: existing.result } : {}),
          updatedAt: new Date().toISOString(),
        };
        const checked = formAndFormat(b, draft, d.playbooks.all());
        if (!checked.ok) {
          d.json(res, 400, { ok: false, field: checked.field, error: checked.error });
          return true;
        }
        const updated = checked.playbook;

        const list = d.playbooks.all().map((p) => (p.id === pid ? updated : p));
        await savePlaybooks(d.stateRoot, list);
        await d.playbooks.load();
        d.json(res, 200, { ok: true, playbook: updated });
        return true;
      }

      if (req.method === 'DELETE') {
        const children = d.playbooks.all().filter((p) => p.parent === pid);
        if (children.length > 0) {
          d.json(res, 400, {
            ok: false,
            error: `this Playbook has ${children.length} sub-Playbook(s); delete those first`,
          });
          return true;
        }
        const list = d.playbooks.all().filter((p) => p.id !== pid);
        await savePlaybooks(d.stateRoot, list);
        await d.playbooks.load();
        d.json(res, 200, { ok: true });
        return true;
      }
    } finally {
      release();
    }
  }

  return false;
}
