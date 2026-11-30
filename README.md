# Senka

A local orchestration daemon. The system holds the conversation, the rules and
the authority; models are interchangeable workers underneath it.

When one vendor is rate-limited, expired or down, the work continues on another
and nothing about how you work changes.

## Proven, not claimed

Measured live on 2026-09-17:

```
providers before: broken-first, deepseek
HTTP 401        : broken-first  ->  auth failed, cooled down
providers after : deepseek
finished by     : deepseek / done
file on disk    : "the fallback finished this."
```

A real 401 from a real vendor, classified and routed around, with the resulting
file on disk. Reproduce it:

```powershell
./scripts/secrets.ps1 run -Keys DEEPSEEK_API_KEY -- `
  node --experimental-strip-types C:\Users\Korisnik\senka\scripts\live-failover.mjs
```

The exit code is the verdict. A run that does not produce the file exits 1.

## Run it

**On a colleague's machine:** double-click `Senka-Setup.cmd`. It installs
everything in one go — tools, code, the Senka window, the VS Code panel, start
at sign-in — and the same file updates later. See
**[docs/INSTALL.md](docs/INSTALL.md)**. On a Mac: `Senka-Setup.command`, see
**[docs/INSTALL-MAC.md](docs/INSTALL-MAC.md)**.

On the owner's machine, from a clone:

```powershell
npm install
./scripts/start.ps1
```

Then open <http://127.0.0.1:7777> — or `https://` once a certificate is in
place, which is what a phone needs before it will grant the microphone.

Keys are passed by reference and never enter a prompt, a log or argv:
`start.ps1` wraps the secrets helper in the stvorio repo. A provider whose key
is absent is not offered at all, rather than failing on first use, and startup
prints which are live.

The rest — running as a service, reaching it from a phone, tokens for other
machines, and the failures worth knowing about before they happen — is in
**[docs/SETUP-WINDOWS.md](docs/SETUP-WINDOWS.md)**.

## Who does the work

Five workers, all live on this machine (measured 2026-10-02 from `/api/status`):

| Worker | Reached through | Model |
|---|---|---|
| Claude | the owner's subscription, via the Claude CLI | `claude-opus-5-5` (Sonnet 5.5 / Fable 5.1 by class) |
| GPT | the owner's ChatGPT subscription, via the Codex CLI | `gpt-5.6-sol` |
| Gemini | Google AI Pro, via agy | `gemini-3.8-flash-high` |
| Kimi | prepaid coding key, HTTP tool loop | `k3` |
| DeepSeek | DeepSeek's own platform (api.deepseek.com), in the DeepSeek Harness | `deepseek-v4-pro` |

Only DeepSeek is billed per token; `src/cost.ts` prices it, cache hits included.

## It carries your rules

Measured live on 2026-10-02: **49,042 bytes of rules, 434 memory files across
9 repositories, 32 skills, 86 MCP tools.** All of it written for a different
tool, all of it plain markdown and JSON, all of it now handed to whichever
model runs. Each turn loads the memories of ITS repository only.

Proven live: DeepSeek, which had never seen a line of this configuration,
answered correctly that production is published only after the owner says
`ship it`, and that deleting data is the single exception that still stops for
approval.

Skills load on the words that trigger them rather than sitting resident — 8 MB
does not fit a context window, and stuffing it would evict the conversation.
Nothing is dropped quietly: a skill that matches but does not fit is named, and
missing rules produce a loud `RULES NOT LOADED` instead of a thinner prompt.

## What it is made of

