// The sized check: the test files a change can reach, run inside the share
// of the computer the owner gave to checks -- and partly on the second one.
//
//   node scripts/check.mjs <file>...       (npm run test:files -- <file>...)
//   node scripts/check.mjs --list <path>   one test path per line (scripts/proof.ps1)
//   node scripts/check.mjs --all           the whole suite, for a session's own full proof
//   ... --estimate                         print how long it should take, run nothing
//   ... --worker --threads N --files-gz B  the part on the second computer (started from here)
//
// WHY (2026-11-20): a session's check ran six test files at a time whatever
// the computer was doing, nobody knew what a check would cost, and the
// owner's second PC -- the same machine, idle at 1% -- got work only from the
// merge queue. Three things live here:
//   1. As many tests at a time as the check holds threads in the budget
//      (SENKA_CHECK_THREADS, scripts/check-budget.ps1) -- under a hard cap, a
//      wider run is only throttled and its timing tests fail.
//   2. Every file's duration is remembered per platform, so the next check
//      says what it will cost before it starts and corrects itself after.
//   3. Files that can run on Linux go to another computer when it is
//      enabled, reachable and free (scripts/check-worker.mjs: the second PC,
//      the server within its 2 places and 50%, or the Linux box on this PC;
//      never Fly), under its own cap. Anything that did
//      not come back clean and complete is run again HERE: green means every
//      file really ran somewhere and passed.
//
// Exit code: 0 green, 1 red, 2 a broken call (never a smaller run), 75 no
// room in the budget (nothing ran).
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';
import { repoKey, runOnWorker } from './check-worker.mjs';
import { allTests, skipsAllowed, soloTests, sweepStaleRuns, testTempBase, windowsOnly } from './run-tests.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
/** What the round trip to the second computer costs before its first test starts (27 s measured 2026-11-20). */
const REMOTE_START_MS = 30_000;

/** Where the budget keeps the owner's settings and what it learned (the same folder check-budget.ps1 uses). */
export function budgetRoot(env = process.env) {
  if (env.SENKA_CHECK_DIR) return env.SENKA_CHECK_DIR;
  return join(env.LOCALAPPDATA || tmpdir(), 'senka-check-budget');
}

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8').replace(/^﻿/, ''));
}

/** The repository's defaults, overridden key by key by the owner's settings on this computer. */
export function readConfig(root = ROOT, env = process.env) {
  let cfg = {};
  const defaults = env.SENKA_CHECK_CONFIG || join(root, 'config', 'check-budget.json');
  try {
    cfg = readJson(defaults);
  } catch (e) {
    console.error(`check: ${defaults} is unreadable (${e.message}) -- built-in defaults apply`);
  }
  const own = join(budgetRoot(env), 'settings.json');
  try {
    cfg = { ...cfg, ...readJson(own) };
  } catch (e) {
    if (e.code !== 'ENOENT') console.error(`check: ${own} is unreadable (${e.message}) -- the defaults apply`);
  }
  return cfg;
}

const positive = (v) => (Number.isInteger(Number(v)) && Number(v) > 0 ? Number(v) : null);

/** How many threads a check of this many files asks for (config "sizes"); null = the whole budget. */
export function threadsFor(files, sizes) {
  let last = null;
  for (const s of Array.isArray(sizes) ? sizes : []) {
    const t = positive(s?.threads);
    if (t === null) continue;
    last = t;
    const m = positive(s?.maxFiles);
    if (m !== null && files <= m) return t;
  }
  return last;
}

/** argv after the script. */
export function parseArgs(argv) {
  const o = { files: [], list: null, all: false, estimate: false, worker: false, threads: null, filesGz: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--list') o.list = argv[++i] ?? '';
    else if (a === '--all') o.all = true;
    else if (a === '--estimate') o.estimate = true;
    else if (a === '--worker') o.worker = true;
    else if (a === '--threads') o.threads = positive(argv[++i]);
    else if (a === '--files-gz') o.filesGz = argv[++i] ?? '';
    else if (a.startsWith('--')) return { error: `unknown option ${a}` };
    else o.files.push(a);
  }
  if (o.worker && (o.threads === null || !o.filesGz)) return { error: '--worker needs --threads <n> and --files-gz <list>' };
  return o;
}

/** A file list as one short token for a command line, and back. */
export function encodeList(files) {
  return gzipSync(Buffer.from(files.join('\n'), 'utf8')).toString('base64');
}
export function decodeList(b64) {
  return gunzipSync(Buffer.from(b64, 'base64')).toString('utf8').split('\n').filter((l) => l !== '');
}

