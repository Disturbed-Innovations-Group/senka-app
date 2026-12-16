// Senka verify worker: runs ONE heavy command (tests, typecheck, build) for a
// repository at an exact commit, on a big Fly machine that is stopped whenever
// nobody needs it.
//
// WHY (2026-10-08): 5-10 sessions on one PC ran their suites at once and the
// machine choked; timing-sensitive tests failed from contention alone. The PC
// now sends heavy work here. A stopped machine costs only its disk; the Fly
// proxy starts it on the first request (a few seconds) and it exits on its own
// after IDLE_SEC without work.
//
// Reachable ONLY over the org's private network (flycast) -- there is no public
// address and no shared secret: the PC reaches it through `flyctl proxy` with
// the owner's own Fly login.
//
// Code arrives as a git bundle of only the commits this machine does not have
// yet (GET /haves says which tips it holds), so after the first seed a run
// ships kilobytes, not the 300+ MB checkout.
//
// Protocol (one job at a time per machine; 409 when busy):
//   GET  /haves?repo=<key>              -> {"machine","busy","tips":[sha...]}
//   POST /run?repo=<key>&sha=<sha>&nonce=<n>&cwd=<rel>
//        header x-cmd-b64: base64 of a bash command; body: git bundle (may be empty)
//        response streams lines:  "O <text>"  output, "H"  heartbeat,
//        and last  "R <nonce> <json>"  -- the verdict, written by THIS process
//        after the command exited. The command runs as an unprivileged user and
//        never sees the nonce, so it cannot forge the verdict line.
import http from 'node:http';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream, existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { constants as osConstants } from 'node:os';
import { basename, join } from 'node:path';

const PORT = Number(process.env.PORT || 8080);
const DATA = process.env.VERIFY_DATA || '/data';
const RUN_AS = process.env.VERIFY_RUN_AS || 'runner';
const IDLE_SEC = Number(process.env.IDLE_SEC || 120);
const MACHINE = process.env.FLY_MACHINE_ID || 'local';
const REPO_KEY = /^[A-Za-z0-9._-]{1,80}$/;
const SHA = /^[0-9a-f]{40}$/;

// Everything that touches the repository, the dependency cache or runs the
// command does so as the unprivileged user; this server process (root) only
// receives, decides and writes the verdict line. `id` is absent off Linux
// (local tests): then everything simply runs as the current user.
function idOf(flag) { try { return Number(execFileSync('id', [flag, RUN_AS]).toString().trim()); } catch { return undefined; } }
const RUN_UID = idOf('-u');
const RUN_GID = idOf('-g');
const runnerEnv = {
  PATH: process.env.PATH,
  HOME: RUN_UID === undefined ? process.env.HOME : `/home/${RUN_AS}`,
  CI: '1',
  LANG: 'C.UTF-8',
  npm_config_cache: join(DATA, 'npm-cache'),
  VITEST_MAX_WORKERS: process.env.VITEST_MAX_WORKERS || '14',
  NODE_OPTIONS: process.env.RUN_NODE_OPTIONS || '--max-old-space-size=8192',
};
const asRunner = RUN_UID === undefined ? { env: runnerEnv } : { uid: RUN_UID, gid: RUN_GID, env: runnerEnv };
// The volume mounts root-owned on every start; hand its top to the runner.
if (RUN_UID !== undefined) { try { execFileSync('chown', [`${RUN_UID}:${RUN_GID}`, DATA]); } catch (e) { console.error('chown /data failed', e.message); } }

let busy = false;
let idleTimer = null;
function armIdle() {
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    if (!busy) { console.log(`idle ${IDLE_SEC}s -- exiting so the machine stops`); process.exit(0); }
  }, IDLE_SEC * 1000);
}

// Run a command and collect output; for the worker's own git/install steps.
function sh(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { ...opts, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    p.stdout.on('data', (d) => { out += d; opts.onData?.(d); });
    p.stderr.on('data', (d) => { out += d; opts.onData?.(d); });
    p.on('error', (e) => resolve({ code: 127, out: out + String(e) }));
    p.on('close', (code) => resolve({ code: code ?? 1, out }));
  });
}

const mirrorOf = (repo) => join(DATA, 'repos', `${repo}.git`);

