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
  formAndFormat,
  type Playbook,
  type Playbooks,
} from './playbooks.ts';
import { listStore, storeEntry, installFromStore } from './playbook-store.ts';
import { looksSecret } from './policy.ts';
import { extname } from 'node:path';

const KNOWLEDGE_EXTS = new Set(['.md', '.txt', '.json']);
function checkKnowledgeFiles(raw: unknown): { ok: true; files: string[] } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true, files: [] };
  if (!Array.isArray(raw)) return { ok: false, error: 'knowledgeFiles must be a list' };
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const f = item.trim();
    if (f === '') continue;
    if (looksSecret(f)) return { ok: false, error: `knowledge file refused (looks like a secret): ${f}` };
    const ext = extname(f).toLowerCase();
    if (!KNOWLEDGE_EXTS.has(ext)) return { ok: false, error: `knowledge file "${f}" must be .md, .txt or .json` };
    if (!out.includes(f)) out.push(f.slice(0, PLAYBOOK_WORKDIR_MAX));
    if (out.length >= PLAYBOOK_MAX_PINS) break;
  }
  return { ok: true, files: out };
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

  if (path === '/api/playbooks/store' && req.method === 'GET') {
    d.json(res, 200, { entries: listStore() });
    return true;
  }

  function decodeId(segment: string): string | null {
    try {
      return decodeURIComponent(segment);
    } catch (error) {
      if (!(error instanceof URIError)) throw error;
      d.json(res, 400, { ok: false, error: 'invalid Playbook id encoding' });
      return null;
    }
  }

  const install = /^\/api\/playbooks\/store\/([^/]+)\/install$/.exec(path);
  if (install && req.method === 'POST') {
    const id = decodeId(install[1]!);
    if (id === null) return true;
    if (storeEntry(id) === undefined) {
      d.json(res, 404, { ok: false, error: 'no such store entry' });
      return true;
    }
    const release = await d.lock();
    try {
      await d.playbooks.load();
      const unreadable = d.playbooks.reason();
      if (unreadable !== null) {
        d.json(res, 409, { ok: false, error: 'not saved: ' + unreadable });
        return true;
      }
      const playbook = installFromStore(id, d.playbooks.all());
      await savePlaybooks(d.stateRoot, [...d.playbooks.all(), playbook]);
      await d.playbooks.load();
      d.json(res, 200, { ok: true, playbook });
      return true;
    } finally {
      release();
    }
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
      const kf = checkKnowledgeFiles(b['knowledgeFiles']);
      if (!kf.ok) {
        d.json(res, 400, { ok: false, field: 'knowledgeFiles', error: kf.error });
        return true;
      }

      const draft: Playbook = {
        id: newPlaybookId(),
        name: name.slice(0, PLAYBOOK_NAME_MAX),
        parent,
        ...(workDir === '' ? {} : { workDir: workDir.slice(0, PLAYBOOK_WORKDIR_MAX) }),
        ...(brief === '' ? {} : { brief: brief.slice(0, PLAYBOOK_BRIEF_MAX) }),
        ...(skills.length === 0 ? {} : { skills: skills.slice(0, PLAYBOOK_MAX_PINS) }),
        ...(memories.length === 0 ? {} : { memories: memories.slice(0, PLAYBOOK_MAX_PINS) }),
        ...(kf.files.length === 0 ? {} : { knowledgeFiles: kf.files }),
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
    const id = decodeId(form[1]!);
    if (id === null) return true;
    await d.playbooks.load();
    const resolved = d.playbooks.resolve(id);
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
          const byId = new Map(d.playbooks.all().map((p) => [p.id, p]));
          if (!byId.has(np)) {
            d.json(res, 400, { ok: false, error: 'no such parent Playbook' });
            return true;
          }
          const seen = new Set([pid]);
          for (let ancestor: string | null = np; ancestor !== null; ancestor = byId.get(ancestor)?.parent ?? null) {
            if (seen.has(ancestor)) {
              d.json(res, 400, { ok: false, error: 'a Playbook cannot be placed in a parent cycle' });
              return true;
            }
            seen.add(ancestor);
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
        let nextKnowledgeFiles = existing.knowledgeFiles;
        if ('knowledgeFiles' in b) {
          const kf = checkKnowledgeFiles(b['knowledgeFiles']);
          if (!kf.ok) {
            d.json(res, 400, { ok: false, field: 'knowledgeFiles', error: kf.error });
            return true;
          }
          nextKnowledgeFiles = kf.files;
        }

        const draft: Playbook = {
          id: existing.id,
          name: nextName,
          parent,
          ...(nextWorkDir === undefined ? {} : { workDir: nextWorkDir }),
          ...(nextBrief === undefined ? {} : { brief: nextBrief }),
          ...(nextSkills === undefined || nextSkills.length === 0 ? {} : { skills: nextSkills }),
          ...(nextMemories === undefined || nextMemories.length === 0 ? {} : { memories: nextMemories }),
          ...(nextKnowledgeFiles === undefined || nextKnowledgeFiles.length === 0 ? {} : { knowledgeFiles: nextKnowledgeFiles }),
          ...(existing.parameters !== undefined ? { parameters: existing.parameters } : {}),
          ...(existing.installedFrom !== undefined ? { installedFrom: existing.installedFrom } : {}),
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
