/**
 * Who the owner is signed in as, per tool.
 *
 * The panel could not answer the simplest question about a signed-in tool --
 * "is it usable, and by whom" -- so `providerStatus()` asserted readiness from
 * the binary being on disk. Installed is not signed in, and signed in is not
 * funded; this module keeps those apart.
 *
 * ASK THE TOOL, DO NOT READ ITS FILES.
 *
 * The first design allow-list-projected fields out of `~/.claude.json` and
 * `~/.codex/auth.json`. Measured 2026-09-21, both CLIs answer a first-party
 * status command instead, so that whole approach was dropped:
 *
 *   - `claude auth status` exits with JSON and no credential of any kind.
 *   - `codex login status` prints one line, no email and no token.
 *
 * That removes a leak class rather than mitigating it: a JSON.parse error over
 * a token-bearing file quotes the source in its message
 * (`Unexpected token 'x', "...eyJhb..." is not valid JSON`), which is exactly
 * how a live key reached nine log files in a sibling repo. Nothing here opens
 * a file that holds a token. It also stops the daemon depending on a vendor's
 * private file shape: `~/.claude.json` may be reshaped any release, and a
 * reader of it would report "signed out" while the tool works fine.
 *
 * Antigravity's model list checks the Gemini account without a generation.
 */

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { TIER_ORDER, modelFor, type ModelTier, type ProviderConfig } from './providers.ts';
import { freshFor } from './models.ts';
import { posixCliPaths } from './cli-paths.ts';

/**
 * How a tool is paid for. The owner holds four subscriptions and one metered
 * key, and a screen that showed "API key" for both would misreport what he
 * pays for -- Kimi For Coding is prepaid, DeepSeek is per token.
 */
export type Funding = 'account' | 'prepaid-key' | 'metered-key';

export type AccountState =
  /** No binary on disk. Distinct from installed-and-broken. */
  | { readonly state: 'not-installed' }
  /** Installed, and the tool says nobody is signed in. */
  | { readonly state: 'signed-out' }
  /** Installed and signed in. `who`/`plan` only when the tool reports them. */
  | { readonly state: 'signed-in'; readonly who?: string; readonly plan?: string; readonly org?: string }
  /** A key is present in the vault. No identity exists to show. */
  | { readonly state: 'key-present' }
  /** Present but the answer could not be read. `why` is always a CONSTANT. */
  | { readonly state: 'broken'; readonly why: string };

export interface AccountRow extends Record<string, unknown> {
  readonly id: string;
  readonly label: string;
  readonly funding: Funding;
  /** The state, flattened onto the row for the panel. */
  readonly state: AccountState['state'];
  readonly who?: string;
  readonly plan?: string;
  readonly org?: string;
  readonly why?: string;
  /** Exact command the owner can run himself. Always present when one exists. */
  readonly signInCommand?: string;
  readonly signOutCommand?: string;
  /**
   * Whether the daemon can offer a BUTTON for it, as opposed to only printing
   * the command. False for gemini sign-out: it has none, and deleting its
   * credential file to fake one is not on offer.
   */
  readonly canSignIn: boolean;
  readonly canSignOut: boolean;
  /** Why a control is missing, in the owner's words. */
  readonly note?: string;
  /**
   * Which models this subscription actually reaches, weakest to strongest.
   *
   * The screen answered "are you signed in" and stopped there, which left the
   * real question unanswered: a subscription is worth what it can RUN. Every id
   * here was called once, live, before it was written into the registry -- and
   * one of them (a DeepSeek flash id, 2026-09) turned out to be published by
   * its vendor and 404 on this account, which is exactly the kind of thing a
   * list of names would have hidden. A rung a vendor does not have is absent.
   */
  readonly models?: readonly { readonly tier: ModelTier; readonly model: string }[];
  /**
   * The provider whose ladder this row shows, so the panel can list and change
   * its models (`/api/providers/:id/...`). Absent when no provider backs it.
   */
  readonly providerId?: string;
  /** Key NAMES a key-backed row accepts, so its key can be managed in the row. */
  readonly keyNames?: readonly string[];
  /** Where a key-backed row's key was found. Never the key itself. */
  readonly keySource?: 'store' | 'env' | null;
  /**
   * False when the backing provider is switched off. The row stays, so the
   * provider can be switched back on from the screen that switched it off.
   */
  readonly enabled?: boolean;
  /**
   * The model that ACTUALLY runs at each level, as routing resolves it
   * (`modelFor`): a level with no model of its own climbs to the next, and
   * the panel prints this beside "Default" instead of guessing.
   */
  readonly runs?: Partial<Record<ModelTier, string | null>>;
  /** Model ids that appeared in the last two weeks (models.ts daily watch). */
  readonly fresh?: readonly string[];
}


