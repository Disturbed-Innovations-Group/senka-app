/**
 * Senka hub: the subscription CLIs on a server, for computers that have none.
 *
 * Plan (session e9d3a524, phase "hub na serveru"): the model and the
 * subscription stay on the hub; reading files and running commands stays on
 * the person's computer, through a connection the computer opens. This file
 * is the hub half. It runs ONE thing -- the Claude CLI, with its own tools off
 * and Senka's tools offered over MCP -- and relays each tool call to the
 * computer that asked for the run (protocol: hub-protocol.ts).
 *
 * What the hub deliberately does NOT have: sessions, a shell tool, the
 * repositories, the merge queue, the policy gate. A tool call is never run
 * here; it becomes an event the computer picks up and runs through ITS gate.
 * So a hub that is broken into hands out subscription time, not anyone's code.
 *
 * Who may use it: named people with a token each (auth.ts), the token's hash
 * in the hub's config file. A hub with nobody configured refuses every run --
 * auth.ts reads "nothing configured" as "not asking", which is right for a
 * desktop on loopback and wrong for a server. A run belongs to the person who
 * started it: anyone else asking about it is told it does not exist.
 *
 * A computer that goes away mid-run (switched off, lost Wi-Fi) stops asking
 * for events; after HUB_IDLE_MS of silence the hub kills the run, so a
 * subscription process never outlives the person using it.
 */

import { createServer, request, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { connect } from 'node:net';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, statSync, writeFileSync, mkdirSync, renameSync } from 'node:fs';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { authorise, hashToken, newToken, type Person } from './auth.ts';
import { AGY_CAPTURE_SCRIPT, cleanupAgyStep, conversationIdOf, prepareAgyHome } from './agy.ts';
import { commandCandidate } from './cli-command.ts';
import { appTurn, codexAppArgs, codexLiveArgs } from './codex-live.ts';
import { ANSWER_SCHEMA, CLAUDE_LIVE_SCRIPT, agyArgs, agyEnv, childEnv, claudeArgs, codexArgs, codexRateLimitsText, imageExt, killTree, runQuiet } from './cli-provider.ts';
import { HUB_MEDIA_MARK, HUB_POLL_MS, HUB_WHY_LOGIN, HUB_WHY_REVOKED, readSpec, type HubAnswer, type HubEvent, type HubEventBody, type HubRunSpec } from './hub-protocol.ts';
import { Cloud, DEFAULT_CLOUD, validCloudUrl } from './cloud.ts';
import { HUB_DICTATION, HUB_OFF_MESSAGE, HUB_REVOKED_MESSAGE, decideKeyCall, decideRun, type HubPolicy } from './hub-access.ts';
import { BudgetLedger, budgetPool, type BudgetPool, claudeShareEvent, codexShareText, decideBudget, shareWindows } from './hub-budget.ts';
import { parseAgyUsage, parseClaudeEvents, parseCodexRateLimits, parseKimiUsages } from './plan-usage.ts';
import { KEY_FUNDED, KNOWN_PROVIDERS } from './providers.ts';
import { TRANSCRIPTION_KEY_NAMES, TRANSCRIPTION_MODEL } from './voice.ts';
import { HubAuth, looksLikeJwt, type HubCloud } from './hub-auth.ts';
import { CLAUDE_TOKEN_ENV, claudeLogin, claudeToken, codexLogin, deadLogin, hubLogins, longLivedClaude } from './hub-logins.ts';
import { McpRelay, readOffer } from './hub-mcp.ts';
import { PHONE_LINK_PATH, PhoneRelay } from './phone-relay.ts';
import { loadSignInApps } from './sign-in-apps.ts';
import { PageModelQuota } from './page-model-quota.ts';
import { PAGE_MODEL_MAX_BODY, PAGE_MODEL_SYSTEM, pageModelRequest } from './page-model.ts';

/** A string as it stands inside a JSON string: agy's stdin and output are JSON lines (agyInput, stream-json). */
const jsonText = (s: string): string => JSON.stringify(s).slice(1, -1);
/** Where the CLIs keep their logins: the HOME they run with. */
const loginHome = (e: NodeJS.ProcessEnv): string => e['HOME'] ?? e['USERPROFILE'] ?? homedir();

export interface HubConfig {
  /** Named tokens (sha256 in the file): the owner and scripts. Checked first, no policy applies. */
  readonly people: readonly Person[];
  /**
   * Senka Cloud sign-in for team members (plan: docs/PLAN-team-access.md,
   * part 2): a Bearer Cloud access token, and the policy the team owner set in
   * Settings -> Team. `team` binds the hub to ONE team -- without it a Cloud
   * token is refused, since anyone can sign up and own a team of their own.
   * In hub.json: "cloud": {"team": "<uuid>"} (url/key default to Senka Cloud).
   */
  readonly cloud?: HubCloud;
  /**
   * Environment names passed through to the CLI although childEnv strips
   * them (keys and endpoint redirects). Empty by default: a hub signed in with
   * `claude auth login` keeps its login in HOME and needs none. Named, never a
   * pattern, so a key is passed only on purpose.
   */
  readonly passEnv?: readonly string[];
}

export interface HubOptions {
  readonly port: number;
  readonly host: string;
  /** Re-read on every request when the file changed, so adding a person needs no restart. */
  readonly configFile: string;
  /** How long a running CLI may go without its computer asking before it is killed. */
  readonly idleMs?: number;
  readonly maxRunsPerPerson?: number;
  /** Unread output past this ends the run: the computer is not reading it. */
  readonly maxBuffered?: number;
  readonly env?: NodeJS.ProcessEnv;
  readonly log?: (line: string) => void;
  /** How the hub reaches Senka Cloud (tests hand in a fake). */
  readonly cloudFetch?: typeof fetch;
  /** Policy cache, ms (default 20 s). */
  readonly policyTtlMs?: number;
  /** How often a computer joined for phones is asked for its membership again (phone-relay.ts CHECK_MS). */
  readonly phoneCheckMs?: number;
  /**
   * How often the hub reads its subscriptions' percents on its own (Codex,
   * Kimi, Gemini; Claude every second time, since its reading costs a one-word
   * turn), so a member's Subscription block is fresh without anyone's run.
   * 0 or absent = never (tests); `serve` sets HUB_USAGE_POLL_MS, default 15 min.
   */
  readonly usagePollMs?: number;
}

/** Default for `serve`: four reads an hour each -- far below any rate limit, fresh enough for a bar. */
export const HUB_USAGE_POLL_MS = 15 * 60_000;

export const HUB_IDLE_MS = 120_000;
const KEEP_EXITED_MS = 10 * 60_000;
const MAX_BODY = 24 * 1024 * 1024;

interface Run {
  readonly id: string;
  readonly who: string;
  /** The Senka Cloud user, when the run was started with a Cloud sign-in (policy applies). */
  readonly cloudUser: string | undefined;
  /** That person's latest token, in memory only: what a policy re-check is asked with. */
  token: string | undefined;
  /** Their policy as last read: whether they may see the subscription's own reading, and their budget. */
  policy: HubPolicy | undefined;
  readonly spec: HubRunSpec;
  readonly liveToken: string;
  readonly scratch: string;
  readonly callsFile: string;
  /** Codex Chat accepts just the task. Only the hub writes app-server protocol messages. */
  startTurn?: (task: string) => void;
  startedChat?: boolean;
  child: ChildProcessWithoutNullStreams | undefined;
  events: HubEvent[];
  seq: number;
  buffered: number;
  partial: string;
  exited: boolean;
  exitedAt: number;
  lastSeen: number;
  why: string | undefined;
  /** With why = HUB_WHY_REVOKED: what the policy refused. */
  detail: string | undefined;
  nextCall: number;
  readonly held: Map<number, (a: HubAnswer) => void>;
  readonly waiters: Set<() => void>;
}

/** The config file, or no one: a missing or unreadable file is a hub nobody may use (said once per change). */
function loadConfig(file: string, log: (l: string) => void): HubConfig {
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Partial<HubConfig>;
    const people = Array.isArray(raw.people)
      ? raw.people.filter((p): p is Person => p !== null && typeof p === 'object' && typeof p.name === 'string' && p.name !== '' && typeof p.hash === 'string' && /^[0-9a-f]{64}$/.test(p.hash))
      : [];
    const passEnv = Array.isArray(raw.passEnv) ? raw.passEnv.filter((n): n is string => typeof n === 'string' && /^[A-Z0-9_]+$/.test(n)) : [];
    const listed = Array.isArray(raw.people) ? raw.people.length : 0;
    if (listed !== people.length) log(`hub: ${listed - people.length} entr(y/ies) in ${file} ignored (a name and a 64-hex sha256 hash are required)`);
    const cloud = readCloud((raw as { cloud?: unknown }).cloud, file, log);
    return { people, passEnv, ...(cloud !== null ? { cloud } : {}) };
  } catch (e) {
    log(`hub: config ${file} unreadable (${(e as Error).message}) -- no one may use this hub until it is fixed`);
    return { people: [] };
  }
}

const TEAM_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** hub.json "cloud": absent = no Cloud sign-in; present but wrong = none either, said once. */
function readCloud(raw: unknown, file: string, log: (l: string) => void): HubCloud | null {
  if (raw === undefined || raw === null) return null;
  const o = typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const team = typeof o['team'] === 'string' ? o['team'] : '';
  const url = validCloudUrl(typeof o['url'] === 'string' ? o['url'] : (DEFAULT_CLOUD?.url ?? ''));
  const key = typeof o['key'] === 'string' && o['key'].trim() !== '' ? o['key'].trim() : (DEFAULT_CLOUD?.key ?? '');
  if (!TEAM_ID.test(team) || url === null || key === '') {
    log(`hub: "cloud" in ${file} ignored (it needs "team": the team's id; "url" https, "key" the publishable key) -- Senka Cloud sign-ins are refused`);
    return null;
  }
  return { url, key, team };
}

function sameToken(a: string, b: string): boolean {
  const x = Buffer.from(a, 'utf8');
  const y = Buffer.from(b, 'utf8');
  return x.length === y.length && timingSafeEqual(x, y);
}

/** A forwarded model call may think for a long time, but not forever. */
const PROXY_MS = 15 * 60_000;