| File | Role |
|---|---|
| `src/policy.ts` | The gate. Every tool call is decided here, immediately before the effect. |
| `src/tools.ts` | The seven tools every provider shares: read, write, edit, list, grep, bash, done. |
| `src/providers.ts` | The five workers behind one shape: CLI wires (Claude, Codex, agy) and HTTP wires (Kimi, DeepSeek). |
| `src/agent-loop.ts` | Ask, execute, feed back. It never learns which vendor answered. |
| `src/router.ts` | Which worker runs this, and what happens when it cannot. |
| `src/state.ts` | Append-only JSONL. The conversation belongs to the daemon. |
| `src/knowledge.ts` | Rules, memories and skills, assembled per turn from the request. |
| `src/compact.ts` | What to keep when the conversation outgrows the window. |
| `src/cache-boundary.ts` | Where the session-stable part of the system prompt ends, so every vendor's prefix cache keeps matching; Anthropic gets explicit breakpoints. |
| `src/checkpoints.ts` | Rewind: what each file held before a worker wrote it, put back per turn; a file changed by someone else since is a conflict, never overwritten. |
| `src/diagnostics.ts` | `diagnostics`: type and lint errors from the repository's own compilers, no editor needed. |
| `src/hooks.ts` | The owner's own programs: `before-tool` checks that may only tighten the gate, and `session-start` / `prompt-submit` hooks that add context (docs/PROVERE.md). |
| `src/box-runner.ts` | The box: `delegate` mode `"box"` runs Claude Code with ALL its own tools in a container that sees a clean clone and reaches only its vendor API; its commits are pulled back and adopted like any write delegate's (runners/box/README.md). |
| `src/peer-process.ts` | Who is really on the other end of a loopback connection: only the owner's own programs are the owner; a container's or tunnel's 127.0.0.1 needs the token. |
| `src/mcp.ts` | Tools from other processes, over stdio and HTTP. |
| `src/classify.ts` | Which model should answer this, when nobody said. Between two classes it takes the higher one. |
| `src/cost.ts` | What a turn cost, from what the vendor reported. An unpriced model reports null, never 0. |
| `src/fanout.ts` | Several workers at once: the same question, or the same task in separate worktrees. |
| `src/worktree.ts` | A private copy of the repo per worker. Never merges, never removes work. |
| `src/jobq.ts` | Submits merges to the existing queue; never performs one. |
| `src/daemon.ts` | HTTP + SSE, the turn, and the request router. Off loopback only with a token (`auth.ts` refuses an unsafe bind). |
| `src/*-routes.ts` | Route groups moved out of daemon.ts, each given only what it reads: profile, push, schedules, media (image, dictation, read-aloud), Playbooks. |
| `src/cloud.ts` | Senka Cloud: team sign-in, roles (owner/admin/member) and self-reported token spend. Keys never leave the machine. |
| `src/copilot-bridge.ts` | Answers the Stvorio app's Copilot chat with a Senka turn. |
| `src/push.ts` | Web Push to the owner's phone when a turn stops to ask or finishes. |
| `src/schedule.ts` | Scheduled and one-shot turns (cron, `every`, `at`, `in`). Claimed before firing, so a crash misses a run instead of doubling it; the outcome goes to the owner's phone. |
| `src/browser.ts` | A headless Chrome/Edge per session over CDP: open, snapshot, click, type, screenshot, console. Fresh profile; Senka's own port is unreachable from any page. |
| `src/research.ts` | `web_search` and `research`: Gemini grounded search with cited sources. Ungrounded answers are labelled as such. |
| `src/write-delegate.ts` | Delegates that write, each in its own worktree and branch, several at once; `adopt` cherry-picks their commits back. |
| `src/skills.ts` | `skill`: the full procedure of any user, plugin or repo skill, on demand. `create_skill`: owner-only, always asks. |
| `src/repo-request.ts` | `request_repo`: work in a SECOND repository only after the owner's yes -- Senka reads that repository first (dirty files, stash, submodules, branch, unpushed commits, other sessions), puts it on the approval card, and after the yes makes the session its own worktree beside it on `wip/session-<id>`. Approval keyed by the repository's one spelling (`path-key.ts`), held in the session's own log. |
| `src/outside-paths.ts` | The command line gets the file tools' fence: a shell command that may change something and names a folder outside the session's folder (or an approved worktree) asks first; the yes binds to those folders for the session. Read-only commands pass. |
| `src/mcp-roster.ts` | Every MCP server Claude Code knows, per repository, owner-only unless `config/mcp.json` shares it; tool allow/deny lists. |
| `src/mcp-server.ts` | Senka as an MCP server at `POST /mcp` (start, send, status, wait, stop, fanout); `scripts/senka-mcp-stdio.mjs` bridges stdio clients. |
| `src/background.ts` | `bg_start` and friends: long-running processes under bash policy, with waits and watches that push to the phone. |
| `src/pages.ts` | `publish_page`: pages the team opens by link, served sandboxed (opaque origin), with a small shared data store. `page_design` hands every model the house brief (`docs/page-design.md`). |
| `src/pages-online.ts` | Pages online: a page copied to the team's Netlify site through the Senka Cloud pages gateway (`cloud/supabase/functions/pages-gateway`, the only holder of the Netlify token), so its link works while every Senka is off. `scripts/pages-publish.mjs` hands in a finished HTML file (a Claude Artifact, an Astra page). Known limits: online publishing runs only on the OWNER's turns and owner routes (it uses the owner's cloud account; a colleague's turn gets "published locally but NOT online" with the reason); the online copy's shared data is a read-only snapshot. |
| `src/tts.ts` | Speech out (ElevenLabs, then Gemini) for "Read aloud" and hands-free Conversation mode (`web/voice.js`). |
| `web/index.html` | The window. |