// The mirror belongs to ROOT and only root writes it (supervisor review,
// 2026-10-09): a command running as the runner must not be able to plant
// refs/replace/<sha> -- the next job would check out a different tree under the
// same sha -- or edit the mirror's config that root's git then obeys. Mirrors
// created before this rule belonged to the runner: locked here, once.
// Replace refs are ignored by every root git call regardless.
process.env.GIT_NO_REPLACE_OBJECTS = '1';
async function lockMirror(m) {
  if (RUN_UID === undefined || !existsSync(m) || statSync(m).uid === 0) return;
  const own = await sh('chown', ['-R', '0:0', m]);
  if (own.code !== 0) throw Object.assign(new Error(`locking the mirror failed: ${own.out.slice(-200)}`), { stage: 'receive' });
}

// Drop refs/seen entries that name no commit: an empty ref file (a machine that
// lost power mid-write), or a ref whose commit is gone. ONE such entry made git
// refuse every bundle ("not connected to the repository"): the owner's second PC
// did no check from 2026-11-30 to 2026-12-14 because of a single empty file.
// refs/seen only says what this machine already holds, so nothing is lost -- the
// PC sends that commit again.
// shortcut: checks the commit object, not every tree under it; `git fsck` if a mirror ever breaks deeper.
async function dropBrokenRefs(m) {
  const dir = join(m, 'refs', 'seen');
  if (existsSync(dir)) {
    for (const name of readdirSync(dir)) {
      if (!SHA.test(name) || SHA.test(readFileSync(join(dir, name), 'utf8').trim())) continue;
      console.error(`dropping the broken ref refs/seen/${name}`);
      rmSync(join(dir, name), { force: true });
    }
  }
  const all = await sh('git', ['--git-dir', m, 'for-each-ref', '--format=%(refname:lstrip=2)', 'refs/seen/']);
  const names = all.out.split('\n').filter((l) => SHA.test(l));
  if (names.length === 0) return;
  let kinds = [];
  try {
    kinds = execFileSync('git', ['--git-dir', m, 'cat-file', '--batch-check=%(objecttype)'], { input: names.join('\n') + '\n', stdio: ['pipe', 'pipe', 'ignore'] }).toString().split('\n');
  } catch (e) { console.error(`the refs could not be checked: ${e.message}`); return; }
  for (const [i, name] of names.entries()) {
    if (!/ missing$/.test(kinds[i] ?? '')) continue;
    console.error(`dropping refs/seen/${name}: its commit is gone`);
    const d = await sh('git', ['--git-dir', m, 'update-ref', '-d', `refs/seen/${name}`]);
    if (d.code !== 0) console.error(`could not drop it: ${d.out.slice(-200)}`);
  }
}

async function haves(repo) {
  const m = mirrorOf(repo);
  if (!existsSync(m)) return [];
  await lockMirror(m);
  if (!busy) await dropBrokenRefs(m);
  const r = await sh('git', ['--git-dir', m, 'for-each-ref', '--sort=-committerdate', '--count=60', '--format=%(objectname)', 'refs/seen/']);
  return r.code === 0 ? r.out.split('\n').filter((l) => SHA.test(l)) : [];
}

function lockfileHash(dir) {
  for (const f of ['package-lock.json', 'pnpm-lock.yaml']) {
    const p = join(dir, f);
    if (existsSync(p)) return { kind: f, hash: createHash('sha256').update(readFileSync(p)).digest('hex').slice(0, 24) };
  }
  return null;
}

// Receive one bundle into the mirror as refs/seen/<sha>. Shared by /seed and /run.
// --no-write-fetch-head: FETCH_HEAD would name refs/heavy-out/<nonce> inside a
// mirror the command can read, handing it the nonce that authenticates the
// verdict line (silent-failure review, 2026-10-08).
async function receiveBundle(req, repo, nonce, sha) {
  const mirror = mirrorOf(repo);
  const mk = await sh('mkdir', ['-p', join(DATA, 'repos'), join(DATA, 'work'), join(DATA, 'deps')]);
  if (mk.code !== 0) throw Object.assign(new Error(`mkdir failed: ${mk.out.slice(-200)}`), { stage: 'receive' });
  if (!existsSync(mirror)) {
    const i = await sh('git', ['init', '--bare', '--quiet', mirror]);
    if (i.code !== 0) throw Object.assign(new Error(`git init failed: ${i.out.slice(-200)}`), { stage: 'receive' });
  }
  await lockMirror(mirror);
  await dropBrokenRefs(mirror);
  const bundle = join(DATA, `in-${nonce}.bundle`);
  try {
    await new Promise((resolve, reject) => { const w = createWriteStream(bundle); req.pipe(w); w.on('finish', resolve); w.on('error', reject); req.on('error', reject); req.on('aborted', () => reject(new Error('upload aborted'))); });
    if (statSync(bundle).size > 0) {
      // The PC bundles exactly one ref, refs/heavy-out/<nonce>, at the commit.
      const f = await sh('git', ['--git-dir', mirror, 'fetch', '--quiet', '--no-write-fetch-head', bundle, `+refs/heavy-out/${nonce}:refs/seen/${sha}`]);
      if (f.code !== 0) throw Object.assign(new Error(`bundle rejected: ${f.out.slice(-400)}`), { stage: 'receive' });
    }
  } finally { rmSync(bundle, { force: true }); }
  // Checked out BY SHA later, so a ref's value never decides what runs.
  const has = await sh('git', ['--git-dir', mirror, 'cat-file', '-e', `${sha}^{commit}`]);
  if (has.code !== 0) throw Object.assign(new Error(`commit ${sha} not present after the bundle`), { stage: 'receive' });
  await sh('git', ['--git-dir', mirror, 'update-ref', `refs/seen/${sha}`, sha]);
}