/**
 * The provider whose models a signed-in tool actually runs.
 *
 * Two vocabularies meet here: an ACCOUNT is `claude-code`, the tool the owner
 * signs into, while a PROVIDER is `claude`, the endpoint models are reached
 * through. They are not the same list and never will be -- kimi has a provider
 * and no tool, gemini's tool and provider share a name by coincidence. Stated
 * once, here, rather than resolved separately wherever a row is built.
 */
const PROVIDER_FOR: Readonly<Record<string, string>> = {
  'claude-code': 'claude',
  codex: 'gpt',
  gemini: 'gemini',
};

function tiersFor(
  accountId: string,
  providers?: readonly ProviderConfig[],
): Partial<Record<ModelTier, string>> | undefined {
  const providerId = PROVIDER_FOR[accountId];
  if (providerId === undefined) return undefined;
  return providers?.find((p) => p.id === providerId)?.tiers;
}

/** The ladder as the panel wants it: ordered, and without the empty rungs. */
function ladder(tiers?: Partial<Record<ModelTier, string>>): readonly { tier: ModelTier; model: string }[] {
  if (tiers === undefined) return [];
  return TIER_ORDER.flatMap((tier) => {
    const model = tiers[tier];
    return model === undefined ? [] : [{ tier, model }];
  });
}

/**
 * Fixed reasons. Never an exception's message.
 *
 * `e.message` from JSON.parse embeds the input it choked on, and the input
 * here is whatever a credential tool printed. One constant per cause keeps the
 * owner informed and the transcript clean.
 */
const WHY = {
  timeout: 'the tool did not answer in time',
  spawn: 'the tool could not be started',
  unreadable: 'the tool answered in a form this version does not understand',
  /**
   * The OUTER catch: existsSync throwing on EACCES, EMFILE, an OOM in the
   * runner. The tool answered nothing at all, so `unreadable` -- which points
   * at a version mismatch -- would send the owner to upgrade Senka over a
   * permissions problem.
   */
  failed: 'the tool could not be read on this machine',
  /** Nothing was attempted: no such command is configured for this tool. */
  noCommand: 'this tool has no such command',
} as const;

/** A tool that hangs must not hang the Accounts screen. */
const STATUS_TIMEOUT_MS = 10_000;

interface Ran {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly spawnFailed: boolean;
  /**
   * Carried as a FACT rather than inferred.
   *
   * It used to be read as `code === null && stdout === ''`, and `child.kill()`
   * fires after output has already arrived -- so a tool that printed a stale
   * answer and then hung came back with `code: null` and a non-empty stdout,
   * and was parsed as if it had answered properly. Measured 2026-09-21: a
   * timed-out claude printing `{"loggedIn":false}` reported a clean
   * `signed-out`, and a timed-out codex printing `Logged in` reported
   * `signed-in`. A hung tool is fixed by killing it; a signed-out one by
   * signing in. Reporting the first as the second hides the fault entirely.
   */
  readonly timedOut: boolean;
}

/**
 * Run a status command and collect its output.
 *
 * `shell: false` with an argv array: a shell would re-parse paths that contain
 * spaces, and `%APPDATA%` does on plenty of machines. The `error` event is a
 * LISTENER rather than a try/catch, because an async spawn failure is emitted,
 * not thrown -- a try/catch around `spawn()` catches nothing and reads as
 * handled (cli-provider.ts makes the same point at its killTree).
 */
