// A check's share on another computer the owner enabled.
//
// The owner's rule (2026-11-24, replacing the one of 2026-11-20): a check a
// session starts may go to the owner's second PC, to the rented server
// (2 checks at once, 50% of it, scripts/check.mjs runOnServer) or to the
// Linux box on this PC -- never to Fly, which stays a reserve for the merge
// queue's whole-suite proof (~/.claude/bin/remote-run.ps1). This client speaks
// the worker protocol (cloud/verify/worker.mjs: /health, /haves, /run) and
// reaches only a computer the owner enabled in Settings > Computers, through an ssh
// tunnel with the owner's own key -- no open port, no secret, and ssh itself
// refuses a host whose key changed. Busy, unreachable, a machine that is not
// the one that was approved, first contact: all "not available", never a
// verdict on the code -- the caller runs that part on this computer instead.
//
// Nothing is installed or changed on the second computer: the worker already
// there takes one job at a time, and the job's own command caps itself.
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { copyFileSync, createReadStream, existsSync, rmSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

/** A git command in `root`: its exit code and its stdout, trimmed. */
function git(root, args, env) {
  const r = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', env: env ?? process.env, windowsHide: true });
  return { code: r.status ?? 1, out: (r.stdout ?? '').trim(), err: (r.stderr ?? '').trim() };
}

/** The repository's name on the worker: the origin's, so every worktree shares one mirror there. */
export function repoKey(root) {
  const url = git(root, ['remote', 'get-url', 'origin']);
  const name = url.code === 0 && url.out !== '' ? basename(url.out.replace(/[\\/]+$/, '')).replace(/\.git$/i, '') : basename(root);
  return name.replace(/[^A-Za-z0-9._-]/g, '-');
}

/**
 * The working tree as a commit nobody else sees: staged, unstaged and
 * untracked files, parent HEAD. Built on a copy of the index, so the real one
 * and the branch are untouched. Returns the sha, or { error }.
 */
export function snapshotCommit(root) {
  const idx = join(tmpdir(), `check-snap-${randomBytes(5).toString('hex')}.idx`);
  try {
    const real = git(root, ['rev-parse', '--path-format=absolute', '--git-path', 'index']);
    // From the REAL index: on Windows the executable bit lives only there.
    if (real.code === 0 && real.out !== '' && existsSync(real.out)) copyFileSync(real.out, idx);
    const env = { ...process.env, GIT_INDEX_FILE: idx };
    if (!existsSync(idx) && git(root, ['read-tree', 'HEAD'], env).code !== 0) return { error: 'read-tree HEAD failed' };
    const add = git(root, ['add', '--all', '--', '.'], env);
    if (add.code !== 0) return { error: `staging the snapshot failed: ${add.err.slice(-200)}` };
    const tree = git(root, ['write-tree'], env);
    if (tree.code !== 0 || tree.out === '') return { error: 'write-tree of the snapshot failed' };
    const c = git(root, ['-c', 'user.name=senka-check', '-c', 'user.email=senka-check@localhost', 'commit-tree', tree.out, '-p', 'HEAD', '-m', 'check snapshot']);
    if (c.code !== 0 || !/^[0-9a-f]{40}$/.test(c.out)) return { error: 'commit-tree of the snapshot failed' };
    return { sha: c.out };
  } finally {
    rmSync(idx, { force: true });
  }
}

/** One GET through the tunnel: { status, body }, or { error }. */
function get(port, path, timeoutMs) {
  return new Promise((done) => {
    // agent:false -- Node's default agent keeps the socket alive, and the worker
    // closes an idle one after 5 s: the /run after a slow bundle then died with
    // "socket hang up" (measured 2026-11-24, 60 tips checked one git call each).
    const req = http.get({ host: '127.0.0.1', port, path, timeout: timeoutMs, agent: false }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (d) => (body += d));
      res.on('end', () => done({ status: res.statusCode ?? 0, body }));
    });
    req.on('timeout', () => req.destroy(new Error(`no answer in ${timeoutMs} ms`)));
    req.on('error', (e) => done({ error: e.message }));
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** An ssh tunnel to the worker's port on that computer. Resolves when the worker answers /health. */
async function openTunnel(target, remotePort, waitMs = 12_000) {
  // The Linux box on this PC: WSL hands its localhost port to Windows, no ssh in between.
  if (target === 'local') {
    const up = async () => {
      const h = await get(remotePort, '/health', 3000);
      return 'status' in h && h.status >= 200 && h.status < 300 ? null : 'error' in h ? h.error : `HTTP ${h.status}`;
    };
    let why = await up();
    if (why === null) return { port: remotePort, close: () => {} };
    // Stopped while idle (that is how it costs nothing): start it, once, and wait a little.
    spawnSync('wsl.exe', ['-d', process.env.SENKA_LINUX_BOX || 'Ubuntu', '-u', 'root', '--', 'systemctl', 'start', 'senka-verify'], { windowsHide: true, timeout: 30_000 });
    const until = Date.now() + waitMs;
    while (Date.now() < until && (why = await up()) !== null) await sleep(500);
    if (why === null) return { port: remotePort, close: () => {} };
    return { error: `the Linux box on this PC did not answer on port ${remotePort} (${why})` };
  }
  const port = 20_000 + Math.floor(Math.random() * 20_000);
  let stderr = '';
  const child = spawn(
    'ssh',
    ['-N', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', '-o', 'ExitOnForwardFailure=yes', '-o', 'ServerAliveInterval=15', '-L', `${port}:127.0.0.1:${remotePort}`, target],
    { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true },
  );
  let exited = null;
  child.stderr.on('data', (d) => (stderr = (stderr + d).slice(-400)));
  child.on('error', (e) => (exited = `ssh could not start: ${e.message}`));
  child.on('exit', (code) => (exited = exited ?? `ssh exit ${code}`));
  const close = () => {
    try {
      if (child.exitCode === null) child.kill();
    } catch {
      // Already gone.
    }
  };
  const until = Date.now() + waitMs;
  while (Date.now() < until && exited === null) {
    const h = await get(port, '/health', 3000);
    if ('status' in h && h.status >= 200 && h.status < 300) return { port, close };
    await sleep(300);
  }
  close();
  // ssh prints banner lines starting with ** on some hosts; they are not the reason.
  const why = stderr.replace(/^\*\*.*$/gm, '').trim();
  return { error: `${target} did not answer${exited !== null ? ` (${exited})` : ''}${why !== '' ? `: ${why}` : ''}` };
}

/**
 * Run one bash command on a snapshot of `root` on the worker.
 *
 * @param {{ root: string, ssh: string, port?: number, machine?: string, commandB64: string, timeoutSec: number, waitBusySec: number, onLine?: (line: string) => void }} o
 * @returns {Promise<{ ok: true, exit: number, lines: string[], machine: string, ms: number, verdict: object } | { ok: false, why: string }>}
 *   ok:false is never about the code: the caller runs the part itself.
 */
export async function runOnWorker(o) {
  const started = Date.now();
  const snap = snapshotCommit(o.root);
  if ('error' in snap) return { ok: false, why: snap.error };
  const tunnel = await openTunnel(o.ssh, o.port ?? 8080);
  if ('error' in tunnel) return { ok: false, why: tunnel.error };
  const nonce = randomBytes(16).toString('hex');
  const key = repoKey(o.root);
  const bundle = join(tmpdir(), `check-${nonce}.bundle`);
  const ref = `refs/heavy-out/${nonce}`;
  try {
    // Free? One job at a time there; wait a little for the one in front.
    let haves = null;
    const until = Date.now() + o.waitBusySec * 1000;
    for (;;) {
      const h = await get(tunnel.port, `/haves?repo=${encodeURIComponent(key)}`, 15_000);
      if ('error' in h || h.status !== 200) return { ok: false, why: `the worker did not say what it has (${'error' in h ? h.error : `HTTP ${h.status}`})` };
      try {
        haves = JSON.parse(h.body);
      } catch {
        return { ok: false, why: 'the worker answered something unreadable' };
      }
      if (haves.busy !== true) break;
      if (Date.now() >= until) return { ok: false, why: `busy with another job for ${o.waitBusySec} s` };
      await sleep(3000);
    }
    // The computer that was approved, not merely one at its address.
    if (o.machine !== undefined && o.machine !== '' && String(haves.machine) !== o.machine) {
      return { ok: false, why: `the computer at ${o.ssh} calls itself "${haves.machine}", not the approved "${o.machine}"` };
    }
    const tips = (Array.isArray(haves.tips) ? haves.tips : []).filter((t) => /^[0-9a-f]{40}$/.test(t));
    // One git call for every tip, not one each (60 calls took ~20 s on Windows).
    const batch = spawnSync('git', ['-C', o.root, 'cat-file', '--batch-check=%(objecttype)'], { input: tips.join('\n') + '\n', encoding: 'utf8', windowsHide: true });
    const kinds = (batch.stdout ?? '').split('\n');
    const known = batch.status === 0 ? tips.filter((_, i) => kinds[i]?.trim() === 'commit') : tips.filter((t) => git(o.root, ['cat-file', '-e', `${t}^{commit}`]).code === 0);
    // First contact means sending the whole history (hundreds of MB, minutes):
    // the merge queue's client seeds it; a session's check does not wait for that.
    // The Linux box on this PC is the exception: the whole history over loopback takes seconds.
    if (known.length === 0 && o.ssh !== 'local') return { ok: false, why: `"${haves.machine}" has no copy of this repository yet (the merge queue's proof seeds it)` };
    let size = 0;
    if (tips.includes(snap.sha)) writeFileSync(bundle, '');
    else {
      if (git(o.root, ['update-ref', ref, snap.sha]).code !== 0) return { ok: false, why: 'could not pin the snapshot for the bundle' };
      const b = git(o.root, ['bundle', 'create', bundle, ref, '--not', ...known]);
      if (b.code !== 0) {
        if (/empty bundle/.test(b.err)) writeFileSync(bundle, '');
        else return { ok: false, why: `git bundle failed: ${b.err.slice(-200)}` };
      }
      size = statSync(bundle).size;
    }
    const path = `/run?repo=${encodeURIComponent(key)}&sha=${snap.sha}&nonce=${nonce}&cwd=&timeout=${o.timeoutSec}`;
    const result = await new Promise((done) => {
      const lines = [];
      let verdictLine = null;
      let carry = '';
      let settled = false;
      const finish = (v) => {
        if (settled) return;
        settled = true;
        clearTimeout(deadline);
        clearInterval(quiet);
        done(v);
      };
      const req = http.request(
        { host: '127.0.0.1', port: tunnel.port, path, method: 'POST', agent: false, headers: { 'x-cmd-b64': o.commandB64, 'content-length': size } },
        (res) => {
          if (res.statusCode === 409) {
            res.resume();
            return finish({ ok: false, why: 'took another job first (busy)' });
          }
          if (res.statusCode !== 200) {
            res.resume();
            return finish({ ok: false, why: `the worker answered HTTP ${res.statusCode}` });
          }
          res.setEncoding('utf8');
          res.on('data', (d) => {
            lastData = Date.now();
            carry += d;
            let i;
            while ((i = carry.indexOf('\n')) >= 0) {
              const line = carry.slice(0, i).replace(/\r$/, '');
              carry = carry.slice(i + 1);
              if (line.startsWith('O ')) {
                // The worker writes the verdict LAST: output after a
                // verdict-shaped line means that line was not the worker's.
                verdictLine = null;
                lines.push(line.slice(2));
                o.onLine?.(line.slice(2));
              } else if (line.startsWith(`R ${nonce} `)) verdictLine = line.slice(3 + nonce.length);
            }
          });
          res.on('end', () => {
            if (verdictLine === null) return finish({ ok: false, why: 'the stream ended without a verdict' });
            let v;
            try {
              v = JSON.parse(verdictLine);
            } catch {
              return finish({ ok: false, why: 'the verdict is unreadable' });
            }
            if (String(v.sha) !== snap.sha) return finish({ ok: false, why: 'the verdict is for another commit' });
            if (v.stage !== 'done' || typeof v.exit !== 'number') return finish({ ok: false, why: `the worker stopped at "${v.stage}": ${v.error ?? 'no reason given'}` });
            finish({ ok: true, exit: v.exit, lines, machine: String(v.machine ?? haves.machine), ms: Date.now() - started, verdict: v });
          });
          res.on('error', (e) => finish({ ok: false, why: `the stream broke: ${e.message}` }));
        },
      );
      let lastData = Date.now();
      // The worker sends a heartbeat every 10 s: a minute of silence is a dead
      // tunnel, not a slow test.
      const quiet = setInterval(() => {
        if (Date.now() - lastData > 60_000) {
          req.destroy();
          finish({ ok: false, why: 'no data from the worker for 60 s' });
        }
      }, 5000);
      const deadline = setTimeout(() => {
        req.destroy();
        finish({ ok: false, why: `no result after ${o.timeoutSec} s` });
      }, (o.timeoutSec + 60) * 1000);
      req.on('error', (e) => finish({ ok: false, why: `the request failed: ${e.message}` }));
      if (size > 0) createReadStream(bundle).pipe(req);
      else req.end();
    });
    return result;
  } finally {
    git(o.root, ['update-ref', '-d', ref]);
    rmSync(bundle, { force: true });
    tunnel.close();
  }
}