// POST /seed: one slice of history, no command. The first contact with a big
// repository ships its history in slices: one 345 MB upload through the
// private tunnel died after ~5 min (measured 2026-10-08); a slice that fails
// is retried alone and the slices already received stay received.
async function handleSeed(req, res, url) {
  const repo = url.searchParams.get('repo') || '';
  const sha = url.searchParams.get('sha') || '';
  const nonce = url.searchParams.get('nonce') || '';
  if (!REPO_KEY.test(repo) || !SHA.test(sha) || !/^[A-Za-z0-9-]{8,64}$/.test(nonce)) { res.writeHead(400).end('bad request'); return; }
  if (busy) { res.writeHead(409).end('busy'); return; }
  busy = true; clearTimeout(idleTimer);
  try {
    await receiveBundle(req, repo, nonce, sha);
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, sha }));
  } catch (e) {
    if (!res.headersSent) res.writeHead(422, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: false, error: String(e.message || e).slice(0, 500) }));
  } finally { busy = false; armIdle(); }
}

// Keep the newest KEEP dependency caches per repository; a lockfile change
// adds ~1 GB, and a full disk would turn every run into "no answer" forever.
const KEEP_DEPS = Number(process.env.KEEP_DEPS || 3);
async function evictDeps(repo) {
  const dir = join(DATA, 'deps', repo);
  if (!existsSync(dir)) return;
  const all = readdirSync(dir).map((n) => ({ n, t: statSync(join(dir, n)).mtimeMs })).sort((a, b) => b.t - a.t);
  for (const old of all.slice(KEEP_DEPS)) rmSync(join(dir, old.n), { recursive: true, force: true });
}

// The verdict for a command killed by a signal is NOT a verdict on the code
// (OOM killer, the deadline below): it says so, and the PC reads it as "no answer".
function exitOf(code, signal) {
  if (code !== null && code !== undefined) return { code, signal: null };
  const n = signal ? osConstants.signals[signal] : undefined;
  return { code: 128 + (n || 0), signal: signal || 'unknown' };
}

const MAX_TIMEOUT = 3600;

