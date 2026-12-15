/**
 * The computers checks run on -- Settings > Computers.
 *
 * WHY (owner, 2026-11-20): the second PC in the house sat at 1% while the main
 * one choked on checks, and its address lived in a git config line typed by
 * hand. Senka now FINDS the computers -- Tailscale already knows the owner's
 * devices, so nothing changes on the other computer -- and the owner marks
 * each one: its label, whether checks may use it, and how much of it.
 *
 * Found is not approved. A computer gets work only after the owner turned it
 * on here, and turning it on first asks the computer who it is: the name its
 * worker answers with is kept, and a check refuses a machine at that address
 * that answers with another (scripts/check-worker.mjs).
 *
 * What is saved is the file the check scripts read (scripts/check-budget.ps1,
 * scripts/check.mjs) -- <budget folder>/settings.json, { mainCpuPercent,
 * workers } -- so this list and the scripts cannot disagree about who works.
 */

import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { availableParallelism, homedir, hostname, tmpdir, totalmem, userInfo } from 'node:os';
import { join } from 'node:path';
import { isOwner, type Person } from './auth.ts';
import { gitBin } from './git-bin.ts';

/** A computer the owner may give checks to, as saved. */
export interface Worker {
  /** The Tailscale node id: stable for the device, whatever its address. */
  readonly id: string;
  readonly name: string;
  readonly label: string;
  /** Where ssh reaches it: user@host. */
  readonly ssh: string;
  /** The worker's port on that computer (cloud/verify/worker.mjs). */
  readonly port: number;
  /** What its worker calls itself; pinned when the computer is turned on. */
  readonly machine: string;
  readonly os: string;
  readonly threads: number;
  readonly memoryGb: number;
  readonly cpuPercent: number;
  readonly enabled: boolean;
  readonly roles: readonly string[];
  /** Node on the side that runs the tests, as last seen. */
  readonly node: string;
  readonly checkedAt: string;
  /** pc (found through Tailscale), server (heavy.lanHost), linux-box (WSL on this PC). */
  readonly kind: Kind;
  /** A server's worker ports, one per check at once; what each calls itself. */
  readonly ports: readonly number[];
  readonly machines: readonly string[];
  /** Checks at once (a server's places). */
  readonly maxChecks: number;
}

export type Kind = 'pc' | 'server' | 'linux-box';
const kindOf = (v: unknown): Kind => (v === 'server' || v === 'linux-box' ? v : 'pc');

/** A device Tailscale lists. */
export interface Device {
  readonly id: string;
  readonly name: string;
  readonly os: string;
  readonly ip: string;
  readonly online: boolean;
}

export type Run = (file: string, args: readonly string[], timeoutMs: number) => Promise<{ code: number; out: string; err: string }>;

/** The code `run` gives a command it stopped for taking too long (the `timeout` tool's convention). */
export const TIMED_OUT = 124;

const run: Run = (file, args, timeoutMs) =>
  new Promise((resolve) => {
    execFile(file, [...args], { timeout: timeoutMs, windowsHide: true, maxBuffer: 4_000_000 }, (error, stdout, stderr) => {
      const code = error === null ? 0 : (error as { killed?: boolean }).killed === true ? TIMED_OUT : typeof (error as { code?: unknown }).code === 'number' ? ((error as { code: number }).code) : 1;
      resolve({ code, out: String(stdout), err: error !== null && String(stderr).trim() === '' ? error.message : String(stderr) });
    });
  });

/** The folder check-budget.ps1 and check.mjs keep their state in. */
export function budgetDir(env: NodeJS.ProcessEnv = process.env): string {
  const moved = env['SENKA_CHECK_DIR'];
  if (moved !== undefined && moved !== '') return moved;
  return join(env['LOCALAPPDATA'] ?? tmpdir(), 'senka-check-budget');
}

const pct = (v: unknown, fallback: number): number => {
  const n = Number(v);
  return Number.isInteger(n) && n >= 10 && n <= 100 ? n : fallback;
};
const text = (v: unknown): string => (typeof v === 'string' ? v : '');
const whole = (v: unknown, fallback: number): number => (Number.isInteger(Number(v)) && Number(v) > 0 ? Number(v) : fallback);

/** A saved worker, read defensively: a hand-edited file must not take the list down. */
function asWorker(v: unknown): Worker | null {
  if (v === null || typeof v !== 'object') return null;
  const w = v as Record<string, unknown>;
  if (text(w['id']) === '' || text(w['ssh']) === '') return null;
  return {
    id: text(w['id']),
    name: text(w['name']),
    label: text(w['label']),
    ssh: text(w['ssh']),
    port: whole(w['port'], 8080),
    machine: text(w['machine']),
    os: text(w['os']),
    threads: whole(w['threads'], 0),
    memoryGb: whole(w['memoryGb'], 0),
    cpuPercent: pct(w['cpuPercent'], 75),
    enabled: w['enabled'] === true,
    roles: Array.isArray(w['roles']) ? w['roles'].filter((r): r is string => typeof r === 'string') : ['checks'],
    node: text(w['node']),
    checkedAt: text(w['checkedAt']),
    kind: kindOf(w['kind']),
    ports: Array.isArray(w['ports']) ? w['ports'].map((p) => whole(p, 0)).filter((p) => p > 0) : [],
    machines: Array.isArray(w['machines']) ? w['machines'].map(text) : [],
    maxChecks: whole(w['maxChecks'], 1),
  };
}

