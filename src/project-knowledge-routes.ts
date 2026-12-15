import type { IncomingMessage, ServerResponse } from 'node:http';
import { KnowledgeError, changeProjectKnowledge, knowledgeListing, readProjectKnowledge, resolveKnowledgeProject } from './project-knowledge.ts';

const BODY_BYTES = 6 * 64 * 1024 + 4096;

async function readChange(req: IncomingMessage): Promise<Record<string, unknown>> {
  if (req.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json') {
    throw new KnowledgeError(415, 'Send JSON in UTF-8.');
  }
  if (Number(req.headers['content-length']) > BODY_BYTES) throw new KnowledgeError(413, 'This request is too large.');
  const chunks: Buffer[] = [];
  let size = 0;
  // A streaming limit also applies without Content-Length. Leave the socket
  // open long enough to return the same clear 413 to a chunked client.
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    const data = Buffer.from(chunk as Buffer);
    size += data.length;
    if (size > BODY_BYTES) {
      req.resume();
      throw new KnowledgeError(413, 'This request is too large.');
    }
    chunks.push(data);
  }
  try {
    const body: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
    if (typeof body === 'object' && body !== null && !Array.isArray(body)) return body as Record<string, unknown>;
  } catch {
    throw new KnowledgeError(400, 'The request must contain valid UTF-8 JSON.');
  }
  throw new KnowledgeError(400, 'The request must be a JSON object.');
}

export async function projectKnowledgeRoute(
  req: IncomingMessage, res: ServerResponse, url: URL, stateRoot: string, owner: boolean,
  json: (res: ServerResponse, status: number, value: unknown) => void,
): Promise<void> {
  res.setHeader('Cache-Control', 'no-store');
  if (!owner || (req.headers.authorization === undefined && ['cross-site', 'same-site'].includes(req.headers['sec-fetch-site'] ?? ''))) {
    return json(res, 403, { error: 'Only the owner can open or change project knowledge.' });
  }
  const method = req.method;
  if (method !== 'GET' && method !== 'POST') return json(res, 405, { error: 'Use GET or POST.' });
  try {
    const folder = url.searchParams.get('folder');
    if (folder === null || folder.trim() === '' || folder.length > 4096) throw new KnowledgeError(400, 'Choose a project folder.');
    const change = method === 'POST' ? await readChange(req) : undefined;
    const scope = await resolveKnowledgeProject(stateRoot, folder);
    if (scope === null) throw new KnowledgeError(404, 'Use a Git repository or add this folder in the folder picker first.');
    if (change !== undefined && change['project'] !== scope.id) throw new KnowledgeError(409, 'The project folder changed. Refresh before saving.');
    const data = change === undefined ? await readProjectKnowledge(stateRoot, scope) : await changeProjectKnowledge(stateRoot, scope, change);
    const listing = knowledgeListing(scope, data);
    const id = method === 'GET' ? url.searchParams.get('id') : null;
    if (id === null) return json(res, 200, listing);
    const file = data.files.find((f) => f.id === id);
    if (file === undefined) throw new KnowledgeError(404, 'This file no longer exists.');
    return json(res, 200, { ...listing, file });
  } catch (e) {
    if (e instanceof KnowledgeError) return json(res, e.status, { error: e.message });
    console.error('project knowledge: storage or project resolution failed', e instanceof Error ? e.name : '');
    return json(res, 500, { error: 'Project knowledge could not be opened. Try again.' });
  }
}
