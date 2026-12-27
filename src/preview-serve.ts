/**
 * The preview button: open the preview, and START it first when it is down.
 *
 * Until 2026-10-11 the pill only probed a fixed address and, when nothing
 * answered, said "the preview is not answering -- start it first". The owner
 * then had to ask for it to be started and press again. His words: "kliknuo
 * sam preview, otvori ga. Ako nije upaljen, upali ga." So a press now means:
 * make it answer, then show it.
 *
 * Which repository has which preview is CONFIGURATION (config/previews.json),
 * never code: each entry names a repository's main checkout, the address its
 * preview answers on, and the command that starts it. One entry per
 * repository, so the same button works in every repository that has one, and
 * a repository with no entry is told so instead of being sent to another
 * project's server (measured 2026-09-24: a Senka session opened Stvorio's).
 *
 * The preview runs from its own worktree (`<repo>-wt/preview` unless the entry
 * names one), never from the owner's checkout. An entry with `follow` keeps
 * that worktree detached at the tip of a branch (Senka: `development`) and
 * restarts the server when the tip moved -- a restart on the same commit would
 * only LOOK fresh. An entry without `follow` (Stvorio: its preview is every
 * active branch merged by its own tooling) is never moved, only started.
 *
 * A server this module did not start is never killed: a port that answers
 * with a process nobody recorded is opened as it is, and said so.
 */

import { spawn } from 'node:child_process';
import { existsSync, openSync, closeSync } from 'node:fs';
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { uptime } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { gitBin } from './git-bin.ts';

export interface PreviewSpec {
  /** What the owner calls it, e.g. "Senka". */
  readonly name: string;
  /** The repository's main checkout, absolute after loading (`~/` expanded). */
  readonly repo: string;
  /** Where the preview answers, e.g. http://127.0.0.1:7788/. */
  readonly url: string;
  /** The preview's own folder; `<repo>-wt/preview` when absent. */
  readonly worktree: string;
  /** argv of the command that starts it, run in `worktree`. */
  readonly start: readonly string[];
  /** Set for the started process. */
  readonly env: Readonly<Record<string, string>>;
  /** Removed from the started process's environment (the live daemon's own settings). */
  readonly unsetEnv: readonly string[];
  /** Keep the worktree detached at this branch's tip, creating it when missing. */
  readonly follow: string | null;
  /** Copied from the live daemon's state into `<worktree>/state` once, when that has none. */
  readonly seedState: readonly string[];
  /** How long the server may take to answer after a start. */
  readonly startTimeoutMs: number;
}

const DEFAULT_TIMEOUT_MS = 120_000;

/** Merge job states that never run again (same set as merge-jobs.ts TERMINAL). */
const FINISHED_JOB: ReadonlySet<string> = new Set(['merged', 'already-merged', 'needs-owner', 'failed']);

/** `~/x` -> `<home>/x`; a relative path is taken from `base`. */
function expand(p: string, home: string, base: string): string {
  const raw = p.startsWith('~/') || p.startsWith('~\\') ? join(home, p.slice(2)) : p;
  return isAbsolute(raw) ? resolve(raw) : resolve(base, raw);
}

function strings(v: unknown): string[] | null {
  return Array.isArray(v) && v.every((x) => typeof x === 'string') ? (v as string[]) : null;
}

/**
 * Read config/previews.json. Absent is normal (an install with no preview):
 * no entries and no problem. A file that exists but cannot be used is a
 * problem, said by name -- and the entries that ARE usable still load.
 */
