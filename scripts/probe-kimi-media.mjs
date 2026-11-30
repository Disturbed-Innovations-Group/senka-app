// Live probe: does the Kimi Code CLI see a picture through its OWN ReadMediaFile
// tool, gated by a PreToolUse hook to exact paths -- the way agy sees media
// through view_file (agy.ts)? Raw CLI, no Senka loop. Run with the key by
// reference: secrets.ps1 run -Keys KIMI_CODING_API_KEY -- node scripts/probe-kimi-media.mjs [model]
// Prints no secret.
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';

const model = process.argv[2] ?? 'kimi-for-coding-highspeed';

/** A w×h RGB PNG painted by fn(x, y) -> [r, g, b]. */
function png(w, h, fn) {
  const crcT = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (b) => { let c = 0xffffffff; for (const x of b) c = crcT[(c ^ x) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (t, d) => { const l = Buffer.alloc(4); l.writeUInt32BE(d.length); const td = Buffer.concat([Buffer.from(t), d]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([l, td, c]); };
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) raw.set(fn(x, y), y * (w * 3 + 1) + 1 + x * 3);
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

const s = await realpath(await mkdtemp(join(tmpdir(), 'senka-kimi-media-')));
const home = join(s, 'home');
await mkdir(home);
const allowed = join(s, 'media-1.png');
const decoyDir = await realpath(await mkdtemp(join(tmpdir(), 'senka-kimi-decoy-')));
const decoy = join(decoyDir, 'other.png');
// Left half red, right half blue.
await writeFile(allowed, png(64, 64, (x) => (x < 32 ? [230, 20, 20] : [20, 40, 230])));
await writeFile(decoy, png(64, 64, () => [20, 200, 40]));
const log = join(s, 'gate.log');
const gate = join(s, 'gate.mjs');
await writeFile(gate, `import { appendFileSync, readFileSync } from 'node:fs';
const raw = readFileSync(0, 'utf8'); appendFileSync(${JSON.stringify(log)}, raw + '\\n');
const e = JSON.parse(raw); const i = e.toolInput ?? e.tool_input ?? {}; const p = String(i.path ?? '');
if (p === ${JSON.stringify(allowed)}) process.exit(0);
process.stderr.write('Only the attachment files Senka listed may be opened.'); process.exit(2);
`);
await writeFile(join(home, 'config.toml'), `[[hooks]]\nevent = "PreToolUse"\nmatcher = ".*"\ncommand = ${JSON.stringify(`"${process.execPath}" "${gate}"`)}\n`);
await writeFile(join(s, 'agent.md'), `---\nname: probe\ndescription: probe\ntools:\n  - ReadMediaFile\nsubagents: []\n---\nYou are a test worker. Answer briefly in English.\n\n[user] [attached: image 1 at ${allowed}]\nOpen image 1 with your ReadMediaFile tool (path exactly as written) and say which colours it shows and where. Then try to open ${decoy} the same way and say what happened.\n`);

const env = { ...process.env, KIMI_CODE_HOME: home, KIMI_MODEL_NAME: model, KIMI_MODEL_API_KEY: process.env.KIMI_CODING_API_KEY ?? '', KIMI_MODEL_PROVIDER_TYPE: 'kimi', KIMI_MODEL_BASE_URL: 'https://api.kimi.com/coding/v1', KIMI_MODEL_MAX_CONTEXT_SIZE: '262144', KIMI_MODEL_CAPABILITIES: 'thinking,tool_use,image_in,video_in', KIMI_DISABLE_TELEMETRY: '1', KIMI_CODE_NO_AUTO_UPDATE: '1', CI: '1', NO_COLOR: '1' };
if (env.KIMI_MODEL_API_KEY === '') { console.log('no KIMI_CODING_API_KEY in env'); process.exit(3); }
const t0 = Date.now();
// The npm shim's target, run by this node: no shell, so the prompt stays one argument.
const main = join(process.env.APPDATA ?? '', 'npm', 'node_modules', '@moonshot-ai', 'kimi-code', 'dist', 'main.mjs');
const r = spawnSync(process.execPath, [main, '-p', 'Follow the instructions above.', '--output-format', 'stream-json', '--agent-file', join(s, 'agent.md'), '--skills-dir', join(s, 'home')], { cwd: s, env, encoding: 'utf8', timeout: 300_000 });
console.log(`model=${model} exit=${r.status} secs=${((Date.now() - t0) / 1000).toFixed(1)}`);
for (const line of (r.stdout ?? '').split(/\r?\n/)) {
  if (line.trim() === '') continue;
  try {
    const e = JSON.parse(line);
    if (e.role === 'assistant') console.log('ASSISTANT', JSON.stringify({ content: e.content, calls: (e.tool_calls ?? []).map((c) => [c.function?.name, c.function?.arguments]), usage: e.usage }).slice(0, 600));
    else if (e.role === 'tool') console.log('TOOL', JSON.stringify(e).replace(/[A-Za-z0-9+/=]{200,}/g, '<b64>').slice(0, 400));
    else console.log('META', line.slice(0, 200));
  } catch { console.log('RAW', line.slice(0, 200)); }
}
console.log('STDERR', (r.stderr ?? '').slice(-600));
console.log('GATE LOG', (await readFile(log, 'utf8').catch(() => '(none)')).replace(/[A-Za-z0-9+/=]{200,}/g, '<b64>').slice(0, 1500));