/**
 * The servers among the hosts the owner reaches workers at (heavy.lanHost):
 * every host Tailscale does not list, its ports grouped -- `ovh-heavy` and
 * `ovh-heavy:8082` are one server with two places.
 */
export function serverHosts(known: readonly string[], peers: readonly Device[], defaultPort: number): { id: string; ssh: string; ports: number[] }[] {
  const out = new Map<string, number[]>();
  for (const k of known) {
    const m = /^(.+?)(?::(\d+))?$/.exec(k.trim());
    if (m === null || m[1] === undefined) continue;
    const host = m[1];
    const bare = host.replace(/^.*@/, '').toLowerCase();
    if (peers.some((p) => p.ip === bare || p.name.toLowerCase() === bare)) continue;
    if (!validSsh(host)) continue;
    const ports = out.get(host) ?? [];
    const port = m[2] === undefined ? defaultPort : Number(m[2]);
    if (!ports.includes(port)) ports.push(port);
    out.set(host, ports);
  }
  return [...out].map(([ssh, ports]) => ({ id: `server:${ssh}`, ssh, ports: ports.sort((a, b) => a - b) }));
}

/** `memory=<n>GB` under [wsl2] in .wslconfig, or null. */
export function wslMemory(config: string): number | null {
  let inWsl2 = false;
  for (const line of config.split(/\r?\n/)) {
    const sec = /^\s*\[(.+)\]\s*$/.exec(line);
    if (sec !== null) {
      inWsl2 = sec[1]?.trim().toLowerCase() === 'wsl2';
      continue;
    }
    const m = inWsl2 ? /^\s*memory\s*=\s*(\d+)\s*GB\s*$/i.exec(line) : null;
    if (m !== null) return Number(m[1]);
  }
  return null;
}

/** .wslconfig with [wsl2] memory set to `gb`; every other line kept as it was. */
export function setWslMemory(config: string, gb: number): string {
  const lines = config === '' ? [] : config.split(/\r?\n/);
  const start = lines.findIndex((l) => /^\s*\[wsl2\]\s*$/i.test(l));
  if (start < 0) {
    if (lines.length > 0 && lines[lines.length - 1] !== '') lines.push('');
    lines.push('[wsl2]', `memory=${gb}GB`);
    return `${lines.join('\r\n')}\r\n`;
  }
  let end = lines.findIndex((l, i) => i > start && /^\s*\[.+\]\s*$/.test(l));
  if (end < 0) end = lines.length;
  const at = lines.findIndex((l, i) => i > start && i < end && /^\s*memory\s*=/i.test(l));
  if (at >= 0) lines[at] = `memory=${gb}GB`;
  else lines.splice(start + 1, 0, `memory=${gb}GB`);
  return `${lines.join('\r\n').replace(/(\r\n)*$/, '')}\r\n`;
}

/** Leave Windows at least a quarter of usable RAM, with an 8 GB minimum. */
export function wslMemoryBudget(totalBytes = totalmem()) {
  const totalGb = Math.floor(totalBytes / 2 ** 30);
  const reserveGb = Math.max(8, Math.ceil(totalBytes / 2 ** 32));
  const availableGb = totalGb - reserveGb;
  return { totalGb, reserveGb, offeredGb: availableGb >= 2 ? availableGb : 0 };
}

/** The settings file: every key kept (the scripts read more than this list writes), plus the workers parsed. */
export function readCheckSettings(dir: string): { raw: Record<string, unknown>; workers: Worker[]; problem: string | null } {
  const file = join(dir, 'settings.json');
  if (!existsSync(file)) return { raw: {}, workers: [], problem: null };
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) as Record<string, unknown>;
    const list = Array.isArray(raw['workers']) ? raw['workers'] : [];
    return { raw, workers: list.map(asWorker).filter((w): w is Worker => w !== null), problem: null };
  } catch (e) {
    // Said, never treated as "no settings": saving over it would lose what it held.
    return { raw: {}, workers: [], problem: `${file} is unreadable: ${(e as Error).message}` };
  }
}

