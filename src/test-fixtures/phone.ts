/**
 * A phone for the tests of phone-relay.ts: the cookies and requests of a browser on the phones' address.
 */

import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { request, type IncomingHttpHeaders } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export async function until<T>(what: string, read: () => T | Promise<T>, ok: (v: T) => boolean, ms = 10_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await read();
    if (ok(v)) return v;
    if (Date.now() > end) throw new Error(`timed out: ${what}; last ${JSON.stringify(v)?.slice(0, 300)}`);
    await new Promise((r) => setTimeout(r, 15));
  }
}

export interface Answer {
  readonly status: number;
  readonly headers: IncomingHttpHeaders;
  readonly text: string;
}

/** A phone: its cookies, and the requests a browser on the phones' address would send. */
export class Phone {
  readonly jar = new Map<string, string>();
  private readonly port: number;

  private readonly origin: string;

  constructor(hub: { readonly port: number; readonly origin: string }, from?: Phone) {
    this.port = hub.port;
    this.origin = hub.origin;
    for (const [k, v] of from?.jar ?? []) this.jar.set(k, v);
  }

  headers(more: Record<string, string> = {}): Record<string, string> {
    return { host: new URL(this.origin).host, ...(this.jar.size > 0 ? { cookie: [...this.jar].map(([k, v]) => `${k}=${v}`).join('; ') } : {}), ...more };
  }

  ask(method: string, path: string, body?: unknown, more: Record<string, string> = {}): Promise<Answer> {
    return new Promise((resolve, reject) => {
      const data = body === undefined ? '' : JSON.stringify(body);
      const req = request({ port: this.port, host: '127.0.0.1', method, path, headers: this.headers({ ...(method === 'GET' ? {} : { origin: this.origin, 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(data)) }), ...more }) }, (res) => {
        for (const c of res.headers['set-cookie'] ?? []) {
          const [pair = '', ...attrs] = c.split('; ');
          assert.ok(attrs.includes('Secure') && attrs.includes('HttpOnly') && attrs.includes('Path=/'), c);
          const i = pair.indexOf('=');
          if (attrs.includes('Max-Age=0')) this.jar.delete(pair.slice(0, i));
          else this.jar.set(pair.slice(0, i), pair.slice(i + 1));
        }
        const parts: Buffer[] = [];
        res.on('data', (c: Buffer) => parts.push(c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, text: Buffer.concat(parts).toString('utf8') }));
        res.on('error', reject);
      });
      req.on('error', reject);
      req.end(data);
    });
  }

  async signIn(email: string): Promise<void> {
    assert.equal((await this.ask('POST', '/phone/code', { email })).status, 200);
    const r = await this.ask('POST', '/phone/sign-in', { email, code: '123456' });
    assert.equal(r.status, 200, r.text);
  }

  async state(): Promise<{ signedIn: boolean; computers: { id: string; name: string; approved: boolean }[] }> {
    return JSON.parse((await this.ask('GET', '/phone/state')).text) as { signedIn: boolean; computers: { id: string; name: string; approved: boolean }[] };
  }
}

/** Every address Senka answers on, read from her own source: one added later is tried here without anyone thinking of it. */
export async function everyEntry(): Promise<string[]> {
  const src = join(dirname(fileURLToPath(import.meta.url)), '..');
  const out = new Set(['/', '/index.html', '/app.js', '/sw.js', '/manifest.webmanifest', '/p/strana', '/p/strana/data', '/dl/2026-12-29/a.png?s=x', '/mcp', '/box-door/x', '/api/session/11111111-1111-4111-8111-111111111111/events', '/nema']);
  for (const f of await readdir(src)) {
    if (!f.endsWith('.ts') || f.endsWith('.test.ts')) continue;
    for (const m of (await readFile(join(src, f), 'utf8')).matchAll(/['"`](\/api\/[\w/-]+)/g)) out.add(m[1]!);
  }
  return [...out];
}
