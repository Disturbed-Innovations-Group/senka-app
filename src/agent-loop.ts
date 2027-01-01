/**
 * The agent loop: ask a model, execute what it asks for, feed back the result.
 *
 * It never learns which vendor answered. That is the whole point -- the loop is
 * where "Claude is doing the work" stops being a structural fact and becomes a
 * routing decision made elsewhere.
 *
 * Every tool call passes through policy.decide() inside execute(), so the loop
 * has no path that touches the disk directly.
 */

import { resolve, relative, isAbsolute } from 'node:path';
import { approvalCard, lastIntent, type StopCard } from './stop-card.ts';
import { stat } from 'node:fs/promises';
import { TOOLS, execute, gate, shownLines, shownMany, type FileProposal, type ToolDefinition, type ToolResult } from './tools.ts';
import { newFolderRulesState } from './folder-rules.ts';
import { ProviderFailure, attachSpent, redact, redactKnown, type Attachment, type Message, type Provider, type Turn } from './providers.ts';
import { latinTurn } from './latin.ts';
import { replyLanguageInstruction, replyLanguageName, type ReplyLang } from './reply-lang.ts';
import { ANSWER_POINTS, missesTodoPoint, pointsSummary, todoPointMessage } from './turn-summary.ts';
import { CREATIVE_BACK, CREATIVE_INSTRUCTION, WORK_BACK, ReportFacts, reportMode } from './report-mode.ts';
import { decide, fingerprint as approvalFingerprint, copilotUnscopedTool, type PolicyContext } from './policy.ts';
import { learnRunSecrets } from './secret-learn.ts';
import { releaseParked, settleParked } from './cli-live.ts';
import { FAST_PROOF_ENV, failedStep, findProof, gateVerdict, runProof, proofMessage, type GateVerdict } from './proof.ts';
import { creativeProof } from './creative.ts';
import { filesSince, strayPath } from './downloads.ts';
import { SAME_ANSWER, sameAnswer } from './repeat-answer.ts';
import { VisualWork, visualMessage, visualOpenLine, visualVerdict, type VisualVerdict } from './visual-proof.ts';
import { gateRun, isNearMissProof, mayReuseProof, recordRun, type ReuseVerdict, type SeenRun } from './proof-reuse.ts';
import { unkeptPromise, promiseRefusal } from './stop-promise.ts';
import { awaitsOwner, endsWithQuestion } from './session-state.ts';
import { BLOCKER_PREFIX, blockerReport, knownBlocker } from './known-blocker.ts';
import { falseReadOnlyClaim, readOnlyClaimMessage } from './read-only-claim.ts';
import type { Record_ } from './state.ts';
import { HISTORY_TOOL, historyText } from './history-tool.ts';
import { COPILOT_LOG_TOOL } from './copilot-scope.ts';
import { toolImageData, type ToolImageLoad } from './images.ts';
import { workPrints, changedPaths, changedTracked, readOnlyShell, repoTop, turnState } from './work-probe.ts';
import { StallGuard, failedRunKey, readParts, readTargets, readRange, readQuery, readsFiles, type FileRead } from './stall-guard.ts';
import { canonicalPath, integrationBranch } from './worktree.ts';
import { lineEndingRewrite, lineEndingRewriteMessage } from './line-ending-rewrite.ts';
import { RECALL_TOOL, ASK_TOOL, JOURNAL_TOOL, TODO_TOOL, ROOM_REVIEW_TOOL, SCRATCH_TOOL, journalTool, todoTool, runRecallTool, judgeQuestion, stringFields, type RecallSources } from './owner-tools.ts';
import { SCHEDULE_TOOL } from './schedule.ts';
import type { JournalEntry } from './journal.ts';
import {
  skillTool,
  runSkillTool,
  SKILL_TOOL_NAME,
  CREATE_SKILL_TOOL,
  validateSkillName,
  createSkillFingerprint,
  createSkillPreview,
  type SkillEntry,
  type CreateSkillResult,
} from './skills.ts';
import { delegateTool, routeWrite } from './delegate.ts';
import { PAGE_TOOLS, PAGE_TOOL_NAMES, answerPageCall, type PageTools } from './pages.ts';
import { alreadyRuns, BG_TOOL_DEFS, BG_TOOLS, runBgTool, type BgBinding } from './background.ts';
import { ADOPT_TOOL, limiter } from './write-delegate.ts';
import { RENAME_TOOL, validateTask, validateTitle } from './session-title.ts';
import { isPrivateHost } from './net-private.ts';
import { WEB_SEARCH_TOOL, RESEARCH_TOOL, WebResearchUnavailable, type WebSearchResult, type ResearchResult } from './research.ts';
import { copilotToolAllowed, type HostTools } from './copilot-tools.ts';
import { roomRenderTools } from './spend-budget.ts';
import type { Agent } from './agents.ts';
import { CALL_TOOL_NAME, FIND_TOOLS_NAME, MAX_MCP_TOOL_BYTES, calledTool, findTools, forModel, selectTools, unlockTools } from './toolset.ts';
import { appendVolatile, beforeBoundary } from './cache-boundary.ts';
import { withoutBranchBlock } from './branch-facts.ts';
import { compact, sizeOf } from './compact.ts';
import type { McpApp, McpRegistry } from './mcp.ts';
import { runBrowserTool, type BrowserHandle } from './browser.ts';
import type { JobqConfig, MqFallback, MqRouteFor } from './jobq.ts';
import { parse as parsePlan, remaining, PlanError, type Step as PlanStep, type Plan } from './plan.ts';
import { checkResult } from './playbook-result.ts';
import type { SentStats } from './turn-context.ts';

/**
 * The folder this session works in right now, or why it cannot be said.
 *
 * FAILS CLOSED. The folder the turn started with is the session's origin --
 * after a move, that is the shared checkout other sessions work in, the one
 * place a write must not land. So a resolver that throws or answers nothing
 * does not fall back there: the call is marked unresolved and the gate
 * refuses every change until it is (reads still pass).
 */
function currentWorkDir(ctx: PolicyContext): { dir: string; error?: string } {
  if (ctx.workRoot === undefined) return { dir: ctx.workDir };
  try {
    const now = ctx.workRoot();
    if (typeof now === 'string' && now !== '') return { dir: now };
    return { dir: ctx.workDir, error: 'the work folder resolver answered nothing' };
  } catch (e) {
    return { dir: ctx.workDir, error: `the work folder resolver failed: ${String(e)}` };
  }
}

/**
 * Could this call change the working tree? `write` and `edit` always; a shell
 * command when it runs a git verb that stages, commits or moves files. Read-only
 * shell (git status, a test run) is not asked about: moving a session into a
 * worktree because it READ something is how a plan request grows a branch.
 */
export function mayChangeTree(name: string, input: Readonly<Record<string, unknown>>): boolean {
  if (name === 'write' || name === 'edit' || name === 'remove' || name === 'adopt' || /^mcp__.+__export_result$/.test(name)) return true;
  if (name !== 'bash' && name !== 'shell' && name !== 'bg_start') return false;
  // Every shell command that is not a known reader: `cat > f`, `sed -i`, a
  // patch script and `npm install` write without any git verb in sight.
  const cmd = typeof input['command'] === 'string' ? input['command'] : '';
  return !readOnlyShell(cmd);
}

/**
 * Tools that only LOOK, and so may run before the supervisor's direction has
 * arrived (owner's rule, 2026-10-09: "the supervisor's direction still comes
 * before any change"). An allow-list: a tool added later waits by default.
 */
const BEFORE_DIRECTION: ReadonlySet<string> = new Set([
  'read', 'read_many', 'list', 'grep', 'glob', 'fetch', 'view_media', 'recall', 'history', 'copilot_log', 'web_search', 'research',
  'diagnostics', 'plan', 'rename_session', 'bg_output', 'bg_list', 'bg_wait',
  // The desktop look only reads the screen (policy: `desktop:look`).
  'screenshot', 'list_windows',
]);

/**
 * Shell that is "read-only" for worktree isolation but may still change
 * something, and so waits for the direction: command substitution (`echo
 * $(sed -i ...)`), find's -exec/-ok/-fprint family, `git -c` (config can run
 * commands), and anything that runs project code -- a test suite writes
 * snapshots and can reach a database. Found by the silent-failure review,
 * 2026-10-09.
 */
const SHELL_NOT_PURE = /\$\(|`|\s-(?:exec|execdir|ok|okdir|fprint\w*|delete)\b|\bgit\s+-c\b|\b(?:npm|pnpm|yarn|npx|node|deno|bun|tsx|python3?|pytest|vitest|jest|cargo|go|make|pwsh|powershell)\b|proof\.ps1/i;

/** Must this call wait for the supervisor's direction? Every change does, and `done`. */
export function needsDirection(name: string, input: Readonly<Record<string, unknown>>): boolean {
  if (BEFORE_DIRECTION.has(name)) return false;
  if (name === 'bash' || name === 'shell') {
    const cmd = typeof input['command'] === 'string' ? input['command'] : '';
    return mayChangeTree(name, input) || SHELL_NOT_PURE.test(cmd);
  }
  return true;
}

/**
 * What a blocked turn hands the daemon. `call` is the blocked call's own key
 * (policy's `tool:JSON(input)`), carried beside `fingerprint` because the two
 * differ for a hook's ask, `create_skill` and the desktop look: an approval
 * granted under those fingerprints was invisible to the direction gate, which
 * asks by the call, so the very call the owner approved came back NOT RUN.
 */
export interface PendingApproval {
  readonly reason: string;
  readonly fingerprint: string;
  readonly call: string;
  /** The card the owner reads (stop-card.ts); older records have none. */
  readonly card: StopCard;
}

function pendingFor(
  call: { readonly name: string; readonly input: Readonly<Record<string, unknown>> },
  reason: string,
  fingerprint: string,
  messages: readonly { readonly role: string; readonly content?: unknown }[] = [],
  /** A card built by the caller, when the generic one would not say what is asked. */
  card?: StopCard,
): PendingApproval {
  const exact = typeof call.input['command'] === 'string' ? (call.input['command'] as string) : `${call.name} ${JSON.stringify(call.input)}`;
  return {
    reason,
    fingerprint,
    call: approvalFingerprint({ tool: call.name, input: call.input }),
    card: card ?? approvalCard(reason, exact, lastIntent(messages)),
  };
}

/**
 * The turn's one-line report while it waits for a yes: the card's own reason,
 * in the owner's words, not the policy's raw text with the command cut at 300
 * characters (measured 2026-10-16: "Stopped for approval: truncating a table:
 * `cd ...; for f in ...` in C:\...", for a grep). The raw reason stays on
 * `pending.reason`, which the approval itself and the worker are told.
 */
function stoppedReport(p: PendingApproval): string {
  return `Stopped for approval: ${p.card.why}`;
}

/**
 * The words the `skill` tool's catalogue is picked by: the session's FIRST
 * message, not this one. The tool list leads the cache prefix, and a catalogue
 * that changed with every message's words made a new message read nothing from
 * cache (measured 2026-12-22, scripts/context-cache-probe.ts). The skills this
 * message's words match are loaded whole in the instructions anyway.
 */
export function skillCatalogueWords(history: readonly Message[] | undefined, task: string): string {
  // The first message's task carries the branch block; its stored copy, read from the second on, does not.
  // A history with no `human` marks (a caller that builds its own) still keeps to its first user message.
  const asked = (history ?? []).filter((m) => m.role === 'user');
  return (asked.find((m) => m.human === true) ?? asked[0])?.content ?? withoutBranchBlock(task);
}

/** The worker's instructions with the supervisor's direction, worded once for every caller. */
export function withSupervisorDirection(system: string, direction: string): string {
  // Per-turn text: behind the cache boundary, which it places when the prompt has none yet.
  return appendVolatile(system, `SUPERVISOR DIRECTION (from a stronger model that will review your work when you call done):\n${direction}`);
}

/**
 * Did a successful `write`/`edit` of `abs` leave the file different from
 * what is committed?
 *
 * The stall check's durable signal for the FILE TOOLS. A new, untracked file
 * written with `write` counts: a worker building a fresh module and failing
 * the same assertion while it iterates must not be ended for never touching a
 * tracked file. Scratch scripts made through the SHELL (`cat << EOF >
 * patch.js`, the shape of the stalled run this was built on) are judged by
 * `changedTracked` instead, and there an untracked file is not progress.
 *
 * TRUE when git cannot say (no repository, git slow): a guard that can end a
 * run must not count "could not measure" against it. A write whose file is
 * back to its committed content, or is ignored (no porcelain line at all), is
 * not progress.
 */
async function writesTracked(dir: string, abs: string, tops: Map<string, Promise<string | null>>): Promise<boolean> {
  const known = tops.get(dir);
  const top = known !== undefined ? await known : await remember(tops, dir, repoTop(dir));
  if (top === null) return true;
  const prints = await workPrints(dir, top);
  if (prints === null) return true;
  // Both spelled one way first: git names the top `C:/Users/Korisnik/...`,
  // the loop may hold `C:\Users\KORISN~1\...` for the same folder.
  const rel = relative(canonicalPath(top), canonicalPath(abs)).split('\\').join('/');
  // Outside this repository (a sibling folder, another drive): not measurable here.
  if (rel.startsWith('../') || rel === '..' || isAbsolute(rel)) return true;
  const same = (p: string): boolean => (process.platform === 'win32' ? p.toLowerCase() === rel.toLowerCase() : p === rel);
  for (const p of prints.keys()) if (same(p)) return true;
  return false;
}

/** Store a pending answer under `key` and return it once settled. */
async function remember<T>(map: Map<string, Promise<T>>, key: string, p: Promise<T>): Promise<T> {
  map.set(key, p);
  return p;
}

/**
 * The session's folder, said to the model in words.
 *
 * The folder picked in the chat's repo field IS the answer to "where is the
 * code". The daemon ran every command there, but the instructions only said
 * "this session's folder" and never which one -- measured 2026-09-25: asked to
 * re-centre a screen of the Senka client while sitting in the Senka repo, a
 * worker ran `find` across the whole home directory looking for it, and opened
 * with a PowerShell command in a Git Bash shell. The supervisor was always
 * told the folder (supervisor.ts); the worker doing the work was not.
 *
 * Read per step, from the same resolver the tools use, so after a
 * `git worktree add` the model is told the worktree it now writes to.
 */
export function withWorkFolder(system: string, dir: string, others: readonly string[] = [], downloads?: string): string {
  return [
    system,
    '',
    `This session's folder: ${dir}`,
    'It is the folder the person picked for this session (or the worktree made from it). The code they are talking about is here: look here first, never search the machine for it.',
    'The bash tool starts in this folder and runs Git Bash -- POSIX syntax, not PowerShell.',
    ...(others.length === 0 ? [] : [multiRepoRule(others)]),
    ...(downloads === undefined ? [] : [downloadsRule(downloads)]),
  ].join('\n');
}

/**
 * One place for saved files (owner, 2026-11-16; downloads.ts): what a worker
 * downloads, renders or exports for the person lands in one dated folder, not
 * in %TEMP%, .scratch or a repo folder where nobody looks for it.
 */
export function downloadsRule(dir: string): string {
  return [
    `Files saved for the person go in: ${dir}`,
    'That is everything they keep -- downloads, generated images and videos, renders, exports, documents, models. The write tool creates the folder; in bash run mkdir -p first.',
    'Exceptions: a place the person names wins; code changes go in the work folder as always; throwaway scripts and caches stay in the temp folder.',
    'Every file you save there shows itself in the Media section under your answer. Never send the person to a folder or a path to look: it is already shown. If they ask for something that lives elsewhere (a Blender scene\'s render, a file on disk), copy that file into this folder so it shows too. A file your report refers to that lies outside this folder is copied here BEFORE you report; never name its path instead.',
  ].join('\n');
}

/**
 * A task that touches more than one repository is ONE task (owner, 2026-10-27:
 * "ako radimo u dva repoa, dva repoa kontrolišemo, dva repoa ispravljamo, dva
 * repoa na kraju moraju da budu pomereni napred"). Any repositories, any
 * number -- the rule is about the session, not about which projects they are.
 */
export function multiRepoRule(others: readonly string[]): string {
  return [
    `This task also works in: ${others.join(', ')}. Every repository of the task is part of ONE piece of work:`,
    '- check, fix and prove each of them, not only the one you started in; when one repository uses another\'s functions, both sides are updated;',
    '- commit and merge (submit_merge, with `repo` for the other ones) in EVERY repository that holds work of this task;',
    '- your report is one for the whole task and names each repository with its measured state (changed or not, committed, in its integration branch, in production);',
    '- never say the work is done, merged, shipped or in production while any repository of the task is behind: name the one that lags instead.',
  ].join('\n');
}

/**
 * The shape of every answer after work: numbered points and nothing else (owner,
 * 2026-10-14: "šta se dešava, šta je problem, zašto se desio, kako da ga
 * rešiš, šta predlažeš -- kratko, jasno, precizno, da mogu da razumem").
 *
 * It replaced a closing summary block written under a free-form report. That
 * shape was measured wrong on 2026-10-14 (the Funko answer): sixty lines of
 * ids, paths and line numbers BEFORE the conclusion, the same conclusion said
 * three times (report, block, summary line), and no recommendation -- the
 * block had headings for a fix, none for "why" or "what I propose".
 *
 * The proof does not vanish: it goes to `done`'s `evidence`, which the session
 * page shows and the chat does not. The turn's summary is no longer written
 * by the worker at all -- turn-summary.ts joins points 2 and 5 word for word.
 *
 * Senka speaks as a woman in Serbian ("promenila", "proverila"), whichever
 * model is the worker: Senka is the one speaking to the owner.
 */
export function answerShapeInstruction(replyLang?: ReplyLang): string {
  const h = replyLang === 'sr' ? ANSWER_POINTS.sr : ANSWER_POINTS.en;
  const voice =
    replyLang === 'sr'
      ? ' You speak as Senka, and Senka is a woman: in Serbian use the FEMININE first person everywhere in the answer ("promenila sam", "proverila sam", "predlažem", "nisam stigla"), never "promenio/proverio".'
      : '';
  const translate =
    replyLang === undefined
      ? ' (translate the labels into the language the person writes in)'
      : replyLang !== 'en' && replyLang !== 'sr'
        ? ` (translate the labels into ${replyLanguageName(replyLang)})`
        : '';
  return [
    `Your final answer -- the \`report\` you hand to \`done\`, or your last message -- is these six points and nothing else, in this order${translate} -- the one exception is a plan, below. Nothing comes before point 1: no title, no preamble, no status line. Each point is its number and its bold label on one line ("1. **label** ..."), followed by one to three plain sentences -- never more, count them; a blank line between points. Write for someone who is not a programmer: when a technical term cannot be avoided, explain it in plain words in the same sentence. No tables, no code blocks, no ids, hashes, file paths, line numbers or commands, no emoji.`,
    `- When the work was an investigation or a question: 1. "**${h.happened}**" what the person saw or asked for, in their own words. 2. "**${h.problem}**" the essence, in one sentence. 3. "**${h.why}**" the cause, in plain words. 4. "**${h.solve}**" at most two ways to solve it, and what each brings and costs. 5. "**${h.propose}**" your recommendation, and one question when you need the person's decision.`,
    `- When the work changed something (code, files, data, settings): the same six points, except 4. is "**${h.changed}**" -- what changed, in everyday words, and whether it was measured to work -- and 5. is "**${h.next}**" -- what still waits (a merge, a restart, the person's decision), or that nothing does.`,
    `- When the person asked for a PLAN (a plan, a proposal, a roadmap, "how would we do this") or plan mode is on: the answer IS the plan, not the six points and not an account of what is wrong. Put the whole plan in \`done\`'s \`plan\` argument, in Markdown: one sentence on what it achieves, then numbered phases or steps -- each saying what is done and what the person gets from it -- then the questions that need the person's decision, numbered -- and give the same questions, each with its options, in \`done\`'s \`questions\` argument, so the person answers them in the question window. Senka shows it under your report in the chat and alone on the session's Plan page, beside the Report page. Senka itself draws a "Run plan" button under every plan, so never write one yourself. The \`report\` is then only one or two sentences that lead into it (what the plan is for, and that it is below and on the Plan page) -- no "${h.happened}" / "${h.problem}" points, no diagnosis, no story of the session. The proof still goes to \`evidence\`.`,
    CREATIVE_INSTRUCTION,
    `- Point 6 is always "**${h.todo}**": every problem you met in this turn that still stands -- in the product, the code, the data or Senka itself, also one outside the request -- and where it went. A problem is fixed in this turn, or it goes on the to-do list: add it with the \`todo\` tool before \`done\` (it refuses a duplicate and gives you the existing number) and say it in one plain sentence with its to-do number. One you could not measure, or when \`todo\` is not offered, you name and propose for the list. Met none: say so in one short sentence. Never leave a problem out, and never say it is on the list without the number the tool gave you. A plan's report ends with this line too.`,
    '- If the person only answers questions from a proposed plan they asked you to write, update the proposal with those answers and return it through `done`. Start implementation only when the person asks you to carry out the plan. Once they approve execution, use their answers to finish the remaining work and verification. Use `ask_owner` for a decision that genuinely blocks execution.',
    `Everything that proves it -- ids, files and line numbers, commands and their output, hashes, query results, test counts -- goes in \`done\`'s \`evidence\` argument: Senka shows it on the session page, never in the chat. After point 6 the chat answer has exactly one more line: "${h.evidence}" (left out only when there is no evidence at all).`,
    `Text the person is meant to LOOK at or choose from (variants, scenarios, proposals, a draft, a preview) goes on a page you publish with \`publish_page\`: Senka puts that page's button under your answer and in the side panel. Whenever you offer a page that is already published, put its link in the report as [its title](its link): Senka takes the address out of the text and shows the button again.`,
    `Visual work -- a 3D scene, images, video, or how a screen looks -- is NOT done until the person can see it. Before \`done\`: save each new picture in your downloads folder (renders; \`browser_screenshot\` with \`save\` for a screen), open each one with \`view_media\` in this turn so it is a thumbnail under your answer, and publish ONE page for the work with \`publish_page\` and \`gallery\` (the same id again = a new version of the same link), with the old picture beside the new one. Then call \`done\` with \`visual\`: [{what, image}], one entry per thing that changed. Senka checks every picture -- newer than the last save, opened, on the page -- and sends \`done\` back with what is missing. Pictures are always media cards with thumbnails: never hand them over only as a link, and never bury them inside a page alone. Work nobody can see needs none of this. Do not repeat a web address in the chat.`,
    `When you offer a choice or a next step, end that line with a hidden action button: <!-- senka:action {"label":"Primeni B","send":"Primeni varijantu B iz testa"} --> . "label" is at most 40 characters, "send" is the full sentence the button sends as the person's own message (clear without context, at most 500 characters). At most three per answer. Never make a button for shipping to production, deleting data or pushing to GitHub.`,
    `When figures are best compared side by side, add a hidden sortable table after the points: <!-- senka:table {"title":"Ponude","columns":["Firma","Cena"],"rows":[["A",120],["B",95]]} --> . Cells are plain text or numbers, at most 2 tables, 12 columns and 200 rows; the person sorts them by clicking a column.`,
    `Every point is about the person's own request and their own problem. What happened to YOU on the way -- an approval, a retried or refused call, a wrong file name, what a reviewer asked for -- never goes into any point: put it in \`done\`'s \`evidence\`.`,
    `Write no summary line, no closing block and no compass after it: Senka builds the turn's summary itself by joining the text of points 2 and 5 word for word, so those two must say the substance on their own.`,
    `When the turn did no work at all -- a greeting, a one-line fact -- answer in one to three plain sentences instead.${voice}`,
  ].join('\n');
}

/** The `evidence` a `done` call carried, as an outcome field: absent when blank or not a string. */
export function doneEvidence(input: Readonly<Record<string, unknown>>): { evidence?: string } {
  const e = input['evidence'];
  return typeof e === 'string' && e.trim() !== '' ? { evidence: e } : {};
}

/**
 * The `plan` a `done` call carried, as an outcome field: absent when blank or
 * not a string. Kept apart from the report (owner, 2026-10-16) so the
 * session's Plan page can show the plan alone.
 */
export function donePlan(input: Readonly<Record<string, unknown>>): { plan?: string } {
  const p = input['plan'];
  return typeof p === 'string' && p.trim() !== '' ? { plan: p } : {};
}

/** The structured `result` a `done` call carried (a Playbook's result format), as an outcome field. */
export function doneResult(input: Readonly<Record<string, unknown>>): { result?: unknown } {
  const v = input['result'];
  return v !== undefined && v !== null ? { result: v } : {};
}

/** A misfit field, said in the reply language: "nalazi[1].dokaz" -> „dokaz" u nalazi 2. */
export function resultProblemLine(path: string, serbian: boolean): string {
  const m = /^(.*?)\[(\d+)\]\.([^.[\]]+)$/.exec(path);
  if (!serbian) return `**The result is not complete:** ${m ? `the field “${m[3]}” is missing in ${m[1]} ${Number(m[2]) + 1}` : `the field “${path}” is missing`}.`;
  const where = m ? `polje „${m[3]}" u ${m[1]} ${Number(m[2]) + 1}` : `polje „${path}"`;
  return `**Rezultat nije potpun:** nedostaje ${where}.`;
}

/**
 * Standing rules for one vendor's worker, said beside its identity.
 *
 * Kimi, measured 2026-10-01..25: about 20 of its finished turns ended by asking
 * the owner for permission instead of doing the work ("potrebna mi je tvoja
 * izričita dozvola"), and one exported vault keys to read a token. The owner's
 * rule (2026-10-25): the same one his own sessions follow -- do not ask, do it;
 * the only stop is deleting data, and Senka's guard makes that stop itself.
 */
export const WORKER_NOTES: Readonly<Record<string, readonly string[]>> = {
  kimi: [
    "The owner's standing rule for you: do not ask -- do it. When the task asks for a change, make it, prove it and finish. Do not end a turn asking for permission, confirmation or which option to take, and do not turn a request for a change into a read-only check.",
    'The one stop is deleting data (rows, files, folders) or touching production: Senka stops such a command itself and asks the owner. Do not ask ahead of it, and do not stop for anything else.',
    'Never print, echo or export a key value. Pass keys by reference only: `secrets.ps1 run -Keys NAME -- <command>`, with the variable used inside the command and never written out.',
  ],
};

/**
 * Who the worker is, said to it in words -- after everything else, so it is
 * the last word on identity.
 *
 * Every provider gets the same rules files, and those were written for Claude
 * Code: "Claude = the main thread, this session". Told nothing else, a Gemini
 * worker read that and signed its report "RADILI: Claude (commit)"
 * (2026-10-01). Appended rather than prepended, so a cached system prefix
 * stays the same from step to step.
 */
export function withIdentity(
  system: string,
  id: string,
  label?: string,
  before?: readonly string[],
  replyLang?: ReplyLang,
  /** False for a run whose caller asks for the whole result (Consensus, its judge), not the five points. */
  shape = true,
): string {
  const name = label !== undefined && label !== '' ? label : id;
  const lines = [
    system,
    '',
    `You are ${name} (provider id "${id}"), a worker inside Senka.`,
    `Where the injected rules say "Claude" or "main thread" about who is working, they mean whichever worker runs -- here, you. In any report or sign-off (such as a "RADILI" line), name yourself as ${name}, never as another model or vendor.`,
    ...(WORKER_NOTES[id] ?? []),
  ];
  // The answer's shape, after identity and before the language line. The
  // compass's OVAJ POTEZ row is no longer a line the worker writes: it is
  // points 2 and 5 of this shape, joined (turn-summary.ts pointsSummary).
  if (shape) lines.push(answerShapeInstruction(replyLang));
  if (before !== undefined && before.length > 0) {
    lines.push(`${before.join(', then ')} worked on this request before you and stopped; credit ${before.length === 1 ? 'it' : 'them'} for what ${before.length === 1 ? 'it' : 'they'} did, and yourself only for what you do.`);
  }
  // The very last word, after identity: the rules files injected above were
  // written for the owner and say to answer in Serbian (reply-lang.ts).
  if (replyLang !== undefined) lines.push('', replyLanguageInstruction(replyLang));
  return lines.join('\n');
}

