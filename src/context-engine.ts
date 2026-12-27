/**
 * The old turn context path, with its caches owned by the context worker.
 * Prompt construction stays here in its original order: moving the work must
 * not change what the model hears. This class is also callable by fixture tests.
 */
import { stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { load as loadKnowledge, isContentSkip, knowledgeSignature, loadProjectRules, loadVaultProject, buildContext, loadSkills, readKnowledgeFiles, type Doc, type VaultNotes, type KnowledgeSet, type ContextPack, type PlaybookPins, DEFAULT_CONTEXT_BUDGET } from './knowledge.ts';
import { ROOM_KIT_DIR, isRoomSkillName, roomModelCards, roomOf, roomRules, roomSkillsFor } from './copilot-room.ts';
import { cachedSkillIndex, type SkillIndex } from './skills.ts';
import { repoRoot, checkoutTop } from './worktree.ts';
import { measureScope, scopeNotice } from './scope-guard.ts';
import { withDeadline, withDeadlineAbort, PREP_DEADLINE_MS } from './deadline.ts';
import { withChildSignal } from './child-scope.ts';
import { Store } from './state.ts';
import { Playbooks, renderBrief } from './playbooks.ts';
import { describeSchema } from './playbook-result.ts';

/** The run's form values and its result format, said under the brief (docs/PLAN-playbook-obrazac-i-format.md). */
function withRunFacts(brief: string | undefined, snap: ContextInput['snap']): string | undefined {
  const lines: string[] = [];
  if (snap.playbookPath === 'System > TODO max' && snap.movedTo !== undefined) {
    lines.push(
      'TODO max is already in its own worktree. Start processing entries now. Check the stop condition only with fresh git status in this worktree. A notice about the original folder is never a reason to stop here.',
      'For each entry, run the affected proof and its DOKAZ, commit only on exit 0, submit_merge to the integration branch and start the next entry at once. The merge lands on its own, often after 10-20 minutes: never wait for it or poll it. Ask whether an earlier commit landed when a new entry starts, with a command that exits 0 either way (git merge-base --is-ancestor <sha> development && echo landed || echo waiting). Never ship from this run.',
      'The run is finished only when every open entry of this repository has its row in docs/todo-max.md. Senka measures that at done and sends the run back while entries are left, so a plan step marked blocked does not end it.',
      'For a blocked entry or exhausted retries, leave the entry open for the owner, record the reason in docs/todo-max.md, and continue to the next entry unless a fuse applies. Keep failed edits out of the next commit. Finish the last pending merge check before reporting.',
    );
  }
  const params = Object.entries(snap.playbookParams ?? {});
  if (params.length > 0) lines.push(`Parameters of this run: ${params.map(([k, v]) => `${k} = ${v}`).join('; ')}`);
  if (snap.playbookResult !== undefined) lines.push(`When you call done, also give \`result\` in exactly this shape -- every required field filled from what you measured, never invented: ${describeSchema(snap.playbookResult)}`);
  if (lines.length === 0) return brief;
  return [brief ?? '', ...lines].filter((l) => l !== '').join('\n\n');
}
import { typedRepos } from './recent-repos.ts';
import type { ContextOptions, ContextInput, ContextResult } from './context-service.ts';
import { copilotMemorySlug, isCopilotWorkDir } from './copilot-work.ts';
import { readProjectKnowledge, resolveKnowledgeProject, selectProjectKnowledge, type KnowledgeExcerpt } from './project-knowledge.ts';

function normPath(p: string): string {
  const r = resolve(p).replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? r.toLowerCase() : r;
}

// At most one metadata walk per folder per five seconds, even under turn load.
export const FRESHNESS_RECHECK_MS = 5_000;

interface KnowledgeCache {
  knowledge: KnowledgeSet;
  signature: string | undefined;
  checkedAt: number;
}

interface FreshnessOptions {
  recheckMs?: number;
  deadlineMs?: number;
  now?: () => number;
  signature?: typeof knowledgeSignature;
  load?: typeof loadKnowledge;
}

export class ContextEngine {
  private readonly opts: ContextOptions;
  private readonly beforeLoad: () => Promise<void>;
  private readonly store: Store;
  private readonly playbooks: Playbooks;
  private readonly knowledgeByMemory = new Map<string, KnowledgeCache>();
  private revision = 0;
  private readonly freshness: FreshnessOptions;

  constructor(opts: ContextOptions, beforeLoad: () => Promise<void> = async () => {}, freshness: FreshnessOptions = {}) {
    this.opts = opts;
    this.freshness = freshness;
    this.beforeLoad = beforeLoad;
    // Read-only use: listing is disk-derived today, not a live daemon map.
    this.store = new Store(opts.stateRoot);
    this.playbooks = new Playbooks(opts.stateRoot);
  }

  invalidate(memoryDir?: string): void {
    this.revision++;
    if (memoryDir === undefined) this.knowledgeByMemory.clear();
    else this.knowledgeByMemory.delete(memoryDir);
  }

  async prepare(input: ContextInput): Promise<ContextResult> {
    // Branched BEFORE anything of the coding session is read (TODO -354): the
    // daemon's word that this is a Copilot turn, or -- for a session made
    // before that word existed -- its folder under copilot-work/.
    if (input.copilot !== undefined || isCopilotWorkDir(this.opts.stateRoot, input.snap.workDir)) return this.prepareRoom(input);
    const { snap, text } = input;
    // The context pack is built per turn from THIS request, so a skill fires
    // on the words that trigger it rather than being permanently resident.
    let system = input.system;
    let context: ContextPack | null = null;
    let skillError: string | undefined;
    let vaultProject: VaultNotes | null = null;
    let repoMapRoot: string | undefined;
    await this.beforeLoad();
    // Memories are the session's REPOSITORY's, read from its own folder.
    const turnKnowledge = await this.knowledgeFor(await this.memoryDirFor(snap).catch((e: unknown) => {
      console.error(`memories not loaded for ${snap.workDir}: ${String(e)}`);
      return undefined;
    }));
    if (turnKnowledge !== null) {
      // The repository's own CLAUDE.md files, read fresh every turn -- they
      // are small, the owner edits them mid-session, and a cached copy would
      // keep a worker on yesterday's deploy rule. A repo that cannot be
      // resolved costs this turn its project rules, never the turn.
      // The CHECKOUT's top, not `rootOf` (the main checkout): a session in a
      // worktree reads the rules as its own branch has them.
      // A folder that is not a repository still has its own CLAUDE.md read.
      // Git FAILING is said, as a RULES NOT LOADED warning the panel shows:
      // these files carry the PROD refs and the one deploy command, and a
      // worker silently without them is the failure this exists to stop.
      //
      // Late is said the same way as failed (RULES NOT LOADED, on the
      // panel), but in its own words: "git did not answer in 10 s" sends the
      // owner to a busy machine, not to a broken repository.
      const here = snap.movedTo?.dir ?? snap.workDir;
      const top = await withDeadlineAbort((signal) => withChildSignal(signal, () => this.topOf(here)), PREP_DEADLINE_MS.projectRules).then(
        (t): { dir: string | null; repository: boolean; why?: string } =>
          t.ok ? { dir: t.value ?? here, repository: t.value !== null } : { dir: null, repository: false, why: `git did not answer within ${t.afterMs} ms (machine busy)` },
        (e: unknown) => ({ dir: null, repository: false, why: String(e) }),
      );
      const topDir = top.dir;
      if (top.repository && topDir !== null) repoMapRoot = topDir;
      const project =
        topDir === null
          ? { rules: [], skipped: [{ path: here, why: `PROJECT RULES NOT LOADED: ${top.why ?? 'git failed'}` }] }
          : await withDeadline(loadProjectRules(topDir, [this.opts.knowledge?.rulesFile ?? '']), PREP_DEADLINE_MS.projectRules).then((r) =>
              r.ok ? this.rememberRules(topDir, r.value) : this.lastRulesOrNone(topDir, r.afterMs),
            );
      // The project's Obsidian notes -- its map, what it has decided, what
      // has broken -- keyed by the MAIN checkout, so a worktree gets its
      // repository's notes. Same vault the journal writes to. A failure --
      // or no vault path at all -- costs this turn the notes, said as a
      // warning (vaultNotesOff), never the turn.
      const vaultDir = this.opts.vault ?? (this.opts.vaultDefault !== undefined && existsSync(this.opts.vaultDefault) ? this.opts.vaultDefault : null);
      const vault =
        vaultDir === null
          ? {
              notes: null,
              skipped: [this.opts.vaultOff],
            }
          : await withDeadlineAbort(
              (signal) => withChildSignal(signal, () => this.rootOf(here).then((root) => loadVaultProject(vaultDir, root ?? here))),
              PREP_DEADLINE_MS.vault,
            )
              .then((r) =>
                r.ok ? r.value : { notes: null, skipped: [{ path: here, why: `VAULT MAP NOT LOADED: not read within ${r.afterMs} ms (machine busy)` }] },
              )
              .catch((e: unknown) => ({ notes: null, skipped: [{ path: here, why: `VAULT MAP NOT LOADED: ${String(e)}` }] }));
      vaultProject = vault.notes;
      const withProject: KnowledgeSet = {
        ...turnKnowledge,
        projectRules: project.rules,
        ...(vault.notes !== null ? { vaultProject: vault.notes } : {}),
        hasRepoMap: repoMapRoot !== undefined,
        skipped: [...turnKnowledge.skipped, ...project.skipped, ...vault.skipped],
      };
      const pack = buildContext(withProject, text, input.system, await this.playbookPinsInTime(snap, here));
      system = pack.system;
      context = pack;

      // The session's FIRST turn only, like Claude Code's SessionStart hook:
      // whose uncommitted files are already in this folder. Said once, so it
      // does not change the system prompt (and its cache) on every turn. See
      // scope-guard.ts.
      if (input.firstTurn) {
        const facts = await withDeadlineAbort((signal) => withChildSignal(signal, () => measureScope(here)), PREP_DEADLINE_MS.scope).then(
          (r) => {
            if (r.ok) return r.value;
            console.error(`scope check skipped for ${here}: git did not answer within ${r.afterMs} ms (machine busy)`);
            // Said to the worker too: this runs on the first turn only, so a
            // late answer is never retried, and silence would read as "the
            // folder is yours alone".
            system = `${system}\n\n# Session start\n\nSESSION SCOPE NOT MEASURED: git did not answer within ${r.afterMs} ms. Other sessions may have uncommitted files in this folder -- run \`git status --short\` before changing anything, and touch only files you change yourself.`;
            return null;
          },
          (e: unknown) => {
            console.error(`scope check skipped for ${here}: ${String(e)}`);
            return null;
          },
        );
        const notice = facts === null ? null : scopeNotice(facts);
        if (notice !== null) system = `${system}\n\n# Session start\n\n${notice}`;
      }
    } else if (snap.playbookId !== undefined) {
      // No knowledge configured: the Playbook brief still reaches the worker,
      // read live like above (PLAN-playbooks §3).
      const pins = await this.playbookPinsInTime(snap, snap.movedTo?.dir ?? snap.workDir);
      if (pins !== undefined) system = buildContext({ rules: '', memories: [], skills: [], skipped: [] }, text, input.system, pins).system;
    }

    // The `skill` and `create_skill` tools' index: user + enabled-plugin +
    // this repository's own skills (skills.ts). Built fresh per call but
    // cached on mtime, so a session that adds no skill mid-turn does not pay
    // for a plugin-cache walk on every message.
    const skillIndex = await this.skillIndexFor(snap).catch((e: unknown) => {
      console.error(`skill index not built for ${snap.workDir}: ${String(e)}`);
      // Said on the session too: without it the `skill` tool is simply not
      // offered this turn, and the panel would show no reason why.
      skillError = `skills: the index could not be built, so the skill tool is off this turn -- ${String(e)}`;
      return null;
    });

    // The context worker sends a catalogue; recall reads just the selected source.
    const recallSet = turnKnowledge === null ? undefined : {
      memories: turnKnowledge.memories.map(({ name, path }) => ({ name, path })),
      skills: turnKnowledge.skills.map(({ name, path }) => ({ name, path })),
      ...(vaultProject === null ? {} : { vault: {
        name: vaultProject.name, mapPath: vaultProject.mapPath,
        decisions: vaultProject.decisions ?? [], incidents: vaultProject.incidents ?? [],
      } }),
    };

    let projectExcerpts: readonly KnowledgeExcerpt[] = [];
    let projectKnowledgeWarning: string | undefined;
    if (input.projectKnowledge === true) {
      const reference = await withDeadlineAbort((signal) => withChildSignal(signal, async () => {
        const scope = await resolveKnowledgeProject(this.opts.stateRoot, snap.movedTo?.dir ?? snap.workDir);
        if (scope === null) return [];
        const data = await readProjectKnowledge(this.opts.stateRoot, scope);
        return selectProjectKnowledge(data, text, DEFAULT_CONTEXT_BUDGET - Buffer.byteLength(system) - 2);
      }), PREP_DEADLINE_MS.projectRules).then((r) => {
        if (r.ok) return r.value;
        projectKnowledgeWarning = 'PROJECT KNOWLEDGE NOT LOADED: its files did not answer in time.';
        return [];
      }, () => {
        projectKnowledgeWarning = 'PROJECT KNOWLEDGE NOT LOADED: its files could not be opened.';
        return [];
      });
      projectExcerpts = reference;
    }
    return {
      system, context, skillIndex,
      ...(recallSet === undefined ? {} : { recallSet }),
      ...(repoMapRoot === undefined ? {} : { repoMapRoot }),
      ...(skillError === undefined ? {} : { skillError }),
      ...(projectExcerpts.length === 0 ? {} : { projectExcerpts }),
      ...(projectKnowledgeWarning === undefined ? {} : { projectKnowledgeWarning }),
    };
  }

  /**
   * A Copilot room turn (copilot-room.ts): the room's rules, its skills and the
   * product's memories -- and nothing of the coding session. No owner rules
   * file, no repository CLAUDE.md, no vault, no Playbook, no scope check, no
   * owner skill index: none of them is looked up, so none of them can arrive.
   */
  private async prepareRoom(input: ContextInput): Promise<ContextResult> {
    const { text } = input;
    await this.beforeLoad();
    const skipped: { path: string; why: string; kind?: 'content' }[] = [];

    // The product's memories only. knowledgeFor also reads the owner's rules
    // and skill folder; of its answer only the memories (and their own read
    // problems) are kept.
    const projects = this.opts.claudeProjectsDir;
    const memoryDir = projects === undefined ? undefined : join(projects, copilotMemorySlug(this.opts.copilotProduct), 'memory');
    const known = memoryDir === undefined ? null : await this.knowledgeFor(memoryDir).catch((e: unknown) => {
      skipped.push({ path: memoryDir, why: `Copilot memories not loaded: ${String(e)}` });
      return null;
    });
    const memories = known?.memories ?? [];
    if (known !== null && memoryDir !== undefined) skipped.push(...known.skipped.filter((s) => s.path.startsWith(memoryDir)));

    // Room skills, kit first and the team's hub over it. A folder that is
    // missing is the kit's problem only: a team with no hub yet is normal.
    const room = roomOf(this.opts.copilotProduct);
    const dirs = this.opts.roomSkillDirs ?? [ROOM_KIT_DIR];
    const byName = new Map<string, Doc>();
    for (const dir of dirs) {
      if (dir !== dirs[0] && !existsSync(dir)) continue;
      for (const doc of await loadSkills(dir, skipped)) {
        if (!isRoomSkillName(room, doc.name)) {
          skipped.push({ path: doc.path, why: `not a ${room.product} room skill name (${room.prefix}*): "${doc.name}"`, kind: 'content' });
          continue;
        }
        byName.set(doc.name, doc);
      }
    }
    const skills = [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));

    const cards = roomModelCards(skills);
    const modelIds = input.copilot?.models ?? (input.copilot?.model === undefined ? [] : [input.copilot.model]);
    const familySkills = modelIds.flatMap((id) => {
      const skill = cards.get(id)?.skill;
      return skill === undefined ? [] : [skill];
    });
    const generator = input.copilot?.generator;
    const pinned = roomSkillsFor(room, generator, familySkills);
    const composition = `${room.prefix}frame-composition`;
    if (generator === 'video' && byName.has(composition)) pinned.push(composition);
    const knowledge: KnowledgeSet = {
      rules: roomRules(room),
      memories,
      skills,
      skipped,
      room: { title: `${room.product} room`, pinned },
    };
    const pack = buildContext(knowledge, text, input.system);
    const skillIndex: SkillIndex = {
      entries: skills.map((s) => ({ name: s.name, description: s.description, source: 'room', path: s.path, files: [], bytes: s.bytes, mtimeMs: 0 })),
      skipped: [],
    };
    return {
      system: pack.system,
      context: pack,
      skillIndex,
      recallSet: {
        memories: memories.map(({ name, path }) => ({ name, path })),
        skills: skills.map((s) => ({ name: s.name, body: s.body })),
      },
    };
  }

  private async knownRepos(): Promise<string[]> {
    const fromSessions = (await this.store.list()).map((s) => s.workDir);
    const typed = await typedRepos(this.opts.stateRoot);
    const seen = new Set<string>();
    const repos: string[] = [];
    // Sessions first: `store.list()` is already sorted newest-first, so the
    // order is "most recently worked in". Typed paths fill in behind.
    for (const p of [...fromSessions, ...typed]) {
      const t = p.trim();
      if (t === '' || seen.has(t)) continue;
      seen.add(t);
      repos.push(t);
    }
    return repos;
  }

  /**
   * What the Playbook this session was opened from pins into THIS turn.
   *
   * Until 2026-09-29 nothing did: the brief was saved on the session record
   * and never handed to `buildContext`, so a worker opened from "To-do:
   * kritičnih 10" received only "Start the Playbook now." -- and, asked for
   * the Stvorio items from a session in the Senka folder, searched the disk
   * for a repository it had no way to know the path of.
   *
   * The LIVE Playbook wins (an edited brief applies next turn, the way a
   * CLAUDE.md does); the copy pinned at creation is the fallback once the
   * Playbook itself has been deleted. The folder facts are always current.
   */
  private async playbookDefinition(snap: ContextInput['snap'], here: string): Promise<(PlaybookPins & { knowledgeFiles: readonly string[] }) | undefined> {
    if (snap.playbookId === undefined) return undefined;
    // `load()` never throws: an unreadable file is a `reason()`, and would
    // otherwise read exactly like a deleted Playbook -- the pinned copy used
    // with nothing said, while the owner's edit to the brief stops applying.
    let live: ReturnType<Playbooks['resolve']> = null;
    let unread: string | undefined;
    await this.playbooks.load();
    const resolved = this.playbooks.resolve(snap.playbookId);
    const problem = resolved === null ? this.playbooks.reason() : resolved.settingsProblem;
    if (problem != null) {
      unread = `The Playbook file could not be read (${problem}); this brief is the copy from when the session opened.`;
      console.error(`session ${snap.id}: playbook ${snap.playbookId} not re-read: ${problem}`);
    } else {
      live = resolved;
    }
    const path = live?.path ?? snap.playbookPath;
    if (path === undefined) return undefined;
    // The live brief is re-read every turn, so it is filled again: never a raw {{ projekat }} from the second turn on.
    const brief = withRunFacts(live ? renderBrief(live.brief, snap.playbookParams) : snap.playbookBrief, snap);
    const skills = live?.skills ?? snap.playbookSkills;
    const memories = live?.memories ?? snap.playbookMemories;
    return {
      path,
      workDir: here,
      knowledgeFiles: live?.knowledgeFiles ?? [],
      ...(unread === undefined ? {} : { note: unread }),
      ...(brief === undefined || brief === '' ? {} : { brief }),
      ...(skills === undefined ? {} : { skills }),
      ...(memories === undefined ? {} : { memories }),
    };
  }

  /**
   * The project rules last read IN FULL, per checkout top.
   *
   * A late read serves this copy rather than nothing: these files carry the
   * production refs and the one deploy command, and a worker without them is
   * the failure the RULES NOT LOADED warning exists for. Only a read with
   * nothing skipped is kept -- a partial set would be served as if whole.
   */
  private readonly lastRules = new Map<string, Awaited<ReturnType<typeof loadProjectRules>>>();
  private rememberRules(
    top: string,
    rules: Awaited<ReturnType<typeof loadProjectRules>>,
  ): Awaited<ReturnType<typeof loadProjectRules>> {
    if (rules.skipped.length === 0) this.lastRules.set(resolve(top).toLowerCase(), rules);
    return rules;
  }
  private lastRulesOrNone(top: string, afterMs: number): Awaited<ReturnType<typeof loadProjectRules>> {
    const last = this.lastRules.get(resolve(top).toLowerCase());
    const late = `not read within ${afterMs} ms (machine busy)`;
    // Said on the panel either way: the copy may be older than an edit made
    // a minute ago. The warning names which it is.
    return last !== undefined
      ? { rules: last.rules, skipped: [{ path: top, why: `PROJECT RULES NOT LOADED fresh: ${late}; using the copy read earlier in this daemon` }] }
      : { rules: [], skipped: [{ path: top, why: `PROJECT RULES NOT LOADED: ${late}` }] };
  }

  /** Optional sources share the time remaining after the live definition is read. */
  private async playbookPinsInTime(
    snap: ContextInput['snap'],
    here: string,
    deadlineMs: number = PREP_DEADLINE_MS.playbook,
    readFiles = readKnowledgeFiles,
  ): Promise<PlaybookPins | undefined> {
    const until = performance.now() + deadlineMs;
    const r = await withDeadline(this.playbookDefinition(snap, here), deadlineMs);
    if (r.ok) {
      if (r.value === undefined) return undefined;
      const { knowledgeFiles, ...pins } = r.value;
      const remaining = Math.max(0, until - performance.now());
      const [repos, knowledge] = await Promise.all([
        this.playbookExtra('The list of other repositories', remaining, () => this.knownRepos()),
        knowledgeFiles.length === 0 ? { value: [] } : this.playbookExtra('The Playbook knowledge files', remaining, () => readFiles(knowledgeFiles, here)),
      ]);
      const notes = [pins.note, 'warning' in repos ? repos.warning : undefined, 'warning' in knowledge ? knowledge.warning : undefined].filter(Boolean);
      if ('warning' in repos) notes.push("If the work names another repository, ask the owner for its path.");
      return {
        ...pins,
        repos: 'value' in repos ? repos.value.filter((p) => normPath(p) !== normPath(here)) : [],
        ...('value' in knowledge && knowledge.value.length > 0 ? { knowledge: knowledge.value } : {}),
        ...(notes.length === 0 ? {} : { note: notes.join(' ') }),
      };
    }
    if (snap.playbookId === undefined || snap.playbookPath === undefined) return undefined;
    console.error(`session ${snap.id}: playbook ${snap.playbookId} not re-read within ${r.afterMs} ms; using the copy from when the session opened`);
    return {
      path: snap.playbookPath,
      workDir: here,
      repos: [],
      note:
        `The Playbook was not re-read in time (the machine is busy); this brief is the copy from when the session opened. ` +
        `The list of the owner's other repositories could not be read this turn either: if the work names another repository, ask the owner for its path -- do not search the disk for it.`,
      ...((b) => (b === undefined || b === '' ? {} : { brief: b }))(withRunFacts(snap.playbookBrief, snap)),
      ...(snap.playbookSkills === undefined ? {} : { skills: snap.playbookSkills }),
      ...(snap.playbookMemories === undefined ? {} : { memories: snap.playbookMemories }),
    };
  }

  private async playbookExtra<T>(label: string, ms: number, read: () => Promise<T>): Promise<{ value: T } | { warning: string }> {
    if (ms === 0) return { warning: `${label} could not be read in time.` };
    try {
      const result = await withDeadline(read(), ms);
      return result.ok ? { value: result.value } : { warning: `${label} could not be read in time.` };
    } catch (error) {
      const warning = `${label} could not be read (${String(error)}).`;
      console.error(warning);
      return { warning };
    }
  }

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
    // A Copilot session has no repository (plan item 1.4): its memories are
    // the product's, one folder every Copilot session of that product reads --
    // not whatever repository its work folder happens to sit inside. Decided
    // from the path, so git is not even asked for it.
    if (isCopilotWorkDir(this.opts.stateRoot, snap.workDir)) return join(projects, copilotMemorySlug(this.opts.copilotProduct), 'memory');
    // Git failing costs this turn its memories, never the turn itself -- and
    // it is SAID, on the daemon's log, rather than looking like none exist.
    const root = await this.rootOf(snap.movedTo?.dir ?? snap.workDir).catch((e: unknown) => {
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
   * The `skill`/`create_skill` index for this session's turn: user skills,
   * enabled-plugin skills, and this checkout's own `.claude/skills` (if any).
   * `cachedSkillIndex` (skills.ts) only rebuilds when something's mtime moved,
   * so a session that never touches a skill pays for one `stat` per source,
   * not a full plugin-cache walk, on every message.
   */
  private async skillIndexFor(snap: { workDir: string; movedTo?: { dir: string } }): Promise<SkillIndex | null> {
    if (this.opts.skills === undefined) return null;
    const here = snap.movedTo?.dir ?? snap.workDir;
    const top = await checkoutTop(here).catch(() => null);
    return cachedSkillIndex({ ...this.opts.skills, repoRoot: top ?? here, catalogueOnly: true });
  }

  /** The knowledge set for one memory folder, rechecked without reading bodies. */
  private async knowledgeFor(memoryDir: string | undefined): Promise<KnowledgeSet | null> {
    if (this.opts.knowledge === undefined) return null;
    const key = memoryDir ?? '';
    const cached = this.knowledgeByMemory.get(key);
    const now = (this.freshness.now ?? Date.now)();
    if (cached !== undefined && now - cached.checkedAt < (this.freshness.recheckMs ?? FRESHNESS_RECHECK_MS)) return cached.knowledge;
    // A walk for this folder that lost its deadline is still running: one at a
    // time. At the measured 29 s per stat a new walk every 5 s would pile up.
    if (cached !== undefined && this.checking.has(key)) return this.notRechecked(cached, 'the previous check is still running');
    const revision = this.revision;
    const paths = { ...this.opts.knowledge, catalogueOnly: true, ...(memoryDir !== undefined ? { memoryDir } : {}) };
    // Reserve the interval before awaiting: overlapping turns use the old copy.
    if (cached !== undefined) cached.checkedAt = now;
    let signature: string | undefined;
    try {
      const walk = Promise.resolve().then(() => (this.freshness.signature ?? knowledgeSignature)(paths));
      this.checking.add(key);
      void walk.catch(() => {}).finally(() => this.checking.delete(key));
      const checked = await withDeadline(walk, this.freshness.deadlineMs ?? PREP_DEADLINE_MS.freshness);
      if (!checked.ok) throw new Error(`not checked within ${checked.afterMs} ms (machine busy)`);
      signature = checked.value;
    } catch (e) {
      console.error(`knowledge freshness not checked for ${memoryDir ?? paths.rulesFile}: ${String(e)}`);
      if (cached !== undefined) return this.notRechecked(cached, String(e));
    }
    // An invalidate() that landed during the check wins even over an equal signature.
    if (cached !== undefined && signature === cached.signature && revision === this.revision) return cached.knowledge;
    const loaded = await (this.freshness.load ?? loadKnowledge)(paths);
    // A folder that could not be read is tried again next turn, never cached
    // as "this repository has no memories" for the daemon's lifetime. Its
    // problem still reaches the turn through `skipped`. Nor are the old
    // memories served meanwhile: they may be exactly what went away.
    // A file that was read but has no name is NOT a failure: rereading gives
    // the same answer, so counting it only rereads the whole folder each turn.
    const readFailures = loaded.skipped.filter((s) => !isContentSkip(s));
    const failed = memoryDir !== undefined && readFailures.some((s) => s.path.startsWith(memoryDir));
    if (failed) this.knowledgeByMemory.delete(key);
    // A read that skipped something (a rules file held by antivirus for a
    // moment) keeps no signature, so the next check reloads instead of matching
    // the disk and keeping the gap until the file is edited again.
    else if (revision === this.revision) {
      this.knowledgeByMemory.set(key, { knowledge: loaded, signature: readFailures.length === 0 ? signature : undefined, checkedAt: now });
    }
    return loaded;
  }

  /** Walks of the knowledge inputs still in flight, per memory folder. */
  private readonly checking = new Set<string>();

  /**
   * The cached set, with a note that it was not re-checked this turn. Not a
   * RULES NOT LOADED: the rules are there, only their freshness is unknown.
   */
  private notRechecked(cached: KnowledgeCache, why: string): KnowledgeSet {
    return {
      ...cached.knowledge,
      skipped: [...cached.knowledge.skipped, { path: this.opts.knowledge?.rulesFile ?? '', why: `KNOWLEDGE NOT RECHECKED: ${why}; memories and rules as read earlier in this daemon` }],
    };
  }

}