async function run(argv: readonly string[], env?: Record<string, string>): Promise<Ran> {
  return new Promise((resolve) => {
    let out = '';
    let err = '';
    let done = false;
    const finish = (r: Ran): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(r);
    };

    const child = spawn(argv[0] as string, argv.slice(1), {
      shell: false,
      windowsHide: true,
      ...(env !== undefined ? { env: { ...process.env, ...env } } : {}),
    });

    const timer = setTimeout(() => {
      child.kill();
      finish({ code: null, stdout: out, stderr: err, spawnFailed: false, timedOut: true });
    }, STATUS_TIMEOUT_MS);

    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    // Capped: a tool that decides to print a megabyte must not be held in
    // memory, and nothing beyond the first few lines is ever read.
    child.stdout?.on('data', (d: string) => {
      if (out.length < 64_000) out += d;
    });
    child.stderr?.on('data', (d: string) => {
      if (err.length < 8_000) err += d;
    });

    child.on('error', () => finish({ code: null, stdout: '', stderr: '', spawnFailed: true, timedOut: false }));
    child.on('close', (code) => finish({ code, stdout: out, stderr: err, spawnFailed: false, timedOut: false }));
  });
}

/**
 * Claude Code.
 *
 * MEASURED 2026-09-21, both branches:
 *   signed in  -> exit 0, {"loggedIn":true,...,"email":...,"subscriptionType":"max"}
 *   signed out -> exit 1, {"loggedIn":false,"authMethod":"none"} and NO email
 *
 * The exit code is NOT the signal: signed-out is a legitimate answer that
 * exits 1, and mapping on the code would paint every signed-out row as broken.
 * `loggedIn` is.
 */
const CLAUDE_PLANS: Readonly<Record<string, string>> = { free: 'Free', pro: 'Pro', max: 'Max', ultra: 'Ultra', team: 'Team', enterprise: 'Enterprise' };

export function readClaudeStatus(r: Ran): AccountState {
  if (r.spawnFailed) return { state: 'broken', why: WHY.spawn };
  // FIRST, and on the flag rather than on the output: a hung tool may have
  // printed a complete, stale answer before it stopped responding.
  if (r.timedOut) return { state: 'broken', why: WHY.timeout };

  let parsed: unknown;
  try {
    parsed = JSON.parse(r.stdout);
  } catch {
    // The caught error is DISCARDED on purpose -- see WHY.
    return { state: 'broken', why: WHY.unreadable };
  }
  if (typeof parsed !== 'object' || parsed === null) return { state: 'broken', why: WHY.unreadable };

  const o = parsed as Record<string, unknown>;
  if (o['loggedIn'] !== true) return { state: 'signed-out' };

  // An ALLOW-LIST, never a copy of the object. A future release adding a token
  // field to this output must not start flowing through the panel by default.
  const text = (v: unknown): string | undefined =>
    typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined;

  const who = text(o['email']);
  // Anthropic's plan names since 2026-10-30: Pro, Max (was "Max 5x"), Ultra (was "Max 20x").
  const raw = text(o['subscriptionType']);
  const plan = raw === undefined ? undefined : (CLAUDE_PLANS[raw.toLowerCase()] ?? raw);
  const org = text(o['orgName']);
  return {
    state: 'signed-in',
    ...(who !== undefined ? { who } : {}),
    ...(plan !== undefined ? { plan } : {}),
    ...(org !== undefined ? { org } : {}),
  };
}

/**
 * Codex.
 *
 * MEASURED 2026-09-21:
 *   signed in  -> exit 0, "Logged in using ChatGPT"
 *   signed out -> exit 1, "Not logged in"
 *
 * No email is reported, and the only place one exists is inside `id_token`.
 * Decoding a JWT's payload is still reading a token into the daemon, so the
 * row says how it is signed in rather than as whom. An honest blank beats a
 * rule bent for a nicety.
 */
