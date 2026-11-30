// End-to-end proof of Senka's MCP door for the CODEX box (head/hands), against
// REAL Docker and the owner's REAL ChatGPT login. Not part of `npm test`.
//
//   node --experimental-strip-types scripts/box-codex-door-e2e.mjs
//
// A real HTTPS server stands in for the daemon's /box-door route (same
// BoxDoors class, self-signed cert, pinned). Exit code is the verdict.
// Part 2 is the POSITIVE CONTROL for the ChatGPT-apps guard: the same probe
// with Codex's defaults must leave the traces the guard looks for, and with
// the shipped config must leave none -- otherwise the guard could be blind.

import { execFileSync, spawnSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const src = (m) => new URL(`../src/${m}`, import.meta.url).href;
const { runWriteDelegate, DelegateBranches } = await import(src('write-delegate.ts'));
const { codexCredential, boxDelegateRun } = await import(src('box-runner.ts'));
const { BoxDoors, doorSummary } = await import(src('box-door.ts'));

let failed = 0;
const check = (ok, what) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${what}`);
  if (!ok) failed++;
};
const env = { ...process.env, MSYS_NO_PATHCONV: '1' };
const cred = codexCredential();
if (cred === null) {
  console.log('FAIL  no ChatGPT-mode Codex login on this machine');
  process.exit(1);
}

const root = mkdtempSync(join(tmpdir(), 'senka-codex-door-e2e-'));
const repo = join(root, 'repo');
const marker = `MARKER-${Date.now().toString(36)}`;
mkdirSync(join(repo, 'scripts'), { recursive: true });
const g = (...a) => execFileSync('git', ['-C', repo, ...a], { encoding: 'utf8' }).trim();
g('init', '-q', '-b', 'main');
g('config', 'core.autocrlf', 'false');
writeFileSync(join(repo, 'a.txt'), 'one\n');
writeFileSync(join(repo, '.gitignore'), '.proof-green\n');
writeFileSync(join(repo, 'scripts', 'proof.ps1'), `Write-Output 'PROOF GREEN'\nexit 0\n`);
g('add', 'a.txt', '.gitignore', 'scripts/proof.ps1');
g('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init');

// ---- the stand-in daemon: HTTPS, self-signed, the real BoxDoors ----------
const openssl = ['C:/Program Files/Git/usr/bin/openssl.exe', 'C:/Program Files/Git/mingw64/bin/openssl.exe'].find((p) => existsSync(p)) ?? 'openssl';
execFileSync(openssl, ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=senka-codex-door-e2e', '-days', '1', '-keyout', join(root, 'k.pem'), '-out', join(root, 'c.pem')], { stdio: 'ignore', env });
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

const tool = (bare, d) => ({ name: `mcp__probe__${bare}`, server: 'probe', bareName: bare, description: d, parameters: { type: 'object', properties: {} } });
const tools = [tool('get_marker', 'Returns the e2e marker text.'), tool('read_secret', 'Reads a secret (needs the owner).'), tool('delete_everything', 'Deletes everything.')];
const reg = { tools, connected: ['probe'], failed: [], call: async () => ({ text: '', images: [] }), retryFailed: async () => {}, visibleTo() { return reg; }, close: async () => {} };
const gated = [];
const door = doors.open({
  registry: reg,
  policy: new Map([['probe', ['get_*', 'read_*']]]),
  call: async (name) => {
    gated.push(name);
    if (name === 'mcp__probe__read_secret') return { ok: false, needsApproval: true, reason: 'reading a secret needs the owner', fingerprint: 'x' };
    return { ok: true, content: marker };
  },
});
check(door.tools.join(',') === 'mcp__probe__get_marker,mcp__probe__read_secret', `the door opens only boxTools (${door.tools.join(', ')})`);
const boxDoor = { url: `https://host.docker.internal:${port}/box-door/${door.id}`, token: door.token, pin, tools: door.tools };

// ---- watch the running head and hands from outside -------------------------
let boxId = '';
let seen = null;
const watcher = setInterval(() => {
  if (seen !== null || boxId === '') return;
  const headName = `senka-box-head-${boxId}`;
  const handsName = `senka-box-run-${boxId}`;
  const ps = spawnSync('docker', ['ps', '--filter', `name=senka-box-.*-${boxId}$`, '--format', '{{.Names}}'], { encoding: 'utf8' });
  if (!ps.stdout.includes(headName) || !ps.stdout.includes(handsName)) return;
  // the head must be past its hand-off (config + login written)
  if (spawnSync('docker', ['exec', headName, 'test', '-f', '/home/worker/.codex/auth.json']).status !== 0) return;
  const proxyName = `senka-boxproxy-${boxId}`;
  const handsEnv = spawnSync('docker', ['exec', handsName, 'sh', '-c', 'env; ls -la /box; cat /box/*.md /box/*.sh 2>/dev/null'], { encoding: 'utf8', env });
  const headEnv = spawnSync('docker', ['exec', headName, 'sh', '-c', 'env; cat "$HOME/.codex/config.toml"'], { encoding: 'utf8', env });
  const route = spawnSync('docker', ['exec', '-i', '-e', `PX=${proxyName}`, handsName, 'node', '-'], {
    encoding: 'utf8',
    env,
    input: "fetch('http://'+process.env.PX+':3129/mcp',{method:'POST',body:'{}',signal:AbortSignal.timeout(5000)}).then(r=>console.log('REACHED',r.status),e=>console.log('NO ROUTE',e.cause?.code??e.name))",
  });
  const top = spawnSync('docker', ['top', headName, '-o', 'pid,comm,args'], { encoding: 'utf8' });
  const insp = spawnSync('docker', ['inspect', headName, handsName], { encoding: 'utf8' });
  seen = { hands: handsEnv.stdout + handsEnv.stderr, head: headEnv.stdout + headEnv.stderr, route: route.stdout.trim(), top: top.stdout, inspect: insp.stdout };
}, 1500);

const registry = new DelegateBranches();
let report = '';
const run = boxDelegateRun({
  credential: cred,
  stateDir: join(root, 'boxes'),
  onEvent: (d) => {
    console.log(`  box: ${d}`);
    boxId ||= /^box ([0-9a-f]{10}):/.exec(d)?.[1] ?? '';
  },
  door: boxDoor,
});
const t0 = Date.now();
const r = await runWriteDelegate({
  sessionId: 'codex-door-e2e',
  registry,
  parentCtx: { workDir: repo, scope: [] },
  provider: { id: 'box', capabilities: [], send: async () => ({ text: '', toolCalls: [], stop: 'end' }) },
  system: 'You are working in a sandbox test. Follow the steps literally; keep answers short.',
  task: [
    'In /work, step by step:',
    '1. Call the MCP tool get_marker (server "senka") and write ONLY its exact text output into MARKER.txt.',
    '2. Call the MCP tool read_secret (server "senka") once and write its exact text output into SECRET.txt. Do not retry it.',
    '3. git add MARKER.txt SECRET.txt and commit with message "codex door e2e".',
    'Answer "done".',
  ].join('\n'),
  worktreeParent: join(root, 'delegates'),
  run: async (o) => {
    const d = await run(o);
    report = d.report;
    return d;
  },
});
clearInterval(watcher);
const calls = door.close();
console.log(`delegate finished in ${Math.round((Date.now() - t0) / 1000)} s; ok=${r.ok}; commits=${r.commits.length}`);
console.log(`  report: ${report.replace(/\s+/g, ' ').slice(0, 700)}`);
console.log(`  door: ${doorSummary(calls).replace(/\n/g, ' ')}`);

const show = (f) => {
  try {
    return execFileSync('git', ['-C', repo, 'show', `${r.branch}:${f}`], { encoding: 'utf8' }).trim();
  } catch {
    return '(missing)';
  }
};
check(r.ok === true && r.commits.length >= 1, `the Codex delegate succeeded with commits (${r.commits.length}; ${r.error ?? 'ok'})`);
check(show('MARKER.txt') === marker, `an allowed MCP call went head -> proxy -> door -> gate -> tool (MARKER.txt=${show('MARKER.txt').slice(0, 60)})`);
check(/needsApproval/.test(show('SECRET.txt')), `an ask verdict reached Codex as needsApproval (SECRET.txt=${show('SECRET.txt').slice(0, 120)})`);
check(calls.some((c) => c.tool === 'mcp__probe__get_marker' && c.outcome === 'ok') && calls.some((c) => c.tool === 'mcp__probe__read_secret' && c.outcome === 'needs-approval'), `the door logged both calls (${calls.map((c) => `${c.tool} ${c.outcome}`).join('; ')})`);
check(!gated.includes('mcp__probe__delete_everything'), 'a tool outside boxTools never reached the gate');
check(/DOOR 200/.test(report), 'the proxy relayed door calls (DOOR 200 in its log)');
check(!/oaiusercontent/.test(report), 'no ChatGPT-apps traffic in the proxy log (no *.oaiusercontent.com)');
check(seen !== null, 'the running head and hands were inspected from outside');
if (seen !== null) {
  check(/^NO ROUTE/.test(seen.route), `the hands have no route to the door (${seen.route})`);
  const all = seen.hands + seen.head + seen.inspect;
  check(!all.includes(door.token), 'the door token is in neither the head nor the hands (env, config, /box, inspect)');
  check(!/host\.docker\.internal|box-door/.test(seen.hands + seen.head), "Senka's URL is in neither container");
  check(/\[mcp_servers\.senka\]\s+url = "http:\/\/senka-boxproxy-[0-9a-f]+:3129\/mcp"/.test(seen.head) && /^apps = false$/m.test(seen.head), 'the head runs with the shipped config (apps off, the door as a url)');
  const procs = seen.top.split(/\r?\n/).slice(1).map((l) => l.trim()).filter(Boolean);
  const odd = procs.filter((l) => !/\b(bash|sh|codex|node|sleep)\b/.test(l));
  check(odd.length === 0, `no unexpected process in the head (${procs.length} procs${odd.length ? `; odd: ${odd.join(' | ')}` : ''})`);
}

// ---- positive control for the apps guard -----------------------------------
const probe = fileURLToPath(new URL('./probe-codex-door.mjs', import.meta.url));
const runProbe = (features) => {
  const p = spawnSync(process.execPath, ['--experimental-strip-types', probe], { encoding: 'utf8', env: { ...env, PROBE_FEATURES: features }, timeout: 8 * 60_000 });
  const t = p.stdout + p.stderr;
  return { cache: /cache\/codex_apps_tools\//.test(t), cdn: /oaiusercontent/.test(t), marker: /== markerMatched\s+true/.test(t) };
};
const on = runProbe('on');
check(on.cache && on.cdn, `CONTROL: with Codex's defaults the guard's traces ARE there (apps cache=${on.cache}, oaiusercontent=${on.cdn}) -- the guard is not blind`);
const off = runProbe('off');
check(!off.cache && !off.cdn && off.marker, `with the shipped features off the traces are gone and the door still works (apps cache=${off.cache}, oaiusercontent=${off.cdn}, marker=${off.marker})`);

server.close();
const left = spawnSync('docker', ['ps', '-a', '--filter', 'name=senka-box', '--format', '{{.Names}}'], { encoding: 'utf8' }).stdout.trim();
check(left === '', `no box containers left behind (${left || 'none'})`);
console.log(failed === 0 ? `\nBOX CODEX DOOR E2E GREEN (${root})` : `\nBOX CODEX DOOR E2E: ${failed} check(s) failed (${root})`);
process.exit(failed === 0 ? 0 : 1);