/** Repo-relative posix paths, in the order given, without repeats. */
export function normalizeFiles(files, root = ROOT) {
  const out = [];
  for (const raw of files) {
    const f = raw.trim().replace(/^"|"$/g, '');
    if (f === '') continue;
    // Backslashes too, on every platform: a list written on Windows is read on Linux.
    const rel = (isAbsolute(f) ? relative(root, f) : f).split(sep).join('/').replace(/\\/g, '/').replace(/^\.\//, '');
    if (!out.includes(rel)) out.push(rel);
  }
  return out;
}

/**
 * How long `files` should take on `threads`: what each took before (per
 * platform), `defaultMs` for one never timed. One thread runs one file, so the
 * run is the sum over the threads -- and never shorter than its longest file.
 */
export function estimate(files, known, defaultMs, threads) {
  let sum = 0;
  let longest = 0;
  let timed = 0;
  for (const f of files) {
    const ms = known?.[f]?.ms;
    if (ms > 0) timed++;
    const v = ms > 0 ? ms : defaultMs;
    sum += v;
    longest = Math.max(longest, v);
  }
  return { ms: Math.round(Math.max(longest, sum / Math.max(1, threads))), timed };
}

/** What a run teaches: each green file's time, eased into what was known (a red file's time says little). */
export function learn(store, platform, record) {
  const p = (store[platform] ??= {});
  for (const [file, r] of Object.entries(record?.files ?? {})) {
    if (!(r.ms > 0) || r.fail > 0) continue;
    const old = p[file];
    p[file] = old?.ms > 0 ? { ms: Math.round(old.ms * 0.6 + r.ms * 0.4), n: (old.n ?? 1) + 1 } : { ms: r.ms, n: 1 };
  }
  return store;
}

/**
 * Which files go to the second computer. Each side ends when its files' time
 * over its threads is spent (the other side also pays its start); every file
 * goes where the whole check would end sooner, the long ones first. `pinned`
 * files need this computer and stay. Fewer than `minFiles` there is not worth
 * the round trip.
 */
export function planShare(files, o) {
  const movable = files.filter((f) => !o.pinned.has(f));
  if (o.remote === null || movable.length < o.minFiles) return { local: [...files], remote: [] };
  const local = new Set(files.filter((f) => o.pinned.has(f)));
  const remote = new Set();
  let localSum = [...local].reduce((n, f) => n + o.local.ms(f), 0);
  let remoteSum = 0;
  for (const f of [...movable].sort((a, b) => o.remote.ms(b) - o.remote.ms(a))) {
    const here = (localSum + o.local.ms(f)) / o.local.threads;
    const there = o.remote.startMs + (remoteSum + o.remote.ms(f)) / o.remote.threads;
    if (there <= here) {
      remote.add(f);
      remoteSum += o.remote.ms(f);
    } else {
      local.add(f);
      localSum += o.local.ms(f);
    }
  }
  if (remote.size < o.minFiles) return { local: [...files], remote: [] };
  return { local: files.filter((f) => local.has(f)), remote: files.filter((f) => remote.has(f)) };
}

/**
 * What the second computer's part proves. A file counts as passed only when
 * its own result came back, it ran a test, failed none and skipped none that
 * scripts/remote-skips.txt does not allow (a test that skips itself on Linux
 * must still run on Windows). `again` is run on this computer.
 */
export function judgeRemote(sent, record, exit, allowedSkips) {
  const allowed = new Set(allowedSkips);
  const passed = [];
  const failed = [];
  const again = [];
  for (const f of sent) {
    const r = record?.files?.[f];
    if (r === undefined || r === null || typeof r !== 'object') again.push({ file: f, why: 'no result came back for it' });
    else if (r.fail > 0) failed.push(f);
    else if (!(r.pass > 0)) again.push({ file: f, why: 'it ran no test there' });
    else if ((r.skips ?? []).some((name) => !allowed.has(`${f} :: ${name}`))) again.push({ file: f, why: 'a test skipped itself there' });
    else passed.push(f);
  }
  // A red run that names no red file (a crash, a kill): nothing from it counts.
  if (exit !== 0 && failed.length === 0) return { passed: [], failed: [], again: sent.map((file) => ({ file, why: `that run ended with exit ${exit} and named no failing file` })) };
  return { passed, failed, again };
}

/** The bash command the second computer runs on the snapshot: its own share of its processors, and no more. */
export function remoteScript(percent, listB64, slot = 0) {
  const pct = Math.min(100, Math.max(1, Math.floor(Number(percent)) || 75));
  if (!/^[A-Za-z0-9+/=]+$/.test(listB64)) throw new Error('the file list is not base64');
  // Each place on the server gets its own processors, so two checks together never pass their share.
  const s = Number.isInteger(slot) && slot > 0 ? slot : 0;
  const cores = s === 0 ? '0-$((t-1))' : `$((t*${s}))-$((t*${s}+t-1))`;
  return [
    // The Node this repository asks for (package.json engines.node), as the
    // merge queue's judge does it there (heavy-proof.sh keeps node<major> in
    // /data/tools): on that computer's own older Node, tests that pass here
    // fail (measured 2026-11-20: src/judges.test.ts on Node 22). Nothing is
    // installed from here: not in place means no verdict, and the part runs
    // on the main computer.
    `want=$(node -e 'let e="";try{e=(require("./package.json").engines||{}).node||""}catch{};const m=String(e).match(/(\\d+)/);process.stdout.write(m?m[1]:"")' 2>/dev/null)`,
    `have=$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null)`,
    'if [ -n "$want" ] && [ "$want" != "$have" ]; then',
    '  for d in "/data/tools/node$want" "/tmp/node$want"; do if [ -x "$d/bin/node" ]; then export PATH="$d/bin:$PATH"; break; fi; done',
    `  if [ "$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null)" != "$want" ]; then echo "CHECK-NO-NODE Node $want is not on this computer (it has $(node --version 2>/dev/null))"; exit 75; fi`,
    'fi',
    'n=$(nproc 2>/dev/null || echo 2)',
    `t=$(( n * ${pct} / 100 )); [ "$t" -lt 1 ] && t=1`,
    // The hard cap there: only that many processors exist for this job and everything it starts.
    `cap=""; command -v taskset >/dev/null 2>&1 && cap="taskset -c ${cores}"`,
    `exec $cap node scripts/check.mjs --worker --threads "$t" --files-gz '${listB64}'`,
    '',
  ].join('\n');
}

/**
 * The computers the owner enabled for checks, in the order they are asked: the
 * owner's other PC first, then the server, then the Linux box on this PC (it
 * uses this PC's processors, so it comes last). A turned-off one is never asked.
 */
export function pickWorkers(cfg) {
  const order = { pc: 0, server: 1, 'linux-box': 2 };
  const on = (Array.isArray(cfg.workers) ? cfg.workers : []).filter((w) => {
    if (w?.enabled !== true || typeof w.ssh !== 'string' || w.ssh === '') return false;
    return !Array.isArray(w.roles) || w.roles.includes('checks') || w.roles.includes('session-checks');
  });
  return on.sort((a, b) => (order[a.kind] ?? 0) - (order[b.kind] ?? 0));
}

/** The first of them, or null. */
export function pickWorker(cfg) {
  return pickWorkers(cfg)[0] ?? null;
}

const workerName = (w) => String(w.label || w.name || w.ssh);

/**
 * Offers the part to each computer in turn until one takes it: the second PC,
 * then the server -- only when all of them refused does it run here. Every
 * answer is noted (`note`), so a computer that keeps refusing is told to the
 * owner instead of quietly leaving its work to this one (2026-12-14: two weeks).
 */
export async function offerPart(workers, start, note, deadline, now = Date.now) {
  const why = [];
  for (const w of workers) {
    // Less than a minute left cannot hold a round trip and a test: run it here.
    const left = Math.floor((deadline - now()) / 1000);
    if (left < 60) {
      why.push(`no time left to ask ${workerName(w)}`);
      break;
    }
    const r = await start(w, left).catch((e) => ({ ok: false, why: `the client failed: ${e.message}` }));
    note(w, r);
    if (r.ok) return { ...r, worker: w };
    console.log(`check: ${workerName(w)} did not take its part (${r.why})`);
    why.push(`${workerName(w)}: ${r.why}`);
  }
  return { ok: false, why: why.join('; ') };
}

/** One line in the budget's event log (check-budget.ps1 Write-CheckEvent keeps the same file): what a computer answered when offered a part. */
export function noteWorker(w, r, files, env = process.env) {
  const event = { at: new Date().toISOString(), kind: 'worker', worker: String(w.id ?? w.ssh), name: workerName(w), ok: r.ok, files, pid: process.pid, ...(r.ok ? { ms: r.ms } : { why: String(r.why).slice(0, 300), busy: /busy|stayed taken/.test(r.why) }) };
  for (let i = 0; i < 5; i++) {
    try {
      mkdirSync(budgetRoot(env), { recursive: true });
      appendFileSync(join(budgetRoot(env), 'events.jsonl'), `${JSON.stringify(event)}\n`, 'utf8');
      return;
    } catch (e) {
      // Another check is appending right now; the last failure is said.
      if (i === 4) console.error(`check: what ${workerName(w)} answered was not recorded (${e.message})`);
      else Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 80);
    }
  }
}