export async function loadPreviewSpecs(
  file: string,
  home: string,
): Promise<{ readonly specs: readonly PreviewSpec[]; readonly problem: string | null }> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { specs: [], problem: null };
    return { specs: [], problem: `previews: ${file} could not be read: ${String(e)}` };
  }
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch (e) {
    return { specs: [], problem: `previews: ${file} is not valid JSON: ${(e as Error).message}` };
  }
  const list = (doc as { previews?: unknown } | null)?.previews;
  if (!Array.isArray(list)) return { specs: [], problem: `previews: ${file} has no "previews" list` };
  const base = dirname(file);
  const specs: PreviewSpec[] = [];
  const bad: string[] = [];
  for (const [i, raw] of list.entries()) {
    const e = raw as Record<string, unknown>;
    const name = typeof e['name'] === 'string' ? e['name'] : `#${i + 1}`;
    const start = strings(e['start']);
    if (typeof e['repo'] !== 'string' || typeof e['url'] !== 'string' || start === null || start.length === 0) {
      bad.push(`${name}: needs "repo", "url" and a non-empty "start" list`);
      continue;
    }
    try {
      new URL(e['url']);
    } catch {
      bad.push(`${name}: "${e['url']}" is not a URL`);
      continue;
    }
    // A field that is present but malformed refuses the entry: `unsetEnv` read
    // as [] would start a preview that inherits what it was meant to drop.
    const wrong: string[] = [];
    if (e['unsetEnv'] !== undefined && strings(e['unsetEnv']) === null) wrong.push('"unsetEnv" must be a list of names');
    if (e['seedState'] !== undefined && strings(e['seedState']) === null) wrong.push('"seedState" must be a list of names');
    if (e['startTimeoutSec'] !== undefined && !(typeof e['startTimeoutSec'] === 'number' && e['startTimeoutSec'] > 0)) wrong.push('"startTimeoutSec" must be a positive number');
    if (e['follow'] !== undefined && typeof e['follow'] !== 'string') wrong.push('"follow" must be a branch name');
    if (e['worktree'] !== undefined && typeof e['worktree'] !== 'string') wrong.push('"worktree" must be a path');
    const envRaw = e['env'] ?? {};
    if (typeof envRaw !== 'object' || envRaw === null || Array.isArray(envRaw) || Object.values(envRaw).some((v) => typeof v !== 'string')) {
      wrong.push('"env" must map names to strings');
    }
    if (wrong.length > 0) {
      bad.push(`${name}: ${wrong.join(', ')}`);
      continue;
    }
    const repo = expand(e['repo'], home, base);
    const env: Record<string, string> = { ...(envRaw as Record<string, string>) };
    specs.push({
      name,
      repo,
      url: e['url'],
      worktree: typeof e['worktree'] === 'string' ? expand(e['worktree'], home, base) : join(dirname(repo), `${basename(repo)}-wt`, 'preview'),
      start,
      env,
      unsetEnv: strings(e['unsetEnv']) ?? [],
      follow: typeof e['follow'] === 'string' && e['follow'] !== '' ? e['follow'] : null,
      seedState: strings(e['seedState']) ?? [],
      startTimeoutMs: typeof e['startTimeoutSec'] === 'number' && e['startTimeoutSec'] > 0 ? e['startTimeoutSec'] * 1000 : DEFAULT_TIMEOUT_MS,
    });
  }
  return { specs, problem: bad.length === 0 ? null : `previews: ${file}: ${bad.join('; ')}` };
}

/** git, stdout and stderr apart; never throws. */
function git(args: readonly string[], cwd: string): Promise<{ code: number; out: string; err: string }> {
  return new Promise((done) => {
    let child;
    try {
      child = spawn(gitBin(), [...args], { cwd, windowsHide: true });
    } catch (e) {
      done({ code: -1, out: '', err: String(e) });
      return;
    }
    let out = '';
    let err = '';
    child.stdout.on('data', (d: Buffer) => (out += d.toString()));
    child.stderr.on('data', (d: Buffer) => (err += d.toString()));
    child.on('error', (e) => done({ code: -1, out, err: e.message }));
    child.on('close', (code) => done({ code: code ?? -1, out: out.trim(), err: err.trim() }));
  });
}

