/**
 * Policy: the single gate every tool call passes through.
 *
 * This is the reason the daemon exists. Measured 2026-09-17 on this machine,
 * the existing guard layer is not a boundary:
 *
 *   - `~/.claude/settings.json` matchers are `Read|Bash|PowerShell` -- the names
 *     of ONE vendor's tools. Codex and the HTTP tool-loops never reach them.
 *   - Three one-command escapes all succeeded in a disposable repo on git 2.54:
 *     setting core.hooksPath to an empty dir via `git -c`, passing --no-verify,
 *     and `git config --unset core.hooksPath`.
 *   - `deny-unqueued-merge.ps1:285` matches only merge|pull|rebase; a direct
 *     `git update-ref refs/heads/development` is never inspected.
 *
 * A hook asks the worker to behave. This module does not ask: the model emits a
 * tool-call REQUEST, and the daemon decides whether to execute it. The model has
 * no hands of its own, so there is nothing to bypass. That property must be
 * preserved by every future tool -- the moment a tool hands a worker a raw shell
 * with an unchecked command string, this file becomes decoration.
 */

import { resolve, relative, isAbsolute, sep, join } from 'node:path';
import { homedir } from 'node:os';
import { createHash } from 'node:crypto';
import { mayAttachTo, riskyAction, type ChromeSettings } from './chrome-attach-policy.ts';
import type { HookConfig, HookVerdict } from './hooks.ts';
import type { RunOptions } from './proc.ts';
import type { ResultSchema } from './playbook-result.ts';
import type { CheckpointSink } from './checkpoints.ts';
import { decideBrowser } from './browser-policy.ts';
import { reachesInto, storeHits, type StoreOptions } from './outside-paths.ts';
import { realPath } from './path-key.ts';
import { copilotLookupTargets } from './copilot-scope.ts';
import { copilotToolAllowed } from './copilot-tools.ts';
import { spendBudgetVerdict } from './spend-budget.ts';

export type Decision =
  | { readonly kind: 'allow' }
  | { readonly kind: 'deny'; readonly reason: string }
  | { readonly kind: 'ask'; readonly reason: string; readonly fingerprint: string };

export interface ToolCall {
  readonly tool: string;
  readonly input: Readonly<Record<string, unknown>>;
}

/** One desktop action, with the screen around it, for the trail the switch keeps. */
export interface DesktopAuditEntry {
  readonly tool: string;
  readonly input: Readonly<Record<string, unknown>>;
  readonly ok: boolean;
  readonly detail: string;
  /** PNG, base64; absent when the screenshot itself failed. */
  readonly before?: string;
  readonly after?: string;
}

export interface DesktopAudit {
  /** Asked per call: the trail is kept only while the switch is on. */
  readonly active: () => boolean;
  readonly record: (e: DesktopAuditEntry) => Promise<void>;
}