## Why a daemon rather than better hooks

Measured 2026-09-17, git 2.54, disposable repo: hook-based enforcement is not a
boundary. Each of these defeated a `reference-transaction` hook in one command:

```
git -c "core.hooksPath=<empty dir>" update-ref refs/heads/protected <sha>
git commit --no-verify
git config --unset core.hooksPath
```

And the existing guards match on `Read|Bash|PowerShell` — the names of one
vendor's tools — so other workers never reach them at all.

Here the model has no hands. It emits a tool-call request and the daemon decides.
There is nothing to bypass, and the rule applies to every worker equally.

## Proof

```powershell
./scripts/proof.ps1     # typecheck + tests + markdown sanity
```

About 2,190 tests in 204 files (2026-10-02; the full run takes ~18 minutes). Among them: a rate-limited provider is skipped and the next one
finishes the work; a failing task does **not** rotate providers; a destructive
command blocks for a human and the approval binds to that exact call; a worker
cannot approve itself; the conversation survives a daemon restart; a torn last
line loses one record rather than the session; an MCP server that hangs times
out instead of stalling the turn; `DELETE FROM` asks for approval whether it
arrives through the local shell or through someone else's process; the task is
never dropped by compaction; and a submission with no job id is a failure rather
than a success.

The MCP tests spawn a real child process speaking real JSON-RPC, and the
knowledge tests run against the real files on this machine — what breaks in
practice is framing, initialisation order and hangs, and a fixture reproduces
none of them.

## Long sessions and the merge queue

A conversation that outgrows the window is folded before it is sent, never after
a provider rejects it. The first message — the task — is never dropped, the
recent exchanges stay verbatim, and the middle becomes a summary written from the
record: files already touched, commands already run, statements made. The model
learns what exists on disk rather than redoing it.

`git merge` stays refused, and the refusal names `submit_merge`, which hands the
branch to the existing orchestrator and returns a job id immediately. The lock,
the plan and the `--is-ancestor` proof are unchanged; the daemon only submits.
`ship it` is deliberately unreachable from here — production is authorised by you
saying the phrase, never by a daemon inferring it from a chat message.

Proven live: told to merge and then to follow whatever refused it, DeepSeek tried
git, was refused, and found `submit_merge` on its own. The queue answered
`0078-merge`.

## What it does not do

It does not raise any model's quality. It guarantees continuity, not
equivalence: when Opus runs through it that is Opus, and when DeepSeek runs that
is DeepSeek.

Measured against Claude Code on 2026-10-02, it also does not have: rewinding
files to an earlier point of a session; permission modes beyond allow/deny/ask
and plan mode; a full IDE integration (the VS Code extension wraps the panel).
And the Claude worker runs on Senka's shared tools rather than Claude Code's own.

## Where the running code is

The live daemon runs from `senka-wt/live`, a detached checkout moved forward
after merges. `main` is the integration branch. A checkout sitting on an old
branch shows an old Senka -- check `git log -1` before reading code as current.

## Team or local

Senka runs on your own computer with your own subscriptions and keys, and needs
no account anywhere. The team's servers -- the cloud that knows who is on the
team, and the server that shares models -- are for the owner's team only, by
invitation. An account that is on no team works locally: its Senka then sends
those servers nothing on its own (`Cloud.isMember`, `src/local-mode.test.ts`),
and the servers refuse it if it asks anyway -- their own check, not this code's.

## License

Source-available, for personal use: you may read the code, install it and run
it for your own work, free of charge. You may not sell or resell it, or build a
paid product or service on it. It is not open source. The terms are in
[LICENSE](LICENSE).

## Boundaries

[docs/BOUNDARIES.md](docs/BOUNDARIES.md) — this repo reads the existing system
and calls its scripts, but never writes to them.
