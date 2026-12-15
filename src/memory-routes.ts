import type { IncomingHttpHeaders } from 'node:http';
import type { AuthConfig } from './auth.ts';
import { explicitOwner } from './local-authority.ts';
import { MemoryConfirmations, MemoryError, type MemoryStore } from './memory-store.ts';
import { redactSecretsOnly } from './share-redact.ts';
import { redact } from './providers.ts';

export const isMemoryRoute = (path: string): boolean => path === '/api/memories' || path.startsWith('/api/memories/');
const hash = /^[a-f0-9]{64}$/;
const field = (body: Record<string, unknown>, name: string) => typeof body[name] === 'string' ? body[name] : undefined;

export interface MemoryScope { id: string; label: string; dir: string }

interface Request {
  url: URL;
  method: string;
  auth: AuthConfig;
  headers: IncomingHttpHeaders;
  protocol: 'http:' | 'https:';
  isLocal: () => Promise<boolean>;
  scopes: (session: string | null) => Promise<{ scopes: MemoryScope[]; preferred?: string }>;
  body: () => Promise<Record<string, unknown>>;
}

export class MemoryRoutes {
  private readonly confirmations = new MemoryConfirmations();

  private readonly store: MemoryStore;

  constructor(store: MemoryStore) { this.store = store; }

  async handle(req: Request): Promise<{ status: number; body: unknown }> {
    const { url, method, headers } = req;
    try {
      const owner = explicitOwner(req.auth, headers);
      if (!owner.ok) throw new MemoryError(owner.status, owner.reason);
      if (!await req.isLocal()) throw new MemoryError(403, 'Open Senka Settings on the computer running Senka.');
      const origin = typeof headers.origin === 'string' ? URL.parse(headers.origin) : null;
      if ((headers.origin !== undefined && (origin?.protocol !== req.protocol || origin.host !== headers.host))
        || headers['sec-fetch-site'] === 'cross-site') throw new MemoryError(403, 'Open Memory from the Senka Settings window.');

      const parts = /^\/api\/memories(?:\/([a-f0-9]{64})(?:\/(archive-intent|archive|restore))?)?$/.exec(url.pathname);
      if (parts === null) throw new MemoryError(404, 'Memory route not found.');
      const id = parts[1];
      const command = parts[2];
      const scopeKey = url.searchParams.get('scope');
      const archived = url.searchParams.get('archived') === '1';
      if (!((method === 'GET' && command === undefined) || (method === 'PATCH' && id !== undefined && command === undefined && !archived)
        || (method === 'POST' && command !== undefined && archived === (command === 'restore')))) throw new MemoryError(405, 'This memory action is unavailable.');
      const { scopes, preferred } = await req.scopes(url.searchParams.get('session'));
      const scope = scopes.find((s) => s.id === scopeKey);
      if (scope === undefined) {
        if (method === 'GET' && id === undefined && scopeKey === null) {
          return { status: 200, body: { scopes: scopes.map(({ id, label }) => ({ id, label: redactSecretsOnly(redact(label)).text })), preferred } };
        }
        throw new MemoryError(404, 'Choose a known project or Copilot product.');
      }
      if (method === 'GET') return { status: 200, body: await this.store.access(scope.dir, archived, id) };
      const body = await req.body();
      if (body === null || typeof body !== 'object' || Array.isArray(body)) throw new MemoryError(400, 'Expected a memory action.');
      const version = field(body, 'version');
      if (version === undefined || !hash.test(version)) throw new MemoryError(400, 'Reload this memory to get its current version.');
      const subject = JSON.stringify([owner.who, scope.id, id, version]);
      if (command === 'archive-intent') {
        const selected = await this.store.access(scope.dir, false, id);
        if (!('entry' in selected) || selected.entry?.version !== version) throw new MemoryError(409, 'Memory changed. Reload and try again.');
        if (selected.warning !== undefined) throw new MemoryError(409, selected.warning);
        return { status: 200, body: { confirmation: this.confirmations.issue(subject) } };
      }
      if (command === 'archive') this.confirmations.consume(field(body, 'confirmation') ?? '', subject);
      const description = field(body, 'description');
      const text = field(body, 'body');
      const kind = command === 'archive' || command === 'restore' ? command : 'edit';
      return {
        status: 200,
        body: await this.store.access(scope.dir, archived, id, { kind, version, ...(description === undefined ? {} : { description }), ...(text === undefined ? {} : { body: text }) }),
      };
    } catch (e) {
      if (e instanceof MemoryError) return { status: e.status, body: { error: e.message } };
      // Filesystem and JSON parser errors can quote paths or note text: the log gets the kind only.
      console.error(`Memory storage failed (${method}): ${(e as NodeJS.ErrnoException).code ?? (e as Error).name}`);
      return { status: 500, body: { error: 'Memory storage could not be read or updated. Try again from Settings.' } };
    }
  }
}
