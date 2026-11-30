/**
 * The box: a vendor CLI with ALL of its own tools, and none of this machine.
 *
 * Senka turns Claude Code's and Codex's own tools off (cli-provider.ts) because
 * they would run in the vendor's process, past Senka's gate. The box lets them
 * keep every tool by moving the whole CLI into a container that has nothing
 * worth protecting and no way out:
 *
 *   - its only files are a FRESH clone of the delegate's branch (tracked files,
 *     so no `.env.local`, no keys, no other session's work), in a folder of its
 *     own -- never the worktree itself, never the host repository;
 *   - its network is a per-box `--internal` Docker network whose only exit is a
 *     CONNECT proxy (runners/box/proxy.mjs) to the vendor's API host on 443.
 *     Measured 2026-10-03: without this, a container reached the live daemon as
 *     the owner; with it, the host is unreachable and only the vendor answers;
 *   - its one credential is the vendor key, passed into the docker process's
 *     environment and named in argv, never valued there;
 *   - it has no remote. Its work comes OUT by Senka PULLING it: after the box
 *     exits, the host fetches the box's branch and fast-forwards the delegate's
 *     branch to it. From there the existing write-delegate path runs unchanged
 *     -- the proof on the host, commit-by-name under the commit gate, `adopt`.
 *
 * Fails loudly, never around itself: Docker not answering, the image not
 * building, the proxy not starting -- each is the result, and there is NO
 * fallback to running the CLI with its tools outside the box. That fallback
 * is the hole this module exists to close.
 *
 * Codex runs on the owner's ChatGPT SUBSCRIPTION, never an API key, and the
 * login never enters the box. It is split in two containers (measured
 * 2026-10-03, Codex 0.153.4):
 *
 *   - the HANDS are the box above, running `codex exec-server`: every shell
 *     command and every patch the model makes executes HERE, on the clone. No
 *     login, and no network at all -- not even the proxy;
 *   - the HEAD runs the Codex model loop with a copy of the login that has its
 *     refresh token removed, handed in over `docker exec` stdin (never a file
 *     on this machine). Of the repository it sees only plain-file copies of
 *     the instruction files (AGENTS.md), taken before the worker runs -- never
 *     the clone the hands write, where a link or a git config the worker made
 *     would resolve or execute next to the login -- and it reaches only
 *     chatgpt.com through the proxy.
 */