/** The shared git directory of a folder, case-folded -- the repository's identity. */
async function identity(dir: string): Promise<string | { error: string } | null> {
  if (!existsSync(dir)) return null;
  const r = await git(['rev-parse', '--path-format=absolute', '--git-common-dir'], dir);
  if (r.code !== 0) return /not a git repository/i.test(r.err) ? null : { error: r.err || `git exited ${r.code}` };
  return resolve(r.out).toLowerCase();
}

/**
 * The entry for the repository `dir` is in, null when none matches, or why git
 * could not say. An entry whose repository is not on this machine simply never
 * matches -- the file is shared, the checkouts are not.
 */
export async function previewFor(
  specs: readonly PreviewSpec[],
  dir: string,
): Promise<PreviewSpec | null | { readonly error: string }> {
  if (specs.length === 0 || dir === '') return null;
  const mine = await identity(dir);
  if (mine === null) return null;
  if (typeof mine !== 'string') return { error: mine.error };
  const failed: string[] = [];
  for (const s of specs) {
    const theirs = await identity(s.repo);
    if (typeof theirs === 'string' && theirs === mine) return s;
    // Not on this machine (null) is normal; a checkout that IS here but git
    // cannot read might be this very repository -- said, never skipped.
    if (theirs !== null && typeof theirs !== 'string') failed.push(`${s.name} (${s.repo}): ${theirs.error}`);
  }
  return failed.length === 0 ? null : { error: `git could not read a configured preview repository: ${failed.join('; ')}` };
}

/** Does anything answer on `url`? Any HTTP answer counts; a self-signed loopback certificate is accepted. */
export function probe(url: string, timeoutMs = 3000): Promise<boolean> {
  return new Promise((resolveUp) => {
    try {
      const lib = url.startsWith('https:') ? httpsRequest : httpRequest;
      const r = lib(url, { method: 'HEAD', rejectUnauthorized: false, timeout: timeoutMs }, (res) => {
        res.resume();
        resolveUp(true);
      });
      r.on('error', () => resolveUp(false));
      r.on('timeout', () => {
        r.destroy();
        resolveUp(false);
      });
      r.end();
    } catch {
      resolveUp(false);
    }
  });
}

/** What was started, so a later press may restart it -- and only it. */
interface StartRecord {
  readonly pid: number;
  readonly at: string;
  readonly commit: string | null;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Stop a process and everything it started. */
function killTree(pid: number): Promise<void> {
  if (process.platform !== 'win32') {
    try {
      process.kill(-pid, 'SIGTERM');
    } catch {
      try {
        process.kill(pid, 'SIGTERM');
      } catch {
        /* already gone */
      }
    }
    return Promise.resolve();
  }
  return new Promise((done) => {
    const k = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true });
    k.on('error', () => done());
    k.on('close', () => done());
  });
}

export interface PreviewDeps {
  /** Where start records and server logs go (the live daemon's state). */
  readonly stateDir: string;
  readonly env: NodeJS.ProcessEnv;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly probe?: (url: string) => Promise<boolean>;
}

export type PreviewOutcome =
  | {
      readonly ok: true;
      readonly url: string;
      readonly name: string;
      /** True when this press started the server. */
      readonly started: boolean;
      /** What changed in the folder, when the press moved it. */
      readonly moved: string | null;
      /** Anything the owner should know (a refresh that could not be done). */
      readonly notes: readonly string[];
    }
  | { readonly ok: false; readonly url: string; readonly name: string; readonly error: string };

const inFlight = new Map<string, Promise<PreviewOutcome>>();

/** Where the start record of `spec`'s server lives (pid, when, commit). */
export function previewRecordFile(spec: PreviewSpec, stateDir: string): string {
  return join(stateDir, 'previews', `${basename(spec.worktree)}-${spec.name.replace(/[^a-z0-9-]/gi, '_')}.json`);
}

/**
 * Stop `spec`'s server -- only when THIS module started it: a live pid in its
 * start record, recorded since the machine last booted. A server on the same
 * port that nobody recorded is someone else's and is never touched.
 */