function writeCheckSettings(dir: string, raw: Record<string, unknown>): void {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'settings.json');
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(raw, null, 2)}\n`, 'utf8');
  renameSync(tmp, file);
}

/** The repository's defaults (config/check-budget.json): what applies until the owner sets something. */
export function checkDefaults(root: string): { mainCpuPercent: number; workerCpuPercent: number; workerPort: number; nodeMajor: number; serverCpuPercent: number; serverMaxChecks: number; linuxBoxPort: number } {
  let cfg: Record<string, unknown> = {};
  let nodeMajor = 0;
  try {
    cfg = JSON.parse(readFileSync(join(root, 'config', 'check-budget.json'), 'utf8')) as Record<string, unknown>;
  } catch {
    // The built-in values below are the same ones the scripts fall back to.
  }
  try {
    // The Node major this repository's tests need (package.json engines.node), 0 when it names none.
    const engines = (JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { engines?: { node?: unknown } }).engines;
    nodeMajor = Number(/(\d+)/.exec(text(engines?.node))?.[1] ?? 0);
  } catch {
    nodeMajor = 0;
  }
  return { mainCpuPercent: pct(cfg['mainCpuPercent'], 50), workerCpuPercent: pct(cfg['workerCpuPercent'], 75), workerPort: whole(cfg['workerPort'], 8080), nodeMajor, serverCpuPercent: pct(cfg['serverCpuPercent'], 50), serverMaxChecks: whole(cfg['serverMaxChecks'], 2), linuxBoxPort: whole(cfg['linuxBoxPort'], 8090) };
}

/** The desktops in `tailscale status --json`: this computer and the others. Phones and tablets cannot run checks. */
export function parseTailscale(status: unknown): { self: Device | null; peers: Device[] } {
  const device = (v: unknown): Device | null => {
    if (v === null || typeof v !== 'object') return null;
    const p = v as Record<string, unknown>;
    const os = text(p['OS']);
    if (!/^(windows|linux|macos)$/i.test(os)) return null;
    const ips = Array.isArray(p['TailscaleIPs']) ? p['TailscaleIPs'].filter((i): i is string => typeof i === 'string') : [];
    const id = text(p['ID']);
    if (id === '') return null;
    return { id, name: text(p['HostName']), os: os.toLowerCase(), ip: ips.find((i) => /^\d+\.\d+\.\d+\.\d+$/.test(i)) ?? ips[0] ?? '', online: p['Online'] === true };
  };
  if (status === null || typeof status !== 'object') return { self: null, peers: [] };
  const s = status as Record<string, unknown>;
  const peers = s['Peer'] !== null && typeof s['Peer'] === 'object' ? Object.values(s['Peer'] as Record<string, unknown>) : [];
  return { self: device(s['Self']), peers: peers.map(device).filter((d): d is Device => d !== null).sort((a, b) => a.name.localeCompare(b.name)) };
}

const TAILSCALE = ['C:\\Program Files\\Tailscale\\tailscale.exe', 'C:\\Program Files (x86)\\Tailscale\\tailscale.exe'];

/** What Tailscale knows right now, or why it could not be asked. */
export async function findDevices(exec: Run = run): Promise<{ self: Device | null; peers: Device[]; problem: string | null }> {
  const exe = TAILSCALE.find((p) => existsSync(p)) ?? 'tailscale';
  const r = await exec(exe, ['status', '--json'], 8000);
  if (r.code !== 0) return { self: null, peers: [], problem: `Tailscale did not answer (${r.err.trim().slice(0, 200) || `exit ${r.code}`})` };
  try {
    return { ...parseTailscale(JSON.parse(r.out)), problem: null };
  } catch {
    return { self: null, peers: [], problem: 'Tailscale answered something unreadable' };
  }
}

/** user@host, or an ssh alias: never something ssh would read as an option. */
export function validSsh(v: string): boolean {
  return /^[A-Za-z0-9._-]+@[A-Za-z0-9._:-]+$/.test(v) || /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(v);
}

/** Where ssh would reach a device: a host the owner already uses for it (git config heavy.lanHost / heavy.winHost), else this user at its address. */
export function defaultSsh(d: Device, known: readonly string[], user: string): string {
  const hit = known.find((k) => {
    const host = k.replace(/^.*@/, '').replace(/:\d+$/, '').toLowerCase();
    return host === d.ip || host === d.name.toLowerCase();
  });
  if (hit !== undefined) return hit.replace(/:\d+$/, '');
  return d.ip === '' ? '' : `${user}@${d.ip}`;
}

/** The hosts the owner already reaches workers at (`git config --global heavy.lanHost`, the merge queue's list). */
async function knownHosts(exec: Run): Promise<string[]> {
  const r = await exec(gitBin(), ['config', '--global', '--get-all', 'heavy.lanHost'], 5000);
  return r.out.split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== '' && l !== 'off');
}

/** Who holds threads of the budget on this computer right now, and who waits (the files check-budget.ps1 keeps). */
export function budgetNow(dir: string, pool = 'senka-check', alive: (pid: number) => boolean = pidAlive): { holders: { pid: number; threads: number; since: string; what: string; merge: boolean }[]; waiting: { pid: number; threads: number; since: string; merge: boolean }[] } {
  const base = join(dir, pool);
  const holders: { pid: number; threads: number; since: string; what: string; merge: boolean }[] = [];
  const waiting: { pid: number; threads: number; since: string; merge: boolean }[] = [];
  const names = (sub: string): string[] => {
    try {
      return readdirSync(join(base, sub));
    } catch {
      return [];
    }
  };
  for (const n of names('holders')) {
    if (!n.endsWith('.json')) continue;
    try {
      const h = JSON.parse(readFileSync(join(base, 'holders', n), 'utf8')) as Record<string, unknown>;
      const pid = Number(h['pid']);
      // A holder that died left its note behind; its threads are free.
      if (!Number.isInteger(pid) || !alive(pid)) continue;
      holders.push({ pid, threads: whole(h['threads'], 0), since: text(h['since']), what: text(h['what']), merge: h['merge'] === true });
    } catch {
      // Being written right now, or half a file: skipped this once.
    }
  }
  for (const n of names('queue').sort()) {
    // <0 merge | 1 other><arrival, .NET ticks>-<pid>-<threads>
    const m = /^([01])(\d{19})-(\d+)-(\d+)$/.exec(n);
    if (m === null) continue;
    const pid = Number(m[3]);
    if (!alive(pid)) continue;
    const ms = Number((BigInt(m[2] ?? '0') - 621355968000000000n) / 10000n);
    waiting.push({ pid, threads: Number(m[4]), since: new Date(ms).toISOString(), merge: m[1] === '0' });
  }
  return { holders, waiting };
}

/** What the budget's event log says about a stretch of days: how much checks waited, how long they ran, and whether the limit held. */
export interface CheckStats {
  readonly days: number;
  readonly checks: number;
  /** Checks that waited for room at all (2 s or more). */
  readonly waited: number;
  readonly waitMedianSec: number;
  readonly waitMaxSec: number;
  readonly waitTotalSec: number;
  readonly wallMedianSec: number;
  readonly wallP90Sec: number;
  /** Ran outside the budget after their wait: only the older callers that do not say their size can. */
  readonly overBudget: number;
  /** Found no room within their wait and did not run. */
  readonly noRoom: number;
  /** Used more processor than the threads they held, hard cap or not. */
  readonly overCap: number;
  readonly peakMb: number;
}

/** The numbers of the last `days` days from events.jsonl lines (check-budget.ps1 Write-CheckEvent). */
export function checkStats(lines: readonly string[], now = Date.now(), days = 7): CheckStats {
  const since = now - days * 86_400_000;
  const waits: number[] = [];
  const walls: number[] = [];
  let checks = 0;
  let overBudget = 0;
  let noRoom = 0;
  let overCap = 0;
  let peakMb = 0;
  const waitedOut = new Set<number>();
  for (const line of lines) {
    let e: Record<string, unknown>;
    try {
      e = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    const at = Date.parse(text(e['at']));
    if (!(at >= since)) continue;
    const pid = Number(e['pid']);
    if (e['kind'] === 'over-budget') {
      overBudget++;
      // The same process's "no room" just before: it ran anyway, so it is not one that did not run.
      if (Number.isInteger(pid) && waitedOut.delete(pid)) noRoom--;
    } else if (e['kind'] === 'timeout') {
      noRoom++;
      if (Number.isInteger(pid)) waitedOut.add(pid);
    } else if (e['kind'] === 'check') {
      checks++;
      const waitedSec = Number(e['waited']);
      if (waitedSec >= 2) waits.push(waitedSec);
      const wall = Number(e['wall']);
      if (wall >= 0) walls.push(wall);
      const held = Number(e['threads']);
      const used = Number(e['avgThreads']);
      // A fifth over, and a third of a thread: the cap is enforced in slices, not instants.
      if (used > 0 && held > 0 && used > held * 1.2 + 0.3) overCap++;
      peakMb = Math.max(peakMb, Number(e['peakMB']) || 0);
    }
  }
  const at = (list: number[], share: number): number => {
    if (list.length === 0) return 0;
    const sorted = [...list].sort((a, b) => a - b);
    return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * share))] ?? 0;
  };
  return {
    days,
    checks,
    waited: waits.length,
    waitMedianSec: at(waits, 0.5),
    waitMaxSec: waits.length === 0 ? 0 : Math.max(...waits),
    waitTotalSec: waits.reduce((n, w) => n + w, 0),
    wallMedianSec: at(walls, 0.5),
    wallP90Sec: at(walls, 0.9),
    overBudget,
    noRoom,
    overCap,
    peakMb,
  };
}

/** An enabled computer that keeps refusing the part a check offers it. */
export interface WorkerTrouble {
  readonly id: string;
  readonly name: string;
  /** The first refusal since it last took a part. */
  readonly since: string;
  readonly refused: number;
  readonly why: string;
}

/**
 * The enabled computers whose last two or more answers were refusals (the
 * "worker" lines scripts/check.mjs writes). Busy is not a refusal, and one
 * refusal is a hiccup. A computer can answer /haves and still refuse every
 * job: reach() said "ok" for the two weeks the second PC did nothing.
 */
export function workerTrouble(lines: readonly string[], workers: readonly Pick<Worker, 'id' | 'name' | 'label' | 'enabled'>[]): WorkerTrouble[] {
  const bad = new Map<string, { since: string; refused: number; why: string }>();
  for (const line of lines) {
    if (!line.includes('"worker"')) continue;
    let e: Record<string, unknown>;
    try {
      e = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (e['kind'] !== 'worker' || e['busy'] === true) continue;
    const id = text(e['worker']);
    if (e['ok'] === true) bad.delete(id);
    else bad.set(id, { since: bad.get(id)?.since ?? text(e['at']), refused: (bad.get(id)?.refused ?? 0) + 1, why: text(e['why']) });
  }
  return workers.flatMap((w) => {
    const b = w.enabled ? bad.get(w.id) : undefined;
    return b === undefined || b.refused < 2 ? [] : [{ id: w.id, name: w.label || w.name, ...b }];
  });
}

/** workerTrouble() from this computer's own files. */
export function workerTroubleNow(dir = budgetDir()): WorkerTrouble[] {
  return workerTrouble(recentEvents(dir), readCheckSettings(dir).workers);
}

// shortcut: the last 2 MB of the log (about 7,000 checks) -- more than a week
// here; read by date range instead if a busier machine ever outgrows that.
function recentEvents(dir: string): string[] {
  try {
    const all = readFileSync(join(dir, 'events.jsonl'));
    return all.subarray(Math.max(0, all.length - 2_000_000)).toString('utf8').split('\n').filter((l) => l.startsWith('{'));
  } catch {
    return [];
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM: it exists and is not ours to signal.
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Asks a computer who it is and what it has: processors, memory, whether its
 * worker answers and under what name, and the Node that would run the tests.
 * Three short ssh calls with the owner's key; nothing is written there.
 */
export async function probe(w: { ssh: string; port: number; os: string }, exec: Run = run, nodeMajor = 0): Promise<{ ok: true; threads: number; memoryGb: number; machine: string; busy: boolean; node: string; ms: number } | { ok: false; why: string }> {
  const started = Date.now();
  const ssh = (command: string) => exec('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', '-o', 'LogLevel=ERROR', w.ssh, command], 30_000);
  const windows = w.os === 'windows';
  // Encoded: no quoting survives two shells unchanged.
  const facts = windows
    ? `powershell -NoProfile -EncodedCommand ${Buffer.from("[Environment]::ProcessorCount; [math]::Round((Get-CimInstance Win32_ComputerSystem).TotalPhysicalMemory / 1GB)", 'utf16le').toString('base64')}`
    : "nproc; free -g | awk '/Mem:/{print $2}'";
  const f = await ssh(facts);
  if (f.code !== 0) return { ok: false, why: `ssh to ${w.ssh} failed: ${f.err.trim().slice(0, 200) || `exit ${f.code}`}` };
  const nums = f.out.replace(/\0/g, '').split(/\r?\n/).map((l) => Number(l.trim())).filter((n) => Number.isInteger(n) && n > 0);
  const haves = await ssh(`${windows ? 'curl.exe' : 'curl'} -s -m 6 http://127.0.0.1:${w.port}/haves?repo=senka`);
  let machine = '';
  let busy = false;
  try {
    const j = JSON.parse(haves.out.replace(/\0/g, '')) as { machine?: unknown; busy?: unknown };
    machine = text(j.machine);
    busy = j.busy === true;
  } catch {
    machine = '';
  }
  if (machine === '') return { ok: false, why: `the worker on ${w.ssh} (port ${w.port}) did not answer -- the computer is reachable, but nothing there takes checks` };
  // The side that runs the tests: on a Windows computer the worker lives in WSL.
  // The Node a check would use there (scripts/check.mjs remoteScript): the
  // major this repository asks for where the merge queue's judge keeps it,
  // else that computer's own. No `$` in it: the outer shell may be PowerShell.
  const which = nodeMajor > 0 ? `/data/tools/node${nodeMajor}/bin/node -v 2>/dev/null || /tmp/node${nodeMajor}/bin/node -v 2>/dev/null || node -v` : 'node -v';
  const n = await ssh(windows ? `wsl.exe -e bash -lc "nproc; ${which}"` : `nproc; ${which}`);
  const lines = n.out.replace(/\0/g, '').split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== '');
  const workerThreads = Number(lines.find((l) => /^\d+$/.test(l)) ?? 0);
  return {
    ok: true,
    // What the worker's side sees is what a check can use.
    threads: workerThreads > 0 ? workerThreads : (nums[0] ?? 0),
    memoryGb: nums[1] ?? 0,
    machine,
    busy,
    node: lines.find((l) => /^v\d+\./.test(l)) ?? '',
    ms: Date.now() - started,
  };
}