export interface LoopEvent {
  /** 'answer': the finished answer, shown while its proof still runs. 'check': that proof went red (detail: the step); the work goes on. */
  readonly type: 'text' | 'tool' | 'result' | 'approval' | 'proposal' | 'done' | 'error' | 'plan' | 'usage' | 'answer' | 'check';
  /** On an 'answer' event. 'streamed': the same words are already on screen as prose. */
  readonly answer?: { readonly report: string; readonly plan?: string; readonly streamed?: boolean };
  readonly provider: string;
  readonly detail: string;
  /**
   * What one model call consumed, on a `usage` event.
   *
   * Sent after every step, not once at the end, so the work card's token
   * count moves while the model works -- the way the Claude Code terminal
   * shows it. The end-of-turn `cost` event still carries the priced total;
   * this is display only and is never stored.
   */
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  /** On a `usage` event: the rest of the step's count, absent when the vendor reported no usage for it. */
  readonly step?: { readonly cachedTokens?: number | undefined; readonly cacheWriteTokens?: number | undefined; readonly thinkingTokens?: number | undefined };
  /** On a `usage` event: what the model reasoned in the step, where the vendor shows it. */
  readonly thinking?: string;
  /**
   * Which model answered this step, when the provider said.
   *
   * A turn planned for one model can be answered by another -- a plan limit
   * quietly downgrading Claude, a fallback vendor's own rung. The routing
   * record at the top of the turn says what was PLANNED; this says what RAN,
   * and the panel's "who is working" line is drawn from it.
   */
  readonly model?: string;
  /**
   * The whole step list, on a `plan` event.
   *
   * Carried as data rather than rendered into `detail`, because the interface
   * redraws the list in place on every update. Prose would make each version a
   * new line in the transcript, and twelve copies of a five-step list scrolling
   * past is how the list stops being read at all.
   */
  readonly steps?: readonly PlanStep[];
  /**
   * Structured facts about a tool call, carried ALONGSIDE the human-readable
   * detail rather than instead of it.
   *
   * The daemon writes these to the log so a resumed session can rebuild real
   * tool_use/tool_result pairs instead of prose about them. `detail` stays
   * exactly as it was, because the UI renders it and nothing about the display
   * should change to serve persistence.
   */
  readonly callId?: string;
  readonly toolName?: string;
  readonly input?: unknown;
  /** Vendor-opaque, e.g. Gemini's thought_signature. Echoed back verbatim. */
  readonly signature?: string;
  readonly ok?: boolean;
  /** The tool's full output, untruncated. `detail` is the 300-char display form. */
  readonly full?: string;
  /** Internal persistence only. The daemon keeps these bytes out of panel events. */
  readonly resultImages?: readonly Attachment[];
  /** An isolated MCP App attached to this tool result. */
  readonly resultApp?: McpApp;
}

export interface LoopOutcome {
  /**
   * How the run ended. Every one of these is something that HAPPENED, never a
   * judgement about whether the run deserved to continue.
   *
   * There was briefly a `paused` status here, written by a cheap model asked
   * every few steps whether the run "looked like it was going anywhere". It
   * was added on 2026-09-22 and removed the same day, at the owner's
   * instruction, for reasons worth keeping:
   *
   *   - The signal was weak. On the one real stalled run that motivated it,
   *     only 6 of 44 calls were literal repeats -- so the detector was
   *     guessing, and a guess was given the power to end work.
   *   - A false positive cost hours. The owner keeps several unwatched
   *     sessions; a run stopped by mistake sits until someone notices.
   *   - No other tool the owner uses does this. Claude Code has no step
   *     ceiling and no second model watching the first; a task runs until it
   *     is done, breaks, or is interrupted by the person.
   *
   * A model given a task works until it finishes, fails, or is stopped by the
   * person who asked. Nothing in between is this loop's business.
   */
  readonly status: 'done' | 'blocked' | 'failed' | 'exhausted' | 'review' | 'stopped';
  readonly report: string;
  /**
   * The proof behind a `done` report (the tool's `evidence` argument): ids,
   * files, commands, measurements. It goes to the session page only, so the
   * chat answer stays the five points (owner, 2026-10-14). Absent when the
   * worker gave none, and on every status but 'done'.
   */
  readonly evidence?: string;
  /** The `result` in the Playbook's format, and the field still wrong after two send-backs. */
  readonly result?: unknown;
  readonly resultProblem?: { readonly path: string; readonly why: string };
  /**
   * The plan the person asked for (the tool's `plan` argument), apart from
   * the report: shown under it in the chat and alone on the Plan page. Absent
   * when the worker gave none, and on every status but 'done'.
   */
  readonly plan?: string;
  /** Interactive MCP Apps collected from successful tool results in this turn. */
  readonly apps?: readonly McpApp[];
  /**
   * Whether `report` is a copy of text the run already emitted as it arrived.
   *
   * True for the ordinary case: a model answers in prose, with no tool call, so
   * the words reached the screen through a `text` event while they were being
   * written -- and then again as this report. Measured 2026-09-22 on a long GPT
   * answer: the panel drew two enormous identical columns.
   *
   * A flag rather than an empty report, because the same shape means different
   * things to different readers. A panel that already showed the text should
   * not show it twice; a fan-out collecting one answer per worker
   * (`fanout.ts:296`) needs the words regardless of whether some other surface
   * saw them stream. Emptying it here blanked every worker card -- measured,
   * an hour after it looked correct.
   */
  readonly reportWasStreamed?: boolean;
  /** With status 'stopped': the person picked another model mid-turn (`switchWanted`); the router hands the work on. */
  readonly switched?: true;
  readonly messages: readonly Message[];
  readonly steps: number;
  /** Set when status is 'blocked': the daemon must ask the human. */
  readonly pending?: PendingApproval;
  /** Set when status is 'review': a diff waiting for a human to accept or reject. */
  readonly proposal?: FileProposal;
  /**
   * What the whole turn consumed, summed across every step. Cache writes and
   * thinking are parts of input and output, kept apart for the scorecard
   * (docs/PLAN-effort.md Faza 0); absent where no step reported them.
   */
  readonly usage?: { inputTokens: number; outputTokens: number; cachedTokens: number; cacheWriteTokens?: number; thinkingTokens?: number; model: string };
  /**
   * What the proof said, when one was run.
   *
   * Carried up rather than folded into `status`, because "done and proven" and
   * "done, nothing verified" are different claims and must not read the same to
   * whoever is deciding whether to merge.
   */
  readonly proof?: GateVerdict;
  /**
   * The run ended by asking the owner (ask_owner). `status` is 'done' so the
   * rail shows a question, but the WORK is not finished: the daemon must not
   * review, verify, remember or send it into a fix round before the answer.
   */
  readonly asked?: true;
  /**
   * Plan steps still open when the run ended after its automatic continues.
   * Said with the outcome so a "done" with work left is never read as finished.
   */
  readonly openSteps?: readonly string[];
  /** The run did work the person should see, and what of it is not shown (visual-proof.ts). */
  readonly visual?: VisualVerdict;
}

export interface LoopOptions {
  readonly provider: Provider;
  /** The provider's name as the panel shows it; the worker is told it is this one. */
  readonly workerLabel?: string;
  /** Workers that ran this same request before this one and stopped, oldest first. */
  readonly workedBefore?: readonly string[];
  readonly ctx: PolicyContext;
  readonly system: string;
  /**
   * The language of the person this run answers (reply-lang.ts). Told to the
   * model as the system prompt's last word, and decides whether Cyrillic is
   * turned to Latin: only for Serbian -- an English reader has no use for a
   * transliteration. Absent: no language line, and Latin conversion as before.
   */
  readonly replyLang?: ReplyLang;
  /** The last answer the person got before this message: the same one again is sent back (repeat-answer.ts). */
  readonly previousAnswer?: string;
  readonly renderNext?: () => Promise<string | undefined>;
  /**
   * The OWNER's reply language, for the tools that write the owner's own files
   * (journal, todo): those are read by the owner whoever's turn it is.
   * Absent: Serbian latinica, as before the setting.
   */
  readonly ownerLang?: ReplyLang;
  /**
   * The supervisor's direction, still being asked for (daemon.ts). The work
   * starts at once: reads run while the supervisor thinks, and the FIRST call
   * that could change anything -- and `done` -- waits for it (see
   * needsDirection). Resolves with null when no supervisor answered: the turn
   * goes on, exactly as a gate that blocked would have. Never rejects.
   */
  readonly gate?: { readonly direction: Promise<string | null> };
  readonly task: string;
  /**
   * Images that belong to THIS task.
   *
   * The task is appended as a fresh user message below, after the history.
   * Without this the pictures exist only on the history copy of the same
   * message, and the model answers the last one it was given -- the copy
   * without them. Measured 2026-09-20: a model told to name the colour of a
   * solid red square replied that no image had reached it, while every
   * format test was green.
   */
  readonly images?: readonly Attachment[];
  /**
   * Messages the person sent while this run was working (daemon.ts inbox).
   *
   * Asked once at the top of every step, where the conversation is always
   * complete: every call of the previous step has its result, and the next
   * model call has not started. Nothing streaming or running is cut short to
   * deliver them -- they wait for the step to end. Each one becomes an
   * ordinary user message, so the model reads it with a person's authority,
   * not as tool output. Taking empties the inbox: a message handed here is
   * this run's, and is never also replayed as a new turn.
   */
  readonly takeInbox?: () => Promise<readonly Message[]>;
  /**
   * Whether the person has a message waiting for this run (the inbox above).
   * Polled with Stop while a tool runs: a waiting message kills the running
   * command the way Stop does, and the step's later calls are not started, so
   * the message reaches the worker at once rather than after a 10-minute hang
   * (measured 2026-10-27: 17:41 message, seen 17:48). The model's own answer
   * is not cut short.
   */
  readonly messageWaiting?: () => boolean;
  /**
   * Whether the person picked another model for this session while the run
   * works. Checked between two complete steps, like the inbox: true ends the
   * run as 'stopped' with `switched`, and the router continues the same turn
   * on the new model (router.ts).
   */
  readonly switchWanted?: () => boolean;
  /**
   * A ceiling on steps. ABSENT BY DEFAULT, and absent means no ceiling.
   *
   * See the note where it is read: the 40 that used to live there was never
   * passed by anything and ended most of this machine's recorded runs. It
   * survives only for a caller that genuinely wants a bound, such as a test.
   */
  readonly maxSteps?: number;
  /** Shared across attempts; counts model requests, not individual tool calls. */
  readonly stepBudget?: {
    limit: number;
    used: number;
    exhausted?: LoopOutcome;
    /** Steps added each time the budget runs low and the work has moved since the last share. Absent: a fixed limit. */
    readonly growBy?: number;
    /** A file changed or a plan step finished since the last share, by any worker of this turn. */
    moved?: boolean;
  };
  /** Standard limit for a DeepSeek light turn that grows past its estimate. */
  readonly extendStepBudgetTo?: number;
  /**
   * When to fold the conversation mid-run. Bytes, matching the daemon's own
   * budget for the stored transcript; absent uses the same default.
   */
  readonly historyBudgetBytes?: number;
  /** Prior conversation, so a second provider can resume where the first stopped. */
  readonly history?: readonly Message[];
  /**
   * The step list an EARLIER worker left open on this same task -- a handover
   * inside the turn (router.ts) or a fix turn after it (fix-it.ts).
   *
   * Measured 2026-10-11: GPT planned six steps, marked four done and failed;
   * Claude took over, committed the work and answered "done" without ever
   * calling `plan`. The panel kept GPT's list at "4 of 6 done" beside a done
   * answer, and the open-step check never fired because the new worker's loop
   * started with no plan at all. Inherited, the list is the new worker's: it is
   * shown it, the panel redraws it under the new worker, and `done` is sent back
   * while its steps are open -- whichever worker failed and whichever took over.
   */
  readonly inheritedPlan?: Plan;
  readonly approvedExecution?: boolean;
  readonly onEvent?: (e: LoopEvent) => void;
  /**
   * Paths THIS run changed, as its own tools changed them: the path a
   * `write`/`edit` named, and the paths git shows changed across a shell
   * command. Absolute paths; '*' when a call may have changed files that
   * cannot be named (git did not answer) -- "review everything", never
   * "nothing changed".
   *
   * The daemon's end-of-turn diff sees the whole folder. In a checkout another
   * session is also writing in, that diff files the other session's work under
   * this turn -- measured 2026-09-25: a turn that wrote nothing was reviewed
   * three times for "+59 -4" another session made, and rejected for it.
   */
  readonly onTouched?: (paths: readonly string[]) => void;
  /**
   * Approvals the human has already granted, by fingerprint. A fingerprint binds
   * to the exact call, so a yes cannot be replayed onto a different target.
   */
  readonly approved?: ReadonlySet<string>;
  /** Tools from other processes. Offered alongside the built-ins, gated identically. */
  readonly mcp?: McpRegistry;
  /**
   * An MCP server whose tools are ALL offered, past the word filter: the app a Copilot room answers
   * for, and that app's free tools in a session that works with it (daemon.ts). What this turn's
   * view of the registry holds decides what "all" is -- a member's view holds none of them.
   */
  readonly offerServer?: string;
  /** Pause before a repeated poll of a still-running job (JOB_POLL_PACE_MS). Tests set 0. */
  readonly jobPollPaceMs?: number;
  /** The existing merge queue. Without it, submit_merge reports that it is unconfigured. */
  readonly jobq?: JobqConfig;
  /** How submit_merge merges in a repository with no queue (mq.ps1). Ignored when `jobq` is set. */
  readonly mq?: MqFallback;
  /**
   * How submit_merge merges in ANOTHER repository (jobq.ts MqRouteFor): the
   * tool's `repo` names the folder, this answers with that repository's own
   * route. Absent, `repo` is refused.
   */
  readonly mqFor?: MqRouteFor;
  /**
   * Asked between steps, and polled WHILE a tool runs. Only a local process is
   * ever interrupted mid-call (its tree is killed); a file write is never cut short,
   * because a half-written file is worse than one more tool call.
   */
  readonly shouldStop?: () => boolean;
  /** What each step sends, measured (turn-context.ts): the last call is what the turn page shows. */
  readonly contextSink?: (s: SentStats) => void;
  /**
   * Run the repository's proof before accepting `done`.
   *
   * A failing proof is handed back as a tool ERROR and the loop continues, so
   * the worker fixes what the proof named rather than the turn ending on a
   * claim nothing checked. Off by default: a session working in a directory
   * with no proof command, or one being used for conversation, should not pay
   * for a test run on every answer.
   */
  readonly proveBeforeDone?: boolean;
  /**
   * The folder as it was when the TURN began (work-probe.ts turnState), so a worker that took
   * the turn over is held to the first one's changes too. Absent: taken when this run starts.
   */
  readonly startState?: Promise<string | null>;
  /**
   * Creative work without code (creative.ts): every `done` and prose ending is
   * proven by the scene the worker saved -- read back from disk here -- and a
   * render it opened with view_media, instead of the repository's code proof.
   */
  readonly creative?: boolean;
  /**
   * Run one focused sub-task and return its report.
   *
   * Supplying it is what offers the `delegate` tool at all. A delegate is run
   * WITHOUT this callback, which is how "a delegate cannot delegate" is
   * enforced by the tool list rather than by a sentence in a prompt.
   */
  readonly delegateTo?: (task: string, ctx: PolicyContext, agent?: string, mode?: 'read' | 'write' | 'box', boxCli?: string, tier?: 'standard') => Promise<{ report: string; ok?: boolean }>;
  /**
   * Offer `mode: "box"` on `delegate`: a write delegate whose work is done by
   * a vendor CLI with all its own tools inside an isolated container
   * (box-runner.ts). Only alongside `adopt`, and only when the daemon has the
   * box switched on and a credential for it.
   */
  readonly box?: string;
  /**
   * The CLIs the box can run now ('claude', 'codex'), first = default. With
   * more than one, `delegate` offers `box_cli` to choose; its values are
   * exactly this list.
   */
  readonly boxClis?: readonly string[];
  /**
   * Bring a write delegate's commits into this worker's branch (write-delegate.ts).
   * Supplying it is what offers `adopt` AND `mode: "write"` on `delegate`: a
   * write delegate whose work cannot be brought back is not worth offering.
   * The daemon withholds it in plan mode; a delegate never gets it.
   */
  readonly adopt?: (branch: string, ctx: PolicyContext) => Promise<{ ok: boolean; text: string; paths?: readonly string[] }>;
  /** How many `delegate` calls of ONE step run at once. Default 4. */
  readonly delegateParallel?: number;
  /**
   * Named agents this turn may hand a sub-task to.
   *
   * Listed inside the delegate tool's description so the model can choose one.
   * Empty, or absent, and delegation works exactly as it did -- one anonymous
   * general-purpose worker.
   */
  readonly agents?: readonly Agent[];
  /**
   * Store a name for the session this turn belongs to.
   *
   * Supplying it is what offers `rename_session` at all -- the same mechanism
   * `delegateTo` uses. A delegate runs without it, so a sub-task physically
   * cannot relabel the session that spawned it.
   *
   * Returns the reason on refusal, so the model is told WHY rather than
   * seeing a call that appears to have worked. The commonest refusal is the
   * deliberate one: the person already named this session themselves.
   */
  readonly renameSession?: (
    title: string,
    task?: string,
  ) => Promise<{ ok: true } | { ok: false; error: string }>;
  /** Commit turns only: confirm a disposable untracked file by path and hash. */
  readonly scratch?: (path: string, reason: string) => Promise<{ ok: true } | { ok: false; error: string }>;
  /**
   * The sources `recall` may read in this turn, including for delegates.
   * Supplying them offers the tool (see owner-tools.ts).
   */
  readonly recall?: RecallSources;
  /**
   * Reads THIS session's log whole (Store.allRecords), bound by the daemon to
   * the session it runs. Supplying it is what offers the `history` tool (history-tool.ts).
   * Not given to delegates: their run is not the session's conversation.
   */
  readonly sessionLog?: () => Promise<readonly Record_[] | null>;
  /**
   * Reads the log of the Copilot session this session's run_in_copilot work went to,
   * bound by the daemon (copilot-scope.ts). Supplying it offers `copilot_log`; it takes no id,
   * so no other folder's Copilot session can be named.
   */
  readonly copilotLog?: () => Promise<readonly Record_[] | null>;
  readonly sessionToolImages?: (ids: readonly string[]) => Promise<ToolImageLoad>;
  /**
   * Offer `ask_owner`. Only the top-level worker: a delegate has no owner to
   * ask, and a question it raised would end the parent's run.
   */
  readonly askOwner?: boolean;
  /**
   * The caller reads the whole result (a Consensus worker, its judge):
   * the five-point answer shape is not imposed. Measured 2026-11-01: five
   * workers squeezed into three sentences a point said "we made a plan" and
   * no plan reached the person.
   */
  readonly fullAnswer?: boolean;
  /**
   * Take this turn's words for the owner's Obsidian log. Supplying it is what
   * offers `journal`. The daemon WRITES at the end of the turn, when proof,
   * review and verification are known and can be added as measured facts.
   */
  readonly journal?: (entry: JournalEntry, provider: string) => void;
  /**
   * Add to / close an item of the owner's TODO list. Supplying it is what
   * offers `todo`; the daemon writes, numbers and places it (todo-file.ts).
   */
  readonly todo?: (input: Readonly<Record<string, unknown>>) => Promise<{ ok: true; text: string } | { ok: false; error: string }>;
  /**
   * The Copilot room's digest session: the team's room skills and proposals
   * (owner-tools.ts ROOM_REVIEW_TOOL). Supplying it is what offers `room_review`;
   * the daemon does every cloud write.
   */
  readonly roomReview?: (input: Readonly<Record<string, unknown>>) => Promise<{ ok: true; text: string } | { ok: false; error: string }>;
  /**
   * Search the live web and run bounded multi-source research (research.ts).
   * Supplying it is what offers `web_search` and `research` -- to owner AND
   * delegate sessions alike, since both only READ the public web. The daemon
   * builds these closures per session so the per-turn search cap
   * (research.ts SessionBudget) is the caller's to own, not the loop's.
   */
  readonly webResearch?: {
    readonly search: (query: string, max?: number) => Promise<WebSearchResult>;
    /** The worker's own vendor search (DeepSeek, Kimi, Gemini), by provider id: answers its `web_search` instead of the generic backends. */
    readonly nativeSearch?: Readonly<Record<string, (query: string, max?: number) => Promise<WebSearchResult>>>;
    readonly generic?: false;
    readonly research: (question: string, depth?: number) => Promise<ResearchResult>;
  };
  /**
   * Tools the host answers itself (copilot-tools.ts HostTools): today the
   * owner's Copilot turns get put_file and Senka's read-only session tools.
   * Supplying it is what offers them.
   */
  readonly hostTools?: HostTools;
  /**
   * Publish pages the team opens by link (pages.ts). Supplying it is what
   * offers publish_page / list_pages / page_data; each call still goes
   * through the policy gate, so plan mode refuses the writes.
   */
  readonly pages?: PageTools;
  /**
   * The skill index this turn's `skill` tool reads from (skills.ts): user,
   * enabled-plugin and repository skills, already loaded. Supplying it is what
   * offers `skill` at all -- same mechanism as `recall`. Delegates get it too;
   * reading a procedure is no more authority than reading a file.
   */
  readonly skills?: readonly SkillEntry[];
  /**
   * Write a new global skill (skills.ts `writeSkill`). Supplying it is what
   * offers `create_skill` -- owner-only, and never given to a delegate: a
   * sub-task has no standing to change the owner's global setup. The daemon
   * asks for approval before calling this (see the fingerprint check in the
   * loop); by the time this runs, approval has already been granted.
   */
  readonly createSkill?: (input: Readonly<Record<string, unknown>>) => Promise<CreateSkillResult>;
  /**
   * Create/list/pause/resume/remove a scheduled or one-shot future turn
   * (schedule.ts). Supplying it is what offers `schedule` at all -- the same
   * mechanism `delegateTo`/`renameSession` use, and for the same reason: a
   * delegate runs without it, so a sub-task cannot create unattended work a
   * level down where nobody is watching for it. Only the top-level worker of
   * an OWNER session gets it (daemon.ts), never a non-owner actor's turn.
   */
  readonly schedule?: (input: Readonly<Record<string, unknown>>) => Promise<{ ok: true; text: string } | { ok: false; error: string }>;
  /**
   * The daemon's background processes, bound to this session (background.ts).
   * Supplying it is what offers bg_start/bg_output/bg_list/bg_stop/bg_wait/
   * bg_watch; a delegate runs without it.
   */
  readonly background?: BgBinding;
  /**
   * The built-in headless browser (browser.ts). Supplying it is what offers
   * its tools; absent when this machine has no Chrome/Edge. Every call still
   * passes the same policy gate first.
   */
  readonly browser?: BrowserHandle;
  /** The owner's own Chrome over loopback CDP (chrome-attach.ts); it gates each call itself, with the live tab in ctx.chrome. */
  readonly chrome?: { readonly tools: readonly ToolDefinition[]; call(name: string, input: Readonly<Record<string, unknown>>, ctx: PolicyContext, signal?: AbortSignal): Promise<ToolResult> };
  /**
   * Keep going while the plan has open steps. On unless `false` -- the owner's
   * standing rule is that a plan is carried out to the end. `false` is the kill
   * switch (daemon: SENKA_AUTO_CONTINUE=0).
   */
  readonly autoContinue?: boolean;
  /**
   * The owner's Loop switch (per session, on by default in the interface).
   *
   * On: a run that stops before the task is finished is sent back to work
   * for as long as it keeps making progress -- more plan continues, more
   * promise refusals, a finish check on every prose ending after edits, and
   * the proof before any finish. The only way to end early is `ask_owner`.
   * Bounded by progress, never by a step count: a run that is sent back and
   * changes nothing twice in a row is let go (see `loopBudget`).
   */
  readonly loop?: boolean;
  /**
   * The branch facts (branch-facts.ts), measured afresh. Called at every
   * mid-run fold and put first in its summary: the fold rewrites the
   * conversation anyway, and a run an hour in needs the branch as it is now.
   * Never throws by contract; a rejection is still caught and said.
   */
  readonly branchFacts?: () => Promise<string>;
}

/** How many times one run is sent back to an open plan. See `planContinues`. */
export const MAX_PLAN_CONTINUES = 2;

/** Loop mode: pushes in a row with no new work before the run is let go. */
export const LOOP_MAX_STALLS = 2;
/** Loop mode: hard ceiling on pushes in one run, so no guard can spin forever. */
export const LOOP_MAX_PUSHES = 20;

/** What a Loop-mode run is told when it stops talking after changing files. */
export const LOOP_FINISH_CHECK = [
  'LOOP is on: the owner wants this task carried to the end with no reports in between.',
  'Before you stop, check the work against the ORIGINAL task: run the tests or the proof, and look for anything the task asked for that is not done yet.',
  'If something is missing or broken, fix it now and check again -- do not describe it, do it.',
  'If everything is done and verified, call `done` with ONE short final answer: what was done and how it was proven.',
  'The ONLY way to stop before the task is finished is `ask_owner` -- when you truly cannot go on without the owner (deleting data, production, or a decision only they can make). Never answer a question of your own on their behalf.',
].join('\n');

/**
 * What a run is told when it ends on a question in prose while there is still
 * work to do -- open plan steps, or (Loop) changed files. Once per run: the
 * question is routed, never answered for the owner and never pushed past.
 */
export const LOOP_QUESTION_CHECK = [
  'Your answer ends on a question, and the work is not finished.',
  'If it asks whether to continue: do not ask -- continue with the work now.',
  'If it is a real question only the owner can answer, call `ask_owner` with it (problem, question, options, expected answer) -- that is the one card the owner reads. Never answer it yourself.',
].join('\n');

/**
 * Appended to the task of a worker that inherits an open step list. The whole
 * list, done steps and ids included: `plan` replaces the list, so a worker
 * shown only the open steps would resend a shorter one and the finished steps
 * would vanish from the panel.
 */
export function inheritedPlanNote(plan: Plan): string {
  const lines = plan.steps.map((s) => `  [${s.id}] ${s.state === 'done' ? '✓ done' : s.state === 'running' ? '▸ running' : `· ${s.state}`} -- ${s.text}${s.note !== undefined ? ` (${s.note})` : ''}`);
  return [
    '',
    '',
    'PLAN TAKEN OVER: the worker before you kept this step list for the task and did not finish it. It is yours now, and it is what the owner sees on screen:',
    ...lines,
    'As each open step is finished -- or found already finished -- mark it done with `plan`, resending the WHOLE list with the same ids. Mark a step blocked with a note saying why when you cannot do it. Do not call `done` while pending or running steps can still be done.',
  ].join('\n');
}

/** Steps left when a changed turn is told to wrap up, or a growing budget gets its next share. */
const WRAP_UP_STEPS = 6;

