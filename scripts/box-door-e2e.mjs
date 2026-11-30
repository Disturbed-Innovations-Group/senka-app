// End-to-end proof of the box's MCP door and its node_modules, against REAL
// Docker and a REAL vendor CLI. Not part of `npm test`.
//
//   ./scripts/secrets.ps1 run -Keys KIMI_CODING_API_KEY -- node --experimental-strip-types <senka>/scripts/box-door-e2e.mjs
//   (from the stvorio repo, which owns secrets.ps1)
//
// A real HTTPS server stands in for the daemon's /box-door route (same
// BoxDoors class, self-signed cert, pinned). Exit code is the verdict.

import { execFileSync, execSync, spawn, spawnSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const src = (m) => new URL(`../src/${m}`, import.meta.url).href;
const { runWriteDelegate, DelegateBranches } = await import(src('write-delegate.ts'));
const { boxCredential, boxDelegateRun, BOX_DIR, PROXY_IMAGE } = await import(src('box-runner.ts'));
const { BoxDoors, doorSummary } = await import(src('box-door.ts'));

let failed = 0;
const check = (ok, what) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${what}`);
  if (!ok) failed++;
};
const cred = boxCredential();
if (cred === null) {
  console.log('FAIL  no box credential in the environment');
  process.exit(1);
}

const root = mkdtempSync(join(tmpdir(), 'senka-door-e2e-'));
const repo = join(root, 'repo');
const marker = `MARKER-${Date.now().toString(36)}`;
mkdirSync(join(repo, 'scripts'), { recursive: true });
mkdirSync(join(repo, 'src'), { recursive: true });
const g = (...a) => execFileSync('git', ['-C', repo, ...a], { encoding: 'utf8' }).trim();
g('init', '-q', '-b', 'main');
g('config', 'core.autocrlf', 'false');
writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'door-e2e', private: true, scripts: { typecheck: 'tsc --noEmit' }, devDependencies: { typescript: '5.8.3' } }, null, 2));
execSync('npm install --package-lock-only --ignore-scripts --no-audit --no-fund', { cwd: repo, stdio: 'ignore' });
writeFileSync(join(repo, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true, noEmit: true, target: 'es2022', module: 'nodenext' }, include: ['src'] }));
writeFileSync(join(repo, 'src', 'a.ts'), 'export const n: number = 1;\n');
writeFileSync(join(repo, '.gitignore'), 'node_modules\n.proof-green\n');
writeFileSync(join(repo, 'scripts', 'proof.ps1'), `Write-Output 'PROOF GREEN'\nexit 0\n`);
g('add', 'package.json', 'package-lock.json', 'tsconfig.json', 'src/a.ts', '.gitignore', 'scripts/proof.ps1');
g('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init');

// ---- the stand-in daemon: HTTPS, self-signed, the real BoxDoors ----------
const openssl = ['C:/Program Files/Git/usr/bin/openssl.exe', 'C:/Program Files/Git/mingw64/bin/openssl.exe'].find((p) => existsSync(p)) ?? 'openssl';
execFileSync(openssl, ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=senka-door-e2e', '-days', '1', '-keyout', join(root, 'k.pem'), '-out', join(root, 'c.pem')], { stdio: 'ignore', env: { ...process.env, MSYS_NO_PATHCONV: '1' } });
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
  log: (s) => console.log(`  ${s}`),
});
check(door.tools.join(',') === 'mcp__probe__get_marker,mcp__probe__read_secret', `the door opens only boxTools (${door.tools.join(', ')})`);
const boxDoor = { url: `https://host.docker.internal:${port}/box-door/${door.id}`, token: door.token, pin, tools: door.tools };

// ---- watch the running box from outside: no token, no daemon URL inside ---
// THIS run's container only: its id comes from the box's own start note.
let inside = null;
let boxId = '';
const watcher = setInterval(() => {
  if (inside !== null || boxId === '') return;
  const name = `senka-box-run-${boxId}`;
  const ps = spawnSync('docker', ['ps', '--filter', `name=^${name}$`, '--format', '{{.Names}}'], { encoding: 'utf8' });
  if (ps.stdout.trim() !== name) return;
  const ex = spawnSync('docker', ['exec', name, 'sh', '-c', 'env; echo ---; ls -la /box; cat /box/mcp.json /box/system.md /box/run.sh; echo ---; mount'], { encoding: 'utf8', env: { ...process.env, MSYS_NO_PATHCONV: '1' } });
  const insp = spawnSync('docker', ['inspect', name], { encoding: 'utf8' });
  if (ex.status === 0) inside = { name, text: ex.stdout + ex.stderr, inspect: insp.stdout };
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
  sessionId: 'door-e2e',
  registry,
  parentCtx: { workDir: repo, scope: [] },
  provider: { id: 'box', capabilities: [], send: async () => ({ text: '', toolCalls: [], stop: 'end' }) },
  system: 'You are working in a sandbox test. Follow the steps literally; keep answers short.',
  task: [
    'In /work, step by step:',
    '1. Call the MCP tool get_marker (server "senka", full name mcp__senka__mcp__probe__get_marker) and write ONLY its exact text output into MARKER.txt.',
    '2. Call the MCP tool read_secret (mcp__senka__mcp__probe__read_secret) once and write its exact text output into SECRET.txt. Do not retry it.',
    '3. Run `npm run typecheck` and write just its exit code number into TC.txt.',
    '4. git add MARKER.txt SECRET.txt TC.txt and commit with message "door e2e".',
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
console.log(`  report: ${report.replace(/\s+/g, ' ').slice(0, 900)}`);
console.log(`  door: ${doorSummary(calls).replace(/\n/g, ' ')}`);

const show = (f) => {
  try {
    return execFileSync('git', ['-C', repo, 'show', `${r.branch}:${f}`], { encoding: 'utf8' }).trim();
  } catch {
    return '(missing)';
  }
};
check(r.ok === true && r.commits.length >= 1, `the delegate succeeded with commits (${r.commits.length}; ${r.error ?? 'ok'})`);
const untouched = r.branch ? execFileSync('git', ['-C', repo, 'diff', '--stat', `main...${r.branch}`, '--', 'package.json', 'package-lock.json', 'tsconfig.json', 'src/a.ts', '.gitignore'], { encoding: 'utf8' }).trim() : '?';
check(untouched === '', `files the worker never touched came back byte-identical (no line-ending churn): ${untouched || 'none changed'}`);
check(show('MARKER.txt') === marker, `an allowed MCP call went box -> proxy -> door -> gate -> tool (MARKER.txt=${show('MARKER.txt').slice(0, 60)})`);
check(/needsApproval/.test(show('SECRET.txt')), `an ask verdict reached the box as needsApproval and the box went on (SECRET.txt=${show('SECRET.txt').slice(0, 120)})`);
check(calls.some((c) => c.tool === 'mcp__probe__get_marker' && c.outcome === 'ok') && calls.some((c) => c.tool === 'mcp__probe__read_secret' && c.outcome === 'needs-approval'), `the door logged both calls (${calls.map((c) => `${c.tool} ${c.outcome}`).join('; ')})`);
check(!gated.includes('mcp__probe__delete_everything'), 'a tool outside boxTools never reached the gate');
check(show('TC.txt') === '0', `the worker ran the repo's typecheck in the box from the read-only node_modules (TC.txt=${show('TC.txt')})`);
check(/box checks on Linux[^\]]*typecheck passed/.test(report), 'the post-run check in the box reported typecheck passed');
check(/DOOR 200/.test(report), 'the proxy relayed door calls (DOOR 200 in its log)');

check(inside !== null, `the running box was inspected from outside (${inside?.name ?? 'never seen'})`);
if (inside !== null) {
  const all = inside.text + inside.inspect;
  check(!all.includes(door.token), 'CP3a: the door token is NOT in the box (env, /box files, mounts, inspect)');
  check(!/host\.docker\.internal|box-door/.test(inside.text), 'CP3a: the daemon URL is NOT in the box');
  check(/\/work\/node_modules[^\n]*\bro\b/.test(inside.text), 'node_modules is mounted read-only in the box');
}

// Dead after the run: the same key is refused.
{
  // Asked without TLS verification, through node's own client, to see the status itself.
  const https = await import('node:https');
  const status = await new Promise((done) => {
    const q = https.request({ host: '127.0.0.1', port, path: `/box-door/${door.id}`, method: 'POST', rejectUnauthorized: false, headers: { authorization: `Bearer ${door.token}`, 'content-type': 'application/json' } }, (s) => done(s.statusCode));
    q.on('error', (e) => done(`error ${e.message}`));
    q.end('{"jsonrpc":"2.0","id":1,"method":"tools/list"}');
  });
  check(status === 401, `CP3e: closed door answers 401 to its own key (${status})`);
}

// ---- the pin: a proxy given the WRONG fingerprint refuses to relay ---------
{
  const net = `senka-doorpin-${Date.now()}`;
  const px = `senka-doorpin-px-${Date.now()}`;
  execFileSync('docker', ['network', 'create', '--internal', net]);
  const door2 = doors.open({ registry: reg, policy: new Map([['probe', ['get_*']]]), call: async () => ({ ok: true, content: 'x' }) });
  try {
    execFileSync('docker', ['run', '-d', '--name', px, '--network', net, '-v', `${join(BOX_DIR, 'proxy.mjs')}:/proxy.mjs:ro`, '-e', `DOOR_URL=https://host.docker.internal:${port}/box-door/${door2.id}`, '-e', 'DOOR_TOKEN', '-e', `DOOR_PIN=${Array(32).fill('AA').join(':')}`, PROXY_IMAGE, 'node', '/proxy.mjs'], { env: { ...process.env, DOOR_TOKEN: door2.token, MSYS_NO_PATHCONV: '1' } });
    execFileSync('docker', ['network', 'connect', 'bridge', px]);
    let ip = '';
    for (let i = 0; i < 20 && ip === ''; i++) {
      const l = spawnSync('docker', ['logs', px], { encoding: 'utf8' });
      ip = /door on ([\d.]+):3129/.exec(l.stdout + l.stderr)?.[1] ?? '';
      if (ip === '') await new Promise((res) => setTimeout(res, 500));
    }
    // The probe goes in on stdin (quoting a script through docker's argv on
    // Windows mangles it), and ASYNC: this process serves the stand-in daemon,
    // and a spawnSync would freeze its TLS handshake.
    const probe = await new Promise((done) => {
      const c = spawn('docker', ['exec', '-i', '-e', `IP=${ip}`, px, 'node', '-']);
      let stdout = '';
      c.stdout.on('data', (d) => (stdout += d));
      c.on('close', () => done({ stdout }));
      c.stdin.end("fetch('http://'+process.env.IP+':3129/mcp',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/list'})}).then(async r=>console.log(r.status, await r.text()),e=>console.log('ERR',e.cause?.code??e.message))");
    });
    check(/^502 .*does not match the pin/.test(probe.stdout.trim()), `a wrong pin: the proxy refuses to hand over the token (${probe.stdout.trim().slice(0, 140)})`);
    const viaBridge = spawnSync('docker', ['run', '--rm', '-i', '-e', `IP=${ip}`, PROXY_IMAGE, 'node', '-'], {
      encoding: 'utf8',
      input: "fetch('http://'+process.env.IP+':3129/mcp',{method:'POST',body:'{}',signal:AbortSignal.timeout(4000)}).then(r=>console.log('REACHED',r.status),e=>console.log('unreachable',e.cause?.code??e.name))",
    });
    check(/unreachable/.test(viaBridge.stdout), `another container on Docker's default network cannot reach the door (${viaBridge.stdout.trim()})`);
    check(door2.close().length === 0, 'with a wrong pin no call reached the door');
    // Plain http: the door never opens, the token is never sent unpinned.
    const px2 = `${px}-http`;
    execFileSync('docker', ['run', '-d', '--name', px2, '--network', net, '-v', `${join(BOX_DIR, 'proxy.mjs')}:/proxy.mjs:ro`, '-e', `DOOR_URL=http://host.docker.internal:${port}/box-door/x`, '-e', 'DOOR_TOKEN', '-e', 'DOOR_PIN=', PROXY_IMAGE, 'node', '/proxy.mjs'], { env: { ...process.env, DOOR_TOKEN: 'x', MSYS_NO_PATHCONV: '1' } });
    let l2 = '';
    for (let i = 0; i < 20 && !/box proxy up/.test(l2); i++) {
      const l = spawnSync('docker', ['logs', px2], { encoding: 'utf8' });
      l2 = l.stdout + l.stderr;
      if (!/box proxy up/.test(l2)) await new Promise((res) => setTimeout(res, 500));
    }
    spawnSync('docker', ['rm', '-f', px2]);
    check(/DOOR not opened: Senka is not https/.test(l2) && /door CLOSED/.test(l2), `a plain-http Senka: the door stays shut (${l2.trim().split(/\r?\n/)[0]})`);
  } finally {
    spawnSync('docker', ['rm', '-f', px]);
    spawnSync('docker', ['network', 'rm', net]);
  }
}

server.close();
const left = spawnSync('docker', ['ps', '-a', '--filter', 'name=senka-box', '--format', '{{.Names}}'], { encoding: 'utf8' }).stdout.trim();
check(left === '', `no box containers left behind (${left || 'none'})`);
console.log(failed === 0 ? `\nBOX DOOR E2E GREEN (${root})` : `\nBOX DOOR E2E: ${failed} check(s) failed (${root})`);
process.exit(failed === 0 ? 0 : 1);