/**
 * The server's places for session checks (owner, 2026-11-24: 2 at once, 50%):
 * one worker port per place -- each worker there takes one job at a time --
 * at most maxChecks of them, each with its own equal slice of the share.
 */
export function serverPlaces(w) {
  const ports = (Array.isArray(w?.ports) && w.ports.length > 0 ? w.ports : [w?.port ?? 8080]).map(positive).filter((p) => p !== null);
  const machines = Array.isArray(w?.machines) ? w.machines : [];
  const n = Math.max(1, Math.min(ports.length, positive(w?.maxChecks) ?? 1));
  const pct = Math.max(1, Math.floor((positive(w?.cpuPercent) ?? 50) / n));
  return ports.slice(0, n).map((port, slot) => ({ port, slot, pct, machine: typeof machines[slot] === 'string' ? machines[slot] : slot === 0 && typeof w?.machine === 'string' ? w.machine : '' }));
}

/**
 * A part on the server: the first free place takes it; when every place is
 * taken (2 checks already run there, or the merge queue holds them) this
 * check WAITS, up to its wait, then that part runs on this computer.
 */
export async function runOnServer(base, places, listB64, run = runOnWorker, pause = (ms) => new Promise((r) => setTimeout(r, ms))) {
  const until = Date.now() + base.waitBusySec * 1000;
  let said = false;
  for (;;) {
    let last = null;
    for (const p of places) {
      const r = await run({ ...base, port: p.port, machine: p.machine, waitBusySec: 0, commandB64: Buffer.from(remoteScript(p.pct, listB64, p.slot), 'utf8').toString('base64') });
      if (r.ok || !/busy/.test(r.why)) return r;
      last = r;
    }
    if (Date.now() >= until) return { ok: false, why: `all ${places.length} place(s) on the server stayed taken for ${base.waitBusySec} s (${last?.why ?? 'busy'})` };
    if (!said) console.log(`check: all ${places.length} place(s) for session checks on the server are taken -- waiting (max ${base.waitBusySec} s)`);
    said = true;
    await pause(5000);
  }
}

