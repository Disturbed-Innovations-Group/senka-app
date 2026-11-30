/**
 * `/api/transfer/*`: export and import of keys and settings (transfer.ts).
 *
 * Owner only, and only from this machine: an export is every key in one file,
 * so a colleague's token or a request over Tailscale gets a refusal. The file
 * and the passphrase travel in the response / request body and are never
 * written under state/ or logged.
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { KeyStoreUnavailable, type KeyStore } from './keys.ts';
import { apply, gather, generatePassphrase, open, preview, seal, TransferError, CONFIG_FILES, OPTIONAL_FILES } from './transfer.ts';

export interface TransferRouteDeps {
  readonly keys: KeyStore;
  readonly stateRoot: string;
  readonly isOwner: boolean;
  readonly isLoopback: boolean;
  readonly refreshQuietly: () => Promise<string | null>;
  /** Teach the log redactor values that just arrived. */
  readonly learn: (values: readonly string[]) => void;
  readonly body: (req: IncomingMessage) => Promise<Record<string, unknown>>;
  readonly json: (res: ServerResponse, status: number, value: unknown) => undefined;
}

const str = (b: Record<string, unknown>, k: string): string => (typeof b[k] === 'string' ? (b[k] as string) : '');
const list = (b: Record<string, unknown>, k: string): string[] => (Array.isArray(b[k]) ? (b[k] as unknown[]).filter((x): x is string => typeof x === 'string') : []);

export async function transferRoute(path: string, req: IncomingMessage, res: ServerResponse, d: TransferRouteDeps): Promise<boolean> {
  if (!path.startsWith('/api/transfer/')) return false;
  if (!d.isOwner || !d.isLoopback) {
    d.json(res, 403, { ok: false, error: 'export and import work only for the owner, on the machine Senka runs on' });
    return true;
  }
  if (req.method !== 'POST') {
    d.json(res, 405, { ok: false, error: 'POST only' });
    return true;
  }
  try {
    await d.keys.load();
    const b = await d.body(req);

    if (path === '/api/transfer/export') {
      const given = str(b, 'passphrase');
      const passphrase = given === '' ? generatePassphrase() : given;
      const p = await gather(d.stateRoot, d.keys, {
        keys: b['keys'] !== false,
        config: b['config'] !== false,
        typedRepos: b['typedRepos'] === true,
      });
      const file = await seal(p, passphrase);
      d.json(res, 200, {
        ok: true,
        file,
        // Shown once, only when Senka made it.
        passphrase: given === '' ? passphrase : null,
        counts: { keys: Object.keys(p.keys).length, files: Object.keys(p.files).length },
        suggestedName: `senka-${new Date().toISOString().slice(0, 10)}.senka`,
      });
      return true;
    }

    if (path === '/api/transfer/preview' || path === '/api/transfer/import') {
      const p = await open(str(b, 'file'), str(b, 'passphrase'));
      const exists = (n: string): boolean => existsSync(join(d.stateRoot, n));
      if (path === '/api/transfer/preview') {
        d.json(res, 200, { ok: true, createdAt: p.createdAt, ...preview(p, d.keys, exists), allowedFiles: [...CONFIG_FILES, ...OPTIONAL_FILES] });
        return true;
      }
      const r = await apply(p, d.stateRoot, d.keys, { keys: list(b, 'keys'), files: list(b, 'files'), replace: b['replace'] === true });
      d.learn(d.keys.values());
      const refreshError = await d.refreshQuietly();
      d.json(res, 200, { ok: true, ...r, refreshError, signInNext: ['claude-code', 'codex', 'gemini', 'cloud'] });
      return true;
    }

    d.json(res, 404, { ok: false, error: 'unknown transfer route' });
    return true;
  } catch (e) {
    if (e instanceof TransferError) d.json(res, 400, { ok: false, error: e.message });
    else if (e instanceof KeyStoreUnavailable) d.json(res, 400, { ok: false, error: e.cause_ });
    else d.json(res, 500, { ok: false, error: 'transfer failed' }); // never the message: it may quote a value
    return true;
  }
}