export async function stopPreview(spec: PreviewSpec, deps: PreviewDeps): Promise<{ ok: true } | { ok: false; error: string }> {
  const now = deps.now ?? Date.now;
  const isUp = deps.probe ?? ((u: string) => probe(u));
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const file = previewRecordFile(spec, deps.stateDir);
  let rec: StartRecord;
  try {
    rec = JSON.parse(await readFile(file, 'utf8')) as StartRecord;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { ok: false, error: `Senka did not start the server on ${spec.url}, so it is not stopped` };
    return { ok: false, error: `its start record ${file} is unreadable (${String(e)}), so it is not stopped` };
  }
  const bootedAt = now() - uptime() * 1000;
  if (typeof rec.pid !== 'number' || Date.parse(rec.at) < bootedAt || !alive(rec.pid)) {
    return (await isUp(spec.url))
      ? { ok: false, error: `the server on ${spec.url} is not the one Senka started, so it is not stopped` }
      : { ok: true };
  }
  await killTree(rec.pid);
  const until = now() + 15_000;
  while (now() < until && (await isUp(spec.url))) await sleep(300);
  return (await isUp(spec.url)) ? { ok: false, error: `the server on ${spec.url} did not stop` } : { ok: true };
}

/**
 * Make the preview answer. Two presses at once share one start.
 */
export function ensurePreview(spec: PreviewSpec, deps: PreviewDeps): Promise<PreviewOutcome> {
  const key = spec.worktree.toLowerCase();
  const running = inFlight.get(key);
  if (running !== undefined) return running;
  const p = ensureOnce(spec, deps).finally(() => inFlight.delete(key));
  inFlight.set(key, p);
  return p;
}