/**
 * Told to a worker on a step-capped turn (classify.ts stepCapFor). Until
 * 2026-11-20 the cap was never said: a light turn (the owner asked WHY
 * something failed) spent all 20 steps re-reading files for an older
 * unfinished fix, and ended "exhausted" with no answer at all. The first part
 * stays the same every step (prompt cache); warnings join as the budget runs down.
 */
export function stepBudgetNote(limit: number, used: number, wrote: boolean, approvedExecution = false, unshown = false, growBy?: number): string {
  const left = Math.max(0, limit - used);
  const lines = [
    // The first share, not the current limit: this line stays the same after the budget grows.
    `STEP BUDGET: Senka allows ${growBy === undefined ? `${limit} model steps in this turn` : `${growBy} model steps in this turn, and ${growBy} more whenever they run low and a file changed or a plan step was finished since the last share`}. ${approvedExecution
      ? 'Use the latest message to continue the approved plan. Answer any question it contains and complete the remaining approved work.'
      : "Do what the owner's LATEST message asks (a question gets an answer, not a fix); do not take up earlier unfinished work it does not ask for."} ` +
      // Session 944a6769 (2026-11-29) followed a render with `tail` of its log until the budget ran out mid-render.
      'Waiting with bg_wait on a background process that is still running is not charged to this budget; every bash look at its progress (tail, ls of its files) is one step.',
  ];
  // Session 7f542762 spent most of its budget exploring and changed no files.
  if (!wrote && used >= Math.ceil(limit / 2) && left > 2) {
    lines.push(`HALFWAY: ${used} of ${limit} steps used and no file changed yet. If the owner asked for a change, use what you have read to work on the next open item.`);
  }
  if (wrote && left > 2 && left <= WRAP_UP_STEPS) {
    lines.push('WRAP-UP: At most 6 steps left. Prioritize any remaining verification and delivery. If commit and merge submission are part of this task, complete them before calling `done`. Do not start a new part of the work now (a new dependency, module or tool): it cannot be finished and proved in these steps, so name it as still open in `done`. Update your plan as each step finishes.');
    // Session 465f101a (2026-12-03): changed web/app.js, heard of the visual proof only as done's refusal on its last step.
    if (unshown) lines.push('This turn changed a screen, a scene or a picture and has not shown it yet, and `done` is refused until it is: keep 3 of these steps for it -- browser_screenshot with `save` (or a render into your downloads folder), view_media on it, publish_page with `gallery` -- then `done` with `visual`.');
  }
  if (left === 2) {
    lines.push('LAST STEPS: 2 steps left, this one included. If finished steps are still marked open, use this step to update the whole plan and reserve the final step for `done`. Otherwise call `done` now with what you have and what is still open.');
  } else if (left < 2) {
    lines.push(`LAST STEPS: ${left} step(s) left, this one included. Call \`done\` NOW with what you have and what is still open.`);
  }
  return lines.join('\n');
}

function openStepText(step: PlanStep): string {
  return step.state === 'blocked' ? `${step.text} (${step.note})` : step.text;
}

/** What the model is told when it stops with plan steps still open. */
export function continueMessage(plan: Plan): string {
  const open = plan.steps.filter((s) => s.state === 'pending' || s.state === 'running');
  return [
    `Your plan still has ${open.length} pending or running step(s):`,
    remaining(plan),
    '',
    'The owner\'s standing rule: an approved plan is carried out to the end, without stopping between steps and without asking whether to continue.',
    'Do the next open step NOW. If a step is actually finished, mark it done with `plan`. If a step truly cannot be done, mark it blocked with a note saying why and move on.',
    'The only questions allowed are about deleting data or touching production -- use `ask_owner` for those.',
  ].join('\n');
}

/**
 * Every tool input becomes an object before anything reads it.
 *
 * A provider can hand over `null`, a list or a bare value as a call's input;
 * everything downstream reads `input.<field>` and a `null` threw there,
 * leaving the call without a result. Such an input is carried as
 * `__parse_error`, which the per-call check below answers in words.
 */
function withObjectInputs(turn: Turn): Turn {
  const bad = (i: unknown): boolean => i === null || typeof i !== 'object' || Array.isArray(i);
  if (!turn.toolCalls.some((c) => bad(c.input))) return turn;
  return {
    ...turn,
    toolCalls: turn.toolCalls.map((c) =>
      bad(c.input) ? { ...c, input: { __parse_error: JSON.stringify(c.input) ?? String(c.input) } } : c,
    ),
  };
}

/**
 * What the model is told when its tool arguments were not valid JSON.
 *
 * The tail is quoted because the usual cause is visible there: arguments cut
 * off at the output limit, often after the model began repeating itself. A
 * model shown its own "Kraj. Kraj. Kraj." stops writing it; one told only
 * "invalid" writes the same call again.
 */
export function malformedArgsMessage(tool: string, raw: string): string {
  const tail = raw.length > 120 ? `...${raw.slice(-120)}` : raw;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    return [
      `ERROR: the arguments of this ${tool} call were not valid JSON (${raw.length} characters: ${why}). Nothing was run.`,
      raw.length > 4000
        ? 'That length usually means the call was cut off at the output limit. Send a much shorter call -- short one-line texts, no repetition.'
        : 'Send the call again with well-formed JSON arguments.',
      `The arguments ended with: ${JSON.stringify(tail)}`,
    ].join('\n');
  }
  // Parsed, so nothing was cut off: the shape is what is wrong.
  const kind = parsed === null ? 'null' : Array.isArray(parsed) ? 'a list' : `a ${typeof parsed}`;
  return [
    `ERROR: the arguments of this ${tool} call were valid JSON but ${kind}, not an object of named arguments. Nothing was run.`,
    'Send the arguments as one JSON object whose keys are the parameter names.',
  ].join('\n');
}

export function searchFor(web: LoopOptions['webResearch'], provider: string) {
  return web?.nativeSearch?.[provider] ?? (web?.generic === false ? undefined : web?.search);
}

/** Chat and work share the same validation and policy gate for the public web. */
export async function runWebSearch(search: ReturnType<typeof searchFor>, input: Readonly<Record<string, unknown>>, ctx: PolicyContext) {
  let text: string;
  let result: WebSearchResult | undefined;
  const query = input?.['query'];
  const max = input?.['max'];
  const invalid = typeof query !== 'string' || query.trim() === '' || query.length > 2_000 ||
    Object.keys(input).some(key => key !== 'query' && key !== 'max') ||
    (max !== undefined && (typeof max !== 'number' || !Number.isInteger(max) || max < 1 || max > 10));
  if (search === undefined) {
    text = 'ERROR: web search is not available to this worker';
  } else if (invalid) {
    text = 'ERROR: Give a search query of 1–2,000 characters and optionally 1–10 sources';
  } else if (redact(query) !== query) {
    text = 'ERROR: Never send credentials to web search';
  } else {
    const verdict = await gate({ tool: WEB_SEARCH_TOOL.name, input }, ctx);
    if (verdict.kind === 'deny' || (verdict.kind === 'ask' && ctx.approved?.has(verdict.fingerprint) !== true)) {
      text = `ERROR: Refused by policy: ${verdict.reason}`;
    } else {
      try {
        const r = await search(query, max);
        const sources = r.sources.filter(({ url }) => {
          if (!URL.canParse(url) || redact(url) !== url) return false;
          const u = new URL(url);
          return u.protocol === 'https:' && !u.username && !u.password && !isPrivateHost(u.hostname);
        });
        result = { ...r, sources };
        const sourcesText = sources.length === 0 ? '(no sources returned)' : sources.map(s => `- ${s.title}: ${s.url}`).join('\n');
        text =
          (r.fallback !== undefined ? `NOTE: answered by ${r.backend ?? 'gemini'}, not the first backend (${r.fallback}). ` : '') +
          (r.grounded ? '' : 'WARNING: the vendor returned no grounding metadata -- this answer is NOT confirmed as searched. ') +
          `${r.answer}\n\nSources:\n${sourcesText}`;
      } catch (e) {
        text = `ERROR: ${e instanceof Error ? e.message : String(e)}`;
      }
    }
  }
  return { text: redactKnown(text), ok: result !== undefined, sources: result?.grounded ? result.sources : [] };
}

/**
 * A tool's result with every known key value replaced, before the model, the
 * journal on disk or any check sees it. Measured 2026-10-24: a Kimi `bash` call
 * printed four vault keys and the raw output went to both.
 */
export function redactResult(r: ToolResult): ToolResult {
  // Said when it happens: the text is no longer verbatim, and a worker that
  // wrote it back would put REDACTED into a file where a real value was.
  const scrub = (s: string): string => {
    const out = redactKnown(s);
    return out === s ? s : `${out}\n[Senka: key values in this output were replaced by REDACTED. It is not verbatim -- never write it back to a file.]`;
  };
  if (r.ok) return { ...r, content: scrub(r.content) };
  if ('error' in r && typeof r.error === 'string') return { ...r, error: scrub(r.error) };
  return r;
}

function resultText(r: ToolResult): string {
  if (r.ok) return r.content;
  if ('needsApproval' in r) return `BLOCKED, awaiting human approval: ${r.reason}`;
  if ('needsReview' in r) return `PROPOSED, awaiting human review: ${r.proposal.path}`;
  return `ERROR: ${r.error}`;
}

/**
 * Fold the conversation once it passes this many bytes.
 *
 * The same number the daemon has always used for the stored transcript
 * (`daemon.ts`), not a second budget invented for this file: two numbers that
 * mean "the context window" would drift apart, and the one that drifted low
 * would fold work away for no reason.
 */
const HISTORY_BUDGET_BYTES = 400_000;

/**
 * A smaller fold point for a worker whose quota the history is spent from.
 *
 * Every step resends the whole conversation, so a long Kimi turn added up to
 * 2-6.6 MILLION input tokens (scorecard, 2026-10-24/25) and the Kimi For
 * Coding weekly limit ran out. Half the default halves what each step sends.
 * shortcut: 200 KB is half the default, not a measured optimum; tune it from
 * scorecard inputTokens once a week of Kimi turns has run with it.
 */
export const PROVIDER_HISTORY_BUDGET_BYTES: Readonly<Record<string, number>> = { kimi: 200_000, gpt: 200_000, gemini: 200_000 };

/** The fold point for one run: an explicit budget, else the provider's, else the default. */
/** Owner's decision (docs/PLAN-kontekst-usteda.md, Phase 6): never lower without a new one. */
export const FRESH_START_TOKENS = 600_000;

export function historyBudgetFor(providerId: string, explicit?: number): number {
  return explicit ?? PROVIDER_HISTORY_BUDGET_BYTES[providerId] ?? HISTORY_BUDGET_BYTES;
}

/** How often a running tool asks whether Stop was pressed. */
const STOP_POLL_MS = 250;

/** Asked from a timer: a question that throws is "no message", never a crash. */
function messageWaits(q: (() => boolean) | undefined): boolean {
  try {
    return q?.() === true;
  } catch {
    return false;
  }
}

/** Calls that can run for minutes: not started while the person's message waits. */
const MAY_HANG = new Set(['bash', 'powershell', 'bg_wait']);

export const NOT_RUN_FOR_MESSAGE =
  'NOT RUN: the owner sent you a new message, which follows. Read it and answer it before anything else; run this again only if it still fits.';
export const STOPPED_FOR_MESSAGE =
  'Stopped by Senka: the owner sent you a new message while this ran, so it was killed at once (process tree killed). ' +
  'The message follows: read it and answer it before anything else; run this again only if it still fits.';

/**
 * Run `work`, but give up on it the moment Stop is pressed.
 *
 * The model's own answer is the longest wait in a turn -- a CLI step thinks
 * for minutes -- and until 2026-09-25 Stop was checked only BEFORE it and
 * after it. The panel said "stopping after this step" and kept spinning until
 * the model finished a step nobody wanted any more. The owner: "I want it to
 * stop now."
 *
 * So the wait is raced against the stop question. On Stop the signal is
 * aborted -- a CLI's process tree is killed, an HTTP request is cancelled --
 * and this resolves at once without waiting for `work` to notice.
 *
 * The abandoned promise is given a catch on purpose. Its rejection is the
 * abort just requested (or a late failure of a step the person has already
 * cancelled); nobody is waiting for it, and left unhandled it would crash the
 * daemon. A failure that arrives BEFORE Stop is not touched: it is rethrown.
 */
export async function untilStopped<T>(
  work: (signal: AbortSignal) => Promise<T>,
  shouldStop: (() => boolean) | undefined,
): Promise<{ readonly stopped: true } | { readonly stopped: false; readonly value: T }> {
  const abort = new AbortController();
  const asked = (): boolean => {
    // A caller whose question fails counts as Stop, as for a running tool.
    try {
      return shouldStop?.() === true;
    } catch (e) {
      console.error('untilStopped: the stop check threw -- treating it as Stop', e);
      return true;
    }
  };
  if (asked()) return { stopped: true };
  const running = work(abort.signal);
  if (shouldStop === undefined) return { stopped: false, value: await running };

  let poll: ReturnType<typeof setInterval> | undefined;
  const stop = new Promise<'stop'>((resolve) => {
    poll = setInterval(() => {
      if (asked()) resolve('stop');
    }, STOP_POLL_MS);
  });
  try {
    const first = await Promise.race([running.then((value) => ({ value })), stop]);
    if (first === 'stop') {
      // The expected rejection is the abort itself; anything else (an expired
      // login, a rate limit) is still news about the provider, so it is said.
      running.catch((e: unknown) => {
        const msg = String((e as Error)?.message ?? e);
        if (!/stopped by you|abort/i.test(msg)) console.error(`untilStopped: a step failed after Stop: ${msg}`);
      });
      abort.abort();
      return { stopped: true };
    }
    return { stopped: false, value: first.value };
  } finally {
    clearInterval(poll);
  }
}

/**
 * Is this report just a repeat of what the model already said out loud?
 *
 * Measured 2026-09-23: GPT writes its whole answer as prose and then calls
 * `done` carrying the same words. The prose is drawn as it streams and the
 * outcome box draws it again -- two identical blocks, the second labelled DONE.
 *
 * STRICT, and deliberately so. A false match hides a real answer, which is
 * worse than showing one twice: the owner would be left with a box saying
 * "done" and nothing in it. So this is equality after trimming, plus the one
 * ordinary variation on it -- a report that is the speech with a short
 * pleasantry in front, which some models add. Anything else counts as new
 * text and is shown.
 *
 * An empty report or empty speech is never a match: there is nothing to
 * compare, and an empty outcome box is not what "already shown" means.
 */
/**
 * Whether the PREVIOUS step only waited on background processes that were
 * still running when the wait ended (`bg_wait` timed out, matched, printed a
 * failure, or the process went quiet). `messages` ends with the step being
 * judged, so the previous step is the assistant message before it, paired to
 * its results by call id.
 *
 * The head words are background.ts's own (`bg_wait`, see BG_WAIT_LIVE). An
 * exit is an answer, so repeating after one is the ordinary repeat the loop
 * guards against.
 */
export function waitedOnLiveProcess(messages: readonly Message[]): boolean {
  let prev = -1;
  for (let i = messages.length - 2; i >= 0; i--) {
    if (messages[i]!.role === 'assistant') {
      prev = i;
      break;
    }
  }
  const calls = prev < 0 ? [] : (messages[prev]!.toolCalls ?? []);
  if (calls.length === 0 || calls.some((c) => c.name !== 'bg_wait' && c.name !== 'bg_output' && !isJobPoll(c.name))) return false;
  const answer = (id: string): string | undefined =>
    messages.slice(prev + 1).find((m) => m.role === 'tool' && m.toolCallId === id)?.content;
  return calls.every((c) => {
    const a = answer(c.id);
    if (a === undefined) return false;
    if (c.name === 'bg_output') return BG_OUTPUT_RUNNING.test(a);
    return BG_WAIT_LIVE.test(a) || JOB_STILL_RUNNING.test(a);
  });
}

/**
 * bg_wait's heads with the process alive. A printed failure on a live process
 * counts too (returned as an error, hence the optional `ERROR: `): measured
 * 2026-11-11, session 97a7dc96, a proof printed a flaky `✖` and went on to its
 * own rerun; each wait returned new lines, and the fifth was ended as "asked
 * for the same thing". An exit still ends the wait budget as an answer.
 * A match on a live process too (session 104a8563, 2026-11-27): a wait per run
 * of a 16-run script, each matching the next run's "done" line, ended at five.
 */
const BG_WAIT_LIVE = /^(?:ERROR: )?\S+: (timed out after \d+ s|no output at all for \d+ min|a FAILURE was printed; the process is still running|matched \/.*\/; still running)/;

/**
 * An MCP job poll (Stvorio's `check_job`, under any server prefix). Measured
 * 2026-11-04, session 1b440717: a worker polling a Seedance render was ended at
 * the fifth identical `check_job` as "asked for the same thing", while every
 * answer said `"status": "running"` and "Poll again in a few seconds".
 */
export function isJobPoll(name: string): boolean {
  return name === 'check_job' || name.endsWith('__check_job');
}

/** A poll that answers at once, so a repeat of it is paced (JOB_POLL_PACE_MS). */
const isPacedPoll = (name: string): boolean => isJobPoll(name) || name === 'bg_output';

/**
 * bg_output's head while the process still runs (background.ts `output`).
 * Measured 2026-11-07, session cb9327ac: a proof waiting for a test slot, read
 * with bg_output a minute apart, was ended at the fifth read as "asked for the
 * same thing" -- the process was alive, its answer depended on the clock.
 */
const BG_OUTPUT_RUNNING = /^\S+ "[^"\n]*" running \(pid /;

/** A job poll's answer while the job is not finished. Done, failed or error is an answer. */
const JOB_STILL_RUNNING = /"status"\s*:\s*"(queued|pending|running|processing|in_progress)"/;

/**
 * How long a repeated job poll waits before it runs. The model polls as fast as
 * it can answer (4 s apart in the incident), so without a pace the live-wait
 * budget below would run out in two minutes of a render that takes several,
 * paying a full model step for each poll.
 */
const JOB_POLL_PACE_MS = 15_000;

/**
 * Tools whose effect ACCUMULATES: the same call, made again, does something
 * new -- the wheel turns further, the key moves the cursor one more line.
 * Identical arguments are not identical work for these.
 */
export const MOVING_TOOLS: ReadonlySet<string> = new Set(['browser_scroll', 'browser_press', 'scroll', 'key']);

/**
 * Whether a repeated step of a MOVING tool is still moving: the two previous
 * runs of exactly these calls answered differently.
 *
 * Measured 2026-10-14 (session b801d0f5, a scroll-jump investigation): a
 * worker stepped up a long log with `browser_scroll` -200, five times, reading
 * where it got each time -- and was ended at the fifth as "asked for the same
 * thing". The log was really moving; the answer only hid it (browser.ts now
 * reports the scroller under the pointer). Same arguments, different answers
 * is progress. Same arguments, same answer is the stuck loop, and still ends.
 *
 * `messages` ends with the step being judged. Only judged when every call of
 * that step is a moving tool and the two steps before it were the very same
 * calls with all their answers present; anything else is false, and the step
 * is counted as an ordinary repeat.
 */
export function repeatMoved(messages: readonly Message[]): boolean {
  const steps: number[] = [];
  for (let i = messages.length - 1; i >= 0 && steps.length < 3; i--) {
    if (messages[i]!.role === 'assistant') steps.push(i);
  }
  if (steps.length < 3) return false;
  const sig = (i: number): string => JSON.stringify((messages[i]!.toolCalls ?? []).map((c) => [c.name, c.input]));
  const judged = messages[steps[0]!]!.toolCalls ?? [];
  if (judged.length === 0 || judged.some((c) => !MOVING_TOOLS.has(c.name))) return false;
  if (sig(steps[1]!) !== sig(steps[0]!) || sig(steps[2]!) !== sig(steps[0]!)) return false;
  const answers = (i: number, end: number): string | null => {
    const calls = messages[i]!.toolCalls ?? [];
    const ids = new Set(calls.map((c) => c.id));
    const results = messages.slice(i + 1, end).filter((m) => m.role === 'tool' && m.toolCallId !== undefined && ids.has(m.toolCallId));
    return results.length === calls.length ? JSON.stringify(results.map((m) => m.content)) : null;
  };
  const last = answers(steps[1]!, steps[0]!);
  const before = answers(steps[2]!, steps[1]!);
  return last !== null && before !== null && last !== before;
}

export function echoesSpeech(report: string, saidAloud: string): boolean {
  const r = report.trim();
  const s = saidAloud.trim();
  if (r === '' || s === '') return false;
  if (r === s) return true;

  // The speech ENDS with the report, or the report ends with the speech: one
  // of them carries a lead-in the other does not. Only counted when what
  // matches is nearly all of both, so a one-line report that happens to be the
  // last sentence of a long answer is still shown.
  const longer = r.length >= s.length ? r : s;
  const shorter = r.length >= s.length ? s : r;
  if (longer.endsWith(shorter) && shorter.length >= longer.length * 0.9) return true;

  // A PARAPHRASE: measured 2026-10-10 on GPT -- the prose said "Commitovan je
  // `0265e34` na `fix/...`. Sadrži: - file ..." and `done` carried the same
  // facts in one reworded paragraph. Not a single sentence was equal, so the
  // owner saw the answer twice. Counted as the same answer only when the speech
  // is about as long as the report AND most of the report's own words (hashes,
  // paths, numbers included) are in it. A report that adds something new has
  // words the speech lacks, which pulls the coverage under the line.
  if (r.length < 80 || s.length < r.length * 0.6) return false;
  const words = (t: string): Set<string> =>
    new Set(
      (t.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}._\/-]*/gu) ?? [])
        .map((w) => w.replace(/[._\/-]+$/, ''))
        .filter((w) => w.length >= 3),
    );
  const said = words(s);
  const asked = words(r);
  if (asked.size < 8) return false;
  let hit = 0;
  for (const w of asked) if (said.has(w)) hit++;
  return hit / asked.size >= 0.55;
}

/**
 * Drop tool calls nothing answered, so the transcript can be replayed.
 *
 * A `tool_use` with no matching `tool_result` is a 400 from Anthropic and an
 * equivalent refusal elsewhere -- it is not a detail, it is the difference
 * between a stopped session that can be continued and one that errors the next
 * time anyone sends a message.
 *
 * It happens whenever a turn ends between a model's calls and their answers,
 * which is exactly what the stop check inside the tool loop now does. The call
 * is DROPPED rather than given an invented answer: a fabricated "(stopped)"
 * result is a tool result the daemon made up, and the model cannot tell that
 * apart from one a tool produced.
 *
 * Mirrors the repair `compact` performs while folding, which cannot be reused
 * here because it returns early for a short conversation.
 */
function dropUnansweredCalls(messages: readonly Message[]): readonly Message[] {
  const answered = new Set<string>();
  for (const m of messages) {
    if (m.role === 'tool' && m.toolCallId !== undefined) answered.add(m.toolCallId);
  }
  return messages
    .map((m) => {
      if (m.toolCalls === undefined || m.toolCalls.length === 0) return m;
      const kept = m.toolCalls.filter((c) => answered.has(c.id));
      if (kept.length === m.toolCalls.length) return m;
      // An assistant turn left with neither prose nor calls carries nothing; it
      // is removed below rather than sent as an empty message.
      return kept.length === 0 ? { role: m.role, content: m.content } : { ...m, toolCalls: kept };
    })
    .filter((m) => m.content !== '' || (m.toolCalls ?? []).length > 0);
}

/**
 * The loop, and then the live Claude process it leaves parked let go of
 * (cli-live.ts). A run that ends -- done, a question, a stop, a failure -- is
 * never resumed by the next `send()`, and a parked process would otherwise
 * hold a CLI and its subscription session until its park timed out.
 */
export async function runAgentLoop(opts: LoopOptions): Promise<LoopOutcome> {
  // The loop's own list, held from outside: a run that THROWS (a provider
  // failure handed to the router) must let go of its parked process too.
  const seen: LoopSeen = {};
  let out: LoopOutcome | undefined;
  let failed: { readonly error: unknown } | undefined;
  try {
    out = await loopRun(opts, seen);
  } catch (e) {
    failed = { error: e };
  }
  // What the parked process consumed and no step carried: a CLI that prints
  // its usage after its tools ran, or only at its end (cli-live.ts settle).
  // A stopped run is not kept waiting for it.
  let stopped = false;
  try {
    stopped = opts.shouldStop?.() === true;
  } catch {
    stopped = true;
  }
  const { usage: late, thinking } = await settleParked(seen.messages, stopped || out?.status !== 'done' || out?.asked === true ? 0 : undefined);
  if (seen.tally !== undefined && (late !== undefined || thinking !== undefined)) {
    if (late !== undefined) addUsageTo(seen.tally, late);
    // Its own line in the session record, like every step's count (daemon persist): for a CLI with one total at its end, the only one.
    try {
      opts.onEvent?.({
        type: 'usage',
        provider: opts.provider.id,
        detail: '',
        inputTokens: late?.inputTokens ?? 0,
        outputTokens: late?.outputTokens ?? 0,
        ...(late !== undefined ? { step: { cachedTokens: late.cachedTokens, cacheWriteTokens: late.cacheWriteTokens, thinkingTokens: late.thinkingTokens } } : {}),
        ...(thinking !== undefined ? { thinking } : {}),
        ...(seen.tally.model !== '' ? { model: seen.tally.model } : {}),
      });
    } catch (e) {
      console.error(`agent-loop: the late usage was counted but its event was not delivered: ${String(e)}`);
    }
  }
  if (failed !== undefined) {
    // Whatever ends the run by THROWING -- a vendor failure handed to the
    // router, a tool or a state read blowing up -- takes what the earlier steps
    // spent with it, so whoever catches it can charge it (TODO -316). Before
    // this, the tally died here and the ledger called the run free.
    attachSpent(failed.error, seen.tally);
    throw failed.error;
  }
  return out as LoopOutcome;
}

/** Add one step's usage to the turn's tally (the same object the outcome returns). */
function addUsageTo(tally: NonNullable<LoopSeen['tally']>, u: { inputTokens: number; outputTokens: number; cachedTokens?: number; cacheWriteTokens?: number; thinkingTokens?: number }): void {
  tally.inputTokens += u.inputTokens;
  tally.outputTokens += u.outputTokens;
  tally.cachedTokens += u.cachedTokens ?? 0;
  if ((u.cacheWriteTokens ?? 0) > 0) tally.cacheWriteTokens = (tally.cacheWriteTokens ?? 0) + u.cacheWriteTokens!;
  if ((u.thinkingTokens ?? 0) > 0) tally.thinkingTokens = (tally.thinkingTokens ?? 0) + u.thinkingTokens!;
}

/** What runAgentLoop can still read after loopRun throws. */
interface LoopSeen {
  messages?: readonly Message[];
  tally?: { inputTokens: number; outputTokens: number; cachedTokens: number; cacheWriteTokens?: number; thinkingTokens?: number; model: string };
}

