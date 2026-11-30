// CP1 probe for TODO -257 (hand-wired, not a feature): can the Codex HEAD use
// Senka's MCP door through the proxy, with the hands having no route to it?
// Never prints a token. Run: node --experimental-strip-types scripts/probe-codex-door.mjs
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const src = (m) => new URL(`../src/${m}`, import.meta.url).href;
const { codexCredential, codexHeadConfig, BOX_DIR, PROXY_IMAGE } = await import(src('box-runner.ts'));
const { BoxDoors } = await import(src('box-door.ts'));
const IMAGE = 'senka-box:6ac09065fb31';
const env = { ...process.env, MSYS_NO_PATHCONV: '1' };
const d = (...a) => spawnSync('docker', a, { encoding: 'utf8', env });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const cred = codexCredential();
if (cred === null) throw new Error('no ChatGPT Codex login');
const root = mkdtempSync(join(tmpdir(), 'senka-codex-door-probe-'));
const marker = `MARKER-${Date.now().toString(36)}`;

// stand-in daemon: HTTPS, self-signed, pinned, the real BoxDoors
const openssl = ['C:/Program Files/Git/usr/bin/openssl.exe', 'C:/Program Files/Git/mingw64/bin/openssl.exe'].find((p) => existsSync(p)) ?? 'openssl';
execFileSync(openssl, ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=probe', '-days', '1', '-keyout', join(root, 'k.pem'), '-out', join(root, 'c.pem')], { stdio: 'ignore', env });
const cert = readFileSync(join(root, 'c.pem'));
const pin = new X509Certificate(cert).fingerprint256;
const doors = new BoxDoors();
const server = createServer({ cert, key: readFileSync(join(root, 'k.pem')) }, (req, res) => {
  const p = new URL(req.url ?? '/', 'https://x').pathname;
  if (!p.startsWith('/box-door/')) return res.writeHead(404).end();
  void doors.serve(req, res, p.slice('/box-door/'.length));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
const tool = (bare, desc) => ({ name: `mcp__probe__${bare}`, server: 'probe', bareName: bare, description: desc, parameters: { type: 'object', properties: {} } });
const reg = { tools: [tool('get_marker', 'Returns the probe marker text.')], connected: ['probe'], failed: [], call: async () => ({ text: '', images: [] }), retryFailed: async () => {}, visibleTo() { return reg; }, close: async () => {} };
const door = doors.open({ registry: reg, policy: new Map([['probe', ['get_*']]]), call: async () => ({ ok: true, content: marker }) });

const id = Date.now().toString(36);
const netA = `senka-cdp-a-${id}`, netB = `senka-cdp-b-${id}`;
const proxy = `senka-cdp-px-${id}`, hands = `senka-cdp-hands-${id}`, head = `senka-cdp-head-${id}`;
const out = {};
try {
  d('network', 'create', '--internal', netA);
  d('network', 'create', '--internal', netB);
  // proxy started on B (head-only) so the door binds there
  const px = spawnSync('docker', ['run', '-d', '--name', proxy, '--network', netB, '-v', `${join(BOX_DIR, 'proxy.mjs')}:/proxy.mjs:ro`, '-e', 'ALLOW=chatgpt.com', '-e', `DOOR_URL=https://host.docker.internal:${port}/box-door/${door.id}`, '-e', 'DOOR_TOKEN', '-e', `DOOR_PIN=${pin}`, PROXY_IMAGE, 'node', '/proxy.mjs'], { encoding: 'utf8', env: { ...env, DOOR_TOKEN: door.token } });
  if (px.status !== 0) throw new Error(`proxy: ${px.stderr}`);
  let pl = '';
  for (let i = 0; i < 40 && !/box proxy up/.test(pl); i++) { const l = d('logs', proxy); pl = l.stdout + l.stderr; await sleep(500); }
  out.proxyStart = pl.trim().split(/\r?\n/).slice(-1)[0];
  d('network', 'connect', 'bridge', proxy);
  // hands: exec-server on A only
  const work = join(root, 'work');
  execFileSync('git', ['init', '-q', '-b', 'box', work]);
  d('run', '-d', '--name', hands, '--network', netA, '--network-alias', 'hands', '-v', `${work}:/work`, IMAGE, 'codex', 'exec-server', '--listen', 'ws://0.0.0.0:7700');
  await sleep(3000);
  // hands -> door must FAIL (no route)
  const hp = spawnSync('docker', ['exec', '-i', '-e', `PX=${proxy}`, hands, 'node', '-'], { encoding: 'utf8', env, input: "fetch('http://'+process.env.PX+':3129/mcp',{method:'POST',body:'{}',signal:AbortSignal.timeout(5000)}).then(r=>console.log('REACHED',r.status),e=>console.log('NO ROUTE',e.cause?.code??e.name))" });
  out.handsToDoor = hp.stdout.trim();
  // head: B first, then A; login + config via exec stdin
  const headScript = [
    'until [ -f "$HOME/.codex/auth.json" ]; do sleep 0.2; done',
    'cd /tmp',
    `printf 'Call the MCP tool get_marker (server senka) and reply with ONLY its exact text output, then on a new line the exact names of every MCP tool you have.' | codex exec --dangerously-bypass-approvals-and-sandbox --skip-git-repo-check --json -o /tmp/last.txt - > /tmp/events.jsonl 2> /tmp/cli.log &`,
    'pid=$!; sleep 25; ps -eo pid,ppid,comm,args > /tmp/ps.txt; wait $pid; echo $? > /tmp/status; sleep 600',
  ].join('\n');
  d('run', '-d', '--name', head, '--network', netB, '-e', `HTTPS_PROXY=http://${proxy}:3128`, '-e', `NO_PROXY=hands,${proxy}`, '-e', `no_proxy=hands,${proxy}`, '-e', 'CODEX_EXEC_SERVER_URL=ws://hands:7700', IMAGE, 'bash', '-c', headScript);
  d('network', 'connect', netA, head);
  const off = ['apps', 'plugins', 'remote_plugin', 'plugin_sharing', 'skill_mcp_dependency_install', 'tool_suggest', 'browser_use', 'browser_use_external', 'browser_use_full_cdp_access', 'computer_use', 'in_app_browser', 'in_app_local_automation', 'image_generation', 'multi_agent'];
  const featuresOff = process.env.PROBE_FEATURES !== 'on';
  // "off" is EXACTLY what the box ships (codexHeadConfig); "on" is Codex's defaults plus the door.
  void off;
  // PROBE_KEEP=a,b: leave these features at Codex's default (bisecting what Codex needs).
  const keep = (process.env.PROBE_KEEP ?? '').split(',').filter(Boolean);
  let cfg = featuresOff ? codexHeadConfig({ doorUrl: `http://${proxy}:3129/mcp` }) : `[mcp_servers.senka]\nurl = "http://${proxy}:3129/mcp"\n`;
  for (const k of keep) cfg = cfg.replace(new RegExp(`^${k} = false\\n`, 'm'), '');
  out.kept = keep.join(',') || '(none)';
  out.featuresOff = featuresOff;
  const put = (path, text) => spawnSync('docker', ['exec', '-i', head, 'sh', '-c', `umask 077 && mkdir -p "$HOME/.codex" && cat > "$HOME/.codex/${path}.part" && mv "$HOME/.codex/${path}.part" "$HOME/.codex/${path}"`], { encoding: 'utf8', env, input: text });
  put('config.toml', cfg);
  put('auth.json', cred.login);
  for (let i = 0; i < 120; i++) { if (d('exec', head, 'test', '-f', '/tmp/status').status === 0) break; await sleep(2000); }
  const cat = (f) => d('exec', head, 'cat', f).stdout;
  out.status = cat('/tmp/status').trim();
  out.last = cat('/tmp/last.txt').trim();
  out.ps = cat('/tmp/ps.txt').trim();
  out.cliTail = cat('/tmp/cli.log').trim().split(/\r?\n/).filter((l) => !/^\s*$/.test(l)).slice(-12).map((l) => l.slice(0, 300)).join('\n');
  out.eventsTail = cat('/tmp/events.jsonl').trim().split(/\r?\n/).slice(-4).map((l) => l.slice(0, 400)).join('\n');
  out.mcpEvents = cat('/tmp/events.jsonl').split(/\r?\n/).filter((l) => /mcp_tool_call|"mcp/.test(l)).slice(0, 4).map((l) => l.slice(0, 400)).join('\n');
  // Where does Codex itself record the tools it was given? Machine sources only.
  out.codexHomeFiles = d('exec', head, 'sh', '-c', 'cd "$HOME/.codex" && find . -type f | grep -v auth.json | head -40').stdout.trim();
  out.appsTraces = d('exec', head, 'sh', '-c', 'cd "$HOME/.codex" && grep -rl --exclude=auth.json "mcp__codex_apps__\\|codex_apps" . 2>/dev/null | head -10').stdout.trim();
  out.top = d('top', head).stdout.trim();
  out.rolloutShape = d('exec', head, 'sh', '-c', 'f=$(find "$HOME/.codex/sessions" -name "rollout-*.jsonl" | head -1); grep -o "\\"type\\":\\"[a-z_]*\\"" "$f" | sort | uniq -c | head -20; echo ---; head -c 600 "$f" | tr -d "\\n" | cut -c1-600; echo; echo --- tools-key; grep -c "\\"tools\\"" "$f"; grep -o "\\"name\\":\\"mcp__[A-Za-z0-9_]*\\"" "$f" | sort -u | head -5').stdout.trim();
  out.proxyLog = (d('logs', proxy).stdout).split(/\r?\n/).filter((l) => /^(ALLOW|DENY|DOOR)/.test(l)).join('; ');
} finally {
  for (const c of [head, hands, proxy]) d('rm', '-f', c);
  d('network', 'rm', netA); d('network', 'rm', netB);
  const calls = door.close();
  out.doorCalls = calls.map((c) => `${c.tool} ${c.outcome}`).join('; ');
  server.close();
}
out.markerMatched = out.last?.includes(marker);
out.appsToolsListed = (out.last?.match(/mcp__codex_apps__/g) ?? []).length;
out.toolNamesListed = (out.last ?? '').split(/\r?\n/).filter((l) => /mcp__/.test(l)).length;
out.lastAnswer = (out.last ?? '').slice(0, 600);
delete out.last;
for (const [k, v] of Object.entries(out)) console.log(`== ${k}\n${v}`);