export function readCodexStatus(r: Ran): AccountState {
  if (r.spawnFailed) return { state: 'broken', why: WHY.spawn };
  if (r.timedOut) return { state: 'broken', why: WHY.timeout };

  // BOTH streams, with the EXIT CODE as the decider.
  //
  // Two measurements pull in opposite directions here, and only one design
  // satisfies both:
  //   - stderr alone is not trustworthy: an update nag reading "you must be
  //     logged in to ..." matched while stdout was empty, and the row said
  //     signed-in about a tool that had said nothing.
  //   - but stdout alone is WRONG for this tool: measured 2026-09-21, the real
  //     `codex login status` prints "Logged in using ChatGPT" to STDERR with
  //     an empty stdout and exit 0. Reading stdout only turned a correctly
  //     signed-in Codex into `broken` -- caught by a live probe after the test
  //     suite went green, because every fixture put the words on stdout.
  // So the words locate the state and the exit code confirms it. Measured:
  // signed in exits 0, signed out exits 1. Noise on stderr cannot promote
  // itself, because a nag does not change the exit code of a status command.
  const said = `${r.stdout}
${r.stderr}`.toLowerCase();
  // "Not logged in" is tested FIRST: it contains "logged in" as a substring,
  // so the obvious order reports a signed-out tool as signed in.
  const saysOut = said.includes('not logged in');
  const saysIn = !saysOut && said.includes('logged in');

  if (saysOut) return r.code === 0 || r.code === 1 ? { state: 'signed-out' } : { state: 'broken', why: WHY.unreadable };
  // Exit 0 is required: the nag case exits non-zero or is accompanied by a
  // failure, and a disagreement between words and code is not a state anyone
  // should act on.
  if (saysIn) return r.code === 0 ? { state: 'signed-in', plan: 'ChatGPT' } : { state: 'broken', why: WHY.unreadable };
  return { state: 'broken', why: WHY.unreadable };
}

/** Antigravity lists the signed-in account's models without spending its allowance. */
export function geminiState(result: Ran): AccountState {
  if (result.spawnFailed || result.timedOut) return { state: 'broken', why: result.timedOut ? WHY.timeout : WHY.spawn };
  if (result.code === 0 && result.stdout.split(/\r?\n/).some((line) => /^gemini-[\w.-]+(?:\s|$)/.test(line.trim()))) return { state: 'signed-in' };
  return /not authenticated|not (?:signed|logged) in|please (?:sign|log) in/i.test(result.stdout + result.stderr)
    ? { state: 'signed-out' } : { state: 'broken', why: WHY.unreadable };
}

export interface ToolSpec {
  readonly id: string;
  readonly label: string;
  readonly funding: Funding;
  /** Absolute path to the binary, or the file node runs. */
  readonly bin: string;
  /** How the owner starts it by hand. Shown verbatim, and copyable. */
  readonly signInCommand?: string;
  readonly signOutCommand?: string;
  readonly canSignIn: boolean;
  readonly canSignOut: boolean;
  readonly note?: string;
}

/**
 * The catalogue. Fixed, not derived from what happens to be installed: a tool
 * that is missing must still appear, saying it is missing. A list built from
 * discovery cannot render `not-installed` at all.
 */
export function catalogue(home = homedir(), platform: NodeJS.Platform = process.platform): readonly ToolSpec[] {
  const npm = join(home, 'AppData', 'Roaming', 'npm', 'node_modules');
  // A Mac keeps npm's globals under node's prefix, not AppData (cli-paths.ts);
  // without this every CLI there would read "not installed".
  const posix = platform === 'win32' ? null : posixCliPaths({ ...process.env, HOME: home });
  return [
    {
      id: 'claude-code',
      label: 'Claude',
      funding: 'account',
      bin: posix?.claude ?? join(npm, '@anthropic-ai', 'claude-code', 'bin', 'claude.exe'),
      signInCommand: 'claude auth login',
      signOutCommand: 'claude auth logout',
      canSignIn: true,
      canSignOut: true,
    },
    {
      id: 'codex',
      label: 'Codex',
      funding: 'account',
      bin: posix?.codexJs ?? join(npm, '@openai', 'codex', 'bin', 'codex.js'),
      signInCommand: 'codex login',
      signOutCommand: 'codex logout',
      canSignIn: true,
      canSignOut: true,
    },
    {
      id: 'gemini',
      label: 'Gemini',
      funding: 'account',
      // Senka runs Gemini through Antigravity, not the retired Gemini CLI.
      // The recovery control must start the same program that executes work.
      bin: posix?.agy ?? join(home, 'AppData', 'Local', 'agy', 'bin', 'agy.exe'),
      signInCommand: 'agy',
      canSignIn: true,
      // Antigravity has no safe sign-out command. Deleting its credential file
      // would be an invisible destructive action, so Senka never offers it.
      canSignOut: false,
      note: 'Antigravity offers no sign-out from the command line, so Senka does not touch your credential file.',
    },
  ];
}