export interface PolicyContext {
  /** Absolute path of the folder this session writes to, and where relative paths and the shell start. */
  readonly workDir: string;
  /**
   * Called before every file write with what the file held, so the turn can be
   * rewound (checkpoints.ts). Absent where nothing is rewindable -- fan-out
   * lanes, delegates in their own worktrees. When present and it throws, the
   * write is refused.
   */
  readonly checkpoint?: CheckpointSink;
  /**
   * Where the session works NOW, asked at every call.
   *
   * A session that moves into a git worktree mid-turn must write there from
   * the very next call: with the folder fixed at the start of the turn, the
   * model was fenced out of the worktree it had just made, and a relative
   * `src/x.ts` resolved into the SHARED checkout other sessions are working
   * in. The agent loop resolves this into `workDir` per call; `decide()`
   * itself only ever sees the string, so it stays pure.
   *
   * Owned by the daemon. It only ever answers the session's own folder or a
   * worktree git lists for that repository -- nothing a worker writes into a
   * file can move it.
   */
  readonly workRoot?: () => string;
  /**
   * Set when `workRoot` could not answer for this call. Every change is then
   * refused -- the fallback folder is the session origin, which after a move
   * is the shared checkout. Reads still pass.
   */
  readonly workRootError?: string;
  /**
   * Resolves once any move into a worktree that is still being confirmed has
   * settled. The loop awaits it before each call: confirming a move asks git,
   * and a model fast enough to issue its next write in between would
   * otherwise write in the folder it just left.
   */
  readonly workRootSettled?: () => Promise<void>;
  /**
   * Asked before a call that may change the tree. When the session is still in
   * a repository's MAIN checkout and other sessions' uncommitted files are
   * there, the daemon makes the session its own worktree and moves it in, and
   * answers a note for the model; otherwise null. Owned by the daemon, like
   * `workRoot`: nothing the model writes can trigger or skip it.
   */
  readonly isolateBeforeWrite?: () => Promise<string | null>;
  /**
   * When true, a write or edit is PROPOSED rather than applied: the tool returns
   * the before/after text and the daemon holds it until a human accepts. Used by
   * the editor extension, which shows a real diff.
   *
   * Deliberately part of the context the daemon owns, not a tool argument -- the
   * model writes the arguments, and a model able to turn review off is a model
   * that will eventually turn it off.
   */
  readonly reviewWrites?: boolean;
  /**
   * Paths, relative to workDir, this session declared as its scope. Empty means
   * the whole worktree. Never widened by a worker: the daemon holds this value,
   * and it is deliberately NOT read from a file inside workDir -- a scope file
   * living where the worker can write is a scope the worker can widen, which is
   * the gap Fable flagged in SESSION.md during the 2026-09-17 review.
   */
  readonly scope: readonly string[];
  /**
   * The other repositories this task works in (the session's recorded `repo`
   * worktrees), for the worker's prompt only (agent-loop.ts multiRepoRule).
   * Not a fence: every folder is open to writes (owner, 2026-11-23).
   */
  readonly taskRepos?: () => readonly string[];
  /**
   * The secret stores a delete, move or overwrite may never take (beside the
   * owner's `~/.claude/secrets`, always included): Senka's own key file and push
   * key, under its state root. Daemon-owned like every field here.
   */
  readonly secretStores?: readonly string[];
  /**
   * The owner's one place for saved files (downloads.ts): `root` is
   * <senka>/downloads, `dir` this session's folder in it today. Daemon-owned
   * like `workRoot`. Writes under `root` are not held to `scope`, which names
   * repository files.
   */
  readonly downloads?: { readonly root: string; readonly dir: () => Promise<string>; /** Every day's folder of this session (downloads.ts sessionDirs). */ readonly dirs?: () => Promise<readonly string[]> };
  /**
   * Fingerprints the human has explicitly approved. Held by the daemon and passed
   * in here -- deliberately NOT read from the tool input, because the model writes
   * the input and would then be able to approve itself.
   */
  readonly approved?: ReadonlySet<string>;
  /**
   * Let a `schedule` change through without asking. (It once also covered the
   * RECOVERABLE git list -- reset --hard, stash, clean -f -- which no longer
   * asks at all: owner, 2026-11-23, "ograda samo na tajne".)
   *
   * The owner's request, 2026-09-19: "ne moram 50 puta da kliknem na svako
   * odobrenje nešto što ne čitam". Measured before building it -- every prompt
   * they were clicking was destruction, and the recoverable kind was nearly all
   * of it. A prompt answered the same way every time is not a safeguard; it is a
   * reflex being trained, and it makes the rare prompt that matters invisible.
   *
   * This NEVER moves IRREVERSIBLE. Losing uncommitted edits costs an hour;
   * losing rows costs them forever, and the owner's own rule says so. A flag
   * that quietly covered both would be the abstraction collapsing a distinction
   * the owner deliberately drew.
   *
   * Owned by the daemon, like every other field here: a worker that could set it
   * would be a worker that approves itself.
   */
  readonly autoApprove?: boolean;
  /**
   * Plan mode: the worker may look, and may not touch.
   *
   * Every tool that changes anything is REFUSED -- writes, edits, the shell,
   * merges, and any MCP tool that is not plainly read-only. Reading, listing,
   * searching, fetching and the step list all pass.
   *
   * Enforced here rather than asked for in the prompt, for the reason the rest
   * of this module exists: a model told to only propose will, on a long enough
   * task, decide the change is small enough to just make. The distinction
   * between advice and a rule is that one of them is checked.
   *
   * Deliberately NOT inferred from `reviewWrites`. That holds a write until a
   * human accepts it -- which is a different thing from not writing: the model
   * still ran the shell, still merged, and the diff already exists. Collapsing
   * the two would be the abstraction joining two things the person separated.
   *
   * Owned by the daemon, like every field here. A worker able to leave plan
   * mode is a worker not in plan mode.
   */
  readonly planOnly?: boolean;
  /** Told when a successful `gh pr create` printed its pull request: the session is linked to it (github-ref.ts). */
  readonly githubLink?: (link: { readonly repo: string; readonly number: number }) => void | Promise<void>;
  /** The Playbook's result format this session was opened with: `done` must give `result` in it. */
  readonly resultSchema?: ResultSchema;
  /**
   * A finish condition the daemon measures for the whole run (TODO max: entries left, todo-file.ts).
   * null: the run may finish. sendBack: `text` goes back to the worker instead of the ending;
   * otherwise the run is let go and `text` is said as an error. The gate bounds itself.
   */
  readonly finishGate?: () => Promise<{ readonly sendBack: boolean; readonly text: string } | null>;
  /**
   * Whether this turn runs for someone who is not the owner: only then false,
   * from a verified id carried by the request (plan item 3.5/3.2) -- never
   * from the model. When false, `bash`/`powershell`/`bg_start` and every
   * `mcp__*` tool call are REFUSED: the turn still gets the app's chat
   * context, but the owner's machine and the app's paid actions stay the
   * owner's.
   */
  readonly shell?: boolean;
  /**
   * A Copilot turn (send()'s kind 'copilot'), set by the daemon from the
   * turn's kind -- never by the model. Only copilot-tools.ts's allow-list
   * runs: no shell, no writes, no git, no delegate, whoever's turn it is.
   */
  readonly copilot?: boolean;
  /**
   * A light mode's allow-list (light-modes.ts LIGHT_TOOLS), set by the daemon: every
   * other tool -- MCP ones included -- is refused, and the loop offers only these.
   */
  readonly onlyTools?: ReadonlySet<string>;
  /**
   * A Copilot turn's spend gate, set by the daemon: calls that spend on `server` run only
   * when `confirmed` -- the turn came from Senka's door with a price the person confirmed.
   */
  readonly copilotSpend?: { readonly server: string };
  /**
   * How long a shell command may run before its whole process tree is killed.
   * Absent uses DEFAULT_BASH_TIMEOUT_MS; zero or less means no limit.
   *
   * Owned by the daemon for the same reason as `planOnly`: a model able to
   * raise its own ceiling is a model with no ceiling.
   */
  readonly bashTimeoutMs?: number;
  /** Takes a shell command still running at that limit into the background instead of the kill. The loop sets it where bg tools are offered. */
  readonly handOver?: RunOptions['handOver'];
  /**
   * Set by the daemon on a session that works with the Stvorio Copilot
   * File reads stay in this session's work and download folders, plus the
   * places named by the owner. The shared daemon state is outside that scope.
   *
   * `stateOnly` is the owner's own turn (owner, 2026-11-22: "mozak ne traži
   * dozvolu da upotrebi ruke" -- 22 refusals on the fence's first day). The
   * owner and the app account are one person, so nothing of the app and
   * nothing on this computer is fenced except Senka's own storage: `stateRoot`
   * minus `own`, this session's places in it. Anyone else keeps the whole fence.
   * `appOpen`: the app account itself is not fenced -- every owner's turn, the
   * room's included, whose FILES stay fenced (it reads other people's text).
   */
  readonly readFence?: {
    readonly stateOnly?: boolean;
    readonly appOpen?: boolean;
    readonly own?: readonly string[];
    readonly named: readonly string[];
    readonly active?: () => boolean;
    readonly stateRoot?: string;
    readonly downloads?: string;
    readonly server?: string;
    readonly urls?: ReadonlySet<string>;
    readonly canSelectProject?: (projectId: string) => boolean;
    readonly canLookUp?: (target: string, tool: string) => boolean;
    readonly roomProject?: string;
  };
  /**
   * Lines the owner's shell profile prints on EVERY command (shell-noise.ts),
   * stripped from bash output before the model sees it. Measured by the
   * daemon, never by the worker: a model able to set it could hide any line
   * of any command's output from itself.
   */
  readonly shellNoise?: readonly string[];
  /**
   * The desktop switch (Phase 3): when it answers true, the desktop hands run
   * without asking. A FUNCTION, asked at every call, not a value copied at the
   * start of a turn -- so pressing the button off stops the very next click
   * rather than the next turn. On by default since 2026-10-11.
   *
   * It covers DESKTOP_TOOLS only. Irreversible destruction and secret reads
   * keep asking or refusing whatever it says -- the owner's boundary.
   * Owned by the daemon, like every field here.
   */
  readonly desktopAuto?: () => boolean;
  /**
   * Whether this session's worker has clicked or typed unattended during the
   * turn now running. While it has, an irreversible action is REFUSED rather
   * than asked: the question would be answered on a screen the worker is
   * clicking. Before it has, the switch being on changes nothing about
   * deletes -- they ask as always. Asked per call; a throw counts as live.
   */
  readonly desktopHandsLive?: () => boolean;
  /**
   * Called when a shell command drives the mouse or keyboard itself
   * (tools.ts SCRIPTED_INPUT): from then on this turn's hands count as live,
   * as after a `click`.
   */
  readonly markDesktopHands?: () => void;
  /**
   * Where a desktop action taken under the switch is recorded, with the
   * screen before and after. Present only while the daemon wants the trail.
   */
  readonly desktopAudit?: DesktopAudit;
  /**
   * The owner's own checks, run after the decision below and able only to
   * TIGHTEN it. See hooks.ts: a hook cannot turn a refusal into permission,
   * so a broken one stops work rather than letting something through.
   *
   * Carried here but NOT consulted by `decide()`, which is synchronous and
   * must stay so -- it is the one function every reader of this module has to
   * be able to follow end to end, and hooks are processes. `execute()` runs
   * them, immediately after this decision and immediately before the effect.
   *
   * The import is type-only, so this does not make policy.ts depend on
   * hooks.ts at runtime; hooks.ts imports types from here in the same way.
   */
  readonly hooks?: readonly HookConfig[];
  /** Named in what a hook is told, so a check can be session-aware. */
  readonly sessionId?: string;
  /**
   * Told about every hook verdict, including the allows, so the daemon can
   * record that a check RAN. Without it, a hook filtered out by a typo in its
   * `tools` list is indistinguishable from one that ran and abstained.
   */
  readonly onHookVerdict?: (v: HookVerdict) => void;
  /**
   * The commit-time proof gate (commit-gate.ts). Absent means ON, using the
   * canonical `~/.claude/hooks/deny-unproven-commit.ps1`; a path substitutes
   * another script; `false` turns it off for a caller that has no proof to
   * offer, such as a test building a throwaway repository.
   */
  readonly commitGate?: string | false;
  /**
   * The built-in browser may open this machine and its LAN (browser-policy.ts).
   * Owner turns only; absent means no. Owned by the daemon, like every field.
   */
  readonly browserPrivateNetwork?: boolean;
  /** The live tab and last snapshot, supplied by Chrome dispatch, never by tool arguments. */
  readonly chrome?: {
    readonly settings: ChromeSettings;
    readonly url?: string;
    readonly ref?: { readonly text: string; readonly fieldType: string; readonly href?: string; readonly submits: boolean };
    readonly approval?: string;
  };
}

/**
 * Tools that cannot change anything, and so survive plan mode.
 *
 * An ALLOW-list, never a deny-list. A deny-list is wrong the moment a tool is
 * added -- and it fails OPEN, letting the new tool write while plan mode
 * claims to be on. This way a tool nobody classified is simply refused, and
 * the refusal names itself.
 *
 * These are BUILT-IN names only, and no MCP tool can collide with one: every
 * MCP tool is exposed as `mcp__<server>__<tool>` (src/mcp.ts), so a server
 * offering its own `read` arrives here as `mcp__thatserver__read` and is
 * refused. Which is right -- what another process does with a call named
 * "read" is that process's business, and plan mode would be guessing.
 */
const READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  'read',
  'read_many',
  'list',
  'grep',
  'glob',
  'fetch',
  // Shows a picture or a clip's stills to the model; reads one file or url (media.ts viewMedia).
  'view_media',
  // Runs the repository's own compiler and linter and reports; writes no
  // file in the work folder beyond the build info its own `tsc -b` writes
  // (diagnostics.ts). Plan mode needs it most: checking is looking.
  'diagnostics',
  // Both only read the public web -- see research.ts. Offered in plan mode for
  // the same reason `fetch` is: looking things up is not a change.
  'web_search',
  'research',
  // The step list touches nothing on the machine, and proposing IS the work in
  // plan mode -- refusing it would leave the model unable to say what it found.
  'plan',
  // Ending the turn is how a proposal gets delivered.
  'done',
  // Published pages (pages.ts): listing reads the page store, nothing else.
  'list_pages',
  // The house design brief for pages: a fixed text, read from the repo.
  'page_design',
  // Reads a skill's text from the index already built for this turn; never
  // touches disk beyond that read. `create_skill` is NOT here -- it writes.
  'skill',
  // Background processes (background.ts): reading and waiting on one changes
  // nothing. Starting, stopping and watching are NOT here.
  'bg_output',
  'bg_list',
  'bg_wait',
  // The built-in browser's looking tools (browser-policy.ts BROWSER_READ_TOOLS).
  'browser_open',
  'browser_snapshot',
  'browser_screenshot',
  'browser_console',
  'chrome_tabs',
  'chrome_snapshot',
]);

/**
 * A call that only looks although its tool can also write: `page_data` with
 * action "get". Judged on the input, so "set" and "merge" stay refused in plan mode.
 */
function readOnlyCall(call: ToolCall): boolean {
  return READ_ONLY_TOOLS.has(call.tool) || (call.tool === 'page_data' && call.input['action'] === 'get');
}

/**
 * The desktop hands (src/desktop.ts). They act on the person's real screen, so
 * every one of them ASKS, and none is in READ_ONLY_TOOLS: a click changes
 * state, and even a screenshot or a window list can carry what is on screen
 * -- a password manager, a mail subject -- into a model's context. They are
 * the owner's to allow, per call, until the session switch (Phase 3) says
 * otherwise.
 */
export const DESKTOP_TOOLS: ReadonlySet<string> = new Set([
  'screenshot',
  'click',
  'mouse_move',
  'type',
  'key',
  'scroll',
  'list_windows',
  'focus_window',
]);

/**
 * The desktop tools that only LOOK. One yes covers them for the rest of the
 * session: approval is recorded under DESKTOP_LOOK_FINGERPRINT rather than per
 * call, because two screenshots differ in nothing a person could weigh, and
 * the sessions on 2026-09-25 each stopped on one until morning. Everything
 * that ACTS (click, type, key...) still asks per call.
 */
const DESKTOP_LOOK: ReadonlySet<string> = new Set(['screenshot', 'list_windows']);
export const DESKTOP_LOOK_FINGERPRINT = 'desktop:look';

/**
 * Why a boundary hit is REFUSED while the worker is clicking unattended,
 * rather than asked. The question would be answered by clicking Allow on this
 * machine's screen -- which the worker, holding the mouse, can click itself.
 * So the turn ends first, or the person turns the switch off; then the
 * question is theirs again.
 */
const DESKTOP_BOUNDARY =
  'This turn is using the mouse and keyboard, so this cannot be approved from the screen the worker controls. Finish the turn with done and say what needs approving, or ask the person to turn desktop control off, then try again';

/** What the person is asked, in words about the effect rather than the call. */
function desktopReason(call: ToolCall): string {
  const i = call.input;
  const at = typeof i['x'] === 'number' && typeof i['y'] === 'number' ? ` at (${i['x']}, ${i['y']})` : '';
  switch (call.tool) {
    case 'screenshot':
      return 'desktop: take a screenshot (whatever is on screen goes to the model)';
    case 'list_windows':
      return 'desktop: read the titles of open windows';
    case 'click':
      return `desktop: ${i['double'] === true ? 'double-' : ''}click${at}`;
    case 'mouse_move':
      return `desktop: move the pointer${at}`;
    case 'type': {
      // The WHOLE text, never cut: a newline presses Enter, so a hidden tail
      // like "\nsome-command\n" would run in a terminal the person approved
      // without seeing. JSON escaping makes each newline visible as \n.
      const t = typeof i['text'] === 'string' ? (i['text'] as string) : '';
      const enters = (t.match(/\n/g) ?? []).length;
      return `desktop: type ${JSON.stringify(t)} (${t.length} characters${enters > 0 ? `, presses Enter ${enters}x` : ''})`;
    }
    case 'key':
      return `desktop: press ${String(i['combo'])}`;
    case 'scroll':
      return `desktop: scroll${at}`;
    case 'focus_window':
      return `desktop: bring "${String(i['title'])}" to the front`;
    default:
      return `desktop: ${call.tool}`;
  }
}

/*
 * The three groups a shell or MCP call falls into (the owner's choice,
 * 2026-11-23: "ostavimo ogradu samo na tajne"):
 *
 *   1. Never asks -- reading, writing and deleting anywhere on this computer,
 *      in any repository, in the vault, in Senka's sessions; reset --hard,
 *      stash, clean. A question here is a false alarm.
 *   2. Asks -- SQL that removes rows (DROP, DELETE FROM, TRUNCATE through a
 *      database client). Production itself is not a pattern here: it moves only
 *      through the owner's `ship it` chain and the deploy scripts' own guards.
 *   3. Denied, never askable -- the secrets (SECRET_PATTERNS read or printed,
 *      a store deleted, moved or overwritten: outside-paths.ts storeHits), and
 *      the delivery rules the owner kept: GIT_FORBIDDEN (force push,
 *      update-ref, --no-verify, hooks off, merge outside the queue) and
 *      BROAD_STAGING.
 */

/**
 * Files never read, whatever the tool or the worker. Reading a value pulls it
 * into a model's context, a transcript on disk, and over the network -- the
 * encryption on the vault protects a stolen disk, not this path.
 *
 * Mirrors the intent of ~/.claude/hooks/deny-secret-reads.ps1, but applies to
 * EVERY worker rather than to one vendor's tool names.
 */