async function loopRun(opts: LoopOptions, seen: LoopSeen): Promise<LoopOutcome> {
  /**
   * How many steps a run may take. Unlimited unless the caller says otherwise.
   *
   * There was a ceiling of 40 here, hard-coded, with no way to change it:
   * `opts.maxSteps` was never passed by anything (measured 2026-09-22 across
   * `daemon.ts` and `web/`). It ended runs with "Stopped after 40 steps
   * without calling done", which reads as a verdict on the model and is not
   * one -- it was a number someone typed.
   *
   * It is gone because nothing justified it. Measured the same day, on this
   * machine's own sessions: of three recorded runs, TWO were ended by a limit
   * rather than by finishing. A guard that stops most of the work it guards is
   * not a guard.
   *
   * What made 40 feel necessary was the missing fold above: without mid-run
   * compaction a long run eventually died against the provider's context
   * limit, and a low ceiling kept it from ever getting there. The fold is the
   * real fix, so the ceiling has nothing left to do.
   *
   * A run now ends the way it ends anywhere else: the model finishes, the
   * model fails, the provider refuses, or the person stops it. `maxSteps`
   * survives as an option for a caller that genuinely wants a bound -- a test,
   * or a job someone deliberately wants capped -- and is absent by default.
   */
  const maxSteps = opts.maxSteps ?? Number.POSITIVE_INFINITY;
  let folderRules = newFolderRulesState();

  /**
   * The last proof failure, verbatim, and how many times it has repeated.
   *
   * See where they are used: identical text means the model changed nothing,
   * which is the only shape of endless loop measured in this system.
   */
  let lastProofFailure: string | null = null;
  let repeatedProofFailures = 0;
  /**
   * The last step's tool calls, and how many times they have repeated exactly.
   *
   * The second shape of endless loop, and the same principle as the proof one
   * below: a model asking for the IDENTICAL calls, with identical arguments,
   * having already seen their results, is not working -- it is stuck in a way
   * no amount of further turns will change. Measured 2026-09-22 when the step
   * ceiling came off: a worker that only ever called `write` with the same path
   * and content ran until it was killed by hand.
   *
   * Compared on name AND arguments, so a model reading two different files, or
   * writing twice to different paths, is untouched. Only literal repetition
   * counts, which is a fact rather than a judgement about progress.
   */
  let lastCallSignature: string | null = null;
  let repeatedCalls = 0;
  const REPEAT_LIMIT = 5;
  /** The fifth repeat was answered with a warning instead of ending the run. */
  let repeatWarned = false;
  /**
   * Repeats of a step that only waited on a still-running background process
   * (waitedOnLiveProcess). Not a repeat in the sense above: measured 2026-10-12,
   * a worker waiting on a long test run with `bg_wait` was ended at the fifth
   * identical wait as "asked for the same thing", while the tests were running.
   */
  let liveWaits = 0;
  const LIVE_WAIT_LIMIT = 30;
  /**
   * Time spent in steps after a live wait that the step budget did not charge
   * (stepBudget). Bounded by TIME, not by count: measured 2026-11-28, session
   * cc77b9e2, a worker waiting with 60-120 s timeouts spent a 30-wait allowance
   * in 45 minutes while its proof queued 30 minutes a try for a test slot.
   */
  let freeWaitMs = 0;
  let lastSendAt = Date.now();
  const FREE_WAIT_MS = 3 * 60 * 60_000;
  /**
   * Repeats of a MOVING tool whose answer kept changing (repeatMoved): a wheel
   * stepping through a long list. Not stuck, but not endless either.
   */
  let movingRepeats = 0;
  const MOVING_REPEAT_LIMIT = 40;

  /**
   * Whether this run has changed the work folder.
   *
   * What separates a conversation from work. A prose answer to a question is
   * the end of a conversation and must stay free; a prose answer after edits
   * is a claim that work is finished, and it is held to the same gate as the
   * `done` tool.
   *
   * `write` and `edit` count directly. A shell command counts when git's view
   * of the folder differs after it (work-probe.ts) -- so `sed -i` or a commit
   * counts, while `git status` or a test run does not. Until 2026-09-25 the
   * shell never counted (TODO -151), and GPT edits mostly through the shell.
   */
  let wroteFiles = false;
  /** A price was asked in this run (prepare_spend_budget). With no file changed the turn is a question, not work to prove (owner, 2026-11-20). */
  let priced = false;

  /** The plan as the model last stated it, so an early stop can be sent back. */
  /**
   * The list taken over from an earlier worker. Not in plan mode: there the
   * open steps are a proposal nobody may carry out, and a note telling the
   * worker to finish them would contradict the mode.
   */
  const inherited = opts.ctx.planOnly === true ? undefined : opts.inheritedPlan;
  const approvedExecution = opts.approvedExecution === true && opts.ctx.planOnly !== true;
  let currentPlan: Plan | null = inherited ?? null;
  let planContinues = 0;
  /** This step is one of the last two the worker was warned about (stepBudgetNote's LAST STEPS). */
  let onLastSteps = false;
  let stoppedForBudget = false;
  /** Set when the run is let go with steps still open; carried on the outcome. */
  let openAtEnd: readonly string[] | undefined;
  const openNote = (): { openSteps?: readonly string[] } => {
    const blocked = currentPlan?.steps.filter((s) => s.state === 'blocked') ?? [];
    const steps = [...(openAtEnd ?? []),
      ...blocked.map(openStepText)];
    return steps.length > 0 ? { openSteps: steps } : {};
  };
  /** Said once per run when shell edits cannot be measured here. */
  let probeBlindSaid = false;

  /**
   * The stall check (stall-guard.ts): one per run, fed after every tool the
   * machine answered, asked once per step. The identical-call guard above
   * catches literal repetition; this catches the circling that varies its
   * calls -- the same unchanged file read four different ways, the same
   * failure from a fresh scratch file each time. Counts, never judgement.
   */
  const stall = new StallGuard(Date.now(), {}, opts.ctx.shellNoise ?? []);
  let fileRevision = 0;
  /** Every place the run changes a file also tells the stall check. */
  const markWrote = (ownWrite = true): void => {
    if (ownWrite) fileRevision++;
    wroteFiles = true;
    stall.onWrote();
  };

  /**
   * How many prose endings were refused for promising later work.
   *
   * One, like the Stop hook's `stop_hook_active`: a second refusal would let the
   * check spin the run in a circle, and a run stuck in its own guard is worse
   * than one that stopped.
   */
  let promiseRefusals = 0;

  /**
   * Loop mode (see `opts.loop`). `workTicks` counts evidence of progress --
   * a file change, a plan step newly marked done -- so a push can tell a run
   * that is working from one that is circling.
   */
  const loopOn = opts.loop === true && opts.ctx.planOnly !== true && opts.autoContinue !== false;
  /**
   * Whether a finish is proven. Loop adds the proof only to a run that WROTE
   * something: a question answered through `done` must not pay for a test run.
   */
  const proofEnabled = opts.ctx.planOnly !== true && opts.proveBeforeDone === true;
  const prove = (): boolean => opts.ctx.planOnly !== true &&
    (approvedExecution || opts.creative === true || (proofEnabled && !(priced && !wroteFiles)) || (loopOn && wroteFiles));
  /** The folder when the turn began; waited for before the first tool runs, so it is never read after a change. */
  const startState =
    opts.startState ?? (opts.creative !== true && (proofEnabled || loopOn) ? turnState(currentWorkDir(opts.ctx).dir) : Promise.resolve(null));
  /**
   * Whether this ending has something to prove. A turn that leaves the folder exactly as it
   * found it has not (2026-12-13: 219 of 513 proofs in two weeks, ~22 h); a state git could not
   * read counts as changed. An approved continuation answers for earlier turns' files too.
   */
  const mustProve = async (): Promise<boolean> => {
    if (!prove()) return false;
    if (approvedExecution || opts.creative === true) return true;
    const root = currentWorkDir(opts.ctx);
    const began = await startState;
    if (root.error !== undefined || began === null || began !== (await turnState(root.dir))) return true;
    emit({ type: 'tool', provider: opts.provider.id, detail: 'proof: not run -- this turn changed nothing in the folder', toolName: 'proof' });
    return false;
  };
  let workTicks = 0;
  let lastPushTicks = -1;
  let stalls = 0;
  let loopPushes = 0;
  let finishCheckTicks = -1;
  let questionPushes = 0;
  // From the inherited list, so its steps already done do not count as this
  // worker's progress on the first `plan` it sends.
  let plannedRunning = '';
  let plannedDone = currentPlan === null ? 0 : currentPlan.steps.filter((s) => s.state === 'done').length;
  const inheritedDone = plannedDone;
  const loopBudget = (): boolean => {
    if (!loopOn || loopPushes >= LOOP_MAX_PUSHES) return false;
    if (workTicks === lastPushTicks) {
      if (stalls >= LOOP_MAX_STALLS) return false;
      stalls++;
    } else {
      stalls = 0;
    }
    lastPushTicks = workTicks;
    loopPushes++;
    return true;
  };

  let workResults = 0;
  let activeTool: { id: string; name: string } | undefined;
  const bookkeeping = /^(?:plan|done|ask_owner|history|copilot_log|rename_session|recall|skill|journal|todo|bg_start|bg_list|bg_output|bg_watch)$/;
  const emit = (event: LoopEvent): void => {
    if (approvedExecution && event.type === 'tool' && event.callId !== undefined && event.toolName !== undefined) {
      activeTool = { id: event.callId, name: event.toolName };
    }
    if (approvedExecution && currentPlan !== null && event.type === 'result' &&
      activeTool !== undefined && activeTool.id === event.callId && !bookkeeping.test(activeTool.name)) {
      if (event.ok === false) workResults = 0;
      if (event.ok === true && (activeTool.name !== 'bg_wait' || /exited with code 0\b/.test(event.full ?? event.detail))) workResults++;
    }
    opts.onEvent?.(event);
  };
  const approved = opts.approved ?? new Set<string>();
  /** Each work folder's repository top, asked once per run. */
  const tops = new Map<string, Promise<string | null>>();
  /**
   * Report paths this run changed: ABSOLUTE, or '*' for "changed something I
   * cannot name". A listener that throws costs the report, never the run.
   */
  const touch = (paths: readonly string[]): void => {
    try {
      opts.onTouched?.(paths);
    } catch (e) {
      emit({ type: 'error', provider: opts.provider.id, detail: `changed paths not recorded: ${String(e)}` });
    }
  };

  // An MCP server controls this payload. Keep one turn bounded even when a
  // worker calls several app-declaring tools before it finishes.
  const MAX_MCP_APPS_PER_TURN = 3;
  const apps: McpApp[] = [];
  const messages: Message[] = [
    ...(opts.history ?? []),
    {
      role: 'user',
      content: opts.task + (inherited !== undefined ? inheritedPlanNote(inherited) : '') +
        (approvedExecution ? '\n\nFor approved execution, keep the full checklist and record successful work or verification with tools before marking steps done. If there is no checklist yet, start with a pending list of all approved phases. Finish with the result of execution.' : ''),
      ...(opts.images !== undefined && opts.images.length > 0 ? { images: opts.images } : {}),
    },
  ];
  seen.messages = messages;
  // A fold can discard the commit before done. Keep only the facts of this run.
  const reportFacts = new ReportFacts();

  // Redrawn at once under THIS worker: the panel then shows the list as the
  // one being worked, and a reload replays it as this worker's (daemon.ts
  // stores every plan event). No callId -- no call made it.
  if (inherited !== undefined) {
    emit({
      type: 'plan',
      provider: opts.provider.id,
      detail: `${inherited.steps.filter((s) => s.state === 'done').length}/${inherited.steps.length} steps (taken over)`,
      steps: inherited.steps,
    });
  }

  // The supervisor's direction: undefined while it is still being asked for,
  // then the text, or null when none came. `stepKnew` says whether the step
  // being handled was ASKED with it settled -- a change decided before the
  // direction arrived is not run (see needsDirection below).
  let direction: string | null | undefined = opts.gate === undefined ? null : undefined;
  opts.gate?.direction.then(
    (d) => (direction = d),
    () => (direction = null),
  );
  let stepKnew = true;

  // Summed across steps, because a turn is many calls and a per-call figure is
  // not what anyone wants to see on a bill.
  const tally: { inputTokens: number; outputTokens: number; cachedTokens: number; cacheWriteTokens?: number; thinkingTokens?: number; model: string } = {
    inputTokens: 0,
    outputTokens: 0,
    cachedTokens: 0,
    model: '',
  };
  seen.tally = tally;
  /** Set when a step's input passed FRESH_START_TOKENS; read at the next step's fold. */
  let freshStart = false;

  // The last proof this turn ran, carried so an EXHAUSTED outcome can still say
  // what the last verdict was rather than looking unverified by omission.
  let proved: GateVerdict | undefined;

  const exhausted = (usage?: LoopOutcome['usage']): LoopOutcome => {
    const limit = opts.stepBudget?.limit ?? maxSteps;
    const cap = `${limit} step${limit === 1 ? '' : 's'}`;
    return {
      status: 'exhausted',
      report:
        opts.stepBudget !== undefined
          ? `This turn reached its ${cap} limit; ${opts.stepBudget.growBy === undefined ? 'the work is larger than estimated and' : 'in its last steps no file changed and no plan step was finished, and the work'} is not finished. Continue (Nastavi) resumes at the next class with the conversation, files and plan preserved.${proved?.kind === 'fail' ? ' The last proof FAILED.' : ''}`
          : proved?.kind === 'fail'
            ? `Stopped at the ${cap} this run was given. The last proof run FAILED, so the work is not finished.`
            : `Stopped at the ${cap} this run was given, without calling done.`,
      ...(proved !== undefined ? { proof: proved } : {}),
      ...(apps.length > 0 ? { apps } : {}),
      messages,
      steps: opts.stepBudget?.used ?? maxSteps,
      ...(usage !== undefined ? { usage } : {}),
    };
  };

  /**
   * Proof runs that FINISHED in this turn: the worker's own through `bash`
   * (foreground only -- see proof-reuse.ts), with their start taken before the
   * command ran and the token snapshotted the moment they returned, plus the
   * gate's own green runs. The done gate does not run the suite again on a
   * tree the newest of these already proved.
   */
  const seenProofRuns: SeenRun[] = [];
  /** Creative proof (creative.ts): what this run's view_media calls opened, the `done` being judged, and when the task began. */
  const viewedMedia = new Set<string>();
  /** What this run did that the person should SEE, and how often it was sent back for not showing it (visual-proof.ts). */
  const visualWork = new VisualWork();
  let visualSendBacks = 0;
  let visualNow: VisualVerdict = { visual: false, missing: [] };
  /** What is still not shown. Not visual where there is no page to show it on. */
  const judgeVisual = async (input: unknown): Promise<VisualVerdict> => {
    const dl = opts.ctx.downloads;
    if (opts.pages === undefined || dl === undefined || opts.ctx.planOnly === true || opts.ctx.copilot === true) return { visual: false, missing: [] };
    const dirs = dl.dirs !== undefined ? await dl.dirs() : [await dl.dir()];
    return visualVerdict(visualWork, input, dirs, runStartedMs);
  };
  /** Visual work done and no page published yet: told at wrap-up (stepBudgetNote). Same conditions as judgeVisual's early return. */
  const unshown = (): boolean =>
    opts.pages !== undefined && opts.ctx.downloads !== undefined && opts.ctx.planOnly !== true && opts.ctx.copilot !== true &&
    (visualWork.screen.size > 0 || visualWork.scene || visualWork.app) && visualWork.pages.length === 0;
  /** The report and open steps of a run that ended without showing its visual work: never a plain "done". */
  const visualEnd = (report: string): { visual?: VisualVerdict; report?: string; openSteps?: readonly string[] } => ({
    ...(visualNow.visual || visualNow.noChange !== undefined ? { visual: visualNow } : {}),
    ...(visualNow.missing.length === 0 ? {} : { report: `${report}\n\n${visualOpenLine(visualNow.missing, opts.replyLang === 'sr')}`, openSteps: [...(openNote().openSteps ?? []), ...visualNow.missing] }),
  });
  let creativeDone: unknown;
  const runStartedMs = Date.now();
  let sentBackFolder = false;
  let sentBackShape = false;
  /** A "read-only" claim with nothing refused is sent back once per run (read-only-claim.ts). */
  let sentBackReadOnly = false;
  /** An answer that does not say where the problems it met went is sent back once per run. */
  let sentBackTodo = false;
  /** The answer the person already got, given again: sent back at most twice per run. */
  let sameAnswers = 0;
  const renderNudges = new Map<string, number>();
  const unfinishedRender = async (): Promise<string | undefined> => {
    if (onLastSteps || opts.ctx.planOnly === true) return undefined;
    const next = await opts.renderNext?.();
    if (next === undefined || (renderNudges.get(next) ?? 0) >= 2) return undefined;
    renderNudges.set(next, (renderNudges.get(next) ?? 0) + 1);
    return next;
  };
  const repeats = (said: string): boolean => opts.previousAnswer !== undefined && sameAnswers < 2 && !onLastSteps && sameAnswer(said, opts.previousAnswer) && ++sameAnswers > 0;
  const lacksTodoPoint = (said: string): boolean => !sentBackTodo && opts.todo !== undefined && missesTodoPoint(said);
  const todoPointBack = (): string => {
    sentBackTodo = true;
    return todoPointMessage((opts.replyLang === 'sr' ? ANSWER_POINTS.sr : ANSWER_POINTS.en).todo);
  };
  // A counter, never reset in a run: at most two send-backs for the result format, then accept it marked incomplete.
  let resultSendBacks = 0;
  let resultProblem: { path: string; why: string } | undefined;
  /** Commands that named proof.ps1 in a shape reuse does not accept -- said at the gate. */
  const nearMissProofs: string[] = [];

  /**
   * The done gate's proof. Reuses the newest proof run seen in this turn when
   * every check in proof-reuse.ts holds; otherwise runs it, exactly as before.
   * Either way the reason is put on the trace, so "why did it run the suite
   * again" has an answer.
   */
  const gateProof = async (dir: string, answer: NonNullable<LoopEvent['answer']>): Promise<GateVerdict> => {
    if (opts.creative === true) {
      emit({ type: 'tool', provider: opts.provider.id, detail: 'proof: creative work -- the saved scene read back from disk and a render opened with view_media', toolName: 'proof' });
      return creativeProof(creativeDone, viewedMedia, runStartedMs, dir);
    }
    let verdict: ReuseVerdict;
    let top: string | null = null;
    let topWhy = 'not a repository';
    try {
      top = await repoTop(dir);
    } catch (e) {
      topWhy = `git did not name the repository (${String(e)})`;
    }
    // canonicalPath: git spells the top long (`Korisnik`), a temp or tool
    // path can be 8.3 (`KORISN~1`); compared as text they never match.
    if (top === null || canonicalPath(top) !== canonicalPath(dir)) {
      verdict = { reuse: false, why: top === null ? topWhy : 'the proof runs in a subfolder of the repository' };
    } else {
      verdict = await mayReuseProof(seenProofRuns, top, undefined, nearMissProofs);
    }
    emit({ type: 'tool', provider: opts.provider.id, detail: `proof: ${verdict.reuse ? 'not re-run' : 'running the suite'} -- ${verdict.why}`, toolName: 'proof' });
    if (verdict.reuse) return { kind: 'pass', command: 'reused', output: '', ms: 0, reused: true };
    // The person reads the answer now; the proof's word follows under it (owner, 2026-12-14).
    if ((await findProof(dir)) !== null) emit({ type: 'answer', provider: opts.provider.id, detail: '', answer });
    const startMs = Date.now();
    // The fast proof: only the tests this change can reach (scripts/proof.ps1,
    // affected-tests.mjs). The merge queue still proves the whole suite on the
    // merged tree before development moves (owner's choice 2026-10-23).
    // Stop and a new message cut it: until 2026-12-14 "stani" waited 53 minutes behind two of these.
    let cutBy: 'stopped' | 'message' = 'stopped';
    const ran = await untilStopped(
      (signal) => runProof({ workDir: dir, env: FAST_PROOF_ENV, signal }),
      () => {
        if (opts.shouldStop?.() === true) return true;
        if (!messageWaits(opts.messageWaiting)) return false;
        cutBy = 'message';
        return true;
      },
    );
    if (ran.stopped) return { kind: 'unverified', why: cutBy, output: '' };
    const result = gateVerdict(ran.value);
    // The gate's own green run is a run too: without it, a prose-ending gate
    // that proved the tree would make the done gate after it prove it again.
    // Only when findProof chose the repo's scripts/proof.ps1 -- the one file
    // reuse is ever measured against.
    if (result.kind === 'pass' && top !== null && /[\\/]scripts[\\/]proof\.ps1$/i.test(result.command)) {
      seenProofRuns.push(await gateRun(top, startMs, Date.now(), result.output));
    }
    return result;
  };

  // MCP tools sit beside the built-ins in one list. The model cannot tell which
  // process a tool lives in, and neither can it route around policy by choosing
  // one -- every call goes through the same gate below.
  const mcpTools: readonly ToolDefinition[] = opts.mcp?.tools ?? [];
  // `delegate` is offered only when the caller supplied a way to run one, which
  // is also what makes a delegate unable to delegate: it is run without that
  // callback, so the tool is simply not in its list.
  // `rename_session` rides the same rule, for the same reason: a delegate is
  // run without the callback, so naming is not in its list at all.
  const everyBase: readonly ToolDefinition[] = [
    ...TOOLS,
    ...(opts.delegateTo !== undefined
      ? [
          delegateTool(opts.agents ?? [], {
            write: opts.adopt !== undefined,
            ...(opts.adopt !== undefined && opts.box !== undefined ? { box: opts.box, ...(opts.boxClis !== undefined ? { boxClis: opts.boxClis } : {}) } : {}),
          }),
        ]
      : []),
    ...(opts.adopt !== undefined ? [ADOPT_TOOL] : []),
    ...(opts.renameSession !== undefined ? [RENAME_TOOL] : []),
    ...(opts.recall !== undefined ? [RECALL_TOOL] : []),
    ...(opts.sessionLog !== undefined ? [HISTORY_TOOL] : []),
    ...(opts.copilotLog !== undefined ? [COPILOT_LOG_TOOL] : []),
    ...(opts.askOwner === true ? [ASK_TOOL] : []),
    // The owner's files, in the owner's language -- whoever's turn this is.
    ...(opts.journal !== undefined ? [journalTool(opts.ownerLang)] : []),
    ...(opts.todo !== undefined ? [todoTool(opts.ownerLang)] : []),
  ...(opts.scratch !== undefined ? [SCRATCH_TOOL] : []),
    ...(opts.roomReview !== undefined ? [ROOM_REVIEW_TOOL] : []),
    ...(opts.webResearch !== undefined && opts.webResearch.generic !== false ? [RESEARCH_TOOL] : []),
    ...(searchFor(opts.webResearch, opts.provider.id) ? [WEB_SEARCH_TOOL] : []),
    ...(opts.pages !== undefined ? PAGE_TOOLS : []),
    ...(opts.skills !== undefined ? [skillTool(opts.skills, skillCatalogueWords(opts.history, opts.task))] : []),
    ...(opts.createSkill !== undefined ? [CREATE_SKILL_TOOL] : []),
    ...(opts.schedule !== undefined ? [SCHEDULE_TOOL] : []),
    ...(opts.background !== undefined ? BG_TOOL_DEFS : []),
    ...(opts.browser?.tools ?? []),
    ...(opts.chrome?.tools ?? []),
    ...(opts.hostTools?.defs ?? []),
  ];
  // A Copilot turn (ctx.copilot, set by the daemon from the turn's kind) is
  // offered only its allow-list (copilot-tools.ts): no shell, no writes, no
  // git, no delegate -- by code, not by the brief. Measured 2026-10-08: one
  // Copilot session grew to 77 bash calls and 600k-token turns.
  const only = opts.ctx.onlyTools;
  const base: readonly ToolDefinition[] = (opts.ctx.copilot === true ? everyBase.filter((t) => copilotToolAllowed(t.name)) : everyBase)
    .filter((t) => only === undefined || only.has(t.name));

  /**
   * Send the run back to its plan, if it has open steps and the budget allows.
   * Returns true when it did (the caller then continues the loop).
   */
  const sendBackToPlan = (said?: string): boolean => {
    // Plan mode: the open steps ARE the proposal; nothing may be carried out.
    if (opts.autoContinue === false || opts.ctx.planOnly === true || currentPlan === null) return false;
    const open = currentPlan.steps.filter((s) => s.state === 'pending' || s.state === 'running');
    if (open.length === 0) return false;
    // A step-capped turn answers the owner's LATEST message (stepBudgetNote). A list it inherited and
    // did not move is earlier work: said open, not pushed -- three pushes to a blocked step
    // ran a light answer out of its 20 steps (session 7424775f, 2026-11-22).
    if (!approvedExecution && opts.stepBudget !== undefined && inherited !== undefined && plannedDone <= inheritedDone) {
      openAtEnd = open.map((s) => s.text);
      emit({ type: 'tool', provider: opts.provider.id, detail: `answered with ${open.length} taken-over plan step(s) still open -- not sent back on a step-capped turn`, toolName: 'stop-check' });
      return false;
    }
    // Keep the report and the open plan without losing Continue in the next class.
    if (onLastSteps) {
      stoppedForBudget = true;
      openAtEnd = open.map((s) => s.text);
      emit({ type: 'tool', provider: opts.provider.id, detail: `answered on the last steps with ${open.length} plan step(s) still open -- not sent back`, toolName: 'stop-check' });
      return false;
    }
    // Loop mode keeps pushing past the ordinary budget while the run is
    // still moving; `loopBudget` lets it go once it circles. Never past a
    // question: that ending goes to the owner, not back to the worker.
    const extend = (): boolean => !(said !== undefined && endsWithQuestion(said)) && loopBudget();
    if (planContinues >= MAX_PLAN_CONTINUES && !extend()) {
      openAtEnd = open.map((s) => s.text);
      // Allowed to end -- a third push could loop forever on a plan the model
      // cannot finish -- but never quietly: an open plan is what the owner
      // must not read as done.
      emit({
        type: 'error',
        provider: opts.provider.id,
        detail: `ended with ${open.length} plan step(s) still open after ${planContinues} automatic continue(s): ${open.map((s) => s.text).join('; ')}`,
      });
      return false;
    }
    planContinues++;
    emit({
      type: 'tool',
      provider: opts.provider.id,
      detail: loopOn
        ? `stopped with ${open.length} plan step(s) open -- sent back to the plan (loop ${planContinues})`
        : `stopped with ${open.length} plan step(s) open -- sent back to the plan (${planContinues}/${MAX_PLAN_CONTINUES})`,
      toolName: 'stop-check',
    });
    return true;
  };

  /** `ctx.finishGate`, asked at every ending while Loop is on: the text to send back, or null when the run may end. */
  const heldByFinishGate = async (): Promise<string | null> => {
    if (!loopOn || onLastSteps || opts.ctx.finishGate === undefined) return null;
    const g = await opts.ctx.finishGate().catch((e: unknown) => ({ sendBack: false, text: `finish gate not measured: ${String(e)}` }));
    if (g === null) return null;
    if (!g.sendBack) {
      emit({ type: 'error', provider: opts.provider.id, detail: g.text });
      return null;
    }
    emit({ type: 'tool', provider: opts.provider.id, detail: `finish gate: sent back -- ${g.text.slice(0, 160)}`, toolName: 'stop-check' });
    return g.text;
  };

  const approvedFinishBlock = (report: string, input?: Readonly<Record<string, unknown>>): string | null => {
    if (!approvedExecution) return null;
    if (currentPlan === null) return 'Record the approved phases with `plan`, then carry them out.';
    if (awaitsOwner(report)) return 'Use `ask_owner` for a decision that blocks execution.';
    if (input !== undefined && donePlan(input).plan !== undefined) return 'The plan was already approved. Report the execution result after completing it.';
    return currentPlan.steps.some((s) => s.state === 'pending' || s.state === 'running') ? continueMessage(currentPlan) : null;
  };
  const approvedStop = (why: string, steps: number, usage: LoopOutcome['usage']): LoopOutcome => ({
    status: onLastSteps ? 'exhausted' : 'failed',
    report: `The approved work is still open. ${why}`,
    openSteps: currentPlan?.steps.filter((s) => s.state !== 'done').map(openStepText) ?? ['Carry out the approved plan'],
    messages: dropUnansweredCalls(messages),
    steps,
    ...(usage !== undefined ? { usage } : {}),
  });

  // The MCP surface is narrowed to what this task plausibly needs. Measured
  // 2026-09-19: 58 tools cost ~24,000 tokens of schema on EVERY call, so a
  // ten-step turn spent a quarter of a million tokens describing tools it
  // never touched. The built-ins are never filtered -- see toolset.ts.
  // Phase 4 (docs/PLAN-kontekst-usteda.md): chosen on the session's FIRST message and kept, so the
  // list -- cached before the system prompt -- is the same on every message. MCP tools the session
  // has used stay in it, in the order first used; anything else is one find_tools away.
  const history = opts.history ?? [];
  const sessionMcp = [...new Set(
    history
      .flatMap((message) => message.role === 'assistant' ? (message.toolCalls ?? []).map((call) => calledTool(call, mcpTools).name) : [])
      .filter((name) => mcpTools.some((tool) => tool.name === name)),
  )];
  // A tool the instructions name by its FULL name is wanted whatever words the
  // request has. Measured 2026-11-09: the Five plans brief (in the system
  // prompt) requires mcp__senka__senka_fanout, the request was "Start the
  // Playbook", and the word filter never offered the tool.
  // A Copilot room always has the app's image and video generators: measured 2026-11-18, the
  // word filter left generate_image out and the room answered "I have no tool that renders images".
  // Spending is limited by the app's daily total on its server, never by what is offered here.
  const roomRender = new Set(roomRenderTools(opts.ctx));
  const namedMcp = mcpTools.filter((t) => t.name.startsWith('mcp__') && (opts.system.includes(t.name) || opts.task.includes(t.name) || roomRender.has(t.name) || /__(?:run_in_copilot|judge_result|keep_original)$/.test(t.name))).map((t) => t.name);
  // A Copilot room gets EVERY tool of the app it answers for, unfiltered (owner, 2026-11-22): the word
  // filter dropped edit_image from one turn and the room said it had no edit tool. The other servers are still filtered.
  // Named by the daemon, not read off the spend gate: a message typed into a Copilot session in Senka's
  // own panel carries no gate, and until 2026-11-22 that turn was back under the word filter.
  const roomServer = opts.offerServer ?? (opts.ctx.copilot === true ? (opts.ctx.copilotSpend?.server ?? '') : '');
  const roomApp = roomServer === '' ? [] : mcpTools.filter((t) => t.name.startsWith(`mcp__${roomServer}__`));
  const picked = selectTools(base, roomApp.length === 0 ? mcpTools : mcpTools.filter((t) => !roomApp.includes(t)), skillCatalogueWords(opts.history, opts.task), 12, MAX_MCP_TOOL_BYTES, [...namedMcp, ...sessionMcp]);
  const listed = [...picked.tools, ...roomApp].filter((t) => only === undefined || only.has(t.name));
  // Not on a Copilot turn or a light mode: those run only their allow-lists.
  const withheld = opts.ctx.copilot === true || only !== undefined ? [] : mcpTools.filter((t) => !listed.some((o) => o.name === t.name));
  const allTools = [...listed, ...unlockTools(withheld)];
  if (picked.withheld > 0) {
    emit({
      type: 'tool',
      provider: opts.provider.id,
      detail: `offering ${allTools.length} tools (${picked.withheld} MCP tools not relevant to this task)`,
      toolName: 'toolset',
    });
  }
  // Membership is tested against the FULL list, not the offered one: an MCP
  // tool can still arrive from replayed history after being withheld.
  const isMcp = (name: string): boolean => mcpTools.some((t) => t.name === name);

  const extendStepBudget = (): void => {
    const budget = opts.stepBudget;
    const limit = opts.extendStepBudgetTo;
    if (budget === undefined || limit === undefined || budget.limit >= limit) return;
    budget.limit = limit;
    emit({ type: 'tool', provider: opts.provider.id, detail: `DeepSeek turn expanded to the standard ${limit}-step budget` });
  };

  /**
   * Whether the shared budget has a step left. A growing one (growBy) gets its
   * next share here, before the wrap-up warning, when the work moved since the
   * last: session 277cb777 (2026-12-28) was ended at 60 after its change was
   * proved, committed and queued. Work that stands still ends as before.
   */
  let seenTicks = 0;
  const budgetLeft = (): boolean => {
    const budget = opts.stepBudget;
    if (budget === undefined) return true;
    if (workTicks > seenTicks) {
      seenTicks = workTicks;
      budget.moved = true;
    }
    if (budget.growBy !== undefined && budget.moved === true && budget.limit - budget.used <= WRAP_UP_STEPS) {
      budget.limit += budget.growBy;
      budget.moved = false;
      emit({ type: 'tool', provider: opts.provider.id, detail: `the work is moving: step budget grown to ${budget.limit}` });
    }
    return budget.used < budget.limit;
  };

  /** Loop rounds that were not a model step of their own (Turn.sameStep): charged to no budget. */
  let sameStepRounds = 0;
  const firstTaskMessage = messages.length;
  let resumedAfterLength = false;
  const resumedCheckWorkTicks = new Map<string, number>();
  for (let step = 0; step - sameStepRounds < maxSteps && budgetLeft(); step++) {
    if (opts.shouldStop?.() === true) {
      return {
        status: 'stopped',
        report: `Stopped by you after ${step} step${step === 1 ? '' : 's'}. Work already written to disk stays.`,
        messages,
        steps: step,
        usage: tally,
      };
    }
    if (step > 0 && opts.switchWanted?.() === true) {
      return { status: 'stopped', switched: true, report: `Model changed by you after ${step} step${step === 1 ? '' : 's'}.`, messages, steps: step, usage: tally };
    }

    // Extend before the warning the model would see two steps from the limit.
    if (opts.stepBudget !== undefined && (opts.stepBudget.used >= opts.stepBudget.limit - 2 ||
      (step === 0 && currentPlan?.steps.some((s) => s.state !== 'done') === true))) extendStepBudget();

    // What the person typed while the last step ran. Taken here, between two
    // complete steps, so no tool call is left without its result.
    if (opts.takeInbox !== undefined) {
      const fresh = await opts.takeInbox().catch((e: unknown) => {
        // Said, not swallowed: the messages stay in the inbox and start a turn
        // of their own when this one ends (daemon.ts), but the person should
        // know this run did not see them.
        emit({ type: 'error', provider: opts.provider.id, detail: `your new message could not be handed to this run: ${String(e)}` });
        return [] as readonly Message[];
      });
      if (fresh.length > 0) {
        messages.push(...fresh);
        emit({
          type: 'tool',
          provider: opts.provider.id,
          detail: `${fresh.length === 1 ? 'your new message reached' : `${fresh.length} new messages reached`} the worker`,
          toolName: 'inbox',
        });
      }
    }

    /**
     * Fold the conversation when it has outgrown the budget, mid-run.
     *
     * This is what lets a long task simply be long. Until 2026-09-22 the only
     * compaction happened at the START of a turn (daemon.ts), over the stored
     * transcript -- so a single run could grow without bound inside this loop
     * and then fail against the provider's context limit, part-way through,
     * with a vendor error rather than a sentence anyone could act on.
     *
     * The step ceiling was standing in for this. Forty steps is small enough
     * that the window rarely filled, so the ceiling looked like a guard against
     * runaway models while it was really hiding a missing fold. Removing the
     * ceiling without this would trade "stopped for no reason" for "crashed for
     * no reason", which is worse: the crash lands in the middle of the work.
     *
     * `compact` is reused exactly as the daemon uses it, including its two-way
     * repair of tool_use/tool_result pairs -- an orphan in either direction is
     * a 400 from the vendor -- and its summary, which names the files already
     * touched and says not to redo them.
     */
    // Phase 6: a step past FRESH_START_TOKENS folds everything but the newest exchanges into the
    // internal note (compact's summary) and lets the live process go, so the next step starts fresh from it.
    const fresh = freshStart;
    freshStart = false;
    const budget = fresh ? 0 : historyBudgetFor(opts.provider.id, opts.historyBudgetBytes);
    if (sizeOf(messages) > budget) {
      let folded = compact(messages, { budgetBytes: budget });
      // A fold that happens gets the branch as it is NOW at the top of its
      // summary (branch-facts.ts). Measured only for a fold that happens:
      // a conversation too short to fold would pay git for nothing.
      if (folded.compacted && opts.branchFacts !== undefined) {
        const facts = await opts.branchFacts().catch((e: unknown) => `BRANCH STATE FROM SENKA: not measured (${String(e)})`);
        // The turn's first message survives the fold verbatim, stale block and
        // all: say which of the two is current.
        const preface = facts === '' ? '' : `${facts}\n(This supersedes any earlier BRANCH STATE in this conversation.)`;
        folded = compact(messages, { budgetBytes: budget, preface });
      }
      if (folded.compacted) {
        // The parked process still holds the whole old conversation: let it go before the note replaces it.
        if (fresh) await releaseParked(messages);
        folderRules = newFolderRulesState(folderRules.base);
        messages.length = 0;
        messages.push(...folded.messages);
        stall.onFold(
          new Set(messages.flatMap((m) => (m.role === 'tool' && m.toolCallId !== undefined ? [m.toolCallId] : []))),
          (text) => messages.some((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '')).includes(text)),
        );
        // Said out loud. A conversation that silently forgets its own middle is
        // the thing people describe afterwards as the model "losing the plot",
        // and the owner should be able to see that it happened and when.
        // A trace line, not prose: stored as prose it replayed as an answer
        // block ("folded 137 earlier messages", measured 2026-09-27).
        emit({
          type: 'tool',
          provider: opts.provider.id,
          detail: fresh
            ? `a step passed ${FRESH_START_TOKENS} tokens: folded ${folded.droppedMessages} earlier messages into a note and started the worker fresh`
            : `folded ${folded.droppedMessages} earlier messages to stay inside the context window`,
          toolName: 'context',
        });
      }
    }

    // Settled first, exactly as the tools do below: a worktree move confirmed by
    // the last call's result is still in flight here, and naming the folder the
    // session just left would send the model back to the shared checkout.
    await opts.ctx.workRootSettled?.().catch(() => undefined);
    // An unresolved folder is NOT named. The fallback `dir` is the session's
    // origin -- after a move, the shared checkout -- and telling the model
    // "the code is here" would point it at the one place it must not work.
    const here = currentWorkDir(opts.ctx);
    if (here.error !== undefined) emit({ type: 'error', provider: opts.provider.id, detail: here.error });
    // Read once per step: the direction lands between steps, never inside one.
    stepKnew = direction !== undefined;
    // Folder, identity and answer shape are the same for the whole session: in
    // front of the cache boundary, cached with the rules (cache-boundary.ts).
    // Measured 2026-12-22: behind it, a new message's process wrote them fresh.
    // The supervisor's direction lands mid-turn, so it stays behind it.
    const session = withIdentity(
      here.error === undefined
        ? withWorkFolder('', here.dir, opts.ctx.taskRepos?.() ?? [], await opts.ctx.downloads?.dir().catch(() => undefined))
        : `This session's folder could not be determined (${here.error}). Changes are refused until it is; do not assume any folder.`,
      opts.provider.id,
      opts.workerLabel,
      opts.workedBefore,
      opts.replyLang,
      opts.fullAnswer !== true,
    ).trim();
    const placed = beforeBoundary(opts.system, session);
    const system = typeof direction === 'string' ? withSupervisorDirection(placed, direction) : placed;
    const limit = opts.stepBudget?.limit ?? maxSteps;
    const used = opts.stepBudget?.used ?? step - sameStepRounds;
    const [budgetIntro, ...budgetWarnings] = Number.isFinite(limit)
      ? stepBudgetNote(limit, used, wroteFiles, approvedExecution, unshown(), opts.stepBudget?.growBy).split('\n')
      : [];
    const last = messages.at(-1);
    const warning = budgetWarnings.join('\n');
    // A live worker uses the system text to recognise its parked process.
    const sendMessages = warning !== '' && last?.role === 'tool' && typeof last.content === 'string'
      ? [...messages.slice(0, -1), { ...last, content: `${last.content}\n\n[Senka's step budget]\n${warning}` }]
      : messages;
    const sendSystem = budgetIntro === undefined ? system
      : `${system}\n\n${budgetIntro}${sendMessages === messages && warning !== '' ? `\n${warning}` : ''}`;
    onLastSteps = (opts.stepBudget !== undefined ? opts.stepBudget.limit - opts.stepBudget.used : maxSteps - (step - sameStepRounds)) <= 2;
    stoppedForBudget = false;
    if (opts.contextSink !== undefined) {
      const text = (m: Message): string => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? ''));
      const conv = messages.filter((m) => m.role !== 'tool').map(text);
      const res = sendMessages.filter((m) => m.role === 'tool').map(text);
      const tools = JSON.stringify(allTools);
      opts.contextSink({
        systemBytes: Buffer.byteLength(sendSystem, 'utf8'), systemChars: sendSystem.length,
        toolBytes: Buffer.byteLength(tools, 'utf8'), toolCount: allTools.length,
        historyBytes: conv.reduce((n, t) => n + Buffer.byteLength(t, 'utf8'), 0), historyChars: conv.reduce((n, t) => n + t.length, 0), historyMessages: conv.length,
        toolResultBytes: res.reduce((n, t) => n + Buffer.byteLength(t, 'utf8'), 0), toolResultChars: res.reduce((n, t) => n + t.length, 0), toolResults: res.length,
      });
    }
    let turn;
    let charged = false;
    try {
      const asked = await untilStopped(
        (signal) => {
          // A step after a wait on a still-running process is not charged (measured
          // 2026-11-20, session 82d3dede: a committed change ended "exhausted" while
          // its proof waited for a test slot). Bounded, so endless waiting still ends.
          const sentAt = Date.now();
          if (opts.stepBudget !== undefined) {
            charged = !(freeWaitMs < FREE_WAIT_MS && waitedOnLiveProcess(messages));
            if (charged) opts.stepBudget.used++;
            else freeWaitMs += sentAt - lastSendAt;
          }
          lastSendAt = sentAt;
          return opts.provider.send(sendMessages, allTools, sendSystem, signal);
        },
        opts.shouldStop,
      );
      if (asked.stopped) {
        // Nothing from this step was kept, so the conversation still ends on
        // a complete pair and the next turn can carry on from it.
        return {
          status: 'stopped',
          report: `Stopped by you after ${step} step${step === 1 ? '' : 's'}. Work already written to disk stays.`,
          messages,
          steps: step,
          usage: tally,
        };
      }
      // Latin script for everything a Serbian reader reads (latin.ts). Here, at
      // the one place every vendor's answer passes, so no worker is exempt.
      // Not for an English reader (reply-lang.ts): there is nothing to convert.
      turn = latinTurn(withObjectInputs(asked.value), process.env, opts.replyLang);
      // Known only now: the model sent these calls with the previous ones, so the charge above is given back.
      if (turn.sameStep === true) {
        sameStepRounds++;
        if (charged && opts.stepBudget !== undefined) opts.stepBudget.used--;
      }
    } catch (e) {
      if (e instanceof ProviderFailure) {
        // Rethrown so the ROUTER decides. The loop must not silently pick another
        // provider: a rate limit and a broken task look identical from here, and
        // conflating them produces endless rotation on work that will never pass.
        emit({ type: 'error', provider: opts.provider.id, detail: `${e.detail.kind}: ${e.message}` });
        // Revoked by the team owner (plan D1): not the router's to re-route.
        // The turn ends here with what it has, like a Stop, on no other model.
        if (e.detail.kind === 'revoked') return { status: 'failed', report: e.message, messages, steps: step, usage: tally };
        // The router still records the failure and charges this attempt.
        if (opts.stepBudget !== undefined && opts.stepBudget.used === opts.stepBudget.limit) {
          opts.stepBudget.exhausted = exhausted();
        }
        // What the earlier steps consumed leaves WITH the failure -- attached
        // in runAgentLoop, for this and every other way out (TODO -316).
        throw e;
      }
      return { status: 'failed', report: (e as Error).message, messages, steps: step, usage: tally };
    }

    if (turn.usage !== undefined) {
      if (turn.usage.inputTokens > FRESH_START_TOKENS) freshStart = true;
      addUsageTo(tally, turn.usage);
    }
    // One per model step that reported anything: the live token count, and
    // (daemon persist) the step's line in the session record -- its tokens,
    // cache and reasoning, the same shape for every vendor.
    if (turn.usage !== undefined || turn.thinking !== undefined) {
      emit({
        type: 'usage',
        provider: opts.provider.id,
        detail: '',
        inputTokens: turn.usage?.inputTokens ?? 0,
        outputTokens: turn.usage?.outputTokens ?? 0,
        ...(turn.usage !== undefined ? { step: { cachedTokens: turn.usage.cachedTokens, cacheWriteTokens: turn.usage.cacheWriteTokens, thinkingTokens: turn.usage.thinkingTokens } } : {}),
        ...(turn.thinking !== undefined ? { thinking: turn.thinking } : {}),
        ...(turn.model !== undefined ? { model: turn.model } : {}),
      });
    }
    if (turn.model !== undefined) tally.model = turn.model;

    /**
     * What the model said out loud this step, kept so the turn's outcome can
     * tell whether it is about to repeat it.
     *
     * Measured 2026-09-23 on a GPT answer: the model wrote its entire report as
     * prose AND called `done` carrying the same words. The prose was drawn as
     * it streamed; the outcome box drew it again underneath. Two identical
     * blocks, the second labelled DONE.
     *
     * An earlier fix covered only a model answering with NO tool call at all.
     * This covers the other shape, which is the one GPT actually uses.
     */
    const saidAloud = turn.text.trim();
    if (turn.text !== '') emit({ type: 'text', provider: opts.provider.id, detail: turn.text });

    if (turn.stop === 'length' && turn.toolCalls.length === 0) {
      const hasStep = step - sameStepRounds + 1 < maxSteps && (opts.stepBudget === undefined || opts.stepBudget.used < opts.stepBudget.limit);
      if (turn.resumeAfterLength === true && !resumedAfterLength && hasStep) {
        resumedAfterLength = true;
        const current = messages.slice(firstTaskMessage);
        const answered = new Set(current.filter((m) => m.role === 'tool').map((m) => m.toolCallId));
        for (const message of current) {
          for (const call of message.toolCalls ?? []) {
            if (answered.has(call.id)) resumedCheckWorkTicks.set(approvalFingerprint({ tool: call.name, input: call.input }), fileRevision);
          }
        }
        if (turn.text.trim() !== '') messages.push({ role: 'assistant', content: turn.text });
        const detail = 'The previous DeepSeek step reached its output token limit. You have one continuation with the normal per-step token budget. Continue the current task from the conversation and recorded tool results. Do not repeat completed actions. You may repeat a test after making a new change. Prioritize finishing the answer.';
        emit({ type: 'tool', provider: opts.provider.id, detail, toolName: 'stop-check' });
        messages.push({ role: 'user', content: detail });
        continue;
      }
      if (turn.resumeAfterLength === true) {
        return { status: 'failed', report: 'DeepSeek Harness reached its output limit with no continuation remaining.', messages, steps: step + 1, usage: tally };
      }
      // HTTP 200 with empty content and finish_reason=length: a reasoning model
      // spent its whole budget before emitting a character. Measured on both
      // OpenAI-compatible workers. Never treated as an answer.
      return {
        status: 'failed',
        report: `${opts.provider.id} hit its token budget before producing content. Raise maxTokens.`,
        messages,
        steps: step,
        usage: tally,
      };
    }

    if (turn.toolCalls.length === 0) {
      messages.push({ role: 'assistant', content: turn.text, ...(turn.native !== undefined ? { native: turn.native } : {}) });
      const roHit = sentBackReadOnly || opts.ctx.planOnly === true ? null : falseReadOnlyClaim(turn.text, messages);
      if (roHit !== null) {
        sentBackReadOnly = true;
        emit({ type: 'tool', provider: opts.provider.id, detail: `answer claims "${roHit}" with nothing refused -- sent back to try Senka's tools`, toolName: 'stop-check' });
        messages.push({ role: 'user', content: readOnlyClaimMessage(roHit) });
        continue;
      }

      /**
       * Stopping with plan steps open is stopping mid-plan -- the thing the
       * owner has measured costing him hours (2026-09-10: "ajde radi, nemoj da
       * staješ"). Checked before the promise and proof gates: continuing the
       * plan answers both of them.
       */
      /**
       * A QUESTION with plan steps open is not an ordinary early stop.
       *
       * The plain push ("Do the next open step NOW") made the worker carry on
       * past its own question -- deciding for the owner (TODO -186, found by
       * the Fable review of the Loop work, 2026-09-28). It is routed once
       * instead: ask it properly through ask_owner, or, if it only asked
       * whether to continue, continue. Said twice, it reaches the owner, with
       * the open steps on the outcome so it does not read as finished.
       */
      const executionBlock = approvedFinishBlock(turn.text);
      if (executionBlock !== null) {
        if (onLastSteps || planContinues >= MAX_PLAN_CONTINUES) return approvedStop(executionBlock, step + 1, tally);
        planContinues++;
        emit({ type: 'tool', provider: opts.provider.id, detail: `approved execution is open: ${executionBlock}`, toolName: 'stop-check' });
        messages.push({ role: 'user', content: `NOT DONE. ${executionBlock}` });
        continue;
      }
      // Never past a question: that ending is routed below, not answered for the owner.
      const held = endsWithQuestion(turn.text) ? null : await heldByFinishGate();
      if (held !== null) {
        messages.push({ role: 'user', content: held });
        continue;
      }
      const openSteps = currentPlan === null ? [] : currentPlan.steps.filter((s) => s.state === 'pending' || s.state === 'running');
      if (openSteps.length > 0 && endsWithQuestion(turn.text) && opts.autoContinue !== false && opts.ctx.planOnly !== true) {
        if (questionPushes < 1) {
          questionPushes++;
          emit({ type: 'tool', provider: opts.provider.id, detail: `ended on a question with ${openSteps.length} plan step(s) open -- sent back to ask it properly or carry on`, toolName: 'stop-check' });
          messages.push({ role: 'user', content: LOOP_QUESTION_CHECK });
          continue;
        }
        openAtEnd = openSteps.map((s) => s.text);
      } else if (currentPlan !== null && sendBackToPlan(turn.text)) {
        messages.push({ role: 'user', content: continueMessage(currentPlan) });
        continue;
      }

      const renderWork = await unfinishedRender();
      if (renderWork !== undefined) {
        emit({ type: 'tool', provider: opts.provider.id, detail: renderWork, toolName: 'stop-check' });
        messages.push({ role: 'user', content: renderWork });
        continue;
      }
      if (repeats(turn.text)) {
        emit({ type: 'tool', provider: opts.provider.id, detail: 'prose ending refused: the same answer the person already got', toolName: 'stop-check' });
        messages.push({ role: 'user', content: SAME_ANSWER });
        continue;
      }
      if (!onLastSteps && lacksTodoPoint(turn.text)) {
        emit({ type: 'tool', provider: opts.provider.id, detail: 'prose ending refused: no word on where the problems it met went', toolName: 'stop-check' });
        messages.push({ role: 'user', content: todoPointBack() });
        continue;
      }

      // Visual work that ends in prose is shown like any other (visual-proof.ts).
      visualNow = await judgeVisual(null);
      if (visualNow.missing.length > 0 && visualSendBacks < 2 && !onLastSteps) {
        visualSendBacks++;
        emit({ type: 'tool', provider: opts.provider.id, detail: 'prose ending refused: visual work that is not shown', toolName: 'stop-check' });
        messages.push({ role: 'user', content: visualMessage(visualNow.missing) });
        continue;
      }

      /**
       * A prose ending after edits is a claim of completion, and gets the gate.
       *
       * Until 2026-09-25 this branch returned `done` unconditionally, so the
       * proof gate below -- bound to the `done` TOOL -- was skipped by any model
       * that simply stopped talking, and an answer ending "next: phase 2" was
       * recorded as success. That is the exact incident (2026-09-10) behind the
       * owner's no-silent-stop hook in Claude Code.
       *
       * The refusal goes back as a USER message: there is no tool call here for
       * a tool result to answer.
       */
      if (wroteFiles || approvedExecution) {
        const hit = unkeptPromise(turn.text);
        if (hit !== null && (promiseRefusals < 1 || loopBudget())) {
          promiseRefusals++;
          const why = promiseRefusal(hit);
          emit({ type: 'tool', provider: opts.provider.id, detail: `prose ending refused: promised later work ("${hit}")`, toolName: 'stop-check' });
          messages.push({ role: 'user', content: why });
          continue;
        }
        // Past the one refusal the run is allowed to end -- a second refusal
        // would spin it -- but not QUIETLY: an answer still promising later
        // work is exactly what the person must not read as a clean finish.
        if (hit !== null) {
          emit({
            type: 'error',
            provider: opts.provider.id,
            detail: `the answer still promises later work ("${hit}") after being told once; nothing will happen after this run ends`,
          });
        }
        /**
         * Loop mode: a prose ending after new work is a claim nobody checked.
         * Sent back once per batch of work, so a run that finished and says so
         * twice with nothing changed in between is let go rather than spun.
         */
        // A QUESTION in prose, once per run: never answered for the owner (a
        // hand clicking its own approval), but routed -- a real question goes
        // through ask_owner as the one card, "shall I continue?" is not one.
        if (loopOn && hit === null && endsWithQuestion(turn.text) && questionPushes < 1) {
          questionPushes++;
          emit({ type: 'tool', provider: opts.provider.id, detail: 'loop: ended on a question in prose -- sent back to ask it properly or carry on', toolName: 'stop-check' });
          messages.push({ role: 'user', content: LOOP_QUESTION_CHECK });
          continue;
        }
        if (loopOn && hit === null && !endsWithQuestion(turn.text) && finishCheckTicks !== workTicks) {
          if (loopBudget()) {
            finishCheckTicks = workTicks;
            emit({ type: 'tool', provider: opts.provider.id, detail: 'loop: stopped after changes -- sent back to check the work against the task', toolName: 'stop-check' });
            messages.push({ role: 'user', content: LOOP_FINISH_CHECK });
            continue;
          }
          // Said, not swallowed: the run ends without the check it would get.
          emit({ type: 'error', provider: opts.provider.id, detail: `loop: ${loopPushes} pushes used up -- this ending was not checked against the task` });
          finishCheckTicks = workTicks;
        }
        if (await mustProve()) {
          const proofRoot = currentWorkDir(opts.ctx);
          // A prose ending names no scene or render: in creative work it is refused toward `done`.
          creativeDone = undefined;
          const verdict: GateVerdict =
            proofRoot.error !== undefined
              ? { kind: 'unavailable', why: proofRoot.error }
              : await gateProof(proofRoot.dir, { report: turn.text, streamed: true });
          proved = verdict;
          if (verdict.kind === 'fail') {
            const msg = proofMessage(verdict);
            emit({ type: 'tool', provider: opts.provider.id, detail: `prose ending refused: ${msg.slice(0, 240)}`, toolName: 'proof' });
            messages.push({ role: 'user', content: msg });
            if (opts.creative !== true) emit({ type: 'check', provider: opts.provider.id, detail: failedStep(verdict.output), ok: false });
            // The same repeat detection as the `done` path, sharing its counter:
            // a model alternating prose and `done` over one unchanged failure is
            // still one loop.
            if (msg === lastProofFailure) {
              repeatedProofFailures++;
            } else {
              lastProofFailure = msg;
              repeatedProofFailures = 1;
            }
            if (repeatedProofFailures >= 3) {
              return {
                status: 'failed',
                report:
                  `The proof failed ${repeatedProofFailures} times with the same error and nothing changed between attempts, ` +
                  `so the run was ended rather than repeating it further.\n\n${msg}`,
                proof: verdict,
                messages,
                steps: step + 1,
                usage: tally,
              };
            }
            continue;
          }
          // Said, as on the `done` path: "proven" and "could not be verified"
          // must not look the same on screen.
          emit({ type: 'tool', provider: opts.provider.id, detail: proofMessage(verdict).slice(0, 300), toolName: 'proof' });
          return {
            status: stoppedForBudget ? 'exhausted' : 'done',
            report: turn.text,
            reportWasStreamed: true,
            ...(apps.length > 0 ? { apps } : {}),
            messages,
            steps: step + 1,
            usage: tally,
            proof: verdict,
            ...openNote(),
            ...visualEnd(turn.text),
          };
        }
      }

      /**
       * The report is the same text that was just emitted as a `text` event.
       *
       * Flagged rather than emptied. Emptying it here looked right and was
       * measured wrong within the hour: a FAN-OUT worker answers this same way
       * -- prose, no tool call -- and `fanout.ts:296` reads `outcome.report` to
       * fill its answer card. Five workers came back blank.
       *
       * So the fact travels instead of the decision: whoever is DISPLAYING this
       * turn knows the words are already on their screen, and whoever is
       * COLLECTING an answer from a worker still gets one.
       */
      return {
        status: stoppedForBudget ? 'exhausted' : 'done',
        report: turn.text,
        reportWasStreamed: true,
        ...(apps.length > 0 ? { apps } : {}),
        messages,
        steps: step + 1,
        usage: tally,
        ...openNote(),
            ...visualEnd(turn.text),
      };
    }


    reportFacts.observe(turn.toolCalls);
    // `native` rides along so the next request hands Claude its own thinking
    // blocks back -- required in a tool loop (see NativeTurn).
    messages.push({
      role: 'assistant',
      content: turn.text,
      toolCalls: turn.toolCalls,
      ...(turn.native !== undefined ? { native: turn.native } : {}),
    });

    /**
     * The same calls, again, with the same arguments, after seeing the answers.
     *
     * See the note where the counter is declared. This is one of exactly two
     * ways this loop can run forever, and it ends here as `failed` -- because
     * that is what it is -- rather than being hidden by a step ceiling that
     * also cut short every run that was going fine.
     *
     * The id is excluded from the signature: it is generated per call and
     * differs every turn even when nothing else does.
     */
    const signature = JSON.stringify(turn.toolCalls.map((c) => [c.name, c.input]));
    if (repeatWarned && signature === lastCallSignature) {
      // Same call right after the warning: nothing the answers did since counts.
      repeatedCalls = REPEAT_LIMIT + 1;
    } else if (signature === lastCallSignature && waitedOnLiveProcess(messages)) {
      // Waiting again on a process that is still running is time passing, not
      // circling: its answer depends on the clock. Counted on its own, longer
      // budget so a wait on something that never ends still ends.
      liveWaits++;
      if (liveWaits >= LIVE_WAIT_LIMIT) {
        const names = [...new Set(turn.toolCalls.map((c) => c.name))].join(', ');
        return {
          status: 'failed',
          report:
            `The model waited on the same still-running background process ${liveWaits} times in a row (${names}). ` +
            `The run was ended rather than waiting further; the process may still be running (bg_list, or check_job for a job).`,
          messages,
          steps: step,
          usage: tally,
        };
      }
      // bg_wait waits by itself; a job poll answers at once, so the pace is here.
      const pace = opts.jobPollPaceMs ?? JOB_POLL_PACE_MS;
      if (pace > 0 && turn.toolCalls.every((c) => isPacedPoll(c.name))) {
        await untilStopped((signal) => new Promise<void>((resolve) => {
          const t = setTimeout(resolve, pace);
          signal.addEventListener('abort', () => { clearTimeout(t); resolve(); });
        }), opts.shouldStop);
      }
    } else if (signature === lastCallSignature && repeatMoved(messages)) {
      // The same wheel or key, and the page answered differently: the work is
      // moving through something (repeatMoved). The repeat count starts over,
      // so reaching the end -- where the answers stop changing -- still ends a
      // worker that keeps pushing. Its own budget, so a page that never ends
      // (infinite scroll) cannot keep a run going forever either.
      movingRepeats++;
      repeatedCalls = 1;
      liveWaits = 0;
      if (movingRepeats >= MOVING_REPEAT_LIMIT) {
        const names = [...new Set(turn.toolCalls.map((c) => c.name))].join(', ');
        return {
          status: 'failed',
          report:
            `The model repeated the same ${names} ${movingRepeats + 2} times in a row; the page kept changing, but no other step came between. ` +
            `The run was ended rather than continuing; a jump (browser_eval, or a different element) would have got there.`,
          messages,
          steps: step,
          usage: tally,
        };
      }
    } else if (signature === lastCallSignature) {
      repeatedCalls++;
      liveWaits = 0;
    } else {
      liveWaits = 0;
      movingRepeats = 0;
      repeatWarned = false;
      lastCallSignature = signature;
      repeatedCalls = 1;
    }
    if (repeatedCalls === REPEAT_LIMIT) {
      // One warning before the end (TODO -739, session 782585b5): a worker polling a
      // merge that was moving was ended unwarned. The calls are not run; if the
      // very same ones come again, the run ends below.
      const note =
        `NOT RUN: you asked for this same call ${repeatedCalls} times in a row and already have its answer above. ` +
        `If you were waiting for something (a merge lands on its own), do not poll it: finish or call done. Make a different call, or this run ends.`;
      repeatWarned = true;
      for (const c of turn.toolCalls) {
        emit({ type: 'result', provider: opts.provider.id, detail: note.slice(0, 300), callId: c.id, ok: false, full: note });
        messages.push({ role: 'tool', content: note, toolCallId: c.id });
      }
      continue;
    }
    if (repeatedCalls > REPEAT_LIMIT) {
      const names = [...new Set(turn.toolCalls.map((c) => c.name))].join(', ');
      return {
        status: 'failed',
        report:
          `The model asked for the same thing ${repeatedCalls} times in a row (${names}), with the same arguments, ` +
          `after already being given the results. The run was ended rather than repeating it further.`,
        messages,
        steps: step,
        usage: tally,
      };
    }
    // Consecutive `delegate` calls of this step run concurrently (see the
    // delegate branch); keyed by call id and awaited in order, so results keep
    // the calls' order and every other tool keeps its sequential turn.
    const delegateRuns = new Map<string, Promise<{ ok: boolean; text: string }>>();
    for (const asked of turn.toolCalls) {
      // call_tool runs as the tool it names, so every check below sees that tool.
      const call = withheld.length > 0 ? calledTool(asked, mcpTools) : asked;
      /**
       * Stop is honoured BETWEEN tool calls, not only between steps.
       *
       * Measured 2026-09-22: the only check was at the top of the loop, before
       * the model was asked. So pressing Stop waited for the model's answer AND
       * for every tool in that answer to finish -- and one step can hold several
       * commands, any of which can be a test run. The button worked and felt
       * broken.
       *
       * Here the wait is one tool call. Whatever has already run has already
       * run and is reported; what has not started does not start.
       */
      await startState;
      if (opts.shouldStop?.() === true) {
        return {
          status: 'stopped',
          report: `Stopped by you after ${step} step${step === 1 ? '' : 's'}. Work already written to disk stays.`,
          // The assistant turn above carries tool calls this stop is leaving
          // unanswered, and a tool_use with no tool_result is a 400 from the
          // vendor on the next turn.
          //
          // Repaired directly rather than through `compact`: that function does
          // the same repair, but only on the path where it actually folds, and
          // it returns early for a short conversation -- so a stop two calls
          // into the very first step would have gone out broken. Measured by
          // the test that pins this, which failed on the first attempt.
          messages: dropUnansweredCalls(messages),
          steps: step,
          usage: tally,
        };
      }

      emit({
        type: 'tool',
        provider: opts.provider.id,
        detail: `${call.name} ${JSON.stringify(call.input).slice(0, 200)}`,
        // The full, untruncated call travels beside the display string, so what
        // gets persisted is the call itself rather than 200 characters of it.
        callId: call.id,
        toolName: call.name,
        input: call.input,
        ...(call.signature !== undefined ? { signature: call.signature } : {}),
      });

      const replayKey = resumedAfterLength ? approvalFingerprint({ tool: call.name, input: call.input }) : '';
      const checkedAt = resumedCheckWorkTicks.get(replayKey);
      if (checkedAt !== undefined) {
        const command = call.input['command'];
        // Only standalone test commands qualify. A shell command with additional actions stays blocked.
        const isTest = call.name === 'bash' && typeof command === 'string' &&
          /^(?:npm run test:files --|node (?:--experimental-strip-types )?--test)(?: [\w./-]+\.test\.[cm]?[jt]s)+$/.test(command);
        if (!isTest || fileRevision === checkedAt) {
          const err = 'ERROR: This call already has a result from before the output limit. Check that result in the conversation before taking another action.';
          emit({ type: 'result', provider: opts.provider.id, detail: err, callId: call.id, ok: false, full: err });
          messages.push({ role: 'tool', content: err, toolCallId: call.id });
          continue;
        }
        resumedCheckWorkTicks.set(replayKey, fileRevision);
      }

      // The person spoke: a command that may hang does not start (see
      // messageWaiting). A write or `done` takes milliseconds and still runs.
      if (MAY_HANG.has(call.name) && messageWaits(opts.messageWaiting)) {
        const err = `ERROR: ${NOT_RUN_FOR_MESSAGE}`;
        emit({ type: 'result', provider: opts.provider.id, detail: err.slice(0, 300), callId: call.id, ok: false, full: err });
        messages.push({ role: 'tool', content: err, toolCallId: call.id });
        continue;
      }

      // Arguments the provider could not parse never reach a tool. Each tool
      // would otherwise judge an input holding only `__parse_error` and answer
      // with its own complaint -- `plan` said "steps must be a list" -- which
      // names the wrong fault. Measured 2026-09-26 on Kimi: five plan calls
      // cut off mid-string at 7-17k characters (a step text repeating "Kraj."
      // until the output limit), each refused as "not a list", each retried
      // longer. The model can only fix what it is told.
      const unparsed = call.input['__parse_error'];
      if (typeof unparsed === 'string') {
        const err = malformedArgsMessage(call.name, unparsed);
        emit({ type: 'result', provider: opts.provider.id, detail: err.slice(0, 300), callId: call.id, ok: false, full: err });
        messages.push({ role: 'tool', content: err, toolCallId: call.id });
        continue;
      }

      // A light mode runs only its allow-list, whatever arrives (policy.ts says the same).
      if (only !== undefined && !only.has(call.name)) {
        const err = `ERROR: Refused by policy: ${call.name} is not offered in this mode -- it only looks things up and answers, it changes nothing.`;
        emit({ type: 'result', provider: opts.provider.id, detail: err.slice(0, 300), callId: call.id, ok: false, full: err });
        messages.push({ role: 'tool', content: err, toolCallId: call.id });
        continue;
      }

      // A Copilot turn runs only its allow-list, whatever arrives -- a call
      // replayed from history or named without being offered included. Before
      // every dispatch below, so no tool's own branch can answer first.
      if (opts.ctx.copilot === true && !copilotToolAllowed(call.name)) {
        const err = `ERROR: Refused by policy: ${call.name} is not offered on a Copilot turn (the app's chat runs no shell, no git, no file writes, no delegates). Answer with the tools you have.`;
        emit({ type: 'result', provider: opts.provider.id, detail: err.slice(0, 300), callId: call.id, ok: false, full: err });
        messages.push({ role: 'tool', content: err, toolCallId: call.id });
        continue;
      }

      if (opts.provider.id === 'deepseek' && call.name === 'fetch' &&
        (Object.keys(call.input).length !== 1 || typeof call.input['url'] !== 'string' || call.input['url'].length > 2048)) {
        const err = 'ERROR: Give exactly one URL of at most 2,048 characters';
        emit({ type: 'result', provider: opts.provider.id, detail: err, callId: call.id, ok: false, full: err });
        messages.push({ role: 'tool', content: err, toolCallId: call.id });
        continue;
      }

      if (copilotUnscopedTool(call.name, call.input, opts.ctx)) {
        const err = opts.ctx.readFence?.stateOnly === true
          ? `ERROR: Refused by policy: ${call.name} lists Senka's other sessions, which a session that works with the app does not search. This session's own record is history, its Copilot room's is copilot_log. Go on without it.`
          : `ERROR: Refused by policy: ${call.name} searches outside this Copilot session. Use history, copilot_log, the canvas, or a file location named by the owner.`;
        emit({ type: 'result', provider: opts.provider.id, detail: err, callId: call.id, ok: false, full: err });
        messages.push({ role: 'tool', content: err, toolCallId: call.id });
        continue;
      }

      // The unlocking pair (toolset.ts). A call_tool still named so here did not name a connected MCP tool.
      if (withheld.length > 0 && (call.name === FIND_TOOLS_NAME || call.name === CALL_TOOL_NAME)) {
        const text = call.name === FIND_TOOLS_NAME
          ? findTools(withheld, call.input)
          : `ERROR: ${CALL_TOOL_NAME} runs only a tool ${FIND_TOOLS_NAME} showed you; ${JSON.stringify(call.input['name'] ?? '')} is not one. Call ${FIND_TOOLS_NAME} first.`;
        const ok = !text.startsWith('ERROR');
        emit({ type: 'result', provider: opts.provider.id, detail: text.slice(0, 300), callId: call.id, ok, full: text });
        messages.push({ role: 'tool', content: text, toolCallId: call.id });
        continue;
      }

      // Tools the host answers itself (put_file, Senka's session tools). A
      // name that is not among them falls through to the usual dispatch.
      const hostDef = opts.hostTools?.defs.find((d) => d.name === call.name);
      if (hostDef !== undefined && opts.hostTools !== undefined) {
        // A host tool of minutes (director_blocking) ends on Stop: its abort makes the call fail, and the loop's next stop check ends the turn.
        const stop = new AbortController();
        const poll = opts.shouldStop === undefined ? undefined : setInterval(() => {
          let asked = true; // a stop question that throws counts as Stop, as for a running tool
          try { asked = opts.shouldStop?.() === true; } catch { /* asked stays true */ }
          if (asked) stop.abort();
        }, STOP_POLL_MS);
        const r = await opts.hostTools.call(call.name, call.input, opts.ctx, stop.signal)
          .catch((e: unknown) => ({ ok: false, text: `ERROR: ${e instanceof Error ? e.message : String(e)}` }))
          .finally(() => clearInterval(poll));
        const text = r.ok ? r.text : r.text.startsWith('ERROR') ? r.text : `ERROR: ${r.text}`;
        emit({ type: 'result', provider: opts.provider.id, detail: text.slice(0, 300), callId: call.id, ok: r.ok, full: text });
        messages.push({ role: 'tool', content: text, toolCallId: call.id });
        continue;
      }

      // The supervisor's direction comes before any change (owner's rule,
      // 2026-10-09). Reads went ahead while it was asked for; this call waits
      // for it -- raced against Stop -- and a change the model decided BEFORE
      // the direction reached it is not run: the next step decides it again
      // with the direction in its instructions. `done` too: a turn must not
      // end on a decision made without the direction the review judges it by.
      //
      // Except a call the owner approved by its exact fingerprint: the person
      // decided it, and that outranks the supervisor. Refusing it threw the
      // approval away -- measured 2026-10-10 on session 2c6c5315: the first two
      // approved deletes came back byte-identical and were both answered NOT
      // RUN; the model then re-worded the command, so every later approval was
      // for a new fingerprint, and the owner approved one delete ten times.
      const ownerApproved = opts.ctx.approved?.has(approvalFingerprint({ tool: call.name, input: call.input })) === true;
      if (opts.gate !== undefined && ownerApproved && needsDirection(call.name, call.input)) {
        // Said, so the review can tell an owner's override from a worker that
        // ignored the direction.
        emit({ type: 'tool', provider: opts.provider.id, detail: 'runs without waiting for the supervisor\'s direction: you approved this exact call', toolName: 'supervisor' });
      }
      if (opts.gate !== undefined && !ownerApproved && needsDirection(call.name, call.input)) {
        if (direction === undefined) {
          emit({ type: 'tool', provider: opts.provider.id, detail: 'waiting for the supervisor\'s direction before the first change', toolName: 'supervisor' });
          const w = await untilStopped(() => opts.gate!.direction, opts.shouldStop);
          // Asked AGAIN after the wait: Stop also ends the gate, and a gate
          // that ended on a Stop settles with no direction a moment BEFORE this
          // race's own poll sees the Stop. Read as "no supervisor, go on", that
          // ran the very change the person stopped (measured: 1 run in 4).
          if (w.stopped || opts.shouldStop?.() === true) {
            return {
              status: 'stopped',
              report: `Stopped by you after ${step} step${step === 1 ? '' : 's'}. Work already written to disk stays.`,
              messages: dropUnansweredCalls(messages),
              steps: step,
              usage: tally,
            };
          }
          direction = w.value;
        }
        if (typeof direction === 'string' && !stepKnew) {
          const note =
            'NOT RUN: the supervisor\'s direction arrived while you were deciding this, and it is now in your instructions ' +
            '(SUPERVISOR DIRECTION). Read it, then make this change again only if it still fits -- nothing was changed.';
          emit({ type: 'result', provider: opts.provider.id, detail: note.slice(0, 300), callId: call.id, ok: false, full: note });
          messages.push({ role: 'tool', content: note, toolCallId: call.id });
          continue;
        }
      }

      // The folder is asked for at every call, so a move into a worktree made
      // by the previous call already applies to this one. See workRoot.
      // A move confirmed by the previous call's result lands before this call
      // is judged; a failure to settle is the resolver's to report.
      // Before the first change in a checkout other sessions are working in,
      // the daemon moves this session into its own worktree (see
      // `isolateBeforeWrite`). The note goes back to the model with this
      // call's result, so it knows where its relative paths now land.
      let isolation: string | null = null;
      if (opts.ctx.isolateBeforeWrite !== undefined && mayChangeTree(call.name, call.input)) {
        isolation = await opts.ctx.isolateBeforeWrite().catch((e: unknown) => {
          // Said to the owner AND to the model: this change is going into the
          // shared checkout, and the model must know it is writing beside
          // other sessions' files rather than believe it was moved.
          const why = `could not move into an own worktree: ${String(e)}`;
          emit({ type: 'error', provider: opts.provider.id, detail: why });
          return `WARNING FROM SENKA: ${why}. This change goes into the SHARED checkout, where other sessions' uncommitted files are. Touch only the files you mean to; never stage, commit or stash theirs.`;
        });
      }
      await opts.ctx.workRootSettled?.().catch(() => undefined);
      const root = currentWorkDir(opts.ctx);
      if (root.error !== undefined) emit({ type: 'error', provider: opts.provider.id, detail: root.error });
      const ctx: PolicyContext = {
        ...opts.ctx,
        approved,
        workDir: root.dir,
        ...(root.error !== undefined ? { workRootError: root.error } : {}),
      };

      // Delegation is handled HERE rather than in execute(), because it runs
      // another agent loop rather than touching the machine -- and because the
      // policy gate has nothing to decide about it: the delegate's own calls
      // each go through that gate, with this same context.
      if (call.name === 'delegate' && opts.delegateTo !== undefined) {
        const delegateTo = opts.delegateTo;
        // One delegate call, validated and started. Refusals resolve at once.
        const startOne = (c: typeof call, run: <T>(f: () => Promise<T>) => Promise<T>): Promise<{ ok: boolean; text: string }> => {
          const sub = typeof c.input['task'] === 'string' ? (c.input['task'] as string) : '';
          if (sub.trim() === '') return Promise.resolve({ ok: false, text: 'ERROR: delegate needs a task' });
          const m = c.input['mode'];
          const boxOffered = opts.box !== undefined && opts.adopt !== undefined;
          if (m !== undefined && m !== 'read' && m !== 'write' && !(m === 'box' && boxOffered)) {
            return Promise.resolve({ ok: false, text: `ERROR: mode must be "read" or "write"${boxOffered ? ' or "box"' : ''}` });
          }
          let mode: 'read' | 'write' | 'box' = m === 'write' || m === 'box' ? 'write' : 'read';
          let routed: string | null = null;
          if (mode === 'write') {
            if (opts.adopt === undefined) return Promise.resolve({ ok: false, text: 'ERROR: write delegates are not available to this worker' });
            const v = decide({ tool: 'delegate', input: c.input }, ctx);
            if (v.kind !== 'allow') return Promise.resolve({ ok: false, text: `ERROR: Refused by policy: ${v.reason}` });
            // Box or host: decided by code from the declared needs (delegate.ts
            // routeWrite), never by the model naming the box.
            const r = routeWrite({ boxOffered, needs: c.input['needs'], hostReason: c.input['host_reason'] });
            if (!r.ok) return Promise.resolve({ ok: false, text: `ERROR: ${r.error}` });
            mode = r.mode;
            routed = r.note;
            // Logged here AND put in front of the report (the session log keeps it).
            if (routed !== null) console.log(`delegate ${c.id}: ${routed}`);
          }
          // Which CLI runs in the box: one of exactly the offered ones, or the
          // default. Anything else is refused by name, never quietly swapped.
          let boxCli: string | undefined;
          const askedCli = c.input['box_cli'];
          if (askedCli !== undefined && askedCli !== null) {
            const offered = opts.boxClis ?? [];
            if (typeof askedCli !== 'string' || !offered.includes(askedCli)) {
              return Promise.resolve({ ok: false, text: `ERROR: box_cli must be one of: ${offered.join(', ') || '(the box offers no choice here)'}` });
            }
            if (mode === 'box') boxCli = askedCli;
            // Declared needs win over the CLI choice; said where the job ran, not dropped silently.
            else if (routed !== null) routed = `${routed}; box_cli=${askedCli} ignored: needs route to host`;
          }
          const wanted = typeof c.input['agent'] === 'string' ? (c.input['agent'] as string) : undefined;
          const chosen = mode;
          const tier = c.input['tier'] === 'standard' ? ('standard' as const) : undefined;
          const task = opts.replyLang === undefined ? sub : `${sub}\n\n${replyLanguageInstruction(opts.replyLang)}`;
          return run(() => delegateTo(task, ctx, wanted, chosen, boxCli, tier)).then(
            (a) => ({ ok: a.ok !== false, text: routed !== null ? `[${routed}]\n${a.report}` : a.report }),
            (e: unknown) => ({ ok: false, text: `ERROR: the sub-task could not run: ${String(e)}` }),
          );
        };
        // The first delegate of a run of consecutive ones starts them ALL,
        // under a cap: a worker that splits a job four ways means four at once.
        // Only delegates: a write or a shell command between them keeps its
        // place, so nothing else changes order.
        if (!delegateRuns.has(call.id)) {
          const run = limiter(opts.delegateParallel ?? 4);
          for (let j = turn.toolCalls.indexOf(call); j < turn.toolCalls.length; j++) {
            const c = turn.toolCalls[j];
            if (c === undefined || c.name !== 'delegate' || typeof c.input['__parse_error'] === 'string') break;
            delegateRuns.set(c.id, startOne(c, run));
          }
        }

        // The `tool` record for this call was already emitted at the top of
        // the loop, for every call. A second one here wrote `delegate#<id>`
        // TWICE to the log, so a replay would hand the model the same
        // tool_use twice with one result between them -- a malformed exchange
        // that vendors reject, reading as a corrupt session rather than as a
        // record written twice. Found while adding named agents; the plan tool
        // had the identical bug, which is why it is worth stating.
        const answer = await (delegateRuns.get(call.id) ?? startOne(call, limiter(1)));

        // Only the REPORT comes back. The delegate's own forty files stay in
        // its context and die with it -- which is the entire point.
        emit({ type: 'result', provider: opts.provider.id, detail: answer.text.slice(0, 300), callId: call.id, ok: answer.ok, full: answer.text });
        messages.push({ role: 'tool', content: answer.text, toolCallId: call.id });
        continue;
      }

      // `adopt`: a write delegate's commits, cherry-picked into this worker's
      // branch by the daemon (write-delegate.ts). Gated here, before the
      // effect, because it is answered by the loop rather than by execute().
      if (call.name === ADOPT_TOOL.name) {
        let text: string;
        let ok = false;
        const b = typeof call.input['branch'] === 'string' ? (call.input['branch'] as string).trim() : '';
        const v = decide({ tool: 'adopt', input: call.input }, ctx);
        if (opts.adopt === undefined) text = 'ERROR: adopt is not available to this worker';
        else if (v.kind !== 'allow') text = `ERROR: Refused by policy: ${v.reason}`;
        else if (b === '') text = 'ERROR: adopt needs a branch';
        else {
          const r = await opts.adopt(b, ctx).catch((e: unknown) => ({ ok: false, text: `ERROR: adopt failed: ${String(e)}`, paths: undefined }));
          ok = r.ok;
          text = r.text;
          if (r.ok) {
            markWrote();
            // Adopted commits are commits on this branch: durable.
            stall.onDurable(Date.now());
            workTicks++;
            touch(r.paths !== undefined && r.paths.length > 0 ? r.paths : ['*']);
          }
        }
        emit({ type: 'result', provider: opts.provider.id, detail: text.slice(0, 300), callId: call.id, ok, full: text });
        messages.push({ role: 'tool', content: text, toolCallId: call.id });
        continue;
      }

      // Naming sits beside the step list, and for the same reason: it writes
      // to the session's own log, not to the machine, so the policy gate has
      // nothing to decide about it. A label is also reversible -- the person's
      // pencil button overwrites it, and the last rename wins on replay.
      // Matched on the NAME alone, then branched on the callback. Tested the
      // other way round, a `rename_session` arriving from replayed history in
      // a worker that has no callback -- a delegate, or a resumed session --
      // falls through to execute() and is answered as an unknown tool, which
      // tells the model nothing about why naming is unavailable to it.
      if (call.name === RENAME_TOOL.name) {
        // The SAME validator the HTTP route uses. A tool that accepted a name
        // the route rejects would write a record the panel cannot produce.
        const v = validateTitle(call.input['title']);
        const vt = validateTask(call.input['task']);

        // Refusals come back as tool errors rather than as silence. A naming
        // call that looks like it worked is exactly the failure this tool was
        // added to close: a model that believes it named the session says so
        // in its answer, and the person reads a claim with nothing behind it.
        //
        // Written so the success branch can only be reached through a
        // VALIDATED name that was actually STORED -- an `ok` assembled from
        // separate checks is one refactor away from reporting a name that
        // never landed.
        let text: string;
        let ok = false;
        if (opts.renameSession === undefined) {
          text = 'ERROR: naming the session is not available to this worker';
        } else if (!v.ok) {
          text = `ERROR: ${v.error}`;
        } else if (!vt.ok) {
          text = `ERROR: ${vt.error}`;
        } else {
          // A THROW here is the dangerous case, not a refusal. `store.append`
          // re-throws on ENOSPC, EACCES and a state root that went away, and
          // an exception escaping this block skips the emit and the
          // messages.push below -- leaving a tool_use with no tool_result
          // (which vendors reject as a corrupt session) and, worse, a model
          // that was never told its name did not land. That is this tool's
          // own bug, reappearing inside its fix.
          const stored = await opts.renameSession(v.title, vt.task).catch((e: unknown) => ({
            ok: false as const,
            error: `the name could not be stored: ${String(e)}`,
          }));
          ok = stored.ok;
          text = stored.ok ? `session named: ${v.title}` : `ERROR: ${stored.error}`;
        }
        emit({
          type: 'result',
          provider: opts.provider.id,
          detail: text.slice(0, 300),
          callId: call.id,
          ok,
          full: text,
        });
        messages.push({ role: 'tool', content: text, toolCallId: call.id });
        continue;
      }

      // `scratch` is offered only on a commit turn, and the daemon validates
      // both the path and its current bytes. A leftover never becomes scratch
      // merely because a commit turn ended.
      if (call.name === SCRATCH_TOOL.name) {
        const path = typeof call.input['path'] === 'string' ? call.input['path'] as string : '';
        const reason = typeof call.input['reason'] === 'string' ? call.input['reason'] as string : '';
        const result = opts.scratch === undefined
          ? { ok: false as const, error: 'scratch is available only during a commit turn' }
          : await opts.scratch(path, reason).catch((e: unknown) => ({ ok: false as const, error: String(e) }));
        const text = result.ok ? `confirmed scratch: ${path}` : `ERROR: ${result.error}`;
        emit({ type: 'result', provider: opts.provider.id, detail: text.slice(0, 300), callId: call.id, ok: result.ok, full: text });
        messages.push({ role: 'tool', content: text, toolCallId: call.id });
        continue;
      }

      // A replayed call without the capability still gets a tool error.
      if (call.name === RECALL_TOOL.name) {
        const result = opts.recall === undefined
          ? { ok: false as const, error: 'recall is not available to this worker' }
          : await runRecallTool(opts.recall, call.input, (path) => {
              const decision = decide({ tool: 'read', input: { path } }, ctx);
              return decision.kind === 'allow' ? undefined : decision.reason;
            });
        const text = result.ok ? result.text : `ERROR: ${result.error}`;
        emit({ type: 'result', provider: opts.provider.id, detail: text.slice(0, 300), callId: call.id, ok: result.ok, full: text });
        messages.push({ role: 'tool', content: text, toolCallId: call.id });
        continue;
      }

      // `history` reads this session's own log; like `recall`, nothing is
      // touched, so the gate has nothing to decide.
      if (call.name === HISTORY_TOOL.name) {
        let res: ReturnType<typeof historyText>;
        if (opts.sessionLog === undefined) res = { ok: false, text: 'ERROR: history is not available to this worker' };
        else {
          const records = await opts.sessionLog().catch((e: unknown) => new Error(String(e)));
          res =
            records instanceof Error
              ? { ok: false, text: `ERROR: the session log could not be read: ${records.message}` }
              : records === null
                ? { ok: false, text: 'ERROR: this session has no log on disk' }
                : historyText(records, call.input);
        }
        const ids = res.toolImageIds ?? [];
        const loaded = ids.length === 0 ? undefined : await opts.sessionToolImages?.(ids);
        const images = ids.flatMap((id) => {
          const image = loaded?.images.get(id);
          return image === undefined ? [] : [image];
        });
        const skipped = loaded?.skippedForBudget.size ?? 0;
        const missing = (res.toolImagesMissing ?? 0) + ids.length - images.length - skipped;
        const missingNote = missing > 0 ? `\n[${missing} tool image(s) no longer available]` : '';
        const budgetNote = skipped > 0 ? `\n[${skipped} tool image(s) omitted for the replay budget; use imageIndex to retrieve one]` : '';
        const text = `${res.text}${missingNote}${budgetNote}`;
        emit({ type: 'result', provider: opts.provider.id, detail: text.slice(0, 300), callId: call.id, ok: res.ok, full: text });
        messages.push({ role: 'tool', content: text, toolCallId: call.id, ...(images.length > 0 ? { images } : {}) });
        continue;
      }

      // `copilot_log`: the folder's Copilot session, read like `history` -- nothing is touched.
      if (call.name === COPILOT_LOG_TOOL.name) {
        const records = opts.copilotLog === undefined ? null : await opts.copilotLog().catch((e: unknown) => new Error(String(e)));
        const res =
          records instanceof Error
            ? { ok: false, text: `ERROR: the Copilot session's log could not be read: ${records.message}` }
            : records === null
              ? { ok: false, text: 'ERROR: this session has no Copilot session on record (no run_in_copilot work has gone to one yet)' }
              : historyText(records, { ...call.input, includeImages: false });
        emit({ type: 'result', provider: opts.provider.id, detail: res.text.slice(0, 300), callId: call.id, ok: res.ok, full: res.text });
        messages.push({ role: 'tool', content: res.text, toolCallId: call.id });
        continue;
      }

      // `journal`: the words are taken now, the daemon writes them at the end
      // of the turn (see LoopOptions.journal). A call replayed into a worker
      // without the capability is told why, like rename_session.
      if (call.name === JOURNAL_TOOL.name) {
        const title = typeof call.input['title'] === 'string' ? (call.input['title'] as string).trim() : '';
        const points = Array.isArray(call.input['points'])
          ? (call.input['points'] as unknown[]).filter((p): p is string => typeof p === 'string' && p.trim() !== '')
          : [];
        let text: string;
        let ok = false;
        if (opts.journal === undefined) text = 'ERROR: the journal is not available to this worker';
        else if (title === '') text = 'ERROR: a title is needed';
        else {
          const inc = stringFields(call.input['incident']);
          const dec = stringFields(call.input['decision']);
          const pr = call.input['project'];
          const prObj = typeof pr === 'object' && pr !== null && !Array.isArray(pr) ? (pr as Record<string, unknown>) : undefined;
          const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.trim() !== '') : []);
          const state = typeof prObj?.['state'] === 'string' && (prObj['state'] as string).trim() !== '' ? (prObj['state'] as string) : undefined;
          const project = prObj === undefined ? undefined : { ...(state !== undefined ? { state } : {}), open: strs(prObj['open']), resolved: strs(prObj['resolved']) };
          // A note given without the one field that names it is SAID, not
          // quietly dropped behind an "ok".
          const notStr = (v: unknown): number => (Array.isArray(v) ? v.filter((x) => typeof x !== 'string' || x.trim() === '').length : v === undefined ? 0 : 1);
          const ignored = [
            ...(call.input['incident'] !== undefined && inc?.['symptom'] === undefined ? ['incident ignored: `symptom` is required'] : []),
            ...(call.input['decision'] !== undefined && dec?.['title'] === undefined ? ['decision ignored: `title` is required'] : []),
            ...(pr !== undefined && prObj === undefined ? ['project ignored: it must be an object with state / open / resolved'] : []),
            ...(prObj !== undefined && notStr(prObj['open']) + notStr(prObj['resolved']) > 0
              ? [`project: ${notStr(prObj['open']) + notStr(prObj['resolved'])} item(s) of open/resolved ignored -- each must be a non-empty string`]
              : []),
          ];
          opts.journal(
            {
              title,
              points,
              ...(inc?.['symptom'] !== undefined ? { incident: { ...inc, symptom: inc['symptom'] } } : {}),
              ...(dec?.['title'] !== undefined ? { decision: { ...dec, title: dec['title'] } } : {}),
              ...(project !== undefined ? { project } : {}),
            },
            opts.provider.id,
          );
          ok = ignored.length === 0;
          text =
            `noted for today's log (${points.length} point${points.length === 1 ? '' : 's'}); it is written when this turn ends` +
            (ignored.length > 0 ? `. ${ignored.join('; ')} -- call journal again with it to record one` : '');
        }
        emit({ type: 'result', provider: opts.provider.id, detail: text, callId: call.id, ok, full: text });
        messages.push({ role: 'tool', content: text, toolCallId: call.id });
        continue;
      }

      // `todo`: written by the daemon at once, so the model can cite the
      // number it got. A throw is caught and said -- a tool_use left without
      // a result would break the next request.
      if (call.name === TODO_TOOL.name) {
        let text: string;
        let ok = false;
        if (opts.todo === undefined) {
          text = 'ERROR: the TODO list is not available to this worker';
        } else {
          const r = await opts.todo(call.input).catch((e: unknown) => ({ ok: false as const, error: `the TODO list could not be written: ${String(e)}` }));
          ok = r.ok;
          text = r.ok ? r.text : `ERROR: ${r.error}`;
        }
        emit({ type: 'result', provider: opts.provider.id, detail: text.slice(0, 300), callId: call.id, ok, full: text });
        messages.push({ role: 'tool', content: text, toolCallId: call.id });
        continue;
      }

      // `room_review`: answered by the daemon at once, like `todo`, so the model
      // can cite the ids and the version it got.
      if (call.name === ROOM_REVIEW_TOOL.name) {
        let text: string;
        let ok = false;
        if (opts.roomReview === undefined) {
          text = 'ERROR: room_review is only available in the Copilot room\'s digest session';
        } else {
          const r = await opts.roomReview(call.input).catch((e: unknown) => ({ ok: false as const, error: `the team cloud could not be reached: ${String(e)}` }));
          ok = r.ok;
          text = r.ok ? r.text : `ERROR: ${r.error}`;
        }
        emit({ type: 'result', provider: opts.provider.id, detail: text.slice(0, 300), callId: call.id, ok, full: text });
        messages.push({ role: 'tool', content: text, toolCallId: call.id });
        continue;
      }

      // `web_search` / `research`: answered by the loop, like `todo`, so the
      // daemon's per-session cap (research.ts SessionBudget) and key lookup
      // stay out of the model's reach. A call replayed into a worker without
      // the capability is told why, like every other loop-answered tool.
      if (call.name === WEB_SEARCH_TOOL.name) {
        const { text, ok } = await runWebSearch(searchFor(opts.webResearch, opts.provider.id), call.input, opts.ctx);
        emit({ type: 'result', provider: opts.provider.id, detail: text.slice(0, 300), callId: call.id, ok, full: text });
        messages.push({ role: 'tool', content: text, toolCallId: call.id });
        continue;
      }
      // `schedule`: goes through the SAME gate as every machine-affecting
      // tool (policy.ts `decide()`, via `gate()`) before the daemon's callback
      // runs -- list is free, add/remove/pause/resume ask unless autoApprove.
      // A call replayed into a worker without the capability is told why,
      // like rename_session.
      if (call.name === SCHEDULE_TOOL.name) {
        let text: string;
        let ok = false;
        if (opts.schedule === undefined) {
          text = 'ERROR: scheduling is not available to this worker';
        } else {
          const verdict = await gate({ tool: 'schedule', input: call.input }, opts.ctx);
          if (verdict.kind === 'deny') {
            text = `ERROR: ${verdict.reason}`;
          } else if (verdict.kind === 'ask' && opts.ctx.approved?.has(verdict.fingerprint) !== true) {
            // Same shape as the built-in needsApproval path (execute() below):
            // the turn ends here, held for a human, rather than the model being
            // told ERROR and trying something else to route around it.
            const blockedText = `BLOCKED, awaiting human approval: ${verdict.reason}`;
            emit({ type: 'approval', provider: opts.provider.id, detail: verdict.reason });
            messages.push({ role: 'tool', content: blockedText, toolCallId: call.id });
            const pending = pendingFor(call, verdict.reason, verdict.fingerprint, messages);
            return {
              status: 'blocked',
              report: stoppedReport(pending),
              messages,
              steps: step + 1,
              usage: tally,
              pending,
            };
          } else {
            const r = await opts.schedule(call.input).catch((e: unknown) => ({ ok: false as const, error: `the schedule could not be written: ${String(e)}` }));
            ok = r.ok;
            text = r.ok ? r.text : `ERROR: ${r.error}`;
          }
        }
        emit({ type: 'result', provider: opts.provider.id, detail: text.slice(0, 300), callId: call.id, ok, full: text });
        messages.push({ role: 'tool', content: text, toolCallId: call.id });
        continue;
      }
      // `skill`: read-only, answered from the index the daemon already built
      // for this turn (skills.ts). Like `recall`, a call replayed into a
      // worker without the capability is told why rather than "unknown tool".
      if (call.name === SKILL_TOOL_NAME) {
        let text: string;
        let ok = false;
        if (opts.skills === undefined) {
          text = 'ERROR: skill is not available to this worker';
        } else {
          const r = await runSkillTool(opts.skills, call.input);
          ok = r.ok;
          text = r.ok ? r.text : `ERROR: ${r.error}`;
        }
        emit({ type: 'result', provider: opts.provider.id, detail: text.slice(0, 300), callId: call.id, ok, full: text });
        messages.push({ role: 'tool', content: text, toolCallId: call.id });
        continue;
      }

      if (call.name === RESEARCH_TOOL.name) {
        let text: string;
        let ok = false;
        if (opts.webResearch === undefined || opts.webResearch.generic === false) {
          text = 'ERROR: research is not available to this worker';
        } else {
          const question = typeof call.input['question'] === 'string' ? (call.input['question'] as string) : '';
          const depth = typeof call.input['depth'] === 'number' ? (call.input['depth'] as number) : undefined;
          try {
            const r = await opts.webResearch.research(question, depth);
            ok = true;
            const failedText = r.failed.length === 0 ? '' : `\n\n(${r.failed.length} step(s) did not complete: ${r.failed.join('; ')})`;
            text = `${r.report}${r.truncated ? '\n\n(cut short by the time or source budget -- this may be incomplete)' : ''}${failedText}`;
          } catch (e) {
            text = `ERROR: ${e instanceof WebResearchUnavailable ? e.message : (e as Error).message}`;
          }
        }
        emit({ type: 'result', provider: opts.provider.id, detail: text.slice(0, 300), callId: call.id, ok, full: text });
        messages.push({ role: 'tool', content: text, toolCallId: call.id });
        continue;
      }
      // Published pages: gated by policy inside answerPageCall, then written
      // by the daemon's page store. Matched on the name, like todo.
      if (PAGE_TOOL_NAMES.has(call.name)) {
        const r = await answerPageCall(opts.pages, call.name, call.input, ctx);
        if (r.ok && call.name === 'publish_page') visualWork.published(r.text);
        emit({ type: 'result', provider: opts.provider.id, detail: r.text.slice(0, 300), callId: call.id, ok: r.ok, full: r.text });
        messages.push({ role: 'tool', content: r.text, toolCallId: call.id });
        continue;
      }
      // `create_skill`: writes OUTSIDE the work folder (the owner's global
      // ~/.claude/skills), so it does not go through policy.decide()'s path
      // fence -- same reason `journal` and `todo` bypass it. It still asks for
      // approval every time, through the SAME blocked/pending shape a policy
      // `ask` uses (see the needsApproval branch below), because unlike the
      // journal or the TODO list this is not an append to a log: it changes
      // what tool is offered to every future session on this machine.
      if (call.name === CREATE_SKILL_TOOL.name) {
        if (opts.createSkill === undefined) {
          const text = 'ERROR: create_skill is not available to this worker (owner-only, and never offered to a delegate)';
          emit({ type: 'result', provider: opts.provider.id, detail: text, callId: call.id, ok: false, full: text });
          messages.push({ role: 'tool', content: text, toolCallId: call.id });
          continue;
        }
        const v = validateSkillName(call.input['name']);
        if (!v.ok) {
          const text = `ERROR: ${v.error}`;
          emit({ type: 'result', provider: opts.provider.id, detail: text, callId: call.id, ok: false, full: text });
          messages.push({ role: 'tool', content: text, toolCallId: call.id });
          continue;
        }
        const description = typeof call.input['description'] === 'string' ? call.input['description'].trim() : '';
        if (description === '') {
          const text = 'ERROR: a description is needed';
          emit({ type: 'result', provider: opts.provider.id, detail: text, callId: call.id, ok: false, full: text });
          messages.push({ role: 'tool', content: text, toolCallId: call.id });
          continue;
        }

        const fp = createSkillFingerprint(call.input);
        if (opts.ctx.approved?.has(fp) !== true) {
          const replace = call.input['replace'] === true;
          // The body is shown too: the fingerprint covers it, so what the owner
          // approves must be what they could see.
          const reason = `create_skill: write ~/.claude/skills/${v.name}/SKILL.md${replace ? ' (REPLACING an existing skill)' : ''} -- "${description}"; ${createSkillPreview(call.input)}`;
          emit({ type: 'approval', provider: opts.provider.id, detail: reason });
          const text = `BLOCKED, awaiting human approval: ${reason}`;
          messages.push({ role: 'tool', content: text, toolCallId: call.id });
          const pending = pendingFor(call, reason, fp, messages);
          return {
            status: 'blocked',
            report: stoppedReport(pending),
            messages,
            steps: step + 1,
            usage: tally,
            pending,
          };
        }

        const r = await opts.createSkill(call.input).catch((e: unknown) => ({ ok: false as const, error: `create_skill failed: ${String(e)}` }));
        const text = r.ok
          ? `${r.replaced ? 'replaced' : 'created'} ${r.path}`
          : `ERROR: ${r.error}`;
        emit({ type: 'result', provider: opts.provider.id, detail: text, callId: call.id, ok: r.ok, full: text });
        messages.push({ role: 'tool', content: text, toolCallId: call.id });
        continue;
      }

      // `ask_owner`: the rule "do not ask, finish" is enforced here, in the
      // loop, where the plan is known -- see owner-tools.ts judgeQuestion.
      if (call.name === ASK_TOOL.name) {
        const verdict = opts.askOwner === true
          ? judgeQuestion(call.input, currentPlan, stall.snapshot(Date.now()))
          : { deliver: false as const, reason: 'asking the owner is not available to this worker; decide and report' };
        if (!verdict.deliver) {
          const err = `ERROR: ${verdict.reason}`;
          emit({ type: 'result', provider: opts.provider.id, detail: err.slice(0, 300), callId: call.id, ok: false, full: err });
          messages.push({ role: 'tool', content: err, toolCallId: call.id });
          continue;
        }
        // Delivered: the run ends ON the question, as a finished turn whose
        // report is the question -- which is what the rail reads as "waiting
        // on you" (session-state.ts). The tool_use gets its result first, so
        // the next turn resumes from a well-formed conversation.
        const note = 'Question delivered to the owner. This run ends here; their answer arrives as the next message.';
        emit({ type: 'result', provider: opts.provider.id, detail: note, callId: call.id, ok: true, full: note });
        messages.push({ role: 'tool', content: note, toolCallId: call.id });
        if (!approvedExecution) emit({ type: 'done', provider: opts.provider.id, detail: verdict.text, callId: call.id });
        return {
          status: 'done',
          asked: true,
          ...(approvedExecution ? { openSteps: currentPlan?.steps.filter((s) => s.state !== 'done').map(openStepText) ?? ['Carry out the approved plan'] } : {}),
          report: verdict.text,
          ...(echoesSpeech(verdict.text, saidAloud) ? { reportWasStreamed: true } : {}),
          // Other calls from the same step that never ran would be tool_uses
          // with no result -- a 400 on the turn that carries the answer.
          messages: dropUnansweredCalls(messages),
          steps: step + 1,
          usage: tally,
        };
      }

      // The step list is handled HERE rather than in execute(), for the same
      // reason delegation is: it touches nothing on the machine, so the policy
      // gate has nothing to decide about it. It is a statement about the work,
      // not an effect on it.
      if (call.name === 'plan') {
        let plan;
        try {
          plan = parsePlan(call.input['steps']);
          // A taken-over list may grow, but its steps may not vanish: `plan`
          // replaces the list, so a resend of only the open steps -- all marked
          // done -- would wipe the finished ones off the panel and pass the
          // open-step check without the work having been checked.
          if (approvedExecution && currentPlan !== null) {
            const next = new Map(plan.steps.map((s) => [s.id, s]));
            if (next.size !== currentPlan.steps.length || currentPlan.steps.some((s) => next.get(s.id)?.text !== s.text)) {
              throw new PlanError('keep all approved execution steps with their original ids and text; put decisions and implementation details in the notes');
            }
          } else if (inherited !== undefined) {
            const ids = new Set(plan.steps.map((s) => s.id));
            const lost = inherited.steps.filter((s) => !ids.has(s.id));
            if (lost.length > 0) {
              throw new PlanError(
                `the list you took over has steps your plan leaves out: ${lost.map((s) => `[${s.id}] ${s.text}`).join('; ')} -- resend the whole list with the same ids (a step that cannot be done stays, with a note)`,
              );
            }
          }
          if (approvedExecution) {
            const alreadyDone = new Set(currentPlan?.steps.filter((s) => s.state === 'done').map((s) => s.id));
            const newlyDone = plan.steps.filter((s) => s.state === 'done' && !alreadyDone.has(s.id));
            if (newlyDone.length > workResults) {
              throw new PlanError(`no successful work or verification result for every step newly marked done: ${newlyDone.map((s) => s.text).join('; ')}. Run and check those steps before closing them.`);
            }
            if (newlyDone.length > 0) {
              workResults = 0;
              planContinues = 0;
            }
          }
        } catch (e) {
          // Refused loudly and handed back, so the model can correct it on the
          // next step. A plan quietly accepted short is a list that no longer
          // matches the work -- which is the failure this tool exists to stop.
          //
          // A PlanError is the model's mistake. Anything else is OURS, and the
          // two must not read alike: a parser fault reported as a bad plan has
          // the model rewrite a perfectly good list and hit the same fault
          // again, which looks like a stupid model rather than a broken
          // parser.
          if (!(e instanceof PlanError)) {
            emit({ type: 'error', provider: opts.provider.id, detail: `plan parser fault: ${String(e)}` });
          }
          const err = `ERROR: ${e instanceof PlanError ? e.message : `internal fault, not your plan: ${String(e)}`}`;
          emit({ type: 'result', provider: opts.provider.id, detail: err, callId: call.id, ok: false, full: err });
          messages.push({ role: 'tool', content: err, toolCallId: call.id });
          continue;
        }
        currentPlan = plan;
        if (plan.steps.some((s) => s.state !== 'done')) extendStepBudget();
        const nowDone = plan.steps.filter((s) => s.state === 'done').length;
        if (nowDone > plannedDone) {
          workTicks++;
          stall.onDurable(Date.now());
        } else if (loopOn) {
          // A phase of reading or measuring writes no file: moving the running step is still progress.
          const running = plan.steps.find((s) => s.state === 'running')?.id ?? '';
          if (running !== '' && running !== plannedRunning) workTicks++;
          plannedRunning = running;
        }
        plannedDone = nowDone;

        // The `tool` record that pairs with the result below was already
        // emitted at the top of this loop, for every call. Emitting a second
        // one here wrote `plan#<id>` TWICE to the log -- measured 2026-09-20,
        // three tool records for two calls -- and a replay would then hand the
        // model the same tool_use twice with one result between them.
        //
        // This event is the one the INTERFACE draws: it carries the steps as
        // data so the list can be redrawn in place rather than appended once
        // per update.
        emit({
          type: 'plan',
          provider: opts.provider.id,
          detail: `${plan.steps.filter((s) => s.state === 'done').length}/${plan.steps.length} steps`,
          steps: plan.steps,
          callId: call.id,
        });

        // What is still outstanding goes back to the model, not just "ok". The
        // common failure is a model that writes a plan and forgets a step it
        // wrote itself twelve calls earlier; a list it is shown again is a list
        // it finishes.
        //
        // Emitted as a result as well as pushed, so the answer is in the log.
        // A resumed session rebuilds the conversation from these records, and a
        // tool_use with no tool_result beside it is a broken pair: vendors
        // reject the request outright, which reads as the session being
        // corrupt rather than as one record never having been written.
        const left = remaining(plan);
        emit({ type: 'result', provider: opts.provider.id, detail: left.slice(0, 300), callId: call.id, ok: true, full: left });
        messages.push({ role: 'tool', content: left, toolCallId: call.id });
        continue;
      }

      // The Stop button also reaches a shell command that is ALREADY running.
      // The check above only keeps the next call from starting; a test run or a
      // server in the foreground would otherwise be waited out in full. Polled,
      // because `shouldStop` is a question rather than an event. An MCP call is
      // not interrupted: it runs in another process that has no way to be told.
      // A message from the person kills it the same way (messageWaiting).
      const abort = new AbortController();
      let forMessage = false;
      const poll =
        opts.shouldStop === undefined && opts.messageWaiting === undefined
          ? undefined
          : setInterval(() => {
              // Inside a timer, a throw would crash the daemon rather than end
              // this turn -- so a caller whose question fails counts as Stop.
              let stop: boolean;
              try {
                stop = opts.shouldStop?.() === true;
              } catch {
                stop = true;
              }
              if (!stop && !abort.signal.aborted && messageWaits(opts.messageWaiting)) {
                forMessage = true;
                stop = true;
              }
              if (stop) abort.abort();
            }, STOP_POLL_MS);
      // A shell command is measured, not trusted: git's view of the folder
      // before and after. Every command, not only until the run first counts
      // as work: the probe also says WHICH paths the command changed, and that
      // is what the supervisor is shown (see `onTouched`).
      // MCP tools are probed too: one may write files, and a write nobody
      // measured would be filed as another session's in a shared checkout.
      const probeShell = (call.name === 'bash' || isMcp(call.name)) && root.error === undefined;
      const shellCmd = typeof call.input['command'] === 'string' ? call.input['command'] : '';
      const readsOnly = call.name === 'bash' && readOnlyShell(shellCmd);
      let top: string | null = null;
      if (probeShell) {
        const known = tops.get(root.dir);
        top = known !== undefined ? await known : await remember(tops, root.dir, repoTop(root.dir));
      }
      const before = probeShell ? await workPrints(root.dir, top ?? root.dir) : null;
      // A command that may write, and whose effect cannot be measured, is not
      // attributed to nobody: '*' tells the daemon "could not tell, review
      // everything", never "nothing of mine changed".
      if (probeShell && (before === null || top === null) && !readsOnly) touch(['*']);
      // The same blindness disarms the stall check's KILL for the rest of the
      // run (nudges stay): a shell edit nobody could measure must not read as
      // "no durable change". A command that only reads cannot land work, so
      // it does not count -- `sed -n` included (stall-guard.ts `readsFiles`).
      const mayWrite = (call.name === 'bash' || isMcp(call.name)) && !readsOnly && !(call.name === 'bash' && readsFiles(shellCmd));
      if (mayWrite && (!probeShell || before === null || top === null)) stall.onUnmeasured();
      if (probeShell && before === null && !probeBlindSaid) {
        probeBlindSaid = true;
        emit({
          type: 'tool',
          provider: opts.provider.id,
          detail: 'shell edits cannot be measured here (not a git repository, or git did not answer) -- only write/edit count as work',
          toolName: 'stop-check',
        });
      }
      let r;
      // A `secrets.ps1 run` teaches the redactor its keys' values first
      // (secret-learn.ts); one it cannot learn is not run.
      // bg_start runs in its own `cwd`: a relative script path resolves there.
      const shellCwd = call.name === 'bg_start' && typeof call.input['cwd'] === 'string' ? resolve(root.dir, call.input['cwd']) : root.dir;
      const unlearned = call.name === 'bash' || call.name === 'powershell' || call.name === 'bg_start' ? await learnRunSecrets(shellCmd, shellCwd, undefined, abort.signal) : null;
      // A command still running at the shell's limit goes on in the background instead of being killed.
      const bg = call.name === 'bash' ? opts.background : undefined;
      const twin = bg?.procs.twin(bg.sessionId, shellCmd, root.dir);
      const shellCtx: PolicyContext = bg === undefined ? ctx : {
        ...ctx,
        handOver: (p) => bg.procs.adopt({ sessionId: bg.sessionId, command: shellCmd, cwd: root.dir, ...(bg.by !== undefined ? { by: bg.by } : {}) }, p)?.id ?? null,
      };
      // Before the command runs: a proof's token is judged against this start.
      const callStartMs = Date.now();
      try {
        r = unlearned !== null
          ? { ok: false as const, error: unlearned }
          : twin !== undefined
          ? { ok: false as const, error: alreadyRuns(twin) }
          : isMcp(call.name)
          ? await runMcp(call.name, call.input, ctx, opts.mcp)
          : opts.background !== undefined && BG_TOOLS.has(call.name)
            ? await runBgTool({ tool: call.name, input: call.input }, ctx, opts.background, abort.signal)
          : opts.browser !== undefined && opts.browser.tools.some((t) => t.name === call.name)
            ? await runBrowserTool(opts.browser, call.name, call.input, ctx)
          : opts.chrome !== undefined && opts.chrome.tools.some((t) => t.name === call.name)
            ? await opts.chrome.call(call.name, call.input, ctx, abort.signal)
            : await execute({ tool: call.name, input: call.input }, shellCtx, opts.jobq, abort.signal, opts.mq, opts.mqFor, folderRules);
      } finally {
        if (poll !== undefined) clearInterval(poll);
      }
      // A call that finished before the kill landed keeps its own result.
      if (forMessage && !r.ok) r = { ok: false as const, error: STOPPED_FOR_MESSAGE };
      r = redactResult(r);
      // A finished proof run, whatever it printed or exited with: whether it
      // proved anything is read from the token it did or did not write, which
      // is snapshotted HERE, before the worker's next call can touch it.
      if (call.name === 'bash') {
        const said = r.ok ? (typeof r.content === 'string' ? r.content : '') : 'error' in r ? r.error : '';
        const run = await recordRun(shellCmd, root.dir, callStartMs, Date.now(), said, (d) => repoTop(d));
        if (run !== null) seenProofRuns.push(run);
        else if (isNearMissProof(shellCmd, root.dir)) nearMissProofs.push(shellCmd);
      }

      /** Whether this call landed something durable, for the stall check. */
      let durable = false;
      if (r.ok && (call.name === 'write' || call.name === 'edit')) {
        markWrote();
        workTicks++;
        const named = call.input['path'];
        if (typeof named === 'string' && named !== '') {
          touch([resolve(root.dir, named)]);
          durable = await writesTracked(root.dir, resolve(root.dir, named), tops);
        }
      }
      if (r.ok && call.name.endsWith('__prepare_spend_budget')) priced = true;
      // A delete is a change too: named, so a tracked file it removed is not an
      // uncommitted change nobody claimed, and counted, so a cleanup step does
      // not read as a stall.
      if (r.ok && call.name === 'remove') {
        markWrote();
        workTicks++;
        const named = call.input['path'];
        if (typeof named === 'string' && named !== '') touch([resolve(root.dir, named)]);
      }
      // Checked whatever the exit code: a command that failed half way may
      // still have changed files.
      if (before !== null) {
        const after = await workPrints(root.dir, top ?? root.dir);
        if (after === null) {
          if (!readsOnly) touch(['*']);
          if (mayWrite) stall.onUnmeasured();
        } else {
          const changed = changedPaths(before, after);
          // Work for the proof and promise gates whatever the command was, as
          // before. CLAIMED as this run's paths only when the command could
          // have written them: across a minutes-long test run, another
          // session's saves show up too (readOnlyShell).
          if (changed.length > 0) {
            markWrote(!readsOnly);
            // Progress for Loop only when the command could have written: a
            // test run that touches its own caches is not new work, and
            // counting it would let the finish check re-arm forever.
            if (!readsOnly) workTicks++;
            if (!readsOnly) touch(top === null ? ['*'] : changed.map((p) => resolve(top as string, p)));
          }
          // Durable only from a command that could have written, for the
          // same reason: another session's commit during our test run is not
          // this run's progress.
          if (!readsOnly && changedTracked(before, after).length > 0) durable = true;
        }
      }
      // A commit that went through is durable whatever porcelain shows: a
      // committed untracked file reads `??` before and nothing after, exactly
      // like a deleted scratch file.
      if (r.ok && call.name === 'bash' && /\bgit\b(?:\s+-[cC]\s+\S+)*\s+commit\b/.test(shellCmd)) durable = true;
      if (durable) stall.onDurable(Date.now());
      // What this call read, and whether it failed: stat'ed here, counted there.
      const reads: FileRead[] = [];
      for (const part of readParts(call.name, call.input)) {
        // A `read` names its window in the result's footer (tools.ts readWindow),
        // not in its input: a long file read without one still shows only a part.
        const range = readRange(call.name, part) ?? (call.name === 'read' && r.ok ? shownLines(resultText(r)) : undefined);
        const query = readQuery(call.name, part);
        // `read_many` names each file's window in that file's part, and says
        // which files it did not read (too big for the answer, past its path
        // cap, unreadable). A refused or failed read showed nothing at all.
        const targets = readTargets(call.name, part);
        const many = call.name === 'read_many' && r.ok ? shownMany(resultText(r), targets) : undefined;
        const nothingShown = !r.ok && (call.name === 'read' || call.name === 'read_many');
        for (const p of nothingShown ? [] : targets) {
          if (many?.notRead.has(p) === true) continue;
          // Neither shown nor named: counted as a whole read, the old way, so a
          // format the parser does not know cannot make the check go blind.
          const shown = many !== undefined ? many.shown.get(p) : range;
          const abs = resolve(root.dir, p);
          const s = await stat(abs).catch(() => null);
          if (s !== null && s.isFile()) {
            reads.push({
              path: canonicalPath(abs),
              print: `${s.size}:${s.mtimeMs}`,
              callId: call.id,
              ...(shown !== undefined ? { range: shown } : {}),
              ...(query !== undefined ? { query } : {}),
            });
          }
        }
      }
      stall.onCall(reads);
      if (r.ok) visualWork.saw(call.name, call.input, root.dir, resultText(r));
      // Only a view_media call that SUCCEEDED counts as a render looked at.
      if (call.name === 'view_media' && r.ok) {
        const p = (call.input as { path?: unknown } | null)?.path;
        if (typeof p === 'string' && p !== '') viewedMedia.add(canonicalPath(resolve(root.dir, p)));
      }
      // Killed for the person's message: not the command failing.
      if (!forMessage) stall.onResult(r.ok, resultText(r), shellCmd);
      const runKey = failedRunKey(call.name, call.input, r.ok, resultText(r), call.id);
      if (runKey !== undefined) stall.onRunFailed(runKey);

      // A final blocker from an MCP tool ends the run now, open plan or not: no retry, no
      // trip back to the plan (known-blocker.ts; session 7424775f went round 22 times).
      const blocked = isMcp(call.name) && !forMessage ? knownBlocker(resultText(r), !r.ok) : null;
      if (blocked !== null) {
        const text = resultText(r);
        emit({ type: 'result', provider: opts.provider.id, detail: text.slice(0, 300), callId: call.id, ok: r.ok, full: text });
        messages.push({ role: 'tool', content: text, toolCallId: call.id });
        if (currentPlan !== null) {
          const open = currentPlan.steps.filter((s) => s.state === 'pending' || s.state === 'running');
          if (open.length > 0) openAtEnd = open.map((s) => s.text);
        }
        emit({ type: 'error', provider: opts.provider.id, detail: `stopped on a known blocker from ${call.name}: ${blocked}` });
        return {
          status: 'done',
          // A Copilot room says it in the form the session that sent the request stops on.
          report: opts.ctx.copilot === true ? `${BLOCKER_PREFIX}${blocked}` : blockerReport(call.name.split('__').at(-1) ?? call.name, blocked, opts.replyLang),
          messages,
          steps: step + 1,
          usage: tally,
          ...openNote(),
        };
      }

      if (!r.ok && 'needsApproval' in r) {
        emit({ type: 'approval', provider: opts.provider.id, detail: r.reason });
        messages.push({ role: 'tool', content: resultText(r), toolCallId: call.id });
        const pending = pendingFor(call, r.reason, r.fingerprint, messages);
        return {
          status: 'blocked',
          report: stoppedReport(pending),
          messages,
          steps: step + 1,
          usage: tally,
          pending,
        };
      }

      if (!r.ok && 'needsReview' in r) {
        // The turn ends here. The model is told the change is pending rather than
        // written, so a later step cannot read the file back and conclude its own
        // edit failed.
        emit({ type: 'proposal', provider: opts.provider.id, detail: r.proposal.path });
        messages.push({ role: 'tool', content: resultText(r), toolCallId: call.id });
        return {
          status: 'review',
          report: `Proposed a change to ${r.proposal.path}. Waiting for review.`,
          messages,
          steps: step + 1,
          usage: tally,
          proposal: r.proposal,
        };
      }

      if (call.name === 'done' && r.ok) {
        const executionBlock = approvedFinishBlock(r.content, call.input);
        if (executionBlock !== null) {
          const back = `NOT DONE. ${executionBlock}`;
          emit({ type: 'result', provider: opts.provider.id, detail: back.slice(0, 300), callId: call.id, ok: false, full: back });
          messages.push({ role: 'tool', content: back, toolCallId: call.id });
          if (onLastSteps || planContinues >= MAX_PLAN_CONTINUES) return approvedStop(executionBlock, step + 1, tally);
          planContinues++;
          continue;
        }
      }

      // Before the plan check: a step marked blocked must not be the way out of a run that still owes work.
      if (call.name === 'done' && r.ok) {
        const held = await heldByFinishGate();
        if (held !== null) {
          emit({ type: 'result', provider: opts.provider.id, detail: held.slice(0, 300), callId: call.id, ok: false, full: held });
          messages.push({ role: 'tool', content: held, toolCallId: call.id });
          continue;
        }
      }

      // `done` with plan steps still open is the same early stop as a prose
      // ending, and is sent back the same way, within the same budget.
      if (call.name === 'done' && r.ok && currentPlan !== null && sendBackToPlan()) {
        const back = `NOT DONE.\n${continueMessage(currentPlan)}`;
        emit({ type: 'result', provider: opts.provider.id, detail: back.slice(0, 300), callId: call.id, ok: false, full: back });
        messages.push({ role: 'tool', content: back, toolCallId: call.id });
        continue;
      }

      // The gate. A worker claiming completion must survive the repository's own
      // proof BEFORE the claim is accepted -- and before it is emitted, because
      // a 'done' event that is later retracted has already been rendered as
      // success and, in a fan-out, already counted as an answer.
      //
      // Three defects during this project's own construction survived a green
      // test run and were caught only because a human re-ran the proof. A human
      // is exactly what this system is meant to stop needing.
      // A report that sends the person to a folder, after files were saved for them: Media already shows them (owner, 2026-11-23). Once per run.
      if (call.name === 'done' && r.ok && !sentBackReadOnly && opts.ctx.planOnly !== true) {
        const roHit = falseReadOnlyClaim(String((call.input as { report?: unknown } | null)?.report ?? ''), messages);
        if (roHit !== null) {
          sentBackReadOnly = true;
          const back = readOnlyClaimMessage(roHit);
          emit({ type: 'result', provider: opts.provider.id, detail: back.slice(0, 300), callId: call.id, ok: false, full: back });
          messages.push({ role: 'tool', content: back, toolCallId: call.id });
          continue;
        }
      }
      if (call.name === 'done' && r.ok && !sentBackFolder) {
        const said = String((call.input as { report?: unknown } | null)?.report ?? '');
        const dl = await opts.ctx.downloads?.dir().catch(() => undefined);
        const stray = dl !== undefined && strayPath(said, dl) !== null;
        if (dl !== undefined && (stray || (/downloads|fascikl|folder/i.test(said) && (await filesSince(dl, runStartedMs - 2_000)).length > 0))) {
          sentBackFolder = true;
          const back = 'NOT DONE. Your report sends the person to a folder or a file path. Files saved in your downloads folder are already shown in the Media section; a file that lives elsewhere is shown only after you COPY it into your downloads folder. Copy it there, rewrite the report without any folder or path, and call done again.';
          emit({ type: 'result', provider: opts.provider.id, detail: back.slice(0, 300), callId: call.id, ok: false, full: back });
          messages.push({ role: 'tool', content: back, toolCallId: call.id });
          continue;
        }
      }
      if (call.name === 'done' && r.ok) {
        const renderWork = await unfinishedRender();
        if (renderWork !== undefined) {
          emit({ type: 'result', provider: opts.provider.id, detail: renderWork, callId: call.id, ok: false, full: renderWork });
          messages.push({ role: 'tool', content: renderWork, toolCallId: call.id });
          continue;
        }
      }
      if (call.name === 'done' && r.ok && repeats(String((call.input as { report?: unknown } | null)?.report ?? ''))) {
        emit({ type: 'result', provider: opts.provider.id, detail: SAME_ANSWER.slice(0, 300), callId: call.id, ok: false, full: SAME_ANSWER });
        messages.push({ role: 'tool', content: SAME_ANSWER, toolCallId: call.id });
        continue;
      }
      // Creative or work report (report-mode.ts): decided from what the run did, sent back once when the shape does not fit.
      // A work turn that made no media keeps today's rules; only the mixed turn is held to the six points here.
      if (call.name === 'done' && r.ok && !onLastSteps && !sentBackShape) {
        const said = String((call.input as { report?: unknown } | null)?.report ?? '');
        const dl = await opts.ctx.downloads?.dir().catch(() => undefined);
        const planned = opts.ctx.planOnly === true || donePlan(call.input).plan !== undefined;
        const facts = reportFacts.summary(dl === undefined ? [] : await filesSince(dl, runStartedMs - 2_000), dl, planned);
        const points = pointsSummary(said) !== null;
        const back = reportMode(facts) === 'creative' ? (points ? CREATIVE_BACK : null) : facts.madeMedia > 0 && facts.changedCode && !planned && !points ? WORK_BACK : null;
        if (back !== null) {
          sentBackShape = true;
          emit({ type: 'result', provider: opts.provider.id, detail: back.slice(0, 300), callId: call.id, ok: false, full: back });
          messages.push({ role: 'tool', content: back, toolCallId: call.id });
          continue;
        }
      }
      if (call.name === 'done' && r.ok && !onLastSteps && lacksTodoPoint(String((call.input as { report?: unknown } | null)?.report ?? ''))) {
        const back = todoPointBack();
        emit({ type: 'result', provider: opts.provider.id, detail: back.slice(0, 300), callId: call.id, ok: false, full: back });
        messages.push({ role: 'tool', content: back, toolCallId: call.id });
        continue;
      }
      // A Playbook's result format (docs/PLAN-playbook-obrazac-i-format.md): the same check for every vendor, at done.
      if (call.name === 'done' && r.ok && opts.ctx.resultSchema !== undefined) {
        const fit = checkResult(opts.ctx.resultSchema, (call.input as Record<string, unknown> | null)?.['result']);
        resultProblem = fit.ok ? undefined : { path: fit.path, why: fit.why };
        if (!fit.ok && resultSendBacks < 2) {
          resultSendBacks++;
          const back = `NOT DONE. Your result does not match this Playbook's result format: ${fit.why}. Fill it from what you measured -- never invent it -- and call done again with the whole result.`;
          emit({ type: 'result', provider: opts.provider.id, detail: back.slice(0, 300), callId: call.id, ok: false, full: back });
          messages.push({ role: 'tool', content: back, toolCallId: call.id });
          continue;
        }
      }
      // Visual work is done only once it is shown (visual-proof.ts): sent back twice with the exact list, then it ends as not finished.
      // Never on the last steps: no step is left to make the pictures, and the send-back turned a finished answer
      // into "larger than estimated" (session 2394711c). visualEnd keeps the missing pictures open instead.
      if (call.name === 'done' && r.ok) {
        visualNow = await judgeVisual(call.input);
        if (visualNow.missing.length > 0 && visualSendBacks < 2 && !onLastSteps) {
          visualSendBacks++;
          const back = visualMessage(visualNow.missing);
          emit({ type: 'result', provider: opts.provider.id, detail: back.slice(0, 300), callId: call.id, ok: false, full: back });
          messages.push({ role: 'tool', content: back, toolCallId: call.id });
          continue;
        }
      }
      if (call.name === 'done' && r.ok && (await mustProve())) {
        // Proven where the work IS: after a move, that is the worktree.
        // Not run at all when the folder is unknown: the proof writes its token
        // into the folder it runs in, and the fallback is the shared checkout.
        const proofRoot = currentWorkDir(opts.ctx);
        if (proofRoot.error === undefined) {
          const target =
            opts.mq !== undefined && !('error' in opts.mq)
              ? opts.mq.target
              : await integrationBranch(proofRoot.dir).catch(() => null);
          const endings = target === null ? null : await lineEndingRewrite(proofRoot.dir, target, null);
          if (endings !== null) {
            const msg = `NOT DONE. ${lineEndingRewriteMessage(endings).replace(/^not queued: /, '')}`;
            emit({ type: 'result', provider: opts.provider.id, detail: msg.slice(0, 300), callId: call.id, ok: false, full: msg });
            messages.push({ role: 'tool', content: msg, toolCallId: call.id });
            continue;
          }
        }
        creativeDone = call.input;
        const verdict: GateVerdict =
          proofRoot.error !== undefined
            ? { kind: 'unavailable', why: proofRoot.error }
            : await gateProof(proofRoot.dir, { report: r.content, ...donePlan(call.input), ...(echoesSpeech(r.content, saidAloud) ? { streamed: true } : {}) });
        proved = verdict;

        if (verdict.kind === 'fail') {
          const msg = proofMessage(verdict);
          // The most authoritative proof in the loop: it counts toward "failed
          // twice, ask the owner" (owner-tools.ts judgeQuestion) like any other run.
          stall.onRunFailed(`done:${call.id}`);
          // Reported as a RESULT, not as done: from the model's side the call
          // simply did not succeed, and the loop continues so it can fix what
          // the proof named.
          emit({ type: 'result', provider: opts.provider.id, detail: msg.slice(0, 300), callId: call.id, ok: false, full: msg });
          messages.push({ role: 'tool', content: msg, toolCallId: call.id });
          if (opts.creative !== true) emit({ type: 'check', provider: opts.provider.id, detail: failedStep(verdict.output), ok: false });

          /**
           * A model that says "done" again, and changes NOTHING, is not fixing.
           *
           * This is the one genuine way this loop could run forever, and it was
           * hidden by the old step ceiling rather than handled: a model that
           * calls `done` every turn gets the same failing proof every turn, and
           * without a ceiling that repeats until someone notices. Measured
           * 2026-09-22 the moment the ceiling came off -- a test doing exactly
           * this ran for ten minutes before it was killed.
           *
           * The test is the PROOF OUTPUT, not the fact of failure. A model that
           * is genuinely working fixes one error and hits the next, so the text
           * changes; a model that is looping gets a byte-identical failure back.
           * Three identical answers in a row is not a judgement about progress
           * -- it is the same thing having happened three times.
           *
           * The run ends as `failed`, with the proof's own words, because that
           * is what happened: the work does not build and the model stopped
           * being able to change that.
           */
          if (msg === lastProofFailure) {
            repeatedProofFailures++;
          } else {
            lastProofFailure = msg;
            repeatedProofFailures = 1;
          }
          if (repeatedProofFailures >= 3) {
            return {
              status: 'failed',
              report:
                `The proof failed ${repeatedProofFailures} times with the same error and nothing changed between attempts, ` +
                `so the run was ended rather than repeating it further.\n\n${msg}`,
              proof: verdict,
              messages,
              steps: step + 1,
              usage: tally,
            };
          }
          continue;
        }

        // Pass or unavailable both allow finishing, but they are NOT the same
        // claim, and the difference travels in the outcome rather than being
        // flattened into "done".
        const note = proofMessage(verdict);
        emit({ type: 'result', provider: opts.provider.id, detail: note.slice(0, 300), callId: call.id, ok: true, full: note });
        messages.push({ role: 'tool', content: note, toolCallId: call.id });
        if (!stoppedForBudget) emit({ type: 'done', provider: opts.provider.id, detail: r.content, callId: call.id });
        return {
          status: stoppedForBudget ? 'exhausted' : 'done',
          report: resultProblem === undefined ? r.content : `${r.content}\n\n${resultProblemLine(resultProblem.path, opts.replyLang === 'sr')}`,
          ...doneEvidence(call.input),
          ...donePlan(call.input),
          ...doneResult(call.input),
          ...(resultProblem === undefined ? {} : { resultProblem }),
          // Flagged when the report only repeats what was already streamed. See
          // `saidAloud`: GPT writes the whole thing as prose and then hands the
          // same words to `done`.
          ...(echoesSpeech(r.content, saidAloud) ? { reportWasStreamed: true } : {}),
          ...(apps.length > 0 ? { apps } : {}),
          messages,
          steps: step + 1,
          usage: tally,
          proof: verdict,
          ...openNote(),
          ...visualEnd(resultProblem === undefined ? r.content : `${r.content}\n\n${resultProblemLine(resultProblem.path, opts.replyLang === 'sr')}`),
        };
      }

      const shown = isolation === null ? resultText(r) : `${isolation}\n\n${resultText(r)}`;
      const toolImages = r.ok && r.images !== undefined && r.images.length > 0 ? r.images : undefined;
      const validImages = toolImages?.flatMap((image) => {
        try {
          return [{ ...image, mime: toolImageData(image).mime }];
        } catch {
          return [];
        }
      });
      emit({
        type: 'result',
        provider: opts.provider.id,
        detail: shown.slice(0, 300),
        // Untruncated, and tied to the call it answers -- a result the log
        // cannot pair is a result that replays as prose.
        callId: call.id,
        ok: r.ok,
        full: shown,
        ...(toolImages === undefined ? {} : { resultImages: toolImages }),
        ...(r.ok && r.app !== undefined ? { resultApp: r.app } : {}),
      });
      if (r.ok && r.app !== undefined && apps.length < MAX_MCP_APPS_PER_TURN) apps.push(r.app);
      // Images a tool returned ride ON the tool message. Each provider converter
      // knows how to move them to where its wire accepts an image (inside the
      // Anthropic tool_result, or a following user turn for OpenAI and Gemini).
      // Without this the pixels reach ToolResult and stop here.
      const excluded = (toolImages?.length ?? 0) - (validImages?.length ?? 0);
      const content = forModel(call.name, excluded === 0 ? shown : `${shown.replace(/\[image returned below\]/g, '[tool image]')}\n[${excluded} invalid tool image(s) omitted]`);
      messages.push({
        role: 'tool',
        content,
        toolCallId: call.id,
        ...(validImages !== undefined && validImages.length > 0 ? { images: validImages } : {}),
      });

      if (call.name === 'done' && r.ok) {
        if (!stoppedForBudget) emit({ type: 'done', provider: opts.provider.id, detail: r.content, callId: call.id });
        return {
          status: stoppedForBudget ? 'exhausted' : 'done',
          report: resultProblem === undefined ? r.content : `${r.content}\n\n${resultProblemLine(resultProblem.path, opts.replyLang === 'sr')}`,
          ...doneEvidence(call.input),
          ...donePlan(call.input),
          ...doneResult(call.input),
          ...(resultProblem === undefined ? {} : { resultProblem }),
          // See the other `done` return above, and `saidAloud`.
          ...(echoesSpeech(r.content, saidAloud) ? { reportWasStreamed: true } : {}),
          ...(apps.length > 0 ? { apps } : {}),
          messages,
          steps: step + 1,
          usage: tally,
          ...openNote(),
          ...visualEnd(resultProblem === undefined ? r.content : `${r.content}\n\n${resultProblemLine(resultProblem.path, opts.replyLang === 'sr')}`),
        };
      }
    }

    /**
     * The stall check, once per step, after every call of it has its result
     * -- so a nudge never lands between a tool_use and its tool_result, and a
     * failed run leaves no call unanswered.
     *
     * A nudge goes back as a USER message, like a promise refusal: there is no
     * call for it to answer. A notification is for the OWNER (daemon.ts pushes
     * it) and does not touch the run. A fail ends the run as `failed`, with
     * the counted reason -- said as an event first, so the owner is told too.
     */
    const verdict = stall.tick(Date.now());
    if (verdict.fail !== undefined) {
      emit({ type: 'error', provider: opts.provider.id, detail: verdict.fail, toolName: 'stall-check' });
      return { status: 'failed', report: verdict.fail, messages, steps: step + 1, usage: tally };
    }
    if (verdict.notify !== undefined) {
      emit({ type: 'error', provider: opts.provider.id, detail: verdict.notify, toolName: 'stall-check' });
    }
    if (verdict.nudge !== undefined) {
      emit({ type: 'tool', provider: opts.provider.id, detail: verdict.nudge.split('\n')[0] ?? verdict.nudge, toolName: 'stall-check' });
      messages.push({ role: 'user', content: verdict.nudge });
    }
  }

  return exhausted(tally);
}