/**
 * Start the vendor's own sign-in or sign-out in a window the owner can see.
 *
 * `cmd.exe /c start` rather than spawning the tool directly: these flows are
 * INTERACTIVE. They print a URL, wait for a browser, and sometimes ask a
 * question, none of which works in a child with no console. `start` hands it a
 * real window.
 *
 * Output is NOT captured -- `stdio: 'ignore'`, not a filtered pipe. A login
 * flow prints an authorisation URL and can print a device code, and a pipe
 * that exists is a pipe someone later logs "just for debugging". Ignoring the
 * stream is what makes that impossible instead of merely discouraged.
 *
 * Detached and `unref`ed so the daemon's own restart (exit 75, supervised by a
 * Scheduled Task) does not take a half-finished sign-in with it.
 *
 * IMPORTANT, and why the command is always returned to the panel: a daemon
 * running as a service may have no interactive desktop, in which case this
 * window is created where nobody can see it. That is not detectable from here
 * -- `start` succeeds either way -- so the owner always gets the exact command
 * to run himself, and the panel shows it when the state does not change.
 */
export async function startSignIn(
  spec: ToolSpec,
  action: 'sign-in' | 'sign-out',
): Promise<{ readonly ok: true } | { readonly ok: false; readonly why: string }> {
  const command = action === 'sign-in' ? spec.signInCommand : spec.signOutCommand;
  // Not a spawn failure: nothing was attempted. The daemon's 409 branch gets
  // here first today, so this is a latent trap for the next caller rather than
  // a live fault -- which is exactly when a wrong constant survives review.
  if (command === undefined) return { ok: false, why: WHY.noCommand };

  try {
    const child =
      process.platform === 'darwin'
        ? // A Mac: Terminal runs the command in a new window. `command` comes
          // from the fixed catalogue above, never from a request, so it is
          // safe inside the AppleScript string; it holds no quote or backslash.
          spawn(
            '/usr/bin/osascript',
            ['-e', `tell application "Terminal" to do script "${command}"`, '-e', 'tell application "Terminal" to activate'],
            { shell: false, detached: true, stdio: 'ignore' },
          )
        : spawn(
            'cmd.exe',
            // The title argument is mandatory when the path is quoted, and gives the
            // owner a window he can recognise among his own terminals.
            ['/c', 'start', `Senka: ${spec.label} ${action}`, 'cmd', '/k', command],
            { shell: false, detached: true, stdio: 'ignore', windowsHide: false },
          );
    // A LISTENER, not a try/catch: an async spawn failure is emitted, never
    // thrown, so a catch around spawn() catches nothing while reading as
    // handled. ENOENT here means cmd.exe is off PATH -- measured as a real
    // condition on locked-down machines.
    return await new Promise((resolve) => {
      child.once('error', () => resolve({ ok: false, why: WHY.spawn }));
      child.once('spawn', () => { child.unref(); resolve({ ok: true }); });
    });
  } catch {
    return { ok: false, why: WHY.spawn };
  }
}

/**
 * How the row for a key-backed provider is built. No identity, no controls.
 *
 * `source` says WHERE the key was found, because Senka accepts one from two
 * places -- its own store and the environment (`resolveKeySource` in
 * providers.ts) -- and a row that only checked the store would report "no key"
 * for a provider that works perfectly, launched through
 * `secrets.ps1 run -Keys ...`. Measured 2026-09-21: Senka's own store is
 * EMPTY on this machine while the owner's Kimi subscription key lives in the
 * separate DPAPI vault, so the store-only reading was wrong for exactly the
 * provider he asked about.
 */
/**
 * Which key-backed providers are PREPAID rather than billed per token.
 *
 * Measured, not inferred from the fact that a key exists: Kimi For Coding is a
 * subscription the owner already pays for, delivered as a key instead of as a
 * sign-in, and `kimi-propose.ps1` names api.kimi.com/coding "the
 * subscription-backed endpoint". Showing it beside DeepSeek under one "API key"
 * label would misreport what he pays for -- which is the question this screen
 * exists to answer.
 */
const FUNDING: Readonly<Record<string, 'prepaid-key' | 'metered-key'>> = {
  kimi: 'prepaid-key',
  deepseek: 'metered-key',
};

/** Why a row has no sign-in button, in the owner's terms. */
const NOTES: Readonly<Record<string, string>> = {
  kimi: 'Kimi For Coding is prepaid and works through a key rather than an account, so there is nothing to sign in to.',
  deepseek: 'Billed per token. There is no subscription and no account to sign in to.',
};

