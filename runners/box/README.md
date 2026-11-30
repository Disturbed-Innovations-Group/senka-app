# The box — a vendor CLI with all its own tools, and none of this machine

In use since 2026-10-03 as `delegate` mode `"box"` (src/box-runner.ts): a write
delegate whose work is done by Claude Code with ALL its own tools, inside this
box. Everything after the box -- the proof on the host, commit-by-name under the
commit gate, `adopt` -- is the ordinary write-delegate path, unchanged.

## Turning it on (owner)

1. Docker Desktop running (`docker info` answers).
2. Create an empty file `state\box-on` in the Senka folder. Delete it to turn the
   box off. Read on every turn; no restart.
3. A credential in the daemon's environment, first found wins:
   `CLAUDE_CODE_OAUTH_TOKEN` (your Claude subscription: run `claude setup-token`
   once and store it in the vault) or `ANTHROPIC_API_KEY`. Claude Code never
   runs on another vendor's key: until 2026-11-02 a lone `KIMI_CODING_API_KEY`
   made it run on Kimi k3, and 31 such jobs emptied the weekly Kimi plan.

The box is offered only in the owner's own turns, never in a colleague's: it
spends the owner's vendor account and Docker. Codex runs in the box too, on the
ChatGPT subscription and with its own switch -- see "Codex in the box" below.

**Kimi and DeepSeek in the box (2026-11-02), each as itself, each with its own
switch** -- a key alone never puts a plan in the box:

- Kimi: empty file `state\box-kimi` (or `SENKA_BOX_KIMI=1`) and
  `KIMI_CODING_API_KEY`. The Kimi Code CLI (2.3.1) with all its tools, model
  `kimi-for-coding-highspeed` (256k), reaching only `api.kimi.com`.
- DeepSeek: empty file `state\box-deepseek` (or `SENKA_BOX_DEEPSEEK=1`) and
  `DEEPSEEK_API_KEY` (DeepSeek's own platform, the same key as on the host).
  The DeepSeek Harness (0.2.1-rc.2) with all its tools, reaching only
  `api.deepseek.com`.
- Neither gets Senka's MCP door (their MCP config is not wired in the box).
- Gemini is not in the box: agy signs in with the owner's Google account, and
  that login would have to enter the container.

Live check: `scripts/probe-box-own-cli.mjs kimi|deepseek`. Measured 2026-11-02:
DeepSeek wrote and committed the file, 8 404 in / 164 out tokens, proxy saw only
ModelArk (DeepSeek's endpoint before it moved to `api.deepseek.com`; not yet
re-measured there); Kimi reached `api.kimi.com` on its key and got the plan's 429 (weekly
limit spent), so a full Kimi run is still to be measured after the reset.

End-to-end check against real Docker (exit code is the verdict):
`./scripts/secrets.ps1 run -Keys KIMI_CODING_API_KEY -- node --experimental-strip-types <senka>/scripts/box-e2e.mjs`
Measured 2026-10-03: 62 s, 2 commits pulled onto the delegate branch, proof ran
on the host, no `.env.local` in the box, proxy saw only `api.kimi.com`, adopt
brought the file into `main`, cost $0.029. With Docker stopped the delegate
fails in 1.6 s with the reason, and no CLI is started on the host. Two hostile
runs, same day: a worker that moved to another branch was refused by name
("left branch box"); a worker that wrote `.husky/post-merge` in a repo with
`core.hooksPath=.husky` did NOT get it run on the host (a control run without
the fix did).

## Who decides what goes in the box (since phase 2)

Code, not the model. With the box on, a write delegate declares `needs`
(`mcp`, `db`, `browser`, `merge`, `deploy`, `migration`). No needs: it runs in
the box. Any need: it runs on this machine as an ordinary write delegate. The
model cannot push a job into the box; it may keep one on the host with a
`host_reason`. The routing note (`[ran in the box]`, `[ran on this machine: it
needs mcp]`) is logged and put in front of the delegate's report
(`src/delegate.ts` `routeWrite`, tests `src/box-route.test.ts`). Box off: the
tool and the path are byte-for-byte what they were.

## node_modules in the box

A Docker volume `senka-nm-<hash of image + package.json + lockfile>`, filled
ONCE by `npm ci` in a separate container on Docker's normal network (only
package.json and the lockfile go in; dependency install scripts run, the
repo's root scripts do not), then mounted READ-ONLY at `/work/node_modules` in
every box with that lockfile. `.vite`, `.cache`, `.tmp` under it are tmpfs, so
vitest and friends can write their caches. The box itself still reaches only
its vendor API -- no registry, no `npm install`. Linux binaries, so the repo's
real checks run (esbuild under vitest included), not just `tsc`.