/**
 * Where a forwarded call goes, from the hub's own list -- never an address the
 * computer sent -- with the hub's key; or why there is no such target.
 */
export function proxyTarget(
  provider: string,
  rest: string,
  method: string,
  env: NodeJS.ProcessEnv,
): { url: (key: string) => string; headers: (key: string) => Record<string, string>; key: string | null; keyNames: readonly string[]; model: string | undefined } | string {
  const keyOf = (names: readonly string[]): string | null => names.map((n) => env[n]).find((v) => v !== undefined && v !== '') ?? null;
  if (provider === HUB_DICTATION) {
    if (rest !== '' || method !== 'POST') return 'dictation is one POST to /hub/proxy/dictation';
    const keyNames = TRANSCRIPTION_KEY_NAMES;
    return {
      url: (key) => `https://generativelanguage.googleapis.com/v1beta/models/${TRANSCRIPTION_MODEL}:generateContent?key=${encodeURIComponent(key)}`,
      headers: () => ({}),
      key: keyOf(keyNames),
      keyNames,
      model: TRANSCRIPTION_MODEL,
    };
  }
  const cfg = KNOWN_PROVIDERS.find((p) => p.id === provider && KEY_FUNDED.has(p.id));
  if (cfg === undefined) return `the hub forwards no calls to ${provider}`;
  const allowed = (method === 'POST' && rest === '/chat/completions') || (method === 'GET' && rest === '/models');
  if (!allowed) return `the hub forwards only POST /chat/completions and GET /models to ${provider}`;
  return { url: () => `${cfg.baseUrl}${rest}`, headers: (key) => ({ authorization: `Bearer ${key}` }), key: keyOf(cfg.keyEnv), keyNames: cfg.keyEnv, model: undefined };
}

function json(res: ServerResponse, status: number, body: unknown): void {
  if (res.writableEnded) return;
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'content-length': Buffer.byteLength(text) });
  res.end(text);
}

function readBody(req: IncomingMessage, maxBytes = MAX_BODY): Promise<unknown> {
  return new Promise((ok, bad) => {
    let size = 0;
    const parts: Buffer[] = [];
    req.on('data', (d: Buffer) => {
      size += d.length;
      if (size > maxBytes) {
        bad(new Error('body too large'));
        req.destroy();
        return;
      }
      parts.push(d);
    });
    req.on('end', () => {
      const text = Buffer.concat(parts).toString('utf8');
      if (text.trim() === '') return ok({});
      try {
        ok(JSON.parse(text));
      } catch {
        bad(new Error('not JSON'));
      }
    });
    req.on('error', bad);
  });
}

/**
 * A stdout line worth sending. The partial-message stream (one event per
 * token) is dropped except the two LiveRun reads -- message_start (a message
 * began) and message_delta (its exact usage) -- exactly what cli-live.ts take()
 * keeps; everything else would cross the network to be thrown away. A Chat run
 * (`stream`) also gets what claudeDelta reads: block starts and answer pieces.
 */
export function keepLine(line: string, stream = false): boolean {
  if (!line.includes('"type":"stream_event"')) return true;
  if (line.includes('"message_start"') || line.includes('"message_delta"')) return true;
  return stream && (line.includes('"content_block_start"') || line.includes('"text_delta"') || line.includes('"input_json_delta"'));
}

export interface Hub {
  readonly port: number;
  readonly server: Server;
  /** Starts in flight and runs still owing the computer an answer. */
  pending(): number;
  /** Runs with a live process. */
  running(): number;
  close(): Promise<void>;
}