export function keyRow(
  id: string,
  label: string,
  funding: 'prepaid-key' | 'metered-key',
  source: 'store' | 'env' | null,
  note?: string,
  tiers?: Partial<Record<ModelTier, string>>,
  keyNames?: readonly string[],
): AccountRow {
  return {
    id,
    label,
    funding,
    providerId: id,
    keySource: source,
    ...(keyNames !== undefined ? { keyNames } : {}),
    state: source !== null ? 'key-present' : 'signed-out',
    ...(source !== null ? { plan: source === 'store' ? 'key saved in Senka' : 'key from the environment' } : {}),
    ...(ladder(tiers).length > 0 ? { models: ladder(tiers) } : {}),
    canSignIn: false,
    canSignOut: false,
    ...(note !== undefined ? { note } : {}),
  };
}

/** Build one row from a spec and the state that was read for it. */
export function toRow(
  spec: ToolSpec,
  st: AccountState,
  /**
   * The ladder this subscription reaches, when the registry knows one.
   *
   * Passed in rather than looked up here, because the account ids and the
   * provider ids are two different vocabularies -- `claude-code` the signed-in
   * tool versus `claude` the provider -- and resolving that in two places is
   * how they drift.
   */
  tiers?: Partial<Record<ModelTier, string>>,
): AccountRow {
  const installed = st.state !== 'not-installed';
  return {
    id: spec.id,
    label: spec.label,
    funding: spec.funding,
    state: st.state,
    ...(ladder(tiers).length > 0 ? { models: ladder(tiers) } : {}),
    ...('who' in st && st.who !== undefined ? { who: st.who } : {}),
    ...('plan' in st && st.plan !== undefined ? { plan: st.plan } : {}),
    ...('org' in st && st.org !== undefined ? { org: st.org } : {}),
    ...('why' in st ? { why: st.why } : {}),
    ...(spec.signInCommand !== undefined ? { signInCommand: spec.signInCommand } : {}),
    ...(spec.signOutCommand !== undefined ? { signOutCommand: spec.signOutCommand } : {}),
    // A missing tool cannot be signed into, whatever the spec says.
    canSignIn: installed && spec.canSignIn,
    canSignOut: installed && spec.canSignOut && st.state === 'signed-in',
    ...(spec.note !== undefined ? { note: spec.note } : {}),
  };
}

export interface ReadOptions {
  readonly home?: string;
  /** Which system's tool layout to read. Injected by tests that build one; default: this machine. */
  readonly platform?: NodeJS.Platform;
  /** Injected by tests. Defaults to the real spawn. */
  readonly run?: (argv: readonly string[]) => Promise<Ran>;
  /** Which store key names exist. Names only -- values never enter here. */
  readonly keyNames?: readonly string[];
  /**
   * The provider registry, so each row can say which models it reaches.
   *
   * Passed in rather than imported: the daemon's registry is editable at
   * runtime, and a module that imported the compiled-in list would show a
   * ladder that no longer matches what the daemon would actually call.
   */
  readonly providers?: readonly ProviderConfig[];
  /**
   * Whether a name is ALSO satisfied by the environment.
   *
   * Injected rather than read here so this module never touches `process.env`
   * itself: the daemon already owns that question through `resolveKeySource`,
   * and two answers to it would drift.
   */
  readonly inEnv?: (name: string) => boolean;
  /**
   * Providers switched off in the overlay. They are not in `providers` --
   * nothing may route to them -- but their rows must still be drawn, or one
   * press of Off leaves no way back to On.
   */
  readonly retired?: readonly { readonly id: string; readonly label: string; readonly keyEnv: readonly string[] }[];
}

/**
 * Read every row.
 *
 * NOT CACHED, deliberately. The owner signs in and out in his own terminal
 * while the daemon runs, so a cached row is wrong exactly when it matters.
 * Three short-lived processes per screen open is the cheaper mistake.
 */