async function handleRun(req, res, url) {
  const repo = url.searchParams.get('repo') || '';
  const sha = url.searchParams.get('sha') || '';
  const nonce = url.searchParams.get('nonce') || '';
  const cwdRel = (url.searchParams.get('cwd') || '').replace(/\\/g, '/');
  const timeoutSec = Math.min(MAX_TIMEOUT, Math.max(30, Number(url.searchParams.get('timeout') || 1800) || 1800));
  const cmdB64 = req.headers['x-cmd-b64'];
  if (!REPO_KEY.test(repo) || !SHA.test(sha) || !/^[A-Za-z0-9-]{8,64}$/.test(nonce) || typeof cmdB64 !== 'string' || cwdRel.includes('..') || cwdRel.startsWith('/')) {
    res.writeHead(400).end('bad request'); return;
  }
  if (busy) { res.writeHead(409).end('busy'); return; }
  busy = true; clearTimeout(idleTimer);
  const t0 = Date.now();
  const timing = {};
  const verdict = { machine: MACHINE, repo, sha, stage: 'receive', install: null, exit: null, signal: null, ms: timing };
  res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
  // Every output line is its own "O " frame: a bare \r starts a new frame too,
  // so no text can begin a line of its own that the client would read as a
  // verdict. The writes respect backpressure (see the command below).
  const say = (text) => {
    let ok = true;
    for (const part of String(text).split(/\r\n|\r|\n/)) ok = res.write(`O ${part}\n`) && ok;
    return ok;
  };
  const heartbeat = setInterval(() => res.write('H\n'), 10000);
  const work = join(DATA, 'work', randomUUID());
  const mirror = mirrorOf(repo);
  let child = null;
  let clientGone = false;
  // The GROUP is killed even when bash itself has exited: servers and workers a
  // test started stay in it and otherwise live on (measured 2026-12-15: 964
  // leftovers, 26-35 days old, holding ~11 GB of a 24 GB container).
  const killTree = (why) => {
    if (!child) return;
    const running = child.exitCode === null && child.signalCode === null;
    if (running) console.log(`killing command (${why})`);
    try { process.kill(-child.pid, 'SIGKILL'); } catch { if (running) { try { child.kill('SIGKILL'); } catch { /* already gone */ } } }
  };
  // A client that went away (killed, timed out, lost the tunnel) must not leave
  // a command running on a billed machine that then refuses every other job.
  res.on('close', () => { if (!res.writableFinished) { clientGone = true; killTree('client disconnected'); } });
  try {
    // 1. Receive the bundle (only what this machine lacks) into the mirror.
    await receiveBundle(req, repo, nonce, sha);
    timing.receive = Date.now() - t0;

    // 2. Check out the exact commit (a throwaway worktree on the volume).
    verdict.stage = 'checkout';
    const wt = await sh('git', ['--git-dir', mirror, 'worktree', 'add', '--detach', '--force', work, sha]);
    if (wt.code !== 0) throw Object.assign(new Error(`checkout failed: ${wt.out.slice(-400)}`), { stage: 'checkout' });
    // Root checked it out; the runner gets the working files and THIS
    // worktree's own admin folder (its HEAD and index), nothing of the shared
    // mirror -- refs, objects and config stay root's.
    if (RUN_UID !== undefined) {
      const admin = join(mirror, 'worktrees', basename(work));
      const give = await sh('chown', ['-R', `${RUN_UID}:${RUN_GID}`, work, admin]);
      if (give.code !== 0) throw Object.assign(new Error(`handing the checkout over failed: ${give.out.slice(-300)}`), { stage: 'checkout' });
    }
    timing.checkout = Date.now() - t0 - timing.receive;

    // 3. Dependencies, cached per lockfile hash. The cache belongs to root and
    // is hard-linked into place by root; only the DIRECTORIES of the copy go to
    // the runner, so a command can add files but never rewrite a cached one
    // for the next run.
    verdict.stage = 'install';
    const t1 = Date.now();
    const lock = lockfileHash(work);
    if (lock) {
      const cache = join(DATA, 'deps', repo, lock.hash);
      if (!existsSync(join(cache, 'node_modules'))) {
        say(`install: ${lock.kind} ${lock.hash} not cached -- installing`);
        await evictDeps(repo);
        const cmd = lock.kind === 'pnpm-lock.yaml' ? 'corepack enable >/dev/null 2>&1; pnpm install --frozen-lockfile' : 'npm ci --no-audit --no-fund';
        const i = await sh('bash', ['-c', cmd], { ...asRunner, cwd: work, onData: (d) => say(String(d).replace(/\n$/, '')) });
        if (i.code !== 0) { verdict.install = 'failure'; throw Object.assign(new Error('dependency install failed'), { stage: 'install' }); }
        const mk = await sh('mkdir', ['-p', cache]);
        const mv = mk.code === 0 ? await sh('mv', [join(work, 'node_modules'), join(cache, 'node_modules')]) : mk;
        if (mv.code !== 0) { verdict.install = 'failure'; throw Object.assign(new Error(`caching node_modules failed: ${mv.out.slice(-200)}`), { stage: 'install' }); }
        const own = await sh('chown', ['-R', '0:0', cache]);
        if (own.code !== 0) { verdict.install = 'failure'; throw Object.assign(new Error(`locking the cache failed: ${own.out.slice(-200)}`), { stage: 'install' }); }
      } else {
        say(`install: ${lock.kind} ${lock.hash} from cache`);
        // A cache built before this rule belongs to the runner: lock it once.
        if (RUN_UID !== undefined && statSync(join(cache, 'node_modules')).uid !== 0) {
          const own = await sh('chown', ['-R', '0:0', cache]);
          if (own.code !== 0) { verdict.install = 'failure'; throw Object.assign(new Error(`locking the cache failed: ${own.out.slice(-200)}`), { stage: 'install' }); }
        }
      }
      const ln = await sh('cp', ['-al', join(cache, 'node_modules'), join(work, 'node_modules')]);
      if (ln.code !== 0) { verdict.install = 'failure'; throw Object.assign(new Error(`linking node_modules failed: ${ln.out.slice(-300)}`), { stage: 'install' }); }
      if (RUN_UID !== undefined) {
        const dirs = await sh('bash', ['-c', `find '${join(work, 'node_modules')}' -type d -print0 | xargs -0 -r chown ${RUN_UID}:${RUN_GID}`]);
        if (dirs.code !== 0) { verdict.install = 'failure'; throw Object.assign(new Error(`node_modules dirs not handed over: ${dirs.out.slice(-200)}`), { stage: 'install' }); }
      }
    }
    verdict.install = 'success';
    timing.install = Date.now() - t1;

    // 4. The command itself, as the unprivileged user, in its own process
    // group (so the deadline and a vanished client can kill ALL of it), with
    // its output paused whenever the response cannot take more.
    verdict.stage = 'command';
    const cmd = Buffer.from(cmdB64, 'base64').toString('utf8');
    const cwd = cwdRel ? join(work, cwdRel) : work;
    const t2 = Date.now();
    const c = await new Promise((resolve) => {
      child = spawn('bash', ['-c', cmd], { cwd, ...asRunner, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
      const deadline = setTimeout(() => { verdict.timedOut = true; killTree(`deadline ${timeoutSec}s`); }, timeoutSec * 1000);
      let buf = '';
      const feed = (d) => {
        buf += d;
        const parts = buf.split(/\r\n|\r|\n/);
        buf = parts.pop();
        let ok = true;
        for (const p of parts) ok = say(p) && ok;
        if (!ok && !clientGone) {
          child.stdout.pause(); child.stderr.pause();
          res.once('drain', () => { child.stdout.resume(); child.stderr.resume(); });
        }
      };
      child.stdout.on('data', feed); child.stderr.on('data', feed);
      child.on('error', (e) => { clearTimeout(deadline); resolve({ code: 127, signal: null, err: String(e) }); });
      child.on('close', (code, signal) => { clearTimeout(deadline); if (buf) say(buf); resolve(exitOf(code, signal)); });
    });
    timing.command = Date.now() - t2;
    verdict.exit = c.code;
    verdict.signal = c.signal;
    verdict.stage = c.signal ? 'killed' : 'done';
    if (c.signal) verdict.error = verdict.timedOut ? `deadline ${timeoutSec}s reached` : `killed by ${c.signal}`;
  } catch (e) {
    verdict.stage = e.stage || verdict.stage;
    verdict.error = String(e.message || e).slice(0, 800);
  } finally {
    clearInterval(heartbeat);
    killTree('job finished');
    timing.total = Date.now() - t0;
    if (!clientGone) res.end(`R ${nonce} ${JSON.stringify(verdict)}\n`);
    const rm = await sh('git', ['--git-dir', mirror, 'worktree', 'remove', '--force', work]);
    if (rm.code !== 0) console.error(`worktree remove failed: ${rm.out.slice(-200)}`);
    rmSync(work, { recursive: true, force: true });
    // A job may have mangled its runner-owned worktrees/<id>: prune drops any
    // entry whose folder is gone, so nothing stale outlives the job.
    const pr = await sh('git', ['--git-dir', mirror, 'worktree', 'prune']);
    if (pr.code !== 0) console.error(`worktree prune failed: ${pr.out.slice(-200)}`);
    busy = false; armIdle();
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (req.method === 'GET' && url.pathname === '/health') { res.writeHead(200).end('ok'); return; }
    if (req.method === 'GET' && url.pathname === '/haves') {
      const repo = url.searchParams.get('repo') || '';
      if (!REPO_KEY.test(repo)) { res.writeHead(400).end('bad repo'); return; }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ machine: MACHINE, busy, tips: await haves(repo) }));
      if (!busy) armIdle();
      return;
    }
    if (req.method === 'POST' && url.pathname === '/run') { await handleRun(req, res, url); return; }
    if (req.method === 'POST' && url.pathname === '/seed') { await handleSeed(req, res, url); return; }
    res.writeHead(404).end('not found');
  } catch (e) {
    console.error('request failed', e);
    if (!res.headersSent) res.writeHead(500).end('internal error');
  }
});
server.listen(PORT, () => { console.log(`verify worker on :${PORT}, machine ${MACHINE}`); armIdle(); });
