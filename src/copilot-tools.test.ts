/**
 * The Copilot allow-list and the owner's host tools (copilot-tools.ts):
 * put_file against a local http server, the https-only rule, the secret-store
 * refusal shared with `read`, and who is offered what (owner vs member turn).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { copilotToolAllowed, hostToolsFor, putFile, PUT_FILE_TOOL } from './copilot-tools.ts';
import { decide } from './policy.ts';
import { Daemon } from './daemon.ts';
import { ffmpeg, run } from './media.ts';
import type { PolicyContext } from './policy.ts';
import type { Message, Provider, Turn } from './providers.ts';
import type { ToolDefinition } from './tools.ts';

async function server(status: number, etag?: string) {
  const got: { method: string; headers: Record<string, unknown>; body: Buffer }[] = [];
  const s = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      got.push({ method: req.method ?? '', headers: req.headers, body: Buffer.concat(chunks) });
      res.writeHead(status, etag !== undefined ? { etag } : {});
      res.end(status >= 300 ? 'AccessDenied' : '');
    });
  });
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
  const port = (s.address() as { port: number }).port;
  return { url: `http://127.0.0.1:${port}/up?sig=x`, got, close: () => new Promise<void>((r) => s.close(() => r())) };
}

const deps = (dir: string) => ({
  resolvePath: (p: string) => (p.startsWith('/') || /^[a-z]:/i.test(p) ? p : join(dir, p)),
  refuse: (abs: string) => {
    const v = decide({ tool: 'read', input: { path: abs } }, { workDir: dir, scope: [] } as never);
    return v.kind === 'allow' ? null : v.reason;
  },
  allowHttpForTests: true,
});

test('put_file PUTs the file with its Content-Type and extra headers, and returns status, bytes and ETag', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-putfile-'));
  await writeFile(join(dir, 'ref.png'), Buffer.from('PNGDATA-12345'));
  const s = await server(200, '"abc123"');
  try {
    const r = await putFile({ path: 'ref.png', url: s.url, content_type: 'image/png', headers: { 'x-amz-acl': 'public-read' } }, deps(dir));
    assert.deepEqual(r, { status: 200, bytes: 13, etag: '"abc123"' });
    assert.equal(s.got.length, 1);
    assert.equal(s.got[0]?.method, 'PUT');
    assert.equal(s.got[0]?.headers['content-type'], 'image/png');
    assert.equal(s.got[0]?.headers['x-amz-acl'], 'public-read');
    assert.equal(s.got[0]?.body.toString(), 'PNGDATA-12345');
  } finally {
    await s.close();
  }
});

test('put_file: a non-2xx answer is an error naming the status', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-putfile-'));
  await writeFile(join(dir, 'a.bin'), 'x');
  const s = await server(403);
  try {
    await assert.rejects(putFile({ path: 'a.bin', url: s.url, content_type: 'application/octet-stream' }, deps(dir)), /HTTP 403/);
  } finally {
    await s.close();
  }
});

test('put_file: http:// is refused in production (https only), and so are a secret store, a missing file and an oversized one', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-putfile-'));
  await writeFile(join(dir, 'a.bin'), 'xxxx');
  const prod = { ...deps(dir), allowHttpForTests: false };
  await assert.rejects(putFile({ path: 'a.bin', url: 'http://example.com/up', content_type: 'image/png' }, prod), /only https URLs/);
  await writeFile(join(dir, '.env.local'), 'SECRET=1');
  await assert.rejects(putFile({ path: '.env.local', url: 'https://example.com/up', content_type: 'text/plain' }, prod), /Refused by policy: .*secret/i);
  await assert.rejects(putFile({ path: 'nope.bin', url: 'https://example.com/up', content_type: 'image/png' }, prod), /cannot read nope\.bin/);
  await assert.rejects(putFile({ path: 'a.bin', url: 'https://example.com/up', content_type: 'image/png' }, { ...prod, maxBytes: 2 }), /limit is 2/);
  await assert.rejects(putFile({ path: 'a.bin', url: 'https://example.com/up' }, prod), /content_type is required/);
});

test('put_file through the host tools: an error comes back as ERROR text, never thrown; its description names the upload_asset flow', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-putfile-'));
  const host = hostToolsFor({ senka: async () => ({}), decide });
  const r = await host.call('put_file', { path: 'gone.png', url: 'http://x/', content_type: 'image/png' }, { workDir: dir, scope: [] } as never);
  assert.equal(r.ok, false);
  assert.match(r.text, /^ERROR: put_file: only https/);
  assert.match(PUT_FILE_TOOL.description, /upload_asset.*"init".*presigned PUT url.*put_file.*"complete".*reference image/s);
  assert.deepEqual(host.defs.map((d) => d.name), ['put_file', 'compose_frame', 'check_frame', 'senka_list_sessions', 'senka_status']);
});

test('Copilot host tools compose masked layers in order and reject invalid sources without exposing their locations', async (t) => {
  const available = await run(ffmpeg(), ['-version']).catch(() => null);
  if (available?.code !== 0) {
    t.skip('ffmpeg is not installed');
    return;
  }

  const root = await mkdtemp(join(tmpdir(), 'senka-copilot-frame-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = await mkdtemp(join(root, 'work-'));
  const ctx = { workDir: dir, scope: [], readFence: { named: [] } } as PolicyContext;
  const host = hostToolsFor({ senka: async () => ({}), decide });
  for (const [file, source] of [
    ['background.png', 'color=c=blue:s=64x64'],
    ['foreground.png', 'color=c=red:s=64x64'],
    ['mask.png', 'color=c=white:s=64x64,drawbox=x=32:y=0:w=32:h=64:c=black:t=fill'],
    ['small.png', 'color=c=white:s=32x32'],
  ] as const) {
    const r = await run(ffmpeg(), ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', source, '-frames:v', '1', join(dir, file)]);
    assert.equal(r.code, 0, r.stderr);
  }
  await writeFile(join(dir, 'invalid.png'), 'not an image');
  const background = { source: 'background.png', name: 'background' };
  const foreground = { source: 'foreground.png', name: 'foreground', mask: 'mask.png' };
  const compose = (layer: typeof foreground) => host.call('compose_frame', {
    width: 64, height: 64, layers: [background, layer],
  }, ctx);

  const result = await compose(foreground);
  assert.equal(result.ok, true, result.text);
  const frame = JSON.parse(result.text);
  const frames = join(dir, 'frames');
  assert.equal(dirname(frame.path), frames);
  assert.deepEqual(frame.layers.map((layer: { name: string }) => layer.name), ['background', 'foreground']);
  assert.equal(frame.layers[1].masked, true);
  const raw = join(dir, 'frame.rgb');
  const readback = await run(ffmpeg(), ['-hide_banner', '-loglevel', 'error', '-i', frame.path, '-frames:v', '1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', raw]);
  assert.equal(readback.code, 0, readback.stderr);
  const pixels = await readFile(raw);
  const left = (32 * 64 + 16) * 3;
  const right = (32 * 64 + 48) * 3;
  assert.ok(pixels[left]! > 200 && pixels[left + 2]! < 50, 'white mask reveals red over blue');
  assert.ok(pixels[right]! < 50 && pixels[right + 2]! > 200, 'black mask reveals the blue layer behind');

  const secretMarker = 'fixture-token-do-not-print';
  const outside = join(root, `${secretMarker}.png`);
  await writeFile(outside, await readFile(join(dir, 'foreground.png')));
  assert.equal(decide({ tool: 'read', input: { path: outside } }, ctx).kind, 'deny');
  const before = await readdir(frames);
  for (const [layer, expected] of [
    [{ ...foreground, source: `http://example.invalid/a.png?key=${secretMarker}` }, /foreground \(layers\[1\]\.source\): only https urls/],
    [{ ...foreground, source: outside }, /foreground \(layers\[1\]\.source\): refused by policy: the file is outside the allowed reads/],
    [{ ...foreground, source: 'invalid.png' }, /foreground \(layers\[1\]\.source\): the picture cannot be decoded/],
    [{ ...foreground, mask: 'small.png' }, /foreground \(layers\[1\]\.mask\): mask is 32x32; expected 64x64/],
  ] as const) {
    const failed = await compose(layer);
    assert.equal(failed.ok, false, failed.text);
    assert.match(failed.text, /^ERROR: compose_frame:/);
    assert.match(failed.text, expected);
    assert.ok(!failed.text.includes(root) && !failed.text.includes(secretMarker), failed.text);
    assert.deepEqual(await readdir(frames), before);
  }

  const checked = await host.call('check_frame', { image: frame.path, composite: frame.path, aspect_ratio: '1:1' }, ctx);
  assert.equal(checked.ok, true, checked.text);
  assert.deepEqual(JSON.parse(checked.text).problems.map((problem: { code: string }) => problem.code), ['unchanged']);
  assert.deepEqual(await host.call('check_frame', { image: 'invalid.png' }, ctx), {
    ok: false, text: 'ERROR: check_frame: image: the picture cannot be decoded',
  });
});

test('the Copilot allow-list: read-only and host tools in, shell / writes / git / delegates out, MCP decided elsewhere', () => {
  for (const t of ['read', 'grep', 'done', 'plan', 'put_file', 'senka_list_sessions', 'senka_status', 'mcp__app__list_assets']) assert.equal(copilotToolAllowed(t), true, t);
  for (const t of ['bash', 'powershell', 'write', 'edit', 'remove', 'submit_merge', 'delegate', 'adopt', 'create_skill', 'bg_start', 'senka_send', 'senka_start', 'senka_stop', 'senka_fanout', 'click', 'type']) {
    assert.equal(copilotToolAllowed(t), false, t);
  }
  const v = decide({ tool: 'bash', input: { command: 'echo hi' } }, { workDir: tmpdir(), scope: [], copilot: true } as never);
  assert.equal(v.kind, 'deny');
});

test('an owner\'s Copilot turn is offered put_file, senka_list_sessions and senka_status and the owner\'s MCP tools; a member\'s turn (actorUserId) gets none of them (two-way talk, part 3)', async () => {
  const seen: string[][] = [];
  const provider: Provider = {
    id: 'claude',
    capabilities: ['shell', 'write', 'judgement'],
    async send(_m: readonly Message[], tools: readonly ToolDefinition[]): Promise<Turn> {
      seen.push(tools.map((t) => t.name));
      return { text: 'ok', toolCalls: [], stop: 'end' };
    },
  };
  const tool = (server: string, name: string) => ({ server, bareName: name, name: `mcp__${server}__${name}`, description: `${server}'s ${name}`, parameters: { type: 'object', properties: {} } });
  const registry = {
    tools: [tool('app', 'list_assets'), tool('app', 'upload_asset')],
    connected: ['app'],
    failed: [],
    call: () => Promise.reject(new Error('not called')),
    retryFailed: () => Promise.resolve(),
    visibleTo(owner: boolean) {
      return owner ? this : { ...this, tools: [] };
    },
    close: () => Promise.resolve(),
  };
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-copilot-host-'));
  const daemon = new Daemon({
    port: 0,
    stateRoot,
    providers: [provider],
    system: 't',
    judgeWaitMs: 0,
    mcpRoster: { registryFor: () => Promise.resolve(registry), close: () => Promise.resolve() },
  } as never);
  const { close } = await daemon.start();
  const store = (daemon as unknown as { store: { create: (...a: unknown[]) => Promise<string> } }).store;
  try {
    const sid = await store.create('copilot', stateRoot, [], false, false, false);
    await daemon.send(sid, 'what runs in Senka now? upload this file', 'claude', 'owner', undefined, undefined, 'copilot');
    const owner = seen[seen.length - 1] ?? [];
    for (const t of ['put_file', 'compose_frame', 'check_frame', 'senka_list_sessions', 'senka_status', 'mcp__app__upload_asset']) assert.ok(owner.includes(t), `${t} missing on the owner's turn: ${owner.join(',')}`);
    for (const t of ['bash', 'write', 'edit', 'delegate', 'senka_send', 'senka_start']) assert.ok(!owner.includes(t), `${t} on the owner's Copilot turn`);

    // The session tools really answer, through the daemon's own routes, as the owner.
    const host = (daemon as unknown as { copilotHostTools: () => ReturnType<typeof hostToolsFor> }).copilotHostTools();
    const listed = await host.call('senka_list_sessions', {}, { workDir: stateRoot, scope: [] } as never);
    assert.equal(listed.ok, true, listed.text);
    assert.match(listed.text, new RegExp(sid));
    const status = await host.call('senka_status', { session: sid }, { workDir: stateRoot, scope: [] } as never);
    assert.equal(status.ok, true, status.text);
    assert.match(status.text, /"state":"(done|idle)"/);

    await daemon.send(sid, 'what runs in Senka now?', 'claude', 'owner', undefined, undefined, 'copilot', undefined, undefined, { actorUserId: 'member-1' });
    const member = seen[seen.length - 1] ?? [];
    for (const t of ['put_file', 'compose_frame', 'check_frame', 'senka_list_sessions', 'senka_status', 'mcp__app__upload_asset', 'bash']) assert.ok(!member.includes(t), `${t} on a member's turn: ${member.join(',')}`);
  } finally {
    await close();
  }
});