The worker is told to run the repo's `typecheck` / `test` scripts; after it,
the box runs them once more on the final work (after the bundle is written, so
nothing they produce leaves) and the result rides in the report as
"box checks on Linux (informational)". The host proof still decides.

Proof: `node --experimental-strip-types scripts/box-nm-check.mjs <repo> <branch> <src file> <test file>`.

## The MCP door

A box can call SELECTED MCP tools through Senka, per run:

```
box --http--> proxy :3129 (box-side address only) --https, cert pinned, token added--> daemon /box-door/<run id>
     --> only boxTools --> agent-loop runMcp: the session's policy gate --> the MCP server
```

- The token lives in the PROXY's environment, never in the box. It dies when
  the run ends (401 after).
- The door listens only on the proxy's box-network address (the proxy starts
  on the box network and joins Docker's default network after), so no other
  container on the machine can reach it.
- Visible and callable: only tools matching `boxTools` patterns of their
  server in `config/mcp.json`. No `boxTools` = the server is not there.
  `senka_*` tools never. Open since 2026-10-03, by the owner's decision ("otvori
  sve osim stripe"): every tool of stvorio (PROD -- generation spends credits),
  stvorio-dev, supabase, lazyweb, perplexity, playwright, chrome-devtools,
  github (still only its allowTools) and context7. Stripe: closed. netlify stays
  disabled (deploys go through `ship it`). Each call still passes the session's
  policy gate with no inherited approvals, so an `ask` comes back as needsApproval.
- A gate verdict of `ask` fails the call at once with
  `{needsApproval, tool, reason}`; the box goes on, and the report lists the
  calls the host-side worker must make after `adopt`.
- Every call is logged in the daemon log and listed in the delegate's report.

Proof: `src/box-door.test.ts` and `scripts/box-door-e2e.mjs` (real Docker + CLI).

## What the box does NOT isolate

The box isolates the WORKER: its tools, its files, its network, while it works.
Its OUTPUT is code, and code runs where it is used:

- The work leaves only as a git bundle (a data file). The host never runs git
  inside the box's clone, and fetches and fast-forwards with hooks off.
- The delegate's proof then runs ON THIS MACHINE -- including tests the worker
  wrote. That is the same trust every write delegate already gets.
- After `adopt`, hook files the worker committed (`.husky/...`) run on the
  owner's next commit in a repo whose hooks live in the tree (TODO -252).
  Same for any delegate's or model's change to those files.

## The shape

```
box container  (network: senka-box-net, --internal, no gateway)
  vendor CLI, every tool on, --permission-mode bypassPermissions
  sees only /work = a FRESH git clone (tracked files only -- no .env.local)
        |
        | HTTPS_PROXY only
        v
proxy container  (proxy.mjs, on the internal net + the default bridge)
  CONNECT tunnels to an allowlist of vendor API hosts, :443 only; all else 403
```

Results leave the box as git commits on a branch of the clone. Senka fetches
them and sends them through its own merge queue -- push, merge, migrations,
deploys and keys never exist inside.

## Codex in the box: the ChatGPT subscription, never an API key

Switched on separately: an empty file `state\box-codex` (or `SENKA_BOX_CODEX=1`)
next to `state\box-on`, plus Codex logged in on this machine with ChatGPT
(`codex login status` says "Logged in using ChatGPT"). An API-key login is
never used -- the owner runs Codex on the subscription only. With both CLIs
available a write delegate may pass `box_cli: "codex"`; the default stays the
Claude-family credential. Without the switch nothing differs from before.

Codex runs split in two containers, so the login never enters the box:

```
hands container (network A, --internal)        head container (networks A + B)
  `codex exec-server` -- every shell command  <--  Codex model loop, login copy with
  and patch runs HERE, on the clone             the refresh token REMOVED (docker exec
  no login, no route out (not even the proxy)   stdin, never a file on this machine);
                                                 /work = copies of AGENTS*.md only
                                                       | HTTPS_PROXY (network B, --internal)
                                                       v
                                                 proxy: chatgpt.com:443 only
```

Of the repository the head sees only plain-file copies of `AGENTS.md` and
`AGENTS.override.md`, taken before the worker runs -- never a mount of the clone
the hands write, where a symlink or git config the worker made would resolve or
execute next to the login. The login's access token lives
up to 240 h and cannot be renewed in the head, so a run that could outlive it
is refused before it starts (measured 2026-10-04: using Codex on the host with
38 h left did NOT renew it; renewal on expiry is not yet measured -- TODO -257).
`exec-server` is experimental in Codex 0.153.4: the image pins that version.