/**
 * probe() for every kind: the Linux box is asked over loopback (no ssh), a
 * server is probed on its first port and then every place's worker is pinned.
 */
async function probeAny(w: Worker, exec: Run, nodeMajor: number): Promise<{ ok: true; threads: number; memoryGb: number; machine: string; machines: string[]; busy: boolean; node: string; ms: number } | { ok: false; why: string }> {
  const started = Date.now();
  reachCache.delete(w.id);
  if (w.kind === 'linux-box') {
    const r = await reach(w, exec);
    if (!r.ok) return { ok: false, why: r.why };
    return { ok: true, threads: availableParallelism(), memoryGb: 0, machine: r.machines[0] ?? '', machines: [...r.machines], busy: r.busy > 0, node: '', ms: Date.now() - started };
  }
  const p = await probe(w, exec, nodeMajor);
  if (!p.ok || w.kind !== 'server') return p.ok ? { ...p, machines: [p.machine] } : p;
  const r = await reach(w, exec);
  if (!r.ok) return { ok: false, why: r.why };
  return { ...p, machines: [...r.machines] };
}

export interface ComputersDeps {
  /** The daemon's source folder: config/check-budget.json holds the defaults. */
  readonly root: string;
  readonly people: readonly Person[];
  readonly body: (req: IncomingMessage) => Promise<Record<string, unknown>>;
  readonly json: (res: ServerResponse, status: number, value: unknown) => undefined;
  readonly dir?: string;
  readonly exec?: Run;
  /** Where .wslconfig lives (the user's home). */
  readonly home?: string;
}