async function ensureOnce(spec: PreviewSpec, deps: PreviewDeps): Promise<PreviewOutcome> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = deps.now ?? Date.now;
  const isUp = deps.probe ?? ((u: string) => probe(u));
  const fail = (error: string): PreviewOutcome => ({ ok: false, url: spec.url, name: spec.name, error });
  const notes: string[] = [];
  const wt = spec.worktree;
  let moved: string | null = null;
  let needRestart = false;

  // 1. The folder: made when missing (follow only), moved onto the tip when behind.
  if (!existsSync(wt)) {
    if (spec.follow === null) return fail(`the preview folder ${wt} does not exist, and this entry does not say which branch to make it from`);
    const r = await git(['worktree', 'add', '--detach', wt, spec.follow], spec.repo);
    if (r.code !== 0) return fail(`could not make the preview folder ${wt} from ${spec.follow}: ${r.err || r.out}`);
    moved = `made ${wt} at ${spec.follow}`;
  } else if (spec.follow !== null) {
    const [tip, head] = await Promise.all([
      git(['rev-parse', '--verify', `refs/heads/${spec.follow}`], spec.repo),
      git(['rev-parse', 'HEAD'], wt),
    ]);
    if (tip.code !== 0) return fail(`could not read ${spec.follow} in ${spec.repo}: ${tip.err || tip.out}`);
    if (head.code !== 0) return fail(`could not read the preview folder ${wt}: ${head.err || head.out}`);
    if (tip.out !== head.out) {
      const dirty = await git(['status', '--porcelain', '--untracked-files=no'], wt);
      if (dirty.code !== 0) return fail(`could not read the preview folder ${wt}: ${dirty.err}`);
      if (dirty.out !== '') {
        notes.push(`the preview folder has uncommitted changes, so it was NOT moved to the newest ${spec.follow}; it shows ${head.out.slice(0, 7)}`);
      } else {
        const count = await git(['rev-list', '--count', `${head.out}..${tip.out}`], wt);
        const co = await git(['checkout', '--detach', tip.out], wt);
        if (co.code !== 0) return fail(`could not move the preview folder to ${spec.follow}: ${co.err || co.out}`);
        moved = `moved to the newest ${spec.follow} (${tip.out.slice(0, 7)}${count.code === 0 ? `, ${count.out} commit(s) newer` : ''})`;
        if (count.code !== 0) notes.push(`could not count the new commits: ${count.err || count.out}`);
        needRestart = true;
      }
    } else {
      // The folder is current, the server may not be: another hand moved the folder without a restart (TODO -471).
      const servedFrom = await readFile(previewRecordFile(spec, deps.stateDir), 'utf8').then((t) => (JSON.parse(t) as StartRecord).commit).catch(() => null);
      if (typeof servedFrom === 'string' && servedFrom !== head.out) needRestart = true;
    }
  }

  // 2. Already answering, and current: nothing to do.
  const recordFile = previewRecordFile(spec, deps.stateDir);
  const up = await isUp(spec.url);
  if (up && !needRestart) return { ok: true, url: spec.url, name: spec.name, started: false, moved, notes };

  // 3. Answering, but on old code: restart only what this module started.
  if (up && needRestart) {
    let rec: StartRecord | null = null;
    try {
      rec = JSON.parse(await readFile(recordFile, 'utf8')) as StartRecord;
    } catch (e) {
      // Absent = this module never started it. Anything else (unreadable,
      // corrupt) means it cannot tell whose server answers: said, not guessed.
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
        return fail(`the preview was moved to newer code but could not be restarted: its start record ${recordFile} is unreadable (${String(e)})`);
      }
    }
    // A pid recorded before the machine last booted may now be someone else's.
    const bootedAt = now() - uptime() * 1000;
    if (rec === null || typeof rec.pid !== 'number' || Date.parse(rec.at) < bootedAt || !alive(rec.pid)) {
      notes.push(`the server on ${spec.url} was not started by Senka, so it was not restarted; it may still show the older code`);
      return { ok: true, url: spec.url, name: spec.name, started: false, moved, notes };
    }
    await killTree(rec.pid);
    const until = now() + 15_000;
    while (now() < until && (await isUp(spec.url))) await sleep(300);
    if (await isUp(spec.url)) {
      notes.push(`the old server on ${spec.url} did not stop, so it still shows the older code`);
      return { ok: true, url: spec.url, name: spec.name, started: false, moved, notes };
    }
  }

  // 4. Seed the preview's own state once, so it is not an empty shell.
  if (spec.seedState.length > 0) {
    // Every start tops the preview's state up from the live one, so it sees
    // today's sessions and merges (measured 2026-10-15: a copy made once on
    // 10-11 left it 49 sessions short and with no merge record). Files the
    // preview already has are never overwritten.
    const target = join(wt, 'state');
    await mkdir(target, { recursive: true });
    for (const item of spec.seedState) {
      const from = join(deps.stateDir, item);
      if (!existsSync(from)) continue;
      const to = join(target, item);
      const copy = (src: string, dst: string, filter?: (s: string) => boolean) =>
        cp(src, dst, { recursive: true, force: false, errorOnExist: false, ...(filter ? { filter } : {}) });
      try {
        if (item === 'merges') {
          // Only FINISHED jobs: the preview's daemon re-runs every unfinished
          // one at startup, and must never merge anything.
          const { readdir } = await import('node:fs/promises');
          await mkdir(to, { recursive: true });
          for (const f of await readdir(from)) {
            if (!f.endsWith('.json') || existsSync(join(to, f))) continue;
            try {
              const j = JSON.parse(await readFile(join(from, f), 'utf8')) as { state?: string };
              if (j.state !== undefined && FINISHED_JOB.has(j.state)) await copy(join(from, f), join(to, f));
            } catch (e) {
              notes.push(`skipped merge record ${f}: ${String(e)}`);
            }
          }
        } else {
          await copy(from, to);
        }
      } catch (e) {
        notes.push(`could not copy ${item} into the preview: ${String(e)}`);
      }
    }
  }

  // 5. Start it, detached: it outlives this daemon's restarts.
  await mkdir(join(deps.stateDir, 'previews'), { recursive: true });
  const log = recordFile.replace(/\.json$/, '.log');
  const env: NodeJS.ProcessEnv = { ...deps.env };
  for (const k of spec.unsetEnv) delete env[k];
  Object.assign(env, spec.env);
  let fd: number;
  try {
    fd = openSync(log, 'a');
  } catch (e) {
    return fail(`could not open the preview log ${log}: ${String(e)}`);
  }
  let exited: number | null = null;
  let spawnError: string | null = null;
  let pid: number | undefined;
  try {
    const child = spawn(spec.start[0] as string, spec.start.slice(1), {
      cwd: wt,
      env,
      detached: true,
      stdio: ['ignore', fd, fd],
      windowsHide: true,
    });
    pid = child.pid;
    child.on('error', (e) => (spawnError = e.message));
    child.on('exit', (code) => (exited = code ?? -1));
    child.unref();
  } catch (e) {
    spawnError = String(e);
  } finally {
    closeSync(fd);
  }
  if (pid === undefined) return fail(`could not start "${spec.start.join(' ')}" in ${wt}: ${spawnError ?? 'no process'}`);
  const head = await git(['rev-parse', 'HEAD'], wt);
  const rec: StartRecord = { pid, at: new Date(now()).toISOString(), commit: head.code === 0 ? head.out : null };
  await writeFile(recordFile, JSON.stringify(rec, null, 2), 'utf8').catch((e: unknown) => {
    notes.push(`the start record could not be written (${String(e)}), so a later press cannot restart this server`);
  });

  // 6. Wait until it answers -- or say exactly why it did not.
  const until = now() + spec.startTimeoutMs;
  while (now() < until) {
    if (await isUp(spec.url)) return { ok: true, url: spec.url, name: spec.name, started: true, moved, notes };
    if (spawnError !== null || exited !== null) break;
    await sleep(500);
  }
  const tail = await readFile(log, 'utf8').then((t) => t.trim().split('\n').slice(-4).join(' | ').slice(-500), () => '');
  if (spawnError !== null) return fail(`"${spec.start.join(' ')}" could not start: ${spawnError}`);
  if (exited !== null) return fail(`the preview server exited (code ${exited}) before answering${tail ? `: ${tail}` : ''} -- log: ${log}`);
  return fail(`the preview server was started but did not answer on ${spec.url} within ${Math.round(spec.startTimeoutMs / 1000)} s${tail ? `: ${tail}` : ''} -- log: ${log}`);
}