export async function startHub(o: HubOptions): Promise<Hub> {
  const log = o.log ?? ((l: string) => console.log(l));
  const env = o.env ?? process.env;
  const idleMs = o.idleMs ?? HUB_IDLE_MS;
  const maxRuns = o.maxRunsPerPerson ?? 8;
  const maxBuffered = o.maxBuffered ?? 64 * 1024 * 1024;
  const runs = new Map<string, Run>();
  const slot = env['HUB_SLOT'];
  const delivered = new Set<string>();
  let starting = 0;
  const pending = () => starting + [...runs.values()].filter((r) => !r.exited || !delivered.has(r.id)).length;
  /** The team owner's shared MCP servers (hub-mcp.ts): relayed, never run here. */
  const relay = new McpRelay();
  /** The port really listened on (0 asks for any); set once listening, read by each run's live URL. */
  let port = o.port;

  let cfg: HubConfig = { people: [] };
  let cfgStamp = '';
  const config = (): HubConfig => {
    let stamp = 'missing';
    try {
      const s = statSync(o.configFile);
      stamp = `${s.mtimeMs}:${s.size}`;
    } catch {
      // Missing: loadConfig says so.
    }
    if (stamp !== cfgStamp) {
      cfgStamp = stamp;
      cfg = loadConfig(o.configFile, log);
      // A new HubAuth only when the cloud settings changed: its caches belong
      // to one team on one project.
      const c = cfg.cloud;
      const sig = c === undefined ? '' : `${c.url}|${c.key}|${c.team}`;
      if (sig !== authSig) {
        authSig = sig;
        cloudAuth = c === undefined ? null : new HubAuth({ cloud: c, log, ...(o.cloudFetch !== undefined ? { fetch: o.cloudFetch } : {}), ...(o.policyTtlMs !== undefined ? { policyTtlMs: o.policyTtlMs } : {}) });
      }
      log(`hub: ${cfg.people.length} person(s) may use this hub${c !== undefined ? `, and members of team ${c.team} by their Senka Cloud sign-in and policy` : ''}`);
    }
    return cfg;
  };
  let authSig = '';
  let cloudAuth: HubAuth | null = null;

  /**
   * The phones' address (phone-relay.ts). Off until HUB_PHONE_ORIGIN names it: then no page, no
   * route and no upgrade listener exist, and a computer that asks to join is answered 404. The app
   * people sign in with is read from sign-in.json beside the hub's config (config/sign-in.json's shape).
   */
  let phones: PhoneRelay | null = null;
  const startPhones = async (): Promise<void> => {
    const origin = env['HUB_PHONE_ORIGIN'] ?? '';
    if (origin === '') return;
    const cloud = config().cloud;
    const { apps, problem } = loadSignInApps(join(dirname(o.configFile), 'sign-in.json'));
    const app = apps[0];
    // http only for this machine's own name, as validCloudUrl has it: a test, never a phone.
    if (!/^(?:https:\/\/[^\s/]+|http:\/\/(?:127\.0\.0\.1|localhost):\d+)$/.test(origin) || cloud === undefined || app === undefined) {
      log(`hub: phones are OFF: ${cloud === undefined ? 'this hub has no Senka Cloud team' : app === undefined ? (problem ?? 'there is no sign-in.json beside its config') : 'HUB_PHONE_ORIGIN must be https://<name>'}`);
      return;
    }
    const keyFile = join(dirname(o.configFile), 'phone-key');
    let key = '';
    try {
      key = readFileSync(keyFile, 'utf8').trim();
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
    if (key.length < 32) {
      key = newToken();
      writeFileSync(keyFile, `${key}\n`, { encoding: 'utf8', mode: 0o600 });
    }
    // Only asks who a person is; it signs nobody in here and has nothing to keep.
    const client = new Cloud({
      stateRoot: join(tmpdir(), 'senka-hub-keeps-nothing'),
      secrets: { load: async () => {}, get: () => null, set: async () => {}, delete: async () => false, reason: () => null },
      env: { SENKA_CLOUD_URL: cloud.url, SENKA_CLOUD_KEY: cloud.key },
      apps,
      ...(o.cloudFetch !== undefined ? { fetch: o.cloudFetch } : {}),
    });
    await client.load();
    const off = { ok: false, status: 503, error: 'this hub no longer accepts Senka Cloud sign-ins' } as const;
    phones = new PhoneRelay({
      origin,
      key,
      auth: {
        identify: async (t) => cloudAuth?.identify(t) ?? off,
        policy: async (u, t) => cloudAuth?.policy(u, t) ?? { ...off, definitive: false },
      },
      signIn: { send: (email) => client.sendAppCode(app, email), verify: (email, code) => client.identifyWithApp(app, email, code) },
      app: app.label,
      log,
      ...(o.phoneCheckMs !== undefined ? { checkMs: o.phoneCheckMs } : {}),
    });
    log(`hub: phones open ${origin}`);
  };

  /**
   * Re-judge a live Cloud run against its owner's policy now. Ends it only on
   * a DEFINITIVE no (the policy forbids it, or they left the team): a cloud
   * that does not answer refuses new runs but never kills live work.
   */
  const recheck = async (run: Run): Promise<void> => {
    if (run.exited || run.cloudUser === undefined || run.token === undefined) return;
    const auth = cloudAuth;
    if (auth === null) {
      end(run, HUB_WHY_REVOKED, `${HUB_REVOKED_MESSAGE} (this hub no longer accepts Senka Cloud sign-ins)`);
      return;
    }
    const p = await auth.policy(run.cloudUser, run.token);
    if (!p.ok) {
      if (p.definitive) end(run, HUB_WHY_REVOKED, `${HUB_REVOKED_MESSAGE}: ${p.error}`);
      return;
    }
    run.policy = p.policy;
    // The budget is NOT judged here: a run that started under it finishes (owner, 2026-10-28).
    const d = decideRun(p.policy, run.spec.cli ?? 'claude', run.spec.model);
    if (!d.ok) end(run, HUB_WHY_REVOKED, `${HUB_REVOKED_MESSAGE}: ${d.error}`);
  };

  /** Who used how much of each subscription (hub-budget.ts), kept beside the config. */
  const ledger = new BudgetLedger(join(dirname(o.configFile), 'hub-budget.json'), log, slot !== undefined);
  const pageModelQuota = new PageModelQuota(join(dirname(o.configFile), 'page-model-quota.json'));
  const ledgerKey = (run: { cloudUser: string | undefined; who: string }): string => run.cloudUser ?? run.who;

  /**
   * A stdout line as the computer gets it. The subscription's own reading
   * (rate_limit_event) feeds the ledger here; it is the hub owner's to see. A
   * team member gets their own share in its place, or nothing.
   */
  const outLine = (run: Run, line: string): string[] => {
    if (!keepLine(line, run.spec.stream)) return [];
    if (!line.includes('"rate_limit_event"')) return [line];
    const w = parseClaudeEvents(line);
    if (w !== null) ledger.observe('claude', ledgerKey(run), w);
    if (run.cloudUser === undefined || run.policy?.role === 'owner') return [line];
    if (run.policy === undefined) return [];
    const share = shareWindows(run.policy, ledger, 'claude');
    return Object.keys(share).length > 0 ? [claudeShareEvent(share)] : [];
  };

  // Each reader feeds the ledger and resolves true when it read. A failure is logged and the last figure stays:
  // its readAt -- the age a member's card shows -- does not move. `key` null: the hub's own poll, nobody charged.
  const fail = (what: string, when: string) => (e: unknown): false => {
    log(`hub: ${what} not read ${when}: ${e instanceof Error ? e.message : String(e)}`);
    return false;
  };

  /** Codex says its limits only when asked (~1 s): asked after each Codex run, charged to that run's person. */
  const noteCodex = (key: string | null): Promise<boolean> =>
    codexRateLimitsText({ command: () => commandCandidate('codex', env) }, 20_000, env)
      .then((t) => {
        const w = t === null ? null : parseCodexRateLimits(t);
        if (w === null) throw new Error(t === null ? 'no codex on this hub' : 'unrecognised rateLimits answer');
        ledger.observe('codex', key, w);
        return true;
      })
      .catch(fail('Codex limits', key === null ? 'by the poll' : 'after a run'));

  /** Kimi For Coding is a subscription with the same two windows: read after each forwarded call. */
  const noteKimi = (key: string | null, apiKey: string): Promise<boolean> => {
    const base = KNOWN_PROVIDERS.find((p) => p.id === 'kimi')?.baseUrl;
    if (base === undefined) return Promise.resolve(false);
    return fetch(`${base}/usages`, { headers: { authorization: `Bearer ${apiKey}` }, signal: AbortSignal.timeout(8_000) })
      .then(async (r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const w = parseKimiUsages(await r.json());
        if (w === null) throw new Error('unrecognised usages shape');
        ledger.observe('kimi', key, w);
        return true;
      })
      .catch(fail('Kimi usage', key === null ? 'by the poll' : 'after a call'));
  };

  /** Why the last Gemini read failed, sent with /hub/gemini-limits so a member's card says it; null after a good read. */
  let geminiWhy: string | null = null;
  /** agy says its Gemini windows only when asked (`/usage`, no model turn): asked after each agy run, in the hub's agy profile. */
  const noteGemini = (key: string | null, home: string): Promise<boolean> => {
    const bin = commandCandidate('agy', env);
    if (bin === null) {
      geminiWhy = "agy is not installed on the team's server";
      return Promise.resolve(false);
    }
    return runQuiet(bin.cmd, [...bin.pre, '-p', '/usage'], agyEnv('gemini-3.8-flash-high', home, env), 30_000)
      .then((r) => {
        const w = r.timedOut || r.error !== undefined || r.code !== 0 ? null : parseAgyUsage(r.stdout);
        if (w === null) {
          geminiWhy = agyUsageWhy(r);
          throw new Error(r.timedOut ? 'timed out' : r.error ?? (r.code !== 0 ? `exited ${String(r.code)}` : `unrecognised /usage output: ${JSON.stringify(r.stdout.slice(0, 160))}`));
        }
        ledger.observe('gemini', key, w);
        geminiWhy = null;
        return true;
      })
      .catch(fail('Gemini usage', key === null ? 'by the poll' : 'after a run'));
  };

  /**
   * Claude says its windows only inside a run (rate_limit_event), and its Fable
   * weekly only on a Fable run (plan-usage.ts LABELS): the poll's reading is one
   * one-word Fable turn with the hub's sign-in, no tools, nothing kept.
   */
  const readClaude = (): Promise<boolean> => {
    const bin = commandCandidate('claude', env);
    if (bin === null) return Promise.resolve(false);
    const model = KNOWN_PROVIDERS.find((p) => p.id === 'claude')?.tiers?.frontier ?? 'claude-fable-5-2';
    const runEnv: NodeJS.ProcessEnv = { ...childEnv(model, env) };
    const signIn = claudeToken(env, loginHome(env));
    if (signIn !== null) runEnv[CLAUDE_TOKEN_ENV] = signIn.token;
    return runQuiet(bin.cmd, [...bin.pre, '-p', 'Reply with the single word: ok', '--model', model, '--output-format', 'stream-json', '--verbose', '--tools', '', '--no-session-persistence'], runEnv, 120_000)
      .then((r) => {
        const w = parseClaudeEvents(r.stdout);
        // Only the exit is said, never the CLI's text: it could carry the sign-in.
        if (w === null) throw new Error(r.timedOut ? 'no answer within 120 s' : `no rate_limit_event (exit ${String(r.code)})`);
        ledger.observe('claude', null, w);
        return true;
      })
      .catch(fail('Claude limits', 'by the poll'));
  };

  /** One round of the hub's own reading: every subscription on its own, so one that fails never holds up the others. */
  let pollRound = 0;
  let polling = false;
  const pollUsage = async (): Promise<void> => {
    // A round slower than the interval (a CLI's first start) is not doubled by the next.
    if (polling) return;
    polling = true;
    try {
      await pollRoundNow(pollRound++ % 2 === 0);
    } finally {
      polling = false;
    }
  };
  const pollRoundNow = async (withClaude: boolean): Promise<void> => {
    const kimi = proxyTarget('kimi', '/chat/completions', 'POST', env);
    const kimiKey = typeof kimi === 'string' ? null : kimi.key;
    const jobs: [BudgetPool, Promise<boolean>][] = [['codex', noteCodex(null)], ['gemini', noteGemini(null, env['SENKA_AGY_HOME'] || join(loginHome(env), 'agy-home'))]];
    if (kimiKey !== null) jobs.push(['kimi', noteKimi(null, kimiKey)]);
    if (withClaude) jobs.push(['claude', readClaude()]);
    // Each said as it lands: a slow one (Codex's first start) does not hold up the others' line.
    await Promise.all(
      jobs.map(async ([pool, job]) => {
        const ok = await job;
        const w = ledger.snapshot()[pool]?.total ?? {};
        const at = ledger.readAt(pool);
        const figures = Object.entries(w).map(([k, r]) => `${k}=${r.usedPercent}%`).join(' ');
        log(`hub: usage poll ${pool} ${ok ? 'read' : 'NOT read, last figure kept'}: ${figures || 'no figure'} (read at ${at === null ? 'never' : new Date(at).toISOString()})`);
      }),
    );
  };

  const push = (run: Run, e: HubEventBody): void => {
    run.seq++;
    const ev = { ...e, seq: run.seq } as HubEvent;
    run.events.push(ev);
    if (ev.type === 'stdout' || ev.type === 'stderr') run.buffered += ev.data.length;
    for (const w of run.waiters) w();
    run.waiters.clear();
    if (run.buffered > maxBuffered && !run.exited) end(run, `more than ${Math.round(maxBuffered / 1048576)} MB of output went unread`);
  };

  const end = (run: Run, why: string, detail?: string): void => {
    if (run.exited) return;
    if (run.why === undefined) {
      run.why = why;
      run.detail = detail;
    }
    log(`hub: ending run ${run.id} of ${run.who}: ${detail ?? why}`);
    const pid = run.child?.pid;
    // On POSIX, a helper can keep the CLI's output pipes open after the CLI dies.
    if (pid !== undefined) void killTree(process.platform === 'win32' ? pid : -pid);
  };

  const startRun = async (who: string, spec: HubRunSpec, cfgNow: HubConfig, cloudUser?: { userId: string; token: string; policy?: HubPolicy }): Promise<Run | string> => {
    const cli = spec.cli ?? 'claude';
    const cliName = cli === 'codex' ? 'Codex' : cli === 'agy' ? 'Gemini (agy)' : 'Claude';
    const bin = commandCandidate(cli, env);
    if (bin === null) return `the ${cliName} CLI is not installed on this hub`;
    const scratch = await mkdtemp(join(tmpdir(), 'senka-hub-'));
    const uuid = randomUUID();
    const id = slot === '0' || slot === '1' ? slot + uuid.slice(1) : uuid;
    const run: Run = {
      id,
      who,
      cloudUser: cloudUser?.userId,
      token: cloudUser?.token,
      policy: cloudUser?.policy,
      spec,
      liveToken: randomBytes(24).toString('hex'),
      scratch,
      callsFile: join(scratch, 'calls.jsonl'),
      child: undefined,
      events: [],
      seq: 0,
      buffered: 0,
      partial: '',
      exited: false,
      exitedAt: 0,
      lastSeen: Date.now(),
      why: undefined,
      detail: undefined,
      nextCall: 0,
      held: new Map(),
      waiters: new Set(),
    };
    const systemFile = join(scratch, 'system.md');
    const mcpArgs: string[] = [];
    const codexImages: string[] = [];
    let codexServer: { command: string; args: string[]; env: Record<string, string> } | undefined;
    const schemaFile = join(scratch, 'answer.schema.json');
    // agy: the hub's own profile (its Google sign-in and Senka's gate, agy.ts), kept in the mounted HOME.
    const agyHomeDir = env['SENKA_AGY_HOME'] || join(loginHome(env), 'agy-home');
    const gateLog = join(scratch, 'gate.jsonl');
    const agyMedia: string[] = [];
    try {
      if (cli === 'agy') {
        // No gate, no run: agy without its hook would run its own tools.
        prepareAgyHome(agyHomeDir);
        await writeFile(join(scratch, 'tools.json'), JSON.stringify(spec.tools ?? []), 'utf8');
        await writeFile(run.callsFile, '', 'utf8');
        await writeFile(gateLog, '', 'utf8');
        // The names the computer gave them under HUB_MEDIA_MARK (cli-provider hubAgyStep).
        for (const [i, img] of (spec.images ?? []).entries()) {
          const file = join(scratch, `media-${i + 1}.${imageExt(img.mime)}`);
          await writeFile(file, Buffer.from(img.base64, 'base64'));
          agyMedia.push(file);
        }
      } else if (cli === 'codex') {
        // Codex has no system-prompt flag: the computer sends the whole prompt on
        // stdin, as it does to a local codex. The hub writes the schema (plain) and
        // the pictures itself, under names of its own.
        if (spec.mode === 'plain') await writeFile(schemaFile, JSON.stringify(ANSWER_SCHEMA));
        for (const [i, img] of (spec.images ?? []).entries()) {
          const file = join(scratch, `image-${i + 1}.${imageExt(img.mime)}`);
          await writeFile(file, Buffer.from(img.base64, 'base64'));
          codexImages.push(file);
        }
      } else await writeFile(systemFile, spec.system, 'utf8');
      if (spec.mode !== 'plain' && cli !== 'agy') {
        const toolsFile = join(scratch, 'tools.json');
        const mcpFile = join(scratch, 'mcp.json');
        await writeFile(toolsFile, JSON.stringify(spec.tools ?? []), 'utf8');
        await writeFile(run.callsFile, '', 'utf8');
        const base = { SENKA_AGY_TOOLS: toolsFile, SENKA_AGY_CALLS: run.callsFile, SENKA_AGY_READY: join(scratch, 'mcp.ready') };
        const server =
          spec.mode === 'live'
            ? { command: process.execPath, args: [CLAUDE_LIVE_SCRIPT], env: { ...base, SENKA_LIVE_URL: `http://127.0.0.1:${port}/hub/live/${id}`, SENKA_LIVE_TOKEN: run.liveToken } }
            : { command: process.execPath, args: [AGY_CAPTURE_SCRIPT], env: base };
        if (cli === 'codex') codexServer = server;
        else {
          await writeFile(mcpFile, JSON.stringify({ mcpServers: { senka: server } }), 'utf8');
          mcpArgs.push('--mcp-config', mcpFile, '--allowedTools', 'mcp__senka');
        }
      }
    } catch (e) {
      await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
      return `could not prepare the run: ${(e as Error).message}`;
    }
    const imageArgs = codexImages.map((file) => `--image=${file}`);
    const chatServer = spec.stream === true ? codexServer : undefined;
    const args =
      chatServer !== undefined
        ? codexAppArgs(spec.effort, chatServer, spec.toolTimeoutMs ?? 12 * 60_000)
      : cli === 'agy'
        ? agyArgs(spec.model, spec.effort)
        : cli === 'codex'
        ? codexServer !== undefined
          ? codexLiveArgs(spec.model, spec.effort, codexServer, spec.toolTimeoutMs ?? 12 * 60_000, imageArgs)
          : codexArgs(spec.model, spec.effort, schemaFile, imageArgs)
        : [...claudeArgs(spec.model, spec.effort, systemFile, mcpArgs), ...(spec.mode === 'live' || spec.stream === true ? ['--include-partial-messages'] : [])];
    const childEnvNow: NodeJS.ProcessEnv = cli === 'agy' ? agyEnv(spec.model, agyHomeDir, env) : { ...childEnv(spec.model, env) };
    if (cli === 'agy') {
      childEnvNow['SENKA_AGY_TOOLS'] = join(scratch, 'tools.json');
      childEnvNow['SENKA_AGY_CALLS'] = run.callsFile;
      childEnvNow['SENKA_AGY_GATE_LOG'] = gateLog;
      childEnvNow['SENKA_AGY_READY'] = join(scratch, 'mcp.ready');
      // Always set, empty when there is nothing: the gate allows no read then.
      childEnvNow['SENKA_AGY_MEDIA'] = JSON.stringify(agyMedia);
    }
    for (const n of cfgNow.passEnv ?? []) if (env[n] !== undefined) childEnvNow[n] = env[n];
    // childEnv drops every *_TOKEN so nothing can bill a key. This one is the
    // subscription's own sign-in (hub-logins.ts): given back by name, to Claude only.
    const signIn = cli === 'claude' ? claudeToken(env, loginHome(env)) : null;
    if (signIn !== null) childEnvNow[CLAUDE_TOKEN_ENV] = signIn.token;
    // Whatever passEnv names, Claude's sign-in is never Codex's to hold.
    else delete childEnvNow[CLAUDE_TOKEN_ENV];
    // The CLI has no reason to print it; should it ever, it does not travel to a computer.
    // agy names its files by the hub's folder; the computer knows them by the mark it sent.
    // Its output is JSON, so the folder appears escaped there (a Windows hub's backslashes).
    const hide = (t: string): string => {
      const o = signIn === null ? t : t.split(signIn.token).join('[sign-in]');
      return cli === 'agy' ? o.split(jsonText(scratch)).join(HUB_MEDIA_MARK).split(scratch).join(HUB_MEDIA_MARK) : o;
    };
    let agyConversation: string | undefined;
    if (spec.mode === 'live') childEnvNow['MCP_TOOL_TIMEOUT'] = String(spec.toolTimeoutMs ?? 12 * 60_000);
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(bin.cmd, [...bin.pre, ...args], {
        cwd: scratch,
        env: childEnvNow,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        detached: process.platform !== 'win32',
      });
    } catch (e) {
      await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
      return `the ${cliName} CLI could not start: ${(e as Error).message}`;
    }
    run.child = child;
    if (chatServer !== undefined) {
      run.startTurn = (task) => appTurn(child, { model: spec.model, cwd: scratch, task, images: codexImages });
    }
    child.stdin.on('error', () => undefined);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d: string) => {
      const text = run.partial + d;
      const cut = text.lastIndexOf('\n');
      if (cut < 0) {
        run.partial = text;
        return;
      }
      run.partial = text.slice(cut + 1);
      const kept = text.slice(0, cut).split('\n').flatMap((l) => outLine(run, l));
      if (cli === 'agy') agyConversation ??= conversationIdOf(kept.join('\n'));
      if (kept.length > 0) push(run, { type: 'stdout', data: hide(`${kept.join('\n')}\n`) });
    });
    let stderrTail = '';
    child.stderr.on('data', (d: string) => {
      if (signIn === null) {
        push(run, { type: 'stderr', data: hide(d) });
        return;
      }
      // Keep only a possible token prefix between writes, so a split token never becomes an event.
      let safe = hide(stderrTail + d);
      let tailLength = Math.min(safe.length, signIn.token.length - 1);
      while (tailLength > 0 && !signIn.token.startsWith(safe.slice(-tailLength))) tailLength--;
      stderrTail = tailLength === 0 ? '' : safe.slice(-tailLength);
      if (tailLength > 0) safe = safe.slice(0, -tailLength);
      if (safe !== '') push(run, { type: 'stderr', data: safe });
    });
    let finished = false;
    const finish = async (code: number | null, spawnError?: string): Promise<void> => {
      if (finished) return;
      finished = true;
      if (run.partial !== '') {
        const last = outLine(run, run.partial);
        if (last.length > 0) push(run, { type: 'stdout', data: hide(last.join('\n')) });
        run.partial = '';
      }
      if (stderrTail !== '' && spawnError === undefined) push(run, { type: 'stderr', data: stderrTail });
      if (spawnError !== undefined) push(run, { type: 'stderr', data: hide(`\n[spawn: ${spawnError}]`) });
      for (const [, answer] of run.held) answer({ text: 'the CLI process ended', isError: true });
      run.held.clear();
      let recorded: string | undefined;
      if (spec.mode !== 'plain') {
        // Live mode too: the computer's LiveRun reads the calls the MCP server
        // recorded, as it reads a local calls file (cli-live.ts next()).
        // Unreadable is NOT "no calls": the exit then carries no `recorded`
        // and a why, and the computer refuses the answer instead of reading
        // an empty list as a model that asked for nothing.
        recorded = await readFile(run.callsFile, 'utf8').catch((e: unknown) => {
          run.why ??= `the recorded tool calls could not be read: ${String(e)}`;
          return undefined;
        });
      }
      let gate: string | undefined;
      if (cli === 'agy') {
        // Unreadable is not "no decisions": parseAgy then refuses the answer on the computer.
        gate = await readFile(gateLog, 'utf8').then(hide, (e: unknown) => {
          run.why ??= `the gate log could not be read: ${String(e)}`;
          return undefined;
        });
        // Senka's tool server must have RUN whenever tools were offered (as cli-provider stepAgy checks): no calls sent back then.
        if (spec.mode !== 'plain' && !(await access(join(scratch, 'mcp.ready')).then(() => true, () => false))) {
          recorded = undefined;
          run.why ??= "Senka's tool server (MCP) did not start in agy on the hub -- the model had no tools";
        }
        if (recorded !== undefined) recorded = hide(recorded);
        // agy's own copy of this conversation is never read again (agy.ts cleanupAgyStep).
        const leftover = await cleanupAgyStep(agyHomeDir, agyConversation).catch((e: unknown) => [String(e)]);
        if (leftover.length > 0) log(`hub: agy history of run ${run.id} not removed: ${leftover.join('; ')}`);
      }
      run.exited = true;
      run.exitedAt = Date.now();
      if (cli === 'codex' && spawnError === undefined) void noteCodex(ledgerKey(run));
      if (cli === 'agy' && spawnError === undefined) void noteGemini(ledgerKey(run), agyHomeDir);
      push(run, { type: 'exit', code, ...(recorded !== undefined ? { recorded } : {}), ...(gate !== undefined ? { gate } : {}), ...(run.why !== undefined ? { why: run.why } : {}), ...(run.detail !== undefined ? { detail: run.detail } : {}) });
      await rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch((e: unknown) => log(`hub: could not remove ${scratch}: ${String(e)}`));
    };
    child.on('close', (c) => void finish(c));
    child.on('error', (e) => void finish(null, e.message));
    runs.set(id, run);
    log(`hub: run ${id} (${cli}, ${spec.mode}, ${spec.model}) started for ${who}`);
    if (cli !== 'agy') noteLogin(cli, childEnvNow);
    return run;
  };

  /**
   * Asked once at every start, only when the long-lived Claude sign-in is set:
   * one real one-word turn with it. A key that is wrong, ended or unread would
   * otherwise be found by the first person's turn. The verdict is on
   * /hub/logins; the token is never logged -- only what the CLI answered.
   */
  /** This hub process, by a name made at its start: public, random, and the same over the server's loopback as over the hub's address (hub-signin.ts sameHub). */
  const instance = randomUUID();
  let startProbe: { at: string; ok: boolean; why?: string } | null = null;
  /** Which sign-in the check above was made for (hub-logins.ts `mark`): one stored while the hub runs is checked when it is first asked about. */
  let probedMark: string | null = null;
  const probeLongLived = async (): Promise<void> => {
    const signIn = claudeToken(env, loginHome(env));
    if (signIn === null) return;
    probedMark = signIn.mark;
    startProbe = null;
    const bin = commandCandidate('claude', env);
    const model = KNOWN_PROVIDERS.find((p) => p.id === 'claude')?.tiers?.standard ?? 'claude-sonnet-5-6';
    let verdict: { at: string; ok: boolean; why?: string };
    if (bin === null) {
      verdict = { at: new Date().toISOString(), ok: false, why: 'the claude CLI is not installed on the hub' };
    } else {
      const r = await runQuiet(
        bin.cmd,
        [...bin.pre, '-p', 'Reply with the single word: ok', '--model', model, '--output-format', 'json', '--tools', '', '--no-session-persistence'],
        { ...childEnv(model, env), [CLAUDE_TOKEN_ENV]: signIn.token },
        120_000,
      );
      // What the CLI said is shown to the team; a key it might echo is cut out FIRST -- clipped before that, a tail of it could survive.
      const hide = (t: string): string => t.split(signIn.token).join('[token]').replace(/sk-ant-[\w-]+/g, '[token]');
      const out = hide(r.stdout);
      const ok = r.code === 0 && /"is_error"\s*:\s*false/.test(out);
      const said = r.timedOut ? 'no answer within 120 s' : (/"result"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(out)?.[1] ?? (hide(r.stderr).trim().slice(-200) || r.error || `exit ${String(r.code)}`));
      verdict = { at: new Date().toISOString(), ok, ...(ok ? {} : { why: said.slice(0, 300) }) };
    }
    // Another sign-in was stored while this one was being asked: its own check speaks for it, not this one.
    if (probedMark !== signIn.mark) return;
    startProbe = verdict;
    log(`hub: long-lived Claude sign-in ${verdict.ok ? 'answered a real turn at start' : `FAILED its start check: ${verdict.why ?? ''}`} (ends ${signIn.expiresAt ?? 'on a day nobody wrote down'})`);
  };

  /**
   * One line when the CLI's login was renewed since the last run, or a run
   * starts past its expiry. Real traffic measures how long a login survives
   * idle; no run is spent to find out.
   */
  const lastLogin = new Map<string, string>();
  const noteLogin = (cli: string, e: NodeJS.ProcessEnv): void => {
    const h = (cli === 'codex' ? codexLogin : claudeLogin)(loginHome(e));
    const before = lastLogin.get(cli);
    if (h.lastWritten !== null) lastLogin.set(cli, h.lastWritten);
    if (h.unknown !== undefined) {
      if (before !== undefined) log(`hub: ${cli} login could not be read: ${h.unknown}`);
      return;
    }
    // Once per file state: a stale login that is not rewritten is said at its first run, not every run.
    if (h.stale) {
      if (h.lastWritten !== before) log(`hub: ${cli} login is past its expiry (${h.validUntil ?? 'unknown'}); this run has to renew it`);
    } else if (before !== undefined && h.lastWritten !== null && h.lastWritten !== before) {
      const hours = ((Date.parse(h.lastWritten) - Date.parse(before)) / 3_600_000).toFixed(1);
      log(`hub: ${cli} login renewed, valid until ${h.validUntil ?? 'unknown'} (${hours} h after the previous renewal)`);
    }
  };

  /** The caller's own run, or nothing: another person's run does not exist for them. */
  const own = (id: string, who: string): Run | undefined => {
    const r = runs.get(id);
    return r !== undefined && r.who === who ? r : undefined;
  };

  const pollMs = o.usagePollMs ?? 0;
  const activeWorker = () => slot === undefined || readFileSync('/route/active', 'utf8').startsWith(slot);
  let serving = false;
  const refreshUsage = () => {
    try {
      const active = activeWorker();
      if (active && !serving) void probeLongLived();
      serving = active;
      if (active) void pollUsage();
    } catch (error) {
      log(`hub: could not read the active worker: ${String(error)}`);
    }
  };
  const poll = pollMs > 0 ? setInterval(refreshUsage, pollMs) : null;
  poll?.unref();
  if (pollMs > 0) refreshUsage();

  const sweep = setInterval(() => {
    const now = Date.now();
    for (const r of runs.values()) {
      if (!r.exited && now - r.lastSeen > idleMs) end(r, `its computer stopped asking for ${Math.round(idleMs / 1000)} s (switched off or offline?)`);
      if (r.exited && now - r.exitedAt > KEEP_EXITED_MS) {
        runs.delete(r.id);
        delivered.delete(r.id);
      }
    }
  }, Math.min(10_000, Math.max(250, Math.floor(idleMs / 4))));
  sweep.unref();

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    // The phones' address is a place of its own: none of the routes below exists there.
    if (phones?.owns(req) === true) return phones.handle(req, res);
    const url = new URL(req.url ?? '/', 'http://hub');
    const path = url.pathname;

    if (req.method === 'GET' && path === '/health') {
      const c = config();
      json(res, 200, { ok: true, service: 'senka-hub', instance, pending: pending(), ready: c.people.length > 0 || cloudAuth !== null, claude: commandCandidate('claude', env) !== null, codex: commandCandidate('codex', env) !== null, agy: commandCandidate('agy', env) !== null, rev: env['SENKA_HUB_REV'] ?? null, key: env['SENKA_HUB_KEY'] ?? null, versions: { claude: env['SENKA_HUB_CLAUDE'] ?? null, codex: env['SENKA_HUB_CODEX'] ?? null }, running: [...runs.values()].filter((r) => !r.exited).length });
      return;
    }

    // The live MCP server inside a run: its own random token, never a person's.
    const live = /^\/hub\/live\/([0-9a-f-]{36})$/.exec(path);
    if (live !== null && req.method === 'POST') {
      const run = runs.get(live[1]!);
      const body = (await readBody(req).catch(() => null)) as { token?: unknown; name?: unknown; arguments?: unknown } | null;
      if (run === undefined || body === null || typeof body.token !== 'string' || !sameToken(body.token, run.liveToken)) {
        json(res, 403, { error: 'wrong run or token' });
        return;
      }
      if (run.exited) {
        json(res, 200, { text: 'the run has ended', isError: true });
        return;
      }
      const call = run.nextCall++;
      const args = body.arguments !== null && typeof body.arguments === 'object' && !Array.isArray(body.arguments) ? (body.arguments as Record<string, unknown>) : {};
      // Held until the computer answers: as long as the tool takes there.
      req.setTimeout(0);
      run.held.set(call, (a) => json(res, 200, a));
      push(run, { type: 'call', call, name: String(body.name ?? ''), args });
      return;
    }

    if (!path.startsWith('/hub/')) {
      json(res, 404, { error: 'not found' });
      return;
    }

    const c = config();
    const auth = cloudAuth;
    if (c.people.length === 0 && auth === null) {
      json(res, 503, { error: 'no one is set up on this hub yet (node src/hub.ts add-person, or "cloud": {"team": ...} in its config)' });
      return;
    }
    // hub.json tokens first (the owner, scripts): no policy applies to them.
    // Never authorise() with an empty list -- it reads "nobody configured" as
    // "not asking" and would let anyone in as the owner.
    const header = req.headers['authorization'];
    const rawAuth = Array.isArray(header) ? header[0] : header;
    const presented = typeof rawAuth === 'string' && /^Bearer /i.test(rawAuth) ? rawAuth.slice(7).trim() : '';
    const verdict =
      c.people.length > 0
        ? authorise({ people: c.people, trustLocal: false }, { headers: req.headers, ...(req.socket.remoteAddress !== undefined ? { remoteAddress: req.socket.remoteAddress } : {}) })
        : ({ ok: false, status: 401, reason: 'this hub needs a Senka Cloud sign-in: Authorization: Bearer <token>' } as const);
    let who: string;
    let cloudUser: { userId: string; token: string } | undefined;
    if (verdict.ok) who = verdict.who;
    else if (auth !== null && looksLikeJwt(presented)) {
      const id = await auth.identify(presented);
      if (!id.ok) {
        json(res, id.status, { error: id.error });
        return;
      }
      // Prefixed: a hub.json name cannot hold ':' (addPerson), so the two never collide.
      who = `cloud:${id.userId}`;
      cloudUser = { userId: id.userId, token: presented };
    } else {
      json(res, verdict.status, { error: verdict.reason });
      return;
    }

    // How long the subscription logins are good for (hub-logins.ts): for this
    // hub's own people and team members, not on /health, which is public.
    if (req.method === 'GET' && path === '/hub/logins') {
      if (cloudUser !== undefined && auth !== null) {
        const mine = await auth.policy(cloudUser.userId, cloudUser.token);
        if (!mine.ok) {
          json(res, mine.status, { error: mine.error });
          return;
        }
      }
      const signIn = claudeToken(env, loginHome(env));
      // A sign-in stored since the last check (hub-signin.sh) is proven now, not at the next restart.
      if (signIn !== null && signIn.mark !== probedMark) void probeLongLived();
      json(res, 200, { ...hubLogins(loginHome(env)), ...(signIn !== null ? { claudeLongLived: { expiresAt: signIn.expiresAt, revision: signIn.mark, startProbe } } : {}) });
      return;
    }

    // How full the hub's Codex subscription is, for the Subscription block of a
    // computer whose Codex runs here (cli-provider.ts codexUsageText). Same gate as /hub/logins.
    if (req.method === 'GET' && path === '/hub/codex-limits') {
      if (cloudUser !== undefined && auth !== null) {
        const mine = await auth.policy(cloudUser.userId, cloudUser.token);
        if (!mine.ok) {
          json(res, mine.status, { error: mine.error });
          return;
        }
        // A member sees their own share, never the owner's whole subscription.
        if (mine.policy.role !== 'owner') {
          json(res, 200, { limits: codexShareText(shareWindows(mine.policy, ledger, 'codex'), ledger.readAt('codex')), readAt: ledger.readAt('codex') });
          return;
        }
      }
      try {
        json(res, 200, { limits: await codexRateLimitsText({ command: () => commandCandidate('codex', env) }, 20_000, env) });
      } catch (e) {
        json(res, 502, { error: `the hub's Codex did not say its limits: ${(e as Error).message}` });
      }
      return;
    }

    // How full the hub's Claude subscription is, as a rate_limit_event line, for a
    // computer whose Claude runs here and has not run yet (plan-usage refreshClaudeHub).
    // The figure the hub's own runs last read; a member gets shareWindows. Same gate.
    if (req.method === 'GET' && path === '/hub/claude-limits') {
      let w = ledger.snapshot()['claude']?.total ?? {};
      if (cloudUser !== undefined && auth !== null) {
        const mine = await auth.policy(cloudUser.userId, cloudUser.token);
        if (!mine.ok) {
          json(res, mine.status, { error: mine.error });
          return;
        }
        if (mine.policy.role !== 'owner') w = shareWindows(mine.policy, ledger, 'claude');
      }
      json(res, 200, { event: Object.keys(w).length > 0 ? claudeShareEvent(w, ledger.readAt('claude')) : null, readAt: ledger.readAt('claude') });
      return;
    }

    // Kimi's windows as the hub's forwarded calls last read them (noteKimi), percents only. Same gate.
    if (req.method === 'GET' && path === '/hub/kimi-limits') {
      let w = ledger.snapshot()['kimi']?.total ?? {};
      if (cloudUser !== undefined && auth !== null) {
        const mine = await auth.policy(cloudUser.userId, cloudUser.token);
        if (!mine.ok) {
          json(res, mine.status, { error: mine.error });
          return;
        }
        if (mine.policy.role !== 'owner') w = shareWindows(mine.policy, ledger, 'kimi');
      }
      json(res, 200, { windows: w, readAt: ledger.readAt('kimi') });
      return;
    }

    // Gemini's windows as agy on the hub last said them (noteGemini), percents only. Same gate.
    if (req.method === 'GET' && path === '/hub/gemini-limits') {
      let w = ledger.snapshot()['gemini']?.total ?? {};
      if (cloudUser !== undefined && auth !== null) {
        const mine = await auth.policy(cloudUser.userId, cloudUser.token);
        if (!mine.ok) {
          json(res, mine.status, { error: mine.error });
          return;
        }
        if (mine.policy.role !== 'owner') w = shareWindows(mine.policy, ledger, 'gemini');
      }
      json(res, 200, { windows: w, readAt: ledger.readAt('gemini'), ...(geminiWhy !== null ? { why: geminiWhy } : {}) });
      return;
    }

    // A page's own question to a model (page-model-route.ts): one short Kimi call on the reader's own share, no tools.
    if (req.method === 'POST' && path === '/hub/page-model') {
      if (cloudUser === undefined || auth === null) {
        json(res, 403, { error: 'A current Senka Cloud team sign-in is required.' });
        return;
      }
      const input = pageModelRequest(await readBody(req, PAGE_MODEL_MAX_BODY).catch(() => null));
      if (input === null) {
        json(res, 400, { error: 'The model request is invalid or too long.' });
        return;
      }
      const member = await auth.policy(cloudUser.userId, cloudUser.token);
      if (!member.ok) {
        json(res, member.status, { error: member.error });
        return;
      }
      const model = 'kimi-for-coding';
      const access = decideKeyCall(member.policy, 'kimi', model);
      const budget = decideBudget(member.policy, ledger, 'kimi');
      if (!access.ok || !budget.ok) {
        json(res, 403, { error: !access.ok ? access.error : !budget.ok ? budget.error : '' });
        return;
      }
      const target = proxyTarget('kimi', '/chat/completions', 'POST', env);
      if (typeof target === 'string' || target.key === null) {
        json(res, 503, { error: 'The team page model is unavailable.' });
        return;
      }
      const key = target.key;
      if (res.destroyed) return;
      const charge = await pageModelQuota.reserve(input.page, cloudUser.userId, input.request);
      if (!charge.ok) {
        json(res, 429, { error: charge.reason });
        return;
      }
      const stop = new AbortController();
      const abort = () => stop.abort();
      res.once('close', abort);
      let started = false;
      try {
        if (res.destroyed) return;
        started = true;
        const upstream = await fetch(target.url(key), {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...target.headers(key) },
          body: JSON.stringify({
            model,
            max_tokens: 512,
            messages: [{ role: 'system', content: PAGE_MODEL_SYSTEM }, { role: 'user', content: input.text }],
          }),
          redirect: 'error',
          signal: AbortSignal.any([stop.signal, AbortSignal.timeout(30_000)]),
        });
        if (!upstream.ok) {
          log(`hub: page model upstream refused: HTTP ${upstream.status}`);
          await upstream.body?.cancel();
          json(res, 502, { error: 'The team page model refused the request.' });
          return;
        }
        const answer = (await upstream.json() as { choices?: { message?: { content?: unknown } }[] }).choices?.[0]?.message?.content;
        if (typeof answer !== 'string' || answer.trim() === '') {
          json(res, 502, { error: 'The team page model returned no text.' });
          return;
        }
        json(res, 200, { text: answer.split(key).join('[redacted]') });
      } catch (e) {
        log(`hub: page model call failed: ${(e as Error).name}`);
        json(res, 502, { error: 'The team page model did not finish.' });
      } finally {
        res.off('close', abort);
        if (started) await noteKimi(cloudUser.userId, key);
        await charge.finish().catch((error: unknown) => log(`hub: page model reservation could not be closed: ${(error as Error).name}`));
      }
      return;
    }

    // A key-funded call forwarded with the HUB's key (Kimi, DeepSeek, dictation)
    // for a computer that has none: the key never leaves the hub, the address
    // is the hub's own (proxyTarget), and a Cloud member needs the owner's tick.
    const proxied = /^\/hub\/proxy\/([a-z]+)(\/.*)?$/.exec(path);
    if (proxied !== null) {
      const body = req.method === 'POST' ? await readBody(req).catch((e: unknown) => e as Error) : undefined;
      if (body instanceof Error || (body !== undefined && (body === null || typeof body !== 'object' || Array.isArray(body)))) {
        json(res, 400, { error: body instanceof Error ? body.message : 'the body must be a JSON object' });
        return;
      }
      const t = proxyTarget(proxied[1]!, proxied[2] ?? '', req.method ?? '', env);
      if (typeof t === 'string') {
        json(res, 404, { error: t });
        return;
      }
      const model = t.model ?? (typeof (body as Record<string, unknown> | undefined)?.['model'] === 'string' ? ((body as Record<string, unknown>)['model'] as string) : '');
      if (cloudUser !== undefined) {
        if (auth === null) {
          json(res, 403, { error: 'this hub does not accept Senka Cloud sign-ins' });
          return;
        }
        const p = await auth.policy(cloudUser.userId, cloudUser.token);
        if (!p.ok) {
          json(res, p.status, { error: p.error });
          return;
        }
        // A listing (GET /models) names no model: server access on is enough.
        const d = req.method === 'GET' ? (p.policy.serverAccess === 'seats' ? { ok: true as const } : { ok: false as const, error: HUB_OFF_MESSAGE }) : decideKeyCall(p.policy, proxied[1]!, model);
        if (!d.ok) {
          json(res, 403, { error: d.error });
          return;
        }
        if (req.method === 'POST') {
          const b = decideBudget(p.policy, ledger, budgetPool(proxied[1]!));
          if (!b.ok) {
            json(res, 403, { error: b.error });
            return;
          }
          if (b.warning !== undefined) log(`hub: ${who}: ${b.warning}`);
        }
      }
      if (t.key === null) {
        json(res, 503, { error: `this hub has no ${proxied[1]} key (${t.keyNames.join(' or ')} in its environment)` });
        return;
      }
      const stop = new AbortController();
      res.on('close', () => stop.abort());
      req.setTimeout(0);
      let upstream: Response;
      try {
        upstream = await fetch(t.url(t.key), {
          method: req.method ?? 'GET',
          headers: { 'content-type': 'application/json', ...t.headers(t.key) },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
          signal: AbortSignal.any([stop.signal, AbortSignal.timeout(PROXY_MS)]),
        });
      } catch (e) {
        // Never the URL: Gemini's carries the key.
        json(res, 502, { error: `the hub could not reach ${proxied[1]}: ${(e as Error).name}` });
        return;
      }
      log(`hub: ${who} -> ${proxied[1]} ${model || req.method} ${upstream.status}`);
      const type = upstream.headers.get('content-type') ?? 'application/json';
      if (!upstream.ok) {
        // A vendor may echo the request, key included, in its error: the member must not read the hub's key.
        const text = (await upstream.text().catch((e: unknown) => `(the error body could not be read: ${(e as Error).name})`)).split(t.key).join('[redacted]');
        res.writeHead(upstream.status, { 'content-type': type, 'cache-control': 'no-store' });
        res.end(text);
        return;
      }
      res.writeHead(upstream.status, { 'content-type': type, 'cache-control': 'no-store' });
      try {
        if (upstream.body !== null) for await (const chunk of upstream.body) res.write(chunk);
      } catch (e) {
        log(`hub: ${who} -> ${proxied[1]} cut off mid-answer: ${(e as Error).name}`);
        // Broken, not ended: a clean end would hand the computer half an answer as a whole one.
        res.destroy();
        return;
      }
      res.end();
      if (proxied[1] === 'kimi' && req.method === 'POST') void noteKimi(cloudUser?.userId ?? who, t.key);
      return;
    }

    /** The OWNER of this hub's team (decision D2: an admin only reads), or a hub.json owner. */
    const hubOwner = async (): Promise<boolean> => {
      if (cloudUser === undefined) return c.people.some((p) => p.name === who && p.owner === true);
      if (auth === null) return false;
      const mine = await auth.policy(cloudUser.userId, cloudUser.token);
      return mine.ok && mine.policy.role === 'owner';
    };

    // The team owner's MCP servers (hub-mcp.ts). The owner's computer offers
    // and answers; a member lists and calls. A call to anything not in the
    // current offer is refused here, whatever the member's list said.
    if (path.startsWith('/hub/mcp/')) {
      if (path === '/hub/mcp/offer' || path === '/hub/mcp/next' || path === '/hub/mcp/answer') {
        if (!(await hubOwner())) {
          json(res, 403, { error: 'only the owner of the team this hub belongs to shares MCP servers' });
          return;
        }
      } else if (cloudUser !== undefined) {
        // A hub.json person is in already; a Cloud sign-in must be on this hub's team.
        const p = auth === null ? ({ ok: false, status: 403, error: 'this hub does not accept Senka Cloud sign-ins' } as const) : await auth.policy(cloudUser.userId, cloudUser.token);
        if (!p.ok) {
          json(res, p.status, { error: p.error });
          return;
        }
      }
      const stop = new AbortController();
      res.on('close', () => stop.abort());
      if (req.method === 'GET' && path === '/hub/mcp/tools') {
        json(res, 200, relay.list());
        return;
      }
      if (req.method === 'GET' && path === '/hub/mcp/next') {
        req.setTimeout(0);
        json(res, 200, await relay.next(HUB_POLL_MS, stop.signal));
        return;
      }
      const body = req.method === 'POST' ? ((await readBody(req).catch((e: unknown) => e as Error)) as Record<string, unknown> | Error | null) : null;
      if (body === null || body instanceof Error || typeof body !== 'object' || Array.isArray(body)) {
        json(res, req.method === 'POST' ? 400 : 405, { error: body instanceof Error ? body.message : 'POST a JSON object' });
        return;
      }
      if (path === '/hub/mcp/offer') {
        const servers = readOffer(body);
        if (typeof servers === 'string') {
          json(res, 400, { error: servers });
          return;
        }
        relay.setOffer(servers);
        log(`hub: ${who} shares ${servers.length} MCP server(s) with the team${servers.length > 0 ? `: ${servers.map((s) => s.name).join(', ')}` : ''}`);
        json(res, 200, { ok: true });
        return;
      }
      if (path === '/hub/mcp/answer') {
        const images = Array.isArray(body['images'])
          ? (body['images'] as { mime?: unknown; base64?: unknown }[]).filter((i) => typeof i?.mime === 'string' && typeof i.base64 === 'string').map((i) => ({ mime: i.mime as string, base64: i.base64 as string }))
          : [];
        const delivered = relay.answer(String(body['id'] ?? ''), {
          text: typeof body['text'] === 'string' ? body['text'] : '',
          ...(images.length > 0 ? { images } : {}),
          ...(body['isError'] === true ? { isError: true } : {}),
        });
        // A caller that went away or timed out is not the owner's error.
        json(res, 200, { ok: true, delivered });
        return;
      }
      if (path === '/hub/mcp/call') {
        const server = body['server'];
        const tool = body['tool'];
        const args = body['args'] ?? {};
        if (typeof server !== 'string' || typeof tool !== 'string' || args === null || typeof args !== 'object' || Array.isArray(args)) {
          json(res, 400, { error: 'server and tool are names, args an object' });
          return;
        }
        req.setTimeout(0);
        const r = await relay.call(who, server, tool, args as Record<string, unknown>, stop.signal);
        if (!r.ok) json(res, r.status, { error: r.error });
        else json(res, 200, r.answer);
        return;
      }
      json(res, 404, { error: 'not found' });
      return;
    }

    // The owner's overview (Settings -> Team): each person's share of each
    // subscription. Same gate as policy-changed: the team owner, or a hub.json owner.
    if (req.method === 'GET' && path === '/hub/budgets') {
      if (!(await hubOwner())) {
        json(res, 403, { error: 'only the owner of the team this hub belongs to can see everyone\'s share' });
        return;
      }
      json(res, 200, { pools: ledger.snapshot() });
      return;
    }

    // The owner changed someone's policy (hub-routes.ts tells the hub right after
    // set_hub_policy): drop the cache and end that person's runs that are no
    // longer allowed. Only the OWNER of this hub's team (decision D2: an admin
    // only reads policies), or a hub.json owner.
    if (req.method === 'POST' && path === '/hub/policy-changed') {
      if (!(await hubOwner())) {
        json(res, 403, { error: 'only the owner of the team this hub belongs to can say a policy changed' });
        return;
      }
      const body = (await readBody(req).catch(() => null)) as { userId?: unknown } | null;
      const target = typeof body?.userId === 'string' && TEAM_ID.test(body.userId) ? body.userId : null;
      if (target === null) {
        json(res, 400, { error: 'userId must be a member id' });
        return;
      }
      auth?.forget(target);
      const theirs = [...runs.values()].filter((r) => !r.exited && r.cloudUser === target);
      await Promise.all(theirs.map((r) => recheck(r)));
      const ended = theirs.filter((r) => r.why !== undefined).length;
      log(`hub: policy of ${target} changed: ${theirs.length} live run(s) checked, ${ended} ended`);
      json(res, 200, { ok: true, checked: theirs.length, ended });
      return;
    }

    if (req.method === 'POST' && path === '/hub/run') {
      starting++;
      res.once('close', () => { starting--; });
      const body = await readBody(req).catch((e: unknown) => e as Error);
      if (body instanceof Error) {
        json(res, 400, { error: body.message });
        return;
      }
      const spec = readSpec(body);
      if (typeof spec === 'string') {
        json(res, 400, { error: spec });
        return;
      }
      let policy: HubPolicy | undefined;
      let warning: string | undefined;
      // A Cloud sign-in runs only what the team owner allowed: read with the
      // member's own token, fail closed (hub-auth.ts), judged by decideRun.
      // A policy's 403 carries why: revoked, so the computer stops the turn
      // instead of carrying on with another model (plan D1).
      if (cloudUser !== undefined) {
        if (auth === null) {
          json(res, 403, { error: 'this hub does not accept Senka Cloud sign-ins', why: HUB_WHY_REVOKED });
          return;
        }
        const p = await auth.policy(cloudUser.userId, cloudUser.token);
        if (!p.ok) {
          json(res, p.status, { error: p.error, ...(p.status === 403 ? { why: HUB_WHY_REVOKED } : {}) });
          return;
        }
        const d = decideRun(p.policy, spec.cli ?? 'claude', spec.model);
        if (!d.ok) {
          json(res, 403, { error: d.error, why: HUB_WHY_REVOKED });
          return;
        }
        // Judged before the run, never during it. No `why: revoked`: a spent
        // share leaves the member's other models (or their own accounts) to go on.
        const b = decideBudget(p.policy, ledger, budgetPool(spec.cli ?? 'claude'));
        if (!b.ok) {
          json(res, 403, { error: b.error });
          return;
        }
        policy = p.policy;
        warning = b.warning;
        if (warning !== undefined) log(`hub: ${who}: ${warning}`);
      }
      const mine = [...runs.values()].filter((r) => r.who === who && !r.exited).length;
      if (mine >= maxRuns) {
        json(res, 429, { error: `you already have ${mine} runs on this hub (at most ${maxRuns})` });
        return;
      }
      // Refused before a process starts: the run could only fail on its sign-in,
      // and the computer must read it as the HUB's login, not its own token.
      // With the long-lived sign-in the login FILE no longer decides for Claude: an expired one beside it is not a dead login.
      // agy keeps its Google sign-in where this hub reads no file: its own refusal says it, as on a computer.
      const dead = spec.cli === 'agy' ? null : spec.cli !== 'codex' && longLivedClaude(env, loginHome(env)) !== null ? null : deadLogin(spec.cli === 'codex' ? 'codex' : 'claude', loginHome(env));
      if (dead !== null) {
        log(`hub: refused a run for ${who}: ${dead}`);
        json(res, 503, { error: dead, why: HUB_WHY_LOGIN });
        return;
      }
      const run = await startRun(who, spec, c, cloudUser === undefined ? undefined : { ...cloudUser, ...(policy !== undefined ? { policy } : {}) });
      if (typeof run === 'string') {
        json(res, 503, { error: run });
        return;
      }
      json(res, 200, { id: run.id, ...(warning !== undefined ? { warning } : {}) });
      return;
    }

    const m = /^\/hub\/run\/([0-9a-f-]{36})\/(events|stdin|answer|kill)$/.exec(path);
    const run = m === null ? undefined : own(m[1]!, who);
    if (m === null || run === undefined) {
      json(res, 404, { error: 'no such run' });
      return;
    }
    run.lastSeen = Date.now();
    const what = m[2]!;

    if (what === 'events' && req.method === 'GET') {
      // Every poll (<= 25 s apart) re-judges a Cloud run, with the token the
      // computer sends now (it refreshes it): revoking needs no restart.
      if (cloudUser !== undefined) {
        run.token = cloudUser.token;
        await recheck(run);
      }
      const after = Number(url.searchParams.get('after') ?? '0');
      // A NaN `after` would match no event ever: the computer would wait forever.
      if (!Number.isInteger(after) || after < 0) {
        json(res, 400, { error: 'after must be a whole number >= 0' });
        return;
      }
      const wait = Math.min(HUB_POLL_MS, Math.max(0, Number(url.searchParams.get('wait') ?? HUB_POLL_MS)));
      // Everything up to `after` arrived: let go of it.
      if (Number.isFinite(after) && after > 0) {
        const dropped = run.events.filter((e) => e.seq <= after);
        for (const e of dropped) if (e.type === 'stdout' || e.type === 'stderr') run.buffered -= e.data.length;
        run.events = run.events.filter((e) => e.seq > after);
      }
      const ready = (): HubEvent[] => run.events.filter((e) => e.seq > after);
      if (ready().length === 0 && !run.exited && wait > 0) {
        await new Promise<void>((ok) => {
          const wake = () => {
            clearTimeout(t);
            run.waiters.delete(wake);
            ok();
          };
          const t = setTimeout(wake, wait);
          run.waiters.add(wake);
          req.once('close', wake);
        });
      }
      run.lastSeen = Date.now();
      if (run.exited) res.once('finish', () => delivered.add(run.id));
      json(res, 200, { events: ready(), exited: run.exited });
      return;
    }

    if (req.method !== 'POST') {
      json(res, 405, { error: 'POST only' });
      return;
    }
    const read = await readBody(req).catch((e: unknown) => e as Error);
    // Never read as {}: an unreadable stdin body would be a 200 that fed nothing.
    if (read instanceof Error || read === null || typeof read !== 'object') {
      json(res, 400, { error: read instanceof Error ? read.message : 'the body must be an object' });
      return;
    }
    const body = read as Record<string, unknown>;

    if (what === 'stdin') {
      const child = run.child;
      if (child === undefined || run.exited || child.stdin.destroyed) {
        json(res, 409, { error: 'the process is gone' });
        return;
      }
      if (run.startTurn !== undefined) {
        if (body['end'] !== true || typeof body['data'] !== 'string' || run.startedChat) {
          json(res, 400, { error: 'Codex Chat expects one complete prompt' });
          return;
        }
        run.startedChat = true;
        run.startTurn(body['data']);
        json(res, 200, { ok: true });
        return;
      }
      if (typeof body['data'] === 'string' && body['data'] !== '') child.stdin.write(run.spec.cli === 'agy' ? body['data'].split(HUB_MEDIA_MARK).join(jsonText(run.scratch)) : body['data']);
      if (body['end'] === true) child.stdin.end();
      json(res, 200, { ok: true });
      return;
    }

    if (what === 'answer') {
      const call = body['call'];
      const answer = body['answer'] as HubAnswer | undefined;
      const held = typeof call === 'number' ? run.held.get(call) : undefined;
      if (held === undefined || answer === undefined || typeof answer.text !== 'string') {
        json(res, 404, { error: 'no such held call, or no answer' });
        return;
      }
      run.held.delete(call as number);
      held(answer);
      json(res, 200, { ok: true });
      return;
    }

    // kill
    end(run, typeof body['why'] === 'string' ? `its computer ended it: ${body['why'].slice(0, 200)}` : 'its computer ended it');
    json(res, 200, { ok: true });
  };

  const server = createServer((req, res) => {
    handle(req, res).catch((e: unknown) => {
      log(`hub: ${req.method} ${req.url}: ${(e as Error).message}`);
      json(res, 500, { error: 'the hub failed on this request' });
    });
  });
  await startPhones().catch((e: unknown) => log(`hub: phones are OFF: ${(e as Error).message}`));
  const relayed = phones as PhoneRelay | null;
  if (relayed !== null) {
    server.on('upgrade', (req, socket, head) => {
      if (relayed.owns(req)) relayed.upgrade(req, socket, head);
      else if ((req.url ?? '').split('?')[0] === PHONE_LINK_PATH) {
        relayed.join(req, socket, head).catch((e: unknown) => {
          log(`hub: a computer could not join for phones: ${(e as Error).name}`);
          socket.destroy();
        });
      } else socket.end('HTTP/1.1 404 Not Found\r\nconnection: close\r\n\r\n');
    });
  }
  // A held tool call or a long-poll may wait; the hub ends those itself.
  server.requestTimeout = 0;
  server.headersTimeout = 60_000;
  await new Promise<void>((ok, bad) => {
    server.once('error', bad);
    server.listen(o.port, o.host, () => ok());
  });
  const addr = server.address();
  if (addr !== null && typeof addr === 'object') port = addr.port;
  config();
  log(`hub: listening on ${o.host}:${port}`);
  if (pollMs === 0) void probeLongLived();

  return {
    port,
    server,
    pending,
    running: () => [...runs.values()].filter((r) => !r.exited).length,
    close: async () => {
      clearInterval(sweep);
      if (poll !== null) clearInterval(poll);
      for (const r of runs.values()) if (!r.exited) end(r, 'the hub is stopping');
      relayed?.close();
      server.closeAllConnections();
      await new Promise<void>((ok) => server.close(() => ok()));
    },
  };
}

