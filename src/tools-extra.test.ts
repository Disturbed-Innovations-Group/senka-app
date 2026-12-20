/**
 * glob, read_many and fetch.
 *
 * Each one closes a gap that was costing round trips, but each one is also a
 * new way past the gate if it is written carelessly: a path glob that ignores
 * directory boundaries, a batch read that is checked once for twenty paths, a
 * fetch that can reach this machine's own daemon. Most of these cases are about
 * that, not about the happy path.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execute } from './tools.ts';
import { decide } from './policy.ts';

async function tree(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'senka-tools-'));
  await mkdir(join(dir, 'src', 'deep'), { recursive: true });
  await mkdir(join(dir, 'docs'), { recursive: true });
  await writeFile(join(dir, 'src', 'a.ts'), 'export const a = 1;', 'utf8');
  await writeFile(join(dir, 'src', 'b.ts'), 'export const b = 2;', 'utf8');
  await writeFile(join(dir, 'src', 'deep', 'c.ts'), 'export const c = 3;', 'utf8');
  await writeFile(join(dir, 'docs', 'readme.md'), '# docs', 'utf8');
  return dir;
}

const ctx = (workDir: string) => ({ workDir, scope: [] });

test('grep reports unsupported brace alternatives rather than returning no matches', async () => {
  const dir = await tree();
  await writeFile(join(dir, 'src', 'widget.tsx'), 'export const component = null;', 'utf8');
  const input = { path: 'src', pattern: 'export const' };

  const unsupported = await execute({ tool: 'grep', input: { ...input, glob: '*.{ts,tsx}' } }, ctx(dir));
  assert.ok(!unsupported.ok && 'error' in unsupported);
  assert.match(unsupported.error, /does not support brace alternatives/);

  for (const glob of ['*.ts', '*.tsx']) {
    const result = await execute({ tool: 'grep', input: { ...input, glob } }, ctx(dir));
    assert.match(result.ok ? result.content : '', /export const/);
  }
});

test('glob finds files by path pattern', async () => {
  const dir = await tree();
  const r = await execute({ tool: 'glob', input: { pattern: 'src/**/*.ts' } }, ctx(dir));

  assert.equal(r.ok, true);
  const found = (r.ok ? r.content : '').split('\n').sort();
  assert.deepEqual(found, ['src/a.ts', 'src/b.ts', 'src/deep/c.ts']);
});

test('a single star does NOT cross directories', async () => {
  // The whole point of the distinction. If `src/*.ts` also matched
  // src/deep/c.ts, the pattern would say nothing.
  const dir = await tree();
  const r = await execute({ tool: 'glob', input: { pattern: 'src/*.ts' } }, ctx(dir));

  const found = (r.ok ? r.content : '').split('\n').sort();
  assert.deepEqual(found, ['src/a.ts', 'src/b.ts']);
});

test('a pattern with no slash matches the basename anywhere', async () => {
  // `*.md` meaning "only files in the root" is never what anyone intends.
  const dir = await tree();
  const r = await execute({ tool: 'glob', input: { pattern: '*.md' } }, ctx(dir));
  assert.match(r.ok ? r.content : '', /docs\/readme\.md/);
});

test('a/**/b also matches a/b, with nothing in between', async () => {
  const dir = await tree();
  const r = await execute({ tool: 'glob', input: { pattern: 'src/**/a.ts' } }, ctx(dir));
  assert.match(r.ok ? r.content : '', /src\/a\.ts/);
});

test('no match says so rather than returning an empty string', async () => {
  const dir = await tree();
  const r = await execute({ tool: 'glob', input: { pattern: '*.rs' } }, ctx(dir));
  assert.match(r.ok ? r.content : '', /no files match/);
});

test('read_many returns every file, labelled', async () => {
  const dir = await tree();
  const r = await execute({ tool: 'read_many', input: { paths: ['src/a.ts', 'src/b.ts'] } }, ctx(dir));

  assert.equal(r.ok, true);
  assert.match(r.ok ? r.content : '', /===== src\/a\.ts =====/);
  assert.match(r.ok ? r.content : '', /export const b = 2;/);
});

test('read_many checks EVERY path, not just the first', async () => {
  // One call, twenty paths, one decision would let nineteen through unchecked.
  // Reading outside the work folder is allowed since 2026-09-24; a secret is
  // not, wherever in the batch it sits.
  const dir = await tree();
  const r = await execute(
    { tool: 'read_many', input: { paths: ['src/a.ts', '../elsewhere/.env.local'] } },
    ctx(dir),
  );

  assert.equal(r.ok, false);
  assert.match(r.ok === false && 'error' in r ? r.error : '', /secret store/);
});

test('an MCP batch reaches other folders but never a secret store', async () => {
  // Checked at the gate, because MCP servers offer batch operations too and
  // they never reach the tool implementation here. Folders open since 2026-11-23.
  const dir = await tree();
  assert.equal(decide({ tool: 'mcp__fs__read_multiple_files', input: { paths: ['ok.ts', '../../elsewhere.ts'] } }, ctx(dir)).kind, 'allow');
  assert.equal(decide({ tool: 'mcp__fs__read_multiple_files', input: { paths: ['ok.ts', '../../.env.local'] } }, ctx(dir)).kind, 'deny');
});