/**
 * From a terminal, in any repository: `node --experimental-strip-types
 * src/preview-serve.ts [folder]` starts that repository's preview when it is
 * down and prints its address. The same entries and the same steps as the
 * button.
 */
if (process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))) {
  const here = resolve(dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
  const home = process.env['USERPROFILE'] ?? process.env['HOME'] ?? '';
  const { specs, problem } = await loadPreviewSpecs(join(here, 'config', 'previews.json'), home);
  if (problem !== null) console.error(problem);
  const dir = resolve(process.argv[2] ?? process.cwd());
  const spec = await previewFor(specs, dir);
  if (spec === null || 'error' in spec) {
    console.error(spec === null ? `no preview is configured for the repository of ${dir} (config/previews.json)` : `git did not answer: ${spec.error}`);
    process.exit(2);
  }
  // The start record lives in the MAIN checkout's state: run from a session's worktree, this folder's own
  // state would not know the server Senka started, and the folder would move without a restart (TODO -471).
  const common = await git(['rev-parse', '--path-format=absolute', '--git-common-dir'], here);
  const r = await ensurePreview(spec, { stateDir: join(common.code === 0 ? dirname(common.out) : here, 'state'), env: process.env });
  if (!r.ok) {
    console.error(r.error);
    process.exit(1);
  }
  for (const n of r.notes) console.log(`note: ${n}`);
  if (r.moved !== null) console.log(r.moved);
  console.log(`${r.name} preview ${r.started ? 'started and ' : ''}answering: ${r.url}`);
}