/** Add (or replace) a person by token hash. Written atomically, owner-only on POSIX. */
export function addPerson(configFile: string, name: string, hash: string, owner: boolean): void {
  if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error('the hash must be 64 hex characters (sha256 of the token)');
  if (!/^[\w.@+-]{1,64}$/.test(name)) throw new Error('the name must be letters, digits or ._@+-');
  let cur: { people?: Person[]; passEnv?: string[] } = {};
  try {
    cur = JSON.parse(readFileSync(configFile, 'utf8')) as typeof cur;
  } catch {
    // A new file.
  }
  const people = (cur.people ?? []).filter((p) => p.name !== name);
  people.push({ name, hash, ...(owner ? { owner: true } : {}) });
  mkdirSync(dirname(configFile), { recursive: true });
  const tmp = `${configFile}.tmp`;
  writeFileSync(tmp, `${JSON.stringify({ ...cur, people }, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  renameSync(tmp, configFile);
}

// The listener owns no CLI or login. Only the updater can replace its route file.
// Each start is forwarded once. A failed connection is never replayed.
export function hubGate(route: () => string, workers: readonly [number, number], holdMs = 3000): Server {
  const active = () => {
    const [slot, until] = route().trim().split(' ');
    if (slot !== '0' && slot !== '1') throw new Error('invalid hub slot');
    return { port: workers[Number(slot)]!, until: Number(until ?? 0) };
  };
  const gate = createServer(async (req, res) => {
    const fail = () => {
      if (!res.headersSent) json(res, 503, { error: 'team hub unavailable during update' });
      else res.destroy();
    };
    try {
      const path = new URL(req.url ?? '/', 'http://hub').pathname;
      let target = active();
      if (req.method === 'POST' && path === '/hub/run') {
        const deadline = Date.now() + holdMs;
        while (target.until > Date.now() && Date.now() < deadline) {
          await new Promise<void>((ok) => setTimeout(ok, 50));
          if (res.destroyed) return;
          target = active();
        }
      }
      // A run never moves. In particular its tool answer can be "the new hub is live".
      const run = /^\/hub\/run\/([01])[0-9a-f-]{35}\//.exec(path);
      const port = run ? workers[Number(run[1])]! : target.port;
      if (res.destroyed) return;
      const upstream = request({ host: '127.0.0.1', port, method: req.method, path: req.url, headers: req.headers }, (reply) => {
        if (res.destroyed) { reply.destroy(); return; }
        res.writeHead(reply.statusCode ?? 502, reply.headers);
        reply.on('error', () => res.destroy());
        reply.pipe(res);
      });
      upstream.once('error', fail);
      res.once('close', () => upstream.destroy());
      req.pipe(upstream);
    } catch {
      fail();
    }
  });
  gate.headersTimeout = 60_000;
  // The phone relay upgrades the original HTTP connection to a WebSocket.
  gate.on('upgrade', (req, client, head) => {
    let port: number;
    try { port = active().port; } catch { client.destroy(); return; }
    const peer = connect(port, '127.0.0.1', () => {
      peer.write(`GET ${req.url} HTTP/1.1\r\n`);
      for (let i = 0; i < req.rawHeaders.length; i += 2) peer.write(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}\r\n`);
      peer.write('\r\n');
      peer.write(head);
      client.pipe(peer).pipe(client);
    });
    peer.on('error', () => client.destroy());
    client.on('error', () => peer.destroy());
    client.on('close', () => peer.destroy());
    peer.on('close', () => client.destroy());
  });
  return gate;
}

