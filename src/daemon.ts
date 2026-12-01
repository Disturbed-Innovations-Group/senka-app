/**
 * The daemon: the long-lived process the human talks to.
 *
 * It owns the conversation, the routing decision, the approvals and the policy.
 * A model is something it calls, never something it is. Closing the browser, a
 * provider going down, or swapping vendors mid-task changes nothing here,
 * because none of that state ever lived inside a vendor session.
 *
 * Bound to loopback only. There is one human on one machine; anything reachable
 * from the network would be a remote code execution endpoint with a chat box.
 */

import { SingleShipState, type SingleShipBuild } from './single-ship-state.ts';
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { createSecureServer as createHttp2SecureServer } from 'node:http2';
import { asHttp1Request, connSocket, logSessionTrouble } from './http2-compat.ts';
import { readFile, stat, mkdir, writeFile, rename, unlink } from 'node:fs/promises';
import { createReadStream, existsSync, mkdirSync, openSync, closeSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { noteProfile, readRepoProfile, type RepoProfile, type Site } from './repo-profile.ts';
import { backendReader } from './backend-prod.ts';
import { raiseToNormal } from './priority.ts';
import { randomUUID, X509Certificate } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { writeJournal, shortHead, isInsideReal, type JournalEntry } from './journal.ts';
import { addTodo, closeTodo, listOpen, archiveTodo } from './todo-file.ts';
import { join, dirname, isAbsolute, relative, resolve, basename, extname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Router, restByPlanWindows, whyNoneFinished } from './router.ts';
import { StatusSnapshot, statusAddresses } from './status-snapshot.ts';
import { offerMark, pendingOffer, SPEND_NOTICE } from './spend-budget.ts';
import { githubRepoFromRemote, matchesGithubRef, parseGithubRef, sessionsForRef } from './github-ref.ts';
import { Store, toMessages, recordsUpTo, pickedRecords, fanoutRounds, roundAnswer, type AnswerPick, type RewindMode, closeInterrupted, storageReport, adoptionHolds, turnEnded, stopStillOpen, type SessionSnapshot, type RouteInfo, type Record_, type DeliveryEvidence, type ModelPick } from './state.ts';
import { validateSessionContract, type SessionContract } from './session-contract.ts';
import { deliveryEvidence } from './delivery-evidence.ts';
import { askJudges, councilClass, highest, judgeContext, judgesSawRisk, judgeWaitFrom, JUDGE_IDS, JUDGE_QUORUM, JUDGE_WAIT_MS, NAMER_IDS, type JudgeVote } from './judges.ts';
import { resolveTitle, resolveTitleFrom, validateTitle, ownerNamed, isDefaultTitle } from './session-title.ts';
import { slimRecords, detailAt } from './session-slim.ts';
import { OpenRequests, countBy } from './open-requests.ts';
import { askName, hasRename, requestFor, AUTO_NAME_TRIES } from './auto-name.ts';
import { askBrief, fallbackBrief, type RejectBrief, type RejectInput } from './reject-brief.ts';
import { ShortMemo } from './short-memo.ts';
import { sessionState, reviewPlan, stopKind, isTurnNote, QUIET_MS, pendingPromptOf } from './session-state.ts';
import { authorise, isOwner, isLoopback, isThisMachine, refuseUnsafeBind, reachableAddresses, type Person } from './auth.ts';
import { explicitOwner, freshSetupOwner, ownerAction, OWNER_GRANTS_PATH, OwnerGrants } from './local-authority.ts';
import { effectiveRemote, remoteNote } from './peer-process.ts';
import { boxCredentialFor, boxCredentials, boxDelegateRun, boxEnabled, readCodexLogin, renewCodexLoginIfDue, type BoxDoor, type runBox } from './box-runner.ts';
import { BoxDoors, boxToolAllowed, doorSummary, readBoxTools } from './box-door.ts';
import { BrowserManager } from './browser.ts';
import { loadPeople } from './people.ts';
import { load as loadHooks, contextFromHooks, type HookConfig, type HookVerdict } from './hooks.ts';
import { load as loadAgents, find as findAgent, type Agent } from './agents.ts';
import { compare, pickComparer } from './compare.ts';
import { loadTls, tlsMessage, type TlsStatus } from './tls.ts';
import {
  store as storeImage,
  storeCached as storeCachedImage,
  loadCached as loadCachedImage,
  load as loadImages,
  loadTool as loadToolImages,
  storeTool as storeToolImage,
  pathOf as imagePath,
  removeFor as removeImagesFor,
  missing as missingImages,
  MAX_VIDEO_BYTES,
} from './images.ts';
import { stripMetadata } from './strip-meta.ts';
import { setDescriber } from './media.ts';
import {
  createProvider,
  availability,
  KEY_FUNDED,
  keyViaHub,
  type ProviderConfig,
  effectiveModel,
  lookupKey,
  modelFor,
  isSmallModel,
  isVideo,
  KNOWN_PROVIDERS,
  mediaOf,
  resolveKeyName,
  resolveKeySource,
  useKeyLookup,
  useKnownSecrets,
  envSecretValues,
  ProviderFailure,
  redactKnown,
  takeSpent,
  type Attachment,
  type Message,
  type Provider,
  type SpentUsage,
  type Tuning,
} from './providers.ts';
import { KeyStore } from './keys.ts';
import { currentHubTarget, readHubTarget, useCloudHub, HUB_EFFORTS } from './hub-protocol.ts';
import type { Effort } from './providers.ts';
import { TeamMcpClient, TeamMcpOffer, TeamMcpSettings, withTeamTools } from './hub-mcp.ts';
import { Cloud, CloudError, type SignInApp } from './cloud.ts';
import { loadSignInApps } from './sign-in-apps.ts';
import { loadChatConfig, type ChatConfig } from './chat-config.ts';
import { TeamSkills } from './team-skills.ts';
import { DesktopPresence, JobBoard } from './job-board.ts';
import { CloudUsageImport } from './cloud-usage-import.ts';
import { CloudResults } from './cloud-results.ts';
import { DESKTOP_KINDS, DesktopJobs, pickModels } from './desktop-jobs.ts';
import { cloudScheduleApi, resumeGuarded } from './cloud-schedules.ts';
import { flyctlRunner, loadWorkerConfig, previousWorkerWarnings, setupCloudWorker, sshRunner } from './cloud-setup.ts';
import { teamKnowledgeRoute } from './team-routes.ts';
import { hubPolicyRoute } from './hub-routes.ts';
import { writeDiscovery, clearDiscovery } from './discovery.ts';
import { checkRepoPath } from './repo-path.ts';
import { SessionRepos } from './session-repo.ts';
import { Playbooks, fillParameters, renderBrief } from './playbooks.ts';
import type { ResultSchema } from './playbook-result.ts';
import { typedRepos, rememberRepo } from './recent-repos.ts';
import { FolderInputError, PersonalStore, personKey, normalTags, bookmarkUrl, railPatch, sessionIds } from './personal.ts';
import { Profiles } from './profiles.ts';
import { publicCopyUrl, pushVerdict } from './public-copy.ts';
import { panelLang, replyLangFor, replyLanguageInstruction, type ReplyLang } from './reply-lang.ts';
import { Push } from './push.ts';
import { PUSH_WORDS, pushSummary, sessionTag, sessionUrl, type PushKind } from './push-words.ts';
import { PageStore, currentSession, pageDesignBrief, pageRoute, pagesApiRoute, pageTools, sharePath } from './pages.ts';
import { OnlinePages } from './pages-online.ts';
import {
  fingerprintOf,
  hasReport,
  PLAN_PAGE_TITLE_PREFIX,
  PLAN_TITLE_PREFIX,
  PROPOSAL_TITLE_PREFIX,
  planDocHtml,
  planDocId,
  planPageFingerprint,
  planPageHtml,
  planPageId,
  REPORT_PAGE_MIN_CHARS,
  REPORT_TITLE_PREFIX,
  sessionDocFingerprint,
  sessionDocParts,
  withPlan,
  type PlanDocInput,
  type PlanPageInput,
} from './plan-doc.ts';
import { MovedToCloudError, Schedules, validateNew, listText, describeSchedule, type Schedule, type Outcome } from './schedule.ts';
import { profileRoute } from './profile-routes.ts';
import { pushRoute } from './push-routes.ts';
import { pinFirst, readSupervisor, supervisorModels, supervisorRoute } from './supervisor-settings.ts';
import { computersRoute } from './computers.ts';
import { scheduleRoute } from './schedule-routes.ts';
import { playbookRoute } from './playbook-routes.ts';
import { mergeRoute } from './merge-routes.ts';
import { credentialRoute as credentialRoutes } from './credential-routes.ts';
import { transferRoute } from './transfer-routes.ts';
import { unhandledRejectionHandler, appendUnhandled, recentUnhandled, unhandledProblem, dailyPushDue, markDailyPush, UNHANDLED_FILE } from './unhandled.ts';
import { StartupClock } from './startup-clock.ts';
import { mediaRoute } from './media-routes.ts';
import { Registry } from './registry.ts';
import { gitBin } from './git-bin.ts';
import { QueueCodeGuard, guardLog, measureBackmerge } from './queue-guard.ts';
import { HELD_FILE, heldTurns, parseHeld, type HeldMessage, RESTART_DEADLINE_MS, RESTART_NOTICE_MS, RESUME_FILE, RESUME_TEXT, parseResume, heldNotice, holdLines, procHold, restartNoticeFrom, turnState, type HeldProc, type Holds, type ProcSession } from './restart-hold.ts';
import { fetchProductionQuietly } from './remote-fetch.ts';

/**
 * A request body that is not JSON.
 *
 * Its own type so the outer handler can answer 400 without reading the parser's
 * message, which quotes the offending input -- and one route's input is an API
 * key. No field carries the original text on purpose.
 */
class BadRequestBody extends Error {
  constructor() {
    super('the request body is not valid JSON');
    this.name = 'BadRequestBody';
  }
}
import {
  transcriptionKeySource,
  TRANSCRIPTION_KEY_NAMES,
  voiceUnavailableWhy,
} from './voice.ts';
import { webSearch, research, webResearchUnavailableWhy, webResearchBackends, useSealedKeys, SessionBudget, WEB_RESEARCH_MODEL, PERPLEXITY_MODEL } from './research.ts';
import { voiceOutStatus, speakUnavailableWhy } from './tts.ts';
import { liveKey } from './live-voice.ts';
import { RateLimiter } from './rate-limit.ts';
import { load as loadKnowledge, countMemories, UNNAMED, type KnowledgeSet, type KnowledgePaths } from './knowledge.ts';
import { ContextService } from './context-service.ts';
import { measureScope } from './scope-guard.ts';
import { grantRepo, inspectRepo, ungrantRepo, type RepoInspection } from './repo-request.ts';
import { pathKey, underKey } from './path-key.ts';
import { cachedSkillIndex, writeSkill, validateSkillName, type SkillIndexPaths } from './skills.ts';
import { memorySnapshot, indexNewMemories, changedSince, memoryType, memoryTaskFor, MEMORY_TYPES } from './memory-index.ts';
import { ChildQueue, MAX_DEPTH, MAX_RUNNING_CHILDREN, MAX_RUNNING_IN_TREE, MAX_SPLIT_ITEMS, assignProviders, deleteSet, depthOf, descendants, rootOf, treeTotals } from './subsessions.ts';
import { connectAll, readServerConfigs, sealReferencedVars, withFolder, withParent, withSession, type McpRegistry, type McpResult } from './mcp.ts';
import { appMap, throughCopilot } from './copilot-dispatch.ts';
import { handsBlock, handsSince } from './hands-count.ts';
import { rosterResponse, startRoster, type McpRoster } from './mcp-roster.ts';
import { StallProbe, StepClock } from './stall-probe.ts';
import { withDeadline, withDeadlineAbort, PREP_DEADLINE_MS } from './deadline.ts';
import { measureBranchFacts, branchFactsText, branchFactsUnmeasured } from './branch-facts.ts';
import { measureShellNoise, noiseCache } from './shell-noise.ts';
import { findBash } from './shell.ts';
import { BridgeHttpError, COPILOT_GENERATOR_NAMES, CopilotBridge, bridgePoster, referenceMedia, collectImages, confirmAttached, copilotKnowledgeModels, copilotPlace, copilotSessionCandidates, copilotSessionKey, copilotSessionPlace, copilotSessionTitle, copilotSkills, copilotWorkDirParts, planCopilotSession, MAX_IMAGE_BYTES as COPILOT_IMAGE_MAX, pickAnswerText, readBridgeConfig, readInflight, readLimitedBody, type CopilotBridgeConfig, type CopilotRunOptions, type CopilotSessionPlace, type CopilotSessionPlan, type CopilotTurn } from './copilot-bridge.ts';
import { PROMPT_PAGE_PREFIX, promptPageId, promptSend, refsFromTurn, versionsFromTurn } from './prompt-page.ts';
import { copilotMemorySlug, isCopilotWorkDir } from './copilot-work.ts';
import { DL_PREFIX, DL_TYPES, dlPath, dlResolve, downloadsDir, downloadsRoot, filesSince } from './downloads.ts';
import { CopilotSessionList, appCopilotSessions, type AppCopilotSession } from './copilot-sessions.ts';
import { ROOM_MEDIA_PREFIX, planAppMirror, turnMedia, type TurnMedia } from './app-mirror.ts';
import { answerMedia, mediaKind, moveLinks, shownElsewhere, shownIn, urlKey, type AnswerMedia } from './media-links.ts';
import { ROOM_HUB_FOLDER, isRoomDigestDir, isRoomSkillName, roomDigestDir, roomModelCards, roomOf, roomSkillDirs, type Room } from './copilot-room.ts';
import { RoomObserver } from './room-observer.ts';
import { HISTORY_LIMIT, MAX_WEEKLY_PROPOSALS, RoomDigest, historyText, notOpenIds } from './room-digest.ts';
import { loadSkills as loadSkillDocs, type Doc as KnowledgeDoc, type RuleBlock } from './knowledge.ts';
import { buildTurnContext, ruleTexts, type SentStats, type TurnContextSnapshot } from './turn-context.ts';
import { compact } from './compact.ts';
import { serveMcp, routeInProcess, callTool as callSenkaTool } from './mcp-server.ts';
import { hostToolsFor, type HostTools } from './copilot-tools.ts';
import { weeklyReportBody, weeklyReportTitle, sendReport, sessionReportBody, type ReportPost, type ReporterDeps } from './copilot-report.ts';
import { decide as policyDecide } from './policy.ts';
import { sealRealCli } from './cli-command.ts';
import { ShipToldLedger } from './ship-told.ts';
import { jobEnding, listJobs, shipItJobs, queueIn, mergeWithMq, hasOrchestrator, mergeThroughOrchestrator, readLockHolder, breakMergeLock, shipSitePlan, type JobqConfig, type MqFallback } from './jobq.ts';
import { followInOrder, describeFollow, sameDir } from './live-follow.ts';
import { ensurePreview, loadPreviewSpecs, previewFor, probe as probePreview, stopPreview, type PreviewSpec } from './preview-serve.ts';
import { addServer, readServerList, removeServer } from './server-list.ts';
import { cliAvailability, type AvailabilityCheck } from './availability-service.ts';
import { etaMinutes, placeJobs, replacedBy, repoName, stepOf, supersededIds, usualMergeMinutes } from './merge-progress.ts';
import { attributeShellMerges, branchGone, holdsWork, runningHolds, isLanded, isStopped, landedTip, measureBranch, measureProduction, MergeTruthCache, ProductionTruthCache, siteCommitReader, sessionLandedRows, sessionMergeRow, sessionMergeRows, sessionMergeView, stillStopped, truthSays, type ProductionTruth } from './session-merge.ts';
import { heldBeforeQueued, heldByReview, mergeHold } from './review-gate.ts';
import { sessionsWaitingToMerge } from './merge-waiting.ts';
import { SUBTASK_HELD, subtaskWorkIn } from './subtask-held.ts';
import { MAX_RED_FIXES, MergeJobStore, MergeQueue, listedJobs, landedJournalEntry, overdueShips, reactToMergeJob, repairsSaid, stopShape, RED_FIX_BASE, REFUSED as REFUSED_MERGE, RESTART_PENDING, TERMINAL as TERMINAL_MERGE, type MergeDeps, type MergeJob } from './merge-jobs.ts';
import { shipOwners } from './ship-origin.ts';
import { adoptLanded, closeResolution, isAncestor as gitIsAncestor, landedAsCopy, preCheck as mergePreCheck, resolutionDir, resolvedBranch, revParse } from './merge-resolve.ts';
import { lineEndingRewrite, lineEndingRewriteMessage } from './line-ending-rewrite.ts';
import { healPartialShip } from './ship-heal.ts';
import { fixRedIntegration, mergeVerdicts, resolveConflict, RESOLVER_MAX_STEPS, resolverWorker, type ResolverDeps } from './merge-resolver.ts';
import { findProof, runProof } from './proof.ts';
import { drovesScene, isPerson, parseCreativeCommand, parseReviewCommand, proposalNote, proposedBefore, REVIEW_TASK } from './creative.ts';
import { applyProposal, type FileProposal, type ToolResult } from './tools.ts';
import { Ledger, priceOf, type Usage } from './cost.ts';
import { BalanceStore, wishWithinShare } from './balance.ts';
import { planUsage } from './plan-usage.ts';
import { agyRunsOnHub, agyUsageText, claudeRunsOn, codexRunsOnHub, codexUsageText } from './cli-provider.ts';
import { LOCAL, loginWatch, type LoginEvent, type LoginFact } from './login-watch.ts';
import { hubClaudeLimits, hubGeminiLimits, hubKimiLimits, hubLongLived, type HubLongLived } from './hub-client.ts';
import { finishHubSignIn, hubSshHost, sameHub, sshTo, startHubSignIn, type Ssh } from './hub-signin.ts';
import { spareScope } from './cli-live.ts';
import { appendScore, readScorecard } from './scorecard.ts';
import { ponytailMark } from './ponytail.ts';
import { deriveTurnSummary } from './turn-summary.ts';
import { toLatin } from './latin.ts';
import { VENDOR_ORDER, classify, pickProvider, pickForClass, MAIN_SHARE, heavyWorkSkip, tuningFor, layaDecide, riskFloor, escalate, stepCapFor, routeAfterFailures, rungFor, abArm, abBucket, abEnabled, effortStage, BASELINE_DAYS, BASELINE_PLAN, CLASS_ORDER, type Rung, type TaskClass } from './classify.ts';
import { FIX_LIMIT, FIX_MARK, HOUSE_FIXER, planFix, openPlanOfLastTurn, approvedPlanFor, lastTurnOutcome, needsPermanentFix, type FixPlan } from './fix-it.ts';
import { openPermanentFix as openPermanentFixWith, type PermanentFixDeps, type PermanentFixResult } from './permanent-fix.ts';
import type { Plan } from './plan.ts';
import { scanWorkspaceRot, fixWorkspaceRot, type RotScan, type Rehome } from './workspace-rot.ts';
import { carryWork, ensureFirstCommit, removeOldWorktree } from './session-transfer.ts';
import { lostFolder, lostFolderSays, repoFolder, writtenSinceLastMove } from './session-folder.ts';

/** Why Repair does not move a session right now: its folder would change under a running turn. */
const REHOME_BUSY = 'a turn is running in this session; press Repair again when it ends';

/**
 * How long a turn waits for Laya at the routing point. The call starts at the
 * top of the turn, so most of this overlaps work the turn does anyway.
 */
const LAYA_WAIT_MS = 2000;
/** Where laya-serve says it is alive -- the same server laya-shadow.ts asks (scripts/laya-start.ps1). */
const LAYA_HEALTH_URL = 'http://127.0.0.1:8000/health';
import { LayaShadow, type Shadow, type LayaAnswer } from './laya-shadow.ts';
import {
  SUPERVISED,
  SUPERVISOR_ORDER,
  SUPERVISOR_EFFORT,
  MAX_FIX_ROUNDS,
  GATE_VERDICTS,
  REVIEW_VERDICTS,
  gatePrompt,
  reviewPrompt,
  taskWithLaterWords,
  fixTask,
  ask as askSupervisor,
  excludeWorker,
  preferReviewer,
  splitFixItems,
  type SupervisorPick,
  type PriorReview,
  type Asked as SupervisorAsked,
} from './supervisor.ts';
import { verify, verifyFixTask } from './verify.ts';
import { landedNote } from './landed-note.ts';
import { answerQuestions, fanout, questionText, summarise, workerStatus, type FanoutOptions, type FanoutRun, type WorkerAnswer } from './fanout.ts';
import { asksForSplit, conversationPlans, lastAnswer, planScatter, type PlanResult } from './scatter-plan.ts';
import { turnTiming } from './turn-timing.ts';
import { delegate, type DelegateOptions } from './delegate.ts';
import { DelegateBranches, writeDelegateAsReport, adoptBranch, adoptText } from './write-delegate.ts';
import { readVersion, checkForUpdate, type Git, type Version, type UpdateState, type ApplyResult } from './self-update.ts';
import { git, mapLimited, checkouts, makeWorktree, commitAtOrBefore, currentBranch, defaultBranch, repoIdentity, repoRoot, worktreeOn, hasPreviewWorktree, removeIfUntouched, resolveBase, findAbandoned, inspect, subtractPrior, splitByTouched, splitDirty, splitScratch, isScratchPath, isSourcePath, contentHash, lastMerge, integrationBranch, mergeBase, waitingForShip, productionBranch, singleBranchShipBlock, builtOnProduction, prepareBackmerge, removeLandedBackmerges, dirtyCount, dirtyPaths, commitsAhead, gitFailed, checkoutTop, sessionStartPoint, branchStart, type AbandonedWorktree, type WaitingMerge } from './worktree.ts';
import { applyShipOnly, applyShipOnlyPackage, ownCommits, type ShipOnlyPackagePlan } from './ship-only.ts';
import { branchState, runtimeWhy, stateLine, stateTone, stepDots, taskState, type BranchState, type BranchFacts, type TaskRepo } from './branch-state.ts';
import { BranchWatcher, type TrackedSession } from './branch-watch.ts';
import { redactResult, runMcp, untilStopped, withSupervisorDirection, type LoopEvent, type LoopOptions } from './agent-loop.ts';
import { BLOCKER_PREFIX } from './known-blocker.ts';
import { BackgroundProcs, bgRoute, type WatchEvent } from './background.ts';
import { INTERRUPTION_SOURCE, commandTimeoutMs, interruptionText, span, type InterruptionKind } from './interruption.ts';
import { copilotRequest, copilotRoomOf, mediaLinks, namedFolders, namesProduct, ownerNamedLookup } from './copilot-scope.ts';
import type { DesktopAuditEntry, PolicyContext } from './policy.ts';
import { Checkpoints } from './checkpoints.ts';
import { appendVolatile, flatSystem } from './cache-boundary.ts';

/** The start of a rewind's conflict refusal; the panel matches it to offer `force`. */
const REWIND_CONFLICT = 'files changed since the session wrote them';
/** Said with every rewind, because it is the first thing anyone assumes it covers. */
const REWIND_SHELL_NOTE =
  'Only files changed through write/edit are put back. Changes made by shell commands (npm install, git, generators) and by delegates in their own worktrees are not.';

const HERE = dirname(fileURLToPath(import.meta.url));
/**
 * The session's token total for the compass, or null when the ledger holds
 * nothing for it. `Ledger.forSession` answers all zeros for a session it never
 * saw -- a provider that reported no usage -- and a 0 would read as "measured,
 * nothing spent". Null reads "not measured".
 */
/** git in `cwd`, stdout and stderr together, trimmed; -1 when git could not start. */
function gitRunner(cwd: string): (args: readonly string[]) => Promise<{ code: number; out: string }> {
  return (args) =>
    new Promise((done) => {
      const c = spawn(gitBin(), [...args], { cwd, windowsHide: true });
      let out = '';
      c.stdout.on('data', (d: Buffer) => (out += d.toString()));
      c.stderr.on('data', (d: Buffer) => (out += d.toString()));
      c.on('error', (e) => done({ code: -1, out: e.message }));
      c.on('close', (code) => done({ code: code ?? -1, out: out.trim() }));
    });
}

function tokensOrNull(spent: { readonly input: number; readonly output: number }): number | null {
  const n = spent.input + spent.output;
  return n > 0 ? n : null;
}

/** One shell-noise measurement per process, shared by every Daemon in it; see `Daemon.shellNoise`. */
const PROCESS_SHELL_NOISE = noiseCache(async () => {
  const bash = findBash();
  return bash === null ? [] : measureShellNoise(bash);
});

/**
 * How long the desktop switch stays on when the person does not say. Long
 * enough for one piece of work; short enough that a forgotten switch ends
 * the same sitting. The ceiling keeps "on" from meaning "on all day".
 */
/**
 * A supervisor fix round: the original task's class, direction and the
 * OWNER's words, plus who reviewed it so far and what they said -- so the
 * next round is judged by the same reviewer, or at least by the same record.
 */
interface FixRound {
  readonly klass: TaskClass;
  readonly round: number;
  readonly direction: string | null;
  readonly task: string;
  /** The provider that gave the earlier verdicts, asked first again. */
  readonly reviewer?: string;
  readonly earlier?: readonly PriorReview[];
  /** How many rounds went to an independent test (they have their own MAX_FIX_ROUNDS). */
  readonly verifyRound?: number;
}

/** A `git worktree add` seen on its call, waiting for its result. */
interface PendingMove {
  readonly sessionId: string;
  readonly dir: string;
  readonly branch: string;
  /** The folder the command ran in, for resolving a relative `dir`. */
  readonly ran?: string;
}

/** One spelling per folder: absolute, forward slashes, no trailing slash, case-folded on Windows. */
function normPath(p: string): string {
  const r = resolve(p).replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? r.toLowerCase() : r;
}

/**
 * A shell command can start a process that clicks LATER -- `Start-Process
 * powershell 'Start-Sleep 20; SendKeys...'` -- after the turn that ran it has
 * ended and `busy` is gone. So hands marked from the shell stay live for this
 * long regardless of the turn. A click through the `click` tool runs inside
 * the turn and needs no such window.
 */
export const SCRIPTED_HANDS_MS = 60_000;

/**
 * "Start me again", said to whatever launched this process.
 *
 * Non-zero on purpose. run-daemon.ps1 loops on exactly this code, and a
 * scheduled task that outlives an older launcher reads a non-zero exit as a
 * failure and revives the daemon within the minute -- so the worst case is
 * slow, never stranded. Exiting 0 would look like a deliberate stop to both.
 *
 * The value is the conventional EX_TEMPFAIL, which means nothing to either
 * side but does not collide with node's own codes.
 */
const RESTART_EXIT_CODE = 75;
/** Longest a restart waits for MCP servers to be killed before exiting. */
const MCP_CLOSE_GRACE_MS = 2_000;
/** The background abandoned-worktree scan gives up after this; status then says it failed. */
const ABANDONED_SCAN_LIMIT_MS = 120_000;
/** A skipped auto-merge is tried again by itself this many times, 2, 4, then 6 minutes later. */
const AUTO_MERGE_RETRIES = 3;
const AUTO_MERGE_RETRY_MS = 120_000;
/** How often Claude's sign-in is asked for real (probeLogin): one one-word call. */
const LOGIN_PROBE_MS = 30 * 60_000;
/** A sign-in that stays refused is told to the phone again after this long. */
const LOGIN_REMIND_MS = 24 * 60 * 60_000;
/** Whole days until an ISO time, rounded up; null when there is none. */
export function daysLeft(iso: string | null, now = Date.now()): number | null {
  const at = iso === null ? NaN : Date.parse(iso);
  return Number.isFinite(at) ? Math.ceil((at - now) / LOGIN_REMIND_MS) : null;
}
/** A cooldown reason that is a sign-in, as the router and cli-provider word them -- the only kind a real answer ends. */
const LOGIN_WHY = /login expired|^auth failed$|not (?:logged|signed) in/i;
/** How long a turn waits for MCP servers starting for the FIRST time (a hung one costs at most this). */
const MCP_FIRST_WAIT_MS = 5_000;
/**
 * How long a restart from the panel waits for a Copilot answer in progress.
 * Sent to the panel as `waitingForMs`, which it ADDS to its own 90 s wait for
 * the daemon to go down and come back (web/app.js restart handler): without
 * that it would tell the owner the daemon did not come back and to start it
 * by hand -- which, while this one still waits, starts a second daemon.
 */
const COPILOT_RESTART_WAIT_MS = 75_000;
/** The whole unanswered preparation of one owner message's Copilot requests that render nothing (owner's plan, 2026-11-23). */
const COPILOT_PREP_LIMIT_MS = 60_000;
/** How long /api/status reuses the network interface list (see Daemon.reachable). */
const REACH_CACHE_MS = 60_000;

/**
 * Is a process with this pid running? EPERM means it exists but is not ours.
 * A reused pid reads as alive; readInflight trusts it only for a record
 * younger than INFLIGHT_LIVE_MAX_MS, so a recycled pid cannot keep an
 * orphan claimed for good.
 */
function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export interface DaemonOptions {
  readonly port: number;
  /**
   * Address to bind. Defaults to loopback. Anything wider must sit behind
   * Tailscale or an authenticating tunnel: this daemon runs shell commands, so
   * an unauthenticated public bind is remote code execution with a chat box.
   */
  readonly bind?: string;
  readonly stateRoot: string;
  readonly providers?: readonly Provider[];
  /**
   * Who supervises, when `providers` is injected (tests). Without it an
   * injected daemon has NO supervisor: a scripted worker double must not have
   * its next answer eaten by a supervisor call it never expected. A real
   * daemon ignores this and supervises with its configured providers.
   */
  readonly supervisors?: readonly Provider[];
  /**
   * Independent executable verification after a review PASS (verify.ts).
   * Absent: on for the real daemon, off when `providers` are injected.
   */
  readonly verify?: boolean;
  /**
   * The owner's Obsidian vault (journal.ts) and global TODO list (todo-file.ts).
   * Absent: the real daemon uses ~/Documents/Obsidian/Vault and ~/.claude/TODO.md
   * when they exist; a daemon with injected providers uses neither unless given
   * one (a test must never write the owner's files). null: off. SENKA_JOURNAL=0
   * turns both off.
   */
  readonly vaultDir?: string | null;
  readonly todoFile?: string | null;
  /**
   * Repositories under this folder are scratch: their work is logged, but no
   * project map is made for them in the vault. Absent: the system temp folder,
   * where every throwaway `git init` lives.
   */
  readonly scratchDir?: string;
  /**
   * Who judges a request's class, when `providers` is injected (tests). Same
   * rule as `supervisors`: an injected daemon without it has no judges. A real
   * daemon asks the configured vendors in judges.ts JUDGE_IDS.
   */
  readonly judges?: readonly Provider[];
  /** How long an auto turn waits for the judges; 0 turns them off. See judges.ts. */
  readonly judgeWaitMs?: number;
  /** How the hub's server is reached for its sign-in (hub-signin.ts). Tests give a stand-in; a real daemon uses ssh. */
  readonly hubSsh?: Ssh;
  /**
   * Who names a session the worker never named (auto-name.ts). Same rule as
   * `judges`: an injected daemon without it names nothing, so existing tests
   * see no extra provider calls. A real daemon asks the judges' vendors.
   */
  readonly namers?: readonly Provider[];
  /** Base system prompt. Rules, memories and skills are layered on top per turn. */
  readonly system: string;
  /**
   * How long a shell command that drives the mouse or keyboard keeps the
   * hands live AFTER its turn ends (default SCRIPTED_HANDS_MS). Tests shorten it.
   */
  readonly scriptedHandsMs?: number;
  /**
   * The clock that window is measured by (default Date.now). Only the window
   * reads it. A test holds its own: on a loaded machine the tail of the turn
   * after the shell call outran a 1.5 s wall-clock window four times
   * (2026-10-11), so the test looked only after the window had closed.
   */
  readonly scriptedHandsClock?: () => number;
  /** Where the owner's rules, memories and skills live. Omit to run without them. */
  readonly knowledge?: KnowledgePaths;
  /**
   * Where the `skill`/`create_skill` tools' index is built from: the user's
   * skills folder, and the two files (settings.json, installed_plugins.json)
   * that say which plugins are enabled and where each one's live version sits
   * on disk. Omit to run without either tool. `repoRoot` is filled in per turn
   * from the session's own checkout (skillIndexFor), never taken from here.
   */
  readonly skills?: Omit<SkillIndexPaths, 'repoRoot'>;
  /**
   * Laya in shadow mode: told which worker each turn went to, and what the
   * keyword classifier thought, and writes down what Laya would have chosen.
   * Changes nothing about the turn -- see laya-shadow.ts. Omitted in tests and
   * whenever SENKA_LAYA_SHADOW=0, which makes it a no-op.
   */
  readonly layaShadow?: Shadow;
  /**
   * Whether a finished turn may spend a second model run writing a memory note.
   *
   * On unless set to false, and it only fires for a turn that changed files --
   * see the guard at the call site. It is here at all because it is the
   * owner's money: measured 2026-09-22, one auto-memory run cost nearly three
   * times the turn it was summarising, and nothing anywhere could switch it off.
   */
  readonly autoMemory?: boolean;
  /**
   * The preview server's address, when this machine has one.
   *
   * Absent means no preview, which is the honest answer for a repository that
   * never had one -- inventing a URL would send the owner to nothing.
   */
  readonly previewUrl?: string;
  /**
   * The repository that preview shows. A session in any other repository is
   * told it has no preview, instead of being sent to this one's -- measured
   * 2026-09-24: pressing preview in a Senka session opened Stvorio's 8080.
   * Absent keeps the old machine-wide behaviour. Tests pin it; the real daemon
   * uses `previewWorktree` instead, so no repository is named in code.
   */
  readonly previewRepoDir?: string;
  /**
   * The folder name of a repository's preview worktree. A session's
   * repository has the preview exactly when it keeps a worktree of that name
   * (Stvorio: `stvorio-development-wt/preview`); any other repository is told
   * it has none. Ignored when `previewRepoDir` is set.
   */
  readonly previewWorktree?: string;
  /**
   * Per-repository previews that the button may START (config/previews.json,
   * preview-serve.ts). A session whose repository has an entry gets that
   * entry's address, and a press on a preview that is down starts it instead
   * of saying so. Repositories with no entry keep the rules above.
   */
  readonly previews?: readonly PreviewSpec[];
  /** Why config/previews.json could not be used, said at startup. */
  readonly previewsProblem?: string;
  /**
   * Whether "Fix it" may also open a permanent fix (permanent-fix.ts): a
   * worktree, branch and session in Senka's OWN repository. Only the daemon
   * started from main() turns it on, as with `updates`. Off by default because
   * a test daemon has a temporary state folder but the real repository:
   * measured 2026-10-15, two route tests (fix-it-route, plan-handoff) had left
   * 166 folders `senka-wt/permfixN-stall-*`, one per proof run, since 12.10. --
   * their temporary ledger forgot each one, so the next run took N+1.
   */
  readonly permanentFixes?: boolean;
  /**
   * `~/.claude/bin/mq.ps1`: how a repository WITHOUT its own queue merges.
   * Absent, such a repository's merge button says it has no merge path.
   */
  readonly mqScriptPath?: string;
  /** Tests only: stands in for src/netlify-build.mjs (build, wait, published), so no test reaches Netlify. */
  readonly netlifyStep?: (args: readonly string[], timeoutMs: number) => Promise<{ readonly ok: boolean; readonly error?: string; readonly [k: string]: unknown }>;
  /**
   * false: stopped merges are never re-read from git on their own (see
   * sweepStoppedMerges). For tests about what a stopped row itself answers --
   * the sweep would otherwise turn their fixture into a landing mid-test.
   */
  readonly sweepStoppedMerges?: false;
  /**
   * The folder this daemon runs its code from (default: the parent of src/).
   * Never a merge target -- see live-follow.ts -- and moved onto the new tip of
   * the integration branch after a green merge when it sits detached there.
   */
  readonly ownDir?: string;
  /**
   * Restart on its own after a merge moved the live folder, once nothing is
   * running. Default: only when started by run-daemon.ps1 (SENKA_SUPERVISED),
   * the one launcher that starts it again. Tests set it and `exitForRestart`.
   */
  readonly restartWhenIdle?: boolean;
  /** How the daemon ends itself for a restart (default: exit 75 for run-daemon.ps1). */
  readonly exitForRestart?: () => void;
  /**
   * Version and update checks (self-update.ts). Default OFF: the entry point
   * turns them on under a launcher, so a test daemon -- even one that sets
   * SENKA_SUPERVISED to test restarts -- never fetches from GitHub.
   * `apply` replaces running install.ps1, for tests.
   */
  readonly updates?: false | { readonly git?: Git; readonly everyMs?: number; readonly apply?: (dir: string) => Promise<ApplyResult> };
  /** How often "is anything running?" is asked while a restart waits (ms). */
  readonly restartCheckMs?: number;
  /** How long a restart may wait before the owner is told who holds it (ms; default 5 minutes, SENKA_RESTART_NOTICE_MIN). */
  readonly restartNoticeMs?: number;
  /** How long a restart drains before it goes anyway (ms; default RESTART_DEADLINE_MS, 10 minutes). */
  readonly restartDeadlineMs?: number;
  /** Longest a restart waits for MCP servers to die (ms; tests shorten it). */
  readonly mcpCloseGraceMs?: number;
  /**
   * `~/.claude/projects`: where each repository's memory folder lives, named
   * the way Claude Code names it after the repository's path. Absent, only
   * `knowledge.memoryDir` (if any) is read.
   */
  readonly claudeProjectsDir?: string;
  /** Config file listing MCP servers. Omit to run with built-in tools only. */
  readonly mcpConfigPath?: string;
  /**
   * Senka's own MCP config (config/mcp.json), read BEFORE mcpConfigPath and
   * winning on a shared name -- see readServerConfigs. Holds servers that must
   * carry Senka-only settings such as ownerOnly; keys appear only as ${VAR}.
   */
  readonly mcpOwnConfigPath?: string;
  /** Tests: what runs a box (box-runner.ts runBox), so a turn can be driven without Docker. */
  readonly boxRunner?: typeof runBox;
  /**
   * Values for the `${VAR}` names in mcpOwnConfigPath, taken OUT of
   * process.env at startup (sealReferencedVars) so no child process -- the
   * bash tool of a colleague's turn included -- can read them.
   */
  readonly mcpEnv?: Readonly<Record<string, string>>;
  /** The full MCP roster (src/mcp-roster.ts). When set it replaces mcpConfigPath: per repository, owner-only by default, never blocking. */
  readonly mcpRoster?: McpRoster;
  /**
   * Answer the owner's Stvorio Copilot (config/copilot-bridge.json). Absent:
   * no bridge. The daemon polls OUTBOUND; nothing listens for Stvorio.
   */
  readonly copilotBridge?: CopilotBridgeConfig;
  /** Tests only: replaces the bridge's HTTP poster (queue and reports). Absent = bridgePoster(copilotBridge). */
  readonly copilotPost?: (body: Record<string, unknown>) => Promise<Record<string, unknown>>;
  /** Tests only: the whole preparation a Copilot request that renders nothing may wait unanswered (60 s). */
  readonly copilotPrepLimitMs?: number;
  /** Tests only: the 5 s wait before a report's one retry. */
  readonly copilotReportSleep?: (ms: number) => Promise<void>;
  /** The Copilot room kit folder (copilot-room.ts ROOM_KIT_DIR). Tests only; absent = the one shipped here. */
  readonly roomKitDir?: string;
  /** Why the bridge was not started, when its config exists but cannot work. */
  readonly copilotBridgeProblem?: string;
  /** Apps whose accounts may sign in to Senka Cloud (config/sign-in.json, sign-in-apps.ts). Absent: email and password only. */
  readonly signInApps?: readonly SignInApp[];
  /** The team chat the Senka window shows as a column (config/chat.json, chat-config.ts). Absent: no chat button. */
  readonly chat?: ChatConfig;
  /**
   * Config file listing the owner's own checks. Omit, or leave the file
   * absent, to run with the built-in gate alone.
   *
   * Read ONCE at startup rather than per call. A hooks file that can be
   * changed while the daemon runs is a guard a worker with write access could
   * edit mid-turn -- and the failure would be invisible, because the check
   * would simply stop firing. Restarting to change a guard is the right
   * amount of friction.
   */
  readonly hooksConfigPath?: string;
  /**
   * Directory of named agents, one markdown file each. Omit, or leave it
   * absent, and delegation works as it did: one anonymous general worker.
   */
  readonly agentsDir?: string;
  /**
   * Fold the conversation once it exceeds this many bytes. Bytes rather than
   * tokens so it is measurable without a tokeniser; ~400 KB is comfortably under
   * a 200k-token window while leaving room for the rules and a skill.
   */
  readonly historyBudgetBytes?: number;
  /**
   * ONE fixed merge queue for every session -- tests only. The real daemon
   * leaves this unset and each session uses its own repository's queue
   * (`scripts/jobq.ps1` in the picked folder's repository, see `queueIn`).
   */
  readonly jobq?: JobqConfig;
  /**
   * Shared secret required from non-loopback callers. Empty or absent means
   * anyone who can reach the socket may drive this daemon -- acceptable on
   * loopback, never anywhere else, which `refuseUnsafeBind` enforces at startup.
   */
  readonly token?: string;
  /**
   * The name a TLS certificate would be issued for, usually this machine's
   * Tailscale name.
   *
   * Absent means HTTP. A certificate is looked for under this name in the
   * state directory; finding none is reported, never fatal. The point is the
   * microphone: browsers grant it only in a secure context, so over Tailscale
   * on plain http the button is refused before it can ask.
   */
  readonly tlsDomain?: string;
}

/** A proposed change, and which session it belongs to. */
interface HeldProposal {
  readonly sessionId: string;
  readonly proposal: FileProposal;
  readonly at: string;
  /** The user turn that made it: its rewind checkpoint, and what a rewind of that turn takes away. */
  readonly turnAt?: string;
}

interface Listener {
  readonly sessionId: string;
  readonly res: ServerResponse;
}

/**
 * A skill description, cut to one readable line.
 *
 * These run to several sentences and name every trigger phrase, which is
 * right for the model and far too much for a list someone is scanning. Cut on
 * the first sentence boundary rather than at a character count, so the line
 * ends where the author ended a thought instead of mid-word.
 */
/**
 * Are these two paths the same repository?
 *
 * Its own function so a test can CALL it rather than read the source for a
 * string. Measured while writing this: a test asserting on the text
 * `owns !== mine` passed against `false && owns !== mine`, because the string
 * was still there. A guard checked by eye is a guard that can be switched off
 * without any test noticing.
 *
 * Resolved and lower-cased: the same folder reaches us spelled several ways --
 * with and without a trailing separator, with either case of drive letter.
 */
export function sameRepo(a: string, b: string): boolean {
  return resolve(a).toLowerCase() === resolve(b).toLowerCase();
}

/**
 * Which context warnings reach the panel. The vault's notes are here with
 * the rules: a turn without them looks exactly like a project that has none.
 */
export const PANEL_WARNING = /RULES NOT LOADED|VAULT MAP NOT LOADED|ROOM SKILLS? NOT (LOADED|INSTALLED)|budget/;

/**
 * Session records that change what a rail row shows -- its existence, title,
 * folder, done flag or last-outcome icon -- plus a deletion. After one of
 * these the next /api/status waits (bounded) for a fresh snapshot, so a
 * deleted session does not reappear on the panel's immediate re-read. Every
 * other record a running turn appends refreshes in the background only.
 */
/** A row's repository lookup inside a status build; longer and the row goes without `repo` this time. */
const STATUS_REPO_WAIT_MS = 1_500;

export const RAIL_RECORDS: ReadonlySet<string> = new Set(['session', 'rename', 'done', 'color', 'outcome', 'moved', 'home', 'user', 'delete']);

/**
 * Why a turn has no vault notes when the daemon has no vault path at all.
 * Never off quietly -- turned off, not configured and not on disk each get
 * their own words.
 */
export function vaultNotesOff(
  journalEnv: string | undefined,
  vaultDir: string | null | undefined,
  injectedProviders: boolean,
): { path: string; why: string } {
  const where = vaultDir ?? join(homedir(), 'Documents', 'Obsidian', 'Vault');
  const why =
    journalEnv === '0'
      ? 'journal off (SENKA_JOURNAL=0), no vault path'
      : vaultDir === null || injectedProviders
        ? 'no vault path configured for this daemon'
        : `no vault at ${where}`;
  return { path: where, why: `VAULT MAP NOT LOADED: ${why}` };
}

/** Why ship it is off in a repository that keeps no queue of its own. */
const NO_SHIP_PATH =
  'no merge queue in this repository (no scripts/jobq.ps1) and no mq.ps1 on this machine, so ship it has no production path here';

/**
 * Which of the branches the panel sent may actually ship.
 *
 * The panel's list is a CLAIM about what the owner ticked, made from a list it
 * fetched moments or minutes ago. The daemon recomputes what is waiting and
 * accepts only names on it: a branch promoted since the sheet opened, or a
 * name nobody offered, is refused whole rather than dropped quietly -- a
 * submission that ships less than was ticked, without saying so, is the same
 * silent over- or under-promotion this whole selection exists against.
 *
 * Pure, so a test can CALL it; see `sameRepo` for why that matters.
 */
export function isProductionBackmerge(branch: string, target: string, production: string): boolean {
  return production !== 'none' && target !== production && (branch === production || branch.startsWith(`backmerge/${production}-`));
}

/**
 * A promotion that is NOT integration's own tip (`ship/<integration>-<sha8>`):
 * ship only this, ticked branches, or a branch landed into production directly.
 * Each leaves production with commits integration lacks, so production is
 * merged back after it (measured 2026-11-11: three per-branch ships, no
 * backmerge, main 11 commits outside development with two merge bases).
 */
export function isPartialShip(branch: string, integration: string): boolean {
  const full = `ship/${integration}-`;
  return branch !== integration && !(branch.startsWith(full) && /^[0-9a-f]{8}$/.test(branch.slice(full.length)));
}

export function chooseShipBranches(
  requested: unknown,
  waiting: readonly (Pick<WaitingMerge, 'branch'> & { readonly carries?: readonly string[] })[],
  integration: string,
): { readonly ok: true; readonly branches: readonly string[] } | { readonly ok: false; readonly error: string } {
  if (!Array.isArray(requested) || requested.length === 0) {
    return { ok: false, error: 'tick at least one branch to ship' };
  }
  const offered = new Set(waiting.map((w) => w.branch));
  const out: string[] = [];
  for (const b of requested) {
    if (typeof b !== 'string' || b.trim() === '') return { ok: false, error: 'a ticked branch has no name' };
    if (!offered.has(b)) {
      return { ok: false, error: `${b} is not waiting in ${integration} -- nothing was shipped` };
    }
    if (!out.includes(b)) out.push(b);
  }

  /**
   * Ancestor drag. Promoting a tip promotes everything reachable from it, so
   * a ticked branch that carries an unticked one would publish work nobody
   * ticked. Refused whole, naming what is missing, rather than widened
   * silently -- the owner decides, and he must see the choice to decide it.
   */
  const ticked = new Set(out);
  const missing = new Set<string>();
  for (const w of waiting) {
    if (!ticked.has(w.branch)) continue;
    for (const c of w.carries ?? []) if (!ticked.has(c)) missing.add(c);
  }
  if (missing.size > 0) {
    return {
      ok: false,
      error: `the ticked branches also carry ${[...missing].join(', ')}, which ${missing.size === 1 ? 'is' : 'are'} not ticked -- nothing was shipped`,
    };
  }
  return { ok: true, branches: out };
}

/**
 * What the commit button asks for, as an ordinary message.
 *
 * Fixed text, and sent through the SAME `send()` a typed message takes: the
 * commit is done by the session's worker under every gate a typed request
 * gets, and it lands in the log as a turn the owner can read back. Staging by
 * name is spelled out because broad staging in a shared checkout is how
 * another session's files get committed -- the owner's hook refuses it anyway,
 * and a worker told up front does not burn a turn finding that out.
 *
 * web/app.js draws the same words for the turn it shows; a test holds the two
 * copies equal.
 */
export const COMMIT_INSTRUCTION =
  'Commit the work on this branch. Stage each file by name (never git add -A / . / -u, never ' +
  'commit -a), only files that belong to this task, write a short commit message saying what ' +
  'changed and why, then report the commit hash and the files in it. Do not merge, do not push. ' +
  'For any disposable untracked file you deliberately leave, call the scratch tool with its path ' +
  'and reason. Never call it for tracked edits or source files; those must remain uncommitted warnings.';

/** Who a commit turn the daemon started by itself is from, as the transcript shows it. */
export const AUTO_COMMIT_BY = 'auto-commit';

/** Who writes a session's delivery notes (merged, shipped, not committed): not turns of its work (restart-hold.ts). */
const DELIVERY_BY: ReadonlySet<string> = new Set(['merge', 'auto-merge', AUTO_COMMIT_BY]);

/**
 * The install command for a fresh worktree, by the lockfile the repository
 * keeps. Measured 2026-10-27: `npm install` in HyperMe (pnpm) left an untracked
 * package-lock.json that auto-commit rightly refused, so the session read
 * "Ima necommitovanih izmena" after its work was committed and merged.
 */
export function installCommand(has: (file: string) => boolean): string {
  if (has('pnpm-lock.yaml')) return 'pnpm install --frozen-lockfile';
  return has('package-lock.json') ? 'npm ci --no-audit --no-fund' : 'npm install --no-audit --no-fund';
}

/** Cap on the folder state handed to a worker taking over: enough to see the edits, never a whole file. */
const STATE_NOW_MAX_CHARS = 4000;

/**
 * What is changed in `dir` right now -- `git status --short` and
 * `git diff --stat` -- for the worker taking over a failed one. Measured, not
 * remembered: on 2026-10-01 a takeover re-read web/app.js twelve times looking
 * for edits the step list described, until the stall guard ended it.
 * Undefined when git cannot say (not a repository, git missing): the step list
 * still goes, and an absent state is never presented as a clean one.
 */
export async function folderState(dir: string, shared = false): Promise<string | undefined> {
  const run = (args: readonly string[]): Promise<string | null> =>
    new Promise((resolve) => {
      execFile(gitBin(), ['-C', dir, '-c', 'core.quotepath=false', ...args], { windowsHide: true, timeout: 15_000, maxBuffer: 1024 * 1024 }, (err, stdout) => {
        if (err !== null) console.error(`folder state for a takeover: git ${args.join(' ')} in ${dir} failed -- ${String(err)}`);
        resolve(err === null ? String(stdout).trimEnd() : null);
      });
    });
  const status = await run(['status', '--short']);
  if (status === null) return undefined;
  const stat = (await run(['diff', '--stat'])) ?? '';
  const text = [
    `folder: ${dir}`,
    // In a checkout other sessions share, the status is not all one worker's:
    // handed over unlabelled, another session's files read as the work to
    // continue -- the confusion splitByTouched exists to prevent.
    shared && status !== '' ? 'This checkout is shared with other sessions: changed files that this request never touched belong to them -- leave those alone.' : '',
    status === '' ? 'git status: nothing changed' : `git status --short:\n${status}`,
    stat === '' ? '' : `git diff --stat:\n${stat}`,
  ]
    .filter((s) => s !== '')
    .join('\n');
  return text.length > STATE_NOW_MAX_CHARS ? `${text.slice(0, STATE_NOW_MAX_CHARS)}\n(cut at ${STATE_NOW_MAX_CHARS} characters)` : text;
}

/**
 * The worker that finished this session's last piece of work, read from the
 * stored outcomes -- so it survives a restart -- for auto-commit to commit on
 * the SAME worker. Measured 2026-09-28: DeepSeek answered, then the commit
 * turn was auto-routed to Claude -- a second answer from a model nobody
 * picked. Undefined when no worker has finished yet (auto-routed, as before).
 */
/**
 * "/model <vendor|auto> [model-id] [message]": the worker a message pins to its
 * session. Null when the text is not that command or names no known vendor,
 * so an ordinary message that starts with "/model" is never half-eaten.
 */
export function parseModelCommand(text: string): { pick: ModelPick | null; rest: string } | null {
  const m = /^\/model\s+(\S+)(?:[ \t]+([A-Za-z0-9][A-Za-z0-9._:-]*))?(?:\s+([\s\S]*))?$/.exec(text.trim());
  if (m === null) return null;
  const who = m[1]!.toLowerCase();
  if (who === 'auto') return { pick: null, rest: [m[2], m[3]].filter((s) => s !== undefined).join(' ').trim() };
  if (!VENDOR_ORDER.includes(who)) return null;
  return { pick: { provider: who, ...(m[2] !== undefined ? { model: m[2] } : {}) }, rest: (m[3] ?? '').trim() };
}

/**
 * What a turn runs with, given the session's pinned worker and the message's own pick.
 * Only a pick the person made (`prefer` set) is stored, and only that: an
 * auto-chosen worker never reaches here, so nothing automatic is pinned.
 */
export function resolvePin(
  pinned: ModelPick | undefined,
  prefer: string | undefined,
  model: string | undefined,
  effort: Effort | undefined,
  inherits: boolean,
  mayStore: boolean,
): { prefer: string | undefined; model: string | undefined; effort: Effort | undefined; store?: ModelPick } {
  if ((prefer === undefined || prefer === '') && inherits && pinned !== undefined) {
    if (model !== undefined || pinned.model === undefined) return { prefer: pinned.provider, model, effort };
    const e = (HUB_EFFORTS as readonly unknown[]).includes(pinned.effort) ? (pinned.effort as Effort) : undefined;
    return { prefer: pinned.provider, model: pinned.model, effort: e };
  }
  if (prefer !== undefined && prefer !== '' && mayStore) {
    const e = model !== undefined ? effort : undefined;
    if (pinned?.provider !== prefer || pinned?.model !== model || pinned?.effort !== e) {
      return { prefer, model, effort, store: { provider: prefer, ...(model !== undefined ? { model } : {}), ...(e !== undefined ? { effort: e } : {}) } };
    }
  }
  return { prefer, model, effort };
}

export function lastWorker(records: readonly Record_[]): string | undefined {
  for (let i = records.length - 1; i >= 0; i--) {
    const r = records[i];
    if (r?.t !== 'outcome') continue;
    const p = r.provider;
    if (typeof p === 'string' && p !== '' && p !== '-' && p !== AUTO_COMMIT_BY && p !== 'supervisor') return p;
  }
  return undefined;
}

/**
 * Whose turn this is, for the tools that act as the owner (owner-only MCP).
 *
 * A turn the daemon itself starts -- the supervisor's fix round, auto-commit --
 * carries a system name, not a person. It continues the work of the last
 * PERSON who spoke in the session, so it is theirs: an owner's Stvorio task
 * does not lose its tools in the fix round, and a colleague's does not gain
 * them. Nobody identifiable -> undefined, which no owner check accepts.
 *
 * A user record WITHOUT `by` is nobody's. Today every user record carries the
 * verdict's actor (send() and fanout() are always handed it, the owner as
 * 'owner', a reserved name), so absence only appears on records written before
 * people existed. Reading it as the owner would be a fail-open default resting
 * on an invariant nothing enforces; closed costs a legacy session's fix round
 * its Stvorio tools, which the next human message restores.
 */
export function turnPerson(by: string | undefined, records: readonly Record_[]): string | undefined {
  const system = (w: string): boolean => w === 'supervisor' || w === AUTO_COMMIT_BY;
  if (by !== undefined && by !== '' && !system(by)) return by;
  for (let i = records.length - 1; i >= 0; i--) {
    const r = records[i];
    if (r?.t !== 'user') continue;
    const who = r.by;
    if (who === undefined || who === '') return undefined;
    if (!system(who)) return who;
  }
  return undefined;
}

function firstLine(description: string): string {
  const flat = description.replace(/\s+/g, ' ').trim();
  const stop = flat.search(/[.!?](\s|$)/);
  const cut = stop > 0 ? flat.slice(0, stop + 1) : flat;
  return cut.length > 140 ? `${cut.slice(0, 137).trimEnd()}…` : cut;
}

/** A skipped fix round's findings, as the next turn's task carries them. */
function findingsBlock(round: number, verdict: string, items: string): string {
  return [
    `REVIEW FINDINGS NOT YET ADDRESSED (the previous turn's review said ${verdict}; fix round ${round + 1} was skipped for the message above -- resolve each, or say why it no longer applies):`,
    items.slice(0, 3000),
  ].join('\n');
}

/** A message said while a turn ran, as a reviewer reads it: a colleague's is named. */
function wordsOf(m: { readonly text: string; readonly by?: string }): string {
  return m.by !== undefined && m.by !== 'owner' ? `(from ${m.by}) ${m.text}` : m.text;
}

/** The panel's own nudge after an Approve click (web/app.js resume): not something the owner asked. */
export const APPROVAL_NUDGE = 'Approved: ';

/** Only a resume inherits a floor; an ordinary new request never does. */
export function resumeRoute(text: string, records: readonly {
  readonly t: string; readonly text?: string; readonly klass?: string; readonly status?: string;
}[]): { text: string; floor?: TaskClass; reason?: string; continuing?: boolean } {
  const knownClass = (value: string | undefined): value is TaskClass => CLASS_ORDER.some((k) => k === value);
  if (text.startsWith(APPROVAL_NUDGE)) {
    const prior = records.findLast((r) => r.t === 'route');
    return {
      text: askedText(text, records),
      ...(knownClass(prior?.klass) ? {
        floor: prior.klass,
        reason: `approval resume: at least ${prior.klass}, the class of the turn it continues`,
      } : {}),
    };
  }
  // A restart's resume continues the cut-off turn: judged by the owner's request, never below its class.
  // Measured 2026-11-22: judged by RESUME_TEXT alone, a `hard` turn (no step cap) came back `standard` and ended at 60 steps.
  if (text === RESUME_TEXT) {
    const prior = records.findLast((r) => r.t === 'route');
    const asked = records.findLast((r) => r.t === 'user' && typeof r.text === 'string' && r.text !== RESUME_TEXT && !r.text.startsWith(APPROVAL_NUDGE));
    return {
      text: asked?.text ?? text,
      continuing: true,
      ...(knownClass(prior?.klass) ? {
        floor: prior.klass,
        reason: `restart resume: at least ${prior.klass}, the class of the turn it continues`,
      } : {}),
    };
  }
  const last = records.findLast((r) => r.t === 'outcome' || r.t === 'user');
  if (/^(nastavi|continue|resume)[.!]?$/i.test(text.trim()) && last?.t === 'outcome' && last.status === 'exhausted' && knownClass(last.klass)) {
    const floor = escalate(last.klass);
    return { text, floor, continuing: true, reason: `step limit resume: at least ${floor}, continuing ${last.klass}` };
  }
  return { text };
}

/**
 * What the supervisor judges the work against. After an Approve click the panel sends
 * an "Approved: ..." nudge as a message; the owner's request is the last message before it.
 */
export function askedText(text: string, records: readonly { readonly t: string; readonly text?: string }[]): string {
  if (!text.startsWith(APPROVAL_NUDGE)) return text;
  for (let i = records.length - 1; i >= 0; i--) {
    const r = records[i]!;
    if (r.t === 'user' && typeof r.text === 'string' && !r.text.startsWith(APPROVAL_NUDGE)) return r.text;
  }
  return text;
}

/**
 * A short owner reply ("moze prvi nacin") means nothing alone: the reviewer is
 * also shown the agent's answer it replies to. Longer requests stand alone.
 */
export function askedWithProposal(text: string, records: readonly { readonly t: string; readonly text?: string; readonly report?: string }[]): string {
  const asked = askedText(text, records);
  if (asked.length > 120) return asked;
  let at = -1;
  for (let i = records.length - 1; i >= 0; i--) {
    const r = records[i]!;
    if (r.t === 'user' && r.text === asked) { at = i; break; }
  }
  for (let i = at - 1; i >= 0; i--) {
    const r = records[i]!;
    if (r.t === 'outcome' && typeof r.report === 'string' && r.report !== '') {
      return `${asked}\n\n[This is a reply to the agent's earlier answer, which proposed:]\n${r.report.slice(-1500)}`;
    }
  }
  return asked;
}

/** Which repository a Ship it message covers; the rail's state line names any other repo of the session that still waits. */
const shipScope = (repoDir: string): string => `This covers only ${basename(repoDir)}; if the session also has work in another repository, the state line that follows names the one still waiting.`;


/** A subtask's worktree and branch, beside the task's checkout (Daemon.splitInto). */
function subtaskDir(top: string, id: string): string {
  return join(dirname(top), `${basename(top)}-sub`, `session-${id.slice(0, 8)}`);
}
function subtaskBranch(id: string): string {
  return `wip/session-${id.slice(0, 8)}`;
}

interface TurnCompletion {
  active: number;
  generation: number;
  ready?: { report: string; began: string; background: Set<string> };
  timer?: ReturnType<typeof setTimeout>;
  checking?: boolean;
}

export class Daemon {
  /**
   * Mutable, unlike everything else here, because a key typed into Settings must
   * take effect without a restart. Swapped whole by `refreshProviders()`; never
   * mutated in place.
   */
  private router: Router;
  private readonly store: Store;
  /** What each file held before a worker wrote it -- the rewind history (checkpoints.ts). */
  private readonly checkpoints: Checkpoints;
  /** Each person's own tags and bookmarks (personal.ts); never in the shared session rows. */
  private readonly personal: PersonalStore;
  /** The one thing here that holds key VALUES. See src/keys.ts. */
  private readonly keys: KeyStore;
  /** Team sign-in and usage reporting. See src/cloud.ts. */
  private readonly cloud: Cloud;
  /** The team's published skills, mirrored to disk. See src/team-skills.ts. */
  private readonly teamSkills: TeamSkills;
  /** Every Copilot turn's observation, and every `remember`, on their way to the team cloud. See src/room-observer.ts. */
  private readonly roomObserver: RoomObserver;
  /** The owner's weekly digest of the team's room use, and its proposals. See src/room-digest.ts. */
  private readonly roomDigest: RoomDigest;
  /** The Copilot room: the bridge's product and its skills' prefix (copilot-room.ts). */
  private readonly room: Room;
  /** This PC's heartbeat on the job board, so the cloud knows it is on. See src/job-board.ts. */
  private readonly presence: DesktopPresence;
  /** This PC takes portable jobs (ask, pr_review) first while present (PLAN-cloud F5). */
  private readonly desktopJobs: DesktopJobs;
  /** The cloud worker's model spend, copied into the team report. See src/cloud-usage-import.ts. */
  private readonly cloudUsage: CloudUsageImport;
  /** Finished cloud jobs -> "☁" sessions here (PLAN-cloud F5). */
  private readonly cloudResults: CloudResults;
  /** A "Set up cloud worker" run is in flight (src/cloud-setup.ts); a second one is refused. */
  private workerSetupRunning = false;
  /**
   * What each person chose to show. A SEPARATE file from people.json, so a
   * mistyped role can never cost anyone their access. See src/profiles.ts.
   */
  private readonly profiles: Profiles;
  /** Notifications to the owner's phone when a turn stops to ask (push.ts). */
  private readonly push: Push;
  /**
   * What the owner's shell profile prints on every command (shell-noise.ts),
   * measured once per PROCESS (shared by every Daemon in it) and refreshed
   * every ten minutes. Handed to every turn's bash tool, which strips it
   * before the model reads output.
   */
  private readonly shellNoise = PROCESS_SHELL_NOISE;
  /** Whether this daemon already told a session about that noise: once per daemon start. */
  private shellNoiseSaid = false;
  /** Published pages (pages.ts) and the address their links start with, once listening. */
  private readonly pages: PageStore;
  private pagesBase: string | null = null;
  /** Pages on the team web host, through the owner's cloud account (pages-online.ts). */
  private readonly onlinePages: OnlinePages;
  private readonly playbooks: Playbooks;
  /** Scheduled and one-shot future turns (schedule.ts). */
  private readonly schedules: Schedules;
  /** The tick that fires due schedules; started in start(), cleared in close(). */
  private scheduleTimer: NodeJS.Timeout | undefined;
  /**
   * Re-reads git for stopped merges (MergeQueue.reconcileStopped): a landing
   * made outside this queue -- a merge by hand in a local checkout -- moves no
   * job, so only a clock finds it. Nothing is fetched: a landing pushed from
   * another machine is seen once the local target has it. Started in start(),
   * cleared in close().
   */
  private staleMergeTimer: NodeJS.Timeout | undefined;
  /** Repositories with a stopped-merge sweep already waiting: one sweep per burst of landings. */
  private readonly staleMergeSweepDue = new Set<string>();
  /** Re-check failures already logged: a stopped tip git can never read again would log every 10 minutes. */
  private readonly staleMergeSaid = new Set<string>();
  /** The operator's provider overlay on top of the compiled defaults. */
  private readonly registry: Registry;
  private readonly opts: DaemonOptions;
  private readonly listeners = new Set<Listener>();
  /**
   * Who may use this daemon, read once at startup.
   *
   * Not reloaded per request: the list changes when a human runs a command, and
   * re-reading a file on every request would make the hot path depend on disk
   * for something that changes monthly. Adding or revoking someone takes effect
   * on the next restart, which is also when the operator is already looking.
   */
  private people: readonly Person[] = [];
  private readonly ownerGrants = new OwnerGrants();
  /**
   * Whether this daemon is serving HTTPS, and if not, why.
   *
   * Kept so the reason reaches /api/status. "The microphone does not work"
   * with no explanation is the shape of problem someone spends an evening on;
   * "no certificate for mypc.tail0example.ts.net, run enable-https.ps1" is
   * one they fix in a minute.
   */
  private tls: TlsStatus = { kind: 'no-domain', why: 'not started yet' };
  /** Sessions currently running a turn. One mutating turn per session. */
  private readonly busy = new Set<string>();
  /** child -> parent, for sub-sessions (subsessions.ts): set on creation, refilled from every rail read. */
  private readonly parentOf = new Map<string, string>();
  /** Sub-session turns waiting for one of their parent's 8 slots. */
  private readonly childQueue = new ChildQueue(
    (parent) => {
      let n = 0;
      for (const id of this.busy) if (this.parentOf.get(id) === parent) n++;
      return n;
    },
    MAX_RUNNING_CHILDREN,
    // At most 16 sub-sessions of one tree run at once, over all its levels.
    (parent) => {
      const root = rootOf(this.parentOf, parent);
      let n = 0;
      for (const id of this.busy) if (id !== root && rootOf(this.parentOf, id) === root) n++;
      return n < MAX_RUNNING_IN_TREE;
    },
  );
  /**
   * Subtasks runs (the Multi menu's Subtasks, owner 2026-11-19), by the task
   * that split: its subtasks, the ones not finished yet, and the branch their
   * commits are brought into. Kept in memory and written to the task's log
   * (split / split-end / split-done records); restoreSplits rebuilds it after a restart.
   */
  private readonly splits = new Map<string, { children: string[]; pending: Set<string>; titles: Map<string, string>; home: { dir: string; branch: string | null }; base: string; by?: string }>();
  /** subtask -> the task that split it. Such a session never merges on its own. */
  private readonly splitOf = new Map<string, string>();
  /**
   * Messages sent to a session while its turn runs, oldest first.
   *
   * Asked for 2026-10-11: adding a sentence meant pressing Stop first, which
   * threw away the step in flight. Now a message to a busy session is stored
   * and shown at once, handed to the running loop at its next step boundary
   * (`takeInbox`), and -- if the turn ends before any step took it -- run as
   * a turn of its own the moment the session is free. Never dropped: the
   * three places that read this (the loop, the turn's end, a refused start)
   * all either deliver it or leave it here.
   */
  /** This turn's rule blocks and what its last step sent, per session, for the outcome's turnContext. */
  private readonly turnRules = new Map<string, { blocks: readonly RuleBlock[]; warnings: readonly string[] }>();
  private readonly turnSent = new Map<string, SentStats>();
  /** The side question in flight per session (askAside): one at a time, cancelled by Stop. */
  private readonly asides = new Map<string, AbortController>();
  private readonly inbox = new Map<string, { at: string; text: string; by?: string; images?: readonly { id: string; mime: string; bytes: number; name?: string }[] }[]>();
  /**
   * A model picked for a session after its turn started (setPick; cleared as
   * a turn starts). The running turn reads it between steps (router.ts
   * `switchTo`) and moves to it. Before 2026-11-18 the pin was read once, at
   * the turn's start, so a pick made mid-turn changed nothing until the next.
   */
  private readonly pickMidTurn = new Map<string, ModelPick | null>();
  /**
   * What people said to a session WHILE its current turn ran and the worker
   * took in (takeInbox). Handed to that turn's review with the task
   * (taskWithLaterWords): the reviewer otherwise judges only the first message
   * and overrules a later "popravi" (2026-10-13). Reset at each turn's start.
   */
  private readonly heardMidTurn = new Map<string, string[]>();
  /**
   * A FIX (or failed verification) whose fix round a newer message overtook
   * (newerMessageTakesOver): handed to the turn that message starts, with its
   * task, so the findings are answered rather than dropped.
   */
  private readonly unaddressedFindings = new Map<string, string>();
  /**
   * Sessions whose `busy` slot is held by a send() turn -- the only kind of
   * run whose end flushes the inbox. A fan-out, a rewind or a desktop action
   * holds `busy` too, and a message to one of those is still refused rather
   * than queued behind work that would never hand it on.
   */
  private readonly turns = new Set<string>();
  /**
   * Sessions this daemon has asked a name for (auto-name.ts), so a session is
   * asked once per run, not once per turn. A failed ask is removed again, so
   * the next turn tries once more.
   */
  private readonly autoNaming = new Set<string>();
  /** Failed name asks per session this run; stops at AUTO_NAME_TRIES (auto-name.ts). */
  private readonly autoNameFailures = new Map<string, number>();
  /**
   * Bumped by the owner's and the worker's rename right BEFORE their append.
   * autoName compares it right before its own append, with no await between,
   * so a rename queued while the session was being re-read is never buried
   * under the provisional name (Store.append keeps call order).
   */
  private readonly renameSeq = new Map<string, number>();
  /**
   * Per-actor throttle on /api/speak -- see rate-limit.ts. A generous window:
   * this defends against a stuck client looping, not against ordinary use.
   * 20 renders per 5 minutes is far above what pressing "read aloud" by hand
   * or one Conversation-mode turn every few seconds could ever reach.
   */
  private readonly speakLimiter = new RateLimiter({ windowMs: 5 * 60_000, max: 20 });
  /** Live voice sessions (media-routes.ts /api/voice/live): one token per session opened. */
  private readonly liveLimiter = new RateLimiter({ windowMs: 10 * 60_000, max: 12 });
  /**
   * Loaded once and reused. 257 memories and 27 skills are ~8 MB on disk; reading
   * them per turn would add hundreds of milliseconds to every message for content
   * that changes between sessions, not between turns.
   */
  private knowledge: KnowledgeSet | null = null;
  private readonly contextService = new ContextService();
  /**
   * Connected once. Each stdio server is a spawned child process; reconnecting
   * per turn would mean a process launch on every message.
   */
  private mcp: McpRegistry | null = null;
  /** The built-in headless browser, one per session (browser.ts). */
  private readonly browsers: BrowserManager;
  /** The port this daemon listens on, once it does: no browser page may reach it. */
  private listenPort: number | undefined;
  /**
   * The first connect while it runs, shared by every caller. Measured
   * 2026-09-26: a turn and the status poll arriving together each ran
   * connectAll, so every server was spawned twice (two perplexity processes in
   * the same second), the loser's registry was overwritten and never closed,
   * and two cold `npx -y` starts contended for the npm cache.
   */
  private mcpConnecting: Promise<McpRegistry | null> | null = null;
  /**
   * The owner's own checks, read once at start().
   *
   * Deliberately not reloaded per call: a hooks file that can change while the
   * daemon runs is a guard a worker with write access could edit mid-turn, and
   * the failure would be silent -- the check would simply stop firing.
   */
  private hooks: readonly HookConfig[] = [];
  /**
   * Named agents a worker may hand a sub-task to, read once at start().
   *
   * Once for the same reason the knowledge set is: these are files that change
   * between sessions rather than between turns, and re-reading a directory of
   * markdown on every delegation would cost more than it could ever save.
   */
  private agents: readonly Agent[] = [];
  /** Agent files that could not be used, so startup can name them. */
  private agentsSkipped: readonly { readonly path: string; readonly why: string }[] = [];
  /**
   * Diffs waiting for a human. Held in memory rather than on disk on purpose:
   * a proposal is only valid against the file state it was produced from, and a
   * daemon restart invalidates that anyway. Losing them on restart is correct.
   */
  private readonly proposals = new Map<string, HeldProposal>();
  /**
   * Sessions the human asked to stop. Checked between tool calls rather than
   * killing anything mid-write: a cancel that interrupts a file write leaves a
   * half-written file, which is worse than one more tool call.
   */
  private readonly cancelled = new Set<string>();
  /**
   * An ask-all run held on its workers' questions: the session's next message
   * is their answer (answerAskAll). Stop drops it.
   * shortcut: in memory, so a restart forgets it and the next message is an
   * ordinary turn; persist it if that turns out to matter.
   */
  private readonly askAllWaiting = new Map<
    string,
    { readonly opts: FanoutOptions; readonly fanoutAt: string; readonly question: string; readonly run: FanoutRun; readonly snap: SessionSnapshot; readonly replyLang: ReplyLang | undefined }
  >();
  /** Branches each session's write delegates made -- the only ones `adopt` accepts. */
  private readonly delegateBranches = new DelegateBranches();
  /** Per-box-run MCP doors (box-door.ts), served at /box-door/<id>. */
  private readonly boxDoors = new BoxDoors();
  /**
   * The desktop switch, per session: present = on, and the value is when it
   * ends -- always Infinity since the switch lost its timer (2026-10-11).
   * Kept a Map under its old name because status-snapshot.test.ts runs the
   * pinned pre-change /api/status handler against this daemon, and that
   * handler reads `this.desktopUntil`.
   *
   * The session log is the truth (`desktopSwitch` in state.ts: on by default,
   * off only after the owner says so). This map mirrors it so the policy can
   * ask at EVERY call, and a press of the button stops the next click rather
   * than the next turn.
   */
  private readonly desktopUntil = new Map<string, number>();
  /**
   * Sessions whose worker has moved the mouse or keyboard during the turn it
   * is running now. Cleared when a turn starts; only counts while the session
   * is busy (`handsLive`). This -- not the switch -- is what makes an Allow
   * click untrustworthy: with the switch on by default, refusing approvals
   * whenever it is on would refuse every approval on the machine.
   */
  private readonly desktopTouched = new Set<string>();
  /** Per session: until when shell-driven input counts as live (SCRIPTED_HANDS_MS). */
  private readonly scriptedHandsUntil = new Map<string, number>();

  /**
   * Git facts asked by several callers at once, answered once. See
   * short-memo.ts: every fact is a git process, and a quick walk down the
   * session list queued enough of them to make the branch bar take 53 s.
   *
   * Shared only while in flight (a time limit of 0), never remembered after:
   * the bar must show a commit made in a terminal a moment ago, and a test
   * pins exactly that.
   */
  private readonly pageListMemo = new ShortMemo<Awaited<ReturnType<PageStore['list']>>>(4000);
  private readonly branchMemo = new ShortMemo<Awaited<ReturnType<Daemon['branchFacts']>>>(0);
  private readonly branchWatcher = new BranchWatcher();
  private branchWatchTimer: ReturnType<typeof setInterval> | undefined;
  private loginProbeTimer: ReturnType<typeof setInterval> | undefined;
  private stopLoginWatch: (() => void) | undefined;
  /** When the last login probe started (ms): a failed step asks for one, at most once a minute. */
  private loginProbedAt = 0;
  /** The hub's long-lived Claude sign-in as last read (hub-client.ts); null: an ordinary login there, or no hub; undefined: not read yet. */
  private hubSignIn: HubLongLived | null | undefined;
  /** The last expiry mark (30 or 7 days ahead) told to the phone, so each is said once. */
  private expiryWarned: string | undefined;
  /** The owner's ticks: which of this computer's MCP servers the team may use (hub-mcp.ts). */
  private readonly teamMcp: TeamMcpSettings;
  /** Offers the ticked servers to the team's hub and answers members' calls; idle while nothing is ticked. */
  private teamMcpOffer: TeamMcpOffer | null = null;
  /** On a member's computer: what the team owner shares. */
  private readonly teamMcpTools = new TeamMcpClient({ target: () => currentHubTarget(lookupKey) });
  /** Sessions whose state is being measured right now, so two triggers do not write two cards. */
  private readonly branchReporting = new Set<string>();
  /** Integration and production branch per folder: they change almost never, the branch every tick. */
  private readonly branchTargets = new Map<string, { target: string; production: string | null }>();
  private runtimeReady: Promise<void> | null = null;

  /** Requests not answered yet, for the log and /api/status (open-requests.ts). */
  private readonly openRequests = new OpenRequests();

  /**
   * The Repair button's last scan, per session folder. A scan walks every
   * worktree of the repository (64 in senka's, ~180 ms each), so it is never
   * part of the 15 s poll: the panel asks on session load, after a merge and
   * after a click, and a scan younger than 30 s is answered from here.
   */
  private readonly rotScans = new Map<string, { at: number; scan: RotScan }>();

  /**
   * Playbook changes, one at a time.
   *
   * Each is read-modify-write of one file across several awaits: two at once
   * (the browser and the editor panel, or a create and a rename) both read
   * the same list and the later save drops the earlier change -- while both
   * answer 200. Chained like `Store.append`, in call order.
   */
  private playbookTail: Promise<void> = Promise.resolve();
  private async playbookTurn(): Promise<() => void> {
    const before = this.playbookTail;
    let release!: () => void;
    this.playbookTail = new Promise<void>((r) => { release = r; });
    await before;
    return release;
  }
  /**
   * Sessions whose switch memory is already authoritative -- hydrated from the
   * log once, or set by the route. Never hydrated again: a turn that loaded
   * its snapshot before the owner pressed OFF must not write the old ON back.
   */
  private readonly desktopKnown = new Set<string>();
  /**
   * Where each session works NOW: its origin, or a worktree it verifiably
   * moved into. Read at every tool call through PolicyContext.workRoot, so a
   * move takes effect on the next call rather than the next turn. Only ever
   * set from the session origin or from `git worktree list` -- nothing a
   * worker writes into a file can put a folder here.
   */
  private readonly workRoots = new Map<string, string>();
  /** The repository each session's folder belongs to, for the rail's filter (src/session-repo.ts). */
  private readonly sessionRepos = new SessionRepos(process.cwd());
  /**
   * This session's web-search cap for the CURRENT turn, reset before each one:
   * "per turn" (research.ts SessionBudget) is a property of one call to the
   * loop, and the daemon is what knows where a turn starts and ends.
   */
  private readonly searchBudgets = new Map<string, SessionBudget>();
  /** A move being confirmed with git, per session; the loop waits on it before its next call. */
  private readonly movesInFlight = new Map<string, Promise<void>>();
  /**
   * `git worktree add` calls waiting for their result, keyed by session AND
   * call id: call ids come from the provider, and some reuse `call_0` in every
   * session -- keyed by id alone, one session's result could settle another's
   * move.
   */
  private readonly pendingMoves = new Map<string, PendingMove>();
  /** Worktrees each session has already seen; a move must be into a NEW one. */
  private readonly knownWorktrees = new Map<string, ReadonlySet<string>>();
  /** This turn's answer to "must the session leave the shared checkout?", asked once per turn. */
  private readonly isolating = new Map<string, Promise<string | null>>();
  /**
   * The OTHER repositories each session's task works in -- the worktrees a
   * transfer made (repo-request.ts). Read from the session's log at every turn
   * start; told to the worker and used by submit_merge `repo`, never a fence.
   */
  private readonly repoRoots = new Map<string, readonly { readonly repo: string; readonly dir: string; readonly branch: string }[]>();
  /**
   * Sessions whose turn the PREVIOUS daemon left unfinished, closed at startup.
   *
   * Reported in /api/status rather than only broadcast: the broadcast reaches
   * nobody, because it happens before any client can have connected.
   */
  private interrupted: readonly string[] = [];
  /**
   * Fan-out worktrees left behind by runs that never finished. Reported in
   * /api/status; never touched, because each one is the only copy of a worker's
   * answer.
   */
  private abandoned: readonly AbandonedWorktree[] = [];
  /**
   * Things that went wrong during startup and were survivable. Surfaced instead
   * of logged: a daemon that is quietly half-working is the failure mode this
   * whole project exists against.
   */
  private readonly startupProblems: string[] = [];
  /** Where this start spent its time (startup-clock.ts, TODO -194); in /api/status as `startup`. */
  private readonly startupClock = new StartupClock((line) => console.log(line));
  /**
   * What has been spent, since this daemon started.
   *
   * In memory on purpose: a restart resets it, and a figure that survives
   * restarts would need to reconcile with the vendors' own billing, which this
   * cannot do. It answers "what did this session cost me", not "what is my bill".
   */
  // Every priced turn also goes to the team report. Lazy on purpose: the
  // arrow reads `this.cloud` when a turn is priced, long after the constructor.
  private readonly ledger = new Ledger((_session, p) => {
    // The balance counts every priced call -- turns, delegations, judges,
    // fanout -- because all of it is spent from the same subscriptions. First,
    // so a throw in the team report cannot skip it. Not awaited: the store
    // logs and surfaces its own write failures and never rejects.
    // A bad count is taken as 0 on its own, so one missing figure does not
    // drop the other.
    const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
    void this.balance.record(p.provider, n(p.inputTokens) + n(p.outputTokens));
    this.cloud.record(p);
  });
  /** Owner-set shares per provider and seven days of token usage (balance.ts). */
  private readonly balance: BalanceStore;

  /** What the auto pick needs from the balance; shares {} means "not balancing". */
  private balanceArg(): { shares: Readonly<Record<string, number>>; used: Readonly<Record<string, number>> } {
    return { shares: this.balance.getShares(), used: this.balance.used() };
  }

  constructor(opts: DaemonOptions) {
    this.opts = opts;
    // A rail-visible change makes the next status read wait for it; a running
    // turn's other records only refresh the snapshot in the background.
    this.store = new Store(opts.stateRoot, (kind, id) => {
      // A deletion is filtered out of the rail at once, live, whatever the
      // snapshot is doing: rebuilding the rows can take seconds when git is slow.
      if (kind === 'delete') this.removedSessions.add(id);
      this.statusSnapshot?.dirty(RAIL_RECORDS.has(kind));
    });
    this.checkpoints = new Checkpoints(join(opts.stateRoot, 'checkpoints'));
    this.personal = new PersonalStore(opts.stateRoot);
    this.keys = new KeyStore(opts.stateRoot);
    this.balance = new BalanceStore(join(opts.stateRoot, 'balance.json'));
    planUsage.load(join(opts.stateRoot, 'plan-usage.json'));
    this.cloud = new Cloud({
      stateRoot: opts.stateRoot,
      secrets: new KeyStore(opts.stateRoot, 'keys-cloud.enc.json'),
      onSecrets: (values) => useKnownSecrets(values),
      ...(opts.signInApps !== undefined ? { apps: opts.signInApps } : {}),
      onNewMembers: (emails) => void this.track(() => this.notifyNewMembers(emails)),
      onNewShares: (from) => void this.track(() => this.notifyNewShares(from)),
      // The hub address arrives after the first provider list was built: rebuild it.
      onHubChange: () => void this.refreshQuietly(),
      // An account on no team works locally: this Senka then asks the team's server nothing (Cloud.isMember).
      localWithoutTeam: true,
    });
    // A member's turns reach the team's hub at the address the owner set (F3), with this person's own Cloud sign-in.
    useCloudHub(() => this.cloud.hubTarget());
    this.teamMcp = new TeamMcpSettings(join(opts.stateRoot, 'team-mcp.json'));
    // The same folder the skill index reads its 'team' source from, so the
    // sync and the index can never disagree about where team skills live.
    // The Copilot room exists where a bridge is configured: its product names
    // the room and prefixes its skills (copilot-room.ts).
    this.room = roomOf(opts.copilotBridge?.names.product);
    this.teamSkills = new TeamSkills({
      root: opts.skills?.teamSkillsDir ?? join(opts.stateRoot, 'team-skills'),
      // The team's room skills, apart from the coding ones (copilot-room.ts).
      ...(opts.copilotBridge !== undefined ? { room: { root: join(opts.stateRoot, ROOM_HUB_FOLDER), room: this.room } } : {}),
      cloud: this.cloud,
    });
    this.roomObserver = new RoomObserver({ dir: opts.stateRoot, cloud: this.cloud, enabled: process.env['SENKA_ROOM_OBSERVE'] !== '0' });
    const cloud = this.cloud;
    const prefix = this.room.prefix;
    this.roomDigest = new RoomDigest({
      stateRoot: opts.stateRoot,
      product: this.room.product,
      cloud: {
        teamOrNull: () => cloud.teamOrNull(),
        teams: () => cloud.teams(),
        observationsReceived: (since, limit) => cloud.observationsReceived(since, limit),
        proposals: (status) => cloud.proposals(status),
        roomSkillHeads: () => cloud.roomSkillHeads(prefix),
      },
      skills: () => this.roomSkillDocs(),
      ...(opts.copilotBridge !== undefined && opts.copilotBridge.names.mcpServer !== ''
        ? {
            hands: async (since: string) => {
              const c = await handsSince(join(opts.stateRoot, 'sessions'), since, `mcp__${opts.copilotBridge?.names.mcpServer ?? ''}__`);
              return handsBlock(this.room.product, c);
            },
          }
        : {}),
      open: (week, brief) => this.openRoomDigest(week, brief),
    });
    // Advertises exactly the kinds desktopJobs runs, and only while it has a
    // model to run them with: claiming a kind it would not take holds those
    // jobs back from the cloud for 60 s each, for nothing.
    this.presence = new DesktopPresence({ cloud: this.cloud, claims: () => (pickModels(this.buildProviders()).length > 0 ? DESKTOP_KINDS : []) });
    this.desktopJobs = new DesktopJobs({
      board: new JobBoard(this.cloud),
      presence: () => this.presence.status(),
      providers: () => this.buildProviders(),
      gateway: (route, body) => this.cloud.invoke<Record<string, unknown>>(`github-gateway/${route}`, body),
      log: (l) => console.log(l),
    });
    this.cloudUsage = new CloudUsageImport({ cloud: this.cloud, board: new JobBoard(this.cloud) });
    this.profiles = new Profiles(opts.stateRoot);
    this.push = new Push({ dir: join(opts.stateRoot, 'push') });
    this.cloudResults = new CloudResults({
      board: new JobBoard(this.cloud),
      // A sandbox like a share import: an empty folder, writes proposed for review.
      sessions: {
        create: async (title, workDir) => {
          await mkdir(workDir, { recursive: true });
          return this.store.create(title, workDir, [], true);
        },
        append: (id, rec) => this.store.append(id, rec),
        remove: (id) => this.store.remove(id),
      },
      workDir: join(opts.stateRoot, 'cloud-results'),
      stateFile: join(opts.stateRoot, 'cloud-results.json'),
      push: async (title, body, tag) => {
        const r = await this.push.send({ title, body, url: '/', tag });
        if (r.failed.length > 0) console.error(`push: ${r.failed.length} device(s) not reached: ${r.failed.join('; ')}`);
      },
      log: (l) => console.log(l),
    });
    this.pages = new PageStore(join(opts.stateRoot, 'pages'));
    this.onlinePages = new OnlinePages(this.cloud);
    this.playbooks = new Playbooks(opts.stateRoot);
    this.schedules = new Schedules(opts.stateRoot);
    this.registry = new Registry(opts.stateRoot);
    this.browsers = new BrowserManager({
      root: join(opts.stateRoot, 'browser'),
      blockedPorts: () => (this.listenPort === undefined ? [] : [this.listenPort]),
    });
    this.router = new Router(this.buildProviders(), Date.now);
    this.merges = new MergeQueue(new MergeJobStore(join(opts.stateRoot, 'merges')), this.mergeDeps(), (job) => {
      this.statusSnapshot?.dirty();
      this.broadcast(job.sessionId, { type: 'merge-job', job });
      // Only a change that just happened: a restart re-reads every stored job,
      // and old ones must not ring or open anything again.
      const fresh = Date.now() - Date.parse(job.updatedAt) < 120_000;
      reactToMergeJob(this.merges.list(), job, { fresh, permanentFixes: this.opts.permanentFixes === true, seen: this.mergeNotified }, {
        ringLanded: (j) => void this.track(() => this.notifyNews(j.sessionId, 'landed', j.target)),
        // The same stop in a second session is a cause in Senka's own code.
        openFix: (j, twin) => {
          const report = `The merge queue stopped two sessions the same way (jobs ${twin.id.slice(0, 8)} and ${j.id.slice(0, 8)}): ${stopShape(j)}`;
          void this.track(() =>
            this.openPermanentFix(j.sessionId, { ok: true, prefer: HOUSE_FIXER, failed: null, attempt: 1, kind: 'other', klass: null, text: report, report, model: null, branch: j.branch }, 'owner')
              .then((r) => { if (r.ok) console.log(`merge: repeated stop -> permanent fix ${r.title}${r.reused ? ' (already open)' : ''}`); }),
          );
        },
      });
      if (fresh) void this.track(() => this.mergeOutcomeToSession(job), job.sessionId);
      if (job.state === 'merged' && fresh) void this.track(() => this.retryAfterTargetMoved(job));
      // A landing moves its target, and a stopped merge whose work that
      // landing carried is not "needs you" any more (2026-10-14: two ship rows
      // sat on a conflict for work live in main since 18:27).
      if ((job.state === 'merged' || job.state === 'already-merged') && fresh) this.sweepStoppedMerges(job.repo);
      if ((job.state === 'merged' || job.state === 'already-merged') && fresh && job.branch.startsWith('backmerge/') && !this.mergeNotified.has(`bm-${job.id}`)) {
        this.mergeNotified.add(`bm-${job.id}`);
        void this.track(() => this.measureBackmerge(job));
      }
    });
    this.bg = new BackgroundProcs({
      dir: join(opts.stateRoot, 'bg'),
      onWatch: (e) => this.track(() => this.onBgWatch(e), e.sessionId),
      onStop: (proc, reason) => this.recordInterruption(proc.sessionId,
        `Background job “${proc.name}” was stopped${reason === 'restart' ? ' for restart' : ''} after ${span(Date.now() - Date.parse(proc.startedAt))}.`),
      resume: { isIdle: (sid) => !this.busy.has(sid), send: (sid, text, by) => this.send(sid, text, undefined, by) },
    });
  }

  /** Background processes the workers started (background.ts). Killed on session delete and shutdown. */
  private readonly bg: BackgroundProcs;

  /** Set at startup when Senka restarts itself (run-daemon.ps1); see queue-guard.ts. */
  private queueGuard: QueueCodeGuard | null = null;

  /** queue-guard.ts (1): after a backmerge, production's tip must be an ancestor of integration -- else said loudly. */
  private async measureBackmerge(job: MergeJob): Promise<void> {
    const file = join(this.opts.stateRoot, 'queue-guard.log');
    const dir = existsSync(job.root) ? job.root : this.ownDir;
    const alarm = await measureBackmerge(git, dir, job.tip, job.target).catch((e: unknown) => `the backmerge could not be measured: ${String(e)}`);
    if (alarm === null) return guardLog(file)(`backmerge ${job.id.slice(0, 8)} (${job.branch}): ${job.target} holds ${job.tip.slice(0, 8)} -- ok`);
    guardLog(file, true)(`backmerge ${job.id.slice(0, 8)} (${job.branch}) ended "${job.words}", but ${alarm}`);
    await this.sendMergePush(`m-bm-${job.id.slice(0, 8)}`, 'Backmerge did not close the split', `${job.branch} → ${job.target}: ${alarm}`);
  }

  /** Merge endings already written to their session: `${jobId}:${state}`. */
  private readonly mergeOutcomeSaid = new Set<string>();
  /**
   * Promotions that may say "Ship it succeeded" (pushShipped), with how the
   * push ended: GitHub took it, or the repository has no origin to push to
   * (a local-only project, where the landed main IS production). A failed or
   * unknown push is never here.
   */
  private readonly shippedJobs = new Map<string, string>();
  /** Automatic retries after the target moved, per `${repo}|${branch}|${tip}`. */
  private readonly targetMovedRetries = new Map<string, number>();

  /**
   * One sweep of stopped merges -- every repository, or `repo` -- in the
   * background (MergeQueue.reconcileStopped). Landings come in bursts (a ship
   * promotes several branches), so a sweep already waiting for the repository
   * takes the later ones too. What git could not answer is logged, never
   * swallowed: the row then stays as it was, which is the safe side.
   */
  private sweepStoppedMerges(repo?: string): void {
    if (this.opts.sweepStoppedMerges === false) return;
    const key = repo ?? '\u0000every';
    if (this.staleMergeSweepDue.has(key)) return;
    this.staleMergeSweepDue.add(key);
    const t = setTimeout(() => {
      this.staleMergeSweepDue.delete(key);
      void this.track(async () => {
        try {
          const r = await this.merges.reconcileStopped(repo);
          if (r.cleared.length > 0) console.log(`merge: ${r.cleared.length} stopped merge(s) found landed since, no longer "needs you": ${r.cleared.join(', ')}`);
          for (const u of r.unread) {
            if (this.staleMergeSaid.has(u)) continue;
            this.staleMergeSaid.add(u);
            console.error(`merge: a stopped merge could not be re-checked (said once; it stays "needs you") -- ${u}`);
          }
        } catch (e) {
          console.error(`merge: the stopped-merge sweep failed: ${String(e)}`);
        }
      });
    }, 3_000);
    t.unref();
  }

  /**
   * A session's merge that stopped becomes the session's own last outcome, so
   * the rail shows it as needing attention -- not "done".
   *
   * Measured 2026-10-10: "Klikabilni planovi" read `done` in the session list
   * while its merge into development had failed twice; nothing on the session
   * said so, and the work sat on its branch until the owner asked why. A later
   * landing of the same session's merge clears it (`merge-landed`), but only
   * over a stop this channel wrote -- a newer turn's own ending is never
   * overwritten.
   */
  private async mergeOutcomeToSession(job: MergeJob): Promise<void> {
    if (job.sessionId === 'external' || job.dismissed !== undefined) return;
    const stopped = job.state === 'failed' || job.state === 'needs-owner';
    const landed = job.state === 'merged' || job.state === 'already-merged';
    if (!stopped && !landed) return;
    // A task's merge landed: its subtasks are measured against it now, ticked as completed or not.
    if (landed) void this.track(() => this.measureSubtasksOf(job.sessionId));
    const key = `${job.id}:${job.state}`;
    if (this.mergeOutcomeSaid.has(key)) return;
    // A turn running now ends with its own outcome; written under it, this
    // row would be read as that turn's ending. Deferred, not dropped: written
    // when that turn ends (flushMergeOutcome), AFTER the turn's own outcome,
    // so a merge that stopped mid-turn still does not leave the rail at "done".
    if (this.busy.has(job.sessionId)) {
      this.pendingMergeOutcome.set(job.sessionId, job);
      return;
    }
    this.mergeOutcomeSaid.add(key);
    let snap: SessionSnapshot | null;
    try {
      snap = await this.store.load(job.sessionId);
    } catch (e) {
      this.mergeOutcomeSaid.delete(key);
      console.error(`merge ${job.id}: session ${job.sessionId} not read, its merge ending not written -- ${String(e)}`);
      return;
    }
    if (snap === null) return;
    let status: string;
    let report: string;
    if (stopped) {
      status = 'merge-failed';
      const next = job.state === 'failed'
        ? `Senka retries it on its own (at most twice) when another merge lands in ${job.target}; "Try again" in the Merge queue panel starts it now.`
        : 'This waits for your decision -- see the Merge queue panel.';
      report = `Merging ${job.branch} into ${job.target} failed: ${job.reason ?? job.words}. ${next}`;
    } else if (job.state === 'merged' && this.shippedJobs.has(job.id)) {
      // The owner's final word on a ship (2026-10-22): short, and only when
      // the merge is proven in git and GitHub took the push.
      status = 'merge-landed';
      report = `Ship it succeeded -- production is updated (${job.title}); ${this.shippedJobs.get(job.id)}. ${shipScope(job.root)}`;
    } else {
      const last = [...snap.records].reverse().find((r) => r.t === 'outcome');
      const repaired = job.state === 'merged' && (job.repairs?.length ?? 0) > 0;
      if (!repaired && (last === undefined || last.t !== 'outcome' || last.status !== 'merge-failed')) return;
      status = 'merge-landed';
      report = `${job.branch} is merged into ${job.target}.${repairsSaid(job)}`;
    }
    if (job.state === 'merged' && this.shippedJobs.has(job.id)) report += repairsSaid(job);
    const at = new Date().toISOString();
    try {
      await this.store.append(job.sessionId, { t: 'outcome', at, provider: 'merge', status, report });
    } catch (e) {
      this.mergeOutcomeSaid.delete(key);
      console.error(`merge ${job.id}: ending not written to session ${job.sessionId} -- ${String(e)}`);
      return;
    }
    this.broadcast(job.sessionId, { type: 'outcome', provider: 'merge', status, report, pending: null });
    const note = landed ? landedJournalEntry(job) : null;
    const vault = this.journalPaths().vault;
    if (note !== null && vault !== null) {
      void this.track(() =>
        writeJournal(note, { vaultDir: vault, repoDir: job.root, branch: job.branch, sha: null, sessionId: job.sessionId, turnId: randomUUID(), measured: null })
          .then(() => undefined, (e: unknown) => console.error(`merge ${job.id}: repairs not written to the day log -- ${String(e)}`)),
        job.sessionId,
      );
    }
    if (job.state === 'merged' && this.shippedJobs.has(job.id)) await this.tellShipOwners(job, report);
  }

  /** "Ship it succeeded" also in every session whose branch the job shipped, not only the one that pressed. */
  private async tellShipOwners(job: MergeJob, report: string): Promise<void> {
    for (const id of shipOwners(job, this.merges.list())) {
      if (await this.tellSession(id, 'merge-landed', report)) void this.track(() => this.notifyNews(id, 'shipped', job.target));
    }
  }

  /**
   * A ship-it job in the repository's own queue (jobq.ps1) is not a Senka queue
   * job, so nothing told the session when it ended. Polled until it ends, then the
   * outcome goes to the session that pressed the button and one 'shipped' push goes
   * out (TODO -409). A restart mid-job, or a job that ends while no daemon runs,
   * is picked up on start (rearmShipWatches); ship-told.json keeps each session told once.
   */
  private watchShipJob(sessionId: string | null, queue: JobqConfig, jobId: string, branches: readonly string[], firstMs = 30_000): void {
    // One watch per job: the start-up re-arm and a press must not both say it.
    const key = `${resolve(queue.repoDir).toLowerCase()}|${jobId}`;
    if (this.shipWatched.has(key)) return;
    this.shipWatched.add(key);
    // Kept on disk: a restart before the ship ends re-arms this watch with sessionId null.
    if (sessionId !== null) {
      void this.shipToldLedger().then((l) => l?.press(key, sessionId)).catch((e: unknown) => console.error(`ship it job ${jobId}: who pressed not written -- ${String(e)}`));
    }
    const started = Date.now();
    const tick = async (): Promise<void> => {
      const end = await jobEnding(queue, jobId);
      if (end === null) {
        if (Date.now() - started < 6 * 3600_000) setTimeout(() => void tick(), 30_000).unref();
        return;
      }
      // The queue's own "done" is not proof: every ticked branch is read back
      // from production by the one rule (productionOf), sites included.
      let live: string | null = null;
      const checked: string[] = [];
      if (end.ok) {
        const integration = (await integrationBranch(queue.repoDir).catch(() => null)) ?? 'development';
        for (const b of branches) {
          // A ticked branch the ship deleted is read through the production branch it landed in.
          const prod = await productionBranch(queue.repoDir, integration).catch(() => 'main');
          const prodRef = typeof prod === 'string' && prod !== 'none' ? prod : integration;
          let tip = await git(['rev-parse', '--verify', '--quiet', `refs/heads/${b}`], queue.repoDir);
          if (tip.code !== 0) tip = await git(['rev-parse', '--verify', `refs/heads/${prodRef}`], queue.repoDir);
          if (tip.code !== 0) { live = `${b} could not be read back (${tip.text.trim() || 'no such branch'})`; break; }
          const t = await this.productionOf(queue.repoDir, queue.repoDir, integration, tip.text.trim(), 6);
          if (t.kind !== 'in' && t.kind !== 'none') { live = `${b}: ${t.kind === 'unknown' ? t.why : t.missing ?? `${t.branch} does not hold it`}`; break; }
          if (t.kind === 'in') checked.push(...(t.checked ?? []));
        }
        this.productionTruth.shipped();
      }
      const ok = end.ok && live === null;
      const report = ok
        ? `Ship it succeeded -- production is updated (${branches.join(', ')})${end.summary !== '' ? `: ${end.summary}` : ''}.${checked.length > 0 ? ` Rows checked on production: ${checked.join('; ')}.` : ''} ${shipScope(queue.repoDir)}`
        : end.ok
          ? `Ship it finished, but production is NOT confirmed: ${live}.`
          : `Ship it did not finish (${end.state}): ${end.summary !== '' ? end.summary : 'see the queue panel'}.`;
      const status = ok ? 'merge-landed' : end.ok ? 'production-unconfirmed' : 'merge-failed';
      // The session that pressed AND every session whose branch was ticked:
      // a branch shipped from another session's sheet shipped all the same.
      const told = new Set<string>(sessionId === null ? [] : [sessionId]);
      for (const id of await this.sessionsOnBranches(queue.repoDir, branches)) told.add(id);
      const ledger = await this.shipToldLedger();
      for (const id of told) {
        // Said once per session and job, across restarts (ship-told.ts).
        if (ledger?.has(key, id) === true) continue;
        try {
          await this.store.append(id, { t: 'outcome', at: new Date().toISOString(), provider: 'merge', status, report });
          this.broadcast(id, { type: 'outcome', provider: 'merge', status, report, pending: null });
          await ledger?.mark(key, [id]).catch((e: unknown) => console.error(`ship it job ${jobId}: told-mark for ${id} not written -- ${String(e)}`));
        } catch (e) {
          console.error(`ship it job ${jobId}: ending not written to session ${id} -- ${String(e)}`);
        }
        if (ok) void this.track(() => this.notifyNews(id, 'shipped', 'main'));
        if (!this.turns.has(id)) void this.track(() => this.reportBranchState(id));
      }
      await ledger?.mark(key, ['*']).catch((e: unknown) => console.error(`ship it job ${jobId}: settled-mark not written -- ${String(e)}`));
    };
    setTimeout(() => void tick(), firstMs).unref();
  }

  /** Ship-it jobs being watched, `${repo}|${jobId}` (watchShipJob). */
  private readonly shipWatched = new Set<string>();

  private shipTold: Promise<ShipToldLedger | null> | null = null;
  /** The on-disk record of who was told how each ship-it job ended; null when unreadable (then ended jobs are not retold). */
  private shipToldLedger(): Promise<ShipToldLedger | null> {
    this.shipTold ??= ShipToldLedger.open(join(this.opts.stateRoot, 'ship-told.json')).catch((e: unknown) => {
      console.error(`ship it: ship-told.json not read, jobs that ended while Senka was off are not told -- ${String(e)}`);
      return null;
    });
    return this.shipTold;
  }

  /** Active sessions in `repoDir`'s repository whose folder is on one of `branches`. */
  private async sessionsOnBranches(repoDir: string, branches: readonly string[]): Promise<string[]> {
    const out: string[] = [];
    try {
      // The same REPOSITORY, not the same folder: every session works in its own
      // worktree, so a folder match told only a session in the main checkout --
      // measured 2026-10-31, job 0280 shipped wip/session-bca76346 and its session heard nothing.
      const root = await repoRoot(repoDir);
      if (root === null) return out;
      for (const s of await this.store.list()) {
        if (s.done === true) continue;
        const dir = s.workingIn ?? s.workDir;
        if (dir === '' || !existsSync(dir)) continue;
        const other = await repoRoot(dir).catch((e: unknown) => {
          console.error(`ship it: repository of ${dir} not read -- ${String(e)}`);
          return null;
        });
        if (other === null || !sameRepo(root, other)) continue;
        const b = await currentBranch(dir).catch(() => null);
        if (b !== null && branches.includes(b)) out.push(s.id);
      }
    } catch (e) {
      console.error(`ship it: sessions on ${branches.join(', ')} not found -- ${String(e)}`);
    }
    return out;
  }

  /**
   * A ship-it job still open when this daemon starts was watched by the one
   * before it and would end unsaid (0263, 2026-10-28: pressed 22:31, daemon
   * restarted 22:46, finished 23:10 -- no session heard). Watched again here,
   * telling the sessions on its branches. A job that ENDED while no daemon ran
   * and that ship-told.json does not mark settled is told now, once; on the
   * very first start (no file yet) every ended job is settled silently.
   */
  private async rearmShipWatches(): Promise<void> {
    const seen = new Set<string>();
    const sessions = await this.store.list().catch((e: unknown) => {
      console.error(`ship it: sessions not listed, open ship-it jobs not re-watched -- ${String(e)}`);
      return [];
    });
    for (const s of sessions) {
      if (s.done === true) continue;
      const q = await this.queueFor(s).catch((e: unknown) => {
        console.error(`ship it: queue of session ${s.id} not found -- ${String(e)}`);
        return null;
      });
      if (q === null) continue;
      const k = resolve(q.repoDir).toLowerCase();
      if (seen.has(k)) continue;
      seen.add(k);
      // Read only once a queue exists: a start with none does no file work (an idle restart is not held up).
      const ledger = await this.shipToldLedger();
      try {
        for (const j of await shipItJobs(q)) {
          const jobKey = `${k}|${j.jobId}`;
          // The session that pressed, recorded by the daemon before this one (0280, 2026-10-31: restarted mid-ship, nobody heard).
          const presser = ledger?.presser(jobKey) ?? null;
          if (j.state === 'queued' || j.state === 'claimed') {
            this.watchShipJob(presser, q, j.jobId, j.branches);
            continue;
          }
          // Ended (jobEnding's states) while no daemon watched it.
          if (!['done', 'failed', 'blocked'].includes(j.state) || ledger === null) continue;
          if (ledger.fresh) await ledger.mark(jobKey, ['*']);
          else if (!ledger.settled(jobKey)) this.watchShipJob(presser, q, j.jobId, j.branches, 0);
        }
      } catch (e) {
        console.error(`ship it: open jobs in ${q.repoDir} not re-watched -- ${String(e)}`);
      }
    }
    const ledger = seen.size > 0 ? await this.shipToldLedger() : null;
    if (ledger?.fresh === true) await ledger.save().catch((e: unknown) => console.error(`ship it: ship-told.json not written -- ${String(e)}`));
  }

  /** git's answer per stopped merge job, for the rail and the merge/ship routes (session-merge.ts). */
  private readonly mergeTruth = new MergeTruthCache(undefined, 60_000, Date.now, () => this.statusSnapshot?.dirty());
  /** Whether a session's landed merge has also reached production -- "✓ in main" in the rail (session-merge.ts). */
  // One rule for every repository: in production once its production branch AND each site it shows on hold the work (repo-profile.ts).
  private readonly productionTruth = new ProductionTruthCache(
    async (job, tip) => {
      const p = await this.profileOf(job.root);
      return 'error' in p ? { kind: 'unknown', why: p.error } : measureProduction(
        job, tip, p.sites, this.siteRead, p.backends, this.backendRead,
        (base, head) => shipSitePlan(job.root, base, head, job.target),
      );
    },
    60_000,
    Date.now,
    () => this.statusSnapshot?.dirty(),
    (job, tip) => void this.track(() => this.tellLive(job, tip)),
    (job, tip, why) => void this.track(() => this.tellUnmeasured(job, tip, why)),
  );

  /**
   * A landing production could not be measured for ten minutes: the session and
   * the owner's phone hear why, once per tip -- never only the daemon log
   * (owner, 2026-11-13: "nije izmereno" sat 12 hours in the log, unsaid).
   */
  private async tellUnmeasured(job: MergeJob, tip: string, why: string): Promise<void> {
    if (job.sessionId === 'external' || job.sessionId === '') return;
    // shortcut: landings older than a week are left to the log, so a restart does not wake every old session; widen if old work matters.
    if (Date.now() - Date.parse(job.updatedAt) > 7 * 24 * 3600_000) return;
    const snap = await this.store.load(job.sessionId).catch(() => null);
    if (snap === null) return;
    const mark = `(${job.branch} at ${tip.slice(0, 8)})`;
    if (snap.records.some((r) => r.t === 'outcome' && typeof r.report === 'string' && r.report.startsWith('Production not measured') && r.report.includes(mark))) return;
    await this.tellSession(job.sessionId, 'production-unmeasured', `Production not measured for 10 minutes ${mark} -- ${why}. The rail cannot say "in production" or offer Ship it for this work until this is fixed.`);
    const lang = await this.replyLangOf('owner');
    await this.sendMergePush(`p-${job.id.slice(0, 8)}`, PUSH_WORDS[panelLang(lang)].unmeasured, `${job.title || job.branch}`, job.sessionId);
  }

  /**
   * The rail turned "in production" for this landing: the session hears "Ship it
   * succeeded" from that same measurement, once. Work can reach production through
   * another session's ship it, or before a restart, and the rail went green while
   * the session itself never said so (owner, 2026-11-03).
   */
  private async tellLive(job: MergeJob, tip: string): Promise<void> {
    if (job.sessionId === 'external' || job.sessionId === '') return;
    const snap = await this.store.load(job.sessionId).catch(() => null);
    if (snap === null) return;
    const landed = Date.parse(job.updatedAt);
    const told = snap.records.some((r) => r.t === 'outcome' && typeof r.report === 'string' && r.report.startsWith('Ship it succeeded') && !(Date.parse(r.at) < landed));
    if (told) return;
    const truth = this.productionTruth.get(job, tip);
    const where = truth?.kind === 'in' ? truth.branch : 'production';
    await this.tellSession(job.sessionId, 'merge-landed', `Ship it succeeded -- ${where} and every site it shows on hold this work (${job.branch} at ${tip.slice(0, 8)}), measured live: the same check as the rail's "in production".`);
  }

  /** Every site's live commit, read one way (session-merge.ts siteCommitReader); Netlify through the token-holding child. */
  private readonly siteRead = siteCommitReader(async (siteId) => {
    const r = await this.netlifyStep(['published', siteId], 60_000);
    if (!r.ok) return { why: `Netlify did not say what ${siteId} serves: ${r.error ?? 'no reason given'}` };
    return typeof r.commit === 'string' ? r.commit : null;
  });

  /** A production backend read through supabase-prod.mjs, the token only in that child (backend-prod.ts). */
  private readonly backendRead = backendReader(async (b, mode, sql) => {
    if (mode === 'functions') return this.keyedChild(b.tokenKey, 'supabase-prod.mjs', [b.tokenKey, 'functions', b.supabaseProject], 60_000);
    // The SQL goes in a file: function bodies would overrun a Windows command line.
    const file = join(tmpdir(), `senka-backend-${process.pid}-${randomUUID()}.sql`);
    try {
      await writeFile(file, sql ?? '', 'utf8');
      return await this.keyedChild(b.tokenKey, 'supabase-prod.mjs', [b.tokenKey, 'query', b.supabaseProject, file], 90_000);
    } finally {
      await unlink(file).catch(() => undefined);
    }
  });

  private readonly repoProfiles = new Map<string, { at: number; p: RepoProfile | { error: string } }>();
  /** The repository's senka.json (repo-profile.ts), kept a minute; noted in Senka's list of repositories. */
  private async profileOf(root: string): Promise<RepoProfile | { error: string }> {
    const key = resolve(root).toLowerCase();
    const k = this.repoProfiles.get(key);
    if (k !== undefined && Date.now() - k.at < 60_000) return k.p;
    const p = await readRepoProfile(root).catch((e: unknown) => ({ error: `${root}: senka.json not read -- ${String(e)}` }));
    if ('error' in p) console.error(`repo profile: ${p.error}`);
    else void noteProfile(join(this.opts.stateRoot, 'repo-profiles.json'), root, p).catch((e: unknown) => console.error(`repo profile: list not written -- ${String(e)}`));
    this.repoProfiles.set(key, { at: Date.now(), p });
    return p;
  }

  /**
   * Is `tip` in production, by the one rule (measureProduction)? Asked again
   * every 30 s up to `tries` times: a site that just published may still serve
   * the old build for a moment. `in` or the last answer short of it.
   */
  private async productionOf(root: string, where: string, target: string, tip: string, tries = 1): Promise<ProductionTruth> {
    let last: ProductionTruth = { kind: 'unknown', why: 'not measured' };
    for (let i = 0; i < tries; i++) {
      if (i > 0) await new Promise((r) => setTimeout(r, 30_000));
      const p = await this.profileOf(root);
      last = 'error' in p ? { kind: 'unknown', why: p.error } : await measureProduction(
        { root, where, target }, tip, p.sites, this.siteRead, p.backends, this.backendRead,
        (base, head) => shipSitePlan(root, base, head, target),
      );
      if (last.kind === 'in' || last.kind === 'none') return last;
    }
    return last;
  }

  /** One ending written to a session and pushed to its open panels. */
  private async tellSession(id: string, status: string, report: string): Promise<boolean> {
    try {
      await this.store.append(id, { t: 'outcome', at: new Date().toISOString(), provider: 'merge', status, report });
      this.broadcast(id, { type: 'outcome', provider: 'merge', status, report, pending: null });
      return true;
    } catch (e) {
      console.error(`session ${id}: ending not written -- ${String(e)}`);
      return false;
    }
  }

  /**
   * Re-reads where this session's merge stands -- every stopped job of it
   * measured in git NOW -- and, when nothing still backs the session's stored
   * "merge-failed" ending, writes the correction as its outcome. Answers the
   * sentence it wrote, or null when there was nothing to correct.
   *
   * Called by the actions that would otherwise find "nothing to do" and say
   * no more: Merge on a branch already in its target, "try again" on a job
   * that was replaced or landed, and ship it. Measured 2026-10-12: the
   * Copilot session kept "merge needs you" through all three.
   *
   * Never over a running turn (it writes its own ending), and never when the
   * stop still stands -- or git could not say: unknown keeps the stop.
   */
  private async settleSessionMerge(sessionId: string): Promise<string | null> {
    if (sessionId === 'external' || sessionId === '' || this.busy.has(sessionId)) return null;
    const mine = this.merges.list().filter((j) => j.sessionId === sessionId && isStopped(j) && j.dismissed === undefined);
    await Promise.all(mine.map((j) => this.mergeTruth.measureNow(j)));
    const jobs = this.merges.list();
    const row = sessionMergeRow(jobs, sessionId, supersededIds(jobs));
    const truth = row === undefined ? undefined : this.mergeTruth.get(row);
    if (stillStopped(row, truth)) return null;
    // A newer merge still running decides this itself when it ends
    // (mergeOutcomeToSession); "nothing waiting" written now could be false.
    if (row !== undefined && !isStopped(row) && !isLanded(row)) return null;
    let snap: SessionSnapshot | null;
    try {
      snap = await this.store.load(sessionId);
    } catch (e) {
      console.error(`merge settle: session ${sessionId} not read -- ${String(e)}`);
      return null;
    }
    if (snap === null) return null;
    const last = [...snap.records].reverse().find((r) => r.t === 'outcome');
    if (last === undefined || last.t !== 'outcome' || last.status !== 'merge-failed') return null;
    // The stop that wrote "merge-failed": this session's newest stopped job, dismissed or not.
    const stale = jobs.filter((j) => j.sessionId === sessionId && isStopped(j)).sort((a, b) => b.at.localeCompare(a.at))[0];
    const replaced = stale === undefined ? undefined : replacedBy(jobs, stale);
    const staleTruth = stale === undefined ? undefined : this.mergeTruth.get(stale);
    const why =
      stale === undefined
        ? 'no stopped merge of this session is left'
        : replaced !== undefined
          ? `${stale.branch} was redone as ${replaced.branch}, which is already in ${replaced.target}`
          : staleTruth?.kind === 'landed' || staleTruth?.kind === 'gone'
            ? truthSays(stale, staleTruth)
            : row !== undefined && isLanded(row)
              ? `${row.branch} landed in ${row.target} after it`
              : stale.dismissed !== undefined
                ? `the stopped merge of ${stale.branch} was taken off the merge list`
                : `the stopped merge of ${stale.branch} was replaced by a newer one`;
    const report = `Merge status corrected: ${why}. Nothing of this session is waiting for a merge decision.`;
    try {
      await this.store.append(sessionId, { t: 'outcome', at: new Date().toISOString(), provider: 'merge', status: 'merge-landed', report });
    } catch (e) {
      console.error(`merge settle: correction not written to session ${sessionId} -- ${String(e)}`);
      return null;
    }
    this.broadcast(sessionId, { type: 'outcome', provider: 'merge', status: 'merge-landed', report, pending: null });
    this.statusSnapshot?.dirty();
    return report;
  }

  /** A merge ending held back while its session ran a turn (mergeOutcomeToSession). */
  private readonly pendingMergeOutcome = new Map<string, MergeJob>();

  /** Called where a turn frees its session: writes the merge ending it held back. */
  private flushMergeOutcome(sessionId: string): void {
    const job = this.pendingMergeOutcome.get(sessionId);
    if (job === undefined) return;
    this.pendingMergeOutcome.delete(sessionId);
    void this.track(() => this.mergeOutcomeToSession(job), sessionId);
  }

  /**
   * The merge queue's `held` (TODO -351): the supervisor sent this job's
   * session's work back AFTER the job was queued. A job queued after the hold
   * is the owner's hand -- auto-merge and the target-moved retry queue nothing
   * while held -- and lands. A merge from a shell is matched to a session by
   * its folder (externalHeldReason). An unreadable session throws: the queue
   * then stops the job.
   */
  private async mergeHeldReason(job: MergeJob): Promise<string | null> {
    if (job.sessionId === 'external') return this.externalHeldReason(job.where);
    const snap = await this.store.load(job.sessionId);
    // A session that is gone cannot say its work is not held: same as unreadable.
    if (snap === null) throw new Error(`session ${job.sessionId} has no log any more`);
    return snap.autoMerge ? null : heldBeforeQueued(snap.records, job.at);
  }

  /**
   * A merge handed in from a shell (`mq.ps1 merge` -> sessionId 'external')
   * from a folder a session works in. That is how a session's own worker
   * merges by the repo's rules, so a hold on that session applies -- and,
   * unlike the merge button, a shell cannot show it is the owner's hand, so a
   * held session's folder is refused whenever the job was queued (Fable
   * review of TODO -351). A folder no session works in holds nothing.
   */
  private async externalHeldReason(where: string): Promise<string | null> {
    // The real path: a session's workDir may be an 8.3 short name (KORISN~1)
    // while git hands the job the long one, or the other way round.
    const norm = (p: string): string => {
      let real = resolve(p);
      try {
        real = realpathSync.native(real);
      } catch {
        // A folder that is gone compares by its resolved spelling.
      }
      return real.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    };
    const here = norm(where);
    for (const s of await this.store.list()) {
      const snap = await this.store.load(s.id);
      if (snap === null) continue;
      if (norm(snap.movedTo?.dir ?? snap.workDir) !== here) continue;
      const held = mergeHold(snap);
      if (held !== null) {
        return `merged from a shell in the folder of session "${snap.title ?? s.id}", whose work the supervisor ${held.status === 'rejected' ? 'rejected' : 'sent back with fixes still open'} -- only the owner can land it now: Accept, or the merge button in that session`;
      }
    }
    return null;
  }

  /**
   * A merge landed, so its target moved: every merge into that target that
   * FAILED (an infra stop -- a model that ran out, a machine that was busy) is
   * tried again by itself, on the new target. Before, a failed job of an
   * unchanged branch was never retried automatically (autoMergeCheck skips the
   * same tip), so it waited for the owner to notice.
   *
   * `needs-owner` is left alone: that is a decision only he can make. At most
   * two automatic tries per branch tip, and none while a newer job of the same
   * branch exists or the branch has moved (the session's own auto-merge takes
   * a new commit).
   */
  private async retryAfterTargetMoved(landed: MergeJob): Promise<void> {
    const jobs = this.merges.list();
    for (const job of jobs) {
      if (job.repo !== landed.repo || job.target !== landed.target || job.id === landed.id) continue;
      if (job.state !== 'failed' || job.dismissed !== undefined) continue;
      const newer = jobs.some((j) => j.repo === job.repo && j.branch === job.branch && j.target === job.target && Date.parse(j.at) > Date.parse(job.at));
      if (newer) continue;
      // Redone under another branch name and landed: retrying would merge the replaced code again.
      if (replacedBy(jobs, job) !== undefined) continue;
      const key = `${job.repo}|${job.branch}|${job.tip}`;
      const tries = this.targetMovedRetries.get(key) ?? 0;
      if (tries >= 2) continue;
      const where = existsSync(job.where) ? job.where : job.root;
      let tip: string;
      try {
        tip = await revParse(where, job.branch);
      } catch (e) {
        console.error(`merge retry: ${job.branch} could not be read, not retried -- ${String(e)}`);
        continue;
      }
      if (tip !== job.tip) continue;
      // Work the supervisor sent back is not queued again by itself: a new job
      // would count as the owner's hand (mergeHeldReason) and land it.
      if (job.sessionId === 'external') {
        const why = await this.externalHeldReason(job.where).catch((e: unknown) => `its folder's session could not be read (${String(e)})`);
        if (why !== null) {
          console.log(`merge retry: ${job.branch} -> ${job.target} not queued again -- ${why}`);
          continue;
        }
      } else {
        let snap: SessionSnapshot | null;
        try {
          snap = await this.store.load(job.sessionId);
        } catch (e) {
          console.error(`merge retry: ${job.branch} -> ${job.target} not queued again -- its session could not be read to check the supervisor's hold: ${String(e)}`);
          continue;
        }
        if (snap === null || mergeHold(snap) !== null) {
          console.log(`merge retry: ${job.branch} -> ${job.target} not queued again -- ${snap === null ? 'its session has no log any more' : "the supervisor holds this session's work"}`);
          continue;
        }
      }
      const again = await this.enqueueMerge(job.sessionId, job.title, where, job.branch, job.target);
      if ('error' in again) {
        console.error(`merge retry: ${job.branch} -> ${job.target} not queued -- ${again.error}`);
        continue;
      }
      // Counted only once it is really queued: a refusal is not a used try.
      this.targetMovedRetries.set(key, tries + 1);
      console.log(`merge retry: ${job.branch} -> ${job.target} queued again (${tries + 1}/2) after ${landed.branch} landed`);
    }
  }

  private async recordInterruption(sessionId: string, detail: string): Promise<void> {
    this.broadcast(sessionId, { type: 'interruption', detail });
    await this.store.append(sessionId, { t: 'notice', at: new Date().toISOString(), source: INTERRUPTION_SOURCE, detail })
      .catch((e: unknown) => console.error(`session ${sessionId}: interruption notice not stored -- ${String(e)}`));
  }

  /**
   * What this answer shows in Media (media-links.ts): all its addresses, without those
   * already shown in this session or in the session a link was carried over from. Only
   * the addresses that could have been carried (the person's, the report's) are looked
   * for elsewhere; a file the app just made is new by definition.
   */
  private async answerMediaOf(sessionId: string, records: readonly Record_[], parent: string | undefined, server: string, since: string, reportLinks: readonly { url: string; title?: string }[]): Promise<AnswerMedia[]> {
    // Files the session saved in its downloads folder this turn: served by Senka itself (/dl/, signed).
    const root = downloadsRoot(this.opts.stateRoot);
    const saved = await this.store.load(sessionId).catch(() => null);
    const base = this.pagesBase ?? '';
    const files: AnswerMedia[] =
      saved === null || base === ''
        ? []
        : (await filesSince(await downloadsDir(root, { id: sessionId, title: saved.title }), Date.parse(since) || 0)).map((f) => {
            const url = `${base}${dlPath(this.opts.token ?? '', root, f)}`;
            return { url, kind: mediaKind(url), title: basename(f) };
          });
    const here = answerMedia(records, { server, since, reportLinks, seen: shownIn(records, since), files });
    const made = new Set([...(server === '' ? [] : turnMedia(records, server, since)).map((m) => urlKey(m.url)), ...files.map((m) => urlKey(m.url))]);
    const carried = here.filter((m) => m.kind !== 'page' && !made.has(urlKey(m.url))).map((m) => m.url);
    const elsewhere = await shownElsewhere(join(this.opts.stateRoot, 'sessions'), sessionId, parent, carried).catch((e: unknown) => {
      console.error(`session ${sessionId}: other sessions' Media not read, a carried link may show again -- ${String(e)}`);
      return new Set<string>();
    });
    return here.filter((m) => !elsewhere.has(urlKey(m.url)));
  }

  private async noteInterruption(sessionId: string, kind: InterruptionKind, extra: { readonly limitMs?: number; readonly detail?: string } = {}): Promise<void> {
    const records = kind === 'timeout' || kind === 'remote-timeout' ? null : await this.store.allRecords(sessionId).catch((e: unknown) => {
      console.error(`session ${sessionId}: could not read the command's duration -- ${String(e)}`);
      return null;
    });
    await this.recordInterruption(sessionId, interruptionText(kind, records ?? [], Date.now(), extra));
  }

  /** A watch fired: written to the session, and pushed to the owner when the session is the owner's. */
  private async onBgWatch(e: WatchEvent): Promise<void> {
    const what = e.kind === 'match' ? `matched /${e.pattern}/` : e.kind === 'exit' ? `exited with code ${String(e.exitCode)}` : `exited 0 without /${e.pattern}/`;
    const detail = `${e.procId} "${e.name}" ${what}${e.message !== undefined ? ` -- ${e.message}` : ''}\n${e.lines.join('\n')}`;
    await this.store
      .append(e.sessionId, { t: 'bg', at: new Date().toISOString(), id: e.procId, event: e.kind, detail })
      .catch((err: unknown) => console.error(`bg: watch event not written to session ${e.sessionId}: ${String(err)}`));
    this.broadcast(e.sessionId, { type: 'bg', id: e.procId, event: e.kind, detail });
    // Only the owner's own sessions reach the owner's phone; `ended` is not news.
    if (e.kind === 'ended' || e.unwatched === true || !(e.by === undefined || isOwner(e.by, this.people))) return;
    const r = await this.push.send({
      title: e.kind === 'match' ? `Senka: ${e.name}` : `Senka: ${e.name} failed`,
      body: e.message ?? what,
      url: '/',
      tag: `bg-${e.procId}`,
    });
    if (r.failed.length > 0) console.error(`push: ${r.failed.length} device(s) not reached: ${r.failed.join('; ')}`);
  }

  /** Merges that finish without the owner: see merge-jobs.ts. */
  private readonly merges: MergeQueue;
  /** The last auto-merge skip said per session, so a lasting cause is said once, not after every turn. */
  private readonly autoMergeSaid = new Map<string, { report: string; at: string; retrying: boolean }>();
  /** Auto-merge retries scheduled per session after a skip (owner, 2026-11-16: no "press merge"). */
  private readonly autoMergeRetries = new Map<string, number>();
  private readonly autoMergeTimers = new Map<ReturnType<typeof setTimeout>, string>();

  /**
   * The providers this daemon can reach right now.
   *
   * Separated from the constructor so it can run AGAIN: a key typed into
   * Settings must take effect without a restart, and that means rebuilding this
   * list. `opts.providers` still wins outright -- that is how the tests inject
   * doubles, and a test's providers must never be replaced by a real one.
   */
  /** When the effort baseline began (docs/PLAN-effort.md Faza 0), read once; see `effortStageNow`. */
  private effortBaselineStart: number | undefined;

  /**
   * The effort stage of this moment (classify.ts `effortStage`). The baseline
   * begins the first time a turn is routed by this code, and that moment is
   * written to state/effort-baseline.json so a restart does not restart it.
   * A file that cannot be read or written is said in the log and the baseline
   * counts from now in memory -- never silently skipped to the A/B stage.
   */
  private effortStageNow(): ReturnType<typeof effortStage> {
    if (this.effortBaselineStart === undefined) {
      const file = join(this.opts.stateRoot, 'effort-baseline.json');
      let start: number | undefined;
      let missing = false;
      try {
        const t = Date.parse(String((JSON.parse(readFileSync(file, 'utf8')) as { startedAt?: unknown }).startedAt));
        if (Number.isFinite(t)) start = t;
        else console.error(`effort baseline: ${file} has no valid startedAt; counting from now, file left as it is`);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') missing = true;
        else console.error(`effort baseline: ${file} unreadable (${String(e)}); counting from now, file left as it is`);
      }
      if (start === undefined) {
        start = Date.now();
        if (missing) {
          try {
            mkdirSync(this.opts.stateRoot, { recursive: true });
            writeFileSync(file, `${JSON.stringify({ startedAt: new Date(start).toISOString(), days: BASELINE_DAYS, why: 'docs/PLAN-effort.md Faza 0: baseline before Faza 1 and the A/B arms' })}\n`);
          } catch (e) {
            console.error(`effort baseline: start not written to ${file} (${String(e)}); counting from now in memory`);
          }
        }
      }
      this.effortBaselineStart = start;
    }
    return effortStage(this.effortBaselineStart, Date.now());
  }

  /**
   * Per vendor: the model and reasoning depth for one class of work.
   *
   * `undefined` for a vendor with no config here -- a test double -- which the
   * router then runs as it is. `null` for a vendor whose every model is small:
   * the router skips it and says why.
   */
  private tunerFor(klass: TaskClass, rung?: Rung, manual?: { readonly provider: string; readonly model: string; readonly effort?: Effort }): (providerId: string, takeover?: boolean, auto?: boolean) => Tuning | null | undefined {
    const configs = this.opts.providers !== undefined ? [] : this.registry.effective().providers;
    return (id, takeover, auto) => {
      const cfg = configs.find((c) => c.id === id);
      if (cfg === undefined) return undefined;
      // Frontier work that reaches Claude only because the chosen worker failed
      // (a Codex limit) runs on the hard rung (Opus), not Fable: Fable has its
      // own weekly allowance and handed-over work used most of it.
      const downgrade = takeover === true && klass === 'frontier' && id === 'claude';
      const t = downgrade ? tuningFor(cfg, 'hard') : tuningFor(cfg, klass, rung);
      if (t === null) return null;
      // A manual model applies to this one attempt only. A handoff returns to
      // the automatic rung so a rejected manual id never strands the task.
      // `auto`: the pick was refused as a model (router.ts), so this attempt runs the class's own rung.
      const pick = manual !== undefined && manual.provider === id && takeover !== true && auto !== true && !isSmallModel(manual.model);
      return pick ? { model: manual.model, effort: manual.effort ?? t.effort, manual: true } : { model: t.model, effort: t.effort };
    };
  }

  private recoveryPlace(cfg: ProviderConfig): string {
    const hub = cfg.cli === 'claude' || (cfg.cli === 'codex' && codexRunsOnHub())
      ? currentHubTarget(lookupKey) : keyViaHub(cfg);
    return hub ? new URL(hub.url).host : 'local';
  }

  private readonly verifyingAccess = new Set<string>();

  private async verifyProvider(id: string, model: string, place: string): Promise<{ ok: boolean; error?: string }> {
    const cfg = this.registry.effective().providers.find((p) => p.id === id);
    const router = this.router;
    const cooldown = router.status().find((c) => c.providerId === id);
    const rejected = router.rejectedAccess.get(id);
    const worker = router.capable([]).find((p) => p.id === id);
    if (!cfg || !worker || !model || ![effectiveModel(cfg), cooldown?.model, rejected?.model, ...Object.values(cfg.tiers ?? {})].includes(model))
      return { ok: false, error: 'This model is no longer available in Settings.' };
    const warning = cooldown ?? rejected;
    if ((warning?.model && warning.model !== model) || (warning?.place && warning.place !== place && !loginWatch.down(id, place)))
      return { ok: false, error: 'The warning now belongs to a different model or computer.' };
    // Its hub, or this computer while this computer does the hub's work: either is a place it can be asked at.
    const here = (): boolean => this.loginPlaces(cfg).includes(place);
    if (!here()) return { ok: false, error: 'The model now runs on a different computer.' };
    if (this.verifyingAccess.has(id)) return { ok: false, error: 'An access check is already running.' };
    this.verifyingAccess.add(id);
    const stillCurrent = () => this.router === router && rejected === router.rejectedAccess.get(id)
      && here() && !router.status().some((c) => c.providerId === id && c !== cooldown);
    try {
      let listedForAccount = false;
      if (place === 'local' && cfg.cli) {
        const login = await cliAvailability.refresh(cfg.cli);
        if (login.state !== 'ready') {
          if (login.state === 'unavailable' && /not signed in/i.test(login.why)) {
            throw new ProviderFailure({ kind: 'auth' }, 'Sign-in required.');
          }
          return { ok: false, error: 'Sign-in could not be confirmed.' };
        }
        // A fresh authenticated model list proves a local login, but cannot clear a refused generation.
        listedForAccount = !cooldown && !rejected && login.models?.includes(model) === true;
      }
      if (!availability(cfg).ok || !here()) return { ok: false, error: 'This account is unavailable at the original location.' };
      if (!listedForAccount) {
        // Each machine's own answer is the proof for that machine.
        const target = worker.at?.({ model, effort: 'low', probe: place === LOCAL ? LOCAL : true }) ?? worker;
        const answer = await target.send([{ role: 'user', content: 'Reply with just OK.' }], [], 'Confirm access with a one-word reply.', AbortSignal.timeout(60_000));
        if (answer.usage) this.ledger.add('account-verification', priceOf(answer.model ?? model, answer.usage, id));
        if ((answer.model && answer.model !== model) || answer.stop !== 'end' || answer.toolCalls.length || !/^ok[.!]?$/i.test(answer.text.trim()))
          return { ok: false, error: 'The model did not confirm access.' };
      }
      if (!stillCurrent())
        return { ok: false, error: 'The account or its status changed during the check. Check again.' };
      if (cooldown && (!cooldown.model || cooldown.model === model) && (!cooldown.place || cooldown.place === place)) router.lift(id, cooldown.why);
      if (rejected && (!rejected.model || rejected.model === model) && (!rejected.place || rejected.place === place)) router.rejectedAccess.delete(id);
      return { ok: true };
    } catch (e) {
      const spent = takeSpent(e);
      if (spent) this.ledger.add('account-verification', priceOf(spent.model, spent, id));
      if (e instanceof ProviderFailure && e.detail.kind === 'auth' && stillCurrent()) {
        const why = e.detail.reason ?? 'auth failed';
        if (!this.fallsBack(cfg)) router.cooldown(id, e.detail.cooldownMs ?? 60 * 60 * 1000, why, 'auth', model, place);
        return { ok: false, error: why };
      }
      return { ok: false, error: 'The model could not confirm access. Check the account and try again.' };
    } finally {
      this.verifyingAccess.delete(id);
    }
  }

  /**
   * One real one-word question to Claude where its work runs -- on the hub when
   * there is one. The lamp follows the answer: until 2026-11-25 "ready" meant
   * "installed, and a hub is set", which stayed true for the 21 hours the hub's
   * login was refused. A refusal rests the provider like a failed turn does; a
   * real answer ends a SIGN-IN refusal only -- a usage limit or a bill stands.
   */
  async probeLogin(id = 'claude'): Promise<void> {
    const cfg = this.registry.effective().providers.find((p) => p.id === id);
    const router = this.router;
    const worker = router.capable([]).find((p) => p.id === id);
    const t = cfg === undefined ? null : tuningFor(cfg, 'light');
    const resting = router.status().find((c) => c.providerId === id);
    // Resting for another reason (a usage limit): asking now would only repeat it.
    if (cfg === undefined || worker === undefined || t === null || !availability(cfg).ok || this.verifyingAccess.has(id) || (resting !== undefined && !LOGIN_WHY.test(resting.why))) return;
    this.verifyingAccess.add(id);
    this.loginProbedAt = Date.now();
    await this.readHubSignIn(cfg);
    const place = this.recoveryPlace(cfg);
    try {
      const answer = await (worker.at?.({ model: t.model, effort: 'low', probe: true }) ?? worker).send([{ role: 'user', content: 'Reply with just OK.' }], [], 'Confirm access with a one-word reply.', AbortSignal.timeout(60_000));
      if (answer.usage) this.ledger.add('account-verification', priceOf(answer.model ?? t.model, answer.usage, id));
      if (this.router !== router) return;
      const signIn = (c: { why: string; place?: string } | undefined): boolean => c !== undefined && LOGIN_WHY.test(c.why) && (!c.place || c.place === place);
      const cool = router.status().find((c) => c.providerId === id);
      if (cool !== undefined && (signIn(cool) || (cfg.cli === 'claude' && place !== LOCAL && cool.place === LOCAL && LOGIN_WHY.test(cool.why) && this.runsAt(cfg) === place))) router.lift(id, cool.why);
      if (signIn(router.rejectedAccess.get(id))) router.rejectedAccess.delete(id);
    } catch (e) {
      const spent = takeSpent(e);
      if (spent) this.ledger.add('account-verification', priceOf(spent.model, spent, id));
      if (e instanceof ProviderFailure && e.detail.kind === 'auth' && this.router === router) {
        // While this computer's Claude does the work, the hub's refusal stays on the header alert: resting the provider would stop the very fallback.
        const active = router.status().find((c) => c.providerId === id);
        if (!this.fallsBack(cfg) && (active?.place === undefined || active.place === place))
          router.cooldown(id, e.detail.cooldownMs ?? 60 * 60 * 1000, e.detail.reason ?? 'auth failed', 'auth', t.model, place);
      } else {
        // No verdict on the sign-in (a timeout, a 500): the lamp keeps what it knew.
        console.error(`login probe: ${id} gave no verdict on its sign-in: ${e instanceof Error ? e.message : String(e)}`);
      }
    } finally {
      this.verifyingAccess.delete(id);
    }
  }

  /**
   * Starts asking Claude's sign-in for real: now, every `everyMs`, and after a
   * step that failed without a verdict. Called by the real daemon only (like
   * cliAvailability.start), so a test's stand-in CLI sees no extra call.
   */
  watchLogins(everyMs = LOGIN_PROBE_MS): void {
    if (this.loginProbeTimer !== undefined) return;
    this.loginProbeTimer = setInterval(() => this.askLogin(), everyMs);
    this.loginProbeTimer.unref();
    this.askLogin();
  }

  private async sayLoginHandoff(sessionId: string, failed: string, next: string, reason: string): Promise<void> {
    const sr = panelLang(await this.replyLangOf('owner').catch(() => 'en' as const)) === 'sr';
    const hub = /on the hub/.test(reason);
    await this.recordInterruption(
      sessionId,
      sr
        ? `${failed} nije odgovorio jer je prijava ${hub ? 'na timskom serveru' : 'na ovom računaru'} istekla. Ovaj posao je preuzeo ${next}. Kad se prijaviš ponovo, ${failed} se vraća sam.`
        : `${failed} did not answer: its sign-in ${hub ? 'on the team server' : 'on this computer'} has expired. ${next} took over this task. Sign in again and ${failed} comes back by itself.`,
    );
  }

  /**
   * Reads when the hub's long-lived Claude sign-in ends, and says it a month and
   * a week ahead: an end known in advance instead of the surprise of 2026-11-24.
   * Never throws -- an unreadable hub keeps what was known and is logged.
   */
  private async readHubSignIn(cfg: ProviderConfig, now = Date.now()): Promise<void> {
    const hub = cfg.cli === 'claude' ? currentHubTarget(lookupKey) : null;
    if (hub === null) {
      this.hubSignIn = null;
      this.expiryWarned = undefined;
      return;
    }
    try {
      this.hubSignIn = await hubLongLived(hub);
    } catch (e) {
      console.error(`hub sign-in: not read, keeping what was known -- ${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    const days = daysLeft(this.hubSignIn?.expiresAt ?? null, now);
    const mark = days === null ? undefined : days <= 7 ? 7 : days <= 30 ? 30 : undefined;
    if (mark === undefined || days === null) {
      this.expiryWarned = undefined;
      return;
    }
    const key = JSON.stringify([hub.url, this.hubSignIn?.revision ?? this.hubSignIn?.expiresAt, mark]);
    if (this.expiryWarned === key) return;
    try {
      const sr = panelLang(await this.replyLangOf('owner')) === 'sr';
      const when = days <= 0 ? (sr ? 'danas' : 'today') : sr ? `za ${days} dana` : `in ${days} day(s)`;
      const r = await this.push.send({
        title: sr ? `Senka: ${cfg.label} — prijava ističe` : `Senka: ${cfg.label} — sign-in ends soon`,
        body: sr ? `Prijava na timskom serveru ističe ${when}. Otvori Senku i obnovi je.` : `Its sign-in on the team server ends ${when}. Open Senka and renew it.`,
        url: '/',
        tag: `login-ends-${cfg.id}`,
        renotify: true,
      });
      if (r.failed.length > 0) console.error(`push: ${r.failed.length} device(s) not reached: ${r.failed.join('; ')}`);
      if (r.sent > 0 || r.failed.length === 0) this.expiryWarned = key;
    } catch (e) {
      console.error(`push: sign-in expiry notice not sent: ${String(e)}`);
    }
  }

  /**
   * The hub's own Claude sign-in, one step at a time (hub-signin.ts): `start`
   * answers the link to open, `code` gives the sign-in the code from that page.
   * A finished sign-in is then ASKED for real at once -- the alert goes on the
   * hub's answer, not on the script's word.
   */
  private async hubSignInStep(id: string, body: Record<string, unknown>): Promise<{ ok: boolean; link?: string; error?: string }> {
    const cfg = this.registry.effective().providers.find((p) => p.id === id);
    if (cfg === undefined || cfg.cli !== 'claude' || this.recoveryPlace(cfg) === LOCAL) return { ok: false, error: 'This model does not run on a team server.' };
    if (body['step'] !== 'start' && body['step'] !== 'code') return { ok: false, error: 'Unknown step.' };
    const ssh = this.opts.hubSsh ?? sshTo(hubSshHost());
    const hub = currentHubTarget(lookupKey);
    // Before anything is started or typed there: the server ssh reaches must be the hub that will be asked.
    const elsewhere = hub === null ? 'This computer uses no team server.' : await sameHub(ssh, hub.url);
    if (elsewhere !== null) return { ok: false, error: elsewhere };
    if (body['step'] === 'start') return startHubSignIn(ssh, body['kind'] === 'login' ? 'login' : 'token');
    const done = await finishHubSignIn(ssh, typeof body['code'] === 'string' ? body['code'] : '');
    if (!done.ok) return done;
    // "done" is the server's word. The hub's own answer to a real question is the proof, and only that is reported as success.
    const place = this.recoveryPlace(cfg);
    const asked = Date.now();
    await this.probeLogin(id);
    const fact = loginWatch.get(id, place);
    if (fact?.ok === true && fact.checkedAt >= asked) return { ok: true };
    return { ok: false, error: `The sign-in finished on the team server, but ${cfg.label} there has not answered yet${fact?.ok === false ? ` (${fact.why ?? 'refused'})` : ''}. Press Check now.` };
  }

  /** Where a new step of this provider runs now: for Claude, this computer while the hub waits for a sign-in. */
  private runsAt(cfg: ProviderConfig): string {
    return cfg.cli === 'claude' ? claudeRunsOn(cfg.id) : this.recoveryPlace(cfg);
  }

  private loginPlaces(cfg: ProviderConfig): readonly string[] {
    const home = this.recoveryPlace(cfg);
    return cfg.cli === 'claude' && home !== LOCAL && loginWatch.down(cfg.id, home) ? [home, LOCAL] : [home];
  }

  /** Claude's steps go to this computer because the hub waits for a sign-in (cli-provider.ts claudeHub). */
  private fallsBack(cfg: ProviderConfig): boolean {
    return cfg.cli === 'claude' && this.recoveryPlace(cfg) !== LOCAL && this.runsAt(cfg) === LOCAL;
  }

  /** Sessions already told, in this outage, that Claude answers from this computer. */
  private readonly fallbackSaid = new Set<string>();

  /** Said once per session per outage, where the person reads the work: the switch is never silent. */
  private async sayLoginFallback(sessionId: string, cfg: ProviderConfig): Promise<void> {
    if (!this.fallsBack(cfg) || this.fallbackSaid.has(sessionId)) return;
    this.fallbackSaid.add(sessionId);
    const sr = panelLang(await this.replyLangOf('owner').catch(() => 'en' as const)) === 'sr';
    await this.recordInterruption(
      sessionId,
      sr
        ? `${cfg.label} sada odgovara sa ovog računara, jer timski server čeka novu prijavu. Posao ide dalje; prijavi se ponovo kad stigneš (crvena oznaka u zaglavlju).`
        : `${cfg.label} now answers from this computer, because the team server waits for a new sign-in. Work goes on; sign in again when you can (the red notice in the header).`,
    );
  }

  private askLogin(): void {
    void this.track(() => this.probeLogin()).catch((e: unknown) => console.error(`login probe: ${String(e)}`));
  }

  /** When each outage (`provider@place`) was last told to the owner's phone: once, then once a day while it lasts. */
  private readonly loginAlerted = new Map<string, number>();

  /**
   * A login's verdict changed or was repeated (login-watch.ts). A refused sign-in
   * where the provider's work runs is told ONCE per outage, to the phone, in the
   * group that is always sent -- not once per failed call: on 2026-11-24/25 there
   * were 202 of those in 21 hours and not one notification.
   */
  private onLoginEvent(e: LoginEvent): void {
    if (e.kind === 'stumbled') {
      if (this.loginProbeTimer !== undefined && e.provider === 'claude' && Date.now() - this.loginProbedAt > 60_000) this.askLogin();
      return;
    }
    const key = `${e.fact.provider}@${e.fact.place}`;
    if (e.kind === 'answered') {
      this.loginAlerted.delete(key);
      if (e.fact.place !== LOCAL && e.before?.ok === false) this.fallbackSaid.clear();
      return;
    }
    const cfg = this.registry.effective().providers.find((p) => p.id === e.fact.provider);
    if (cfg === undefined || !this.loginPlaces(cfg).includes(e.fact.place)) return;
    const last = this.loginAlerted.get(key);
    if (last !== undefined && e.fact.checkedAt - last < LOGIN_REMIND_MS) return;
    this.loginAlerted.set(key, e.fact.checkedAt);
    const fallback = e.fact.place !== LOCAL && this.fallsBack(cfg);
    // The turns running now learn of the switch where they are read; later ones at their route line.
    if (fallback) for (const sid of this.turns) void this.track(() => this.sayLoginFallback(sid, cfg));
    void this.track(async () => {
      try {
        const sr = panelLang(await this.replyLangOf('owner')) === 'sr';
        const where = e.fact.place === LOCAL ? (sr ? 'na ovom računaru' : 'on this computer') : sr ? 'na timskom serveru' : 'on the team server';
        const next = fallback
          ? sr ? `${cfg.label} nastavlja sa ovog računara dok se ne prijaviš ponovo.` : `${cfg.label} goes on from this computer until you sign in again.`
          : sr ? 'Otvori Senku i prijavi se ponovo.' : 'Open Senka and sign in again.';
        const r = await this.push.send({
          title: sr ? `Senka: ${cfg.label} — istekla prijava` : `Senka: ${cfg.label} — sign-in expired`,
          body: sr ? `Prijava ${where} je istekla. ${next}` : `Its sign-in ${where} has expired. ${next}`,
          url: '/',
          tag: `login-${key}`,
          renotify: true,
        });
        if (r.failed.length > 0) console.error(`push: ${r.failed.length} device(s) not reached: ${r.failed.join('; ')}`);
        // It reached nobody though a device is subscribed: not told. The next refusal tries again, not one a day later.
        if (r.sent === 0 && r.failed.length > 0) this.loginAlerted.delete(key);
      } catch (err) {
        this.loginAlerted.delete(key);
        console.error(`push: sign-in notice for ${key} not sent: ${String(err)}`);
      }
    });
  }

  private buildProviders(): readonly Provider[] {
    if (this.opts.providers !== undefined) return this.opts.providers;
    const effective = this.registry.effective().providers;
    // The model that describes media for those that cannot see it: only the
    // Kimi the owner has enabled and keyed. Retired, nothing is sent to it.
    const kimi = effective.find((c) => c.id === 'kimi');
    setDescriber(kimi !== undefined && availability(kimi).ok ? kimi : null);
    return (
      effective
        // Keep configured CLIs loaded so a later sign-in or installation can
        // recover without rebuilding the router. Their step guard owns admission.
        // Claude on a hub (hub-client.ts) needs no CLI on this computer.
        .filter((c) => c.wire === 'cli' ? c.cli !== undefined && (cliAvailability.configured(c.cli) || (c.cli === 'claude' && currentHubTarget(lookupKey) !== null) || (c.cli === 'codex' && codexRunsOnHub())) : availability(c).ok)
        .map((c) => createProvider(c))
    );
  }

  /**
   * Re-read credentials and the provider overlay, then swap the router.
   *
   * Called after every key or registry change. A fresh `Router` rather than a
   * mutated one: its provider list and cooldown map are private and readonly by
   * design, and reaching into them would be the kind of shortcut that leaves a
   * half-updated router behind. A turn already in flight keeps the old instance
   * it captured, so nothing changes under a running request.
   *
   * COOLDOWNS RESET. A provider that was cooling off from a rate limit becomes
   * eligible again immediately. That is the honest trade for a live swap, and
   * `providerStatus()` reports it rather than letting the operator wonder why a
   * cooling provider went ready -- most of the time this is exactly what they
   * want, because they just fixed the key that was failing.
   */
  async refreshProviders(): Promise<void> {
    await this.registry.load();
    await this.keys.load();
    // Both of these must run on EVERY refresh, not only at boot: a key saved
    // after startup has to reach the lookup AND the log redactor, or it works
    // while leaking into any error line that quotes it.
    useKeyLookup((name) => this.keys.get(name));
    useKnownSecrets(this.keys.values());
    useKnownSecrets(envSecretValues(process.env));
    this.router = new Router(this.buildProviders(), Date.now, this.router.rejectedAccess);
  }

  /**
   * Rebuild after a change that is ALREADY on disk, returning the reason it
   * failed rather than throwing.
   *
   * The write happened first and cannot be undone by a failed rebuild, so the
   * only honest answer is "saved, but not in use yet" -- never a 500, which the
   * panel shows as "could not save" and which sends the operator off to retype
   * a key that is sitting safely in the store.
   */
  private async refreshQuietly(): Promise<string | null> {
    try {
      await this.refreshProviders();
      return null;
    } catch (e) {
      return e instanceof Error ? e.message : String(e);
    }
  }

  /**
   * What the knowledge layer holds, and what it could not read. Only problems
   * that change behaviour are reported -- a stray file without frontmatter is
   * noise, missing rules are not.
   */
  /** The names of the loaded checks, so startup can say what is guarding. */
  hookNames(): readonly string[] {
    return this.hooks.map((h) => h.name);
  }

  /** The loaded agents and the files that failed, for the startup report. */
  agentStatus(): {
    readonly names: readonly string[];
    readonly skipped: readonly { readonly path: string; readonly why: string }[];
  } {
    return { names: this.agents.map((a) => a.name), skipped: this.agentsSkipped };
  }

  /**
   * Record that a check RAN, including when it allowed.
   *
   * Without the allows there is no way to answer "did my check fire on that
   * call?" -- a hook filtered out by a typo in its `tools` list looks exactly
   * like one that ran and abstained, and startup prints its name either way.
   * Reading the absence of a refusal as the presence of a check is the
   * measurement mistake this project keeps finding elsewhere.
   *
   * Broadcast as a trace and written to the log. Fire-and-forget like the rest
   * of the event persistence: a hook verdict must not be able to stall a turn.
   */
  private hookRecorder(sessionId: string): (v: HookVerdict) => void {
    return (v) => {
      this.broadcast(sessionId, {
        type: 'result',
        provider: 'hook',
        detail: `hook ${v.hook}: ${v.decision}${v.reason !== '' ? ` -- ${v.reason}` : ''}`,
        ok: v.decision === 'allow',
      });
      void this.store
        .append(sessionId, {
          t: 'result',
          at: new Date().toISOString(),
          ok: v.decision === 'allow',
          detail: `hook ${v.hook}: ${v.decision}${v.reason !== '' ? ` -- ${v.reason}` : ''}`,
        })
        .catch(() => {
          // Already reported to the browser above; a failed append here must
          // not take down the turn it was only describing.
        });
    };
  }

  private statusSnapshot: ReturnType<Daemon['createStatusSnapshot']> | undefined;
  /** Sessions deleted in this daemon's life: never shown again, even from an older snapshot. */
  private readonly removedSessions = new Set<string>();

  /**
   * Snapshot: knowledge, MCP (separate owner/colleague views), storage, Laya,
   * session identity/title/done/last outcome and repo, and reach.addresses
   * (disk, network or git; interface enumeration runs in a worker).
   * Live: available/cooling/all/problems/keyStore from providerStatus,
   * browser, voice, webSearch,
   * speak, restart, running, background, desktopOn, interrupted, abandoned,
   * reach metadata, startupProblems and cost. These are memory/config reads.
   * Session state/why, usd and merge are also overlaid live:
   * running/proposals, ledger and merge jobs must be exact on every poll.
   * Store writes and merge transitions dirty the snapshot, including writes
   * during a build. One shared listing feeds storage and session rows.
   */
  private createStatusSnapshot() {
    const empty = {
      knowledge: null as Awaited<ReturnType<Daemon['knowledgeStatus']>>,
      mcp: null as Awaited<ReturnType<Daemon['mcpStatus']>>,
      mcpColleague: null as Awaited<ReturnType<Daemon['mcpStatus']>>,
      storage: { sessions: 0, bytes: 0, largest: [], idleDays: 0 } as Awaited<ReturnType<typeof storageReport>>,
      laya: { ok: false, ms: 0, at: 0 } as Awaited<ReturnType<Daemon['layaPulse']>>,
      addresses: [] as readonly { kind: string; host: string }[],
      sessions: [] as Awaited<ReturnType<Daemon['statusSessionRows']>>,
    };
    return new StatusSnapshot(empty, () => {
      let listing: ReturnType<Store['list']> | undefined;
      const list = () => listing ??= this.store.list();
      return {
        addresses: () => this.statusReachable(),
        knowledge: () => this.knowledgeStatus(),
        mcp: () => this.mcpStatus(true),
        mcpColleague: () => this.mcpStatus(false),
        storage: async () => storageReport(this.store, await list()),
        laya: async () => this.opts.layaShadow === undefined ? empty.laya : this.layaPulse(),
        sessions: async () => this.statusSessionRows(await list()),
      };
      // The rail is essential: never served empty before its first build.
    }, ['sessions']);
  }

  private async statusSessionRows(rows: Awaited<ReturnType<Store['list']>>) {
    return Promise.all(rows.map(async ({ id, title, at, workDir, workingIn, firstMessage, lastOutcome, pendingApproval, github, done, color, contractDefined, delivery, parent, copiedFrom }) => {
      // One row's repository lookup failing -- or hanging -- costs that row
      // its `repo` for this build, never the whole rail: the rows are what the
      // panel must not lose, the repository filter can catch up next refresh.
      // The folder it works in: a session transferred to another repository belongs to THAT one.
      const repo = await withDeadline(this.sessionRepos.repoOf(workingIn ?? workDir), STATUS_REPO_WAIT_MS).then(
        (r) => (r.ok ? r.value : undefined),
        (e: unknown) => {
          console.error(`session ${id}: repository not resolved -- ${String(e)}`);
          return undefined;
        },
      );
      const where = { ...(repo === undefined ? {} : { repo }), ...(copiedFrom === undefined ? {} : { copiedFrom }) };
      try {
        const t = resolveTitleFrom(title, firstMessage);
        return { id, at, workDir, ...(workingIn !== undefined ? { workingIn } : {}), ...where, title: t.title, titleDerived: t.derived, contractDefined, ...(delivery !== undefined ? { delivery } : {}), ...(done === true ? { done: true } : {}), ...(color !== undefined ? { color } : {}), ...(parent !== undefined ? { parent } : {}), lastOutcome, pendingApproval, ...(github !== undefined ? { github } : {}) };
      } catch (e) {
        // Named by id and flagged, never dropped. A session missing from
        // the rail looks deleted; one named after its own id says what
        // actually happened -- and is logged so it can be found.
        //
        // `workDir` rides BOTH branches. A session whose title cannot be
        // read still belongs to a repository, and leaving it off here
        // would drop exactly those rows out of the repository filter --
        // the rows already flagged as damaged, hidden a second time.
        console.error(`session ${id}: title unreadable -- ${String(e)}`);
        return { id, at, workDir, ...(workingIn !== undefined ? { workingIn } : {}), ...where, title: id.slice(0, 8), titleDerived: false, contractDefined, ...(delivery !== undefined ? { delivery } : {}), unreadable: true, ...(done === true ? { done: true } : {}), ...(color !== undefined ? { color } : {}), ...(parent !== undefined ? { parent } : {}), lastOutcome, pendingApproval, ...(github !== undefined ? { github } : {}) };
      }
    }));
  }

  /** Memory files across repositories, recounted at most once a minute. */
  private memoryCount: { memories: number; repos: number; unreadable: readonly { path: string; why: string }[]; at: number } | undefined;
  /** The recount in flight, if any -- one walk at a time. */
  private memoryCounting: Promise<void> | undefined;
  /** Why the last recount failed outright; shown in `problems` until one succeeds. */
  private memoryCountError: string | undefined;

  async knowledgeStatus(): Promise<{
    readonly rulesBytes: number;
    /**
     * Memory files across every repository's folder. Turns load only their
     * own repository's; the boot set has none, so its count is not reported.
     */
    readonly memories: number;
    /** Repositories that have at least one memory file. */
    readonly memoryRepos?: number;
    /** The first count has not finished yet: `memories` is not a count. */
    readonly memoriesCounting?: true;
    readonly skills: number;
    /**
     * The skills BY NAME, with a one-line description each.
     *
     * A count is enough to know the layer is working and useless for
     * everything else. A skill fires on `/name` or on a phrase inside its own
     * description, so someone who cannot see the list has to remember which
     * words trigger which behaviour -- and a skill nobody can name is a skill
     * that never runs.
     *
     * Descriptions are trimmed to a line: the interface is offering a choice,
     * not teaching the skill. The whole text goes to the model when the skill
     * actually fires.
     */
    readonly commands: readonly { readonly name: string; readonly summary: string }[];
    readonly problems: readonly string[];
  } | null> {
    if (this.opts.knowledge === undefined) return null;
    this.knowledge ??= await loadKnowledge(this.opts.knowledge);
    // Recounted in the background at most once a minute, one walk at a time:
    // status is polled, and a busy machine has measured 29 s for a single stat
    // (2026-09-29). The rest of the knowledge status never waits on it beyond
    // a short first wait.
    const projectsDir = this.opts.claudeProjectsDir;
    if (projectsDir !== undefined) {
      if (this.memoryCounting === undefined && (this.memoryCount === undefined || Date.now() - this.memoryCount.at > 60_000)) {
        this.memoryCounting = countMemories(projectsDir)
          .then((c) => { this.memoryCount = { ...c, at: Date.now() }; this.memoryCountError = undefined; })
          .catch((e: unknown) => {
            this.memoryCountError = `memory files not counted: ${String(e)}`;
            console.error(`knowledge: ${this.memoryCountError}`);
          })
          .finally(() => { this.memoryCounting = undefined; });
      }
      // Only the very first status waits, and only briefly; past that it says "counting".
      if (this.memoryCount === undefined && this.memoryCounting !== undefined) await withDeadline(this.memoryCounting, 1_500);
    }
    const count = this.memoryCount;
    const counting = projectsDir !== undefined && count === undefined;
    return {
      rulesBytes: this.knowledge.rules.length,
      memories: count?.memories ?? this.knowledge.memories.length,
      ...(count === undefined ? {} : { memoryRepos: count.repos }),
      ...(counting ? { memoriesCounting: true as const } : {}),
      skills: this.knowledge.skills.length,
      commands: this.knowledge.skills
        .map((s) => ({ name: s.name, summary: firstLine(s.description) }))
        .sort((a, b) => a.name.localeCompare(b.name)),
      problems: [
        ...this.knowledge.skipped.filter((s) => s.why !== UNNAMED).map((s) => `${s.path}: ${s.why}`),
        ...(count?.unreadable ?? []).map((s) => `${s.path}: ${s.why}`),
        ...(this.memoryCountError === undefined ? [] : [this.memoryCountError]),
      ],
    };
  }

  /**
   * Connect to the MCP servers once, on the first turn that needs them. A server
   * that failed is retried in the background, at most once a minute, whenever a
   * turn or the status poll comes through here -- not awaited, so a server that
   * is dead for good never adds its timeout to a turn. Its tools show up on the
   * first turn after it answers.
   */
  private async mcpRegistry(workDir?: string, waitMs = 0): Promise<McpRegistry | null> {
    const own = await this.mcpOwn(workDir, waitMs);
    // A member's Senka adds what the team owner shares (hub-mcp.ts); the computer that shares does not.
    if (this.teamMcp.shared().size > 0 || currentHubTarget(lookupKey) === null) return own;
    if (waitMs > 0 && !this.teamMcpTools.loaded) await withDeadline(this.teamMcpTools.load(), waitMs);
    return withTeamTools(own, this.teamMcpTools);
  }

  /** This computer's own MCP servers, without anything shared by the team. */
  private async mcpOwn(workDir?: string, waitMs = 0): Promise<McpRegistry | null> {
    if (this.opts.mcpRoster !== undefined) return this.opts.mcpRoster.registryFor(await this.sessionRepos.repoOf(workDir), { waitMs });
    if (this.opts.mcpConfigPath === undefined) return null;
    if (this.mcp !== null) {
      void this.mcp.retryFailed({ minIntervalMs: 60_000 });
      return this.mcp;
    }
    const paths = [
      ...(this.opts.mcpOwnConfigPath !== undefined ? [this.opts.mcpOwnConfigPath] : []),
      this.opts.mcpConfigPath,
    ];
    this.mcpConnecting ??= (async () => {
      try {
        const own = this.opts.mcpOwnConfigPath;
        const configs = await readServerConfigs(
          paths,
          { ...process.env, ...(this.opts.mcpEnv ?? {}) },
          own !== undefined ? { strict: [own] } : {},
        );
        if (configs.length === 0) return null;
        this.mcp = await connectAll(configs);
        return this.mcp;
      } finally {
        // Cleared either way, so an empty config is read again next time
        // (a server added later is picked up) and nothing stays pinned.
        this.mcpConnecting = null;
      }
    })();
    return this.mcpConnecting;
  }

  /**
   * How a box's proxy reaches this daemon's door: Docker's name for the host,
   * this daemon's port, and the certificate PINNED by fingerprint so the relay
   * hands its token to this daemon or to nothing. Undefined -- no MCP for that
   * box, said in the log -- when there is no port yet or the certificate will
   * not parse.
   */
  private boxDoorAddress(door: { readonly id: string; readonly token: string; readonly tools: readonly string[] }): BoxDoor | string {
    const no = (why: string): string => {
      console.error(`box-door: ${why}; the box gets no MCP tools`);
      return why;
    };
    if (this.listenPort === undefined) return no('the daemon has no port yet');
    // No TLS, no door: the token would cross to the host in clear text with
    // nothing proving who receives it.
    if (this.tls.kind !== 'ready') return no('the daemon serves plain HTTP, and the door is offered only over a pinned certificate');
    let pin: string;
    try {
      pin = new X509Certificate(this.tls.material.cert).fingerprint256;
    } catch (e) {
      return no(`the certificate could not be read for pinning (${String(e)})`);
    }
    return { url: `https://host.docker.internal:${this.listenPort}/box-door/${door.id}`, token: door.token, pin, tools: door.tools };
  }

  private copilotDispatchBindings: Record<string, { threadId: string; projectId: string; generator: string }> | null = null;
  private copilotDispatchBindingsWrite: Promise<void> = Promise.resolve();
  private readonly copilotDispatchRuns = new Map<string, Promise<McpResult>>();
  /** App turns Senka's door started after opening a price the person confirmed: the only room turns that may spend. */
  private readonly spendConfirmedTurns = new Set<string>();
  /** The files each room turn Senka's door started finished, by the app's turn id, until the door hands them back. */
  private readonly dispatchTurns = new Map<string, { ownerTexts: readonly string[]; media: TurnMedia[] }>();
  /** Dispatches still waiting for the app's answer: a room turn waits for them before it reads spendConfirmedTurns. */
  private readonly dispatchPosts = new Set<Promise<unknown>>();

  private copilotDispatchBindingsFile(): string {
    return join(this.opts.stateRoot, 'copilot-dispatch-bindings.json');
  }

  private async loadCopilotDispatchBindings(): Promise<Record<string, { threadId: string; projectId: string; generator: string }>> {
    if (this.copilotDispatchBindings !== null) return this.copilotDispatchBindings;
    const file = this.copilotDispatchBindingsFile();
    try {
      const raw = JSON.parse(await readFile(file, 'utf8')) as unknown;
      if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error('not an object');
      const map: Record<string, { threadId: string; projectId: string; generator: string }> = {};
      for (const [sessionId, value] of Object.entries(raw as Record<string, unknown>)) {
        const row = value as Record<string, unknown>;
        if (
          typeof row?.['threadId'] !== 'string' ||
          typeof row?.['projectId'] !== 'string' ||
          typeof row?.['generator'] !== 'string'
        ) throw new Error(`bad binding for ${sessionId}`);
        map[sessionId] = { threadId: row['threadId'], projectId: row['projectId'], generator: row['generator'] };
      }
      this.copilotDispatchBindings = map;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw new Error(`${file} is unreadable (${e instanceof Error ? e.message : String(e)}) -- not overwriting the App Copilot bindings`);
      }
      this.copilotDispatchBindings = {};
    }
    return this.copilotDispatchBindings;
  }

  private async saveCopilotDispatchBindings(): Promise<void> {
    const map = this.copilotDispatchBindings;
    if (map === null) return;
    const file = this.copilotDispatchBindingsFile();
    this.copilotDispatchBindingsWrite = this.copilotDispatchBindingsWrite.then(async () => {
      const tmp = `${file}.${process.pid}.tmp`;
      await writeFile(tmp, JSON.stringify(map, null, 2), 'utf8');
      await rename(tmp, file);
    });
    await this.copilotDispatchBindingsWrite;
  }

  /**
   * Unanswered preparation waited per session, for its latest owner message.
   * shortcut: kept in memory, so a restart starts it again; persist it in the log if that is measured to matter.
   */
  private readonly copilotPrep = new Map<string, { readonly key: string; ms: number }>();

  private copilotPrepSpent(sessionId: string, key: string): number {
    const e = this.copilotPrep.get(sessionId);
    return e !== undefined && e.key === key ? e.ms : 0;
  }

  private addCopilotPrep(sessionId: string, key: string, ms: number): void {
    const e = this.copilotPrep.get(sessionId);
    if (e !== undefined && e.key === key) e.ms += ms;
    else this.copilotPrep.set(sessionId, { key, ms });
  }

  /** Run an ordinary session's app request in its bound Copilot room and wait for that room's answer. */
  private dispatchToCopilot(
    sessionId: string,
    sessionTitle: string,
    input: Record<string, unknown>,
    attachments: readonly { path: string; mime: string; bytes: number; name?: string }[] = [],
    spendConfirmed = false,
    ownerTexts: readonly string[] = [],
  ): Promise<McpResult> {
    const previous = this.copilotDispatchRuns.get(sessionId) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(() => this.dispatchToCopilotNow(sessionId, sessionTitle, input, ownerTexts, attachments, spendConfirmed));
    this.copilotDispatchRuns.set(sessionId, run);
    void run.finally(() => {
      if (this.copilotDispatchRuns.get(sessionId) === run) this.copilotDispatchRuns.delete(sessionId);
    }).catch(() => undefined);
    return run;
  }

  /**
   * Every file bound for the app as a clean copy in this session's store: hidden
   * metadata removed (strip-meta.ts). Policy checks `local_files` before
   * dispatch; a path through a link is refused, so the path the
   * worker named is what is read, and only a picture or video passes stripMetadata.
   */
  private async cleanForCopilot(
    sessionId: string,
    attachments: readonly { path: string; mime: string; bytes: number; name?: string }[],
    localFiles: unknown,
  ): Promise<{ path: string; mime: string; bytes: number; name?: string }[]> {
    const sources = attachments.map((a) => ({ path: a.path, name: a.name ?? basename(a.path) }));
    if (localFiles !== undefined) {
      if (!Array.isArray(localFiles) || localFiles.some((f) => typeof f !== 'string' || !isAbsolute(f))) throw new Error('local_files must be a list of absolute paths');
      const key = (p: string): string => (process.platform === 'win32' ? p.toLowerCase() : p);
      for (const f of localFiles as string[]) {
        // The JS realpath follows links and junctions in every part but keeps 8.3 short names, so only a link differs.
        const real = realpathSync(f);
        if (key(real) !== key(resolve(f))) throw new Error(`${f} goes through a link or shortcut to ${real}; give the real path`);
        const st = await stat(f);
        if (!st.isFile()) throw new Error(`${f} is not a file`);
        if (st.size > MAX_VIDEO_BYTES) throw new Error(`${f} is larger than ${MAX_VIDEO_BYTES / 1_000_000} MB`);
        sources.push({ path: f, name: basename(f) });
      }
    }
    const out: { path: string; mime: string; bytes: number; name?: string }[] = [];
    for (const s of sources) {
      const clean = await stripMetadata(await readFile(s.path)).catch((e: unknown) => {
        throw new Error(`${s.name}: ${e instanceof Error ? e.message : String(e)} -- not sent`);
      });
      const stored = await storeImage(this.opts.stateRoot, sessionId, { ...clean, name: s.name });
      out.push({ path: imagePath(this.opts.stateRoot, sessionId, stored.id), mime: stored.mime, bytes: stored.bytes, name: s.name });
    }
    return out;
  }

  private async dispatchToCopilotNow(
    sessionId: string,
    sessionTitle: string,
    input: Record<string, unknown>,
    ownerTexts: readonly string[],
    attachments: readonly { path: string; mime: string; bytes: number; name?: string }[],
    spendConfirmed = false,
  ): Promise<McpResult> {
    const post = this.reportPost;
    if (post === null) throw new Error('App Copilot bridge is not connected');
    // One limit for the whole preparation of one owner message: a retry, a re-read plan or
    // a budget check does not start the clock again. Measured from here, so the hand-over counts.
    const startedMs = Date.now();
    const prep = input['renders'] !== true;
    const prepKey = ownerTexts.at(-1) ?? '';
    const prepLimit = this.opts.copilotPrepLimitMs ?? COPILOT_PREP_LIMIT_MS;
    const prepLeft = prep ? prepLimit - this.copilotPrepSpent(sessionId, prepKey) : Infinity;
    if (prepLeft <= 0) {
      throw new Error(`${BLOCKER_PREFIX}App Copilot already waited the whole ${Math.round(prepLimit / 1000)} s of preparation for this message without an answer; not sent again. Nothing was started or spent.`);
    }
    const request = typeof input['request'] === 'string' ? input['request'].trim() : '';
    const generator = typeof input['generator'] === 'string' ? input['generator'].trim() : '';
    if (request === '') throw new Error('request is required');
    if (!['image', 'video', 'audio', 'model', 'storyboard'].includes(generator)) throw new Error('generator must be image, video, audio, model or storyboard');
    const projectId = typeof input['project_id'] === 'string' && input['project_id'].trim() !== '' ? input['project_id'].trim() : undefined;
    attachments = await this.cleanForCopilot(sessionId, attachments, input['local_files']);

    const bindings = await this.loadCopilotDispatchBindings();
    const previous = bindings[sessionId];
    const posting = post({
      action: 'dispatch',
      senkaSessionId: sessionId,
      title: sessionTitle,
      session: sessionTitle,
      request,
      generator,
      ...(attachments.length > 0 ? {
        attachments: attachments.map((a) => ({
          path: a.path,
          file_name: (a.name?.replace(/[\r\n]/g, ' ').trim() || basename(a.path)).slice(0, 180),
          content_type: a.mime,
          size_bytes: a.bytes,
        })),
      } : {}),
      ...(projectId !== undefined ? { projectId } : {}),
      ...(previous !== undefined ? { threadId: previous.threadId } : {}),
    });
    this.dispatchPosts.add(posting);
    let opened: Awaited<typeof posting>;
    try {
      opened = await posting;
      // Marked before the room's turn can read it (copilotTurn waits for dispatchPosts).
      if (spendConfirmed && opened['ok'] === true && typeof opened['turnId'] === 'string') this.spendConfirmedTurns.add(opened['turnId']);
      if (opened['ok'] === true && typeof opened['turnId'] === 'string') this.dispatchTurns.set(opened['turnId'], { ownerTexts, media: [] });
    } finally {
      this.dispatchPosts.delete(posting);
    }
    if (opened['ok'] !== true || typeof opened['turnId'] !== 'string' || typeof opened['threadId'] !== 'string' || typeof opened['projectId'] !== 'string') {
      throw new Error(`App Copilot did not accept the request: ${typeof opened['error'] === 'string' ? opened['error'] : JSON.stringify(opened).slice(0, 300)}`);
    }
    void this.copilotList?.refresh();
    bindings[sessionId] = { threadId: opened['threadId'], projectId: opened['projectId'], generator };
    let bindingWarning = '';
    await this.saveCopilotDispatchBindings().catch((e: unknown) => {
      bindingWarning = ` Binding was not saved locally: ${e instanceof Error ? e.message : String(e)}`;
      console.error(`copilot dispatch ${sessionId}: binding not saved -- ${String(e)}`);
    });

    const turnId = opened['turnId'];
    const limitMs = 15 * 60_000;
    const deadline = Date.now() + limitMs;
    // A request that renders nothing waits only what is left of the message's one preparation limit
    // for an answer, taken by the room or not; a render waits its full limit. Plan: "ako alat cuti,
    // na isteku roka Senka kaze koji odgovor nedostaje". An answer inside the limit is never cut.
    let taken = false;
    const stopAt = (): number => (prep ? Math.min(deadline, startedMs + prepLeft) : deadline);
    try {
      while (Date.now() < stopAt()) {
        const wait = await untilStopped(() => post({ action: 'turn_status', turnId }), () => this.cancelled.has(sessionId) || Date.now() >= stopAt());
        if (wait.stopped) {
          if (!this.cancelled.has(sessionId)) break;
          this.stopCopilotTurn(turnId);
          throw new Error('Stopped by you while waiting for App Copilot. Check the room for any work already started.');
        }
        const state = wait.value;
        const status = typeof state['status'] === 'string' ? state['status'] : '';
        if (status === 'claimed') taken = true;
        if (status === 'done') {
          const result = typeof state['result'] === 'object' && state['result'] !== null ? state['result'] as Record<string, unknown> : {};
          const reply = typeof result['reply'] === 'string' ? result['reply'] : JSON.stringify(result);
          const media = this.dispatchTurns.get(turnId)?.media ?? [];
          return {
            text: [
              `${this.opts.copilotBridge?.names.product ?? 'App'} Copilot finished in session ${opened['threadId']}.`,
              `destination: ${opened['projectId']} / ${generator}`,
              `binding: ${String(opened['decision'] ?? 'unknown')}${bindingWarning}`,
              // The room's own gallery, read by this session's report (app-mirror.ts turnMedia).
              ...(media.length > 0 ? [`${ROOM_MEDIA_PREFIX}${JSON.stringify(media)}`] : []),
              '',
              reply,
            ].join('\n'),
            images: [],
          };
        }
        if (status === 'failed' || status === 'cancelled') {
          throw new Error(`App Copilot ${status}: ${typeof state['error'] === 'string' ? state['error'] : 'no reason returned'}`);
        }
        await new Promise<void>((resolve) => setTimeout(resolve, Math.max(0, Math.min(1_000, stopAt() - Date.now()))));
      }
      if (prep && Date.now() >= startedMs + prepLeft) {
        // No answer within the limit: withdrawn, so it cannot answer late, and said as final.
        this.addCopilotPrep(sessionId, prepKey, Date.now() - startedMs);
        if (this.copilotRunning.has(turnId)) this.stopCopilotTurn(turnId);
        else this.copilotAborted.add(turnId);
        await this.noteInterruption(sessionId, 'remote-timeout', { limitMs: prepLimit, detail: 'App Copilot (preparation)' });
        throw new Error(`${BLOCKER_PREFIX}App Copilot ${taken ? 'took this request but gave no answer' : 'did not take this request'} within ${Math.round(prepLimit / 1000)} s of preparation (it renders nothing, so it is not waited for longer). It was withdrawn; nothing was started or spent.`);
      }
      await this.noteInterruption(sessionId, 'remote-timeout', { limitMs, detail: 'App Copilot' });
      throw new Error('App Copilot did not finish within 15 minutes; the session remains in the App Copilot rail');
    } finally {
      // A mark the room never read (the turn failed before it started) does not outlive its dispatch.
      this.spendConfirmedTurns.delete(turnId);
      this.dispatchTurns.delete(turnId);
    }
  }

  /**
   * The registry as THIS turn's person may use it: owner-only servers (the
   * ones that act as the owner, such as Stvorio's) are hidden from anyone
   * else. Decided per turn from the verdict-derived `by`, never from a body.
   */
  private mcpFor(
    reg: McpRegistry | null,
    by: string | undefined,
    records: readonly Record_[],
    session?: string,
    route?: {
      readonly sessionId: string;
      readonly copilot: boolean;
      readonly ownerTexts?: readonly string[];
      readonly attachments?: readonly { path: string; mime: string; bytes: number; name?: string }[];
    },
  ): McpRegistry | null {
    if (reg === null) return null;
    const who = turnPerson(by, records);
    const view = reg.visibleTo(who !== undefined && isOwner(who, this.people));
    const name = session?.trim() ?? '';
    // A `sessionArg` server (config/mcp.json) names its folder after `session`; without it
    // every Senka session lands in one folder named after the key (TODO -399).
    const named = name === '' ? view : withSession(view, name);
    // A session this turn opens through senka_start / senka_fanout is filed under it (subsessions.ts).
    const filed = route === undefined ? named : withParent(named, route.sessionId);
    const names = this.opts.copilotBridge?.names;
    if (route?.copilot !== false || names === undefined || names.mcpServer === '') return filed;
    return throughCopilot(filed, names.mcpServer, names.product, (args, confirmed) =>
      this.dispatchToCopilot(route.sessionId, name || session || route.sessionId, args, route.attachments ?? [], confirmed, route.ownerTexts),
      // Read from the log when the call is made: the newest price this session made and has not opened.
      async () => pendingOffer((await this.store.load(route.sessionId))?.records ?? []),
      {
        opened: async (offers) => {
          await this.store.append(route.sessionId, { t: 'notice', at: new Date().toISOString(), source: SPEND_NOTICE, detail: `opened ${offers.map(offerMark).join(', ')}` });
        },
      });
  }

  /** Settings -> Team's list: this computer's global servers, each with its tick; a ticked server that is gone stays listed so it can be unticked. */
  private async teamMcpView(): Promise<{
    readonly servers: readonly { readonly name: string; readonly tools: number; readonly connected: boolean; readonly shared: boolean }[];
    readonly hub: string | null;
    readonly problem: string | null;
  }> {
    const reg = await this.mcpOwn();
    const shared = this.teamMcp.shared();
    const names = new Set([...(reg?.connected ?? []), ...(reg?.failed ?? []).map((f) => f.name), ...shared]);
    const hub = currentHubTarget(lookupKey);
    return {
      servers: [...names].sort().map((name) => ({
        name,
        tools: reg?.tools.filter((t) => t.server === name).length ?? 0,
        connected: reg?.connected.includes(name) ?? false,
        shared: shared.has(name),
      })),
      hub: hub === null ? null : new URL(hub.url).host,
      problem: this.teamMcpOffer?.problem ?? null,
    };
  }

  /** Whether the built-in browser is offered, and why not when it is not. */
  browserStatus(): ReturnType<BrowserManager['status']> {
    return this.browsers.status();
  }

  /** A look at a session's browser for the panel; see BrowserManager.peek. */
  browserPeek(sessionId: string): ReturnType<BrowserManager['peek']> {
    return this.browsers.peek(sessionId);
  }

  /** What MCP offers, and which servers refused to start -- as the given person may see it. */
  async mcpStatus(owner = true): Promise<{
    readonly connected: readonly string[];
    readonly failed: readonly { readonly name: string; readonly why: string }[];
    readonly tools: number;
  } | null> {
    const full = await this.mcpRegistry();
    const reg = full === null ? null : full.visibleTo(owner);
    return reg === null ? null : { connected: reg.connected, failed: reg.failed, tools: reg.tools.length };
  }

  /**
   * Every provider this build knows, whether or not it is usable.
   *
   * Absent providers are listed with the reason rather than omitted: a name
   * missing from the UI reads as "unsupported", when the truth is almost always
   * "no key under that name" -- which the owner can fix in a minute if told.
   */
  providerStatus(): {
    readonly available: readonly string[];
    readonly cooling: readonly { id: string; why: string }[];
    /** Sign-ins refused where a provider's work runs: the panel keeps these on screen until a real answer ends them. */
    readonly loginAlerts: readonly {
      id: string;
      label: string;
      place: string;
      since: number;
      why: string;
      /** Its work goes on from this computer meanwhile. */
      fallback: boolean;
      /** Not an outage: the hub's long-lived sign-in still works and ends in this many days (30 or fewer). */
      expiresInDays?: number;
    }[];
    readonly all: readonly {
      id: string;
      label: string;
      /** What actually runs -- `effectiveModel`, not necessarily what was typed. */
      model: string;
      /** The typed id, when it was a small model and something else runs instead. */
      replaced?: string;
      state: 'ready' | 'cooling' | 'no-key';
      check: AvailabilityCheck;
      recoveryModel: string;
      recoveryPlace: string;
      /** What each login of this provider last really did, per machine (login-watch.ts); empty until a real call. */
      logins: readonly LoginFact[];
      /** Where a new step runs NOW: `local` while the hub waits for a sign-in and this computer's Claude does the work. */
      runsOn: string;
      /** Claude on a hub: its long-lived sign-in there (when it ends, its start check), or null for an ordinary login. Absent elsewhere. */
      hubSignIn?: HubLongLived | null;
      why: string;
      keyNames: readonly string[];
      /** Which store answered for the key, so a stale env value is visible. */
      keySource: 'store' | 'env' | null;
      /** True when the operator's overlay changed this provider. */
      custom: boolean;
    }[];
    /** Entries in providers.json that could not be used, and why. */
    readonly problems: readonly { where: string; why: string }[];
    /** Why the credential store is unusable, or null when it is fine. */
    readonly keyStore: string | null;
  } {
    const eligible = new Set(this.router.eligible([]).map((p) => p.id));
    const cooling = new Map(this.router.status().map((c) => [c.providerId, c]));
    const effective = this.registry.effective();
    const custom = new Set(effective.overridden);
    // When the store is broken, a provider whose key lives only there looks
    // exactly like one nobody ever configured -- and the advice "save one in
    // Settings" is the single thing that cannot work right now. Naming the cause
    // on the provider row is what ties the two halves of the panel together.
    const storeDown = this.keys.reason();

    const all = effective.providers.map((cfg) => {
      const cool = cooling.get(cfg.id) ?? this.router.rejectedAccess.get(cfg.id);
      const avail = availability(cfg);
      const state: 'ready' | 'cooling' | 'no-key' =
        cool !== undefined ? 'cooling' : cfg.wire === 'cli' && !avail.ok ? 'no-key' : eligible.has(cfg.id) ? 'ready' : 'no-key';
      const runs = effectiveModel(cfg);
      return {
        id: cfg.id,
        label: cfg.label,
        model: runs,
        recoveryModel: cool?.model ?? runs,
        recoveryPlace: cool?.place ?? this.recoveryPlace(cfg),
        logins: loginWatch.of(cfg.id),
        runsOn: this.runsAt(cfg),
        ...(cfg.cli === 'claude' && this.recoveryPlace(cfg) !== LOCAL && this.hubSignIn !== undefined ? { hubSignIn: this.hubSignIn } : {}),
        ...(runs !== cfg.model ? { replaced: cfg.model } : {}),
        state,
        why:
          state === 'cooling'
            ? (cool?.why ?? '')
            : state === 'no-key'
              ? !avail.ok && cfg.wire !== 'cli' && KEY_FUNDED.has(cfg.id) && storeDown !== null
                ? `no key: the credential store is unavailable (${storeDown}), so a saved key cannot be read`
                : avail.ok
                  ? 'available but not loaded -- restart the daemon to pick it up'
                  : avail.why
              : '',
        check: cfg.wire === 'cli' && cfg.cli !== undefined ? cliAvailability.check(cfg.cli) : { kind: 'none' as const },
        keyNames: cfg.keyEnv,
        keySource: resolveKeySource(cfg),
        custom: custom.has(cfg.id),
      };
    });

    return {
      available: [...eligible].filter((id) => !all.some((p) => p.id === id && p.state !== 'ready')),
      cooling: [...cooling].map(([id, c]) => ({ id, why: c.why })),
      loginAlerts: effective.providers.flatMap((cfg) => {
        const outages = this.loginPlaces(cfg).flatMap((place) => {
          const f = loginWatch.get(cfg.id, place);
          return f !== undefined && !f.ok
            ? [{ id: cfg.id, label: cfg.label, place, since: f.since, why: f.why ?? '', fallback: place !== LOCAL && this.fallsBack(cfg) }]
            : [];
        });
        if (outages.length > 0) return outages;
        const days = cfg.cli === 'claude' && this.recoveryPlace(cfg) !== LOCAL ? daysLeft(this.hubSignIn?.expiresAt ?? null) : null;
        return days === null || days > 30 ? [] : [{ id: cfg.id, label: cfg.label, place: this.recoveryPlace(cfg), since: Date.now(), why: '', fallback: false, expiresInDays: days }];
      }),
      all,
      problems: [
        ...effective.problems.map((p) => ({ where: p.where, why: p.why })),
        // A small model typed into Settings is replaced, and SAID to be: the
        // panel lists problems in red, so the substitution is never silent.
        ...effective.providers
          .filter((cfg) => effectiveModel(cfg) !== cfg.model)
          .map((cfg) => ({
            where: `provider ${cfg.id}`,
            why: `${cfg.model} is a small (Haiku-class) model and does no work here; ${effectiveModel(cfg)} runs instead`,
          })),
      ],
      // Reported so the typed-key feature can say it is unavailable rather than
      // silently refusing every save.
      keyStore: this.keys.reason(),
    };
  }

  /** Whether the desktop switch is on for this session, right now. */
  private desktopActive(sessionId: string): boolean {
    return this.desktopUntil.has(sessionId);
  }

  /**
   * Whether this session's worker has its hands on the screen right now: the
   * switch is on, it has clicked or typed during this turn, and the turn is
   * still running.
   */
  private handsLive(sessionId: string): boolean {
    // Shell-driven input first, and regardless of the turn or the switch: the
    // process it started may still be about to click.
    if ((this.scriptedHandsUntil.get(sessionId) ?? 0) > (this.opts.scriptedHandsClock ?? Date.now)()) return true;
    return this.desktopTouched.has(sessionId) && this.busy.has(sessionId) && this.desktopActive(sessionId);
  }

  /**
   * Whether ANY worker has its hands on the screen. The mouse is one mouse: a
   * worker clicking unattended in one session can open another session's page
   * and press its Allow or its Desktop button. So the guards against a worker
   * approving itself are machine-wide, not per session -- and they hold only
   * while a worker is actually clicking, because a worker that is not running
   * cannot press anything.
   */
  private anyHandsLive(): boolean {
    for (const s of new Set([...this.desktopTouched, ...this.scriptedHandsUntil.keys()])) if (this.handsLive(s)) return true;
    return false;
  }

  /** Mirror the switch into memory. */
  private armDesktop(sessionId: string, on: boolean): void {
    if (on) this.desktopUntil.set(sessionId, Infinity);
    else this.desktopUntil.delete(sessionId);
  }

  /**
   * Turn the switch off: in memory FIRST, then the record, then the broadcast.
   *
   * Off must take effect even when it cannot be written -- failing the other
   * way leaves a worker clicking unattended while the owner believes they
   * stopped it. But an unwritten off does NOT last: with on as the default, a
   * restart reads the session as on again. So the failure is returned, said
   * in the log, and broadcast as `persisted: false`, for the page to say
   * "off until a restart" rather than plain off.
   */
  private async desktopOff(sessionId: string, reason: 'manual' | 'expired' | 'trail-failed'): Promise<{ persisted: boolean; error?: string }> {
    this.desktopKnown.add(sessionId);
    this.armDesktop(sessionId, false);
    try {
      await this.store.append(sessionId, { t: 'desktop', at: new Date().toISOString(), on: false, reason });
    } catch (e) {
      const error = `off (${reason}) could not be saved, so it lasts only until Senka restarts -- ${String(e)}`;
      console.error(`desktop switch: ${error} [${sessionId}]`);
      this.broadcast(sessionId, { type: 'desktop', on: false, until: null, reason, persisted: false, error });
      return { persisted: false, error };
    }
    this.broadcast(sessionId, { type: 'desktop', on: false, until: null, reason });
    return { persisted: true };
  }

  /**
   * Bring memory in line with the log, once per session.
   *
   * Re-reads the log itself rather than trusting a snapshot taken earlier, and
   * checks `desktopKnown` AFTER the read: the route may have run while this
   * awaited, and its answer is newer than anything read here.
   */
  private async hydrateDesktop(sessionId: string): Promise<void> {
    if (this.desktopKnown.has(sessionId)) return;
    let fresh: SessionSnapshot | null = null;
    let unreadable: unknown;
    try {
      fresh = await this.store.load(sessionId);
    } catch (e) {
      unreadable = e;
    }
    if (this.desktopKnown.has(sessionId)) return;
    if (unreadable !== undefined || fresh === null) {
      // A log that cannot be read leaves the switch off: on by default is a
      // reading of the log, never a guess made without it. Not marked known,
      // so the next turn reads again; said, so the page does not show on.
      console.error(`desktop switch: log unreadable for ${sessionId}, off for now -- ${String(unreadable ?? 'no such session')}`);
      this.armDesktop(sessionId, false);
      if (unreadable !== undefined) this.broadcast(sessionId, { type: 'desktop', on: false, until: null, reason: 'unreadable' });
      return;
    }
    this.desktopKnown.add(sessionId);
    this.armDesktop(sessionId, fresh.desktopOn !== false);
  }

  /**
   * The trail of one desktop action taken under the switch.
   *
   * Each picture is saved on its own, so a failed image loses that image and
   * not the record of what was done. If the RECORD cannot be written, the
   * switch goes off: the trail is what stands in for asking, and unattended
   * clicks with no trail are exactly what the switch promised not to be.
   */
  private async recordDesktopAction(sessionId: string, e: DesktopAuditEntry): Promise<void> {
    const problems: string[] = [];
    const save = async (b64: string | undefined, name: string): Promise<string | undefined> => {
      if (b64 === undefined) return undefined;
      try {
        return (await storeImage(this.opts.stateRoot, sessionId, { mime: 'image/png', bytes: Buffer.from(b64, 'base64'), name })).id;
      } catch (err) {
        problems.push(`${name}: ${String(err)}`);
        return undefined;
      }
    };
    const before = await save(e.before, `${e.tool}-before.png`);
    const after = await save(e.after, `${e.tool}-after.png`);
    try {
      await this.store.append(sessionId, {
        t: 'desktop-action',
        at: new Date().toISOString(),
        tool: e.tool,
        input: e.input,
        ok: e.ok,
        detail: problems.length === 0 ? e.detail : `${e.detail} [screenshots not saved: ${problems.join('; ')}]`,
        ...(before !== undefined ? { before } : {}),
        ...(after !== undefined ? { after } : {}),
      });
    } catch (err) {
      console.error(`desktop trail: not recorded for ${sessionId}, switch turned off -- ${String(err)}`);
      await this.desktopOff(sessionId, 'trail-failed');
      throw err;
    }
    if (problems.length > 0) console.error(`desktop trail: ${sessionId} -- ${problems.join('; ')}`);
    this.broadcast(sessionId, { type: 'desktop-action', tool: e.tool, ok: e.ok, detail: e.detail });
  }

  /** Retired providers in the panel's vocabulary: key NAMES, never values. */
  private retiredForPanel(): { id: string; label: string; model: string; keyNames: readonly string[] }[] {
    return this.registry
      .effective()
      .retired.map((r) => ({ id: r.id, label: r.label, model: r.model, keyNames: r.keyEnv }));
  }

  /**
   * Whether git lists `dir` as a worktree of the repository at `origin`.
   *
   * The one source that can say a folder belongs to this repository: a
   * worker can create any folder, but only `git worktree add` makes git list
   * it. Compared case- and slash-insensitively on Windows, where git prints
   * `C:/Users/...` and Node resolves `C:\Users\...`.
   */
  /**
   * The worktrees git lists for the repository at `origin`, main checkout
   * first (git always prints it first). Null when git could not answer.
   *
   * The one source that can say a folder belongs to this repository: a
   * worker can create any folder, but only `git worktree add` makes git list
   * it. Paths are normalised case- and slash-insensitively on Windows, where
   * git prints `C:/Users/...` and Node resolves `C:\Users\...`.
   */
  private worktrees(origin: string): Promise<{ path: string; branch: string | null }[] | null> {
    return new Promise((res) => {
      execFile(gitBin(), ['-C', origin, 'worktree', 'list', '--porcelain'], { windowsHide: true, timeout: 15_000 }, (err, stdout) => {
        if (err !== null) return res(null);
        const out: { path: string; branch: string | null }[] = [];
        for (const block of stdout.split(/\r?\n\r?\n/)) {
          const lines = block.split(/\r?\n/);
          const wt = lines.find((l) => l.startsWith('worktree '));
          if (wt === undefined) continue;
          const br = lines.find((l) => l.startsWith('branch '));
          out.push({ path: normPath(wt.slice('worktree '.length).trim()), branch: br === undefined ? null : br.slice('branch '.length).trim() });
        }
        res(out);
      });
    });
  }

  /**
   * Record a move git confirms, and make it where the session works from the
   * next call.
   *
   * "Git lists it" is not enough on its own: git lists EVERY worktree,
   * the shared main checkout first, then the preview and other sessions'. A
   * `git worktree add <existing folder> -b x; true` exits 0 and names a
   * listed folder -- which would move this session into someone else's. So
   * the folder must be NEW since this session last looked, on the branch the
   * command named, and never the main checkout.
   */
  private async acceptMove(p: PendingMove, at: string): Promise<void> {
    try {
      const snap = await this.store.load(p.sessionId);
      if (snap === null) return;
      const base = p.ran ?? this.workRoots.get(p.sessionId) ?? snap.workDir;
      // Kept as spelled for storage; compared normalised.
      const abs = isAbsolute(p.dir) ? resolve(p.dir) : resolve(base, p.dir);
      const dir = normPath(abs);
      const listed = await this.worktrees(snap.workDir);
      const known = this.knownWorktrees.get(p.sessionId);
      const entry = listed?.find((w) => w.path === dir);
      const why =
        listed === null
          ? 'git could not list the worktrees'
          : entry === undefined
            ? 'git does not list it for this repository'
            : entry === listed[0] || dir === normPath(snap.workDir)
              ? 'it is the main checkout'
              : known === undefined || known.has(dir)
                ? 'it existed before this command -- it is not the one this session made'
                : entry.branch !== `refs/heads/${p.branch}`
                  ? `it is on ${entry.branch ?? 'no branch'}, not ${p.branch}`
                  : null;
      if (why !== null) {
        this.broadcast(p.sessionId, {
          type: 'error',
          detail: `not moving into ${dir}: ${why}. The session keeps working in ${base}.`,
        });
        return;
      }
      this.workRoots.set(p.sessionId, abs);
      if (listed !== null) this.knownWorktrees.set(p.sessionId, new Set(listed.map((w) => w.path)));
      await this.store.append(p.sessionId, { t: 'moved', at, workDir: abs, branch: p.branch });
    } catch (e) {
      // Said, not swallowed: a move that silently did not take leaves the
      // worker writing in a folder it believes it left.
      this.broadcast(p.sessionId, { type: 'error', detail: `the move into a worktree was not recorded: ${String(e)}` });
    }
  }

  /**
   * Before the first change a turn makes: when the session is still in the
   * repository's MAIN checkout and other sessions' uncommitted files are there,
   * make it its own worktree and move it in. Answers a note for the model, or
   * null when nothing moved.
   *
   * Until 2026-09-26 this was a notice only (scope-guard.ts): the model was
   * told to make a worktree and usually did not. Measured 2026-09-25: a session
   * worked for an hour in the shared Senka checkout while another session
   * edited, committed and switched branches under it, and every measurement
   * of "what this turn did" came back holding the other session's work.
   *
   * Asked at the first WRITE, not at the start of the turn: a question or a
   * plan reads and never writes, and a worktree per question is clutter.
   * Once per turn; a turn that found nothing to do asks again next turn.
   */
  private isolateBeforeWrite(sessionId: string, snap: SessionSnapshot): Promise<string | null> {
    const asked = this.isolating.get(sessionId);
    // Only the first write of the turn carries the note.
    if (asked !== undefined) return asked.then(() => null, () => null);
    const p = this.isolate(sessionId, snap);
    this.isolating.set(sessionId, p);
    // A failure is not remembered: the next write asks again (and says again
    // that it failed) rather than going quietly into the shared checkout.
    p.catch(() => {
      if (this.isolating.get(sessionId) === p) this.isolating.delete(sessionId);
    });
    return p;
  }

  /**
   * A worktree and branch of the session's own, from `start`, recorded as a move
   * BEFORE the folder is used (isolate, and a conversation copy that starts
   * from the commit its message saw). An unrecorded move is undone.
   */
  private async addSessionWorktree(sessionId: string, workDir: string, top: string, start: string, choice?: AnswerPick): Promise<{ dir: string; branch: string; startSha: string }> {
    const git = (args: readonly string[]): Promise<string> =>
      new Promise((ok, fail) => {
        execFile(gitBin(), ['-C', top, ...args], { windowsHide: true, timeout: 60_000 }, (err, stdout, stderr) =>
          err === null ? ok(stdout) : fail(new Error(`git ${args.join(' ')}: ${String(stderr || err.message).trim()}`)),
        );
      });
    const base = `session-${sessionId.slice(0, 8)}`;
    const parent = join(dirname(top), `${basename(top)}-wt`);
    let slug = base;
    for (let n = 2; existsSync(join(parent, slug)) || (await git(['branch', '--list', `wip/${slug}`])).trim() !== ''; n++) {
      slug = `${base}-${n}`;
    }
    const dir = join(parent, slug);
    const branch = `wip/${slug}`;
    await git(['worktree', 'add', dir, '-b', branch, start]);
    // Display only: the worktree exists already; a missing sha is said, not dropped.
    const startSha = (await git(['rev-parse', '--short', branch]).catch(() => '')).trim() || 'sha not measured';

    // Recorded exactly like a move git confirmed (acceptMove): the record a
    // reload reads FIRST, then the folder the loop resolves every later call
    // against. The other order could leave the session writing in a worktree
    // its log does not know about -- and back in the origin after a restart.
    try {
      await this.store.append(sessionId, { t: 'moved', at: new Date().toISOString(), workDir: dir, branch, ...(choice === undefined ? {} : { choice }) });
    } catch (e) {
      await git(['worktree', 'remove', '--force', dir]).catch(() => undefined);
      await git(['branch', '-D', branch]).catch(() => undefined);
      throw new Error(`the move was not recorded, so it was undone: ${String(e)}`);
    }
    this.workRoots.set(sessionId, dir);
    const listed = await this.worktrees(workDir);
    if (listed !== null) this.knownWorktrees.set(sessionId, new Set(listed.map((w) => w.path)));
    return { dir, branch, startSha };
  }

  private async isolate(sessionId: string, snap: SessionSnapshot, force = false): Promise<string | null> {
    const here = this.workRoots.get(sessionId) ?? snap.workDir;
    // Already somewhere of its own.
    if (normPath(here) !== normPath(snap.workDir)) return null;
    // Null only outside a repository, where there is no checkout to share. Git
    // FAILING throws, and the loop says so to the owner and the model.
    // `force`: a task about to split needs a branch of its own for its subtasks' commits.
    const facts = await measureScope(here);
    if (facts === null || !facts.mainCheckout || (!force && facts.dirty.length === 0 && snap.contract === undefined)) return null;
    // An earlier turn of this session already wrote HERE: moving now would
    // split its work across two folders. The notice stays its only guard.
    // Only writes since the last move count: writes made in a worktree the
    // session has since left (Repair brings a session home when that worktree
    // was deleted) were not made here, and counting them kept such a session
    // in the shared checkout for good.
    if (writtenSinceLastMove(snap.records)) return null;
    const top = await checkoutTop(here);
    if (top === null) return null;

    // From the integration branch's tip, not the shared checkout's HEAD: that
    // HEAD stays wherever it was left (sessionStartPoint).
    const { start, why } = await sessionStartPoint(top);
    const { dir, branch, startSha } = await this.addSessionWorktree(sessionId, snap.workDir, top, start);
    const from = start === 'HEAD'
      ? `the shared checkout's HEAD (${startSha})${why === null ? '' : ` -- NOT the integration branch, because ${why}; this base may be stale`}`
      : `${start} (${startSha})`;
    const reason = facts.dirty.length > 0
      ? `the shared checkout holds ${facts.dirty.length} uncommitted file(s) of other sessions`
      : 'every work session gets its own folder before its first write';
    const said = `moved into its own worktree ${dir} (branch ${branch}, from ${from}): ${reason}`;
    this.broadcast(sessionId, { type: 'tool', provider: 'senka', detail: said, toolName: 'isolate' });
    return [
      `NOTE FROM SENKA: before this change, the session was moved into its own worktree ${dir} on branch ${branch}, starting from ${from},`,
      `because ${reason}.`,
      start === 'HEAD' ? '' : 'Files may differ from what was read in the shared checkout; re-read a file before editing it.',
      `Relative paths, the shell and this call now resolve there. ${this.installDeps(sessionId, dir)}`,
    ].filter((s) => s !== '').join(' ');
  }

  /**
   * The `delegate` tool's executor for one session: read, write and box
   * sub-tasks on whichever provider is up. Shared by an ordinary turn and by
   * every Scatter/Fan out worker -- a worker without sub-agents was one of the
   * three reasons Scatter was not used (2026-10-12).
   */
  private delegateFor(
    sessionId: string,
    env: {
      readonly mcp: McpRegistry | null;
      /** The turn's prompt for a box CLI, taken before the supervisor's direction. */
      readonly boxSystem: string;
      /** A read delegate's writes are this turn's work (a fan-out worker's are measured in its worktree). */
      readonly touched: Set<string>;
      readonly recallSet?: DelegateOptions['recall'];
      readonly webResearchTools?: DelegateOptions['webResearch'];
      readonly skills?: DelegateOptions['skills'];
    },
  ): NonNullable<LoopOptions['delegateTo']> {
    const { mcp, boxSystem, touched, recallSet, webResearchTools } = env;
    return async (task, ctx, wanted, mode, boxCli, tier) => {
          const up = this.router.eligible([]);
          if (up.length === 0) return { report: '[no provider is available for a sub-task]' };

          // A named agent, when the model asked for one BY NAME.
          //
          // A name matching nothing is REPORTED rather than quietly run as a
          // general delegate: the caller asked for a specific job description,
          // and handing back an anonymous worker's answer with no sign of the
          // substitution is a report that reads as the agent's own.
          let agent: Agent | undefined;
          if (wanted !== undefined && wanted.trim() !== '') {
            const found = findAgent(this.agents, wanted);
            if (found === null) {
              return {
                report:
                  `[there is no agent called "${wanted}". Available: ` +
                  `${this.agents.map((a) => a.name).join(', ') || 'none'}]`,
              };
            }
            agent = found;
          }

          // The agent's preferred model is a HINT. With no key, or while
          // cooling, the work goes to whoever is up rather than failing: the
          // instructions are the substance of an agent and they travel.
          const preferred = agent?.model !== undefined ? up.find((p) => p.id === agent?.model) : undefined;
          const pick = pickProvider(task, up.map((p) => p.id), this.balanceArg());
          const base = preferred ?? up.find((p) => p.id === pick.provider) ?? up[0];
          if (base === undefined) return { report: '[no provider is available for a sub-task]' };
          // Tuned by the SUB-TASK's own class: a lookup delegated from a hard
          // run is a lookup, and runs on the main model at low depth.
          // The caller may only LOWER the sub-task to standard (tier "standard"), never raise it.
          const subKlass: TaskClass = tier === 'standard' && CLASS_ORDER.indexOf(pick.klass) > CLASS_ORDER.indexOf('standard') ? 'standard' : pick.klass;
          const subRung = this.effortStageNow().stage === 'baseline' ? BASELINE_PLAN[subKlass] : rungFor(subKlass, { planShaped: subKlass === pick.klass && pick.planShaped === true });
          const subTuning = this.tunerFor(subKlass, subRung)(base.id);
          const worker = subTuning != null && base.at !== undefined ? base.at(subTuning) : base;

          this.broadcast(sessionId, {
            type: 'delegate-start',
            provider: worker.id,
            task: task.slice(0, 200),
            ...(agent !== undefined ? { agent: agent.name } : {}),
            // Said out loud when the preferred model was NOT available, so an
            // answer that reads oddly can be traced to the model that gave it
            // rather than blamed on the agent's instructions.
            ...(agent?.model !== undefined && preferred === undefined
              ? { note: `${agent.model} is not available; ran on ${worker.id}` }
              : {}),
          });

          const r =
            mode === 'box'
              ? // A write delegate whose executor is a vendor CLI in a box: same
                // worktree, proof, commit-by-name and adopt; only who edits the
                // files differs. A box that could not run is the delegate's
                // FAILURE, never "it changed nothing" -- and never a run of the
                // CLI with its tools outside the box.
                await (async () => {
                  if (!boxEnabled(process.env, this.opts.stateRoot)) return { report: 'the box is not switched on (it needs the file state/box-on, or SENKA_BOX=1, and a vendor credential)', steps: 0, ok: false };
                  // Built NOW, not when the turn started: the Codex login is re-read
                  // (Codex rewrites it when it renews), and an expired one is said.
                  const found = boxCredentialFor(boxCli, process.env, this.opts.stateRoot);
                  if (found === null) {
                    const why = boxCli === 'codex' ? (existsSync(join(this.opts.stateRoot, 'box-codex')) || process.env['SENKA_BOX_CODEX'] === '1' ? readCodexLogin().why : 'Codex is not switched on for the box (state/box-codex)') : boxCli === 'kimi' || boxCli === 'deepseek' ? `it is not switched on for the box (state/box-${boxCli}) or its key is missing` : 'no usable credential for it';
                    return { report: `the box cannot run ${boxCli ?? 'any CLI'} now: ${why}`, steps: 0, ok: false };
                  }
                  const progress = (d: string): void => this.broadcast(sessionId, { type: 'delegate-progress', n: 0, provider: 'box', event: 'box', detail: d.slice(0, 300) });
                  // A Codex login about to expire: the HOST's Codex renews it (one
                  // small request), never Senka itself -- a refresh can rotate the
                  // refresh token the owner's own Codex depends on.
                  const renewed = await renewCodexLoginIfDue(found, { onStart: progress });
                  if (renewed.cred === null) return { report: `the box cannot run codex now: ${renewed.why}`, steps: 0, ok: false };
                  if (renewed.note !== null) progress(renewed.note);
                  const cred = renewed.cred;
                  let boxWhy: string | null = null;
                  // The MCP door: only the tools the owner opened with boxTools,
                  // each call through THIS session's gate -- but with NONE of the
                  // session's earlier approvals and no auto-approve: an `ask`
                  // from a box always fails fast. Opened inside the try, closed
                  // in its finally: the token never outlives the run, whatever throws.
                  let door: ReturnType<BoxDoors['open']> | null = null;
                  let doorLine = '';
                  const r = await (async () => {
                    try {
                      let doorForBox: BoxDoor | undefined;
                      const own = this.opts.mcpOwnConfigPath;
                      // The same door for both CLIs (box-runner.ts: for Codex the MCP
                      // client is a url server in the head, the door on the head-only net).
                      if (mcp === null) doorLine = '\n[box MCP: not offered -- this session has no MCP registry]';
                      else if (own === undefined) doorLine = "\n[box MCP: not offered -- Senka's own config/mcp.json is not configured, so no boxTools]";
                      else {
                        const policy = await readBoxTools(own);
                        if (policy.size === 0) doorLine = '\n[box MCP: not offered -- no server has boxTools in config/mcp.json]';
                        else {
                          // A server still connecting would leave the box with no
                          // tools; give the opened ones the same first wait a turn gets.
                          const until = Date.now() + MCP_FIRST_WAIT_MS;
                          while (!mcp.tools.some((t) => boxToolAllowed(policy, t)) && Date.now() < until) await new Promise((res) => setTimeout(res, 250));
                          const boxCtx: PolicyContext = { ...ctx, approved: new Set<string>(), autoApprove: false, desktopAuto: () => false };
                          door = this.boxDoors.open({ registry: mcp, policy, call: async (name, input) => redactResult(await runMcp(name, input, boxCtx, mcp)) });
                          if (door.tools.length === 0) {
                            const down = [...policy.keys()].filter((s) => !mcp.connected.includes(s));
                            doorLine = `\n[box MCP: not offered -- no boxTools tool is available${down.length > 0 ? ` (not connected: ${down.join(', ')})` : ''}]`;
                          } else {
                            const addr = this.boxDoorAddress(door);
                            if (typeof addr === 'string') doorLine = `\n[box MCP: not offered -- ${addr}]`;
                            else doorForBox = addr;
                          }
                        }
                      }
                      if (doorLine !== '') progress(doorLine.trim());
                      const boxRun = boxDelegateRun({
                        credential: cred,
                        stateDir: join(this.opts.stateRoot, 'boxes'),
                        onEvent: progress,
                        ...(doorForBox !== undefined ? { door: doorForBox } : {}),
                        ...(this.opts.boxRunner !== undefined ? { runner: this.opts.boxRunner } : {}),
                      });
                      return await writeDelegateAsReport({
                    sessionId,
                    registry: this.delegateBranches,
                    parentCtx: ctx,
                    provider: worker,
                    // The turn's prompt -- rules, project rules, vault, owner
                    // context -- appended to the CLI's own, taken BEFORE the
                    // supervisor's DIRECTION: that is for the main worker
                    // (measured 2026-10-03: a box read it and reported "no
                    // delegate tool exists in this box"). TODO -255.
                    system: boxSystem,
                    task,
                    shouldStop: () => this.cancelled.has(sessionId),
                    run: async (o) => {
                      const d = await boxRun(o);
                      if (d.ok === false) boxWhy = d.report;
                      return d;
                    },
                    onEvent: (n, e) => this.broadcast(sessionId, { type: 'delegate-progress', n, provider: 'box', event: e.type, detail: e.detail.slice(0, 300) }),
                      });
                    } finally {
                      const d = door as ReturnType<BoxDoors['open']> | null;
                      if (d !== null) {
                        const calls = d.close();
                        if (doorLine === '') doorLine = doorSummary(calls, d.tools.length);
                      }
                    }
                  })();
                  return boxWhy !== null
                    ? { report: `the box did not run: ${boxWhy}${doorLine}`, steps: r.steps, ok: false }
                    : { ...r, report: `${r.report}${doorLine}` };
                })()
              : mode === 'write'
              ? // Its own worktree and branch; its progress streamed labelled by
                // its number. Its files are not this turn's `touched` -- they are
                // in another folder until `adopt` brings them here.
                await writeDelegateAsReport({
                  sessionId,
                  registry: this.delegateBranches,
                  parentCtx: ctx,
                  provider: worker,
                  system: this.opts.system,
                  task,
                  ...(agent !== undefined ? { agent } : {}),
                  ...(mcp !== null ? { mcp } : {}),
                  ...(recallSet !== undefined ? { recall: recallSet } : {}),
                  shouldStop: () => this.cancelled.has(sessionId),
                  onEvent: (n, e) => this.broadcast(sessionId, { type: 'delegate-progress', n, provider: worker.id, event: e.type, detail: e.detail.slice(0, 300) }),
                })
              : await delegate({
            provider: worker,
            ctx,
            system: this.opts.system,
            task,
            ...(agent !== undefined ? { agent } : {}),
            ...(mcp !== null ? { mcp } : {}),
            ...(recallSet !== undefined ? { recall: recallSet } : {}),
            ...(webResearchTools !== undefined ? { webResearch: webResearchTools } : {}),
            ...(env.skills !== undefined ? { skills: env.skills } : {}),
            shouldStop: () => this.cancelled.has(sessionId),
            // A sub-task's writes are this turn's work, and reviewed as such.
            onTouched: (paths) => {
              for (const p of paths) touched.add(p);
            },
          });

          if (r.usage !== undefined && (r.usage.inputTokens > 0 || r.usage.outputTokens > 0)) {
            const priced = priceOf(r.usage.model, r.usage, worker.id);
            this.ledger.add(sessionId, priced);
            this.broadcast(sessionId, {
              type: 'cost',
              provider: worker.id,
              model: r.usage.model,
              input: r.usage.inputTokens,
              output: r.usage.outputTokens,
              usd: priced.usd,
              sessionTotal: this.ledger.forSession(sessionId),
            });
          }

          this.broadcast(sessionId, { type: 'delegate-done', provider: worker.id, steps: r.steps });
          return { report: r.report, ...(r.ok === false ? { ok: false } : {}) };
    };
  }

  /**
   * Starts the dependency install of a fresh session worktree at once, as a
   * background process the worker can bg_wait on. Measured 2026-10-23: the
   * first proof in a fresh worktree failed only because tsc was not installed,
   * and the fix round that followed cost a whole proof. Installed, never
   * linked: a junction to the main checkout's node_modules is deleted with it
   * by `git worktree remove --force` (merge-resolve.ts), and an `npm ci` run
   * in the worktree would wipe the shared copy. Returns the sentence for the model.
   */
  private installDeps(sessionId: string, dir: string): string {
    const not = 'Dependencies (node_modules and the like) are NOT installed in it yet; install them before running the proof if the repository needs them.';
    // Not a Node repository: other ecosystems still install by hand, as before.
    if (!existsSync(join(dir, 'package.json'))) return not;
    if (existsSync(join(dir, 'node_modules'))) return '';
    const command = installCommand((f) => existsSync(join(dir, f)));
    const r = this.bg.start({ sessionId, command, cwd: dir, name: 'install dependencies' });
    if (!r.ok) return `${not} (Senka could not start the install: ${r.error})`;
    return `Senka started the dependency install there (${command}) as background process ${r.rec.id}; wait for it with bg_wait before running the proof or the tests.`;
  }

  /**
   * The session's work folder, and the worktrees that already exist, read
   * once from its log and from git.
   *
   * A recorded move counts only if git still lists that worktree, on the
   * recorded branch, and it is not the main checkout -- records written
   * before 2026-09-24 were noted on the request, so some name folders that
   * never came to exist, and a worktree may have been removed since.
   */
  private async hydrateWorkRoot(
    sessionId: string,
    snap: { workDir: string; movedTo?: { dir: string; branch: string }; repos?: readonly { dir: string }[] },
  ): Promise<void> {
    if (this.workRoots.has(sessionId)) return;
    const listed = await this.worktrees(snap.workDir);
    const moved = snap.movedTo;
    const dir = moved === undefined ? undefined : normPath(moved.dir);
    // The FOLDER decides, not the branch it was on when the move was written.
    // A worker may switch or rename the branch inside its own worktree; until
    // 2026-10-01 that made this check fail after the next restart, and the
    // session fell back -- silently -- to the shared main checkout on another
    // session's branch. Its writes were then refused in its own worktree, a
    // worker escaped with `cd`, the next one looked in the wrong folder, and an
    // auto-commit landed on that other branch.
    const there = moved === undefined || listed === null ? undefined : listed.find((w, i) => i > 0 && w.path === dir);
    // A session transferred to another repository (transfer route) lives in a worktree git lists under THAT repository, not this one.
    const transferred = moved !== undefined && (snap.repos ?? []).some((r) => normPath(r.dir) === dir);
    const ok = moved !== undefined && (there !== undefined || transferred) && dir !== normPath(snap.workDir);
    if (ok && there !== undefined && there.branch !== `refs/heads/${moved.branch}`) {
      console.error(
        `session ${sessionId}: its worktree ${moved.dir} is now on ${String(there.branch ?? 'a detached HEAD').replace(/^refs\/heads\//, '')}, not ${moved.branch} as recorded -- still its work folder`,
      );
    }
    if (this.workRoots.has(sessionId)) return;
    this.workRoots.set(sessionId, ok && moved !== undefined ? moved.dir : snap.workDir);
    // What already exists when the session starts looking is, by definition,
    // not something this session's next `worktree add` made.
    this.knownWorktrees.set(sessionId, new Set((listed ?? []).map((w) => w.path)));
  }

  /**
   * Repair's fix for a session whose folder was deleted (workspace-rot.ts,
   * TODO -321): a `moved` record into `dest`, written exactly like a move git
   * confirmed -- the record first, then the folder later calls resolve in.
   *
   * 'home' names the folder the session started in, which load() reads as no
   * move at all, so the session is a never-moved one again and isolate()
   * gives it a fresh worktree at its next write -- rather than the shared
   * checkout it would otherwise fall back to (the 2026-10-01 incident).
   */
  private async rehomeSession(sessionId: string, snap: SessionSnapshot, dest: Rehome): Promise<void> {
    if (this.busy.has(sessionId)) throw new Error(REHOME_BUSY);
    const dir = dest.how === 'home' ? snap.workDir : dest.dir;
    // The remembered folder was the fallback for the deleted one; forgotten
    // first, so even a record that fails to write leaves the next turn to
    // read the folder afresh (hydrateWorkRoot) rather than keep the fallback.
    this.workRoots.delete(sessionId);
    let branch = dest.branch;
    if (branch === null) {
      const named = await currentBranch(dir).catch((e: unknown) => {
        console.error(`session ${sessionId}: Repair could not read the branch of ${dir}: ${String(e)}`);
        return null;
      });
      // Not measured is written as such, never as a fact ('detached').
      branch = named === null || named === '' ? 'unknown' : named;
    }
    await this.store.append(sessionId, { t: 'moved', at: new Date().toISOString(), workDir: dir, branch });
    this.workRoots.set(sessionId, dir);
    // Whatever this session decided about isolating was about the old folder.
    this.isolating.delete(sessionId);
    const listed = await this.worktrees(snap.workDir);
    if (listed !== null) this.knownWorktrees.set(sessionId, new Set(listed.map((w) => w.path)));
  }

  /**
   * A transfer's reading half: the other repository's state (repo-request.ts
   * inspectRepo). Changes nothing there. The session's own repository is
   * refused -- the session is already in it.
   */
  private async inspectRepoFor(sessionId: string, snap: SessionSnapshot, path: string, why: string): Promise<RepoInspection> {
    const here = this.workRoots.get(sessionId) ?? snap.workDir;
    let own: string | undefined;
    try {
      const top = await repoRoot(here);
      if (top !== null) own = pathKey(top, here);
    } catch (e) {
      // Not knowing the session's own repository must not block the ask; the
      // worst case is a request for the folder the session is already in,
      // which then simply gets a second worktree beside it.
      console.error(`transfer: the session's own repository could not be named for ${here}: ${String(e)}`);
    }
    return inspectRepo(path, why, {
      base: here,
      sessionId,
      ...(own !== undefined ? { ownRepo: own } : {}),
      heldBy: (key) => this.sessionsHolding(key, sessionId),
    });
  }

  /**
   * Other sessions working in the repository with `key` (a path-key.ts key
   * of its main checkout): their folder, the worktree they moved into, or an
   * approved worktree lies in it or in its `<repo>-wt` sibling. Finished
   * sessions are not working. At most six are named -- the card has one line.
   */
  private async sessionsHolding(key: string, except: string): Promise<readonly string[]> {
    const sibling = `${key}-wt`;
    const titles: string[] = [];
    for (const { id } of await this.store.list()) {
      if (id === except) continue;
      const s = await this.store.load(id).catch((e: unknown) => {
        console.error(`transfer: session ${id} could not be read while looking for who holds ${key}: ${String(e)}`);
        return null;
      });
      if (s === null || s.done) continue;
      const folders = [s.movedTo?.dir ?? s.workDir, ...s.repos.map((r) => r.dir)].filter((f) => f !== '');
      const inIt = folders.some((f) => {
        const k = pathKey(f, s.workDir);
        return underKey(key, k) || underKey(sibling, k);
      });
      if (inIt || s.repos.some((r) => pathKey(r.repo, s.workDir) === key)) titles.push(`„${s.title}” (${id.slice(0, 8)})`);
      if (titles.length >= 6) break;
    }
    return titles;
  }

  /**
   * submit_merge with `repo`: the merge route of ANOTHER repository, named by
   * any folder of it, in any spelling (path-key.ts). A folder inside a
   * worktree this session's task already holds there (a transfer) takes that
   * worktree; any other folder is its own. Built by mqRouteFor exactly as the
   * session's own route is: the declared integration branch is read there,
   * the live guard applies, and the job goes in this daemon's queue under that
   * repository's identity. Since 2026-11-23 no approval names the repository
   * first (owner: "ograda samo na tajne").
   */
  private async mqRouteInRepo(sessionId: string, snap: SessionSnapshot, repo: string): Promise<MqFallback> {
    const here = this.workRoots.get(sessionId) ?? snap.workDir;
    const asked = pathKey(repo, here);
    const held = (this.repoRoots.get(sessionId) ?? snap.repos).find((g) => underKey(pathKey(g.dir, here), asked) || underKey(pathKey(g.repo, here), asked));
    const route = await this.mqRouteFor({ workDir: held?.dir ?? asked }, sessionId, snap.title ?? held?.branch ?? basename(asked));
    return route ?? { error: 'this machine has no mq.ps1 configured, so there is no merge route for that repository either' };
  }

  /**
   * The folders the picker offers: ONLY the ones the owner added by hand
   * (recent-repos.ts, newest first). Session `workDir`s are no longer mixed in
   * -- the owner asked for this on 2026-10-01, after every session worktree and
   * System32 showed up in the list. Adding a folder is `POST /api/repos`.
   */
  private async knownRepos(): Promise<string[]> {
    const typed = await typedRepos(this.opts.stateRoot);
    const seen = new Set<string>();
    const repos: string[] = [];
    for (const p of typed) {
      const t = p.trim();
      if (t === '' || seen.has(t)) continue;
      seen.add(t);
      repos.push(t);
    }
    return repos;
  }

  /**
   * When each session was last heard from (every event of its turn). A turn
   * whose process hung or whose tool never returns sends no event at all, so
   * the only trace of it is this clock standing still (QUIET_MS).
   */
  private readonly lastBeat = new Map<string, number>();

  private broadcast(sessionId: string, event: unknown): void {
    // The tasks above it too: a task waiting on its sub-sessions is not silent.
    const now = Date.now();
    for (let id: string | undefined = sessionId, hops = 0; id !== undefined && hops < 16; id = this.parentOf.get(id), hops++) this.lastBeat.set(id, now);
    const line = `data: ${JSON.stringify(event)}\n\n`;
    for (const l of this.listeners) {
      if (l.sessionId !== sessionId) continue;
      try {
        l.res.write(line);
      } catch {
        this.listeners.delete(l);
      }
    }
  }

  /**
   * Write one loop event to the session log.
   *
   * One function for both the ordinary turn and a fan-out worker, so the two can
   * never drift into recording the same thing differently -- they already did
   * once: fan-out broadcast every answer and stored none, and the log then said
   * "5 of 5 answered" about answers it could not show.
   *
   * What is stored is the STRUCTURED call, not the display string. `e.detail` is
   * truncated for the UI; a replay built from it would hand the model 200
   * characters of its own tool call and no way to pair the result.
   *
   * Fire-and-forget: a failed append must not abort the turn, but it is reported
   * rather than swallowed.
   */
  private persist(sessionId: string, e: LoopEvent, provider: string): Promise<void> {
    // A token count is for the live display. Stored, it would fall through to
    // the `result` branch below and replay to the model as a tool_result with
    // no call to pair with.
    if (e.type === 'usage') return Promise.resolve();

    const at = new Date().toISOString();

    // A plan event with no steps is a programming error, not a data case, and
    // `?? []` would turn it into a valid-looking empty plan on disk -- a
    // record that draws nothing, whose tool and result lines are both
    // suppressed, so the turn reads as one where the model never planned at
    // all. Refused and said out loud instead.
    if (e.type === 'plan' && (e.steps === undefined || e.steps.length === 0)) {
      this.broadcast(sessionId, { type: 'error', detail: 'a plan event carried no steps; nothing was stored' });
      return Promise.resolve();
    }

    // The plan as a page anyone can open (plan-doc.ts). After the empty-plan
    // guard above, so a refused plan never becomes a page; not awaited, so a
    // slow disk cannot hold the turn.
    if (e.type === 'plan' && e.steps !== undefined) this.queuePlanDoc(sessionId, e.steps);

    // 'done' carries the answer, so it is stored as one. A model that replies by
    // calling done() rather than emitting text must not have its answer filed as
    // a tool result nobody reads.
    const record =
      e.type === 'text' || e.type === 'done'
        ? { t: 'assistant' as const, at, provider, text: e.detail }
        : // The step list is its own record. Filed as a `result` it would be
          // replayed to the model as a tool_result with no tool_use to pair
          // with, and stored as prose it would be twelve copies of the same
          // five lines in a log meant to stay readable by eye.
          e.type === 'plan'
          ? { t: 'plan' as const, at, provider, steps: e.steps as NonNullable<typeof e.steps> }
          : e.type === 'tool'
          ? {
              t: 'tool' as const,
              at,
              provider,
              // The real name, not the first word of a truncated string.
              name: e.toolName ?? e.detail.split(' ')[0] ?? '',
              input: e.input ?? e.detail,
              ...(e.callId !== undefined ? { callId: e.callId } : {}),
              ...(e.signature !== undefined ? { signature: e.signature } : {}),
            }
          : {
              t: 'result' as const,
              at,
              ok: e.ok ?? !e.detail.startsWith('ERROR'),
              detail: e.full ?? e.detail,
              ...(e.callId !== undefined ? { callId: e.callId } : {}),
            };

    /**
     * A worktree the model just made is where its work now lives.
     *
     * Noticed rather than announced. The alternative was a tool the model calls
     * to report a move, and a tool is a thing a model can forget: measured
     * 2026-09-20 on the rename tool, 46 session logs held exactly ONE record,
     * and that one came from the panel's button rather than from any model.
     *
     * The command is already in front of us here, so the move is recorded from
     * what actually ran. Read from `git worktree add <path> -b <branch>` in
     * either order, which is the form the owner's own rules prescribe; anything
     * else is left alone rather than guessed at.
     *
     * Fire-and-forget beside the record above, for the same reason: a failed
     * append must not take the turn down.
     */
    //
    // Noted on the CALL, recorded on its RESULT. Until 2026-09-24 the move was
    // written when the command was requested, so a `git worktree add` that
    // failed still moved the session -- harmless while the move was only a
    // label, not now that it is where writes go. The pending note carries the
    // folder resolved against where the command ran; the result, if it
    // succeeded, is checked against git itself before anything moves.
    if (e.type === 'tool' && (e.toolName === 'bash' || e.toolName === 'shell') && e.callId !== undefined) {
      const cmd = typeof (e.input as { command?: unknown } | undefined)?.command === 'string'
        ? ((e.input as { command: string }).command)
        : '';
      const arg = String.raw`(?:"([^"]+)"|'([^']+)'|(\S+))`;
      const add = /git\s+worktree\s+add\s+([^;&|\n]*)/.exec(cmd);
      const named = new RegExp(String.raw`-[bB]\s+${arg}`).exec(add?.[1] ?? '');
      // The branch option is taken OUT before the folder is read, so
      // `add -b feat/x ../wt` yields ../wt rather than the branch name.
      const rest = (add?.[1] ?? '').replace(new RegExp(String.raw`-[bB]\s+${arg}`), ' ');
      const made = new RegExp(String.raw`^\s*(?:-\S+\s+)*${arg}`).exec(rest);
      const dir = made?.[1] ?? made?.[2] ?? made?.[3] ?? '';
      const branch = named?.[1] ?? named?.[2] ?? named?.[3] ?? '';
      if (dir !== '' && branch !== '') {
        // Resolved against where the command RAN -- the current work folder,
        // which after an earlier move is itself a worktree.
        const ran = this.workRoots.get(sessionId);
        this.pendingMoves.set(`${sessionId}:${e.callId}`, { sessionId, dir, branch, ...(ran !== undefined ? { ran } : {}) });
      }
    }
    if (e.type === 'result' && e.callId !== undefined && this.pendingMoves.has(`${sessionId}:${e.callId}`)) {
      const pend = this.pendingMoves.get(`${sessionId}:${e.callId}`);
      this.pendingMoves.delete(`${sessionId}:${e.callId}`);
      if (pend !== undefined && e.ok === true) {
        const settling = this.acceptMove(pend, at);
        this.movesInFlight.set(sessionId, settling);
        void settling.finally(() => {
          if (this.movesInFlight.get(sessionId) === settling) this.movesInFlight.delete(sessionId);
        });
      }
    }

    const images = record.t === 'result' && record.ok ? e.resultImages : undefined;
    const pending = images === undefined ? this.store.append(sessionId, record) : this.store.appendAfter(sessionId, async () => {
      const saved = await Promise.allSettled(images.map((image) => storeToolImage(this.opts.stateRoot, sessionId, image)));
      const toolImageIds = saved.flatMap((item) => item.status === 'fulfilled' ? [item.value.id] : []);
      const missing = saved.length - toolImageIds.length;
      if (missing > 0) {
        this.broadcast(sessionId, { type: 'error', detail: `${missing} tool image(s) could not be saved for session resume.` });
      }
      return { ...record, toolImageIds, ...(missing > 0 ? { toolImagesMissing: missing } : {}) };
    });
    const appended = pending.catch((err: unknown) => {
      this.broadcast(sessionId, { type: 'error', detail: `state write failed: ${String(err)}` });
    });
    // A render the app accepted (a job or an asset id), a folder it made, a job it finished:
    // mirror the session into the app's Copilot session now, not only when the turn ends
    // (app-mirror.ts). The app answers in text ("job_id: ..."), not only in JSON.
    if (record.t === 'result' && record.ok && /"(?:jobId|assetId|folder_id)"\s*:|^(?:job_id|asset_id): |"status":\s*"completed"/m.test(record.detail)) void appended.then(() => this.mirrorToApp(sessionId));
    return appended;
  }

  /**
   * A message for a session whose turn is running: queued, stored, shown.
   *
   * Queued FIRST, synchronously, before any await. Storing first would leave
   * a window in which the turn ends, finds the inbox empty and frees the
   * session -- and the message would then sit in an inbox nothing reads.
   */
  /** Pin (or, with null, unpin) the worker of a session, and tell every open panel. */
  private async setPick(sessionId: string, pick: ModelPick | null, by?: string): Promise<void> {
    await this.store.append(sessionId, {
      t: 'mode',
      at: new Date().toISOString(),
      pick,
      ...(by !== undefined && by !== 'owner' ? { by } : {}),
    });
    this.pickMidTurn.set(sessionId, pick);
    this.broadcast(sessionId, { type: 'pick', pick });
  }

  /** The creative switch (creative.ts), written by a person's `/creative on|off` or by creativeNow turning it off. */
  private async setCreative(sessionId: string, on: boolean, by?: string): Promise<void> {
    await this.store.append(sessionId, { t: 'mode', at: new Date().toISOString(), creative: on, ...(by !== undefined && by !== 'owner' ? { by } : {}) });
    this.broadcast(sessionId, { type: 'tool', provider: 'senka', detail: `creative work ${on ? 'on' : 'off'}${by === 'senka' ? '' : ` (${by ?? 'owner'})`}`, toolName: 'creative' });
  }

  /**
   * Whether this turn runs as creative work. Only while the switch is on AND
   * the folder holds no code proof: a folder that turned out to be code turns
   * the switch off, said in the log, so code is never left unreviewed.
   */
  private async creativeNow(sessionId: string, snap: SessionSnapshot, dir: string): Promise<boolean> {
    if (!snap.creative) return false;
    const proof = await findProof(dir).catch(() => ({ cmd: 'unreadable' }));
    if (proof === null) return true;
    await this.setCreative(sessionId, false, 'senka');
    await this.store
      .append(sessionId, { t: 'notice', at: new Date().toISOString(), source: 'creative', detail: `creative work turned off: ${dir} holds a code proof (${proof.cmd}), so review and tests apply` })
      .catch((e: unknown) => console.error(`session ${sessionId}: creative-off notice not stored -- ${String(e)}`));
    return false;
  }

  private async enqueue(
    sessionId: string,
    text: string,
    by: string | undefined,
    images: readonly { id: string; mime: string; bytes: number; name?: string }[] | undefined,
  ): Promise<void> {
    const at = new Date().toISOString();
    const pics = images !== undefined && images.length > 0 ? images : undefined;
    const q = this.inbox.get(sessionId) ?? [];
    q.push({ at, text, ...(by !== undefined ? { by } : {}), ...(pics !== undefined ? { images: pics } : {}) });
    this.inbox.set(sessionId, q);
    // Shown at once: on every tab of this session, and in a colleague's.
    this.broadcast(sessionId, {
      type: 'user',
      text,
      queued: true,
      ...(by !== undefined ? { by } : {}),
      ...(pics !== undefined ? { images: pics } : {}),
    });
    try {
      await this.store.append(sessionId, {
        t: 'user',
        at,
        text,
        midTurn: true,
        ...(by !== undefined ? { by } : {}),
        ...(pics !== undefined ? { images: pics } : {}),
      });
    } catch (e) {
      // The message still reaches the worker from the inbox; only the log
      // misses it, and that is said rather than hidden.
      this.broadcast(sessionId, { type: 'error', detail: `your message reaches the worker, but could not be written to the session log: ${String(e)}` });
    }
  }

  private async replayToolImages(sessionId: string, messages: readonly Message[]): Promise<readonly Message[]> {
    if (!messages.some((m) => m.toolImageIds !== undefined)) return messages;
    const ids = [...new Set([...messages].reverse().flatMap((m) => m.toolImageIds ?? []))];
    const loaded = await loadToolImages(this.opts.stateRoot, sessionId, ids);
    return messages.map((m) => {
      if (m.toolImageIds === undefined) return m;
      const { toolImageIds, toolImagesMissing, ...rest } = m;
      const images = toolImageIds.flatMap((id) => {
        const image = loaded.images.get(id);
        return image === undefined ? [] : [image];
      });
      const skipped = toolImageIds.filter((id) => loaded.skippedForBudget.has(id)).length;
      const missing = (toolImagesMissing ?? 0) + toolImageIds.length - images.length - skipped;
      const missingNote = missing > 0 ? `\n[${missing} tool image(s) not available in resumed context]` : '';
      const budgetNote = skipped > 0 ? `\n[${skipped} tool image(s) omitted for the replay budget; recover them with history${m.rec === undefined ? '' : ` at #${m.rec}`}]` : '';
      return {
        ...rest,
        ...(images.length > 0 ? { images } : {}),
        content: `${rest.content}${missingNote}${budgetNote}`,
      };
    });
  }

  /**
   * The running loop's `takeInbox`: everything queued so far, as user
   * messages with their pictures attached. Removed from the inbox only once
   * built, so a picture that fails to load leaves the messages queued for the
   * turn's end rather than lost.
   */
  private async takeInbox(sessionId: string): Promise<readonly Message[]> {
    const q = this.inbox.get(sessionId);
    if (q === undefined || q.length === 0) return [];
    const taken = q.slice();
    const ids = [...new Set(taken.flatMap((m) => (m.images ?? []).map((i) => i.id)))];
    const loaded = ids.length === 0 ? new Map<string, Attachment>() : await loadImages(this.opts.stateRoot, sessionId, ids);
    // Stop pressed while the pictures loaded dropped the queue (stop()): what
    // was dropped is not handed over after all.
    if (this.inbox.get(sessionId) !== q) return [];
    // Only what was taken: a message queued while the pictures loaded stays
    // for the next step.
    q.splice(0, taken.length);
    if (q.length === 0) this.inbox.delete(sessionId);
    const heard = this.heardMidTurn.get(sessionId) ?? [];
    for (const m of taken) heard.push(wordsOf(m));
    this.heardMidTurn.set(sessionId, heard);
    return taken.map((m) => {
      const pics = (m.images ?? []).flatMap((i) => {
        const a = loaded.get(i.id);
        return a === undefined ? [] : [a];
      });
      const who = m.by !== undefined && m.by !== 'owner' ? ` (from ${m.by})` : '';
      return {
        role: 'user' as const,
        content: `[New message${who}, sent while you were working -- read it and take it into account, then carry on]\n${m.text}`,
        human: true as const,
        ...(pics.length > 0 ? { images: pics } : {}),
      };
    });
  }

  /**
   * Run what is still queued as a turn of its own, when the session is free.
   * While a send() turn holds the session this waits for that turn's end,
   * which calls it again; behind any other holder it retries on a timer.
   */
  private flushInbox(sessionId: string): void {
    const q = this.inbox.get(sessionId);
    if (q === undefined || q.length === 0) return;
    if (this.busy.has(sessionId)) {
      // A send() turn empties the inbox itself, at a step or at its end. Any
      // other holder (a fan-out, a rewind, a desktop action) never will: look
      // again shortly, or the message would sit in an inbox nothing reads.
      if (!this.turns.has(sessionId)) setTimeout(() => this.flushInbox(sessionId), 1000).unref();
      return;
    }
    this.inbox.delete(sessionId);
    const findings = this.unaddressedFindings.get(sessionId);
    this.unaddressedFindings.delete(sessionId);
    const said = q.map((m) => m.text).join('\n\n');
    const text = findings === undefined ? said : `${said}\n\n${findings}`;
    const images = q.flatMap((m) => m.images ?? []);
    const last = q[q.length - 1]!;
    // Synchronous up to its first await, so the session is claimed in this tick.
    void this.send(sessionId, text, undefined, last.by, images.length > 0 ? images : undefined, undefined, undefined, undefined, q.map((m) => m.at)).catch(
      (e: unknown) => {
        console.error(`inbox: queued message(s) for ${sessionId} did not start a turn: ${String(e)}`);
        this.broadcast(sessionId, { type: 'error', detail: `your message sent while the worker ran did not start a turn: ${String(e)} -- send it again` });
      },
    );
  }

  async send(...args: Parameters<Daemon['runTurn']>): Promise<void> {
    const [sessionId] = args;
    const completion = this.turnCompletions.get(sessionId) ?? { active: 0, generation: 0 };
    this.turnCompletions.set(sessionId, completion);
    completion.active++;
    try {
      await this.runTurn(...args);
    } finally {
      completion.active--;
      this.checkTurnCompletion(sessionId);
    }
  }

  private async runTurn(
    sessionId: string,
    text: string,
    prefer?: string,
    by?: string,
    images?: readonly { id: string; mime: string; bytes: number; name?: string }[],
    /**
     * Set only by the supervisor's own fix round: the class is already known
     * (it must not be re-guessed from the fix instructions, which read very
     * differently from the original task) and so is the direction.
     */
    fixRound?: FixRound,
    /**
     * `commit` for a turn started by commitTurn -- by the button or by
     * auto-commit. Such a turn never triggers auto-commit at its own end:
     * the guard is the kind of turn, not its text, which a later edit to the
     * instruction could silently stop matching.
     *
     * `copilot` for a turn the Copilot bridge runs for the owner's app chat. A
     * person is waiting on a chat bubble: measured 2026-09-28, such turns were
     * classed `frontier` by their long brief and took 49 s-3.8 min (13-22 s of
     * supervisor gate, then the slowest model at max effort). So the class is
     * fixed at `light` (the fast model, low effort -- never a small model), no
     * Laya, no judges, no supervisor, no escalation; and none of the owner's
     * list tools (TODO, journal, auto-memory), which a Copilot answer has no
     * business writing -- one wrote a false TODO entry the same day.
     */
    kind?: 'commit' | 'copilot',
    /**
     * "Popravi ga" (fix-it.ts): the class the FAILED turn ran at. Its recovery
     * brief reads nothing like the task it continues, so classifying the brief
     * could drop a frontier task to a lighter tier. A floor, not a ceiling:
     * judges and escalation may still raise it.
     */
    klassFloor?: TaskClass,
    /**
     * Set only by flushInbox: this turn runs messages that were sent while the
     * previous turn ran and are ALREADY in the transcript (as `midTurn` user
     * records, by their `at`). Not written again, and left out of the history
     * this turn is handed, since `text` carries them as the new message.
     */
    queuedAts?: readonly string[],
    /**
     * Plan item 3.5/3.2: the person this Copilot turn answers, taken from the
     * app's verified claim -- never from the message text. Given and not the
     * owner: the turn is refused the owner's MCP tools (its registry is the
     * non-owner's, which the owner's servers mark themselves out of) and the
     * shell (policy's `shell: false`). Absent -- today always, the app sends
     * no such field yet -- nothing changes.
     */
    actor?: { readonly actorUserId?: string; readonly generator?: string; readonly model?: string; readonly models?: readonly string[]; readonly threadId?: string; readonly shown?: string; readonly mediaUrls?: readonly string[]; readonly ownerTexts?: readonly string[]; readonly spendConfirmed?: boolean; readonly files?: readonly string[] },
    /**
     * Called once the message is in the transcript and the turn has begun --
     * the point after which the sender has nothing left to wait for. The
     * panel's `/send` answers here instead of at the turn's end (see the
     * route's `detach`). Never called for a turn that failed before it.
     * Given the `at` of the turn's user record, which names this turn later.
     */
    onAccepted?: (userAt: string) => void,
    /** A model selected for this message only; the next message returns to Auto. */
    preferredModel?: string,
    /** Reasoning depth for that model, this message only. */
    preferredEffort?: Effort,
  ): Promise<void> {
    /** A person asked for the reviewer on this turn (`/review`): in a creative session the only way it runs. */
    let reviewAsked = false;
    // "/model gpt [model-id] [message]" or "/model auto": pins the worker to this
    // session; the rest of the message, if any, runs at once with it.
    if (kind === undefined && fixRound === undefined && klassFloor === undefined && queuedAts === undefined) {
      // "/creative on|off" and "/review": a person's words only -- a proposal
      // nobody clicked, or a system turn, never switches anything.
      const creativeCmd = isPerson(by) ? parseCreativeCommand(text) : null;
      if (creativeCmd !== null) {
        await this.setCreative(sessionId, creativeCmd.on, by);
        if (creativeCmd.rest === '') return;
        text = creativeCmd.rest;
      }
      const reviewCmd = isPerson(by) ? parseReviewCommand(text) : null;
      if (reviewCmd !== null) {
        reviewAsked = true;
        text = reviewCmd.rest === '' ? REVIEW_TASK : reviewCmd.rest;
      }
      const cmd = parseModelCommand(text);
      if (cmd !== null) {
        await this.setPick(sessionId, cmd.pick, by);
        if (cmd.rest === '') return;
        text = cmd.rest;
        prefer = cmd.pick?.provider;
        preferredModel = cmd.pick?.model;
        preferredEffort = undefined;
      }
    }
    // An ask-all run waiting on its workers' questions: this message answers them.
    if (this.askAllWaiting.has(sessionId) && !this.busy.has(sessionId) && kind === undefined && fixRound === undefined && klassFloor === undefined && queuedAts === undefined) {
      await this.answerAskAll(sessionId, text, by, onAccepted);
      return;
    }
    // Claimed BEFORE the first await. Checking and then awaiting leaves a window
    // in which a second message passes the same check, and both turns then write
    // to one transcript.
    if (this.busy.has(sessionId)) {
      // An ordinary message to a session whose own turn is running joins that
      // turn instead of being refused. Everything Senka starts by itself (a
      // fix round, a commit, a flush) still needs a free session.
      if (this.turns.has(sessionId) && fixRound === undefined && kind === undefined && klassFloor === undefined && queuedAts === undefined) {
        await this.enqueue(sessionId, text, by, images);
        return;
      }
      throw new Error('this session is already running a turn');
    }
    // A draining restart takes no new turn, or its deadline is never kept. What
    // continues work already under way (a fix round, a commit, a queued flush) still runs.
    if (this.restartTimer !== undefined && kind !== 'commit' && fixRound === undefined && klassFloor === undefined && queuedAts === undefined) {
      throw new Error('Senka is restarting to load new code: no new turn starts until it is back (within a few minutes) -- send the message again then');
    }
    this.busy.add(sessionId);
    this.turns.add(sessionId);
    const completion = this.turnCompletions.get(sessionId)!;
    if (by !== AUTO_COMMIT_BY) {
      completion.generation++;
      delete completion.ready;
    }
    const generation = completion.generation;
    const began = new Date().toISOString();
    let ready: TurnCompletion['ready'];
    this.heardMidTurn.delete(sessionId);
    /** Where the preparation's time goes, printed once before the model is called (stall-probe.ts). */
    const prep = new StepClock();
    const prepSince = this.stallProbe?.time();
    /** A fix round the supervisor asked for, started once this turn has let go of the session. */
    /** `prefer`: the vendor the person named, so the fix is done by the same one. */
    let followUp: { text: string; fixRound: NonNullable<typeof fixRound>; prefer?: string } | null = null;
    let stopped = false;
    /**
     * The supervisor's gate, when one was asked, and how to end it. The gate
     * runs beside the work (see gateAsked); it is SETTLED before the turn's
     * outcome is written, so its record -- a direction or UNAVAILABLE -- always
     * lands inside this turn, never in the next one, and its cost is on this
     * turn's meter. `end` makes a gate still thinking give up at once.
     */
    const gateRun: { asked: Promise<string | null> | null; ended: boolean; why: string } = { asked: null, ended: false, why: '' };
    const settleGate = async (why: string): Promise<void> => {
      if (gateRun.asked === null) return;
      gateRun.ended = true;
      gateRun.why = why;
      await gateRun.asked;
    };
    /** A worker finished this turn -- the only kind of turn that can leave work to commit. */
    let finished = false;
    /** A run that ended NOT done but left files of its own on disk -- named, never committed. */
    let unfinished: { provider: string; status: string; branch: string | null; files: number; names: readonly string[] } | null = null;

    let snap;
    try {
      snap = await this.store.load(sessionId);
      if (snap === null) throw new Error(`no such session: ${sessionId}`);
      // Its worktree deleted since the move: a turn would fall back to the
      // shared checkout (hydrateWorkRoot) and write -- and commit from its own
      // shell -- on whatever branch another session has there (2026-10-01).
      // Refused with the way out until Repair has given it a folder.
      const lost = lostFolder(snap);
      if (lost !== null) throw new Error(lostFolderSays(lost));
    } catch (e) {
      this.busy.delete(sessionId);
      this.turns.delete(sessionId);
      // Anything queued in the meantime is not stranded behind a turn that
      // never started.
      this.flushInbox(sessionId);
      throw e;
    }
    // Every turn in a Copilot session IS a Copilot turn, however it was
    // started -- the panel's send, a flushed inbox, senka_send over MCP, a
    // resume. Decided by the session's folder in code, not by the caller:
    // measured 2026-10-08, one ordinary turn there grew to 77 bash calls and
    // 600k-token turns. The tool allow-list follows the kind (copilot-tools.ts).
    // Except the owner's daily-digest session: it sits under the same folder, but it
    // is where room skills are approved and published (room_review), which an
    // ordinary turn is offered and a copilot turn is not.
    if (kind !== 'copilot' && isCopilotWorkDir(this.opts.stateRoot, snap.workDir) && !(isRoomDigestDir(this.opts.stateRoot, snap.workDir) && isOwner(by ?? 'owner', this.people))) kind = 'copilot';
    // Creative work (creative.ts): a person's turn or a fix round only, never a
    // commit or Copilot turn. A check that throws means the full checks run.
    const creative =
      kind === undefined
        ? await this.creativeNow(sessionId, snap, this.workRoots.get(sessionId) ?? snap.movedTo?.dir ?? snap.workDir).catch((e: unknown) => {
            console.error(`session ${sessionId}: creative check failed, the full checks run -- ${String(e)}`);
            return false;
          })
        : false;
    // A flush turn's messages are already stored; its history is the
    // conversation up to them, and `text` is them as the new message.
    if (queuedAts !== undefined && queuedAts.length > 0) {
      const ats = new Set(queuedAts);
      snap = { ...snap, records: snap.records.filter((r) => !(r.t === 'user' && r.midTurn === true && ats.has(r.at))) };
    }

    /**
     * The step list this turn takes over, when it continues the last turn's
     * task with a possibly different worker: a "Popravi ga" fix (its brief
     * starts with FIX_MARK, the same mark fix-it.ts counts attempts by --
     * klassFloor is not it, being absent whenever the failed turn recorded no
     * class) or the supervisor's fix round. Read from the log as
     * it stood BEFORE this turn's brief is written below -- after it, the last
     * turn would no longer be the last. A handover INSIDE a turn is the
     * router's (router.ts `lastPlan`).
     */
    const resume = kind === undefined && fixRound === undefined ? resumeRoute(text, snap.records) : { text };
    const routeFloor = resume.floor === undefined ? klassFloor : highest(resume.floor, klassFloor);
    const continues = fixRound !== undefined || resume.continuing === true || text.startsWith(FIX_MARK);
    const execution = kind === undefined && snap.planOnly !== true
      ? approvedPlanFor(snap.records, text, continues || text.startsWith(APPROVAL_NUDGE))
      : null;
    const executionTask = execution === null ? null : [
      'Carry out the approved work below. Treat the latest message as input to this work and carry on through the remaining steps and verification. Keep the scope of the approved proposal.',
      execution.brief,
      'Latest message:',
      text,
    ].join('\n\n');
    const routeText = executionTask ?? resume.text;

    // Loop on: an open list also carries into the owner's next message, so a plan survives a stop between phases.
    const takenPlan: Plan | null = execution !== null
      ? execution.plan
      : continues || (kind !== 'commit' && snap.loop && lastTurnOutcome(snap.records)?.plan === undefined) ? openPlanOfLastTurn(pickedRecords(snap.records)) : null;

    // A cancel from a previous turn must not stop this one before it starts.
    this.cancelled.delete(sessionId);
    // "Must it leave the shared checkout?" is asked afresh each turn.
    this.isolating.delete(sessionId);
    // Kept: it names this turn for its rewind checkpoints (checkpoints.ts).
    // A flush turn is named by its first queued message, which IS its start.
    const userAt = queuedAts?.[0] ?? new Date().toISOString();
    try {
      // A flush turn's messages were stored and shown when they were sent.
      if (queuedAts === undefined) {
        const shown = actor?.shown !== undefined ? { shown: actor.shown } : {};
        await this.store.append(sessionId, {
          t: 'user',
          at: userAt,
          text,
          ...(execution !== null ? { approvedPlanAt: execution.at } : {}),
          ...(by !== undefined ? { by } : {}),
          ...(images !== undefined && images.length > 0 ? { images } : {}),
          ...shown,
        });
        this.broadcast(sessionId, {
          type: 'user',
          text,
          ...(by !== undefined ? { by } : {}),
          ...(images !== undefined && images.length > 0 ? { images } : {}),
          ...shown,
        });
      } else {
        // The turn's start, in the log: its messages sit before the previous
        // turn's outcome, so without this a daemon dying now would leave the
        // session looking finished (state.ts unfinished, closeInterrupted).
        await this.store.append(sessionId, {
          t: 'flush', at: new Date().toISOString(), ats: queuedAts,
          ...(execution !== null ? { approvedPlanAt: execution.at } : {}),
        });
        this.broadcast(sessionId, { type: 'queued-turn', count: queuedAts.length });
      }
      prep.mark('load+user');
      onAccepted?.(userAt);

      /**
       * The stall pushes: at most one "may be stuck" and one "was stopped" per
       * turn. Two, not one: a phone that only ever says "may be stuck" cannot
       * tell a session still circling from one the check already ended.
       */
      let stallNoticePushed = false;
      let stallStopPushed = false;
      // A background process is not probed per call (agent-loop probeShell),
      // so it may write unseen: never "changed no files" (reviewPlan).
      let startedBackground = false;
      let copilotToolSeen = false;
      // An app tool was called in this session before: it works with the app, whatever this message says.
      let appUsed = false;
      const toolCalls = new Map<string, string>();
      const roomUrls = new Set(actor?.mediaUrls ?? []);
      const roomIds = new Set<string>();
      const copilotServer = this.opts.copilotBridge?.names.mcpServer;
      const copilotPrefix = copilotServer ? `mcp__${copilotServer}__` : '';
      const appTool = (tool: string | undefined): boolean => copilotPrefix !== '' && tool?.startsWith(copilotPrefix) === true;
      const rememberRefs = (tool: string | undefined, answer: string): void => {
        if (tool !== 'copilot_log' && !appTool(tool)) return;
        for (const url of mediaLinks(answer)) roomUrls.add(url);
        for (const id of answer.match(/\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/gi) ?? []) roomIds.add(id.toLowerCase());
      };
      for (const r of snap.records) {
        if (r.t === 'tool' && appTool(r.name)) appUsed = true;
        if (r.t === 'tool' && r.callId !== undefined) toolCalls.set(r.callId, r.name);
        if (r.t === 'result' && r.callId !== undefined) {
          if (r.ok) rememberRefs(toolCalls.get(r.callId), r.detail);
          toolCalls.delete(r.callId);
        }
      }
      toolCalls.clear();
      const onEvent = (e: LoopEvent): void => {
        if (e.type === 'tool') {
          if (e.toolName === 'bg_start') startedBackground = true;
          if (appTool(e.toolName)) copilotToolSeen = true;
          if (e.callId !== undefined && e.toolName !== undefined) toolCalls.set(e.callId, e.toolName);
        }
        if (e.type === 'result' && e.callId !== undefined) {
          const tool = toolCalls.get(e.callId);
          toolCalls.delete(e.callId);
          if (e.ok === true) rememberRefs(tool, e.full ?? e.detail);
          if (e.ok === false && (tool === 'bash' || tool === 'powershell' || tool?.startsWith('mcp__'))) {
            const limitMs = commandTimeoutMs(e.detail);
            if (limitMs !== null) {
              const kind = tool.startsWith('mcp__') ? 'remote-timeout' : 'timeout';
              void this.track(() => this.noteInterruption(sessionId, kind, { limitMs, detail: tool }));
            }
          }
        }
        // The usage record is never stored (a stored token count replays as a
        // broken tool exchange), so the model id it carries would be invisible
        // after a reload. Broadcast it separately, live only.
        if (e.type === 'usage' && e.model !== undefined) {
          this.broadcast(sessionId, { type: 'usage-model', provider: e.provider, model: e.model });
        }
        // The stall check's notice or its verdict (agent-loop.ts): the owner
        // keeps several unwatched sessions, and a stuck one otherwise sits
        // until someone happens to look. Its nudges (`tool` events) are the
        // model's business and push nothing.
        if (e.type === 'error' && e.toolName === 'stall-check') {
          // The verdict's wording is fixed by stall-guard.ts.
          const ended = e.detail.startsWith('Ended by the stall check');
          if (ended && !stallStopPushed) {
            stallStopPushed = true;
            void this.track(() => this.notifyOwner(sessionId, 'stall-stopped', e.detail));
          } else if (!ended && !stallNoticePushed) {
            stallNoticePushed = true;
            void this.track(() => this.notifyOwner(sessionId, 'stalled', e.detail));
          }
        }
        const { resultImages: _internalImages, ...display } = e;
        this.broadcast(sessionId, display);
        void this.persist(sessionId, e, e.provider);
      };

      /**
       * Laya's opinion on how demanding this is, asked NOW so it runs while the
       * context pack and the tool servers load -- measured 0.8 to 3 s a call,
       * which would otherwise sit in front of every turn. Capped at LAYA_WAIT_MS
       * where it is awaited; a late or failed answer is simply no opinion.
       * Guarded HERE, not only inside LayaShadow: a rejection would otherwise
       * escape the race and fail the turn, and one that lands after the turn
       * already failed would be an unhandled rejection that kills the daemon.
       */
      const layaAsked: Promise<{ answer: LayaAnswer; latencyMs: number }> | null = (() => {
        const shadow = this.opts.layaShadow;
        if (shadow?.decide === undefined || fixRound !== undefined || kind === 'copilot') return null;
        const failed = (e: unknown) => ({ answer: { error: `internal: ${String(e)}` } as LayaAnswer, latencyMs: 0 });
        try {
          return shadow.decide(routeText).catch(failed);
        } catch (e) {
          return Promise.resolve(failed(e));
        }
      })();

      /**
       * The judges (judges.ts): real models asked the class, started NOW beside
       * Laya for the same reason. Measured 2.1-8.7 s an answer, so this is the
       * wait a turn actually feels; each judge is capped on its own clock and
       * the whole ask is raced against Stop. Never rejects: whatever goes wrong
       * comes back as votes that say why, and is shown on the task strip.
       */
      // Asked on a named model too: naming a model picks WHO works, never how
      // demanding the task is (owner's call, 2026-09-26).
      const judgeWait = this.opts.judgeWaitMs ?? JUDGE_WAIT_MS;
      // Who is left out and why, drawn muted on the strip (never an empty row).
      const judgeRoster: { readonly picks: readonly SupervisorPick[]; readonly skipped: readonly JudgeVote[] } =
        fixRound !== undefined
          ? { picks: [], skipped: JUDGE_IDS.map((id) => ({ id, error: 'not asked on a fix round', ms: 0, skipped: true })) }
          : kind === 'copilot'
            ? { picks: [], skipped: JUDGE_IDS.map((id) => ({ id, error: 'not asked on a Copilot turn (fixed fast class)', ms: 0, skipped: true })) }
          : judgeWait <= 0
            ? { picks: [], skipped: JUDGE_IDS.map((id) => ({ id, error: 'switched off (SENKA_JUDGES=0)', ms: 0, skipped: true })) }
            : // Asked on a keyword-frontier request too: the council may lower it.
              this.judgePicks(JUDGE_IDS);
      const judgePicks = judgeRoster.picks;
      const judgesAsked: Promise<JudgeVote[]> | null = (() => {
        if (judgePicks.length === 0) return null;
        const failed = (e: unknown): JudgeVote[] => {
          console.error(`judges: ${String(e)}`);
          return judgePicks.map((p) => ({ id: p.provider.id, model: p.tuning.model, error: `internal: ${String(e)}`, ms: 0 }));
        };
        // Stop aborts the ask directly rather than abandoning it: a judge that
        // already answered keeps its vote and its tokens (they are billed
        // either way), and only the ones still running come back "stopped".
        const ctl = new AbortController();
        const poll = setInterval(() => {
          if (this.cancelled.has(sessionId)) ctl.abort();
        }, 250);
        poll.unref?.();
        try {
          return askJudges(judgePicks, routeText, { timeoutMs: judgeWait, signal: ctl.signal, quorum: JUDGE_QUORUM, context: judgeContext(pickedRecords(snap.records), routeText) })
            .catch(failed)
            .finally(() => clearInterval(poll));
        } catch (e) {
          clearInterval(poll);
          return Promise.resolve(failed(e));
        }
      })();

      // A session nobody has named yet gets a name asked for NOW, in the
      // background (auto-name.ts) -- not at the end of the turn, because the
      // worker that stalls is exactly the one that never names. Never on a fix
      // round, a commit turn or a Copilot chat: those are not a session's start.
      if (
        fixRound === undefined && kind === undefined && process.env['SENKA_AUTO_NAME'] !== '0' &&
        !hasRename(snap.records) && !this.autoNaming.has(sessionId)
      ) {
        this.autoNaming.add(sessionId);
        const request = requestFor(snap.records, text);
        void this.track(() => this.autoName(sessionId, request, turnPerson(by, snap.records)));
      }

      // All loader CPU and filesystem work belongs to the persistent worker.
      // Only small session facts cross in; no transcript or live daemon object.
      const contextStarted = performance.now();
      // In the Copilot room: a Copilot turn, or a session whose folder is the
      // room's (the digest; one made before turns said their kind).
      const inRoom = kind === 'copilot' || isCopilotWorkDir(this.opts.stateRoot, snap.workDir);
      const prepared = await this.contextService.prepare({
        options: {
          stateRoot: this.opts.stateRoot,
          ...(this.opts.knowledge === undefined ? {} : { knowledge: this.opts.knowledge }),
          ...(this.opts.skills === undefined ? {} : { skills: this.opts.skills }),
          ...(this.opts.claudeProjectsDir === undefined ? {} : { claudeProjectsDir: this.opts.claudeProjectsDir }),
          // For a Copilot session's memory folder (plan item 1.4); the bridge's product name, never a path.
          ...(this.opts.copilotBridge === undefined ? {} : { copilotProduct: this.opts.copilotBridge.names.product }),
          // The room's skills, kit and team hub -- also for the digest session,
          // which must read (and write over) the TEAM's versions, not the kit's.
          ...(inRoom ? { roomSkillDirs: this.roomSkillDirs() } : {}),
          vault: process.env['SENKA_JOURNAL'] === '0' ? null : this.opts.vaultDir ?? null,
          ...(process.env['SENKA_JOURNAL'] !== '0' && this.opts.vaultDir === undefined && this.opts.providers === undefined
            ? { vaultDefault: join(homedir(), 'Documents', 'Obsidian', 'Vault') } : {}),
          vaultOff: vaultNotesOff(process.env['SENKA_JOURNAL'], this.opts.vaultDir, this.opts.providers !== undefined),
        },
        snap: {
          id: snap.id, workDir: snap.workDir,
          ...(snap.movedTo === undefined ? {} : { movedTo: snap.movedTo }),
          ...(snap.playbookId === undefined ? {} : { playbookId: snap.playbookId }),
          ...(snap.playbookPath === undefined ? {} : { playbookPath: snap.playbookPath }),
          ...(snap.playbookBrief === undefined ? {} : { playbookBrief: snap.playbookBrief }),
          ...(snap.playbookSkills === undefined ? {} : { playbookSkills: snap.playbookSkills }),
          ...(snap.playbookMemories === undefined ? {} : { playbookMemories: snap.playbookMemories }),
          ...(snap.playbookParams === undefined ? {} : { playbookParams: snap.playbookParams }),
          ...(snap.playbookResult === undefined ? {} : { playbookResult: snap.playbookResult }),
        },
        text, system: this.opts.system, firstTurn: !snap.records.some((r) => r.t === 'outcome'),
        // The Copilot room (TODO -354): said by the turn's kind, never guessed from its folder.
        ...(kind === 'copilot' ? { copilot: { ...(actor?.generator === undefined ? {} : { generator: actor.generator }), ...(actor?.model === undefined ? {} : { model: actor.model }), ...(actor?.models === undefined ? {} : { models: actor.models }) } } : {}),
      });
      const contextWorkerMs = Math.round(performance.now() - contextStarted);
      let system = prepared.system;
      const { skillIndex } = prepared;
      // A room turn reads only the room's skills, both through `skill` and
      // through `recall` (the engine already built them from the room alone;
      // this is the second lock): the owner's procedure library is not a chat
      // answer's business. The memories stay -- they are the product's own.
      const product = this.opts.copilotBridge?.names.product;
      const recallSet =
        inRoom && prepared.recallSet !== undefined
          ? { ...prepared.recallSet, skills: copilotSkills(product, prepared.recallSet.skills) }
          : prepared.recallSet;
      const turnSkills = skillIndex === null ? null : inRoom ? copilotSkills(product, skillIndex.entries) : skillIndex.entries;
      if (prepared.context !== null) {
        const pack = prepared.context;
        // Kept for this turn's outcome: which instructions applied, with their sources (turn-context.ts).
        this.turnRules.set(sessionId, { blocks: pack.ruleBlocks ?? [], warnings: pack.warnings });
        this.broadcast(sessionId, {
          type: 'context', skills: pack.loadedSkills, memories: pack.loadedMemories,
          bytes: pack.bytes, warnings: pack.warnings.filter((w) => PANEL_WARNING.test(w)),
        });
      }
      if (prepared.skillError !== undefined) this.broadcast(sessionId, { type: 'error', detail: prepared.skillError });

      // The owner's context hooks (hooks.ts): session-start on the first turn,
      // prompt-submit on every one. Appended after everything built above, so
      // they land past the prompt-cache boundary and cost only their own
      // bytes. Run here, on the daemon, rather than in the context worker:
      // they are other processes with their own timeouts, and the worker's
      // deadline must not be spent waiting on them.
      // Never in the room (a Copilot turn, the digest session): the hooks are
      // the owner's coding context (vault map, scope guard).
      if (!inRoom && this.hooks.some((h) => h.event === 'session-start' || h.event === 'prompt-submit')) {
        const firstTurn = !snap.records.some((r) => r.t === 'outcome');
        const added = await contextFromHooks(this.hooks, firstTurn ? ['session-start', 'prompt-submit'] : ['prompt-submit'], {
          workDir: this.workRoots.get(sessionId) ?? snap.workDir,
          sessionId,
          prompt: text,
        });
        system = appendVolatile(system, added.text);
        for (const f of added.failures) this.broadcast(sessionId, { type: 'error', detail: f });
        prep.mark('context-hooks');
      }

      // `web_search` / `research`: offered to owner AND non-owner sessions --
      // both only read the public web -- when a key is configured. A fresh cap
      // per TURN, not per session, so a long-running session is not silently
      // throttled by searches spent minutes or days ago (research.ts docs).
      const webResearchTools =
        webResearchUnavailableWhy() !== null
          ? undefined
          : (() => {
              this.searchBudgets.set(sessionId, new SessionBudget());
              const budget = this.searchBudgets.get(sessionId) as SessionBudget;
              // Key-billed Gemini usage (research/voice/tts) is not on any
              // subscription: it is charged here under a provider id that is
              // NOT in SUBSCRIPTION_PROVIDERS, so it prices > 0 instead of
              // looking free (TODO -377). 'google-key' has no rate table row
              // itself; the MODEL carries the rate.
              // Perplexity reports its own bill (usage.cost.total_cost): that
              // is charged as-is under 'perplexity-key', never priced as Gemini.
              const charge = (usage: Usage | undefined, pplx?: { readonly usd?: number | undefined }) => {
                if (pplx === undefined && (usage === undefined || (usage.inputTokens === 0 && usage.outputTokens === 0))) return;
                const u: Usage = usage ?? { inputTokens: 0, outputTokens: 0 };
                const priced = pplx !== undefined
                  ? { ...u, provider: 'perplexity-key', model: PERPLEXITY_MODEL, usd: pplx.usd ?? null }
                  : priceOf(WEB_RESEARCH_MODEL, u, 'google-key');
                this.ledger.add(sessionId, priced);
                this.broadcast(sessionId, {
                  type: 'cost',
                  provider: priced.provider,
                  model: priced.model,
                  input: u.inputTokens,
                  output: u.outputTokens,
                  usd: priced.usd,
                  sessionTotal: this.ledger.forSession(sessionId),
                });
              };
              return {
                search: async (query: string, max?: number) => {
                  budget.spend();
                  const r = await webSearch(query, max);
                  charge(r.usage, r.backend === 'perplexity' ? { usd: r.usd } : undefined);
                  return r;
                },
                research: async (question: string, depth?: number) => {
                  const r = await research(question, depth, budget);
                  charge(r.usage);
                  if (r.perplexity !== undefined) charge(r.perplexity.usage, { usd: r.perplexity.usd });
                  return r;
                },
              };
            })();

      // Plan mode is said as well as enforced.
      //
      // The gate refuses regardless, but a worker that does not know it is in
      // plan mode spends its whole turn being refused, one tool at a time, and
      // finally reports that it could not do the work. Told first, it reads
      // what it needs and comes back with a proposal -- which is the point.
      // The saying is for usefulness; the gate is for truth.
      if (snap.planOnly) {
        system = `${system}\n\nPLAN MODE IS ON. You may read, list, search and fetch. Every tool that would change anything -- writing, editing, the shell, merges, other processes' tools -- is refused by the system, not by you, and asking again will not help. Read whatever you need to be sure, then call done with what you propose to do, which files it touches, and what could go wrong -- the proposal itself in done's \`plan\` argument, so it stands on the session's Plan page. The person applies it by leaving plan mode, not you.`;
      }

      prep.mark('context');
      // The browser reaches this machine and its LAN only in an owner's turn.
      const turnWho = turnPerson(by, snap.records);
      const browserPrivate = turnWho !== undefined && isOwner(turnWho, this.people);
      const browser = this.browsers.handle(sessionId, { privateNetwork: browserPrivate });
      // The language this person is answered in (reply-lang.ts). Not on a
      // Copilot turn: that reply goes to someone in the app, who has no Senka
      // profile, and the bridge's own "answer in the language the person wrote
      // in" is the right rule for them.
      const replyLang = kind === 'copilot' ? undefined : await this.replyLangOf(turnWho);
      // Plan item 3.5/3.2: a Copilot turn whose claim names a person who is
      // not the owner gets the NON-owner's view of the registry (the owner's
      // servers are marked ownerOnly, mcp.ts, and invisible on it) and no
      // shell (policy's `shell: false` in ctx below). The context from the
      // claim is the turn's either way. Absent today: the app sends no
      // actorUserId yet, so nothing changes for the owner's own chat.
      const notOwner = actor?.actorUserId !== undefined && !isOwner(actor.actorUserId, this.people);
      // Copilot work looks only in its own places, including when the binding could not be read.
      const copilotBinding = kind === 'copilot'
        ? null
        : await this.loadCopilotDispatchBindings().then(
            (m) => m[sessionId] ?? null,
            (e: unknown) => {
              console.error(`session ${sessionId}: Copilot bindings not read, reads are fenced -- ${String(e)}`);
              return 'unreadable' as const;
            },
          );
      const roomPlace = kind === 'copilot' ? (await this.loadCopilotPlaces()).map.get(sessionId) : undefined;
      const copilotWork = kind === 'copilot' || copilotBinding !== null || copilotRequest(text, this.opts.copilotBridge?.names.product);
      // A request written by the dispatching worker does not grant the room access.
      const ownerTexts = kind === 'copilot'
        ? actor?.ownerTexts ?? (notOwner ? [] : [actor?.shown ?? (actor === undefined ? text : '')])
        : (by === undefined || isOwner(by, this.people)) ? [text] : [];
      const ownerNamedPlace = (target: string): boolean => ownerNamedLookup(ownerTexts, target);
      for (const url of ownerTexts.flatMap(mediaLinks)) roomUrls.add(url);
      // The owner and the app account are one person (owner, 2026-11-22): the whole account is open to the owner's turn, and an
      // ordinary session of theirs is fenced from Senka's own storage and nothing else.
      const ownerTurn = !notOwner && (by === undefined || isOwner(by, this.people));
      const imageStore = join(this.opts.stateRoot, 'images');
      const readFence = kind !== 'commit' && (copilotWork || copilotServer !== undefined)
        ? {
            ...(ownerTurn
              ? {
                  // A room turn also reads what other people wrote (review comments, asset names) and can upload a file by its path:
                  // its files stay fenced and only the account opens. An ordinary session keeps just Senka's storage shut.
                  ...(kind !== 'copilot' ? { stateOnly: true } : {}),
                  appOpen: true,
                  // Its own places inside the state folder: what was pasted here, a room's work folder, the files Senka's door forwarded to this room turn.
                  own: [
                    dirname(imagePath(this.opts.stateRoot, sessionId, 'x')),
                    ...(isCopilotWorkDir(this.opts.stateRoot, snap.workDir) ? [snap.workDir] : []),
                    ...(actor?.files ?? []).filter((f) => !relative(imageStore, f).startsWith('..') && !isAbsolute(relative(imageStore, f))),
                  ],
                }
              : {}),
            active: () => copilotWork || copilotToolSeen || this.copilotDispatchBindings?.[sessionId] !== undefined,
            named: namedFolders(ownerTexts, homedir()),
            urls: roomUrls,
            canLookUp: (target: string, tool: string) => {
              const bare = appTool(tool) ? tool.slice(copilotPrefix.length) : '';
              if (bare === 'get_copilot_session' && target === (actor?.threadId ?? roomPlace?.threadId)) return true;
              const readsItem = ['get_asset', 'get_element', 'get_moodboard', 'get_review_comments', 'get_review_status', 'view_moodboard_item', 'check_job'].includes(bare);
              return (readsItem && roomIds.has(target.toLowerCase())) || ownerNamedPlace(target);
            },
            ...(roomPlace?.folderId !== undefined ? { roomProject: roomPlace.folderId } : {}),
            canSelectProject: (projectId: string) => {
              const current = this.copilotDispatchBindings?.[sessionId]?.projectId;
              return ownerTurn || current === projectId || ownerNamedPlace(projectId);
            },
            stateRoot: this.opts.stateRoot,
            ...(copilotServer !== undefined ? { server: copilotServer } : {}),
            ...(kind !== 'copilot' ? { downloads: await downloadsDir(downloadsRoot(this.opts.stateRoot), { id: sessionId, title: snap.title }) } : {}),
          }
        : undefined;
      // Only files on THIS ordinary message follow its synthetic Copilot call.
      // Earlier attachments stay in the parent transcript and cannot be
      // accidentally uploaded again by a later "make another one" request.
      const dispatchAttachments = kind === 'copilot'
        ? []
        : (images ?? []).map((a) => ({ ...a, path: imagePath(this.opts.stateRoot, sessionId, a.id) }));
      const mcpRoute = {
        sessionId,
        copilot: kind === 'copilot',
        ownerTexts,
        ...(dispatchAttachments.length > 0 ? { attachments: dispatchAttachments } : {}),
      };
      const turnMcp = notOwner
        ? this.mcpFor(await this.mcpRegistry(snap.workDir, MCP_FIRST_WAIT_MS), actor?.actorUserId, snap.records, snap.title, mcpRoute)
        : this.mcpFor(await this.mcpRegistry(snap.workDir, MCP_FIRST_WAIT_MS), by, snap.records, snap.title, mcpRoute);
      // An app Copilot session renders into its own folder (withFolder); a place from before 2026-11-10 has no id and keeps the MCP folder.
      const ownFolder = roomPlace?.folderId;
      const appServer = this.opts.copilotBridge?.names.mcpServer ?? '';
      const mcp = turnMcp !== null && ownFolder !== undefined && appServer !== ''
        ? withFolder(turnMcp, appServer, ownFolder, (id) => ownerTurn || ownerNamedPlace(id))
        : turnMcp;
      // The owner's ordinary session that works with the app -- bound to a room, used an app tool before, or the
      // message names the product: it is told what the app is and holds every free tool its door lets through.
      const appTalk = kind !== 'copilot' && ownerTurn && appServer !== '' &&
        (copilotWork || appUsed || namesProduct(text, this.opts.copilotBridge?.names.product));
      const appBare = appTalk && mcp !== null ? mcp.tools.filter((t) => t.server === appServer).map((t) => t.bareName) : [];
      if (appBare.length > 0) system = `${system}\n\n${appMap(appServer, this.opts.copilotBridge?.names.product ?? 'the app', appBare)}`;
      prep.mark('mcp');

      // Every turn is classified, named model or not. The picker names a
      // VENDOR -- who does the work. It never names how demanding the task is,
      // so the class still decides the vendor's model and reasoning depth, the
      // judges still vote and a hard task still gets its supervisor (owner's
      // call, 2026-09-26: "I chose the model, not its strength, and not to go
      // without a supervisor"). Before this a named model skipped all of it.
      // The worker pinned to the session (mode record `pick`) runs every turn
      // that names none of its own -- another device, a queued message, a
      // resume, a fix round. A message's own pick still wins for that message.
      const pin = resolvePin(snap.pinned, prefer, preferredModel, preferredEffort, kind === undefined, kind === undefined && fixRound === undefined && queuedAts === undefined && by !== 'supervisor' && by !== AUTO_COMMIT_BY);
      prefer = pin.prefer;
      preferredModel = pin.model;
      preferredEffort = pin.effort;
      if (pin.store !== undefined) {
        await this.setPick(sessionId, pin.store, by).catch((e: unknown) => console.error(`pick of ${sessionId} not stored: ${String(e)}`));
      }
      const visualKind: 'video' | 'image' | undefined = kind !== undefined || images === undefined || images.length === 0
        ? undefined
        : images.some((image) => isVideo(image.mime)) ? 'video' : 'image';
      const needsImage = visualKind !== undefined && images?.some((image) => !isVideo(image.mime)) === true;
      const mediaConfigs = visualKind === undefined ? [] : this.registry.effective().providers;
      const supportsVisual = (id: string): boolean => {
        if (visualKind === undefined) return true;
        if (id === 'deepseek') return false;
        // Keep an explicit choice of another provider, including one that uses video frames.
        if (id === prefer) return true;
        const cfg = mediaConfigs.find((p) => p.id === id) ?? KNOWN_PROVIDERS.find((p) => p.id === id);
        const media = mediaOf(cfg ?? {});
        return media[visualKind] === 'native' && (!needsImage || media.image === 'native');
      };
      const visualOverride = prefer !== undefined && prefer !== '' && !supportsVisual(prefer);
      let chosen = visualOverride ? undefined : prefer;
      const explicit = !(chosen === undefined || chosen === '');
      let keywordKlass: ReturnType<typeof classify>['klass'] | undefined;
      /** The model and reasoning depth per vendor, for this turn's class. */
      let tune: ((providerId: string) => Tuning | null | undefined) | undefined;
      let finalKlass: TaskClass | undefined;
      /** The finer rung (classify.ts rungFor): a plan-shaped request, the session's A/B arm, a retry at max. */
      let planShaped = false;
      let arm: { readonly id: string; readonly rung: Rung } | undefined;
      let rung: Rung | undefined;
      let raised = false;
      let lowered = false;
      let answered: { answer: LayaAnswer; latencyMs: number } | undefined;
      // docs/PLAN-effort.md Faza 0: during the baseline every turn routes as
      // before the plan -- no plan-mode light, no plan rung, no A/B arm.
      const stage = this.effortStageNow();
      const baseline = stage.stage === 'baseline';
      {
        const pick = pickProvider(routeText, this.router.eligible([]).map((p) => p.id).filter(supportsVisual), this.balanceArg(), baseline ? {} : { planOnly: snap.planOnly === true });
        keywordKlass = pick.klass;

        // Laya decides below hard and may only raise from hard up
        // (classify.ts layaDecide). Whatever it says after the wait is ignored
        // for routing -- but still logged, so the log shows how often it is late.
        answered =
          layaAsked === null
            ? undefined
            : await Promise.race([
                layaAsked,
                new Promise<undefined>((r) => setTimeout(() => r(undefined), LAYA_WAIT_MS).unref()),
              ]);
        const verdict =
          fixRound !== undefined
            ? { klass: fixRound.klass, raised: false, lowered: false, why: `supervisor fix round ${fixRound.round}` }
            : kind === 'copilot'
              ? { klass: 'light' as TaskClass, raised: false, lowered: false, why: 'Copilot turn: fixed fast class, no supervisor' }
              : routeFloor !== undefined
                ? (() => {
                    const d = layaDecide(pick.klass, answered !== undefined && !('error' in answered.answer) ? answered.answer : null);
                    const klass = highest(routeFloor, d.klass);
                    // Laya's say, measured against what the floor left of it.
                    return {
                      klass,
                      raised: d.raised && klass === d.klass,
                      lowered: d.lowered && CLASS_ORDER.indexOf(klass) < CLASS_ORDER.indexOf(pick.klass),
                      why: resume.reason ?? `Popravi ga: at least ${routeFloor}, the class of the turn it continues`,
                    };
                  })()
                : layaDecide(pick.klass, answered !== undefined && !('error' in answered.answer) ? answered.answer : null);
        // The judges' votes (judges.ts). Their tokens are this session's money
        // and go on its meter.
        const asked = judgesAsked === null ? [] : await judgesAsked;
        for (const v of asked) this.chargeSupervisor(sessionId, { provider: v.id, model: v.model ?? '', ...(v.usage !== undefined ? { usage: v.usage } : {}) });
        const votes = [...asked, ...judgeRoster.skipped];
        // The council decides from what the request asks, and may go under the
        // keywords (owner, 2026-10-27). Only a real consequence -- named in the
        // request (riskFloor) or by a judge -- and a "Popravi ga" floor keep it
        // up. Laya does not vote while a judge answered; with none, keywords
        // and Laya decide as before.
        const council = councilClass(asked.flatMap((v) => (v.klass !== undefined ? [v.klass] : [])));
        const risk = riskFloor(routeText);
        const judgesDecided = council !== null;
        const judged = !judgesDecided
          ? verdict.klass
          : highest(council, routeFloor, risk?.klass, judgesSawRisk(asked) ? 'hard' : undefined);
        // Laya's raise did not count: the council outweighed it.
        const layaOutvoted = judgesDecided && verdict.raised;
        // What Laya really did on a real request, for the header dot: /health
        // alone can be green while every classification fails.
        if (layaAsked !== null) {
          this.lastLayaAnswer =
            answered === undefined
              ? { ok: false, at: Date.now(), error: `no answer within ${LAYA_WAIT_MS} ms` }
              : 'error' in answered.answer
                ? { ok: false, at: Date.now(), error: answered.answer.error }
                : { ok: true, at: Date.now() };
        }
        // Two failures in a row at the same class: this turn climbs one. Read
        // from the session's own outcomes, so it survives a restart. Not on a
        // fix round -- its class is already the task's.
        // Plan-shaped (classify.ts): hard only for asking for a plan. Kept
        // only while every voice left it at hard; a fix round reads it from
        // the owner's own words, which is what it continues.
        const planIn = baseline
          ? false
          : fixRound !== undefined
            ? fixRound.klass === 'hard' && classify(fixRound.task).planShaped === true
            : pick.planShaped === true && judged === 'hard';
        const esc =
          fixRound !== undefined || kind === 'copilot'
            ? null
            : routeAfterFailures(
                judged,
                planIn,
                snap.records.flatMap((r) =>
                  r.t === 'outcome'
                    ? [{ status: r.status, ...(r.klass !== undefined ? { klass: r.klass } : {}), ...(r.planShaped === true ? { planShaped: true } : {}) }]
                    : [],
                ),
              );
        finalKlass = esc !== null ? esc.klass : judged;
        // Creative work runs at least `hard` -- the strong model (Claude: Opus).
        if (creative) finalKlass = highest(finalKlass, 'hard');
        planShaped = esc !== null ? esc.planShaped : planIn;
        // docs/PLAN-effort.md Faza 3: the session's arm for this bucket.
        // Never on a Copilot turn (fixed fast class) and off with SENKA_EFFORT_AB=0.
        const bucket = kind === 'copilot' ? null : abBucket(finalKlass, planShaped);
        arm = bucket !== null && !baseline && abEnabled() ? abArm(sessionId, bucket) : undefined;
        rung = baseline ? BASELINE_PLAN[finalKlass] : rungFor(finalKlass, { planShaped, ...(arm !== undefined ? { arm } : {}), deepen: esc?.deepen === true });
        raised = verdict.raised && !layaOutvoted;
        // A judge or an escalation can put a lowered class back up: then the
        // turn did not run lower, and the log must not count it as lowered.
        lowered = !judgesDecided && verdict.lowered && CLASS_ORDER.indexOf(finalKlass) < CLASS_ORDER.indexOf(pick.klass);
        // Said on the route line in every case, so "Laya did not move it" and
        // "Laya was not there" never read the same.
        const layaNote =
          fixRound !== undefined
            ? verdict.why
            : layaAsked === null
            ? undefined
            : answered === undefined
              ? `Laya: no answer within ${LAYA_WAIT_MS} ms`
              : 'error' in answered.answer
                ? `Laya: ${answered.answer.error.split(':')[0]}`
                : judgesDecided
                  ? `Laya: ${answered.answer.layaKlass}, not voting -- the judges decide`
                  : (verdict.why ?? `Laya: ${answered.answer.layaKlass}, agrees`);

        tune = this.tunerFor(
          finalKlass,
          rung,
          explicit && preferredModel !== undefined && chosen !== undefined && chosen !== ''
            ? { provider: chosen, model: preferredModel, ...(preferredEffort !== undefined ? { effort: preferredEffort } : {}) }
            : undefined,
        );
        const judgesNote =
          votes.length === 0
            ? undefined
            : `judges: ${votes
                .map((v) => `${v.id} ${v.klass !== undefined ? `${v.klass}${v.reason !== undefined ? ` ("${v.reason}")` : ''}` : `no vote (${v.error ?? '?'})`}`)
                .join(', ')}${council !== null ? ` -> council ${council}` : ' -> no judge answered, keywords decide'}${judgesDecided && judged !== council ? `, floor ${judged}${risk !== null ? ` (${risk.reason})` : ''}` : ''}`;
        // Said even when no worker can be picked: the judges were paid for,
        // and "nothing was available" belongs on the strip too.
        {
          // A named vendor keeps its place; the class only tunes it.
          if (!explicit && pick.provider !== null) {
            chosen = pick.provider;
            // The class is final here: let it choose the circle of models (classify.ts pickForClass).
            const bal = this.balanceArg();
            const windows = restByPlanWindows(this.router, planUsage.snapshot().rows);
            // After the loop: a window that just turned out full has rested its provider.
            const up = this.router.eligible([]).map((p) => p.id).filter(supportsVisual);
            const last = snap.records.findLast((r) => r.t === 'outcome');
            const helperFailed =
              last !== undefined && last.t === 'outcome' && ['failed', 'exhausted', 'rejected'].includes(last.status) &&
              (bal.shares[last.provider] ?? 0) > 0 && (bal.shares[last.provider] ?? 0) < MAIN_SHARE;
            const byClass = pickForClass(finalKlass, up, bal, windows, helperFailed);
            if (byClass !== null) chosen = byClass;
          }
          const worker = chosen === undefined || chosen === '' ? null : chosen;
          const first = worker !== null ? tune(worker) : null;
          await this.routeSays(sessionId, {
            klass: finalKlass,
            provider: worker ?? '',
            ...(worker === null ? { noWorker: true } : { workerLabel: this.labelOf(worker) }),
            ...(explicit ? { explicit: true } : {}),
            reason: [
              explicit ? 'worker chosen by you' : undefined,
              visualOverride ? `${prefer} cannot read ${visualKind} directly -- choosing a worker that can` : undefined,
              pick.reason,
              resume.reason,
              layaNote,
              judgesNote,
              esc?.why,
              planShaped ? 'plan rung: standard model, high effort' : undefined,
              arm !== undefined ? `A/B arm: ${arm.id}` : undefined,
              baseline ? `effort baseline: day ${Math.min(stage.day, BASELINE_DAYS)} of ${BASELINE_DAYS}${stage.forced ? ' (SENKA_EFFORT_STAGE)' : ''}, classes as before the plan, no A/B` : undefined,
            ]
              .filter((s) => s !== undefined)
              .join('; '),
            ...(first != null ? { model: first.model, ...(first.effort !== undefined ? { effort: first.effort } : {}) } : {}),
            keyword: { klass: pick.klass, reason: pick.reason },
            // Every state said differently: not asked (null), late, failed, answered.
            laya:
              layaAsked === null
                ? null
                : answered === undefined
                  ? { error: `no answer within ${LAYA_WAIT_MS} ms` }
                  : 'error' in answered.answer
                    ? { error: answered.answer.error, ms: answered.latencyMs }
                    : { klass: answered.answer.layaKlass, ms: answered.latencyMs, raised: verdict.raised && !layaOutvoted, lowered, ...(layaOutvoted ? { outvoted: true } : {}) },
            judges: votes.map((v) => ({
              id: v.id,
              ...(v.model !== undefined ? { model: v.model } : {}),
              ...(v.klass !== undefined ? { klass: v.klass } : {}),
              ...(v.reason !== undefined ? { reason: v.reason } : {}),
              ...(v.error !== undefined ? { error: v.error } : {}),
              ...(v.skipped === true ? { skipped: true } : {}),
              ms: v.ms,
            })),
            supervised: SUPERVISED.has(finalKlass),
            ...(fixRound !== undefined ? { fixRound: fixRound.round } : {}),
          });
        }
      }

      prep.mark('route');

      // The log. Not awaited, and guarded against both a synchronous throw and
      // a rejection (an unhandled one would take the whole daemon down). It
      // reuses the answer that routed the turn, or the late one if it missed
      // the wait, so the log never records a second, different opinion.
      // Explicit turns are recorded too, as `source: 'explicit'`.
      if (this.opts.layaShadow !== undefined) {
        try {
          const input = {
            sessionId,
            text,
            source: explicit ? ('explicit' as const) : ('auto' as const),
            keywordKlass: keywordKlass ?? classify(text).klass,
            provider: chosen === undefined || chosen === '' ? null : chosen,
            ...(finalKlass !== undefined ? { finalKlass, raised, lowered } : {}),
          };
          const shadow = this.opts.layaShadow;
          const write =
            answered !== undefined
              ? shadow.record(input, answered)
              : layaAsked !== null
                ? // Marked at the source: latencyMs alone cannot say it was
                  // late, because the wait starts later than the call does.
                  layaAsked.then((late) => shadow.record({ ...input, missedWait: true }, late))
                : shadow.record(input);
          write.catch((e: unknown) => console.error(`laya-shadow: not recorded -- ${String(e)}`));
        } catch (e) {
          console.error(`laya-shadow: not recorded -- ${String(e)}`);
        }
      }

      /**
       * The supervisor's DIRECTION, for hard and frontier auto turns.
       *
       * Asked NOW and NOT waited for (owner's call, 2026-10-09): the gate held
       * every supervised turn's start for a median 20 s (29 gates since
       * 10-01; 8.4 of 13.4 s on a three-read task). The worker starts at once;
       * reads run while the supervisor thinks, and the first change and
       * `done` wait for the direction (agent-loop.ts needsDirection). Whether
       * a supervisor is asked is decided by the class, exactly as before --
       * every supervised turn still ends up with a gate record, a direction
       * or UNAVAILABLE. It cannot stop the turn -- see supervisor.ts -- and
       * when no supervisor answers, the turn goes ahead and the panel says so.
       * A fix round reuses the direction from the original turn.
       */
      // No direction gate in creative work: the supervisor only runs on request.
      const supervised = finalKlass !== undefined && SUPERVISED.has(finalKlass) && !creative;
      const knownDirection: string | null = fixRound?.direction ?? null;
      // A gate record that cannot be written is said where the owner reads it,
      // not only in the daemon's console: "every supervised turn has a gate
      // record" is the owner's condition for running the gate beside the work.
      const recordGate = async (r: Parameters<Daemon['supervisorSays']>[1]): Promise<void> => {
        try {
          await this.supervisorSays(sessionId, r);
        } catch (e) {
          console.error(`supervisor gate for ${sessionId}: ${r.verdict} NOT recorded -- ${String(e)}`);
          this.broadcast(sessionId, { type: 'error', detail: `supervisor gate (${r.verdict}) could not be recorded: ${String(e)}` });
        }
      };
      const gateAsked: Promise<string | null> | null = !(supervised && fixRound === undefined) ? null : (async (): Promise<string | null> => {
        // Its own try: a fault in the supervisor code (the registry, a price,
        // the store) must not stop the work it was only meant to advise.
        try {
          // Raced against Stop AND the end of the turn: its own flag, read
          // from gateRun rather than this.cancelled -- the turn clears
          // `cancelled` on its way out, and a gate polling it then would never
          // see the Stop. Its CLI is killed through the signal.
          const asked = await untilStopped(
            (signal) =>
              askSupervisor(
                this.supervisorPicks(),
                gatePrompt({ task: executionTask ?? askedWithProposal(text, pickedRecords(snap.records)), klass: finalKlass as TaskClass, workDir: snap.workDir }),
                GATE_VERDICTS,
                undefined,
                signal,
                replyLang,
              ),
            () => gateRun.ended || this.cancelled.has(sessionId),
          );
          if (asked.stopped) {
            // Said, never silent: a supervised turn always has its gate record.
            const why = gateRun.ended ? gateRun.why : 'stopped by you before the supervisor answered';
            await recordGate({ stage: 'gate', verdict: 'UNAVAILABLE', text: why });
            return null;
          }
          const g = asked.value;
          if (g.ok) {
            // The charge has its own try: a pricing fault must not throw away
            // a direction the supervisor already gave.
            try {
              this.chargeSupervisor(sessionId, g.asked);
            } catch (e) {
              console.error(`supervisor gate for ${sessionId}: not charged -- ${String(e)}`);
              this.broadcast(sessionId, { type: 'error', detail: `the supervisor's gate could not be put on the meter: ${String(e)}` });
            }
            // Recorded BEFORE the direction is handed over, so the panel never
            // shows a worker following a direction the log does not hold yet.
            await recordGate({
              stage: 'gate',
              verdict: g.asked.verdict,
              provider: g.asked.provider,
              model: g.asked.model,
              text: g.asked.body + (g.asked.fellThrough !== undefined ? `\n(tried first: ${g.asked.fellThrough})` : ''),
            });
            return g.asked.body;
          }
          await recordGate({ stage: 'gate', verdict: 'UNAVAILABLE', text: g.why });
          return null;
        } catch (e) {
          await recordGate({ stage: 'gate', verdict: 'UNAVAILABLE', text: `internal: ${String(e)}` });
          return null;
        }
      })();
      gateRun.asked = gateAsked;
      prep.mark('supervisor');
      // What a box worker gets: everything so far (a string, so this is a
      // copy), and NOT the direction below -- that addresses the main worker.
      const boxSystem = flatSystem(system);
      if (knownDirection !== null) system = withSupervisorDirection(system, knownDirection);

      // Built PER PROVIDER, because the two shapes are not interchangeable: the
      // provider that made a call gets it back as a real tool_use/tool_result
      // pair, and anyone else gets prose. The router may fall through to a
      // different provider, so this is a function rather than a value -- handing
      // provider B a structured call that provider A made is rejected outright
      // by some vendors and silently misread by others.
      /**
       * Pasted images, read once for the whole turn.
       *
       * Once rather than per provider: the same pictures go to whoever
       * answers, and re-reading them for each candidate would read the same
       * megabytes three times during a single fail-over.
       *
       * Read AFTER compaction decides what survives would be better still,
       * but compaction measures bytes and an unattached image weighs nothing,
       * so it would drop the text and keep a picture nobody asked about.
       */
      const pastedIds = [
        ...new Set([
          // Not on a Copilot turn: each refine brings the picture it is about,
          // and resending every earlier one sent ~1.9 MB of base64 on a plain
          // follow-up (measured 2026-09-28, two images in the thread's history;
          // the model took 30 s instead of 15). An earlier turn's picture then
          // reaches the model as its text only -- see historyFor below.
          ...(kind === 'copilot' ? [] : snap.records.flatMap((r) => (r.t === 'user' ? (r.images ?? []).map((i) => i.id) : []))),
          // THIS turn's images too. `snap` was loaded before the user record
          // was appended, so the picture just pasted is not in it -- and
          // reading only the snapshot meant every first attachment was
          // silently absent. Measured 2026-09-20: a model asked to name the
          // colour of a solid red square answered that no image had reached
          // it, while the loop, the three wire formats and the storage were
          // each provably correct on their own.
          ...(images ?? []).map((i) => i.id),
        ]),
      ];
      const pasted =
        pastedIds.length === 0
          ? new Map<string, Attachment>()
          : await loadImages(this.opts.stateRoot, sessionId, pastedIds);
      prep.mark('images');

      const historyFor = async (providerId: string): Promise<readonly Message[]> => {
        // Fold before sending, not after a provider rejects the request: a 400
        // for an oversized context looks like a broken provider and would put a
        // healthy one on cooldown.
        const f = compact(toMessages(snap, providerId), {
          budgetBytes: this.opts.historyBudgetBytes ?? 400_000,
        });
        if (f.compacted) {
          this.broadcast(sessionId, {
            type: 'compacted',
            dropped: f.droppedMessages,
            beforeBytes: f.beforeBytes,
            afterBytes: f.afterBytes,
          });
        }

        // The ids become bytes here, at the last moment before sending. An id
        // that resolved to nothing leaves the message as text: the picture is
        // gone from disk, and refusing to send would make the whole
        // conversation unusable over a file the human may have deleted.
        return this.replayToolImages(sessionId, f.messages.map((m) => {
          if (m.imageIds === undefined || m.imageIds.length === 0) return m;
          const found = m.imageIds.flatMap((id) => {
            const a = pasted.get(id);
            return a === undefined ? [] : [{ id, a }];
          });
          const { imageIds: _dropped, ...rest } = m;
          if (found.length > 0) {
            // Named as files too, so a tool that takes a path (put_file: the
            // app's upload) reaches the picture the person pasted. A Copilot
            // turn's pictures are the app's own media; its brief names them.
            const files = kind === 'copilot' ? '' : `\n[attached file(s): ${found.map((f) => `${imagePath(this.opts.stateRoot, sessionId, f.id)} (${f.a.mime})`).join(', ')}]`;
            return { ...rest, images: found.map((f) => f.a), content: `${rest.content}${files}` };
          }
          // A Copilot turn leaves earlier pictures out on purpose (pastedIds):
          // said in the text, so "like the one before" meets a note that a
          // picture existed rather than a gap the model fills by guessing.
          return kind === 'copilot'
            ? { ...rest, content: `${rest.content}\n[${m.imageIds.length} image(s) were attached to this earlier message; not resent -- you cannot see them now]` }
            : rest;
        }));
      };

      /**
       * What the repository looked like BEFORE this turn ran.
       *
       * Not a commit -- the set of files that were already changed. The compass
       * reports what THIS turn did, and a working folder is rarely clean when a
       * turn starts: measured 2026-09-22 on the owner's screen, a turn in which
       * Gemini read two files and wrote nothing reported "18 files, +13780" and
       * told him to review and commit them. Every one of those was his own work
       * from before, sitting there untracked.
       *
       * So the state is captured here, subtracted after, and what remains is
       * the turn's own doing. A courtesy: it never blocks the turn, never fails
       * it, and an empty set simply means there is no compass.
       */
      //
      // Measured where the session WORKS -- its worktree after a move, not the
      // origin. Until 2026-09-26 both ends were read in the origin, so a moved
      // session's own writes never appeared and the shared checkout's other
      // sessions' writes did.
      //
      // Raced against a clock. Late means NO compass on this turn -- not a
      // compass measured against an empty "before": that would file every
      // file already loose in the folder as this turn's work, which is the
      // 2026-09-22 bug the baseline exists to stop. `turnBase` null is what
      // turns the after-measurement off.
      await this.hydrateWorkRoot(sessionId, snap);
      const startDir = this.workRoots.get(sessionId) ?? snap.workDir;
      // Late is ABORTED: its git children are killed rather than left running
      // on a machine that is already too busy to answer them.
      //
      // Not on a Copilot turn: an app chat answer changes no repository, so it
      // has no compass to measure against. Measured 2026-10-15, this git read
      // was 1.8 s of a Copilot turn's 3.3 s preparation; skipped, `turnBase`
      // stays null and the after-measurement is off, as on a late read.
      const measuredBefore =
        kind === 'copilot'
          ? null
          : await withDeadlineAbort(
              async (signal) => {
                const base = await resolveBase(startDir, 'HEAD', signal).catch(() => null);
                const files = base === null ? null : await inspect(startDir, base, signal).catch(() => null);
                return { base, files };
              },
              PREP_DEADLINE_MS.gitBefore,
            );
      if (measuredBefore !== null && !measuredBefore.ok) {
        console.warn(
          `session ${sessionId}: git did not measure ${startDir} within ${measuredBefore.afterMs} ms (machine busy) -- this turn has no compass rather than one that claims the folder's other work`,
        );
      }
      // No file list means no compass, WHATEVER the base did: a base with an
      // empty "before" is exactly the measurement that claims the folder.
      const before = measuredBefore?.ok === true ? measuredBefore.value.files : null;
      const turnBase = before === null ? null : measuredBefore?.ok === true ? measuredBefore.value.base : null;
      prep.mark('git-before');

      /**
       * Where the branch stands (branch-facts.ts), put in front of the task.
       *
       * A worker never starts blind: a session whose branch already holds the
       * task's commits, or whose integration branch has moved 149 commits on,
       * is told so before it reads a line of code. Measured where the session
       * works NOW, and again at every mid-run fold (the loop calls
       * `branchFacts`). Late or failed is SAID in the block, never dropped; a
       * folder that is not a repository gets no block at all.
       *
       * Not on a Copilot turn: an app chat answer is not work on a branch.
       */
      const branchBlock = async (dir: string): Promise<string | null> => {
        // Caught here as well: "never throws" is a property of today's git(),
        // and a throw would take the whole turn's preparation down with it.
        const r = await withDeadlineAbort((signal) => measureBranchFacts(dir, signal), PREP_DEADLINE_MS.branch).catch(
          (e: unknown) => ({ ok: false as const, afterMs: -1, error: String(e) }),
        );
        if (r.ok) return branchFactsText(r.value);
        return branchFactsUnmeasured(dir, 'error' in r ? `measuring failed: ${r.error}` : `git did not answer within ${r.afterMs} ms`);
      };
      const measuredBlock = kind === 'copilot' ? null : await branchBlock(startDir);
      // "Is it shipped?" is answered from the rail's own measurement, never a worker's own git check (owner, 2026-11-13).
      const railLine = [...snap.records].reverse().find((r) => r.t === 'branch-state');
      const branchNow = measuredBlock === null || railLine === undefined || railLine.t !== 'branch-state'
        ? measuredBlock
        : `${measuredBlock}\nThe rail's state line (measured ${railLine.at}; the same measurement that shows "in production" -- answer whether the work is shipped or live from this line, not from your own git check): ${railLine.text}`;
      prep.mark('branch');
      // The profile's noise (shell-noise.ts): only the first measurement of
      // this process is waited for, and only this long.
      const noiseInTime = await withDeadline(this.shellNoise.current(), PREP_DEADLINE_MS.shellNoise);
      const shellNoise = noiseInTime.ok ? noiseInTime.value : [];
      if (shellNoise.length > 0 && !this.shellNoiseSaid) {
        this.shellNoiseSaid = true;
        onEvent({
          type: 'error',
          provider: 'senka',
          detail: `your shell profile prints on every command: ${shellNoise.slice(0, 5).join(' | ')}${shellNoise.length > 5 ? ` (+${shellNoise.length - 5} more)` : ''} -- Senka strips these lines from bash output; fix the profile to stop it`,
        });
      }
      prep.mark('shell-noise');
      /** What this turn's own tool calls changed (agent-loop `onTouched`). */
      const touched = new Set<string>();
      let weeklyDigestSaved = false;
      /**
       * Each already-changed file, keyed by path, with the size it had.
       *
       * The SIZE matters, not just the name: a file the owner had already
       * edited and the model then edited again is the turn's work too, and
       * dropping the whole path would hide it. Only the growth is claimed.
       */
      const beforeSizes = new Map<string, { added: number; removed: number }>(
        (before?.files ?? []).map((f) => [f.path, { added: f.added, removed: f.removed }]),
      );

      /**
       * The session's own line, drawn once: what was already loose in its
       * folder before its FIRST turn. The commit pill counts against this, so a
       * new session does not offer to commit leftovers it never touched.
       *
       * Only on the first turn -- judged by an earlier USER record, not an
       * outcome: a first turn that threw leaves no outcome, and a baseline
       * taken on the second would file the first one's writes as leftovers.
       * `snap` was loaded before this turn's own user record was appended. A
       * session older than this record gets none, and the pill says its count
       * is the whole folder.
       */
      if (before !== null && !snap.records.some((r) => r.t === 'baseline' || r.t === 'user')) {
        const files = await Promise.all(
          before.files.map(async (f) => ({
            path: f.path,
            added: f.added,
            removed: f.removed,
            hash: await contentHash(snap.workDir, f.path),
          })),
        );
        await this.store
          .append(sessionId, { t: 'baseline', at: new Date().toISOString(), workDir: snap.workDir, files })
          // Not fatal to the turn. The pill then reads "ownership unknown" and
          // says the count is the folder's -- honest, only less precise.
          .catch((e: unknown) => console.warn(`session ${sessionId}: baseline not recorded: ${String(e)}`));
      }

      // The log is the truth for the desktop switch; the first turn after a
      // restart brings memory in line with it -- once, and never from `snap`,
      // which may be older than a press of OFF made while this turn started.
      await this.hydrateDesktop(sessionId);
      // A new turn has not touched the screen yet.
      this.desktopTouched.delete(sessionId);
      // Where the session works: its origin, or a worktree git confirms it
      // moved into. Set once; after that only a confirmed move changes it.
      await this.hydrateWorkRoot(sessionId, snap);
      // The task's other repositories, from the log read for this turn.
      this.repoRoots.set(sessionId, snap.repos);
      const workRoot = (): string => {
        const r = this.workRoots.get(sessionId);
        // Never the origin by default: after a move, the origin is the shared
        // checkout. An empty answer makes the loop refuse every change.
        if (r === undefined) throw new Error(`no work folder is known for session ${sessionId}`);
        return r;
      };

      // This turn's words for the owner's Obsidian log, written when the turn
      // ends (see writeTurnJournal), and the review verdict to go with them.
      // Tagged by the provider that gave them: when a provider fails and the
      // router retries on another, the first one's words describe work that
      // may not exist, and only the finishing provider's are written.
      const journalBuffer: { provider: string; entry: JournalEntry }[] = [];
      const turnStarted = new Date();
      this.lastReviewVerdict.delete(sessionId);
      const paths = this.journalPaths();
      // The standing rules tell a worker to log to Obsidian and keep the TODO
      // list; here the write fence would refuse both files. Said once, so it
      // uses the tools instead of spending the turn being refused.
      if (paths.vault !== null || paths.todo !== null) {
        system +=
          '\n\n# Obsidian log and TODO list\n\n' +
          'Never write the Obsidian vault or ~/.claude/TODO.md yourself: the system writes them through these two tools. ' +
          (paths.vault !== null ? 'Log real work with the `journal` tool (the system writes it into today\'s note, in the vault\'s format). ' : '') +
          (paths.todo !== null ? 'Add or close deferred problems with the `todo` tool (the system numbers and places them). ' : '');
      }

      // 2026-10-25: a worker passed "save" to an upload tool on its own and 36
      // frames landed in the owner's Library as empty "external" cards. Every worker is told.
      system +=
        '\n\n# Media Library\n\n' +
        'Never put anything into a media Library (save_asset, or any save/upload flag) unless the person asked for exactly that in this conversation. ' +
        'Generated and uploaded MCP files stay on the canvas; an upload is not a request to save. A Library row needs a thumbnail, tags and a prompt, which only the normal save path makes. ' +
        'Never write a web address in your report. Senka shows every image, video, file, page and link of this turn in the Media section under your answer, from the tools\' answers and from your report, and takes any address out of the report\'s text. Name what you made in words; never repeat an address the person already got -- except a published page you offer again, written as [its title](its link), which becomes its button.';

      prep.mark('hydrate');
      // THIS session's repository's queue, never one fixed machine-wide --
      // or, in a repository that keeps none, the mq.ps1 route the merge
      // button uses, so submit_merge is never a dead end. Asked before the
      // run (not inline in its arguments) so its time shows on the prep line.
      // Late is said to the tool the same way as unreadable: a merge asked for
      // in this turn gets the reason, and the next turn measures again.
      // Not on a Copilot turn: an app chat answer merges nothing. Measured
      // 2026-10-15 at 1.2 s of a Copilot turn's 3.3 s preparation; skipped,
      // submit_merge refuses with the reason, as it does on a late route.
      // Read from the logs, not from memory: a restart (every Ship it) must not let a subtask send itself to the queue.
      const isSubtask = kind !== 'copilot' && (await this.splitChild(sessionId, snap.parent));
      const routeInTime = kind === 'copilot'
        ? { ok: true as const, value: { mq: { error: 'a Copilot turn merges nothing -- no merge route is measured for it' } } }
        : isSubtask
        ? { ok: true as const, value: { mq: { error: 'this is a subtask: commit on your branch and finish -- the main task brings your commits into its branch and sends it to the merge queue once' } } }
        : await withDeadline(
        (async () => {
          // A queue that could not be READ is not a queue that is absent:
          // falling back to mq.ps1 then would skip the repository's own queue
          // and tell the model it has none. The reason goes to the tool instead.
          // Always the daemon's own queue (see merge-routes.ts: one
          // orchestrator per merge). A repository's jobq.ps1 is no longer
          // handed to the model's submit_merge: its worker and this queue
          // raced for the same branch from the same folder on 2026-10-02.
          const mq = await this.mqRouteFor(snap, sessionId, snap.title ?? '');
          return mq !== null ? { mq } : {};
        })(),
        PREP_DEADLINE_MS.mergeRoute,
      );
      if (!routeInTime.ok) {
        console.error(`session ${sessionId}: merge route not measured within ${routeInTime.afterMs} ms (machine busy); submit_merge refuses this turn`);
      }
      const queueRoute = routeInTime.ok
        ? routeInTime.value
        : {
            mq: {
              error: `the merge route was not measured within ${routeInTime.afterMs} ms (git slow, machine busy); nothing was merged -- ask again in the next turn`,
            },
          };
      prep.mark('queue');
      {
        const w = prepSince === undefined ? undefined : this.stallProbe?.worstSince(prepSince);
        console.log(
          `turn-prep ${sessionId}${kind !== undefined ? ` (${kind})` : ''}: ${prep.line()}; context-worker: ${contextWorkerMs} ms` +
            (w !== undefined
              ? `; worst meanwhile: event loop ${w.loopLateMs} ms late, fs.stat ${w.fsMs} ms${w.fsPending ? ' (still pending)' : ''}`
              : '; stall probe not running'),
        );
      }

      // A Copilot turn leaves a started Claude process waiting for the next
      // message (cli-live.ts spareScope): a person waits on every answer there,
      // and the process start was most of that wait (measured 2026-10-15).
      // Only a pick made from here on moves this turn; the one it started with is already applied.
      this.pickMidTurn.delete(sessionId);
      const klassNow = finalKlass;
      const stepCap = kind === undefined && fixRound === undefined && finalKlass !== undefined ? stepCapFor(finalKlass) : undefined;
      const deepSeekStandardSteps = stepCap !== undefined && klassNow === 'light' && snap.planOnly !== true ? stepCapFor('standard') : undefined;
      const result = await spareScope.run(kind === 'copilot', async () => this.router.run({
        providerPlace: (id) => {
          const cfg = this.registry.effective().providers.find((p) => p.id === id);
          // Where the step runs NOW: a refusal by this computer's Claude, doing the hub's work, is this computer's to recover.
          return cfg && this.runsAt(cfg);
        },
        ...(stepCap !== undefined ? { maxSteps: stepCap } : {}),
        ...(deepSeekStandardSteps !== undefined ? { deepSeekStandardSteps } : {}),
        ...(visualKind !== undefined ? { visual: { kind: visualKind, supports: supportsVisual } } : {}),
        // The step list the last turn left open, when this turn continues it
        // (see takenPlan): taken over instead of a list started from zero.
        ...(takenPlan !== null ? { inheritedPlan: takenPlan } : {}),
        ...(execution !== null ? { approvedExecution: true } : {}),
        // A provider that failed AFTER spending (rate limited at step 20, then
        // a fallback finished) was paid for; the outcome carries only the one
        // that finished. Charged the moment it fails (TODO -316).
        onAttemptSpent: (provider, spent) => this.chargeSpent(sessionId, spent, provider),
        // Neither tool in plan mode: that mode changes nothing, and the TODO
        // list would be written at once.
        // Nor on a Copilot turn: an app chat answer must not write the owner's lists.
        ...(paths.vault !== null && snap.planOnly !== true && kind !== 'copilot' ? { journal: (e: JournalEntry, provider: string) => journalBuffer.push({ provider, entry: e }) } : {}),
        ...(paths.todo !== null && snap.planOnly !== true && kind !== 'copilot'
          ? { todo: (input: Readonly<Record<string, unknown>>) => this.todoTool(paths.todo as string, input) }
          : {}),
        // The Stvorio room's digest session, the owner's turns only: where a room
        // skill is changed (room-digest.ts). The team cloud re-checks the role.
        ...(kind === undefined && snap.planOnly !== true && isOwner(by ?? 'owner', this.people) && isRoomDigestDir(this.opts.stateRoot, snap.workDir)
          ? {
              roomReview: async (input: Readonly<Record<string, unknown>>) => {
                const result = await this.roomReviewTool(input);
                if (input['action'] === 'digest' && result.ok) weeklyDigestSaved = true;
                return result;
              },
            }
          : {}),
        // Pages record the PERSON the turn belongs to (from the auth verdict).
        // Offered in plan mode too: the gate lets list/get through and refuses writes.
        ...(kind !== 'copilot' && kind !== 'commit'
          ? {
              pages: pageTools(this.pages, { actor: turnPerson(by, snap.records) ?? 'owner', session: sessionId }, () => this.pagesBase, {
                design: pageDesignBrief,
                workDir: workRoot,
                // Online goes through the OWNER's cloud account, so only the owner's
                // turns get it -- the same line /api/cloud draws. Not in plan mode.
                ...(isOwner(by ?? 'owner', this.people) && snap.planOnly !== true
                  ? { online: this.onlinePages }
                  : { onlineRefusal: snap.planOnly === true ? 'plan mode publishes nothing online' : "only the owner's turns publish online (it uses the owner's cloud account)" }),
              }),
            }
          : {}),
        // Scheduling unattended future work is an OWNER capability: a non-owner
        // actor's turn (a colleague's token) never gets it, matching the rule
        // that anything reaching the owner's accounts unattended is owner-only.
        // Not in plan mode (nothing may be created) or on a Copilot turn (an
        // app chat answer has no business scheduling Senka's own future work).
        ...(isOwner(by ?? 'owner', this.people) && snap.planOnly !== true && kind !== 'copilot'
          ? { schedule: (input: Readonly<Record<string, unknown>>) => this.scheduleTool(snap.workDir, by ?? 'owner', input) }
          : {}),
        // Not on a Copilot turn: an app chat answer starts no servers.
        ...(kind !== 'copilot' ? { background: { procs: this.bg, sessionId, ...(by !== undefined ? { by } : {}) } } : {}),
        // The branch block in FRONT of the task, so it is read first. Only the
        // model's copy: the stored user record stays what the person typed.
        task: branchNow === null ? executionTask ?? text : `${branchNow}\n\n${executionTask ?? text}`,
        // Measured again at every mid-run fold, where the session works then.
        ...(kind !== 'copilot'
          ? { branchFacts: async () => (await branchBlock(this.workRoots.get(sessionId) ?? snap.workDir)) ?? '' }
          : {}),
        // Images pasted with THIS message. `historyFor` also attaches them to
        // the stored copy of the same turn, which is what a later turn reads;
        // this is what the model is looking at right now.
        ...(images !== undefined && images.length > 0
          ? {
              images: images.flatMap((i) => {
                const a = pasted.get(i.id);
                // Names live in the transcript metadata, not the byte loader.
                // Keep the generator tag when media.ts turns a clip into frames.
                return a === undefined ? [] : [{ ...a, ...(i.name !== undefined ? { name: i.name } : {}) }];
              }),
            }
          : {}),
        ctx: {
          workDir: this.workRoots.get(sessionId) ?? snap.workDir,
          workRoot,
          workRootSettled: () => this.movesInFlight.get(sessionId) ?? Promise.resolve(),
          // The task's other repositories, told to the worker (never a fence).
          taskRepos: () => (this.repoRoots.get(sessionId) ?? snap.repos).map((r) => r.dir),
          // The stores no delete may take: Senka's own key files and push key (outside-paths.ts storeHits).
          secretStores: [join(this.opts.stateRoot, 'keys.enc.json'), join(this.opts.stateRoot, 'keys-cloud.enc.json'), join(this.opts.stateRoot, 'push')],
          // The one place for saved files (downloads.ts). Not on a Copilot turn:
          // what the app generates stays on its canvas.
          ...(kind !== 'copilot'
            ? (() => {
                const root = downloadsRoot(this.opts.stateRoot);
                return { downloads: { root, dir: () => downloadsDir(root, { id: sessionId, title: snap.title }) } };
              })()
            : {}),
          ...(snap.planOnly ? {} : { isolateBeforeWrite: () => this.isolateBeforeWrite(sessionId, snap) }),
          scope: snap.scope,
          approved: snap.approved,
          reviewWrites: snap.reviewWrites,
          autoApprove: snap.autoApprove,
          // Not the owner's turn (plan 3.5/3.2): no shell, no MCP -- policy.ts.
          ...(notOwner ? { shell: false } : {}),
          // The Copilot allow-list, by the turn's kind (copilot-tools.ts):
          // decided here and enforced by the loop and policy.ts, never by the brief.
          ...(kind === 'copilot' ? { copilot: true } : {}),
          ...(readFence !== undefined ? { readFence } : {}),
          // The room's spend gate (spend-budget.ts roomSpendVerdict) on turns the app's chat runs: only one Senka's door
          // marked may spend. A message typed into a Copilot session in Senka's own panel carries no mark field and is not gated here.
          ...(kind === 'copilot' && actor?.spendConfirmed !== undefined ? { copilotSpend: { server: this.opts.copilotBridge?.names.mcpServer ?? '', confirmed: actor?.spendConfirmed === true } } : {}),
          ...(shellNoise.length > 0 ? { shellNoise } : {}),
          planOnly: snap.planOnly,
          ...(snap.playbookResult !== undefined ? { resultSchema: snap.playbookResult } : {}),
          githubLink: async (link: { readonly repo: string; readonly number: number }) => {
            await this.store
              .append(sessionId, { t: 'github', at: new Date().toISOString(), repo: link.repo, number: link.number, kind: 'pr', role: 'opened' })
              .catch((e: unknown) => console.error(`session ${sessionId}: the PR it opened (${link.repo}#${link.number}) was not linked -- ${String(e)}`));
          },
          hooks: this.hooks,
          sessionId,
          checkpoint: this.checkpoints.sink(sessionId, userAt),
          onHookVerdict: this.hookRecorder(sessionId),
          // Asked per call, so the button acts mid-turn.
          desktopAuto: () => this.desktopActive(sessionId),
          desktopHandsLive: () => this.handsLive(sessionId),
          markDesktopHands: () => {
            this.desktopTouched.add(sessionId);
            this.scriptedHandsUntil.set(sessionId, (this.opts.scriptedHandsClock ?? Date.now)() + (this.opts.scriptedHandsMs ?? SCRIPTED_HANDS_MS));
          },
          desktopAudit: {
            // Asked just BEFORE an unattended click or keystroke runs, so the
            // hands count as live from that action on -- including when the
            // action itself is a click on some page's Allow button.
            active: () => {
              const on = this.desktopActive(sessionId);
              if (on) this.desktopTouched.add(sessionId);
              return on;
            },
            record: (e) => this.recordDesktopAction(sessionId, e),
          },
          browserPrivateNetwork: browserPrivate,
        },
        system,
        ...(replyLang !== undefined ? { replyLang } : {}),
        // The journal and TODO are the owner's files: the owner's language,
        // whoever's turn it is. Only asked when those tools are offered.
        ...((paths.vault !== null || paths.todo !== null) && kind !== 'copilot'
          ? { ownerLang: await this.replyLangOf('owner') }
          : {}),
        // The supervisor's direction, still on its way: the loop reads while
        // it thinks and holds the first change for it.
        ...(gateAsked !== null ? { gate: { direction: gateAsked } } : {}),
        historyFor,
        ...(browser !== undefined ? { browser } : {}),
        proveBeforeDone: snap.proveBeforeDone,
        ...(creative ? { creative: true } : {}),
        approved: snap.approved,
        onEvent,
        onTouched: (paths) => {
          for (const p of paths) touched.add(p);
        },
        ...(mcp !== null ? { mcp } : {}),
        // Every app tool this turn's view holds, past the word filter: a Copilot turn wherever its message came from, and a session that works with the app.
        ...((kind === 'copilot' || appBare.length > 0) && appServer !== '' ? { offerServer: appServer } : {}),
        ...queueRoute,
        // submit_merge with `repo`: a branch in another repository takes THAT
        // repository's route, built the way the session's own is (mqRouteFor)
        // -- same declared target, live guard and queue.
        ...(kind !== 'copilot' ? { mqFor: (repo: string) => this.mqRouteInRepo(sessionId, snap, repo) } : {}),
        // A worker the ROUTER picked is a preference: if it is rate limited the
        // router falls through to another. A worker the PERSON picked is a pin
        // (router.ts `pin`): it runs first and, failing, hands the task to ONE
        // other worker -- measured 2026-09-28, falling through every vendor
        // stacked four answers; ending the turn (2026-09-30) lost the task.
        ...(chosen !== undefined && chosen !== '' ? { prefer: chosen } : {}),
        // A commit turn only PREFERS the worker that did the work: a commit
        // that cannot run there must still run somewhere, or the work stays
        // loose and auto-merge never fires.
        ...(explicit && kind !== 'commit' ? { pin: true } : {}),
        ...(tune !== undefined ? { tune } : {}),
        // The heavy-work cap (owner's rule, 2026-10-31, generalized
        // 2026-11-01): AUTO routing keeps the hard and frontier classes on
        // the main models -- those whose share (Settings → Spend) is at
        // least MAIN_SHARE. A small-share model does fewer and lighter jobs,
        // so one heavy turn cannot burn its weekly limit; Codex's cap was
        // the special case, now it is the share rule. It binds auto routing
        // only -- a worker the PERSON picked passes no skip, so an explicit
        // pick always runs. Commit turns inherit their class. classify.ts
        // heavyWorkSkip holds the rule and its "no shares, no cap" default.
        ...(explicit || kind === 'copilot'
          ? {}
          : {
              skip: (id: string): string | undefined => heavyWorkSkip(finalKlass, this.balance.getShares(), id),
            }),
        shouldStop: () => this.cancelled.has(sessionId),
        contextSink: (s: SentStats) => this.turnSent.set(sessionId, s),
        // Messages typed while this turn works reach it between steps. Not a
        // commit turn: its brief is Senka's, and what the person adds there
        // runs as its own turn once the commit is done (flushInbox).
        ...(kind !== 'commit' ? { takeInbox: () => this.takeInbox(sessionId), messageWaiting: () => (this.inbox.get(sessionId)?.length ?? 0) > 0 } : {}),
        // A provider that failed mid-turn is replaced live. Said as it
        // happens, so the "who is working" line shows the handover rather
        // than reading as a stall; the attempts themselves are recorded with
        // the outcome.
        // Who each worker is, and -- for one taking over -- what is on disk now.
        labelOf: (id) => this.labelOf(id),
        stateNow: () => {
          const here = this.workRoots.get(sessionId) ?? startDir;
          // Not moved into a worktree of its own: the session's origin, which
          // may be the shared main checkout.
          return folderState(here, normPath(here) === normPath(snap.workDir));
        },
        // The model picked in the panel while this turn works: applied at the
        // next step boundary. Only on an ordinary turn -- a Copilot or commit
        // turn runs its own fixed worker. Auto (null) moves nothing: the
        // running worker already is an automatic choice.
        ...(kind === undefined && klassNow !== undefined
          ? {
              switchTo: (runningId: string, runningModel: string | undefined) => {
                const p = this.pickMidTurn.get(sessionId);
                if (p === undefined || p === null) return null;
                if (p.provider === runningId && (p.model === undefined || p.model === runningModel)) return null;
                const effort = (HUB_EFFORTS as readonly unknown[]).includes(p.effort) ? (p.effort as Effort) : undefined;
                const manual = p.model !== undefined ? { provider: p.provider, model: p.model, ...(effort !== undefined ? { effort } : {}) } : undefined;
                const tuning = this.tunerFor(klassNow, rung, manual)(p.provider);
                if (tuning === null) return null;
                return { provider: p.provider, ...(tuning !== undefined ? { tuning } : {}) };
              },
              onSwitch: (from: string, fromModel: string | undefined, to: string, toModel: string | undefined) => {
                const fromLabel = this.labelOf(from);
                const toLabel = this.labelOf(to);
                this.broadcast(sessionId, { type: 'model-switched', from, to, fromLabel, toLabel, fromModel: fromModel ?? null, toModel: toModel ?? null });
                const detail = `${fromLabel}${fromModel !== undefined ? ` / ${fromModel}` : ''} -> ${toLabel}${toModel !== undefined ? ` / ${toModel}` : ''}`;
                console.log(`session ${sessionId}: model switched mid-turn: ${detail}`);
                void this.store
                  .append(sessionId, { t: 'provider', at: new Date().toISOString(), id: from, event: 'switch', detail, next: to, label: fromLabel, nextLabel: toLabel, ...(fromModel !== undefined ? { model: fromModel } : {}), ...(toModel !== undefined ? { nextModel: toModel } : {}) })
                  .catch((e: unknown) => console.error(`session ${sessionId}: model switch ${detail} not stored -- ${String(e)}`));
              },
            }
          : {}),
        onHandoff: (failed, next, reason) => {
          const failedLabel = this.labelOf(failed);
          const nextLabel = this.labelOf(next);
          this.broadcast(sessionId, { type: 'provider-failed', failed, next, failedLabel, nextLabel, reason });
          // The owner's main model silently replaced was a whole lost day (2026-11-25): said as a card.
          // A sign-in, so only a subscription CLI: "auth failed" on a key-funded model is a key, said by its own row.
          if (LOGIN_WHY.test(reason) && this.registry.effective().providers.find((p) => p.id === failed)?.wire === 'cli') void this.track(() => this.sayLoginHandoff(sessionId, failedLabel, nextLabel, reason));
          // Stored when it happens, so a reload draws the same "Claude → GPT"
          // chain and the reason immediately, without waiting for the fallback outcome.
          void this.store
            .append(sessionId, { t: 'provider', at: new Date().toISOString(), id: failed, event: 'handoff', detail: `${failedLabel} -> ${nextLabel}`, reason, next, label: failedLabel, nextLabel })
            .catch((e: unknown) => console.error(`session ${sessionId}: handoff ${failed} -> ${next} not stored -- ${String(e)}`));
        },

        /**
         * One focused sub-task, on a model the DAEMON picks.
         *
         * Classified like any other request, which usually sends a lookup to a
         * cheap model -- that is most of the saving: the caller stays on the
         * expensive model and the reading happens elsewhere.
         *
         * Whatever the sub-task costs lands in the same ledger under the
         * session, because it is the session's money either way.
         */
        agents: this.agents,

        // What `recall` may read: this turn's memories and skills, bodies
        // included (the pack above shows descriptions only). Asking the owner
        // is offered to the session's own worker, never to its delegates.
        ...(recallSet !== undefined ? { recall: recallSet } : {}),
        // The id is bound here, never taken from the model: `history` reads
        // this session's log and no other.
        sessionLog: () => this.store.allRecords(sessionId),
        // `copilot_log`: the room this session's run_in_copilot went to, bound here -- never another folder's.
        ...(kind !== 'copilot' && (copilotServer !== undefined || (copilotBinding !== null && copilotBinding !== 'unreadable'))
          ? {
              copilotLog: async () => {
                const binding = (await this.loadCopilotDispatchBindings())[sessionId];
                if (binding === undefined) return null;
                const room = copilotRoomOf(await this.readCopilotMap(), binding.threadId);
                return room === null || room === sessionId ? null : this.store.allRecords(room);
              },
            }
          : {}),
        sessionToolImages: (ids) => loadToolImages(this.opts.stateRoot, sessionId, ids),
        ...(webResearchTools !== undefined ? { webResearch: webResearchTools } : {}),
        // The owner's own Copilot turns only (never a member's: actorUserId
        // present): put_file and Senka's read-only session tools. Built-ins of
        // the loop, so the MCP narrowing ("offering N tools") never drops them.
        ...(kind === 'copilot' && actor?.actorUserId === undefined && isOwner(by ?? 'owner', this.people)
          ? { hostTools: this.copilotHostTools() }
          : {}),
        // `skill`: the index built above. On a Copilot turn only the narrow
        // set of plan item 2.6 (turnSkills) -- a chat answer has no business
        // browsing the owner's procedure library -- and no tool at all when
        // none of that set is installed: an empty catalogue would only invite
        // a search of a library the turn may not read. `create_skill`:
        // owner-only (`by` is the verified actor from the HTTP route;
        // undefined or 'owner' both mean the shared token, which IS the
        // owner), and never on a Copilot turn.
        ...(turnSkills !== null && (kind !== 'copilot' || turnSkills.length > 0) ? { skills: turnSkills } : {}),
        ...(skillIndex !== null && kind !== 'copilot' && isOwner(by ?? 'owner', this.people)
          ? {
              createSkill: async (input: Readonly<Record<string, unknown>>) => {
                const v = validateSkillName(input['name']);
                if (!v.ok) return { ok: false as const, error: v.error };
                const description = typeof input['description'] === 'string' ? input['description'] : '';
                const body = typeof input['body'] === 'string' ? input['body'] : '';
                const replace = input['replace'] === true;
                const skillsDir = this.opts.skills?.userSkillsDir;
                if (skillsDir === undefined) return { ok: false as const, error: 'the skill library location is not configured' };
                const r = await writeSkill(skillsDir, v.name, description, body, replace);
                // The index just went stale (a new folder, or a replaced
                // SKILL.md); next turn's skillIndexFor rebuilds it because the
                // folder's own mtime moved, so nothing is invalidated here.
                return r;
              },
            }
          : {}),
        askOwner: true,
        autoContinue: process.env['SENKA_AUTO_CONTINUE'] !== '0',
        // Never on a commit turn: the finish check tells a worker to fix what
        // is broken, and a commit worker editing code after the commit leaves
        // those edits loose with nobody told.
        loop: kind !== 'commit' && snap.loop,

        /**
         * Name THIS session, on the worker's call.
         *
         * Bound to `sessionId` here rather than taken as an argument, so the
         * tool has no way to name a session other than the one it runs in.
         *
         * The refusal is the substance: a name the PERSON typed is theirs, and
         * a worker asked to "give it a better name" would otherwise replace a
         * label they are scanning the list by. The reverse is allowed -- the
         * pencil button overwrites a model's name, because the last rename
         * wins on replay.
         */
        ...(kind === 'commit' && !snap.planOnly ? {
          scratch: async (path: string, reason: string) => {
            const cleanReason = reason.trim();
            if (cleanReason === '') return { ok: false as const, error: 'a reason is required' };
            const paths = await dirtyPaths(snap.movedTo?.dir ?? snap.workDir);
            if (paths === null || !paths.includes(path)) return { ok: false as const, error: 'path is not an uncommitted file in this checkout' };
            if (isSourcePath(path)) return { ok: false as const, error: 'source files can never be scratch' };
            const tracked = await git(['ls-files', '--error-unmatch', '--', path], snap.movedTo?.dir ?? snap.workDir);
            if (tracked.code === 0) return { ok: false as const, error: 'a tracked edit is real work, not scratch' };
            const hash = await contentHash(snap.movedTo?.dir ?? snap.workDir, path);
            if (hash === null) return { ok: false as const, error: 'the file could not be read' };
            await this.store.append(sessionId, { t: 'scratch', at: new Date().toISOString(), path, hash, reason: `worker: ${cleanReason}` });
            // The session's record count is the memo key; append invalidates it.
            return { ok: true as const };
          },
        } : {}),
        renameSession: async (title, task) => {
          // No `.catch` here. `Store.load` already answers null for a session
          // it cannot READ, so a catch could only fire on an internal fault --
          // and reporting that as "this session is gone" hands the model a
          // false, unactionable reason it will believe and stop retrying on.
          // A genuine fault belongs upstairs, where the handler turns it into
          // an explicit "could not be stored".
          const now = await this.store.load(sessionId);
          if (now === null) return { ok: false, error: 'this session is gone' };

          const owner = ownerNamed(now.records);
          if (owner !== null) {
            return { ok: false, error: `this session is already named "${owner}" by the person; leave it` };
          }

          this.bumpRename(sessionId);
          await this.store.append(sessionId, {
            t: 'rename',
            at: new Date().toISOString(),
            title,
            by: 'model',
            ...(task !== undefined ? { task } : {}),
          });
          // Same broadcast the HTTP route sends, so an open panel renames the
          // row in place instead of showing the old name until the next poll.
          this.broadcast(sessionId, {
            type: 'renamed',
            title,
            ...(task !== undefined ? { task } : {}),
          });
          // A Copilot session's name lives on the site: the worker's rename goes there like the pencil's.
          this.pushCopilotRename(sessionId, title);
          return { ok: true };
        },

        // Write delegates + adopt: offered only when this session may write.
        // Non-owner sessions get them too -- the delegate's fence is its own
        // worktree, gated exactly like the caller's calls.
        ...(snap.planOnly
          ? {}
          : {
              adopt: async (branch: string, ctx: PolicyContext) => {
                const r = await adoptBranch({ sessionId, registry: this.delegateBranches, branch, workDir: ctx.workDir });
                return { ok: r.ok, text: adoptText(r), ...(r.files !== undefined ? { paths: r.files } : {}) };
              },
              // The box (box-runner.ts): switched on by SENKA_BOX=1 with a
              // credential present, and offered in the OWNER's turns only --
              // it spends the owner's vendor account and Docker.
              ...(browserPrivate && boxEnabled(process.env, this.opts.stateRoot)
                ? (() => {
                    // Every CLI the box can run now; the first is the default.
                    const cs = boxCredentials(process.env, this.opts.stateRoot);
                    return { box: cs.map((c) => c.label).join(' or ') || 'a vendor CLI', boxClis: cs.map((c) => c.vendor) };
                  })()
                : {}),
            }),
        delegateParallel: Number(process.env['SENKA_DELEGATE_PARALLEL'] ?? '') || 4,
        delegateTo: this.delegateFor(sessionId, {
          mcp,
          boxSystem,
          touched,
          ...(recallSet !== undefined ? { recallSet } : {}),
          ...(webResearchTools !== undefined ? { webResearchTools } : {}),
          ...(skillIndex !== null ? { skills: skillIndex.entries } : {}),
        }),
      }));

      const backgroundAtAnswer = new Set(this.bg.running().filter((p) => p.rec.sessionId === sessionId).map((p) => p.rec.id));

      // The gate's record lands BEFORE the outcome. A turn that ended in `done`
      // waited for it already; one that answered in prose, failed or was
      // stopped ends a gate still thinking, and says so.
      await settleGate(this.cancelled.has(sessionId) ? 'stopped by you before the supervisor answered' : 'the turn ended before the supervisor answered');

      const at = new Date().toISOString();
      if (result.kind === 'completed') {
        // Only a run that ENDED DONE finished the work. "Completed" means a
        // provider gave an outcome, and a stall, a failure or a question is an
        // outcome too: until 2026-10-01 all of them set this, so a run the stall
        // guard ended started an auto-commit that committed an unrelated
        // package-lock.json and reported the request done while its own edits
        // sat uncommitted. Same rule as the work log below (`finished` there).
        finished = result.outcome.status === 'done' && result.outcome.asked !== true;
        // Cost is recorded from what the vendor reported, never estimated. A turn
        // that consumed nothing (a test double) is not priced at all, so a zero
        // never means "we did not look".
        const u = result.outcome.usage;
        let turnUsd: number | null = null;
        if (u !== undefined && (u.inputTokens > 0 || u.outputTokens > 0)) {
          const priced = priceOf(u.model, u, result.provider);
          turnUsd = priced.usd;
          this.ledger.add(sessionId, priced);
          this.broadcast(sessionId, {
            type: 'cost',
            provider: result.provider,
            model: u.model,
            input: u.inputTokens,
            output: u.outputTokens,
            usd: priced.usd,
            sessionTotal: this.ledger.forSession(sessionId),
          });
        }

        /**
         * What THIS TURN left behind -- measured from disk, and only this turn.
         *
         * The difference between the state captured before the run and the
         * state now. Without the subtraction the compass reports the whole
         * working folder, which is how a turn that read two files and wrote
         * nothing came to claim "18 files, +13780" of the owner's own
         * uncommitted work and advise him to commit it.
         *
         * A file the owner had already touched and the model then touched again
         * is kept, with only the GROWTH claimed: dropping the path entirely
         * would hide real work behind whatever happened to be dirty first.
         *
         * Every part of it is optional and every failure is silent. A folder
         * that is not a repository, a git that will not run, a worktree that
         * vanished -- each simply means there is no compass on this answer. An
         * answer that failed to arrive because a courtesy measurement threw
         * would be a far worse trade.
         *
         * Measured BEFORE the outcome is recorded, so the record can carry it:
         * until 2026-09-24 only the broadcast did, and a reopened session showed
         * every answer without its compass.
         */
        // Where the work is NOW: a move during this turn means the worktree,
        // which started clean, so nothing from the origin is subtracted there.
        const endDir = this.workRoots.get(sessionId) ?? startDir;
        // A move may have been recorded during this turn, after `snap` was loaded.
        // Reload before choosing the branch base so the origin checkout's old
        // HEAD is never used to credit unrelated commits to this session.
        const movedNow = endDir === startDir
          ? undefined
          : (await this.store.load(sessionId).catch(() => null))?.movedTo;
        const movedBase = turnBase === null || movedNow === undefined
          ? null
          : await branchStart(endDir, movedNow.branch);
        const after = turnBase === null ? null : await inspect(endDir, movedBase ?? turnBase).catch(() => null);
        const measured = after === null ? null : subtractPrior(after, endDir === startDir ? beforeSizes : new Map());
        // Only what this turn's own calls changed. The rest is another
        // session's, in a checkout they share -- said to the reviewer as such,
        // never claimed on the compass as this turn's.
        //
        // Split ONLY in the repository's shared main checkout. In a worktree of
        // its own nobody else writes, and every file there is this session's:
        // splitting would turn any gap in the path tracking into "another
        // session did it" in a folder where no other session exists.
        const endTop = measured === null ? null : await this.topOf(endDir).catch(() => null);
        const mainTop = endTop === null ? null : await repoRoot(endDir).catch(() => null);
        const shared =
          endTop !== null && mainTop != null && normPath(mainTop) === normPath(endTop) && normPath(endDir) === normPath(snap.workDir);
        const split =
          measured === null ? null : shared && endTop !== null ? splitByTouched(measured, touched, endTop) : { own: measured, foreign: [] as readonly string[] };
        const work = split === null ? null : split.own;
        // Decided here, before the outcome is written, so the outcome can say
        // a supervisor's word follows it -- and the review below runs from the
        // same answer (session-state.ts reviewPlan).
        const review = reviewPlan({
          // Level A (supervisor-settings.ts): every finished owner turn is reviewed,
          // not only hard work; commit and Copilot turns stay unreviewed as before.
          // An injected daemon (a test) keeps level A off unless its state says so,
          // the same rule as its `supervisors` (supervisorPicks).
          // Creative work (owner, 2026-11-19): the reviewer only on request
          // (`/review`), and the fix rounds that request starts.
          supervised: creative
            ? reviewAsked || fixRound !== undefined
            : supervised || (kind === undefined && readSupervisor(this.opts.stateRoot, this.opts.providers === undefined ? undefined : { everyTask: false, provider: '', model: '' }).everyTask),
          requested: creative && (reviewAsked || fixRound !== undefined),
          status: result.outcome.status,
          asked: result.outcome.asked === true,
          ownFiles: work === null ? null : work.files.length,
          callsMayHaveWritten: touched.size > 0 || startedBackground,
          inFix: fixRound !== undefined,
          foreignFiles: split?.foreign.length ?? 0,
          report: result.outcome.report,
        });
        // A Copilot turn never measured git (see measuredBefore): no branch
        // either, or a state folder inside a checkout would read as "git did
        // not answer" instead of "not measured here".
        const branch = kind === 'copilot' ? null : await currentBranch(endDir).catch(() => null);
        // The file LIST is capped rather than sent whole: a turn that touched
        // four hundred files would otherwise push a megabyte through a socket,
        // and into the log, to draw six lines.
        const compassWork =
          work === null
            ? null
            : {
                files: work.files.length,
                added: work.added,
                removed: work.removed,
                committed: work.committed,
                uncommitted: work.uncommitted,
                names: work.files.slice(0, 8).map((f) => f.path),
              };
        if (!finished && work !== null && work.uncommitted && work.files.length > 0) {
          unfinished = {
            provider: result.provider,
            status: result.outcome.asked === true ? 'asked' : result.outcome.status,
            branch,
            files: work.files.length,
            names: work.files.slice(0, 8).map((f) => f.path),
          };
        } else if (!finished && turnBase !== null && after === null) {
          // A repository whose state could not be read after the run: said as
          // that, never as "nothing changed" -- a failed run no longer
          // auto-commits, so this note is the only word the owner gets.
          unfinished = { provider: result.provider, status: result.outcome.asked === true ? 'asked' : result.outcome.status, branch, files: -1, names: [] };
        }

        const sessionSpent = this.ledger.forSession(sessionId);
        // What the turn did, in the worker's own words, for the compass's
        // OVAJ POTEZ row (owner, 2026-10-02). Only on a finished answer: a
        // failed, blocked or stopped turn's words are already the ISHOD row.
        // The worker's prose of THIS turn (everything after the last user
        // message) is read too: its URAĐENO line is often there and not in a
        // report handed over through `done`. A log that cannot be read costs
        // the prose, never the summary or the turn.
        let saidThisTurn: string[] = [];
        // Read on every outcome, not only 'done': the time split below is
        // wanted most on the turns that failed after an hour.
        const now = await this.store.load(sessionId).catch((e: unknown) => {
          console.error(`turn summary: session log not read, URAĐENO searched in the report only, no time split: ${String(e)}`);
          return null;
        });
        const timing = now === null ? null : turnTiming(now.records, Date.parse(userAt), Date.parse(at));
        // Senka PROPOSES creative work (creative.ts) once per session: a finished
        // person's turn that drove Cinema 4D or Blender in a folder without a
        // code proof. Only the person's click on the button switches it on.
        const proposeCreative =
          !creative &&
          now !== null &&
          !now.creative &&
          kind === undefined &&
          fixRound === undefined &&
          result.outcome.status === 'done' &&
          !proposedBefore(now.records) &&
          drovesScene(now.records.filter((r) => r.at >= userAt)) &&
          (await findProof(endDir).catch(() => ({ cmd: 'unreadable' }))) === null;
        const reportFull = proposeCreative ? result.outcome.report + proposalNote((await this.replyLangOf(by)) === 'sr') : result.outcome.report;
        const appServer = this.opts.copilotBridge?.names.mcpServer ?? '';
        // A Copilot turn answers the app's chat, which needs its addresses in the text; it keeps the app's gallery as before.
        const moved = kind === 'copilot' ? null : moveLinks(reportFull);
        const reportOut = moved?.text ?? reportFull;
        const media: AnswerMedia[] =
          now === null
            ? []
            : moved === null
              ? appServer === '' ? [] : turnMedia(now.records, appServer, userAt)
              : await this.answerMediaOf(sessionId, now.records, now.parent, appServer, userAt, moved.links);
        if (result.outcome.status === 'done') {
          if (now === null) console.error(`turn summary: session ${sessionId} log not found, URAĐENO searched in the report only`);
          const recs = now?.records ?? [];
          // Only the FINISHING worker's last run of prose. A worker that wrote
          // "URAĐENO: ... testovi prolaze" and then failed over to another
          // (router.ts, no user record between them) must not lend its claim
          // to the one that finished.
          for (let i = recs.length - 1; i >= 0; i--) {
            const r = recs[i];
            if (r === undefined || r.t === 'user' || r.t === 'flush') break;
            if (r.t !== 'assistant') continue;
            if (r.provider !== result.provider) break;
            if (typeof r.text === 'string') saidThisTurn.unshift(r.text);
          }
        }
        let summary: ReturnType<typeof deriveTurnSummary> = null;
        if (result.outcome.status === 'done') {
          // A courtesy: whatever goes wrong here costs the summary, never the turn.
          try {
            summary = deriveTurnSummary(result.outcome.report, saidThisTurn);
          } catch (e) {
            console.error(`turn summary: not derived: ${String(e)}`);
          }
        }
        await this.store.append(sessionId, {
          t: 'outcome',
          at,
          provider: result.provider,
          ...(u?.model !== undefined && u.model !== '' ? { model: u.model } : {}),
          tokens: tokensOrNull(sessionSpent),
          status: result.outcome.status,
          report: reportOut,
          // The compass, recorded so a replay can draw it. Measured, never
          // recomputed on replay: the worktree may be gone by then.
          branch,
          work: compassWork,
          // The proof behind the answer: drawn on the session page only.
          ...(result.outcome.evidence !== undefined ? { evidence: result.outcome.evidence } : {}),
          // What the context was made of and which instructions applied (docs/PLAN-kontekst-i-primenjena-pravila.md).
          ...this.turnContextOf(sessionId, now?.records ?? [], result.outcome.usage),
          // The Playbook's structured result, kept only here on the outcome (owner, 2026-11-28: no new store).
          ...(result.outcome.result !== undefined ? { result: result.outcome.result } : {}),
          ...(result.outcome.resultProblem !== undefined ? { resultProblem: result.outcome.resultProblem } : {}),
          // The plan the person asked for, apart from the report: the chat
          // draws it under the report, the Plan page alone (plan-doc.ts).
          ...(result.outcome.plan !== undefined ? { plan: result.outcome.plan } : {}),
          ...(media.length > 0 ? { media } : {}),
          ...(summary !== null ? { summary: summary.text, summarySource: summary.source } : {}),
          // The class it ran at, so two failures in a row can climb one. Not on
          // a fix round: it is the same task, and its 'done' would hide the
          // rejection that may follow it.
          ...(finalKlass !== undefined && fixRound === undefined ? { klass: finalKlass } : {}),
          ...(finalKlass !== undefined && fixRound === undefined && planShaped ? { planShaped: true } : {}),
          ...(result.outcome.proposal !== undefined
            ? { proposalId: result.outcome.proposal.id, proposalPath: result.outcome.proposal.path }
            : {}),
          // "Done and proven" and "done, nothing verified" are different claims.
          // Recorded rather than only broadcast, so the distinction survives a
          // reload and is there when someone decides whether to merge.
          ...(result.outcome.proof !== undefined ? { proof: result.outcome.proof.kind } : {}),
          // Plan steps still open when the run finished after its automatic
          // continues. Recorded so the rail's icon, reading this back through
          // Store.list() after a reload, does not draw "done" as finished.
          ...(result.outcome.openSteps !== undefined ? { openSteps: result.outcome.openSteps } : {}),
          // Recorded, not just broadcast: the REPLAY reads this too. Without it
          // a reopened session hands the model its own prose answer twice --
          // once as the assistant record written while it streamed, once as
          // this report.
          ...(result.outcome.reportWasStreamed === true ? { reportWasStreamed: true } : {}),
          // A supervisor's word follows this outcome: the panel draws it as
          // "waiting for the review", not as the final answer, until it comes.
          ...(review !== null ? { reviewDue: true } : {}),
          // A "done" that ended with plan steps open is not finished work.
          // Until 2026-09-26 only the scorecard kept this ('done-open'), so the
          // panel and every replay read a plain "done" over a run that had
          // changed 0 files and left 4 steps open.
          ...(result.outcome.openSteps !== undefined ? { openSteps: result.outcome.openSteps } : {}),
          // Where the turn's time went (turn-timing.ts): model, proof, tests, waiting, tools.
          ...(timing !== null ? { timing } : {}),
        });
        // Where the work stands now that the turn has ended -- measured, and
        // written into the conversation when the state changed (owner 2026-10-26).
        void this.track(() => this.reportBranchState(sessionId), sessionId);
        const status = result.outcome.status;
        if ((status === 'stopped' && result.outcome.switched !== true) || status === 'failed' || status === 'exhausted') {
          const kindOf: InterruptionKind = status === 'stopped' ? 'stop' : status === 'exhausted' ? 'step-limit' : 'error';
          void this.track(() => this.noteInterruption(sessionId, kindOf, { detail: result.outcome.report }));
        }
        // Two-way talk, part 4: once the outcome is RECORDED, the newest done
        // report goes to the app unless room_review already saved a weekly report.
        if (result.outcome.status === 'done' && result.outcome.asked !== true && !weeklyDigestSaved) {
          void this.track(() => this.reportToApp(sessionId, result.outcome.report, kind === 'copilot' ? actor : undefined), sessionId);
        }
        // The turn's answer into the app's Copilot session of the folder Senka rendered into.
        void this.track(() => this.mirrorToApp(sessionId), sessionId);
        // The report onto the session's page, now that it is recorded
        // (writeSessionDoc). A plan page still waiting out its quiet spell is
        // written in the same go, so two writes never race for one page.
        if (result.outcome.status === 'done') {
          const waiting = this.planDocPending.get(sessionId);
          if (waiting !== undefined) {
            clearTimeout(waiting.timer);
            this.planDocPending.delete(sessionId);
          }
          void this.track(() => this.writeSessionDoc(sessionId, waiting?.steps), sessionId);
        }
        // One row for the scorecard (scorecard.ts). Its failure costs the row,
        // never the turn -- and is said on the log.
        await appendScore(this.scorecardFile(), {
          kind: 'turn',
          at,
          session: sessionId,
          provider: result.provider,
          ...(u?.model !== undefined && u.model !== '' ? { model: u.model } : {}),
          ...(finalKlass !== undefined ? { klass: finalKlass } : {}),
          // A question and a finish with plan steps left are not "done" work,
          // and must not count as it.
          ...(result.stepCap !== undefined ? { stepCap: result.stepCap } : {}),
          status: result.outcome.asked === true ? 'question' : result.outcome.openSteps !== undefined ? 'done-open' : result.outcome.status,
          ...(result.outcome.proof !== undefined ? { proof: result.outcome.proof.kind } : {}),
          ...(turnUsd !== null ? { usd: turnUsd } : {}),
          ...(u !== undefined ? { inputTokens: u.inputTokens, outputTokens: u.outputTokens, cachedTokens: u.cachedTokens } : {}),
          ...(u?.cacheWriteTokens !== undefined ? { cacheWriteTokens: u.cacheWriteTokens } : {}),
          ...(u?.thinkingTokens !== undefined ? { thinkingTokens: u.thinkingTokens } : {}),
          // The depth the worker that finished was asked for (docs/PLAN-effort.md Faza 0).
          ...((): { effort?: string } => {
            const e = tune?.(result.provider)?.effort;
            return e !== undefined ? { effort: e } : {};
          })(),
          ...(arm !== undefined ? { abArm: arm.id } : {}),
          effortStage: stage.stage,
          ...ponytailMark(result.provider),
          ...(timing !== null ? { timing } : {}),
          fixRound: fixRound?.round ?? 0,
        }).catch((e: unknown) => console.error(`scorecard: turn row not written: ${String(e)}`));
        if (result.outcome.status === 'review' && result.outcome.proposal !== undefined) {
          this.proposals.set(result.outcome.proposal.id, {
            sessionId,
            proposal: result.outcome.proposal,
            at,
            turnAt: userAt,
          });
        }
        if (result.outcome.status === 'blocked' && result.outcome.pending !== undefined) {
          await this.store.append(sessionId, {
            t: 'approval',
            at,
            fingerprint: result.outcome.pending.fingerprint,
            reason: result.outcome.pending.reason,
            call: result.outcome.pending.call,
            granted: false,
          });
        }
        // The phone hears about a turn that stopped to ASK -- an approval or a
        // question -- because nobody may be looking at this screen. Not
        // awaited: a slow push service must not hold the turn's answer.
        // A diff held for the owner's accept is the same kind of stop.
        const heldDiff = result.outcome.status === 'review' && result.outcome.proposal !== undefined;
        if (result.outcome.status === 'blocked' || heldDiff || result.outcome.asked === true) {
          void this.track(() => this.notifyOwner(sessionId, result.outcome.asked === true ? 'question' : 'approval'));
        }

        const done = result.outcome.status === 'done' &&
          result.outcome.asked !== true &&
          (result.outcome.openSteps?.length ?? 0) === 0 &&
          snap.planOnly !== true &&
          by !== AUTO_COMMIT_BY &&
          (by === undefined || isOwner(fixRound === undefined ? by : turnPerson(by, snap.records) ?? '', this.people));

        // The plan page is final before anyone is told it is ready.
        await this.flushPlanDoc(sessionId);
        if (snap.planOnly === true && result.outcome.status === 'done' && result.outcome.asked !== true) {
          void this.track(() => this.notifyPlanReady(sessionId));
        }

        this.broadcast(sessionId, {
          type: 'outcome',
          provider: result.provider,
          ...(u?.model !== undefined && u.model !== '' ? { model: u.model } : {}),
          status: result.outcome.status,
          report: reportOut,
          plan: result.outcome.plan ?? null,
          media,
          // The panel already drew these words as they streamed in, so it must
          // not draw them a second time inside the outcome box. Carried as a
          // fact rather than acted on here: the transcript and the fan-out
          // cards both still want the text.
          reportWasStreamed: result.outcome.reportWasStreamed === true,
          reviewDue: review !== null,
          pending: result.outcome.pending ?? null,
          // The diff itself is not broadcast: it can be megabytes, and the client
          // fetches it by id when it is ready to show it.
          proposal:
            result.outcome.proposal === undefined
              ? null
              : { id: result.outcome.proposal.id, path: result.outcome.proposal.path, isNew: result.outcome.proposal.isNew },
          proof: result.outcome.proof ?? null,
          openSteps: result.outcome.openSteps ?? null,
          // For the compass -- the same capped shape the record carries.
          branch,
          work: compassWork,
          summary: summary?.text ?? null,
          summarySource: summary?.source ?? null,
          usd: sessionSpent.usd,
          // What the compass shows (owner, 2026-10-01); `usd` stays for later.
          tokens: tokensOrNull(sessionSpent),
        });
        // Attempts are recorded even on success: they are how a human sees that
        // a provider was skipped, rather than wondering why the answer changed.
        for (const a of result.attempts) {
          if (a.result !== 'completed') {
            // Its failure costs the line, never the review below: the outcome
            // already says (reviewDue) that a supervisor's word follows it.
            await this.store
              .append(sessionId, { t: 'provider', at, id: a.provider, event: 'failed', detail: `${a.result}: ${a.detail}` })
              .catch((e: unknown) => console.error(`provider attempt not recorded for ${sessionId}: ${String(e)}`));
          }
        }

        /**
         * The supervisor's REVIEW, when a supervised turn says it is done and
         * actually changed files. PASS is said and nothing else happens. FIX
         * sends the work back for another round, up to MAX_FIX_ROUNDS, and
         * after that the person is told -- the work is never silently accepted
         * and never silently discarded.
         */
        const round = fixRound?.round ?? 0;
        // A turn that ended by ASKING the owner is not finished work: nothing
        // is reviewed, verified or sent into a fix round before the answer
        // (reviewPlan is null for it, and for every unsupervised turn).
        if (review !== null) {
          // Its own try, like the gate: the outcome is already stored, and a
          // fault here must not turn a finished turn into a failed request.
          try {
            if (review === 'skip-unmeasured') {
              // Not a repository, or the measurement failed: there is nothing
              // to show a reviewer, and saying so beats an unexplained silence.
              await this.supervisorSays(sessionId, {
                stage: 'review',
                verdict: 'SKIPPED',
                round,
                worker: result.provider,
                text: 'could not measure what this turn changed (not a git repository, or the diff could not be read) -- the work was NOT reviewed',
              });
            } else if (review === 'skip-no-changes') {
              // Its own verdict, not SKIPPED: the panel draws SKIPPED red, and
              // a turn that wrote nothing is not a failure (owner, 2026-10-25).
              await this.supervisorSays(sessionId, {
                stage: 'review',
                verdict: 'NO CHANGES',
                round,
                worker: result.provider,
                text: 'this turn changed no files -- nothing to review',
              });
            } else if (review === 'skip-owner') {
              // Waiting on the owner's decision, with nothing of its own
              // written: the ask_owner case said in prose ("➡️ NEXT: your
              // decision on the breakpoint"). Reviewing it asks the reviewer to
              // judge work the owner has not decided on yet -- measured
              // 2026-09-25, it demanded exactly that code and rejected the turn.
              await this.supervisorSays(sessionId, {
                stage: 'review',
                verdict: 'SKIPPED',
                round,
                worker: result.provider,
                text: 'the answer waits on your decision and changed no files of its own -- nothing to review until you answer',
              });
            } else if (review === 'review' && (work !== null || creative)) {
              // Creative work on request: the scene lives outside any repository, so no files were measured.
              const reviewed = work ?? { files: [], added: 0, removed: 0 };
              // A fix round is ALWAYS reviewed: it may correct lines without
              // growing any file, or only run the checks it was asked for, and
              // skipping it would let the last FIX end the chain as a pass.
              const landed = await landedNote(endDir);
              const next = await this.review(sessionId, {
                // What was said while the work ran -- taken in by the worker,
                // or still queued because the turn was already finishing --
                // is part of the task. Carried into any fix round as its
                // task, so the later words stay with the chain.
                task: taskWithLaterWords(fixRound?.task ?? executionTask ?? askedWithProposal(text, pickedRecords(snap.records)), [
                  ...(this.heardMidTurn.get(sessionId) ?? []),
                  ...(this.inbox.get(sessionId) ?? []).map((m) => wordsOf(m)),
                ]),
                klass: finalKlass as TaskClass,
                // Settled by now: `done` waited for it (agent-loop.ts).
                direction: gateAsked !== null ? await gateAsked : knownDirection,
                // The reviewer judges the proof too: it is off the chat, not gone.
                // The plan is part of the answer judged (plan-doc.ts withPlan).
                report:
                  result.outcome.evidence !== undefined
                    ? `${withPlan(result.outcome.report, result.outcome.plan)}\n\n[evidence, shown on the session page]\n${result.outcome.evidence}`
                    : withPlan(result.outcome.report, result.outcome.plan),
                files: reviewed.files.map((f) => f.path),
                added: reviewed.added,
                removed: reviewed.removed,
                foreign: split?.foreign ?? [],
                ...(result.outcome.proof !== undefined ? { proof: result.outcome.proof.kind } : {}),
                round,
                ...(fixRound?.verifyRound !== undefined ? { verifyRound: fixRound.verifyRound } : {}),
                ...(landed !== undefined ? { landed } : {}),
                earlier: fixRound?.earlier ?? [],
              }, { provider: result.provider, workDir: endDir }, fixRound?.reviewer, replyLang);
              if (next !== null) followUp = explicit && chosen !== undefined ? { ...next, prefer: chosen } : next;
            } else if (review === 'skip-foreign') {
              // Said, so "not reviewed" never reads as "reviewed and fine": the
              // folder changed, but not by this turn.
              await this.supervisorSays(sessionId, {
                stage: 'review',
                verdict: 'SKIPPED',
                round,
                worker: result.provider,
                text: `this turn changed no files of its own; ${split?.foreign.length ?? 0} file(s) changed in the folder by another session were not reviewed as this turn's work`,
              });
            }
          } catch (e) {
            // Not "NOT reviewed" for certain: the fault may have come from the
            // verifier AFTER a review passed. Said as what is known.
            await this.supervisorSays(sessionId, { stage: 'review', verdict: 'UNAVAILABLE', round, worker: result.provider, text: `internal fault during review or verification: ${String(e)} -- the work is NOT accepted as reviewed and verified` }).catch((e2: unknown) => {
              // The verdict itself could not be said: the panel's NEVER CAME
              // rescue is what is left, and the daemon log says why.
              console.error(`review fault not recorded for ${sessionId}: ${String(e2)} (fault: ${String(e)})`);
            });
          }
        }

        const verdict = this.lastReviewVerdict.get(sessionId);
        const accepted = review !== 'review' || verdict === 'PASS' || verdict === 'VERIFIED' || verdict === 'ACCEPTED';
        if (done && accepted) {
          ready = { report: result.outcome.report, began, background: backgroundAtAnswer };
        }

        // The owner's daily log. After the review, so the measured line carries
        // its verdict; BEFORE auto-memory, whose delegate call must not be able
        // to cost the log. Its failure costs the entry, never the turn -- and is
        // said on screen.
        if (paths.vault !== null) {
          const mine = journalBuffer.filter((b) => b.provider === result.provider).map((b) => b.entry);
          const dropped = journalBuffer.length - mine.length;
          if (dropped > 0) {
            this.broadcast(sessionId, { type: 'error', detail: `Obsidian log: ${dropped} entr${dropped === 1 ? 'y' : 'ies'} from a provider that failed mid-turn were not written` });
          }
          await this.writeTurnJournal(sessionId, snap, text, result, work, mine, paths.vault, turnStarted, endDir).catch((e: unknown) => {
            console.error(`journal: not written: ${String(e)}`);
            this.broadcast(sessionId, { type: 'error', detail: `Obsidian log not written: ${String(e)}` });
          });
        }

        // Auto-Memorija hook.
        //
        // NOT in plan mode. This runs a second worker that writes a markdown
        // file to disk, with `autoApprove: true` and `allowWrite` -- which is
        // exactly the class of effect the mode refuses, done behind the
        // person's back after a turn they asked not to touch anything.
        //
        // And it would NOT have been caught downstream: the context built for
        // this delegate below is its own literal, so it never carried
        // `planOnly` at all. Measured while writing this -- the guard here is
        // the real one, not a belt over a brace.
        /**
         * Only when the turn actually LEFT something worth remembering.
         *
         * This runs a second model, and the owner pays for it. Measured
         * 2026-09-22 on his screen: a turn that cost $0.11 was followed by an
         * auto-memory run costing $0.30 -- nearly three times the work itself,
         * for a turn whose whole output was a plan. He had not asked for it,
         * could not see why "claude" appeared under a Gemini session, and had
         * no way to turn it off.
         *
         * So it now needs a reason to run: the turn must have changed something
         * on disk. A conversation, a question, a plan that was never carried out
         * -- none of them have a decision to record, and paying a second model
         * to summarise them was spending for nothing.
         */
        const wroteSomething = work !== null && work.files.length > 0;
        // The memory folder of THIS session's repository, not a fixed one.
        // Not after a question: the work is waiting on the owner, and a memory
        // of "what was decided" would record a decision nobody has made yet.
        const memoryDir = wroteSomething && result.outcome.status === 'done' && result.outcome.asked !== true
          ? await this.memoryDirFor(snap).catch((e: unknown) => {
              console.error(`auto-memory skipped for ${snap.workDir}: ${String(e)}`);
              return undefined;
            })
          : undefined;
        if (
          result.outcome.status === 'done' &&
          memoryDir !== undefined &&
          !snap.planOnly &&
          kind !== 'copilot' &&
          this.opts.autoMemory !== false &&
          wroteSomething
        ) {
          const up = this.router.eligible([]);
          if (up.length > 0) {
            const memTask = await memoryTaskFor(memoryDir, text, result.outcome.report); // memory-index.ts
            /**
             * The SAME model that did the work, wherever it is still available.
             *
             * It used to classify the memory task on its own and pick whatever
             * that suggested, so a session the owner had deliberately set to
             * Gemini quietly billed Claude for the follow-up -- which is exactly
             * what he saw and could not explain. Choosing the provider that just
             * ran keeps one session on one model, and falls through to the
             * ordinary choice only when that one is no longer up.
             */
            const memBase =
              up.find((p) => p.id === result.provider) ??
              up.find((p) => p.id === pickProvider(memTask, up.map((x) => x.id), this.balanceArg()).provider) ??
              up[0];
            // Writing down what was learned is summarising: the vendor's main
            // model at low depth, never a small model.
            const memTuning = memBase === undefined ? undefined : this.tunerFor('light')(memBase.id);
            const worker =
              memBase !== undefined && memTuning != null && memBase.at !== undefined ? memBase.at(memTuning) : memBase;

            if (worker) {
              this.broadcast(sessionId, { type: 'delegate-start', provider: worker.id, task: 'Auto-memory: saving decisions and learnings' });

              // What is there BEFORE the writer runs, so the daemon -- not the
              // model -- can index exactly what it added. See memory-index.ts.
              // A failure here costs the INDEX, never the turn: logged, and the
              // writer still runs. Null -- not an empty set -- because an empty
              // "before" would make every existing memory look new and append
              // lines the owner deliberately left out of MEMORY.md.
              const memBefore = await mkdir(memoryDir, { recursive: true })
                .then(() => memorySnapshot(memoryDir))
                .catch((e: unknown) => {
                  console.error(`auto-memory: cannot prepare ${memoryDir}, index skipped: ${String(e)}`);
                  return null;
                });

              const r = await delegate({
                provider: worker,
                ctx: {
                  /**
                   * The memory folder IS this worker's work folder.
                   *
                   * It used to inherit the session's folder, and the write
                   * fence (policy.ts: writes only inside workDir) refused the
                   * one path it had been told to write to -- so the model wrote
                   * the file where it was allowed, into the repository. Measured
                   * 2026-09-25: 15 memory files untracked in senka/memory/,
                   * none in ~/.claude/projects. Reads stay free everywhere, so
                   * the writer still sees the code it is summarising.
                   */
                  workDir: memoryDir,
                  scope: [],
                  approved: snap.approved,
                  reviewWrites: false,
                  autoApprove: true,
                  // Carried even though the caller already skips this whole
                  // block in plan mode. The skip is a condition someone can
                  // edit; the gate is the thing that actually refuses.
                  planOnly: snap.planOnly,
                  // The memory writer is a worker like any other, and the
                  // owner's checks are about effects rather than about who
                  // asked for them.
                  hooks: this.hooks,
                  sessionId,
                  onHookVerdict: this.hookRecorder(sessionId),
                },
                system: this.opts.system,
                task: memTask,
                allowWrite: true,
                ...(mcp !== null ? { mcp } : {}),
                shouldStop: () => this.cancelled.has(sessionId),
              });
              
              if (r.usage !== undefined && (r.usage.inputTokens > 0 || r.usage.outputTokens > 0)) {
                const priced = priceOf(r.usage.model, r.usage, worker.id);
                this.ledger.add(sessionId, priced);
                this.broadcast(sessionId, {
                  type: 'cost',
                  provider: worker.id,
                  model: r.usage.model,
                  input: r.usage.inputTokens,
                  output: r.usage.outputTokens,
                  usd: priced.usd,
                  sessionTotal: this.ledger.forSession(sessionId),
                });
              }
              this.broadcast(sessionId, { type: 'delegate-done', provider: worker.id, steps: r.steps });

              // Indexed by the daemon, and the cached knowledge for this folder
              // dropped, so the next turn reads the new memory instead of the
              // set loaded before it existed.
              if (memBefore !== null) {
                const after = await indexNewMemories(memoryDir, memBefore.files).catch((e: unknown) => ({
                  added: [] as readonly string[],
                  failed: [{ file: 'MEMORY.md', why: String(e) }],
                }));
                if (after.added.length > 0) {
                  console.log(`auto-memory: indexed ${after.added.length} new memor${after.added.length === 1 ? 'y' : 'ies'} in ${memoryDir}`);
                }
                // Updating an existing memory is now ASKED for (rather than
                // writing a duplicate), so a changed memory is named as an
                // update, on the log. The index is the system's: a writer that
                // rewrites MEMORY.md is still said on screen.
                const touched = await changedSince(memoryDir, memBefore).catch(() => [] as readonly string[]);
                const indexTouched = touched.filter((f) => f === 'MEMORY.md');
                // changedSince also names files that are GONE: a deleted memory
                // is the owner's data lost, said as such -- not as "untyped".
                const now = await memorySnapshot(memoryDir).then(
                  (s) => s,
                  (e: unknown) => String(e),
                );
                const nowFiles = typeof now === 'string' ? null : now.files;
                const deleted = nowFiles === null ? [] : touched.filter((f) => f !== 'MEMORY.md' && !nowFiles.has(f));
                const updated = touched.filter((f) => f !== 'MEMORY.md' && !deleted.includes(f));
                if (updated.length > 0) console.log(`auto-memory: updated existing memor${updated.length === 1 ? 'y' : 'ies'} in ${memoryDir}: ${updated.join(', ')}`);
                // Every memory written in this run must carry Claude Code's
                // metadata.type -- one memory system, read by both.
                const fresh = nowFiles === null ? [] : [...nowFiles].filter((f) => !memBefore.files.has(f));
                const untyped: string[] = [];
                for (const f of [...fresh, ...updated]) {
                  const body = await readFile(join(memoryDir, f), 'utf8').catch(() => null);
                  const t = body === null ? null : memoryType(body);
                  if (t === null || !MEMORY_TYPES.has(t)) untyped.push(f);
                }
                const problems = [
                  ...after.failed.map((f) => `${f.file} not indexed: ${f.why}`),
                  ...(indexTouched.length > 0 ? ['the memory writer changed MEMORY.md, which the system keeps'] : []),
                  ...(deleted.length > 0 ? [`the memory writer DELETED existing memor${deleted.length === 1 ? 'y' : 'ies'}: ${deleted.join(', ')}`] : []),
                  ...(typeof now === 'string' ? [`memory type check skipped, the folder could not be read: ${now}`] : []),
                  ...(untyped.length > 0 ? [`memory without a valid metadata.type (user|feedback|project|reference): ${untyped.join(', ')}`] : []),
                ];
                for (const p of problems) {
                  console.error(`auto-memory: ${p}`);
                  this.broadcast(sessionId, { type: 'error', detail: `auto-memory: ${p}` });
                }
              }
              this.contextService.invalidate(memoryDir);
            }
          }
        }
      } else {
        // A pinned pick (the person named the worker) and the one worker that
        // took over: each named, with its real reason -- "every provider is
        // unavailable" would be false.
        const pinnedPick = explicit && kind !== 'commit' ? result.attempts[0] : undefined;
        const takeover = pinnedPick !== undefined ? result.attempts[1] : undefined;
        const detail =
          pinnedPick !== undefined
            ? takeover !== undefined
              ? `${pinnedPick.provider} (picked by you) failed: ${pinnedPick.detail}. ${takeover.provider} took the task over and failed too: ${takeover.detail}.`
              : `${pinnedPick.provider} (picked by you) failed: ${pinnedPick.detail}. No other worker could take the task over.`
            : result.kind === 'no_eligible_worker'
              ? `no worker has: ${result.requires.join(', ')}`
              : whyNoneFinished(result.attempts, this.router.status().filter((c) => supportsVisual(c.providerId)));
        // Tokens on this stop too, so it gets a compass on replay. The total is
        // what the LEDGER holds: a failed attempt's usage is not reported by
        // the router (router.ts carries only provider/result/detail), so this
        // is the session's earlier turns, not what the failures cost.
        const spentNone = tokensOrNull(this.ledger.forSession(sessionId));
        await this.store.append(sessionId, {
          t: 'outcome',
          at,
          provider: '-',
          tokens: spentNone,
          status: result.kind,
          report: detail,
          ...(finalKlass !== undefined && fixRound === undefined ? { klass: finalKlass } : {}),
          ...(finalKlass !== undefined && fixRound === undefined && planShaped ? { planShaped: true } : {}),
        });
        this.broadcast(sessionId, { type: 'outcome', provider: '-', status: result.kind, report: detail, pending: null, tokens: spentNone });
        void this.track(() => this.noteInterruption(sessionId, 'error', { detail }));
        // No provider finished, so no words are written -- but a model was
        // told "noted", and that is said rather than left to look recorded.
        if (journalBuffer.length > 0) {
          this.broadcast(sessionId, { type: 'error', detail: `Obsidian log: ${journalBuffer.length} entr${journalBuffer.length === 1 ? 'y' : 'ies'} not written -- no provider finished this turn` });
        }
      }
    } finally {
      // A turn that threw before its outcome still ends its gate, recorded.
      await settleGate(this.cancelled.has(sessionId) ? 'stopped by you before the supervisor answered' : 'the turn ended before the supervisor answered');
      stopped = this.cancelled.has(sessionId);
      this.busy.delete(sessionId);
      this.turns.delete(sessionId);
      // A merge that stopped during this turn is written now, after the turn's own outcome.
      this.flushMergeOutcome(sessionId);
      this.cancelled.delete(sessionId);
    }

    // A message that arrived after the loop's last step -- or during a turn
    // that never asked for one (a commit) -- runs now, in the same tick the
    // session was freed, so no other message can slip in between and nothing
    // waits behind auto-commit. A pending fix round takes it instead: that
    // round's first step empties the inbox.
    if (followUp === null || stopped) this.flushInbox(sessionId);

    if (followUp !== null && stopped) {
      const f = followUp;
      await this.supervisorSays(sessionId, {
        stage: 'review',
        verdict: 'SKIPPED',
        round: f.fixRound.round,
        text: `fix round ${f.fixRound.round} not started: stopped by you. What the supervisor asked for is above.`,
      }).catch(() => {});
      return;
    }

    // The fix round, as an ordinary turn of the same session: same history,
    // same tools, same log -- and its instructions stored as a message from
    // "supervisor", so the transcript shows who asked for what.
    if (followUp !== null) {
      const f = followUp;
      /** The round broke by itself -- not taken over by the owner's next message. */
      let roundBroke = false;
      await this.send(sessionId, f.text, f.prefer, 'supervisor', undefined, f.fixRound).catch(async (e: unknown) => {
        roundBroke = !/already running a turn/.test(String(e));
        // Either the slot was taken before the round could claim it, or the
        // round itself broke. Stored and flagged either way: a fix that was
        // asked for and never happened must not leave the session looking done.
        const detail = /already running a turn/.test(String(e))
          ? `fix round ${f.fixRound.round} did not start: another message took the session first`
          : `fix round ${f.fixRound.round} failed: ${String(e)}`;
        await this.supervisorSays(sessionId, { stage: 'escalated', verdict: 'SKIPPED', round: f.fixRound.round, text: detail }).catch(() => {});
        await this.store
          // Not 'rejected': the supervisor asked for a fix that never happened,
          // which is a different thing to tell the person than "it refused".
          .append(sessionId, { t: 'outcome', at: new Date().toISOString(), provider: 'supervisor', status: 'fix-skipped', report: detail })
          .catch(() => {});
      });
      // A round that broke before its first step never emptied the inbox.
      // No-op when it is empty, or when another turn holds the session (that
      // turn takes it).
      this.flushInbox(sessionId);
      // The fix round's own end decided about committing -- unless it never got
      // to one. Then the work finished before it is still loose, and commits
      // here rather than waiting for a turn that may never come.
      if (roundBroke && finished && kind !== 'commit') await this.autoCommitIfDue(sessionId);
      // Not auto-merged here: the supervisor asked for a fix that has not
      // happened, and its fix-skipped note already says so. Work the reviewer
      // objected to lands only when the owner presses merge.
      return;
    }

    // Auto-commit, AFTER the session is released and only when no fix round
    // follows (that round's end commits the finished work instead). A commit
    // turn never triggers another: the recursion guard is the KIND of turn, not
    // the dirty count, which stays above zero whenever a worker leaves a file
    // out on purpose and would loop forever.
    if (finished && !stopped && kind !== 'commit') {
      if (!(await this.autoCommitIfDue(sessionId))) ready = undefined;
    } else if (unfinished !== null && !stopped && kind !== 'commit') {
      await this.unfinishedNote(sessionId, unfinished);
    }
    // Auto-merge, after any commit that turn made: an ordinary turn whose work
    // the model committed itself, and the commit turn's own end. Merged only
    // when nothing is loose -- half-committed work is not what was asked for.
    if (finished && !stopped) await this.autoMergeIfDue(sessionId);
    // A subtask continued from the panel ends here too, not only through mcpTurn; after its auto-commit.
    if (kind !== 'commit') await this.subtaskEnded(sessionId).catch((e: unknown) => console.error(`subtasks: the end of ${sessionId} was not handled -- ${String(e)}`));
    if (ready !== undefined && !stopped && generation === completion.generation) completion.ready = ready;
  }

  /**
   * Put this session's branch in the merge queue by itself, when the owner
   * switched it on (asked for 2026-09-27, beside auto-commit) and there is
   * committed work to land. Silent for the ordinary reasons not to -- switched
   * off, plan mode, a turn running, nothing new, work still loose, on the
   * integration branch -- and said, on screen and in the transcript, when it
   * could not decide (git did not answer) or could not queue.
   *
   * A merge that stopped (needs you / failed) is NOT queued again after every
   * turn: only when the branch has moved past the commit it stopped on. The
   * owner's "try again" is the other way back.
   */
  private async autoMergeIfDue(sessionId: string): Promise<void> {
    // Never throws: it runs at a turn's end and unawaited from the mode route,
    // where an escaped error would either fail the turn or vanish unhandled.
    try {
      await this.autoMergeCheck(sessionId);
    } catch (e) {
      await this.autoMergeSkipped(sessionId, String(e));
    }
  }

  /**
   * Say why auto-merge did not run: console, screen and transcript -- the
   * screen alone is lost when the panel shows another session. The same cause
   * twice in a row is said once: a repository with nowhere to merge would
   * otherwise add a line to the transcript (and to the model's history) after
   * every turn.
   */
  private async autoMergeSkipped(sessionId: string, why: string): Promise<void> {
    // A skip is tried again by itself, a few times and further apart; only then is the button named.
    const n = (this.autoMergeRetries.get(sessionId) ?? 0) + 1;
    const again = n <= AUTO_MERGE_RETRIES;
    if (again) {
      this.autoMergeRetries.set(sessionId, n);
      const timer = setTimeout(() => {
        this.autoMergeTimers.delete(timer);
        void this.track(() => this.autoMergeIfDue(sessionId), sessionId);
      }, AUTO_MERGE_RETRY_MS * n);
      timer.unref();
      this.autoMergeTimers.set(timer, sessionId);
    }
    const report = `auto-merge skipped: ${why} -- ${again ? 'Senka tries again by itself' : 'press merge to merge by hand'}`;
    console.error(`session ${sessionId}: ${report}`);
    const previous = this.autoMergeSaid.get(sessionId);
    this.autoMergeSaid.set(sessionId, { report, at: new Date().toISOString(), retrying: again });
    if (previous?.report === report) return;
    this.broadcast(sessionId, { type: 'error', detail: report });
    await this.store
      .append(sessionId, { t: 'outcome', at: new Date().toISOString(), provider: 'auto-merge', status: 'auto-merge-skipped', report })
      .catch((e: unknown) => console.error(`session ${sessionId}: auto-merge note not stored -- ${String(e)}`));
  }

  private async autoMergeCheck(sessionId: string): Promise<void> {
    const skipped = (why: string): Promise<void> => this.autoMergeSkipped(sessionId, why);

    let snap: SessionSnapshot | null;
    try {
      snap = await this.store.load(sessionId);
    } catch (e) {
      return skipped(`the session could not be read (${String(e)})`);
    }
    if (snap === null || !snap.autoMerge || snap.planOnly) return;
    if (this.busy.has(sessionId)) return;

    // The folder first: "not a repository" is quiet, but a branch git cannot
    // name in a repository is a failure -- currentBranch says null for both.
    const lost = lostFolder(snap);
    if (lost !== null) return skipped(lostFolderSays(lost));
    const where = snap.movedTo?.dir ?? snap.workDir;
    // Tracked changes only: a merge carries commits, never untracked files, and
    // the scratch logs a worker leaves behind (which the commit turn rightly
    // keeps out) held auto-merge forever, in silence (2026-10-23, HyperMe).
    const dirty = await dirtyCount(where, { untracked: false }).catch((e: unknown) => ({ error: String(e) }));
    if (gitFailed(dirty)) return skipped(`the folder could not be read (${dirty.error})`);
    if (dirty === 'not-a-repo') return;
    const branch = await currentBranch(where);
    if (branch === null || branch === '') return skipped('git could not name the branch');
    if (branch === 'detached') return;
    if (dirty > 0) return; // the commit turn's end asks again

    const declared = await this.declaredTarget(where);
    if ('error' in declared) return skipped(declared.error);
    const target = declared.target;
    if (target === branch) return; // working on the integration branch itself
    const prod = await productionBranch(where, target).catch((e: unknown) => ({ error: String(e) }));
    if (gitFailed(prod)) return skipped(`the production branch could not be read (${prod.error})`);
    if (branch === prod) return;

    let tip: string;
    try {
      tip = await revParse(where, branch);
    } catch (e) {
      return skipped(`the branch could not be read (${String(e)})`);
    }
    // A git that cannot answer is not a "no": that would start a merge on a guess.
    let landed: boolean;
    try {
      landed = await gitIsAncestor(where, tip, target);
    } catch (e) {
      return skipped(`git could not say whether the branch is already in ${target} (${String(e)})`);
    }
    if (landed) return; // nothing new to land
    const id = await repoIdentity(where);
    if (!('repo' in id)) return skipped(`git did not answer (${'error' in id ? id.error : 'not a repository'})`);
    // Whoever pressed it: a stopped merge of this very commit, from this session
    // or another on the same branch, is not tried again by itself.
    const last = this.merges.list().find((j) => j.repo === id.repo && j.branch === branch && j.target === target);
    if (last !== undefined && (last.state === 'needs-owner' || last.state === 'failed') && last.tip === tip) return;
    // No review hold here: auto-merge on is the owner's yes (review-gate.ts
    // mergeHold, 2026-10-23); the queue's proof and conflict stop still apply.
    const job = await this.enqueueMerge(sessionId, snap.title ?? branch, where, branch, target);
    if ('error' in job) return skipped(job.error);
    this.autoMergeSaid.delete(sessionId);
    this.autoMergeRetries.delete(sessionId);
  }

  /**
   * One commit turn: the fixed instruction through the ordinary send path, so
   * it is logged, gated and stoppable like any other. Shared by the commit
   * button and by auto-commit, so the two can never ask for different things.
   */
  private commitTurn(sessionId: string, prefer?: string, by?: string): Promise<void> {
    return this.send(sessionId, COMMIT_INSTRUCTION, prefer, by, undefined, undefined, 'commit');
  }

  /**
   * Say, once, that a run ended without finishing and left its own files
   * uncommitted -- instead of committing them. Only where auto-commit is on:
   * that is where the owner otherwise expects the work to be committed by
   * itself, and silence would read as "auto-commit saw nothing to do".
   *
   * Nothing is rolled back and nothing is committed: half-done work under an
   * "auto-commit" line is the false "done" this exists against (2026-10-01).
   */
  private async unfinishedNote(
    sessionId: string,
    u: { provider: string; status: string; branch: string | null; files: number; names: readonly string[] },
  ): Promise<void> {
    let snap: SessionSnapshot | null;
    try {
      snap = await this.store.load(sessionId);
    } catch (e) {
      console.error(`session ${sessionId}: unfinished note not written -- ${String(e)}`);
      return;
    }
    if (snap === null || !snap.autoCommit || snap.planOnly) return;
    const why = u.status === 'asked' ? 'stopped to ask you' : `ended ${u.status}`;
    const list = u.files > u.names.length ? `${u.names.join(', ')}, and ${u.files - u.names.length} more` : u.names.join(', ');
    const where = u.branch === null ? '' : ` on ${u.branch}`;
    const left =
      u.files < 0
        ? `What it changed could not be measured (git did not answer), so any edits it made are uncommitted${where} -- look before committing.`
        : `${u.files} file${u.files === 1 ? '' : 's'} it changed ${u.files === 1 ? 'is' : 'are'} still on disk, uncommitted${where}: ${list}.`;
    const report =
      `auto-commit skipped: ${this.labelOf(u.provider)} ${why}, so the request is not done. ${left} ` +
      'Send a message to continue, or press commit to keep it as it is.';
    this.broadcast(sessionId, { type: 'error', detail: report });
    await this.store
      .append(sessionId, { t: 'outcome', at: new Date().toISOString(), provider: AUTO_COMMIT_BY, status: 'auto-commit-skipped', report })
      .catch((e: unknown) => console.error(`session ${sessionId}: unfinished note not stored -- ${String(e)}`));
  }

  /**
   * Commit this session's work by itself, when that is what the owner wants
   * and there is work to commit.
   *
   * Asked for 2026-09-26: the commit button was pressed after every piece of
   * work, and work never committed is never merged. Every reason NOT to fire
   * is silent -- it is the ordinary state of most turns, not an event:
   *
   *   - switched to manual (read afresh: it may have been flipped mid-turn);
   *   - plan mode (the worker may not write, so it may not commit);
   *   - the owner already sent the next message (that turn's end picks it up);
   *   - not a repository, detached, or git did not answer;
   *   - nothing loose;
   *   - ON the integration branch -- work is never committed there directly;
   *     it only receives merges -- or on the repository's declared default
   *     (`origin/HEAD`), which in a repository with both is production.
   */
  private async autoCommitIfDue(sessionId: string): Promise<boolean> {
    // A failure to READ is not one of the silent reasons above: it would look
    // exactly like "auto-commit decided not to", while the work stays loose.
    // Said on screen AND stored: with several sessions open, the panel is
    // usually on another one, and a broadcast nobody is listening to is lost.
    const skipped = async (why: string): Promise<false> => {
      const report = `auto-commit skipped: ${why} -- press commit to commit by hand`;
      console.error(`session ${sessionId}: ${report}`);
      this.broadcast(sessionId, { type: 'error', detail: report });
      await this.store
        .append(sessionId, { t: 'outcome', at: new Date().toISOString(), provider: AUTO_COMMIT_BY, status: 'auto-commit-skipped', report })
        .catch((e: unknown) => console.error(`session ${sessionId}: auto-commit note not stored -- ${String(e)}`));
      return false;
    };

    let snap: SessionSnapshot | null;
    try {
      snap = await this.store.load(sessionId);
    } catch (e) {
      return skipped(`the session could not be read (${String(e)})`);
    }
    if (snap === null || !snap.autoCommit || snap.planOnly) return true;
    if (this.busy.has(sessionId)) return true;

    const facts = await this.branchFacts(snap).catch((e: unknown) => ({ failed: String(e) }));
    if ('failed' in facts) return skipped(`the branch could not be read (${facts.failed})`);
    if (facts.gitError !== null) return skipped(facts.gitError);
    // Not a repository -- an ordinary state, said nowhere.
    if (facts.dirty === null) return true;
    // In a repository, a null branch is git failing, not a fact about the folder.
    if (facts.branch === null) return skipped('git could not name the branch');
    if (facts.branch === 'detached' || facts.dirty === 0) return true;

    // Where work must never be committed directly, each read WITHOUT a default:
    // `branchFacts` falls back to "development" when the integration branch
    // cannot be read, and in a repository whose integration branch is `main`
    // that fallback would stop protecting it.
    const where = snap.movedTo?.dir ?? snap.workDir;
    const target = await integrationBranch(where).catch(() => null);
    if (target === null) return skipped('the integration branch could not be read');
    if (facts.branch === target) return true;
    const prod = await productionBranch(where, target).catch((e: unknown) => ({ error: String(e) }));
    if (gitFailed(prod)) return skipped(`the production branch could not be read (${prod.error})`);
    if (facts.branch === prod) return true;
    if (facts.branch === (await defaultBranch(where))) return true;

    // Razdvoji pravi rad od potvrđenog scratch-a. Scratch ne pokreće commit potez.
    const allDirty = await dirtyPaths(where).catch(() => null);
    if (allDirty === null) return skipped('the uncommitted files could not be listed');
    const splitBefore = await splitScratch(
      allDirty.map((p) => ({ path: p, isNew: true })),
      snap.scratch,
      async (p) => contentHash(where, p),
    );
    if (splitBefore.work.length === 0) return true;

    // Provera commit-left: ako je prethodni commit potez ostavio ISTE fajlove,
    // ne pokreći novi potez — čeka se vlasnikova odluka ili promena fajla.
    if (snap.commitLeft !== null && allDirty !== null) {
      const leftPaths = new Set(snap.commitLeft.files.map((f) => f.path));
      const sameFiles = allDirty.filter((p) => leftPaths.has(p));
      if (sameFiles.length === allDirty.length && sameFiles.length > 0) {
        // Isti fajlovi kao i prošli put — ne pokreći ponovo.
        return false;
      }
    }

    try {
      await this.commitTurn(sessionId, lastWorker(snap.records), AUTO_COMMIT_BY);
    } catch (e: unknown) {
      // A message that took the slot first is the owner's own next turn, not a
      // failure. Anything else is said: a commit that silently never happened
      // is exactly the "work disappeared" this switch exists against.
      if (/already running a turn/.test(String(e))) return true;
      return skipped(`the commit turn did not run (${String(e)})`);
    }

    // The commit turn ended. If real work (not confirmed scratch) is still
    // loose, write a commit-left record so the next turn does not spin on the
    // same files. The record is cleared by any later change (a new baseline
    // would not match, and the next autoCommitIfDue checks the fingerprint).
    const afterSnap = await this.store.load(sessionId).catch(() => null);
    const after = await dirtyPaths(where).catch(() => null);
    if (after === null || afterSnap === null) return false;
    if (after.length > 0) {
      const split = await splitScratch(
        after.map((p) => ({ path: p, isNew: true })),
        afterSnap.scratch,
        async (p) => contentHash(where, p),
      );
      if (split.work.length > 0) {
        const files = await Promise.all(
          split.work.map(async (path) => ({ path, hash: await contentHash(where, path) })),
        );
        await this.store
          .append(sessionId, {
            t: 'commit-left',
            at: new Date().toISOString(),
            files,
            reason: 'auto-commit ended with real work still uncommitted',
          })
          .catch((err: unknown) => console.error(`session ${sessionId}: commit-left not stored -- ${String(err)}`));
        return false;
      }
    }
    return true;
  }

  /**
   * Say what the supervisor said -- to the open panel AND the transcript, so a
   * reload does not turn "nobody reviewed this" into silence.
   */
  private async supervisorSays(
    sessionId: string,
    s: { stage: 'gate' | 'review' | 'escalated'; verdict: string; round?: number; provider?: string; model?: string; worker?: string; text: string; verifying?: boolean },
    /** The worker whose turn this verdict judges, for the scorecard. */
    worker?: string,
  ): Promise<void> {
    // The supervisor is a model from any vendor too, and the owner reads it.
    if (process.env['SENKA_LATIN'] !== '0') s = { ...s, text: toLatin(s.text) };
    // Shown beside the reviewer: owner's request, 2026-09-27 -- a review line
    // that names only Claude read as "Claude did the work" when Kimi had. Kept
    // apart from `worker` above, which also writes a scorecard row: a SKIPPED
    // review names its worker without being scored as a verdict on it.
    const shown = s.worker ?? worker;
    if (shown !== undefined) s = { ...s, worker: shown };
    // The verdict row is written FIRST, so the alarm below counts this verdict.
    if (worker !== undefined && s.stage === 'review') {
      const reviewer = s.provider === undefined ? undefined : s.model !== undefined ? `${s.provider}/${s.model}` : s.provider;
      await appendScore(this.scorecardFile(), {
        kind: 'verdict',
        at: new Date().toISOString(),
        session: sessionId,
        provider: worker,
        verdict: s.verdict,
        ...(reviewer !== undefined ? { reviewer } : {}),
      }).catch((e: unknown) => console.error(`scorecard: verdict row not written: ${String(e)}`));
      // A FIX from a reviewer that has passed nothing lately says so in the
      // verdict itself -- the one place the owner reads. The scorecard is JSON
      // nobody opens. Its failure costs the note, never the verdict. Judged per
      // reviewer: another reviewer's history says nothing about this one.
      if (s.verdict === 'FIX' && reviewer !== undefined) {
        const alarm = await readScorecard(this.scorecardFile())
          .then((c) => c.reviewAlarms[reviewer] ?? null)
          .catch((e: unknown) => {
            console.error(`scorecard: review alarm not computed: ${String(e)}`);
            return null;
          });
        if (alarm !== null) s = { ...s, text: `${s.text}\n\n⚠ ${alarm}` };
      }
    }
    this.broadcast(sessionId, { type: 'supervisor', ...s });
    // The latest review/verification word of this turn, for the journal line.
    if (s.stage === 'review' || s.stage === 'escalated') this.lastReviewVerdict.set(sessionId, s.verdict);
    // After the last fix round the owner must decide; the phone is told.
    if (s.stage === 'escalated') void this.track(() => this.notifyOwner(sessionId, 'rejected'));
    await this.store.append(sessionId, { t: 'supervisor', at: new Date().toISOString(), ...s });
  }

  /** The latest plan per session, waiting out a short quiet spell before it is written as a page. */
  private readonly planDocPending = new Map<string, { timer: NodeJS.Timeout; steps: NonNullable<LoopEvent['steps']> }>();

  /**
   * Remember the newest steps and write the plan page once updates go quiet:
   * a model that ticks a step every second must not rewrite a page (and add a
   * version file) every second.
   */
  private queuePlanDoc(sessionId: string, steps: NonNullable<LoopEvent['steps']>): void {
    const prev = this.planDocPending.get(sessionId);
    if (prev !== undefined) clearTimeout(prev.timer);
    const timer = setTimeout(() => void this.flushPlanDoc(sessionId), 1500);
    timer.unref();
    this.planDocPending.set(sessionId, { timer, steps });
  }

  /** Write the waiting plan page now. Never throws: a page that could not be written is logged, not a failed turn. */
  private async flushPlanDoc(sessionId: string): Promise<void> {
    const pending = this.planDocPending.get(sessionId);
    if (pending === undefined) return;
    clearTimeout(pending.timer);
    this.planDocPending.delete(sessionId);
    await this.writeSessionDoc(sessionId, pending.steps);
  }

  /**
   * Write the session's page: the report of its latest finished turn, in
   * full, above the latest plan (plan-doc.ts sessionDocParts). Called when a
   * plan goes quiet, and when a turn ends with `done` -- until 2026-10-12 only
   * the first, so the link at the top of the side panel opened the five steps
   * of "Senka Copilot izveštaj" and the report itself was nowhere.
   *
   * A session with no plan gets a page only for a long report; a page that
   * already exists is always brought up to date. Never throws: a page that
   * could not be written is logged, not a failed turn.
   */
  private writeSessionDoc(sessionId: string, steps?: NonNullable<LoopEvent['steps']>): Promise<void> {
    // One write at a time per session, each reading the records when its turn
    // comes: a plan write that read the session BEFORE the outcome landed
    // would otherwise finish after the report write and put the bare plan back.
    const next = (this.sessionDocChain.get(sessionId) ?? Promise.resolve()).then(() => this.writeSessionDocNow(sessionId, steps));
    this.sessionDocChain.set(sessionId, next);
    void next.finally(() => {
      if (this.sessionDocChain.get(sessionId) === next) this.sessionDocChain.delete(sessionId);
    });
    return next;
  }

  /** The writes of each session's page, chained (writeSessionDoc). */
  private readonly sessionDocChain = new Map<string, Promise<void>>();

  /**
   * What the session's page is made of, from the session as it stands
   * (plan-doc.ts sessionDocParts): the latest plan (or the steps just
   * reported, while a plan write is on its way), the report of the latest
   * finished turn the person asked for, the title and the language. ONE
   * builder for the write and for the check on opening, so the fingerprint
   * the check computes is the fingerprint the write put on the page.
   */
  private async sessionDocInput(
    sessionId: string,
    snap: SessionSnapshot,
    steps?: NonNullable<LoopEvent['steps']>,
  ): Promise<{ input: Omit<PlanDocInput, 'at'>; report: string | null; plan: Omit<PlanPageInput, 'at'> | null }> {
    const parts = sessionDocParts(snap.records);
    const title = resolveTitle(snap.title, snap.records).title || 'Plan';
    const lang = await this.replyLangOf(turnPerson(undefined, snap.records));
    return {
      // The plan the person asked for, on its own page beside the report
      // (owner, 2026-10-16). Null for a session that never handed one in:
      // no page, and the panel shows no Plan link.
      plan:
        parts.plan === null
          ? null
          : { sessionId, title, plan: parts.plan, planOnly: snap.planOnly === true, lang },
      input: {
        sessionId,
        title,
        steps: steps ?? parts.steps ?? [],
        planOnly: snap.planOnly === true,
        // The steps are in the language of whoever the plan was written for.
        lang,
        ...(parts.report !== null ? { report: parts.report } : {}),
        ...(parts.evidence !== null ? { evidence: parts.evidence } : {}),
        ...(parts.turnContext !== null ? { turnContext: parts.turnContext, ruleTexts: ruleTexts(snap.records), ...(parts.turnTiming !== null ? { turnTiming: parts.turnTiming } : {}) } : {}),
        // A plan-mode proposal the session waits on is drawn as one.
        ...(parts.proposal ? { proposal: true } : {}),
      },
      report: parts.report,
    };
  }

  /**
   * Whether a session's page is worth writing when none exists yet: a plan, a
   * long report, or any evidence -- the five-point answer says "the evidence
   * is on the session page", so that page must exist. A short chat answer
   * with nothing behind it stays in the chat.
   */
  private static pageWorthWriting(input: Omit<PlanDocInput, 'at'>, report: string | null): boolean {
    return input.steps.length > 0 || hasReport(input.evidence) || (report !== null && report.length >= REPORT_PAGE_MIN_CHARS);
  }

  /**
   * A session was opened (GET /api/session/:id): bring its page up to date
   * from the records when the page is BEHIND them.
   *
   * A session finished before 2026-10-12 has a "Plan — " page of bare steps,
   * or no page at all, while its records already carry the report of its last
   * turn -- and no model turn will ever come to write it. The same holds for
   * a session whose turn recorded its report and whose daemon stopped before
   * the page was rewritten. Opening the session is the moment the report is
   * wanted, so it is written then, from the records alone.
   *
   * Behind is decided by the page's FINGERPRINT (plan-doc.ts
   * sessionDocFingerprint): what the records say now, against what the page
   * was written from. Not by its title -- fix round 2, 2026-10-12: a page
   * titled "Report — " carried the previous turn's report under it, and the
   * title agreed with the records. A page with the right fingerprint is left
   * alone, so an open never adds a version for nothing; a page from before
   * pages carried one is written once and then has it. A plan write already
   * on its way (queuePlanDoc) is left to do it. Never throws.
   */
  /**
   * The plan/report page's fingerprint against the records now. Read twice
   * per session open (refreshSessionDoc above decides whether to rewrite the
   * page, sessionPages below titles the panel's link): both want the same
   * answer, and one read of the records serves them both.
   */
  private async planDocBehind(sessionId: string, snap: SessionSnapshot | null): Promise<boolean> {
    if (snap === null) return false;
    const page = await this.pages.html(planDocId(sessionId));
    const { input, report, plan } = await this.sessionDocInput(sessionId, snap);
    const planBehind =
      plan !== null &&
      (await this.pages.html(planPageId(sessionId)).then((p) => p === null || fingerprintOf(p.html) !== planPageFingerprint(plan)));
    if (page === null) return Daemon.pageWorthWriting(input, report) || planBehind;
    return fingerprintOf(page.html) !== sessionDocFingerprint(input) || planBehind;
  }

  private async refreshSessionDoc(sessionId: string, snap: SessionSnapshot): Promise<void> {
    try {
      if (this.planDocPending.has(sessionId)) return;
      if (!(await this.planDocBehind(sessionId, snap))) return;
      await this.writeSessionDoc(sessionId);
    } catch (err) {
      console.error(`session page: not refreshed for ${sessionId.slice(0, 8)}: ${String(err)}`);
    }
  }

  private async writeSessionDocNow(sessionId: string, steps?: NonNullable<LoopEvent['steps']>): Promise<void> {
    try {
      const snap = await this.store.load(sessionId).catch(() => null);
      if (snap === null) return;
      const { input, report, plan } = await this.sessionDocInput(sessionId, snap, steps);
      const id = planDocId(sessionId);
      // The Plan page first, on its own: the plan alone, never under the
      // report (owner, 2026-10-16). Written only when it says something new,
      // so a plan write every quiet spell does not add a version for nothing.
      // Its own try: a Plan page that could not be written is logged, and
      // must not keep the Report page below from being written.
      if (plan !== null) {
        try {
          const pid = planPageId(sessionId);
          const had = await this.pages.html(pid);
          if (had === null || fingerprintOf(had.html) !== planPageFingerprint(plan)) {
            await this.pages.publish(
              { id: pid, title: `${PLAN_PAGE_TITLE_PREFIX}${plan.title}`.slice(0, 200), html: planPageHtml({ ...plan, at: new Date().toISOString() }) },
              { actor: 'senka', session: sessionId },
            );
          }
        } catch (err) {
          console.error(`plan page: not written for ${sessionId.slice(0, 8)}: ${String(err)}`);
        }
      }
      // A page that already exists is always brought up to date.
      if (!Daemon.pageWorthWriting(input, report) && (await this.pages.meta(id)) === null) return;
      await this.pages.publish(
        {
          id,
          title: `${report === null ? PLAN_TITLE_PREFIX : input.proposal === true ? PROPOSAL_TITLE_PREFIX : REPORT_TITLE_PREFIX}${input.title}`.slice(0, 200),
          html: planDocHtml({ ...input, at: new Date().toISOString() }),
        },
        { actor: 'senka', session: sessionId },
      );
    } catch (err) {
      console.error(`session page: not written for ${sessionId.slice(0, 8)}: ${String(err)}`);
    }
  }

  /**
   * A plan is ready and waits for the owner's yes: one push, opening the
   * session where "Accept plan" is. Only for a plan that was proposed in plan
   * mode -- a plan the worker is already carrying out needs no decision.
   */
  /** The team owner/admin is told, on the phone, who just joined and that they have no access until it is given. */
  private async notifyNewMembers(emails: readonly string[]): Promise<void> {
    try {
      const lang = await this.replyLangOf('owner');
      const who = emails.join(', ');
      const r = await this.push.send({
        title: lang === 'sr' ? 'Senka: novi član tima' : 'Senka: new team member',
        body: lang === 'sr' ? `${who} — nema pristup dok mu ga ne daš (Settings → Team)` : `${who} — no access until you give it (Settings → Team)`,
        url: '/',
        tag: 'team-new-member',
        renotify: true,
      });
      if (r.failed.length > 0) console.error(`push: ${r.failed.length} device(s) not reached: ${r.failed.join('; ')}`);
    } catch (e) {
      console.error(`push: new member notice not sent: ${String(e)}`);
    }
  }

  /** A teammate shared a session with this person: one push, opening the panel where the Shared section is. */
  private async notifyNewShares(from: readonly string[]): Promise<void> {
    try {
      const lang = await this.replyLangOf('owner');
      const who = [...new Set(from)].join(', ');
      const r = await this.push.send({
        title: lang === 'sr' ? 'Senka: podeljena sesija' : 'Senka: a session was shared with you',
        body: lang === 'sr' ? `${who} ti je podelio sesiju — otvori je u odeljku Shared` : `${who} shared a session with you — open it in the Shared section`,
        url: '/',
        tag: 'team-new-share',
        renotify: true,
      });
      if (r.failed.length > 0) console.error(`push: ${r.failed.length} device(s) not reached: ${r.failed.join('; ')}`);
    } catch (e) {
      console.error(`push: share notice not sent: ${String(e)}`);
    }
  }

  private async notifyPlanReady(sessionId: string): Promise<void> {
    try {
      const snap = await this.store.load(sessionId).catch(() => null);
      const title = (snap === null ? '' : resolveTitle(snap.title, snap.records).title) || 'a session';
      const lang = await this.replyLangOf('owner');
      const r = await this.push.send({
        title: PUSH_WORDS[panelLang(lang)].plan,
        body: `${title} — ${lang === 'sr' ? 'otvori plan i prihvati ga' : 'open the plan and accept it'}`,
        url: sessionUrl(sessionId),
        tag: sessionTag(sessionId),
        renotify: true,
      });
      if (r.failed.length > 0) console.error(`push: ${r.failed.length} device(s) not reached: ${r.failed.join('; ')}`);
    } catch (e) {
      console.error(`push: plan notice not sent: ${String(e)}`);
    }
  }

  /**
   * One push to every subscribed device: what Senka waits for, and which
   * session -- never the command or the work, which would then sit on a
   * lock screen. Every failure is logged; none reaches the turn.
   */
  private async notifyOwner(
    sessionId: string,
    why: 'approval' | 'question' | 'rejected' | 'stalled' | 'stall-stopped',
    /** For the stall kinds: the stall check's measured line (counts, not the work), shortened. */
    line?: string,
  ): Promise<void> {
    try {
      // The name the rail shows, not the raw stored one: an unrenamed session
      // stores '' or 'session', which would make every notification blank.
      const snap = await this.store.load(sessionId).catch(() => null);
      const title = (snap === null ? '' : resolveTitle(snap.title, snap.records).title) || 'a session';
      const lang = await this.replyLangOf('owner');
      const head = PUSH_WORDS[panelLang(lang)][why];
      const said = line === undefined || line === '' ? '' : ` -- ${line.length > 160 ? `${line.slice(0, 160)}...` : line}`;
      const r = await this.push.send({ title: head, body: `${title}${said}`, url: sessionUrl(sessionId), tag: sessionTag(sessionId), renotify: true });
      if (r.failed.length > 0) console.error(`push: ${r.failed.length} device(s) not reached: ${r.failed.join('; ')}`);
      if (r.removed > 0) console.log(`push: ${r.removed} expired subscription(s) removed`);
    } catch (e) {
      console.error(`push: not sent: ${String(e)}`);
    }
  }

  /** Merge jobs already announced as stopped, so one stop is one notification. */
  private readonly mergeNotified = new Set<string>();

  /** A merge push. True when at least one device got it (or none is subscribed). */
  private async sendMergePush(tag: string, title: string, body: string, sessionId?: string): Promise<boolean> {
    try {
      const r = await this.push.send(
        sessionId === undefined || sessionId === '' ? { title, body, url: '/', tag } : { title, body, url: sessionUrl(sessionId), tag: sessionTag(sessionId), renotify: true },
      );
      if (r.failed.length > 0) console.error(`push: ${r.failed.length} device(s) not reached: ${r.failed.join('; ')}`);
      return r.failed.length === 0 || r.sent > 0;
    } catch (e) {
      console.error(`push: merge notice not sent: ${String(e)}`);
      return false;
    }
  }

  /**
   * The fuse (plan "Isporuka bez pitanja", faza 2): a ship still not delivered
   * two hours after it was queued is said once -- in its session and on the
   * phone -- as a notice; the queue keeps working on it.
   * shortcut: the told set is in memory, so a restart may say one late ship again; persist it if that rings twice.
   */
  private async shipFuseTick(): Promise<void> {
    for (const job of overdueShips(this.merges.list(), Date.now(), this.mergeNotified)) {
      this.mergeNotified.add(job.id);
      const lang = await this.replyLangOf('owner');
      const why = job.reason ?? job.words;
      const text = `${PUSH_WORDS[panelLang(lang)]['ship-late']}: ${job.title || job.branch} → ${job.target}${why ? ` -- ${why}` : ''}`;
      if (job.sessionId !== 'external') await this.tellSession(job.sessionId, 'merge-failed', text).catch((e: unknown) => console.error(`ship fuse: ${job.id} not said in its session -- ${String(e)}`));
      await this.sendMergePush(`late-${job.id.slice(0, 8)}`, PUSH_WORDS[panelLang(lang)]['ship-late'], `${job.title || job.branch} → ${job.target}`, job.sessionId);
    }
  }

  private readonly turnCompletions = new Map<string, TurnCompletion>();

  private turnCompletionStatus(sessionId: string, ready: NonNullable<TurnCompletion['ready']>): 'wait' | 'failed' | 'ready' {
    const merges = this.merges.list().filter((j) => j.sessionId === sessionId && j.dismissed === undefined);
    if (
      this.busy.has(sessionId) || this.inbox.has(sessionId) || this.splits.has(sessionId) ||
      this.childQueue.isQueued(sessionId) || this.completionWrites.has(sessionId) ||
      [...this.copilotRunning.values()].includes(sessionId) ||
      this.bg.runningCount(sessionId) > 0 || this.bg.pendingResumes(sessionId) > 0 ||
      merges.some((j) => !TERMINAL_MERGE.has(j.state)) ||
      [...this.autoMergeTimers.values()].includes(sessionId)
    ) return 'wait';
    const autoMerge = this.autoMergeSaid.get(sessionId);
    if (this.removedSessions.has(sessionId) ||
      (autoMerge !== undefined && !autoMerge.retrying && autoMerge.at >= ready.began) ||
      merges.some((j) => j.updatedAt >= ready.began && isStopped(j)) ||
      [...ready.background].some((id) => {
        const job = this.bg.get(id);
        return job?.state !== 'exited' || job.exitCode !== 0;
      })
    ) return 'failed';
    return 'ready';
  }

  private checkTurnCompletion(sessionId: string): void {
    const completion = this.turnCompletions.get(sessionId);
    if (completion === undefined || completion.active > 0 || completion.checking || completion.timer !== undefined) return;
    const ready = completion.ready;
    if (ready === undefined) {
      this.turnCompletions.delete(sessionId);
      return;
    }
    const status = this.turnCompletionStatus(sessionId, ready);
    if (status === 'failed') {
      this.turnCompletions.delete(sessionId);
      return;
    }
    if (status === 'wait') {
      // Independent jobs can outlive the turn without starting another turn.
      completion.timer = setTimeout(() => {
        delete completion.timer;
        this.checkTurnCompletion(sessionId);
      }, 500);
      completion.timer.unref();
      return;
    }
    completion.checking = true;
    void this.track(async () => {
      await this.bg.settled(sessionId);
      let deferred = false;
      await this.notifyNews(sessionId, 'done', ready.report, () => {
        if (this.turnCompletions.get(sessionId) !== completion || completion.ready !== ready) return false;
        const status = this.turnCompletionStatus(sessionId, ready);
        deferred = completion.active > 0 || status === 'wait';
        return !deferred && status === 'ready';
      });
      if (completion.ready === ready && !deferred) delete completion.ready;
    }).finally(() => {
      delete completion.checking;
      this.checkTurnCompletion(sessionId);
    });
  }

  /**
   * News that is not a question: the work is done, a branch landed, ship it
   * went through. One card per session (sessionTag), the owner's switch per
   * kind (state/push/prefs.json), the body a lock-screen-safe summary.
   */
  private async notifyNews(sessionId: string, kind: PushKind, detail: string, maySend?: () => boolean): Promise<void> {
    try {
      if (sessionId === '' || !(await this.push.prefs())[kind]) return;
      const lang = await this.replyLangOf('owner');
      const snap = await this.store.load(sessionId).catch(() => null);
      const title = (snap === null ? '' : resolveTitle(snap.title, snap.records).title) || 'a session';
      const head = kind === 'done' ? `${PUSH_WORDS[panelLang(lang)].done} — ${title}` : kind === 'landed' ? `${PUSH_WORDS[panelLang(lang)].landed} ${detail}` : PUSH_WORDS[panelLang(lang)][kind];
      const body = kind === 'done' ? pushSummary(detail) : kind === 'landed' ? title : `${title} — main + development`;
      if (maySend !== undefined && !maySend()) return;
      const r = await this.push.send({ title: head, body, url: sessionUrl(sessionId), tag: sessionTag(sessionId), renotify: true });
      if (r.failed.length > 0) console.error(`push: ${r.failed.length} device(s) not reached: ${r.failed.join('; ')}`);
    } catch (e) {
      console.error(`push: ${kind} news not sent: ${String(e)}`);
    }
  }

  /** Where the scorecard lives: beside the session logs. */
  private scorecardFile(): string {
    return join(this.opts.stateRoot, 'scorecard.jsonl');
  }

  /**
   * One review. Returns the fix round to run next, or null when there is none
   * -- because it passed, or because the rounds are used up and the person has
   * been told.
   */
  /**
   * A FIX that a newer message overtakes: no fix round, no "rejected" -- the
   * message runs next (flushInbox at the turn's end) and the reviewer's items
   * stay above it. Measured 2026-10-13: the owner wrote "ajde 347, popravi"
   * while the turn's proof ran; it sat in the inbox, the reviewer judged the
   * earlier question, rejected after round 2 and put Accept / Do what it asks
   * / Implement in front of an owner who had already decided.
   *
   * The work is NOT accepted, and it is said so: the same `fix-skipped`
   * outcome as a fix round another message took the slot from. True when it
   * took over.
   */
  private async newerMessageTakesOver(sessionId: string, round: number, verdict: string, items: string): Promise<boolean> {
    const waiting = this.inbox.get(sessionId)?.length ?? 0;
    if (waiting === 0) return false;
    const what = round < MAX_FIX_ROUNDS ? `fix round ${round + 1} not started` : 'not rejected';
    const report = `${what}: ${waiting === 1 ? 'a newer message is' : `${waiting} newer messages are`} waiting and ${waiting === 1 ? 'goes' : 'go'} first, with the reviewer's items handed to it. This work is NOT accepted yet.`;
    // Not dropped: the turn the queued message starts gets them with its task
    // (flushInbox), so its worker answers them and its review checks them.
    this.unaddressedFindings.set(sessionId, findingsBlock(round, verdict, items));
    // Stage 'review', not 'escalated': an escalated line pushes "Senka needs
    // your decision" to the owner's phone, and here the owner has just decided.
    await this.supervisorSays(sessionId, { stage: 'review', verdict: 'SKIPPED', round, text: report }).catch((e: unknown) =>
      console.error(`session ${sessionId}: fix-skipped line not stored -- ${String(e)}`),
    );
    // The journal's verdict is what the reviewer said; "skipped" is only
    // what followed it.
    this.lastReviewVerdict.set(sessionId, verdict);
    await this.store
      .append(sessionId, { t: 'outcome', at: new Date().toISOString(), provider: 'supervisor', status: 'fix-skipped', report })
      .catch((e: unknown) => console.error(`session ${sessionId}: fix-skipped note not stored -- ${String(e)}`));
    return true;
  }

  private async review(
    sessionId: string,
    input: Parameters<typeof reviewPrompt>[0],
    /** Who did the work, and where: the reviewer is another vendor, the verifier works on a copy of `workDir`. */
    worker?: { readonly provider: string; readonly workDir: string },
    /** Who reviewed the earlier rounds of this task: asked first again (preferReviewer). */
    reviewer?: string,
    /** The reply language of the person whose turn this reviews (reply-lang.ts). */
    replyLang?: ReplyLang,
  ): Promise<{ text: string; fixRound: FixRound; prefer?: string } | null> {
    // The owner's pinned supervisor reviews even its own vendor's work: warned, never refused.
    const pinned = readSupervisor(this.opts.stateRoot).provider;
    const others = pinned !== '' && pinned === worker?.provider
      ? { picks: this.supervisorPicks(), sameVendor: true }
      : excludeWorker(this.supervisorPicks(), worker?.provider);
    const reviewers = { ...others, picks: preferReviewer(others.picks, reviewer) };
    const r = await askSupervisor(reviewers.picks, reviewPrompt(input), REVIEW_VERDICTS, undefined, undefined, replyLang);
    if (!r.ok) {
      await this.supervisorSays(sessionId, { stage: 'review', verdict: 'UNAVAILABLE', round: input.round, ...(worker !== undefined ? { worker: worker.provider } : {}), text: `${r.why} -- the work was NOT reviewed` });
      return null;
    }
    this.chargeSupervisor(sessionId, r.asked);
    const v = r.asked.verdict;
    // A PASS that an independent test still has to confirm says so: the panel
    // keeps the answer amber until VERIFIED / NOT VERIFIED / VERIFY FAILED.
    // Only hard and frontier work: level A reviews light work too, and a written test per light task is spending without a reason.
    const verifying = v === 'PASS' && worker !== undefined && input.klass === 'frontier' && this.verifyEnabled();
    await this.supervisorSays(sessionId, {
      stage: 'review',
      verdict: v,
      round: input.round,
      provider: r.asked.provider,
      model: r.asked.model,
      ...(verifying ? { verifying: true } : {}),
      text:
        r.asked.body +
        (r.asked.fellThrough !== undefined ? `\n(tried first: ${r.asked.fellThrough})` : '') +
        (reviewers.sameVendor && r.asked.provider === worker?.provider
          ? r.asked.provider === pinned
            ? `\n(warning: ${r.asked.provider} is your chosen supervisor and reviewed its own vendor's work)`
            : `\n(no other vendor was up: ${r.asked.provider} reviewed its own vendor's work)`
          : ''),
    }, worker?.provider);
    // Accepted only on PASS; a fix round only from a parsed FIX that names at
    // least one item (ask() guarantees both). A reply nobody could read never
    // gets here -- it is "NOT reviewed" above, and the work stays done.
    if (verifying && worker !== undefined) {
      return this.verifyAfterPass(sessionId, input, worker, reviewers.picks, replyLang);
    }
    if (v !== 'FIX') return null;
    const split = splitFixItems(r.asked.body);
    // Only what the agent can do itself sends the work back. Items that wait
    // on the queue, on the owner's button or were never asked for are said,
    // and the work stands as done.
    if (split.worker.length === 0) {
      const left = split.other.map((o) => `[${o.tag}] ${o.text}`).join('\n');
      await this.supervisorSays(sessionId, { stage: 'review', verdict: 'ACCEPTED', round: input.round, provider: r.asked.provider, text: `nothing is left for the agent to do; these wait on something else:\n${left}` });
      return null;
    }
    const items = split.worker.join('\n');
    const waiting = split.other.length === 0 ? '' : `\n\nNot yours (do not act on these): ${split.other.map((o) => `[${o.tag}] ${o.text}`).join(' | ')}`;
    if (await this.newerMessageTakesOver(sessionId, input.round, v, items)) return null;
    const reviewRounds = input.round - (input.verifyRound ?? 0);
    // A hard cap of MAX_FIX_ROUNDS (owner, 2026-10-27: two), never one more; the LAST
    // round goes to another vendor when one is up: "who does it" is the system's problem.
    const taker = reviewRounds === MAX_FIX_ROUNDS - 1 && worker !== undefined ? excludeWorker(this.supervisorPicks(), worker.provider).picks.find((p) => p.provider.id !== worker.provider)?.provider.id : undefined;
    if (reviewRounds < MAX_FIX_ROUNDS) {
      return {
        text: fixTask(items + waiting, input.round + 1),
        ...(taker !== undefined ? { prefer: taker } : {}),
        fixRound: {
          klass: input.klass,
          round: input.round + 1,
          ...(input.verifyRound !== undefined ? { verifyRound: input.verifyRound } : {}),
          direction: input.direction,
          task: input.task,
          reviewer: r.asked.provider,
          earlier: [...(input.earlier ?? []), { round: input.round, provider: r.asked.provider, verdict: v, body: items }],
        },
      };
    }
    // The rounds and a second vendor's turn are spent: ONE question to the
    // owner (reject-brief.ts), not a bare "rejected".
    const brief = await this.rejectBrief(sessionId, { task: input.task, report: input.report, items, kind: 'review', rounds: MAX_FIX_ROUNDS }, replyLang);
    const left = `Still open after ${MAX_FIX_ROUNDS} fix rounds. What is left:\n${items}`;
    await this.store.append(sessionId, { t: 'outcome', at: new Date().toISOString(), provider: 'supervisor', status: 'rejected', report: left, klass: input.klass, brief });
    this.broadcast(sessionId, { type: 'outcome', provider: 'supervisor', status: 'rejected', report: left, pending: null, brief });
    return null;
  }

  /**
   * Executable verification is ON for the real daemon (SENKA_VERIFY=0 turns it
   * off) and OFF for a daemon built with injected providers unless the test
   * asks for it: those supervisors are text doubles, not workers.
   */
  /** The last review / verification verdict said in each session's current turn. */
  private readonly lastReviewVerdict = new Map<string, string>();

  /** Where the journal and the TODO list live, or null when that one is off. See DaemonOptions. */
  private journalPaths(): { vault: string | null; todo: string | null } {
    if (process.env['SENKA_JOURNAL'] === '0') return { vault: null, todo: null };
    const injected = this.opts.providers !== undefined;
    const pick = (given: string | null | undefined, fallback: string): string | null => {
      if (given !== undefined) return given;
      if (injected) return null;
      return existsSync(fallback) ? fallback : null;
    };
    return {
      vault: pick(this.opts.vaultDir, join(homedir(), 'Documents', 'Obsidian', 'Vault')),
      todo: pick(this.opts.todoFile, join(homedir(), '.claude', 'TODO.md')),
    };
  }

  /** The `todo` tool, answered by writing the owner's list (todo-file.ts). */
  private async todoTool(file: string, input: Readonly<Record<string, unknown>>): Promise<{ ok: true; text: string } | { ok: false; error: string }> {
    const str = (k: string): string => (typeof input[k] === 'string' ? (input[k] as string) : '');
    if (input['op'] === 'list') {
      const text = await readFile(file, 'utf8').catch((e: NodeJS.ErrnoException) => (e.code === 'ENOENT' ? null : Promise.reject(e)));
      if (text === null) return { ok: false, error: `there is no TODO list at ${file}` };
      return { ok: true, text: listOpen(text.replace(/^﻿/, '').replace(/\r\n/g, '\n')) };
    }
    if (input['op'] === 'archive') {
      const keep = typeof input['keepDays'] === 'number' ? input['keepDays'] : 30;
      if (!existsSync(file)) return { ok: false, error: `there is no TODO list at ${file}` };
      const r = await archiveTodo(file, join(dirname(file), 'TODO-arhiva.md'), keep);
      if ('error' in r) return { ok: false, error: r.error };
      return { ok: true, text: r.moved === 0 ? `nothing to archive: no closed entry is older than ${keep} days (${r.kept} closed entries stay)` : `${r.moved} closed entr${r.moved === 1 ? 'y' : 'ies'} moved to TODO-arhiva.md; ${r.kept} stay in Zatvoreno` };
    }
    if (input['op'] === 'add') {
      const r = await addTodo(
        file,
        {
          title: str('title'),
          repo: str('repo'),
          where: str('where'),
          what: str('what'),
          why: str('why'),
          next: str('next'),
          proof: str('proof'),
        },
        new Date(),
        input['force'] === true,
      );
      if ('error' in r) return { ok: false, error: r.error };
      if (r.existing === true) return { ok: true, text: `already on the TODO list as -${r.number} (not added twice)` };
      const related = r.related !== undefined && r.related.length > 0 ? `. Related open entries (alike, or on the same file), for reference: ${r.related.join('; ')}` : '';
      return { ok: true, text: `added to the TODO list as -${r.number}${related}` };
    }
    if (input['op'] === 'close') {
      const n = typeof input['number'] === 'number' ? Math.abs(Math.trunc(input['number'])) : Number.NaN;
      if (!Number.isFinite(n) || n <= 0) return { ok: false, error: 'close needs the entry number, e.g. 151' };
      // `title` narrows a number used twice (the real file has ten of those).
      const r = await closeTodo(file, n, str('resolution'), new Date(), str('title') || undefined);
      return 'error' in r ? { ok: false, error: r.error } : { ok: true, text: `-${n} "${r.title}" closed and moved to Zatvoreno` };
    }
    return { ok: false, error: 'op must be "list", "add", "close" or "archive"' };
  }

  /**
   * The `schedule` tool (schedule.ts): create/list/pause/resume/remove a
   * scheduled or one-shot future turn. `workDir` is the calling session's own
   * folder, used as the fired session's repo when the model does not name one
   * -- a schedule made from inside a repository almost always means "run this
   * again in HERE", and asking the model to repeat a path it is already
   * sitting in would be asking it to get that path wrong.
   */
  private async scheduleTool(
    workDir: string,
    createdBy: string,
    input: Readonly<Record<string, unknown>>,
  ): Promise<{ ok: true; text: string } | { ok: false; error: string }> {
    const op = input['op'];
    if (op === 'list') {
      return { ok: true, text: listText(await this.schedules.list()) };
    }
    if (op === 'add') {
      const v = validateNew({ ...input, repo: typeof input['repo'] === 'string' && input['repo'] !== '' ? input['repo'] : workDir, createdBy });
      if (!v.ok) return { ok: false, error: v.error };
      const added = await this.schedules.add(v.value);
      return { ok: true, text: `scheduled: ${describeSchedule(added)}` };
    }
    const id = typeof input['id'] === 'string' ? input['id'] : '';
    if (id === '') return { ok: false, error: `op "${String(op)}" needs id (see the id from schedule op=list)` };
    if (op === 'pause') {
      const s = await this.schedules.pause(id);
      return s === null ? { ok: false, error: `no schedule with id ${id}` } : { ok: true, text: `paused: ${describeSchedule(s)}` };
    }
    if (op === 'resume') {
      let s;
      try {
        s = await resumeGuarded(this.schedules, cloudScheduleApi(this.cloud), id);
      } catch (e) {
        // A moved schedule: the model is told why, it does not run twice.
        if (e instanceof MovedToCloudError) return { ok: false, error: e.message };
        throw e;
      }
      return s === null ? { ok: false, error: `no schedule with id ${id}` } : { ok: true, text: `resumed: ${describeSchedule(s)}` };
    }
    if (op === 'remove') {
      const removed = await this.schedules.remove(id);
      return removed ? { ok: true, text: `removed schedule ${id}` } : { ok: false, error: `no schedule with id ${id}` };
    }
    return { ok: false, error: 'op must be one of: list, add, pause, resume, remove' };
  }

  /**
   * The tick that fires due schedules, every ~30s. Unref'd: it must never be
   * the reason the process stays alive when everything else is done, the way
   * a bare `setInterval` would.
   *
   * Firing is claim-THEN-turn, in that order and never the reverse -- see
   * schedule.ts `claim()` for why: the persisted claim is what makes a crash
   * between here and the turn's end a MISSED turn, not a DOUBLE one on
   * restart. Each due schedule is its own `track()`ed background task, so one
   * slow or stuck turn never delays the rest of the due list, and a restart
   * still waits for it the same way it waits for any other background work.
   */
  private scheduleTick(): void {
    void this.track(async () => {
      let due: readonly Schedule[];
      try {
        due = await this.schedules.due();
      } catch (e) {
        console.error(`schedule: could not read schedules.json, tick skipped: ${String(e)}`);
        return;
      }
      for (const s of due) {
        // The PREVIOUS session this schedule made is still busy: firing again
        // now would run two turns from the same schedule at once, and the
        // owner would have no way to tell which one is "the" run. Skipped and
        // recorded rather than queued -- a schedule that fires every 5
        // minutes must not pile up a backlog of waiting turns.
        // The skip advances nextRunAt to the next slot (schedule.ts skip()):
        // left due, the record was rewritten every tick and fired late, the
        // moment the busy run ended, instead of at its own next time.
        if (s.lastSessionId !== undefined && this.busy.has(s.lastSessionId)) {
          const why = 'previous run still busy';
          try {
            const after = await this.schedules.skip(s.id, why);
            console.error(`schedule "${s.name}" (${s.id}): skipped, ${why}; next ${after?.enabled === true ? after.nextRunAt : 'none (one-shot, now disabled)'}`);
            // A skipped one-shot will never run: that the owner must hear.
            if (after !== null && !after.enabled) await this.notifyScheduleOutcome(s.name, { kind: 'skipped', why: `${why}; this one-shot will not run` });
          } catch (e) {
            console.error(`schedule "${s.name}" (${s.id}): skip not recorded, it stays due -- ${String(e)}`);
          }
          continue;
        }
        // Read again just before firing: the list above may predate a pause
        // (a move to the cloud pauses here first) -- a paused schedule must
        // not fire once more on a stale list.
        let fresh: Schedule | null;
        try {
          fresh = await this.schedules.get(s.id);
        } catch (e) {
          // Not "deleted": its nextRunAt did not move, so the next tick retries it.
          console.error(`schedule "${s.name}" (${s.id}): could not re-read before firing, retried next tick: ${String(e)}`);
          continue;
        }
        if (fresh === null || !fresh.enabled) continue;
        await this.fireSchedule(fresh).catch((e: unknown) => console.error(`schedule "${s.name}" (${s.id}): ${String(e)}`));
      }
    });
  }

  /**
   * One schedule firing: claim it, open a session for it, send the prompt as
   * an ORDINARY turn (normal policy -- not auto-approved just because nobody
   * is watching), then tell the owner's phone how it went.
   */
  private async fireSchedule(s: Schedule): Promise<void> {
    // Claimed BEFORE the session is even created: this is the crash-safety
    // property schedule.ts documents. If the process dies on the next line,
    // `nextRunAt` already moved forward (or the one-shot is already
    // disabled), so the boot-time tick does not fire this same due moment
    // twice.
    const claimed = await this.schedules.claim(s.id);
    if (claimed === null) return; // deleted between due() and here

    let sessionId: string;
    try {
      sessionId = await this.store.create(`⏰ ${s.name}`, s.repo, []);
    } catch (e) {
      const outcome: Outcome = { kind: 'failed', error: `could not open a session: ${String(e)}` };
      await this.schedules.recordOutcome(s.id, '', outcome);
      // Pushed like every other outcome: the run was claimed, so nothing else
      // will ever tell the owner this slot came and went.
      await this.notifyScheduleOutcome(s.name, outcome);
      return;
    }

    try {
      // As the person who created it (owner-only by route and tool), not as a
      // made-up 'schedule' actor: isOwner('schedule') is false, which would
      // quietly strip an owner's own scheduled turn of owner MCP servers, the
      // browser's loopback reach (the preview) and push. The session title
      // (⏰ ...) is what marks the turn as scheduled.
      await this.send(sessionId, s.prompt, s.provider, s.createdBy);
    } catch (e) {
      const outcome: Outcome = { kind: 'failed', error: String(e) };
      await this.schedules.recordOutcome(s.id, sessionId, outcome);
      await this.notifyScheduleOutcome(s.name, outcome);
      return;
    }

    const snap = await this.store.load(sessionId).catch(() => null);
    // The turn's own ending, not a note written after it (session-state.ts isTurnNote).
    const last = snap?.records.filter((r) => r.t === 'outcome').filter((r) => !isTurnNote(r.status)).at(-1);
    const heldProposal = [...this.proposals.values()].some((p) => p.sessionId === sessionId);
    const state = sessionState({
      running: false,
      heldProposal,
      last: last === undefined ? null : { status: last.status, report: last.report, ...(last.openSteps !== undefined ? { openSteps: last.openSteps } : {}) },
    });
    const outcome: Outcome =
      last === undefined
        ? { kind: 'failed', error: 'the turn ended with no outcome recorded' }
        : state.state === 'attention' && state.why === 'approval'
          ? { kind: 'needs-approval', reason: last.report }
          : state.state === 'attention' && state.why === 'review'
            ? { kind: 'needs-approval', reason: `a change is waiting for review: ${last.report}` }
            : state.state === 'question'
              ? { kind: 'question', text: last.report }
              : state.state === 'done' || state.state === 'done-open'
                ? { kind: 'done', report: last.report }
                : { kind: 'failed', error: last.report };

    await this.schedules.recordOutcome(s.id, sessionId, outcome);
    await this.notifyScheduleOutcome(s.name, outcome);
  }

  /** Tell the owner's phone how a scheduled turn ended. Never the command, never the work -- same rule as push.ts. */
  private async notifyScheduleOutcome(name: string, outcome: Outcome): Promise<void> {
    const body =
      outcome.kind === 'done'
        ? `done: ${outcome.report}`
        : outcome.kind === 'needs-approval'
          ? `needs your approval: ${outcome.reason}`
          : outcome.kind === 'question'
            ? `has a question: ${outcome.text}`
            : outcome.kind === 'skipped'
              ? `skipped: ${outcome.why}`
              : `failed: ${outcome.error}`;
    try {
      const r = await this.push.send({ title: `⏰ ${name}`, body, url: '/', tag: `sched-${name.slice(0, 20)}` });
      if (r.failed.length > 0) console.error(`push: ${r.failed.length} device(s) not reached: ${r.failed.join('; ')}`);
    } catch (e) {
      console.error(`push: schedule outcome not sent: ${String(e)}`);
    }
  }

  /**
   * Write this turn into the owner's Obsidian daily log (journal.ts).
   *
   * Only for WORK: a finished turn that changed files, or one whose model
   * called `journal`. A conversation, a question to the owner, a failed or
   * stopped turn leave nothing. When the model gave no words but changed
   * files, a plain entry is still written -- the rule is that work is logged
   * without being asked, and a silent model must not make it disappear.
   */
  private async writeTurnJournal(
    sessionId: string,
    snap: SessionSnapshot,
    text: string,
    result: Extract<Awaited<ReturnType<Router['run']>>, { kind: 'completed' }>,
    work: { readonly files: readonly { readonly path: string }[] } | null,
    buffer: readonly JournalEntry[],
    vaultDir: string,
    turnStarted: Date,
    /** Where the turn's files were measured: its worktree after a move. */
    measuredIn: string,
  ): Promise<void> {
    // Plan mode changes nothing, so there is no work to log.
    if (snap.planOnly === true) return;
    const outcome = result.outcome;
    const changed = work?.files.length ?? 0;
    const finished = outcome.status === 'done' && outcome.asked !== true;
    // Words the model gave are ALWAYS written -- it was told "noted", and a
    // stopped or failed turn is still something that happened. Without them,
    // any turn that changed files is logged on its behalf, finished or not:
    // until 2026-10-10 a turn that stopped, failed or asked after changing
    // files left nothing in the vault when the model gave no words -- the one
    // case the rule "log without being asked" was still missing. Its status
    // is in the measured line.
    if (buffer.length === 0 && changed === 0) return;

    // The same folder the file count was measured in, so branch, sha and count
    // describe one place. After a move into a worktree that is the worktree:
    // the origin's branch would name a place the work never went.
    const here = measuredIn;
    const repo = await repoRoot(here).catch((e: unknown) => {
      console.error(`journal: repository of ${here} unknown, the folder name is used for the project: ${String(e)}`);
      return null;
    });
    const branch = await currentBranch(here);
    const sha = await shortHead(here);

    // Several titles in one turn are several pieces of work: the first heads
    // the entry, the others become bold points with their own lines under them.
    // One incident and one decision note per turn (the first given); any
    // further ones stay as lines of the entry rather than being dropped.
    const incident = buffer.find((b) => b.incident !== undefined)?.incident;
    const decision = buffer.find((b) => b.decision !== undefined)?.decision;
    // Project updates from every call of the turn: the LAST state stands (it is
    // where the work ended), open and resolved items add up.
    const states = buffer.map((b) => b.project?.state).filter((s): s is string => s !== undefined && s.trim() !== '');
    const opens = buffer.flatMap((b) => b.project?.open ?? []);
    const resolved = buffer.flatMap((b) => b.project?.resolved ?? []);
    const project =
      states.length > 0 || opens.length > 0 || resolved.length > 0
        ? { ...(states.length > 0 ? { state: states[states.length - 1]! } : {}), open: opens, resolved }
        : undefined;
    // Further incidents/decisions keep their substance inline, not just a name.
    const extra = buffer.flatMap((b) => [
      ...(b.incident !== undefined && b.incident !== incident
        ? [`Incident: ${b.incident.symptom}${b.incident.cause !== undefined ? ` — uzrok: ${b.incident.cause}` : ''}${b.incident.fix !== undefined ? ` — popravka: ${b.incident.fix}` : ''}`]
        : []),
      ...(b.decision !== undefined && b.decision !== decision
        ? [`Odluka: ${b.decision.title}${b.decision.why !== undefined ? ` — zašto: ${b.decision.why}` : ''}`]
        : []),
    ]);
    const entry: JournalEntry =
      buffer.length > 0
        ? {
            title: buffer[0]?.title ?? '',
            points: [...buffer.flatMap((b, i) => (i === 0 ? b.points : [`**${b.title}**`, ...b.points])), ...extra],
            ...(incident !== undefined ? { incident } : {}),
            ...(decision !== undefined ? { decision } : {}),
            ...(project !== undefined ? { project } : {}),
          }
        : {
            title: resolveTitle(snap.title, snap.records).title || text.split('\n')[0]?.slice(0, 80) || 'rad',
            points: [`Šta: ${(outcome.report.split('\n').find((l) => l.trim() !== '') ?? '').slice(0, 240)}`],
          };

    const verdict = this.lastReviewVerdict.get(sessionId);
    const measured = [
      `Senka: ${result.provider}`,
      ...(finished ? [] : [`status: ${outcome.asked === true ? 'pitanje vlasniku' : outcome.status}`]),
      outcome.proof !== undefined ? `proof ${outcome.proof.kind}` : 'proof nije pušten',
      ...(verdict !== undefined ? [`review ${verdict}`] : []),
      ...(changed > 0 ? [`${changed} ${changed === 1 ? 'fajl' : 'fajlova'}`] : []),
      ...(outcome.openSteps !== undefined ? [`OTVORENO u planu: ${outcome.openSteps.join('; ')}`] : []),
    ].join(' · ');

    await writeJournal(entry, {
      vaultDir,
      repoDir: repo ?? here,
      // Only a real repository gets a map made for it -- a plain folder, or a
      // throwaway `git init` in the temp folder, would put a project in the
      // vault for every scratch directory.
      createProject: repo !== null && !(await isInsideReal(repo, this.opts.scratchDir ?? tmpdir())),
      branch: branch === 'detached' ? null : branch,
      sha,
      sessionId,
      turnId: randomUUID(),
      measured,
      now: turnStarted,
    });
  }

  private verifyEnabled(): boolean {
    if (this.opts.verify !== undefined) return this.opts.verify;
    return this.opts.providers === undefined && process.env['SENKA_VERIFY'] !== '0';
  }

  /**
   * After a PASS: a model from another vendor writes one test on a copy of the
   * work, and Senka runs it (verify.ts). A failing test sends the work back as
   * a fix round, within the same MAX_FIX_ROUNDS; a verifier that cannot run is
   * SAID, never read as a pass.
   */
  private async verifyAfterPass(
    sessionId: string,
    input: Parameters<typeof reviewPrompt>[0],
    worker: { readonly provider: string; readonly workDir: string },
    picks: readonly SupervisorPick[],
    replyLang?: ReplyLang,
  ): Promise<{ text: string; fixRound: FixRound; prefer?: string } | null> {
    const pick = picks.find((p) => p.provider.id !== worker.provider);
    if (pick === undefined) {
      await this.supervisorSays(sessionId, { stage: 'review', verdict: 'NOT VERIFIED', round: input.round, text: 'no model from another vendor is up to write an independent test' }, worker.provider);
      return null;
    }
    this.broadcast(sessionId, { type: 'delegate-start', provider: pick.provider.id, task: 'Independent check: a test by another vendor' });
    let usage: { inputTokens: number; outputTokens: number; cachedTokens: number; model: string } | undefined;
    const verdict = await verify({
      workDir: worker.workDir,
      task: input.task,
      files: input.files,
      runVerifier: async (dir, task) => {
        const d = await delegate({
          provider: pick.provider,
          ctx: { workDir: dir, scope: [], autoApprove: true, reviewWrites: false, commitGate: false },
          system: this.opts.system,
          task,
          allowWrite: true,
          // 30 steps; measured 2026-10-27: 54 of 82 Codex checks ended with no test named. 10 is enough to write one file.
          maxSteps: 10,
          shouldStop: () => this.cancelled.has(sessionId),
        });
        usage = d.usage;
        return d;
      },
    });
    if (usage !== undefined && (usage.inputTokens > 0 || usage.outputTokens > 0)) {
      const priced = priceOf(usage.model, usage, pick.provider.id);
      this.ledger.add(sessionId, priced);
      this.broadcast(sessionId, {
        type: 'cost',
        provider: pick.provider.id,
        model: usage.model,
        input: usage.inputTokens,
        output: usage.outputTokens,
        usd: priced.usd,
        sessionTotal: this.ledger.forSession(sessionId),
      });
    }
    this.broadcast(sessionId, { type: 'delegate-done', provider: pick.provider.id, steps: 0 });

    if (verdict.kind === 'unavailable') {
      await this.supervisorSays(sessionId, { stage: 'review', verdict: 'NOT VERIFIED', round: input.round, provider: pick.provider.id, text: verdict.why }, worker.provider);
      return null;
    }
    await this.supervisorSays(sessionId, {
      stage: 'review',
      verdict: verdict.kind === 'pass' ? 'VERIFIED' : 'VERIFY FAILED',
      round: input.round,
      provider: pick.provider.id,
      text: `${verdict.command}\n${verdict.test.split('\n')[0] ?? ''}\n${verdict.output.slice(-1500)}`,
    }, worker.provider);
    if (verdict.kind === 'pass') return null;
    if (await this.newerMessageTakesOver(sessionId, input.round, 'VERIFY FAILED', `${verdict.command}\n${verdict.output.slice(-800)}`)) return null;
    const vr = input.verifyRound ?? 0;
    // The same hard cap as the review: the last of MAX_FIX_ROUNDS goes to a third vendor when one is up.
    const vTaker = vr === MAX_FIX_ROUNDS - 1 ? picks.find((p) => p.provider.id !== worker.provider && p.provider.id !== pick.provider.id)?.provider.id : undefined;
    if (vr < MAX_FIX_ROUNDS) {
      return {
        text: verifyFixTask(verdict, pick.provider.id, input.round + 1, MAX_FIX_ROUNDS),
        ...(vTaker !== undefined ? { prefer: vTaker } : {}),
        fixRound: {
          klass: input.klass,
          round: input.round + 1,
          verifyRound: vr + 1,
          direction: input.direction,
          task: input.task,
          earlier: [
            ...(input.earlier ?? []),
            { round: input.round, provider: pick.provider.id, verdict: 'VERIFY FAILED', body: `${verdict.command}\n${verdict.output.slice(-800)}` },
          ],
        },
      };
    }
    const report = `An independent test from ${pick.provider.id} still fails after ${MAX_FIX_ROUNDS} fix rounds. What it wants:\n${verdict.command}\n${verdict.output.slice(-1500)}`;
    const brief = await this.rejectBrief(
      sessionId,
      { task: input.task, report: input.report, items: `${verdict.command}\n${verdict.output.slice(-1500)}`, kind: 'verify', rounds: MAX_FIX_ROUNDS },
      replyLang,
    );
    await this.store.append(sessionId, { t: 'outcome', at: new Date().toISOString(), provider: 'supervisor', status: 'rejected', report, klass: input.klass, brief });
    // Broadcast like the review's rejection, so the open page draws the
    // choice (Accept / Do what it asks / Implement) without a reload. The
    // verification line above already carries the test's output.
    this.broadcast(sessionId, { type: 'outcome', provider: 'supervisor', status: 'rejected', report, pending: null, brief });
    return null;
  }

  /**
   * The language Senka answers `who` in (reply-lang.ts): what they picked in
   * Settings -> Profile, else Serbian for the owner and English for everyone
   * else. `Profiles.load` never throws -- an unreadable profiles.json reads as
   * "nobody picked", which is each person's default, and is reported by the
   * profile routes rather than here.
   */
  private async replyLangOf(who: string | undefined): Promise<ReplyLang> {
    await this.profiles.load();
    return replyLangFor(who, this.people, (name) => this.profiles.get(name).replyLang);
  }

  /**
   * Who can supervise right now: each configured vendor that is up, at its
   * frontier rung (or the strongest it has), in SUPERVISOR_ORDER.
   *
   * A daemon with injected providers (a test) supervises only with the
   * `supervisors` it was given -- never with its worker doubles.
   */
  private supervisorPicks(): readonly SupervisorPick[] {
    if (this.opts.providers !== undefined) {
      return (this.opts.supervisors ?? []).map((p) => ({ provider: p, tuning: { model: p.id } }));
    }
    const configs = this.registry.effective().providers;
    const up = this.router.eligible([]);
    const picks: SupervisorPick[] = [];
    const chosen = readSupervisor(this.opts.stateRoot);
    const ordered = pinFirst([...SUPERVISOR_ORDER.flatMap((id) => up.filter((p) => p.id === id)), ...up.filter((p) => !SUPERVISOR_ORDER.includes(p.id))], chosen.provider);
    for (const base of ordered) {
      const cfg = configs.find((c) => c.id === base.id);
      if (cfg === undefined) continue;
      const pinnedModel = base.id === chosen.provider && supervisorModels(cfg).includes(chosen.model) ? chosen.model : null;
      const model = pinnedModel ?? modelFor(cfg, 'frontier');
      if (model === null) continue;
      const tuning = { model, effort: SUPERVISOR_EFFORT };
      picks.push({ provider: base.at !== undefined ? base.at(tuning) : base, tuning });
    }
    return picks;
  }

  private lastLayaPulse: { readonly ok: boolean; readonly ms: number; readonly at: number; readonly error?: string } | null = null;
  /** What Laya did on the last real request -- set in send(), read by layaPulse(). */
  private lastLayaAnswer: { readonly ok: boolean; readonly at: number; readonly error?: string } | null = null;

  /**
   * Is Laya answering? Two facts, because either alone can lie:
   *
   *   - its /health, cached for 15 s so a panel polling /api/status does not
   *     become Laya's load;
   *   - what it did on the last REAL request in the past 10 minutes. /health
   *     can say ok while every classification fails (model not loaded, a
   *     changed schema) -- a green dot then would be a trace, not a call.
   *
   * Never throws: a Laya that cannot be asked IS the answer, with the reason.
   */
  private async layaPulse(): Promise<{ readonly ok: boolean; readonly ms: number; readonly at: number; readonly error?: string }> {
    const now = Date.now();
    if (this.lastLayaPulse === null || now - this.lastLayaPulse.at >= 15_000) {
      const started = Date.now();
      const url = this.opts.layaShadow?.healthUrl ?? LAYA_HEALTH_URL;
      let pulse: { ok: boolean; ms: number; at: number; error?: string };
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(1500) });
        const body = (await res.json().catch(() => null)) as { status?: unknown } | null;
        pulse =
          res.ok && body?.status === 'ok'
            ? { ok: true, ms: Date.now() - started, at: now }
            : { ok: false, ms: Date.now() - started, at: now, error: `health answered ${res.status}, status ${JSON.stringify(body?.status ?? 'unreadable body')}` };
      } catch (e) {
        const cause = (e as { cause?: { code?: unknown } } | null)?.cause?.code;
        pulse = { ok: false, ms: Date.now() - started, at: now, error: typeof cause === 'string' ? cause : String((e as Error)?.message ?? e).slice(0, 120) };
      }
      this.lastLayaPulse = pulse;
    }
    const p = this.lastLayaPulse;
    const a = this.lastLayaAnswer;
    if (p.ok && a !== null && !a.ok && now - a.at < 10 * 60_000) {
      return { ...p, ok: false, error: `health is ok, but the last real request failed: ${a.error ?? 'no reason given'}` };
    }
    return p;
  }

  /**
   * The judges: the vendors in `ids` (judges.ts JUDGE_IDS or NAMER_IDS) that are up
   * right now, each on its MAIN model at low effort -- never a small model
   * (providers.ts isSmallModel), lightness comes from less reasoning. An
   * injected daemon (tests) uses `opts.judges` and has none without it.
   */
  private judgePicks(ids: readonly string[]): { readonly picks: readonly SupervisorPick[]; readonly skipped: readonly JudgeVote[] } {
    if (this.opts.providers !== undefined) {
      return { picks: (this.opts.judges ?? []).map((p) => ({ provider: p, tuning: { model: `${p.id}-judge` } })), skipped: [] };
    }
    const configs = this.registry.effective().providers;
    const up = this.router.eligible([]);
    const picks: SupervisorPick[] = [];
    // Every judge left out says why, so an empty row never hides "down" behind
    // "not configured" -- or behind nothing at all.
    const skipped: JudgeVote[] = [];
    for (const id of ids) {
      const cfg = configs.find((c) => c.id === id);
      const base = up.find((p) => p.id === id);
      if (cfg === undefined) {
        skipped.push({ id, error: 'not configured', ms: 0, skipped: true });
        continue;
      }
      if (base === undefined) {
        skipped.push({ id, error: 'provider not available right now', ms: 0, skipped: true });
        continue;
      }
      const model = modelFor(cfg, 'standard');
      if (model === null) {
        skipped.push({ id, error: 'no model it may run', ms: 0, skipped: true });
        continue;
      }
      const tuning = { model, effort: 'low' as const };
      picks.push({ provider: base.at !== undefined ? base.at(tuning) : base, tuning });
    }
    return { picks, skipped };
  }

  /**
   * Who is asked for a session's name: the judges' vendors, with the reasons
   * any were left out, or `opts.namers` in tests.
   */
  private nameRoster(): { readonly picks: readonly SupervisorPick[]; readonly skipped: readonly JudgeVote[] } {
    if (this.opts.providers !== undefined) {
      return { picks: (this.opts.namers ?? []).map((p) => ({ provider: p, tuning: { model: `${p.id}-namer` } })), skipped: [] };
    }
    return this.judgePicks(NAMER_IDS);
  }

  /**
   * The five sentences above the choice after the reviewer's last "no"
   * (reject-brief.ts). Asked of the same cheap roster that names sessions; an
   * injected daemon without namers gets the model-free fallback, so existing
   * tests see no extra provider calls. Never rejects: the choice must appear
   * whatever happens to the brief.
   */
  private async rejectBrief(sessionId: string, input: RejectInput, replyLang: ReplyLang | undefined): Promise<RejectBrief> {
    const lang: ReplyLang = replyLang ?? 'sr';
    try {
      const a = await askBrief(this.nameRoster().picks, input, { lang });
      const tokens = a.usage !== undefined ? `, ${a.usage.inputTokens}+${a.usage.outputTokens} tokens` : '';
      const tried = a.tried !== '' ? ` (${a.tried})` : '';
      console.log(`reject-brief ${sessionId}: ${a.brief.source}${a.brief.by !== undefined ? ` by ${a.brief.by}` : ''}${tokens}${tried}`);
      return a.brief;
    } catch (e) {
      console.error(`reject-brief ${sessionId}: ${String(e)} -- the fallback is used`);
      return fallbackBrief(input, lang);
    }
  }

  /**
   * Ask for a name and store it -- unless someone named the session while the
   * ask was in flight (auto-name.ts). Never rejects: it runs detached from the
   * turn, and a rejection here would be unhandled.
   */
  private async autoName(sessionId: string, request: string, who?: string): Promise<void> {
    const failed = (why: string): void => {
      const n = (this.autoNameFailures.get(sessionId) ?? 0) + 1;
      this.autoNameFailures.set(sessionId, n);
      if (n < AUTO_NAME_TRIES) {
        // Removed so the next turn asks again: a vendor that was down is no
        // reason for a session to stay unnamed for the life of the daemon.
        this.autoNaming.delete(sessionId);
        console.error(`auto-name ${sessionId}: try ${n}/${AUTO_NAME_TRIES} failed: ${why}`);
      } else {
        // Left in `autoNaming`: no more asks this run, so a vendor that never
        // answers in the format is not billed on every turn forever.
        console.error(`auto-name ${sessionId}: gave up after ${n} tries: ${why}`);
      }
    };
    let stored: { readonly title: string; readonly task?: string } | null = null;
    try {
      const roster = this.nameRoster();
      const seq = this.renameSeq.get(sessionId) ?? 0;
      // The name sits in this person's session list: their language.
      const answer = await askName(roster.picks, request, { lang: await this.replyLangOf(who) });
      if (!answer.ok) {
        // Who was left out and why, so "no vendor" never hides "not configured"
        // behind "down" (the judges' rule).
        const left = roster.skipped.map((s) => `${s.id}: ${s.error ?? 'skipped'}`).join('; ');
        return failed(left === '' ? answer.error : `${answer.error} (${left})`);
      }
      // Read again AFTER the answer: the worker or the owner may have named it
      // in the seconds the call took, and their name is better than this one.
      const now = await this.store.load(sessionId);
      if (now === null || hasRename(now.records)) return;
      // No await between this check and the append: a rename queued during
      // the load above bumped the counter, and is not buried under this one.
      if ((this.renameSeq.get(sessionId) ?? 0) !== seq) return;
      await this.store.append(sessionId, {
        t: 'rename',
        at: new Date().toISOString(),
        title: answer.title,
        by: 'model',
        ...(answer.task !== undefined ? { task: answer.task } : {}),
      });
      stored = answer.task !== undefined ? { title: answer.title, task: answer.task } : { title: answer.title };
      // Which vendor named it, and what it cost: a bad name must be traceable,
      // and the call is billed even though no meter shows it.
      const tokens = answer.usage !== undefined ? `, ${answer.usage.inputTokens}+${answer.usage.outputTokens} tokens` : '';
      console.log(`auto-name ${sessionId}: "${answer.title}" by ${answer.id}/${answer.model}${tokens}`);
    } catch (e) {
      failed(String(e));
      return;
    }
    // Apart from the store: the name IS stored, so a panel that could not be
    // told must not be reported as a failed ask (and retried).
    if (stored === null) return;
    try {
      this.broadcast(sessionId, { type: 'renamed', ...stored });
    } catch (e) {
      console.error(`auto-name ${sessionId}: stored, but the open panel was not told: ${String(e)}`);
    }
  }

  /** Bump before a rename's append; see `renameSeq`. */
  private bumpRename(sessionId: string): void {
    this.renameSeq.set(sessionId, (this.renameSeq.get(sessionId) ?? 0) + 1);
  }

  /**
   * How this turn was routed, said AND stored. Stored for the reason the
   * supervisor's word is (see the `supervisor` record): a reopened session must
   * still show who classified it, what Laya and the judges said, and whether a
   * supervisor was due -- measured 2026-09-25, the route line was broadcast
   * only, so a reload erased every trace of Laya. A store that refuses the line
   * costs the record, never the turn.
   */
  /**
   * The human-facing name for a provider id ("claude" -> "Claude (subscription)").
   *
   * /api/status maps it for the CHIPS, but a session's "who is working" line
   * has to name its worker from the record alone. Falls back to the id when the
   * registry has nothing to say.
   */
  private labelOf(id: string): string {
    return this.registry.effective().providers.find((p) => p.id === id)?.label ?? id;
  }

  /** Serialises openPermanentFix: the ledger is read-modify-write. */
  private permanentFixChain: Promise<unknown> = Promise.resolve();

  /**
   * Whether a permanent fix's branch shipped: it holds commits of its own and
   * they are all in the integration branch. A branch with no commits is an
   * ancestor too, so "ancestor" alone would call an unstarted fix shipped.
   * A branch that no longer exists (swept after its merge) counts as shipped.
   * Git failing is thrown, not read as either answer.
   */
  private async permanentFixShipped(main: string, branch: string, integration: string): Promise<boolean> {
    const git = (args: readonly string[]): Promise<{ code: number; out: string }> =>
      new Promise((ok) =>
        execFile(gitBin(), ['-C', main, ...args], { windowsHide: true, timeout: 30_000 }, (err, stdout, stderr) =>
          ok({ code: err === null ? 0 : typeof err.code === 'number' ? err.code : -1, out: String(stdout || stderr) }),
        ),
      );
    const exists = await git(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]);
    if (exists.code === 1) return true;
    if (exists.code !== 0) throw new Error(`git rev-parse ${branch}: ${exists.out.trim()}`);
    const own = await git(['rev-list', '--count', `${integration}..${branch}`]);
    if (own.code !== 0) throw new Error(`git rev-list ${integration}..${branch}: ${own.out.trim()}`);
    if (Number(own.out.trim()) > 0) return false;
    // Everything on it is in the integration branch; it shipped only if it
    // ever moved past where `worktree add -b` created it (one reflog entry).
    const madeAny = await git(['reflog', 'show', '--format=%H', `refs/heads/${branch}`]);
    if (madeAny.code !== 0) throw new Error(`git reflog ${branch}: ${madeAny.out.trim()}`);
    return madeAny.out.trim().split(/\r?\n/).filter((l) => l !== '').length > 1;
  }

  /**
   * The owner's Copilot host tools (copilot-tools.ts): put_file and Senka's
   * read-only session tools. The session tools are mcp-server.ts's own, over a
   * backend that re-enters this daemon's routes AS THE OWNER (the shared token
   * on a loopback address, the same verdict the panel gets) and that can start
   * nothing: senka_send / senka_start are not offered, and startTurn refuses.
   */
  private copilotHostTools(): HostTools {
    const token = this.opts.token ?? '';
    const original = {
      headers: token !== '' ? { authorization: `Bearer ${token}` } : {},
      socket: { remoteAddress: '127.0.0.1' },
    } as unknown as IncomingMessage;
    return hostToolsFor({
      senka: (name, args) =>
        callSenkaTool(
          {
            actor: 'owner',
            route: (m, p, b) => routeInProcess((q, s) => this.handle(q, s), original, m, p, b),
            isRunning: (id) => this.busy.has(id),
            hasHeldProposal: (id) => [...this.proposals.values()].some((h) => h.sessionId === id),
            startTurn: () => 'a Copilot turn reads Senka\'s sessions and starts none',
          },
          name,
          args,
        ),
      decide: (call, ctx) => policyDecide(call, ctx),
    });
  }

  /**
   * Open -- or find -- the permanent fix of this failure's class
   * (permanent-fix.ts, which holds the decisions; this wires the effects).
   * Calls run one at a time: the ledger is read-modify-write, and two clicks
   * must not both miss the entry and open two.
   */
  private openPermanentFix(originId: string, plan: Extract<FixPlan, { ok: true }>, actor: string): Promise<PermanentFixResult> {
    // The route already asks; any other caller is refused here as well.
    if (this.opts.permanentFixes !== true) {
      return Promise.resolve({ ok: false, error: 'permanent fixes are off in this daemon (only the one started by its launcher opens them)' });
    }
    const run = this.permanentFixChain.then(async () => {
      const r = await openPermanentFixWith(this.permanentFixDeps(originId, actor), originId, plan);
      if (!r.ok) console.error(`permanent fix for ${originId}: ${r.error}`);
      else if (r.warning !== null) console.error(`permanent fix ${r.title}: ${r.warning}`);
      return r;
    });
    this.permanentFixChain = run.catch(() => undefined);
    return run;
  }

  private permanentFixDeps(originId: string, actor: string): PermanentFixDeps {
    const ledgerPath = join(this.opts.stateRoot, 'permanent-fixes.json');
    const preferred = (): string | undefined => (this.router.eligible([]).some((p) => p.id === HOUSE_FIXER) ? HOUSE_FIXER : undefined);
    return {
      readLedger: async () => {
        try {
          return await readFile(ledgerPath, 'utf8');
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
          throw e;
        }
      },
      writeLedger: async (text) => {
        const tmp = `${ledgerPath}.tmp-${process.pid}-${Date.now()}`;
        await writeFile(tmp, text, 'utf8');
        await rename(tmp, ledgerPath);
      },
      repoRoot: () => repoRoot(HERE),
      integrationBranch: (main) => integrationBranch(main),
      // load() answers null for a session that is gone; a throw is a real
      // error, never read as "gone".
      loadSession: (id) => this.store.load(id),
      shipped: (main, branch, integration) => this.permanentFixShipped(main, branch, integration),
      taken: async (main, runId, signature) =>
        existsSync(join(`${main}-wt`, `${runId}-${signature}`)) ||
        (await new Promise<boolean>((ok) =>
          execFile(gitBin(), ['-C', main, 'rev-parse', '--verify', '--quiet', `refs/heads/fix/${runId}/${signature}`], { windowsHide: true }, (err) => ok(err === null)),
        )),
      makeWorktree: (main, base, runId, signature) => makeWorktree({ repoDir: main, parentDir: `${main}-wt`, base, runId, branchPrefix: 'fix' }, signature),
      createSession: (title, dir) => this.store.create(title, dir, [], false, true, true),
      houseFixer: () => {
        const p = preferred();
        return p === undefined ? null : this.labelOf(p);
      },
      // Claude first; with Claude down the router picks, and the reply says so.
      startFirstTurn: (sessionId, title, brief) => {
        void this.send(sessionId, brief, preferred(), actor, undefined, undefined, undefined, 'hard').catch(async (e: unknown) => {
          const report = `permanent fix turn failed: ${String(e)}`;
          console.error(`${title}: ${report}`);
          this.broadcast(sessionId, { type: 'error', detail: report });
          // Also where the owner clicked: they were told "opened".
          this.broadcast(originId, { type: 'error', detail: `permanent fix "${title}": first turn failed — ${String(e)}` });
          await this.store
            .append(sessionId, { t: 'outcome', at: new Date().toISOString(), provider: '-', status: 'failed', report })
            .catch((w: unknown) => console.error(`${title}: failure not stored -- ${String(w)}`));
        });
      },
      now: () => new Date().toISOString(),
    };
  }

  private async routeSays(sessionId: string, r: RouteInfo): Promise<void> {
    this.broadcast(sessionId, { type: 'route', ...r });
    const routed = this.registry.effective().providers.find((p) => p.id === r.provider);
    if (routed !== undefined) void this.track(() => this.sayLoginFallback(sessionId, routed));
    try {
      await this.store.append(sessionId, { t: 'route', at: new Date().toISOString(), ...r });
    } catch (e) {
      console.error(`session ${sessionId}: route not stored -- ${String(e)}`);
      // Said on screen as well: otherwise a strip missing after a reload reads
      // like an old daemon or a model you named, not like a write that failed.
      this.broadcast(sessionId, { type: 'error', detail: `the route strip was not saved and will be gone after a reload: ${String(e)}` });
    }
  }

  /** The supervisor's call is the session's money too, and shows on the same meter. */
  private chargeSupervisor(sessionId: string, asked: Pick<SupervisorAsked, 'provider' | 'model' | 'usage'>): void {
    const u = asked.usage;
    if (u === undefined || (u.inputTokens === 0 && u.outputTokens === 0)) return;
    const priced = priceOf(asked.model, u, asked.provider);
    this.ledger.add(sessionId, priced);
    this.broadcast(sessionId, {
      type: 'cost',
      provider: asked.provider,
      model: asked.model,
      input: u.inputTokens,
      output: u.outputTokens,
      usd: priced.usd,
      sessionTotal: this.ledger.forSession(sessionId),
    });
  }

  /**
   * Ask several models at once: the same question (consensus) or the same task
   * in separate worktrees (fanout).
   *
   * It takes the session's busy slot like any other turn. Several models at once
   * is still ONE turn of that conversation, and letting an ordinary message
   * start while five workers are writing would interleave two lines of work in
   * one transcript.
   *
   * Nothing is merged, and nothing here decides which answer is right. The
   * branches are reported and the human chooses -- the merge queue owns the rest.
   */
  /**
   * Split one instruction into tasks (scatter-plan.ts), for Scatter and for
   * Subtasks. Charged to the session whether or not it produced a list.
   */
  private async planTasks(
    sessionId: string,
    snap: SessionSnapshot,
    text: string,
    chosen: readonly Provider[],
    mode: 'scatter' | 'subtasks',
    /** Subtasks: the message asked for subtasks in so many words -- split, and see every plan of the conversation. */
    asked = false,
  ): Promise<{ plan: PlanResult; planner: Provider }> {
    const paths = this.journalPaths();
    // The answer before this message, so "kreni" plans what it offered
    // (scatter-plan.ts context). The snapshot was read before the new
    // user record was appended, so its last answer is the previous one.
    const seen = pickedRecords(snap.records);
    const previous = lastAnswer(seen);
    const plans = asked ? conversationPlans(seen) : [];
    let plan: PlanResult = { ok: false, why: 'no provider could plan' };
    let planner = chosen[0] as Provider;
    // One vendor down must not sink the whole run while four others
    // are available: on a vendor failure the next one plans.
    for (const candidate of chosen) {
      planner = candidate;
      this.broadcast(sessionId, { type: 'scatter-planning', provider: planner.id });
      try {
        plan = await planScatter({
          instruction: text,
          ...(previous !== null ? { context: previous } : {}),
          provider: planner,
          ctx: { workDir: this.workRoots.get(sessionId) ?? snap.workDir, scope: snap.scope, hooks: this.hooks, sessionId },
          system: this.opts.system,
          mode,
          ...(asked ? { asked, plans } : {}),
          ...(paths.todo !== null ? { todo: (input: Readonly<Record<string, unknown>>) => this.todoTool(paths.todo as string, input) } : {}),
          shouldStop: () => this.cancelled.has(sessionId),
        });
      } catch (e) {
        plan = { ok: false, why: `the planner (${planner.id}) failed: ${String(e)}` };
        // This candidate's spend, before the next one tries (TODO -316).
        const spent = takeSpent(e);
        if (spent !== undefined) this.chargeSpent(sessionId, spent, planner.id);
        // Revoked by the team owner: no other planner takes over (plan D1).
        if (e instanceof ProviderFailure && e.detail.kind !== 'revoked' && !this.cancelled.has(sessionId)) continue;
      }
      break;
    }

    // Paid for whether or not it produced a list.
    if (plan.usage !== undefined && (plan.usage.inputTokens > 0 || plan.usage.outputTokens > 0)) {
      this.ledger.add(sessionId, priceOf(plan.usage.model, plan.usage, planner.id));
    }
    return { plan, planner };
  }

  async fanout(
    sessionId: string,
    text: string,
    mode: 'consensus' | 'fanout' | 'scatter',
    providerIds?: readonly string[],
    tasks?: readonly string[],
    by?: string,
  ): Promise<FanoutRun> {
    // The slot is taken BEFORE the first await. Checking and then awaiting leaves
    // a window in which an ordinary message passes the same check, and the two
    // turns interleave in one transcript -- measured, not theorised.
    if (this.busy.has(sessionId)) throw new Error('this session is already running a turn');
    this.busy.add(sessionId);

    let snap;
    try {
      snap = await this.store.load(sessionId);
      if (snap === null) throw new Error(`no such session: ${sessionId}`);
      // Its worktree deleted since the move: a turn would fall back to the
      // shared checkout (hydrateWorkRoot) and write -- and commit from its own
      // shell -- on whatever branch another session has there (2026-10-01).
      // Refused with the way out until Repair has given it a folder.
      const lost = lostFolder(snap);
      if (lost !== null) throw new Error(lostFolderSays(lost));
    } catch (e) {
      this.busy.delete(sessionId);
      throw e;
    }

    const eligible = this.router.eligible([]);
    const chosen =
      providerIds === undefined || providerIds.length === 0
        ? eligible
        : eligible.filter((p) => providerIds.includes(p.id));

    if (chosen.length === 0) {
      // Named workers that are all cooling down must not silently become "ask
      // everyone" -- that would answer a question nobody asked.
      this.busy.delete(sessionId);
      throw new Error(
        providerIds === undefined || providerIds.length === 0
          ? 'no provider is available'
          : `none of those providers is available: ${providerIds.join(', ')}`,
      );
    }

    // A cancel from a previous turn must not stop this one before it starts.
    this.cancelled.delete(sessionId);
    try {
      await this.store.append(sessionId, {
        t: 'user',
        at: new Date().toISOString(),
        text,
        ...(by !== undefined ? { by } : {}),
      });
      this.broadcast(sessionId, { type: 'user', text, ...(by !== undefined ? { by } : {}) });

      // Scatter without a task list. Several lines are several tasks, as typed.
      // ONE line is an instruction ("uradi to-do 20"): a model splits it first
      // (reading the TODO list when it is asked to), then the pool works
      // through every task. A plan that fails ends the run here, said out
      // loud -- never one worker handed the whole sentence. Here, not in the
      // HTTP route, so every caller of fanout() reads text the same way.
      if (mode === 'scatter' && (tasks === undefined || tasks.length === 0)) {
        const lines = text.split('\n').map((s) => s.trim()).filter((s) => s.length > 0);
        if (lines.length >= 2) tasks = lines;
      }
      if (mode === 'scatter' && (tasks === undefined || tasks.length === 0)) {
        const { plan, planner } = await this.planTasks(sessionId, snap, text, chosen, 'scatter');
        if (!plan.ok) {
          const stopped = plan.stopped === true;
          const report = stopped ? 'Scatter stopped before any task started.' : `Scatter: nothing was started -- ${plan.why}`;
          await this.store.append(sessionId, { t: 'outcome', at: new Date().toISOString(), provider: mode, status: stopped ? 'stopped' : 'failed', report });
          this.broadcast(sessionId, { type: 'fanout-done', mode, asked: 0, answered: 0, report, results: [], sessionTotal: this.ledger.forSession(sessionId) });
          return { mode, question: [], results: [], asked: 0, answered: 0 };
        }
        tasks = plan.tasks;
        this.broadcast(sessionId, { type: 'scatter-planned', provider: planner.id, tasks });
      }

      const fanoutAt = new Date().toISOString();
      this.broadcast(sessionId, { type: 'fanout-start', mode, providers: chosen.map((p) => p.id), tasks, at: fanoutAt });

      // Recorded as well as broadcast, so reopening the session can rebuild the
      // same lanes instead of inferring a run from a stretch of mixed output.
      await this.store.append(sessionId, {
        t: 'fanout',
        at: fanoutAt,
        mode,
        providers: chosen.map((p) => p.id),
        ...(tasks !== undefined ? { tasks } : {}),
      });

      // One id per run, so a second run never lands in the first one's folders.
      const runId = `${Date.now().toString(36)}`;
      const created: { id: string; dir: string; branch: string }[] = [];
      let base = '';

      if (mode === 'fanout' || mode === 'scatter') {
        // Measured once: workers branching from different commits produce
        // answers that cannot be compared.
        base = await resolveBase(snap.workDir, 'HEAD');
      }

      const mcp = this.mcpFor(await this.mcpRegistry(snap.workDir, MCP_FIRST_WAIT_MS), by, snap.records, snap.title, { sessionId, copilot: false });
      // Every worker answers the person who asked, in their language (reply-lang.ts).
      const replyLang = await this.replyLangOf(turnPerson(by, snap.records));
      // The conversation so far, so "the original task" means something to every worker.
      // `snap` was read before this message was appended, so it is not in it twice.
      // shortcut: earlier pictures reach them as text only; attach them like send() if asked.
      const history =
        mode === 'scatter'
          ? undefined
          : await this.replayToolImages(sessionId, compact(toMessages(snap), { budgetBytes: this.opts.historyBudgetBytes ?? 400_000 }).messages.map(({ imageIds: _ids, ...m }) => m));
      const fanOpts: FanoutOptions = {
        mode,
        task: text,
        ...(history !== undefined ? { history } : {}),
        // Spread rather than passed as undefined: with exactOptionalPropertyTypes
        // an optional property and one explicitly set to undefined are different
        // types, and the second does not satisfy `readonly string[]`.
        ...(tasks !== undefined ? { tasks } : {}),
        system: this.opts.system,
        replyLang,
        providers: chosen,
        ctx: {
          workDir: snap.workDir,
          scope: snap.scope,
          approved: snap.approved,
          reviewWrites: snap.reviewWrites,
          autoApprove: snap.autoApprove,
          // Five workers in plan mode are five workers that may look. A mode
          // that covered the single worker and not the fan-out would be a mode
          // you could leave by pressing a different button.
          planOnly: snap.planOnly,
          hooks: this.hooks,
          sessionId,
          onHookVerdict: this.hookRecorder(sessionId),
        },
        ...(mcp !== null ? { mcp } : {}),
        // Each writing worker gets the session's sub-agents, as an ordinary
        // turn does (delegateFor); adopt brings a delegate's branch into the
        // worker's own worktree. Not in plan mode, where nothing may write.
        ...((mode === 'fanout' || mode === 'scatter') && snap.planOnly !== true
          ? {
              delegates: {
                delegateTo: this.delegateFor(sessionId, { mcp, boxSystem: this.opts.system, touched: new Set<string>() }),
                adopt: async (branch: string, ctx: PolicyContext) => {
                  const r = await adoptBranch({ sessionId, registry: this.delegateBranches, branch, workDir: ctx.workDir });
                  return { ok: r.ok, text: adoptText(r), ...(r.files !== undefined ? { paths: r.files } : {}) };
                },
                delegateParallel: Number(process.env['SENKA_DELEGATE_PARALLEL'] ?? '') || 4,
              },
            }
          : {}),
        ...(mode === 'fanout' || mode === 'scatter'
          ? {
              isolate: async (id: string) => {
                const wt = await makeWorktree(
                  { repoDir: snap.workDir, parentDir: join(snap.workDir, '..', 'fable-fanout'), base, runId },
                  id,
                );
                created.push({ id, ...wt });
                return wt;
              },
              // Against the run's base, so committed and uncommitted work are
              // counted the same way: what a worker produced does not depend
              // on whether it got as far as committing it.
              measure: (dir: string) => inspect(dir, base),
            }
          : {}),
        shouldStop: () => this.cancelled.has(sessionId),
        proveBeforeDone: snap.proveBeforeDone,
        onTaskStart: (providerId, n, of, task) => {
          this.broadcast(sessionId, { type: 'worker-task', worker: providerId, n, of, task });
        },
        onEvent: (providerId, e) => {
          // Tagged by worker: five streams in one session are unreadable
          // otherwise, and the human needs to know who said what.
          const { resultImages: _internalImages, ...display } = e;
          this.broadcast(sessionId, { ...display, worker: providerId });

          // Written as well as broadcast. Without this the summary says "5 of 5
          // answered" while the answers themselves exist only in a browser tab:
          // reopen the session and five paid-for answers are gone, with a record
          // still claiming they arrived.
          //
          // The SAME writer as an ordinary turn -- these two drifted apart once
          // already, which is how that bug got in.
          void this.persist(sessionId, e, providerId);
        },
        /**
         * One worker settled, announced the instant it happens.
         *
         * Before this, every result appeared at once when the slowest worker
         * finished, so a human watching five workers could not tell a finished
         * one from a stuck one. Both the live view and the reopened session
         * read this.
         */
        onWorkerSettled: (r) => {
          const at = new Date().toISOString();
          // Both arms: a worker whose vendor failed after spending was paid for too.
          // Through chargeSpent, so a worker's cost shows on screen too.
          if (r.usage !== undefined) this.chargeSpent(sessionId, r.usage, r.provider);
          // `work` rides on both shapes: a worker that FAILED after writing
          // files has still written them, and that is the case where a step
          // count is most misleading.
          const produced = r.work === undefined
            ? {}
            : { files: r.work.files.length, added: r.work.added, committed: r.work.committed, uncommitted: r.work.uncommitted };

          const common = r.ok
            ? {
                ok: true as const,
                status: r.status,
                steps: r.steps,
                ...(r.branch !== undefined ? { branch: r.branch } : {}),
                ...produced,
              }
            : {
                ok: false as const,
                why: r.why,
                ...(r.branch !== undefined ? { branch: r.branch } : {}),
                ...produced,
              };

          this.broadcast(sessionId, {
            type: 'worker-done',
            worker: r.provider,
            ...common,
            ...(r.task !== undefined ? { task: r.task } : {}),
            ...(!r.ok && r.retried === true ? { retried: true } : {}),
          });
          void this.store
            .append(sessionId, { t: 'worker', at, provider: r.provider, ...common, ...(r.ok ? { report: r.report } : {}) })
            .catch((err: unknown) => {
              // Said out loud rather than swallowed: a lost record means the
              // reopened session shows a worker as still running forever.
              this.broadcast(sessionId, {
                type: 'error',
                detail: `could not record that ${r.provider} finished: ${String(err)}`,
              });
            });
        },
      };
      // A new run replaces any run still waiting on questions in this session.
      this.askAllWaiting.delete(sessionId);
      const run = await fanout(fanOpts);

      // Only the workers that wrote nothing at all. A folder with edits is the
      // single copy of that worker's answer and is never cleaned up here.
      for (const c of created) {
        await removeIfUntouched(snap.workDir, { dir: c.dir, branch: c.branch }, base);
      }

      // Spend reached the ledger per worker, in onWorkerSettled: a twenty-task
      // scatter runs for an hour, and a run that dies halfway must not take
      // what the finished workers spent with it.

      await this.settleRun(sessionId, fanoutAt, text, run, snap, replyLang, fanOpts);

      return run;
    } catch (e) {
      // Every way out ends the run on screen. Without this a throw after
      // fanout-start (git, the session log, the engine) left the lanes
      // spinning: the route's catch only sends an `error` line.
      this.broadcast(sessionId, {
        type: 'fanout-done',
        mode,
        asked: 0,
        answered: 0,
        report: `${mode} failed: ${String(e)}`,
        results: [],
        sessionTotal: this.ledger.forSession(sessionId),
      });
      throw e;
    } finally {
      this.busy.delete(sessionId);
      this.flushMergeOutcome(sessionId);
      this.cancelled.delete(sessionId);
    }
  }

  /**
   * The end of a several-worker run: the summary, then -- consensus only --
   * either the workers' questions (the run waits for the person's answer) or
   * the supervisor's comparison of every result.
   *
   * The comparison comes AFTER the answers are on screen, as its own event:
   * the lanes appear at once and the report when a model has read them.
   * Fan-out and scatter produce branches to inspect, not opinions to weigh.
   */
  private async settleRun(
    sessionId: string,
    /** The `at` of the run's `fanout` record: what its later notes are tagged with. */
    fanoutAt: string,
    question: string,
    run: FanoutRun,
    snap: SessionSnapshot,
    replyLang: ReplyLang | undefined,
    opts: FanoutOptions,
  ): Promise<void> {
    const at = new Date().toISOString();
    const report = summarise(run);
    await this.store.append(sessionId, { t: 'outcome', at, provider: run.mode, status: 'done', report });
    this.broadcast(sessionId, {
      type: 'fanout-done',
      mode: run.mode,
      asked: run.asked,
      answered: run.answered,
      report,
      // A question's whole conversation stays here for the resume; the panel does not need it.
      results: run.results.map((r) => {
        if (!r.ok || r.messages === undefined) return r;
        const { messages: _kept, ...shown } = r;
        return shown;
      }),
      sessionTotal: this.ledger.forSession(sessionId),
    });
    if (run.mode !== 'consensus') return;

    const askers = run.results.filter((r): r is WorkerAnswer => r.ok && r.asked === true);
    if (askers.length > 0) {
      // Held, not compared: a comparison now would weigh questions as answers.
      this.askAllWaiting.set(sessionId, { opts, fanoutAt, question, run, snap, replyLang });
      const sr = replyLang === 'sr';
      const name = (id: string): string => opts.providers.find((p) => p.id === id)?.label ?? id;
      const detail = [
        sr
          ? `${askers.length} od ${run.asked} agenata pita pre nego što nastavi. Odgovori jednom porukom (možeš napisati kome je šta); ostali su završili i čekaju poređenje. Stop odustaje od pitanja.`
          : `${askers.length} of ${run.asked} workers ask before they go on. Answer in one message (you may say who each part is for); the others are done and wait for the comparison. Stop drops the questions.`,
        ...askers.map((a) => `**${name(a.provider)} ${sr ? 'pita' : 'asks'}:**\n${questionText(a.report)}`),
      ].join('\n\n');
      await this.store.append(sessionId, { t: 'assistant', at: new Date().toISOString(), provider: 'ask all (questions)', text: detail, round: fanoutAt });
      this.broadcast(sessionId, { type: 'ask-all-questions', detail });
      return;
    }

    // Also with fewer than two answers: the report then says who failed and why, rather than nothing.
    if (run.asked >= 2) {
      void this.track(() => this.compareAnswers(sessionId, fanoutAt, question, run, snap, replyLang, opts.history)).catch((e: unknown) => {
        // Reported, never swallowed: a comparison that failed silently looks
        // exactly like one that was never going to happen, and the person waits for it.
        this.broadcast(sessionId, { type: 'error', detail: `the comparison failed: ${String(e)}` });
      });
    }
  }

  /**
   * The person's answer to an ask-all run's questions: each worker that asked
   * resumes from its own conversation with it, and once nobody is left asking
   * the supervisor compares every result. A worker that asks again holds the
   * run once more.
   */
  private async answerAskAll(sessionId: string, text: string, by: string | undefined, onAccepted?: (userAt: string) => void): Promise<void> {
    const waiting = this.askAllWaiting.get(sessionId);
    if (waiting === undefined) return;
    this.busy.add(sessionId);
    this.askAllWaiting.delete(sessionId);
    this.cancelled.delete(sessionId);
    try {
      const at = new Date().toISOString();
      await this.store.append(sessionId, { t: 'user', at, text, ...(by !== undefined ? { by } : {}) });
      this.broadcast(sessionId, { type: 'user', text, ...(by !== undefined ? { by } : {}) });
      onAccepted?.(at);

      const askers = waiting.run.results.filter((r): r is WorkerAnswer => r.ok && r.asked === true);
      const ids = askers.map((a) => a.provider);
      this.broadcast(sessionId, { type: 'fanout-start', mode: 'consensus', providers: ids, at: waiting.fanoutAt });
      await this.store.append(sessionId, { t: 'fanout', at: new Date().toISOString(), mode: 'consensus', providers: ids, continues: waiting.fanoutAt });

      const more = await answerQuestions(waiting.opts, askers, text);
      const results = waiting.run.results.map((r) => (ids.includes(r.provider) ? (more.find((m) => m.provider === r.provider) ?? r) : r));
      const run: FanoutRun = { ...waiting.run, results, answered: results.filter((r) => r.ok).length };
      await this.settleRun(sessionId, waiting.fanoutAt, waiting.question, run, waiting.snap, waiting.replyLang, waiting.opts);
    } catch (e) {
      this.broadcast(sessionId, {
        type: 'fanout-done',
        mode: 'consensus',
        asked: 0,
        answered: 0,
        report: `consensus failed: ${String(e)}`,
        results: [],
        sessionTotal: this.ledger.forSession(sessionId),
      });
      throw e;
    } finally {
      this.busy.delete(sessionId);
      this.flushMergeOutcome(sessionId);
      this.cancelled.delete(sessionId);
    }
  }

  /**
   * Read the answers back to the person, as a comparison.
   *
   * Runs after the answers are already displayed, on a provider that did NOT
   * answer where one is available -- a model weighing its own answer against
   * four others is marking its own work, and the bias reads as a well-argued
   * comparison that happens to favour one column.
   */
  private async compareAnswers(
    sessionId: string,
    fanoutAt: string,
    question: string,
    run: FanoutRun,
    snap: SessionSnapshot,
    replyLang?: ReplyLang,
    history?: readonly Message[],
  ): Promise<void> {
    const answered = run.results.filter((r) => r.ok).map((r) => r.provider);
    // Not a worker that just failed in this run: its vendor is the likeliest to fail the comparison too.
    const failed = run.results.filter((r) => !r.ok).map((r) => r.provider);
    const picked = pickComparer(this.router.eligible([]).filter((p) => !failed.includes(p.id)), answered);
    if (picked === null) {
      // Said, never silent: the person would otherwise wait for a report that is not coming.
      this.broadcast(sessionId, { type: 'error', detail: 'no supervisor is available to compare the answers; every result is shown above' });
      return;
    }

    this.broadcast(sessionId, {
      type: 'comparing',
      provider: picked.provider.id,
      // Said out loud, because it changes how the comparison should be read.
      ...(picked.conflicted ? { note: 'it also answered, so it is weighing its own answer too' } : {}),
    });

    // A comparer whose vendor fails mid-read was still paid for (TODO -316).
    const comparison = await compare({
      question,
      // `why` lives on the FAILURE arm only, so the discriminant is checked
      // rather than the property reached for -- a worker that answered has no
      // reason to give, and a cast would hide the day that changes.
      answers: run.results.map((r) =>
        r.ok
          ? { provider: r.provider, text: r.report, ok: true as const }
          : { provider: r.provider, text: '', ok: false as const, why: r.why },
      ),
      provider: picked.provider,
      ctx: {
        workDir: snap.workDir,
        scope: snap.scope,
        approved: snap.approved,
        // Read-only regardless of the session's setting: a comparison that
        // edits files has stopped being a comparison.
        planOnly: true,
        hooks: this.hooks,
        sessionId,
        onHookVerdict: this.hookRecorder(sessionId),
      },
      system: this.opts.system,
      ...(replyLang !== undefined ? { replyLang } : {}),
      ...(history !== undefined ? { history } : {}),
      shouldStop: () => this.cancelled.has(sessionId),
    }).catch((e: unknown) => {
      // The charge must not replace the real failure if the ledger itself throws.
      try {
        const spent = takeSpent(e);
        if (spent !== undefined) this.chargeSpent(sessionId, spent, picked.provider.id);
      } catch (chargeErr) {
        console.error(`session ${sessionId}: could not charge the failed comparison: ${String(chargeErr)}`);
      }
      throw e;
    });
    if (comparison.usage !== undefined) this.chargeSpent(sessionId, comparison.usage, picked.provider.id);

    const detail =
      `${comparison.text}\n\n[compared ${comparison.answered} of ${comparison.asked} answers` +
      `${comparison.missing.length > 0 ? `; no answer from ${comparison.missing.join(', ')}` : ''}` +
      `${picked.conflicted ? `; compared by ${picked.provider.id}, which also answered` : ''}]` +
      // Every worker's whole result under the report, so nothing rests on the supervisor's reading alone.
      `\n\n---\n\n## ${replyLang === 'sr' ? 'Svi izlazi, ceo tekst' : 'Every result, in full'}\n\n` +
      run.results.map((r) => `### ${r.provider} -- ${workerStatus(r)}\n\n${r.ok ? r.report : `(${r.why})`}`).join('\n\n');

    await this.store.append(sessionId, {
      t: 'assistant',
      at: new Date().toISOString(),
      provider: `${picked.provider.id} (comparison)`,
      text: detail,
      round: fanoutAt,
    });
    this.broadcast(sessionId, { type: 'comparison', provider: picked.provider.id, detail });
  }

  /**
   * Ask a running turn to stop. It ends within a poll (untilStopped): the
   * model's answer in progress is abandoned and its CLI or request cancelled.
   */
  /** The outcome's turnContext field, or nothing; a failure here costs the field, never the turn. */
  private turnContextOf(sessionId: string, records: readonly Record_[], usage: { inputTokens: number; outputTokens: number; cachedTokens: number } | undefined): { turnContext?: TurnContextSnapshot } {
    const rules = this.turnRules.get(sessionId);
    const sent = this.turnSent.get(sessionId);
    this.turnRules.delete(sessionId);
    this.turnSent.delete(sessionId);
    if (rules === undefined && sent === undefined) return {};
    try {
      return {
        turnContext: buildTurnContext({
          blocks: rules?.blocks ?? [],
          ...(sent !== undefined ? { sent } : {}),
          ...(usage !== undefined ? { usage: { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, cachedTokens: usage.cachedTokens } } : {}),
          warnings: rules?.warnings ?? [],
          known: new Set(ruleTexts(records).keys()),
        }),
      };
    } catch (e) {
      console.error(`session ${sessionId}: turn context not recorded -- ${String(e)}`);
      return {};
    }
  }

  /**
   * A side question while the session's turn runs (docs/PLAN-usputno-pitanje.md,
   * Claude Code /btw). Its own short call with NO tools, on a read-only snapshot:
   * nothing here touches the inbox or the running turn, and the record it writes
   * is a type toMessages never replays -- the worker cannot learn of it.
   */
  async askAside(sessionId: string, question: string, prefer?: string): Promise<{ answer: string; provider: string }> {
    // Taken before the first await, so two quick questions never both pass the one-at-a-time gate.
    const ask = new AbortController();
    this.asides.set(sessionId, ask);
    try {
      return await this.answerAside(sessionId, question, prefer, ask);
    } finally {
      if (this.asides.get(sessionId) === ask) this.asides.delete(sessionId);
    }
  }

  private async answerAside(sessionId: string, question: string, prefer: string | undefined, ask: AbortController): Promise<{ answer: string; provider: string }> {
    const snap = await this.store.load(sessionId);
    if (snap === null) throw new Error('no such session');
    const resting = new Set(this.router.status().map((c) => c.providerId));
    const cfgs = this.registry.effective().providers;
    const usable = this.router.capable([]).flatMap((w) => {
      const cfg = cfgs.find((p) => p.id === w.id);
      const t = cfg === undefined ? null : tuningFor(cfg, 'light');
      return resting.has(w.id) || (cfg !== undefined && !availability(cfg).ok) ? [] : [{ w, model: t?.model }];
    });
    // The owner's pick in Settings when it can answer now, else the light class's first.
    const pick = usable.find((u) => u.w.id === prefer) ?? usable[0];
    if (pick === undefined) throw new Error('no model is available for a side question right now');
    const history = compact(toMessages(snap, pick.w.id), { budgetBytes: 50_000 }).messages.map(({ imageIds: _ids, ...m }) => m);
    const at = new Date().toISOString();
    try {
      const signal = AbortSignal.any([ask.signal, AbortSignal.timeout(60_000)]);
      const worker = (pick.model !== undefined ? pick.w.at?.({ model: pick.model, effort: 'low' }) : undefined) ?? pick.w;
      const turn = await worker.send(
        [...history, { role: 'user', content: `[The owner asks, while the main worker goes on in this session:]\n${question}` }],
        [],
        'You answer a side question about this session. You are NOT its worker: do not continue the task, do not propose next steps, do not call tools. Answer briefly (2-5 sentences), in the language the owner wrote in.',
        signal,
      );
      if (turn.usage) this.ledger.add(sessionId, priceOf(turn.model ?? pick.model ?? pick.w.id, turn.usage, pick.w.id));
      const answer = turn.text.trim() || '(no answer)';
      const tokens = (turn.usage?.inputTokens ?? 0) + (turn.usage?.outputTokens ?? 0);
      await this.store.append(sessionId, { t: 'aside', at, question, answer, provider: pick.w.id, tokens });
      this.broadcast(sessionId, { type: 'aside', at, question, answer, provider: pick.w.id });
      return { answer, provider: pick.w.id };
    } catch (e) {
      const spent = takeSpent(e);
      if (spent) this.ledger.add(sessionId, priceOf(spent.model, spent, pick.w.id));
      // A Stop asked for silence: nothing is written for a question it cancelled.
      if (ask.signal.aborted) throw new Error('stopped');
      const answer = `The side question got no answer: ${e instanceof Error ? e.message : String(e)}`;
      await this.store.append(sessionId, { t: 'aside', at, question, answer, provider: pick.w.id, tokens: 0, failed: true });
      this.broadcast(sessionId, { type: 'aside', at, question, answer, provider: pick.w.id, failed: true });
      throw e;
    }
  }

  stop(sessionId: string): { readonly wasRunning: boolean; readonly dropped?: number; readonly stoppedChildren?: number; readonly unstarted?: number } {
    this.asides.get(sessionId)?.abort();
    // The whole tree (subsessions.ts). Every waiting line under it is emptied
    // FIRST, synchronously: a slot a stopping child frees then has nothing to
    // start, and nothing new is let in while it stops (startTurn checks cancelled).
    const below = descendants(this.parentOf, sessionId);
    const unstarted = [sessionId, ...below].flatMap((id) => this.childQueue.clear(id));
    // A stopped tree gets no summary turn: its Subtasks runs end here.
    for (const id of [sessionId, ...below]) {
      if (!this.splits.delete(id)) continue;
      void this.store
        .append(id, { t: 'split-done', at: new Date().toISOString(), stopped: true })
        .catch((e: unknown) => console.error(`stop: the end of the split in ${id} was not stored -- a restart may bring it back: ${String(e)}`));
    }
    if (this.childQueue.drop(sessionId)) unstarted.push(sessionId);
    const own = this.stopOne(sessionId);
    let stoppedChildren = 0;
    for (const id of below) if (this.stopOne(id).wasRunning) stoppedChildren++;
    const at = new Date().toISOString();
    for (const id of unstarted) {
      // Said on the waiting session itself: it was asked, and never got to answer.
      void this.store
        .append(id, { t: 'outcome', at, provider: '-', status: 'stopped', report: 'stopped before it started: Stop was pressed while it waited for a free slot' })
        .catch((e: unknown) => console.error(`stop: the unstarted sub-session ${id} could not be marked -- ${String(e)}`))
        // A subtask that never ran still counts as finished for the task above (no-op when the tree itself stopped).
        .then(() => this.subtaskEnded(id))
        .catch((e: unknown) => console.error(`stop: the end of subtask ${id} was not handled -- ${String(e)}`));
    }
    return { ...own, ...(below.length > 0 || unstarted.length > 0 ? { stoppedChildren, unstarted: unstarted.length } : {}) };
  }

  /** Stop one session's own turn: the part of stop() that is not about its tree. */
  private stopOne(sessionId: string): { readonly wasRunning: boolean; readonly dropped?: number } {
    const completion = this.turnCompletions.get(sessionId);
    if (completion !== undefined) {
      completion.generation++;
      delete completion.ready;
    }
    const wasRunning = this.busy.has(sessionId);
    if (wasRunning) {
      this.cancelled.add(sessionId);
      this.broadcast(sessionId, { type: 'stopping' });
    }
    // Stop means stop: a message queued for the running turn (inbox) that no
    // step took yet is dropped here, not run as a turn of its own the moment
    // the stopped one lets go. Synchronous, before the loop's next step can
    // take it. It stays in the log, where the person sees it was not handed
    // over, and a `dropped` record names it so no later turn's history
    // carries it either (state.ts toMessages). A message sent AFTER this
    // press is a new request and runs.
    const q = this.inbox.get(sessionId);
    const dropped = q?.length ?? 0;
    if (dropped > 0) {
      this.inbox.delete(sessionId);
      // Their carrier is gone; the review line above them stays in the log.
      this.unaddressedFindings.delete(sessionId);
      // Called before any await, as the delete above. Store.append chains a
      // session's writes in call order, so this lands before the stopped
      // turn's outcome -- and no turn can start until that outcome is written.
      void this.store.append(sessionId, { t: 'dropped', at: new Date().toISOString(), ats: q!.map((m) => m.at) }).catch((e: unknown) => {
        console.error(`stop: the dropped message(s) of ${sessionId} could not be marked in the log: ${String(e)}`);
        this.broadcast(sessionId, { type: 'error', detail: `the message(s) Stop dropped could not be marked in the session log, so a later turn may see them in its history: ${String(e)}` });
      });
      this.broadcast(sessionId, {
        type: 'error',
        detail: `stopped: ${dropped} message${dropped === 1 ? '' : 's'} sent while the worker ran ${dropped === 1 ? 'was' : 'were'} not handed to it -- send again to run ${dropped === 1 ? 'it' : 'them'}`,
      });
    }
    if (this.askAllWaiting.delete(sessionId)) {
      this.broadcast(sessionId, { type: 'error', detail: 'stopped: the ask-all questions were dropped; the next message is an ordinary turn' });
    }
    return { wasRunning, ...(dropped > 0 ? { dropped } : {}) };
  }

  /**
   * A turn an MCP caller asked for (senka_start / senka_send). When it ends,
   * a waiting sibling under the same parent gets its slot.
   */
  private mcpTurn(id: string, text: string, prefer: string | undefined, actor: string): void {
    void this.send(id, text, prefer, actor)
      .catch(async (e: unknown) => {
        const report = `turn failed: ${String(e)}`;
        console.error(`mcp: turn in ${id} failed: ${String(e)}`);
        this.broadcast(id, { type: 'error', detail: report });
        // Recorded on the session, not only logged: the MCP caller reads
        // state from the log, and with no outcome there a thrown send()
        // read as 'idle' -- as if nothing had been asked.
        await this.store
          .append(id, { t: 'outcome', at: new Date().toISOString(), provider: '-', status: 'failed', report })
          .catch((w: unknown) => console.error(`mcp: failure of the turn in ${id} not stored -- ${String(w)}`));
      })
      .finally(() => {
        // Every line, not only this parent's: the 16-per-tree cap may hold a cousin back.
        this.childQueue.drainAll();
        void this.subtaskEnded(id).catch((e: unknown) => console.error(`subtasks: the end of ${id} was not handled -- ${String(e)}`));
      });
  }

  /**
   * Start a turn in a session an MCP caller or a Subtasks run asked for: at
   * once for a main task, through its parent's line (8 per parent, 16 per
   * tree) for a sub-session. Null when started or queued, else why not.
   */
  private queueTurn(id: string, text: string, prefer: string | undefined, actor: string): string | null {
    // Checked and claimed with no await between: send() claims `busy` synchronously.
    if (this.busy.has(id) || this.childQueue.isQueued(id)) return 'this session is already running a turn';
    const parent = this.parentOf.get(id);
    if (parent === undefined) {
      this.mcpTurn(id, text, prefer, actor);
      return null;
    }
    // Stop pressed on the task above: nothing new starts under it while it stops.
    if (this.cancelled.has(parent)) return 'its main task is being stopped';
    // The provider Senka named is a wish: honoured within the owner's
    // Spend shares, otherwise the auto pick decides (owner, 2026-11-18).
    const bal = this.balanceArg();
    const wish = prefer === undefined || prefer === '' || wishWithinShare(prefer, bal.shares, bal.used) ? prefer : undefined;
    if (wish !== prefer) console.log(`mcp: sub-session ${id} asked for ${prefer}, over its Spend share -- auto pick instead`);
    this.childQueue.offer(parent, id, () => this.mcpTurn(id, text, wish, actor));
    return null;
  }

  /**
   * Subtasks (owner, 2026-11-19): the Multi menu's Subtasks verb. A planner
   * reads the sentence with the previous answer; when it asks for the work to
   * be done, the work is split into subtasks (splitInto). When it does not --
   * a question, a comment -- the message runs as an ordinary turn instead.
   * A message that asks for subtasks in so many words (asksForSplit) skips
   * that check: it is split, the planner sees every plan of the conversation,
   * and a planner that still makes none is said in the session, never turned
   * into an ordinary turn (owner, 2026-11-21).
   */
  async subtasks(sessionId: string, text: string, by?: string): Promise<void> {
    if (this.busy.has(sessionId)) throw new Error('this session is already running a turn');
    const said = async (report: string, status: string, made = 0): Promise<void> => {
      await this.store.append(sessionId, { t: 'outcome', at: new Date().toISOString(), provider: 'subtasks', status, report });
      this.broadcast(sessionId, { type: 'fanout-done', mode: 'subtasks', asked: made, answered: made, report, results: [], sessionTotal: this.ledger.forSession(sessionId) });
    };
    const userRecord = () => this.store.append(sessionId, { t: 'user', at: new Date().toISOString(), text, ...(by !== undefined ? { by } : {}) });
    const asked = asksForSplit(text);
    // The daemon log: that Subtasks was picked and why nothing was split -- never the message itself.
    const logged = (what: string) => console.error(`subtasks ${sessionId}: Subtasks was selected (${asked ? 'the message asked for subtasks' : 'no explicit request'}); ${what}`);
    let tasks: string[];
    let plannerId = '';
    this.busy.add(sessionId);
    this.cancelled.delete(sessionId);
    try {
      const snap = await this.store.load(sessionId);
      if (snap === null) throw new Error(`no such session: ${sessionId}`);
      const refused = this.splitRefusal(sessionId);
      if (refused !== null) {
        await userRecord();
        return await said(`Subtasks: nothing was split -- ${refused}`, 'failed');
      }
      const chosen = this.router.eligible([]);
      if (chosen.length === 0) throw new Error('no provider is available');
      const { plan, planner } = await this.planTasks(sessionId, snap, text, chosen, 'subtasks', asked);
      plannerId = planner.id;
      if (!plan.ok) {
        await userRecord();
        const stopped = plan.stopped === true;
        logged(stopped ? 'stopped while planning' : `nothing was split: the planner (${planner.id}) gave no task list`);
        return await said(stopped ? 'Subtasks stopped before anything was split.' : `Subtasks: nothing was split -- ${plan.why}`, stopped ? 'stopped' : 'failed');
      }
      tasks = plan.tasks;
    } finally {
      this.busy.delete(sessionId);
    }
    // Asked for in so many words, yet no list: said, not quietly answered as something else.
    if (tasks.length === 0 && asked) {
      logged(`nothing was split: the planner (${plannerId}) returned no subtasks`);
      await userRecord();
      return await said(
        `Subtasks: nothing was split -- the message asked for subtasks, but the planner (${plannerId}) made none. It did not run as an ordinary turn either; send it again and name the pieces of work to split.`,
        'failed',
      );
    }
    // The sentence did not ask for the work: an ordinary turn answers it.
    if (tasks.length === 0) {
      logged('the planner read no request for the work; answered as an ordinary turn');
      await this.send(sessionId, text, undefined, by);
      return;
    }
    await userRecord();
    this.broadcast(sessionId, { type: 'user', text, ...(by !== undefined ? { by } : {}) });
    const r = await this.splitInto(sessionId, tasks, by);
    await said(r.ok ? r.report : `Subtasks: nothing was split -- ${r.why}`, r.ok ? 'done' : 'failed', r.ok ? r.children.length : 0);
  }

  /** Why `sessionId` may not split now, or null. The limits hold on every split, from the menu or from a subtask. */
  private splitRefusal(sessionId: string, items?: number): string | null {
    if (depthOf(this.parentOf, sessionId) >= MAX_DEPTH) return `a subtask ${MAX_DEPTH} levels deep is not split further (depth ${MAX_DEPTH} is the limit)`;
    if (items !== undefined && items > MAX_SPLIT_ITEMS) return `${items} subtasks asked, at most ${MAX_SPLIT_ITEMS} per split`;
    if (items === 0) return 'no subtasks were given';
    if ((this.splits.get(sessionId)?.pending.size ?? 0) > 0) return 'the subtasks of this task are still running';
    return null;
  }

  /**
   * Make one sub-session per task, each in its own worktree branched from
   * this task's branch, and start them on different models within the Spend
   * shares. Their commits come back into this task's branch when all are done
   * (splitDone); this task then integrates once.
   */
  private async splitInto(sessionId: string, tasks: readonly string[], by?: string): Promise<{ ok: true; report: string; children: string[] } | { ok: false; why: string }> {
    const refused = this.splitRefusal(sessionId, tasks.length);
    if (refused !== null) return { ok: false, why: refused };
    const snap = await this.store.load(sessionId);
    if (snap === null) return { ok: false, why: 'no such session' };
    // The branch the subtasks' commits come back to: this task's own, never a shared checkout's.
    try {
      await this.isolate(sessionId, snap, true);
    } catch (e) {
      return { ok: false, why: `this task could not get a worktree of its own: ${String(e)}` };
    }
    const home = this.workRoots.get(sessionId) ?? snap.workDir;
    const facts = await measureScope(home).catch(() => null);
    if (facts?.mainCheckout === true) return { ok: false, why: 'this task works in the shared checkout, so its subtasks would have no branch of their own to come back to' };
    const top = await checkoutTop(home);
    const branch = top === null ? null : await currentBranch(top);
    if (top !== null && (branch === null || branch === 'detached')) return { ok: false, why: 'git could not name this task\'s branch' };
    const base = top === null ? '' : (await git(['rev-parse', 'HEAD'], top)).text.trim();

    const bal = this.balanceArg();
    const models = assignProviders(tasks.length, this.router.eligible([]).map((p) => p.id), bal.shares, bal.used);
    const run = {
      children: [] as string[],
      pending: new Set<string>(),
      titles: new Map<string, string>(),
      home: { dir: top ?? home, branch: top === null ? null : branch },
      base,
      ...(by !== undefined ? { by } : {}),
    };
    const starts: { id: string; prompt: string; model: string | undefined }[] = [];
    for (const [i, task] of tasks.entries()) {
      const title = `${i + 1}/${tasks.length} ${task.replace(/\s+/g, ' ').slice(0, 60)}`;
      const id = await this.store.create(title, home, [], false, true, snap.proveBeforeDone, undefined, undefined, undefined, sessionId);
      this.parentOf.set(id, sessionId);
      this.splitOf.set(id, sessionId);
      run.children.push(id);
      run.pending.add(id);
      run.titles.set(id, title);
      // Its work goes into this task's branch, never to the integration branch by itself.
      await this.store.append(id, { t: 'mode', at: new Date().toISOString(), autoMerge: false });
      let where = `You work in ${home}.`;
      if (top !== null && branch !== null) {
        const dir = subtaskDir(top, id);
        const sub = subtaskBranch(id);
        const made = await git(['worktree', 'add', dir, '-b', sub, base], top);
        if (made.code !== 0) {
          const why = `the worktree for subtask ${i + 1} could not be made: ${made.text}`;
          // The subtasks made so far never start: said on each, never left looking like work waiting.
          for (const c of run.children) {
            await this.store
              .append(c, { t: 'outcome', at: new Date().toISOString(), provider: 'subtasks', status: 'failed', report: `not started: ${why}` })
              .catch((e: unknown) => console.error(`subtasks: ${c} not marked -- ${String(e)}`));
          }
          return { ok: false, why };
        }
        await this.store.append(id, { t: 'moved', at: new Date().toISOString(), workDir: dir, branch: sub });
        this.workRoots.set(id, dir);
        where = `You work in your own worktree ${dir} on branch ${sub}, made from the main task's branch ${branch}. ${this.installDeps(id, dir)}`;
      }
      starts.push({
        id,
        model: models[i],
        prompt: [
          task,
          '',
          `(Subtask ${i + 1} of ${tasks.length} of a larger task; other models do the others at the same time. ${where}`,
          'Commit your changes on your branch, naming the files. Do NOT send it to the merge queue: the main task brings your commits into its branch and integrates once.',
          `If this subtask is itself several independent pieces of work, you may split it with senka_subtasks (at most ${MAX_SPLIT_ITEMS}). Your done report goes back to the main task.)`,
        ].join('\n'),
      });
    }
    // Written before anything starts: a restart rebuilds the split from this (restoreSplits).
    await this.store.append(sessionId, {
      t: 'split',
      at: new Date().toISOString(),
      children: run.children,
      titles: run.children.map((c) => run.titles.get(c) ?? c),
      base,
      homeDir: run.home.dir,
      homeBranch: run.home.branch,
      ...(by !== undefined ? { by } : {}),
    });
    this.splits.set(sessionId, run);
    for (const s of starts) {
      const why = this.queueTurn(s.id, s.prompt, s.model, by ?? 'subtasks');
      if (why !== null) {
        run.pending.delete(s.id);
        console.error(`subtasks: ${s.id} did not start: ${why}`);
      }
    }
    // None could start: the task still gets its turn, with the reason in the notes it reads.
    if (run.pending.size === 0) void this.splitDone(sessionId).catch((e: unknown) => console.error(`subtasks: ${sessionId} not finished -- ${String(e)}`));
    const lines = starts.map((s, i) => `${i + 1}. ${run.titles.get(s.id) ?? s.id} -- ${s.model ?? 'auto pick'}`);
    return {
      ok: true,
      children: run.children,
      report: `Split into ${tasks.length} subtasks, running at the same time:\n${lines.join('\n')}\nWhen all are done, their work comes back into this branch, and this task writes one summary and integrates once.`,
    };
  }

  /**
   * Whether `id` is a Subtasks child: its parent's log names it in a split
   * record. Read from the Store, so it holds after a restart.
   */
  private async splitChild(id: string, parent: string | undefined): Promise<boolean> {
    if (parent === undefined) return false;
    const psnap = await this.store.load(parent).catch(() => null);
    return psnap?.records.some((r) => r.t === 'split' && r.children.includes(id)) ?? false;
  }

  /**
   * After a restart: every split whose summary was not handed over yet is
   * rebuilt from its task's log, subtasks already finished taken off. When
   * none is left the summary is handed over now; otherwise the next subtask
   * to finish does it.
   */
  private async restoreSplits(): Promise<void> {
    for (const parent of new Set(this.parentOf.values())) {
      const snap = await this.store.load(parent).catch(() => null);
      if (snap === null) continue;
      let at = -1;
      for (let i = snap.records.length - 1; i >= 0; i--) if (snap.records[i]?.t === 'split') { at = i; break; }
      const head = snap.records[at];
      if (head === undefined || head.t !== 'split') continue;
      const after = snap.records.slice(at + 1);
      if (after.some((r) => r.t === 'split-done')) continue;
      const ended = new Set(after.flatMap((r) => (r.t === 'split-end' ? [r.child] : [])));
      const run = {
        children: [...head.children],
        pending: new Set(head.children.filter((c) => !ended.has(c) && !this.removedSessions.has(c))),
        titles: new Map(head.children.map((c, i) => [c, head.titles[i] ?? c] as const)),
        home: { dir: head.homeDir, branch: head.homeBranch },
        base: head.base,
        ...(head.by !== undefined ? { by: head.by } : {}),
      };
      this.splits.set(parent, run);
      for (const c of head.children) this.splitOf.set(c, parent);
      if (run.pending.size === 0) setTimeout(() => void this.splitDone(parent).catch((e: unknown) => console.error(`subtasks: ${parent} not finished after the restart -- ${String(e)}`)), 0);
    }
  }

  /** A subtask's turn ended: tell the task above, and when it was the last one, bring the work home (splitDone). */
  private async subtaskEnded(id: string): Promise<void> {
    const parent = this.splitOf.get(id);
    const run = parent === undefined ? undefined : this.splits.get(parent);
    if (parent === undefined || run === undefined || !run.pending.has(id)) return;
    // Split further itself: it reports when its own summary turn ends.
    if ((this.splits.get(id)?.pending.size ?? 0) > 0) return;
    // Claimed before any await: two ends of one turn (mcpTurn, the turn's own end) count once.
    run.pending.delete(id);
    await this.store.append(parent, { t: 'split-end', at: new Date().toISOString(), child: id });
    const snap = await this.store.load(id).catch(() => null);
    const last = snap?.records.filter((r) => r.t === 'outcome').pop();
    const fin = last?.t === 'outcome' ? last : undefined;
    const words = fin === undefined ? '' : (fin.summary ?? fin.report).replace(/\s+/g, ' ').slice(0, 300);
    const text = `Subtask ${run.titles.get(id) ?? id} -- ${fin?.status ?? 'ended'} (${fin?.model ?? fin?.provider ?? '?'})${words === '' ? '' : `: ${words}`} [${run.children.length - run.pending.size} of ${run.children.length} finished]`;
    await this.store
      .append(parent, { t: 'assistant', at: new Date().toISOString(), provider: 'subtasks', text })
      .catch((e: unknown) => console.error(`subtasks: note to ${parent} not stored -- ${String(e)}`));
    this.broadcast(parent, { type: 'tool', provider: 'senka', detail: text, toolName: 'subtasks' });
    if (run.pending.size === 0) await this.splitDone(parent);
  }

  /**
   * Every subtask finished: their commits are picked into this task's branch,
   * one subtask after another, and this task gets ONE turn to check the
   * whole, write the summary for the owner and integrate once.
   */
  private splitDone(parentId: string): Promise<void> {
    return this.track(() => this.finishSplit(parentId), parentId);
  }

  private async finishSplit(parentId: string): Promise<void> {
    const run = this.splits.get(parentId);
    if (run === undefined) return;
    // Never pick into a worktree a turn is writing in: wait until the task is free.
    if (this.busy.has(parentId)) {
      setTimeout(() => void this.splitDone(parentId).catch((e: unknown) => console.error(`subtasks: ${parentId} not finished -- ${String(e)}`)), 2000).unref();
      return;
    }
    this.splits.delete(parentId);
    const lines: string[] = [];
    for (const id of run.children) {
      const title = run.titles.get(id) ?? id;
      if (run.home.branch === null || run.base === '') continue;
      const dir = subtaskDir(run.home.dir, id);
      const sub = subtaskBranch(id);
      const loose = await dirtyCount(dir, { untracked: false }).catch((e: unknown) => ({ error: String(e) }));
      const looseSaid = gitFailed(loose)
        ? ` Whether it left uncommitted files in ${dir} could not be read (${loose.error}).`
        : typeof loose === 'number' && loose > 0 ? ` ${loose} uncommitted file(s) were left in ${dir}.` : '';
      // Only what this branch does not have yet ("+"): picked again after a restart, nothing is doubled.
      const list = await git(['cherry', run.home.branch, sub, run.base], run.home.dir);
      if (list.code !== 0) {
        lines.push(`- ${title}: its branch could not be read (${list.text}).${looseSaid}`);
        continue;
      }
      const shas = list.text.split('\n').map((x) => x.trim()).filter((x) => x.startsWith('+ ')).map((x) => x.slice(2).trim());
      if (shas.length === 0) {
        lines.push(`- ${title}: no commits.${looseSaid}`);
        continue;
      }
      const pick = await git(['cherry-pick', ...shas], run.home.dir);
      if (pick.code === 0) {
        lines.push(`- ${title}: ${shas.length} commit(s) brought into ${run.home.branch}.${looseSaid}`);
        continue;
      }
      // Nothing half-applied: the conflicting files are named, and this task resolves them.
      const conflicted = (await git(['diff', '--name-only', '--diff-filter=U'], run.home.dir)).text.split('\n').filter((x) => x !== '');
      const abort = await git(['cherry-pick', '--abort'], run.home.dir);
      const stuck = abort.code === 0 ? '' : ` The pick could NOT be undone (${abort.text.slice(0, 200)}): this branch is mid cherry-pick -- finish or abort it first.`;
      lines.push(`- ${title}: NOT brought in -- conflict in ${conflicted.join(', ') || pick.text.slice(0, 200)}; its commits stay on ${sub}.${looseSaid}${stuck}`);
    }
    const text = [
      `All ${run.children.length} subtasks of this task have finished (their notes are above).`,
      ...(lines.length > 0 ? ['Their work:', ...lines] : []),
      'Now check the combined work in this branch, bring in by hand what did not come in, run the proof,',
      'Bring a subtask commit in by hand with git cherry-pick -x; when you rework it instead, add a line "Subtask-commit: <its sha>" to your commit for every subtask commit it covers -- ship it of this task is held while a subtask commit is neither.',
      'write ONE summary report for the owner covering every subtask, and send this branch to the merge queue once.',
    ].join('\n');
    const who = run.by ?? 'subtasks';
    // Recorded before the turn is asked for: a restart in between never hands the summary twice.
    await this.store.append(parentId, { t: 'split-done', at: new Date().toISOString() });
    if (this.busy.has(parentId) || this.queueTurn(parentId, text, undefined, who) !== null) await this.enqueue(parentId, text, who, undefined);
  }

  /** Delete one session and everything that is only its: processes, browser, held diffs, pictures. */
  private async removeOne(id: string): Promise<boolean> {
    // Its background processes go with it.
    await this.bg.killSession(id);
    void this.browsers.closeSession(id);
    for (const [pid, held] of this.proposals) {
      if (held.sessionId === id) this.proposals.delete(pid);
    }
    const removed = await this.store.remove(id);
    this.parentOf.delete(id);
    // A deleted subtask no longer holds up its task's summary.
    const splitParent = this.splitOf.get(id);
    this.splitOf.delete(id);
    this.splits.delete(id);
    const run = splitParent === undefined ? undefined : this.splits.get(splitParent);
    if (run !== undefined && splitParent !== undefined && run.pending.delete(id)) {
      await this.store.append(splitParent, { t: 'split-end', at: new Date().toISOString(), child: id }).catch((e: unknown) => console.error(`subtasks: end of deleted ${id} not stored -- ${String(e)}`));
      if (run.pending.size === 0) await this.splitDone(splitParent);
    }
    // The pictures go with the conversation they belong to. Left behind,
    // they would sit in a folder nothing points at -- undeletable through
    // the interface and invisible in every listing.
    if (removed) await removeImagesFor(this.opts.stateRoot, id);
    return removed;
  }

  /** A held diff, by id. */
  getProposal(id: string): FileProposal | null {
    return this.proposals.get(id)?.proposal ?? null;
  }

  /**
   * Accept or reject a proposed change.
   *
   * On accept the file is written only if it still matches what the model saw;
   * applyProposal refuses otherwise, because a human approved a diff against a
   * specific state and writing it over something else is a different change.
   */
  async resolveProposal(id: string, accept: boolean): Promise<ToolResult> {
    const held = this.proposals.get(id);
    if (held === undefined) return { ok: false, error: `no such proposal: ${id}` };
    // Not while the session is busy: a rewind holds the slot between checking
    // the files and putting them back, and a write landing in between is
    // exactly what its check exists to catch. Kept for after.
    if (accept && this.busy.has(held.sessionId)) {
      return { ok: false, error: 'this session is busy (a turn or a rewind is running); accept the change when it finishes' };
    }
    this.proposals.delete(id);

    const at = new Date().toISOString();
    const snap = await this.store.load(held.sessionId);
    if (snap === null) return { ok: false, error: 'session vanished' };

    if (!accept) {
      await this.store.append(held.sessionId, {
        t: 'result',
        at,
        ok: false,
        detail: `rejected the proposed change to ${held.proposal.path}`,
      });
      this.broadcast(held.sessionId, { type: 'proposal-resolved', id, accepted: false, path: held.proposal.path });
      return { ok: true, content: `rejected ${held.proposal.path}` };
    }

    // A proposal made BEFORE plan mode went on must not be applied while it is
    // on. The proposal cannot originate here -- plan mode refuses the write
    // that would create one -- but the window is real: a turn ends holding a
    // diff, the person reads it, turns the guard on precisely because they
    // want nothing touched, and then clicks accept on the diff still in front
    // of them. A file would change under an amber "Plan ✓".
    //
    // Refused rather than dropped, and the proposal STAYS held, so accepting
    // again after leaving plan mode applies it. Discarding it here would lose
    // the diff to a guard that is meant to delay, not destroy.
    if (snap.planOnly) {
      // Put back: it was removed at the top of this method, before the session
      // was loaded and before anything could know the mode was on. Without
      // this line, "accept it again" would answer "no such proposal" and the
      // diff would be gone -- a guard meant to delay would have destroyed the
      // thing it was delaying.
      this.proposals.set(id, held);

      const why =
        `plan mode is on for this session, so ${held.proposal.path} was not written. ` +
        'Leave plan mode and accept it again to apply it.';
      await this.store.append(held.sessionId, { t: 'result', at, ok: false, detail: why });
      this.broadcast(held.sessionId, {
        type: 'proposal-resolved',
        id,
        accepted: false,
        path: held.proposal.path,
        ok: false,
        detail: why,
      });
      return { ok: false, error: why };
    }

    // The turn that MADE the proposal, so a rewind of that turn takes it back.
    // Proposals held from before this field existed fall back to the latest turn.
    const proposalTurn = held.turnAt ?? [...snap.records].reverse().find((rec) => rec.t === 'user')?.at;
    const r = await applyProposal(held.proposal, {
      workDir: snap.workDir,
      scope: snap.scope,
      approved: snap.approved,
      planOnly: snap.planOnly,
      hooks: this.hooks,
      sessionId: held.sessionId,
      ...(proposalTurn !== undefined ? { checkpoint: this.checkpoints.sink(held.sessionId, proposalTurn) } : {}),
      onHookVerdict: this.hookRecorder(held.sessionId),
    });

    await this.store.append(held.sessionId, {
      t: 'result',
      at,
      ok: r.ok,
      detail: r.ok ? r.content : 'error' in r ? r.error : 'apply failed',
    });
    this.broadcast(held.sessionId, {
      type: 'proposal-resolved',
      id,
      accepted: true,
      path: held.proposal.path,
      ok: r.ok,
      detail: r.ok ? r.content : 'error' in r ? r.error : '',
    });
    return r;
  }

  /** Grant an approval. Recorded in the log, so it survives a restart. */
  async approve(sessionId: string, fingerprint: string, reason: string): Promise<void> {
    await this.store.append(sessionId, { t: 'approval', at: new Date().toISOString(), fingerprint, reason, granted: true });
    this.broadcast(sessionId, { type: 'approved', fingerprint });
  }

  /**
   * Look for abandoned fan-out worktrees in every repository a session used.
   *
   * There is no single "the repo": workDir is per session, because a session
   * can be opened against any directory. So the set of places to look is the
   * set of places work happened -- read from the session log, which is the only
   * record of that.
   */
  private async scanAbandoned(signal?: AbortSignal): Promise<{ found: readonly AbandonedWorktree[]; unreadable: readonly { repo: string; error: string }[] }> {
    const repos = new Set<string>();
    for (const { id } of await this.store.list()) {
      signal?.throwIfAborted();
      const snap = await this.store.load(id);
      if (snap !== null && snap.workDir !== '') repos.add(snap.workDir);
    }

    const out: AbandonedWorktree[] = [];
    const unreadable: { repo: string; error: string }[] = [];
    const seen = new Set<string>();
    for (const repo of repos) {
      signal?.throwIfAborted();
      // A directory deleted since its session ran is ordinary, not an error.
      if (!existsSync(repo)) continue;
      // One unreadable repository must not hide the others -- and is named,
      // because "could not look" must never read as "nothing left behind".
      let found: readonly AbandonedWorktree[];
      try {
        found = await findAbandoned(repo, signal);
      } catch (e) {
        signal?.throwIfAborted();
        unreadable.push({ repo, error: e instanceof Error ? e.message : String(e) });
        continue;
      }
      for (const w of found) {
        if (seen.has(w.dir)) continue;
        seen.add(w.dir);
        out.push(w);
      }
    }
    // An abort mid-repo leaves git answers of -1 (read as clean): never report those.
    signal?.throwIfAborted();
    return { found: out, unreadable };
  }

  /** The abandoned-worktree scan's state, so `[]` is never mistaken for "none found". */
  private abandonedScan: { state: 'pending' | 'done' | 'failed'; ms?: number; error?: string; unreadable?: readonly { repo: string; error: string }[] } = { state: 'pending' };
  /** Aborts the scan on close() and when it runs past ABANDONED_SCAN_LIMIT_MS. */
  private abandonedAbort: AbortController | undefined;

  async start(): Promise<{
    readonly close: () => Promise<void>;
    readonly port: number;
    /** Whether HTTPS is on, in words, so the launcher can print it. */
    readonly tls: string;
  }> {
    // Read before the bind check, because named people ARE authentication: a
    // daemon carrying them and no shared token must still be allowed to bind
    // wide, or the obvious way out of the refusal is to put the shared token
    // back and undo the change.
    //
    // A throw here is deliberate and fatal: a corrupt list read as "nobody"
    // would silently lock out everyone who was on it.
    const clock = this.startupClock;
    clock.mark('start() entered');
    this.people = await loadPeople(this.opts.stateRoot);
    clock.mark('people loaded');

    // Credentials and the provider overlay, before anything can need a provider.
    //
    // NOT fatal when either is unreadable, unlike the people list: a broken
    // credential store costs the typed-key feature, while a fatal throw would
    // cost the whole daemon including providers whose keys come from the
    // environment. `providerStatus()` reports the reason instead, so the failure
    // is visible in the UI rather than absent from a daemon that would not start.
    await this.refreshProviders();
    clock.mark('providers refreshed');

    // The team cloud is optional and never fatal: a Senka that is not on a
    // team, or cannot reach it, works exactly as before.
    await this.cloud.load();
    useKnownSecrets(this.cloud.secretValues());
    this.cloud.startFlushing();
    // Now and every 15 minutes; never awaited, never fatal (team-skills.ts).
    this.teamSkills.start();
    // Now and every 5 minutes; never awaited, never fatal (room-observer.ts).
    if (process.env['SENKA_ROOM_OBSERVE'] !== '0') this.roomObserver.start();
    // Every 10 minutes: is today's digest due (from 20:00, owner/admin only)? room-digest.ts.
    if (process.env['SENKA_ROOM_DIGEST'] !== '0') this.roomDigest.start();
    // Now and every minute; never awaited, never fatal (job-board.ts).
    this.presence.start();
    this.desktopJobs.start();
    // Now and every 5 minutes; never awaited, never fatal (cloud-usage-import.ts).
    this.cloudUsage.start();
    this.cloudResults.start();
    clock.mark('team cloud loaded');

    // Also fatal on a bad file, for the same reason. A hooks file that exists
    // but cannot be parsed means someone wrote checks that are not running,
    // and starting anyway would be starting with guards the person believes
    // are on. An ABSENT file is not an error -- most machines have none.
    if (this.opts.hooksConfigPath !== undefined) {
      this.hooks = await loadHooks(this.opts.hooksConfigPath);
    }

    // Agents are NOT fatal when one is broken. Unlike a hook, a missing agent
    // cannot let anything through -- it is a job description, and the worst
    // case is a sub-task nobody can hand out. So the bad ones are reported by
    // name and the good ones load, rather than one typo costing all of them.
    if (this.opts.agentsDir !== undefined) {
      const set = await loadAgents(this.opts.agentsDir);
      this.agents = set.agents;
      this.agentsSkipped = set.skipped;
    }
    clock.mark('hooks and agents loaded');

    // THROWS rather than warns. A daemon that binds wide with no token is an
    // open shell, and the failure is silent -- everything works, for everyone.
    // The one safe moment to catch it is before the socket exists.
    const unsafe = refuseUnsafeBind(this.opts.bind ?? '127.0.0.1', this.opts.token, this.people);
    if (unsafe !== null) throw new Error(unsafe);

    // BEFORE the socket opens, so no client can ever observe a turn that the
    // previous process abandoned. A session whose last message has no outcome
    // otherwise renders as permanently working -- a spinner for a turn that
    // died minutes or days ago, which is a system lying about its own state.
    //
    // Failure here is reported, never fatal: a daemon that refuses to start
    // because it could not tidy old logs is worse than one that starts and says
    // the tidying failed.
    try {
      const closed = await closeInterrupted(this.store);
      if (closed.length > 0) {
        this.interrupted = closed;
        for (const id of closed) {
          this.broadcast(id, {
            type: 'outcome',
            provider: '-',
            status: 'interrupted',
            report: 'The daemon stopped while this turn was running. Send the message again to continue.',
            pending: null,
          });
          // Said from the log at this start: the process that died could not say it.
          await this.noteInterruption(id, 'restart');
        }
      }
    } catch (e) {
      this.startupProblems.push(`could not close interrupted turns: ${(e as Error).message}`);
    }
    // child -> parent from the logs, before any route answers: Stop and the
    // 8-slot line must see a tree that existed before the restart (subsessions.ts).
    try {
      for (const r of await this.store.list()) if (r.parent !== undefined) this.parentOf.set(r.id, r.parent);
    } catch (e) {
      this.startupProblems.push(`could not read which sessions are sub-sessions: ${(e as Error).message}`);
    }
    try {
      await this.restoreSplits();
    } catch (e) {
      this.startupProblems.push(`could not rebuild the Subtasks runs in progress: ${(e as Error).message}`);
    }
    clock.mark('sub-session links read');
    clock.mark('interrupted turns closed');

    // queue-guard.ts (2): only where a restart comes back (run-daemon.ps1); elsewhere a held queue would wait forever.
    if (this.opts.restartWhenIdle ?? process.env['SENKA_SUPERVISED'] === 'runner') {
      const file = join(this.opts.stateRoot, 'queue-guard.log');
      const boot = await git(['rev-parse', 'HEAD'], this.ownDir);
      if (boot.code === 0) {
        this.queueGuard = new QueueCodeGuard(this.ownDir, boot.text.trim(), git, { info: guardLog(file), alarm: guardLog(file, true) }, () => void this.planRestart());
        guardLog(file)(`started on ${boot.text.trim().slice(0, 8)}`);
      } else guardLog(file, true)(`the live folder's HEAD could not be read (${boot.text.trim().slice(0, 200)}); the queue runs unguarded`);
    }
    // Merge jobs the previous daemon did not finish run again: whatever they
    // left behind is removed, and each re-reads git before acting, so a job
    // that had in fact landed finds itself merged. Reported, never fatal.
    try {
      const r = await this.merges.recover();
      if (r.unreadable.length > 0) this.startupProblems.push(`unreadable merge jobs: ${r.unreadable.join('; ')}`);
      if (r.leftovers.length > 0) this.startupProblems.push(`merge leftovers not removed: ${r.leftovers.join('; ')}`);
    } catch (e) {
      this.startupProblems.push(`could not resume merge jobs: ${(e as Error).message}`);
    }
    // The restart a merge was waiting for has happened: say so on that merge,
    // so the list ends at "the new code is live", not at "will restart".
    try {
      await this.merges.noteRestarted(new Date());
    } catch (e) {
      this.startupProblems.push(`could not mark merges as restarted: ${(e as Error).message}`);
    }
    // Stopped merges whose work landed while the daemon was down, or by hand:
    // once now (in the background -- git per stopped job must not hold the
    // start), then on a slow clock for landings no job of this queue made.
    if (this.opts.sweepStoppedMerges !== false) {
      this.sweepStoppedMerges();
      this.staleMergeTimer = setInterval(() => {
        this.sweepStoppedMerges();
        void this.track(() => this.shipFuseTick());
      }, 10 * 60_000);
      this.staleMergeTimer.unref();
    }
    clock.mark('merge jobs recovered');

    // Background processes do not survive a restart: records the previous
    // process left running are marked lost, never shown as running.
    try {
      const boot = await this.bg.init();
      if (boot.problem !== undefined) this.startupProblems.push(boot.problem);
      if (boot.lost.length > 0) console.log(`bg: ${boot.lost.length} background process(es) from the previous run marked lost at restart: ${boot.lost.join(', ')}`);
      for (const id of boot.lost) {
        const proc = this.bg.get(id);
        if (proc !== undefined) await this.recordInterruption(proc.sessionId, `Senka restarted while background job “${proc.name}” ran. Its final state could not be confirmed.`);
      }
    } catch (e) {
      this.startupProblems.push(`could not load background processes: ${(e as Error).message}`);
    }
    clock.mark('background processes loaded');

    // Fan-out worktrees a dead run left behind. Reported, never removed: that
    // folder is the only copy of that worker's answer, and deciding to discard
    // it is the human's. The defect this closes is silence, not cleanup --
    // five of them had accumulated unmentioned before this existed.
    //
    // AFTER the socket opens, in the background (started below, past listen).
    // It loads every session's whole log and runs git in each repository, and
    // nothing before `listen` reads its answer -- only /api/status does.
    // Measured 2026-10-03 on a copy of the live state (33 sessions) on a busy
    // machine: 6.3 s of an 8.5 s start, the single largest phase (TODO -194).
    // Until it answers, status lists none; a failure is still a startup problem.

    // Desktop switches left ON by the previous process, brought into memory
    // NOW rather than at each session's next turn. Otherwise, until that turn,
    // the status and the red bar would say off and the brake would find
    // nothing to stop -- while the log, which the next turn reads, says on.
    try {
      const sessions = await this.store.list();
      for (const { id } of sessions) await this.hydrateDesktop(id);
      clock.mark(`desktop switches restored (${sessions.length} sessions)`);
    } catch (e) {
      this.startupProblems.push(`could not restore desktop switches: ${(e as Error).message}`);
    }

    // Unhandled rejections that ended an earlier process (unhandled.ts). The
    // restart wiped the memory of them, so the record on disk is the only way
    // a repeating one shows up anywhere but the log: in status, and once a
    // day as a push. Reported, never fatal.
    let unhandled: Awaited<ReturnType<typeof recentUnhandled>> | undefined;
    try {
      unhandled = await recentUnhandled(join(this.opts.stateRoot, UNHANDLED_FILE), Date.now());
      const problem = unhandledProblem(unhandled);
      if (problem !== null) this.startupProblems.push(problem);
    } catch (e) {
      this.startupProblems.push(`could not read unhandled rejections: ${(e as Error).message}`);
    }
    if (unhandled !== undefined && unhandled.entries.length > 0) {
      const marker = join(this.opts.stateRoot, 'unhandled-pushed.txt');
      const body = unhandledProblem(unhandled) ?? '';
      // The day is marked only after a send that reached a device (or found
      // none subscribed): a failed one is tried again on the next start, and
      // said in status meanwhile.
      void this.track(async () => {
        try {
          if (!(await dailyPushDue(marker, Date.now()))) return;
          if (await this.sendMergePush('unhandled', 'Senka restarted after an error', body.length > 200 ? `${body.slice(0, 200)}...` : body)) {
            await markDailyPush(marker, Date.now());
          } else {
            this.startupProblems.push('the push about unhandled rejections was not delivered; tried again at the next start');
          }
        } catch (e) {
          this.startupProblems.push(`the push about unhandled rejections was not sent: ${(e as Error).message}`);
        }
      });
    }

    // Whether the process itself stalls (stall-probe.ts): logs only when it
    // does, and its worst figures go on each turn's prep line.
    this.stallProbe = new StallProbe({ file: join(HERE, 'daemon.ts'), log: (line) => console.log(line) });
    this.stallProbe.start();

    // The scheduler's own tick (schedule.ts): every ~30s, so a schedule due
    // during the gap between ticks fires within half a minute of its time,
    // never at the top of a slower cadence. Unref'd -- see close() for why.
    // Includes the BOOT catch-up sweep: a schedule due while the daemon was
    // down is due right now, on this very first tick, and fires exactly once
    // -- see schedule.ts `due()`/`claim()`.
    if (process.env['SENKA_SCHEDULER'] !== '0') {
      this.scheduleTimer = setInterval(() => this.scheduleTick(), 30_000);
      this.scheduleTimer.unref();
      this.scheduleTick();
    }

    // Praćenje grana aktivnih sesija: spoljne promene (terminal, VS Code,
    // druga sesija) treba da osveže stanje u listi sesija i razgovoru.
    // Svakih 30 s jedan rev-parse po ref-u po repou — jeftinije nego
    // meriti svaku sesiju posebno.
    this.branchWatchTimer = setInterval(() => void this.branchWatchTick(), 30_000);
    this.branchWatchTimer.unref();
    this.stopLoginWatch = loginWatch.onChange((e) => this.onLoginEvent(e));
    void this.branchWatchTick();
    void this.track(() => this.rearmShipWatches());

    // The owner's ticked MCP servers, offered to the team through its hub (hub-mcp.ts).
    const teamMcpProblem = await this.teamMcp.load();
    if (teamMcpProblem !== null) this.startupProblems.push(teamMcpProblem);
    this.teamMcpOffer = new TeamMcpOffer({ target: () => currentHubTarget(lookupKey), registry: () => this.mcpOwn(), shared: () => this.teamMcp.shared() });
    void this.teamMcpOffer.start();

    // The Stvorio Copilot bridge: polls outbound, one turn at a time.
    if (this.opts.copilotBridgeProblem !== undefined) this.startupProblems.push(this.opts.copilotBridgeProblem);
    if (this.opts.previewsProblem !== undefined) this.startupProblems.push(this.opts.previewsProblem);
    if (this.opts.copilotBridge !== undefined) {
      const cfg = this.opts.copilotBridge;
      // The bridge url and ITS Authorization header, for the queue and for reports alike.
      const post = this.opts.copilotPost ?? bridgePoster(cfg);
      this.reportPost = post;
      this.copilotList = new CopilotSessionList(async () => {
        const r = await post({ action: 'sessions' });
        // Linked to existing sessions in the status route, which knows which ones exist.
        return appCopilotSessions(r['sessions'], await this.readCopilotMap(), () => true);
      });
      this.copilot = new CopilotBridge(
        {
          post,
          runTurn: (turn, message, opts) => this.copilotTurn(turn, message, opts),
          abortTurn: (turn) => this.stopCopilotTurn(turn.id),
          track: (work) => this.track(work),
          // The Stvorio room learns from these (room-observer.ts). Tracked, so a
          // restart waits for the record to reach the disk; never awaited by the turn.
          observe: (turn, end) => {
            void this.track(() => this.roomObserver.observe(turn, end));
            // The folder's prompt page, when it has one, takes the prompts this turn saw and set (prompt-page.ts).
            if (end.ok) void this.track(() => this.recordPromptPage(turn, end.actions, end.reply));
          },
          remember: (turn, item) => { void this.track(() => this.roomObserver.remember(turn, item)); },
          // The strict model gate reads the same skills the turn does: kit, then the team hub over it.
          modelCards: async () => roomModelCards(await this.roomSkillDocs(true)),
          sessionsChanged: () => { void this.copilotList?.refresh(); },
          inflight: {
            load: async () => {
              let v: Record<string, unknown>;
              try {
                v = JSON.parse(await readFile(this.copilotInflightFile(), 'utf8')) as Record<string, unknown>;
              } catch (e) {
                // No file is the ordinary state; anything else is said by the caller.
                if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
                throw e;
              }
              return readInflight(v, { now: Date.now(), selfPid: process.pid, alive: pidAlive });
            },
            save: async (turnId) => {
              const file = this.copilotInflightFile();
              const tmp = `${file}.${process.pid}.tmp`;
              await writeFile(tmp, JSON.stringify({ turnId, pid: process.pid, at: Date.now() }), 'utf8');
              await rename(tmp, file);
            },
          },
          log: (line) => console.log(line),
          now: () => Date.now(),
          setTimeout: (fn, ms) => setTimeout(fn, ms),
          clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
        },
        cfg.label,
        cfg.names,
      );
      this.copilot.start();
      console.log(`copilot-bridge: answering the ${cfg.names.product} Copilot via ${new URL(cfg.url).host}`);
    }

    /**
     * HTTPS when a certificate exists, HTTP otherwise.
     *
     * The microphone is the whole reason. A browser grants a page the
     * microphone only in a SECURE CONTEXT -- https, or localhost -- so on a
     * phone reaching this daemon over Tailscale, getUserMedia is refused
     * before any permission prompt appears. The button does nothing, with no
     * error anyone can act on.
     *
     * Falling back to HTTP rather than refusing to start: a daemon that will
     * not run because it has no certificate is worse than one that runs and
     * says the microphone will not work. The reason is reported at startup
     * and on /api/status, so it is visible rather than merely true.
     */
    clock.mark('scheduler and copilot bridge started');
    this.tls = await loadTls(this.opts.stateRoot, this.opts.tlsDomain ?? null);
    clock.mark('tls loaded');
    const handler = (req: IncomingMessage, res: ServerResponse): void => {
      // The pathname only: a query can carry the event stream's token.
      this.openRequests.track(req.method ?? 'GET', (req.url ?? '/').split('?')[0] ?? '/', res);
      void this.handle(req, res).catch((e: unknown) => {
        // A body the sender malformed is THEIR error, and answering 400 keeps
        // its text out of the reply -- the parser's message quotes the input,
        // and one of these routes carries an API key.
        if (e instanceof BadRequestBody) {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'the request body is not valid JSON' }));
          return;
        }
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: String(e) }));
      });
    };

    // With a certificate: HTTP/2, so the app's requests share one connection
    // instead of queueing behind the browser's six (http2-compat.ts), and
    // HTTP/1.1 on the same port for scripts, tests and node clients.
    const server =
      this.tls.kind === 'ready'
        ? (() => {
            const h2 = createHttp2SecureServer(
              // maxSessionMemory (MB): every request of the app now shares ONE
              // session, and node's default of 10 resets every other stream on
              // it while one larger body is sent -- a 25 MB pasted video
              // (images.ts MAX_VIDEO_BYTES) froze the panel's polls and clicks
              // with ENHANCE_YOUR_CALM, measured 2026-10-15.
              { cert: this.tls.material.cert, key: this.tls.material.key, allowHTTP1: true, maxSessionMemory: 128 },
              (req, res) => handler(asHttp1Request(req), res as unknown as ServerResponse),
            );
            logSessionTrouble(h2);
            return h2;
          })()
        : createServer(handler);
    // Idle connections kept for a minute instead of node's 5 s. The panel
    // polls every 15 s, so at 5 s nearly every poll opened a new connection --
    // and on Windows each new loopback connection costs a netstat and a
    // tasklist to learn who is calling (peer-process.ts), measured 1-3 s under
    // load, against 20-90 ms for the same request on a kept connection.
    // headersTimeout above keepAliveTimeout, or node may cut a reused
    // connection while the next request's headers are arriving.
    // On the HTTP/2 server these govern its HTTP/1.1 connections (allowHTTP1).
    Object.assign(server, { keepAliveTimeout: 65_000, headersTimeout: 66_000 });

    const bind = this.opts.bind ?? '127.0.0.1';
    await new Promise<void>((resolve) => server.listen(this.opts.port, bind, resolve));
    clock.mark('listening');
    const bound = server.address();
    this.boundPort = typeof bound === 'object' && bound !== null ? bound.port : this.opts.port;
    void this.resumeAfterRestart();
    void this.runHeldAfterRestart();
    this.startUpdateChecks();
    void this.runtimeReady;
    // NOT through track(): the scan only reads, so an exit loses nothing, and a
    // tracked task is a restart blocker -- a hung scan would hold merged code
    // back with nothing saying why. Bounded instead, and aborted by close().
    // Its lines are not clock marks: the start's total ends at listen.
    void (async () => {
      const t = Date.now();
      const abort = new AbortController();
      this.abandonedAbort = abort;
      const limit = setTimeout(() => abort.abort(new Error(`timed out after ${ABANDONED_SCAN_LIMIT_MS} ms`)), ABANDONED_SCAN_LIMIT_MS);
      limit.unref();
      console.log(`startup ${new Date().toISOString()}: abandoned worktree scan started (after listen)`);
      try {
        const scan = await this.scanAbandoned(abort.signal);
        this.abandoned = scan.found;
        this.abandonedScan = { state: 'done', ms: Date.now() - t, ...(scan.unreadable.length > 0 ? { unreadable: scan.unreadable } : {}) };
        if (scan.unreadable.length > 0) {
          this.startupProblems.push(`abandoned worktrees: ${scan.unreadable.length} repositor${scan.unreadable.length === 1 ? 'y' : 'ies'} could not be checked: ${scan.unreadable.map((u) => u.repo).join(', ')}`);
        }
        console.log(`startup ${new Date().toISOString()}: abandoned worktrees scanned in ${Date.now() - t}ms (${this.abandoned.length} found${scan.unreadable.length > 0 ? `, ${scan.unreadable.length} repositories unreadable: ${scan.unreadable.map((u) => `${u.repo} (${u.error})`).join('; ')}` : ''})`);
      } catch (e) {
        const why = e instanceof Error ? e.message : String(e);
        this.abandonedScan = { state: 'failed', ms: Date.now() - t, error: why };
        this.startupProblems.push(`could not scan for abandoned worktrees: ${why}`);
        console.error(`startup ${new Date().toISOString()}: abandoned worktree scan FAILED after ${Date.now() - t}ms: ${why}`);
      } finally {
        clearTimeout(limit);
        if (this.abandonedAbort === abort) this.abandonedAbort = undefined;
      }
    })();
    const addr = server.address();
    const port = typeof addr === 'object' && addr !== null ? addr.port : this.opts.port;
    this.pagesBase = this.tls.kind === 'ready'
      ? `https://${this.tls.material.domain}:${port}`
      // Through the cached list (reachable()): os.networkInterfaces() is
      // synchronous and took seconds on this machine -- status-reach.test.ts.
      : `http://${this.reachable(bind)[0]?.host ?? '127.0.0.1'}:${port}`;
    this.listenPort = port;

    /**
     * Tell the editor where we are, and hand it the token we are running with.
     *
     * Without this the panel cannot reach a single credential route on a daemon
     * that has a token: measured 2026-09-21, `/api/keys` and `/api/accounts`
     * both 401 on the owner's machine while `/api/status` answered, because the
     * extension reads `senka.token` from workspace configuration and it had
     * never been set. The key field and the account list both rendered and
     * neither could load.
     *
     * Reported, never fatal. A daemon that refuses to start because it could
     * not write a convenience file is worse than one that starts and says the
     * editor will need the token entered by hand.
     */
    // `this.tls` is a status object and never null, so the old `=== null` test
    // wrote https + the cert name even for a daemon serving plain http.
    const tlsReady = this.tls.kind === 'ready' ? this.tls.material.domain : null;
    const discovery = {
      port,
      scheme: tlsReady === null ? ('http' as const) : ('https' as const),
      // The certificate name, not loopback. A cert issued for a Tailscale
      // host has no IP among its names, so https://127.0.0.1 is refused
      // outright while the same request to this name answers.
      host: tlsReady ?? '127.0.0.1',
      token: this.opts.token ?? '',
      pid: process.pid,
      startedUtc: new Date().toISOString(),
    };
    const discoveryProblem = await writeDiscovery(discovery);
    if (discoveryProblem !== null) this.startupProblems.push(discoveryProblem);

    return {
      port,
      tls: tlsMessage(this.tls),
      close: async () => {
        // The background scan's git children must not outlive the daemon.
        this.abandonedAbort?.abort(new Error('daemon closing'));
        for (const t of this.autoMergeTimers.keys()) clearTimeout(t);
        this.autoMergeTimers.clear();
        for (const c of this.turnCompletions.values()) if (c.timer !== undefined) clearTimeout(c.timer);
        this.turnCompletions.clear();
        // Removed BEFORE the socket closes, so nothing can read a token for a
        // port that is about to stop answering.
        // Only THIS instance's file: test and probe daemons closing on other
        // ports used to delete the live daemon's (2026-10-01).
        const clearProblem = await clearDiscovery(discovery);
        if (clearProblem !== null) console.error(`discovery: ${clearProblem}`);
        // Never allowed to skip the process-tree shutdown below.
        await this.contextService.close().catch((e: unknown) => console.error(`context worker: shutdown failed: ${String(e)}`));
        // The sign-in checks' worker is shared by the whole process, and a check
        // this daemon's /api/status started may still be running: ended and
        // waited for, never left to the process exit (TODO -289 -- it held test
        // processes open, and once released it aborted them on Windows).
        await cliAvailability.shutdownWorker().catch((e: unknown) => console.error(`availability worker: shutdown failed: ${String(e)}`));
        // Background processes are this daemon's children: killed as trees, not leaked.
        const killed = await this.bg.shutdown().catch((e: unknown) => [`bg shutdown failed: ${String(e)}`]);
        if (killed.length > 0) console.log(`bg: at shutdown: ${killed.join('; ')}`);
        return await new Promise<void>((resolve) => {
          for (const l of this.listeners) l.res.end();
          this.listeners.clear();
          // Spawned MCP servers are this process's children; leaving them running
          // would leak a process on every daemon restart.
          this.mcp?.close();
          this.mcp = null;
          // Headless browsers are children too (killed at process exit if this is not awaited).
          void this.browsers.closeAll();
          void this.opts.mcpRoster?.close();
          // The Copilot bridge's poll timer must not outlive the daemon either.
          this.copilot?.stop();
          this.copilot = null;
          this.reportPost = null;
          this.stallProbe?.stop();
          this.stallProbe = null;
          this.cloud.stop();
          this.teamSkills.stop();
          this.roomObserver.stop();
          this.roomDigest.stop();
          this.desktopJobs.stop();
          this.presence.stop();
          this.cloudUsage.stop();
          this.cloudResults.stop();
          // A restart still waiting must not outlive the daemon that planned it.
          clearInterval(this.restartTimer);
          this.restartTimer = undefined;
          clearInterval(this.updateTimer);
          this.updateTimer = undefined;
          clearTimeout(this.updatingTimer);
          this.updatingTimer = undefined;
          clearInterval(this.scheduleTimer);
          this.scheduleTimer = undefined;
          clearInterval(this.staleMergeTimer);
          this.staleMergeTimer = undefined;
          clearInterval(this.branchWatchTimer);
          this.branchWatchTimer = undefined;
          clearInterval(this.loginProbeTimer);
          this.loginProbeTimer = undefined;
          this.stopLoginWatch?.();
          this.stopLoginWatch = undefined;
          this.teamMcpOffer?.stop();
          this.teamMcpOffer = null;
          server.close(() => resolve());
        });
      },
    };
  }

  /**
   * The merge queue of the repository THIS session works in, or null.
   *
   * No repository is named anywhere: the folder the owner picked is the
   * repository, and its queue is `scripts/jobq.ps1` inside it. Until
   * 2026-09-25 this was one fixed path into Stvorio, so a merge pressed in any
   * other repository was handed to Stvorio's queue.
   *
   * `opts.jobq` (tests) pins one queue; it then serves only its own folder.
   */
  private async queueFor(snap: { workDir: string; movedTo?: { dir: string } }): Promise<JobqConfig | null> {
    if (this.opts.jobq !== undefined) {
      const q = this.opts.jobq;
      if (sameRepo(q.repoDir, snap.workDir)) return q;
      // A worktree of the same repository is the same queue.
      const [a, b] = await Promise.all([this.rootOf(q.repoDir).catch(() => null), this.rootOf(repoFolder(snap)).catch(() => null)]);
      return a !== null && b !== null && sameRepo(a, b) ? q : null;
    }
    // The repository, not the branch: any folder of it answers, so a deleted
    // worktree falls back to the session's own folder (session-folder.ts).
    const root = await this.rootOf(repoFolder(snap));
    return root === null ? null : queueIn(root);
  }

  /**
   * How a session merges in a repository with no queue of its own: mq.ps1,
   * told the integration branch, run where that branch is checked out (or in
   * the session's folder, where mq.ps1 makes a folder for the one merge). Built
   * the way the merge button builds it, so the button and a session's
   * submit_merge cannot go to two different places.
   */
  /** The folder this daemon runs its code from. */
  private get ownDir(): string {
    return this.opts.ownDir ?? resolve(HERE, '..');
  }

  /**
   * The refusal when a merge would land in this daemon's own folder, else null.
   * See live-follow.ts: that folder is detached on purpose, and one that holds
   * the branch again (someone checked it out) is refused rather than merged into.
   */
  private liveGuard(into: string | null, target: string): string | null {
    if (into === null || !sameDir(into, this.ownDir)) return null;
    return `the live daemon runs from ${into}, which holds ${target}: a conflicting merge there leaves the running system mid-merge. Detach it first: git -C "${into}" checkout --detach ${target}`;
  }

  /**
   * After a green merge: move the live folder onto the new tip, when it belongs
   * to the repository that was merged. Null for another repository -- nothing of
   * this daemon's to move. The line says what happened, including a refusal.
   */
  private async followLive(where: string, target: string): Promise<string | null> {
    const [a, b] = await Promise.all([repoIdentity(where), repoIdentity(this.ownDir)]);
    // git failing is not "another repository": say so, or every later merge
    // succeeds while the live folder silently stops following.
    if ('error' in a || 'error' in b) {
      return `live folder NOT checked: git did not answer (${'error' in a ? a.error : ''}${'error' in b ? b.error : ''})`;
    }
    if (!('repo' in a) || !('repo' in b) || a.repo !== b.repo) return null;
    const f = await followInOrder(this.ownDir, target);
    const line = describeFollow(f);
    if (!f.moved) return line;
    if (f.reinstall) {
      // The dependency list changed: restarting onto code whose modules are
      // not installed would bring back a daemon that cannot load (exit 1,
      // which run-daemon.ps1 does not restart). Install first; no restart
      // onto a failed install.
      const i = await this.npmCi(this.ownDir);
      if (!i.ok) {
        return `${line}; npm ci in the live folder FAILED, so Senka is NOT restarting onto code it may not load: ${i.output.split('\n').slice(-2).join(' ')} ${RESTART_PENDING}`;
      }
      return `${line}; dependencies installed; ${this.planRestart()}`;
    }
    return `${line}; ${this.planRestart()}`;
  }

  /** The Stvorio Copilot bridge, when configured. Stopped in close(). */
  private copilot: CopilotBridge | null = null;
  /** The app's Copilot session list for the rail (copilot-sessions.ts); null without a bridge. */
  private copilotList: CopilotSessionList | null = null;
  private copilotMapWrite: Promise<unknown> = Promise.resolve();

  /** A Copilot session's new name to the site (a failure is said, the local name stands), then the list read again. */
  private pushCopilotRename(sessionId: string, title: string): void {
    const post = this.reportPost;
    if (post === null) return;
    void this.track(async () => {
      const threadId = await this.copilotThreadOf(sessionId);
      if (threadId === undefined) return;
      await post({ action: 'rename', threadId, title }).catch((e: unknown) => console.error(`copilot rename ${sessionId}: the site was not told -- ${String(e)}`));
      await this.copilotList?.refresh();
    });
  }

  /** copilot-bridge-sessions.json; a missing file is empty, an unreadable one throws (never written over). */
  private async readCopilotMap(): Promise<Record<string, string>> {
    try {
      return JSON.parse(await readFile(this.copilotSessionsFile(), 'utf8')) as Record<string, string>;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return {};
      throw new Error(`${this.copilotSessionsFile()} is unreadable (${(e as Error).message}) -- fix or remove it; not overwriting`);
    }
  }

  /**
   * A Senka session for an app session made or picked from the rail: in the folder's
   * copilot-work place, recorded in the map and with its place, like a Copilot turn's.
   * shortcut: serialised only against itself, not against copilotTurn's own map write --
   * the two would race only when the person creates from the rail while a turn starts.
   */
  private bindCopilotSession(s: AppCopilotSession): Promise<string> {
    const next = this.copilotMapWrite.then(async () => {
      const map = await this.readCopilotMap();
      const had = map[s.threadId];
      if (had !== undefined && (await this.store.load(had)) !== null) return had;
      const turn = { threadId: s.threadId, generator: s.generator, place: s.folder === null ? undefined : { folderId: s.folder.id, folderTitle: s.folder.title, eventId: s.event?.id, eventTitle: s.event?.title } } as unknown as CopilotTurn;
      const workDir = join(this.opts.stateRoot, ...copilotWorkDirParts(turn));
      await mkdir(workDir, { recursive: true });
      const title = s.title ?? `${COPILOT_GENERATOR_NAMES[s.generator] ?? s.generator} · ${s.folder?.title ?? 'Copilot'}`;
      const sid = await this.store.create(title, workDir, [], false, false, false);
      map[s.threadId] = sid;
      const file = this.copilotSessionsFile();
      const tmp = `${file}.${process.pid}.tmp`;
      await writeFile(tmp, JSON.stringify(map, null, 2), 'utf8');
      await rename(tmp, file);
      if (s.folder !== null) await this.recordCopilotPlace(sid, { event: s.event?.title ?? null, folder: s.folder.title, generator: s.generator, threadId: s.threadId, folderId: s.folder.id });
      return sid;
    });
    this.copilotMapWrite = next.catch(() => undefined);
    return next;
  }
  /** The bridge's poster for `report` (copilot-report.ts); set with the bridge, null without one. */
  private reportPost: ReportPost | null = null;
  private stallProbe: StallProbe | null = null;
  /** Stvorio turn id -> the Senka session running it, so a cancelled turn can be stopped. */
  private readonly copilotRunning = new Map<string, string>();
  /** Turns cancelled while their images were still being collected. */
  private readonly copilotAborted = new Set<string>();

  private stopCopilotTurn(turnId: string): void {
    const sessionId = this.copilotRunning.get(turnId);
    if (sessionId === undefined) return;
    // While references load, the Stop is applied before the room starts.
    if (!this.stop(sessionId).wasRunning) this.copilotAborted.add(turnId);
  }
  /**
   * The session the last Copilot turn ran in. Its corrective retry (plan item
   * 0.3, CopilotBridge.answer) continues THERE: planned afresh, a retry of a
   * chat's first message (history still empty, the session now with a user
   * turn) reads as "clear chat" -- a new session per thread, or the
   * "discarded" prefix in a folder session -- and the retry would answer
   * without the attempt it is meant to mend. One slot: the bridge answers one
   * turn at a time.
   */
  private copilotLastSession: { readonly turnId: string; readonly sessionId: string } | null = null;

  /** reachableAddresses, read at most once a minute (see `reachable`). */
  private reachCache: { at: number; bind: string; list: readonly { kind: string; host: string }[] } | null = null;

  /**
   * The addresses for /api/status, cached for a minute.
   *
   * `os.networkInterfaces()` is SYNCHRONOUS, and on this machine (Tailscale,
   * Hyper-V, WSL adapters) one call took seconds. Measured 2026-09-29 with a
   * CPU profile of the live daemon: 44.5 s of a 60 s window inside it, called
   * on every /api/status the panel polls -- the event loop sat 4-24 s late at
   * a time, and a Copilot turn that the model answers in 15 s took minutes.
   * Interfaces change rarely; a minute-old list is only a displayed hint.
   */
  private reachable(bind: string): readonly { kind: string; host: string }[] {
    const now = Date.now();
    const c = this.reachCache;
    if (c !== null && c.bind === bind && now - c.at < REACH_CACHE_MS) return c.list;
    const list = reachableAddresses(bind);
    this.reachCache = { at: now, bind, list };
    return list;
  }

  private async statusReachable(): Promise<readonly { kind: string; host: string }[]> {
    const bind = this.opts.bind ?? '127.0.0.1';
    const cached = this.reachCache;
    if (cached !== null && cached.bind === bind && Date.now() - cached.at < REACH_CACHE_MS) return cached.list;
    const list = await statusAddresses(bind);
    this.reachCache = { at: Date.now(), bind, list };
    return list;
  }

  /**
   * Where a room turn reads its room skills: the kit shipped with this Senka,
   * then the team hub's mirror for the team picked in Settings -> Team
   * (copilot-room.ts). `roomKitDir` is for tests.
   */
  private roomSkillDirs(): string[] {
    const st = this.cloud.status();
    const teamId = st['signedIn'] === true && typeof st['teamId'] === 'string' ? st['teamId'] : null;
    return roomSkillDirs(this.opts.stateRoot, teamId, this.opts.roomKitDir);
  }

  /**
   * The room's skills as a Copilot turn reads them: kit, then the team hub over it.
   * `strict` (the model gate): a room skill or folder that could not be read
   * throws -- the gate would take "not there" for "this generator has no
   * profiles, so nothing is gated" and open quietly.
   */
  private async roomSkillDocs(strict = false): Promise<KnowledgeDoc[]> {
    const byName = new Map<string, KnowledgeDoc>();
    const skipped: { path: string; why: string }[] = [];
    const dirs = this.roomSkillDirs();
    for (const dir of dirs) {
      for (const d of await loadSkillDocs(dir, skipped)) if (isRoomSkillName(this.room, d.name)) byName.set(d.name, d);
    }
    for (const s of skipped) console.error(`room skills: ${s.path}: ${s.why}`);
    const lost = skipped.find((s) => dirs.includes(s.path) || s.path.split(/[\\/]/).some((part) => isRoomSkillName(this.room, part)));
    if (strict && lost !== undefined) throw new Error(`room skill unreadable: ${lost.path}: ${lost.why}`);
    return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * Open this week's digest session in the room (room-digest.ts) and tell the
   * owner. The turn runs in the background; the owner decides in the session.
   */
  private async openRoomDigest(week: string, brief: string): Promise<string> {
    const lang = await this.replyLangOf('owner');
    const title = weeklyReportTitle(week, lang);
    const workDir = roomDigestDir(this.opts.stateRoot, week);
    await mkdir(workDir, { recursive: true });
    const sessionId = await this.store.create(`${this.room.product} — ${title}`, workDir, [], false, false, false);
    void this.track(() =>
      this.send(sessionId, `${brief}\n\n${replyLanguageInstruction(lang)} Use this language in the room_review summary too.`, undefined, 'owner').catch((e: unknown) => {
        console.error(`room digest: the digest turn of ${sessionId} failed to start: ${String(e)} -- open the session and send it again, or POST /api/room/digest`);
      }),
    );
    void this.track(async () => {
      try {
        await this.push.send({
          title,
          body: this.room.product,
          url: `/?session=${encodeURIComponent(sessionId)}`,
          tag: `room-digest-${week}`,
        });
      } catch (e) {
        console.error(`room digest: the push about ${sessionId} was not sent: ${String(e)}`);
      }
    });
    return sessionId;
  }

  /**
   * `room_review` (owner-tools.ts ROOM_REVIEW_TOOL), in the digest session only.
   * Every write is the team cloud's own RPC, which re-checks the role; this
   * only shapes the input and says what happened -- ids, versions, and on a
   * failure halfway, exactly which steps already took effect.
   */
  private async roomReviewTool(input: Readonly<Record<string, unknown>>): Promise<{ ok: true; text: string } | { ok: false; error: string }> {
    const str = (k: string): string => (typeof input[k] === 'string' ? (input[k] as string).trim() : '');
    const ids = Array.isArray(input['proposals']) ? (input['proposals'] as unknown[]).filter((x): x is string => typeof x === 'string') : [];
    const roomSkill = (name: string): string | null => (isRoomSkillName(this.room, name) ? name : null);
    const notRoom = `only a room skill (${this.room.prefix}*) can be named here`;
    const mirror = (): Promise<string> =>
      this.teamSkills.syncFresh().then(() => 'mirrored to this Senka', (e: unknown) => `NOT mirrored to this Senka yet (${String(e)}): its Copilot turns use the earlier version until the next sync (15 min)`);
    switch (input['action']) {
      case 'digest': {
        const day = str('day');
        if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return { ok: false, error: 'day must be YYYY-MM-DD' };
        const summary = str('summary');
        if (summary === '') return { ok: false, error: 'a summary is needed' };
        const items = Array.isArray(input['proposals']) ? (input['proposals'] as unknown[]).filter((x): x is Record<string, unknown> => typeof x === 'object' && x !== null) : [];
        const reportItems = summary.match(/^\s*\d+\.\s+\S/gm)?.length ?? 0;
        if (Math.max(items.length, reportItems) > MAX_WEEKLY_PROPOSALS) return { ok: false, error: `choose at most ${MAX_WEEKLY_PROPOSALS} proposals for the weekly report` };
        if (summary.length > 8000) return { ok: false, error: 'shorten the weekly report to 8000 characters or less without cutting off a proposal' };
        const lang = await this.replyLangOf('owner');
        let digest: string;
        try {
          digest = await this.cloud.saveDigest(day, summary, Math.max(0, Math.floor(Number(input['observations'] ?? 0)) || 0));
        } catch (e) {
          return { ok: false, error: `the digest was not saved (nothing was recorded): ${(e as Error).message}` };
        }
        // Two-way talk: the week's summary, once the team cloud has ACCEPTED
        // it, goes to the app through its backward-compatible "daily" wire kind.
        this.reportWeeklyToApp(day, summary, lang);
        const made: string[] = [];
        const notes: string[] = [];
        for (const [i, p] of items.entries()) {
          const s = (k: string): string => (typeof p[k] === 'string' ? (p[k] as string).trim() : '');
          if (s('change') === '') {
            notes.push(`#${i + 1} skipped: no change text`);
            continue;
          }
          const skill = roomSkill(s('skill'));
          if (skill === null) notes.push(`#${i + 1}: "${s('skill')}" is not a room skill, proposed to ${this.room.prefix}core`);
          try {
            made.push(await this.cloud.propose({
              skill: skill ?? `${this.room.prefix}core`, title: (s('title') || s('change').slice(0, 120)).slice(0, 200),
              change: s('change').slice(0, 8000), why: s('why').slice(0, 2000), source: 'senka', digest,
            }));
          } catch (e) {
            notes.push(`#${i + 1} NOT recorded: ${(e as Error).message}`);
          }
        }
        return { ok: true, text: `digest ${day} saved (${digest}); ${made.length} of ${items.length} proposal(s) recorded: ${made.join(', ') || 'none'}${notes.length > 0 ? `; ${notes.join('; ')}` : ''}` };
      }
      case 'list': {
        try {
          const rows = await this.cloud.proposals('open');
          return { ok: true, text: rows.length === 0 ? 'no open proposals' : rows.map((p) => `- ${p.id} · ${p.source} · ${p.skill} · ${p.title}\n  change: ${p.change}\n  why: ${p.why}`).join('\n') };
        } catch (e) {
          return { ok: false, error: (e as Error).message };
        }
      }
      case 'history': {
        try {
          const [digests, proposals] = await Promise.all([this.cloud.digests(HISTORY_LIMIT), this.cloud.proposals('all', HISTORY_LIMIT)]);
          return { ok: true, text: historyText(digests, proposals) };
        } catch (e) {
          return { ok: false, error: (e as Error).message };
        }
      }
      case 'publish': {
        const skill = roomSkill(str('skill'));
        if (skill === null) return { ok: false, error: notRoom };
        const body = typeof input['body'] === 'string' ? input['body'] : '';
        // The folder is named by the row and the context reads the frontmatter's
        // name: they must agree, or the hub copy would sit beside the kit's.
        const named = /^---\r?\n[\s\S]*?^name:\s*(\S+)\s*$/m.exec(body)?.[1];
        if (named !== skill) return { ok: false, error: `the body must start with frontmatter whose name is ${skill} (found ${named ?? 'none'})` };
        if (Buffer.byteLength(body, 'utf8') > 65_536) return { ok: false, error: 'a skill body is capped at 64 KB' };
        const base = Number(input['base_version']);
        if (!Number.isInteger(base) || base < 0) return { ok: false, error: 'base_version is needed: the version of the skill the new body was written from, as the brief lists it (0 = the kit\'s)' };
        let version: number;
        try {
          // One transaction with the approvals: either the new version AND the
          // approvals, or neither (copilot_room.sql publish_room_skill).
          version = await this.cloud.publishRoomSkill(skill, body, base, this.room.prefix, ids);
        } catch (e) {
          const msg = (e as Error).message;
          const which = /not open proposals/.test(msg) ? await this.cloud.proposals('open', HISTORY_LIMIT).then((open) => notOpenIds(ids, open, skill), (e2: unknown) => `(could not read the open list: ${String(e2)})`) : '';
          return { ok: false, error: `nothing was published and nothing approved: ${msg}${which !== '' ? ` -- ${which}` : ''}` };
        }
        return { ok: true, text: `${skill} published as version ${version}; approved: ${ids.join(', ') || 'none'}; ${await mirror()}. Every other Senka on the team picks it up on its next sync (15 min).` };
      }
      case 'reject': {
        if (ids.length === 0) return { ok: false, error: 'name the proposal ids to reject' };
        const done: string[] = [];
        for (const id of ids) {
          try {
            await this.cloud.decideProposal(id, 'rejected', null);
            done.push(id);
          } catch (e) {
            return { ok: false, error: `rejected so far: ${done.join(', ') || 'none'}; ${id} was NOT: ${(e as Error).message}` };
          }
        }
        return { ok: true, text: `rejected: ${done.join(', ')}` };
      }
      case 'versions': {
        const skill = roomSkill(str('skill'));
        if (skill === null) return { ok: false, error: notRoom };
        try {
          const rows = await this.cloud.skillVersions(skill);
          return { ok: true, text: rows.length === 0 ? `${skill} has no published version (the kit's base applies: base_version 0)` : rows.map((v) => `- v${v.n} · ${v.at} · ${Buffer.byteLength(v.body, 'utf8')} bytes`).join('\n') + `\nThe newest is v${rows[0]?.n}; its body:\n${rows[0]?.body ?? ''}` };
        } catch (e) {
          return { ok: false, error: (e as Error).message };
        }
      }
      case 'restore': {
        const skill = roomSkill(str('skill'));
        const n = Number(input['version']);
        if (skill === null || !Number.isInteger(n) || n < 1) return { ok: false, error: `${notRoom}, with a version number` };
        let now: number;
        try {
          now = await this.cloud.restoreSkill(skill, n);
        } catch (e) {
          return { ok: false, error: `nothing was restored: ${(e as Error).message}` };
        }
        return { ok: true, text: `${skill} v${n} put back, now version ${now}; ${await mirror()}` };
      }
      default:
        return { ok: false, error: 'action is digest, list, publish, reject, versions or restore' };
    }
  }

  /**
   * Two-way talk, part 4: the newest done report of a session, to the app
   * (copilot-report.ts). Only while the Copilot bridge is configured and
   * running. `actor` is the Copilot turn's claim (member id, chat thread),
   * absent for every other turn. The completion notice waits for this handoff.
   */
  private async reportToApp(sessionId: string, report: string, actor?: { readonly actorUserId?: string; readonly threadId?: string }): Promise<void> {
    const post = this.reportPost;
    if (post === null || this.copilot === null) return;
    await this.track(async () => {
      try {
        const snap = await this.store.load(sessionId).catch(() => null);
        const inCopilot = snap !== null && isCopilotWorkDir(this.opts.stateRoot, snap.workDir);
        const member = inCopilot && actor?.actorUserId !== undefined && !isOwner(actor.actorUserId, this.people) ? actor.actorUserId : undefined;
        const threadId = inCopilot ? (actor?.threadId ?? (await this.copilotThreadOf(sessionId))) : undefined;
        await sendReport(
          sessionReportBody({
            sessionId,
            title: snap?.title ?? sessionId,
            report,
            ...(member !== undefined ? { actorUserId: member } : {}),
            ...(threadId !== undefined ? { threadId } : {}),
          }),
          this.reporterDeps(post),
          sessionId,
        );
      } catch (e) {
        console.error(`copilot report (session ${sessionId}): not sent -- ${String(e)}`);
      }
    });
  }

  /** One mirror at a time per session, so two syncs never race; each reads the log afresh. */
  private readonly appMirrors = new Map<string, Promise<void>>();

  /**
   * Mirror the session into the app's Copilot session (app-mirror.ts): the person's
   * messages, Senka's answers and each render request with its whole prompt. Background,
   * like reportToApp: a failure is logged, never the turn's business. Nothing happens for a
   * session that sent the app no render, or when the app's server has no
   * sync_copilot_session (an older app) -- said in the log, never silent. An app Copilot
   * session writes into its OWN thread and folder, and only what the app does not have yet
   * (planAppMirror's `copilot`).
   */
  private mirrorToApp(sessionId: string): Promise<void> {
    const prev = this.appMirrors.get(sessionId) ?? Promise.resolve();
    const next = prev
      .then(async () => {
        const names = this.opts.copilotBridge?.names;
        if (names === undefined || names.mcpServer === '') return;
        const snap = await this.store.load(sessionId);
        if (snap === null) return;
        const copilot = isCopilotWorkDir(this.opts.stateRoot, snap.workDir);
        const plan = planAppMirror(snap.records, sessionId, { server: names.mcpServer, product: names.product }, copilot);
        if (plan === null) return;
        // The registry the session's own turns use (mcpRoster keeps it per repository and this.mcp
        // stays null then -- why the mirror sent nothing from 2026-11-07 to 2026-11-10).
        const reg = await this.mcpOwn(snap.workDir);
        const tool = reg?.tools.find((t) => t.server === names.mcpServer && t.bareName === 'sync_copilot_session');
        if (reg === null || tool === undefined) {
          console.error(`app mirror (session ${sessionId}): not sent -- ${reg === null ? 'no MCP registry' : `${names.mcpServer} has no sync_copilot_session`}`);
          return;
        }
        const place = copilot ? (await this.loadCopilotPlaces()).map.get(sessionId) : undefined;
        const generator = copilot ? place?.generator : plan.generator;
        if (copilot && (place?.folderId === undefined || (generator !== 'image' && generator !== 'video'))) {
          console.error(`app mirror (session ${sessionId}): not sent -- ${place?.folderId === undefined ? 'no folder id recorded for this Copilot session yet' : `the ${String(generator)} page has no Copilot session to mirror into`}`);
          return;
        }
        const where = place?.folderId !== undefined
          ? { project_id: place.folderId, thread_id: place.threadId }
          : plan.projectId !== undefined
            ? { project_id: plan.projectId }
            : {
                ...(plan.folder !== undefined ? { folder: plan.folder } : {}),
                // The session name the generate calls carried (mcpFor), so without a folder the app resolves the same one.
                ...(snap.title.trim() !== '' ? { session: snap.title.trim() } : {}),
              };
        await reg.call(tool.name, {
          ...where,
          generator,
          session_id: sessionId,
          session_title: snap.title,
          messages: plan.messages,
        });
      })
      .catch((e: unknown) => console.error(`app mirror (session ${sessionId}): not sent -- ${String(e)}`));
    this.appMirrors.set(sessionId, next);
    return next.finally(() => {
      if (this.appMirrors.get(sessionId) === next) this.appMirrors.delete(sessionId);
    });
  }

  /** The app chat thread a Copilot session answers, from the bridge's session map; undefined when not known. */
  private async copilotThreadOf(sessionId: string): Promise<string | undefined> {
    try {
      const map = JSON.parse(await readFile(this.copilotSessionsFile(), 'utf8')) as Record<string, unknown>;
      for (const [k, v] of Object.entries(map)) {
        if (v !== sessionId || k.startsWith('folder:')) continue;
        return k.startsWith('thread:') ? k.slice('thread:'.length) : k;
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') console.error(`copilot report: the session map was not read -- ${String(e)}`);
    }
    return undefined;
  }

  /** How a report failure is said: console.error, and the session's own log (a stored notice, broadcast live). */
  private reporterDeps(post: ReportPost): ReporterDeps {
    return {
      post,
      error: (line) => console.error(line),
      sessionLog: async (sid, line) => {
        this.broadcast(sid, { type: 'error', detail: line });
        await this.store
          .append(sid, { t: 'notice', at: new Date().toISOString(), source: 'copilot-report', detail: line })
          .catch((e: unknown) => console.error(`copilot report: the failure was not stored on ${sid} -- ${String(e)}`));
      },
      ...(this.opts.copilotReportSleep !== undefined ? { sleep: this.opts.copilotReportSleep } : {}),
    };
  }

  /** The Copilot room's approved weekly summary, keyed by the Monday it begins. */
  private reportWeeklyToApp(week: string, summary: string, lang: ReplyLang): void {
    const post = this.reportPost;
    if (post === null || this.copilot === null) return;
    void this.track(() => sendReport(weeklyReportBody(week, summary, lang), this.reporterDeps(post)));
  }

  /** Where each Stvorio chat thread's Senka session is recorded. */
  private copilotSessionsFile(): string {
    return join(this.opts.stateRoot, 'copilot-bridge-sessions.json');
  }

  /** How a Copilot turn's references are fetched: the session's image cache first, then the web, bounded (collectImages). */
  private copilotFetcher(sessionId: string): (url: string, maxBytes: number) => Promise<{ ok: boolean; status: number; mime: string; bytes: Buffer }> {
    return async (url, maxBytes = COPILOT_IMAGE_MAX) => {
      const cached = await loadCachedImage(this.opts.stateRoot, sessionId, url);
      if (cached !== null) {
        return { ok: true, status: 200, mime: cached.stored.mime, bytes: cached.data };
      }
      const ctl = new AbortController();
      const t = setTimeout(() => ctl.abort(), 20_000);
      try {
        const res = await fetch(url, { signal: ctl.signal, headers: { accept: 'image/jpeg,image/png,image/webp,image/gif,video/mp4,video/webm,video/quicktime' } });
        // Refused on the declared size before reading; the streaming reader
        // enforces the same ceiling when Content-Length is absent or false.
        const declared = Number(res.headers.get('content-length') ?? '0');
        if (declared > maxBytes) {
          ctl.abort();
          return { ok: res.ok, status: res.status, mime: res.headers.get('content-type') ?? '', bytes: Buffer.alloc(maxBytes + 1) };
        }
        return {
          ok: res.ok,
          status: res.status,
          mime: res.headers.get('content-type') ?? '',
          bytes: await readLimitedBody(res.body, maxBytes),
        };
      } finally {
        clearTimeout(t);
      }
    };
  }

  /** The fetched references, stored with the session like pasted images; one that cannot be stored is a `problems` line. */
  private async storeCopilotImages(
    sessionId: string,
    wanted: Awaited<ReturnType<typeof collectImages>>['images'],
    problems: string[],
  ): Promise<{ id: string; mime: string; bytes: number; name?: string }[]> {
    const stored: { id: string; mime: string; bytes: number; name?: string }[] = [];
    for (const img of wanted) {
      try {
        const save = { mime: img.mime, bytes: img.bytes, name: img.name };
        stored.push(img.sourceUrl === undefined
          ? await storeImage(this.opts.stateRoot, sessionId, save)
          : await storeCachedImage(this.opts.stateRoot, sessionId, img.sourceUrl, save));
      } catch (e) {
        problems.push(`${img.name} could not be stored (${e instanceof Error ? e.message : String(e)})`);
      }
    }
    return stored;
  }

  /**
   * A message typed in Senka's OWN panel into a Copilot session gets what a Copilot
   * panel turn gets: the generator as its page last showed the Copilot (the app's
   * get_generator_state) and every reference in it attached by the SAME code
   * (collectImages, the same 16-picture ceiling), so Senka and the Copilot see the
   * same pictures and clips under the same tags. Measured 2026-11-12 (session
   * 35bd0507): such a turn saw only list_canvas metadata, said it could not look at
   * the reference video and could not send the prompt.
   * Never stops the turn: what could not be had is said in the message.
   */
  private async copilotPanelTurn(sessionId: string, text: string): Promise<{ text: string; images: { id: string; mime: string; bytes: number; name?: string }[]; generator?: string }> {
    const place = (await this.loadCopilotPlaces()).map.get(sessionId);
    const names = this.opts.copilotBridge?.names;
    const server = names?.mcpServer ?? '';
    if (place?.folderId === undefined || server === '' || (place.generator !== 'image' && place.generator !== 'video')) return { text, images: [] };
    const generator = place.generator;
    const product = names?.product ?? 'App';
    const said = (line: string) => ({ text: `${text}\n\n${line}`, images: [], generator });
    const reg = await this.mcpRegistry();
    const read = reg?.tools.find((t) => t.server === server && t.bareName === 'get_generator_state');
    const write = reg?.tools.find((t) => t.server === server && /^create_[a-z0-9]+_prompt$/.test(t.bareName));
    const how = write === undefined
      ? `(No ${product} tool that changes the generator is connected: say so rather than claim a change.)`
      : `To change the generator, call ${write.name} with project_id "${place.folderId}" and generator "${generator}": the WHOLE prompt and/or "actions" -- the same action objects a Copilot answer carries (add_element, add_reference {url, position}, set_reference_video, set_model, set_duration, ...). Keep every reference tag (#image1, @Name, #video1) the prompt uses. The open page applies it at once; the later change wins, and the page's Undo takes it back.`;
    if (reg === null || reg === undefined || read === undefined) {
      return said(`[The ${generator} generator's state could not be read: the ${product} MCP offers no get_generator_state. Say so if the answer depends on its references.] ${how}`);
    }
    let state: unknown;
    let updatedAt: unknown;
    try {
      const out = JSON.parse((await reg.call(read.name, { project_id: place.folderId, generator })).text) as Record<string, unknown>;
      state = out['state'];
      updatedAt = out['updated_at'];
    } catch (e) {
      return said(`[The ${generator} generator's state could not be read (${e instanceof Error ? e.message : String(e)}). Say so if the answer depends on its references.] ${how}`);
    }
    if (state === null || typeof state !== 'object' || Array.isArray(state)) {
      return said(`[The ${generator} page of folder "${place.folder}" has not shown its Copilot a state yet: it was not opened since this was added. Its references cannot be attached until it is.] ${how}`);
    }
    const turn = { id: `panel-${sessionId}`, threadId: place.threadId, generator, request: { currentState: state }, history: [] } as CopilotTurn;
    const { images: wanted, problems } = await collectImages(turn, this.copilotFetcher(sessionId));
    const stored = await this.storeCopilotImages(sessionId, wanted, problems);
    const loaded = stored.length > 0 ? await loadImages(this.opts.stateRoot, sessionId, stored.map((s) => s.id)) : new Map();
    const confirmed = confirmAttached(stored, new Set(loaded.keys()));
    problems.push(...confirmed.problems);
    const stateText = JSON.stringify(state);
    const lines = [
      `[The ${generator} generator of folder "${place.folder}" (project_id ${place.folderId}), as its page last showed the Copilot${typeof updatedAt === 'string' ? ` at ${updatedAt}` : ''}.]`,
      ...(confirmed.names.length > 0 ? [`Attached to this message: ${confirmed.names.join(', ')} -- the generator's references, named by the tag its prompt card renders. #videoN is shown as still frames from the clip; you cannot play it or hear its audio.`] : []),
      ...problems.map((p) => `NOT attached: ${p}. Say so if the answer depends on it.`),
      `State: ${stateText.length > 12_000 ? `${stateText.slice(0, 12_000)}... [cut]` : stateText}`,
      how,
    ];
    return { text: `${text}\n\n${lines.join('\n')}`, images: stored.filter((s) => confirmed.ids.includes(s.id)), generator };
  }

  /** Where each Copilot session sits -- event, folder, generator -- for the rail's grouping. */
  private copilotPlacesFile(): string {
    return join(this.opts.stateRoot, 'copilot-bridge-places.json');
  }

  /** copilot-bridge-places.json as read once; null = not read yet. `broken`: unreadable, so never written over. */
  private copilotPlaces: { readonly map: Map<string, CopilotSessionPlace>; readonly broken: boolean } | null = null;
  private copilotPlacesWrite: Promise<void> = Promise.resolve();

  private async loadCopilotPlaces(): Promise<{ readonly map: Map<string, CopilotSessionPlace>; readonly broken: boolean }> {
    if (this.copilotPlaces !== null) return this.copilotPlaces;
    const file = this.copilotPlacesFile();
    try {
      const parsed = JSON.parse(await readFile(file, 'utf8')) as Record<string, CopilotSessionPlace>;
      this.copilotPlaces = { map: new Map(Object.entries(parsed)), broken: false };
    } catch (e) {
      const missing = (e as NodeJS.ErrnoException).code === 'ENOENT';
      // Only the rail's grouping depends on it: said, and the rows fall back to their titles.
      if (!missing) console.error(`copilot-bridge: ${file} is unreadable (${String(e)}) -- not written over; the rail files Copilot sessions by title until it is fixed or removed`);
      this.copilotPlaces = { map: new Map(), broken: !missing };
    }
    return this.copilotPlaces;
  }

  /** The place of a session, recorded once (its first turn after 2026-11-08) -- again when the folder id was missing; a failure is said, never the turn's. */
  private async recordCopilotPlace(sessionId: string, place: CopilotSessionPlace | null): Promise<void> {
    if (place === null) return;
    const places = await this.loadCopilotPlaces();
    const had = places.map.get(sessionId);
    if (had !== undefined && (had.folderId !== undefined || place.folderId === undefined)) return;
    places.map.set(sessionId, place);
    if (places.broken) return;
    const file = this.copilotPlacesFile();
    this.copilotPlacesWrite = this.copilotPlacesWrite
      .then(async () => {
        const tmp = `${file}.${process.pid}.tmp`;
        await writeFile(tmp, JSON.stringify(Object.fromEntries(places.map), null, 2), 'utf8');
        await rename(tmp, file);
      })
      .catch((e: unknown) => console.error(`copilot-bridge: the place of session ${sessionId} was not saved (${String(e)})`));
    await this.copilotPlacesWrite;
  }

  /** The Copilot turn being answered, if any (CopilotBridge `inflight`). */
  private copilotInflightFile(): string {
    return join(this.opts.stateRoot, 'copilot-bridge-inflight.json');
  }

  /**
   * The folder's prompt page exists and belongs to this Copilot session (the
   * panel's "Open page" shows the page its session published last). Made empty
   * on the folder's first turn; republished without data -- the record stays --
   * when another session of the folder had it last. Never stops the turn.
   */
  private async ensurePromptPage(turn: CopilotTurn, sessionId: string): Promise<void> {
    const place = copilotPlace(turn);
    const id = promptPageId(place?.folderId);
    if (id === null || place === null) return;
    try {
      const had = await this.pages.meta(id);
      const html = await readFile(join(HERE, '..', '.claude', 'skills', 'prompt-editor', 'page.html'), 'utf8');
      // Republished (without data) also when page.html changed since: an older page has no Pošalji button.
      if (had !== null && currentSession(had) === sessionId && (await this.pages.html(id))?.html === html) return;
      const data = { draft: { folderId: place.folderId, folderTitle: place.folderTitle, eventTitle: place.eventTitle ?? '', generator: turn.generator }, versions: [], current: 0, refs: [], published: [] };
      await this.pages.publish({ id, title: (had?.title ?? place.folderTitle).slice(0, 200), html, ...(had === null ? { data } : {}) }, { actor: 'senka', session: sessionId });
    } catch (e) {
      console.error(`${id}: the prompt page was not made for session ${sessionId.slice(0, 8)} -- ${String(e)}`);
    }
  }

  /**
   * A finished Copilot turn's prompts -- the one the generator held, the one
   * the answer set -- appended to the folder's prompt page (prompt-page.ts),
   * when that page exists. The same merge also synchronizes the generator's
   * current media inventory, so the approval preview cannot show a stale ref.
   */
  private async recordPromptPage(turn: CopilotTurn, actions: readonly unknown[], reply?: string): Promise<void> {
    const id = promptPageId(copilotPlace(turn)?.folderId);
    if (id === null) return;
    try {
      if ((await this.pages.meta(id)) === null) return;
      // shortcut: read then merge, not one serialised step -- the only other
      // writer of `versions` is the prompt-editor skill in a session of the
      // owner's; make it one step if a lost version is ever measured.
      const data = (await this.pages.data(id)).data;
      const next = versionsFromTurn(data, turn.request.currentState, actions, new Date().toISOString(), reply);
      const refs = refsFromTurn(data, referenceMedia(turn));
      if (next !== null || refs !== null) await this.pages.change(id, { action: 'merge', value: { ...next, ...(refs !== null ? { refs } : {}) } });
    } catch (e) {
      console.error(`${id}: the Copilot turn's prompt was not recorded on the page -- ${String(e)}`);
    }
  }

  /** Prompt pages whose send is running now: a second write while it runs starts nothing. */
  private readonly promptSending = new Set<string>();

  /**
   * The prompt page's "Pošalji" button: the version it names goes to the
   * app's folder through the app's create_<product>_prompt tool, word for word as
   * the page shows it (prompt-page.ts promptSend), and the page records what
   * went -- the sent text included -- or why it did not. Never throws.
   */
  private async sendPromptPage(id: string): Promise<void> {
    if (!id.startsWith(PROMPT_PAGE_PREFIX) || this.promptSending.has(id)) return;
    this.promptSending.add(id);
    const mark = (req: object, patch: Record<string, unknown>): Promise<unknown> =>
      this.pages.change(id, { action: 'merge', value: { sendRequest: { ...req, ...patch } } });
    let req: object | null = null;
    try {
      const plan = promptSend((await this.pages.data(id)).data);
      if (plan === null) return;
      req = plan.request;
      if ('error' in plan) {
        await mark(plan.request, { state: 'failed', error: plan.error });
        return;
      }
      await mark(plan.request, { state: 'sending' });
      const names = this.opts.copilotBridge?.names;
      const server = names?.mcpServer ?? '';
      const reg = server === '' ? null : await this.mcpRegistry();
      const tool = reg?.tools.find((t) => t.server === server && /^create_[a-z0-9]+_prompt$/.test(t.bareName));
      if (reg === null || reg === undefined || tool === undefined) {
        await mark(plan.request, { state: 'failed', error: `${names?.product ?? 'App'} MCP nije povezan u Senki` });
        return;
      }
      const r = await reg.call(tool.name, {
        project_id: plan.folderId,
        generator: plan.request.generator,
        prompt: plan.prompt,
        ...(plan.references.length > 0 ? { reference_images: plan.references } : {}),
        note: `Poslato sa stranice prompta (v${plan.request.version})`,
      });
      let out: Record<string, unknown> = {};
      try {
        out = JSON.parse(r.text) as Record<string, unknown>;
      } catch {
        // A non-JSON answer still means the tool succeeded (a failure throws): the record just has no open path.
      }
      const now = (await this.pages.data(id)).data;
      const published = Array.isArray(now['published']) ? now['published'] : [];
      await this.pages.change(id, {
        action: 'merge',
        value: {
          published: [...published, {
            version: plan.request.version,
            at: new Date().toISOString(),
            generator: plan.request.generator,
            openPath: typeof out['open_path'] === 'string' ? out['open_path'] : '',
            replacedPending: out['replaced_pending_prompt'] === true,
            text: plan.prompt,
          }],
          sendRequest: { ...plan.request, state: 'done' },
        },
      });
    } catch (e) {
      console.error(`${id}: the prompt was not sent to the app -- ${String(e)}`);
      if (req !== null) await mark(req, { state: 'failed', error: String(e instanceof Error ? e.message : e).slice(0, 300) }).catch(() => undefined);
    } finally {
      this.promptSending.delete(id);
    }
  }

  /**
   * One Stvorio Copilot turn as an ordinary Senka turn, in the session kept for
   * that chat thread -- so a follow-up message continues the same conversation.
   *
   * The session works in an EMPTY folder under state/: the write fence is the
   * session's workDir, and a Copilot turn has no business changing a
   * repository. It runs as the owner, so owner-only tools (Stvorio's MCP) are
   * there. Resolves with the turn's final text; the bridge parses it.
   */
  private async copilotTurn(
    turn: CopilotTurn,
    message: (firstInSession: boolean, attached?: { readonly images: readonly string[]; readonly problems: readonly string[] }) => string,
    opts?: CopilotRunOptions,
  ): Promise<string> {
    const retry = opts?.retry === true;
    // Refused, not planned around: a retry with no first attempt here (a
    // restart between the two) has no session to continue, and planning one
    // would be the "clear chat" misread the slot exists to prevent.
    const last = this.copilotLastSession;
    if (retry && (last === null || last.turnId !== turn.id)) throw new Error(`no session to retry turn ${turn.id} in (its first attempt did not run in this process)`);
    const file = this.copilotSessionsFile();
    let map: Record<string, string> = {};
    try {
      map = JSON.parse(await readFile(file, 'utf8')) as Record<string, string>;
    } catch (e) {
      // ONLY a missing file starts empty. A file that exists and will not
      // parse (or cannot be read) stops the turn: writing a fresh one-entry map
      // over it would forget every other thread's conversation, silently.
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw new Error(`${file} is unreadable (${(e as Error).message}) -- fix or remove it; not overwriting`);
      }
      map = {};
    }
    // Said in the log: a place the bridge could not resolve means this turn
    // runs without its folder, and that must not be silent.
    if (typeof turn.placeError === 'string') {
      console.warn(`copilot-bridge: turn ${turn.id}: folder lookup failed (${turn.placeError.slice(0, 200)}) -- its session is answered, but not filed under its event and folder`);
    }
    // Every session the plan may pick, loaded first. A load that THROWS is not
    // "session gone": it propagates and fails the turn, instead of quietly
    // starting a conversation with no memory.
    const live = new Map<string, { readonly hasUserTurns: boolean }>();
    for (const id of new Set(copilotSessionCandidates(map, turn))) {
      const s = await this.store.load(id);
      if (s !== null) live.set(id, { hasUserTurns: s.records.some((r) => r.t === 'user') });
    }
    const plan: CopilotSessionPlan =
      retry && last !== null
        ? { key: copilotSessionKey(turn), sessionId: last.sessionId, first: false, shared: false }
        : planCopilotSession(map, turn, live);
    let sessionId: string;
    if (plan.sessionId === null) {
      const workDir = join(this.opts.stateRoot, ...copilotWorkDirParts(turn));
      await mkdir(workDir, { recursive: true });
      const product = this.opts.copilotBridge?.names.product ?? 'Copilot';
      sessionId = await this.store.create(copilotSessionTitle(turn, product), workDir, [], false, false, false);
      // The product's memory folder (plan item 1.4), made with the first
      // session so it is there to be read and written to: a finding put in it
      // -- by a development session, by the owner -- reaches every later
      // Copilot turn of this product. Said when it cannot be made, never
      // thrown: the chat answer does not depend on it.
      if (this.opts.claudeProjectsDir !== undefined) {
        const memory = join(this.opts.claudeProjectsDir, copilotMemorySlug(this.opts.copilotBridge?.names.product), 'memory');
        await mkdir(memory, { recursive: true }).catch((e: unknown) => console.error(`copilot-bridge: memory folder ${memory} not created: ${String(e)}`));
      }
    } else {
      sessionId = plan.sessionId;
      // The name lives on the site (owner, 2026-11-08): a rename made there reaches the session on its next turn.
      const named = copilotSessionTitle(turn, '');
      const now = typeof turn.threadTitle === 'string' && turn.threadTitle.trim() !== '' ? await this.store.load(sessionId) : null;
      if (now !== null && now.title !== named) {
        this.bumpRename(sessionId);
        await this.store.append(sessionId, { t: 'rename', at: new Date().toISOString(), title: named });
        this.broadcast(sessionId, { type: 'renamed', title: named });
      }
    }
    const first = plan.first;
    const dirty = map[plan.key] !== sessionId;
    map[plan.key] = sessionId;
    if (dirty) {
      // Written whole-then-renamed: a crash mid-write must not leave a file that
      // no longer parses and so forgets every thread's session.
      const tmp = `${file}.${process.pid}.tmp`;
      await writeFile(tmp, JSON.stringify(map, null, 2), 'utf8');
      await rename(tmp, file);
    }
    await this.recordCopilotPlace(sessionId, copilotSessionPlace(turn, plan.shared));
    await this.ensurePromptPage(turn, sessionId);

    // The turn's pictures (refine image, attached image), stored with the
    // session like a pasted image so the worker sees them as part of the
    // message. One that cannot be had is said in the brief, never silently absent.
    // Registered BEFORE the images are fetched: a browser that gives up during
    // the fetch must stop this turn too, not only a turn already in send().
    this.copilotRunning.set(turn.id, sessionId);
    // Not fetched again on the retry: the pictures went with the first attempt
    // and sit in the session; the retry asks only for the answer's shape.
    const { images: wanted, problems } = retry ? { images: [], problems: [] } : await collectImages(turn, this.copilotFetcher(sessionId));
    if (this.copilotAborted.delete(turn.id)) {
      this.copilotRunning.delete(turn.id);
      throw new Error('cancelled by the browser before the turn started');
    }
    const stored = await this.storeCopilotImages(sessionId, wanted, problems);
    // Read back with the SAME loader send() uses: the brief names only what the
    // worker will actually receive (a stored file that does not load is said).
    const loaded = stored.length > 0 ? await loadImages(this.opts.stateRoot, sessionId, stored.map((s) => s.id)) : new Map();
    const confirmed = confirmAttached(stored, new Set(loaded.keys()));
    problems.push(...confirmed.problems);
    const sendable = stored.filter((s) => confirmed.ids.includes(s.id));

    const before = (await this.store.load(sessionId))?.records.length ?? 0;
    // From Senka with a confirmed price: read once and cleared, so a retry of this turn or a repeat cannot render again.
    await Promise.allSettled([...this.dispatchPosts]);
    const spendConfirmed = this.spendConfirmedTurns.delete(turn.id);
    const dispatch = this.dispatchTurns.get(turn.id);
    const appServer = this.opts.copilotBridge?.names.mcpServer ?? '';
    // A request from Senka's door has nobody at the page (owner, 2026-11-22: "ne znam da l' smem da prebacim s jedne ruke u drugu"):
    // the room carries a result between generators itself instead of asking for it or offering a button.
    const carried = dispatch !== undefined
      ? `

This request comes from the person's own Senka session: nobody is at this page to click a button or to bring a picture over. When it names a result of another generator ("the last image", "that video"), read this folder's canvas (mcp__${appServer}__list_canvas), take that result's url and set it as the start frame, end frame or reference here yourself, with this generator's actions. Never ask for it to be brought over and never answer with a button that opens another generator.`
      : '';
    const fromSenka = carried + (spendConfirmed
      ? `

This request comes from the person's Senka session, where they already confirmed the price. Render it yourself now with the generation tools (mcp__${appServer}__generate_image or generate_video, one call per item asked for), wait for the results and report their urls. Do not offer Run it and do not ask again.`
      : '');
    this.copilotRunning.set(turn.id, sessionId);
    // Remembered BEFORE the turn runs, for its corrective retry.
    this.copilotLastSession = { turnId: turn.id, sessionId };
    try {
      // `claude` by name and kind `copilot`: the fast class, no supervisor, no
      // owner-list tools (see send()'s `kind`).
      await this.send(
        sessionId,
        message(first, { images: confirmed.names, problems }) + fromSenka,
        'claude',
        'owner',
        sendable.length > 0 ? sendable : undefined,
        undefined,
        'copilot',
        // No class floor: a Copilot turn's class is fixed at `light` (send's `kind`).
        undefined,
        // No mid-turn queue: the person waiting on a chat bubble has none.
        undefined,
        // Plan item 3.5/3.2: the person this turn answers, from the app's
        // verified claim. Someone who is not the owner gets no MCP tools and
        // no shell. Only a string counts: a bridge sending anything else (a
        // number, an object) is a programming error, said as one, never
        // silently read as "the owner".
        {
          ...(typeof turn.actorUserId === 'string' && turn.actorUserId !== '' ? { actorUserId: turn.actorUserId } : {}),
          // Which room skill the turn always loads (copilot-room.ts roomSkillsFor).
          ...(typeof turn.generator === 'string' && turn.generator !== '' ? { generator: turn.generator } : {}),
          // The model families this workflow needs: one active family on image/video,
          // every offered family on the multi-model 3D and storyboard workflows.
          ...((models) => (models.length === 0 ? {} : { models }))(copilotKnowledgeModels(turn)),
          // The app chat thread this answers: carried on the report to the app (copilot-report.ts).
          ...(typeof turn.threadId === 'string' && turn.threadId !== '' ? { threadId: turn.threadId } : {}),
          // The log shows what the person typed in the app, not the brief around it.
          ...(typeof turn.request.userMessage === 'string' ? { shown: turn.request.userMessage } : {}),
          mediaUrls: referenceMedia(turn).map((reference) => reference.url),
          ...(dispatch !== undefined ? { ownerTexts: dispatch.ownerTexts } : {}),
          // The files Senka's door forwarded with this request: the room may open them (send()'s readFence `own`).
          ...(Array.isArray(turn.request.senkaAttachments)
            ? { files: turn.request.senkaAttachments.flatMap((a: unknown) => (typeof (a as { path?: unknown } | null)?.path === 'string' ? [(a as { path: string }).path] : [])) }
            : {}),
          // Always set on a turn the app's chat runs: that is what puts it behind the room's spend gate.
          spendConfirmed,
        },
      );
    } finally {
      this.copilotRunning.delete(turn.id);
    }
    const records = (await this.store.load(sessionId))?.records ?? [];
    const mine = records.slice(before);
    const outcome = [...mine].reverse().find((r) => r.t === 'outcome');
    // Only a turn Senka's door started is waited for; the door reads it once the app says done.
    if (outcome?.t === 'outcome' && outcome.media !== undefined && dispatch !== undefined) dispatch.media = outcome.media.filter((m): m is TurnMedia => m.kind === 'image' || m.kind === 'video');
    // Only `done` is an answer. blocked (waiting on an approval nobody will give
    // from a Copilot panel), failed, exhausted, stopped, review: said as a failure,
    // so the person sees why instead of a half-finished report as the reply.
    if (outcome?.t === 'outcome' && outcome.status !== 'done') {
      throw new Error(`the Senka turn ended ${outcome.status}${outcome.report ? `: ${outcome.report.slice(0, 300)}` : ''}`);
    }
    // The answer is the LAST text of this turn that carries the json block --
    // not simply the outcome report. Measured on the first DEV run 2026-09-28:
    // the model put the block in an assistant message, then called `done` with
    // a meta summary ("Copilot panel odgovor... Urađeno: ..."), and taking the
    // report delivered that summary with no actions. The report is the fallback.
    const report = outcome?.t === 'outcome' && typeof outcome.report === 'string' ? outcome.report : '';
    const picked = pickAnswerText(
      mine.flatMap((r) => (r.t === 'assistant' ? [r.text] : [])),
      report,
    );
    if (picked === null) throw new Error('the Senka turn produced no answer');
    return picked;
  }

  /** The commit this daemon's code was LOADED from; read once at start. */
  private loadedVersion: Version | null = null;
  /** Measured once in the running process; later disk movement cannot rewrite it. */
  private runtimeHealth: { readonly healthy: boolean; readonly reason: string } | null = null;
  private loadedClean = false;
  private updateState: UpdateState = { state: 'unchecked' };
  private updateTimer: ReturnType<typeof setInterval> | undefined;
  /**
   * Set from the click until install.ps1 has ENDED (or 30 min passed), so two
   * clicks start one -- and cleared on every ending, so a failed install never
   * leaves the panel saying "Updating" forever.
   */
  private updating: string | null = null;
  private updatingTimer: ReturnType<typeof setTimeout> | undefined;
  /** The port actually listened on (opts.port may be 0); install.ps1 restarts the daemon on it. */
  private boundPort = 0;

  private updatesOn(): boolean {
    return this.opts.updates !== undefined && this.opts.updates !== false;
  }

  private updateCfg(): { readonly git?: Git; readonly everyMs?: number; readonly apply?: (dir: string) => Promise<ApplyResult> } {
    return this.opts.updates === false || this.opts.updates === undefined ? {} : this.opts.updates;
  }

  /** The install ended: say how, in the state the panel shows. */
  private async updateEnded(code: number | null, log: string): Promise<void> {
    clearTimeout(this.updatingTimer);
    this.updatingTimer = undefined;
    this.updating = null;
    const checkedAt = new Date().toISOString();
    if (code !== 0) {
      const installer = process.platform === 'win32' ? 'install.ps1' : 'install.sh';
      this.updateState = { state: 'error', error: `the update did not finish (${installer} ended with ${code ?? 'no exit code'}); see ${log}`, checkedAt };
      console.log(`update FAILED: ${installer} ended with ${code}; see ${log}`);
      return;
    }
    const disk = await readVersion(this.ownDir, this.updateCfg().git);
    if (disk !== null && disk.full !== this.loadedVersion?.full) {
      // On disk, not yet running: install.ps1's last step asked for the
      // restart, which waits until nothing is running.
      this.updateState = { state: 'installed', installed: disk, checkedAt };
      console.log(`update installed: ${disk.sha}; Senka restarts onto it once nothing is running`);
    } else {
      await this.refreshUpdate();
    }
  }

  /** Initialize once: only the loaded build and this live process may prove production. */
  private async checkRuntimeHealth(): Promise<void> {
    this.runtimeReady ??= (async () => {
      try {
        this.loadedVersion = await readVersion(this.ownDir, this.updateCfg().git);
        this.loadedClean = (await dirtyPaths(this.ownDir))?.length === 0;
        // In process, not a fetch to our own port: with a certificate the daemon
        // listens on https only, and the plain-http self-call failed every time
        // (2026-11-02). /api/version serves this same loadedVersion.
        if (this.boundPort === 0) throw new Error('the server is not listening');
        if (this.loadedVersion === null) throw new Error('the running version could not be read');
        const sessions = await this.store.list();
        if (!Array.isArray(sessions)) throw new Error('sessions could not be read');
        this.merges.list();
        this.runtimeHealth = { healthy: true, reason: 'loaded version, listening server, sessions and merge queue confirmed' };
      } catch (e) {
        this.runtimeHealth = { healthy: false, reason: String(e) };
      }
    })();
    await this.runtimeReady;
  }

  /** Read the loaded version, then ask GitHub now and every hour. */
  private startUpdateChecks(): void {
    if (!this.updatesOn()) return;
    const cfg = this.updateCfg();
    void (async () => {
      this.loadedVersion = await readVersion(this.ownDir, cfg.git);
      this.loadedClean = (await dirtyPaths(this.ownDir))?.length === 0;
      await this.checkRuntimeHealth();
      await this.refreshUpdate();
    })();
    this.updateTimer = setInterval(() => void this.refreshUpdate(), cfg.everyMs ?? 60 * 60_000);
    this.updateTimer.unref();
  }

  private async refreshUpdate(): Promise<UpdateState> {
    // Installed and waiting for the restart: the disk is now level with
    // GitHub, so a fresh check would say "current" while the OLD code runs.
    if (this.updateState.state === 'installed') return this.updateState;
    const next = await checkForUpdate(this.ownDir, this.updateCfg().git);
    // Said in the log only when it changes: an hourly "current" is noise.
    if (next.state !== this.updateState.state) {
      const why = 'reason' in next ? ` (${next.reason})` : 'error' in next ? ` (${next.error})` : 'behind' in next ? ` (${next.behind} new, ${next.latest.sha})` : '';
      console.log(`updates: ${next.state}${why}`);
    }
    this.updateState = next;
    return next;
  }

  /**
   * Run scripts/install.ps1 on this copy, detached: it pulls, installs what
   * changed (dependencies, window, VS Code panel) and asks this daemon to
   * restart once it is idle (its last step). Detached because that restart
   * ends this process, and the install must outlive it.
   */
  private applyUpdateDefault(dir: string): Promise<ApplyResult> {
    // A Mac runs scripts/install.sh with bash: same steps, its own spelling of the flags.
    const posix = process.platform !== 'win32';
    const scriptName = posix ? 'install.sh' : 'install.ps1';
    const script = join(dir, 'scripts', scriptName);
    const port = String(this.boundPort || 7777);
    const cmd = posix ? '/bin/bash' : 'powershell.exe';
    const args = posix
      ? [script, '--dir', dir, '--no-launch', '--skip-cli', '--port', port]
      : ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, '-Dir', dir, '-NoLaunch', '-SkipCli', '-Port', port];
    const log = join(dir, 'state', 'update.log');
    return new Promise((done) => {
      // The folder first, and proven writable: an install whose output has
      // nowhere to go fails where nobody can read why.
      try {
        mkdirSync(dirname(log), { recursive: true });
        closeSync(openSync(log, 'w'));
      } catch (e) {
        return done({ ok: false, detail: `could not open ${log}: ${e instanceof Error ? e.message : String(e)}` });
      }
      // Two measured Windows traps, 2026-10-07, both silent (exit 0, empty log):
      //  - a NON-detached child sits in the job object Node (libuv) makes for
      //    its children, which is killed when this daemon exits -- and the
      //    install's own last step makes it exit;
      //  - a DETACHED powershell.exe gets no console and ends at once without
      //    running the script.
      // So: a detached NODE runner (needs no console) that starts powershell as
      // its ordinary child, writes its output to the log, waits, and exits
      // with its code. Measured under Task Scheduler: it outlives this daemon,
      // and a stub's exit 3 arrives here as 3.
      const runner =
        "const {spawn}=require('child_process');const fs=require('fs');" +
        'const [cmd,argsJson,name,dir,log]=process.argv.slice(1);' +
        "const fd=fs.openSync(log,'a');" +
        "const c=spawn(cmd,JSON.parse(argsJson),{cwd:dir,windowsHide:true,stdio:['ignore',fd,fd]});" +
        "c.on('error',(e)=>{fs.writeSync(fd,'could not start '+cmd+': '+e.message+'\\n');process.exit(1)});" +
        "c.on('exit',(code)=>{fs.writeSync(fd,'\\n'+name+' ended with '+code+'\\n');process.exit(code===null?1:code)});";
      const child = spawn(process.execPath, ['-e', runner, cmd, JSON.stringify(args), scriptName, dir, log], {
        cwd: dir,
        detached: true,
        windowsHide: true,
        stdio: 'ignore',
      });
      const exited = new Promise<number | null>((resolveExit) => {
        child.once('exit', (code) => resolveExit(code));
        child.once('error', () => resolveExit(null));
      });
      child.once('error', (e) => done({ ok: false, detail: `could not start ${scriptName}: ${e.message}` }));
      child.once('spawn', () => {
        // Unref'd so it outlives this daemon (its last step restarts it), but
        // the 'exit' listener still fires while this daemon is alive.
        child.unref();
        done({ ok: true, detail: `${scriptName} is running; its output goes to ${log}`, exited, log });
      });
    });
  }

  /** Set while a restart waits for the daemon to be idle. */
  private restartTimer: ReturnType<typeof setInterval> | undefined;
  /** When the waiting restart was planned, for /api/status. */
  private restartSince: string | null = null;
  private restartLoggedAt = 0;
  /** When the owner is next told who holds this wait; null once a push reached them -- one notice per wait, never one per look. */
  private restartNoticeDue: number | null = null;
  private restartChecking = false;
  /** When a draining restart goes even if work still runs; null while no restart waits. */
  private restartDeadline: number | null = null;
  /**
   * Work that runs after a turn has released its session (the consensus
   * comparison, push notifications): not in `busy`, and cut off by an exit
   * all the same. Counted so a restart waits for it.
   */
  private background = 0;
  private readonly completionWrites = new Map<string, number>();
  /** Counted BEFORE the work starts, so no window exists where it runs uncounted. */
  private track<T>(start: () => Promise<T>, sessionId?: string): Promise<T> {
    this.background++;
    if (sessionId !== undefined) this.completionWrites.set(sessionId, (this.completionWrites.get(sessionId) ?? 0) + 1);
    let p: Promise<T>;
    try {
      p = start();
    } catch (e) {
      p = Promise.reject(e);
    }
    return p.finally(() => {
      this.background--;
      if (sessionId === undefined) return;
      const remaining = this.completionWrites.get(sessionId)! - 1;
      if (remaining === 0) this.completionWrites.delete(sessionId);
      else this.completionWrites.set(sessionId, remaining);
    });
  }

  /**
   * Charge a run that ended on a vendor failure for what it had already spent,
   * and say so on the stream like any other priced turn. See ProviderFailure.spent.
   */
  private chargeSpent(sessionId: string, u: SpentUsage, provider: string): void {
    if (u.inputTokens <= 0 && u.outputTokens <= 0) return;
    const priced = priceOf(u.model, u, provider);
    this.ledger.add(sessionId, priced);
    this.broadcast(sessionId, {
      type: 'cost',
      provider,
      model: u.model,
      input: u.inputTokens,
      output: u.outputTokens,
      usd: priced.usd,
      sessionTotal: this.ledger.forSession(sessionId),
    });
  }

  /**
   * What a waiting restart is waiting for (restart-hold.ts); nothing in it when
   * nothing holds. The session logs are read FIRST and everything is decided
   * after the last await, in one go: a turn that starts while a log is read is
   * then still seen as running.
   */
  private async restartHolds(): Promise<Holds> {
    const ids = new Set([...this.busy, ...this.bg.running().map((p) => p.rec.sessionId)]);
    const known = new Map<string, Pick<ProcSession, 'title' | 'tucked' | 'state'>>();
    const unread = new Map<string, string>();
    await Promise.all(
      [...ids].map(async (id) => {
        // A log that cannot be read stays unknown, and unknown holds (procHold); why it could not is said with the hold.
        const snap = await this.store.load(id).catch((e: unknown) => {
          unread.set(id, redactKnown(String(e)));
          return null;
        });
        if (snap === null) return;
        known.set(id, {
          title: resolveTitle(snap.title, snap.records).title || `session ${id.slice(0, 8)}`,
          tucked: snap.done === true,
          state: turnState(snap.records, DELIVERY_BY),
        });
      }),
    );
    const title = (id: string): string => known.get(id)?.title ?? `session ${id.slice(0, 8)}`;
    // A dev server of a session still at work would be killed by the restart; one of a finished session is let go.
    const procs: HeldProc[] = [];
    const free: string[] = [];
    for (const { rec, watched } of this.bg.running()) {
      const s = known.get(rec.sessionId);
      const why = procHold({ title: title(rec.sessionId), running: this.busy.has(rec.sessionId), watched, tucked: s?.tucked ?? false, state: s?.state ?? null });
      const err = unread.get(rec.sessionId);
      if (why === null) free.push(rec.id);
      // The name is the worker's own words and goes to a lock screen: redacted like the command.
      else procs.push({ id: rec.id, name: redactKnown(rec.name), pid: rec.pid, command: redactKnown(rec.command), why: err === undefined ? why : `${why} (${err})` });
    }
    return { sessions: [...this.busy].map(title), procs, other: this.restartOther(), free };
  }

  /** What holds a restart besides sessions and their processes; all of it is in memory. */
  private restartOther(): string[] {
    const other: string[] = [];
    // A held change exists only in memory: a restart would throw it away.
    if (this.proposals.size > 0) other.push(`${this.proposals.size} change(s) waiting for your review`);
    if (this.background > 0) other.push(`${this.background} background task(s)`);
    const moving = this.merges.moving();
    if (moving > 0) other.push(`${moving} merge(s) in progress`);
    return other;
  }

  /** What a forced restart cuts off, in counts and from memory alone: `?now=1` is for a wedged daemon and waits on no disk read. */
  private restartCutOff(): string[] {
    const procs = this.bg.runningCount();
    return [
      ...(this.busy.size > 0 ? [`${this.busy.size} session(s) running`] : []),
      ...this.restartOther(),
      ...(procs > 0 ? [`${procs} background process(es)`] : []),
    ];
  }

  /**
   * The holds for a restart that would GO now: when nothing holds, the
   * processes of finished sessions are stopped first and the question is
   * asked again. Killing a tree takes seconds; done inside the exit, a turn
   * accepted meanwhile would be cut off -- asked again after, that turn holds.
   * Asked again before EACH stop too: a session that starts working while
   * another's tree is killed keeps its own process.
   */
  private async restartHoldsReleased(): Promise<Holds> {
    const tried = new Set<string>();
    for (;;) {
      const holds = await this.restartHolds();
      const id = holds.free.find((f) => !tried.has(f));
      if (id === undefined || holdLines(holds, 'counts').length > 0) return holds;
      tried.add(id);
      // A kill that fails is said and does not keep Senka from restarting: the exit stops once more what still runs (bg.shutdown).
      const r = await this.bg.stop(id, 'restart').catch((e: unknown) => ({ ok: false as const, error: `${id}: stop failed: ${String(e)}` }));
      if (r.ok) console.log(`restart: its session is finished -- ${r.text}`);
      else console.error(`restart: its session is finished -- ${r.error}`);
    }
  }

  /** The install for a folder, by its lockfile (a pnpm repository has no package-lock.json, so `npm ci` fails there), killed as a tree on a 10-minute timeout. */
  private npmCi(dir: string): Promise<{ ok: boolean; output: string }> {
    if (existsSync(join(dir, 'pnpm-lock.yaml'))) return this.npmRun(dir, ['install', '--frozen-lockfile'], 'pnpm');
    return this.npmRun(dir, ['ci', '--no-audit', '--no-fund']);
  }

  private npmRun(dir: string, args: readonly string[], tool: 'npm' | 'pnpm' = 'npm'): Promise<{ ok: boolean; output: string }> {
    // cmd /d /c: npm and pnpm are .cmd on Windows.
    return process.platform === 'win32' ? this.treeRun(dir, 'cmd', ['/d', '/c', tool, ...args]) : this.treeRun(dir, tool, args);
  }

  /** A command in a folder, its output collected, killed as a tree on the timeout. */
  private treeRun(dir: string, file: string, args: readonly string[], timeoutMs = 10 * 60_000): Promise<{ ok: boolean; output: string }> {
    return new Promise((done) => {
      // Killed as a tree on timeout (kill() on cmd leaves npm running -- see
      // live-follow / mcp.ts). A Mac runs it in its own process group, killed as a group.
      const win = process.platform === 'win32';
      const child = win
        ? spawn(file, [...args], { cwd: dir, windowsHide: true })
        : spawn(file, [...args], { cwd: dir, detached: true });
      let out = '';
      child.stdout.on('data', (d: Buffer) => (out += d.toString()));
      child.stderr.on('data', (d: Buffer) => (out += d.toString()));
      const timer = setTimeout(() => {
        if (child.pid === undefined) return;
        if (!win) {
          try {
            process.kill(-child.pid, 'SIGKILL');
          } catch (e) {
            // ESRCH: the group is already gone, which is the goal. Anything
            // else (EPERM) is said, and the direct child is still killed.
            if ((e as { code?: string }).code !== 'ESRCH') {
              console.log(`${file} ${args.join(' ')}: could not kill its process group: ${e instanceof Error ? e.message : String(e)}`);
              child.kill('SIGKILL');
            }
          }
          out += `\n(stopped at the ${Math.round(timeoutMs / 1000)} s time limit)`;
          return;
        }
        out += `\n(stopped at the ${Math.round(timeoutMs / 1000)} s time limit)`;
        const tk = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
        tk.on('error', () => child.kill());
      }, timeoutMs);
      child.on('error', (e) => {
        clearTimeout(timer);
        done({ ok: false, output: e.message });
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        done({ ok: code === 0, output: out });
      });
    });
  }

  /**
   * The new code is on disk; load it without anyone pressing a button.
   *
   * Measured 2026-09-26/27: merged fixes were "not live" until the owner
   * noticed and restarted, and a restart through the scheduled task left the
   * old process holding the port. Now the daemon ends itself with the code
   * run-daemon.ps1 answers by starting it again -- but only once no session
   * is running and no merge is in progress, so nobody's turn is cut off.
   * Returns the sentence for the merge's live line.
   */
  private planRestart(): string {
    const supervised = this.opts.restartWhenIdle ?? process.env['SENKA_SUPERVISED'] === 'runner';
    if (!supervised) return `restart Senka to load the new server code (it was not started by run-daemon.ps1, which would bring it back) ${RESTART_PENDING}`;
    if (this.restartTimer === undefined) {
      this.restartSince = new Date().toISOString();
      this.restartNoticeDue = Date.now() + (this.opts.restartNoticeMs ?? RESTART_NOTICE_MS);
      this.restartDeadline = Date.now() + (this.opts.restartDeadlineMs ?? RESTART_DEADLINE_MS);
      // Draining: the Copilot takes no new turn either (its heartbeat goes on, so messages wait for the new process).
      this.copilot?.stopClaiming();
      console.log(`restart: draining -- no new turns; goes when nothing runs, at the latest ${new Date(this.restartDeadline).toISOString()}`);
      this.restartTimer = setInterval(() => void this.restartLook(), this.opts.restartCheckMs ?? 15_000);
    }
    return `Senka restarts itself to load it as soon as nothing is running ${RESTART_PENDING}`;
  }

  /** One look at a waiting restart: it goes when nothing holds it; past the threshold the owner is told ONCE who does. */
  private async restartLook(): Promise<void> {
    // One look at a time: a slow disk must not stack them, nor exit twice.
    if (this.restartChecking) return;
    this.restartChecking = true;
    try {
      const holds = await this.restartHoldsReleased();
      // Closed, or already leaving, while the logs were read.
      if (this.restartTimer === undefined) return;
      const blockers = holdLines(holds, 'owner');
      if (blockers.length === 0) {
        clearInterval(this.restartTimer);
        this.restartTimer = undefined;
        console.log('restarting: nothing is running');
        void this.exitForRestart();
        return;
      }
      if (this.restartDeadline !== null && Date.now() >= this.restartDeadline) {
        clearInterval(this.restartTimer);
        this.restartTimer = undefined;
        // Written BEFORE the exit, atomically: the next start resumes exactly these, once.
        const cut = [...this.busy];
        const file = join(this.opts.stateRoot, RESUME_FILE);
        try {
          await writeFile(`${file}.tmp`, JSON.stringify({ at: new Date().toISOString(), sessions: cut }), 'utf8');
          await rename(`${file}.tmp`, file);
        } catch (e) {
          console.error(`restart: the sessions to resume were not saved (${String(e)}); they are closed as interrupted, not resumed`);
        }
        console.log(`restart: the ${Math.round((this.opts.restartDeadlineMs ?? RESTART_DEADLINE_MS) / 60_000)}-minute drain is over; restarting anyway, cutting off: ${blockers.join('; ')}; ${cut.length} session(s) resume after it`);
        void this.exitForRestart();
        return;
      }
      // Said now and then, never silent: a stuck session would otherwise
      // hold the restart forever with nobody knowing why.
      if (Date.now() - this.restartLoggedAt > 10 * 60_000) {
        this.restartLoggedAt = Date.now();
        console.log(`restart waiting since ${this.restartSince}: ${blockers.join('; ')}`);
      }
      if (this.restartNoticeDue !== null && Date.now() >= this.restartNoticeDue) {
        const noticeMs = this.opts.restartNoticeMs ?? RESTART_NOTICE_MS;
        // A push that reached no device is not "told": tried again after the same wait, not at every look.
        const due = (this.restartNoticeDue = Date.now() + noticeMs);
        const n = heldNotice(holds, noticeMs);
        console.log(`restart: telling the owner -- ${n.title}. ${blockers.join('; ')}`);
        void this.track(async () => {
          // sendMergePush says why a push failed. `due`: an answer that comes late must not silence the next wait.
          if ((await this.sendMergePush('restart-held', n.title, n.body)) && this.restartNoticeDue === due) this.restartNoticeDue = null;
        });
      }
    } catch (e) {
      // Not knowing what runs is never "nothing runs": said, and asked again at the next look.
      console.error(`restart: what is running could not be read -- ${String(e)}`);
    } finally {
      this.restartChecking = false;
    }
  }

  /**
   * The sessions a forced restart cut off (restartLook) go on by themselves,
   * exactly once: the file is renamed away BEFORE any turn starts, so a crash
   * from here on resumes nothing twice. Only a session whose turn startup
   * found cut off (closeInterrupted) is resumed -- one that had in fact ended is left alone.
   */
  private async resumeAfterRestart(): Promise<void> {
    const file = join(this.opts.stateRoot, RESUME_FILE);
    const taken = `${file}.taken`;
    try {
      await rename(file, taken);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') console.error(`restart resume: ${RESUME_FILE} could not be taken (${String(e)}); nothing is resumed`);
      return;
    }
    let ids: string[];
    try {
      ids = parseResume(await readFile(taken, 'utf8'));
    } catch (e) {
      console.error(`restart resume: ${RESUME_FILE} is unreadable (${String(e)}); nothing is resumed`);
      return;
    }
    const cut = new Set(this.interrupted);
    for (const id of ids) {
      if (!cut.has(id)) {
        console.log(`restart resume: session ${id.slice(0, 8)} was not left mid-turn; not resumed`);
        continue;
      }
      // Unreadable here only costs the attribution: send() reads the log itself and fails loudly if it must.
      const snap = await this.store.load(id).catch((e: unknown) => (console.error(`restart resume: session ${id.slice(0, 8)} log not read for its sender -- ${String(e)}`), null));
      const by = snap?.records.findLast((r): r is Extract<Record_, { t: 'user' }> => r.t === 'user' && r.midTurn !== true)?.by;
      console.log(`restart resume: session ${id.slice(0, 8)} goes on`);
      void this.send(id, RESUME_TEXT, undefined, by).catch((e: unknown) => console.error(`restart resume: session ${id.slice(0, 8)} did not go on -- ${String(e)}`));
    }
  }

  /** Messages held while Senka waits to restart, as last written to HELD_FILE. */
  private held: HeldMessage[] = [];
  /** The held file's writes, one after another: two at once would race on its .tmp. */
  private heldWrite: Promise<void> = Promise.resolve();

  /** Keep a message for the next start; rejects when it could not be written, and it is then not kept. */
  private holdForRestart(m: HeldMessage): Promise<void> {
    this.held.push(m);
    const file = join(this.opts.stateRoot, HELD_FILE);
    const write = this.heldWrite.then(async () => {
      await writeFile(`${file}.tmp`, JSON.stringify({ messages: this.held }), 'utf8');
      await rename(`${file}.tmp`, file);
    });
    this.heldWrite = write.catch(() => undefined);
    console.log(`restart held: a message for session ${m.session.slice(0, 8)} waits for the restart`);
    return write.catch((e: unknown) => {
      this.held = this.held.filter((x) => x !== m);
      console.error(`restart held: the message for session ${m.session.slice(0, 8)} could not be saved -- ${String(e)}`);
      throw new Error(`Senka is restarting and could not save your message (${String(e)}) -- nothing was sent; send it again when Senka is back`);
    });
  }

  /**
   * The messages held while the previous process waited to restart, each run
   * once: the file is renamed away BEFORE any turn starts, as the resume file is.
   */
  private async runHeldAfterRestart(): Promise<void> {
    const file = join(this.opts.stateRoot, HELD_FILE);
    const taken = `${file}.taken`;
    try {
      await rename(file, taken);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') console.error(`restart held: ${HELD_FILE} could not be taken (${String(e)}); its messages wait for the next start`);
      return;
    }
    let list: HeldMessage[];
    try {
      list = parseHeld(await readFile(taken, 'utf8'));
    } catch (e) {
      console.error(`restart held: ${HELD_FILE} is unreadable (${String(e)}); its messages are in ${taken}`);
      return;
    }
    for (const m of heldTurns(list)) {
      const id8 = m.session.slice(0, 8);
      console.log(`restart held: session ${id8} runs the message(s) sent while Senka waited to restart`);
      const effort = (HUB_EFFORTS as readonly unknown[]).includes(m.preferEffort) ? (m.preferEffort as Effort) : undefined;
      void this.send(m.session, m.text, m.prefer, m.by, m.images, undefined, undefined, undefined, undefined, undefined, undefined, m.preferModel, effort).catch(async (e: unknown) => {
        // Waiting for yet another restart: kept for that one -- unless it cannot be saved, then it goes in the log below.
        if (this.restartSince !== null && (await this.holdForRestart(m).then(() => true, () => false))) return;
        console.error(`restart held: session ${id8} did not run its held message -- ${String(e)}`);
        // Never lost without a word: the words go in the log, with why they did not run.
        const at = new Date().toISOString();
        await this.store
          .append(m.session, { t: 'user', at: m.at, text: m.text, ...(m.by !== undefined ? { by: m.by } : {}), ...(m.images !== undefined ? { images: m.images } : {}) })
          .then(() => this.store.append(m.session, { t: 'outcome', at, provider: '-', status: 'failed', report: `This message was sent while Senka waited to restart and did not start after it: ${String(e)} -- send it again` }))
          .catch((w: unknown) => console.error(`restart held: session ${id8}: the message is only in ${taken} -- ${String(w)}`));
      });
    }
  }

  /**
   * The one way this process ends for the launcher to start it again.
   *
   * Spawned MCP servers are this process's children; an exit that skips
   * close() leaks them on every restart (see close()), and the panel route
   * skipped it until 2026-09-28. The kill is WAITED for, at most
   * MCP_CLOSE_GRACE_MS: a taskkill still starting when its parent exits may
   * never run, and a hung one must not keep Senka from coming back.
   */
  private async exitForRestart(): Promise<void> {
    // Background processes do not survive a restart; killed here, not orphaned.
    const killed = await this.bg.shutdown().catch((e: unknown) => [`bg shutdown failed: ${String(e)}`]);
    if (killed.length > 0) console.log(`restart: background processes: ${killed.join('; ')}`);
    const mcp = this.mcp ?? this.opts.mcpRoster ?? null;
    this.mcp = null;
    if (mcp !== null && mcp !== undefined) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const capped = await Promise.race([
        mcp.close().then(() => 'closed' as const, (e: unknown) => `failed: ${String(e)}`),
        new Promise<'timed out'>((r) => (timer = setTimeout(() => r('timed out'), this.opts.mcpCloseGraceMs ?? MCP_CLOSE_GRACE_MS))),
      ]);
      clearTimeout(timer);
      if (capped !== 'closed') console.log(`restart: MCP servers did not close cleanly (${capped}); exiting anyway`);
    }
    // Browsers: asked to close; whatever is left is taskkilled by browser.ts's exit hook.
    await Promise.race([this.browsers.closeAll(), new Promise((r) => setTimeout(r, 5_000).unref())]);
    // Last, so a message held during the shutdown above is on disk too: it was answered "saved" only once written.
    await this.heldWrite;
    (this.opts.exitForRestart ?? (() => process.exit(RESTART_EXIT_CODE)))();
  }

  /**
   * The branch finished work merges into -- only when the repository DECLARES
   * it: a local `development`, or what `origin/HEAD` names.
   * integrationBranch's last resort is the branch checked out now: from a
   * session on `feat/x` that is `feat/x`, and a merge into it is "already up
   * to date", exit 0 -- a success for nothing. Nor a guessed 'development',
   * which in a repository without one is a branch nobody uses. Shared by the
   * merge button and submit_merge, so they cannot disagree.
   */
  private async declaredTarget(where: string): Promise<{ readonly target: string } | { readonly error: string }> {
    try {
      const integration = await integrationBranch(where);
      const declared = integration === 'development' || (integration !== null && integration === (await defaultBranch(where)));
      if (integration === null || !declared) {
        return { error: 'this repository declares no integration branch (no local development, no origin/HEAD), so there is nowhere defined to merge into -- ask the owner' };
      }
      return { target: integration };
    } catch (e) {
      return { error: `git did not answer: ${String(e)}` };
    }
  }

  /** The effects a merge job runs: git, mq.ps1, the resolver, the live folder. */
  private mergeDeps(): MergeDeps {
    // Git runs in the session's folder while it exists, else in the
    // repository's main checkout: a session ended after pressing Merge must
    // not strand its job (git in a missing folder fails as "spawn ENOENT").
    const at = (job: MergeJob) => (existsSync(job.where) ? job.where : job.root);
    return {
      branchTip: (job) => revParse(at(job), job.branch),
      isAncestor: (job, tip) => gitIsAncestor(at(job), tip, job.target),
      landedAsCopy: (job, tip) => landedAsCopy(at(job), tip, job.target),
      // measureBranch says "gone" only for git's own "no such ref" -- a git
      // that fails says unknown, which is not a deleted branch.
      branchGone: (job) => branchGone(at(job), job.branch, job.target),
      // Anything not into the declared integration branch is a promotion. An
      // undeclared repository throws, which the queue counts as a promotion.
      promotion: async (job) => {
        const d = await this.declaredTarget(at(job));
        if ('error' in d) throw new Error(d.error);
        return d.target !== job.target;
      },
      healPromotion: async (job, runNow) => {
        // A throw here reaches the job as "the backmerge could not run: ..." (merge-jobs.ts).
        const integration = await integrationBranch(at(job));
        if (integration === null || integration === job.target) return null;
        // A ticked branch: production + exactly the ticked work, through integration first (ship-heal.ts).
        if (isPartialShip(job.branch, integration)) {
          if (!(await gitIsAncestor(at(job), job.tip, integration))) return null;
          return healPartialShip({
            resolve: () => resolveConflict(this.resolverDeps(), job, 1),
            landInIntegration: async (branch) => {
              const queued = await this.enqueueMerge(job.sessionId, `ship it: ${job.target} + ${job.branch} → ${integration}`, job.root, branch, integration);
              return 'error' in queued ? queued : runNow(queued.id);
            },
            tipOf: (branch) => revParse(job.root, branch),
          });
        }
        // Integration already holds production: the conflict is real content, not a lag.
        if (await gitIsAncestor(at(job), job.target, integration)) return null;
        console.log(`merge ${job.id}: ${integration} lags ${job.target}; merging ${job.target} back before shipping again`);
        const queued = await this.queueBackmerge(job, integration);
        if ('error' in queued) return { why: `the backmerge was not queued: ${queued.error}` };
        const done = await runNow(queued.id);
        if (done?.state !== 'merged' && done?.state !== 'already-merged') {
          return { why: `the backmerge (job ${queued.id.slice(0, 8)}) did not land: ${done?.reason ?? done?.words ?? 'its job is gone'}` };
        }
        const tip = await revParse(job.root, integration);
        // Only the backmerge may be new on integration: anything else landed after Ship it was pressed and was not ticked.
        const since = await git(['rev-list', '--count', '--first-parent', `${job.tip}..${tip}`], job.root);
        if (since.code !== 0 || since.text.trim() !== '1') {
          return { why: `${integration} holds more than the backmerge since Ship it was pressed (${since.code !== 0 ? since.text : `${since.text.trim()} new commits`}); press Ship it again to choose` };
        }
        const name = `ship/${integration}-${tip.slice(0, 8)}`;
        const have = await git(['rev-parse', '--verify', '--quiet', `refs/heads/${name}`], job.root);
        if (have.code === 0 && have.text.trim() !== tip) return { why: `${name} already exists at another commit` };
        // --quiet: exit 1 with nothing said is "no such ref"; anything else is git failing.
        if (have.code !== 0 && have.code !== 1) return { why: `git could not read ${name} (exit ${have.code}): ${have.text}` };
        if (have.code === 1) {
          const made = await git(['branch', name, tip], job.root);
          if (made.code !== 0) return { why: `could not make ${name}: ${made.text}` };
        }
        return { branch: name, tip };
      },
      held: (job) => this.mergeHeldReason(job),
      // A guard that throws is said and lets the job run: a broken guard must not stop the queue.
      waitForRestart: async () =>
        this.queueGuard === null
          ? null
          : this.queueGuard.check().catch((e: unknown) => (guardLog(join(this.opts.stateRoot, 'queue-guard.log'), true)(`the check failed: ${String(e)}; the queue runs unguarded`), null)),
      preCheck: (job, tip) => mergePreCheck(at(job), job.target, tip),
      lockHolder: (job) => readLockHolder(at(job)),
      alert: (job, text) => {
        void this.track(() => this.sendMergePush(`m-lock-${job.id.slice(0, 8)}`, 'Merge lock is not right', `${job.title || job.branch} → ${job.target} -- ${text}`));
      },
      land: async (job, branch, opts) => {
        const force = opts?.force === true;
        if (this.opts.mqScriptPath === undefined) return { code: REFUSED_MERGE, output: 'this machine has no mq.ps1 configured' };
        const where = at(job);
        const target = job.target;
        // A repository with its own orchestrator (Stvorio) merges from the
        // BRANCH's folder: request takes the lock there, merge uses it there,
        // and the orchestrator builds its own merge folder. Its integration
        // folder is never touched -- the orchestrator refuses to run on it.
        const orchestrated = await hasOrchestrator(where, this.opts.mqScriptPath);
        if (typeof orchestrated === 'object') return { code: REFUSED_MERGE, output: orchestrated.error };
        if (orchestrated) {
          // The branch's own folder, never the fallback: the main checkout
          // holds the integration branch, which the orchestrator refuses.
          if (!existsSync(job.where)) {
            return { code: REFUSED_MERGE, output: `the session's folder ${job.where} is gone; the orchestrator merges from the branch's own folder` };
          }
          // The repository's own queue (jobq) may already hold this branch --
          // submitted before 2026-10-02, or by a session outside Senka. Two
          // orchestrators on one branch share one folder and so one lock; that
          // wrecked a live merge mid-proof. Its turn comes first: wait (11).
          const theirs = await listJobs({ scriptPath: '', repoDir: job.where });
          const held = theirs.jobs.find((q) => q.branch === branch && (q.state === 'queued' || q.state === 'claimed'));
          if (held !== undefined) return { code: 11, output: `the repository's own queue already holds ${branch} (${held.id}, ${held.status}); waiting for it` };
          if (theirs.error !== undefined && theirs.jobs.length === 0) return { code: REFUSED_MERGE, output: `could not check the repository's own queue for ${branch}: ${theirs.error}` };
          const m = await mergeThroughOrchestrator(this.opts.mqScriptPath, job.where, branch, target, undefined, force);
          return m.ok ? { code: 0, output: m.output } : { code: m.exitCode, output: m.output };
        }
        // Asked at landing time, like every guard: a folder can take the
        // branch between the enqueue and this moment.
        const into = await worktreeOn(where, target);
        const guard = this.liveGuard(into, target);
        if (guard !== null) return { code: REFUSED_MERGE, output: guard };
        const m = await mergeWithMq(this.opts.mqScriptPath, into ?? where, branch, target, undefined, force);
        return m.ok ? { code: 0, output: m.output } : { code: m.exitCode, output: m.output };
      },
      resolve: async (job, n, signal) => {
        const prod = await productionBranch(at(job), job.target).catch((e: unknown) => {
          console.warn(`merge: could not identify the production branch for ${job.branch} -> ${job.target}; using the reviewed resolver: ${String(e)}`);
          return null;
        });
        const targetWins = typeof prod === 'string' && isProductionBackmerge(job.branch, job.target, prod);
        return resolveConflict(this.resolverDeps(), job, n, signal, targetWins ? { conflict: 'target' } : undefined);
      },
      returnToSession: async (job, task) => {
        if ((await this.store.load(job.sessionId)) === null) return false;
        const text =
          `[Merge queue returned a reviewer item to this session]\n${task}\n\n` +
          'Fix it on this branch, run the repository proof, commit the named files, and submit_merge again. This is the author session\'s work, not an owner decision.';
        await this.enqueue(job.sessionId, text, 'merge queue', undefined);
        this.flushInbox(job.sessionId);
        return true;
      },
      fixRed: (job, n, red, signal, from) => fixRedIntegration(this.resolverDeps(), job, n, red, signal, from),
      adoptLanded: async (job, landed) => {
        // A running turn's files are not moved under it; its next merge resolves again.
        if (this.busy.has(job.sessionId)) return `${job.branch} not brought up to the resolution: its session was working`;
        const where = at(job);
        return adoptLanded(where, await worktreeOn(where, job.branch), job.branch, job.tip, await revParse(where, landed));
      },
      cleanupLeftovers: async (job) => {
        const problems: string[] = [];
        // Conflict copies are 1..3, red-fix copies RED_FIX_BASE+1..+MAX_RED_FIXES.
        const ns = [1, 2, 3, ...Array.from({ length: MAX_RED_FIXES }, (_, i) => RED_FIX_BASE + i + 1)];
        for (const n of ns) {
          const left = await closeResolution(job.root, resolutionDir(job.root, job.id, n), resolvedBranch(job.branch, job.id, n));
          if (left !== null) problems.push(left);
        }
        return problems.length === 0 ? null : problems.join('; ');
      },
      // The live daemon follows the PRODUCTION branch only. With an integration
      // branch (development) every merge used to move the running system onto
      // code nobody had shipped, and a merge could restart the tool running it.
      // Now it moves when development is promoted to main (ship it), not before.
      after: async (job) => {
        const prod = await productionBranch(at(job), job.target).catch(() => null);
        // An automatic production -> integration backmerge never moves the live
        // folder. It only closes the ancestry split made by a selective ship.
        if (typeof prod === 'string' && isProductionBackmerge(job.branch, job.target, prod)) {
          const pushed = await this.pushBackmergedIntegration(job, at(job)).catch((e: unknown) => `${job.target} NOT pushed after backmerge: ${String(e)}`);
          this.productionTruth.shipped();
          // Pushed first: the folder removed here is the one the merge ran from.
          const left = await removeLandedBackmerges(job.root, prod, job.target).catch((e: unknown) => String(e));
          return [pushed, `live folder stays on ${prod}`, left === null ? null : `backmerge leftovers: ${left}`].filter((l): l is string => l !== null).join('; ');
        }
        // 'none' = this repository merges straight into its production branch.
        if (typeof prod === 'string' && prod !== 'none' && prod !== job.target) {
          return `live folder stays on ${prod}; it follows ${job.target} only when that is shipped`;
        }
        // A promotion in a repository with no queue of its own is pushed
        // here, BEFORE the live folder moves (and Senka plans its restart).
        const pushed = await this.pushShipped(job, at(job)).catch((e: unknown) => `push after the merge FAILED: ${String(e)}`);
        // The rail's "in dev" marks are re-asked now, not up to 15 min later.
        this.productionTruth.shipped();
        const live = await this.followLive(at(job), job.target);
        let backmerge: string | null = null;
        const integration = await integrationBranch(at(job)).catch((e: unknown) => {
          backmerge = `backmerge NOT checked: the integration branch could not be read (${String(e)})`;
          return null;
        });
        if (integration !== null && integration !== job.target && isPartialShip(job.branch, integration)) {
          const queued = await this.queueBackmerge(job, integration);
          backmerge = 'error' in queued ? `backmerge NOT queued: ${queued.error}` : `backmerge queued as ${queued.id}`;
        }
        const lines = [pushed, live, backmerge].filter((l): l is string => l !== null);
        return lines.length === 0 ? null : lines.join('; ');
      },
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      now: () => new Date(),
    };
  }

  /** The model, proof and review steps of resolving a conflict. */
  private resolverDeps(): ResolverDeps {
    // A strong model, the vendor's own hard rung: combining two intents is
    // judgement work, and a wrong combination costs more than the tokens.
    // The house fixer first (merge-resolver.ts resolverWorker); a vendor that
    // ran out of steps on this merge is passed over while another is up; with
    // none other, the same one continues from what is on disk.
    const pickWorker = (avoid: readonly string[] = []) => {
      const up = this.router.eligible([]);
      const id = resolverWorker(up.map((p) => p.id), avoid);
      const base = up.find((p) => p.id === id);
      if (base === undefined) return null;
      const tuning = this.tunerFor('hard')(base.id);
      return tuning != null && base.at !== undefined ? base.at(tuning) : base;
    };
    let workerId: string | undefined;
    return {
      repoRoot: async (job) => job.root,
      edit: async (dir, task, signal, avoid) => {
        const worker = pickWorker(avoid);
        if (worker === null) return { unavailable: 'no provider is up' };
        workerId = worker.id;
        const touched: string[] = [];
        const r = await delegate({
          provider: worker,
          ctx: { workDir: dir, scope: [], reviewWrites: false, autoApprove: true, hooks: this.hooks },
          system: this.opts.system,
          task,
          // edit too: a fix inside a 10,000-line file cannot be one whole-file write.
          allowEdit: true,
          // A writer's budget: without it delegate() gives the read-only 12.
          maxSteps: RESOLVER_MAX_STEPS,
          onTouched: (paths) => touched.push(...paths),
          // The job's deadline stops the model between steps.
          shouldStop: () => signal?.aborted === true,
        });
        if (r.usage !== undefined) this.ledger.add('merge-resolver', priceOf(r.usage.model, r.usage, worker.id));
        // delegate() does not throw on a provider failure; it answers with
        // this text. That is an outage, not an attempt at the merge -- except
        // running out of steps, which IS an attempt: the model worked, and
        // what it wrote is on disk for the next one to finish.
        const said = r.report.trim();
        // The job's own deadline stopped it: said as that, not as an outage.
        if (signal?.aborted === true) return { unavailable: 'stopped: the merge job ran past its deadline' };
        if (/^\[the sub-task ended as "exhausted"/.test(said)) return { exhausted: said, by: worker.id, touched };
        if (/^\[the sub-task (could not run|ended as)/.test(said)) return { unavailable: said };
        return { report: r.report, touched };
      },
      proof: async (dir) => {
        // CI=1 as mq.ps1 sets it: the same check mq will run, and vitest never
        // writes a snapshot into a test file behind the fixer's screening.
        // PROOF_FULL=1: a repository whose commit proof runs only related tests
        // (Stvorio, 2026-10-06) runs its whole suite here -- a fix must be proven
        // against everything mq.ps1 will run, not only what it touched.
        const p = await runProof({ workDir: dir, env: { CI: '1', PROOF_FULL: '1' } });
        if (p.kind === 'pass') return { ok: true };
        if (p.kind === 'unavailable') return { ok: false, why: `unavailable: ${p.why}`, output: '' };
        return { ok: false, why: `exit ${p.exitCode}`, output: p.output };
      },
      install: (dir) => this.npmCi(dir),
      // A red BUILD is only fixed when the fixer can see it go green: the proof
      // alone never runs the bundle (silent-failure-hunter H2, 2026-10-06).
      build: (dir) => this.npmRun(dir, ['run', 'build']),
      // As the tests' own headers run them: Windows PowerShell, one file each.
      // Elsewhere absent, and the reviewer is told they did not run.
      ...(process.platform === 'win32'
        ? { scriptTest: (dir: string, test: string) => this.treeRun(dir, 'powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(dir, test)], 5 * 60_000) }
        : {}),
      verdicts: mergeVerdicts(join(this.opts.stateRoot, 'merge-verdicts.json')),
      review: async (job, diff, files, task) => {
        const others = excludeWorker(this.supervisorPicks(), workerId);
        // "Another vendor" is the point of this review: a model approving its
        // own merge is no second opinion, so it is refused, not passed off.
        if (others.sameVendor || others.picks.length === 0) return { error: 'no reviewer from a different vendor than the resolving model is available' };
        const r = await askSupervisor(
          others.picks,
          reviewPrompt({
            task: task ?? `Resolve a merge conflict between ${job.branch} and ${job.target} so that BOTH sides' changes survive. Check that neither side's behaviour was dropped, nothing unrelated changed, and no test was weakened. The report shows the script tests run on the merged files, each side's own change from the common ancestor, and the result against each side.`,
            klass: 'hard',
            direction: null,
            report: `Exactly what will be committed:\n${diff}`,
            files,
            added: 0,
            removed: 0,
            proof: 'pass',
            round: 1,
          }),
          REVIEW_VERDICTS,
        );
        if (!r.ok) return { error: r.why };
        return r.asked.verdict === 'PASS' ? { pass: true } : { pass: false, items: r.asked.body };
      },
    };
  }

  /**
   * Put a merge in the queue: the one entry point for the panel's button and
   * a session's submit_merge. The tip is read now -- later commits need a new
   * press -- and the same tip twice is the same job.
   */
  private async enqueueMerge(sessionId: string, title: string, given: string, branch: string, target: string): Promise<MergeJob | { error: string }> {
    // The folder that HOLDS the branch, read now -- not a folder a caller
    // captured earlier. A turn builds its submit_merge route at turn start;
    // Senka moves the session into its own worktree at the first write,
    // mid-turn, so that route still named the shared checkout -- which holds
    // the integration branch, and the orchestrator refuses to run there (exit
    // 40). "Try again" then copied the same folder from the failed job.
    // Measured 2026-10-05: wip/session-2aa13bb4 -> development refused three
    // times, its work committed in its worktree. The orchestrator's lock
    // belongs to the folder it merges from, so that folder must hold the branch.
    let holder: string | null;
    try {
      holder = await worktreeOn(given, branch);
    } catch (e) {
      return { error: `git could not say which folder holds ${branch}: ${String((e as Error).message ?? e)}` };
    }
    const where = holder ?? given;
    if (holder !== null && resolve(holder) !== resolve(given)) {
      console.log(`merge: ${branch} is checked out in ${holder}, not ${given}; merging from there`);
    }
    const id = await repoIdentity(where);
    if (!('repo' in id)) return { error: 'error' in id ? `git did not answer: ${id.error}` : `${where} is not in a repository` };
    let tip: string;
    let root: string | null;
    try {
      tip = await revParse(where, branch);
      root = await repoRoot(where);
    } catch (e) {
      return { error: String((e as Error).message) };
    }
    if (root === null) return { error: `${where} is not in a repository` };
    const endings = await lineEndingRewrite(where, target, branch);
    if (endings !== null) return { error: lineEndingRewriteMessage(endings) };
    const prod = await productionBranch(where, target).catch((e: unknown) => ({ error: String(e) }));
    if (typeof prod === 'string' && prod !== 'none' && prod !== target && !isProductionBackmerge(branch, target, prod)) {
      const carried = await builtOnProduction(where, branch, target, prod);
      // git failing here is said and the merge goes on as before: this check only prevents a known conflict.
      if (gitFailed(carried)) console.log(`merge: could not check whether ${branch} is built on ${prod}: ${carried.error}`);
      else if (carried.length > 0) {
        return {
          error:
            `${branch} is built on ${prod}, not ${target}: it would carry ${carried.length} commit(s) of ${prod} that ${target} does not have ` +
            `(${carried.slice(0, 3).join('; ')}${carried.length > 3 ? '; ...' : ''}), and that merge stops on conflicts outside this work. Nothing was queued. ` +
            `If this branch was made for ${prod}, it does not go through this queue: ${prod} is promoted only by the owner's Ship it. ` +
            `If it is work for ${target}, make a new branch from ${target}, cherry-pick only this work's own commits onto it (git log --no-merges ${branch} ^${prod}), and merge that branch.`,
        };
      }
    }
    try {
      return await this.merges.enqueue({ repo: id.repo, root, where, sessionId, title, branch, tip, target });
    } catch (e) {
      return { error: `the merge could not be queued: ${String((e as Error).message ?? e)}` };
    }
  }

  private async mqRouteFor(
    snap: { workDir: string; movedTo?: { dir: string } },
    sessionId?: string,
    title = '',
  ): Promise<MqFallback | null> {
    if (this.opts.mqScriptPath === undefined) return null;
    const where = snap.movedTo?.dir ?? snap.workDir;
    try {
      const declared = await this.declaredTarget(where);
      if ('error' in declared) return declared;
      const integration = declared.target;
      const into = await worktreeOn(where, integration);
      const guard = this.liveGuard(into, integration);
      if (guard !== null) return { error: guard };
      return {
        script: this.opts.mqScriptPath,
        dir: into ?? where,
        target: integration,
        // Asked again right before the merge: the route is built when the
        // turn starts, and a folder can take the branch in between (a checkout
        // in another terminal) -- the guard must see the folder mq.ps1 will.
        prepare: async () => {
          const now = await worktreeOn(where, integration);
          const refusal = this.liveGuard(now, integration);
          return refusal !== null ? { error: refusal } : { dir: now ?? where };
        },
        after: () => this.followLive(where, integration),
        ...(sessionId !== undefined
          ? {
              enqueue: async (branch: string) => {
                // The model's own merge request (submit_merge) is not the
                // owner's hand: while the supervisor holds this session's work
                // it is refused, with the reason the model can pass on. A job
                // made here would be newer than the hold, and the queue would
                // land it as the owner's (TODO -351).
                const snap = await this.store.load(sessionId);
                const held = snap === null ? null : mergeHold(snap);
                if (held !== null) {
                  return {
                    error:
                      held.status === 'rejected'
                        ? 'not queued: the supervisor rejected this work and the owner has not accepted it; only the owner can merge it now (Accept, or the merge button)'
                        : 'not queued: the supervisor asked for fixes that are not answered yet; answer them so a review passes, or the owner merges it by hand',
                  };
                }
                const job = await this.enqueueMerge(sessionId, title || branch, where, branch, integration);
                return 'error' in job ? job : { id: job.id, words: job.words };
              },
            }
          : {}),
      };
    } catch (e) {
      return { error: `git did not answer: ${String(e)}` };
    }
  }

  /**
   * `repoRoot`, remembered per folder: which repository a folder belongs to
   * does not change while it exists, and asking git on every turn puts a
   * process launch in front of the model. Only a FOUND root is kept: a git
   * failure, or a folder that is not a repository yet, is asked again.
   */
  private readonly roots = new Map<string, string>();
  private async rootOf(dir: string): Promise<string | null> {
    const key = resolve(dir).toLowerCase();
    const known = this.roots.get(key);
    if (known !== undefined) return known;
    const root = await repoRoot(dir);
    if (root !== null) this.roots.set(key, root);
    return root;
  }

  /**
   * `checkoutTop`, remembered per folder the same way and for the same reason
   * as `rootOf`: a folder's checkout does not move while it exists, and it was
   * asked on EVERY turn, ahead of the model. Only a found top is kept.
   */
  private readonly tops = new Map<string, string>();
  private async topOf(dir: string): Promise<string | null> {
    const key = resolve(dir).toLowerCase();
    const known = this.tops.get(key);
    if (known !== undefined) return known;
    const top = await checkoutTop(dir);
    if (top !== null) this.tops.set(key, top);
    return top;
  }

  /**
   * The memory folder of the repository this session works in:
   * `~/.claude/projects/<its path, as Claude Code spells it>/memory`.
   *
   * Claude Code names the folder by replacing every non-alphanumeric character
   * of the path with `-`, keeping the drive letter's case as it was typed --
   * both `c--Users-...` and `C--Users-...` exist on this machine. Whichever
   * already exists wins; otherwise the lower-case form, which is what the
   * editor writes.
   */
  private async memoryDirFor(snap: { workDir: string; movedTo?: { dir: string } }): Promise<string | undefined> {
    const projects = this.opts.claudeProjectsDir;
    if (projects === undefined) return this.opts.knowledge?.memoryDir;
    // A Copilot session's memories are the product's (plan item 1.4), the same
    // folder the context worker reads for it (context-engine.ts memoryDirFor):
    // whatever is ever written for such a session lands there, never in the
    // memory of a repository its work folder happens to sit inside.
    if (isCopilotWorkDir(this.opts.stateRoot, snap.workDir)) return join(projects, copilotMemorySlug(this.opts.copilotBridge?.names.product), 'memory');
    // Git failing costs this turn its memories, never the turn itself -- and
    // it is SAID, on the daemon's log, rather than looking like none exist.
    const root = await this.rootOf(repoFolder(snap)).catch((e: unknown) => {
      console.error(`memories not loaded for ${snap.workDir}: ${String(e)}`);
      return null;
    });
    if (root === null) return this.opts.knowledge?.memoryDir;
    const slug = root.replace(/[^a-zA-Z0-9]/g, '-');
    const forms = [slug.charAt(0).toLowerCase() + slug.slice(1), slug.charAt(0).toUpperCase() + slug.slice(1)];
    for (const f of forms) {
      const dir = join(projects, f, 'memory');
      // Only absence moves on to the next spelling; any other error is real.
      const isDir = await stat(dir).then(
        (s) => s.isDirectory(),
        (e: NodeJS.ErrnoException) => {
          if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return false;
          throw e;
        },
      );
      if (isDir) return dir;
    }
    return join(projects, forms[0] ?? slug, 'memory');
  }

  /**
   * "Ship only this": the ref holding one waiting branch's own commits,
   * cherry-picked onto the production branch -- what it carries from other
   * waiting branches stays. Shared by both ship paths: Senka's own merges
   * (shipThroughMerges) and a repository's own queue (merge-routes.ts).
   * asTicked: they would not apply, so the ref is the branch as integrated.
   */
  private async shipOnlyRef(
    root: string,
    branches: readonly string[],
    plan: { readonly production: string; readonly waiting: readonly WaitingMerge[] },
    packageBranches?: readonly string[],
  ): Promise<
    | { readonly ok: true; readonly asTicked: boolean; readonly ref: { readonly name: string; readonly at: string; readonly title: string } }
    | { readonly ok: false; readonly error: string }
    | { readonly ok: false; readonly needsShipPackage: true; readonly packagePlan: ShipOnlyPackagePlan; readonly error: string }
  > {
    const run = gitRunner(root);
    // "Ship only this": the branch's own commits, cherry-picked onto the
    // production branch -- what it carries from other waiting branches stays.
    const b = branches[0];
    const row = branches.length === 1 ? plan.waiting.filter((w) => w.branch === b).sort((x, y) => Date.parse(y.at) - Date.parse(x.at))[0] : undefined;
    if (b === undefined || row === undefined) return { ok: false, error: 'ship only this needs exactly one waiting branch -- nothing was shipped' };
    const commits = await ownCommits(root, plan.production, row, plan.waiting);
    if (commits === null) return { ok: false, error: `could not list the commits of ${b} -- nothing was shipped` };
    if (commits.length === 0) return { ok: false, error: `${b} has no commits of its own that production lacks -- nothing was shipped` };
    const slug = b.replace(/[^A-Za-z0-9._-]+/g, '-');
    const name = `ship/only-${slug}-${row.tip.slice(0, 8)}`;
    const have = await run(['rev-parse', '--verify', '--quiet', `refs/heads/${name}`]);
    if (have.code !== 0 && have.code !== 1) return { ok: false, error: `git could not read ${name} (exit ${have.code}): ${have.out} -- nothing was shipped` };
    if (have.code === 0 && packageBranches !== undefined) return { ok: false, error: `${name} already exists; refresh the Ship it card before approving a package -- nothing was shipped` };
    let at = have.out;
    let asTicked = false;
    let packaged: ShipOnlyPackagePlan | null = null;
    if (have.code === 1) {
      const tmp = join(tmpdir(), `senka-ship-only-${randomUUID().slice(0, 8)}`);
      const add = await run(['worktree', 'add', '--detach', tmp, plan.production]);
      if (add.code !== 0) return { ok: false, error: `could not make a scratch copy of ${plan.production}: ${add.out} -- nothing was shipped` };
      const inTmp = gitRunner(tmp);
      try {
        const landings = plan.waiting.filter((w) => w.branch === b).length;
        const applied = await applyShipOnly(tmp, commits, landings === 1 ? row.merge : null);
        if (!applied.ok) {
          const proposal = await applyShipOnlyPackage(tmp, plan.production, row, plan.waiting);
          if (!proposal.ok) {
            // Not a stop: with no verified package the branch ships as a ticked branch, and its conflict heals through integration (ship-heal.ts).
            console.log(`ship only: ${name} could not be applied on ${plan.production} (${applied.error}; package check: ${proposal.error}); shipping it as a ticked branch`);
            asTicked = true;
          } else if (JSON.stringify(packageBranches) !== JSON.stringify(proposal.plan.branches)) {
            return {
              ok: false,
              needsShipPackage: true,
              packagePlan: proposal.plan,
              error: `${b} depends on ${proposal.plan.branches.length - 1} other unpublished work item${proposal.plan.branches.length === 2 ? '' : 's'}; nothing was shipped`,
            };
          } else {
            packaged = proposal.plan;
          }
        }
        if (!asTicked) {
          const head = await inTmp(['rev-parse', 'HEAD']);
          if (head.code !== 0) return { ok: false, error: `could not read the result: ${head.out} -- nothing was shipped` };
          at = head.out;
          const made = await run(['branch', name, at]);
          if (made.code !== 0) return { ok: false, error: `could not make ${name}: ${made.out} -- nothing was shipped` };
        }
      } finally {
        await run(['worktree', 'remove', '--force', tmp]);
      }
    }
    if (asTicked) return { ok: true, asTicked: true, ref: { name: `ship/${slug}-${row.tip.slice(0, 8)}`, at: row.tip, title: `ship it: ${b} → ${plan.production}` } };
    const packed = packaged?.branches ?? packageBranches;
    return {
      ok: true,
      asTicked: false,
      ref: {
        name,
        at,
        title: packed === undefined
          ? `ship only: ${b} (${commits.length} commit${commits.length === 1 ? '' : 's'}) → ${plan.production}`
          : `ship package: ${packed.join(' + ')} → ${plan.production}`,
      },
    };
  }

  /**
   * Ship it where the repository keeps no queue of its own (Senka itself):
   * the owner's ticks become merge jobs into the production branch.
   *
   * Every ticked branch is promoted at the tip development INTEGRATED (the
   * merge's second parent), through a `ship/` ref made for it -- never the
   * live branch ref, which may have moved on past what was integrated. When
   * the owner ticked EVERYTHING waiting, one job promotes the integration
   * branch's own tip: "ship it" then means what he asked for on 2026-10-11,
   * "poravnaj development sa mainom". The production branch is pushed when the
   * job lands (`pushShipped`), and the live folder follows it as before.
   */
  private async shipThroughMerges(
    sessionId: string,
    snap: SessionSnapshot,
    root: string,
    branches: readonly string[],
    plan: { readonly integration: string; readonly production: string; readonly waiting: readonly WaitingMerge[] },
    only = false,
    packageBranches?: readonly string[],
  ): Promise<
    | { readonly ok: true; readonly jobIds: readonly string[] }
    | { readonly ok: false; readonly error: string }
    | { readonly ok: false; readonly needsShipPackage: true; readonly packagePlan: ShipOnlyPackagePlan; readonly error: string }
  > {
    const run = gitRunner(root);
    const names = new Set(plan.waiting.map((w) => w.branch));
    const everything = !only && [...names].every((n) => branches.includes(n));
    const affected = new Set(everything ? names : [...branches, ...(only ? [] : plan.waiting.filter((w) => branches.includes(w.branch)).flatMap((w) => w.carries))]);
    const held = await this.shipHeldBy(root, affected);
    if (held !== null) return { ok: false, error: held };
    const refs: { name: string; at: string; title: string }[] = [];
    if (only) {
      const made = await this.shipOnlyRef(root, branches, plan, packageBranches);
      if (!made.ok) return made;
      refs.push(made.ref);
    } else if (everything) {
      const tip = await run(['rev-parse', '--verify', `refs/heads/${plan.integration}`]);
      if (tip.code !== 0) return { ok: false, error: `could not read ${plan.integration}: ${tip.out}` };
      refs.push({ name: `ship/${plan.integration}-${tip.out.slice(0, 8)}`, at: tip.out, title: `ship it: ${plan.integration} → ${plan.production}` });
    } else {
      for (const b of branches) {
        const row = plan.waiting.filter((w) => w.branch === b).sort((x, y) => Date.parse(y.at) - Date.parse(x.at))[0];
        if (row === undefined) return { ok: false, error: `${b} is not waiting in ${plan.integration} -- nothing was shipped` };
        const slug = b.replace(/[^A-Za-z0-9._-]+/g, '-');
        refs.push({ name: `ship/${slug}-${row.tip.slice(0, 8)}`, at: row.tip, title: `ship it: ${b} → ${plan.production}` });
      }
    }
    // Every ref first, then every job: a ref that cannot be made ships nothing.
    for (const r of refs) {
      const have = await run(['rev-parse', '--verify', '--quiet', `refs/heads/${r.name}`]);
      if (have.code === 0) {
        if (have.out !== r.at) return { ok: false, error: `${r.name} already exists at another commit -- nothing was shipped` };
        continue;
      }
      // --quiet: exit 1 with nothing said is "no such ref"; anything else is git failing.
      if (have.code !== 1) return { ok: false, error: `git could not read ${r.name} (exit ${have.code}): ${have.out} -- nothing was shipped` };
      const made = await run(['branch', r.name, r.at]);
      if (made.code !== 0) return { ok: false, error: `could not make ${r.name}: ${made.out} -- nothing was shipped` };
    }
    const where = snap.movedTo?.dir ?? snap.workDir;
    const ids: string[] = [];
    for (const r of refs) {
      const job = await this.enqueueMerge(sessionId, r.title, existsSync(where) ? where : root, r.name, plan.production);
      if ('error' in job) return { ok: false, error: `${r.name}: ${job.error}${ids.length > 0 ? ` (already queued: ${ids.join(', ')})` : ''}` };
      if (job.target !== plan.production) {
        return { ok: false, error: `${r.name} is already in the queue into ${job.target} (job ${job.id}), not ${plan.production}` };
      }
      ids.push(job.id);
    }
    return { ok: true, jobIds: ids };
  }

  /** Queue production back into integration after a partial ship, or before a ship it blocks. */
  private async queueBackmerge(job: MergeJob, integration: string): Promise<MergeJob | { error: string }> {
    // Its own branch and folder: queued as `main` it ran in the folder holding main, which the orchestrator refuses.
    const from = await prepareBackmerge(job.root, job.target);
    if ('error' in from) return from;
    return this.enqueueMerge(job.sessionId, `backmerge: ${job.target} → ${integration}`, from.dir, from.branch, integration);
  }

  /** Push the integration ref after a production backmerge closes a selective ship's split. */
  private async pushBackmergedIntegration(job: MergeJob, dir: string): Promise<string | null> {
    const q = await this.queueFor({ workDir: dir });
    if (q !== null) return null;
    const remotes = await git(['remote'], dir);
    if (remotes.code !== 0) return `${job.target} NOT pushed: git could not list remotes (${remotes.text.trim()})`;
    if (!remotes.text.split(/\s+/).includes('origin')) return `${job.target} NOT pushed: this repository has no origin remote`;
    const pushed = await git(['push', 'origin', `refs/heads/${job.target}:refs/heads/${job.target}`], dir);
    if (pushed.code !== 0) return `${job.target} NOT pushed after backmerge: ${pushed.text.trim().split('\n').slice(-3).join(' | ').slice(0, 400)}`;
    return `${job.target} pushed to origin after backmerge`;
  }

  /**
   * After a promotion lands in a repository with no queue of its own: push the
   * production branch, and the integration branch beside it, to `origin`.
   *
   * Only then is it shipped -- the owner's definition (2026-10-11): ship it is
   * "pošalji na main, pošalji na GitHub". Never forced: a rejected push is
   * said on the job, and nothing is overwritten. Null when this merge was not
   * a promotion, or the repository has its own queue (that queue's chain
   * pushes), or no `origin` exists.
   */
  /**
   * Ship it, last step where the repository runs a team hub (scripts/hub-deploy.sh):
   * the hub is a separate program on the server, and nothing moved it -- it
   * ran a 3 November model list a week later and refused Fable 5.2
   * (2026-11-11). Backgrounded: the script waits for the hub's running turns to
   * end before it restarts it. The script's own exit code is the verdict, and
   * it only exits 0 once /health reports the new code. Every outcome is said.
   */
  private async refreshHub(job: MergeJob, dir: string): Promise<void> {
    const bash = findBash();
    const say = async (ok: boolean, text: string) => {
      console.log(`ship it: hub refresh after ${job.id}: ${text}`);
      if (job.sessionId !== 'external') await this.tellSession(job.sessionId, ok ? 'merge-landed' : 'merge-failed', text);
      if (!ok) await this.sendMergePush(`m-hub-${job.id.slice(0, 8)}`, 'Ship it: team hub NOT refreshed', text);
    };
    if (bash === null) return void (await say(false, `the team hub was NOT refreshed: no bash on this computer to run scripts/hub-deploy.sh`));
    const r = await new Promise<{ code: number; out: string }>((done) => {
      const c = spawn(bash, ['scripts/hub-deploy.sh'], { cwd: dir, windowsHide: true, env: { ...process.env, HUB_REF: `refs/heads/${job.target}` } });
      let out = '';
      c.stdout.on('data', (d: Buffer) => (out += d.toString()));
      c.stderr.on('data', (d: Buffer) => (out += d.toString()));
      // 45 min: the script itself gives up waiting for running turns at 30.
      const timer = setTimeout(() => c.kill(), 45 * 60_000);
      c.on('error', (e) => done({ code: -1, out: e.message }));
      c.on('close', (code) => {
        clearTimeout(timer);
        done({ code: code ?? -1, out: out.trim() });
      });
    });
    const last = r.out.split(/\r?\n/).filter((l) => l.trim() !== '').slice(-3).join(' | ').slice(0, 400);
    await say(r.code === 0, r.code === 0 ? `Team hub refreshed onto ${job.target}: ${last}` : `the team hub was NOT refreshed (exit ${r.code}): ${last}`);
  }

  /**
   * Ship it, after the private push, in a repository that names a public copy
   * (config/public-copy.json): src/public-copy.ts --push, the one tool that
   * makes and checks that copy. Its exit code is the verdict -- a secret, a
   * personal detail the public repository does not show yet, or a refused push
   * is exit 1 and is said; null when the repository names no public copy.
   */
  private async publishPublicCopy(job: MergeJob, dir: string): Promise<{ ok: boolean; said: string } | null> {
    let url: string | null;
    try {
      url = publicCopyUrl(dir);
    } catch (e) {
      return { ok: false, said: `the public copy was NOT published: ${String(e)}` };
    }
    if (url === null) return null;
    const r = await new Promise<{ code: number; out: string }>((done) => {
      const c = spawn(process.execPath, ['--experimental-strip-types', join('src', 'public-copy.ts'), '--ref', `refs/heads/${job.target}`, '--push', url], { cwd: dir, windowsHide: true });
      let out = '';
      c.stdout.on('data', (d: Buffer) => (out += d.toString()));
      c.stderr.on('data', (d: Buffer) => (out += d.toString()));
      const timer = setTimeout(() => c.kill(), 10 * 60_000);
      c.on('error', (e) => done({ code: -1, out: e.message }));
      c.on('close', (code) => {
        clearTimeout(timer);
        done({ code: code ?? -1, out: out.trim() });
      });
    });
    const v = pushVerdict(r.code, r.out);
    console.log(`ship it: public copy after ${job.id}: exit ${r.code}: ${v.said}`);
    return v;
  }

  private async pushShipped(job: MergeJob, dir: string): Promise<string | null> {
    // Every "could not tell" is SAID on the job: a ship that silently skipped
    // its push would read as shipped while GitHub still held the old main.
    const notTold = (what: string, e: unknown) => `${job.target} NOT pushed: could not tell ${what} (${String(e)})`;
    let integration: string | null;
    try {
      integration = await integrationBranch(dir);
    } catch (e) {
      return notTold('the integration branch', e);
    }
    if (integration === null || integration === job.target) return null;
    const prod = await productionBranch(dir, integration).catch((e: unknown) => ({ error: String(e) }));
    if (gitFailed(prod)) return notTold('the production branch', prod.error);
    if (prod !== job.target) return null;
    let q: JobqConfig | null;
    try {
      q = await this.queueFor({ workDir: dir });
    } catch (e) {
      return notTold('whether this repository has its own queue', e);
    }
    if (q !== null) return null;
    const run = (args: readonly string[]) =>
      new Promise<{ code: number; out: string }>((done) => {
        const c = spawn(gitBin(), [...args], { cwd: dir, windowsHide: true });
        let out = '';
        c.stdout.on('data', (d: Buffer) => (out += d.toString()));
        c.stderr.on('data', (d: Buffer) => (out += d.toString()));
        c.on('error', (e) => done({ code: -1, out: e.message }));
        c.on('close', (code) => done({ code: code ?? -1, out: out.trim() }));
      });
    const remotes = await run(['remote']);
    if (remotes.code !== 0) return `${job.target} NOT pushed: git could not list the remotes (${remotes.out})`;
    if (!remotes.out.split(/\r?\n/).map((l) => l.trim()).includes('origin')) {
      this.shippedJobs.set(job.id, `this repository has no GitHub remote, so ${job.target} here is production`);
      return `${job.target} NOT pushed: this repository has no origin remote`;
    }
    const pushed = await run(['push', 'origin', `refs/heads/${job.target}:refs/heads/${job.target}`, `refs/heads/${integration}:refs/heads/${integration}`]);
    if (pushed.code !== 0) {
      const why = pushed.out.split('\n').slice(-3).join(' | ').slice(0, 400);
      console.error(`ship it: push after ${job.id} FAILED: ${why}`);
      // The merge DID land (local main is the truth the live folder follows);
      // what did not happen is said on the job and sent to the owner.
      void this.track(() => this.sendMergePush(`m-push-${job.id.slice(0, 8)}`, 'Ship it: push failed', `${job.target} merged here but NOT pushed to GitHub -- ${why}`));
      return `${job.target} and ${integration} were NOT pushed to origin: ${why}`;
    }
    // Started only now, after the push answered: Netlify builds what GitHub holds.
    const profile = await this.profileOf(job.root);
    if ('error' in profile) {
      void this.track(() => this.sendMergePush(`m-nf-${job.id.slice(0, 8)}`, 'Ship it: production not confirmed', profile.error));
      return `${job.target} and ${integration} pushed to origin; production NOT confirmed: ${profile.error}`;
    }
    if (profile.sites.length === 0) {
      // No site: the pushed production branch IS production (Senka itself: the live folder follows it).
      // The hub runs what the private main holds, published or not.
      const hub = existsSync(join(dir, 'scripts', 'hub-deploy.sh'));
      if (hub) void this.track(() => this.refreshHub(job, dir));
      const copy = await this.publishPublicCopy(job, dir);
      if (copy !== null && !copy.ok) {
        // Not "succeeded": a fix that stayed private is what this step exists to stop (2026-11-30).
        void this.track(() => this.sendMergePush(`m-pub-${job.id.slice(0, 8)}`, 'Ship it: public copy NOT published', copy.said));
        if (job.sessionId !== 'external') await this.tellSession(job.sessionId, 'merge-failed', `Ship it pushed ${job.target} to GitHub, but ${copy.said}`);
        return `${job.target} and ${integration} pushed to origin; ${copy.said}`;
      }
      this.shippedJobs.set(job.id, `${job.target} is pushed to GitHub${copy === null ? '' : `; ${copy.said}`}`);
      void this.track(() => this.notifyNews(job.sessionId, 'shipped', job.target));
      return `${job.target} and ${integration} pushed to origin${hub ? '; the team hub is being refreshed onto it' : ''}`;
    }
    const builds = await this.buildNetlify(profile.sites);
    // "Ship it succeeded" waits for the sites themselves (confirmShipLive), never for a build that only started.
    void this.track(() => this.confirmShipLive(job, integration, profile.sites, builds));
    return `${job.target} and ${integration} pushed to origin; ${builds.said.join('; ') || 'no site built by Senka'}; the sites are confirmed before Ship it is called succeeded`;
  }

  /**
   * The end of a ship in a repository with sites: every Netlify build Senka
   * started is waited for, then each site is read back (productionOf). Only
   * then is "Ship it succeeded" written and the rail turned green; anything
   * short of it is written as NOT confirmed, with where it stopped, and sent to
   * the owner -- a ship that pushed but never went live must not read as live.
   */
  /** Null when the sites serve the work; otherwise why production is NOT confirmed (already said to the session). */
  private async confirmShipLive(job: Pick<MergeJob, 'id' | 'target' | 'sessionId' | 'title' | 'root' | 'where' | 'tip'>, integration: string, sites: readonly Site[], builds: { readonly deployIds: readonly string[]; readonly failed: readonly string[] }, current?: () => boolean): Promise<string | null> {
    const notLive = async (why: string) => {
      if (current !== undefined && !current()) return 'superseded ship';
      console.error(`ship it ${job.id.slice(0, 8)}: production NOT confirmed -- ${why}`);
      void this.track(() => this.sendMergePush(`m-live-${job.id.slice(0, 8)}`, 'Ship it: not live', why));
      if (job.sessionId !== 'external') await this.tellSession(job.sessionId, 'production-unconfirmed', `Ship it pushed ${job.target} to GitHub, but production is NOT confirmed (${job.title}): ${why}.`);
      return why;
    };
    if (builds.failed.length > 0) return notLive(builds.failed.join('; '));
    for (const id of builds.deployIds) {
      const w = await this.netlifyStep(['wait', id], 26 * 60_000);
      if (!w.ok) return notLive(`Netlify deploy ${id}: ${w.error ?? 'no reason given'}`);
    }
    if (current !== undefined && !(await this.singleShipLive(job.root, job.tip))) return notLive('site does not serve the exact expected commit');
    const truth = await this.productionOf(job.root, job.where, integration, job.tip, 6);
    if (current !== undefined && !current()) return 'superseded ship';
    this.productionTruth.shipped();
    if (truth.kind !== 'in' && truth.kind !== 'none') return notLive(truth.kind === 'unknown' ? truth.why : truth.missing ?? `${truth.branch} does not hold this work`);
    const names = sites.map((s) => s.name).join(', ');
    const deployEvidence = builds.deployIds.length > 0 ? `; deployment ${builds.deployIds.join(', ')}` : '';
    const liveEvidence = `${names} checked live at ${job.tip.slice(0, 8)}${deployEvidence}`;
    this.shippedJobs.set(job.id, liveEvidence);
    const said = `Ship it succeeded -- production is updated (${job.title}); ${liveEvidence}. ${shipScope(job.root)}`;
    if (job.sessionId !== 'external') await this.tellSession(job.sessionId, 'merge-landed', said);
    void this.track(() => this.notifyNews(job.sessionId, 'shipped', job.target));
    const full = this.merges.list().find((j) => j.id === job.id);
    if (full !== undefined) await this.tellShipOwners(full, said);
    return null;
  }

  private readonly singleShipsActive = new Set<string>();
  private async singleShipMatches(root: string, branch: string, sha: string): Promise<boolean> {
    const local = await git(['rev-parse', '--verify', 'refs/heads/' + branch], root);
    const remote = await git(['ls-remote', '--heads', 'origin', 'refs/heads/' + branch], root);
    return local.code === 0 && remote.code === 0 && local.text.trim() === sha && remote.text.trim().split(/\s+/)[0] === sha;
  }
  /** Exact live SHA, without an ancestry cache or starting a build. */
  private async singleShipLive(root: string, sha: string): Promise<boolean> {
    const profile = await this.profileOf(root);
    if ('error' in profile) throw new Error(profile.error);
    return (await this.sitesNotOnCommit(profile.sites, sha)).length === 0;
  }

  private async sitesNotOnCommit(sites: readonly Site[], sha: string): Promise<Site[]> {
    const pending: Site[] = [];
    for (const site of sites) {
      if (site.netlifySiteId === null) {
        pending.push(site);
        continue;
      }
      const live = await this.netlifyStep(['published', site.netlifySiteId], 60_000);
      if (!live.ok && live.unpublished !== true) throw new Error(String(live.error ?? 'live site did not answer'));
      if (!live.ok || live.commit !== sha) pending.push(site);
    }
    return pending;
  }

  /**
   * Ship it where `branch` is both the integration and the production branch
   * (AR-Sense: only main). No merge to make; three steps, each said where it
   * stops: push `branch` to origin (never forced), build the sites
   * (buildNetlify), read them back until they serve this commit
   * (confirmShipLive). Answers after the push; the build and the check run on
   * and end in the session as "Ship it succeeded" or "NOT confirmed".
   */
  private async shipSingleBranch(sessionId: string, root: string, branch: string, redeployOnly = false): Promise<{ readonly ok: true; readonly said: string } | { readonly ok: false; readonly error: string }> {
    const state = new SingleShipState(this.opts.stateRoot, root, branch);
    if (this.singleShipsActive.has(state.file)) return { ok: false, error: 'single-branch ship already running' };
    this.singleShipsActive.add(state.file);
    let background = false;
    try {
      const previous = state.read();
      const tip = await git(['rev-parse', '--verify', `refs/heads/${branch}`], root);
      if (tip.code !== 0) return { ok: false, error: `could not read ${branch}: ${tip.text.trim()} -- nothing was shipped` };
      const sha = tip.text.trim();
      if (redeployOnly && (previous?.phase !== 'pending' || previous.tip !== sha || !(await this.singleShipMatches(root, branch, sha)))) return { ok: false, error: 'stale ship: local and measured remote must match recorded commit; retry withheld' };
      // Intent precedes push, covering a crash immediately after Git accepts it.
      const attempt = state.begin(sha);
      if (redeployOnly) {
        // GitHub already holds this commit (shipPlan measured it): only the sites are done again.
        console.log(`ship it ${sessionId.slice(0, 8)}: ${branch} already on origin at ${sha.slice(0, 8)}, building the sites again`);
      } else {
        const pushed = await git(['push', 'origin', `${sha}:refs/heads/${branch}`], root);
        if (pushed.code !== 0) {
          return { ok: false, error: `${branch} was NOT pushed to GitHub: ${pushed.text.split('\n').slice(-3).join(' | ').slice(0, 400)} -- nothing was shipped` };
        }
        console.log(`ship it ${sessionId.slice(0, 8)}: ${branch} pushed to origin at ${sha.slice(0, 8)}`);
      }
      if (!(await this.singleShipMatches(root, branch, sha))) throw new Error('stale ship after push; build withheld');
      state.recordPush(attempt.id);
      const job = { id: `push-${attempt.id}`, target: branch, sessionId, title: `ship it: ${branch} → GitHub`, root, where: root, tip: sha };
      const profile = await this.profileOf(root);
      if ('error' in profile) {
        if (sessionId !== 'external') await this.tellSession(sessionId, 'production-unconfirmed', `Ship it pushed ${branch} to GitHub, but production is NOT confirmed: ${profile.error}.`);
        return { ok: true, said: `${branch} pushed to GitHub; production NOT confirmed: ${profile.error}` };
      }
      if (profile.sites.length === 0) {
        state.finish(attempt.id, null);
        // No site: the pushed branch IS production, so the pushed SHA is the live proof.
        if (sessionId !== 'external') await this.tellSession(sessionId, 'merge-landed', `Ship it succeeded -- ${branch} is pushed to GitHub (${sha.slice(0, 8)}).`);
        void this.track(() => this.notifyNews(sessionId, 'shipped', branch));
        return { ok: true, said: `${branch} pushed to GitHub (${sha.slice(0, 8)}); this repository has no site, so that is production` };
      }
      const sitesToBuild = redeployOnly ? await this.sitesNotOnCommit(profile.sites, sha) : profile.sites;
      // Netlify builds what GitHub holds, so only now; minutes long, so off the request.
      background = true;
      void this.track(async () => {
        const current = () => state.current(attempt.id);
        try {
          const builds = await this.buildNetlify(sitesToBuild, (build) => state.recordBuild(attempt.id, build));
          if (!current()) return;
          const why = await this.confirmShipLive(job, branch, profile.sites, builds, current);
          state.finish(attempt.id, why);
        } catch (e) {
          const why = 'single-branch ship state/confirmation failed: ' + String(e);
          console.error(why);
          // A superseded asynchronous failure must not overwrite the newer outcome.
          if (!current()) return;
          if (sessionId !== 'external') await this.tellSession(sessionId, 'production-unconfirmed', why);
          state.finish(attempt.id, why);
        } finally { this.singleShipsActive.delete(state.file); }
      });
      return { ok: true, said: `${branch} ${redeployOnly ? 'already on' : 'pushed to'} GitHub (${sha.slice(0, 8)}); ${profile.sites.map((s) => s.name).join(', ')} build starting -- "Ship it succeeded" is written only when the live site serves ${sha.slice(0, 8)}` };
    } catch (e) {
      return { ok: false, error: 'single-branch ship state/operation failed: ' + String(e) };
    } finally { if (!background) this.singleShipsActive.delete(state.file); }
  }

  /** netlify-build.mjs with the token passed only to the child (secrets.ps1 run): its one JSON line, or why not. */
  private netlifyStep(args: readonly string[], timeoutMs: number): Promise<{ readonly ok: boolean; readonly error?: string; readonly [k: string]: unknown }> {
    if (this.opts.netlifyStep !== undefined) return this.opts.netlifyStep(args, timeoutMs);
    return this.keyedChild('NETLIFY_AUTH_TOKEN', 'netlify-build.mjs', args, timeoutMs);
  }

  /** A script of src/ run with ONE vault key in its environment only (the vault's run verb): its last JSON line, or why not. */
  private async keyedChild(key: string, file: string, args: readonly string[], timeoutMs: number): Promise<{ readonly ok: boolean; readonly error?: string; readonly [k: string]: unknown }> {
    const secrets = join(homedir(), '.claude', 'scripts', 'secrets.ps1');
    if (!existsSync(secrets)) return { ok: false, error: `no secrets tool at ${secrets} to pass ${key}` };
    const script = join(this.ownDir, 'src', file);
    const out = await new Promise<string>((done) => {
      const c = spawn('powershell', ['-NoProfile', '-File', secrets, 'run', '-Keys', key, process.execPath, script, ...args], { windowsHide: true });
      let s = '';
      const limit = setTimeout(() => c.kill(), timeoutMs);
      c.stdout.on('data', (d: Buffer) => (s += d.toString()));
      c.stderr.on('data', (d: Buffer) => (s += d.toString()));
      c.on('error', (e) => { clearTimeout(limit); done(e.message); });
      c.on('close', () => { clearTimeout(limit); done(s); });
    });
    const line = out.split(/\r?\n/).reverse().find((l) => l.trim().startsWith('{'));
    try {
      return JSON.parse(line ?? '') as { ok: boolean; error?: string };
    } catch {
      return { ok: false, error: `${file} gave no answer: ${out.trim().slice(-300) || 'no output'}` };
    }
  }

  /**
   * Ship it's Netlify step: every site of the repository's senka.json with
   * `deploy: "netlify-build"` is built (src/netlify-build.mjs keeps automatic
   * builds stopped around it). A failure is said AND sent to the owner.
   */
  private async buildNetlify(sites: readonly Site[], onBuild?: (build: SingleShipBuild) => void): Promise<{ readonly said: string[]; readonly deployIds: string[]; readonly failed: string[] }> {
    const said: string[] = [];
    const deployIds: string[] = [];
    const failed: string[] = [];
    for (const s of sites) {
      if (s.deploy !== 'netlify-build' || s.netlifySiteId === null) continue;
      const site = s.netlifySiteId;
      const r = await this.netlifyStep([site], 120_000);
      if (!r.ok) {
        const why = `${s.name}: Netlify build NOT started: ${r.error ?? 'no reason given'}`;
        console.error(`ship it: ${why}`);
        void this.track(() => this.sendMergePush(`m-nf-${site.slice(0, 8)}`, 'Ship it: Netlify not built', why));
        failed.push(why);
        said.push(why);
        continue;
      }
      const deployId = typeof r.deployId === 'string' ? r.deployId : undefined;
      const buildId = typeof r.buildId === 'string' ? r.buildId : undefined;
      if (deployId !== undefined) deployIds.push(deployId);
      if (buildId !== undefined || deployId !== undefined) onBuild?.({ site, ...(buildId === undefined ? {} : { buildId }), ...(deployId === undefined ? {} : { deployId }) });
      said.push(typeof r.skipped === 'string' ? `${s.name}: ${r.skipped}` : `${s.name}: Netlify build ${String(r.buildId ?? '?')} started (deploy ${String(r.deployId ?? '?')}), automatic builds stopped again`);
    }
    return { said, deployIds, failed };
  }

  /**
   * The two branch names ship it moves between, and what sits between them.
   *
   * One helper for the sheet's GET and the submit's POST, so the list the
   * owner ticked from and the list the submission is checked against are
   * computed the same way. The integration branch falls back to `development`
   * exactly as the merge route does.
   */
  private async shipPlan(
    repoDir: string,
  ): Promise<
    | {
        readonly ok: true;
        readonly integration: string;
        readonly production: string;
        readonly waiting: readonly WaitingMerge[];
        readonly aheadCount: number;
        readonly skippedMerges: number;
        /** One branch is both: waiting = what GitHub's copy of it lacks; shipping = shipSingleBranch. */
        readonly single?: true;
        /** single, nothing ahead of GitHub, but the site was not confirmed on this commit: why. */
        readonly redeploy?: string;
      }
    | { readonly ok: false; readonly error: string }
  > {
    const integration = (await integrationBranch(repoDir).catch(() => null)) ?? 'development';
    const production = await productionBranch(repoDir, integration).catch((e: unknown) => ({ error: String(e) }));
    // A git failure is said as one, never as a fact about the repository.
    if (gitFailed(production)) return { ok: false, error: `git did not answer: ${production.error}` };
    if (production === 'none') {
      const block = await singleBranchShipBlock(repoDir, integration);
      if (block !== null) return { ok: false, error: block };
      const fetched = await git(['fetch', '--no-tags', 'origin', integration], repoDir);
      if (fetched.code !== 0) return { ok: false, error: `could not read GitHub's ${integration}: ${fetched.text.trim() || `git exited ${fetched.code}`}` };
      const queue = await waitingForShip(repoDir, `origin/${integration}`, integration).catch(() => null);
      if (queue === null) return { ok: false, error: `could not read what ${integration} holds that GitHub does not -- git did not answer` };
      try {
        const state = new SingleShipState(this.opts.stateRoot, repoDir, integration);
        const missed = state.read();
        let redeploy: string | undefined;
        if (missed !== null && missed.phase !== 'live') {
          if (this.singleShipsActive.has(state.file)) return { ok: false, error: 'single-branch ship already running' };
          if (await this.singleShipMatches(repoDir, integration, missed.tip)) {
            const deployments = (missed.builds ?? []).flatMap((build) => build.deployId === undefined ? [] : [build.deployId]);
            const statuses = await Promise.all(deployments.map((id) => this.netlifyStep(['status', id], 60_000)));
            if (statuses.some((status) => !status.ok || typeof status.state !== 'string')) {
              return { ok: false, error: 'Netlify could not confirm the recorded deploy status; retry withheld' };
            }
            if (statuses.some((status) => !['ready', 'error', 'rejected', 'canceled', 'cancelled'].includes(String(status.state)))) {
              return { ok: false, error: 'the recorded Netlify deploy is still in progress' };
            }
            if (await this.singleShipLive(repoDir, missed.tip)) state.finish(missed.id, null);
            else redeploy = 'GitHub has ' + integration + ', but the site is not confirmed on it (' + missed.why + ') -- Ship it builds the site again';
          } else {
            const head = await git(['rev-parse', '--verify', `refs/heads/${integration}`], repoDir);
            const tip = head.text.trim();
            if (head.code !== 0 || (tip === missed.tip && missed.pushedAt !== undefined) || queue.aheadCount === 0
              || (await git(['merge-base', '--is-ancestor', missed.tip, tip], repoDir)).code !== 0
              || (await git(['merge-base', '--is-ancestor', `refs/remotes/origin/${integration}`, tip], repoDir)).code !== 0) {
              return { ok: false, error: 'stale ship record: local and measured remote differ from expected commit; retry withheld' };
            }
            // An interrupted push or a newer fast-forward can be shipped normally.
          }
        }
        return { ok: true, integration, production: integration, single: true, ...(redeploy !== undefined ? { redeploy } : {}), ...queue };
      } catch (e) { return { ok: false, error: 'single-branch ship state/live check failed: ' + String(e) }; }
    }
    const queue = await waitingForShip(repoDir, production, integration).catch(() => null);
    if (queue === null) {
      return { ok: false, error: `could not read what is waiting in ${integration} -- git did not answer` };
    }
    return { ok: true, integration, production, ...queue };
  }

  /**
   * Why this session may NOT open the preview, or null when it may.
   *
   * The preview belongs to one repository (`previewRepoDir`). A session working
   * anywhere else gets a sentence instead of that repository's server --
   * measured 2026-09-24, a Senka session's preview button opened Stvorio.
   * Compared by the shared git directory, so every worktree of the preview's
   * repository counts as that repository.
   *
   * No session, or no repository configured, keeps the old behaviour: there is
   * nothing to compare against. But a session that was NAMED and cannot be
   * read -- deleted, a malformed id, a file locked mid-read -- is refused: the
   * caller asked for a check, and a check that could not run is not a pass.
   * Likewise when git cannot say which repository a folder is in: opening a
   * stranger's preview is the bug, so the answer is no, with git's own reason.
   */
  private async previewSpecFor(snap: SessionSnapshot): Promise<PreviewSpec | null | { readonly error: string }> {
    const specs = this.opts.previews ?? [];
    if (specs.length === 0) return null;
    return previewFor(specs, snap.movedTo?.dir ?? snap.workDir).catch((e: unknown) => ({ error: String(e) }));
  }

  /**
   * The session behind a preview request: null when none was named (or the id
   * is not one), `{error}` when it was named and could not be read -- never
   * that read failure passed off as "no session".
   */
  private async previewSession(sessionId: string): Promise<SessionSnapshot | null | { readonly error: string }> {
    if (!/^[0-9a-f-]{36}$/i.test(sessionId)) return null;
    try {
      const snap = await this.store.load(sessionId);
      return snap === null ? { error: `unknown session ${sessionId}` } : snap;
    } catch (e) {
      return { error: `could not read session ${sessionId}: ${String(e)}` };
    }
  }

  private async previewDenied(sessionId: string): Promise<string | null> {
    const home = this.opts.previewRepoDir;
    const byWorktree = this.opts.previewWorktree;
    if ((home === undefined && byWorktree === undefined) || sessionId === '') return null;
    // Session ids are UUIDs; anything else is refused before it reaches a path.
    if (!/^[0-9a-f-]{36}$/i.test(sessionId)) return 'that is not a session id -- preview withheld';
    let snap: SessionSnapshot | null;
    try {
      snap = await this.store.load(sessionId);
    } catch (e) {
      return `could not read session ${sessionId}: ${String(e)} -- preview withheld`;
    }
    if (snap === null) return `unknown session ${sessionId} -- preview withheld`;

    // A repository with its own entry in config/previews.json has a preview,
    // whatever the older rules below would say.
    const own = await this.previewSpecFor(snap);
    if (own !== null && !('error' in own)) return null;
    // Entries are configured but none is this repository's: the fixed fallback
    // address belongs to another repository (Stvorio), so say there is none.
    if (own === null && (this.opts.previews ?? []).length > 0) {
      return 'no preview is configured for this repository (add an entry to config/previews.json)';
    }

    // The real daemon: the preview belongs to whichever repository keeps a
    // preview worktree. No repository is named in code.
    if (home === undefined && byWorktree !== undefined) {
      // A git failure withholds the preview WITH git's reason -- never "none".
      const has = await hasPreviewWorktree(snap.movedTo?.dir ?? snap.workDir, byWorktree).catch((e: unknown) => String(e));
      if (typeof has === 'string') return `could not tell whether this repository has a preview: ${has}`;
      return has ? null : `this repository has no preview server (no "${byWorktree}" worktree)`;
    }
    if (home === undefined) return null;

    const name = basename(resolve(home));
    const [mine, theirs] = await Promise.all([
      repoIdentity(snap.movedTo?.dir ?? snap.workDir),
      repoIdentity(home),
    ]);
    if ('error' in theirs) return `could not read the preview's repository: ${theirs.error}`;
    if ('notRepo' in theirs) return `the preview's folder (${home}) is not a git repository`;
    if ('error' in mine) return `could not tell which repository this session is in: ${mine.error}`;
    if ('notRepo' in mine) return `this session's folder is not in a git repository; the preview on this machine shows ${name}`;
    return mine.repo === theirs.repo ? null : `this repository has no preview server -- the one on this machine shows ${name}`;
  }

  /**
   * Measure where a session's work stands and, when the state differs from the
   * last one written into its log, write it there and tell the panel.
   *
   * Owner 2026-10-26: "trebalo bi da znam gde je u svakom trenutku" -- at every
   * change of state, after every turn and after every outside move of the
   * branch. Compared by state only: the text carries counts ("125 commits
   * behind") that move with main and would fill the conversation.
   * Never throws: it is a courtesy after the real work, and a git failure here
   * is said in the daemon log and costs only the card.
   */
  private async reportBranchState(sessionId: string): Promise<void> {
    if (this.branchReporting.has(sessionId)) return;
    this.branchReporting.add(sessionId);
    try {
      const snap = await this.store.load(sessionId);
      if (snap === null || snap.done) return;
      const facts = await this.branchFacts(snap);
      if (facts.state === undefined || facts.line === undefined) return;
      const last = [...snap.records].reverse().find((r) => r.t === 'branch-state');
      // The text too: one repository moving while the slowest one stays is news.
      if (!(last !== undefined && last.t === 'branch-state' && last.state === facts.state && last.text === facts.line.text && last.evidence !== undefined)) {
        const at = new Date().toISOString();
        const partial = facts.partial === true;
        await this.store.append(sessionId, { t: 'branch-state', at, state: facts.state, text: facts.line.text, branch: facts.branch, measuredAt: at, ...(facts.evidence === undefined ? {} : { evidence: facts.evidence }), ...(partial ? { partial } : {}) });
        this.broadcast(sessionId, { type: 'branch-state', at, state: facts.state, text: facts.line.text, tone: facts.tone ?? null, partial });
      }
      // Its branch just measured: this subtask's work against its task, and its own subtasks' work against it.
      for (const id of [sessionId, ...[...this.parentOf].filter(([, p]) => p === sessionId).map(([c]) => c)]) {
        await this.measureAdoption(id).catch((e: unknown) => console.error(`session ${id}: adoption not measured -- ${String(e)}`));
      }
    } catch (e) {
      console.error(`session ${sessionId}: branch state not reported -- ${String(e)}`);
    } finally {
      this.branchReporting.delete(sessionId);
    }
  }

  /**
   * Does the task hold every commit of this subtask's branch? `git cherry` (by
   * patch) against the task's branch as it is now, so the automatic pick at the
   * end of a split and a pick by hand are measured the same way. Written only
   * when the answer changed or new work came since (state.ts adoptionHolds).
   */
  private async measureAdoption(childId: string): Promise<void> {
    const parentId = this.parentOf.get(childId);
    if (parentId === undefined) return;
    const [parent, child] = await Promise.all([this.store.load(parentId), this.store.load(childId)]);
    if (parent === null || child === null) return;
    const split = parent.records.findLast((r) => r.t === 'split' && r.children.includes(childId));
    if (split?.t !== 'split') return;
    const dir = parent.movedTo?.dir ?? parent.workDir;
    const into = await currentBranch(dir).catch(() => null);
    if (into === null || into === 'detached') return;
    const last = child.records.findLast((r) => r.t === 'adopted');
    // A deleted subtask branch is measured at the tip last recorded, so its hold can still lift.
    const named = (await git(['rev-parse', '--verify', '--quiet', `refs/heads/${subtaskBranch(childId)}`], dir)).code === 0;
    const sub = named ? subtaskBranch(childId) : last?.t === 'adopted' ? last.tip : null;
    if (sub === null) return;
    const held = await subtaskWorkIn(dir, into, sub, split.base);
    if (held === null) return; // no commits of its own: nothing was adopted
    const { complete, missing, tip: head } = held;
    // Before the split has ended the task has not brought anything in yet: "not whole" is no news then.
    const ended = parent.records.slice(parent.records.indexOf(split)).some((r) => r.t === 'split-done');
    const same = last?.t === 'adopted' && last.tip === head && last.into === into;
    if (complete ? adoptionHolds(child.records) && same : !ended || (same && last?.t === 'adopted' && !last.complete && (last.missing ?? []).join() === missing.join())) return;
    const at = new Date().toISOString();
    await this.store.append(childId, { t: 'adopted', at, tip: head, into, complete, ...(complete ? {} : { missing }) });
    if (complete) return;
    const detail = `${into} does not hold ${missing.length} commit(s) of this subtask (${missing.map((s) => s.slice(0, 8)).join(', ')}), so ship it of its task is held. `
      + `Bring them in with git cherry-pick -x, or name each one in a commit of ${into} with a line "Subtask-commit: <sha>", then merge ${into} again.`;
    await this.store.append(childId, { t: 'notice', at, source: SUBTASK_HELD, detail });
    this.broadcast(childId, { type: 'interruption', detail });
  }

  /** Every subtask of this task, measured against it -- also when the task or its subtasks are ticked as completed. */
  private async measureSubtasksOf(parentId: string): Promise<void> {
    for (const [child, p] of [...this.parentOf]) {
      if (p !== parentId) continue;
      await this.measureAdoption(child).catch((e: unknown) => console.error(`session ${child}: adoption not measured -- ${String(e)}`));
    }
  }

  /**
   * Why ship it refuses these branches, or null: a ticked branch -- or one it
   * would carry along -- is a task's branch that does not hold all of a
   * subtask's work (measureAdoption's last word on that subtask). Only that
   * task's branch is held, and only until a later measurement finds it whole.
   */
  private async shipHeldBy(root: string, affected: ReadonlySet<string>): Promise<string | null> {
    const said: string[] = [];
    for (const [childId, parentId] of [...this.parentOf]) {
      const [child, parent] = await Promise.all([this.store.load(childId), this.store.load(parentId)]);
      if (child === null || parent === null) continue;
      const was = child.records.findLast((r) => r.t === 'adopted');
      if (was?.t !== 'adopted' || was.complete || !affected.has(was.into)) continue;
      // Same branch name in another repository is another task.
      if ((await this.rootOf(parent.movedTo?.dir ?? parent.workDir).catch(() => null)) !== root) continue;
      // Measured again now, so a hold the task has since resolved never stops this ship it.
      await this.measureAdoption(childId).catch((e: unknown) => console.error(`session ${childId}: adoption not re-measured before ship it -- ${String(e)}`));
      const last = (await this.store.load(childId))?.records.findLast((r) => r.t === 'adopted') ?? was;
      if (last.t !== 'adopted' || last.complete) continue;
      said.push(`${last.into} does not hold ${last.missing?.length ?? '?'} commit(s) of its subtask "${child.title}" (${(last.missing ?? []).map((s) => s.slice(0, 8)).join(', ')})`);
    }
    return said.length === 0 ? null : `ship it held -- ${said.join('; ')}. Bring them in (git cherry-pick -x) or name them in a commit with a "Subtask-commit: <sha>" line and merge again, or untick that branch; nothing was shipped.`;
  }

  /**
   * One round of watching branches from outside (terminal, VS Code, another
   * session, a merge). Only active sessions -- not ticked as completed -- are
   * watched; a completed one drops out and a reactivated one comes back and is
   * measured at once (BranchWatcher.track). A session with a turn running is
   * left to that turn's own end, where its state is measured anyway.
   */
  private async branchWatchTick(): Promise<void> {
    try {
      const active = (await this.store.list()).filter((s) => s.done !== true);
      const joined = this.branchWatcher.track(active.map((s) => s.id));
      const tracked: TrackedSession[] = [];
      for (const s of active) {
        if (this.turns.has(s.id)) continue;
        const dir = s.workingIn ?? s.workDir;
        if (dir === '' || !existsSync(dir)) continue;
        const branch = await currentBranch(dir).catch(() => null);
        if (branch === null || branch === 'detached') continue;
        let t = this.branchTargets.get(dir);
        if (t === undefined) {
          const target = (await integrationBranch(dir).catch(() => null)) ?? 'development';
          const prod = await productionBranch(dir, target).catch(() => null);
          t = { target, production: typeof prod === 'string' && prod !== 'none' && prod !== target ? prod : null };
          this.branchTargets.set(dir, t);
        }
        tracked.push({ id: s.id, repoDir: dir, branch, ...t });
      }
      const changed = await this.branchWatcher.tick(tracked);
      for (const id of new Set([...joined, ...changed])) {
        if (!this.turns.has(id)) await this.reportBranchState(id);
      }
    } catch (e) {
      console.error(`branch watch: round skipped -- ${String(e)}`);
    }
  }

  /**
   * The branch bar's facts for one session.
   *
   * `canShip` is decided here, not in the panel, because every part of it is a
   * fact only the daemon has: whether a queue is configured, whether it
   * belongs to THIS repository, and whether the repository has a production
   * branch distinct from its integration branch. `shipReason` says which one
   * failed, in words, so a disabled button is never a mystery.
   *
   * `gitError` is set when git FAILED rather than answered -- a corrupt index,
   * a locked .git. The bar then says "branch state unavailable" instead of
   * "no git repository", which would send the owner looking in the wrong place.
   */
  private async branchFacts(snap: SessionSnapshot): Promise<{
    branch: string | null;
    target: string | null;
    /** Loose files that are THIS session's; the whole folder when that is unknown (see `dirtyBefore`). */
    dirty: number | null;
    /** Loose files that were already there before the session began; null when nobody measured that. */
    dirtyBefore?: number | null;
    ahead: number | null;
    merged: { branch: string; at: string; into: string } | null;
    canShip: boolean;
    shipReason: string | null;
    gitError: string | null;
    /** The folder the work is in -- the session's worktree after a move. The compass names it. */
    dir: string;
    /**
     * Whether `dir` is a linked worktree rather than the main checkout,
     * measured from git (its top differs from the shared .git's checkout);
     * null when git could not say. Never guessed from the folder's name.
     */
    worktree?: boolean | null;
    /** The production branch when it is separate from `target`; null when there is none or git could not say. */
    production?: string | null;
    /**
     * Whether the branch's commits are ALSO in `production` -- shipped. Asked
     * only when nothing is ahead of `target`; null when not asked or not known.
     * Owner, 2026-10-12: the compass said "merged into development" for work
     * already on main, because only development was ever measured.
     */
    inProduction?: boolean | null;
    /** origin/<production> fetched and compared, or no remote exists. */
    remoteVerified?: boolean | null;
    /** One measured branch state, derived from the facts above. */
    state?: BranchState;
    /** Human line for the state, with a warn flag for colour. */
    line?: { readonly text: string; readonly warn: boolean };
    /** Colour group of the state; `live` is the light green one. */
    tone?: ReturnType<typeof stateTone>;
    /** One dot per delivery pill, from the same state (stepDots). */
    dots?: ReturnType<typeof stepDots>;
    /** The session's repositories are not all at the same stage (taskState). */
    partial?: boolean;
    /** Confirmed scratch files that should not count as uncommitted work. */
    scratchCount?: number;
    /** How far HEAD is behind the production branch, when measured. */
    behindMain?: number | null;
    /** The commit HEAD points at in the session's folder. */
    headCommit?: string | null;
    /** The commit this running daemon loaded from, when it is the same repository. */
    runningCommit?: string | null;
    /** Whether the running daemon's commit matches HEAD in the session's folder. */
    runningClean?: boolean | null;
    /** Whether the running daemon's version was read successfully. */
    runningHealthy?: boolean | null;
    /** Every delivery conclusion with the source that produced it. */
    evidence?: DeliveryEvidence;
  }> {
    const where = snap.movedTo?.dir ?? snap.workDir;
    const nothing = { branch: null, target: null, dirty: null, ahead: null, merged: null, canShip: false, dir: where };
    // Said, never run: git in a folder that does not exist answers
    // `spawn git ENOENT`, and no fallback is safe for a branch action.
    const lost = lostFolder(snap);
    if (lost !== null) return { ...nothing, shipReason: lostFolderSays(lost), gitError: lostFolderSays(lost) };
    const dirty = where === ''
      ? ('not-a-repo' as const)
      : await dirtyCount(where).catch((e: unknown) => ({ error: String(e) }));
    const isRepo = dirty !== 'not-a-repo' && !gitFailed(dirty);
    if (dirty === 'not-a-repo') {
      // A folder the session MOVED into was a worktree when it moved: no
      // longer a repository means it was left behind by a prune, and that is
      // a failure to say -- quiet here, auto-commit would skip it in silence.
      if (snap.movedTo !== undefined) {
        const said = `this session's folder ${where} is no longer a git worktree -- move it aside, then press Repair`;
        return { ...nothing, shipReason: said, gitError: said };
      }
      return { ...nothing, shipReason: 'this folder is not a git repository', gitError: null };
    }
    if (gitFailed(dirty)) {
      const said = `git did not answer: ${dirty.error}`;
      return { ...nothing, shipReason: said, gitError: said };
    }
    // Every git question below is its own process, and each costs ~80 ms on
    // this machine. Asked one after another they made this route 0.6-1.5 s,
    // on every click of a session row. Only `ahead` and `last` need an earlier
    // answer; everything else is asked at once.
    const [owned, branch, target, found, linked] = await Promise.all([
      this.ownedDirty(snap, where, dirty),
      currentBranch(where).catch(() => null),
      integrationBranch(where).catch(() => null).then((t) => t ?? 'development'),
      this.queueFor(snap).then((q) => ({ q }), (e: unknown) => ({ gitError: String(e) })),
      // The compass's folder label; a git failure leaves it unknown (null),
      // which the panel words as no folder rather than as a guess.
      Promise.all([checkoutTop(where), repoRoot(where)]).then(
        ([top, main]) => {
          if (top === null || main === null) return null;
          const n = (p: string) => (process.platform === 'win32' ? resolve(p).toLowerCase() : resolve(p));
          return n(top) !== n(main);
        },
        () => null,
      ),
    ]);
    const [ahead, last, prod] = await Promise.all([
      commitsAhead(where, target).catch(() => null),
      branch === target ? lastMerge(where).catch(() => null) : Promise.resolve(null),
      'gitError' in found || (found.q === null && this.opts.mqScriptPath === undefined)
        ? Promise.resolve(null)
        : productionBranch(where, target).catch((e: unknown) => ({ error: String(e) })),
    ]);

    // A repository without its own queue ships through Senka's merge queue
    // (mq.ps1), promoting into its production branch and pushing it -- see
    // shipThroughMerges. Only with no mq.ps1 either is there no path at all.
    let shipReason: string | null = null;
    if ('gitError' in found) shipReason = `git did not answer: ${found.gitError}`;
    else if (found.q === null && this.opts.mqScriptPath === undefined) shipReason = NO_SHIP_PATH;
    else if (prod !== null) {
      if (gitFailed(prod)) shipReason = `git did not answer: ${prod.error}`;
      // One branch only: ship it pushes it to GitHub and builds the sites (shipSingleBranch).
      else if (prod === 'none') shipReason = await singleBranchShipBlock(where, target);
    }

    // Shipped? One more git question, asked only when it can change the
    // answer: a branch with commits still ahead of the target is not in
    // production either, and the integration branch itself is not this
    // session's work.
    const production = typeof prod === 'string' && prod !== 'none' && prod !== target ? prod : null;
    const remote = production === null ? null : await git(['remote'], where);
    const hasOrigin = remote?.code === 0 && remote.text.split(/\s+/).includes('origin');
    let remoteVerified: boolean | null = production === null ? null : !hasOrigin;
    let productionRef: string | null = production;
    if (production !== null && hasOrigin && ahead === 0) {
      // Once per repository, never a sign-in window (remote-fetch.ts).
      remoteVerified = await fetchProductionQuietly(git, where, production);
      productionRef = `origin/${production}`;
    }
    const inProduction = productionRef !== null && ahead === 0 && branch !== null && branch !== 'detached' && branch !== target
      // Not only by SHA: a selective ship cherry-picks the branch's commits onto main.
      ? await revParse(where, 'HEAD').then((head) => holdsWork(where, target, head, productionRef)).catch((e: unknown) => {
        console.error(`session ${snap.id}: whether ${branch} is in ${productionRef} not measured -- ${String(e)}`);
        return null;
      })
      : null;
    const verifiedProduction = remoteVerified === true ? inProduction : null;

    // A feature HEAD inside origin/main proves Git contains it, not that this
    // daemon executes it. Only its measured loaded commit can prove live code.
    await this.checkRuntimeHealth();

    // Is the running daemon itself on the same code? Only matters when the
    // work has reached production: checkout == main is not enough if the
    // daemon still executes an older build. Owner 2026-10-24: "checkout
    // updated, daemon running old version" must not show green.
    const [headCommit, runningOnOwn, ownRepo] = await Promise.all([
      git(['rev-parse', 'HEAD'], where).then((r) => (r.code === 0 ? r.text.trim() : null)).catch(() => null),
      repoIdentity(where).then((id) => ('error' in id || 'notRepo' in id ? null : id.repo)).catch(() => null),
      repoIdentity(this.ownDir).then((id) => ('error' in id || 'notRepo' in id ? null : id.repo)).catch(() => null),
    ]);
    const runningCommit = runningOnOwn !== null && ownRepo !== null && runningOnOwn === ownRepo
      ? (this.loadedVersion?.full ?? null)
      : null;
    const runningClean = runningCommit !== null ? this.loadedClean : null;
    const runningHealthy = runningCommit !== null && this.runtimeHealth?.healthy === true;
    // By the production rule, not ancestry: "Ship only this" lands a copy with a new SHA (owner, 2026-11-15).
    // null = git could not tell, which the state line names instead of "not shipped".
    const runningAncestor = typeof runningCommit === 'string' && headCommit !== null
      ? await runningHolds(where, target, headCommit, runningCommit)
      : false;
    // Another repository: no process of ours runs its code, so production is
    // read by the one rule every repository shares (productionOf): its
    // production branch -- the integration branch itself where there is no
    // separate one -- and every site its files show on serve this HEAD.
    const otherRepo = runningOnOwn === null || ownRepo === null || runningOnOwn !== ownRepo;
    const mainRoot = otherRepo && headCommit !== null && ahead === 0 && branch !== null && branch !== 'detached' && branch !== target &&
      (production === null || verifiedProduction === true)
      ? await repoRoot(where).catch(() => null)
      : null;
    const liveTruth = mainRoot === null || headCommit === null ? null : await this.productionOf(mainRoot, where, target, headCommit);
    const shippedLive = liveTruth === null || liveTruth.kind === 'unknown' ? null : liveTruth.kind === 'in' || liveTruth.kind === 'none';
    const liveByRuntime = runningCommit === null
      ? null
      : runningAncestor === true && runningClean === true && runningHealthy === true;
    const missingProductionPart = liveTruth?.kind === 'not-yet' ? liveTruth.missing ?? '' : '';
    // measureProduction checks sites before backends. A backend failure therefore proves sites passed,
    // while a site failure says nothing about edge deployment yet.
    const siteLive = liveTruth === null || liveTruth.kind === 'unknown' ? null
      : liveTruth.kind === 'in' || liveTruth.kind === 'none' ? true
        : /still serves a build/.test(missingProductionPart) ? false
          : /edge function|migration/.test(missingProductionPart) ? true : null;
    const edgeLive = liveTruth === null || liveTruth.kind === 'unknown' ? null
      : liveTruth.kind === 'in' || liveTruth.kind === 'none' ? true
        : /edge function|migration/.test(missingProductionPart) ? false : null;
    const evidence = deliveryEvidence({
      ahead,
      target,
      productionRef,
      production: verifiedProduction,
      live: otherRepo ? siteLive : liveByRuntime,
      liveSource: otherRepo
        ? 'senka.json live sites checked by build-info/deploy commit'
        : 'running daemon commit, clean checkout and health check',
      edge: otherRepo ? edgeLive : null,
      edgeSource: otherRepo
        ? 'senka.json backends: changed edge versions and migration objects'
        : 'this repository declares no separate backend proof here',
    });

    // How far behind production the checkout is, for the state line note.
    const behindMain: number | null = production !== null && branch !== null && branch !== 'detached' && branch !== target
      ? await git(['rev-list', '--count', `HEAD..${production}`], where)
        .then((r) => {
          if (r.code !== 0) return null;
          const n = Number(r.text.trim());
          return Number.isFinite(n) ? n : null;
        })
        .catch(() => null)
      : null;

    const loosePaths = await dirtyPaths(where).catch(() => null);
    const looseSplit = loosePaths === null ? null : await splitScratch(
      loosePaths.map((p) => ({ path: p, isNew: true })),
      snap.scratch,
      async (p) => contentHash(where, p),
    );
    const scratchCount = looseSplit?.scratch.length ?? 0;
    const ownedForState = looseSplit === null
      ? owned
      : {
          dirty: Math.min(owned.dirty, looseSplit.work.length),
          dirtyBefore: owned.dirtyBefore === null ? null : Math.max(0, owned.dirtyBefore - ((loosePaths?.length ?? 0) - looseSplit.work.length)),
        };
    const lastMergeRow = last === null ? null : { state: 'landed', target, branch: last.branch, at: last.at };

    const factsForState: BranchFacts = {
      isRepo,
      gitError: null,
      branch,
      target,
      dirty: ownedForState.dirty,
      ahead,
      inProduction: verifiedProduction,
      production,
      remoteVerified,
      lastMerge: lastMergeRow,
      scratchCount,
      runningCommit,
      runningClean,
      runningHealthy,
      headCommit,
      runningContainsHead: runningAncestor,
      shippedLive,
    };
    const state = branchState(factsForState);
    const lineLang = panelLang(await this.replyLangOf(turnPerson(undefined, snap.records)));
    const line = stateLine(state, {
      lang: lineLang,
      target,
      production,
      scratchCount,
      behindMain: typeof behindMain === 'number' && Number.isFinite(behindMain) ? behindMain : null,
      branchLabel: branch === null || branch === 'detached' ? null : branch,
      prodWhy: liveTruth?.kind === 'unknown' ? liveTruth.why : missingProductionPart !== '' ? missingProductionPart
        : otherRepo ? null : runtimeWhy(factsForState, lineLang),
    });

    // Every repository this session worked in is part of ONE task (owner,
    // 2026-10-27): each is measured up to its production branch, and the task
    // is only as far as its slowest repository (branch-state.ts taskState).
    const sameDir = (a: string, b: string) => (process.platform === 'win32' ? resolve(a).toLowerCase() === resolve(b).toLowerCase() : resolve(a) === resolve(b));
    const jobsIn = (dir: string) => this.merges.list()
      .filter((j) => j.sessionId === snap.id && sameDir(j.where, dir))
      .sort((a, b) => a.at.localeCompare(b.at));
    const otherRepos = await Promise.all(snap.repos.map(async (r): Promise<TaskRepo> => {
      const [facts, dirty] = await Promise.all([measureBranchFacts(r.dir), dirtyCount(r.dir).catch(() => ({ error: 'git failed' }))]);
      const jobs = jobsIn(r.dir);
      const lastJob = jobs.at(-1) ?? null;
      const landed = jobs.filter((j) => j.state === 'merged').at(-1) ?? null;
      const otherProd = facts.target === null ? null : await productionBranch(r.dir, facts.target).catch(() => null);
      const prodName = typeof otherProd === 'string' && otherProd !== 'none' && otherProd !== facts.target ? otherProd : null;
      // Local production branch: what a ship of that repository moves and pushes.
      const shipped = landed !== null && prodName !== null
        ? await holdsWork(r.dir, facts.target ?? 'development', landed.tip, prodName).catch(() => null)
        : null;
      // On its production branch: live only by the rail's own measurement (sites, edge, migrations), read from its cache.
      const truth = shipped === true && landed !== null && landed.tip !== '' ? this.productionTruth.get(landed, landed.tip) : undefined;
      if (shipped === true && landed !== null && landed.tip !== '' && truth === undefined) this.productionTruth.refresh([{ job: landed, tip: landed.tip }]);
      const otherLive = truth === undefined || truth.kind === 'unknown' ? null : truth.kind === 'in' || truth.kind === 'none';
      const otherState = branchState({
        isRepo: facts.notRepo !== true,
        gitError: gitFailed(dirty) ? dirty.error : null,
        branch: facts.branch,
        target: facts.target,
        dirty: typeof dirty === 'number' ? dirty : null,
        ahead: facts.ahead,
        production: prodName,
        inProduction: shipped,
        remoteVerified: shipped !== null,
        lastMerge: lastJob === null ? null : { state: lastJob.state, target: lastJob.target },
        shippedLive: otherLive,
      });
      const untouched = jobs.length === 0 && facts.ahead === 0 && dirty === 0;
      return {
        label: basename(r.repo),
        state: otherState,
        line: stateLine(otherState, { target: facts.target, production: prodName, lang: lineLang, stuckTarget: lastJob?.target ?? null, ...(truth?.kind === 'unknown' ? { prodWhy: truth.why } : truth?.kind === 'not-yet' && truth.missing !== undefined ? { prodWhy: truth.missing } : {}) }),
        untouched,
      };
    }));
    const combined = otherRepos.length === 0 ? { state, line, partial: false } : taskState([
      {
        label: basename(snap.workDir),
        state,
        line,
        untouched: ahead === 0 && ownedForState.dirty === 0 && jobsIn(where).length === 0,
      },
      ...otherRepos,
    ]);

    return {
      branch,
      target,
      dirty: ownedForState.dirty,
      dirtyBefore: ownedForState.dirtyBefore,
      ahead,
      merged: last === null ? null : { branch: last.branch, at: last.at, into: target },
      canShip: shipReason === null,
      shipReason,
      gitError: null,
      dir: where,
      worktree: linked,
      production,
      inProduction: verifiedProduction,
      remoteVerified,
      state: combined.state,
      line: combined.line,
      tone: combined.partial ? 'warn' : stateTone(combined.state),
      dots: stepDots(combined.state),
      partial: combined.partial,
      scratchCount,
      behindMain: typeof behindMain === 'number' && Number.isFinite(behindMain) ? behindMain : null,
      runningCommit,
      runningClean,
      runningHealthy,
      headCommit,
      evidence,
    };
  }

  /**
   * How many of the loose files in `where` this session wrote.
   *
   * `dirtyBefore: null` means ownership is UNKNOWN -- a session older than the
   * `baseline` record, or a measurement that failed -- and `dirty` is then the
   * folder's whole count, which the panel words as such. A folder the session
   * moved into (its own worktree) has no leftovers to subtract: all of it is
   * the session's.
   */
  private async ownedDirty(
    snap: SessionSnapshot,
    where: string,
    total: number,
  ): Promise<{ dirty: number; dirtyBefore: number | null }> {
    const same = (a: string, b: string) => {
      const n = (p: string) => (process.platform === 'win32' ? resolve(p).toLowerCase() : resolve(p));
      return n(a) === n(b);
    };
    if (snap.movedTo !== undefined && same(where, snap.movedTo.dir)) return { dirty: total, dirtyBefore: 0 };
    const base = snap.records.find((r) => r.t === 'baseline');
    if (base === undefined || base.t !== 'baseline') return { dirty: total, dirtyBefore: null };
    if (!same(base.workDir, where)) {
      console.warn(`session ${snap.id}: baseline is for ${base.workDir}, the work is in ${where}; ownership unknown`);
      return { dirty: total, dirtyBefore: null };
    }
    if (total === 0) return { dirty: 0, dirtyBefore: 0 };
    const now = await inspect(where, 'HEAD').catch((e: unknown) => {
      console.warn(`session ${snap.id}: could not list loose files in ${where}: ${String(e)}`);
      return null;
    });
    // `inspect` does not check every git call it makes; an empty list while
    // `git status` just counted files is a failed measurement, not "none".
    if (now === null || now.files.length === 0) {
      if (now !== null) console.warn(`session ${snap.id}: git status counts ${total} loose files, the file list is empty; ownership unknown`);
      return { dirty: total, dirtyBefore: null };
    }
    const hashes = new Map(await Promise.all(now.files.map(async (f) => [f.path, await contentHash(where, f.path)] as const)));
    const split = splitDirty(now, hashes, new Map(base.files.map((f) => [f.path, f])));
    return { dirty: split.own, dirtyBefore: split.before };
  }

  private async body(req: IncomingMessage): Promise<Record<string, unknown>> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString('utf8');
    if (raw === '') return {};
    try {
      return JSON.parse(raw) as Record<string, unknown>;
    } catch {
      // The parser's own message QUOTES the offending input, and one of these
      // routes carries an API key. Replaced with a fixed string: a malformed
      // body is the sender's problem and the position of the bad token is not
      // worth echoing a secret to learn.
      throw new BadRequestBody();
    }
  }

  private json(res: ServerResponse, status: number, value: unknown): undefined {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(value));
    return undefined;
  }

  /**
   * The Team tab's routes. Every answer carries the fresh `cloud` status so
   * the panel redraws from the daemon's truth rather than from its own guess.
   *
   * A cloud refusal is answered 400 (502 when the cloud could not be reached),
   * never the cloud's own 401/403: the page reads a 401 from this daemon as
   * "your token for THIS Senka is wrong", which is a different problem.
   */
  private async cloudRoute(path: string, req: IncomingMessage, res: ServerResponse, url: URL): Promise<undefined> {
    const c = this.cloud;
    const str = (b: Record<string, unknown>, k: string): string => (typeof b[k] === 'string' ? (b[k] as string) : '');
    const done = (extra: Record<string, unknown> = {}): undefined => {
      // A sign-in or refresh may have minted new tokens; the redactor learns them
      // before anything else can format an error that quotes one.
      useKnownSecrets(c.secretValues());
      return this.json(res, 200, { ok: true, ...extra, cloud: c.status(), board: this.presence.status(), cloudUsage: this.cloudUsage.status(), cloudResults: this.cloudResults.status(), desktopJobs: this.desktopJobs.status(), cloudWorker: loadWorkerConfig(this.opts.stateRoot) });
    };
    const post = req.method === 'POST';

    try {
      if (path === '/api/cloud' && req.method === 'GET') {
        const st = c.status();
        // A failed list is NOT "no teams": the panel would offer "create a team"
        // to someone already on one. The reason goes back beside the null.
        let teams: unknown = null;
        let teamsError: string | null = null;
        let emailInvitedTeams: unknown = null;
        // Opening the Team tab IS the question "am I on a team?", so it asks the cloud. The machines
        // poll (every 30 s while Computers is open) asks only for a member: off a team nothing is sent unasked.
        const machines = url.searchParams.get('machines') === '1';
        if (st['signedIn'] === true && (st['member'] === true || !machines)) {
          try {
            teams = await c.teams();
          } catch (e) {
            teamsError = e instanceof Error ? e.message : String(e);
          }
          try {
            emailInvitedTeams = await c.emailInvitedTeams();
          } catch (e) {
            // Quietly ignore: the feature may not be deployed yet. The panel
            // falls back to the old "no invite" screen.
          }
        }
        // Settings -> Cloud "Where Senka runs" asks with ?machines=1 (the other
        // callers poll and do not pay for the board read): every computer and
        // cloud worker on the team's job board, and the hub this computer
        // sends Claude steps to -- by host only, never its token.
        if (!machines) return done({ teams, teamsError, emailInvitedTeams });
        let workers: unknown = null;
        let workersError: string | null = null;
        if (st['member'] === true && this.presence.status().installed !== false) {
          try {
            workers = (await new JobBoard(c).workers()).map((w) => {
              // capabilities is whatever the worker's last heartbeat sent.
              const claims = (w.capabilities as { claims?: unknown } | null)?.claims;
              return {
                id: w.id,
                kind: w.kind,
                label: w.label,
                lastSeenAt: w.last_seen_at,
                claims: Array.isArray(claims) ? claims.filter((k) => typeof k === 'string') : [],
              };
            });
          } catch (e) {
            workersError = e instanceof Error ? e.message : String(e);
          }
        }
        const hub = readHubTarget(lookupKey) ?? c.hubTarget();
        return done({ teams, teamsError, emailInvitedTeams, machines: { workers, workersError, hub: hub === null ? null : { host: new URL(hub.url).host } } });
      }
      if (path === '/api/cloud/config' && req.method === 'PUT') {
        const b = await this.body(req);
        await c.setConfig(str(b, 'url'), str(b, 'key'));
        return done();
      }
      if (path === '/api/cloud/sign-up' && post) {
        const b = await this.body(req);
        const r = await c.signUp(str(b, 'email'), str(b, 'password'));
        return done(r);
      }
      if (path === '/api/cloud/sign-in' && post) {
        const b = await this.body(req);
        await c.signIn(str(b, 'email'), str(b, 'password'));
        return done();
      }
      // No password: a code (or link) by email. Every door below ends in the
      // same Senka Cloud account for the same email (cloud.ts adoptSession).
      if (path === '/api/cloud/code' && post) {
        const b = await this.body(req);
        await c.sendSignInCode(str(b, 'email'));
        return done();
      }
      if (path === '/api/cloud/code/verify' && post) {
        const b = await this.body(req);
        await c.signInWithCode(str(b, 'email'), str(b, 'code'));
        return done();
      }
      // With an app account (config/sign-in.json): the app sends the code,
      // the cloud's app-sign-in function vouches for the email.
      if (path === '/api/cloud/app/code' && post) {
        const b = await this.body(req);
        await c.sendAppCode(c.signInApp(str(b, 'app')), str(b, 'email'));
        return done();
      }
      if (path === '/api/cloud/app/verify' && post) {
        const b = await this.body(req);
        await c.signInWithApp(c.signInApp(str(b, 'app')), str(b, 'email'), str(b, 'code'));
        return done();
      }
      // Passkeys: the page runs the browser ceremony, the daemon relays to the
      // cloud's passkey function. Signing in ends in the same adoptSession.
      if (path === '/api/cloud/passkey/login-options' && post) {
        const b = await this.body(req);
        return done({ options: await c.passkeyLoginOptions(str(b, 'origin')) });
      }
      if (path === '/api/cloud/passkey/login' && post) {
        const b = await this.body(req);
        await c.signInWithPasskey(str(b, 'origin'), b['credential']);
        return done();
      }
      if (path === '/api/cloud/passkey/register-options' && post) {
        const b = await this.body(req);
        return done({ options: await c.passkeyRegisterOptions(str(b, 'origin')) });
      }
      if (path === '/api/cloud/passkey/register' && post) {
        const b = await this.body(req);
        await c.registerPasskey(str(b, 'origin'), b['credential'], typeof b['label'] === 'string' ? b['label'] : '');
        return done();
      }
      if (path === '/api/cloud/passkeys' && req.method === 'GET') {
        return done({ passkeys: await c.listPasskeys() });
      }
      if (path === '/api/cloud/passkey/delete' && post) {
        const b = await this.body(req);
        await c.deletePasskey(str(b, 'id'));
        return done();
      }
      if (path === '/api/cloud/sign-out' && post) {
        await c.signOut();
        return done();
      }
      // One click for the owner: the worker's own account, its enrolment, and
      // every secret delivered to the target named in <stateRoot>/cloud-worker.json
      // (Fly: staged, deploying is separate; ssh: written and restarted) --
      // values never leave this process except into flyctl's / ssh's stdin
      // (cloud-setup.ts). No target configured = refused, never a guessed app.
      if (path === '/api/cloud/worker-setup' && post) {
        // One at a time: a second press (two tabs, a redraw mid-run) would make
        // a second worker and overwrite the first one's secrets in Fly.
        if (this.workerSetupRunning) {
          return this.json(res, 409, { ok: false, error: 'a cloud worker setup is already running; wait for it to finish' });
        }
        this.workerSetupRunning = true;
        try {
          await this.body(req);
          const cfg = loadWorkerConfig(this.opts.stateRoot);
          if (cfg.problem !== null) throw new CloudError(`${cfg.file} cannot be used: ${cfg.problem}`, 400);
          const t = cfg.target;
          if (t === null) throw new CloudError(`no cloud worker target is configured; set one in ${cfg.file}`, 400);
          if (t.kind === 'fly') return done({ setup: await setupCloudWorker({ owner: c, app: t.app, runFly: flyctlRunner(), lookupKey }) });
          // ssh REPLACES the running worker: the ones enrolled before are
          // listed first (from the board, never from the server's env file)
          // so the result can name each one left idle.
          let before: { id: string; kind: string; label: string }[] | null = null;
          let beforeWhy = '';
          try {
            before = await new JobBoard(c).workers();
          } catch (e) {
            beforeWhy = e instanceof Error ? e.message : String(e);
          }
          const setup = await setupCloudWorker({ owner: c, app: t.host, runFly: flyctlRunner(), ssh: { host: t.host, envPath: t.envPath, restartCmd: t.restartCmd, run: sshRunner() }, lookupKey });
          const extra = before === null
            ? [`could not list the workers enrolled before (${beforeWhy}); an older one may still be listed on the board, idle`]
            : previousWorkerWarnings(before, setup.workerId, t.host);
          return done({ setup: { ...setup, warnings: [...setup.warnings, ...extra] } });
        } finally {
          this.workerSetupRunning = false;
        }
      }
      if (path === '/api/cloud/reset-password' && post) {
        const b = await this.body(req);
        await c.resetPassword(str(b, 'email'));
        return done();
      }
      if (path === '/api/cloud/reset-password/complete' && post) {
        const b = await this.body(req);
        await c.completeReset(str(b, 'email'), str(b, 'code'), str(b, 'password'));
        return done();
      }
      if (path === '/api/cloud/team' && post) {
        const b = await this.body(req);
        const teamId = await c.createTeam(str(b, 'name'), str(b, 'displayName'));
        return done({ teamId });
      }
      if (path === '/api/cloud/join' && post) {
        const b = await this.body(req);
        const teamId = await c.joinTeam(str(b, 'code'), str(b, 'displayName'));
        return done({ teamId });
      }
      if (path === '/api/cloud/my-name' && post) {
        const b = await this.body(req);
        await c.setMyName(str(b, 'name'));
        return done();
      }
      if (path === '/api/cloud/select' && post) {
        const b = await this.body(req);
        await c.selectTeam(str(b, 'teamId'));
        return done();
      }
      if (path === '/api/cloud/members' && req.method === 'GET') {
        return done({ members: await c.roster() });
      }
      if (path === '/api/cloud/members/remove' && post) {
        const b = await this.body(req);
        return done({ removed: await c.removeMember(str(b, 'userId')) });
      }
      if (path === '/api/cloud/members/role' && post) {
        const b = await this.body(req);
        const role = str(b, 'role');
        if (role !== 'admin' && role !== 'member') return this.json(res, 400, { ok: false, error: 'role is admin or member' });
        return done({ changed: await c.setRole(str(b, 'userId'), role) });
      }
      if (path === '/api/cloud/members/owner' && post) {
        const b = await this.body(req);
        return done({ changed: await c.transferOwnership(str(b, 'userId')) });
      }
      if (path === '/api/cloud/leave' && post) {
        return done({ left: await c.leaveTeam() });
      }
      if (path === '/api/cloud/team/delete' && post) {
        const b = await this.body(req);
        return done({ deleted: await c.deleteTeam(str(b, 'name')) });
      }
      if (path === '/api/cloud/invites' && req.method === 'GET') {
        return done({ invites: await c.invites() });
      }
      if (path === '/api/cloud/invites' && post) {
        const b = await this.body(req);
        const role = str(b, 'role') === 'admin' ? 'admin' : 'member';
        return done({ code: await c.invite(role) });
      }
      if (path === '/api/cloud/invites' && req.method === 'DELETE') {
        return done({ revoked: await c.revokeInvite(url.searchParams.get('code') ?? '') });
      }
      if (path === '/api/cloud/email-invites' && req.method === 'GET') {
        try {
          return done({ invites: await c.pendingEmailInvites() });
        } catch (e) {
          // A cloud that predates the email-invite migration: no list, not an error (as hub-routes does).
          if (e instanceof CloudError && e.isUnavailable()) return done({ invites: [], available: false });
          throw e;
        }
      }
      if (path === '/api/cloud/email-invites' && post) {
        const b = await this.body(req);
        const role = str(b, 'role') === 'admin' ? 'admin' : 'member';
        return done({ id: await c.emailInvite(str(b, 'email'), role) });
      }
      if (path === '/api/cloud/email-invites/accept' && post) {
        const b = await this.body(req);
        return done({ teamId: await c.acceptEmailInvite(str(b, 'displayName') ?? '') });
      }
      if (path === '/api/cloud/email-invites/resolve' && post) {
        const b = await this.body(req);
        const status = str(b, 'status');
        if (status !== 'rejected') return this.json(res, 400, { ok: false, error: 'an unused invite can only be rejected' });
        return done({ ok: await c.resolveEmailInvite(str(b, 'inviteId'), status) });
      }
      if (path === '/api/cloud/email-invites' && req.method === 'DELETE') {
        return done({ cancelled: await c.cancelEmailInvite(url.searchParams.get('id') ?? '') });
      }
      if (path === '/api/cloud/usage' && req.method === 'GET') {
        const days = Number(url.searchParams.get('days') ?? '30');
        return done(await c.usage(Number.isFinite(days) ? days : 30));
      }
      if (path === '/api/cloud/flush' && post) {
        await c.flush();
        return done();
      }
      // Who may use which model on the hub (hub-routes.ts). The database decides
      // who may change it; its refusal (42501) comes back as 403.
      const hr = await hubPolicyRoute({ cloud: c, hubTarget: () => readHubTarget(lookupKey) ?? c.hubTarget() }, req.method ?? '', path, () => this.body(req));
      if (hr !== null) {
        if (hr.status === 200) return done(hr.body);
        return this.json(res, hr.status, { ...hr.body, cloud: c.status() });
      }
      // Team skills and session shares (team-routes.ts). Their own errors that
      // mean "not possible here" come back as 200 {available:false}; the rest
      // are thrown into the catch below and mapped like every other route.
      const tk = await teamKnowledgeRoute(
        {
          cloud: c,
          store: this.store,
          teamSkills: this.teamSkills,
          localSkills: (repo) =>
            this.opts.skills === undefined
              ? Promise.resolve({ entries: [], skipped: [] })
              : cachedSkillIndex({ ...this.opts.skills, ...(repo !== undefined ? { repoRoot: repo } : {}) }),
          shareWorkDir: join(this.opts.stateRoot, 'shared-work'),
        },
        req.method ?? '',
        path,
        () => this.body(req),
      );
      if (tk !== null) {
        if (tk.status === 200) return done(tk.body);
        return this.json(res, tk.status, { ...tk.body, cloud: c.status() });
      }
      return this.json(res, 404, { ok: false, error: `no such cloud route: ${req.method ?? ''} ${path}` });
    } catch (e) {
      if (e instanceof BadRequestBody) return this.json(res, 400, { ok: false, error: 'the request body is not valid JSON' });
      // The cloud unreachable or failing -> 502; the cloud refusing -> 400;
      // anything else is a bug HERE -> 500, and logged, since the panel alone
      // would read it as a bad request.
      let status: number;
      if (e instanceof CloudError) status = e.status === 0 || e.status >= 500 ? 502 : 400;
      else {
        status = 500;
        console.error(`cloud route ${req.method ?? ''} ${path} failed: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
      }
      return this.json(res, status, { ok: false, error: e instanceof Error ? e.message : String(e), cloud: c.status() });
    }
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const path = url.pathname;

    // Before anything else, including the static files. There is exactly one
    // way into this daemon and this is the top of it -- a check placed per
    // route is a check that a future route forgets.
    //
    // The token is read from the query string ONLY for the event stream, where
    // the browser's EventSource cannot set a header. URLs are logged by
    // proxies, kept in history and pasted into chats, so everywhere else it
    // must be Authorization.
    // The PAGE is served without a token; the API is not.
    //
    // Measured 2026-09-19: with the whole surface gated, a phone opening the
    // address got a raw 401 JSON body -- the screen that asks for a token could
    // never be reached, because reaching it required the token. A login screen
    // behind the login.
    //
    // What is exposed by letting the shell through: an HTML file, a stylesheet
    // and a script, all of which are in a public-shaped repo and contain no
    // data. Every byte that is actually the owner's -- sessions, providers,
    // costs, the machine's filesystem -- sits behind /api/ and stays gated.
    // `/mcp` (mcp-server.ts) is the API by another name and gets the same gate.
    // A box's MCP door (box-door.ts): NOT the owner's API and not reached as
    // the owner. Its only key is the per-run token, checked there; an unknown
    // id and a wrong token answer the same 401. Nothing else is served here.
    if (path.startsWith('/box-door/')) return this.boxDoors.serve(req, res, path.slice('/box-door/'.length));

    const isApi = path.startsWith('/api/') || path === '/mcp';
    // The address as authorisation must see it: a loopback connection whose
    // other end is not one of the owner's own programs -- Docker's proxy, a
    // tunnel -- is NOT this machine's owner (peer-process.ts). Asked only where
    // it decides something (the API and published pages); the shell's static
    // files are public anyway, and asking there would cost every page load.
    // Every authorise() below uses this, never the raw address.
    // Not asked at all when nothing is configured to ask WHO anyone is (no
    // token, no people): authorise() then lets every caller through as the
    // owner, and the lookup would only add process spawns to every first
    // request -- measured, enough to reorder two near-simultaneous turns.
    const asksWho = (this.opts.token ?? '') !== '' || this.people.length > 0;
    const remote = asksWho && (isApi || path.startsWith('/p/')) ? await effectiveRemote(connSocket(req)) : (connSocket(req).remoteAddress ?? '');
    const auth = { token: this.opts.token ?? '', people: this.people };
    const headers = req.headers as Record<string, string | string[] | undefined>;
    const action = isApi ? ownerAction(req.method ?? 'GET', url, asksWho) : null;
    const granted = action === null ? undefined : this.ownerGrants.who(headers, action, auth);
    const verdict = granted !== undefined ? ({ ok: true, who: granted } as const)
      : isApi
        ? authorise(auth, { headers, remoteAddress: remote }, path.endsWith('/events') ? (url.searchParams.get('token') ?? undefined) : undefined)
        : ({ ok: true, who: 'owner' } as const);
    if (!verdict.ok) {
      // Said in the refusal: an owner locked out by an unlisted program or a
      // failed lookup must be able to see why, not just "needs a token".
      const note = remoteNote(remote);
      return this.json(res, verdict.status, { error: note === null ? verdict.reason : `${verdict.reason} -- ${note}` });
    }

    /**
     * Who this request is, established once, here.
     *
     * Every attribution downstream reads this and nothing else. The moment a
     * name could also arrive in a request body, attribution becomes a claim
     * the sender makes about themselves -- which is worth nothing, and worse
     * than nothing because the transcript would look authoritative.
     */
    let actor = verdict.who;

    // `Origin: null` is a sandboxed document -- a published page (pages.ts) --
    // or a file:// page. Neither is the Senka UI, and on loopback auth.ts would
    // call it the owner: loopback trust is an ambient credential, like a cookie.
    // Checked before /mcp too: `/mcp` counts as the API (isApi) and is the
    // same ambient credential.
    if (isApi && req.headers['origin'] === 'null') {
      return this.json(res, 403, { ok: false, error: 'requests from a sandboxed page (Origin: null) are refused' });
    }

    // An authenticated client has to prove its authority for protected actions.
    // The general loopback identity is still used by ordinary session traffic.
    if ((action !== null || path === OWNER_GRANTS_PATH) && granted === undefined
      && !freshSetupOwner(auth, path, connSocket(req).remoteAddress, req.headers['host'])) {
      const strict = explicitOwner(auth, headers);
      if (!strict.ok) return this.json(res, strict.status, { ok: false, error: strict.reason });
      actor = strict.who;
    }
    if (path === OWNER_GRANTS_PATH) {
      res.setHeader('Cache-Control', 'no-store');
      if (req.method === 'DELETE') {
        const revoked = this.ownerGrants.revoke(url.searchParams.get('id') ?? '');
        return this.json(res, revoked ? 200 : 404, { ok: revoked });
      }
      if (req.method !== 'POST') return this.json(res, 405, { ok: false, error: 'POST or DELETE' });
      const b = await this.body(req);
      const target = typeof b['path'] === 'string' ? URL.parse(b['path'], url.origin) : null;
      const scope = target !== null && target.origin === url.origin && target.hash === '' && typeof b['method'] === 'string'
        ? ownerAction(b['method'].toUpperCase(), target, true)
        : null;
      if (scope === null || typeof b['expiresInSeconds'] !== 'number') {
        return this.json(res, 400, { ok: false, error: 'give one protected method and path, and expiresInSeconds' });
      }
      try {
        return this.json(res, 201, { ok: true, ...this.ownerGrants.issue(scope, actor, b['expiresInSeconds']) });
      } catch (e) {
        return this.json(res, 400, { ok: false, error: String(e) });
      }
    }

    // Senka as an MCP server (mcp-server.ts): thin wrappers over the routes
    // below, re-entered with this caller's own headers, and over send().
    if (path === '/mcp') {
      return serveMcp(req, res, {
        actor,
        route: (m, p, b) => routeInProcess((q, s) => this.handle(q, s), req, m, p, b),
        // A sub-session waiting for a slot reads as running: it has been asked and will answer.
        isRunning: (id) => this.busy.has(id) || this.childQueue.isQueued(id),
        hasHeldProposal: (id) => [...this.proposals.values()].some((h) => h.sessionId === id),
        startTurn: (id, text, prefer) => this.queueTurn(id, text, prefer, actor),
      });
    }

    // Published pages: served sandboxed, authorised by share token or sign-in.
    const pageAuth = () =>
      authorise(
        { token: this.opts.token ?? '', people: this.people },
        { headers: req.headers as Record<string, string | string[] | undefined>, remoteAddress: remote },
      );
    if (path.startsWith(DL_PREFIX) && (req.method === 'GET' || req.method === 'HEAD')) {
      // A file the session saved for the owner (downloads.ts): the signature in the address is the key, like a page's share token.
      let rel = '';
      try {
        rel = path.slice(DL_PREFIX.length).split('/').map(decodeURIComponent).join('/');
      } catch {
        // a malformed escape is not a file
      }
      const file = rel === '' ? null : dlResolve(this.opts.token ?? '', downloadsRoot(this.opts.stateRoot), rel, url.searchParams.get('s') ?? '');
      const st = file === null ? null : await stat(file).catch(() => null);
      if (file === null || st === null || !st.isFile()) {
        res.writeHead(404, { 'content-type': 'text/plain' });
        res.end('not found');
        return;
      }
      const kind = mediaKind(`http://x/${encodeURIComponent(basename(file))}`);
      const inline = kind === 'image' || kind === 'video' || kind === 'audio';
      res.writeHead(200, {
        'content-type': DL_TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream',
        'content-length': String(st.size),
        'content-disposition': `${inline ? 'inline' : 'attachment'}; filename="${basename(file).replace(/[^w. -]/g, '_')}"`,
        'content-security-policy': "sandbox; default-src 'none'",
        'x-content-type-options': 'nosniff',
        'cache-control': 'no-store',
      });
      if (req.method === 'HEAD') res.end();
      else createReadStream(file).on('error', () => res.destroy()).pipe(res);
      return;
    }
    if (await pageRoute(req, res, path, url, { store: this.pages, viewer: pageAuth, written: (id) => void this.track(() => this.sendPromptPage(id)) })) return;
    if (isApi && (await pagesApiRoute(req, res, path, isOwner(actor, this.people), { store: this.pages, online: this.onlinePages }))) return;

    /**
     * What one worker changed, per file.
     *
     * Read on demand rather than carried in the run's result: five diffs at
     * once is a wall of text, and reading five worktrees to draw a panel
     * nobody has opened is work done for nothing.
     *
     * Restricted to `fanout/*` branches. This daemon runs shell commands, and
     * a path taken from a query string is the shape of a traversal bug; the
     * prefix check is what keeps this a read of the daemon's own worktrees.
     */
    if (path === '/api/cloud' || path.startsWith('/api/cloud/')) {
      // The team account is the person who owns THIS machine. A colleague
      // reaching this Senka with their own token must not sign it in to, or
      // manage, anyone's team.
      if (!isOwner(actor, this.people)) {
        return this.json(res, 403, { ok: false, error: 'only the owner of this Senka manages its team account' });
      }
      return this.cloudRoute(path, req, res, url);
    }

    if (path === '/api/work') {
      const branch = url.searchParams.get('branch') ?? '';
      if (!branch.startsWith('fanout/')) {
        return this.json(res, 400, { ok: false, error: 'not a fan-out branch' });
      }

      // The repo is a property of the SESSION, not of the daemon: there is no
      // daemon-wide working directory, and assuming process.cwd() would read
      // the wrong repository for every session that names another one.
      const sid = url.searchParams.get('session') ?? '';
      const snap = sid === '' ? null : await this.store.load(sid).catch(() => null);
      if (snap === null) return this.json(res, 400, { ok: false, error: 'unknown session' });

      let listed: readonly AbandonedWorktree[];
      try {
        listed = await findAbandoned(snap.workDir);
      } catch (e) {
        return this.json(res, 200, { ok: false, error: `could not list the worktrees: ${e instanceof Error ? e.message : String(e)}` });
      }
      const found = listed.find((w) => w.branch === branch);
      if (found === undefined) {
        // A cleaned-up worktree is the normal end of a run, not an error. Said
        // plainly, because an empty panel would read as "changed nothing".
        return this.json(res, 200, { ok: false, error: `no worktree for ${branch}; it may have been cleaned up` });
      }

      /**
       * The base is where this BRANCH began, not where the repo is now.
       *
       * Measured 2026-09-20 and it is not a subtlety: asking for HEAD compared
       * a week-old worktree against a main that had moved eleven commits, and
       * reported every one of those commits as lines the worker had DELETED.
       * Three different workers came back with identical numbers, which is the
       * only reason it was caught.
       *
       * `merge-base` answers the question actually being asked -- what did
       * this worker change relative to where it started -- and keeps answering
       * it correctly however far the repo moves afterwards.
       */
      const base = await mergeBase(found.dir, branch);
      const work = base === null ? null : await inspect(found.dir, base);
      return this.json(res, 200, work === null
        ? { ok: false, error: 'could not read that worktree' }
        : { ok: true, branch, dir: found.dir, ...work });
    }

    // Web Push (push-routes.ts). The public key is public by definition;
    // subscribing, unsubscribing and the test are credential routes (see above).
    if (
      await pushRoute(path, req, res, {
        push: this.push,
        token: this.opts.token ?? '',
        people: this.people,
        body: (r) => this.body(r),
        json: (r, s, v) => this.json(r, s, v),
      })
    ) {
      return;
    }

    // Scheduled and one-shot future turns (schedule-routes.ts): reading is open
    // to any authenticated actor, every write is owner-only.
    if (
      await scheduleRoute(path, req, res, actor, {
        schedules: this.schedules,
        people: this.people,
        isBusy: (id) => this.busy.has(id),
        fireNow: (s) => {
          void this.track(() => this.fireSchedule(s).catch((e: unknown) => console.error(`schedule "${s.name}" (${s.id}): ${String(e)}`)));
        },
        body: (r) => this.body(r),
        json: (r, s, v) => this.json(r, s, v),
        cloudSchedules: cloudScheduleApi(this.cloud),
      })
    ) {
      return;
    }

    // The owner's supervisor choice (supervisor-settings.ts): read by anyone, changed by the owner.
    if (
      await supervisorRoute(path, req, res, actor, {
        stateRoot: this.opts.stateRoot,
        people: this.people,
        providers: () => this.registry.effective().providers,
        up: () => this.router.eligible([]).map((p) => p.id),
        body: (r) => this.body(r),
        json: (r, s, v) => this.json(r, s, v),
      })
    ) {
      return;
    }

    // The computers checks run on, and how much of each (computers.ts): the owner's list.
    if (
      await computersRoute(path, req, res, actor, {
        root: join(import.meta.dirname, '..'),
        people: this.people,
        body: (r) => this.body(r),
        json: (r, s, v) => this.json(r, s, v),
      })
    ) {
      return;
    }

    // Profile: whoami, the profile, the avatar (profile-routes.ts).
    if (
      await profileRoute(path, req, res, actor, {
        profiles: this.profiles,
        stateRoot: this.opts.stateRoot,
        people: this.people,
        named: this.people.length > 0,
        body: (r) => this.body(r),
        json: (r, s, v) => this.json(r, s, v),
      })
    ) {
      return;
    }

    // Export / import of keys and settings (transfer-routes.ts): owner, loopback only.
    if (
      await transferRoute(path, req, res, {
        keys: this.keys,
        stateRoot: this.opts.stateRoot,
        isOwner: isOwner(actor, this.people),
        // This machine's own Tailscale / LAN address counts: the Senka window
        // reaches the daemon through its certificate name (auth.ts isThisMachine).
        // The address list is read only for these routes, off the event loop.
        isLoopback: isLoopback(remote) || (path.startsWith('/api/transfer/') && isThisMachine(remote, await this.statusReachable())),
        refreshQuietly: () => this.refreshQuietly(),
        learn: (v) => useKnownSecrets(v),
        body: (r) => this.body(r),
        json: (r, s, v) => this.json(r, s, v),
      })
    ) {
      return;
    }

    // Accounts, the key store and the provider overlay (credential-routes.ts).
    // The local owner authority check above already covered credential routes.
    if (
      await credentialRoutes(path, req, res, url, {
        keys: this.keys,
        registry: this.registry,
        refreshQuietly: () => this.refreshQuietly(),
        verifyProvider: (id, model, place) => this.verifyProvider(id, model, place),
        hubSignIn: (id, body) => this.hubSignInStep(id, body),
        providerStatus: () => this.providerStatus(),
        retiredForPanel: () => this.retiredForPanel(),
        body: (r) => this.body(r),
        json: (r, s, v) => this.json(r, s, v),
      })
    ) {
      return;
    }

    /**
     * Stop, so that the launcher starts a fresh one.
     *
     * This process does NOT start its own successor. A spawned child would
     * race the parent for the port, and a detached one is invisible to the
     * scheduled task that is supposed to own it. Exiting with an agreed code
     * and letting run-daemon.ps1 loop keeps both problems out of here.
     *
     * Refused outright when nothing would bring it back. Any other launch --
     * `npm run dev`, start.ps1 -- exits into nothing, and a 409 saying so is
     * far better than a dead daemon and a page that cannot reach it.
     *
     * Authorisation is the same `authorise()` every route already passed.
     * Nothing stronger is added: whoever can send a message to this daemon
     * can already have it run commands, which is a larger authority than
     * restarting it.
     */
    // Which Senka is running, and whether GitHub has a newer one. Anyone who may
    // talk to this daemon may ask; only its owner may install.
    if (path === '/api/version' && req.method === 'GET') {
      if (url.searchParams.get('check') === '1' && this.updatesOn() && isOwner(actor, this.people)) await this.refreshUpdate();
      // `dir`: install.ps1 restarts this daemon onto new code only when it runs
      // from the copy being installed -- on the owner's machine the port is
      // held by the live folder's daemon, which an install elsewhere must not touch.
      return this.json(res, 200, { running: this.loadedVersion, dir: this.ownDir, update: this.updateState, updating: this.updating });
    }

    // The Stvorio room's learning loop: its state, and "open the weekly report now".
    if (path === '/api/room' && req.method === 'GET') {
      return this.json(res, 200, { ok: true, observer: this.roomObserver.status(), digest: this.roomDigest.status() });
    }
    if (path === '/api/room/digest' && req.method === 'POST') {
      if (!isOwner(actor, this.people)) return this.json(res, 403, { ok: false, error: 'only the owner of this machine opens the team digest' });
      await this.roomObserver.flush();
      const outcome = await this.roomDigest.tick(true);
      const ok = outcome.kind === 'opened';
      return this.json(res, ok ? 200 : 409, { ok, outcome });
    }

    // What the Senka window (app/main.js) needs and the page does not: the
    // chat column's config, and every message sent to the owner's phone after
    // `since` -- the SAME ones, so the corner of the screen and the phone can
    // never disagree about what is news. `mark` is the newest one's stamp, to
    // ask from next time; without `since` only the mark is handed out, so a
    // window that just opened replays nothing.
    if (path === '/api/desktop' && req.method === 'GET') {
      if (!isOwner(actor, this.people)) return this.json(res, 403, { ok: false, error: "only the owner's own window reads the owner's notifications" });
      const since = url.searchParams.get('since');
      const sent = this.push.sentSince(0);
      const notices = since === null || !/^\d{1,16}$/.test(since) ? [] : sent.filter((m) => m.at > Number(since));
      return this.json(res, 200, { ok: true, mark: sent.at(-1)?.at ?? 0, notices, chat: this.opts.chat ?? null });
    }

    if (path === '/api/update' && req.method === 'POST') {
      if (!isOwner(actor, this.people)) {
        return this.json(res, 403, { ok: false, error: 'only the owner of this machine can update Senka' });
      }
      if (!this.updatesOn()) {
        return this.json(res, 409, { ok: false, error: 'updates are off for this daemon (it was not started by a Senka launcher)' });
      }
      if (this.updating !== null) {
        return this.json(res, 409, { ok: false, error: `an update is already running (${this.updating})` });
      }
      // Asked again at the click, not trusted from the last hourly check: the
      // copy may have been edited or updated by hand since.
      const now = await this.refreshUpdate();
      if (now.state !== 'available') {
        const why = now.state === 'current' ? 'this is already the newest version' : 'reason' in now ? now.reason : 'error' in now ? now.error : 'not checked yet';
        return this.json(res, 409, { ok: false, error: `nothing to update: ${why}` });
      }
      this.updating = `to ${now.latest.sha}, started ${new Date().toISOString()}`;
      const apply = this.updateCfg().apply ?? ((dir: string) => this.applyUpdateDefault(dir));
      const started = await apply(this.ownDir);
      if (!started.ok) {
        this.updating = null;
        return this.json(res, 500, { ok: false, error: started.detail });
      }
      console.log(`update ${this.updating}: ${started.detail}`);
      const log = started.log ?? join(this.ownDir, 'state', 'update.log');
      if (started.exited !== undefined) {
        void started.exited.then((code) => this.updateEnded(code, log));
      }
      // An install that neither ends nor restarts this daemon must not leave
      // "Updating" up for good: after 30 minutes it is said as a failure.
      this.updatingTimer = setTimeout(() => {
        if (this.updating === null) return;
        this.updating = null;
        this.updateState = { state: 'error', error: `the update has not finished after 30 minutes; see ${log}`, checkedAt: new Date().toISOString() };
      }, 30 * 60_000);
      this.updatingTimer.unref();
      return this.json(res, 202, {
        ok: true,
        message: `Updating to ${now.latest.sha}. Senka restarts by itself when it is done and nothing is running.`,
        detail: started.detail,
      });
    }

    if (path === '/api/restart' && req.method === 'POST') {
      if (process.env['SENKA_SUPERVISED'] !== 'runner') {
        return this.json(res, 409, {
          ok: false,
          error:
            'this daemon was not started by run-daemon.ps1, so nothing would start it again',
        });
      }

      // A restart WAITS for running work, the same as the one after a merge.
      //
      // Measured 2026-09-28: 13 launches in one day, most of them this route
      // -- the button, and other sessions calling it with curl -- and each
      // one ended every turn in flight on the spot. The merge restart already
      // waited for idle; this one did not, and it was the one used most.
      //
      // `?now=1` still cuts through, for a daemon that is wedged. Owner only:
      // it is the one call here that throws other people's work away.
      const now = url.searchParams.get('now') === '1';
      if (now && !isOwner(actor, this.people)) {
        return this.json(res, 403, { ok: false, error: 'only the owner of this machine can force a restart' });
      }
      // Names and commands for the owner; a colleague is told how many. Forced, nothing is read: a wedged daemon must still leave.
      const blockers = now ? this.restartCutOff() : holdLines(await this.restartHoldsReleased(), isOwner(actor, this.people) ? 'owner' : 'counts');
      if (!now && blockers.length > 0) {
        console.log(`restart requested through the panel; waiting for: ${blockers.join(', ')}`);
        this.planRestart();
        // 200, not the 202 of a restart under way: a script that reads only
        // the status must not take "later" for "now". The body says it too.
        return this.json(res, 200, {
          ok: true,
          deferred: true,
          waitingFor: blockers,
          message: `NOT restarted yet: Senka restarts by itself once nothing is running (waiting for: ${blockers.join(', ')})`,
        });
      }

      // Answered BEFORE exiting, and the exit waits for the response to be
      // flushed: calling process.exit straight after res.end truncates the
      // reply, and the client would report a failure for a restart that is
      // happening. 'close' as well: a caller that hangs up first never gets
      // 'finish', and the restart it asked for must still happen.
      //
      // A Copilot answer in progress is waited for, up to COPILOT_RESTART_WAIT_MS:
      // a person is looking at a chat bubble, and measured 2026-09-28 a restart
      // 4 s after an answer lost it (the turn is also recorded on disk and
      // failed on the next start, for a restart that cannot wait -- a crash).
      //
      // Claims stop at once, on EVERY restart: a claim request in flight is a
      // turn Stvorio may already have marked claimed and this side has not
      // recorded yet, so exiting then would strand it as surely as exiting
      // mid-answer. The heartbeat goes on meanwhile (stopClaiming), so the
      // next message waits for the restarted process instead of falling back.
      const bridge = this.copilot;
      bridge?.stopClaiming();
      const waitFor = bridge !== null && !bridge.idle;
      let leaving = false;
      const leave = (): void => {
        if (leaving) return;
        leaving = true;
        const exit = (): void => {
          console.log(
            now && blockers.length > 0
              ? `restart forced through the panel, cutting off: ${blockers.join(', ')}; exiting for the launcher`
              : 'restart requested through the panel; exiting for the launcher',
          );
          void this.exitForRestart();
        };
        if (bridge === null || bridge.idle) return exit();
        console.log('restart requested through the panel; waiting for the Copilot answer in progress first');
        const until = Date.now() + COPILOT_RESTART_WAIT_MS;
        const check = setInterval(() => {
          if (!bridge.idle && Date.now() < until) return;
          clearInterval(check);
          if (!bridge.idle) {
            console.log(`the Copilot answer did not finish within ${COPILOT_RESTART_WAIT_MS / 1000} s; restarting anyway -- the next start fails it if its in-flight record was saved (a line above says when it was not)`);
          }
          exit();
        }, 1_000);
      };
      res.on('finish', leave);
      res.on('close', leave);
      return this.json(res, 202, {
        ok: true,
        deferred: false,
        // The panel adds waitingForMs to its own wait for the daemon to go
        // down and come back, so a waited restart is not called dead.
        ...(waitFor ? { waitingFor: 'a Copilot answer in progress', waitingForMs: COPILOT_RESTART_WAIT_MS } : {}),
      });
    }

    /**
     * The emergency brake: the switch off in every session that is running a
     * turn with it on, plus the session on screen (`sessionId` in the body)
     * whether it is running or not -- its next turn, queued or looped, must
     * not start with the switch on. What Ctrl+Shift+X calls. Owner only, like
     * turning one on. Other idle sessions are left alone: with the switch on
     * by default they are nearly all "on", none of them is clicking, and
     * writing an off into every one would undo the default everywhere for one
     * press.
     */
    if (path === '/api/desktop/off' && req.method === 'POST') {
      if (!isOwner(actor, this.people)) {
        return this.json(res, 403, { ok: false, error: 'only the owner of this machine can change desktop control' });
      }
      const b = await this.body(req);
      const here = typeof b['sessionId'] === 'string' ? b['sessionId'] : null;
      const stopped = [...this.desktopUntil.keys()].filter((s) => this.busy.has(s) || s === here);
      // The session on screen may not be in memory yet (no turn since boot).
      if (here !== null && !stopped.includes(here) && (await this.store.load(here).catch(() => null)) !== null) stopped.push(here);
      const results = await Promise.all(stopped.map((s) => this.desktopOff(s, 'manual')));
      const unsaved = stopped.filter((_, i) => !results[i]!.persisted);
      return this.json(res, 200, { ok: unsaved.length === 0, stopped, ...(unsaved.length > 0 ? { unsaved, error: 'off now, but not saved: it is on again after a restart' } : {}) });
    }

    // The Spend tab's splitter: shares per provider (owner-set) and seven days
    // of token usage (balance.ts). Reading is open like /api/status; changing
    // how work is spread across the owner's subscriptions is owner only.
    // How full each subscription's 5-hour and weekly limit is (plan-usage.ts).
    if (path === '/api/plan-usage' && req.method === 'GET') {
      const hub = currentHubTarget(lookupKey);
      await Promise.all([
        // No Kimi key here: Kimi goes through the team's hub (hub-proxy), and so does its reading.
        lookupKey('KIMI_CODING_API_KEY') === null && hub !== null
          ? planUsage.refreshKimiHub(() => hubKimiLimits(hub))
          : planUsage.refreshKimi(lookupKey('KIMI_CODING_API_KEY')),
        // No usable agy here: Gemini runs on the team's hub (agyRunsOnHub), and so does its reading.
        hub !== null && agyRunsOnHub() ? planUsage.refreshGeminiHub(() => hubGeminiLimits(hub)) : planUsage.refreshGemini(() => agyUsageText()),
        planUsage.refreshCodex(() => codexUsageText()),
        // Claude runs on the hub when there is one (availability): its reading comes from there too.
        planUsage.refreshClaudeHub(async () => (hub === null ? null : hubClaudeLimits(hub))),
      ]);
      const deepseek = this.ledger.summary().byProvider.find((row) => row.id === 'deepseek') ?? { input: 0, output: 0, usd: 0, unpriced: 0 };
      return this.json(res, 200, {
        rows: [...planUsage.snapshot().rows, {
          provider: 'deepseek',
          label: 'DeepSeek',
          windows: [],
          seenAt: Date.now(),
          usage: { input: deepseek.input, output: deepseek.output, usd: deepseek.usd, unpriced: deepseek.unpriced },
        }],
      });
    }

    if (path === '/api/balance') {
      if (req.method === 'GET') return this.json(res, 200, this.balance.snapshot());
      if (req.method === 'PUT') {
        if (!isOwner(actor, this.people)) return this.json(res, 403, { ok: false, error: 'only the owner can change the balance' });
        const b = await this.body(req);
        let saved: Promise<void>;
        try {
          // Validation throws synchronously, before anything changes; that is
          // the only 400. A failed WRITE is not the caller's fault.
          saved = this.balance.setShares(b?.['shares']);
        } catch (e) {
          return this.json(res, 400, { ok: false, error: e instanceof Error ? e.message : String(e) });
        }
        await saved;
        // 200 either way: the shares ARE in force now. `ok: false` with the
        // problem says they were not written to disk and will not survive a
        // restart -- the panel shows that, rather than a bare status code.
        const snap = this.balance.snapshot();
        const notSaved = snap.problemKind === 'write';
        return this.json(res, 200, { ok: !notSaved, ...snap, ...(notSaved ? { error: snap.problem } : {}) });
      }
      return this.json(res, 405, { ok: false, error: 'GET or PUT' });
    }

    // Which model finishes the work: measured per provider and class
    // (scorecard.ts). Read-only, behind the same authorisation as every route.
    if (path === '/api/scorecard' && req.method === 'GET') {
      try {
        return this.json(res, 200, await readScorecard(this.scorecardFile()));
      } catch (e) {
        return this.json(res, 500, { error: `scorecard unreadable: ${String(e)}` });
      }
    }

    // The "Procesi" list: every session's background processes. Owner only.
    if (path === '/api/bg' || path.startsWith('/api/bg/')) {
      if (!isOwner(actor, this.people)) return this.json(res, 403, { ok: false, error: 'only the owner of this machine can see background processes' });
      const r = await bgRoute(this.bg, req.method ?? 'GET', path, url.searchParams);
      return this.json(res, r.status, r.body);
    }
    // The Reporting window's MCP card: start (+) or stop (x) one global server. Owner only.
    if ((path === '/api/mcp/start' || path === '/api/mcp/stop') && req.method === 'POST') {
      if (!isOwner(actor, this.people)) return this.json(res, 403, { ok: false, error: 'only the owner of this machine can start or stop MCP servers' });
      const roster = this.opts.mcpRoster;
      if (roster === undefined) return this.json(res, 409, { ok: false, error: 'the MCP roster is off (SENKA_MCP_ROSTER=0)' });
      const b = await this.body(req);
      const name = typeof b['name'] === 'string' ? b['name'] : '';
      try {
        return this.json(res, 200, { ok: true, row: await roster.setRunning(name, path.endsWith('/start')) });
      } catch (e) {
        const why = (e as Error).message;
        return this.json(res, why.startsWith('no such MCP server') ? 404 : 500, { ok: false, error: why });
      }
    }
    if (path === '/api/mcp/creative' && req.method === 'POST') {
      const owner = isOwner(actor, this.people);
      if (owner) this.opts.mcpRoster?.warm(undefined, 'creative');
      const r = await rosterResponse(this.opts.mcpRoster, owner, null);
      return this.json(res, r.status, r.body);
    }
    if (path === '/api/mcp' && req.method === 'GET') {
      const r = await rosterResponse(this.opts.mcpRoster, isOwner(actor, this.people), url.searchParams.get('repo'));
      return this.json(res, r.status, r.body);
    }
    // Settings -> Team: which of this computer's MCP servers the team may use through its hub (hub-mcp.ts).
    if (path === '/api/team/mcp') {
      if (!isOwner(actor, this.people)) return this.json(res, 403, { ok: false, error: 'only the owner of this machine can share its MCP servers' });
      if (req.method === 'POST') {
        const b = await this.body(req);
        try {
          await this.teamMcp.set(typeof b['name'] === 'string' ? b['name'] : '', b['shared'] === true);
        } catch (e) {
          const why = (e as Error).message;
          return this.json(res, why === 'not a server name' ? 400 : 500, { ok: false, error: why });
        }
        // Waits (bounded) for the hub's answer: the reply says whether members see it, not only that it was saved.
        if (this.teamMcpOffer !== null) await withDeadline(this.teamMcpOffer.poke(), 10_000);
      } else if (req.method !== 'GET') return this.json(res, 405, { ok: false, error: 'GET or POST' });
      return this.json(res, 200, { ok: true, ...(await this.teamMcpView()) });
    }

    // The rail's Copilot section changes the app's session list through the bridge (owner only):
    // "+" (open), back from history (restore), a site-only session opened here (attach), and
    // the events/folders/storyboards "+" offers (places). The app decides; Senka binds a session.
    if (path.startsWith('/api/copilot/')) {
      const post = this.reportPost;
      const list = this.copilotList;
      if (!isOwner(actor, this.people)) return this.json(res, 403, { ok: false, error: 'the owner only' });
      if (post === null || list === null) return this.json(res, 409, { ok: false, error: 'no Copilot bridge is configured' });
      const what = path.slice('/api/copilot/'.length);
      try {
        if (what === 'places' && req.method === 'GET') return this.json(res, 200, { ok: true, ...(await post({ action: 'places' })) });
        if (req.method !== 'POST' || !['open', 'restore', 'attach', 'rename', 'refresh'].includes(what)) return this.json(res, 404, { ok: false, error: 'no such route' });
        // The rail's ↻: read the site's list (and which session the browser has open) now.
        if (what === 'refresh') {
          await list.refresh();
          const err = list.current().error;
          return err === null ? this.json(res, 200, { ok: true }) : this.json(res, 502, { ok: false, error: err });
        }
        const b = await this.body(req);
        // A session with no Senka session here is renamed on the site only (the bridge checks it is the owner's).
        if (what === 'rename') {
          await post({ action: 'rename', threadId: b['threadId'], title: b['title'] });
          await list.refresh();
          return this.json(res, 200, { ok: true });
        }
        let s: AppCopilotSession | undefined;
        if (what === 'attach') {
          s = list.current().sessions.find((x) => x.threadId === b['threadId']);
          if (s === undefined) return this.json(res, 404, { ok: false, error: 'no such Copilot session in the list' });
          if (s.access === 'team') return this.json(res, 403, { ok: false, error: "a team member's session is read-only here" });
        } else {
          const r = await post(what === 'open'
            ? { action: 'open', generator: b['generator'], projectId: b['projectId'], ...(typeof b['title'] === 'string' ? { title: b['title'] } : {}) }
            : { action: 'restore', threadId: b['threadId'] });
          s = appCopilotSessions([r['session']], await this.readCopilotMap(), () => true)[0];
          if (s === undefined) return this.json(res, 502, { ok: false, error: `${what}: the app answered without a session` });
        }
        const sessionId = await this.bindCopilotSession(s);
        await list.refresh();
        return this.json(res, 200, { ok: true, session: { ...s, sessionId } });
      } catch (e) {
        if (e instanceof BadRequestBody) return this.json(res, 400, { ok: false, error: e.message });
        const status = e instanceof BridgeHttpError && e.status >= 400 && e.status < 500 ? e.status : 502;
        return this.json(res, status, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
    }

    if (path === '/api/sessions/github' && req.method === 'GET') {
      if (!isOwner(actor, this.people)) return this.json(res, 403, { error: 'GitHub-linked session search is available to the owner' });
      const ref = parseGithubRef(url.searchParams.get('ref') ?? '');
      if (ref === null) return this.json(res, 400, { error: 'give a GitHub pull request or issue reference' });
      const rows = (await this.store.list()).filter((row) => !this.removedSessions.has(row.id));
      const sessions: { id: string; title: string; role: string | undefined }[] = sessionsForRef(rows, ref).map(({ id, title, firstMessage, github }) => ({
        id,
        title: resolveTitleFrom(title, firstMessage).title,
        role: github?.find((link) => matchesGithubRef(link, ref))?.role,
      }));
      let branchError: string | undefined;
      if (ref.repo !== null && ref.kind === 'pr') {
        try {
          const { head } = await this.cloud.invoke<{ head: { repo: string; branch: string } | null }>(
            'github-gateway/pr-ref', { repo: ref.repo, number: ref.number }, 5_000,
          );
          if (head !== null) {
            const linked = new Set(sessions.map((session) => session.id));
            const signal = AbortSignal.timeout(5_000);
            const checks = new Map<string, Promise<boolean>>();
            const matches = await mapLimited(rows.filter((row) => !linked.has(row.id)), 4, async (row) => {
              const dir = row.workingIn ?? row.workDir;
              let check = checks.get(dir);
              if (check === undefined) {
                check = (async () => {
                  const branch = await git(['symbolic-ref', '--quiet', '--short', 'HEAD'], dir, signal);
                  if (branch.code !== 0 || branch.text !== head.branch) return false;
                  const origin = await git(['remote', 'get-url', 'origin'], dir, signal);
                  return origin.code === 0 && githubRepoFromRemote(origin.text) === head.repo.toLowerCase();
                })();
                checks.set(dir, check);
              }
              return (await check) ? { id: row.id, title: resolveTitleFrom(row.title, row.firstMessage).title, role: 'branch' as const } : null;
            });
            sessions.push(...matches.filter((match) => match !== null));
            if (signal.aborted) branchError = 'the local branch search timed out';
          }
        } catch (e) {
          branchError = 'the pull request branch could not be checked: ' + String((e as Error).message);
        }
      }
      return this.json(res, 200, { ref, sessions, ...(branchError === undefined ? {} : { branchError }) });
    }

    if (path === '/api/status') {
      this.statusSnapshot ??= this.createStatusSnapshot();
      const slow = await this.statusSnapshot.read();
      const owner = isOwner(actor, this.people);
      const held = new Set([...this.proposals.values()].map((h) => h.sessionId));
      const copilotPlaces = await this.loadCopilotPlaces();
      // A merge handed in from a shell in a session's own worktree is that
      // session's, for the rail (session-merge.ts attributeShellMerges):
      // without it the rail kept an old "✓ in main" while the session's
      // newest work waited for Accept (measured 2026-10-15, 07b06f58).
      const mergeRows = attributeShellMerges(
        this.merges.list(),
        // Only a session's OWN worktree: a repository's main checkout is
        // everyone's, and a shell there is not any one session's hand.
        new Map(slow.sessions.flatMap((r) => (r.workingIn === undefined ? [] : [[r.id, r.workingIn] as const]))),
      );
      const superseded = supersededIds(mergeRows);
      // Stopped merges are measured in git again, off this request: the next
      // poll reads the answer (session-merge.ts MergeTruthCache).
      // Only the job that describes each session -- an older stop the rail does
      // not show costs git nothing.
      const describing = sessionMergeRows(mergeRows, superseded);
      this.mergeTruth.refresh([...describing.values()]);
      // Where each session's work IS, for the rail: the job that describes it,
      // else its newest landing even if taken off the Merge queue list
      // (session-merge.ts sessionLandedRows). Owner, 2026-10-12: the rail went
      // blank once the list was cleared.
      const landedRows = sessionLandedRows(mergeRows);
      const located = new Map(landedRows);
      for (const [id, j] of describing) located.set(id, j);
      // Landed work is asked again whether it has reached production: a ship
      // writes no merge job for the session, so only git knows. A landing
      // older than a day is asked less often.
      const recent = Date.now() - 24 * 3600_000;
      this.productionTruth.refresh(
        [...located.values()].map((j) => ({
          job: j,
          tip: landedTip(j, this.mergeTruth.get(j)),
          slow: isLanded(j) && Date.parse(j.updatedAt) < recent,
        })),
      );
      // Asked once, and answered WHENEVER dictation is unavailable -- the key
      // RULE when it is off by policy, the variable NAMES when a key is merely
      // missing. Measured 2026-09-26: reporting only `available: false` made the
      // microphone vanish with its reason in a log file nobody opens.
      const voiceWhy = voiceUnavailableWhy();
      const speakWhy = speakUnavailableWhy();
      const liveRows = slow.sessions.filter((row) => !this.removedSessions.has(row.id));
      // The rail read is what refills the child -> parent map after a restart.
      for (const r of liveRows) if (r.parent !== undefined) this.parentOf.set(r.id, r.parent);
      const hasCopies = new Set(liveRows.flatMap((r) => r.copiedFrom === undefined ? [] : [r.copiedFrom]));
      const trees = treeTotals(liveRows.map((r) => {
        const sp = this.ledger.forSession(r.id);
        return { id: r.id, ...(r.parent !== undefined ? { parent: r.parent } : {}), tokens: sp.input + sp.output };
      }));
      return this.json(res, 200, {
        ...this.providerStatus(),
        cloudNeedsSignIn: owner && this.cloud.needsSignIn,
        // ~/.claude/bin/mq.ps1 hands a `-Target main` (ship it) to this queue only
        // when this is true: an older daemon would have ignored the target.
        mergeFolderTargets: true,
        // Requests open past their limit, oldest first (open-requests.ts):
        // what is holding the panel's connections, when it says the daemon
        // did not answer. Owner only -- the paths name sessions.
        openRequests: owner ? this.openRequests.slow() : [],
        // Open event streams per session. Not in the list above (open is their
        // job), but each holds one of a browser's six connections for as long
        // as its page lives: two for one session from one window is a leak.
        eventStreams: owner ? countBy([...this.listeners].map((l) => l.sessionId)) : {},
        // Every open request by `METHOD path`, streams and /mcp included: the
        // number to hold against the client's socket count.
        openByPath: owner ? this.openRequests.byPath() : {},
        // The Settings panel's version line and update button (self-update.ts).
        version: { running: this.loadedVersion, update: this.updateState, updating: this.updating, checks: this.updatesOn() },
        // The chat button (web/app.js): its name and the page it opens. Public -- it is that site's own address.
        ...(this.opts.chat === undefined ? {} : { chat: { label: this.opts.chat.label, url: this.opts.chat.url } }),
        knowledge: slow.knowledge,
        // Filtered like a turn: a colleague is not told about the owner's servers.
        mcp: owner ? slow.mcp : slow.mcpColleague,
        snapshot: { ...slow.snapshot, parts: {
          reach: slow.snapshot.parts['addresses'],
          knowledge: slow.snapshot.parts['knowledge'],
          mcp: slow.snapshot.parts[owner ? 'mcp' : 'mcpColleague'],
          storage: slow.snapshot.parts['storage'], sessions: slow.snapshot.parts['sessions'],
          ...(this.opts.layaShadow === undefined ? {} : { laya: slow.snapshot.parts['laya'] }),
        } },
        browser: this.browsers.status(),
        // Reported so the client can hide the microphone rather than offering a
        // button that always fails -- and told WHY, so a hidden button is not a
        // mystery.
        voice: {
          // Derived from the SAME read as the reason, never a second one: the
          // old handler separated them by an awaited knowledge read, and a key
          // deleted in that window produced exactly `available: false` with no
          // `why` -- the one failure this block exists to prevent (found
          // 2026-09-26 reading this change as someone else's PR).
          available: voiceWhy === null,
          ...(voiceWhy === null ? {} : { why: voiceWhy }),
          // The names dictation looks for, and which source answers for them.
          //
          // Carried so the panel can OFFER a field for a key that belongs to no
          // provider. Key fields are drawn only inside provider cards, from the
          // provider's own names, and dictation is not a provider -- so
          // GOOGLE_AI_API_KEY had no field anywhere in Settings and the only way
          // in was the launch script (measured 2026-09-29). The names come from
          // voice.ts through here, never from the browser.
          keyNames: [...TRANSCRIPTION_KEY_NAMES],
          keySource: transcriptionKeySource(),
        },
        // Same two-answer shape as voice, for the same reason (research.ts).
        webSearch: (() => {
          const why = webResearchUnavailableWhy();
          return { available: why === null, ...(why === null ? {} : { why }) };
        })(),
        // Speech OUT (tts.ts): which backend(s) can actually render audio right
        // now, so the client can offer "read aloud" / Conversation mode only
        // when at least one works, and say which one it is trusting.
        speak: {
          available: speakWhy === null,
          ...(speakWhy === null ? {} : { why: speakWhy }),
          backends: voiceOutStatus(),
        },
        // Live voice (live-voice.ts) for THIS caller: the owner, with a Gemini
        // key. The panel offers the wake word only then -- a colleague's panel
        // would otherwise open a microphone and download a speech model for a
        // live session the daemon refuses them.
        liveVoice: { available: isOwner(actor, this.people) && liveKey() !== null },
        // Whether anything would start this process again if it stopped.
        //
        // Only run-daemon.ps1 sets this, and only run-daemon.ps1 loops on the
        // restart exit code. Started by `npm run dev` or start.ps1 the answer
        // is no, and the panel hides the button rather than offering one that
        // leaves the operator with no server and no page to fix it from.
        restart: {
          available: process.env['SENKA_SUPERVISED'] === 'runner',
          // A restart planned after a merge, and what it is waiting for.
          // Read failing is said in the list itself: it must not take the whole poll down.
          pending:
            this.restartSince === null || this.restartTimer === undefined
              ? null
              : {
                  since: this.restartSince,
                  waitingFor: await this.restartHolds()
                    .then((h) => holdLines(h, owner ? 'owner' : 'counts'))
                    .catch((e: unknown) => [`what is running could not be read: ${String(e)}`]),
                },
        },
        // Which sessions are mid-turn right now. Without this the rail cannot
        // show that three things are running, which is the entire point of being
        // able to run three things.
        running: [...this.busy],
        // Background processes (bg_start): counted so an idle check sees them.
        background: this.bg.summary(),
        // Sessions running a turn with the desktop switch on, whichever one is
        // on screen: the ones Ctrl+Shift+X would stop. (Idle sessions with
        // the switch on are not listed -- nothing there can click.)
        desktopOn: [...this.desktopUntil.keys()].filter((s) => this.busy.has(s)),
        // Turns the previous daemon abandoned, closed when this one started.
        // Reported here because the broadcast that announced them happened
        // before any client could have been listening.
        interrupted: this.interrupted,
        // Worktrees a dead fan-out left holding work. Named here because a
        // folder nobody mentions is a folder nobody looks in.
        abandoned: this.abandoned,
        // What the session log weighs. Reported, never reaped: these are the
        // only record of what was done, and deleting the one conversation
        // someone needed is worse than a large directory.
        storage: slow.storage,
        /**
         * Where this daemon can be reached from another device.
         *
         * Addresses only, NEVER the token. The client already holds the token
         * it authenticated with; putting it in a status payload would write it
         * into every log, proxy and screenshot of that response, which is the
         * boundary the rest of this system keeps.
         *
         * It exists because typing a 43-character token on a phone is how a
         * token ends up pasted into a chat window -- measured, once.
         */
        reach: {
          bind: this.opts.bind ?? '127.0.0.1',
          port: this.opts.port,
          addresses: slow.addresses,
          needsToken: (this.opts.token ?? '') !== '' || this.people.length > 0,
          /**
           * The scheme, and the host the certificate is actually for.
           *
           * A link built as `http://` against an HTTPS daemon fails to
           * connect, and one built against the IP address rather than the
           * certificate's name fails the name check -- both of which look
           * like a broken daemon rather than a wrong link.
           *
           * `microphone` states the consequence rather than the cause: it is
           * the thing the human is actually trying to do, and https on a
           * phone is only ever a means to it.
           */
          scheme: this.tls.kind === 'ready' ? 'https' : 'http',
          ...(this.tls.kind === 'ready' ? { certDomain: this.tls.material.domain } : {}),
          microphone: this.tls.kind === 'ready' ? 'works from a phone' : tlsMessage(this.tls),
        },
        ...(this.startupProblems.length > 0 ? { startupProblems: this.startupProblems } : {}),
        // Where this process's start spent its time, phase by phase (TODO -194).
        // `abandonedScan` says whether `abandoned: []` means "none" or "not known yet".
        startup: { ...this.startupClock.report(), abandonedScan: this.abandonedScan },
        // Laya's pulse, for the header dot. Measured 2026-09-25: Laya was dead
        // for a day and the only trace was a grey "unavailable" folded inside
        // a collapsed card. Absent when Laya is switched off here.
        // Not measured yet (a cold start) is ABSENT -- no dot -- never the
        // placeholder, which the panel would draw as a red "Laya down".
        ...(this.opts.layaShadow !== undefined && slow.snapshot.parts['laya'] !== 'pending' ? { laya: slow.laya } : {}),
        cost: this.ledger.summary(),
        // The app the Copilot bridge answers for, named on the rail's Copilot section.
        ...(this.opts.copilotBridge === undefined ? {} : { copilotProduct: this.opts.copilotBridge.names.product }),
        ...(this.opts.copilotBridge?.pages === undefined ? {} : { copilotPages: this.opts.copilotBridge.pages }),
        // Whether the bridge reaches the app right now (Reporting window -> System).
        ...(this.copilot === null ? {} : { copilotLink: this.copilot.link() }),
        // The app's own session list (the source of the names, active/history, shared, team), owner only.
        ...(this.copilotList === null || !owner ? {} : (() => {
          // Read on its own only until a first read succeeds (retried each minute);
          // after that only on the rail's refresh button and after open/restore/rename (owner, 2026-11-09).
          if (this.copilotList.current().at === null) this.copilotList.poke(60_000);
          const v = this.copilotList.current();
          const known = new Set(slow.sessions.filter((r) => !this.removedSessions.has(r.id)).map((r) => r.id));
          return {
            copilotSessions: v.sessions.map((s) => {
              const turnState = this.copilot?.turnStates.get(s.threadId);
              return { ...s, ...(s.sessionId !== null && !known.has(s.sessionId) ? { sessionId: null } : {}), ...(turnState !== undefined ? { turnState } : {}) };
            }),
            copilotSessionsAt: v.at,
            ...(v.error !== null ? { copilotSessionsError: v.error } : {}),
          };
        })()),
        // The asker's language (Settings -> Profile): the panel's own copy follows it.
        lang: await this.replyLangOf(actor),
        // Names resolved for the rail: a session still on a default reads as
        // its first message, flagged so the panel can offer to keep it. The
        // raw first line never leaves this call -- only the name made from it.
        //
        // Each row is resolved on its own. One unreadable log must not take
        // the poll down with it: the client renders a failed /api/status as
        // "daemon unreachable", so a single bad byte would empty the rail and
        // send someone to restart a daemon that is working perfectly.
        sessions: liveRows.map(({ lastOutcome, pendingApproval, github, ...row }) => {
          let st = sessionState({ running: this.busy.has(row.id), heldProposal: held.has(row.id), last: lastOutcome ?? null });
          // The merge that describes this session NOW (session-merge.ts): not a
          // dismissed or replaced job, and read with git's answer. A stored
          // "merge-failed" ending that none of that still backs is history,
          // not "needs you" (measured 2026-10-12 on the Copilot session).
          const mrow = describing.get(row.id);
          const truth = mrow === undefined ? undefined : this.mergeTruth.get(mrow);
          if (st.why === 'merge' && !stillStopped(mrow, truth)) st = { state: 'done' };
          // And the other way: finished work whose describing merge is still
          // stopped waits on the owner. A merge handed in from a shell in the
          // session's own worktree (attributeShellMerges) writes no
          // merge-failed outcome on the session, so its log alone read "done"
          // while the merge sat at "needs you" (verification, 2026-10-15).
          else if (st.state === 'done' && stillStopped(mrow, truth)) st = { state: 'attention', why: 'merge' };
          // The rail's mark: that job, else the session's newest landing.
          const lrow = mrow ?? landedRows.get(row.id);
          const mj = lrow === undefined ? undefined : sessionMergeView(lrow, truth, this.productionTruth.get(lrow, landedTip(lrow, truth)));
          const spent = this.ledger.forSession(row.id);
          const tree = trees.get(row.id);
          // Stopped and waiting on the owner, in one word (session-state.ts
          // StopKind). A turn never heard from in this daemon's life is not
          // called quiet: there is nothing to measure its silence from.
          const quietMs = st.state === 'running' ? Date.now() - (this.lastBeat.get(row.id) ?? Date.now()) : 0;
          const stop = quietMs >= QUIET_MS ? 'quiet' : stopKind(st, lastOutcome ?? null);
          // Only rows that wait carry the question text, so the poll stays small.
          const prompt = st.state === 'running' || row.done === true ? undefined : pendingPromptOf(st, lastOutcome ?? null, pendingApproval);
          // `tokens` is what the rail shows (owner, 2026-10-01); `usd` stays on
          // the wire for a later dollar view. A main task also carries its whole
          // tree's tokens and how many sub-sessions it has (subsessions.ts).
          const deletes = hasCopies.has(row.id) || (hasCopies.size > 0 && (tree?.children ?? 0) > 0) ? deleteSet(liveRows, row.id) : undefined;
          return { ...row, usd: spent.usd, tokens: spent.input + spent.output, state: st.state,
            ...(owner && github !== undefined ? { github } : {}),
            ...(tree === undefined ? {} : { treeTokens: tree.tokens, children: tree.children }),
            ...(deletes?.copies ? { deletes: { below: deletes.below.length, copies: deletes.copies } } : {}),
            ...(st.why === undefined ? {} : { why: st.why }),
            ...(stop === undefined ? {} : { stop }),
            ...(stop === 'quiet' ? { quietMin: Math.floor(quietMs / 60_000) } : {}),
            ...(prompt === undefined ? {} : { pendingPrompt: prompt }),
            // A Copilot session (the app's chat, daemon.ts copilotTurn) works in
            // <state>/copilot-work, which sits inside Senka's own checkout -- so
            // its `repo` reads as Senka and it was buried among Senka's sessions
            // (2026-10-12). Flagged, so the rail gives it a section of its own.
            // `copilotPlace`: where the rail files it (Event › Folder › generator); a
            // session without one is filed by its "Event / Folder" title as shared.
            ...(isCopilotWorkDir(this.opts.stateRoot, row.workDir)
              ? { copilot: true, ...(copilotPlaces.map.has(row.id) ? { copilotPlace: copilotPlaces.map.get(row.id) } : {}) }
              : {}),
            ...(mj === undefined ? {} : { merge: mj }),
          };
        }),
      });
    }

    // Pasted images, dictation and read-aloud (media-routes.ts).
    if (
      await mediaRoute(path, req, res, url, actor, {
        store: this.store,
        stateRoot: this.opts.stateRoot,
        speakLimiter: this.speakLimiter,
        liveLimiter: this.liveLimiter,
        isOwner: isOwner(actor, this.people),
        body: (r) => this.body(r),
        isBadBody: (e) => e instanceof BadRequestBody,
        json: (r, s, v) => this.json(r, s, v),
      })
    ) {
      return;
    }

    // The queue of the session's own repository. No session, no repository:
    // there is no machine-wide queue to fall back to.
    if (path === '/api/jobs') {
      const sid = url.searchParams.get('session') ?? '';
      /**
       * The daemon's own merge jobs, in the shape the list already renders
       * ({id, type, status, branch}) plus what the side list shows: whose,
       * where to, in plain words, and why it stopped. Newest first; finished
       * ones stay for a day so "merged" is seen, not just inferred.
       */
      const merges = async (repo: string | null) => {
        // One row per branch (its newest), landed ones for a day, dismissed
        // ones never: see listedJobs for why the order of those rules matters.
        const shown = listedJobs(this.merges.list(), Date.now()).filter((j) => repo === null || j.repo === repo);
        const all = this.merges.list();
        // The work order, each job's place in it, the step track and how long a
        // merge usually takes here (2026-10-07): see merge-progress.ts.
        const places = placeJobs(all);
        const superseded = supersededIds(all);
        const usual = new Map<string, number | null>();
        const phase = new Map<string, string | null>();
        for (const j of shown) {
          if (!usual.has(j.repo)) usual.set(j.repo, await usualMergeMinutes(j.repo));
          if (j.state === 'merging' && !phase.has(j.repo)) {
            // A resolved copy lands under its own branch name (landedAs).
            const h = await readLockHolder(j.root).catch((e: unknown) => {
              console.error(`merge progress: the lock of ${j.repo} could not be read: ${String(e)}`);
              return null;
            });
            phase.set(j.repo, h !== null && (h.branch === j.branch || h.branch === j.landedAs) ? h.phase : null);
          }
        }
        const runningElapsed = new Map<string, number>();
        for (const j of all) {
          if (!TERMINAL_MERGE.has(j.state) && j.state !== 'queued' && j.startedAt !== undefined) {
            runningElapsed.set(j.repo, (Date.now() - Date.parse(j.startedAt)) / 60_000);
          }
        }
        return shown.map((j) => {
          const place = places.get(j.id);
          const u = usual.get(j.repo) ?? null;
          const replaced = replacedBy(all, j);
          return {
            id: j.id, type: 'merge', status: j.words, branch: j.branch, state: j.state, target: j.target,
            sessionId: j.sessionId, title: j.title, at: j.at, updatedAt: j.updatedAt,
            repoName: repoName(j),
            step: stepOf(j, phase.get(j.repo) ?? null),
            ...(j.startedAt !== undefined ? { startedAt: j.startedAt } : {}),
            ...(place !== undefined ? { position: place.position, ahead: place.ahead, etaMin: etaMinutes(place, u, runningElapsed.get(j.repo) ?? null) } : {}),
            usualMin: u,
            ...(superseded.has(j.id) ? { superseded: true } : {}),
            ...(replaced !== undefined ? { replacedBy: replaced.branch } : {}),
            ...(j.reason !== undefined ? { reason: j.reason } : {}),
            ...(j.live !== undefined ? { live: j.live } : {}),
            ...(j.landedAs !== undefined ? { landedAs: j.landedAs } : {}),
            ...(j.files !== undefined ? { files: j.files } : {}),
            ...(j.leftover !== undefined ? { leftover: j.leftover } : {}),
            daemon: true,
          };
        });
      };
      // "All" ticked: the own queue (jobq.ps1) of every OTHER repository that has merges here, tagged with its name.
      const everyRepo = url.searchParams.get('all') === '1';
      const otherQueues = async (skipRoot: string | null) => {
        const locks: Array<{ repoName: string; lock: unknown }> = [];
        if (!everyRepo) return { jobs: [] as Array<Record<string, unknown>>, locks };
        const roots = new Map<string, string>();
        for (const j of this.merges.list()) if (!roots.has(j.repo)) roots.set(j.repo, j.root);
        const out: Array<Record<string, unknown>> = [];
        for (const [r, root] of roots) {
          if (skipRoot !== null && sameRepo(root, skipRoot)) continue;
          const name = repoName({ repo: r, root });
          const lock = await readLockHolder(root).catch((e: unknown) => ({ error: `the merge lock cannot be read: ${String(e)}` }));
          if (lock !== null) locks.push({ repoName: name, lock });
          const q = await queueIn(root);
          if (q === null) continue;
          const l = await listJobs(q).catch(() => null);
          for (const j of l?.jobs ?? []) out.push({ ...j, repoName: name });
        }
        return { jobs: out, locks };
      };
      let queue: JobqConfig | null;
      let repo: string | null = null;
      let folder: string | null = null;
      try {
        const snap = /^[0-9a-f-]{36}$/i.test(sid) ? await this.store.load(sid) : null;
        if (snap !== null) folder = snap.movedTo?.dir ?? snap.workDir;
        if (sid !== '' && snap === null) return this.json(res, 200, { jobs: [], configured: false, error: `unknown session ${sid}` });
        // No session: only a pinned test queue; there is no machine-wide one.
        if (snap === null && this.opts.jobq === undefined) {
          return this.json(res, 200, { ...(await (async () => { const o = await otherQueues(null); return { jobs: [...(await merges(null)), ...o.jobs], otherLocks: o.locks }; })()), configured: false, error: 'no session is open, so there is no repository to ask' });
        }
        // (merges() runs inside this try: a bad record answers with the reason below, never a dead route.)
        queue = snap === null ? (this.opts.jobq ?? null) : await this.queueFor(snap);
        if (snap !== null) {
          const id = await repoIdentity(repoFolder(snap));
          if ('repo' in id) repo = id.repo;
        }
      } catch (e) {
        return this.json(res, 200, { jobs: [], configured: false, error: `could not read this session's queue: ${String(e)}` });
      }
      let own: Awaited<ReturnType<typeof merges>> = [];
      try {
        own = repo === null && !everyRepo ? [] : await merges(everyRepo ? null : repo);
      } catch (e) {
        return this.json(res, 200, { jobs: [], configured: false, error: `could not read the merge list: ${String(e)}` });
      }
      const listed = queue === null ? null : await listJobs(queue).catch((e: unknown) => ({ jobs: [], olderBlocked: 0, error: `could not read the merge queue: ${String(e)}` }));
      // Who holds this repository's merge lock -- every repository, queue or
      // not. A failure to read it is said, not shown as a free lock.
      let lock: unknown = null;
      if (folder !== null) {
        lock = await readLockHolder(folder).catch((e: unknown) => ({ error: `the merge lock cannot be read: ${String(e)}` }));
      }
      const others = await otherQueues(folder);
      return this.json(res, 200, {
        jobs: [...own, ...(listed?.jobs ?? []), ...others.jobs],
        otherLocks: others.locks,
        // The repository's own name for the pill beside the heading, never the worktree's folder.
        ...(repo !== null ? { repoName: repoName({ repo, root: '' }) } : {}),
        lock,
        // A repository without jobq.ps1 merges through the daemon's own queue.
        configured: queue !== null || (repo !== null && this.opts.mqScriptPath !== undefined),
        // The repository queue's own reading: older stopped jobs (counted,
        // not listed) and a read failure, said rather than shown as "empty".
        ...(listed !== null
          ? {
              queue: {
                olderBlocked: listed.olderBlocked,
                ...('settledBlocked' in listed && listed.settledBlocked ? { settledBlocked: listed.settledBlocked } : {}),
                ...('abandonedLock' in listed && listed.abandonedLock !== undefined ? { abandonedLock: listed.abandonedLock } : {}),
                ...(listed.error !== undefined ? { error: listed.error } : {}),
              },
            }
          : {}),
      });
    }

    /**
     * The owner's "Otključaj": free this session's repository's merge lock
     * when it is dead or hung. Panel only (a deliberate press by the owner, the
     * one who may break a lock); refuses a live lock inside its time. See
     * jobq.ts breakMergeLock.
     */
    if (path === '/api/merge-lock/break' && req.method === 'POST') {
      // The owner authority check applies before this deliberate panel action.
      if (!isOwner(actor, this.people)) return this.json(res, 403, { ok: false, error: 'only the owner may break a merge lock' });
      if (req.headers['x-senka-action'] !== 'unlock-merge') return this.json(res, 403, { ok: false, error: 'only the panel button may break a merge lock' });
      const sid = url.searchParams.get('session') ?? '';
      if (!/^[0-9a-f-]{36}$/i.test(sid)) return this.json(res, 400, { ok: false, error: 'no such session' });
      let snap: Awaited<ReturnType<Store['load']>>;
      try {
        snap = await this.store.load(sid);
      } catch (e) {
        return this.json(res, 500, { ok: false, error: `the session could not be read: ${String(e)}` });
      }
      if (snap === null) return this.json(res, 400, { ok: false, error: 'no such session' });
      const r = await breakMergeLock(this.opts.mqScriptPath, repoFolder(snap)).catch((e: unknown) => ({ ok: false, output: String(e) }));
      return this.json(res, 200, { ok: r.ok, ...(r.ok ? { output: r.output } : { error: r.output }) });
    }

    // Merge this session's branch, follow merge jobs, and ship it
    // (merge-routes.ts). The merge machinery itself stays here and is handed in.
    if (
      await mergeRoute(path, req, res, {
        store: this.store,
        merges: this.merges,
        queueFor: (snap) => this.queueFor(snap),
        watchShipJob: (sid, q, jobId, branches) => this.watchShipJob(sid, q, jobId, branches),
        declaredTarget: (where) => this.declaredTarget(where),
        hasMq: this.opts.mqScriptPath !== undefined,
        liveGuard: (into, target) => this.liveGuard(into, target),
        enqueueMerge: (sessionId, title, where, branch, target) => this.enqueueMerge(sessionId, title, where, branch, target),
        shipPlan: (repoDir) => this.shipPlan(repoDir),
        mergeWaiting: (repoDir, integration, production) => sessionsWaitingToMerge(repoDir, integration, production, {
          sessions: () => this.store.list(),
          jobs: () => this.merges.list(),
          folderExists: (where) => existsSync(where),
          rootOf: (where) => this.rootOf(where),
          checkoutTop: (where) => this.topOf(where),
          currentBranch,
          measureBranch,
          heldReview: async (sessionId) => {
            const snap = await this.store.load(sessionId);
            if (snap === null) throw new Error('session no longer exists');
            return mergeHold(snap);
          },
          onError: (sessionId, error) => console.error(`merge waiting: ${sessionId ?? 'sessions'} -- ${error}`),
        }),
        chooseShipBranches,
        repoRootOf: (snap) => this.rootOf(repoFolder(snap)),
        shipThroughMerges: (sessionId, snap, root, branches, plan, only, packageBranches) => this.shipThroughMerges(sessionId, snap, root, branches, plan, only, packageBranches),
        shipOnlyRef: (root, branches, plan, packageBranches) => this.shipOnlyRef(root, branches, plan, packageBranches),
        shipSingleBranch: (sessionId, root, branch, redeployOnly) => this.shipSingleBranch(sessionId, root, branch, redeployOnly),
        noShipPath: NO_SHIP_PATH,
        measureJob: (job) => this.mergeTruth.measureNow(job),
        measureBranch: (where, branch, target) => measureBranch(where, branch, target),
        settleSession: (sessionId) => this.settleSessionMerge(sessionId),
        body: (r) => this.body(r),
        json: (r, s, v) => this.json(r, s, v),
      })
    ) {
      return;
    }

    /**
     * Where the preview server is, and whether it is answering.
     *
     * The preview shows every active branch merged together. The merge queue
     * already moves it onto the new commit after a green development merge, so
     * nobody has to refresh it -- measured 2026-09-23, the preview worktree and
     * `development` sat on the same commit untouched. What was missing was a
     * way to REACH it without remembering a port.
     *
     * The address is ASKED FOR rather than assumed by the panel, and the
     * daemon PROBES it before answering. A new tab onto a dead port is a
     * browser error page, which reads as the button being broken rather than as
     * the server being down.
     *
     * A machine with no preview says so. Not every repository has one, and
     * inventing a URL for those would send the owner to nothing.
     */
    /**
     * Open the preview, STARTING it when it is down (preview-serve.ts).
     *
     * Measured 2026-10-11: a press on a stopped preview said "not answering --
     * start it first", and the owner had to ask for the start and press again.
     * Now the press is the request: the folder is brought to its branch's tip
     * when the entry follows one, the server is started (or restarted, when it
     * was started here and shows older code), and the answer comes once it
     * answers. A repository with no entry gets the GET's answer unchanged.
     */
    if (path === '/api/preview/open' && req.method === 'POST') {
      const sid = url.searchParams.get('session') ?? '';
      const snap = sid === '' ? null : await this.previewSession(sid);
      if (snap !== null && 'error' in snap) return this.json(res, 200, { url: null, up: false, error: `${snap.error} -- preview withheld` });
      const spec = snap === null ? null : await this.previewSpecFor(snap);
      if (spec !== null && 'error' in spec) {
        return this.json(res, 200, { url: null, up: false, error: `could not tell which repository this session is in: ${spec.error}` });
      }
      if (spec === null) {
        const address = this.opts.previewUrl ?? '';
        if (address === '') return this.json(res, 200, { url: null, up: false, error: 'this machine has no preview server configured' });
        const denied = await this.previewDenied(sid);
        if (denied !== null) return this.json(res, 200, { url: null, up: false, foreign: true, error: denied });
        const up = await probePreview(address);
        return this.json(res, 200, {
          url: address,
          up,
          ...(up ? {} : { error: `the preview at ${address} is not answering, and config/previews.json has no entry for this repository saying how to start it` }),
        });
      }
      const r = await ensurePreview(spec, { stateDir: this.opts.stateRoot, env: process.env }).catch((e: unknown) => ({
        ok: false as const, url: spec.url, name: spec.name, error: `the preview could not be started: ${String(e)}`,
      }));
      if (!r.ok) return this.json(res, 200, { url: r.url, up: false, name: r.name, managed: true, error: r.error });
      // Listed in the Servers card from now on; a list that cannot be written costs the card a row, never the preview.
      await addServer(this.opts.stateRoot, spec.name).catch((e: unknown) => console.error(`servers: could not list ${spec.name}: ${String(e)}`));
      return this.json(res, 200, { url: r.url, up: true, name: r.name, managed: true, started: r.started, moved: r.moved, notes: r.notes });
    }

    /**
     * The Servers card (Reporting window): every preview started once, up or
     * down, until deleted. Start runs the same steps as the preview button;
     * stop kills only a server Senka itself started (stopPreview); delete only
     * takes the row off. Owner only: these start and stop processes.
     */
    if (path === '/api/servers' || path.startsWith('/api/servers/')) {
      if (!isOwner(actor, this.people)) return this.json(res, 403, { ok: false, error: 'only the owner manages servers' });
      const specs = this.opts.previews ?? [];
      if (path === '/api/servers' && req.method === 'GET') {
        let names: string[];
        try {
          names = await readServerList(this.opts.stateRoot);
        } catch (e) {
          return this.json(res, 500, { ok: false, error: `the server list could not be read: ${String(e)}` });
        }
        const servers = await Promise.all(names.map(async (name) => {
          const spec = specs.find((s) => s.name === name);
          return spec === undefined
            ? { name, url: null, up: false, error: 'no longer in config/previews.json' }
            : { name, url: spec.url, up: await probePreview(spec.url) };
        }));
        return this.json(res, 200, { ok: true, servers });
      }
      const act = /^\/api\/servers\/(start|stop|delete)$/.exec(path)?.[1];
      if (act !== undefined && req.method === 'POST') {
        const b = await this.body(req);
        const name = typeof b['name'] === 'string' ? b['name'] : '';
        if (act === 'delete') {
          await removeServer(this.opts.stateRoot, name);
          return this.json(res, 200, { ok: true });
        }
        const spec = specs.find((s) => s.name === name);
        if (spec === undefined) return this.json(res, 404, { ok: false, error: `no preview named "${name}" in config/previews.json` });
        const deps = { stateDir: this.opts.stateRoot, env: process.env };
        if (act === 'stop') {
          const r = await stopPreview(spec, deps);
          return this.json(res, r.ok ? 200 : 409, r);
        }
        const r = await ensurePreview(spec, deps).catch((e: unknown) => ({ ok: false as const, url: spec.url, name: spec.name, error: String(e) }));
        if (r.ok) await addServer(this.opts.stateRoot, spec.name).catch((e: unknown) => console.error(`servers: could not list ${spec.name}: ${String(e)}`));
        return this.json(res, r.ok ? 200 : 502, r.ok ? { ok: true, url: r.url } : { ok: false, error: r.error });
      }
    }

    if (path === '/api/preview' && req.method === 'GET') {
      // A repository with its own entry: that entry's address, probed.
      const ownSnap = await this.previewSession(url.searchParams.get('session') ?? '');
      if (ownSnap !== null && 'error' in ownSnap) return this.json(res, 200, { url: null, up: false, error: `${ownSnap.error} -- preview withheld` });
      const own = ownSnap === null ? null : await this.previewSpecFor(ownSnap);
      if (own !== null && 'error' in own) {
        return this.json(res, 200, { url: null, up: false, error: `could not tell which repository this session is in: ${own.error}` });
      }
      if (own !== null) {
        return this.json(res, 200, { url: own.url, up: await probePreview(own.url), name: own.name, managed: true });
      }
      const address = this.opts.previewUrl ?? '';
      if (address === '') {
        return this.json(res, 200, { url: null, up: false, error: 'this machine has no preview server configured' });
      }
      const denied = await this.previewDenied(url.searchParams.get('session') ?? '');
      if (denied !== null) return this.json(res, 200, { url: null, up: false, foreign: true, error: denied });
      // Self-signed on loopback: the probe accepts it, because refusing it
      // would report a healthy preview as down. Nothing is read from the
      // response -- only whether the server answered at all.
      const up = await new Promise<boolean>((resolve) => {
        const done = (v: boolean) => resolve(v);
        try {
          const lib = address.startsWith('https:') ? httpsRequest : httpRequest;
          const r = lib(address, { method: 'HEAD', rejectUnauthorized: false, timeout: 3000 }, (pr) => {
            pr.resume();
            done(true);
          });
          r.on('error', () => done(false));
          r.on('timeout', () => { r.destroy(); done(false); });
          r.end();
        } catch {
          done(false);
        }
      });
      return this.json(res, 200, { url: address, up });
    }

    // (ship-it and ship-it/waiting: merge-routes.ts, called above)

    /**
     * Rewind (checkpoints.ts): which turns can be taken back, and taking one back.
     *
     * GET lists the session's user turns with how many files each would put
     * back, so the panel can say it before anyone clicks. POST `{ toAt, force? }`
     * restores the files from before that turn and drops the conversation from
     * it on (`applyRewinds`). A file changed by something else since is a
     * conflict: nothing is touched and the 409 names every such file, unless
     * `force`. Same 409 as /commit while a turn runs -- a rewind under a
     * running loop would be undone by its next write.
     */
    /**
     * The caller's own tags and bookmarks (personal.ts). Always the CALLER's
     * file -- `actor` is what the token matched, never a name in the body --
     * so one member's organisation never reaches another.
     */
    if (path === '/api/me/personal' && req.method === 'GET') {
      try {
        return this.json(res, 200, { ok: true, ...(await this.personal.read(personKey(actor, this.people))) });
      } catch (e) {
        return this.json(res, 500, { ok: false, error: `your tags and bookmarks could not be read: ${(e as Error).message}` });
      }
    }
    if (path === '/api/me/folders' && req.method === 'POST') {
      const b = await this.body(req);
      const action = b['action'];
      if (action !== 'create' && action !== 'rename' && action !== 'remove' && action !== 'move')
        return this.json(res, 400, { ok: false, error: 'Unknown folder action' });
      const folder = action === 'create' ? '' : b['folder'];
      if (typeof folder !== 'string') return this.json(res, 400, { ok: false, error: 'Choose a folder' });
      let value = '';
      try {
        if (action === 'move') {
          const id = b['session'];
          if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/i.test(id))
            return this.json(res, 400, { ok: false, error: 'Invalid session id' });
          if (await this.store.load(id) === null) return this.json(res, 404, { ok: false, error: 'Session no longer exists' });
          value = rootOf(this.parentOf, id);
        } else if (action !== 'remove') {
          if (typeof b['name'] !== 'string') return this.json(res, 400, { ok: false, error: 'Enter a folder name' });
          value = b['name'];
        }
        const { folders, folderBySession } = await this.personal.changeFolder(personKey(actor, this.people), action, folder, value);
        return this.json(res, 200, { ok: true, folders, folderBySession });
      } catch (e) {
        return this.json(res, e instanceof FolderInputError ? 400 : 500, { ok: false, error: `Could not save folders: ${String(e)}` });
      }
    }
    if (path === '/api/me/tags' && req.method === 'POST') {
      const b = await this.body(req);
      const id = typeof b['session'] === 'string' ? b['session'] : '';
      const tags = normalTags(b['tags']);
      if (typeof tags === 'string') return this.json(res, 400, { ok: false, error: tags });
      const snap = id === '' ? null : await this.store.load(id).catch(() => null);
      if (snap === null) return this.json(res, 404, { ok: false, error: 'no such session' });
      try {
        const p = await this.personal.setTags(personKey(actor, this.people), id, tags);
        return this.json(res, 200, { ok: true, tags: p.tags[id] ?? [] });
      } catch (e) {
        return this.json(res, 500, { ok: false, error: `tags not stored: ${(e as Error).message}` });
      }
    }
    /** Park or unpark with { sessions: [ids], parked: true|false }: a change per row, never the whole list. */
    if (path === '/api/me/parked' && req.method === 'POST') {
      const b = await this.body(req);
      const ids = sessionIds(b['sessions']);
      if (typeof ids === 'string') return this.json(res, 400, { ok: false, error: ids });
      if (typeof b['parked'] !== 'boolean') return this.json(res, 400, { ok: false, error: 'parked must be true or false' });
      try {
        return this.json(res, 200, { ok: true, parked: (await this.personal.setParked(personKey(actor, this.people), ids, b['parked'])).parked });
      } catch (e) {
        return this.json(res, 500, { ok: false, error: `parked sessions not stored: ${(e as Error).message}` });
      }
    }
    /** The rail's list setup ({ showDone?, repo?, word? }), merged field by field. */
    if (path === '/api/me/rail' && req.method === 'POST') {
      const patch = railPatch(await this.body(req));
      if (typeof patch === 'string') return this.json(res, 400, { ok: false, error: patch });
      try {
        return this.json(res, 200, { ok: true, rail: (await this.personal.setRail(personKey(actor, this.people), patch)).rail });
      } catch (e) {
        return this.json(res, 500, { ok: false, error: `list setup not stored: ${(e as Error).message}` });
      }
    }
    /** Add (or rename) with { url, label }; remove with { remove: id }. */
    if (path === '/api/me/bookmarks' && req.method === 'POST') {
      const b = await this.body(req);
      const who = personKey(actor, this.people);
      try {
        if (b['remove'] !== undefined) {
          if (typeof b['remove'] !== 'string') return this.json(res, 400, { ok: false, error: 'remove must be a bookmark id' });
          return this.json(res, 200, { ok: true, bookmarks: (await this.personal.removeBookmark(who, b['remove'])).bookmarks });
        }
        const url = bookmarkUrl(b['url']);
        if (url === null) return this.json(res, 400, { ok: false, error: 'url must be an http(s) address or a path on this Senka' });
        const label = typeof b['label'] === 'string' ? b['label'] : '';
        return this.json(res, 200, { ok: true, bookmarks: (await this.personal.addBookmark(who, url, label)).bookmarks });
      } catch (e) {
        return this.json(res, 500, { ok: false, error: `bookmarks not stored: ${(e as Error).message}` });
      }
    }
    if (path.startsWith('/api/session/') && path.endsWith('/checkpoints') && req.method === 'GET') {
      const id = path.split('/')[3] ?? '';
      // A load that FAILED is not an unknown session: said as what it is.
      let snap;
      try {
        snap = id === '' ? null : await this.store.load(id);
      } catch (e) {
        return this.json(res, 500, { ok: false, error: `the session log could not be read: ${(e as Error).message}` });
      }
      if (snap === null) return this.json(res, 404, { ok: false, error: 'unknown session' });
      const counts = new Map((await this.checkpoints.turns(id)).map((t) => [t.turnAt, t]));
      // `fromHere` counts each file once from this turn on, so the panel can
      // say what a rewind to it touches; turns with no write of their own
      // still undo the later ones.
      const later = (at: string): number => Math.max(0, ...[...counts.values()].filter((t) => t.turnAt >= at).map((t) => t.fromHere));
      const turns = snap.records.flatMap((r) =>
        r.t === 'user' ? [{ at: r.at, text: r.text.slice(0, 120), fullText: r.text, files: counts.get(r.at)?.files ?? 0, fromHere: later(r.at) }] : [],
      );
      return this.json(res, 200, { ok: true, turns, shellNote: REWIND_SHELL_NOTE });
    }
    /**
     * "Try another idea from here" (docs/PLAN-grananje-razgovora.md, phase 1):
     * a NEW session holding the conversation before one of the owner's messages,
     * in a worktree of its own from the last commit that message saw. The
     * original is only read -- not one record is written to it.
     */
    if (path.startsWith('/api/session/') && path.endsWith('/copy') && req.method === 'POST') {
      const id = path.split('/')[3] ?? '';
      let snap;
      try {
        snap = id === '' ? null : await this.store.load(id);
      } catch (e) {
        return this.json(res, 500, { ok: false, error: `the session log could not be read: ${(e as Error).message}` });
      }
      if (snap === null) return this.json(res, 404, { ok: false, error: 'unknown session' });
      const b = await this.body(req);
      // Mid-turn, the copy would catch half a turn.
      if (this.busy.has(id)) return this.json(res, 409, { ok: false, error: 'this session is running a turn -- copy it when the turn has ended' });
      const toAt = typeof b['toAt'] === 'string' ? b['toAt'] : '';
      const carried = recordsUpTo(snap.records, toAt);
      if (carried === null) return this.json(res, 400, { ok: false, error: 'no such message in this session (it may have been folded away)' });
      const cut = snap.records.findIndex((r) => r.t === 'user' && r.at === toAt);
      const picked = snap.records[cut];
      const here = snap.movedTo?.dir ?? snap.workDir;
      let top: string | null;
      try {
        top = await checkoutTop(here);
      } catch (e) {
        return this.json(res, 500, { ok: false, error: `git could not read the original worktree; no copy was made: ${(e as Error).message}` });
      }
      // The code it starts from: on the original's own branch, the last commit at or before that message; never the uncommitted state.
      let startRef = '';
      let startWhy = '';
      if (top === null) startWhy = 'this folder is not a git repository: the copy shares its files and opens in plan mode';
      else if (snap.movedTo !== undefined) {
        const move = snap.records.slice(0, cut).findLast((r) => r.t === 'moved');
        const branch = move?.branch ?? '';
        const at = branch === '' ? null : await commitAtOrBefore(top, branch, toAt);
        const first = at === null && branch !== '' ? await branchStart(top, branch) : null;
        startRef = at ?? first ?? '';
        startWhy = at !== null ? `the last commit on ${branch} before that message` : first !== null ? `where ${branch} began (no commit before that message)` : '';
      }
      if (top !== null && startRef === '') {
        const home = await checkoutTop(snap.workDir) ?? top;
        const p = await sessionStartPoint(home);
        const branch = p.start === 'HEAD' ? await currentBranch(home) : p.start;
        const saved = branch === null ? null : await commitAtOrBefore(home, branch, toAt);
        startRef = saved ?? p.start;
        startWhy = saved !== null ? `the last saved version on ${branch} before that message`
          : `the current saved version of ${branch ?? p.start}; no earlier version could be verified, so it may include later changes${p.why === null ? '' : ` (${p.why})`}`;
      }
      const dirty = await dirtyPaths(here).catch(() => null);
      const parent = depthOf(this.parentOf, id) + 1 >= MAX_DEPTH ? undefined : id;
      const copyId = await this.store.create(
        `${snap.title} — druga ideja`,
        snap.workDir, snap.scope, snap.reviewWrites === true, snap.autoApprove === true, snap.proveBeforeDone === true,
        undefined, undefined, undefined, parent, true,
      );
      if (parent !== undefined) this.parentOf.set(copyId, parent);
      for (const r of carried) await this.store.append(copyId, r);
      let workDir = snap.workDir;
      let branch: string | null = null;
      let startSha = '';
      if (top !== null) {
        try {
          const made = await this.addSessionWorktree(copyId, snap.workDir, top, startRef);
          workDir = made.dir;
          branch = made.branch;
          startSha = made.startSha;
        } catch (e) {
          return this.json(res, 500, { ok: false, id: copyId, error: `the copy was made, but its own worktree was not: ${(e as Error).message}` });
        }
      }
      await this.store.append(copyId, { t: 'copied', at: new Date().toISOString(), fromSession: id, fromAt: toAt, startRef, startSha, startWhy, uncommittedLeft: dirty === null ? null : dirty.length });
      if (branch !== null && !snap.planOnly) await this.store.append(copyId, { t: 'mode', at: new Date().toISOString(), planOnly: false });
      return this.json(res, 200, { ok: true, id: copyId, workDir, branch, startSha, startWhy, uncommittedLeft: dirty === null ? null : dirty.length, text: picked?.t === 'user' ? picked.shown ?? picked.text : '' });
    }

    if (path.startsWith('/api/session/') && path.endsWith('/pick') && req.method === 'POST') {
      if (!isOwner(actor, this.people)) return this.json(res, 403, { ok: false, error: 'only the owner can choose where a session continues' });
      const id = path.split('/')[3] ?? '';
      const body = await this.body(req);
      const fanoutAt = body['fanoutAt'];
      const provider = body['provider'];
      if (typeof fanoutAt !== 'string' || typeof provider !== 'string') {
        return this.json(res, 400, { ok: false, error: 'a run and a worker are required' });
      }
      if (this.busy.has(id) || this.askAllWaiting.has(id)) {
        return this.json(res, 409, { ok: false, error: 'finish this run before choosing an answer' });
      }
      this.busy.add(id);
      try {
        const snap = await this.store.load(id);
        if (snap === null) return this.json(res, 404, { ok: false, error: 'unknown session' });
        const round = fanoutRounds(snap.records).find((r) => r.fanoutAt === fanoutAt);
        if (round === undefined || round.mode === 'scatter') {
          return this.json(res, 400, { ok: false, error: 'no such run with answers to choose from' });
        }
        if (round.end < 0 || snap.records.slice(round.end + 1).some((r) => r.t === 'user' || r.t === 'fanout')) {
          return this.json(res, 409, { ok: false, error: 'choose an answer after this run ends and before continuing the conversation' });
        }
        if (roundAnswer(snap.records, round, provider) === null) {
          return this.json(res, 400, { ok: false, error: 'this worker gave no answer in this run' });
        }
        const currentMove = snap.records.findLast((record) => record.t === 'moved');
        const old = currentMove?.choice;
        if (old?.fanoutAt === fanoutAt && old.provider === provider && snap.movedTo !== undefined && existsSync(snap.movedTo.dir)) {
          return this.json(res, 200, { ok: true, fanoutAt, provider, workDir: snap.movedTo.dir, branch: snap.movedTo.branch, unchanged: true });
        }
        let choice: AnswerPick = { t: 'pick', at: new Date().toISOString(), fanoutAt, provider, by: actor };
        let moved: { dir: string; branch: string } | undefined;
        if (round.mode === 'fanout') {
          const worker = snap.records.slice(round.start, round.end + 1).findLast((r) => r.t === 'worker' && r.provider === provider);
          const branch = worker?.t === 'worker' ? worker.branch : undefined;
          if (branch === undefined) return this.json(res, 400, { ok: false, error: 'the chosen worker did not save a branch' });
          const held = (await checkouts(snap.workDir)).find((c) => c.branch === branch);
          if (held === undefined || !existsSync(held.dir)) {
            return this.json(res, 400, { ok: false, error: 'the chosen worker’s branch has no available working folder' });
          }
          const inherited = snap.records.some((r) => r.t === 'copied' && r.at >= fanoutAt);
          const previous = snap.movedTo?.dir ?? snap.workDir;
          const leftIn = inherited ? held.dir : previous;
          if (inherited || normPath(previous) !== normPath(held.dir)) {
            const dirty = await dirtyPaths(leftIn).catch(() => null);
            choice = { ...choice, uncommittedLeft: dirty === null ? null : dirty.length, leftFrom: inherited ? 'worker' : 'previous' };
          }
          if (inherited) {
            const top = await repoRoot(held.dir);
            if (top === null) return this.json(res, 400, { ok: false, error: 'the worker’s repository is unavailable' });
            moved = await this.addSessionWorktree(id, snap.workDir, top, branch, choice);
          } else {
            await this.store.append(id, { t: 'moved', at: choice.at, workDir: held.dir, branch, choice });
            this.workRoots.set(id, held.dir);
            moved = { dir: held.dir, branch };
          }
          this.installDeps(id, moved.dir);
        } else {
          await this.store.append(id, choice);
        }
        this.broadcast(id, { type: 'picked', fanoutAt, provider });
        return this.json(res, 200, {
          ok: true, fanoutAt, provider,
          ...(moved === undefined ? {} : { workDir: moved.dir, branch: moved.branch }),
          ...(choice.leftFrom === undefined ? {} : { uncommittedLeft: choice.uncommittedLeft, leftFrom: choice.leftFrom }),
        });
      } finally {
        this.busy.delete(id);
        this.flushMergeOutcome(id);
      }
    }

    if (path.startsWith('/api/session/') && path.endsWith('/rewind') && req.method === 'POST') {
      const id = path.split('/')[3] ?? '';
      let snap;
      try {
        snap = id === '' ? null : await this.store.load(id);
      } catch (e) {
        return this.json(res, 500, { ok: false, error: `the session log could not be read: ${(e as Error).message}` });
      }
      if (snap === null) return this.json(res, 404, { ok: false, error: 'unknown session' });
      const b = await this.body(req);
      if (this.busy.has(id)) return this.json(res, 409, { ok: false, error: 'this session is already running a turn' });
      const toAt = typeof b['toAt'] === 'string' ? b['toAt'] : '';
      if (!snap.records.some((r) => r.t === 'user' && r.at === toAt)) {
        return this.json(res, 400, { ok: false, error: 'no such turn in this session' });
      }
      // Claimed for the duration, like a turn: a message sent mid-rewind
      // would write files the rewind is about to put back.
      // Which side goes back (docs/PLAN-selektivno-vracanje.md): both, the conversation only, or the files only.
      const rawMode = b['mode'];
      if (rawMode !== undefined && rawMode !== 'both' && rawMode !== 'conversation' && rawMode !== 'files') {
        return this.json(res, 400, { ok: false, error: 'mode must be "both", "conversation" or "files"' });
      }
      const mode: RewindMode = rawMode === 'conversation' || rawMode === 'files' ? rawMode : 'both';
      this.busy.add(id);
      try {
        let r: Awaited<ReturnType<Checkpoints['rewind']>>;
        try {
          if (mode === 'conversation') {
            // The disk is not touched; the snapshots stay live for a later rewind of the files.
            await this.checkpoints.rebind(id, toAt);
            r = { ok: true, restored: [], removed: [], forced: [], notRestored: [] };
          } else r = await this.checkpoints.rewind(id, toAt, b['force'] === true);
        } catch (e) {
          return this.json(res, 500, { ok: false, error: `rewind did not start: ${(e as Error).message}. No file was changed.` });
        }
        const list = (xs: readonly { path: string; why: string }[]): string => xs.map((c) => `${c.path} (${c.why})`).join('; ');
        if (!r.ok) {
          // Every refusal names its files in `error`: the client's api() keeps
          // only that field, and "something changed" without WHAT cannot be acted on.
          if (r.kind === 'conflict') {
            return this.json(res, 409, { ok: false, error: `${REWIND_CONFLICT}: ${list(r.conflicts)}`, conflicts: r.conflicts });
          }
          if (r.kind === 'corrupt') return this.json(res, 500, { ok: false, error: `rewind refused: ${r.why}. No file was changed.` });
          const done = [...r.restored, ...r.removed];
          return this.json(res, 500, {
            ok: false,
            error:
              `rewind stopped part-way. Put back: ${done.length === 0 ? 'none' : done.join(', ')}. ` +
              `Failed: ${list(r.failed)}. The conversation was NOT cut; fix the cause and rewind again -- it continues where it stopped.`,
          });
        }

        // Proposals the rewound turns made are withdrawn with them: accepting
        // one now would write a change from a turn that no longer exists.
        for (const [pid, held] of this.proposals) {
          if (held.sessionId === id && (held.turnAt ?? '') >= toAt) {
            this.proposals.delete(pid);
            this.broadcast(id, { type: 'proposal-resolved', id: pid, accepted: false, path: held.proposal.path });
          }
        }

        try {
          await this.store.append(id, {
            t: 'rewind',
            at: new Date().toISOString(),
            toAt,
            restored: r.restored,
            removed: r.removed,
            ...(r.forced.length > 0 ? { forced: r.forced.map((c) => c.path) } : {}),
            ...(actor !== 'owner' ? { by: actor } : {}),
            ...(mode !== 'both' ? { mode } : {}),
          });
        } catch (e) {
          return this.json(res, 500, {
            ok: false,
            error:
              `files were put back (${[...r.restored, ...r.removed].join(', ') || 'none'}), but the conversation was NOT cut: ` +
              `${(e as Error).message}. Rewind to the same message again to cut it -- no file will change.`,
          });
        }
        this.broadcast(id, { type: 'rewind', toAt, mode, restored: r.restored, removed: r.removed });
        return this.json(res, 200, {
          ok: true,
          mode,
          restored: r.restored,
          removed: r.removed,
          forced: r.forced,
          notRestored: r.notRestored,
          shellNote: REWIND_SHELL_NOTE,
        });
      } finally {
        this.busy.delete(id);
      }
    }

    /**
     * Where this session's work stands: the facts the branch bar draws.
     *
     * Read from the folder the WORK is in, the same expression as the merge
     * route, so the bar and the button it sits beside can never disagree about
     * which branch they mean. A folder that is not a repository answers nulls
     * rather than an error -- plenty of sessions are not in one, and a red
     * bar for a conversation about a document would be noise.
     */
    // The session's own report and plan pages, two record reads: the panel's
    // links must not wait for the full page list (GET /api/pages), which took
    // 30-60 s behind a busy disk. Only ids, titles and share links.
    if (path.startsWith('/api/session/') && path.endsWith('/pages') && req.method === 'GET') {
      const id = path.split('/')[3] ?? '';
      const pages: { id: string; title: string; share: string }[] = [];
      for (const pid of id === '' ? [] : [planDocId(id), planPageId(id)]) {
        const m = await this.pages.meta(pid).catch(() => null);
        if (m !== null) pages.push({ id: m.id, title: m.title, share: sharePath(m) });
      }
      // This route is deliberately only the two direct reads above. A scan of
      // every published page can take tens of seconds under disk load; the
      // client loads that optional list separately, after these actions appear.
      return this.json(res, 200, { ok: true, pages });
    }

    if (path.startsWith('/api/session/') && path.endsWith('/branch') && req.method === 'GET') {
      const id = path.split('/')[3] ?? '';
      const snap = id === '' ? null : await this.store.load(id).catch(() => null);
      if (snap === null) return this.json(res, 404, { ok: false, error: 'unknown session' });
      // Keyed on the record count as well as the id: anything the session
      // does -- a tool result, a commit -- is a new record, and asks afresh.
      const facts = await this.branchMemo.get(`${id}:${snap.records.length}`, () => this.branchFacts(snap));
      return this.json(res, 200, { ok: true, ...facts });
    }

    /**
     * What the session's built-in browser is looking at, for the panel's
     * Browser view: the URL and a viewport screenshot, queued behind the
     * worker's own calls so looking can never catch the page mid-action.
     *
     * Owner-only, and not only for privacy: the browser's network reach is
     * the OWNER'S (this machine and its LAN), so a picture of it is a picture
     * of something a colleague's own turn could never have opened.
     */
    if (path.startsWith('/api/session/') && path.endsWith('/browser') && req.method === 'GET') {
      if (!isOwner(actor, this.people)) return this.json(res, 403, { ok: false, error: 'only the owner can see the browser' });
      const id = path.split('/')[3] ?? '';
      const snap = id === '' ? null : await this.store.load(id).catch(() => null);
      if (snap === null) return this.json(res, 404, { ok: false, error: 'unknown session' });
      const look = await this.browserPeek(id);
      if (look === null) return this.json(res, 200, { ok: true, open: false });
      return this.json(res, 200, { ok: true, open: true, url: look.url, title: look.title, shot: look.shot });
    }

    /**
     * Commit, from the branch bar: one fixed instruction through the ordinary
     * send path, so it is a turn like any other -- logged, gated, stoppable.
     *
     * Refused while the session is mid-turn with the same 409 and wording as
     * every other route that meets that state; the panel disables the button
     * then too, but only the daemon knows for certain.
     */
    /**
     * Transfer the session to another repository (the tick in the repo picker):
     * a worktree of its own there, the committed work carried over whole-or-
     * nothing (session-transfer.ts), then the same `repo` + `moved` records
     * isolate() writes. The old branch is left as it was.
     */
    if (path.startsWith('/api/session/') && path.endsWith('/transfer') && req.method === 'POST') {
      if (!isOwner(actor, this.people)) return this.json(res, 403, { ok: false, error: 'only the owner can transfer a session' });
      const id = path.split('/')[3] ?? '';
      const snap = id === '' ? null : await this.store.load(id).catch(() => null);
      if (snap === null) return this.json(res, 404, { ok: false, error: 'unknown session' });
      const b = await this.body(req);
      if (this.busy.has(id)) return this.json(res, 409, { ok: false, error: 'this session is running a turn -- transfer it when the turn ends' });
      const target = typeof b['repo'] === 'string' ? b['repo'].trim() : '';
      if (target === '') return this.json(res, 400, { ok: false, error: 'missing `repo`' });
      // Claimed for the whole transfer, like a turn: a turn starting mid-copy would write into the folder being carried.
      this.busy.add(id);
      try {
        const lost = lostFolder(snap);
        if (lost !== null) return this.json(res, 200, { ok: false, error: lostFolderSays(lost) });
        let facts = await this.inspectRepoFor(id, snap, target, 'the owner transferred this session here');
        if ('error' in facts) return this.json(res, 200, { ok: false, error: facts.error });
        const first = await ensureFirstCommit(facts.top);
        if ('error' in first) return this.json(res, 200, { ok: false, error: first.error });
        // Where the worktree starts was measured before the repository had a commit.
        if (first.made) facts = await this.inspectRepoFor(id, snap, target, 'the owner transferred this session here');
        if ('error' in facts) return this.json(res, 200, { ok: false, error: facts.error });
        // Before a turn has run since the daemon started, workRoots is empty and
        // `snap.workDir` is the SHARED main checkout -- dirty with other sessions'
        // files, so the transfer was refused instead of carrying from the worktree.
        await this.hydrateWorkRoot(id, snap);
        const here = this.workRoots.get(id) ?? snap.workDir;
        let made: { dir: string; branch: string; startSha: string };
        try {
          made = await grantRepo(facts);
        } catch (e) {
          return this.json(res, 200, { ok: false, error: String(e) });
        }
        const carried = await carryWork(here, made.dir, id.slice(0, 8));
        if (!carried.ok) {
          const undo = await ungrantRepo(facts);
          return this.json(res, 200, { ok: false, error: `${carried.error} -- nothing changed in ${here}${undo === null ? '' : `; the new worktree could not be fully undone: ${undo}`}` });
        }
        // The commit must be on the new branch before anything is recorded or removed.
        if (carried.commit !== null && (await git(['merge-base', '--is-ancestor', carried.commit, made.branch], facts.top)).code !== 0) {
          await ungrantRepo(facts);
          return this.json(res, 200, { ok: false, error: `the transfer commit is not on ${made.branch} in ${facts.top}; nothing changed` });
        }
        try {
          const at = new Date().toISOString();
          await this.store.append(id, { t: 'repo', at, repo: facts.top, dir: made.dir, branch: made.branch });
          await this.store.append(id, { t: 'moved', at, workDir: made.dir, branch: made.branch });
          await this.store.append(id, { t: 'home', at, workDir: facts.top });
        } catch (e) {
          await ungrantRepo(facts);
          return this.json(res, 200, { ok: false, error: `the transfer could not be recorded, so the new worktree was undone: ${String(e)}` });
        }
        this.repoRoots.set(id, [...(this.repoRoots.get(id) ?? []), { repo: facts.top, dir: made.dir, branch: made.branch }]);
        this.workRoots.set(id, made.dir);
        this.isolating.delete(id);
        // Last, and only once the target holds the work: the old worktree and branch.
        const leftover =
          carried.old === null
            ? null
            : carried.notCopied.length > 0
              ? `the old worktree ${carried.old.dir} and its branch were kept: ${carried.notCopied.join(', ')} could not be copied as file(s)`
              : await removeOldWorktree(carried.old);
        const deps = this.installDeps(id, made.dir);
        const said = [
          `transferred to ${made.dir} (branch ${made.branch}): ${carried.files} file(s) in one commit`,
          carried.renamed.length > 0 ? `kept both for ${carried.renamed.map((r) => `${r.from} -> ${r.to}`).join(', ')}` : '',
          carried.deleted.length > 0 ? `deleted by the session, not deleted there: ${carried.deleted.join(', ')}` : '',
          carried.old === null ? `the shared checkout ${here} was not touched` : leftover === null ? `old worktree ${carried.old.dir} and its branch removed` : leftover,
        ].filter((s) => s !== '').join('; ');
        this.broadcast(id, { type: 'tool', provider: 'senka', detail: said, toolName: 'transfer' });
        return this.json(res, 200, {
          ok: true, repo: facts.top, dir: made.dir, branch: made.branch,
          files: carried.files, renamed: carried.renamed, skipped: carried.skipped, deleted: carried.deleted,
          firstCommit: first.made, oldRemoved: carried.old !== null && leftover === null, leftover, deps,
        });
      } finally {
        this.busy.delete(id);
      }
    }

    if (path.startsWith('/api/session/') && path.endsWith('/commit') && req.method === 'POST') {
      const id = path.split('/')[3] ?? '';
      const snap = id === '' ? null : await this.store.load(id).catch(() => null);
      if (snap === null) return this.json(res, 404, { ok: false, error: 'unknown session' });
      // Body first, THEN the busy check: an await between the check and
      // `send()` claiming the slot is a window a second turn could start in.
      const b = await this.body(req);
      if (this.busy.has(id)) return this.json(res, 409, { ok: false, error: 'this session is already running a turn' });
      // A commit turn would run in the shared checkout the session falls back
      // to, committing on someone else's branch: refused, with the way out.
      const lost = lostFolder(snap);
      if (lost !== null) return this.json(res, 200, { ok: false, error: lostFolderSays(lost) });
      await this.commitTurn(id, typeof b['prefer'] === 'string' ? b['prefer'] : undefined, actor);
      return this.json(res, 200, { ok: true });
    }

    /**
     * Repair, from the branch bar (workspace-rot.ts): what is wrong with the
     * folders of this session's repository, and fixing what is reversible.
     *
     * GET answers the last scan when it is younger than thirty seconds, else
     * scans. POST always scans afresh, fixes, and scans again, so the answer
     * is what is true AFTER the click. Owner-only: it moves folders on the
     * owner's machine. A git failure is said as one, never as "all clear".
     */
    if (path.startsWith('/api/session/') && path.endsWith('/repair') && (req.method === 'GET' || req.method === 'POST')) {
      if (!isOwner(actor, this.people)) return this.json(res, 403, { ok: false, error: 'only the owner can repair the workspace' });
      const id = path.split('/')[3] ?? '';
      const snap = id === '' ? null : await this.store.load(id).catch(() => null);
      if (snap === null) return this.json(res, 404, { ok: false, error: 'unknown session' });
      const dir = snap.movedTo?.dir ?? snap.workDir;
      const key = resolve(dir).toLowerCase();
      const scanNow = (s: SessionSnapshot = snap) =>
        scanWorkspaceRot(s.movedTo?.dir ?? s.workDir, {
          ownDir: this.ownDir,
          busyDirs: [...this.busy].map((b) => this.workRoots.get(b)).filter((d): d is string => d !== undefined),
          fallbackDir: s.workDir,
          ...(s.movedTo !== undefined ? { movedBranch: s.movedTo.branch } : {}),
        });
      const view = (scan: RotScan) => ({
        error: scan.error,
        integration: scan.integration,
        fixable: scan.findings.filter((f) => f.fixable).length,
        findings: scan.findings,
      });
      // A failed scan is not kept: one git hiccup must not paint the button
      // amber for the life of the cache.
      const keep = (scan: RotScan) => {
        if (scan.error === null) this.rotScans.set(key, { at: Date.now(), scan });
        else this.rotScans.delete(key);
      };
      if (req.method === 'GET') {
        // Thirty seconds: long enough to absorb the burst of asks when a
        // session opens, short enough that the ask after a merge sees it.
        const hit = this.rotScans.get(key);
        if (hit !== undefined && Date.now() - hit.at < 30_000) return this.json(res, 200, { ok: true, ...view(hit.scan) });
        const scan = await scanNow();
        keep(scan);
        return this.json(res, 200, { ok: true, ...view(scan) });
      }
      const before = await scanNow();
      const outcomes = await fixWorkspaceRot(before, undefined, {
        ready: () => (this.busy.has(id) ? REHOME_BUSY : null),
        write: (dest) => this.rehomeSession(id, snap, dest),
      });
      // Scanned from where the session is NOW: after a rehome the old folder
      // is still gone, and scanning it again would call the fix stuck. A log
      // that cannot be re-read is said, not papered over with the old one.
      let reread: string | null = null;
      const moved = await this.store.load(id).catch((e: unknown) => {
        reread = `the session could not be re-read after Repair (${String(e)}), so this view may still show the old folder`;
        return null;
      });
      const scanned = await scanNow(moved ?? snap);
      const after: RotScan = reread === null ? scanned : { ...scanned, error: scanned.error ?? reread };
      // The click changed repository-wide state: every session's cached scan
      // may be wrong now, not only this one's.
      this.rotScans.clear();
      keep(after);
      // "Fixed" only when the scan after the click agrees: a prune that left a
      // locked entry behind exits 0 and fixes nothing.
      const still = (kind: string, d: string) => after.findings.some((f) => f.kind === kind && sameDir(f.dir, d));
      return this.json(res, 200, {
        ok: true,
        ...view(after),
        outcomes: outcomes.map((o) => {
          const stuck = o.result === 'fixed' && still(o.finding.kind, o.finding.dir);
          return {
            kind: o.finding.kind,
            dir: o.finding.dir,
            result: stuck ? 'refused' : o.result,
            detail: o.result === 'reported' ? null : stuck ? `${o.detail}, but it is still there afterwards` : o.detail,
            reason: o.finding.reason,
            command: o.finding.command,
          };
        }),
      });
    }

    /**
     * "Popravi ga": continue a turn that fell over (fix-it.ts).
     *
     * GET says what a fix WOULD do -- who continues, which attempt -- so the
     * button can name it before anyone clicks. POST does it: the recovery
     * brief through the ordinary send path, with the fixer as `prefer`, so it
     * is a turn like any other -- logged, gated, stoppable. Same 409 as
     * /commit while a turn runs; a fix that cannot run says why with a 409.
     */
    if (path.startsWith('/api/session/') && path.endsWith('/fix') && (req.method === 'GET' || req.method === 'POST')) {
      const id = path.split('/')[3] ?? '';
      const snap = id === '' ? null : await this.store.load(id).catch(() => null);
      if (snap === null) return this.json(res, 404, { ok: false, error: 'unknown session' });
      const b = req.method === 'POST' ? await this.body(req) : {};
      if (this.busy.has(id)) return this.json(res, 409, { ok: false, error: 'this session is already running a turn' });
      const plan = planFix(snap.records, this.router.eligible([]).map((p) => p.id), { systemTexts: [COMMIT_INSTRUCTION] });
      if (!plan.ok) return this.json(res, req.method === 'GET' ? 200 : 409, { ok: false, error: plan.why });
      const view = {
        ok: true,
        prefer: plan.prefer,
        label: this.labelOf(plan.prefer),
        failedLabel: plan.failed === null ? 'an unrecorded worker' : this.labelOf(plan.failed),
        attempt: plan.attempt,
        limit: FIX_LIMIT,
        kind: plan.kind,
        same: plan.failed !== null && plan.failed === plan.prefer,
        // Whether a click ALSO opens a permanent-fix session for the class of
        // this failure (owner only: it works in Senka's own repository).
        // Never from a daemon that was not told to (opts.permanentFixes).
        permanent: this.opts.permanentFixes === true && needsPermanentFix(plan.kind) && isOwner(actor, this.people),
      };
      if (req.method === 'GET') return this.json(res, 200, view);
      // The button named a worker and an attempt when it was drawn. If either
      // changed since -- that worker went down, another fix already ran --
      // the click would hand the work to someone the owner was not shown.
      // Refused, and nothing starts; the panel says why in the button's place.
      if (b['prefer'] !== plan.prefer || b['attempt'] !== plan.attempt) {
        return this.json(res, 409, {
          ok: false,
          error: `things changed since the button was drawn -- ${view.label} would continue now (attempt ${plan.attempt}/${FIX_LIMIT}); reopen the session`,
        });
      }
      // The class of this failure, fixed in Senka itself, in a session of its
      // own -- opened before the fix turn runs, which takes as long as the work.
      // Its failing to open is said in the fix brief and in the reply; it never
      // stops the fix of the turn itself.
      const permanent = view.permanent ? await this.openPermanentFix(id, plan, actor) : null;
      const note =
        permanent === null
          ? ''
          : permanent.ok
            ? `\n\n(Senka ${permanent.reused ? 'already has' : 'opened'} a separate session that fixes the cause of this failure in Senka itself: "${permanent.title}". Do not work on Senka here; finish this task.)`
            : `\n\n(A permanent fix of this failure's cause could not be opened: ${permanent.error})`;
      try {
        // At least the failed turn's class (one higher when the same vendor
        // continues): a recorded value that is not a class gives no floor.
        const floor = (CLASS_ORDER as readonly string[]).includes(plan.klass ?? '') ? (plan.klass as TaskClass) : undefined;
        await this.send(id, plan.text + note, plan.prefer, actor, undefined, undefined, undefined, floor);
      } catch (e) {
        // send() has recorded the brief by the time it can throw, so the log
        // must also say the turn ended -- without an outcome the session reads
        // as idle and the next fix is refused as "nothing to fix". Same shape
        // as the MCP path's startTurn.
        const report = `fix turn failed: ${String(e)}`;
        console.error(`fix: turn in ${id} failed: ${String(e)}`);
        this.broadcast(id, { type: 'error', detail: report });
        await this.store
          .append(id, { t: 'outcome', at: new Date().toISOString(), provider: '-', status: 'failed', report })
          .catch((w: unknown) => console.error(`fix: failure of the turn in ${id} not stored -- ${String(w)}`));
        // Said inside `error` too: the panel's api() throws on a 500 and keeps
        // only that text, and an opened permanent fix must not go unmentioned.
        const pf = permanent === null ? '' : permanent.ok ? ` (permanent fix ${permanent.reused ? 'already open' : 'opened'}: "${permanent.title}")` : ` (permanent fix not opened: ${permanent.error})`;
        return this.json(res, 500, { ok: false, error: `the fix started and then broke — ${String(e)}${pf}`, permanentFix: permanent });
      }
      return this.json(res, 200, { ...view, permanentFix: permanent });
    }

    if (path === '/api/proposals') {
      // Everything still held, so a client that reconnected can pick up a diff it
      // never saw announced. Bodies are omitted; they are fetched by id.
      return this.json(res, 200, {
        proposals: [...this.proposals.values()].map((h) => ({
          id: h.proposal.id,
          path: h.proposal.path,
          isNew: h.proposal.isNew,
          sessionId: h.sessionId,
          at: h.at,
        })),
      });
    }

    if (path.startsWith('/api/proposal/')) {
      const [, , , id, action] = path.split('/');
      if (id === undefined) return this.json(res, 400, { error: 'missing proposal id' });

      if (action === undefined && req.method === 'GET') {
        const p = this.getProposal(id);
        return p === null ? this.json(res, 404, { error: 'no such proposal' }) : this.json(res, 200, p);
      }
      if ((action === 'accept' || action === 'reject') && req.method === 'POST') {
        const r = await this.resolveProposal(id, action === 'accept');
        return this.json(res, r.ok ? 200 : 409, r.ok ? { ok: true, detail: r.content } : { ok: false, error: 'error' in r ? r.error : 'failed' });
      }
    }

    if (path === '/api/session' && req.method === 'POST') {
      const b = await this.body(req);

      /**
       * The folder is checked HERE, where it is about to be used.
       *
       * Until 2026-09-22 any string was accepted: no existence check, no
       * directory check. A typo produced a session that looked created and
       * failed later, elsewhere, with an error naming neither the path nor the
       * typo -- and this value reaches shell commands and git.
       *
       * Checked at the point of use rather than through a `/api/validate`
       * route, so there is no window between the answer and the use in which
       * the folder can change. Omitting the field keeps the old behaviour: the
       * daemon's own directory, unchecked, because it is where we already are.
       */
      let workDir = process.cwd();
      if (b['workDir'] !== undefined) {
        const checked = await checkRepoPath(b['workDir'], process.cwd());
        // 400 with the plain sentence, not a stack: this text is rendered in
        // the panel to someone who typed a path and needs to know which part
        // of it was wrong.
        if (!checked.ok) return this.json(res, 400, { ok: false, error: checked.why });
        workDir = checked.path;
      }

      // Seed a useful session title at creation time.
      //
      // The web client historically sent the placeholder "session" and the
      // daemon fell back to "untitled". The rail already knows how to DERIVE a
      // label from the first user message (resolveTitleFrom), but that was a
      // read-time guess that does not persist.
      //
      // Here we make the same deterministic derivation sticky ON CREATE, still
      // without any model call. A human rename remains final, and a later model
      // rename remains possible.
      const rawTitle = typeof b['title'] === 'string' ? b['title'] : 'untitled';
      let seedTitle = resolveTitleFrom(rawTitle, b['seedMessage']).title;

      /**
       * A session opened from a Playbook (see playbooks.ts): resolved NOW, at
       * creation, and pinned onto the session record rather than re-read every
       * turn -- so a Playbook edited or deleted later cannot change what THIS
       * session was briefed with (state.ts's comment on the session record
       * explains why the daemon still re-resolves the live one when it can).
       */
      let playbookPin:
        | { id: string; path: string; brief: string; skills: readonly string[]; memories: readonly string[]; params?: Readonly<Record<string, string>>; result?: ResultSchema }
        | undefined;
      if (typeof b['playbookId'] === 'string' && b['playbookId'] !== '') {
        await this.playbooks.load();
        const resolved = this.playbooks.resolve(b['playbookId']);
        const problem = this.playbooks.all().length === 0 ? this.playbooks.reason() : resolved?.settingsProblem;
        if (problem != null) return this.json(res, 409, { ok: false, error: problem });
        if (resolved === null) return this.json(res, 400, { ok: false, error: 'no such Playbook' });

        // The Playbook's own folder wins ONLY when the caller named none --
        // clicking a Playbook in the rail sends no workDir at all, which is
        // the normal path; an explicit workDir is never second-guessed.
        if (b['workDir'] === undefined && resolved.workDir !== null) {
          const checked = await checkRepoPath(resolved.workDir, process.cwd());
          if (checked.ok) workDir = checked.path;
          // A Playbook whose saved folder no longer resolves still starts a
          // session -- in the daemon's own directory, same as no workDir at
          // all -- rather than refusing the click outright over a stale path.
        } else if (b['workDir'] === undefined && typeof b['pickedWorkDir'] === 'string' && b['pickedWorkDir'].trim() !== '') {
          // A Playbook with no folder anywhere in its chain is about a KIND of
          // work, not one repository -- the To-do list is the case that forced
          // this: it saved `senka` as its folder, the owner then asked for the
          // Stvorio items, and the worker could neither find nor change that
          // repository (measured 2026-09-29). Such a Playbook runs in the
          // repository the picker shows. Refused loudly when that folder does
          // not resolve: the owner chose it, and a session quietly opened in
          // the daemon's folder instead is the exact bug.
          const checked = await checkRepoPath(b['pickedWorkDir'], process.cwd());
          if (!checked.ok) return this.json(res, 400, { ok: false, error: checked.why });
          workDir = checked.path;
        }

        // The run's form (docs/PLAN-playbook-obrazac-i-format.md): refused by field BEFORE any session exists;
        // a 'repos' choice is checked against the repositories known now -- the daemon is the trust boundary.
        let params: Readonly<Record<string, string>> | undefined;
        if (resolved.parameters.length > 0) {
          const filled = fillParameters(resolved.parameters, b['params'], resolved.parameters.some((p) => p.optionsFrom === 'repos') ? await this.knownRepos() : []);
          if (!filled.ok) return this.json(res, 400, { ok: false, field: filled.field, error: filled.why });
          params = filled.values;
        }

        playbookPin = {
          id: resolved.id,
          path: resolved.path,
          brief: renderBrief(resolved.brief, params),
          skills: resolved.skills,
          memories: resolved.memories,
          ...(params !== undefined ? { params } : {}),
          ...(resolved.result !== undefined ? { result: resolved.result } : {}),
        };

        // A Playbook click sends no title and no seed message: name the
        // session after the Playbook's own path, so the rail shows a row
        // nobody can tell apart. A name the caller gave, or one derived from
        // a seed message, is never replaced. A form's first required value names the run.
        const firstRequired = resolved.parameters.find((p) => p.requirement === 'required');
        const named = firstRequired !== undefined && params?.[firstRequired.key] ? `${resolved.path} — ${params[firstRequired.key]?.split(/[\\/]/).filter(Boolean).pop() ?? ''}` : resolved.path;
        if (isDefaultTitle(seedTitle)) seedTitle = named;
      }

      // A second click on a Playbook whose last session was never sent a
      // message reuses that row instead of stacking another: the rail row is
      // the work, and a pile of never-run rows is the exact litter the bug
      // produced. An unused session is one with no user record, read from
      // `list()` as a missing firstMessage. Once a turn has begun, the next
      // click starts fresh -- reusing a session that holds work would hijack it.
      //
      // Only a BARE click reuses: no title and no seed message. A caller that
      // names the work, or supplies a first message to be named from, is
      // creating a different job and must get its own row.
      if (
        playbookPin !== undefined &&
        b['title'] === undefined &&
        (b['seedMessage'] === undefined || b['seedMessage'] === '')
      ) {
        // ...and only in the SAME folder: a picker moved to another repository
        // between two clicks asks for work there, not for the row left behind.
        const existing = (await this.store.list()).find(
          (s) =>
            s.playbookId === playbookPin.id &&
            s.firstMessage === undefined &&
            // Another project in the form is another job.
            JSON.stringify(s.playbookParams ?? {}) === JSON.stringify(playbookPin.params ?? {}) &&
            normPath(s.workDir) === normPath(workDir),
        );
        if (existing !== undefined) {
          return this.json(res, 200, {
            id: existing.id,
            reused: true,
            playbookPath: playbookPin.path,
            workDir: existing.workDir,
          });
        }
      }

      // A sub-session (subsessions.ts): its parent must exist, and without a
      // folder of its own it works in the parent's repository, not in Senka's.
      let parent: string | undefined;
      if (b['parent'] !== undefined) {
        const pid = typeof b['parent'] === 'string' ? b['parent'].trim() : '';
        const psnap = pid === '' || this.removedSessions.has(pid) ? null : await this.store.load(pid).catch(() => null);
        if (psnap === null) return this.json(res, 400, { ok: false, error: 'no such parent session' });
        // A tree is at most 3 levels deep, however the sub-session is asked for.
        if (depthOf(this.parentOf, pid) >= MAX_DEPTH) return this.json(res, 400, { ok: false, error: `the parent is ${MAX_DEPTH} levels deep; a tree goes no deeper` });
        parent = pid;
        if (b['workDir'] === undefined && playbookPin === undefined) workDir = psnap.workDir;
      }

      let contract: SessionContract | undefined;
      if (typeof b['seedMessage'] === 'string' || playbookPin !== undefined) {
        const checked = validateSessionContract({
          goal: b['goal'],
          doneWhen: b['doneWhen'],
          folder: b['workDir'] ?? b['pickedWorkDir'] ?? workDir,
        });
        if (!checked.ok) return this.json(res, 400, { ok: false, error: checked.why });
        contract = checked.contract;
      }

      const id = await this.store.create(
        seedTitle,
        workDir,
        Array.isArray(b['scope']) ? (b['scope'] as string[]) : [],
        b['reviewWrites'] === true,
        // ON unless the client explicitly turns it off -- the opposite default
        // to reviewWrites. Asked for by the owner 2026-09-19 after measuring
        // that every prompt they were answering was recoverable git destruction
        // they approved every time. Irreversible destruction is unaffected: it
        // asks regardless of this flag.
        b['autoApprove'] !== false,
        // ON unless the client says otherwise. A worker's "done" about work
        // that does not build is the failure this project exists against, and
        // a repository with no proof command reports that plainly rather than
        // passing -- so defaulting to on costs nothing where it cannot apply.
        b['proveBeforeDone'] !== false,
        playbookPin,
        undefined,
        contract,
        parent,
      );
      if (parent !== undefined) this.parentOf.set(id, parent);

      return this.json(res, 200, {
        id,
        ...(playbookPin === undefined ? {} : { playbookPath: playbookPin.path }),
        workDir,
      });
    }

    /**
     * Add a folder to the picker list, explicitly.
     *
     * The ONLY way a path gets into typed-repos.json. Session creation does
     * NOT write here (2026-10-01): it used to, which is how worktree paths
     * and System32 ended up listed. The owner adds a repo by clicking
     * "Use this folder" in the picker, which calls this route.
     *
     * Owner only: the list is the owner's machine layout, and it also tells a
     * Playbook's worker where repositories are -- the same reason `?repo=` on
     * /api/skills is owner-only.
     */
    if (path === '/api/repos' && req.method === 'POST') {
      if (!isOwner(actor, this.people)) return this.json(res, 403, { ok: false, error: 'only the owner adds folders to the picker' });
      const b = await this.body(req).catch(() => null);
      if (b === null) return this.json(res, 400, { ok: false, error: 'the request body is not valid JSON' });
      const repo = typeof b['repo'] === 'string' ? b['repo'].trim() : '';
      if (repo === '') return this.json(res, 400, { ok: false, error: 'a repo path is required' });
      // Said, not swallowed: "added" when nothing was written is a picker
      // that forgets the folder on the next reload with no reason anywhere.
      const saved = await rememberRepo(this.opts.stateRoot, repo);
      if (!saved) return this.json(res, 500, { ok: false, error: 'the folder could not be saved to the picker list' });
      return this.json(res, 200, { ok: true });
    }

    /**
     * The folders the picker offers.
     *
     * One source since 2026-10-01: the paths the owner added by hand
     * (`knownRepos`). Session `workDir`s are no longer offered -- worktrees
     * and System32 filled the list.
     *
     * Server-side, so a browser tab and the editor's webview show the same
     * list -- they are separate storage origins and would otherwise each
     * remember their own half.
     *
     * NOT a credential route, decided rather than overlooked. It carries no
     * secret and grants no authority, and the paths it reports already leave
     * through `/api/session/:id` and, since this change, through the session
     * list in `/api/status`. Gating it strictly while those stay open would
     * buy nothing and would lock the picker out of a plain browser tab.
     */
    if (path === '/api/repos' && req.method === 'GET') {
      return this.json(res, 200, { repos: await this.knownRepos(), cwd: process.cwd() });
    }

    /**
     * The skill index (skills.ts), for the UI's own list -- no authority
     * beyond READING names and descriptions, same reasoning as `/api/repos`
     * just above: any authenticated caller may see what skills exist. An
     * optional `?repo=` includes that checkout's own `.claude/skills`, the
     * same way a turn in that repository would see them; omitted, the answer
     * is user + plugin skills only.
     */
    if (path === '/api/skills' && req.method === 'GET') {
      if (this.opts.skills === undefined) return this.json(res, 200, { entries: [], skipped: [], configured: false });
      // `?repo=` reads an arbitrary folder's .claude/skills and returns its
      // paths: the owner's machine layout, so only the owner may point it.
      const repo = isOwner(actor, this.people) ? url.searchParams.get('repo') : null;
      const index = await cachedSkillIndex({ ...this.opts.skills, ...(repo !== null && repo !== '' ? { repoRoot: repo } : {}) });
      return this.json(res, 200, {
        configured: true,
        entries: index.entries.map((e) => ({
          name: e.name,
          description: e.description,
          source: e.source,
          ...(e.plugin !== undefined ? { plugin: e.plugin } : {}),
          path: e.path,
          files: e.files,
        })),
        skipped: index.skipped,
      });
    }

    // Playbooks: fixed contexts for repeated kinds of work (playbook-routes.ts).
    if (
      await playbookRoute(path, req, res, {
        playbooks: this.playbooks,
        stateRoot: this.opts.stateRoot,
        lock: () => this.playbookTurn(),
        body: (r) => this.body(r),
        json: (r, s, v) => this.json(r, s, v),
        knownRepos: () => this.knownRepos(),
      })
    ) {
      return;
    }

    if (path.startsWith('/api/session/')) {
      const [, , , id, action] = path.split('/');
      if (id === undefined) return this.json(res, 400, { error: 'missing session id' });

      if (action === undefined && req.method === 'GET') {
        const snap = await this.store.load(id);
        if (snap === null) return this.json(res, 404, { error: 'no such session' });

        // The session's page, caught up with the records when it is behind
        // them (refreshSessionDoc): the panel looks the page up a moment
        // after this answer. A page write never delays an open, so the
        // refresh runs on its own; the listing below reads what is on disk
        // NOW, and the panel's lookup after the replay picks up whatever the
        // refresh still writes.
        void this.track(() => this.refreshSessionDoc(id, snap));

        // The branch and this session's own cost, for the header.
        //
        // Read HERE rather than stored on the session: a worktree can be
        // switched under a long-running session, and a branch recorded at
        // creation would then name where work landed a week ago. What the
        // header is for is knowing where the NEXT commit goes.
        //
        // The cost is per session, unlike the daemon-wide total already in
        // /api/status: "this conversation has cost $2" is the number someone
        // acts on, and it is invisible inside a figure that includes every
        // other session since the process started.
        const branch = snap.workDir === '' ? null : await currentBranch(snap.movedTo?.dir ?? snap.workDir).catch(() => null);

        // A session still carrying a default name reads as its first message
        // instead. `titleDerived` tells the client this name is a guess it may
        // offer to keep -- without it the panel could not tell the two apart,
        // and a guess presented as a stored name is one nobody thinks to fix.
        //
        // Guarded: a corrupt record must not make a session unopenable. Its
        // transcript is the valuable part; the label is not.
        let t: { title: string; derived: boolean };
        try {
          t = resolveTitle(snap.title, snap.records);
        } catch (e) {
          console.error(`session ${id}: title unreadable -- ${String(e)}`);
          t = { title: snap.title, derived: false };
        }

        return this.json(res, 200, {
          ...snap,
          // Trimmed for drawing only when the panel asks; see session-slim.ts.
          ...(url.searchParams.get('slim') === '1' ? { records: slimRecords(snap.records), slim: true } : {}),
          title: t.title,
          titleDerived: t.derived,
          ...(snap.task !== undefined ? { task: snap.task } : {}),
          approved: [...snap.approved],
          branch,
          cost: this.ledger.forSession(id),
        });
      }

      /**
       * The full text of one tool result a slim transcript trimmed, by its
       * index in the log. Asked for when "show all" is clicked, so a session
       * opens without carrying a megabyte of output nobody has looked at.
       */
      if (action === 'detail' && req.method === 'GET') {
        const snap = await this.store.load(id);
        if (snap === null) return this.json(res, 404, { error: 'no such session' });
        const detail = detailAt(snap.records, Number(url.searchParams.get('n')));
        if (detail === null) return this.json(res, 404, { error: 'no tool result at that index' });
        return this.json(res, 200, { detail });
      }

      // A side question (docs/PLAN-usputno-pitanje.md): only while this session's turn runs, one at a time.
      if (action === 'btw' && req.method === 'POST') {
        const b = await this.body(req);
        const text = typeof b['text'] === 'string' ? b['text'].trim() : '';
        if (text === '') return this.json(res, 400, { ok: false, error: 'empty question' });
        if (!(this.busy.has(id) && this.turns.has(id))) return this.json(res, 409, { ok: false, notRunning: true, error: 'nothing is running in this session -- send it as an ordinary message' });
        if (this.asides.has(id)) return this.json(res, 409, { ok: false, error: 'the previous side question is still being answered' });
        const prefer = typeof b['prefer'] === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(b['prefer']) ? b['prefer'] : undefined;
        try {
          return this.json(res, 200, { ok: true, ...(await this.askAside(id, text, prefer)) });
        } catch (e) {
          return this.json(res, 502, { ok: false, error: e instanceof Error ? e.message : String(e) });
        }
      }

      if (action === 'send' && req.method === 'POST') {
        const b = await this.body(req);
        // A Copilot session is the app's chat. A message typed into it here
        // runs LOCALLY as a Copilot turn (kind 'copilot': the fast fixed class,
        // no supervisor or judges, the Copilot tool allow-list -- no shell, no
        // git, no file writes, no delegate -- with the owner's MCP tools, as
        // the verified caller, never an app actorUserId). Its answer stays in
        // the panel: nothing goes to the app's queue (only the bridge posts
        // there). Until 2026-10-18 this was refused with a 409; the allow-list
        // by kind (copilot-tools.ts) is what makes running it safe -- measured
        // 2026-10-08, an ORDINARY turn here grew to 77 bash calls.
        const target = await this.store.load(id).catch(() => null);
        const copilotSend = target !== null && isCopilotWorkDir(this.opts.stateRoot, target.workDir) && !isRoomDigestDir(this.opts.stateRoot, target.workDir) ? ('copilot' as const) : undefined;
        // Never folded into a running turn there: that turn may be the app's
        // own (the bridge), and a panel message must not become part of an
        // answer someone in the app is waiting on.
        if (copilotSend !== undefined && this.busy.has(id)) {
          return this.json(res, 409, { ok: false, error: 'a Copilot turn is running in this session -- send this again when it has answered' });
        }
        // An answer from the rail row names the stop it answers: never enqueued
        // into a turn that already began, never sent twice (another tab, a phone).
        if (typeof b['replyToStopId'] === 'string' && (this.busy.has(id) || !stopStillOpen(target?.records ?? [], b['replyToStopId']))) {
          return this.json(res, 409, { ok: false, alreadyAnswered: true, error: 'this question was already answered' });
        }
        /**
         * Every image this message names must be in THIS session's folder,
         * or nothing is sent. Measured 2026-09-25: four pasted images were
         * uploaded into four different sessions, and the turn went ahead
         * with one of them while the other three were dropped without a word.
         */
        if (Array.isArray(b['images']) && b['images'].length > 0) {
          const ids = (b['images'] as { id?: unknown }[]).map((i) => String(i?.id ?? ''));
          const gone = await missingImages(this.opts.stateRoot, id, ids);
          if (gone.length > 0) {
            return this.json(res, 400, {
              ok: false,
              error: `${gone.length} of ${ids.length} image(s) are not in this session (${gone.join(', ')}) -- nothing was sent; attach them again`,
            });
          }
        }
        // Read in the same tick send() decides: a message to a session whose
        // own turn runs joins it (inbox) and is answered at once.
        const joins = this.busy.has(id) && this.turns.has(id);
        /**
         * `detach`: answer once the turn has begun, not when it ends.
         *
         * Measured 2026-10-15 with five sessions running: the Senka app held
         * six connections to the daemon, four of them this POST, open 8 to 58
         * minutes -- a turn, then its auto-commit, auto-merge and fix rounds.
         * Chromium opens six connections per host, so the next click on a
         * session waited in the app and the panel said the daemon did not
         * answer, while the daemon itself answered in about a second. Opt-in,
         * because tests and scripts read a finished turn right after the POST
         * returns; the panel follows the turn over its event stream anyway.
         */
        const detach = b['detach'] === true;
        /** The `at` of this turn's user record, once it began. */
        let acceptedAt: string | null = null;
        let markAccepted!: (userAt: string) => void;
        const acceptedP = new Promise<void>((resolve) => {
          markAccepted = (userAt) => {
            acceptedAt = userAt;
            resolve();
          };
        });
        const preferredModel =
          typeof b['prefer'] === 'string' &&
          typeof b['preferModel'] === 'string' &&
          /^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(b['preferModel'])
            ? b['preferModel']
            : undefined;
        const preferredEffort = preferredModel !== undefined && (HUB_EFFORTS as readonly unknown[]).includes(b['preferEffort']) ? (b['preferEffort'] as Effort) : undefined;
        const typed = typeof b['text'] === 'string' ? b['text'] : '';
        const bodyImages = Array.isArray(b['images']) ? (b['images'] as { id: string; mime: string; bytes: number; name?: string }[]) : [];
        // Senka waits to restart (or is leaving for it): no turn starts now, so the
        // message is kept on disk and the next start runs it once (runHeldAfterRestart).
        // Answered only once it is written: a failed write is a refusal the panel undoes.
        if (this.restartSince !== null && !this.busy.has(id) && copilotSend === undefined && (typed.trim() !== '' || bodyImages.length > 0)) {
          await this.holdForRestart({
            session: id,
            at: new Date().toISOString(),
            text: typed,
            ...(actor !== undefined ? { by: actor } : {}),
            ...(bodyImages.length > 0 ? { images: bodyImages } : {}),
            ...(typeof b['prefer'] === 'string' ? { prefer: b['prefer'] } : {}),
            ...(preferredModel !== undefined ? { preferModel: preferredModel } : {}),
            ...(preferredEffort !== undefined ? { preferEffort: preferredEffort } : {}),
          });
          this.broadcast(id, { type: 'user', text: typed, queued: true, ...(actor !== undefined ? { by: actor } : {}), ...(bodyImages.length > 0 ? { images: bodyImages } : {}) });
          return this.json(res, 200, { ok: true, held: true });
        }
        // A Copilot session's own turn from this panel carries the generator's state and references, as a Copilot panel turn does.
        const panel = copilotSend !== undefined && !joins ? await this.copilotPanelTurn(id, typed) : null;
        const sendImages = [...bodyImages, ...(panel?.images ?? [])];
        const run = this.send(
          id,
          panel?.text ?? typed,
          typeof b['prefer'] === 'string' ? b['prefer'] : undefined,
          // From the verdict, never from the body. A name the sender supplies
          // is a claim about themselves; this is what their secret matched.
          actor,
          // The ids come from the body because the client just uploaded them
          // and knows which ones it wants on THIS message. They are ids, not
          // bytes, and every one is re-checked against the session's own
          // folder before anything is read.
          sendImages.length > 0 ? sendImages : undefined,
          undefined,
          copilotSend,
          undefined,
          undefined,
          // The panel shows what the person typed; the state rides only in the brief.
          panel !== null && panel.text !== typed ? { shown: typed, ...(panel.generator !== undefined ? { generator: panel.generator } : {}) } : undefined,
          detach ? markAccepted : undefined,
          preferredModel,
          preferredEffort,
        );
        if (detach) {
          // A failure after the answer has no reply left to carry it. Before
          // the answer it rejects the race below and IS the reply.
          run.catch(async (e: unknown) => {
            const at = acceptedAt;
            if (at === null) return;
            console.error(`send: the turn of ${id} failed after it was accepted: ${String(e)}`);
            // Broke before its outcome: one is written, as the MCP route does,
            // so the panel ends the turn and a reload reads "failed" -- an
            // event alone left Stop on screen and nothing in the log. Broke
            // after it (auto-commit, auto-merge, a fix round): the turn's own
            // outcome stands and this is said as what came after it. Judged by
            // THIS turn's record (turnEnded), not the newest turn's.
            const snap = await this.store.load(id).catch(() => null);
            if (snap === null || turnEnded(snap.records, at)) {
              this.broadcast(id, { type: 'error', detail: `after the turn: ${String(e)}` });
              return;
            }
            const report = `the turn failed: ${String(e)}`;
            await this.store
              .append(id, { t: 'outcome', at: new Date().toISOString(), provider: '-', status: 'failed', report })
              .catch((w: unknown) => console.error(`send: failure of the turn in ${id} not stored -- ${String(w)}`));
            this.broadcast(id, { type: 'outcome', provider: '-', status: 'failed', report, pending: null, tokens: null });
          });
          await Promise.race([run, acceptedP]);
        } else {
          await run;
        }
        return this.json(res, 200, joins ? { ok: true, queued: true } : { ok: true });
      }

      /**
       * Rename a session.
       *
       * Thirty sessions all called "untitled" is a list nobody can use, and
       * the title was written once at creation with no way to change it.
       *
       * Appended as a record rather than edited into the first line: the log
       * is append-only and torn-line tolerant, and rewriting it in place
       * would mean reading it whole, truncating and writing back -- three
       * chances to lose a transcript in order to change a label.
       */
      if (action === 'rename' && req.method === 'POST') {
        const b = await this.body(req);
        // The same three rules the `rename_session` tool applies, from one
        // place. Two copies of a validation rule is how the two renaming
        // paths drift into accepting different names.
        const v = validateTitle(b['title']);
        if (!v.ok) return this.json(res, 400, { ok: false, error: v.error });
        const title = v.title;

        const snap = await this.store.load(id).catch(() => null);
        if (snap === null) return this.json(res, 404, { ok: false, error: 'no such session' });

        this.bumpRename(id);
        await this.store.append(id, {
          t: 'rename',
          at: new Date().toISOString(),
          title,
          ...(actor !== 'owner' ? { by: actor } : {}),
        });

        // Broadcast so a second tab on the same session renames itself rather
        // than showing the old name until someone reloads.
        this.broadcast(id, { type: 'renamed', title });
        // A Copilot session's name lives in Stvorio too: the person's rename reaches the site (a failure is said, the local name stands).
        if (actor === 'owner') this.pushCopilotRename(id, title);
        return this.json(res, 200, { ok: true, title });
      }

      /**
       * Turn plan mode on or off.
       *
       * Appended rather than held in memory, so a restart cannot quietly take
       * the guard off: a session the person left in plan mode must not come
       * back from a reboot able to write.
       */
      if (action === 'mode' && req.method === 'POST') {
        const b = await this.body(req);
        // Strict, not truthy. `planOnly: "false"` is a string and truthy, and
        // a guard that turns ON when asked to turn off is worse than one that
        // refuses: the person reads the answer as done and stops looking.
        // Each switch is optional, but a present one must be a boolean, and at
        // least one must be present.
        const hasPlan = b['planOnly'] !== undefined;
        const hasCommit = b['autoCommit'] !== undefined;
        const hasMerge = b['autoMerge'] !== undefined;
        const hasLoop = b['loop'] !== undefined;
        // The pinned worker: {provider, model?, effort?}, or null for auto.
        const rawPick = b['pick'];
        if (rawPick !== undefined) {
          const p = rawPick as { provider?: unknown; model?: unknown; effort?: unknown } | null;
          const ok =
            p === null ||
            (typeof p === 'object' &&
              typeof p.provider === 'string' &&
              VENDOR_ORDER.includes(p.provider) &&
              (p.model === undefined || (typeof p.model === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(p.model))) &&
              (p.effort === undefined || (HUB_EFFORTS as readonly unknown[]).includes(p.effort)));
          if (!ok) return this.json(res, 400, { ok: false, error: 'pick must be null or {provider, model?, effort?} with a known provider' });
          const snapPick = await this.store.load(id).catch(() => null);
          if (snapPick === null) return this.json(res, 404, { ok: false, error: 'no such session' });
          const pick = p === null ? null : { provider: p.provider as string, ...(p.model !== undefined ? { model: p.model as string } : {}), ...(p.effort !== undefined ? { effort: p.effort as string } : {}) };
          await this.setPick(id, pick, actor);
          if (!hasPlan && !hasCommit && !hasMerge && !hasLoop) return this.json(res, 200, { ok: true, pick });
        }
        if (!hasPlan && !hasCommit && !hasMerge && !hasLoop) {
          return this.json(res, 400, { ok: false, error: 'send planOnly, autoCommit, autoMerge and/or loop, as true or false' });
        }
        if (hasLoop && typeof b['loop'] !== 'boolean') {
          return this.json(res, 400, { ok: false, error: 'loop must be true or false' });
        }
        if (hasPlan && typeof b['planOnly'] !== 'boolean') {
          return this.json(res, 400, { ok: false, error: 'planOnly must be true or false' });
        }
        if (hasCommit && typeof b['autoCommit'] !== 'boolean') {
          return this.json(res, 400, { ok: false, error: 'autoCommit must be true or false' });
        }
        if (hasMerge && typeof b['autoMerge'] !== 'boolean') {
          return this.json(res, 400, { ok: false, error: 'autoMerge must be true or false' });
        }

        const snap = await this.store.load(id).catch(() => null);
        if (snap === null) return this.json(res, 404, { ok: false, error: 'no such session' });

        await this.store.append(id, {
          t: 'mode',
          at: new Date().toISOString(),
          ...(hasPlan ? { planOnly: b['planOnly'] as boolean } : {}),
          ...(hasCommit ? { autoCommit: b['autoCommit'] as boolean } : {}),
          ...(hasMerge ? { autoMerge: b['autoMerge'] as boolean } : {}),
          ...(hasLoop ? { loop: b['loop'] as boolean } : {}),
          ...(actor !== 'owner' ? { by: actor } : {}),
        });

        // Every switch, always: a client that reads `planOnly` off every
        // `mode` message must not see it turn off because only the commit
        // switch moved.
        const planOnly = hasPlan ? (b['planOnly'] as boolean) : snap.planOnly;
        const autoCommit = hasCommit ? (b['autoCommit'] as boolean) : snap.autoCommit;
        const autoMerge = hasMerge ? (b['autoMerge'] as boolean) : snap.autoMerge;
        const loop = hasLoop ? (b['loop'] as boolean) : snap.loop;
        this.broadcast(id, { type: 'mode', planOnly, autoCommit, autoMerge, loop });
        // Turned on with work already committed and waiting: queue it now,
        // rather than only after the next turn.
        if (hasMerge && autoMerge) void this.autoMergeIfDue(id);
        return this.json(res, 200, { ok: true, planOnly, autoCommit, autoMerge, loop });
      }

      /**
       * The done flag: tuck a finished session out of the active list.
       *
       * Server-side for the reason `mode` is: it is a fact about the session,
       * not one browser. Stored in the log so a restart cannot change it,
       * broadcast so every tab and every device shows the same rail. Strict
       * boolean, same shape as `mode`.
       */
      if (action === 'done' && req.method === 'POST') {
        const b = await this.body(req);
        if (typeof b['done'] !== 'boolean') {
          return this.json(res, 400, { ok: false, error: 'done must be true or false' });
        }
        const snap = await this.store.load(id).catch(() => null);
        if (snap === null) return this.json(res, 404, { ok: false, error: 'no such session' });
        // Done takes the whole tree with it (owner, 2026-11-29): no sub-session
        // stays listed under a finished task. To-do brings back only this one.
        // The task is written last: a failed write leaves it open, to be clicked again.
        const also: string[] = [];
        for (const sid of [...(b['done'] ? descendants(this.parentOf, id) : []), id]) {
          if (sid !== id) {
            const kid = await this.store.load(sid);
            // Gone (an append would make a ghost file), or done already.
            if (kid === null || kid.done === true) continue;
            also.push(sid);
          }
          await this.store.append(sid, {
            t: 'done',
            at: new Date().toISOString(),
            done: b['done'],
            ...(actor !== 'owner' ? { by: actor } : {}),
          });
          this.broadcast(sid, { type: 'done', done: b['done'] });
        }
        return this.json(res, 200, { ok: true, done: b['done'], also });
      }

      /** The rail colour label: one of the palette names, or '' to clear it. Stored in the log like `done`. */
      if (action === 'color' && req.method === 'POST') {
        const b = await this.body(req);
        const color = b['color'];
        if (typeof color !== 'string' || !['', 'red', 'orange', 'yellow', 'green', 'teal', 'blue', 'purple', 'pink'].includes(color)) {
          return this.json(res, 400, { ok: false, error: 'color must be a palette name or an empty string' });
        }
        const snap = await this.store.load(id).catch(() => null);
        if (snap === null) return this.json(res, 404, { ok: false, error: 'no such session' });
        await this.store.append(id, {
          t: 'color',
          at: new Date().toISOString(),
          color,
          ...(actor !== 'owner' ? { by: actor } : {}),
        });
        return this.json(res, 200, { ok: true, color });
      }

      /**
       * The desktop switch: auto-approve the desktop hands for this session.
       *
       * Same shape as `mode`: strict boolean, appended to the log so a restart
       * cannot change it, broadcast so every tab shows it. ON by default and
       * with no end since 2026-10-11 -- the owner wants the worker free on
       * the desktop until they say otherwise, so the old 30-minute timer and
       * its `minutes` field are gone (a request still sending `minutes` is
       * refused rather than silently given a switch with no end). Only the
       * OWNER may press it: the screen is the owner's physical machine, and a
       * colleague on a shared daemon turning on unattended clicks there is
       * not theirs to decide.
       */
      if (action === 'desktop' && req.method === 'POST') {
        if (!isOwner(actor, this.people)) {
          return this.json(res, 403, { ok: false, error: 'only the owner of this machine can hand it the desktop' });
        }
        const b = await this.body(req);
        if (typeof b['on'] !== 'boolean') {
          return this.json(res, 400, { ok: false, error: 'on must be true or false' });
        }
        if (b['minutes'] !== undefined) {
          return this.json(res, 400, { ok: false, error: 'the desktop switch has no timer: it stays on until it is turned off' });
        }
        const on = b['on'];

        const snap = await this.store.load(id).catch(() => null);
        if (snap === null) return this.json(res, 404, { ok: false, error: 'no such session' });

        if (!on) {
          const r = await this.desktopOff(id, 'manual');
          // Off either way -- but an off that was not saved does not survive a
          // restart, and the person who pressed it must hear that.
          return this.json(res, r.persisted ? 200 : 500, {
            ok: r.persisted,
            on: false,
            until: null,
            ...(r.persisted ? {} : { persisted: false, error: r.error }),
          });
        }

        // Machine-wide, for the same reason as approvals: a worker clicking in
        // one session must not be able to switch on another, or this one
        // again after the owner turned it off.
        if (this.anyHandsLive()) {
          return this.json(res, 409, {
            ok: false,
            error: 'a worker is clicking on this computer right now; turn desktop control back on after its turn ends',
          });
        }

        await this.store.append(id, { t: 'desktop', at: new Date().toISOString(), on: true });
        this.desktopKnown.add(id);
        this.armDesktop(id, true);

        this.broadcast(id, { type: 'desktop', on: true, until: null });
        return this.json(res, 200, { ok: true, on: true, until: null });
      }

      if (action === 'fanout' && req.method === 'POST') {
        const b = await this.body(req);
        const mode = b['mode'] === 'subtasks' ? 'subtasks' : b['mode'] === 'scatter' ? 'scatter' : b['mode'] === 'fanout' ? 'fanout' : 'consensus';
        const providers = Array.isArray(b['providers']) ? (b['providers'] as string[]) : undefined;
        const tasks = Array.isArray(b['tasks']) ? (b['tasks'] as string[]) : undefined;
        const text = typeof b['text'] === 'string' ? b['text'] : '';

        // Accepted, then answered over the event stream. Five workers take
        // minutes; holding the HTTP response open that long turns any proxy
        // timeout into a lost result that still ran and still cost money.
        try {
          const snap = await this.store.load(id);
          if (snap === null) return this.json(res, 404, { error: 'no such session' });
          if (this.busy.has(id)) return this.json(res, 409, { error: 'this session is already running a turn' });
        } catch (e) {
          return this.json(res, 500, { error: (e as Error).message });
        }

        // A sub-session's fan-out takes one of its main task's 8 slots, like a turn (subsessions.ts).
        const parent = this.parentOf.get(id);
        const run = () =>
          void (mode === 'subtasks' ? this.subtasks(id, text, actor) : this.fanout(id, text, mode, providers, tasks, actor))
            .catch((e: unknown) => {
              // Reported on the stream rather than swallowed: a run that died
              // leaves the client waiting forever otherwise.
              this.broadcast(id, { type: 'error', detail: `${mode === 'subtasks' ? 'subtasks' : 'fanout'} failed: ${String(e)}` });
            })
            .finally(() => this.childQueue.drainAll());
        if (parent === undefined) {
          run();
          return this.json(res, 202, { ok: true, mode });
        }
        if (this.childQueue.isQueued(id)) return this.json(res, 409, { error: 'this session is already running a turn' });
        if (this.cancelled.has(parent)) return this.json(res, 409, { error: 'its main task is being stopped' });
        const how = this.childQueue.offer(parent, id, run);
        return this.json(res, 202, { ok: true, mode, ...(how === 'queued' ? { queued: true } : {}) });
      }

      if (action === 'stop' && req.method === 'POST') {
        return this.json(res, 200, this.stop(id));
      }

      // senka_subtasks: a subtask splits its own work further (same limits as the menu's Subtasks).
      if (action === 'split' && req.method === 'POST') {
        const b = await this.body(req);
        const tasks = Array.isArray(b['tasks']) ? (b['tasks'] as unknown[]).filter((t): t is string => typeof t === 'string' && t.trim() !== '') : [];
        if (!(await this.splitChild(id, (await this.store.load(id).catch(() => null))?.parent))) return this.json(res, 409, { ok: false, error: 'only a subtask splits by itself; a main task splits through the Subtasks button' });
        const r = await this.splitInto(id, tasks, actor);
        return this.json(res, r.ok ? 200 : 409, r.ok ? { ok: true, children: r.children, report: r.report } : { ok: false, error: r.why });
      }

      if (action === undefined && req.method === 'DELETE') {
        /**
         * `?ifIdle` -- refuse rather than stop a turn.
         *
         * The rail's batch delete promises not to touch a session mid-turn,
         * and it decides that from a status poll up to fifteen seconds old.
         * A session that STARTS a turn between the person arming the button
         * and confirming it would be deleted anyway: turn killed, log gone,
         * and the bar had just said it would be kept.
         *
         * Enforced HERE because `this.busy` is the only authority on what is
         * running -- a client cannot hold a fresh answer, it can only hold an
         * older one. 409 matches the send route's answer for the same state.
         *
         * Single-row delete does not pass it and keeps stopping the turn: the
         * person is looking straight at that row and aimed at it. A sweep is
         * not aimed the same way.
         */
        // Its sub-sessions go with it (owner, 2026-11-18), counted from the
        // logs NOW: the caller must name that same number (?children=N), so
        // the confirmation the person read is the number that is deleted.
        const rows = (await this.store.list()).filter((r) => !this.removedSessions.has(r.id));
        const { below, copies } = deleteSet(rows, id);
        if (below.length > 0 && url.searchParams.get('children') !== String(below.length)) {
          return this.json(res, 409, { ok: false, error: copies > 0 ? `deleting this task also deletes ${below.length} conversations, including ${copies} copies` : `this task has ${below.length} sub-session${below.length === 1 ? '' : 's'}; deleting it deletes them too`, children: below.length, copies });
        }
        if (url.searchParams.has('ifIdle') && [id, ...below].some((x) => this.busy.has(x))) {
          return this.json(res, 409, { ok: false, error: 'this session is running a turn' });
        }

        // Nothing waiting under it may start while it goes, and none of it is
        // marked "stopped" in a log that is about to be deleted.
        for (const x of [id, ...below]) {
          this.childQueue.drop(x);
          this.childQueue.clear(x);
        }
        // A session mid-turn is stopped first: deleting the log out from under a
        // running turn leaves the worker writing to a file nobody reads.
        this.stop(id);
        for (const x of below) this.stopOne(x);
        // Deepest first, so a failure part-way leaves a smaller tree, never a child without its parent.
        for (const x of [...below].reverse()) await this.removeOne(x);
        const removed = await this.removeOne(id);
        return this.json(res, removed ? 200 : 404, { ok: removed, ...(below.length > 0 ? { children: below.length } : {}) });
      }

      if (action === 'approve' && req.method === 'POST') {
        // While a worker is clicking unattended, it has hands on this very
        // screen -- including on this page's Allow button. An approval that
        // arrives then cannot be told from the worker approving itself, so it
        // is refused until that turn ends or the switch is off.
        if (this.anyHandsLive()) {
          return this.json(res, 409, {
            ok: false,
            error: 'a worker is clicking on this computer right now; approve after its turn ends, or turn desktop control off (Ctrl+Shift+X), then approve',
          });
        }
        const b = await this.body(req);
        await this.approve(id, String(b['fingerprint'] ?? ''), String(b['reason'] ?? ''));
        return this.json(res, 200, { ok: true });
      }

      /**
       * The owner accepts work the supervisor would not: the "Accept as it is"
       * button under a rejected turn. Recorded as an outcome of its own, so the
       * session stops asking for attention and a reload shows who decided.
       * Refused while a worker is clicking, like approve: a worker with hands
       * on this screen must not be able to overrule its own reviewer.
       */
      if (action === 'accept-review' && req.method === 'POST') {
        if (this.anyHandsLive()) {
          return this.json(res, 409, {
            ok: false,
            error: 'a worker is clicking on this computer right now; accept after its turn ends, or turn desktop control off (Ctrl+Shift+X), then accept',
          });
        }
        if (this.busy.has(id)) return this.json(res, 409, { ok: false, error: 'this session is running a turn' });
        const snap = await this.store.load(id);
        if (snap === null) return this.json(res, 404, { ok: false, error: 'no such session' });
        // A note that auto-commit or auto-merge did not run is not a turn: it
        // must not hide the rejected turn before it from this button.
        const last = [...snap.records]
          .reverse()
          .find((r) => r.t === 'outcome' && r.status !== 'auto-commit-skipped' && r.status !== 'auto-merge-skipped');
        // Or work auto-merge is holding for the supervisor's earlier "no"
        // (review-gate.ts): a turn after the rejection that changed nothing
        // is the last outcome then, and accepting must still be possible.
        const lastRejected = last !== undefined && last.t === 'outcome' && last.status === 'rejected';
        if (!lastRejected && heldByReview(snap.records) === null) {
          return this.json(res, 409, { ok: false, error: 'the last turn was not rejected by the supervisor; nothing to accept' });
        }
        const report = "Accepted by you as it is, over the supervisor's last objection.";
        await this.store.append(id, { t: 'outcome', at: new Date().toISOString(), provider: 'owner', status: 'accepted', report });
        this.broadcast(id, { type: 'outcome', provider: 'owner', status: 'accepted', report, pending: null });
        return this.json(res, 200, { ok: true });
      }

      if (action === 'events') {
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
          // No `connection` header: HTTP/1.1 keeps the connection by default,
          // and HTTP/2 forbids the header (http2-compat.ts).
        });
        res.write(': connected\n\n');
        const listener: Listener = { sessionId: id, res };
        this.listeners.add(listener);
        req.on('close', () => this.listeners.delete(listener));
        return;
      }
    }

    // Static files, by an explicit allow-list. A general static handler over a
    // directory is how a path-traversal bug gets into a server that runs shell
    // commands; named files cannot traverse anywhere.
    const STATIC: Record<string, { file: string; type: string }> = {
      '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
      '/index.html': { file: 'index.html', type: 'text/html; charset=utf-8' },
      '/app.js': { file: 'app.js', type: 'text/javascript; charset=utf-8' },
      '/app.css': { file: 'app.css', type: 'text/css; charset=utf-8' },
      '/settings.js': { file: 'settings.js', type: 'text/javascript; charset=utf-8' },
      '/settings-ui.js': { file: 'settings-ui.js', type: 'text/javascript; charset=utf-8' },
      // The mark, as one file for every size. Served rather than inlined as a
      // data: URI so the extension, the app window and the page all reference
      // the same drawing -- three copies of a logo drift, and the one nobody
      // looks at is the one that stays wrong.
      // The supplied artwork, converted to a transparent PNG rather than
      // redrawn. Three attempts at tracing it by hand were each wrong in a
      // different way; the file the human gave is the only source that cannot
      // drift from what they meant.
      '/senka.png': { file: 'senka.png', type: 'image/png' },
      // A separate drawing for the tab: fetched by the browser chrome, so it
      // inherits no colour and renders at 16px. See favicon.svg.
      // A 64px copy for the tab, where the browser would otherwise resample a
      // 512px image down to 16 and turn it to mud.
      '/senka-64.png': { file: 'senka-64.png', type: 'image/png' },
      // The dictation icon, drawn rather than typed: the emoji it replaces
      // arrived in whatever style the viewer's font vendor chose, in full
      // colour, several times the weight of the controls beside it.
      '/mic.svg': { file: 'mic.svg', type: 'image/svg+xml; charset=utf-8' },
      // Web Push: the worker must be served from the root to control the
      // whole page, and the manifest makes the home-screen icon an app on
      // every iOS setting, not only when "Open as Web App" is on.
      '/push.js': { file: 'push.js', type: 'text/javascript; charset=utf-8' },
      '/pages-ui.js': { file: 'pages-ui.js', type: 'text/javascript; charset=utf-8' },
      '/procs.js': { file: 'procs.js', type: 'text/javascript; charset=utf-8' },
      '/onboarding.js': { file: 'onboarding.js', type: 'text/javascript; charset=utf-8' },
      // Voice out + voice mode (voice.js imports vad.js and voice-flow.js), and
      // the schedules list settings-ui.js imports statically -- a missing entry
      // here 404s the import and takes the WHOLE settings panel down with it.
      '/voice.js': { file: 'voice.js', type: 'text/javascript; charset=utf-8' },
      '/vad.js': { file: 'vad.js', type: 'text/javascript; charset=utf-8' },
      '/voice-flow.js': { file: 'voice-flow.js', type: 'text/javascript; charset=utf-8' },
      // Live voice (voice.js imports voice-live.js; voice-live.js loads the
      // worklet by URL through audioWorklet.addModule).
      '/voice-live.js': { file: 'voice-live.js', type: 'text/javascript; charset=utf-8' },
      '/live-mic-worklet.js': { file: 'live-mic-worklet.js', type: 'text/javascript; charset=utf-8' },
      // Wake word (voice.js imports wake.js; wake.js starts wake-worker.js as a module worker).
      '/wake.js': { file: 'wake.js', type: 'text/javascript; charset=utf-8' },
      '/wake-worker.js': { file: 'wake-worker.js', type: 'text/javascript; charset=utf-8' },
      '/schedule-ui.js': { file: 'schedule-ui.js', type: 'text/javascript; charset=utf-8' },
      '/sw.js': { file: 'sw.js', type: 'text/javascript; charset=utf-8' },
      '/manifest.webmanifest': { file: 'manifest.webmanifest', type: 'application/manifest+json; charset=utf-8' },
    };
    const asset = STATIC[path];
    if (asset !== undefined) {
      /**
       * Read as BYTES, never as text.
       *
       * `readFile(..., 'utf8')` decodes whatever it is given, so a PNG comes
       * back as a string in which every byte outside ASCII has become U+FFFD.
       * The file is then served with a 200 and a correct content type, and the
       * browser reports the image as broken with nothing else said anywhere.
       * Measured 2026-09-20, after the mark rendered as an empty box.
       *
       * A Buffer is correct for both: `res.end` writes it unchanged, and the
       * charset in the content type already tells a client how to read the
       * text files.
       */
      const body = await readFile(join(HERE, '..', 'web', asset.file)).catch(() => null);
      if (body === null) return this.json(res, 404, { error: `web/${asset.file} not found` });
      res.writeHead(200, {
        'content-type': asset.type,
        'content-length': String(body.length),
        'cache-control': 'no-cache',
      });
      res.end(body);
      return;
    }

    return this.json(res, 404, { error: 'not found' });
  }
}

// Started directly (node src/daemon.ts) rather than imported by a test.
//
// pathToFileURL, never a hand-built `file://${path}`. On Windows the real value
// is `file:///C:/...` with THREE slashes, and the hand-built one produces two --
// so the comparison silently failed and the daemon never started, while every
// test stayed green because tests import the class instead of running the file.
// Measured 2026-09-17: `node src/daemon.ts` printed nothing and served nothing.
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // First, before anything else runs: the scheduled task starts this process
  // below normal, and under load that alone stalled the daemon for seconds.
  console.log(raiseToNormal());

  // A stray rejection restarts the daemon (exit 75) instead of leaving it
  // down; see unhandled.ts for why, and why not within the first minute. The
  // record lands where start() of the NEXT process reads it.
  process.on(
    'unhandledRejection',
    unhandledRejectionHandler({
      bootedAt: Date.now(),
      now: Date.now,
      log: (l) => console.error(l),
      exit: (c) => process.exit(c),
      record: appendUnhandled(join(HERE, '..', 'state', UNHANDLED_FILE)),
    }),
  );

  const home = process.env['USERPROFILE'] ?? process.env['HOME'] ?? '';
  const claudeDir = join(home, '.claude');

  /**
   * Configuration, under the new name or the old one.
   *
   * The system is called Senka; the environment variables were named while it
   * was called Fable, and they live in an OS vault and a scheduled task
   * OUTSIDE this repository. Renaming only the code would leave the daemon
   * unable to find its token -- and since it refuses to bind wide without
   * one, the symptom is a daemon that will not start, reported as a bind
   * error rather than as a rename.
   *
   * So both are read, SENKA_ first. The old names keep an existing install
   * working; the new ones are what a fresh one is told to set. When nothing
   * on this machine sets FABLE_ any more, the fallback can go.
   */
  const env = (name: string): string | undefined =>
    process.env[`SENKA_${name}`] ?? process.env[`FABLE_${name}`];

  const bind = env('BIND') ?? '127.0.0.1';
  const stateRoot = join(HERE, '..', 'state');

  /**
   * Managing who may use this daemon, from the terminal.
   *
   * A command rather than a page. The one moment a raw token exists is when it
   * is handed over, and a web form to create one would put it through the page,
   * the DOM, the response and any screenshot of that screen -- the same reason
   * the settings panel offers no field for an API key.
   */
  const [cmd, who] = [process.argv[2], process.argv[3]];

  if (cmd === 'invite') {
    if (who === undefined) {
      console.error('usage: node src/daemon.ts invite <name>');
      process.exit(2);
    }
    const { invite } = await import('./people.ts');
    const fresh = await invite(stateRoot, who);
    // Printed ONCE, and stored nowhere. Not logged, because this daemon's own
    // logs are the thing most likely to be shared or synced.
    console.log(`\nAdded ${who}. Their token, shown once:\n\n  ${fresh}\n`);
    console.log('Hand it over out of band. The daemon keeps only a hash and');
    console.log('will use it from the next restart.\n');
    process.exit(0);
  }

  if (cmd === 'owner') {
    // Mark an existing person as the owner, so their personal token passes the
    // owner-only checks (notifications, the desktop switch). No token is shown
    // or changed.
    if (who === undefined) {
      console.error('usage: node src/daemon.ts owner <name>');
      process.exit(2);
    }
    const { markOwner } = await import('./people.ts');
    const found = await markOwner(stateRoot, who);
    console.log(found ? `${who} is now the owner. Takes effect from the next restart.` : `${who} is not on the list.`);
    process.exit(found ? 0 : 1);
  }

  if (cmd === 'revoke') {
    if (who === undefined) {
      console.error('usage: node src/daemon.ts revoke <name>');
      process.exit(2);
    }
    const { revoke } = await import('./people.ts');
    const gone = await revoke(stateRoot, who);
    console.log(gone ? `Removed ${who}; effective from the next restart.` : `${who} was not on the list.`);
    process.exit(gone ? 0 : 1);
  }

  if (cmd === 'people') {
    const { loadPeople: list } = await import('./people.ts');
    const all = await list(stateRoot);
    // Names only. There is nothing else here a human can act on, and the hash
    // is not useful to read.
    console.log(all.length === 0 ? 'Nobody is on the list; the shared token is the only way in.' : all.map((p) => `  ${p.name}`).join('\n'));
    process.exit(0);
  }

  // Passed by reference through the environment, like every other secret here:
  // the launcher hands it over, nothing in this repo stores or prints it.
  const token = env('TOKEN') ?? '';

  /**
   * The name a certificate would be under.
   *
   * Set by the launcher, which is the thing that already knows how to ask
   * Tailscale. The daemon does not shell out to find it: running a command at
   * startup to discover a name would make a missing Tailscale a startup
   * delay, and the answer changes about never.
   */
  const tlsDomain = env('TLS_DOMAIN') ?? '';

  // Said at startup, loudly: which way Claude and GPT will be reached. A
  // stand-in CLI left set in a real daemon would answer as "Claude" with
  // canned output; a daemon without SENKA_REAL_CLI offers neither.
  // Sealed before ANY child process exists (see sealRealCli): from here on the
  // switch lives in cli-command.ts, and nothing this daemon starts inherits it.
  const realCli = sealRealCli();
  if (process.env['SENKA_FAKE_CLI_JS']) {
    console.error(`WARNING: SENKA_FAKE_CLI_JS is set -- Claude, GPT and Gemini are answered by ${process.env['SENKA_FAKE_CLI_JS']}, NOT by the real CLIs`);
  } else if (!realCli) {
    console.error('NOTE: SENKA_REAL_CLI is not 1 -- Claude, GPT and Gemini (subscription CLIs) are not offered by this daemon. Start it with scripts/run-daemon.ps1.');
  } else {
    // stdout: information, not a problem (see run-daemon.ps1 on stderr).
    console.log('Claude, GPT and Gemini run on the subscription CLIs (SENKA_REAL_CLI=1); API keys are used only for DeepSeek and Kimi.');
  }

  // Before ANY child process exists: the keys Senka's own MCP config names
  // leave process.env here, so the bash tool, hooks and CLI workers never
  // inherit them. Only the daemon's config expansion holds them.
  const mcpOwnConfigPath = join(HERE, '..', 'config', 'mcp.json');
  const mcpEnv = await sealReferencedVars(mcpOwnConfigPath);
  // PERPLEXITY_API_KEY is sealed above (Senka's Perplexity server names it);
  // research reads it from here, and the redactor knows every sealed value.
  useSealedKeys(mcpEnv);
  useKnownSecrets(Object.values(mcpEnv));
  // Same for the Stvorio Copilot bridge's key.
  const bridgeConfigPath = join(HERE, '..', 'config', 'copilot-bridge.json');
  const bridgeEnv = await sealReferencedVars(bridgeConfigPath);
  const bridge = await readBridgeConfig(bridgeConfigPath, { ...process.env, ...mcpEnv, ...bridgeEnv });
  // Which repository has which preview, and how each is started.
  const previews = await loadPreviewSpecs(join(HERE, '..', 'config', 'previews.json'), home);
  // "Sign in with <app>" buttons on the Team tab. A broken file is said, not guessed around.
  const signIn = loadSignInApps(join(HERE, '..', 'config', 'sign-in.json'));
  if (signIn.problem !== null) console.error(`sign-in apps: ${signIn.problem} -- only email sign-in is offered`);
  // The chat column of the Senka window. A broken file is said; the window then has no chat button.
  const chat = loadChatConfig(join(HERE, '..', 'config', 'chat.json'));
  if (chat.problem !== null) console.error(`chat: ${chat.problem} -- the window shows no chat`);

  const daemon = new Daemon({
    port: Number(env('PORT') ?? 7777),
    bind,
    // Version line and the hourly "is GitHub newer?" check (self-update.ts).
    // Under a launcher only: a bare `node daemon.ts` has nothing to restart it
    // onto the new code. Tests never reach this function, so they never fetch.
    updates: process.env['SENKA_SUPERVISED'] === 'runner' ? {} : false,
    // Permanent fixes work in Senka's own repository; tests never reach main().
    permanentFixes: true,
    ...(token !== '' ? { token } : {}),
    ...(tlsDomain !== '' ? { tlsDomain } : {}),
    stateRoot,
    // Read-only. The rules, memories and skills stay where they are and keep
    // working for their original tool; this borrows them. Memories are per
    // REPOSITORY -- each session reads the folder Claude Code keeps for the
    // repository it works in (`claudeProjectsDir`), never one fixed project.
    knowledge: {
      rulesFile: join(claudeDir, 'CLAUDE.md'),
      skillsDir: join(claudeDir, 'skills'),
    },
    // The `skill`/`create_skill` index. Same user skills folder as `knowledge`
    // above (this borrows it, same as knowledge.ts docstring says); the two
    // extra files are what tells the difference between an enabled plugin and
    // one merely cached on disk (see skills.ts `enabledPluginPaths`).
    skills: {
      userSkillsDir: join(claudeDir, 'skills'),
      claudeSettingsPath: join(claudeDir, 'settings.json'),
      installedPluginsPath: join(claudeDir, 'plugins', 'installed_plugins.json'),
      // Synced from Senka Cloud by team-skills.ts; lowest precedence.
      teamSkillsDir: join(stateRoot, 'team-skills'),
    },
    claudeProjectsDir: join(claudeDir, 'projects'),
    mcpConfigPath: join(home, '.claude.json'),
    // Senka's own servers, first and winning on a shared name. Keys appear
    // there only as ${VAR}; run-daemon.ps1 puts the values in by reference.
    mcpOwnConfigPath,
    mcpEnv,
    // Every server Claude Code knows (src/mcp-roster.ts); SENKA_MCP_ROSTER=0 goes back to the two files above.
    ...(env('MCP_ROSTER') !== '0' ? { mcpRoster: startRoster(home, mcpOwnConfigPath, mcpEnv, join(stateRoot, 'mcp-stopped.json')) } : {}),
    ...('config' in bridge ? { copilotBridge: bridge.config } : {}),
    ...('problem' in bridge ? { copilotBridgeProblem: bridge.problem } : {}),
    signInApps: signIn.apps,
    ...(chat.chat !== null ? { chat: chat.chat } : {}),
    // Laya shadow log -- measures, never routes. Off with SENKA_LAYA_SHADOW=0.
    // A Laya server that is not running shows up in the log as "unavailable"
    // records, which src/laya-report.ts counts; see docs/laya.md.
    ...(env('LAYA_SHADOW') === '0'
      ? {}
      : { layaShadow: new LayaShadow({ file: join(stateRoot, 'laya-shadow.jsonl') }) }),
    // The judges (judges.ts): Kimi and DeepSeek asked the class of every auto
    // turn. Off with SENKA_JUDGES=0; the wait with SENKA_JUDGE_WAIT_MS.
    judgeWaitMs: env('JUDGES') === '0' ? 0 : judgeWaitFrom(env('JUDGE_WAIT_MS')),
    // How long a restart may wait before the owner is told who holds it: SENKA_RESTART_NOTICE_MIN, minutes (default 5).
    restartNoticeMs: restartNoticeFrom(env('RESTART_NOTICE_MIN')),
    // The owner's own checks, beside the built-in gate. Absent on most
    // machines, and that is not an error -- see hooks.ts.
    hooksConfigPath: join(stateRoot, 'hooks.json'),
    // Named agents, read from the same place the owner already keeps them.
    agentsDir: join(claudeDir, 'agents'),
    // No repository is named here. The folder a session was opened on IS its
    // repository: merge goes to that repository's own queue
    // (`scripts/jobq.ps1`) when it keeps one, otherwise through mq.ps1, which
    // works in every repository; ship it needs the repository's own queue.
    mqScriptPath: join(claudeDir, 'bin', 'mq.ps1'),
    /**
     * The preview server: every active branch merged together, on one address.
     *
     * Measured 2026-09-23 -- it answers on 8080, and the merge queue moves it
     * onto the new commit after a green development merge
     * (`merge-queue.ps1:1702`), so it is current without anyone refreshing it.
     * All that was missing was a way to reach it without remembering the port.
     *
     * Named here rather than in the panel: a port typed into a client is a port
     * that goes stale silently, and the daemon is where the rest of this
     * machine's addresses already live.
     */
    previewUrl: 'https://localhost:8080/',
    // The preview belongs to whichever repository keeps a worktree named
    // `preview`; sessions in any other repository are told they have none.
    previewWorktree: 'preview',
    // Per repository, with how to START it (config/previews.json): a press on
    // a preview that is down starts it rather than saying so.
    previews: previews.specs,
    ...(previews.problem !== null ? { previewsProblem: previews.problem } : {}),
    system: [
      'You are a worker inside Senka. The system, not you, holds authority.',
      'You request tools; the daemon decides whether to run them and reports the result.',
      'A refusal is a rule, not an obstacle to route around: never look for another way to do something the daemon refused.',
      "Your work is in this session's folder (after you make a git worktree, in that worktree): look there first and work there by default. Other folders and repositories on this machine are open too when the task needs them; only secret stores are never read, deleted or overwritten.",
      'You may READ files anywhere on this machine. When the person points you to a place, go and read it. When you think what you need is elsewhere, say where you want to look and why, then look -- except for secrets, which are refused everywhere. A session that works with an app Copilot looks only in its own session (history), its folder\'s Copilot session (copilot_log), the canvas and the work folder, and anywhere else only where the owner names the place.',
      'For work of three or more steps, call plan first and update it as you go. The person watching reads that list to know where you are; a turn that finishes with a step still pending must show it pending rather than quietly dropping it.',
      'Never claim work is done without evidence. Run the proof and read its exit code.',
      'A foreground shell command has a ten-minute limit. When the owner requests work that needs longer, start it with bg_start and track its output and exit until it finishes.',
      // Measured 2026-10-23: 1.18 tool calls per step over 27,649 calls, and the
      // model was only ~26 % of a turn's time -- most of the rest was waiting.
      'Do several things in ONE step: calls that do not depend on each other go out together (read_many for several files, several greps, several read-only delegates for research that needs many reads). One call per step only when the next call needs this one\'s answer.',
      'The done gate proves your work for you, with the tests your change can reach; the merge queue runs the whole suite. Do not run the whole test suite yourself first -- run the tests you touched. When you must commit before done, prove with SENKA_PROOF_SCOPE=affected in front of the proof command.',
      'When the task is complete, call done: its report is the answer in five points, and how it was proven goes in its evidence.',
    ].join('\n'),
  });

  const { port, tls } = await daemon.start();
  // The subscription CLIs' sign-in checks, asked now and in the background:
  // the first turn then finds the answer ready instead of waiting on it.
  cliAvailability.start();
  daemon.watchLogins();
  const s = daemon.providerStatus();
  // The scheme is READ from what actually started, not assumed. A line that
  // says http while the socket speaks TLS sends the reader to an address that
  // refuses the connection, and they debug the address rather than the line.
  const scheme = tls.startsWith('https') ? 'https' : 'http';
  console.log(`Senka on ${scheme}://${bind === '0.0.0.0' ? '<this machine>' : bind}:${port}`);
  if (bind !== '127.0.0.1') {
    console.log('  BOUND BEYOND LOOPBACK -- this daemon runs shell commands.');
    console.log('  Expose it only over Tailscale or an authenticating tunnel.');
  }
  // Whether a token is set, never the token. A value printed here ends up in
  // the scheduled task's log, the terminal scrollback and any screenshot of it.
  console.log(`auth: ${token !== '' ? 'token required from other machines' : 'loopback only, no token set'}`);
  console.log(`providers: ${s.available.length > 0 ? s.available.join(', ') : 'NONE -- no provider key is set in this process'}`);
  // Said at startup as well as on /api/status, for the same reason as voice
  // (research.ts): a capability that silently is not offered is one the owner
  // discovers only when a session tries and fails to explain why.
  {
    const why = webResearchUnavailableWhy();
    console.log(why === null ? `web_search: offered (${webResearchBackends().join(' first, then ')})` : `web_search: ${why}`);
  }
  // Said at startup as well as on /api/status: a microphone that silently
  // does nothing on a phone is the kind of thing someone spends an evening
  // on, and the reason belongs where they will see it first.
  console.log(`tls: ${tls}`);
  // Read from the running process, so the log proves what the pool IS -- the
  // launcher sets it only when the scheduled task itself starts (run-daemon.ps1).
  console.log(`file-work threads: ${process.env['UV_THREADPOOL_SIZE'] ?? '4 (UV_THREADPOOL_SIZE not set)'}`);
  // Said at startup, and by name. A guard layer that is silent about being
  // empty is one the person assumes is running; a guard layer silent about
  // what it loaded is one they cannot check.
  const hooks = daemon.hookNames();
  console.log(hooks.length === 0 ? 'hooks: none configured' : `hooks: ${hooks.join(', ')}`);

  // Agents, and the ones that did not load -- by name and reason. An agent
  // that silently does not exist is one the person keeps asking for, and the
  // model answers that there is no such agent, which reads as the model being
  // wrong rather than as a file with no description in it.
  const ag = daemon.agentStatus();
  console.log(ag.names.length === 0 ? 'agents: none' : `agents: ${ag.names.join(', ')}`);
  for (const s of ag.skipped) console.log(`  SKIPPED ${s.path}: ${s.why}`);

  // Report what the knowledge layer actually found at boot. Counting it here,
  // rather than on the first turn, means a misconfigured path is visible before
  // any work depends on it.
  const k = await daemon.knowledgeStatus();
  console.log(
    k === null
      ? 'knowledge: not configured'
      : `knowledge: ${k.rulesBytes} bytes of rules, ` +
        (k.memoriesCounting ? 'memory files still being counted'
          : k.memoryRepos === undefined ? `${k.memories} memories`
          : `${k.memories} memory files in ${k.memoryRepos} repositories (each turn loads its own)`) +
        `, ${k.skills} skills` +
        (k.problems.length > 0 ? `\n  PROBLEMS: ${k.problems.join('; ')}` : ''),
  );

  const browserSt = daemon.browserStatus();
  console.log(
    browserSt.available ? `browser: ${browserSt.exe} (headless, started per session on first use)` : `browser: NOT OFFERED -- ${browserSt.why}`,
  );

  const m = await daemon.mcpStatus();
  console.log(
    m === null
      ? 'mcp: not configured'
      : `mcp: ${m.tools} tools from ${m.connected.length} server(s): ${m.connected.join(', ')}` +
        (m.failed.length > 0 ? `\n  DID NOT START: ${m.failed.map((f) => `${f.name} (${f.why})`).join('; ')}` : ''),
  );
}