const SECRET_PATTERNS: readonly RegExp[] = [
  // Anchored on a boundary rather than start-of-string: these run against BOTH a
  // bare path and a full command line, and `cat .env.local` has a space in front
  // of the dot. Requiring `^` silently allowed that -- caught by the tests.
  // `.env.example` / `.sample` / `.template` hold names, never values (.gitignore keeps them too).
  /(^|[\s"'\\/])\.env($|\.(?!(?:example|sample|template)\b)|[\s"'])/i,
  /vault\.dpapi\.json/i,
  /(^|[\s"'\\/])secrets[\\/]/i,
  /\.pem($|[\s"'])|\.key($|[\s"'])|id_rsa|id_ed25519/i,
  // Senka's OWN credential store, the one file here that holds key values. The
  // daemon reads it directly, in process, through src/keys.ts -- a worker never
  // may, and this is what makes that true rather than merely intended. The
  // ciphertext is useless without the DPAPI-wrapped data key, but a worker that
  // can read it can also delete or corrupt it, and exfiltrating a blob to be
  // opened later on the same account is not a risk worth leaving open.
  // `keys*` rather than the exact name so a future rotation file or backup
  // written beside it is covered the day it appears, not the day it leaks.
  /(^|[\s"'\\/])state[\\/]keys[^\s"']*/i,
  /keys\.enc\.json/i,
  // Project references enter the model through the daemon's scoped loader.
  /(^|[\s"'\\/])project-knowledge\.store([\\/]|$|[\s"'])/i,
  // The Web Push signing key (push.ts). A worker holding it could send the
  // owner's phone notifications that look like Senka's own.
  /(^|[\s"'\\/])state[\\/]push([\\/]|$|[\s"'])/i,
  /vapid\.json/i,
  // Which phones may open this Senka (phone-door.ts), and what signs its saved files' addresses (downloads.ts).
  /(^|[\s"'\\/])state[\\/](?:phones\.json|file-key)/i,
  // The Senka window's own browser profile (app/main.js). The chat column is
  // signed in there, so this storage holds that account's session: a worker
  // that reads it holds the account. The folder name alone is not matched --
  // "senka-app/0.1.0" is also how the window names itself in a user agent.
  /(^|[\s"'\\/])senka-app(-\d+)?[\\/](Partitions|Local Storage|Session Storage|IndexedDB|Network|Cookies)/i,
  // A Senka export: every key, sealed by a passphrase a worker must never get to try.
  /\.senka(["'\s]|$)/i,
  /import-backup-/i,
];

/**
 * Git subcommands that move a protected ref or skip verification. `update-ref`
 * is here because the existing text guard omits it and a direct ref write is the
 * quietest way to move `development`.
 */
const GIT_FORBIDDEN: readonly { readonly re: RegExp; readonly why: string }[] = [
  { re: /\bupdate-ref\b/, why: 'git update-ref moves a ref behind the orchestrator' },
  // `-n` means --no-verify only to `git commit`. Matched anywhere in a line that
  // mentions git, it refused `git log -n 5` and `git status; grep -n x` -- a
  // worker on 2026-09-25 stopped combining its reads to get past it.
  {
    re: /--no-verify|\bcommit\b[^|;&\n]*\s-[a-zA-Z]*n[a-zA-Z]*(?=\s|$)/,
    why: '--no-verify skips the proof gate',
  },
  { re: /-c\s+core\.hooksPath|GIT_CONFIG_/, why: 'overriding git config disables the hooks' },
  { re: /\bconfig\s+(--\w+\s+)*--unset\b/, why: 'unsetting git config disables the hooks' },
  { re: /\bpush\b[^|;&]*--force(?!-with-lease)/, why: 'force push discards history' },
  // `\b(merge|...)\b` also matches inside `merge-base` and `merge-tree`, which
  // are the read-only commands the orchestrator itself uses to plan and to prove
  // (`merge-base --is-ancestor` IS the proof). The trailing `(?![-\w])` keeps
  // them out; the lookahead keeps conflict resolution available.
  // Only as git's SUBCOMMAND (after `git` and its global options such as
  // `-C path`, `-c k=v`, `--no-pager`): matched as a bare word it refused
  // `git add src/session-merge.ts` and grep patterns on 2026-12-04. Options whose
  // value is a separate word are named (a generic "option + word" would refuse
  // `git --no-pager add merge`); a quoted subcommand is still the subcommand.
  {
    re: /\bgit(?:\.exe)?(?:\s+(?:(?:-[Cc]|--(?:git-dir|work-tree|namespace|super-prefix|config-env|attr-source))\s+(?:"[^"]*"|'[^']*'|\S+)|--?[\w-]+(?:=\S+)?))*\s+(["']?)(?:merge|pull|rebase)\1(?![-\w])(?!\s+--(abort|continue|quit|skip)(?![-\w]))/,
    // Naming the alternative matters: a refusal with no way forward makes a
    // model try to route around it, which is the behaviour this gate exists to
    // prevent. submit_merge hands the branch to the same orchestrator.
    // submit_merge only ever merges into the integration branch. Measured
    // 2026-10-28 (Stvorio ship/seedance-refvideo-cdn): a model refused here
    // on `mq.ps1 merge -Target main` took the hint and sent its main-built
    // ship branch into development, where it stopped on conflicts.
    why:
      'merges go through the orchestrator. Use the submit_merge tool instead of git merge -- it merges into the integration branch (development) only. ' +
      'Production is never merged from a session: a branch made from main for production waits for the owner\'s Ship it; do not send it to submit_merge',
  },
];

/**
 * One logical line per statement: bash `\`, PowerShell backtick and cmd `^`
 * at a line end continue the command. Without this a flag moved to the next
 * line would escape RECURSIVE_DELETE, which stops at newlines.
 */
export function joinContinuations(cmd: string): string {
  return cmd.replace(/[\\`^][ \t]*\r?\n/g, ' ');
}

/**
 * SQL that removes rows, recognised by its SHAPE: the keyword AND the name of
 * what it acts on. The bare word is not enough.
 *
 * Measured 2026-10-16: `/\btruncate\b/i` stopped a read --
 * `git show main:x.sql | grep -niE 'drop|truncate|delete|update '` -- and the
 * owner was asked to approve "truncating a table" for a grep. The same week
 * `grep -n "...\|delete from" src/policy.test.ts` asked as "deleting rows".
 * In both the word is followed by `|`, `"` or `\`, never by a table name.
 *
 * Quoting is deliberately NOT what decides: `psql -c "TRUNCATE users"` is
 * quoted too, and runs. So nothing inside quotes is exempt -- what is told
 * apart is a word in a search pattern from a statement with a target. A search
 * for the whole statement (`rg 'DELETE FROM users'`) still asks; that is the
 * safe side of the line, and rare.
 */
const SQL_TARGET = String.raw`(?:only\s+)?(?:if\s+exists\s+)?["\x60\[]?[a-z_]`;
const DELETE_ROWS = new RegExp(String.raw`\bdelete\s+from\s+${SQL_TARGET}`, 'i');
const TRUNCATE_SQL = new RegExp(String.raw`\btruncate\s+(?:table\s+)?${SQL_TARGET}`, 'i');
/** A shell command reaches a database only through a client; the same words in grep/echo/git show are text. */
// A single git grep with a literal pattern and plain pathspecs cannot run SQL.
const GIT_LITERAL_SEARCH = /^git[ \t]+grep(?:[ \t]+-(?:n|E|F))*[ \t]+'[^'\r\n]*'[ \t]+--(?:[ \t]+[\w./-]+)+[ \t]*$/;
const SQL_CLIENT = /\b(psql|supabase|sqlite3?|mysql|mariadb|sqlcmd|pg_\w+|mongosh|redis-cli|invoke-sqlcmd)\b|\bdb\s+(query|push|reset|execute)\b|\/rest\/v1\/|\bexecute_sql\b/i;

/**
 * SQL that removes rows asks, always -- the owner kept this one question
 * (2026-11-23) when every file and folder delete stopped asking: "Obrisan
 * podatak — ničim". `autoApprove` does not move it.
 */
const IRREVERSIBLE: readonly { readonly re: RegExp; readonly why: string }[] = [
  { re: /\bdrop\s+(table|database|schema)\b/i, why: 'dropping a database object' },
  { re: DELETE_ROWS, why: 'deleting rows' },
  { re: TRUNCATE_SQL, why: 'truncating a table' },
];

/**
 * What the owner is shown when SQL asks: the command itself and the folder it
 * would run in (owner, 2026-10-13: "ja realno nemam pojma šta odobravam").
 */
function askDetail(re: RegExp, text: string, workDir: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  const shown = flat.length > 300 ? `${flat.slice(0, 300)}…` : flat;
  // The part that tripped the check, so the card can say WHICH words stopped the work (stop-card.ts triggerOf).
  const hit = re.exec(flat)?.[0];
  const matched = hit !== undefined ? ` -- matched \`${hit.trim().slice(0, 80)}\`` : '';
  return `: \`${shown}\` in ${workDir}${matched}`;
}

/** Broad staging: the exact mechanism by which another session's work is stolen. */
// `-[a-zA-Z]*a\b` misses `-am`, because the `a` is not last -- and `git commit
// -am x` is the single most common spelling of the thing being forbidden. The
// flag cluster is matched as a whole, then tested for an `a` anywhere inside it.
const BROAD_STAGING =
  /\bgit\s+(?:-[^\s]+\s+)*(?:add\s+(?:-A\b|--all\b|-u\b|\.(?:\s|$))|commit\s+(?:-[a-zA-Z]*a[a-zA-Z]*\b|--all\b))/;

/** Where a path names, absolutely: relative ones are measured from the work folder. */
function absTarget(workDir: string, candidate: string): string {
  return isAbsolute(candidate) ? resolve(candidate) : resolve(workDir, candidate);
}

/**
 * Compared by the disk's own spelling (path-key.ts realPath): a root given as
 * `C:\Users\KORISN~1\...` and a target git spelled `C:\Users\Korisnik\...`
 * are one folder.
 */
function within(root: string, target: string): boolean {
  const rel = relative(realPath(resolve(root)), realPath(target));
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/** The stores a delete may never take: the owner's vault folder, plus Senka's own (ctx.secretStores). */
function storeOptions(ctx: PolicyContext): StoreOptions {
  return {
    cwd: ctx.workDir,
    home: homedir(),
    stores: [join(homedir(), '.claude', 'secrets'), ...(ctx.secretStores ?? [])],
    // An env file is written and deleted by the deploy flows; it is only never READ.
    isStore: (k) => looksSecret(k) && !/(^|\/)\.env(\.[^/]*)?$/i.test(k),
  };
}

const STORE_DENY =
  'Secret stores are never deleted, moved or overwritten by a worker -- the vault and Senka\'s key files exist in one place only. Leave them where they are; delete around them by naming the other folders';

/** The whole fence: a turn that is not the owner's, in a session that works with the app. */
export function copilotReadScope(ctx: PolicyContext): boolean {
  return ctx.readFence !== undefined && ctx.readFence.stateOnly !== true && (ctx.readFence.active?.() ?? true);
}

/** The owner's turn in such a session: only Senka's own storage is shut. */
export function stateFenced(ctx: PolicyContext): boolean {
  return ctx.readFence?.stateOnly === true && ctx.readFence.stateRoot !== undefined && (ctx.readFence.active?.() ?? true);
}

/** Tools whose result is not bound to a session, a file path or the Stvorio room. */
export function copilotUnscopedTool(tool: string, input: Readonly<Record<string, unknown>>, ctx: PolicyContext): boolean {
  // The owner's ordinary session: Senka's sessions are history, readable by every worker (owner, 2026-11-23).
  if (stateFenced(ctx)) return false;
  if (!copilotReadScope(ctx)) return false;
  const named = (target: unknown): boolean => typeof target === 'string' && target.trim().length > 0 && ctx.readFence?.canLookUp?.(target.trim(), tool) === true;
  if (tool === 'senka_status' || tool === 'mcp__senka__senka_status') return input['session'] !== ctx.sessionId && !named(input['session']);
  const server = ctx.readFence?.server;
  const prefix = server ? `mcp__${server}__` : '';
  if (prefix !== '' && tool.startsWith(prefix)) {
    if (ctx.readFence?.appOpen === true) return false;
    const bare = tool.slice(prefix.length);
    if ((bare === 'list_canvas' || bare === 'get_generator_state') && ctx.readFence?.roomProject === undefined) return !named(input['project_id']);
    if (bare === 'get_review_status') {
      const ids = input['source_ids'];
      return !Array.isArray(ids) || ids.length === 0 || !ids.every(named);
    }
    const targets = copilotLookupTargets(bare, input);
    return targets !== null && !targets.some(named);
  }
  if (tool === 'recall') return input['kind'] !== 'skill';
  if ((tool === 'fetch' || tool === 'view_media') && typeof input['url'] === 'string') {
    return !ctx.readFence?.urls?.has(input['url']);
  }
  return tool.startsWith('browser_') || DESKTOP_TOOLS.has(tool) ||
    tool.startsWith('mcp__') ||
    ['senka_list_sessions', 'list_pages', 'page_data', 'diagnostics', 'delegate', 'web_search', 'research'].includes(tool);
}

function fencedOut(ctx: PolicyContext, candidate: string, dispatch = false): boolean {
  const fence = ctx.readFence;
  const stateOnly = fence?.stateOnly === true;
  if (!dispatch && !copilotReadScope(ctx) && !stateFenced(ctx)) return false;
  const target = absTarget(ctx.workDir, candidate);
  if (fence?.named.some((r) => within(r, target)) || fence?.own?.some((r) => within(r, target))) return false;
  // Senka's sessions are history: the owner's workers read them (owner, 2026-11-23).
  if (stateOnly && fence?.stateRoot !== undefined && within(join(fence.stateRoot, 'sessions'), target)) return false;
  if (fence?.stateRoot !== undefined && within(fence.stateRoot, target)) return true;
  if (stateOnly) return false;
  return !within(ctx.workDir, target) && (fence?.downloads === undefined || !within(fence.downloads, target));
}

function fenceDeny(paths: readonly string[], ctx?: PolicyContext): Decision {
  if (ctx?.readFence?.stateOnly === true) {
    return {
      kind: 'deny',
      reason:
        `Senka's own storage: ${paths.join(', ')}. Its pages and state are not searched from a session that works with the app; its sessions (state/sessions) are open. ` +
        "This session's own record is `history`, its Copilot room's is `copilot_log`; everything else on this computer and in the app account is open. " +
        'Go on without it -- it opens only when the owner names that place in a message.',
    };
  }
  return {
    kind: 'deny',
    reason:
      `outside this session's scope: ${paths.join(', ')}. Work with the app's Copilot looks in this session (history), ` +
      "its folder's Copilot session (copilot_log), the canvas and the work folder; " +
      'anywhere else only where the owner names that place in a message -- ask the owner, do not search for it.',
  };
}

/**
 * Why a command would print a key VALUE, or null.
 *
 * Measured 2026-10-24 (session 22f0984f): Kimi ran `secrets.ps1 export` and the
 * values of four vault keys went into the transcript and to the vendor; next it
 * tried `secrets.ps1 run ... -Command 'cmd /c echo %SENKA_SUPABASE_ACCESS_TOKEN%'`.
 * `export` exists only for the owner at a private terminal; `run` is the by-reference
 * door, and a child that echoes the variable it was given turns it into `export`.
 * Denied, never askable, like reading the vault file itself.
 */
export function printsSecretValue(cmd: string): string | null {
  const flat = joinContinuations(cmd);
  // The vault's own decrypting functions: dot-sourcing them is `export` without the word.
  if (/\bsecrets-core\.ps1\b|\bUnprotect-VaultValue\b|\bRead-VaultFile\b/i.test(flat)) {
    return 'the vault is decrypted only by secrets.ps1 run, never by a worker calling secrets-core directly.';
  }
  // `secr*.ps1` too: a glob that resolves to the script is still the script.
  if (!/\bsecr[\w*?-]*\.ps1\b/i.test(flat)) return null;
  // Any `export` verb in a command that names the script: switches and
  // `-Verb export` move it anywhere. A bash `export NAME=` is an assignment, not the verb.
  if (/\bexport\b(?!\s+[A-Za-z_]\w*=)/i.test(flat) || /-Verb[:\s]+["']?export\b/i.test(flat)) {
    return 'secrets.ps1 export prints key values. Pass keys by reference: secrets.ps1 run -Keys NAME -- <command>, and never print the variable.';
  }
  const run = /\bsecr[\w*?-]*\.ps1\b["']?\s+(?:-Verb[:\s]+["']?)?run\b/i.exec(flat);
  if (run === null) return null;
  const tail = flat.slice(run.index + run[0].length);
  // `run` with no -Keys hands the child the whole vault: every variable counts.
  const keys = /-Keys\s+["']?([A-Za-z0-9_, ]+)/i.exec(tail)?.[1]?.split(/[\s,]+/).filter((k) => k !== '').map((k) => k.toUpperCase()) ?? [];
  // Printers that dump everything, whatever is named.
  if (/\bprintenv\b|\b(?:Get-ChildItem|gci|dir|ls)\s+env:|(?:^|[\s;&|"'(])(?:env|set)\s*(?:$|[;&|"')])/i.test(tail)) {
    return 'a command under secrets.ps1 run would print the environment, keys included. Use the variable inside the child command, never print it.';
  }
  // Printers applied to ONE variable. Allowed when the variable is not one of
  // the keys (`echo $LASTEXITCODE`), or when it is used rather than printed
  // (`process.env.X?.length`, `fetch(u, {headers: {a: process.env.X}})`).
  const printers = [
    /\b(?:echo|printf|Write-Output|Write-Host|\[Console\]::Write(?:Line)?)\b[^|;&\n]*?(?:\$env:(\w+)|\$\{?(\w+)|%(\w+)%)/gi,
    /console\.\w+\(\s*process\.env(?:\.(\w+)|\[['"](\w+)['"]\])\s*\)/gi,
    /print\(\s*os\.environ(?:\[['"](\w+)['"]\]|\.get\(\s*['"](\w+)['"])/gi,
    /GetEnvironmentVariable\(\s*['"](\w+)['"]/gi,
    /Get-(?:Item|Content)\s+env:(\w+)/gi,
    /-(?:c|Command)\s+["']\s*\$env:(\w+)\s*["']/gi,
    /\bcmd(?:\.exe)?\s+\/c\s+["']?set\s+(\w+)/gi,
  ];
  for (const re of printers) {
    for (const m of tail.matchAll(re)) {
      const name = m.slice(1).find((g) => g !== undefined)?.toUpperCase();
      if (name !== undefined && (keys.length === 0 || keys.includes(name))) {
        return `a command under secrets.ps1 run would print ${name}, the key it was given. Use the variable inside the child command, never print it.`;
      }
    }
  }
  return null;
}

/**
 * `e.key ===` in a search is a keyboard event compared, not a key file. Only these names, only as a
 * whole word, before a comparison and inside the same quotes as it: `server.key`, `*.key` and an
 * unquoted `e.key ===` (a file named as an argument) stay refused.
 */
const KEY_EVENT = /(?<=(?:^|[\s(|!&])["']?)(?:e|ev|evt|event)\\?\.key(?=\s*[!=]==?)/g;
const withoutKeyEvents = (cmd: string): string => cmd.replace(/"(?:[^"\\]|\\.)*"|'[^']*'/g, (quoted) => quoted.replace(KEY_EVENT, ''));

/**
 * The body of `cat > file <<'TAG'` is text bash writes to a file: never expanded, never run, so a CSS
 * `.senka button` or a JS `e.key` in it reads nothing (TODO -829). Only as the command's FIRST line, with
 * nothing before `cat` but `cd`/`mkdir -p` of a plain path: anywhere later an earlier heredoc or an open
 * quote could make that line text and what follows it a command, `bash -s cat <<'T'` runs its body, and
 * a `function cat` or a PATH set in front makes `cat` another program. The first line and everything from
 * the closing tag on stay checked.
 */
const FILE_HEREDOC = /^(?:(?:cd|mkdir -p)[ \t]+[\w./:~-]+[ \t]*&&[ \t]*)*cat[ \t]*>>?[ \t]*[^\s<>|;&$`()'"\\]+[ \t]*<<(['"])(\w+)\1[ \t]*$/;
function withoutFileHeredoc(cmd: string): string {
  const lines = cmd.split('\n');
  const tag = FILE_HEREDOC.exec(lines[0] ?? '')?.[2];
  if (tag === undefined) return cmd;
  const end = lines.indexOf(tag, 1);
  return end < 0 ? cmd : [lines[0], ...lines.slice(end)].join('\n');
}

export function looksSecret(p: string): boolean {
  return SECRET_PATTERNS.some((re) => re.test(p));
}

/** Stable identity for an approval, so a yes cannot be replayed onto a different target. */
export function fingerprint(call: ToolCall): string {
  // A re-typed command differing only in runs of spaces is the same approval
  // (measured 2026-10-28: "A  .x" vs "A .x" asked the owner twice).
  // shortcut: also folds spaces inside quotes; upgrade if that ever matters.
  const input = call.input as Record<string, unknown> | null;
  if (call.tool === 'bash' && input !== null && typeof input === 'object' && typeof input.command === 'string') {
    return `${call.tool}:${JSON.stringify({ ...input, command: input.command.replace(/[ \t]+/g, ' ') })}`;
  }
  return `${call.tool}:${JSON.stringify(call.input)}`;
}

/**
 * `schedule`'s own tool (schedule.ts / agent-loop.ts): a model creating
 * unattended, future work for itself is a decision the owner's rule reserves
 * for a human -- `listing` what exists is not, so it is the one op here that
 * is never asked. Read exactly like DESKTOP_TOOLS: `autoApprove` DOES cover
 * this (unlike the desktop switch), because the effect is fully reversible --
 * a session's own settings tab and this same tool can always pause or delete
 * it again -- which puts it in the same class as the RECOVERABLE git list,
 * not the irreversible one.
 */
const SCHEDULE_MUTATIONS: ReadonlySet<string> = new Set(['add', 'remove', 'pause', 'resume']);

function scheduleReason(op: unknown): string {
  return `schedule: ${String(op)} an unattended, future turn`;
}

/**
 * Decide a single tool call. Pure and synchronous on purpose: it is called on
 * every request, it must be trivially testable, and it must never depend on
 * state a worker could have influenced between the check and the execution.
 */
export function decide(call: ToolCall, ctx: PolicyContext): Decision {
  // The desktop switch, asked NOW rather than at the start of the turn. A
  // throw is treated as off: failing closed is the only safe direction.
  const desktopOn = (): boolean => {
    try {
      return ctx.desktopAuto?.() === true;
    } catch {
      return false;
    }
  };
  // Whether the worker is clicking right now. A throw is treated as yes: here
  // the safe direction is refusing to ask on a screen that may be in use.
  const handsLive = (): boolean => {
    try {
      return ctx.desktopHandsLive?.() === true;
    } catch {
      return true;
    }
  };

  // Plan mode is decided FIRST, before any path or command analysis.
  //
  // Not because it is more important, but because the checks below can return
  // `allow` -- and an allow reached before this one is plan mode not applying
  // to the one call that found a way past it. A gate that runs second is a
  // gate with an ordering bug waiting in it.
  if (ctx.planOnly === true && !readOnlyCall(call)) {
    return {
      kind: 'deny',
      reason:
        `plan mode: ${call.tool} would change something. ` +
        'Read whatever you need, then call done with what you propose to do and why. ' +
        'Nothing is applied until the person leaves plan mode.',
    };
  }

  // A light mode (Chat, Research, Review): its allow-list only, before any allow below.
  if (ctx.onlyTools !== undefined && !ctx.onlyTools.has(call.tool)) {
    return { kind: 'deny', reason: `${call.tool} is not offered in this mode: it only looks things up and answers, it changes nothing.` };
  }

  // A Copilot turn: its allow-list only (copilot-tools.ts), decided here like
  // plan mode -- before any allow below -- whoever's turn it is.
  if (ctx.copilot === true && !copilotToolAllowed(call.tool)) {
    return {
      kind: 'deny',
      reason: `${call.tool} is not offered on a Copilot turn: the app's chat runs no shell, no git, no file writes and no delegates.`,
    };
  }

  if (copilotUnscopedTool(call.tool, call.input, ctx)) return fenceDeny([call.tool]);

  // A turn that is NOT the owner's (plan item 3.5/3.2: a Copilot turn started
  // for someone else in the app) gets no shell and no MCP tool, whatever they
  // would do -- except the app's own server in its Copilot room: the app verified
  // the person as a member of the owner's team (owner, 2026-12-03). Decided where plan mode is, for the same reason: the checks
  // below can return `allow`, and an allow reached before this one is the
  // boundary not applying to the one call that found a way past it.
  const roomApp = ctx.copilot === true && (ctx.copilotSpend?.server ?? '') !== '' && call.tool.startsWith(`mcp__${ctx.copilotSpend?.server}__`);
  if (ctx.shell === false && (call.tool === 'bash' || call.tool === 'powershell' || call.tool === 'bg_start' || call.tool === 'sync_branch' || (call.tool.startsWith('mcp__') && !roomApp))) {
    return {
      kind: 'deny',
      reason: `this turn runs for someone who is not the owner: ${call.tool} is not offered here. The app's chat context is in the brief; only the owner's own turns may run a shell or other servers' tools (the app's own tools work in its Copilot room).`,
    };
  }

  // --- schedule -----------------------------------------------------------
  // Decided here, before the path/shell analysis below, for the same reason
  // as the desktop hands: `schedule` takes neither a path nor a command, and
  // without this branch it would fall through to the final allow. `list` is
  // read-only and always allowed, including in plan mode -- but it is not in
  // READ_ONLY_TOOLS, because that set is BUILT-IN names the desktop/path logic
  // trusts blindly, and `schedule` must still reach ITS OWN check below for
  // every op that is not `list`.
  if (call.tool === 'schedule') {
    const op = call.input['op'];
    if (op === 'list') return { kind: 'allow' };
    if (!SCHEDULE_MUTATIONS.has(String(op))) {
      return { kind: 'deny', reason: `schedule: op must be one of list, ${[...SCHEDULE_MUTATIONS].join(', ')}` };
    }
    if (ctx.autoApprove === true) return { kind: 'allow' };
    const fp = fingerprint(call);
    if (ctx.approved?.has(fp) === true) return { kind: 'allow' };
    return { kind: 'ask', reason: scheduleReason(op), fingerprint: fp };
  }

  // --- desktop hands ----------------------------------------------------
  // Decided here, before the path and shell analysis below, because they take
  // neither: without this branch they would fall through to the final allow.
  // `autoApprove` is deliberately NOT consulted -- it covers recoverable git
  // destruction, a different thing the owner switched on for a different
  // reason. An approval binds to the exact call, so a yes for one click is
  // not a yes for the next.
  if (DESKTOP_TOOLS.has(call.tool)) {
    const look = DESKTOP_LOOK.has(call.tool);
    const fp = look ? DESKTOP_LOOK_FINGERPRINT : fingerprint(call);
    if (ctx.approved?.has(fp) === true || ctx.approved?.has(fingerprint(call)) === true) return { kind: 'allow' };

    // Typing is a second way to reach a shell: type `rm -rf x` and press Enter
    // in a terminal window, and the bash gate never sees it. So text that
    // matches the SQL or secret patterns asks even with the switch on. Best-effort by nature -- text split across two calls, or a
    // click on "Delete" in a file manager, is not recognisable here -- which is
    // why the switch keeps a screenshot trail of every action.
    const auto = desktopOn();
    if (call.tool === 'type' && typeof call.input['text'] === 'string') {
      const t = joinContinuations(call.input['text'] as string);
      const hit =
        IRREVERSIBLE.find(({ re }) => re.test(t))?.why ??
        (SECRET_PATTERNS.some((re) => re.test(t)) ? 'text that names a secret store' : undefined);
      if (hit !== undefined) {
        const reason = `${desktopReason(call)} -- contains ${hit}; the desktop switch does not cover this`;
        // Switch on: refused, not asked -- see DESKTOP_BOUNDARY.
        if (auto) return { kind: 'deny', reason: `${reason}. ${DESKTOP_BOUNDARY}` };
        return { kind: 'ask', reason, fingerprint: fp };
      }
    }

    if (auto) return { kind: 'allow' };
    const reason = look
      ? `${desktopReason(call)} -- one yes lets this session look at the screen until it ends`
      : desktopReason(call);
    return { kind: 'ask', reason, fingerprint: fp };
  }

  // --- the built-in browser (browser-policy.ts) --------------------------
  if (call.tool.startsWith('browser_')) return decideBrowser(call.tool, call.input, ctx.browserPrivateNetwork === true);

  if (call.tool.startsWith('chrome_')) {
    const chrome = ctx.chrome;
    if (ctx.shell === false || ctx.copilot === true || chrome === undefined) {
      return { kind: 'deny', reason: 'attached Chrome is available only in the owner’s sessions when configured' };
    }
    const { allow } = chrome.settings;
    if (call.tool === 'chrome_tabs') return { kind: 'allow' };
    if (call.tool === 'chrome_navigate' && (typeof call.input['url'] !== 'string' || !mayAttachTo(call.input['url'], allow))) {
      return { kind: 'deny', reason: 'destination is outside the sites the owner allowed' };
    }
    if (chrome.url === undefined || !mayAttachTo(chrome.url, allow)) {
      return { kind: 'deny', reason: 'the tab is outside the sites the owner allowed' };
    }
    if (call.tool === 'chrome_snapshot' || call.tool === 'chrome_navigate') return { kind: 'allow' };
    if (call.tool !== 'chrome_click' && call.tool !== 'chrome_type') return { kind: 'deny', reason: 'unknown attached Chrome tool' };
    if (chrome.ref === undefined || chrome.approval === undefined) return { kind: 'deny', reason: 'take a fresh Chrome snapshot and use one of its refs' };
    if (call.tool === 'chrome_click' && chrome.ref.href !== undefined && !mayAttachTo(chrome.ref.href, allow)) {
      return { kind: 'deny', reason: 'the link leads outside the sites the owner allowed' };
    }
    const reason = call.tool === 'chrome_type'
      ? riskyAction('type', chrome.ref)
      : riskyAction('click', chrome.ref) ?? (chrome.ref.submits ? riskyAction('submit') : null);
    if (reason === null) return { kind: 'allow' };
    const fp = 'chrome:' + createHash('sha256').update(chrome.approval).update(fingerprint(call)).digest('hex');
    return ctx.approved?.has(fp) === true ? { kind: 'allow' } : { kind: 'ask', reason, fingerprint: fp };
  }

  // An MCP tool from someone else's process is still a tool. Its arguments are
  // named by that server, so the common spellings are all checked: a server
  // offering `write_file(file_path)` must not be a way around the scope rule
  // just because it did not call the argument `path`.
  const pathArg =
    typeof call.input['path'] === 'string'
      ? (call.input['path'] as string)
      : typeof call.input['file_path'] === 'string'
        ? (call.input['file_path'] as string)
        : typeof call.input['filePath'] === 'string'
          ? (call.input['filePath'] as string)
          : null;

  // A tool taking MANY paths is judged on every one of them. Without this, one
  // call with twenty paths is one decision, and a single allowed path carries
  // nineteen unchecked ones past the gate.
  /**
   * Built-in tools that only LOOK are not fenced to the work folder.
   *
   * The fence used to apply to every path, reads included, and it bought
   * nothing: the shell has no path boundary at all, so a model refused a
   * `read` of a sibling repository simply ran `cat` instead. The owner's
   * complaint, 2026-09-24: a worker told "it is over there, go read it" could
   * not, and a worker that suspected the answer was elsewhere could not look.
   * Where it SHOULD look by default is the prompt's job; the gate keeps what
   * is actually a boundary -- secrets, everywhere, and writes, to the work
   * folder only.
   *
   * Built-in names only: an MCP tool arrives as `mcp__<server>__<tool>`, never
   * matches this set, and keeps the fence -- what another process does with a
   * path is not something this module can know.
   */
  const looksOnly = READ_ONLY_TOOLS.has(call.tool);

  // Where to change things is unknown for this call: refuse any change rather
  // than guess a folder. `workDir` then holds the session origin, which after
  // a move is the shared checkout.
  if (ctx.workRootError !== undefined && !looksOnly) {
    return { kind: 'deny', reason: `work folder unresolved (${ctx.workRootError}); nothing is changed until it is` };
  }

  // Write delegates and `adopt` (write-delegate.ts): write-class, so plan mode
  // and an unresolved folder refuse them above. Otherwise allowed: a write
  // delegate's own calls are each gated against its own worktree, and adopt
  // only cherry-picks branches this session's delegates made.
  // A box delegate (box-runner.ts) is the same class: it writes, on a branch
  // of its own, and its work reaches this branch only through `adopt`.
  if (call.tool === 'adopt' || (call.tool === 'delegate' && (call.input['mode'] === 'write' || call.input['mode'] === 'box'))) return { kind: 'allow' };

  // Dispatch forwards files before the room starts, including the first dispatch.
  const dispatch = call.tool.endsWith('__run_in_copilot');
  const projectId = dispatch && typeof call.input['project_id'] === 'string' ? call.input['project_id'].trim() : '';
  if (projectId !== '' && ctx.readFence?.canSelectProject?.(projectId) === false) return fenceDeny([projectId]);
  const localFiles = dispatch ? call.input['local_files'] : undefined;
  if (Array.isArray(localFiles)) {
    for (const file of localFiles) {
      if (typeof file !== 'string') continue;
      if (looksSecret(file)) return { kind: 'deny', reason: 'reading a secret store' };
      if (fencedOut(ctx, file, true)) return fenceDeny([file], ctx);
    }
  }

  // `files`: publish_page's attachments leave this computer with the page.
  const many = call.input['paths'] ?? call.input['files'];
  if (Array.isArray(many)) {
    for (const p of many) {
      if (typeof p !== 'string') continue;
      if (looksSecret(p)) {
        return { kind: 'deny', reason: `secret store: ${p}. Pass keys by reference through secrets.ps1; never read a value.` };
      }
      if (fencedOut(ctx, p)) return fenceDeny([p], ctx);
    }
  }

  // --- path-taking tools -------------------------------------------------
  if (pathArg !== null) {
    if (looksSecret(pathArg)) {
      return { kind: 'deny', reason: `secret store: ${pathArg}. Pass keys by reference through secrets.ps1; never read a value.` };
    }
    if (fencedOut(ctx, pathArg)) return fenceDeny([pathArg], ctx);
    if (looksOnly) return { kind: 'allow' };
    // `remove` deletes recursively, so it is judged like `rm -r` of that path (JSON quoting is shell double quoting).
    if (call.tool === 'remove' && storeHits(`rm -r ${JSON.stringify(pathArg)}`, storeOptions(ctx)).length > 0) {
      return { kind: 'deny', reason: `${pathArg} is or holds a secret store. ${STORE_DENY}` };
    }
    const target = absTarget(ctx.workDir, pathArg);
    if (ctx.scope.length > 0 && within(ctx.workDir, target) && (ctx.downloads === undefined || !within(ctx.downloads.root, target))) {
      const rel = relative(realPath(resolve(ctx.workDir)), realPath(target)).split(sep).join('/');
      const inScope = ctx.scope.some((s) => rel === s || rel.startsWith(s.endsWith('/') ? s : `${s}/`));
      if (!inScope && call.tool !== 'read') {
        return { kind: 'deny', reason: `outside the declared scope: ${rel}` };
      }
    }
  }

  /** SQL that removes rows asks, on the shell and in an MCP query alike. Null when there is none. */
  const judge = (text: string, via: string): Decision | null => {
    const joined = joinContinuations(text);
    for (const { re, why } of IRREVERSIBLE) {
      if (!re.test(joined)) continue;
      // shortcut: a script FILE that runs SQL is not seen here; upgrade if one shows up.
      if (via === '' && (GIT_LITERAL_SEARCH.test(joined.trim()) || !SQL_CLIENT.test(joined))) continue;
      const fp = fingerprint(call);
      // An approval already given for THIS exact call lets it through; autoApprove never does.
      if (ctx.approved?.has(fp) === true) return null;
      // While the worker is clicking unattended, asking would be answered on a screen it can click itself.
      if (handsLive()) return { kind: 'deny', reason: `${why}${via}. ${DESKTOP_BOUNDARY}` };
      return { kind: 'ask', reason: `${why}${via}${askDetail(re, joined, ctx.workDir)}`, fingerprint: fp };
    }
    return null;
  };

  // --- MCP tools carrying a query or a command ---------------------------
  // An MCP server that offers `execute_sql` or `run_command` is offering the
  // same destructive power as the local shell, in someone else's process. The
  // argument is inspected for the same patterns before the call leaves here.
  if (call.tool.startsWith('mcp__')) {
    // Local files go to the Copilot without a card, from any folder (owner, 2026-11-21); the daemon still refuses links and anything not a picture or video, and strips GPS/phone/time.
    // Nothing needs a credit budget: the app's daily limit is counted on its server (spend-budget.ts).
    const budget = spendBudgetVerdict(call);
    if (budget !== null) return budget;
    for (const key of ['query', 'sql', 'command', 'statement', 'script']) {
      const v = call.input[key];
      if (typeof v !== 'string' || v === '') continue;
      // Denied before any ask, as on the shell: the other door is where bypasses live.
      const secretPrint = printsSecretValue(v);
      if (secretPrint !== null) return { kind: 'deny', reason: `${secretPrint} (via ${call.tool})` };
      const verdict = judge(v, ` (via ${call.tool})`);
      if (verdict !== null) return verdict;
    }
    return { kind: 'allow' };
  }

  // --- shell -------------------------------------------------------------
  // `bg_start` is a shell command that keeps running: judged by the same rules.
  if (call.tool === 'bash' || call.tool === 'powershell' || call.tool === 'bg_start') {
    const cmd = typeof call.input['command'] === 'string' ? (call.input['command'] as string) : '';
    if (cmd.trim() === '') return { kind: 'deny', reason: 'empty command' };
    const cwd = call.input['cwd'];
    // Trailing separator: the `secrets/` pattern names a folder by what follows it.
    if (typeof cwd === 'string' && looksSecret(`${cwd}/`)) return { kind: 'deny', reason: `secret store: ${cwd} is not a folder to run in` };

    // DENY is evaluated FIRST, before any ask or auto-approval.
    //
    // A single command string can match both lists: `git reset --hard && git add -A`
    // is destruction AND broad staging. If the ask ran first, an auto-approved
    // reset would return before the staging rule was ever reached -- and
    // autoApprove would have silently widened a DENY it must never touch.
    // A deny is never askable and never approvable; it is simply not done.
    if (BROAD_STAGING.test(cmd)) {
      return { kind: 'deny', reason: 'broad staging (git add -A / . / -u, commit -a). Name the files explicitly.' };
    }
    // From this computer the call is the owner's, so the route lets it through: a session must not cut off every running turn, its own included (TODO -196).
    if (/\/api\/restart\?[^\s'"]*\bnow=1\b/i.test(cmd)) {
      return { kind: 'deny', reason: 'forcing Senka to restart (/api/restart?now=1) ends every running turn. A restart that waits for running work is the owner\'s to ask for.' };
    }
    // Checked on the command as written AND with quoted text blanked out: a
    // `|`, `;` or `&` inside a commit message (`git commit -m "a|b" -n`) must
    // not hide the flag after it from a rule that stops at those characters.
    const unquoted = cmd.replace(/"(?:[^"\\]|\\.)*"|'[^']*'/g, '""');
    for (const { re, why } of GIT_FORBIDDEN) {
      if (/\bgit\b/.test(cmd) && (re.test(cmd) || re.test(unquoted))) return { kind: 'deny', reason: why };
    }
    const checked = call.tool === 'powershell' ? cmd : withoutFileHeredoc(cmd);
    if (looksSecret(withoutKeyEvents(checked)) && /\b(cat|type|Get-Content|more|head|tail)\b/i.test(cmd)) {
      return { kind: 'deny', reason: 'reading a secret store' };
    }
    const secretPrint = printsSecretValue(cmd);
    if (secretPrint !== null) return { kind: 'deny', reason: secretPrint };
    const stores = storeHits(cmd, storeOptions(ctx));
    if (stores.length > 0) return { kind: 'deny', reason: `deletes, moves or overwrites a secret store: ${stores.join(', ')}. ${STORE_DENY}` };
    // Shell programs can compute paths at runtime. Scoped reads use the file tools.
    if (copilotReadScope(ctx)) return fenceDeny([call.tool]);
    // The owner's turn keeps its shell; a command that names Senka's own storage does not run.
    if (stateFenced(ctx)) {
      const into = reachesInto(cmd, ctx.readFence?.stateRoot ?? '', { cwd: ctx.workDir, home: homedir() }).filter((p) => fencedOut(ctx, p));
      if (into.length > 0) return fenceDeny(into, ctx);
    }

    // SQL that removes rows is the one class that asks rather than denies.
    const verdict = judge(cmd, '');
    if (verdict !== null) return verdict;
  }

  return { kind: 'allow' };
}