/** Whether an enabled computer's workers answer right now. */
export interface Reach {
  readonly ok: boolean;
  readonly why: string;
  readonly at: string;
  /** How many of its places hold a job. */
  readonly busy: number;
  /** What each place calls itself ('' = no answer). */
  readonly machines: readonly string[];
}

const reachCache = new Map<string, { at: number; v: Reach }>();

/** Measured, not guessed: a Windows computer has a WSL distro and none runs. `wsl -l -v` lists without starting one. */
async function wslStopped(host: string, exec: Run): Promise<boolean> {
  const r = await exec('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=6', '-o', 'LogLevel=ERROR', host, 'wsl.exe -l -v'], 15_000);
  // shortcut: reads WSL's English state words; another Windows language reads as "not measured" and keeps the plain message.
  const out = r.out.replace(/\0/g, '');
  return r.code === 0 && /\bStopped\b/.test(out) && !/\bRunning\b/.test(out);
}

/** Reads each worker's /haves on that computer: one ssh call (none for the Linux box), remembered 25 s. Never asked of a turned-off computer. */
export async function reach(w: Pick<Worker, 'id' | 'kind' | 'ssh' | 'os' | 'port' | 'ports'>, exec: Run = run, now = Date.now()): Promise<Reach> {
  const hit = reachCache.get(w.id);
  if (hit !== undefined && now - hit.at < 25_000) return hit.v;
  const ports = w.ports.length > 0 ? [...w.ports] : [w.port];
  let bodies: string[];
  let why = '';
  if (w.kind === 'linux-box') {
    bodies = await Promise.all(
      ports.map(async (p) => {
        try {
          return await (await fetch(`http://127.0.0.1:${p}/haves?repo=senka`, { signal: AbortSignal.timeout(4000) })).text();
        } catch (e) {
          why = `the Linux box did not answer on port ${p} (${(e as Error).message})`;
          return '';
        }
      }),
    );
  } else {
    const curl = w.os === 'windows' ? 'curl.exe' : 'curl';
    // One line per port; a port that does not answer prints an empty line.
    const cmd = ports.map((p) => `${curl} -s -m 4 http://127.0.0.1:${p}/haves?repo=senka`).join(w.os === 'windows' ? ' & echo. & ' : '; echo; ');
    const r = await exec('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=6', '-o', 'LogLevel=ERROR', w.ssh, cmd], 15_000);
    // 255 is ssh's own failure (no route, timeout, key refused) and 124 no answer in time: the computer itself did not answer.
    // Any other code came from the command over there -- the computer answered, the worker did not.
    if (r.code === 255 || r.code === TIMED_OUT) why = `cannot reach ${w.ssh} -- the connection failed: ${r.err.trim().slice(0, 200) || `exit ${r.code}`}`;
    const lines = r.out.replace(/\0/g, '').split(/\r?\n/);
    bodies = ports.map((_, i) => lines[i] ?? '');
  }
  const answers = bodies.map((b) => {
    try {
      const j = JSON.parse(b) as { machine?: unknown; busy?: unknown };
      return { machine: text(j.machine), busy: j.busy === true };
    } catch {
      return { machine: '', busy: false };
    }
  });
  const silent = ports.filter((_, i) => answers[i]?.machine === '');
  if (why === '' && silent.length > 0) {
    why = w.kind !== 'linux-box' && w.os === 'windows' && (await wslStopped(w.ssh, exec))
      ? `${w.ssh} answers, but its Linux (WSL) is turned off -- the worker on port ${silent.join(', ')} runs inside it`
      : `the worker on port ${silent.join(', ')} did not answer -- the computer is reachable, but nothing there takes checks`;
  }
  const v: Reach = { ok: silent.length === 0, why: silent.length === 0 ? '' : why, at: new Date(now).toISOString(), busy: answers.filter((a) => a.busy).length, machines: answers.map((a) => a.machine) };
  reachCache.set(w.id, { at: now, v });
  return v;
}