let durationsPath = null;
function durationsFile() {
  // Asked once: the repository's name costs a git call.
  return (durationsPath ??= join(budgetRoot(), `durations-${repoKey(ROOT)}.json`));
}

function readDurations() {
  try {
    return readJson(durationsFile());
  } catch (e) {
    if (e.code !== 'ENOENT') console.error(`check: what earlier checks took is unreadable (${e.message}) -- starting over`);
    return {};
  }
}

/**
 * Put `tmp` in place of `file`. Windows refuses the rename (EPERM, EBUSY, EACCES) for the instant another
 * check or the antivirus holds the file: tried again briefly, and the temp file never stays (TODO -667).
 */
export function replaceFile(tmp, file, rename = renameSync, pause = (ms) => void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)) {
  for (let i = 0; ; i++) {
    try {
      return rename(tmp, file);
    } catch (e) {
      if (i >= 4 || !['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) {
        rmSync(tmp, { force: true });
        throw e;
      }
      pause(40 * (i + 1));
    }
  }
}

// shortcut: read-modify-write without a lock -- two checks ending in the same
// instant keep one's update; the next run corrects it. Lock it if estimates drift.
function saveDurations(update) {
  try {
    const file = durationsFile();
    mkdirSync(dirname(file), { recursive: true });
    const store = update(readDurations());
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(store), 'utf8');
    replaceFile(tmp, file);
  } catch (e) {
    console.error(`check: what this check took was not saved (${e.message}) -- the next estimate will not have it`);
  }
}

const secs = (ms) => `${Math.max(1, Math.round(ms / 1000))} s`;

