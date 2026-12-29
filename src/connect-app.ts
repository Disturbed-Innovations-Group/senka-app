import { createHash, randomBytes } from 'node:crypto';

const EXPIRES_MS = 5 * 60_000;
const POLL_MS = 2_000;
const PREFIX = 'stv_mcp_';

interface PendingConnection {
  key: string;
  url: string;
  code: string;
  expires: number;
  nextPoll: number;
}

/** Which key a record speaks of, without holding it: a key pasted later never passes for the one a sign-in left. */
export function keyPrint(key: string): string {
  return createHash('sha256').update(key).digest('hex');
}

/** The launcher's copy of a key leaves this process; the roster and the bridge read these two places. */
export function dropLauncherKey(name: string, sealed: Readonly<Record<string, string>> | undefined): void {
  if (sealed !== undefined) delete (sealed as Record<string, string>)[name];
  delete process.env[name];
}

export class ConnectApp {
  private pending: PendingConnection | null = null;
  private checking: Promise<'pending' | 'connected' | 'expired'> | null = null;

  private readonly now: () => number;
  private readonly request: typeof fetch;

  constructor(now = Date.now, request = fetch) {
    this.now = now;
    this.request = request;
  }

  start(page: string): { url: string; code: string } {
    if (this.pending === null || (!this.checking && this.pending.expires <= this.now())) {
      const key = PREFIX + randomBytes(32).toString('base64url');
      const hash = createHash('sha256').update(key).digest('hex');
      const url = new URL(page);
      url.searchParams.set('fingerprint', hash);
      url.searchParams.set('prefix', key.slice(0, 12));
      this.pending = { key, url: url.href, code: hash.slice(0, 8).toUpperCase(), expires: this.now() + EXPIRES_MS, nextPoll: 0 };
    }
    return { url: this.pending.url, code: this.pending.code };
  }

  poll(mcpUrl: string, save: (key: string) => Promise<void>): Promise<'pending' | 'connected' | 'expired'> {
    if (this.checking !== null) return this.checking;
    const pending = this.pending;
    if (pending === null || pending.expires <= this.now()) {
      this.pending = null;
      return Promise.resolve('expired');
    }
    if (pending.nextPoll > this.now()) return Promise.resolve('pending');
    pending.nextPoll = this.now() + POLL_MS;
    this.checking = this.finish(pending, mcpUrl, save).finally(() => { this.checking = null; });
    return this.checking;
  }

  /**
   * The person is signed in at the app in this very move (owner, 2026-12-28: one
   * connection for everything): the key is registered with that sign-in, so
   * there is no page to approve. Saved only once the app accepts it.
   */
  async withSession(register: (hash: string, prefix: string) => Promise<void>, mcpUrl: string, save: (key: string) => Promise<void>): Promise<void> {
    const key = PREFIX + randomBytes(32).toString('base64url');
    await register(createHash('sha256').update(key).digest('hex'), key.slice(0, 12));
    const pending: PendingConnection = { key, url: '', code: '', expires: this.now() + EXPIRES_MS, nextPoll: 0 };
    for (let tries = 0; ; tries++) {
      if ((await this.finish(pending, mcpUrl, save)) === 'connected') return;
      if (tries === 2) throw new Error('The app did not accept the new key.');
      await new Promise((r) => setTimeout(r, 1_000));
    }
  }

  private async finish(pending: PendingConnection, mcpUrl: string, save: (key: string) => Promise<void>): Promise<'pending' | 'connected' | 'expired'> {
    const response = await this.request(mcpUrl, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(8_000),
      headers: { 'Authorization': `Bearer ${pending.key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    const payload: unknown = await response.json();
    if (response.status === 401) return 'pending';
    if (response.status === 403) throw new Error('MCP access is disabled for the approved account.');
    if (!response.ok || typeof payload !== 'object' || payload === null || !('result' in payload)) {
      throw new Error('The app could not verify the connection.');
    }
    if (this.now() >= pending.expires) {
      this.pending = null;
      return 'expired';
    }
    await save(pending.key);
    this.pending = null;
    return 'connected';
  }
}