async function main(): Promise<void> {
  const [cmd = 'serve', ...rest] = process.argv.slice(2); // The gate only reads the route, never hub credentials.
  if (cmd === 'gate') {
    const gate = hubGate(() => readFileSync('/route/active', 'utf8'), [7791, 7792]);
    gate.listen(7790, '0.0.0.0');
    return;
  }
  const configFile = process.env['HUB_CONFIG'] ?? resolve('state', 'hub.json');
  if (cmd === 'add-person') {
    const [name, hash] = rest;
    if (name === undefined || hash === undefined) throw new Error('usage: hub.ts add-person <name> <sha256-of-token> [--owner]');
    addPerson(configFile, name, hash, rest.includes('--owner'));
    console.log(`hub: ${name} added to ${configFile}`);
    return;
  }
  if (cmd === 'invite') {
    const [name] = rest;
    if (name === undefined) throw new Error('usage: hub.ts invite <name> [--owner]');
    const token = newToken();
    addPerson(configFile, name, hashToken(token), rest.includes('--owner'));
    // Printed once, to the person at this terminal; only its hash is kept.
    console.log(token);
    return;
  }
  if (cmd !== 'serve') throw new Error(`unknown command ${cmd} (serve, add-person, invite)`);
  const hub = await startHub({
    port: Number(process.env['HUB_PORT'] ?? 7790),
    host: process.env['HUB_HOST'] ?? '127.0.0.1',
    configFile,
    usagePollMs: Number(process.env['HUB_USAGE_POLL_MS'] ?? HUB_USAGE_POLL_MS),
  });
  const stop = () => void hub.close().then(() => process.exit(0));
  const slot = process.env['HUB_SLOT'];
  if (slot !== undefined) {
    let quietSince = Date.now();
    const retire = setInterval(() => {
      if (hub.pending() || !existsSync('/route/retire-' + slot)) quietSince = Date.now();
      else if (Date.now() - quietSince >= 3000) {
        clearInterval(retire);
        stop();
      }
    }, 500);
    retire.unref();
  }
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

if (process.argv[1] !== undefined && resolve(fileURLToPath(import.meta.url)).toLowerCase() === resolve(process.argv[1]).toLowerCase()) {
  main().catch((e: unknown) => {
    console.error(`hub: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  });
}

/**
 * What a member's card says when the hub's `agy -p /usage` failed. Measured
 * 2026-12-06: an agy never signed in waits for a Google sign-in in a browser
 * the server does not have, so the read only timed out -- and the card said
 * "reads it every 15 minutes" for days.
 */
export function agyUsageWhy(r: { readonly timedOut: boolean; readonly stdout: string; readonly stderr: string }): string {
  if (/accounts\.google\.com|not signed in|not authenticated|authorization code/i.test(`${r.stdout}\n${r.stderr}`)) {
    return "Gemini is not signed in to Google on the team's server -- tell the team owner";
  }
  if (r.timedOut) return "Gemini did not answer on the team's server (it may need a Google sign-in there) -- tell the team owner";
  return "the team's server could not read Gemini -- tell the team owner";
}