export async function readAccounts(opts: ReadOptions = {}): Promise<readonly AccountRow[]> {
  const home = opts.home ?? homedir();
  const exec = opts.run ?? ((argv: readonly string[]) => run(argv));
  const specs = catalogue(home, opts.platform);
  const rows: AccountRow[] = [];

  for (const spec of specs) {
    // Each row is read INSIDE its own try. One tool failing must not empty the
    // screen: measured 2026-09-21 with a throwing runner, a single rejection
    // took the whole response down, so a signed-in Claude and Codex became
    // "Senka is not answering" because a third tool misbehaved. The owner then
    // has no way to tell a broken tool from a broken daemon.
    //
    // The caught error is DISCARDED, never carried into `why`: it may quote
    // whatever a credential tool printed.
    try {
      if (!existsSync(spec.bin)) {
        rows.push(toRow(spec, { state: 'not-installed' }, tiersFor(spec.id, opts.providers)));
        continue;
      }

      if (spec.id === 'claude-code') {
        rows.push(toRow(spec, readClaudeStatus(await exec([spec.bin, 'auth', 'status'])), tiersFor(spec.id, opts.providers)));
        continue;
      }
      if (spec.id === 'codex') {
        rows.push(toRow(spec, readCodexStatus(await exec([process.execPath, spec.bin, 'login', 'status'])), tiersFor(spec.id, opts.providers)));
        continue;
      }
      rows.push(toRow(spec, geminiState(await exec([spec.bin, 'models'])), tiersFor(spec.id, opts.providers)));
    } catch {
      // `failed`, not `unreadable`: nothing was parsed here. What lands in
      // this catch is existsSync throwing on EACCES, EMFILE, or an OOM in the
      // runner -- the tool answered nothing at all, and pointing the owner at
      // a version mismatch would send him to upgrade over a permissions fault.
      rows.push(toRow(spec, { state: 'broken', why: WHY.failed }, tiersFor(spec.id, opts.providers)));
    }
  }

  // Key-backed providers. `keyNames` is a list of NAMES; no value is read,
  // here or anywhere upstream.
  const names = opts.keyNames ?? [];
  const inEnv = opts.inEnv ?? (() => false);
  const sourceOf = (name: string): 'store' | 'env' | null =>
    names.includes(name) ? 'store' : inEnv(name) ? 'env' : null;

  /**
   * Every key-backed provider, from the REGISTRY rather than by hand.
   *
   * Kimi used to be written out here as a single literal, so DeepSeek -- which
   * has a key on this machine and answers -- never appeared on the screen at
   * all. A list that is maintained by remembering to add to it is a list that
   * silently omits whatever nobody remembered.
   */
  for (const cfg of opts.providers ?? []) {
    // The CLIs above already covered these vendors as accounts. A provider that
    // is reachable both ways belongs in the account row, not twice.
    if (cfg.id === 'claude' || cfg.id === 'gpt' || cfg.id === 'gemini') continue;

    const source = cfg.keyEnv.map(sourceOf).find((s) => s !== null) ?? null;
    rows.push(
      keyRow(
        cfg.id,
        cfg.label,
        FUNDING[cfg.id] ?? 'metered-key',
        source,
        NOTES[cfg.id],
        cfg.tiers,
        cfg.keyEnv,
      ),
    );
  }

  const retired = opts.retired ?? [];
  for (const r of retired) {
    if (r.id === 'claude' || r.id === 'gpt' || r.id === 'gemini') continue;
    const source = r.keyEnv.map(sourceOf).find((s) => s !== null) ?? null;
    rows.push({
      ...keyRow(r.id, r.label, FUNDING[r.id] ?? 'metered-key', source, NOTES[r.id], undefined, r.keyEnv),
      enabled: false,
    });
  }

  // Each signed-in tool names the provider whose models it runs, so the
  // panel's tier pickers know which ladder to list and change -- and says
  // when that provider is switched off.
  const withRuns = (r: AccountRow): AccountRow => {
    const cfg = opts.providers?.find((p) => p.id === r.providerId);
    return cfg === undefined || r.enabled === false ? r : { ...r, runs: runsFor(cfg), fresh: freshFor(cfg.id) };
  };
  return rows.map((r) => {
    const providerId = PROVIDER_FOR[r.id];
    if (providerId === undefined) return withRuns(r);
    if (opts.providers?.some((p) => p.id === providerId) === true) return withRuns({ ...r, providerId });
    if (retired.some((x) => x.id === providerId)) return { ...r, providerId, enabled: false };
    return r;
  });
}

/** What each level resolves to, exactly as a turn would resolve it. */
export function runsFor(cfg: ProviderConfig): Partial<Record<ModelTier, string | null>> {
  const out: Partial<Record<ModelTier, string | null>> = {};
  for (const t of TIER_ORDER) out[t] = modelFor(cfg, t);
  return out;
}