/** The Linux box on this PC (WSL): installed or not, and the memory it may get. */
export async function linuxBoxView(raw: Record<string, unknown>, exec: Run = run, home = homedir()): Promise<Record<string, unknown>> {
  const budget = wslMemoryBudget();
  const l = await exec('wsl.exe', ['-l', '-q'], 8000);
  // `wsl -l` answers in UTF-16; listing does not start the box.
  const distros = l.out.replace(/\0/g, '').split(/\r?\n/).map((x) => x.trim()).filter((x) => x !== '');
  const distro = distros.find((x) => /^ubuntu/i.test(x)) ?? '';
  let config = '';
  try {
    config = readFileSync(join(home, '.wslconfig'), 'utf8');
  } catch {
    config = '';
  }
  return {
    installed: distro !== '',
    distro,
    memoryGb: wslMemory(config),
    ...budget,
    // shortcut: whether the box restarted since the save is not measured (asking would start it); said from the save on.
    pending: typeof raw['linuxBoxSavedAt'] === 'string',
    note: 'The memory limit is for all of WSL on this PC -- Docker Desktop runs in the same space.',
  };
}

/** What the list shows. */
export async function computersView(d: ComputersDeps): Promise<Record<string, unknown>> {
  const dir = d.dir ?? budgetDir();
  const exec = d.exec ?? run;
  const saved = readCheckSettings(dir);
  const defaults = checkDefaults(d.root);
  const found = await findDevices(exec);
  const known = await knownHosts(exec);
  const user = userInfo().username;
  const mainPct = pct(saved.raw['mainCpuPercent'], defaults.mainCpuPercent);
  const threads = availableParallelism();
  const linuxBox = await linuxBoxView(saved.raw, exec, d.home);
  const entry = (base: { id: string; name: string; os: string; ip: string; online: boolean | null; ssh: string; kind: Kind; ports: number[]; cpuPercent: number; maxChecks: number }, w: Worker | undefined) => ({
    ...base,
    label: w?.label ?? '',
    ssh: w?.ssh ?? base.ssh,
    cpuPercent: w?.cpuPercent ?? base.cpuPercent,
    enabled: w?.enabled === true,
    threads: w?.threads ?? 0,
    memoryGb: w?.memoryGb ?? 0,
    machine: w?.machine ?? '',
    node: w?.node ?? '',
    checkedAt: w?.checkedAt ?? '',
    maxChecks: w?.maxChecks ?? base.maxChecks,
    maxChecksLimit: Math.max(1, base.ports.length),
  });
  const others = found.peers.map((p) => entry({ id: p.id, name: p.name, os: p.os, ip: p.ip, online: p.online, ssh: defaultSsh(p, known, user), kind: 'pc', ports: [], cpuPercent: defaults.workerCpuPercent, maxChecks: 1 }, saved.workers.find((x) => x.id === p.id)));
  for (const s of serverHosts(known, found.peers, defaults.workerPort)) {
    others.push(entry({ id: s.id, name: s.ssh, os: 'linux', ip: '', online: null, ssh: s.ssh, kind: 'server', ports: s.ports, cpuPercent: defaults.serverCpuPercent, maxChecks: Math.min(s.ports.length, defaults.serverMaxChecks) }, saved.workers.find((x) => x.id === s.id)));
  }
  const box = saved.workers.find((x) => x.kind === 'linux-box');
  if (linuxBox['installed'] === true || box !== undefined) {
    others.push(entry({ id: 'linux-box', name: 'Linux box on this PC', os: 'linux', ip: '127.0.0.1', online: null, ssh: 'local', kind: 'linux-box', ports: [box?.port ?? defaults.linuxBoxPort], cpuPercent: defaults.workerCpuPercent, maxChecks: 1 }, box));
  }
  // A saved computer nothing lists any more stays visible: it may still be turned on.
  for (const w of saved.workers) {
    if (!others.some((o) => o.id === w.id)) others.push(entry({ id: w.id, name: w.name, os: w.os, ip: '', online: w.kind === 'pc' ? false : null, ssh: w.ssh, kind: w.kind, ports: [...w.ports], cpuPercent: w.cpuPercent, maxChecks: w.maxChecks }, w));
  }
  const trouble = workerTroubleNow(dir);
  // Asked only of the computers that are turned on: a turned-off one is never contacted.
  const computers = await Promise.all(
    others.map(async (o) => ({ ...o, trouble: trouble.find((t) => t.id === o.id) ?? null, reach: o.enabled ? await reach({ id: o.id, kind: o.kind, ssh: o.ssh, os: o.os, port: o.ports[0] ?? defaults.workerPort, ports: o.ports }, exec) : null })),
  );
  return {
    ok: true,
    problem: saved.problem ?? found.problem,
    self: {
      name: found.self?.name || hostname(),
      os: process.platform,
      threads,
      memoryGb: Math.round(totalmem() / 2 ** 30),
      node: process.version,
      cpuPercent: mainPct,
      budgetThreads: Math.max(1, Math.floor((threads * mainPct) / 100)),
      ...budgetNow(dir),
      week: checkStats(recentEvents(dir)),
    },
    computers,
    linuxBox,
  };
}