/** One node:test run of `files`: its exit code and its per-file record (null when none was written). */
function runTests(files, conc, tag, tempDir) {
  return new Promise((done) => {
    const recordFile = join(tmpdir(), `senka-check-record-${process.pid}-${Date.now()}-${tag}.json`);
    rmSync(recordFile, { force: true });
    const args = [
      '--test', `--test-concurrency=${conc}`, '--test-timeout=600000', '--experimental-strip-types',
      '--test-reporter=spec', '--test-reporter-destination=stdout',
      '--test-reporter=./scripts/check-reporter.mjs', '--test-reporter-destination=stdout',
      ...files,
    ];
    const env = { ...process.env, SENKA_CHECK_RECORD_FILE: recordFile };
    // This script writes the caller's failure record itself, for all its runs.
    delete env.PROOF_TEST_FAILURES_FILE;
    if (tempDir !== null) Object.assign(env, { TEMP: tempDir, TMP: tempDir, TMPDIR: tempDir });
    const child = spawn(process.execPath, args, { cwd: ROOT, stdio: ['ignore', 'inherit', 'inherit'], env });
    let started = true;
    child.on('error', (e) => {
      started = false;
      console.error(`check: could not start the ${tag} test run: ${e.message}`);
      done({ code: 1, record: null });
    });
    child.on('close', (code) => {
      if (!started) return;
      let record = null;
      try {
        record = readJson(recordFile);
        rmSync(recordFile, { force: true });
      } catch (e) {
        console.error(`check: no record from the ${tag} run (${e.message})`);
      }
      done({ code: code ?? 1, record });
    });
  });
}

/** Runs `files` here: the listed solo files alone first, the rest `conc` at a time. */
async function runHere(files, conc, tag, tempDir) {
  let solo = [];
  try {
    const listed = new Set(soloTests(ROOT));
    solo = files.filter((f) => listed.has(f));
  } catch (e) {
    console.error(`check: cannot read scripts/solo-tests.txt (${e.message}) -- no file runs alone`);
  }
  const rest = files.filter((f) => !solo.includes(f));
  const runs = [];
  if (solo.length > 0) {
    console.log(`check: alone, one at a time: ${solo.join(', ')}`);
    runs.push(await runTests(solo, 1, `${tag}-solo`, tempDir));
  }
  if (rest.length > 0) runs.push(await runTests(rest, conc, tag, tempDir));
  const record = { files: {} };
  let complete = true;
  for (const r of runs) {
    if (r.record === null) complete = false;
    else Object.assign(record.files, r.record.files);
  }
  // A run that ended red without one of ITS OWN files failing (killed, crashed, no record): nothing names the cause.
  const unexplained = runs.some((r) => r.code !== 0 && (r.record === null || !Object.values(r.record.files).some((x) => x.fail > 0)));
  return { code: runs.find((r) => r.code !== 0)?.code ?? 0, record, complete, unexplained };
}

/** A fresh temp folder for this run's tests, unless the caller (proof.ps1) already gave one. */
function ownTempDir() {
  if (basename(dirname(tmpdir())) === 'senka-test-tmp') return { dir: null, remove: () => {} };
  const base = testTempBase();
  const swept = sweepStaleRuns(base);
  for (const f of swept.failed) console.error(`check: could not remove an old temp folder (${f})`);
  const dir = join(base, `run-check-${process.pid}-${Date.now()}`);
  try {
    mkdirSync(dir, { recursive: true });
  } catch (e) {
    console.error(`check: cannot create a temp folder for this run (${e.message}) -- the tests use the system one`);
    return { dir: null, remove: () => {} };
  }
  return {
    dir,
    remove: () => {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
      } catch (e) {
        console.error(`check: could not remove this run's temp folder ${dir} (${e.message}) -- the next run sweeps it after 24 h`);
      }
    },
  };
}

/**
 * The Windows half of the whole suite, the way the merge queue runs it:
 * scripts/test-windows.ps1 keeps what needs this computer here and sends the
 * rest to the owner's second PC (home network), and falls back to all of it
 * here. A tree without that script runs the half here. Returns its exit code
 * and the failure record its last test run wrote (null when none).
 */
function runWindowsHalf() {
  const out = join(tmpdir(), `senka-check-windows-${process.pid}-${Date.now()}.json`);
  rmSync(out, { force: true });
  const split = join(ROOT, 'scripts', 'test-windows.ps1');
  const [exe, args] = process.platform === 'win32' && existsSync(split)
    ? ['powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', split]]
    : [process.execPath, [join(ROOT, 'scripts', 'run-tests.mjs'), 'windows']];
  const r = spawnSync(exe, args, { cwd: ROOT, stdio: 'inherit', windowsHide: true, env: { ...process.env, PROOF_TEST_FAILURES_FILE: out } });
  if (r.error) console.error(`check: could not start the Windows half (${r.error.message})`);
  let record = null;
  try {
    record = readJson(out);
    rmSync(out, { force: true });
  } catch (e) {
    // Its exit code still decides; without the record a red names no file.
    if (e.code !== 'ENOENT') console.error(`check: the Windows half's failure record is unreadable (${e.message})`);
  }
  return { code: r.status ?? 1, record };
}

