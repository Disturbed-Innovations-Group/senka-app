import { createHash } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { HubTarget } from './hub-protocol.ts';
import { PAGE_MODEL_MAX_BODY, PageModelVisits, pageModelKey, pageModelRequest } from './page-model.ts';
import { PageError, type PageStore } from './pages.ts';
import { onlineHtml, OnlineError, type OnlinePages } from './pages-online.ts';

interface Account {
  readonly id: string;
  readonly target: HubTarget;
}

interface PageModelDeps {
  readonly store: PageStore;
  readonly visits: PageModelVisits;
  readonly actor: string;
  readonly owner: boolean;
  readonly account: () => Promise<Account | null>;
  readonly online?: OnlinePages;
}

async function body(req: IncomingMessage): Promise<Record<string, unknown> | null> {
  const parts: Buffer[] = [];
  let bytes = 0;
  for await (const part of req) {
    const chunk = Buffer.isBuffer(part) ? part : Buffer.from(part);
    bytes += chunk.length;
    if (bytes > PAGE_MODEL_MAX_BODY) return null;
    parts.push(chunk);
  }
  let value: unknown;
  try {
    value = JSON.parse(Buffer.concat(parts).toString('utf8'));
  } catch {
    return null;
  }
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

export async function pageModelRoute(req: IncomingMessage, res: ServerResponse, path: string, deps: PageModelDeps): Promise<boolean> {
  const route = /^\/api\/pages\/(online\/)?([a-z0-9][a-z0-9-]{0,95})\/model\/(enable|content|grant|ask)$/.exec(path);
  if (route === null) return false;
  const [, online, id = '', action] = route;
  if (online === undefined && id.length > 64) return false;
  const json = (status: number, payload: object): true => {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify(payload));
    return true;
  };
  if (req.method !== 'POST') return json(405, { error: 'POST only.' });
  const origin = typeof req.headers.origin === 'string' ? URL.parse(req.headers.origin) : null;
  if (origin === null || origin.host !== req.headers.host || req.headers['sec-fetch-site'] !== 'same-origin') {
    return json(403, { error: 'Open the page in the Senka app to use its model.' });
  }
  const input = await body(req);
  const version = input?.['version'];
  if (input === null || (action !== 'content' && (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1))) {
    return json(400, { error: 'Invalid page model request.' });
  }
  if (action === 'enable') {
    const enabled = input['enabled'];
    if (online !== undefined || typeof version !== 'number' || typeof enabled !== 'boolean' || Object.keys(input).length !== 2) return json(400, { error: 'Invalid model setting.' });
    try {
      await deps.store.setModelVersion(id, version, enabled, deps.actor, deps.owner);
      return json(200, { ok: true });
    } catch (error) {
      if (error instanceof PageError) return json(error.status, { error: error.message });
      throw error;
    }
  }
  let account: Account | null;
  try {
    account = await deps.account();
  } catch (error) {
    console.error('The page model team account could not be checked:', (error as Error).name);
    return json(502, { error: 'Senka could not check the team account.' });
  }
  if (res.destroyed) return true;
  if (account === null) return json(403, { error: 'Open Senka on your own signed-in team device to use your model quota.' });

  let page = id;
  let revision: string;
  if (online !== undefined) {
    if (deps.online === undefined) return json(403, { error: 'The team host is unavailable.' });
    let source: Awaited<ReturnType<OnlinePages['liveSource']>>;
    try {
      source = await deps.online.liveSource(id);
    } catch (error) {
      if (error instanceof OnlineError) return json(error.status, { error: error.message });
      throw error;
    }
    const model = source.model;
    if (model === undefined) return json(409, { error: 'The published team page has no model enabled.' });
    if (action === 'content') return json(200, { page: model.page, version: model.version, html: onlineHtml(source.html, source.data, { id: model.page, quota: model.quota }, origin.origin) });
    if (model.version !== version) return json(409, { error: 'The published page changed. Open its current version.' });
    page = model.quota;
    revision = createHash('sha256').update(id + ':' + model.version + ':' + source.html + ':' + JSON.stringify(source.data)).digest('hex');
  } else {
    if (action === 'content') return json(404, { error: 'Open the local page from Senka.' });
    const meta = await deps.store.meta(id);
    const access = meta?.modelAccess;
    if (meta === null || access === undefined || access.version !== version || meta.versions.at(-1)?.n !== version) {
      return json(409, { error: 'This page version is not enabled. Reopen the current page from Senka.' });
    }
    page = pageModelKey(meta.token);
    revision = access.revision;
  }

  if (res.destroyed) return true;
  if (action === 'grant') {
    if (Object.keys(input).length !== 1) return json(400, { error: 'Invalid model approval.' });
    return json(200, { grant: deps.visits.grant(page, revision, account.id) });
  }
  const { grant, version: _version, ...request } = input;
  if (typeof grant !== 'string' || !deps.visits.permits(grant, page, revision, account.id)) {
    return json(403, { error: 'Approve the model for this visit before using it.' });
  }
  const call = pageModelRequest({ ...request, page });
  if (call === null || Object.hasOwn(request, 'page')) return json(400, { error: 'The model request is invalid or too long.' });
  const { target } = account;
  // Keep the token from the account snapshot: a new sign-in must not inherit this visit.
  const token = target.token;
  if (res.destroyed) return true;
  const stop = new AbortController();
  const abort = () => stop.abort();
  res.once('close', abort);
  try {
    const result = await fetch(`${target.url}/hub/page-model`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify(call),
      redirect: 'error',
      signal: AbortSignal.any([stop.signal, AbortSignal.timeout(32_000)]),
    });
    if (result.status === 401) return json(401, { error: 'Sign in to Senka Cloud again to use the page model.' });
    if (result.status === 503) return json(503, { error: 'The chosen model is unavailable on the team server.' });
    const reply = await result.json() as Record<string, unknown>;
    if (result.status === 400 || result.status === 403 || result.status === 429) {
      return json(result.status, { error: typeof reply['error'] === 'string' ? reply['error'] : 'The team server refused the call.' });
    }
    if (!result.ok || typeof reply['text'] !== 'string' || reply['text'].trim() === '') return json(502, { error: 'The team page model is unavailable.' });
    return json(200, { text: reply['text'] });
  } catch (error) {
    console.error('Page model request failed:', (error as Error).name);
    return json(502, { error: 'The team page model did not finish.' });
  } finally {
    res.off('close', abort);
  }
}