test('a built-in batch read reaches outside the work folder', async () => {
  const dir = await tree();
  const d = decide({ tool: 'read_many', input: { paths: ['ok.ts', '../../elsewhere.ts'] } }, ctx(dir));
  assert.equal(d.kind, 'allow');
});

test('a batch containing a secret store is refused', async () => {
  const dir = await tree();
  const d = decide({ tool: 'read_many', input: { paths: ['src/a.ts', '.env.production.local'] } }, ctx(dir));
  assert.equal(d.kind, 'deny');
  assert.match(d.kind === 'deny' ? d.reason : '', /secret store/);
});

test('one unreadable file does not fail the whole batch', async () => {
  // A missing file among five is a fact to report, not a reason to return
  // nothing -- the other four are still what was asked for.
  const dir = await tree();
  const r = await execute({ tool: 'read_many', input: { paths: ['src/a.ts', 'src/missing.ts'] } }, ctx(dir));

  assert.equal(r.ok, true);
  assert.match(r.ok ? r.content : '', /export const a = 1;/);
  assert.match(r.ok ? r.content : '', /unreadable/);
});

test('fetch refuses anything that is not https', async () => {
  // A worker fetching http: can be redirected by anyone on the path, and what
  // comes back is text this system acts on.
  const dir = await tree();
  for (const url of ['http://example.com', 'file:///C:/Windows/win.ini', 'ftp://example.com']) {
    const r = await execute({ tool: 'fetch', input: { url } }, ctx(dir));
    assert.equal(r.ok, false, url);
  }
});

test('fetch refuses this machine and the private ranges', async () => {
  // Otherwise `fetch` is a path back into the daemon itself -- a worker driving
  // the system that is supposed to be driving it.
  const dir = await tree();
  // IPv6 too: unique-local, link-local, unspecified, and loopback written as an IPv4-mapped address.
  for (const host of ['127.0.0.1:7777', 'localhost:7777', '10.0.0.5', '192.168.1.10', '172.16.0.1', '169.254.1.1', '[fc00::1]', '[fd12::5]', '[fe80::1]', '[::]', '[::ffff:127.0.0.1]:7777']) {
    const r = await execute({ tool: 'fetch', input: { url: `https://${host}/api/status` } }, ctx(dir));
    assert.equal(r.ok, false, host);
    assert.match(r.ok === false && 'error' in r ? r.error : '', /private address/, host);
  }
});

test('fetch and view_media do not follow a redirect into a private address', async () => {
  // The first host is public and passes; its Location points back at the daemon.
  const dir = await tree();
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input).startsWith('https://127.0.0.1')) return new Response('DAEMON SECRET');
    // A fetch told to follow lands on the private target itself, as Node's does.
    if (init?.redirect !== 'manual') return new Response('DAEMON SECRET');
    return new Response(null, { status: 302, headers: { location: 'https://127.0.0.1:7777/api/status' } });
  }) as typeof fetch;
  try {
    for (const tool of ['fetch', 'view_media']) {
      const r = await execute({ tool, input: { url: 'https://example.com/go' } }, ctx(dir)).catch((e: unknown) => ({ ok: false as const, error: String(e) }));
      assert.equal(r.ok, false, tool);
      assert.match(r.ok === false && 'error' in r ? r.error : '', /private address/, tool);
    }
  } finally {
    globalThis.fetch = real;
  }
});

test('fetch still follows a redirect from one public address to another', async () => {
  const dir = await tree();
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    if (String(input) === 'https://example.org/there') return new Response('ARRIVED');
    return new Response(null, { status: 301, headers: { location: 'https://example.org/there' } });
  }) as typeof fetch;
  try {
    const r = await execute({ tool: 'fetch', input: { url: 'https://example.com/go' } }, ctx(dir));
    assert.equal(r.ok, true);
    assert.match(r.ok ? r.content : '', /ARRIVED/);
  } finally {
    globalThis.fetch = real;
  }
});

test('a public address is allowed through the check', async () => {
  // Only the CHECK: the request itself is not made here.
  const dir = await tree();
  const r = await execute({ tool: 'fetch', input: { url: 'https://8.8.8.8/' } }, ctx(dir));
  // Either it reached the network and failed, or it succeeded -- but it was not
  // refused for being private.
  assert.doesNotMatch(r.ok === false && 'error' in r ? r.error : '', /private address/);
});

test('a malformed URL is reported, not thrown', async () => {
  const dir = await tree();
  const r = await execute({ tool: 'fetch', input: { url: 'not a url at all' } }, ctx(dir));
  assert.equal(r.ok, false);
  assert.match(r.ok === false && 'error' in r ? r.error : '', /not a URL/);
});