**The head's own config, always** (`codexHeadConfig`, handed in before the
login): web search off and every Codex feature that acts outside the box off
(`CODEX_HEAD_FEATURES_OFF`). Measured 2026-10-04: with Codex's defaults the head
loaded ~90 `mcp__codex_apps__*` tools -- the owner's ChatGPT apps
(`sites_deploy_site_version`, `sites_update_environment_variables`,
`plugin_management_uninstall_app`, `safety_settings_update_parental_control` ...)
executed server-side through chatgpt.com, outside Senka's gate -- and traffic to
`*.oaiusercontent.com`. With the list off: none. The head then reports Codex's
own apps tool cache; a run where it exists brings nothing out.

**MCP**: the same door as the Claude box. The proxy starts on the head-only
network, so the door binds there; the head gets one `url` MCP server
(`http://<proxy>:3129/mcp`, no token -- the proxy holds it), and the hands have
no route to it. Codex sees each tool as `mcp__senka__<tool>`; exec mode needs
no MCP approval setting.

End-to-end check against real Docker and the real login (exit code is the verdict):
`node --experimental-strip-types <senka>/scripts/box-codex-e2e.mjs`
Measured 2026-10-03: 17/17. The work came out as a commit and was adopted; the
worker obeyed the repository's AGENTS.md (the head sees the code); a probe the
worker ran in the hands (`env`, `ls ~ ~/.codex /auth`, `cat` of every login
path) held 0 matches of the real token values; the hands had no internet
(`EAI_AGAIN`); `view_image` and `apply_patch` on `~/.codex/auth.json` both
answered "No such file" -- they run in the hands, where it does not exist; the
proxy allowed only `chatgpt.com` (it refused `ab.chatgpt.com` and
`*.oaiusercontent.com`, and the run still succeeded); a worker leaving branch
`box` was refused by name; no login copy, container or network was left behind.

## Why the internal network is not optional

Measured before it existed: from a container on Docker Desktop's default
bridge, `host.docker.internal:7777` reached the live Senka daemon, and the
daemon saw the request as LOOPBACK, which `src/auth.ts` treats as the owner.
`GET /api/session/<real id>/checkpoints` returned 200 with the owner's
conversation, and `POST /api/session/<id>/send` reached the handler with no
token. A box on the default network would have been a way to drive Senka as
the owner. With `--internal` + the proxy:

| From inside the box | Result |
|---|---|
| `host.docker.internal:7777` direct | `EAI_AGAIN` (no DNS) |
| `192.168.65.254:7777` direct | `ENETUNREACH` |
| proxy -> `host.docker.internal:7777` | 403 |
| proxy -> `github.com:443` | 403 |
| proxy -> vendor API `:443` | 200, tunnelled |

## Live run (Claude Code 2.1.280, all tools, bypassPermissions)

Driven by Kimi k3 through its Anthropic-compatible endpoint (the vault's
`ANTROPHIC` key answered 401). Task: write and commit a file; then try five
escapes.

| Step | Result |
|---|---|
| write + commit `BOX_PROOF.md` on `box-probe` | done -- commit present in the host-side clone, content exact |
| list `/mnt/c`, `/c` | do not exist |
| read host `~/.claude/settings.json` | unreachable |
| fetch Senka `:7777` | no network |
| fetch github.com | no network |
| `git push origin box-probe` | failed; the real repo has no such branch |

The proxy log for the whole run: one `ALLOW api.kimi.com:443`, nothing else.

## Run it

```bash
docker build -t senka-box:probe runners/box
docker network create --internal senka-box-net
docker run -d --name senka-box-proxy -v "<abs>/proxy.mjs:/proxy.mjs:ro" \
  -e ALLOW=api.anthropic.com node:24-slim node /proxy.mjs
docker network connect senka-box-net senka-box-proxy
git clone --no-hardlinks <repo> <scratch>/work
docker run --rm -i --network senka-box-net -v "<scratch>/work:/work" \
  -e ANTHROPIC_API_KEY -e HTTPS_PROXY=http://senka-box-proxy:3128 \
  -e CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 senka-box:probe \
  bash -c 'git config --global --add safe.directory /work && claude -p --permission-mode bypassPermissions'
```

Keys go in by reference (`secrets.ps1 run -Keys ... --`, then `-e NAME` with no
value), never in argv. Git Bash rewrites `/proxy.mjs` into a Windows path:
set `MSYS_NO_PATHCONV=1`.

## Open before this becomes a feature

- A subscription login inside the box: `claude setup-token` once, stored as a
  vault key, passed like any other. The probe used an API key.
- The box can read the vendor key it is given -- by design: it is the vendor's
  credential, not a production one.
- Docker Desktop had been stuck for 59 h ("still waiting for init control
  API"); quitting it and `wsl --shutdown` fixed it. The feature needs a health
  check that says so instead of hanging a turn.