// Approvals travel in the PolicyContext, never in the tool input: the model
// writes the input, so an `__approved` flag there would let it approve itself.
// Approval also only lifts an ASK; a DENY is never bypassable, so approving a
// `reset --hard` still never approves reading a .env.

/**
 * Run an MCP tool -- through the SAME policy gate as a built-in.
 *
 * This is the whole reason MCP is safe to add. A vendor's server would otherwise
 * be a way around the owner's rules: a tool called `execute_sql` or
 * `write_file` living in someone else's process is still a write, and a path
 * argument is still a path. Policy is consulted on the raw arguments before the
 * call leaves this process.
 */
export async function runMcp(
  name: string,
  input: Readonly<Record<string, unknown>>,
  ctx: PolicyContext,
  mcp: McpRegistry | undefined,
): Promise<ToolResult> {
  if (mcp === undefined) return { ok: false, error: `no MCP registry: ${name}` };

  // The owner's checks run here too.
  //
  // This is the largest effect surface in the system -- `execute_sql` against
  // a database lives behind an MCP name -- and it is reached by a different
  // dispatch than the built-ins. A check that covers `write` and not
  // `mcp__supabase__execute_sql` is a check that stops being enforced exactly
  // where it matters most, while startup still prints its name and every
  // `write` the person tests with fires it.
  //
  // Which is the hole policy.ts was written about, one layer up: an effect
  // reached by a name the guard was not told to look for.
  const verdict = await gate({ tool: name, input }, ctx);

  if (verdict.kind === 'deny') return { ok: false, error: `Refused by policy: ${verdict.reason}` };
  if (verdict.kind === 'ask') {
    // Same as in execute(): `decide` already cleared its own approved
    // fingerprints, so an ask reaching here is either unanswered or a hook's,
    // and a hook's is checked here.
    if (ctx.approved?.has(verdict.fingerprint) !== true) {
      return { ok: false, needsApproval: true, reason: verdict.reason, fingerprint: verdict.fingerprint };
    }
  }

  try {
    const r = await mcp.call(name, input as Record<string, unknown>);
    return r.images.length > 0
      ? { ok: true, content: r.text, images: r.images, ...(r.app === undefined ? {} : { app: r.app }) }
      : { ok: true, content: r.text, ...(r.app === undefined ? {} : { app: r.app }) };
  } catch (e) {
    // A server that hangs, exits or reports isError all arrive here as a tool
    // error the model can react to, rather than as a stalled turn.
    return { ok: false, error: (e as Error).message };
  }
}