import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { copyFile, lstat, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { noHooksConfig } from './git-no-hooks.ts';
import { gitBin } from './git-bin.ts';
import { SHELL_PREAMBLE } from './no-prompt.ts';
import { dshSettings, dshStream } from './dsh-live.ts';
import { kimiStream } from './kimi-live.ts';
import { KNOWN_PROVIDERS, type ProviderConfig } from './providers.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
/** Image recipe and proxy, shipped with Senka (runners/box). */
export const BOX_DIR = resolve(HERE, '..', 'runners', 'box');

/**
 * Kimi and DeepSeek run as THEMSELVES: the Kimi Code CLI on the Kimi plan key,
 * the DeepSeek Harness on the DeepSeek platform key -- the same CLIs Senka drives on the
 * host (kimi-live.ts, dsh-live.ts), here with all their own tools on. Gemini is
 * not here: agy signs in with the owner's Google account (no key), and that
 * login would have to enter the box.
 */
export type BoxVendor = 'claude' | 'codex' | 'kimi' | 'deepseek';

/** How one vendor runs in a box. Secrets are VALUES here and only ever reach the docker process's environment. */
export interface BoxCredential {
  readonly vendor: BoxVendor;
  /** Name -> value, passed as `-e NAME` (no value in argv). */
  readonly secrets: Readonly<Record<string, string>>;
  /** Non-secret settings, passed as `-e NAME=value`. */
  readonly vars: Readonly<Record<string, string>>;
  /** Hosts the proxy lets the box reach, port 443 only. */
  readonly allow: readonly string[];
  readonly model?: string;
  /** For the panel and the report: which account answered. */
  readonly label: string;
  /**
   * Codex only: the ChatGPT login as auth.json text, refresh token REMOVED.
   * Handed to the head over `docker exec` stdin; never written on this machine.
   */
  readonly login?: string;
  /** Codex only: when the login's access token expires (ms since epoch); null when it could not be read. */
  readonly expiresAt?: number | null;
}

export interface BoxOptions {
  /** The delegate's worktree: cloned FROM, and fast-forwarded to the box's work. */
  readonly worktree: string;
  /** Where the box's own folder lives (state/boxes). */
  readonly stateDir: string;
  readonly task: string;
  /** Senka's rules for the worker, appended to the CLI's own system prompt. */
  readonly system: string;
  readonly credential: BoxCredential;
  readonly timeoutMs?: number;
  readonly maxTurns?: number;
  readonly shouldStop?: () => boolean;
  readonly onEvent?: (detail: string) => void;
  /** Tests: the docker binary. */
  readonly docker?: string;
  /** Senka's MCP door for this run (box-door.ts), opened by the daemon. Absent: the box has no MCP at all. */
  readonly door?: BoxDoor;
}

/** Where the proxy relays the box's MCP calls. The token never enters the box -- only the proxy. */
export interface BoxDoor {
  /** Senka's per-run route as the proxy reaches it, e.g. https://host.docker.internal:7777/box-door/<id>. */
  readonly url: string;
  readonly token: string;
  /** SHA-256 fingerprint of Senka's certificate (AA:BB:...), required for https. */
  readonly pin: string | null;
  /** The tool names the box will see, for its instructions. */
  readonly tools: readonly string[];
}

/** One of the repository's own checks, run in the box on the final work. */
export interface BoxCheck {
  readonly name: string;
  /** Exit code; null when it did not run or left no code. */
  readonly code: number | null;
  readonly tail: string;
}

/** Which of the repository's scripts the box runs as its checks: typecheck and test, when the repo defines them. */
export function boxChecks(packageJson: string): string[] {
  try {
    const s = (JSON.parse(packageJson) as { scripts?: Record<string, unknown> }).scripts ?? {};
    return ['typecheck', 'test'].filter((k) => typeof s[k] === 'string' && (s[k] as string).trim() !== '');
  } catch {
    return [];
  }
}

/** What the box worker is told about its own box, appended to Senka's rules. */
export function boxBrief(o: { readonly nodeModules: 'ready' | 'none' | 'failed'; readonly checks: readonly string[]; readonly door?: BoxDoor }): string {
  const lines = [
    '',
    '## This box',
    'You run in an isolated container: a clean copy of the repository at /work, and a network that reaches only your model API.',
    "Instructions above about Senka's own tools (done, delegate, adopt, approvals) are for the worker that sent you here, not for you: you do the task with your own tools and finish with a plain-text report.",
    // Measured 2026-10-04 on the live daemon: the owner's rules ("never work on
    // main", "a new job is a new branch") made Codex create its own branch, and
    // the run was refused as "left branch box". Here the branch IS the isolation.
    'Work and commit on the branch you are on, `box`: it already IS this job\'s own branch, made for you. Do not create, switch or delete branches, and ignore any rule above about making a new branch or worktree -- Senka brings out only the commits on `box`, and refuses the run if you leave it.',
  ];
  if (o.nodeModules === 'ready') {
    lines.push(
      "node_modules is installed (Linux, from the repository's lockfile) and READ-ONLY. You cannot npm install or add a package; if the job needs one, say so in your final report.",
      o.checks.length > 0
        ? `Run the repository's own checks before you finish (${o.checks.map((c) => `npm run ${c}`).join(', ')}) and fix what your change broke. ` +
          'A failure in code you did not touch is not yours to fix (some suites need Windows) -- name it in your report and leave it. ' +
          "The checks run again after you, and Senka's proof on the host decides."
        : 'The repository defines no typecheck or test script.',
    );
  } else {
    lines.push(o.nodeModules === 'failed' ? 'node_modules could not be installed for this box, so the checks cannot run here; Senka runs its proof on the host.' : 'There is no node_modules in this box (the repository has no package-lock.json).');
  }
  if (o.door !== undefined && o.door.tools.length > 0) {
    lines.push(
      `Senka's MCP server "senka" gives you these tools, each checked by Senka's policy: ${o.door.tools.join(', ')}.`,
      'A call that needs the owner\'s approval comes back with "needsApproval": do not retry it -- name it in your final report and Senka will do it after you.',
    );
  } else {
    lines.push('You have no MCP tools here.');
  }
  return lines.join('\n');
}

export type BoxResult =
  | {
      readonly ok: true;
      readonly report: string;
      /** Commits the box made on top of the delegate's base, now on the delegate's branch. */
      readonly commits: number;
      readonly usage: { inputTokens: number; outputTokens: number; cachedTokens: number; model: string } | null;
      readonly usd: number | null;
      /** Every CONNECT the proxy saw, as `ALLOW host:443` / `DENY host:port`. */
      readonly proxyLog: readonly string[];
      readonly notes: readonly string[];
      /** The repository's checks run in the box on the final work; empty when none ran. */
      readonly checks?: readonly BoxCheck[];
      /** Why no checks ran, when none did. */
      readonly noChecksWhy?: string;
    }
  | { readonly ok: false; readonly why: string; readonly proxyLog: readonly string[]; readonly notes: readonly string[] };

interface Ran {
  readonly code: number;
  readonly out: string;
  readonly err: string;
}

function exec(file: string, args: readonly string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv; stdin?: string; timeoutMs?: number; signal?: AbortSignal } = {}): Promise<Ran> {
  return new Promise((done) => {
    const c = spawn(file, [...args], {
      ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
      env: opts.env ?? process.env,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    let settled = false;
    const finish = (r: Ran): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      done(r);
    };
    const timer = setTimeout(() => {
      c.kill();
      finish({ code: -1, out, err: `${err}\n[timed out after ${opts.timeoutMs} ms]` });
    }, opts.timeoutMs ?? 120_000);
    c.stdout.on('data', (d: Buffer) => (out += d.toString('utf8')));
    c.stderr.on('data', (d: Buffer) => (err += d.toString('utf8')));
    c.on('error', (e) => finish({ code: -1, out, err: `${err}\n${e.message}` }));
    c.on('close', (code) => finish({ code: code ?? -1, out, err }));
    c.stdin.on('error', () => undefined);
    c.stdin.end(opts.stdin ?? '');
  });
}

const git = (args: readonly string[], cwd: string) => exec(gitBin(), ['-c', 'core.quotepath=false', ...args], { cwd });

/** Is Docker answering? Its own words when not -- e.g. the engine that hung for 59 h on 2026-09-29. */
export async function dockerHealth(docker = 'docker'): Promise<{ ok: true; version: string } | { ok: false; why: string }> {
  const r = await exec(docker, ['info', '--format', '{{.ServerVersion}}'], { timeoutMs: 20_000 });
  const v = r.out.trim();
  if (r.code === 0 && /^\d/.test(v)) return { ok: true, version: v };
  return { ok: false, why: `Docker is not answering (${(r.err || r.out).trim().split(/\r?\n/).slice(-1)[0] ?? `exit ${r.code}`}). Start Docker Desktop; if it hangs, quit it, run "wsl --shutdown", and start it again.` };
}

/** The image tag for the recipe as it is on disk: a changed Dockerfile is a new image, never a stale one. */
export function imageTag(dockerfile: string): string {
  return `senka-box:${createHash('sha256').update(dockerfile).digest('hex').slice(0, 12)}`;
}

async function ensureImage(docker: string, note: (s: string) => void): Promise<{ ok: true; tag: string } | { ok: false; why: string }> {
  const file = join(BOX_DIR, 'Dockerfile');
  if (!existsSync(file)) return { ok: false, why: `the box recipe is missing: ${file}` };
  const tag = imageTag(readFileSync(file, 'utf8'));
  // The proxy's image too, here and pinned: pulled inside the proxy's own
  // start-up window a slow first download read as "the proxy did not start".
  const proxyHave = await exec(docker, ['image', 'inspect', PROXY_IMAGE, '--format', '{{.Id}}'], { timeoutMs: 30_000 });
  if (proxyHave.code !== 0) {
    note('pulling the box proxy image (first use)');
    const pulled = await exec(docker, ['pull', '-q', PROXY_IMAGE], { timeoutMs: 20 * 60_000 });
    if (pulled.code !== 0) return { ok: false, why: `the box proxy image could not be pulled: ${(pulled.err || pulled.out).trim().slice(-400)}` };
  }
  const have = await exec(docker, ['image', 'inspect', tag, '--format', '{{.Id}}'], { timeoutMs: 30_000 });
  if (have.code === 0) return { ok: true, tag };
  note(`building the box image ${tag} (first use of this recipe; a few minutes)`);
  const b = await exec(docker, ['build', '-q', '-t', tag, BOX_DIR], { timeoutMs: 20 * 60_000 });
  if (b.code !== 0) return { ok: false, why: `the box image did not build: ${(b.err || b.out).trim().slice(-800)}` };
  return { ok: true, tag };
}

/**
 * node_modules for the box: a Docker VOLUME of a Linux `npm ci`, named by the
 * image and the lockfile, built once and mounted READ-ONLY into every box.
 *
 * Not the host's node_modules: those are Windows installs, and the native
 * binaries a repository's own checks need (esbuild under vitest, rollup) do
 * not run in a Linux box -- a box that could only run tsc would report a
 * half-proof as green. Not npm through the proxy either: the registry is a way
 * out of the box (publish, exfiltrate), and the box keeps exactly one exit.
 * The install runs in a SEPARATE container on Docker's normal network, with no
 * secret and no checkout -- only package.json and the lockfile -- before the
 * box exists.
 *
 * Read-only because one box must not change what the next box runs. Tools
 * that write a cache under node_modules (vite/vitest `.vite`, `.cache`, `.tmp`)
 * get a tmpfs over those folders, made at install time so the mount points exist.
 */
export function nodeModulesVolume(image: string, packageJson: string, lockfile: string): string {
  return `senka-nm-${createHash('sha256').update(`${image}\0${packageJson}\0${lockfile}`).digest('hex').slice(0, 16)}`;
}

/** Folders under node_modules that tools write caches into; each gets a tmpfs in the box. */
export const NM_CACHE_DIRS = ['.vite', '.cache', '.tmp'] as const;

/** Marker written LAST by a successful install: a volume without it is a dead build, removed and redone. */
const NM_READY = '.senka-ready';

/** One install per volume at a time inside this daemon; a second box waits for the first. */
const nmBuilds = new Map<string, Promise<{ ok: true } | { ok: false; why: string }>>();

export async function ensureNodeModules(
  docker: string,
  image: string,
  work: string,
  note: (s: string) => void,
): Promise<{ ok: true; volume: string } | { ok: false; why: string } | null> {
  const pj = join(work, 'package.json');
  const lock = join(work, 'package-lock.json');
  // No lockfile: nothing reproducible to install. Not an error -- the repo has no npm dependencies to give.
  if (!existsSync(pj) || !existsSync(lock)) return null;
  const volume = nodeModulesVolume(image, readFileSync(pj, 'utf8'), readFileSync(lock, 'utf8'));
  const pending = nmBuilds.get(volume);
  if (pending !== undefined) {
    const r = await pending;
    return r.ok ? { ok: true, volume } : r;
  }
  const build = (async (): Promise<{ ok: true } | { ok: false; why: string }> => {
    const ready = await exec(docker, ['run', '--rm', '--network', 'none', '-v', `${volume}:/nm:ro`, image, 'test', '-f', `/nm/${NM_READY}`], { timeoutMs: 120_000 });
    if (ready.code === 0) return { ok: true };
    // `test -f` answers 1 for "no marker". Anything else is Docker failing to
    // ANSWER (engine error, timeout) -- never a reason to wipe the volume.
    if (ready.code !== 1) return { ok: false, why: `the node_modules volume could not be checked (exit ${ready.code}): ${(ready.err || ready.out).trim().slice(-300)}` };
    // Absent, or a build that died half way: start clean. A volume that will
    // not go (another box has it mounted) is NOT built over.
    const wipe = await exec(docker, ['volume', 'rm', '-f', volume], { timeoutMs: 60_000 });
    if (wipe.code !== 0) return { ok: false, why: `the unfinished node_modules volume ${volume} could not be removed: ${wipe.err.trim()}` };
    const mk = await exec(docker, ['volume', 'create', volume], { timeoutMs: 60_000 });
    if (mk.code !== 0) return { ok: false, why: `the node_modules volume could not be created: ${mk.err.trim()}` };
    note(`installing the repository's node_modules for the box (Linux, once per lockfile; a few minutes)`);
    const script = [
      'set -e',
      'mkdir -p /build',
      'cp /src/package.json /src/package-lock.json /build/',
      'cd /build',
      // Dependencies' own install scripts run (native binaries need them); the
      // repository's root scripts (prepare, husky) do not -- there is no checkout here.
      'npm ci --ignore-scripts --no-audit --no-fund --loglevel=error',
      'npm rebuild --loglevel=error',
      `mkdir -p ${NM_CACHE_DIRS.map((d) => `node_modules/${d}`).join(' ')}`,
      `touch node_modules/${NM_READY}`,
    ].join(' && ');
    // Named, so a timed-out install can be killed: killing the docker CLI
    // leaves the container running, and it could still mark the volume ready.
    const builder = `senka-nm-build-${randomBytes(4).toString('hex')}`;
    const b = await exec(
      docker,
      ['run', '--rm', '--name', builder, '--network', 'bridge', '--user', 'root', '-v', `${volume}:/build/node_modules`, '-v', `${pj}:/src/package.json:ro`, '-v', `${lock}:/src/package-lock.json:ro`, image, 'sh', '-c', script],
      { timeoutMs: 30 * 60_000, env: { ...process.env, MSYS_NO_PATHCONV: '1' } },
    );
    if (b.code !== 0) {
      const kill = await exec(docker, ['rm', '-f', builder], { timeoutMs: 60_000 });
      if (kill.code !== 0 && !/No such container/i.test(kill.err)) note(`the install container ${builder} could not be removed: ${kill.err.trim()}`);
      const rm = await exec(docker, ['volume', 'rm', '-f', volume], { timeoutMs: 60_000 });
      const left = rm.code !== 0 ? `; the half-built volume ${volume} could not be removed (${rm.err.trim()}) -- remove it by hand` : '';
      return { ok: false, why: `npm ci for the box failed: ${(b.err || b.out).trim().slice(-600)}${left}` };
    }
    return { ok: true };
  })();
  nmBuilds.set(volume, build);
  try {
    const r = await build;
    return r.ok ? { ok: true, volume } : r;
  } finally {
    nmBuilds.delete(volume);
  }
}

/** Exit codes run.sh uses for failures of its own, distinct from the CLI's. */
export const BOX_EXIT = { execServerDied: 94, execServer: 95, leftBranch: 96, commitFailed: 97, bundleFailed: 98 } as const;

/** The proxy image, pinned: a moving tag would be a different program on every pull. */
export const PROXY_IMAGE = 'node:24-slim@sha256:0e0ff40c39bc087845bfb27465a0df4ea419520094bc35842ff83dd8cbe6f9b6';

/**
 * The script the box runs: the CLI with every tool; then whatever it left
 * uncommitted is committed IN THE BOX's clone; then the work leaves as ONE
 * FILE -- a git bundle of branch `box` since the base. The host never runs git
 * inside this clone afterwards: its config and hooks are the worker's to
 * write, and a host git reading them would run the worker's code here.
 */
export function boxScript(vendor: BoxVendor, maxTurns: number, checks: readonly string[] = []): string {
  if (vendor === 'codex') return codexHandsScript(checks);
  if (vendor === 'kimi' || vendor === 'deepseek') {
    // No turn cap flag in either CLI: the box's own time limit ends a run that does not stop.
    const run =
      vendor === 'kimi'
        ? 'node /box/kimi-prompt.mjs "$(command -v kimi)" /box/prompt.md'
        : 'mkdir -p "$DSH_HOME" && cp /box/dsh-settings.yaml "$DSH_HOME/settings.yaml" && dsh --profile headless --patch /box/dsh-patch.json < /box/prompt.md';
    return [...boxPrelude(), `${run} > /out/result.json 2> /out/cli.log`, 'status=$?', ...boxTail(checks)].join('\n');
  }
  const cli = `claude -p --permission-mode bypassPermissions --output-format json --max-turns ${maxTurns} \${BOX_MODEL:+--model "$BOX_MODEL"} $( [ -f /box/mcp.json ] && echo "--mcp-config /box/mcp.json --strict-mcp-config" ) --append-system-prompt "$(cat /box/system.md)" < /box/task.md`;
  return [...boxPrelude(), `${cli} > /out/result.json 2> /out/cli.log`, 'status=$?', ...boxTail(checks)].join('\n');
}

function boxPrelude(): string[] {
  return [
    'set -u',
    // Same guard as the host shell (no-prompt.ts): exported, so the CLI's own bash children inherit it.
    ...SHELL_PREAMBLE.split('\n').filter((l) => l !== ''),
    'git config --global --add safe.directory /work',
    'git config --global user.email box@senka.local',
    'git config --global user.name "Senka box"',
    'cd /work',
    // The mounted node_modules is never the worker's work, whatever the repo's .gitignore says.
    'echo node_modules >> .git/info/exclude',
  ];
}

/**
 * The project instruction files Codex reads from its working folder. The head
 * gets plain-file COPIES of these, taken before the worker runs -- the only
 * part of the repository it sees.
 */
export const HEAD_INSTRUCTION_FILES = ['AGENTS.md', 'AGENTS.override.md'] as const;

/** The port the Codex hands listen on, inside their own internal network only. */
export const EXEC_SERVER_PORT = 7700;

/**
 * The Codex HANDS: `codex exec-server` runs every command and patch the head's
 * model makes, in this clone. It holds no login. The host writes
 * /out/head.done (the head's exit code) when the head has finished; then the
 * server stops and the same tail as the Claude box runs -- branch check,
 * leftovers commit, bundle, checks -- with the head's code as the worker's.
 * Readiness is a FILE (/out/exec-server.ready): the host cannot reach this
 * network to ask.
 */
export function codexHandsScript(checks: readonly string[] = []): string {
  return [
    ...boxPrelude(),
    `codex exec-server --listen ws://0.0.0.0:${EXEC_SERVER_PORT} > /out/exec-server.log 2>&1 &`,
    'srv=$!',
    'i=0',
    `until grep -q 'ws://' /out/exec-server.log 2>/dev/null; do if ! kill -0 $srv 2>/dev/null; then echo "the exec-server exited at start-up: $(tail -c 400 /out/exec-server.log)" >&2; exit ${BOX_EXIT.execServer}; fi; i=$((i+1)); if [ $i -gt 600 ]; then echo "the exec-server did not start within 60 s" >&2; exit ${BOX_EXIT.execServer}; fi; sleep 0.1; done`,
    'echo ready > /out/exec-server.ready',
    // A server that dies while the head works ends the hands AT ONCE with their
    // own code: nothing is packed, and the host, racing the head against the
    // hands, stops the head and says why -- never a 99 read as the head's verdict.
    `until [ -f /out/head.done ]; do if ! kill -0 $srv 2>/dev/null; then echo "the exec-server stopped while the head was working: $(tail -c 400 /out/exec-server.log)" >&2; exit ${BOX_EXIT.execServerDied}; fi; sleep 1; done`,
    'kill $srv 2>/dev/null; wait $srv 2>/dev/null',
    'status=$(cat /out/head.done 2>/dev/null)',
    // Unreadable is never success.
    'case "$status" in ""|*[!0-9]*) status=99;; esac',
    ...boxTail(checks),
  ].join('\n');
}

/**
 * The Codex HEAD: waits for the login the host hands in over `docker exec`,
 * then runs the model loop with CODEX_EXEC_SERVER_URL pointing at the hands.
 * Its own /work holds only copies of the instruction files (read-only), so
 * AGENTS.md is in its context; it writes only to /hout.
 */
/**
 * What Codex left that says ChatGPT apps were live, from three independent
 * sources: its apps tool cache (counted in the head), the proxy's log (the
 * apps' CDN, *.oaiusercontent.com), and its own events (a tool call to the
 * `codex_apps` server). Empty: no trace. Each was measured present with the
 * defaults and absent with the off list (scripts/box-codex-door-e2e.mjs).
 */
export function codexAppsTraces(o: { readonly cacheCount: string; readonly proxyLog: readonly string[]; readonly eventsJsonl: string }): string[] {
  const t: string[] = [];
  const c = o.cacheCount.trim();
  if (c !== '0') t.push(c === '' ? 'the head did not report its apps cache' : /^\d+$/.test(c) ? `${c} apps tool cache file(s)` : `an unreadable apps cache report (${JSON.stringify(c.slice(0, 40))})`);
  const cdn = o.proxyLog.filter((l) => /oaiusercontent/i.test(l)).length;
  if (cdn > 0) t.push(`${cdn} request(s) to the apps' CDN (*.oaiusercontent.com)`);
  if (/"server"\s*:\s*"codex_apps"/.test(o.eventsJsonl)) t.push('a tool call to the codex_apps server');
  return t;
}

export function codexHeadScript(): string {
  return [
    'set -u',
    'i=0',
    'until [ -f "$HOME/.codex/auth.json" ]; do i=$((i+1)); if [ $i -gt 1200 ]; then echo "no login was handed to the head within 120 s" >&2; exit 90; fi; sleep 0.1; done',
    // The config arrives BEFORE the login (same hand-off); a head without it never starts codex.
    'if [ ! -f "$HOME/.codex/config.toml" ]; then echo "the head has no config.toml; codex is not started without it" >&2; exit 91; fi',
    // A POSITIVE check before codex runs, not only a trace after: Codex itself
    // must report every feature of the off list as false. A renamed key in a
    // new Codex version fails here, loudly, instead of leaving apps live.
    'codex features list > /hout/features.txt 2>&1',
    `for f in ${CODEX_HEAD_FEATURES_OFF.join(' ')}; do if ! grep -Eq "^$f[[:space:]].*false[[:space:]]*$" /hout/features.txt; then echo "Codex does not report feature $f as off; codex is not started" >&2; exit 92; fi; done`,
    // ...and every feature it reports must be one this Senka knows: a new name
    // in a new Codex could be the next apps-shaped surface, on by default.
    `known=" ${CODEX_KNOWN_FEATURES.join(' ')} "`,
    `seen=$(awk 'NF>=3 && $1 ~ /^[a-z0-9_]+$/ && ($NF=="true" || $NF=="false") {print $1}' /hout/features.txt)`,
    'if [ -z "$seen" ]; then echo "Codex reported no features at all; codex is not started" >&2; exit 92; fi',
    'for n in $seen; do case "$known" in *" $n "*) ;; *) echo "Codex reports a feature this Senka does not know ($n): decide it in CODEX_KNOWN_FEATURES before codex runs here" >&2; exit 92;; esac; done',
    'cd /work',
    'codex exec --dangerously-bypass-approvals-and-sandbox --skip-git-repo-check --json -o /hout/last.txt ${BOX_MODEL:+-m "$BOX_MODEL"} - < /box/prompt.md > /hout/events.jsonl 2> /hout/cli.log',
    'status=$?',
    // Codex's own trace of ChatGPT apps: its tool cache for them. Measured
    // 2026-10-04: present when apps load (≈90 tools acting on the owner's
    // account, outside Senka's gate), absent with them switched off.
    'ls -A "$HOME/.codex/cache/codex_apps_tools" 2>/dev/null | wc -l > /hout/apps-cache.txt',
    'exit $status',
  ].join('\n');
}

/**
 * Codex features switched OFF in the head. Each either acts outside the box --
 * on the owner's ChatGPT account (apps, plugins), in a browser or on a screen
 * (browser_use, computer_use), or through tools the gate never sees -- or adds
 * nothing the box needs. Measured 2026-10-04 with Codex 0.153.4: with the
 * defaults the head got ~90 `mcp__codex_apps__*` tools (sites_deploy_site_version,
 * sites_update_environment_variables, plugin_management_uninstall_app,
 * safety_settings_update_parental_control ...) executed server-side through
 * chatgpt.com; with this list off, only the door's tools. Names are pinned to
 * the image's Codex version.
 */
export const CODEX_HEAD_FEATURES_OFF = [
  'apps',
  'plugins',
  'remote_plugin',
  'plugin_sharing',
  'skill_mcp_dependency_install',
  'tool_suggest',
  'browser_use',
  'browser_use_external',
  'browser_use_full_cdp_access',
  'computer_use',
  'in_app_browser',
  'in_app_local_automation',
  'image_generation',
  'multi_agent',
  // Could run something IN the head, next to the login: config hooks and
  // dependency installs for a workspace. NOT code_mode_host: measured
  // 2026-10-04, off it is "the tool host is disabled" -- Codex can call no
  // tool at all (it is how calls reach the hands and the door).
  'hooks',
  'workspace_dependencies',
] as const;

/**
 * Every feature name `codex features list` reports in the box image's Codex
 * (0.153.4, pinned in runners/box/Dockerfile), taken 2026-10-04. The head
 * refuses to start codex if Codex reports ANY name outside this list: a new
 * version may add a default-on surface the off list does not know, and that
 * must stop the run, not slip past it. A version bump means re-taking this
 * list and deciding each new name.
 */
export const CODEX_KNOWN_FEATURES = (
  'apply_patch_freeform apply_patch_preserve_line_endings apply_patch_streaming_events apps apps_mcp_path_override artifact auth_elicitation ' +
  'background_paginated_rollout_migration bedrock_setup_wizard browser_use browser_use_external browser_use_full_cdp_access chronicle code_mode ' +
  'code_mode_buffered_exec code_mode_host code_mode_interrupt code_mode_only code_mode_prewarm codex_git_commit collaboration_modes ' +
  'compaction_image_budget computer_use concurrent_reasoning_summaries content_item_kinds context_management current_time_reminder ' +
  'cwd_relative_turn_diffs default_mode_request_user_input deferred_executor deferred_tool_world_state elevated_windows_sandbox enable_fanout ' +
  'enable_mcp_apps enable_request_compression exec_permission_approvals executed_tool_call_metadata executor_capability_discovery ' +
  'experimental_windows_sandbox external_agent_memory_import external_migration fast_mode goals guardian_approval ' +
  'guardian_enhanced_node_repl_transcripts guardian_ext guardian_node_repl_transcript_images guardian_reuse_parent_compaction guardianv2 hooks ' +
  'image_detail_original image_generation image_resize_notice in_app_browser in_app_chat in_app_dictation in_app_local_automation in_app_updates ' +
  'item_ids js_repl js_repl_tools_only local_thread_store_compression local_thread_store_shared_compression mcp_2026_07_28 ' +
  'mcp_oauth_refresh_coordination memories mentions_v2 multi_agent multi_agent_mode multi_agent_v2 network_proxy non_prefixed_mcp_tool_names ' +
  'omit_app_server_notification_media personality plugin_hooks plugin_sharing plugins powershell_shell_version prevent_idle_sleep psp ' +
  'realtime_conversation recommended_plugins remote_compaction_v2 remote_control remote_models remote_plugin request_permissions_tool request_rule ' +
  'resize_all_images respect_system_proxy responses_websockets responses_websockets_v2 retain_client_developer_messages rollout_budget ' +
  'runtime_metrics search_tool secret_auth_storage send_async_message shell_snapshot shell_snapshot_v2 shell_tool shell_zsh_fork ' +
  'skill_env_var_dependency_prompt skill_mcp_dependency_install skill_search skip_host_skill_discovery sleep_tool sqlite standalone_web_search ' +
  'steer step_model_switching terminal_resize_reflow terminal_visualization_instructions token_budget tool_call_mcp_elicitation tool_search ' +
  'tool_search_always_defer_mcp_tools tool_suggest transcript_v2 tui_app_server unavailable_dummy_tools unbounded_connection_retries undo ' +
  'unified_exec unified_exec_zsh_fork unified_image_budget use_agent_identity use_legacy_landlock use_linux_sandbox_bwrap view_image ' +
  'web_search_cached web_search_request workspace_dependencies workspace_owner_usage_nudge write_stdin_approval'
).split(' ');

/**
 * The head's ~/.codex/config.toml: every feature above off, web search off,
 * and -- when Senka opened a door for this run -- ONE MCP server, a plain
 * `url` to the proxy's door on the head-only network. No token, no command:
 * the proxy holds the token, and a url server starts no process in the head.
 */
export function codexHeadConfig(o: { readonly doorUrl?: string } = {}): string {
  const lines = ['web_search = "disabled"', '', '[features]', ...CODEX_HEAD_FEATURES_OFF.map((f) => `${f} = false`)];
  if (o.doorUrl !== undefined) lines.push('', '[mcp_servers.senka]', `url = "${o.doorUrl}"`);
  return lines.join('\n') + '\n';
}

/** Everything after the worker: shared by the Claude box and the Codex hands, with $status set. */
function boxTail(checks: readonly string[]): string[] {
  return [
    // Work on another branch would be lost silently: refused by name instead.
    `if [ "$(git symbolic-ref --quiet --short HEAD)" != "box" ]; then echo "the worker left branch box" >&2; exit ${BOX_EXIT.leftBranch}; fi`,
    // Inside the disposable clone only: nothing of the owner's is here.
    `if [ -n "$(git status --porcelain)" ]; then git add -A && git commit -q --no-verify -m "box: changes the worker left uncommitted" || { echo "committing the leftovers failed" >&2; exit ${BOX_EXIT.commitFailed}; }; fi`,
    `if [ "$(git rev-list --count "$BOX_BASE..box")" != "0" ]; then git bundle create /out/box.bundle "$BOX_BASE..box" >/dev/null 2>&1 || { echo "the bundle could not be written" >&2; exit ${BOX_EXIT.bundleFailed}; }; fi`,
    // The worker's part is over and its work packed: said in a file, so slow
    // checks after it can never cost the work itself.
    'echo $status > /out/cli.done',
    // The repository's own checks on the final work, AFTER the bundle so nothing
    // they write can ride out with it. Reported to the host; the host's proof decides.
    ...checks.map((c) => `timeout 1200 npm run -s ${c} > /out/check-${c}.log 2>&1; echo $? > /out/check-${c}.code`),
    'exit $status',
  ];
}

/**
 * The Codex head's answer: the last message (`-o`), usage summed over
 * `turn.completed`, failures from `turn.failed` / `error`. The head's EXIT
 * CODE decides isError -- Codex prints transient "Reconnecting" errors on runs
 * that then succeed, so an error event alone is not a failed run.
 */
export function parseCodexBoxResult(
  eventsJsonl: string,
  lastMessage: string,
  exitCode: number | null,
): { report: string | null; usage: { inputTokens: number; outputTokens: number; cachedTokens: number } | null; usd: null; isError: boolean } {
  let last: string | null = null;
  let turns = 0;
  const sum = { inputTokens: 0, outputTokens: 0, cachedTokens: 0 };
  const errors: string[] = [];
  for (const line of eventsJsonl.split(/\r?\n/)) {
    if (line.trim() === '') continue;
    let ev: { type?: string; item?: { type?: string; text?: unknown }; usage?: Record<string, unknown>; message?: unknown; error?: { message?: unknown } };
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    if (ev.type === 'item.completed' && ev.item?.type === 'agent_message' && typeof ev.item.text === 'string') last = ev.item.text;
    if (ev.type === 'turn.failed' || ev.type === 'error') errors.push(String(ev.error?.message ?? ev.message ?? ev.type));
    if (ev.type === 'turn.completed' && ev.usage !== undefined) {
      const u = ev.usage;
      const n = (k: string): number => (typeof u[k] === 'number' ? (u[k] as number) : 0);
      turns++;
      sum.inputTokens += n('input_tokens');
      sum.outputTokens += n('output_tokens') + n('reasoning_output_tokens');
      sum.cachedTokens += n('cached_input_tokens');
    }
  }
  const usage = turns > 0 ? sum : null;
  const answer = lastMessage.trim() !== '' ? lastMessage.trim() : last;
  const isError = exitCode !== 0;
  // A failed head: its own error first (a usage limit, an expired login), then
  // what the model last said -- never the model's words passed off as the reason.
  const failure = isError && errors.length > 0 ? `the Codex worker failed: ${errors.slice(-2).join('; ').slice(0, 400)}` : null;
  return {
    report: failure !== null ? (answer !== null ? `${failure}\n(its last message: ${answer.slice(0, 400)})` : failure) : answer,
    usage,
    usd: null,
    isError,
  };
}

/** The `exp` of a JWT in ms, or null when it is not one. Never throws. */
function jwtExpiryMs(token: string): number | null {
  try {
    const part = token.split('.')[1];
    if (part === undefined) return null;
    const claims = JSON.parse(Buffer.from(part.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')) as { exp?: unknown };
    return typeof claims.exp === 'number' ? claims.exp * 1000 : null;
  } catch {
    return null;
  }
}

/**
 * The Codex box credential: this machine's ChatGPT login (`$CODEX_HOME` or
 * ~/.codex/auth.json), ONLY in ChatGPT mode -- an API-key login is refused,
 * because the owner runs Codex on the subscription and never per token. The
 * copy carries the access token and account id with the REFRESH TOKEN
 * REMOVED (measured 2026-10-03: Codex runs without it, and the host's own
 * login is untouched), so the head cannot extend the login past its expiry.
 *
 * Null when there is no usable login: the Codex box is then simply not offered.
 * Read fresh on every call -- Codex rewrites the file when it refreshes.
 */
export function codexCredential(o: { readonly env?: NodeJS.ProcessEnv; readonly home?: string } = {}): BoxCredential | null {
  return readCodexLogin(o).cred;
}

/**
 * codexCredential with the reason when there is none: each case needs a
 * different act from the owner (log in; wait a second; switch to ChatGPT).
 */
export function readCodexLogin(o: { readonly env?: NodeJS.ProcessEnv; readonly home?: string } = {}): { readonly cred: BoxCredential | null; readonly why: string } {
  const env = o.env ?? process.env;
  const codexHome = typeof env['CODEX_HOME'] === 'string' && env['CODEX_HOME'].trim() !== '' ? env['CODEX_HOME'] : join(o.home ?? homedir(), '.codex');
  const file = join(codexHome, 'auth.json');
  if (!existsSync(file)) return { cred: null, why: `Codex is not logged in on this machine (no ${file}); run "codex login" and choose ChatGPT` };
  let j: { auth_mode?: unknown; tokens?: { id_token?: unknown; access_token?: unknown; account_id?: unknown }; last_refresh?: unknown };
  try {
    j = JSON.parse(readFileSync(file, 'utf8')) as typeof j;
  } catch (e) {
    // Mid-rewrite or damaged: not offered this turn rather than guessed at.
    // Only the error's NAME: Node's JSON.parse message quotes the input, and
    // the input here is the login.
    return { cred: null, why: `Codex's login file could not be parsed (${e instanceof Error ? e.name : 'error'}); it may be mid-rewrite -- try again in a moment` };
  }
  const t = j.tokens;
  if (j.auth_mode !== 'chatgpt') return { cred: null, why: `Codex is logged in with ${typeof j.auth_mode === 'string' ? `"${j.auth_mode.slice(0, 20)}"` : 'an unknown mode'}, not ChatGPT; the box runs Codex on the subscription only` };
  if (t === undefined || t === null || typeof t.access_token !== 'string' || t.access_token === '' || typeof t.id_token !== 'string') return { cred: null, why: "Codex's ChatGPT login has no access/id token; run \"codex login\" again" };
  const login = JSON.stringify({
    auth_mode: 'chatgpt',
    OPENAI_API_KEY: null,
    tokens: { id_token: t.id_token, access_token: t.access_token, refresh_token: '', account_id: typeof t.account_id === 'string' ? t.account_id : null },
    last_refresh: typeof j.last_refresh === 'string' ? j.last_refresh : null,
  });
  return {
    cred: {
      vendor: 'codex',
      secrets: {},
      vars: {},
      allow: ['chatgpt.com'],
      label: 'Codex (ChatGPT subscription)',
      login,
      expiresAt: jwtExpiryMs(t.access_token),
    },
    why: '',
  };
}

/**
 * When the host's Codex renews its own ChatGPT login: only once the access
 * token expires within this window (or after a 401). codex-rs
 * `should_refresh_proactively`, CHATGPT_ACCESS_TOKEN_REFRESH_WINDOW_MINUTES = 5;
 * the 8-day rule applies only to a token with no readable expiry. Measured
 * 2026-10-04: with 37.9 h left a host `codex exec` did not renew.
 */
export const CODEX_HOST_RENEW_WINDOW_MS = 5 * 60_000;

/** Token-shaped text cut from anything a failure message quotes. */
function redactTokens(s: string): string {
  return s
    .replace(/eyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]*/g, '[token removed]')
    .replace(/\b(rt|sk|sess)[-_][\w-]{20,}/g, '[token removed]')
    .replace(/"(refresh_token|access_token|id_token)"\s*:\s*"[^"]*"/g, '"$1":"[removed]"');
}

/**
 * One tiny Codex request on THIS machine, so Codex itself renews its login
 * (Senka never refreshes OAuth: a refresh can rotate the refresh token). The
 * owner's own Codex config is NOT loaded (--ignore-user-config: no MCP servers
 * to wait on) and apps are off; the login file is Codex's as always. On a
 * timeout the whole process tree goes -- codex.js starts a native binary that
 * would otherwise outlive it.
 */
export async function hostCodexPing(o: { readonly timeoutMs?: number } = {}): Promise<{ code: number; err: string }> {
  const npm = join(process.env['APPDATA'] ?? join(homedir(), 'AppData', 'Roaming'), 'npm', 'node_modules');
  const js = process.env['SENKA_CODEX_JS'] ?? join(npm, '@openai', 'codex', 'bin', 'codex.js');
  const limit = o.timeoutMs ?? 180_000;
  if (!existsSync(js)) return { code: -2, err: `the Codex CLI was not found at ${js} (set SENKA_CODEX_JS to its codex.js)` };
  const dir = await mkdtemp(join(tmpdir(), 'senka-codex-renew-'));
  try {
    return await new Promise((done) => {
      const c = spawn(process.execPath, [js, 'exec', '--skip-git-repo-check', '--ephemeral', '--ignore-user-config', '-c', 'features.apps=false', '-s', 'read-only', 'Reply with only: OK'], { cwd: dir, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
      let err = '';
      // Once the limit fired, the kill's own exit (code 1 from taskkill) must
      // not be read as the request's answer: the answer is "did not finish".
      let timedOut = false;
      c.stderr.on('data', (d: Buffer) => (err = (err + d.toString('utf8')).slice(-4000)));
      const timer = setTimeout(() => {
        timedOut = true;
        // The whole tree, and only then the answer: a caller must never re-read
        // the login while a killed request's native child may still write it.
        const answer = (): void => done({ code: -1, err: `the Codex request did not finish within ${Math.round(limit / 1000)} s` });
        if (c.pid !== undefined && process.platform === 'win32') {
          const tk = spawn('taskkill', ['/pid', String(c.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
          tk.on('error', () => {
            c.kill();
            answer();
          });
          tk.on('close', answer);
        } else {
          c.kill('SIGKILL');
          answer();
        }
      }, limit);
      c.on('error', (e) => {
        if (timedOut) return;
        clearTimeout(timer);
        done({ code: -1, err: e.message });
      });
      c.on('close', (code) => {
        if (timedOut) return;
        clearTimeout(timer);
        done({ code: code ?? -1, err: err.trim().slice(-300) });
      });
    });
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** One renewal at a time in this daemon: two refreshes racing on one refresh token can log the owner out everywhere. */
let renewing: Promise<unknown> | null = null;

/**
 * The Codex box credential, renewed by the HOST's Codex when it is due.
 *
 * Inside the renewal window (or expired) Senka makes one tiny Codex request on
 * this machine -- Codex then renews its own login -- and reads the login
 * again. Renewed: the new copy (refresh token stripped as always). Not
 * renewed: null with the reason, never a silent run on a dying login.
 * Outside the window nothing happens; runBox refuses a run the login cannot
 * outlast and says when the host will renew it.
 */
export async function renewCodexLoginIfDue(
  cred: BoxCredential,
  o: {
    readonly now?: () => number;
    readonly ping?: () => Promise<{ code: number; err: string }>;
    readonly reread?: () => BoxCredential | null;
    readonly onStart?: (detail: string) => void;
    /** Tests: the host request's limit (default 180 s). */
    readonly pingTimeoutMs?: number;
  } = {},
): Promise<{ readonly cred: BoxCredential; readonly note: string | null } | { readonly cred: null; readonly why: string }> {
  if (cred.vendor !== 'codex' || cred.expiresAt === undefined || cred.expiresAt === null) return { cred, note: null };
  const left = cred.expiresAt - (o.now ?? Date.now)();
  if (left > CODEX_HOST_RENEW_WINDOW_MS) return { cred, note: null };
  const reread = o.reread ?? (() => codexCredential());
  // Another box is renewing: wait for it, then read what it got -- never a second refresh.
  while (renewing !== null) await renewing.catch(() => undefined);
  const already = reread();
  if (already !== null && typeof already.expiresAt === 'number' && already.expiresAt - (o.now ?? Date.now)() > CODEX_HOST_RENEW_WINDOW_MS) {
    return { cred: already, note: 'the ChatGPT login had just been renewed by another box' };
  }
  o.onStart?.('the ChatGPT login is about to expire: renewing it with one small Codex request on this machine (up to 3 min)');
  const job = o.ping !== undefined ? o.ping() : hostCodexPing(o.pingTimeoutMs !== undefined ? { timeoutMs: o.pingTimeoutMs } : {});
  renewing = job;
  let ping: { code: number; err: string };
  try {
    ping = await job;
  } finally {
    renewing = null;
  }
  // Codex may be mid-rewrite of the file for a moment: one short retry.
  let fresh = reread();
  if (fresh === null) {
    await new Promise((r) => setTimeout(r, 1000));
    fresh = reread();
  }
  if (fresh !== null && typeof fresh.expiresAt === 'number' && fresh.expiresAt > cred.expiresAt) {
    return { cred: fresh, note: `the ChatGPT login was about to expire, so Codex on this machine renewed it (one small request); it now lasts until ${new Date(fresh.expiresAt).toISOString().replace('T', ' ').slice(0, 16)} UTC` };
  }
  return {
    cred: null,
    // Codex prints its whole transcript on stderr; only a FAILED request's tail explains anything.
    why: `the ChatGPT login ${left <= 0 ? 'has expired' : `expires in ${Math.round(left / 60_000)} min`} and Codex on this machine did not renew it (request exit ${ping.code}${ping.code !== 0 && ping.err !== '' ? `: ${redactTokens(ping.err).replace(/\s+/g, ' ')}` : ''})${ping.code === -2 ? '' : '; run "codex login" on this machine'}`,
  };
}

/** Why a run is refused for a login that cannot outlast it -- and when the host will renew it. */
export function codexTooShortWhy(leftMs: number, expiresAt: number, now: number = Date.now()): string {
  const renewAtMs = expiresAt - CODEX_HOST_RENEW_WINDOW_MS;
  const when = renewAtMs <= now ? 'now -- try again' : `from ${new Date(renewAtMs).toISOString().replace('T', ' ').slice(0, 16)} UTC on -- try again then`;
  return `the ChatGPT login on this machine expires in ${Math.max(0, Math.round(leftMs / 60_000))} min, less than this run may take; Codex renews it only in its last ${CODEX_HOST_RENEW_WINDOW_MS / 60_000} minutes, so Senka can renew it ${when}`;
}

/** The final answer and usage from `claude -p --output-format json`. Null fields when it did not say. */
export function parseClaudeResult(text: string): { report: string | null; usage: { inputTokens: number; outputTokens: number; cachedTokens: number } | null; usd: number | null; isError: boolean } {
  try {
    const j = JSON.parse(text.trim()) as { result?: unknown; is_error?: unknown; subtype?: unknown; total_cost_usd?: unknown; usage?: Record<string, unknown> };
    const u = j.usage;
    const n = (k: string): number => (u !== undefined && typeof u[k] === 'number' ? (u[k] as number) : 0);
    // `subtype` names how the run ended; anything but success -- max turns,
    // an execution error -- is an error even when is_error is absent.
    const sub = typeof j.subtype === 'string' ? j.subtype : null;
    const isError = j.is_error === true || (sub !== null && sub !== 'success');
    const result = typeof j.result === 'string' ? j.result : null;
    return {
      report: result ?? (isError && sub !== null ? `the worker stopped: ${sub}` : null),
      usage: u === undefined ? null : { inputTokens: n('input_tokens') + n('cache_read_input_tokens') + n('cache_creation_input_tokens'), outputTokens: n('output_tokens'), cachedTokens: n('cache_read_input_tokens') },
      usd: typeof j.total_cost_usd === 'number' ? j.total_cost_usd : null,
      isError,
    };
  } catch {
    return { report: null, usage: null, usd: null, isError: true };
  }
}

/**
 * The Kimi or DeepSeek box's answer from its JSON-lines stdout -- the same
 * streams Senka reads on the host (kimiStream, dshStream): Kimi's last
 * assistant words, DeepSeek's `final`; usage summed per step. A non-zero exit,
 * no words, or a DeepSeek turn that did not end "completed" is an error.
 */
export function parseStreamBoxResult(vendor: 'kimi' | 'deepseek', stdout: string, code: number | null): ReturnType<typeof parseClaudeResult> {
  const stream = vendor === 'kimi' ? kimiStream : dshStream;
  let report: string | null = null;
  let endedBadly: string | null = null;
  const usage = { inputTokens: 0, outputTokens: 0, cachedTokens: 0 };
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.startsWith('{')) continue;
    let e: { role?: unknown; content?: unknown; type?: unknown; text?: unknown; phase?: unknown; reason?: { kind?: unknown } };
    try {
      e = JSON.parse(line) as typeof e;
    } catch {
      continue;
    }
    const u = stream.usage?.(line) ?? null;
    if (u !== null) {
      usage.inputTokens += u.inputTokens;
      usage.outputTokens += u.outputTokens;
      usage.cachedTokens += u.cachedTokens;
    }
    if (vendor === 'kimi' && e.role === 'assistant' && typeof e.content === 'string' && e.content.trim() !== '') report = e.content.trim();
    if (vendor === 'deepseek' && e.type === 'final' && typeof e.text === 'string') report = e.text.trim() || null;
    if (vendor === 'deepseek' && e.type === 'status' && e.phase === 'turn_end' && e.reason?.kind !== 'completed') endedBadly = String(e.reason?.kind ?? '');
  }
  const isError = code !== 0 || report === null || endedBadly !== null;
  return {
    report: report ?? (endedBadly !== null ? `the worker stopped: ${endedBadly}` : null),
    usage: usage.inputTokens + usage.outputTokens > 0 ? usage : null,
    // Plan and per-token keys alike: the CLIs print no price.
    usd: null,
    isError,
  };
}

const KIMI = KNOWN_PROVIDERS.find((p) => p.id === 'kimi') as ProviderConfig;
const DEEPSEEK = KNOWN_PROVIDERS.find((p) => p.id === 'deepseek') as ProviderConfig;

/** The headless profile with its OWN tools on (dsh-live.ts turns them off): in the box they act on the clone only. JSON, which YAML reads as is. */
export function dshBoxPatch(model: string): string {
  return `${JSON.stringify([
    { id: 'agent-default-model', config: { provider: 'senka', model } },
    { id: 'system-prompt', config: { personaPrefix: "You are Senka's worker. Your instructions and the task are in the user's message." } },
    { id: 'headless-runner', config: { json: true } },
  ], null, 1)}\n`;
}

/** Run one task in a box. Never throws: a failure is the result. */
export async function runBox(o: BoxOptions): Promise<BoxResult> {
  const docker = o.docker ?? 'docker';
  const notes: string[] = [];
  const note = (s: string): void => {
    notes.push(s);
    o.onEvent?.(s);
  };
  let proxyLog: string[] = [];
  const fail = (why: string): BoxResult => ({ ok: false, why, proxyLog, notes });
  const stopRequested = (): boolean => {
    try {
      return o.shouldStop?.() === true;
    } catch {
      return true;
    }
  };

  const timeoutMs = o.timeoutMs ?? 45 * 60_000;
  const isCodex = o.credential.vendor === 'codex';
  const isOwnCli = o.credential.vendor === 'kimi' || o.credential.vendor === 'deepseek';
  if (isCodex) {
    if (o.credential.login === undefined || o.credential.login === '') return fail('the Codex box has no ChatGPT login to hand to its head');
    // The head cannot refresh the login (no refresh token): a run that would
    // outlive it fails half way. Said before anything starts.
    const left = o.credential.expiresAt === undefined || o.credential.expiresAt === null ? null : o.credential.expiresAt - Date.now();
    if (left === null) return fail("the ChatGPT login's expiry could not be read, so the Codex box cannot know it will last the run");
    if (left < timeoutMs + 10 * 60_000) {
      return fail(codexTooShortWhy(left, o.credential.expiresAt as number));
    }
  }

  const health = await dockerHealth(docker);
  if (!health.ok) return fail(health.why);
  const image = await ensureImage(docker, note);
  if (!image.ok) return fail(image.why);

  const id = randomBytes(5).toString('hex');
  const net = `senka-box-${id}`;
  const proxy = `senka-boxproxy-${id}`;
  const box = `senka-box-run-${id}`;
  // Codex only: the head, and the network it shares with the proxy (the hands are not on it).
  const head = `senka-box-head-${id}`;
  const egress = `senka-box-${id}-egress`;
  const dir = join(o.stateDir, id);
  const work = join(dir, 'work');
  const meta = join(dir, 'box');
  const out = join(dir, 'out');
  const headOut = join(dir, 'head-out');
  const headWork = join(dir, 'head-work');
  const noHooks = join(dir, 'no-hooks');
  let keepDir = false;
  let started = false;
  let headStarted = false;
  let egressMade = false;

  try {
    // ---- the workspace: a clone of the delegate's branch only --------------
    const base = await git(['rev-parse', 'HEAD'], o.worktree);
    const branch = await git(['symbolic-ref', '--quiet', '--short', 'HEAD'], o.worktree);
    if (base.code !== 0 || branch.code !== 0) return fail(`the delegate's worktree has no branch HEAD: ${(base.err + branch.err).trim()}`);
    const baseSha = base.out.trim();
    await mkdir(meta, { recursive: true });
    await mkdir(out, { recursive: true });
    await mkdir(noHooks, { recursive: true });
    // One branch, no tags: the box gets this line of history, not every
    // other session's committed work in the repository.
    // Byte-exact checkout (core.autocrlf=false): measured 2026-10-03, a clone
    // made with this machine's autocrlf=true had CRLF files that the Linux git
    // in the box saw as modified, and the leftovers commit rewrote the line
    // endings of every file the worker never touched.
    const cl = await git(['clone', '--quiet', '-c', 'core.autocrlf=false', '--no-hardlinks', '--single-branch', '--no-tags', '--branch', branch.out.trim(), o.worktree, work], dir);
    if (cl.code !== 0) return fail(`the box workspace could not be cloned: ${cl.err.trim().slice(-400)}`);
    const co = await git(['checkout', '--quiet', '-B', 'box', baseSha], work);
    if (co.code !== 0) return fail(`the box workspace could not check out ${baseSha}: ${co.err.trim().slice(-400)}`);
    // No way back: the clone's only remote pointed at the owner's repository.
    const rmRemote = await git(['remote', 'remove', 'origin'], work);
    if (rmRemote.code !== 0) return fail(`the box workspace kept its remote to the owner's repository: ${rmRemote.err.trim()}`);
    // ---- node_modules: a read-only Linux install, keyed by the lockfile -----
    const nm = await ensureNodeModules(docker, image.tag, work, note);
    if (nm !== null && !nm.ok) note(`the box runs WITHOUT node_modules: ${nm.why}`);
    const nmVolume = nm !== null && nm.ok ? nm.volume : null;
    const pjPath = join(work, 'package.json');
    const checks = nmVolume !== null && existsSync(pjPath) ? boxChecks(readFileSync(pjPath, 'utf8')) : [];
    const noChecksWhy =
      checks.length > 0
        ? undefined
        : nm === null
          ? 'the repository has no package-lock.json, so the box has no node_modules'
          : !nm.ok
            ? 'node_modules could not be installed for the box'
            : 'the repository defines no typecheck or test script (or its package.json does not parse)';
    // The same door for both CLIs. For Codex the MCP client runs in the HEAD as
    // a plain url server; the proxy's door binds to the head-only network.
    // Kimi and DeepSeek get no door: their MCP config shapes differ and are not wired here, so the brief must not promise Senka's tools.
    const door = o.door !== undefined && o.door.tools.length > 0 && !isOwnCli ? o.door : undefined;

    await writeFile(join(meta, 'task.md'), o.task, 'utf8');
    const systemText = o.system + '\n' + boxBrief({ nodeModules: nm === null ? 'none' : nm.ok ? 'ready' : 'failed', checks, ...(door !== undefined ? { door } : {}) });
    await writeFile(join(meta, 'system.md'), systemText, 'utf8');
    await writeFile(join(meta, 'run.sh'), boxScript(o.credential.vendor, o.maxTurns ?? 60, checks), 'utf8');
    // Neither CLI takes a system prompt beside the task: the rules, then the task, as one text.
    if (isOwnCli) await writeFile(join(meta, 'prompt.md'), `${systemText}\n\n${o.task}`, 'utf8');
    if (o.credential.vendor === 'kimi') {
      await copyFile(join(BOX_DIR, 'kimi-prompt.mjs'), join(meta, 'kimi-prompt.mjs'));
    }
    if (o.credential.vendor === 'deepseek') {
      const model = o.credential.model ?? DEEPSEEK.model;
      await writeFile(join(meta, 'dsh-settings.yaml'), dshSettings(DEEPSEEK, model, undefined), 'utf8');
      await writeFile(join(meta, 'dsh-patch.json'), dshBoxPatch(model), 'utf8');
    }
    if (isCodex) {
      // `codex exec` takes one prompt: the rules, then the task.
      await writeFile(join(meta, 'prompt.md'), `${systemText}\n\n${o.task}`, 'utf8');
      await writeFile(join(meta, 'head.sh'), codexHeadScript(), 'utf8');
      await mkdir(headOut, { recursive: true });
      // The head's /work: COPIES of the project's instruction files, taken now,
      // before the worker exists -- never a mount of the clone. The hands write
      // the clone while the head runs; a symlink they made there would resolve
      // inside the head, where the login is.
      await mkdir(headWork, { recursive: true });
      for (const name of HEAD_INSTRUCTION_FILES) {
        const from = join(work, name);
        let st;
        try {
          st = await lstat(from);
        } catch {
          continue; // absent: nothing to copy
        }
        if (!st.isFile()) {
          note(`${name} in the repository is not a plain file (a link?); the Codex head does not get it`);
          continue;
        }
        await copyFile(from, join(headWork, name));
      }
    }
    // The box's MCP: one server, the proxy's door. No URL of Senka and no token in here.
    if (door !== undefined) await writeFile(join(meta, 'mcp.json'), JSON.stringify({ mcpServers: { senka: { type: 'http', url: `http://${proxy}:3129/mcp` } } }), 'utf8');

    // ---- the network: internal, one proxy, one allowed host ----------------
    const mk = await exec(docker, ['network', 'create', '--internal', net], { timeoutMs: 60_000 });
    if (mk.code !== 0) return fail(`the box network could not be created: ${mk.err.trim()}`);
    // Codex: the proxy lives on a SECOND internal network that only the head
    // joins, so the hands have no route out at all -- not even to the proxy.
    if (isCodex) {
      const mkE = await exec(docker, ['network', 'create', '--internal', egress], { timeoutMs: 60_000 });
      if (mkE.code !== 0) return fail(`the box's egress network could not be created: ${mkE.err.trim()}`);
      egressMade = true;
    }
    // Started on the BOX's network first: the door binds to the one address the
    // proxy has at start-up, so only the box can reach it. The default network
    // (for the vendor tunnel) is joined after.
    const px = await exec(
      docker,
      [
        'run', '-d', '--name', proxy, '--network', isCodex ? egress : net,
        '-v', `${join(BOX_DIR, 'proxy.mjs')}:/proxy.mjs:ro`,
        '-e', `ALLOW=${o.credential.allow.join(',')}`,
        ...(door !== undefined ? ['-e', `DOOR_URL=${door.url}`, '-e', 'DOOR_TOKEN', '-e', `DOOR_PIN=${door.pin ?? ''}`] : []),
        PROXY_IMAGE, 'node', '/proxy.mjs',
      ],
      { timeoutMs: 5 * 60_000, env: { ...process.env, ...(door !== undefined ? { DOOR_TOKEN: door.token } : {}), MSYS_NO_PATHCONV: '1' } },
    );
    if (px.code !== 0) return fail(`the box proxy did not start: ${px.err.trim().slice(-400)}`);
    const deadline = Date.now() + 30_000;
    let up = false;
    let proxyStart = '';
    while (Date.now() < deadline) {
      const l = await exec(docker, ['logs', proxy], { timeoutMs: 10_000 });
      proxyStart = l.out + l.err;
      if (/box proxy up/.test(proxyStart)) {
        up = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    if (!up) return fail('the box proxy did not report ready within 30 s');
    if (door !== undefined && !/door on /.test(proxyStart)) return fail(`the box's MCP door did not open: ${proxyStart.trim().split(/\r?\n/).slice(-2).join(' ')}`);
    const joined = await exec(docker, ['network', 'connect', 'bridge', proxy], { timeoutMs: 60_000 });
    if (joined.code !== 0) return fail(`the box proxy could not reach the outside network: ${joined.err.trim()}`);

    // ---- the run ------------------------------------------------------------
    note(
      isCodex
        ? `box ${id}: ${o.credential.label}; its head reaches only ${o.credential.allow.join(', ')}, its hands (where every command and patch runs) reach nothing`
        : `box ${id}: ${o.credential.label}, all its own tools, reaching only ${o.credential.allow.join(', ')}`,
    );
    const nmArgs = nmVolume !== null ? ['-v', `${nmVolume}:/work/node_modules:ro`, ...NM_CACHE_DIRS.flatMap((d) => ['--tmpfs', `/work/node_modules/${d}:mode=1777`])] : [];
    const env: NodeJS.ProcessEnv = { ...process.env, ...o.credential.secrets, MSYS_NO_PATHCONV: '1' };
    let stopping = false;
    const stopper = setInterval(() => {
      if (!stopping && stopRequested()) {
        stopping = true;
        for (const c of isCodex ? [head, box] : [box]) {
          void exec(docker, ['kill', c], { timeoutMs: 30_000 }).then((k) => {
            if (k.code !== 0 && !/No such container|is not running/i.test(k.err)) note(`stopping ${c} failed (${k.err.trim()}); it is removed when the run ends`);
          });
        }
      }
    }, 2000);
    let ran: Ran;
    // Codex only: the head's own exit code, the worker's verdict. Null when it could not be read.
    let headExit: number | null = null;
    // Codex only: the head's own stderr when it failed, token-shaped text removed.
    let headLog = '';
    try {
      if (!isCodex) {
        const args = [
          'run', '--rm', '--name', box, '--network', net,
          '-v', `${work}:/work`,
          '-v', `${meta}:/box:ro`,
          '-v', `${out}:/out`,
          ...nmArgs,
          ...(door !== undefined ? ['-e', `NO_PROXY=${proxy}`, '-e', `no_proxy=${proxy}`] : []),
          ...Object.keys(o.credential.secrets).flatMap((k) => ['-e', k]),
          ...Object.entries(o.credential.vars).flatMap(([k, v]) => ['-e', `${k}=${v}`]),
          ...(o.credential.model !== undefined ? ['-e', `BOX_MODEL=${o.credential.model}`] : []),
          '-e', `BOX_BASE=${baseSha}`,
          '-e', `HTTPS_PROXY=http://${proxy}:3128`,
          '-e', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1',
          image.tag, 'bash', '/box/run.sh',
        ];
        started = true;
        // The checks get their own time on top of the worker's (each is capped at
        // 1200 s inside the box), so the worker's limit means the worker's limit.
        ran = await exec(docker, args, { env, timeoutMs: timeoutMs + checks.length * 1_230_000 });
      } else {
        // ---- Codex: the HANDS first (no login, no network out) ---------------
        const handsArgs = [
          'run', '--rm', '--name', box, '--network', net, '--network-alias', 'hands',
          '-v', `${work}:/work`,
          '-v', `${meta}:/box:ro`,
          '-v', `${out}:/out`,
          ...nmArgs,
          '-e', `BOX_BASE=${baseSha}`,
          image.tag, 'bash', '/box/run.sh',
        ];
        started = true;
        let handsSettled = false;
        // Not awaited yet: the hands serve the head for the whole run. Their limit
        // covers the head's, the checks', and ten minutes of start-up and tail
        // (the head's own clock starts up to ~5 min after theirs).
        const handsRun = exec(docker, handsArgs, { env, timeoutMs: timeoutMs + checks.length * 1_230_000 + 10 * 60_000 }).then((r) => {
          handsSettled = true;
          return r;
        });
        const stopped = (): boolean => stopping || stopRequested();
        const readyBy = Date.now() + 90_000;
        while (!existsSync(join(out, 'exec-server.ready'))) {
          if (handsSettled) {
            const r = await handsRun;
            return fail(`the Codex hands stopped before they were ready (exit ${r.code}): ${(r.err || r.out).trim().slice(-400)}`);
          }
          if (stopping || stopRequested()) return fail('stopped by you: nothing was brought out of the box');
          if (Date.now() > readyBy) return fail('the Codex hands did not report ready within 90 s');
          await new Promise((res) => setTimeout(res, 250));
        }

        // ---- then the HEAD: only the instruction-file copies, read-only ------
        const headArgs = [
          'run', '-d', '--name', head, '--network', egress,
          '-v', `${headWork}:/work:ro`,
          '-v', `${meta}:/box:ro`,
          '-v', `${headOut}:/hout`,
          '-e', `HTTPS_PROXY=http://${proxy}:3128`,
          // The hands and the door are reached directly, never through the tunnel.
          '-e', `NO_PROXY=hands,${proxy}`,
          '-e', `no_proxy=hands,${proxy}`,
          '-e', `CODEX_EXEC_SERVER_URL=ws://hands:${EXEC_SERVER_PORT}`,
          ...(o.credential.model !== undefined ? ['-e', `BOX_MODEL=${o.credential.model}`] : []),
          image.tag, 'bash', '/box/head.sh',
        ];
        // Marked BEFORE the call: a docker CLI that times out after creating the
        // container would otherwise leave it (and both networks) behind.
        headStarted = true;
        const hs = await exec(docker, headArgs, { env, timeoutMs: 120_000 });
        if (hs.code !== 0) return fail(`the Codex head did not start: ${(hs.err || hs.out).trim().slice(-400)}`);
        // A stop that came while the head was starting: the stopper's kill found
        // no head then, so it is honoured here -- never a head left to run.
        if (stopped()) return fail('stopped by you: nothing was brought out of the box');
        const conn = await exec(docker, ['network', 'connect', net, head], { timeoutMs: 60_000 });
        if (conn.code !== 0) return fail(`the Codex head could not join its hands' network: ${conn.err.trim().slice(-300)}`);
        if (stopped()) return fail('stopped by you: nothing was brought out of the box');
        // Set-up (image, node_modules) can take long: the login must still last the run.
        const leftNow = (o.credential.expiresAt ?? 0) - Date.now();
        if (leftNow < timeoutMs + 5 * 60_000) return fail(codexTooShortWhy(leftNow, o.credential.expiresAt ?? 0));
        // The config first (features off, the door if any), the login second:
        // the head starts codex only once the login is there, so it never runs
        // with the defaults. Same stdin hand-off; the config holds no secret.
        const configured = await exec(
          docker,
          ['exec', '-i', head, 'sh', '-c', 'umask 077 && mkdir -p "$HOME/.codex" && cat > "$HOME/.codex/config.toml.part" && mv "$HOME/.codex/config.toml.part" "$HOME/.codex/config.toml"'],
          { stdin: codexHeadConfig(door !== undefined ? { doorUrl: `http://${proxy}:3129/mcp` } : {}), timeoutMs: 60_000 },
        );
        if (stopped()) return fail('stopped by you: nothing was brought out of the box');
        if (configured.code !== 0) return fail(`the Codex head's config could not be written: ${configured.err.trim().slice(-300)}`);
        // The login goes in over stdin: never a file on this machine, never in
        // argv, never in a mount the hands can see.
        const handed = await exec(
          docker,
          ['exec', '-i', head, 'sh', '-c', 'umask 077 && mkdir -p "$HOME/.codex" && cat > "$HOME/.codex/auth.json.part" && mv "$HOME/.codex/auth.json.part" "$HOME/.codex/auth.json"'],
          { stdin: o.credential.login ?? '', timeoutMs: 60_000 },
        );
        if (stopped()) return fail('stopped by you: nothing was brought out of the box');
        if (handed.code !== 0) return fail(`the ChatGPT login could not be handed to the Codex head: ${handed.err.trim().slice(-300)}`);
        // The head against the hands: hands that end first (their server died,
        // they crashed) stop the head at once and are the reason -- the head is
        // never left to spend the subscription for the rest of its limit.
        // ChatGPT apps traces, read on EVERY path out of a head that may have run
        // codex -- a head killed early writes no report of its own, so its cache
        // is counted from outside while the container still exists.
        const appsTraceNow = async (fromFile: boolean): Promise<string[]> => {
          let cacheCount = '';
          if (fromFile) cacheCount = existsSync(join(headOut, 'apps-cache.txt')) ? readFileSync(join(headOut, 'apps-cache.txt'), 'utf8').trim() : '';
          else {
            const c = await exec(docker, ['exec', head, 'sh', '-c', 'ls -A "$HOME/.codex/cache/codex_apps_tools" 2>/dev/null | wc -l'], { timeoutMs: 20_000 });
            cacheCount = c.code === 0 ? c.out.trim() : '';
          }
          const pl = await exec(docker, ['logs', proxy], { timeoutMs: 10_000 });
          return codexAppsTraces({
            cacheCount,
            proxyLog: (pl.out + pl.err).split(/\r?\n/),
            eventsJsonl: existsSync(join(headOut, 'events.jsonl')) ? readFileSync(join(headOut, 'events.jsonl'), 'utf8') : '',
          });
        };
        const appsWarning = (t: readonly string[]): string =>
          t.length === 0 ? '' : ` -- AND ChatGPT apps may have been live in the Codex head (${t.join('; ')}): they act on your ChatGPT account outside Senka's gate, so check it for changes made during this run`;
        const outcome = await Promise.race([
          exec(docker, ['wait', head], { timeoutMs }).then((w) => ({ head: w })),
          handsRun.then((h) => ({ hands: h })),
        ]);
        if ('hands' in outcome) {
          const k = await exec(docker, ['kill', head], { timeoutMs: 30_000 });
          if (k.code !== 0 && !/No such container|is not running/i.test(k.err)) note(`stopping the Codex head failed (${k.err.trim()}); it is removed when the run ends`);
          const traces = (await appsTraceNow(false)).filter((x) => !/did not report/.test(x));
          if (stopped()) return fail(`stopped by you: nothing was brought out of the box${appsWarning(traces)}`);
          const h = outcome.hands;
          return fail(`the Codex hands ended while the head was working (exit ${h.code}): ${(h.err || h.out).trim().slice(-400) || 'no output'}${appsWarning(traces)}`);
        }
        const waited = outcome.head;
        if (waited.code === -1 && /timed out after/.test(waited.err)) {
          const traces = (await appsTraceNow(false)).filter((x) => !/did not report/.test(x));
          return fail(`the Codex worker ran past its ${Math.round(timeoutMs / 60_000)}-minute limit and was stopped; nothing was brought out${appsWarning(traces)}`);
        }
        const code = waited.out.trim();
        headExit = waited.code === 0 && /^\d+$/.test(code) ? Number(code) : null;
        if (headExit === null) note(`the Codex head's exit code could not be read (docker wait: ${(waited.err || waited.out).trim().slice(-200)}); read as a failure`);
        if (headExit !== 0) {
          // What the head said before codex itself could speak (no login, a bad
          // start): its own stderr. JWT-shaped text is cut, whatever printed it.
          const hl = await exec(docker, ['logs', '--tail', '20', head], { timeoutMs: 20_000 });
          headLog = redactTokens(`${hl.out}\n${hl.err}`).trim().slice(-600);
        }
        // ChatGPT apps live despite the config: they may already have acted on
        // the owner's account outside the gate. Nothing is brought out, and the
        // owner is told to look. Only an exact "0" cache report is clean -- except
        // a head that never started codex (exit 90-92: no login, no config, a
        // feature not off), which wrote no report and whose own reason is the story.
        const codexNeverRan = headExit !== null && headExit >= 90 && headExit <= 92;
        const traces = (await appsTraceNow(true)).filter((x) => !(codexNeverRan && /did not report/.test(x)));
        if (traces.length > 0) {
          return fail(`ChatGPT apps may have been LIVE in the Codex head despite its config (${traces.join('; ')}); they act on your ChatGPT account outside Senka's gate -- check it for changes made during this run. Nothing was brought out; check the Codex version against CODEX_HEAD_FEATURES_OFF`);
        }
        // The hands pack the work and run the checks once they hear the head is
        // done. Written whole and renamed: the hands test for the file, and must
        // never read it half written.
        await writeFile(join(out, 'head.done.part'), String(headExit ?? 99), 'utf8');
        await rename(join(out, 'head.done.part'), join(out, 'head.done'));
        ran = await handsRun;
      }
    } finally {
      clearInterval(stopper);
    }

    const logs = await exec(docker, ['logs', proxy], { timeoutMs: 10_000 });
    proxyLog = (logs.out + logs.err).split(/\r?\n/).filter((l) => /^(ALLOW|DENY|DOOR) /.test(l));

    // Stopped: nothing is brought out, whatever the box made.
    if (stopping || stopRequested()) return fail('stopped by you: nothing was brought out of the box');
    if (ran.code === -1 && /timed out after/.test(ran.err)) {
      // The worker finished and its work is packed; only the checks after it ran
      // long. The work is brought out; the unfinished checks read "did not run".
      const done = join(out, 'cli.done');
      const status = existsSync(done) ? readFileSync(done, 'utf8').trim() : '';
      if (!/^\d+$/.test(status)) return fail(`the box ran past its ${Math.round(timeoutMs / 60_000)}-minute limit and was stopped; nothing was brought out`);
      note(`the box's checks ran past their time and were stopped; the worker's finished work is brought out`);
      ran = { code: Number(status), out: ran.out, err: ran.err };
    }

    const readText = (f: string): string => (existsSync(f) ? readFileSync(f, 'utf8') : '');
    const cliLog = readText(join(isCodex ? headOut : out, 'cli.log'));
    const parsed = isCodex
      ? parseCodexBoxResult(readText(join(headOut, 'events.jsonl')), readText(join(headOut, 'last.txt')), headExit)
      : isOwnCli
        ? parseStreamBoxResult(o.credential.vendor as 'kimi' | 'deepseek', readText(join(out, 'result.json')), ran.code)
        : parseClaudeResult(readText(join(out, 'result.json')));
    if (ran.code === BOX_EXIT.execServer || ran.code === BOX_EXIT.execServerDied) return fail(`the Codex hands failed: ${ran.err.trim().slice(-400)}`);
    // An unreadable head verdict is never a success, whatever was committed.
    if (isCodex && headExit === null) return fail(`the Codex head's exit code could not be read, so the run cannot be called done${headLog !== '' ? `: ${headLog}` : ''}`);
    if (isCodex && headExit === 0 && ran.code === 99) return fail("the Codex hands could not read the head's verdict (head.done), so nothing was brought out");
    if (ran.code === BOX_EXIT.leftBranch) return fail('the worker left branch "box", so its work could not be brought out as one line of commits');
    if (ran.code === BOX_EXIT.commitFailed) return fail(`the worker's uncommitted changes could not be committed in the box: ${ran.err.trim().slice(-300)}`);
    if (ran.code === BOX_EXIT.bundleFailed) return fail(`the box's commits could not be packed for the host: ${ran.err.trim().slice(-300)}`);

    // ---- out: Senka pulls a FILE; never runs git in the box's clone ----------
    const bundle = join(out, 'box.bundle');
    let commits = 0;
    if (existsSync(bundle)) {
      // Hooks off: the fetch and fast-forward run in the owner's repository,
      // where a hook path inside the worktree (.husky and the like) would now
      // hold files the box wrote.
      const safe = noHooksConfig(noHooks);
      const fetched = await git([...safe, 'fetch', '--quiet', '--no-tags', bundle, 'box'], o.worktree);
      if (fetched.code !== 0) {
        keepDir = true;
        return fail(`the box's commits could not be fetched from its bundle: ${fetched.err.trim().slice(-400)}; the bundle is kept at ${bundle}`);
      }
      const ahead = await git(['rev-list', '--count', `${baseSha}..FETCH_HEAD`], o.worktree);
      if (ahead.code !== 0) {
        keepDir = true;
        return fail(`the fetched commits could not be counted: ${ahead.err.trim()}; the bundle is kept at ${bundle}`);
      }
      commits = Number(ahead.out.trim()) || 0;
      const ff = await git([...safe, 'merge', '--ff-only', '--quiet', 'FETCH_HEAD'], o.worktree);
      if (ff.code !== 0) {
        keepDir = true;
        return fail(`the box's commits could not be fast-forwarded onto the delegate's branch: ${ff.err.trim().slice(-400)}; the bundle is kept at ${bundle}`);
      }
    }

    let endedWithError: string | null = null;
    if (ran.code !== 0 || parsed.isError) {
      const why =
        parsed.report ??
        (cliLog.trim().split(/\r?\n/).slice(-3).join(' ') || headLog || ran.err.trim().slice(-400) || `exit ${ran.code}`);
      if (commits === 0) return fail(`the box worker failed: ${why}`);
      note(`the box worker ended with an error (${why.slice(0, 200)}) after ${commits} commit(s); they are on the delegate's branch for the proof to judge`);
      // At the TOP of the report, not only in a trailing note: work from a
      // failed worker must never read as a clean success.
      endedWithError = `THE BOX WORKER ENDED WITH AN ERROR (${why.slice(0, 300)}); its ${commits} commit(s) are on the delegate branch for the proof to judge.`;
    }

    // A check that left no exit code did not finish (the CLI failed before it,
    // or `timeout` killed the shell): null, said as "did not run", never as passed.
    const ranChecks: BoxCheck[] = checks.map((name) => {
      const codeFile = join(out, `check-${name}.code`);
      const logFile = join(out, `check-${name}.log`);
      const raw = existsSync(codeFile) ? readFileSync(codeFile, 'utf8').trim() : '';
      const code = /^\d+$/.test(raw) ? Number(raw) : null;
      const tail = existsSync(logFile) ? readFileSync(logFile, 'utf8').trim().split(/\r?\n/).slice(-6).join('\n') : '';
      return { name, code, tail };
    });

    return {
      ok: true,
      report: `${endedWithError !== null ? `${endedWithError}\n\n` : ''}${parsed.report ?? '(the box worker gave no final answer)'}`,
      commits,
      usage: parsed.usage === null ? null : { ...parsed.usage, model: o.credential.model ?? o.credential.label },
      usd: parsed.usd,
      proxyLog,
      notes,
      checks: ranChecks,
      ...(noChecksWhy !== undefined ? { noChecksWhy } : {}),
    };
  } finally {
    // Always, in this order: the box (a timed-out or unkillable run would hold
    // the network), the proxy, the network. Each failure is said, never eaten:
    // leaked networks exhaust Docker's address pool after a few dozen runs.
    const cleanup: string[] = [];
    // The Codex head goes first: it holds the login in its filesystem.
    if (headStarted) {
      const h = await exec(docker, ['rm', '-f', head], { timeoutMs: 60_000 });
      if (h.code !== 0 && !/No such container/i.test(h.err)) cleanup.push(`container ${head} (holds a copy of the ChatGPT login): ${h.err.trim()}`);
    }
    if (started) {
      const b = await exec(docker, ['rm', '-f', box], { timeoutMs: 60_000 });
      if (b.code !== 0 && !/No such container/i.test(b.err)) cleanup.push(`container ${box}: ${b.err.trim()}`);
    }
    const p = await exec(docker, ['rm', '-f', proxy], { timeoutMs: 60_000 });
    if (p.code !== 0 && !/No such container/i.test(p.err)) cleanup.push(`proxy ${proxy}: ${p.err.trim()}`);
    const n = await exec(docker, ['network', 'rm', net], { timeoutMs: 60_000 });
    if (n.code !== 0 && !/not found|No such network/i.test(n.err)) cleanup.push(`network ${net}: ${n.err.trim()}`);
    if (egressMade) {
      const e = await exec(docker, ['network', 'rm', egress], { timeoutMs: 60_000 });
      if (e.code !== 0 && !/not found|No such network/i.test(e.err)) cleanup.push(`network ${egress}: ${e.err.trim()}`);
    }
    if (!keepDir) {
      try {
        await rm(dir, { recursive: true, force: true });
      } catch (e) {
        cleanup.push(`folder ${dir} (holds the task and the rules text): ${String(e)}`);
      }
    }
    if (cleanup.length > 0) {
      const line = `box cleanup incomplete -- remove by hand: ${cleanup.join('; ')}`;
      console.error(line);
      // Through note(): the panel hears it now, and a FAILED run's report carries
      // it too (boxDelegateRun) -- a head left holding the login is never only a log line.
      note(line);
    }
  }
}

/**
 * Which credential the box's Claude Code runs with, from the daemon's
 * environment: a Claude subscription token, then an Anthropic API key. Null
 * when neither is present -- the box is then simply not offered for it.
 *
 * Never another vendor's key behind Claude Code: until 2026-11-02 a lone
 * KIMI_CODING_API_KEY made every box job "Claude Code driven by Kimi k3" --
 * Claude's harness on Kimi's 1M model, chosen by no router -- and 31 such jobs
 * emptied the owner's weekly Kimi plan (Kimi console: all calls claude-cli on
 * that key). Kimi works as Kimi, in its own CLI (kimi-live.ts).
 */
export function boxCredential(env: NodeJS.ProcessEnv = process.env): BoxCredential | null {
  const v = (k: string): string | undefined => {
    const x = env[k];
    return typeof x === 'string' && x.trim() !== '' ? x : undefined;
  };
  const oauth = v('CLAUDE_CODE_OAUTH_TOKEN');
  if (oauth !== undefined) return { vendor: 'claude', secrets: { CLAUDE_CODE_OAUTH_TOKEN: oauth }, vars: {}, allow: ['api.anthropic.com'], label: 'Claude Code (subscription)' };
  const api = v('ANTHROPIC_API_KEY');
  if (api !== undefined) return { vendor: 'claude', secrets: { ANTHROPIC_API_KEY: api }, vars: {}, allow: ['api.anthropic.com'], label: 'Claude Code (API key)' };
  return null;
}


/**
 * The box as a write delegate's executor (write-delegate.ts `run`). The
 * delegate machinery made the worktree on its own branch; the box works on a
 * clone of it, and its commits land back on that branch before the delegate's
 * proof, commit-by-name and `adopt` run exactly as for any delegate.
 *
 * A box that could not run comes back `ok: false` with the reason as the
 * report; the daemon turns that into the delegate's failure, so it is never
 * read as "the delegate changed nothing".
 */
export function boxDelegateRun(c: { readonly credential: BoxCredential; readonly stateDir: string; readonly onEvent?: (detail: string) => void; readonly runner?: typeof runBox; readonly door?: BoxDoor }) {
  return async (o: { readonly ctx: { readonly workDir: string }; readonly task: string; readonly system: string; readonly shouldStop?: () => boolean }) => {
    const r = await (c.runner ?? runBox)({
      worktree: o.ctx.workDir,
      stateDir: c.stateDir,
      task: o.task,
      system: o.system,
      credential: c.credential,
      ...(o.shouldStop !== undefined ? { shouldStop: o.shouldStop } : {}),
      ...(c.onEvent !== undefined ? { onEvent: c.onEvent } : {}),
      ...(c.door !== undefined ? { door: c.door } : {}),
    });
    const reach = r.proxyLog.length === 0 ? 'the box reached nothing outside' : `the box's network: ${[...new Set(r.proxyLog)].join('; ')}`;
    if (!r.ok) {
      const left = r.notes.filter((n) => n.startsWith('box cleanup incomplete'));
      return { report: left.length > 0 ? `${r.why}\n[${left.join(' | ')}]` : r.why, steps: 0, ok: false as const };
    }
    const checks =
      r.checks === undefined || r.checks.length === 0
        ? r.noChecksWhy !== undefined
          ? `\n[box checks: none -- ${r.noChecksWhy}]`
          : ''
        : `\n[box checks on Linux (informational; the host proof decides): ${r.checks
            .map((k) => (k.code === 0 ? `${k.name} passed` : k.code === null ? `${k.name} did not run` : `${k.name} FAILED (exit ${k.code}): ${k.tail.replace(/\s+/g, ' ').slice(-300)}`))
            .join('; ')}]`;
    return {
      report: `${r.report}\n\n[box: ${c.credential.label}; ${r.commits} commit(s) pulled onto the delegate branch; ${reach}${r.usd !== null ? `; cost $${r.usd.toFixed(4)}` : '; cost unmeasured'}]${checks}${r.notes.length > 0 ? `\n[box notes: ${r.notes.join(' | ').slice(0, 600)}]` : ''}`,
      steps: 1,
      ok: true as const,
      ...(r.usage !== null ? { usage: r.usage } : {}),
    };
  };
}

/**
 * Kimi in the box: the Kimi Code CLI on the Kimi plan key, Kimi's own endpoint
 * only -- the same KIMI_MODEL_* settings Senka gives it on the host
 * (kimi-live.ts kimiEnv). The 256k model (K2.7, kimi-for-coding-highspeed): a
 * write delegate's task is one job, and the smaller window keeps the CLI from
 * re-reading a 1M history on every step -- the cost that emptied the plan.
 */
export function kimiBoxCredential(env: NodeJS.ProcessEnv = process.env): BoxCredential | null {
  const key = env['KIMI_CODING_API_KEY'];
  if (typeof key !== 'string' || key.trim() === '') return null;
  // Pinned, not KIMI.tiers.standard: that rung is the 1M kimi-for-coding (2026-10-24 ladder), and the box caps the window at 256k.
  const model = 'kimi-for-coding-highspeed';
  return {
    vendor: 'kimi',
    secrets: { KIMI_MODEL_API_KEY: key },
    vars: {
      KIMI_CODE_HOME: '/home/worker/.kimi-code',
      KIMI_MODEL_NAME: model,
      KIMI_MODEL_PROVIDER_TYPE: 'kimi',
      KIMI_MODEL_BASE_URL: KIMI.baseUrl,
      KIMI_MODEL_MAX_CONTEXT_SIZE: '262144',
      KIMI_MODEL_CAPABILITIES: 'thinking,tool_use,image_in,video_in',
      KIMI_DISABLE_TELEMETRY: '1',
      KIMI_CODE_NO_AUTO_UPDATE: '1',
      // Node's fetch follows HTTPS_PROXY only when told to; the proxy is the box's only way out.
      NODE_USE_ENV_PROXY: '1',
      CI: '1',
      NO_COLOR: '1',
    },
    allow: [new URL(KIMI.baseUrl).hostname],
    model,
    label: `Kimi Code CLI (${model}, Kimi plan)`,
  };
}

/** DeepSeek in the box: the DeepSeek Harness on DeepSeek's own platform key (DEEPSEEK_API_KEY, as on the host), that endpoint only (dsh-live.ts dshSettings reads SENKA_DSH_API_KEY). */
export function deepseekBoxCredential(env: NodeJS.ProcessEnv = process.env): BoxCredential | null {
  const key = env['DEEPSEEK_API_KEY'];
  if (typeof key !== 'string' || key.trim() === '') return null;
  return {
    vendor: 'deepseek',
    secrets: { SENKA_DSH_API_KEY: key },
    // No one to approve in the box: the container is the sandbox.
    vars: { DSH_HOME: '/home/worker/.dsh', DSH_PERMISSION_MODE: 'danger-full-access', NODE_USE_ENV_PROXY: '1', CI: '1', NO_COLOR: '1' },
    allow: [new URL(DEEPSEEK.baseUrl).hostname],
    model: DEEPSEEK.model,
    label: `DeepSeek Harness (${DEEPSEEK.model}, DeepSeek key)`,
  };
}

/**
 * Every CLI the box can run right now, in the default order: the Claude-family
 * credential from the environment (boxCredential), then Codex on the ChatGPT
 * subscription -- the latter only when the owner switched it on SEPARATELY,
 * with the file `state/box-codex` or `SENKA_BOX_CODEX=1`, and a usable login
 * exists -- then Kimi (state/box-kimi or SENKA_BOX_KIMI=1) and DeepSeek
 * (state/box-deepseek or SENKA_BOX_DEEPSEEK=1), each on its own key. Without
 * a switch the list, and so the box, is exactly as before.
 */
export function boxCredentials(env: NodeJS.ProcessEnv = process.env, stateRoot?: string, codex: () => BoxCredential | null = () => codexCredential({ env })): BoxCredential[] {
  const out: BoxCredential[] = [];
  const claude = boxCredential(env);
  if (claude !== null) out.push(claude);
  const codexOn = env['SENKA_BOX_CODEX'] === '1' || (stateRoot !== undefined && existsSync(join(stateRoot, 'box-codex')));
  if (codexOn) {
    const c = codex();
    if (c !== null) out.push(c);
  }
  // Each behind its own switch, as Codex: a key alone never puts a vendor's plan in the box.
  const on = (name: string): boolean => env[`SENKA_BOX_${name.toUpperCase()}`] === '1' || (stateRoot !== undefined && existsSync(join(stateRoot, `box-${name}`)));
  const kimi = on('kimi') ? kimiBoxCredential(env) : null;
  if (kimi !== null) out.push(kimi);
  const deepseek = on('deepseek') ? deepseekBoxCredential(env) : null;
  if (deepseek !== null) out.push(deepseek);
  return out;
}

/** The credential for the CLI a delegate asked for, or the first available when it named none. Null: not available. */
export function boxCredentialFor(cli: string | undefined, env: NodeJS.ProcessEnv = process.env, stateRoot?: string, codex?: () => BoxCredential | null): BoxCredential | null {
  const all = boxCredentials(env, stateRoot, codex);
  if (cli === undefined) return all[0] ?? null;
  return all.find((c) => c.vendor === cli) ?? null;
}

/**
 * The box is on only when the owner switched it on AND a credential exists.
 * The switch is the file `state/box-on` (create it to turn the box on, delete
 * it to turn it off -- read on every turn, no restart), or `SENKA_BOX=1`.
 */
export function boxEnabled(env: NodeJS.ProcessEnv = process.env, stateRoot?: string, codex?: () => BoxCredential | null): boolean {
  const on = env['SENKA_BOX'] === '1' || (stateRoot !== undefined && existsSync(join(stateRoot, 'box-on')));
  return on && boxCredentials(env, stateRoot, codex).length > 0;
}
