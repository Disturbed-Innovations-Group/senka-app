/**
 * The agy gate's one file-read exception, and parseAgy's check of it. The
 * gate is the only guard on agy's reads since 2026-10-02 (agy.ts header), so
 * every way it could let something through is held here.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, realpathSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { decide, isListedMedia } from './agy-gate-lib.mjs';
import { AGY_SETTINGS, parseAgy } from './agy.ts';
import { freshMediaMissed, mediaRetryNote, renderAgyPrompt } from './cli-provider.ts';

const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'gate-media-')));
const listed = join(dir, 'media-1.png');
const sibling = join(dir, 'secret.txt');
mkdirSync(join(dir, 'sub'));
writeFileSync(listed, 'png');
writeFileSync(sibling, 'secret');
const env = JSON.stringify([listed]);
const view = (path: unknown) => JSON.stringify({ toolCall: { name: 'view_file', args: { AbsolutePath: path } } });

test('view_file on the exact listed file is allowed', () => {
  assert.equal(decide(view(listed), env).ok, true);
  // Case and separators are the filesystem's, not the string's.
  assert.equal(decide(view(listed.toUpperCase()), env).ok, true);
  assert.equal(decide(view(listed.replace(/\\/g, '/')), env).ok, true);
});

test('a sibling, a traversal and a directory are denied', () => {
  assert.equal(decide(view(sibling), env).ok, false);
  assert.equal(decide(view(`${dir}\\sub\\..\\secret.txt`), env).ok, false);
  assert.equal(decide(view(dir), env).ok, false);
  // Even a traversal that would land ON the listed file: `..` is never resolved.
  assert.equal(decide(view(`${dir}\\sub\\..\\media-1.png`), env).ok, false);
});

test('UNC, device and relative paths are refused before the filesystem is touched', () => {
  // Resolving \\host\share opens an SMB connection and sends the NTLM hash.
  for (const p of ['\\\\attacker.example\\s\\a.png', '\\\\?\\C:\\x.png', '\\\\.\\C:\\x.png', 'media-1.png', 'C:media-1.png', '/c/x.png']) {
    assert.equal(decide(view(p), JSON.stringify([p])).ok, false, p);
  }
  // A list that names one is not a list at all.
  assert.equal(decide(view(listed), JSON.stringify([listed, '\\\\host\\s\\x'])).ok, false);
});

test('view_file with any argument beyond its known ones is denied', () => {
  const raw = JSON.stringify({ toolCall: { name: 'view_file', args: { AbsolutePath: listed, Path: sibling } } });
  assert.equal(decide(raw, env).ok, false);
  const known = JSON.stringify({ toolCall: { name: 'view_file', args: { AbsolutePath: listed, toolAction: 'Viewing', toolSummary: 'View image' } } });
  assert.equal(decide(known, env).ok, true);
});

test('a listed path that is now a link is refused', (t) => {
  const link = join(dir, 'media-9.png');
  try {
    symlinkSync(sibling, link);
  } catch {
    return t.skip('creating a symlink needs a privilege this machine does not grant');
  }
  assert.equal(decide(view(link), JSON.stringify([link])).ok, false);
});

test('no media list, an empty one, or garbage: every read denied', () => {
  for (const e of [undefined, '', '[]', 'not json', '{"a":1}', 'null', '[1,2]']) {
    assert.equal(decide(view(listed), e).ok, false, String(e));
  }
});

test('a missing path, a non-string path, and a path that does not exist are denied', () => {
  assert.equal(decide(view(undefined), env).ok, false);
  assert.equal(decide(view(42), env).ok, false);
  assert.equal(decide(view(join(dir, 'gone.png')), JSON.stringify([join(dir, 'gone.png')])).ok, false);
  assert.equal(isListedMedia(listed, JSON.stringify([join(dir, 'gone.png')])), false);
  assert.equal(isListedMedia(dir, JSON.stringify([dir])), false, 'a listed directory is not a file');
});

test('only view_file gets the exception: read_file, run_command and the rest stay denied on the listed path', () => {
  // Every reading tool agy 1.2.x lists (its init event, 2026-10-02): with
  // `deny read_file(*)` gone these are refused by this hook alone.
  for (const name of ['read_file', 'run_command', 'list_dir', 'grep_search', 'find_by_name', 'sed_file', 'read_resource', 'read_url_content', 'search_web', 'notebook_execution', 'execute_browser_javascript']) {
    const raw = JSON.stringify({ toolCall: { name, args: { AbsolutePath: listed } } });
    assert.equal(decide(raw, env).ok, false, name);
  }
});

test('vendor web tools cannot execute directly, while Senka’s fetch and web_search go through MCP', () => {
  for (const [name, tool] of [['read_url_content', 'fetch'], ['search_web', 'web_search']]) {
    assert.equal(decide(JSON.stringify({ toolCall: { name, args: {} } }), env).ok, false);
    assert.equal(decide(JSON.stringify({ toolCall: { name: 'call_mcp_tool', args: { ServerName: 'senka', ToolName: tool } } }), env).ok, true);
  }
});

test('senka MCP calls still pass; malformed payloads are denied', () => {
  assert.equal(decide(JSON.stringify({ toolCall: { name: 'call_mcp_tool', args: { ServerName: 'senka' } } }), env).ok, true);
  for (const raw of ['', 'x', 'null', '{"toolCall":null}', '{"toolCall":"view_file"}']) assert.equal(decide(raw, env).ok, false, raw);
});

test('the hook script itself, run as agy runs it, allows the listed file and denies the sibling', () => {
  const gate = join(dirname(fileURLToPath(import.meta.url)), 'agy-gate.mjs');
  const log = join(dir, 'gate.jsonl');
  const run = (path: string) =>
    JSON.parse(spawnSync(process.execPath, [gate], { input: view(path), encoding: 'utf8', env: { ...process.env, SENKA_AGY_MEDIA: env, SENKA_AGY_GATE_LOG: log } }).stdout) as { decision: string };
  assert.equal(run(listed).decision, 'allow');
  assert.equal(run(sibling).decision, 'deny');
  const noEnv = spawnSync(process.execPath, [gate], { input: view(listed), encoding: 'utf8', env: { ...process.env, SENKA_AGY_MEDIA: '' } });
  assert.equal(JSON.parse(noEnv.stdout).decision, 'deny');
});

test('settings no longer deny reads (the hook guards them) and still deny writes, URLs and commands', () => {
  assert.deepEqual([...AGY_SETTINGS.permissions.deny], ['write_file(*)', 'read_url(*)', 'execute_url(*)', 'command(*)', 'unsandboxed(*)']);
});

// ------------------------------------------------------------- parseAgy

const init = JSON.stringify({ event: 'init', init: { model: 'gemini-3.1-pro-low' } });
const result = JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'green orange' } });
const viewStep = (path: string, state = 'DONE') =>
  JSON.stringify({ event: 'step_update', step_update: { step_index: 2, step_type: 'tool', tool_name: 'view_file', state, tool_info: { parameters: { AbsolutePath: path } } } });
const allowLog = (path: string) => `${JSON.stringify({ name: 'view_file', server: '', path, decision: 'allow' })}\n`;

test('parseAgy accepts a view_file of a listed file with its logged allow', () => {
  const r = parseAgy([init, viewStep(listed), result].join('\n'), '', allowLog(listed), [listed]);
  assert.equal(r.text, 'green orange');
});

test('parseAgy refuses a view_file outside the list, even with an allow logged for it', () => {
  assert.throws(() => parseAgy([init, viewStep(sibling), result].join('\n'), '', allowLog(sibling), [listed]), /not one of this step's media files/);
});

test('parseAgy refuses a listed view_file with no logged allow', () => {
  const denyLog = `${JSON.stringify({ name: 'view_file', server: '', path: listed, decision: 'deny' })}\n`;
  assert.throws(() => parseAgy([init, viewStep(listed), result].join('\n'), '', denyLog, [listed]), /no logged gate allow/);
});

test('parseAgy with no media refuses any view_file that ran', () => {
  assert.throws(() => parseAgy([init, viewStep(listed), result].join('\n'), '', allowLog(listed)), /not one of this step's media files/);
});

test('the 8.3 short form Senka listed is accepted by the gate and by parseAgy, as the same file', async () => {
  const { shortForms } = await import('./cli-provider.ts');
  const [short] = await shortForms([listed]);
  if (short === undefined || short.toLowerCase() === listed.toLowerCase()) {
    // Not every volume generates 8.3 names; then the form is just the path.
    assert.equal(short?.toLowerCase(), listed.toLowerCase());
    return;
  }
  const both = JSON.stringify([listed, short]);
  assert.equal(decide(view(short), both).ok, true, 'short form listed -> allowed');
  assert.equal(decide(view(short), JSON.stringify([listed])).ok, false, 'not listed -> denied: the hook never expands names itself');
  const r = parseAgy([init, viewStep(short), result].join('\n'), '', allowLog(short), [listed], [[listed, short]]);
  assert.equal(r.unviewed, undefined, 'opened under its short name counts as opened');
});

test('a short form of the tmp root is computed by Senka when one exists', async () => {
  const { shortForms } = await import('./cli-provider.ts');
  const out = await shortForms([listed, sibling]);
  assert.equal(out.length, 2);
});

test('parseAgy reports listed media the model never opened', () => {
  const other = join(dir, 'media-2.mp4');
  const r = parseAgy([init, viewStep(listed), result].join('\n'), '', allowLog(listed), [listed, other]);
  assert.deepEqual(r.unviewed, [other]);
});

test('an allowed view_file that agy could not open is a note, not a fatal bypass', () => {
  const failed = JSON.stringify({ event: 'step_update', step_update: { step_index: 2, step_type: 'tool', tool_name: 'view_file', state: 'ERROR', tool_info: { parameters: { AbsolutePath: listed }, error: { message: 'unsupported codec' } } } });
  const r = parseAgy([init, failed, result].join('\n'), '', allowLog(listed), [listed]);
  assert.deepEqual(r.mediaErrors, [`${listed}: unsupported codec`]);
  assert.deepEqual(r.unviewed, [listed]);
});

test('only media of the turn being answered must be opened; older ones may be skipped', () => {
  const msgs = [
    { role: 'user' as const, content: 'old', images: [{ mime: 'image/png', base64: '' }] },
    { role: 'assistant' as const, content: 'seen' },
    { role: 'user' as const, content: 'new', images: [{ mime: 'image/png', base64: '' }, { mime: 'video/mp4', base64: '' }] },
  ];
  assert.deepEqual(freshMediaMissed(msgs, ['C:\\t\\media-1.png', 'C:\\t\\media-3.mp4']), [3]);
  assert.deepEqual(freshMediaMissed(msgs, ['C:\\t\\media-1.png']), []);
  assert.match(mediaRetryNote([3], []), /you answered without opening attached media 3/);
});

// ------------------------------------------------------------- the prompt

test('the agy prompt names each media file and tells the model to open it', () => {
  const p = renderAgyPrompt('sys', [
    { role: 'user', content: 'look', images: [{ mime: 'image/png', base64: '' }, { mime: 'video/mp4', base64: '' }] },
    { role: 'tool', toolCallId: 'c1', content: 'shot', images: [{ mime: 'image/png', base64: '' }] },
  ], ['C:\\a\\media-1.png', 'C:\\a\\media-2.mp4', 'C:\\a\\media-3.png']);
  assert.match(p, /\[user\] \[attached: image 1 at C:\\a\\media-1\.png; video 2 at C:\\a\\media-2\.mp4 -- open each with your view_file tool/);
  assert.match(p, /\[tool result for call c1\] \[attached: image 3 at C:\\a\\media-3\.png/);
  assert.doesNotMatch(p, /you cannot see images on this worker/);
});

test('an attachment with no file is said, not hidden', () => {
  const p = renderAgyPrompt('sys', [{ role: 'user', content: 'look', images: [{ mime: 'image/png', base64: '' }] }]);
  assert.match(p, /\[1 attachment\(s\) could not be given to you on this worker; you cannot see them/);
});