async function workerMain(opts) {
  const files = decodeList(opts.filesGz);
  const temp = ownTempDir();
  const r = await runHere(files, opts.threads, 'worker', temp.dir);
  temp.remove();
  // One line, last: the caller reads each file's result from it.
  console.log(`CHECK-RECORD ${JSON.stringify({ files: r.record.files, complete: r.complete, node: process.version })}`);
  process.exitCode = r.code;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if ('error' in opts) {
    console.error(`check: ${opts.error}`);
    process.exit(2);
  }
  if (opts.worker) return workerMain(opts);
  let given = opts.files;
  // The whole suite, for a session's own full proof (scripts/proof.ps1): the
  // files that can run on Linux go through the split below; the Windows half
  // runs after them, the way the merge queue runs it (runWindowsHalf).
  let windowsHalf = [];
  if (opts.all) {
    try {
      const win = new Set(windowsOnly(ROOT));
      const all = allTests(ROOT);
      windowsHalf = all.filter((f) => win.has(f));
      given = all.filter((f) => !win.has(f));
    } catch (e) {
      console.error(`check: cannot list the suite (${e.message})`);
      process.exit(2);
    }
  }
  if (opts.list !== null) {
    try {
      given = given.concat(readFileSync(opts.list, 'utf8').replace(/^﻿/, '').split(/\r?\n/));
    } catch (e) {
      console.error(`check: cannot read the list ${opts.list}: ${e.message}`);
      process.exit(2);
    }
  }
  const files = normalizeFiles(given);
  const missing = files.filter((f) => !existsSync(join(ROOT, f)));
  if ((files.length === 0 && windowsHalf.length === 0) || missing.length > 0) {
    // Never a smaller run: a name that is not a file is a broken call.
    console.error(missing.length > 0 ? `check: not in this tree: ${missing.join(', ')}` : 'check: no test file given');
    process.exit(2);
  }
  const cfg = readConfig();
  const platform = process.platform;
  const perFile = (p) => (positive(cfg.secondsPerFile?.[p]) ?? (p === 'win32' ? 24 : 3)) * 1000;
  const inside = process.env.PROOF_TEST_SLOT_HELD === '1' || process.env.NODE_TEST_CONTEXT !== undefined || process.env.VITEST !== undefined;
  const sized = threadsFor(files.length, cfg.sizes);
  const threads = opts.threads ?? positive(process.env.SENKA_CHECK_THREADS) ?? (inside || platform !== 'win32' ? positive(cfg.concurrencyWithoutBudget) ?? 6 : sized ?? 6);
  const store = readDurations();
  const before = estimate(files, store[platform], perFile(platform), threads);
  const said = `about ${secs(before.ms)} on ${threads} thread(s) here (${files.length} file(s), ${before.timed} timed before)`;
  if (opts.estimate) {
    console.log(`check: ${said}`);
    return;
  }

  // Not inside a holder yet (a run by hand): take the threads first. The
  // budget is Windows-only -- named mutexes and a job object.
  const runner = join(ROOT, 'scripts', 'check-run.ps1');
  // SENKA_CHECK_REEXEC: started again once, never twice -- when the budget
  // stands aside (it fails open, loudly) this run is still not "inside", and
  // would start itself again for ever.
  if (platform === 'win32' && !inside && process.env.SENKA_CHECK_REEXEC !== '1' && existsSync(runner)) {
    // The command as one base64 token: PowerShell would read `--list` as its own parameter.
    const command = Buffer.from(JSON.stringify([process.execPath, ...process.argv.slice(1)]), 'utf8').toString('base64');
    const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', runner, '-Threads', String(sized ?? 0), '-What', `tests run by hand in ${basename(ROOT)}: ${files.length} file(s)`, '-CommandB64', command];
    const r = spawnSync('powershell', args, { stdio: 'inherit', windowsHide: true, env: { ...process.env, SENKA_CHECK_REEXEC: '1' } });
    if (r.error) console.error(`check: could not start inside the check budget (${r.error.message})`);
    process.exit(r.status ?? 1);
  }

  // ---- the split: what must stay here, what may go to the second computer
  let pinned = new Set(files);
  const workers = pickWorkers(cfg);
  const worker = workers[0] ?? null;
  if (worker !== null) {
    try {
      const win = new Set(windowsOnly(ROOT));
      const solo = new Set(soloTests(ROOT));
      pinned = new Set(files.filter((f) => win.has(f) || solo.has(f)));
    } catch (e) {
      console.error(`check: cannot tell which tests need this computer (${e.message}) -- all run here`);
    }
  }
  const pctOf = (w) => (w?.kind === 'server' ? serverPlaces(w)[0].pct : positive(w?.cpuPercent) ?? positive(cfg.workerCpuPercent) ?? 75);
  const workerPct = pctOf(worker);
  const workerThreads = Math.max(1, Math.floor(((positive(worker?.threads) ?? 16) * workerPct) / 100));
  const linuxMs = (f) => (store.linux?.[f]?.ms > 0 ? store.linux[f].ms : perFile('linux'));
  const hereMs = (f) => (store[platform]?.[f]?.ms > 0 ? store[platform][f].ms : perFile(platform));
  const plan = planShare(files, {
    pinned,
    local: { threads, ms: hereMs },
    remote: worker === null ? null : { threads: workerThreads, ms: linuxMs, startMs: REMOTE_START_MS },
    minFiles: positive(cfg.shareMinFiles) ?? 8,
  });
  const name = worker === null ? '' : workerName(worker);
  if (plan.remote.length > 0) console.log(`check: ${plan.local.length} file(s) here on ${threads} thread(s), ${plan.remote.length} on ${name} (${workerThreads} of its threads, ${workerPct}%) -- ${files.length} in all`);
  else console.log(`check: ${said}`);

  const started = Date.now();
  const temp = ownTempDir();
  const failedFiles = new Set();
  const record = { files: {} };
  let red = false;
  let unknownRed = false;
  const remoteTook = { ms: 0, files: 0 };
  /** Judges a run made here and keeps its record. */
  const takeHere = (sent, r) => {
    Object.assign(record.files, r.record.files);
    for (const f of sent) {
      const x = r.record.files[f];
      if (x?.fail > 0) {
        red = true;
        failedFiles.add(f);
      } else if (!(x?.pass > 0)) {
        // No result, or it ran no test: the caller's rerun of ANOTHER file must never turn this green.
        red = true;
        unknownRed = true;
      }
    }
    if (r.code !== 0) red = true;
    if (r.unexplained) unknownRed = true;
    saveDurations((s) => learn(s, platform, r.record));
  };

  let remoteRun = null;
  if (plan.remote.length > 0) {
    const stageSec = positive(process.env.SENKA_PROOF_STAGE_SEC) ?? 900;
    const list = encodeList(plan.remote);
    // One limit for all of them together, inside this stage's: a part that hangs there must leave time to run it here.
    const limitSec = Math.max(60, Math.min(600, Math.floor(stageSec / 2)));
    // The whole suite waits longer for the other computer: here its Linux part takes half an hour.
    const waitBusySec = opts.all ? (positive(cfg.workerWaitFullSec) ?? 600) : (positive(cfg.workerWaitSec) ?? 60);
    const start = async (w, leftSec) => {
      const base = {
        root: ROOT,
        ssh: w.ssh,
        port: positive(w.port) ?? positive(cfg.workerPort) ?? 8080,
        machine: typeof w.machine === 'string' ? w.machine : '',
        commandB64: Buffer.from(remoteScript(pctOf(w), list), 'utf8').toString('base64'),
        timeoutSec: Math.min(limitSec, leftSec),
        waitBusySec,
      };
      const r = await (w.kind === 'server' ? runOnServer(base, serverPlaces(w), list) : runOnWorker(base));
      // The Node this repository needs is not there: no verdict, like a computer that did not answer.
      const noNode = r.ok ? r.lines.find((l) => l.startsWith('CHECK-NO-NODE ')) : undefined;
      return noNode === undefined ? r : { ok: false, why: noNode.slice('CHECK-NO-NODE '.length) };
    };
    // Never later than one computer alone could answer (its wait and its run): asking a second one adds no time.
    remoteRun = offerPart(workers, start, (w, r) => noteWorker(w, r, plan.remote.length), Date.now() + (limitSec + waitBusySec) * 1000);
  }
  if (plan.local.length > 0) takeHere(plan.local, await runHere(plan.local, threads, 'here', temp.dir));
  let again = [];
  if (remoteRun !== null) {
    const r = await remoteRun;
    if (!r.ok) {
      // Never a verdict on the code: that part runs here instead.
      console.log(`check: no other computer took the part (${r.why}) -- running those ${plan.remote.length} file(s) here`);
      again = plan.remote;
    } else {
      let theirs = null;
      const line = r.lines.filter((l) => l.startsWith('CHECK-RECORD ')).pop();
      try {
        if (line !== undefined) theirs = JSON.parse(line.slice('CHECK-RECORD '.length));
      } catch {
        theirs = null;
      }
      let allowed = [];
      try {
        allowed = skipsAllowed('remote', ROOT);
      } catch (e) {
        console.error(`check: cannot read scripts/remote-skips.txt (${e.message}) -- every skip there is run again here`);
      }
      const j = judgeRemote(plan.remote, theirs, r.exit, allowed);
      remoteTook.ms = r.ms;
      remoteTook.files = j.passed.length + j.failed.length;
      for (const f of [...j.passed, ...j.failed]) record.files[f] = theirs.files[f];
      if (theirs !== null) saveDurations((s) => learn(s, 'linux', { files: Object.fromEntries(j.passed.map((f) => [f, theirs.files[f]])) }));
      if (j.failed.length > 0) {
        red = true;
        for (const f of j.failed) failedFiles.add(f);
        // What failed there, as it was printed there.
        console.log(`check: RED on ${r.machine} (Linux): ${j.failed.join(', ')} -- its output:`);
        for (const l of r.lines.slice(-200)) console.log(`  | ${l}`);
      }
      console.log(`check: ${r.machine} ran ${remoteTook.files} of its ${plan.remote.length} file(s) in ${secs(r.ms)}${typeof theirs?.node === 'string' ? ` on Node ${theirs.node}` : ''}${j.again.length > 0 ? `; ${j.again.length} run again here (${j.again[0].why}${j.again.length > 1 ? ', ...' : ''})` : ''}`);
      again = j.again.map((a) => a.file);
    }
  }
  if (again.length > 0) takeHere(again, await runHere(again, threads, 'again', temp.dir));
  temp.remove();

  // The Windows half -- also after a red Linux half: proof.ps1 runs red files
  // once more alone and may call them flaky, and that must never turn a suite
  // green whose Windows half did not run. Its own runner holds that no
  // Windows-only test skipped itself everywhere.
  let winPass = 0;
  let winFail = 0;
  if (windowsHalf.length > 0) {
    console.log(`check: the Windows half (${windowsHalf.length} file(s)) -- what needs this computer runs here, the rest on the second PC`);
    const w = runWindowsHalf();
    const named = normalizeFiles(Array.isArray(w.record?.files) ? w.record.files.map(String) : []);
    for (const f of named) failedFiles.add(f);
    winPass = Number(w.record?.pass) || 0;
    winFail = Number(w.record?.fail) || 0;
    if (w.code !== 0) {
      red = true;
      // Red with no file named (a skip that ran nowhere, a crash): nothing to run again as if it were the cause.
      if (named.length === 0) unknownRed = true;
    }
  }

  // The caller's failure record (scripts/failed-files-reporter.mjs's shape):
  // proof.ps1 runs the red files once more, alone, from it.
  const out = process.env.PROOF_TEST_FAILURES_FILE;
  if (out) {
    let pass = winPass;
    let fail = winFail;
    for (const r of Object.values(record.files)) {
      pass += r.pass;
      fail += r.fail;
    }
    const list = [...failedFiles].map((f) => join(ROOT, f));
    // A red with no file named is "?": a path no tree holds, so nothing is re-run as if it were the cause.
    if (red && (unknownRed || list.length === 0)) list.push('?');
    try {
      writeFileSync(out, JSON.stringify({ files: list, pass, fail: red ? Math.max(1, fail) : fail }), 'utf8');
    } catch (e) {
      console.error(`check: the failure record was not written (${e.message})`);
    }
  }
  const took = Date.now() - started;
  const ran = files.length + (windowsHalf.length > 0 && winPass + winFail > 0 ? windowsHalf.length : 0);
  console.log(`check: ${red ? 'RED' : 'green'} -- ${ran} file(s) in ${secs(took)}${plan.remote.length === 0 && windowsHalf.length === 0 ? ` (estimated ${secs(before.ms)})` : ''}`);
  process.exitCode = red ? 1 : 0;
}

// realpath on both sides: through a junction or an 8.3 short path the two
// spellings differ, and a guard that compares spellings would run nothing and exit 0.
const isMain = (() => {
  try {
    return process.argv[1] !== undefined && realpathSync(process.argv[1]).toLowerCase() === realpathSync(fileURLToPath(import.meta.url)).toLowerCase();
  } catch {
    return false;
  }
})();
if (isMain) await main();
else if (process.argv[1] !== undefined && /[\\/]check\.mjs$/i.test(process.argv[1])) {
  // Started as the script but the paths did not match: never a silent green.
  console.error('check: started as a script but could not confirm it -- refusing to report green');
  process.exitCode = 2;
}