/** `/api/computers`: the owner's list. GET reads it; POST sets this computer's share, saves one computer, or checks one. */
export async function computersRoute(path: string, req: IncomingMessage, res: ServerResponse, actor: string, d: ComputersDeps): Promise<boolean> {
  if (path !== '/api/computers') return false;
  if (req.method !== 'GET' && req.method !== 'POST') return false;
  if (!isOwner(actor, d.people)) {
    d.json(res, 403, { ok: false, error: 'only the owner sees and changes the computers' });
    return true;
  }
  const dir = d.dir ?? budgetDir();
  const exec = d.exec ?? run;
  if (req.method === 'POST') {
    const b = await d.body(req);
    const saved = readCheckSettings(dir);
    if (saved.problem !== null) {
      d.json(res, 500, { ok: false, error: `${saved.problem} -- fix or remove it first; saving over it would lose what it holds` });
      return true;
    }
    const fail = (error: string, status = 400): boolean => {
      d.json(res, status, { ok: false, error });
      return true;
    };
    const action = text(b['action']);
    if (action === 'main') {
      const n = Number(b['cpuPercent']);
      if (!Number.isInteger(n) || n < 10 || n > 100) return fail('the share of this computer is a whole number from 10 to 100');
      writeCheckSettings(dir, { ...saved.raw, mainCpuPercent: n });
    } else if (action === 'linuxBox') {
      const gb = Number(b['memoryGb']);
      const { offeredGb: most } = wslMemoryBudget();
      if (most === 0) return fail('less than 2 GB remains for the Linux box after the Windows reserve');
      if (!Number.isInteger(gb) || gb < 2 || gb > most) return fail(`the Linux box's memory is a whole number of GB from 2 to ${most} (the rest stays for Windows)`);
      const file = join(d.home ?? homedir(), '.wslconfig');
      let config = '';
      try {
        config = readFileSync(file, 'utf8');
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') return fail(`${file} is unreadable: ${(e as Error).message}`, 500);
      }
      writeFileSync(file, setWslMemory(config, gb), 'utf8');
      writeCheckSettings(dir, { ...saved.raw, linuxBoxSavedAt: new Date().toISOString() });
    } else if (action === 'worker' || action === 'check') {
      const id = text(b['id']);
      const found = await findDevices(exec);
      const device = found.peers.find((p) => p.id === id);
      const before = saved.workers.find((w) => w.id === id);
      const defaults = checkDefaults(d.root);
      // The server (heavy.lanHost) and the Linux box on this PC: Tailscale does not list them.
      const extras: { id: string; name: string; kind: Kind; ssh: string; ports: number[] }[] = [
        ...serverHosts(await knownHosts(exec), found.peers, defaults.workerPort).map((x) => ({ id: x.id, name: x.ssh, kind: 'server' as Kind, ssh: x.ssh, ports: x.ports })),
        { id: 'linux-box', name: 'Linux box on this PC', kind: 'linux-box', ssh: 'local', ports: [defaults.linuxBoxPort] },
      ];
      const extra = extras.find((x) => x.id === id);
      if (device === undefined && before === undefined && extra === undefined) return fail('that computer is not among the ones Tailscale lists');
      const kind: Kind = before?.kind ?? extra?.kind ?? 'pc';
      const ports = before !== undefined && before.ports.length > 0 ? [...before.ports] : (extra?.ports ?? []);
      const maxChecks = b['maxChecks'] === undefined ? (before?.maxChecks ?? Math.min(Math.max(1, ports.length), defaults.serverMaxChecks)) : Number(b['maxChecks']);
      if (!Number.isInteger(maxChecks) || maxChecks < 1 || maxChecks > Math.max(1, ports.length)) return fail(`checks at once is a whole number from 1 to ${Math.max(1, ports.length)} (one per worker there)`);
      // Named by the caller, else as saved, else the way the list shows a found computer.
      const sshTarget =
        typeof b['ssh'] === 'string' && b['ssh'].trim() !== ''
          ? b['ssh'].trim()
          : (before?.ssh ?? extra?.ssh ?? (device === undefined ? '' : defaultSsh(device, await knownHosts(exec), userInfo().username)));
      if (!validSsh(sshTarget)) return fail('where ssh reaches the computer is written as user@host');
      const share = b['cpuPercent'] === undefined ? (before?.cpuPercent ?? (kind === 'server' ? defaults.serverCpuPercent : defaults.workerCpuPercent)) : Number(b['cpuPercent']);
      if (!Number.isInteger(share) || share < 10 || share > 100) return fail('the share of that computer is a whole number from 10 to 100');
      const wantOn = b['enabled'] === undefined ? before?.enabled === true : b['enabled'] === true;
      let next: Worker = {
        id,
        name: device?.name ?? before?.name ?? extra?.name ?? '',
        label: typeof b['label'] === 'string' ? b['label'].trim().slice(0, 60) : (before?.label ?? ''),
        ssh: sshTarget,
        port: before?.port ?? ports[0] ?? defaults.workerPort,
        machine: before?.machine ?? '',
        os: device?.os ?? before?.os ?? (extra === undefined ? '' : 'linux'),
        threads: before?.threads ?? 0,
        memoryGb: before?.memoryGb ?? 0,
        cpuPercent: share,
        enabled: wantOn,
        roles: before?.roles ?? (kind === 'server' ? ['session-checks'] : ['checks']),
        node: before?.node ?? '',
        checkedAt: before?.checkedAt ?? '',
        kind,
        ports,
        machines: before?.machines ?? [],
        maxChecks,
      };
      let checked: Record<string, unknown> | null = null;
      // Asked on a check, and before a computer is turned on (or reached another way): who is there is pinned first.
      if (action === 'check' || (wantOn && (before?.enabled !== true || before.ssh !== sshTarget || before.machine === ''))) {
        const p = await probeAny(next, exec, defaults.nodeMajor);
        if (!p.ok) {
          // Not turned on: a computer that did not answer gets no work.
          if (action === 'worker' && wantOn) return fail(`not turned on -- ${p.why}`, 502);
          checked = { ok: false, why: p.why };
        } else if (before !== undefined && before.enabled && before.machine !== '' && (before.machine !== p.machine || (before.machines.length > 0 && before.machines.join(',') !== p.machines.join(',')))) {
          return fail(`the computer at ${sshTarget} now calls itself "${p.machines.join(', ') || p.machine}", not "${before.machines.join(', ') || before.machine}" -- turn it off and on again only if that is the same computer`, 409);
        } else {
          next = { ...next, threads: p.threads, memoryGb: p.memoryGb, machine: p.machine, machines: p.machines, node: p.node, checkedAt: new Date().toISOString() };
          checked = { ok: true, ms: p.ms, busy: p.busy, machine: p.machine };
        }
      }
      // The entries as they are in the file, not as they parsed: one this list cannot read is the owner's to fix, never to lose.
      const kept = (Array.isArray(saved.raw['workers']) ? saved.raw['workers'] : []).filter((w) => !(w !== null && typeof w === 'object' && (w as Record<string, unknown>)['id'] === id));
      writeCheckSettings(dir, { ...saved.raw, workers: [...kept, next] });
      d.json(res, 200, { ...(await computersView(d)), checked });
      return true;
    } else {
      return fail('unknown action');
    }
  }
  d.json(res, 200, await computersView(d));
  return true;
}
